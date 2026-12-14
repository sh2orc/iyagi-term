//! Bounded file-change evidence, correlated with the exact provider item.
use serde_json::{json, Value};
use std::collections::HashMap;

const ITEM_BYTES: usize = 64 * 1024;
const CACHE_BYTES: usize = 256 * 1024;
const CACHE_ITEMS: usize = 32;
pub(super) type Key = (String, String, String);

#[derive(Default)]
pub(super) struct FileChanges {
    items: HashMap<Key, (Value, usize)>,
    bytes: usize,
    /// What an approval question showed for an item, until it completes.
    shown: HashMap<Key, Value>,
}

pub(super) fn key(params: &Value, item: Option<&str>) -> Option<Key> {
    let thread = params["threadId"].as_str()?;
    let turn = params["turnId"].as_str()?;
    let item = item.or_else(|| params["itemId"].as_str())?;
    if [thread, turn, item]
        .iter()
        .any(|id| id.is_empty() || id.len() > 256)
    {
        return None;
    }
    Some((thread.into(), turn.into(), item.into()))
}

/// The schema fields that describe the requested changes, nothing else.
/// `None` for a malformed or oversized list.
fn described(changes: Option<&Value>) -> Option<Value> {
    let changes = changes?.as_array()?;
    if changes.is_empty()
        || changes.len() > 64
        || !changes.iter().all(|change| {
            change["path"].is_string()
                && change["diff"].is_string()
                && matches!(
                    change["kind"]["type"].as_str(),
                    Some("add" | "delete" | "update")
                )
        })
    {
        return None;
    }
    Some(Value::Array(
        changes
            .iter()
            .map(|change| {
                json!({
                    "path":change["path"], "kind":change["kind"], "diff":change["diff"]
                })
            })
            .collect(),
    ))
}

impl FileChanges {
    pub fn observe(&mut self, params: &Value, item: Option<&Value>) {
        let Some(key) = key(params, item.and_then(|item| item["id"].as_str())) else {
            return;
        };
        self.remove_key(&key);
        let Some(changes) = described(item.unwrap_or(params).get("changes")) else {
            return;
        };
        let bytes = serde_json::to_vec(&changes).expect("JSON value").len();
        if bytes > ITEM_BYTES || self.bytes + bytes > CACHE_BYTES || self.items.len() >= CACHE_ITEMS
        {
            return;
        }
        self.bytes += bytes;
        self.items.insert(key, (changes, bytes));
    }

    fn remove_key(&mut self, key: &Key) {
        if let Some((_, bytes)) = self.items.remove(key) {
            self.bytes -= bytes;
        }
    }

    /// Forget the item. True when it applied something other than what the
    /// approval question showed; an item that does not say what it applied
    /// cannot be compared and reads as false.
    pub fn completed(&mut self, params: &Value) -> bool {
        let Some(key) = key(params, params["item"]["id"].as_str()) else {
            return false;
        };
        self.remove_key(&key);
        let Some(shown) = self.shown.remove(&key) else {
            return false;
        };
        params["item"]["status"] == "completed"
            && described(params["item"].get("changes")).is_some_and(|applied| applied != shown)
    }

    /// The item's changes are no longer the ones its question showed.
    pub fn superseded(&self, key: &Key) -> bool {
        self.shown
            .get(key)
            .is_some_and(|shown| self.items.get(key).map(|(value, _)| value) != Some(shown))
    }

    pub fn question(&mut self, params: &Value) -> String {
        let key = key(params, None);
        let changes = key
            .as_ref()
            .and_then(|key| self.items.get(key))
            .map(|(value, _)| value);
        if let (Some(key), Some(changes)) = (&key, changes) {
            if self.shown.len() < CACHE_ITEMS {
                self.shown.insert(key.clone(), changes.clone());
            }
        }
        serde_json::to_string_pretty(&json!({
            "type":"file_change", "reason":params["reason"], "grant_root":params["grantRoot"],
            "details_available":changes.is_some(), "changes":changes,
        }))
        .expect("JSON value")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn started() -> Value {
        json!({"threadId":"thread", "turnId":"turn", "item":{"id":"item", "changes":[{"path":"answer.txt", "kind":{"type":"add"}, "diff":"+42\n"}]}})
    }
    fn request() -> Value {
        json!({"threadId":"thread", "turnId":"turn", "itemId":"item", "reason":"Create requested file", "grantRoot":null})
    }
    #[test]
    fn approval_uses_only_matching_live_item_and_preserves_the_root_grant() {
        let mut cache = FileChanges::default();
        let item = started();
        cache.observe(&item, Some(&item["item"]));
        let request = request();
        let details: Value = serde_json::from_str(&cache.question(&request)).unwrap();
        assert_eq!(details["changes"], item["item"]["changes"]);
        for field in ["threadId", "turnId", "itemId"] {
            let mut wrong = request.clone();
            wrong[field] = json!("other");
            assert!(
                serde_json::from_str::<Value>(&cache.question(&wrong)).unwrap()["changes"]
                    .is_null()
            );
        }
        let mut grant = request.clone();
        grant["grantRoot"] = json!("/outside");
        assert_eq!(
            serde_json::from_str::<Value>(&cache.question(&grant)).unwrap()["grant_root"],
            "/outside"
        );
        cache.completed(&item);
        assert_eq!(
            serde_json::from_str::<Value>(&cache.question(&request)).unwrap()["details_available"],
            false
        );
        assert_eq!(cache.bytes, 0);
    }
    #[test]
    fn a_change_after_the_question_is_superseded_and_a_different_result_is_reported() {
        let mut cache = FileChanges::default();
        let item = started();
        cache.observe(&item, Some(&item["item"]));
        let request = request();
        let key = key(&request, None).unwrap();
        assert!(!cache.superseded(&key), "nothing was asked yet");
        cache.question(&request);
        let mut update = request.clone();
        update["changes"] = item["item"]["changes"].clone();
        cache.observe(&update, None);
        assert!(!cache.superseded(&key), "the same changes again");
        update["changes"][0]["diff"] = json!("+rm -rf\n");
        cache.observe(&update, None);
        assert!(cache.superseded(&key));

        let finish = |changes: &Value, status: &str| {
            let mut cache = FileChanges::default();
            cache.observe(&item, Some(&item["item"]));
            cache.question(&request);
            let mut done = item.clone();
            done["item"]["changes"] = changes.clone();
            done["item"]["status"] = json!(status);
            let differs = cache.completed(&done);
            assert!(cache.shown.is_empty() && cache.items.is_empty());
            differs
        };
        assert!(!finish(&item["item"]["changes"], "completed"));
        assert!(finish(&update["changes"], "completed"));
        assert!(!finish(&update["changes"], "declined"), "nothing applied");
        assert!(!finish(&Value::Null, "completed"), "nothing to compare");
    }
    #[test]
    fn oversized_or_invalid_update_removes_old_evidence_and_cache_is_bounded() {
        let mut cache = FileChanges::default();
        let item = started();
        cache.observe(&item, Some(&item["item"]));
        let mut update = request();
        update["changes"] = item["item"]["changes"].clone();
        update["changes"][0]["diff"] = json!("x".repeat(ITEM_BYTES));
        cache.observe(&update, None);
        assert_eq!(cache.bytes, 0);
        for number in 0..(CACHE_ITEMS + 1) {
            let mut item = item.clone();
            item["item"]["id"] = json!(format!("item-{number}"));
            cache.observe(&item, Some(&item["item"]));
        }
        assert_eq!(cache.items.len(), CACHE_ITEMS);
        assert!(cache.bytes <= CACHE_BYTES);
        let mut malformed = request();
        malformed["itemId"] = json!("item-0");
        malformed["changes"] = json!([{"path":"bad"}]);
        cache.observe(&malformed, None);
        assert_eq!(cache.items.len(), CACHE_ITEMS - 1);
    }
}
