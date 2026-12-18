//! Validate references without opening sessions or interpreting terminal output.
use super::{invalid, safe, RpcError};
use serde_json::Value;
use std::collections::HashSet;

fn id(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| safe(s, 256) && !matches!(*s, "__proto__" | "constructor" | "prototype"))
}
fn only(v: &Value, keys: &str) -> bool {
    v.as_object().is_some_and(|obj| {
        obj.keys()
            .all(|key| keys.split_ascii_whitespace().any(|s| s == key))
    })
}
fn optional_text(v: &Value) -> bool {
    v.is_null() || v.as_str().is_some_and(|s| safe(s, 4096))
}

fn environment(v: &Value) -> bool {
    v.is_null()
        || v.as_object().is_some_and(|m| {
            m.iter().all(|(k, v)| match k.as_str() {
                "TERM" => matches!(
                    v.as_str(),
                    Some("xterm-256color" | "xterm" | "vt100" | "dumb")
                ),
                "COLORTERM" => matches!(v.as_str(), Some("truecolor" | "24bit")),
                "LANG" | "LC_CTYPE" | "LC_ALL" => v.as_str().is_some_and(|s| {
                    let lang = s
                        .strip_suffix(".UTF-8")
                        .or_else(|| s.strip_suffix(".utf8"))
                        .unwrap_or(s);
                    matches!(lang, "C" | "POSIX")
                        || (lang.len() == 5
                            && lang.as_bytes()[2] == b'_'
                            && lang
                                .bytes()
                                .enumerate()
                                .all(|(i, c)| i == 2 || c.is_ascii_alphabetic()))
                }),
                _ => false,
            })
        })
}

fn resume(v: &Value) -> bool {
    v.is_null()
        || (only(v, "agent agentSessionId cwd program title recordId")
            && matches!(
                v["agent"].as_str(),
                Some("claude" | "codex" | "kimi" | "mcode" | "opencode")
            )
            && id(&v["agentSessionId"]).is_some_and(|s| {
                s.len() <= 128
                    && s.as_bytes()[0].is_ascii_alphanumeric()
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
            })
            && v["cwd"].is_string()
            && v["program"].is_null()
            && ["cwd", "title", "recordId"]
                .iter()
                .all(|k| optional_text(&v[*k])))
}

const PANE_FIELDS: &str = "leafId viewId hostId sessionId workloadId title cwd resume environment
    scrollOffset backgroundColor reservedPlacement reservedArchitecture reservedCpuSlots
    reservedGpu reservedMemoryBytes reservedDiskBytes reservedLaunchUncertain usage error phase flowBlocked";
const UNCERTAIN: &str = "Reserved shell outcome is unknown. Check the host's existing terminals before starting another shell.";

fn background(value: &Value) -> bool {
    value.is_null()
        || value.as_str().is_some_and(|s| {
            s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
        })
}

// The encoded placement mode is part of the reservation. Accepting a missing
// prerequisite would silently downgrade a pane on its next launch.
fn placement(p: &Value) -> bool {
    let mode = &p["reservedPlacement"];
    let gpu = p["reservedGpu"] == true;
    let cpu = !p["reservedCpuSlots"].is_null();
    let memory = !p["reservedMemoryBytes"].is_null();
    let disk = !p["reservedDiskBytes"].is_null();
    let architecture = !p["reservedArchitecture"].is_null();
    let uncertain = p["reservedLaunchUncertain"] == true;
    if (architecture
        && !matches!(
            p["reservedArchitecture"].as_str(),
            Some("aarch64" | "x86_64")
        ))
        || (cpu && !matches!(p["reservedCpuSlots"].as_u64(), Some(1..=1024)))
        || ["reservedGpu", "reservedLaunchUncertain"]
            .iter()
            .any(|k| !p[*k].is_null() && p[*k] != true)
        || ["reservedDiskBytes", "reservedMemoryBytes"]
            .iter()
            .any(|k| !p[*k].is_null() && !matches!(p[*k].as_u64(), Some(1..=9007199254740991)))
    {
        return false;
    }
    if mode.is_null() || mode == false {
        return !(architecture || cpu || memory || disk || gpu || uncertain);
    }
    if disk {
        mode == if gpu {
            "gpu-journal-disk-bytes-v1"
        } else {
            "journal-disk-bytes-v1"
        }
    } else if memory {
        mode == if gpu {
            "gpu-memory-bytes-v1"
        } else {
            "memory-bytes-v1"
        }
    } else if gpu {
        mode == "gpu-v1"
    } else if cpu {
        mode == "cpu-slots-v1"
    } else {
        mode == true
    }
}

#[derive(Default)]
struct References {
    nodes: HashSet<String>,
    views: HashSet<String>,
    sessions: HashSet<String>,
}

impl References {
    fn visit(&mut self, node: &Value, panes: &Value, depth: usize) -> Option<()> {
        let key = id(&node["id"])?;
        if depth > 16 || !self.nodes.insert(key.to_owned()) {
            return None;
        }
        if node["kind"] == "split" {
            let ratio = node["ratio"].as_f64()?;
            if !only(node, "kind id axis ratio first second")
                || !matches!(node["axis"].as_str(), Some("row" | "column"))
                || ratio <= 0.0
                || ratio >= 1.0
            {
                return None;
            }
            self.visit(&node["first"], panes, depth + 1)?;
            return self.visit(&node["second"], panes, depth + 1);
        }
        let p = &panes[key];
        if node["kind"] != "leaf"
            || !only(node, "kind id session_id view_id host_id")
            || !only(p, PANE_FIELDS)
            || p["leafId"] != key
            || p["viewId"] != node["view_id"]
            || p["sessionId"] != node["session_id"]
            || p["hostId"] != node["host_id"]
            || !self.views.insert(id(&p["viewId"])?.to_owned())
            || !safe(p["title"].as_str()?, 4096)
            || !optional_text(&p["cwd"])
            || !resume(&p["resume"])
            || !environment(&p["environment"])
            || (!p["scrollOffset"].is_null() && p["scrollOffset"].as_u64()? > 1_000_000)
            || !p["usage"].is_null()
            || (!p["error"].is_null() && p["error"] != UNCERTAIN)
            || p["flowBlocked"] != false
            || !matches!(p["phase"].as_str(), Some("replaying" | "exited" | "failed"))
            || !background(&p["backgroundColor"])
            || !placement(p)
        {
            return None;
        }
        let host = if p["hostId"].is_null() {
            "local"
        } else {
            id(&p["hostId"])?
        };
        if p["sessionId"].is_null() {
            return (p["workloadId"].is_null()
                && (!p["resume"].is_null() || p["reservedLaunchUncertain"] == true))
                .then_some(());
        }
        id(&p["workloadId"])?;
        self.sessions
            .insert(serde_json::to_string(&(host, id(&p["sessionId"])?)).ok()?)
            .then_some(())
    }
}

pub(super) struct Layout {
    pub raw: Vec<u8>,
    pub tabs: usize,
    pub sessions: HashSet<String>,
}

fn parse(raw: &[u8]) -> Option<Layout> {
    let layout: Value = serde_json::from_slice(raw).ok()?;
    let tabs = layout["tabs"].as_array()?;
    let panes = &layout["panes"];
    if layout["version"] != 3
        || !only(&layout, "version tabs panes activeTabId focusedLeafId")
        || tabs.len() > 1024
        || panes.as_object()?.len() > 1024
    {
        return None;
    }
    let mut refs = References::default();
    let mut ids = HashSet::new();
    let mut missions = HashSet::new();
    let mut agents = HashSet::new();
    for tab in tabs {
        if !ids.insert(id(&tab["id"])?) {
            return None;
        }
        match tab["kind"].as_str()? {
            "terminal"
                if only(tab, "kind id title root titleEdited")
                    && (tab["titleEdited"].is_null() || tab["titleEdited"].is_boolean()) =>
            {
                // workspaceStorage bounds user-entered titles by the whole checkpoint.
                let limit = if tab["titleEdited"] == true {
                    super::MAX
                } else {
                    4096
                };
                if !safe(tab["title"].as_str()?, limit) {
                    return None;
                }
                let count = refs.views.len();
                if !tab["root"].is_null() {
                    refs.visit(&tab["root"], panes, 0)?;
                }
                if refs.views.len() - count > 10 {
                    return None;
                }
            }
            "mission"
                if only(tab, "kind id missionId") && missions.insert(id(&tab["missionId"])?) => {}
            "agent-view"
                if only(tab, "kind id missionId taskId")
                    && id(&tab["missionId"]).is_some()
                    && agents.insert(id(&tab["taskId"])?) => {}
            _ => return None,
        }
    }
    let valid = refs.views.len() == panes.as_object()?.len()
        && (layout["activeTabId"].is_null() || ids.contains(id(&layout["activeTabId"])?))
        && (layout["focusedLeafId"].is_null()
            || panes.get(id(&layout["focusedLeafId"])?).is_some());
    if !valid {
        return None;
    }
    // Re-serialize the validated value. Duplicate JSON keys and whitespace
    // must never introduce unvalidated data into durable storage.
    let raw = serde_json::to_vec(&layout).ok()?;
    (raw.len() <= super::MAX).then_some(Layout {
        raw,
        tabs: tabs.len(),
        sessions: refs.sessions,
    })
}

pub(super) fn validate(raw: &[u8]) -> Result<Layout, RpcError> {
    parse(raw).ok_or_else(invalid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> Value {
        let leaf = json!({"kind":"leaf","id":"leaf","session_id":"s","view_id":"v"});
        json!({
            "version": 3,
            "tabs": [{"kind":"terminal","title":"Work","id":"t","root":leaf}],
            "activeTabId": "t", "focusedLeafId": "leaf",
            "panes": {"leaf": {
                "leafId":"leaf", "sessionId":"s", "viewId":"v", "workloadId":"w",
                "title":"zsh", "cwd":"/project", "phase":"replaying", "flowBlocked":false,
                "environment":{"LANG":"ko_KR.UTF-8"}, "scrollOffset":17
            }}
        })
    }

    #[test]
    fn switching_projects_preserves_a_long_user_edited_tab_title() {
        let mut state = fixture();
        let title = "작업".repeat(700);
        state["tabs"][0]["title"] = json!(title);
        assert!(validate(&serde_json::to_vec(&state).unwrap()).is_err());
        state["tabs"][0]["titleEdited"] = json!(true);
        let saved = validate(&serde_json::to_vec(&state).unwrap()).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&saved.raw).unwrap(), state);

        state["tabs"][0]["title"] = json!(format!("{title} token=private"));
        assert!(validate(&serde_json::to_vec(&state).unwrap()).is_err());
        state["tabs"][0]["title"] = json!("a".repeat(super::super::MAX));
        assert!(validate(&serde_json::to_vec(&state).unwrap()).is_err());
    }

    #[test]
    fn projects_keep_kimi_and_mcode_resume_ids_without_executables() {
        for (agent, id) in [("kimi", "session_123"), ("mcode", "mvs_123")] {
            let mut state = fixture();
            state["panes"]["leaf"]["resume"] = json!({
                "agent":agent, "agentSessionId":id, "cwd":"/project", "program":null
            });
            assert!(parse(&serde_json::to_vec(&state).unwrap()).is_some());
            state["panes"]["leaf"]["resume"]["agentSessionId"] = json!("--continue");
            assert!(parse(&serde_json::to_vec(&state).unwrap()).is_none());
        }
    }

    #[test]
    fn private_or_damaged_metadata_is_rejected_before_commit() {
        let raw = fixture();
        assert_eq!(
            validate(&serde_json::to_vec(&raw).unwrap())
                .unwrap()
                .sessions
                .len(),
            1
        );
        for (key, value) in [
            ("environment", json!({"API_KEY":"private"})),
            ("environment", json!({"LANG":"private"})),
            ("scrollOffset", json!(-1)),
            ("title", json!("token=private")),
            ("cwd", json!("https://u:pw@example.org")),
            ("viewId", json!("other")),
            ("output", json!("private")),
        ] {
            let mut bad = fixture();
            bad["panes"]["leaf"][key] = value;
            assert!(parse(&serde_json::to_vec(&bad).unwrap()).is_none(), "{key}");
        }
        let mut duplicate = fixture();
        let mut other = duplicate["tabs"][0].clone();
        other["id"] = json!("different");
        duplicate["tabs"].as_array_mut().unwrap().push(other);
        assert!(parse(&serde_json::to_vec(&duplicate).unwrap()).is_none());
    }
}
