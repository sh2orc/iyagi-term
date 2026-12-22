//! Input provenance. Terminal input that arrives over a connection is counted per minute and
//! terminal — a person at this computer, or a paired device — and saved as one row a minute per
//! source. The text itself is never kept: a password someone types must not outlive the screen.
//!
//! A minute is written once a later minute has begun somewhere, so the row for a minute that is
//! still running lags by at most one idle period.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::Value;
use term_contracts::ids::{SessionId, WorkloadId};
use term_storage::{InputOrigin, InputSource, Storage};

use super::Origin;
use crate::state::DaemonState;

const MINUTE_MS: u64 = 60_000;

/// One terminal and one source of input.
#[derive(Clone, PartialEq, Eq, Hash)]
struct Source {
    session_id: SessionId,
    workload_id: WorkloadId,
    /// The paired device that sent it; `None` for a person at this computer.
    remote_device: Option<String>,
}

#[derive(Clone)]
struct Count {
    minute_ms: u64,
    inputs: u32,
    bytes: u64,
}

#[derive(Default)]
struct Counts(HashMap<Source, Count>);

impl Counts {
    /// Count one input of `bytes` bytes and return the minutes that are over.
    fn note(&mut self, source: Source, bytes: u64, now_ms: u64) -> Vec<(Source, Count)> {
        let minute_ms = now_ms / MINUTE_MS * MINUTE_MS;
        let mut finished: Vec<_> = self
            .0
            .iter()
            .filter(|(_, count)| count.minute_ms < minute_ms)
            .map(|(source, count)| (source.clone(), count.clone()))
            .collect();
        for (source, _) in &finished {
            self.0.remove(source);
        }
        let count = self.0.entry(source).or_insert(Count {
            minute_ms,
            inputs: 0,
            bytes: 0,
        });
        count.inputs = count.inputs.saturating_add(1);
        count.bytes = count.bytes.saturating_add(bytes);
        finished.sort_by_key(|left| left.1.minute_ms);
        finished
    }

    /// Every counted minute, the running one included, oldest first.
    fn take_all(&mut self) -> Vec<(Source, Count)> {
        let mut all: Vec<_> = self.0.drain().collect();
        all.sort_by_key(|(_, count)| count.minute_ms);
        all
    }
}

static COUNTS: OnceLock<Mutex<Counts>> = OnceLock::new();

fn counts() -> std::sync::MutexGuard<'static, Counts> {
    COUNTS
        .get_or_init(|| Mutex::new(Counts::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Write counted minutes to the ledger. A minute that cannot be written is dropped with a
/// note in the log: it is only a count, and the next one repeats the attempt.
fn write(storage: &Storage, rows: Vec<(Source, Count)>) {
    for (source, count) in rows {
        let row = InputSource {
            minute_ms: count.minute_ms,
            origin: if source.remote_device.is_some() {
                InputOrigin::Remote
            } else {
                InputOrigin::Local
            },
            device_id: source.remote_device,
            session_id: source.session_id,
            workload_id: source.workload_id,
            inputs: count.inputs,
            bytes: count.bytes,
        };
        if let Err(error) = storage.record_input_source(row) {
            tracing::debug!(%error, "input ledger write failed");
        }
    }
}

/// Bytes in a base64 body, padding included.
fn decoded_bytes(data: &str) -> u64 {
    let padding = u64::from(data.ends_with('=')) + u64::from(data.ends_with("=="));
    (data.len() as u64).div_ceil(4) * 3 - padding
}

/// Count one `session.input` request and save the minutes that are over.
pub(super) fn note(state: &Arc<DaemonState>, params: &Value, origin: &Origin) {
    let session = params.get("session_id").and_then(Value::as_str);
    let data = params.get("data_b64").and_then(Value::as_str);
    let (Some(session), Some(data)) = (session, data) else {
        return;
    };
    let Ok(session_id) = SessionId::parse(session) else {
        return;
    };
    let Some(workload_id) = state
        .session(&session_id)
        .map(|session| session.workload_id.clone())
    else {
        return;
    };
    let source = Source {
        session_id,
        workload_id,
        remote_device: match origin {
            Origin::Local => None,
            Origin::Remote { device_id } => Some(device_id.to_string()),
        },
    };
    let now_ms = crate::remote::wall_now_ms();
    let finished = counts().note(source, decoded_bytes(data), now_ms);
    let storage = Arc::clone(&state.storage);
    tokio::task::spawn_blocking(move || write(&storage, finished));
}

/// The daemon is about to report the totals: write every counted minute now, the running
/// one included. Later inputs of that minute start a new row; the report adds rows up.
pub(crate) fn flush(storage: &Storage) {
    write(storage, counts().take_all());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(device: Option<&str>) -> Source {
        Source {
            session_id: SessionId::generate(),
            workload_id: WorkloadId::generate(),
            remote_device: device.map(str::to_string),
        }
    }

    #[test]
    fn inputs_add_up_inside_a_minute_and_the_minute_is_written_once_it_is_over() {
        let mut counts = Counts::default();
        let local = source(None);
        let phone = source(Some("phone"));
        let t0 = 1_700_000_640_000;
        assert!(counts.note(local.clone(), 3, t0 + 1).is_empty());
        assert!(counts.note(phone.clone(), 5, t0 + 2).is_empty());
        assert!(counts.note(local.clone(), 7, t0 + 59_999).is_empty());

        // The next minute begins: both finished minutes come back, oldest first.
        let finished = counts.note(local.clone(), 1, t0 + MINUTE_MS);
        assert_eq!(finished.len(), 2);
        let by_device = |device: Option<&str>| {
            finished
                .iter()
                .find(|(source, _)| source.remote_device.as_deref() == device)
                .map(|(_, count)| count.clone())
                .expect("finished minute")
        };
        let local_count = by_device(None);
        assert_eq!(
            (local_count.minute_ms, local_count.inputs, local_count.bytes),
            (t0, 2, 10)
        );
        let phone_count = by_device(Some("phone"));
        assert_eq!(
            (phone_count.minute_ms, phone_count.inputs, phone_count.bytes),
            (t0, 1, 5)
        );

        // The new minute keeps counting where the finished one stopped.
        assert!(counts.note(local.clone(), 2, t0 + MINUTE_MS + 5).is_empty());
        let finished = counts.note(local, 1, t0 + 2 * MINUTE_MS);
        assert_eq!(finished.len(), 1);
        assert_eq!((finished[0].1.inputs, finished[0].1.bytes), (2, 3));
    }

    /// A report of the totals hands over the running minute too, then counts start anew.
    #[test]
    fn a_flush_hands_over_the_running_minute_and_empties_the_counts() {
        let mut counts = Counts::default();
        let local = source(None);
        let phone = source(Some("phone"));
        counts.note(local.clone(), 4, 1_000);
        counts.note(phone, 6, 2_000);
        let rows = counts.take_all();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().map(|(_, count)| count.bytes).sum::<u64>(), 10);
        assert!(counts.take_all().is_empty());
        // More input in the same minute is counted from zero; the report adds the rows.
        counts.note(local, 3_000, 1_000);
        let again = counts.take_all();
        assert_eq!(
            (again.len(), again[0].1.inputs, again[0].1.bytes),
            (1, 1, 3_000)
        );
    }

    #[test]
    fn base64_length_counts_the_decoded_bytes() {
        assert_eq!(decoded_bytes("YWJj"), 3);
        assert_eq!(decoded_bytes("YQ=="), 1);
        assert_eq!(decoded_bytes("YWI="), 2);
        assert_eq!(decoded_bytes(""), 0);
    }
}
