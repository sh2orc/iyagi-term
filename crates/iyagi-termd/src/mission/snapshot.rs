//! Mission snapshot pagination with the per-connection cache (01 §4):
//! at most 2 snapshots per connection, 8 MiB each, 60 s TTL; pages of ≤50
//! entities that must fit one frame; cursors bind to their snapshot.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{json, Value};
use term_contracts::ids::{ConnectionId, U64String};
use term_contracts::mission::rpc::MissionSnapshotParams;
use term_contracts::mission::types::{Entity, Id, SnapshotPage};
use term_contracts::mission::{MissionErrorCode, MissionRpcError};
use term_contracts::rpc::MAX_FRAME_BYTES;
use term_storage::mission::types::MissionSnapshotData;
use term_storage::Storage;

use super::service::MissionService;

/// defaults.json snapshot budget knobs.
const MAX_PER_CONNECTION: usize = 2;
const TTL: std::time::Duration = std::time::Duration::from_secs(60);
const MAX_SNAPSHOT_BYTES: usize = 8 * 1024 * 1024;
const PAGE_ITEMS: usize = 50;
/// Envelope + page wrapper slack reserved under the frame cap.
const ENVELOPE_RESERVE: usize = 512;
/// Largest record that fits one response.
pub(super) const MAX_RECORD_BYTES: usize = MAX_FRAME_BYTES - ENVELOPE_RESERVE;
/// Record text in one part. JSON escaping at most doubles it, so a part always fits one frame.
const PART_BYTES: usize = 24 * 1024;

struct CachedSnapshot {
    snapshot_id: Id,
    mission_id: Id,
    entities: Vec<Entity>,
    at_seq: u64,
    revision: u64,
    created_at: std::time::Instant,
    expires_at: String,
}

#[derive(Default)]
pub struct SnapshotCache {
    per_connection: Mutex<HashMap<ConnectionId, Vec<CachedSnapshot>>>,
}

impl SnapshotCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Connection close releases its cached snapshots (01 §4).
    pub fn drop_connection(&self, conn: &ConnectionId) {
        self.per_connection
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(conn);
    }

    pub fn page(
        &self,
        storage: &Storage,
        conn: &ConnectionId,
        params: &MissionSnapshotParams,
    ) -> Result<Value, MissionRpcError> {
        let now = std::time::Instant::now();
        if let Some(snapshot_id) = &params.snapshot_id {
            return self.page_from_cache(conn, snapshot_id, params, now);
        }
        if params.cursor.is_some() {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidArgument,
                "a cursor requires its snapshot_id",
            ));
        }
        let expires_at = expiry_string();
        let materialized = storage
            .mission_snapshot(&params.mission_id)
            .map_err(MissionService::store_error)?
            .ok_or_else(|| {
                MissionRpcError::new(
                    MissionErrorCode::NotFound,
                    format!("mission {} not found", params.mission_id),
                )
            })?;
        let MissionSnapshotData {
            mission_id,
            revision,
            event_seq,
            entities,
        } = materialized;
        // Oversized projections are never cached (01 §3: a projection the
        // frame could not paginate must not be stored in the first place);
        // the first page still serves the head honestly.
        let total_bytes: usize = entities.iter().map(encoded_len).sum();
        let cached = CachedSnapshot {
            snapshot_id: Id::generate(),
            mission_id,
            entities,
            at_seq: event_seq,
            revision,
            created_at: now,
            expires_at,
        };
        let page = encode_page(&cached, 0, 0)?;
        if total_bytes <= MAX_SNAPSHOT_BYTES {
            let mut guard = self
                .per_connection
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let entries = guard.entry(conn.clone()).or_default();
            entries.retain(|entry| now.duration_since(entry.created_at) < TTL);
            while entries.len() >= MAX_PER_CONNECTION {
                entries.remove(0);
            }
            entries.push(cached);
        }
        Ok(page)
    }

    fn page_from_cache(
        &self,
        conn: &ConnectionId,
        snapshot_id: &Id,
        params: &MissionSnapshotParams,
        now: std::time::Instant,
    ) -> Result<Value, MissionRpcError> {
        let mut guard = self
            .per_connection
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(entries) = guard.get_mut(conn) else {
            return Err(expired(snapshot_id));
        };
        entries.retain(|entry| now.duration_since(entry.created_at) < TTL);
        let Some(position) = entries
            .iter()
            .position(|entry| &entry.snapshot_id == snapshot_id)
        else {
            return Err(expired(snapshot_id));
        };
        let entry = &entries[position];
        if entry.mission_id != params.mission_id {
            // A cursor/snapshot used against another mission (01 §4).
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidArgument,
                format!("snapshot {snapshot_id} belongs to another mission"),
            ));
        }
        // `index`, or `index:offset` inside a record sent in parts.
        let raw = params.cursor.as_deref().unwrap_or("0");
        let (index, part) = raw.split_once(':').unwrap_or((raw, "0"));
        let (Ok(offset), Ok(part)) = (index.parse::<usize>(), part.parse::<usize>()) else {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidArgument,
                "cursor is not a page index",
            ));
        };
        if offset > entry.entities.len() {
            return Err(MissionRpcError::new(
                MissionErrorCode::InvalidArgument,
                "cursor points past the snapshot",
            ));
        }
        encode_page(entry, offset, part)
    }
}

/// One piece of a record over one frame, which older daemons could save (01 §3): its JSON text
/// from `offset`, and `part_cursor` for the next piece or, on the last one, `next_cursor`.
/// These pages carry no record list, so a client that cannot join the pieces fails instead of
/// showing the other records as if they were all.
pub(super) fn record_part(
    record: &impl Serialize,
    offset: usize,
    part_cursor: impl Fn(usize) -> String,
    next_cursor: Option<String>,
) -> Result<Value, MissionRpcError> {
    let text = serde_json::to_string(record)
        .map_err(|e| MissionRpcError::new(MissionErrorCode::Internal, e.to_string()))?;
    let end = text.floor_char_boundary(offset.saturating_add(PART_BYTES));
    let part = text.get(offset..end).ok_or_else(|| {
        MissionRpcError::new(
            MissionErrorCode::InvalidArgument,
            "cursor points outside the record",
        )
    })?;
    Ok(if end < text.len() {
        json!({"part": part, "offset": offset, "part_cursor": part_cursor(end)})
    } else {
        json!({"part": part, "offset": offset, "next_cursor": next_cursor})
    })
}

fn encode_page(
    cached: &CachedSnapshot,
    index: usize,
    offset: usize,
) -> Result<Value, MissionRpcError> {
    let page = build_page(cached, index);
    let mut value = serde_json::to_value(&page).unwrap_or(Value::Null);
    // Only a record that alone exceeds the frame leaves a page before the end empty.
    if let (true, Some(entity)) = (page.entities.is_empty(), cached.entities.get(index)) {
        let next = index + 1;
        let part = record_part(
            entity,
            offset,
            |end| format!("{index}:{end}"),
            (next < cached.entities.len()).then(|| next.to_string()),
        )?;
        if let (Value::Object(page), Value::Object(part)) = (&mut value, part) {
            page.remove("entities");
            page.remove("next_cursor");
            page.extend(part);
        }
    }
    Ok(value)
}

fn expired(snapshot_id: &Id) -> MissionRpcError {
    MissionRpcError::new(
        MissionErrorCode::SnapshotExpired,
        format!("snapshot {snapshot_id} expired or unknown; request a fresh snapshot (snapshot_id: null)"),
    )
}

fn expiry_string() -> String {
    // Display-only wall-clock estimate for the client; correctness rides on
    // the daemon-side TTL check above.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let expires = now + TTL;
    term_storage::time::iso8601_from_unix(expires.as_secs() as i64, expires.subsec_millis())
}

pub(super) fn encoded_len(record: &impl Serialize) -> usize {
    serde_json::to_vec(record)
        .map(|bytes| bytes.len())
        .unwrap_or(0)
}

fn build_page(cached: &CachedSnapshot, offset: usize) -> SnapshotPage {
    // Fill pages up to PAGE_ITEMS entities while the encoded page fits the
    // frame budget (01 §3: shrink the page rather than fail the snapshot).
    let mut end = offset;
    let mut budget = MAX_RECORD_BYTES;
    while end < cached.entities.len() && end - offset < PAGE_ITEMS {
        let cost = encoded_len(&cached.entities[end]);
        if cost > budget {
            break;
        }
        budget -= cost;
        end += 1;
    }
    let next_cursor = if end < cached.entities.len() {
        Some(end.to_string())
    } else {
        None
    };
    SnapshotPage {
        snapshot_id: cached.snapshot_id.clone(),
        mission_id: cached.mission_id.clone(),
        at_seq: U64String::new(cached.at_seq).expect("fits SQLite bound"),
        revision: U64String::new(cached.revision).expect("fits SQLite bound"),
        entities: cached.entities[offset..end].to_vec(),
        next_cursor,
        expires_at: cached.expires_at.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn cached_pages_keep_the_original_expiry_without_extending_the_ttl() {
        let cache = SnapshotCache::new();
        let conn = ConnectionId::generate();
        let created_at = Instant::now();
        let cached = CachedSnapshot {
            snapshot_id: Id::generate(),
            mission_id: Id::generate(),
            entities: vec![],
            at_seq: 1,
            revision: 1,
            created_at,
            expires_at: "2026-01-01T00:01:00.000Z".into(),
        };
        let first = build_page(&cached, 0);
        let params = MissionSnapshotParams {
            mission_id: first.mission_id,
            snapshot_id: Some(first.snapshot_id.clone()),
            cursor: Some("0".into()),
        };
        cache
            .per_connection
            .lock()
            .unwrap()
            .insert(conn.clone(), vec![cached]);
        let read = |seconds| {
            cache.page_from_cache(
                &conn,
                &first.snapshot_id,
                &params,
                created_at + Duration::from_secs(seconds),
            )
        };
        assert_eq!(read(59).unwrap()["expires_at"], first.expires_at);
        assert_eq!(
            read(60).unwrap_err().code,
            MissionErrorCode::SnapshotExpired
        );
    }
}
