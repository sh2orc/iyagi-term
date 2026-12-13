//! Terminal command library. An execution references only a daemon-issued
//! preview. Rendered variable values never belong in a saved entry.
use crate::ids::SessionId;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use ts_rs::TS;

#[derive(Clone, Copy, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PaletteScope {
    Templates,
    Recent,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum PaletteRequest {
    Search {
        scope: PaletteScope,
        query: String,
        offset: u32,
        limit: u32,
    },
    Save {
        name: String,
        pattern: String,
        pinned: bool,
    },
    Pin {
        id: String,
        pinned: bool,
    },
    Delete {
        id: String,
    },
    Preview {
        session_id: SessionId,
        name: String,
        pattern: String,
        values: BTreeMap<String, String>,
    },
    Execute {
        session_id: SessionId,
        ticket: String,
        risk_confirmed: bool,
    },
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PaletteOutcome {
    Sent,
    Blocked,
    Unsent,
    Uncertain,
}

#[derive(Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PaletteEntry {
    pub id: String,
    pub name: String,
    pub pattern: String,
    pub pinned: bool,
    pub at_ms: u64,
    pub outcome: Option<PaletteOutcome>,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum PaletteResult {
    Page {
        entries: Vec<PaletteEntry>,
        total: u32,
    },
    Saved {
        id: String,
    },
    Preview {
        ticket: String,
        command: String,
        high_risk: bool,
    },
    Execution {
        outcome: PaletteOutcome,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn palette_execution_cannot_supply_or_substitute_a_command() {
        let req = json!({"action":"execute","session_id":SessionId::generate(),"ticket":"t","risk_confirmed":false});
        assert!(from_value::<PaletteRequest>(req.clone()).is_ok());
        for key in ["ticket", "risk_confirmed", "session_id"] {
            let mut bad = req.clone();
            bad.as_object_mut().unwrap().remove(key);
            assert!(from_value::<PaletteRequest>(bad).is_err());
        }
        let mut bad = req;
        bad["command"] = json!("different");
        assert!(from_value::<PaletteRequest>(bad).is_err());
    }
}
