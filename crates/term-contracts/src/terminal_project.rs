//! Terminal layout metadata only. Binary chunks fit the 64 KiB control frame.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum TerminalProjectRequest {
    List {},
    Read {
        id: String,
        revision: String,
        offset: u32,
    },
    Write {
        id: String,
        name: String,
        revision: Option<String>,
        upload: String,
        offset: u32,
        data_b64: String,
        complete: bool,
    },
    Delete {
        id: String,
        revision: String,
    },
    Trash {
        id: String,
        revision: String,
    },
    Restore {
        id: String,
        revision: String,
    },
    Claimed {
        except: String,
        keys: Vec<String>,
    },
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TerminalProject {
    pub id: String,
    pub name: String,
    pub revision: String,
    pub tabs: u32,
    pub bytes: u32,
    pub updated_ms: f64,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DeletedProject {
    pub id: String,
    pub revision: String,
    pub name: String,
    pub expires_ms: f64,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum TerminalProjectResult {
    List {
        projects: Vec<TerminalProject>,
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deleted: Option<Vec<DeletedProject>>,
    },
    Chunk {
        data_b64: String,
    },
    Pending,
    Saved {
        revision: String,
    },
    Deleted,
    Claimed {
        keys: Vec<String>,
    },
}

#[test]
fn project_contract_does_not_accept_commands_or_blind_deletes() {
    for bad in [
        r#"{"action":"list","env":{}}"#,
        r#"{"action":"delete","id":"x"}"#,
        r#"{"action":"read","id":"x","revision":"r","offset":-1}"#,
    ] {
        assert!(serde_json::from_str::<TerminalProjectRequest>(bad).is_err());
    }
}
