//! The daemon owns the data directory exclusively. One writer alternates
//! snapshots; neither serialization nor fsync runs under the admission lock.
pub(crate) mod capture;
pub(crate) mod contributors;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex};
use term_core::reservation::{ModelHistory, ModelKey, ModelRevision};
use term_core::ReservationLedger;

const VERSION: u32 = 2;
const MAX_BYTES: u64 = 3 * 1024 * 1024;

pub(crate) fn session_token(id: &str) -> [u8; 16] {
    short(&["writer-session-v1", id])
}

pub(crate) fn proposal_token(id: &str) -> [u8; 16] {
    short(&["proposal-v1", id])
}

fn digest(parts: &[&str]) -> [u8; 32] {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }
    hash.finalize().into()
}

fn short(parts: &[&str]) -> [u8; 16] {
    let mut id = [0; 16];
    id.copy_from_slice(&digest(parts)[..16]);
    id
}

fn route(
    protocol: &str,
    endpoint: &str,
    path: &str,
    model: &str,
    streaming: bool,
    bytes: usize,
) -> ModelKey {
    let origin = reqwest::Url::parse(endpoint)
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_else(|_| endpoint.trim_end_matches('/').to_owned());
    ModelKey::route(
        short(&[protocol, &origin]),
        digest(&[endpoint.trim_end_matches('/'), path, model]),
        streaming,
        bytes,
    )
}

pub(crate) fn gateway_key(
    endpoint: &str,
    target: &str,
    model: &str,
    streaming: bool,
    bytes: usize,
) -> ModelKey {
    let path = target.split('?').next().unwrap_or_default();
    route("messages", endpoint, path, model, streaming, bytes)
}

pub(crate) fn key(endpoint: &str, model: &str, bytes: usize) -> ModelKey {
    route("chat", endpoint, "/chat/completions", model, false, bytes)
}

/// Hash only explicit revision signals. Request ids, dates, tokens and
/// other volatile headers must never become part of the cost identity.
pub(crate) fn headers(headers: &reqwest::header::HeaderMap) -> ModelRevision {
    let read = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty())
            .map(|v| short(&[v]))
    };
    ModelRevision {
        provider: read("x-provider-revision")
            .or_else(|| read("x-provider-version"))
            .or_else(|| read("x-deployment-revision")),
        model: read("x-model-revision")
            .or_else(|| read("x-model-version"))
            .or_else(|| read("x-served-model")),
    }
}

pub(crate) fn response(mut revision: ModelRevision, value: &serde_json::Value) -> ModelRevision {
    let field = |name: &str| value.get(name).and_then(|v| v.as_str()).unwrap_or("");
    if revision.provider.is_none() {
        revision.provider = [
            "provider_revision",
            "provider_version",
            "deployment_revision",
        ]
        .into_iter()
        .map(field)
        .find(|value| !value.is_empty())
        .map(|v| short(&[v]));
    }
    let signals = [
        field("model"),
        field("model_revision"),
        field("system_fingerprint"),
    ];
    if revision.model.is_none() && !field("model_version").is_empty() {
        revision.model = Some(short(&[field("model_version")]));
    }
    if signals.iter().any(|v| !v.is_empty()) {
        let body = short(&signals);
        revision.model = Some(match revision.model {
            Some(header) => {
                let mut combined = [0; 16];
                combined.copy_from_slice(&Sha256::digest([header, body].concat())[..16]);
                combined
            }
            None => body,
        });
    }
    revision
}

pub(crate) fn cost_micros(usage: &serde_json::Value) -> Option<u64> {
    usage
        .get("cost_usd")
        .and_then(|v| v.as_f64())
        .or_else(|| {
            usage
                .get("cost")?
                .as_f64()
                .filter(|_| usage.get("currency").is_none_or(|v| v == "USD"))
        })
        .filter(|cost| (0.0..=1_000_000.0).contains(cost))
        .map(|cost| (cost * 1e6).round() as u64)
}

/// Measure encoded messages without retaining a second copy of the prompt.
pub(crate) fn chat_key(endpoint: &str, model: &str, messages: &serde_json::Value) -> ModelKey {
    struct Size(usize);
    impl io::Write for Size {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0 = self.0.saturating_add(bytes.len());
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut size = Size(0);
    let bytes = serde_json::to_writer(&mut size, messages).map_or(usize::MAX, |_| size.0);
    key(endpoint, model, bytes)
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Recording {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    routes_sha256: Option<[u8; 32]>,
    source: capture::CaptureSource,
    collector_id: [u8; 16],
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Recorded {
    recording: Recording,
    after_generation: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recorded: Option<Recorded>,
    version: u32,
    history: ModelHistory,
    checksum: [u8; 32],
}

fn checksum(history: &ModelHistory, recorded: Option<Recorded>) -> io::Result<[u8; 32]> {
    let bytes = match recorded {
        Some(origin) => serde_json::to_vec(&(VERSION, origin, history))?,
        None => serde_json::to_vec(&(VERSION, history))?,
    };
    Ok(Sha256::digest(bytes).into())
}

struct Journal {
    recorded: Option<Recorded>,
    damaged: bool,
    paths: [PathBuf; 2],
    next: usize,
    saved: u64,
}

impl Journal {
    fn read(root: &Path) -> io::Result<(Self, Option<ModelHistory>)> {
        let paths =
            ["model-history-v2.0.json", "model-history-v2.1.json"].map(|name| root.join(name));
        let mut journal = Self {
            recorded: None,
            damaged: false,
            paths,
            next: 0,
            saved: 0,
        };
        let mut latest = None;
        for (index, path) in journal.paths.iter().enumerate() {
            let file = match std::fs::File::open(path) {
                Ok(file) => file,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let mut bytes = Vec::new();
            file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
            #[derive(Deserialize)]
            struct Header {
                version: u32,
            }
            if serde_json::from_slice::<Header>(&bytes).is_ok_and(|h| h.version != VERSION) {
                return Err(io::Error::other("unsupported model history version"));
            }
            let valid = serde_json::from_slice::<Snapshot>(&bytes).ok().filter(|s| {
                bytes.len() as u64 <= MAX_BYTES
                    && s.version == VERSION
                    && s.history.is_valid()
                    && checksum(&s.history, s.recorded).is_ok_and(|digest| digest == s.checksum)
            });
            let Some(snapshot) = valid else {
                journal.damaged = true;
                tracing::warn!(index, "ignoring damaged model history slot");
                continue;
            };
            if snapshot.history.generation() > journal.saved {
                journal.recorded = snapshot.recorded;
                journal.saved = snapshot.history.generation();
                journal.next = 1 - index;
                latest = Some(snapshot.history);
            }
        }
        Ok((journal, latest))
    }

    fn load(root: &Path, ledger: &ReservationLedger) -> io::Result<Self> {
        let (mut journal, latest) = Self::read(root)?;
        // An opt-in applies only to future completions. A changed recording
        // identity cannot relabel restored synthetic or unclassified history.
        let recording = match capture::study::recording(root) {
            Ok((r, _)) => Some(r),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(_) => {
                tracing::warn!("invalid capture source; operational collection disabled");
                None
            }
        };
        journal.recorded = recording.map(|recording| {
            journal
                .recorded
                .filter(|r| r.recording == recording && !journal.damaged)
                .unwrap_or(Recorded {
                    recording,
                    after_generation: journal.saved,
                })
        });

        if let Some(history) = latest {
            if !ledger.restore_model_history(history) {
                return Err(io::Error::other("model history already initialized"));
            }
        }
        Ok(journal)
    }

    fn save(&mut self, history: ModelHistory) -> io::Result<()> {
        let generation = history.generation();
        if generation <= self.saved {
            return Ok(());
        }
        let snapshot = Snapshot {
            version: VERSION,
            recorded: self.recorded,
            checksum: checksum(&history, self.recorded)?,
            history,
        };
        let bytes = serde_json::to_vec(&snapshot)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(io::Error::other("model history too large"));
        }
        crate::paths::atomic_write(&self.paths[self.next], &bytes)?;
        self.next = 1 - self.next;
        self.saved = generation;
        Ok(())
    }
}

/// Read-only offline evaluation. Do not restore into the live ledger or
/// expire historical captures against the machine's current date.
pub fn replay_model_history(
    root: &Path,
    budget: term_core::AdmissionRequest,
    concurrency: usize,
) -> io::Result<term_core::reservation::ReplayReport> {
    Journal::read(root)?
        .1
        .and_then(|history| history.replay(budget, concurrency))
        .ok_or_else(|| io::Error::other("no valid captured calls or invalid replay limits"))
}

pub(crate) struct Store {
    ledger: ReservationLedger,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    proof_stop: Mutex<Option<mpsc::Sender<()>>>,
    proof_worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Store {
    #[cfg(test)]
    fn open(root: &Path, ledger: &ReservationLedger) -> Self {
        Self::open_watched(root, ledger, vec![])
    }

    pub(crate) fn open_watched(
        root: &Path,
        ledger: &ReservationLedger,
        mut watches: Vec<crate::dispatch_policy::KeyWatch>,
    ) -> Self {
        let (tx, rx) = mpsc::sync_channel(1);
        let source = ledger.clone();
        let worker = Journal::load(root, ledger).and_then(|mut journal| {
            std::thread::Builder::new()
                .name("model-history".into())
                .spawn(move || {
                    // A full channel coalesces bursts. Always take the latest
                    // ledger generation, including a final retry on disconnect.
                    loop {
                        let closing = rx.recv().is_err();
                        if let Err(error) = journal.save(source.model_history()) {
                            tracing::warn!(%error, "model history write failed");
                        }
                        if closing {
                            break;
                        }
                    }
                })
        });
        let worker = match worker {
            Ok(worker) => {
                ledger.set_model_notifier(Some(tx));
                Some(worker)
            }
            Err(error) => {
                tracing::warn!(%error, "using in-memory model history");
                None
            }
        };
        // A slow or unavailable prover must not block local journal commits.
        let (stop, halt) = mpsc::channel();
        let reports = ledger.clone();
        let path = root.to_owned();
        let canaries = !ledger
            .dispatch_policy()
            .canary_snapshots(crate::dispatch_policy::now())
            .is_empty();
        let proof_worker = if watches.is_empty() && !canaries {
            None
        } else {
            std::thread::Builder::new()
                .name("capture-proofs".into())
                .spawn(move || {
                    let save = || {
                        if canaries
                            && crate::dispatch_policy::save_canaries(
                                &path,
                                reports.dispatch_policy(),
                            )
                            .is_err()
                        {
                            tracing::warn!("canary snapshot unavailable");
                        }
                    };
                    while !watches.is_empty() || canaries {
                        watches.retain_mut(crate::dispatch_policy::KeyWatch::refresh);
                        save();
                        if !matches!(
                            halt.recv_timeout(std::time::Duration::from_secs(2)),
                            Err(mpsc::RecvTimeoutError::Timeout)
                        ) {
                            save();
                            break;
                        }
                    }
                })
                .map_err(|e| tracing::warn!(%e,"proof worker unavailable; protected routes closed"))
                .ok()
        };
        Self {
            proof_stop: Mutex::new(Some(stop)),
            proof_worker: Mutex::new(proof_worker),
            ledger: ledger.clone(),
            worker: Mutex::new(worker),
        }
    }

    pub(crate) fn close(&self) {
        self.proof_stop
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some(worker) = self
            .proof_worker
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            let _ = worker.join();
        }
        if let Some(worker) = self.worker.lock().unwrap_or_else(|p| p.into_inner()).take() {
            self.ledger.set_model_notifier(None);
            let _ = worker.join();
        }
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use term_contracts::metrics::PressureLevel;
    use term_core::reservation::{ReservationOptions, ResourceClass, UsageSample, COLD_CALL_BYTES};
    use term_core::{AdmissionConfig, AdmissionHost};

    fn fresh() -> ReservationLedger {
        ReservationLedger::new(AdmissionConfig {
            managed_concurrency: 8,
            logical_cpus: 16,
            telemetry_stale_ms: 3000,
            host_reserve_min_bytes: 1 << 30,
            host_reserve_percent: 15,
            managed_budget_percent: 50,
        })
    }

    const CLASS: ResourceClass = ResourceClass::Writer;
    fn observe(ledger: &ReservationLedger, key: ModelKey) {
        let lease = ledger
            .waiter()
            .with_options(ReservationOptions {
                class: CLASS,
                ..Default::default()
            })
            .acquire_model(key, true, || AdmissionHost {
                total_bytes: 16 << 30,
                available_bytes: Some(12 << 30),
                sample_age_ms: 0,
                reconciliation_required: false,
                pressure: PressureLevel::Normal,
            })
            .unwrap();
        lease.record(Some(UsageSample {
            cpu_ms: 1,
            resident_bytes: 7 << 20,
        }));
    }

    #[test]
    fn concurrent_updates_drain_on_close_and_keep_one_window_per_model() {
        let root = tempfile::tempdir().unwrap();
        let ledger = fresh();
        let store = Store::open(root.path(), &ledger);
        let profile = key("https://private.example", "secret-model", 500);
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    barrier.wait();
                    for _ in 0..16 {
                        observe(&ledger, profile);
                    }
                });
            }
        });
        drop(store);
        assert_eq!(ledger.active_count(), 0);
        let restored = fresh();
        let _store = Store::open(root.path(), &restored);
        let history = restored.model_history();
        assert_eq!(history.generation(), 64);
        let stats = restored.routing_report().providers[0].stats;
        assert_eq!((stats.reservations, stats.completed), (64, 64));
        let json = serde_json::to_value(history).unwrap();
        assert_eq!(json["rows"].as_array().unwrap().len(), 32);
        assert!(!json.to_string().contains("secret-model"));
        assert!(!json.to_string().contains("private.example"));
        assert_eq!(
            ledger.estimate_model(CLASS, profile),
            restored.estimate_model(CLASS, profile)
        );
        assert!(restored.estimate_model(CLASS, profile).reservation_bytes < COLD_CALL_BYTES);
    }

    #[test]
    fn corrupt_checksum_or_partial_write_recovers_previous_generation_then_repairs() {
        for partial in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let ledger = fresh();
            let mut journal = Journal::load(root.path(), &ledger).unwrap();
            let profile = key("example", "model", 100);
            for _ in 0..2 {
                observe(&ledger, profile);
                journal.save(ledger.model_history()).unwrap();
            }
            let path = &journal.paths[1];
            let mut data = std::fs::read(path).unwrap();
            if partial {
                data.truncate(data.len() / 2);
            } else {
                let mut json: serde_json::Value = serde_json::from_slice(&data).unwrap();
                json["history"]["rows"][0]["peak"] = 1.into();
                data = serde_json::to_vec(&json).unwrap();
            }
            std::fs::write(path, data).unwrap();
            let recovered = fresh();
            let store = Store::open(root.path(), &recovered);
            assert_eq!(recovered.model_history().generation(), 1);
            observe(&recovered, profile);
            drop(store);
            let again = fresh();
            Journal::load(root.path(), &again).unwrap();
            assert_eq!(again.model_history().generation(), 2);
            for path in &journal.paths {
                std::fs::write(path, b"{").unwrap();
            }
            let cold = fresh();
            Journal::load(root.path(), &cold).unwrap();
            assert_eq!(cold.model_history().generation(), 0);
            assert_eq!(
                cold.estimate_model(CLASS, profile).reservation_bytes,
                COLD_CALL_BYTES
            );
        }
    }

    #[test]
    fn future_version_is_preserved_and_does_not_prevent_local_learning() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("model-history-v2.0.json");
        let future = br#"{"version":99,"new":true}"#;
        std::fs::write(&path, future).unwrap();
        let ledger = fresh();
        let store = Store::open(root.path(), &ledger);
        observe(&ledger, key("endpoint", "model", 20));
        drop(store);
        assert_eq!(ledger.active_count(), 0);
        assert_eq!(ledger.model_history().generation(), 1);
        assert_eq!(std::fs::read(path).unwrap(), future);
        assert!(!root.path().join("model-history-v2.1.json").exists());
    }

    #[test]
    fn protocol_path_stream_and_revision_signals_partition_costs() {
        let url = "https://example.test";
        let single = gateway_key(url, "/v1/messages", "a", false, 15);
        assert_ne!(single, gateway_key(url, "/v1/messages", "a", true, 15));
        assert_ne!(
            single,
            gateway_key(url, "/v1/messages/count_tokens", "a", false, 15)
        );
        assert_eq!(
            single,
            gateway_key(url, "/v1/messages?beta=1", "a", false, 15)
        );
        assert_ne!(single, key(url, "a", 15));
        let mut headers_in = reqwest::header::HeaderMap::new();
        headers_in.insert("x-provider-revision", "one".parse().unwrap());
        let v1 = headers(&headers_in);
        let data = serde_json::json!({"model":"a", "system_fingerprint":"model1"});
        let first = response(v1, &data);
        assert_ne!(
            first.model,
            response(
                v1,
                &serde_json::json!({"model":"a", "system_fingerprint":"model2"})
            )
            .model
        );
        headers_in.insert("x-provider-revision", "two".parse().unwrap());
        assert_ne!(
            first.provider,
            response(headers(&headers_in), &data).provider
        );
    }

    #[test]
    fn automatic_deployment_versions_ignore_volatile_request_ids() {
        let mut values = reqwest::header::HeaderMap::new();
        values.insert("x-deployment-revision", "release-a".parse().unwrap());
        let a = headers(&values);
        assert!(a.provider.is_some());
        values.insert("x-request-id", "opaque".parse().unwrap());
        assert_eq!(headers(&values), a);
        values.insert("x-deployment-revision", "release-b".parse().unwrap());
        assert_ne!(headers(&values), a);
        let b = response(
            ModelRevision::default(),
            &serde_json::json!({"provider_version":"release-b","model_version":"v2"}),
        );
        assert_eq!(headers(&values).provider, b.provider);
        assert!(b.model.is_some());
        assert_eq!(
            cost_micros(&serde_json::json!({"cost":3,"currency":"EUR"})),
            None
        );
    }

    #[test]
    fn selector_and_encoded_input_boundaries_invalidate_prior_cost() {
        let messages = serde_json::json!(["newline\n".repeat(120)]);
        let profile = chat_key("url/", "a", &messages);
        assert_eq!(
            profile,
            key("url", "a", serde_json::to_vec(&messages).unwrap().len())
        );
        assert_ne!(profile, key("url", "a", 1024));
        assert_ne!(profile, chat_key("url", "b", &messages));
        assert_ne!(profile, chat_key("other", "a", &messages));
        assert_ne!(key("ab", "c", 1), key("a", "bc", 1));
    }
}
