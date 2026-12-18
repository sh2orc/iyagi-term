//! One immutable journal read. No user-supplied capture, labels or attempt list.
use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Window {
    version: u32,
    source: CaptureSource,
    collector_id: [u8; 16],
    study: [u8; 16],
    role: Role,
    class: ResourceClass,
    start_ms: u64,
    end_ms: u64,
    target: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    source: CaptureSource,
    collector_id: [u8; 16],
    #[serde(default)]
    routes: Vec<Route>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Route {
    endpoint: String,
    model: String,
    gateway_path: Option<String>,
}

// Only the digest of the configured allowlist enters the journal.
pub(in crate::model_history) fn recording(root: &Path) -> io::Result<(Recording, Vec<ModelKey>)> {
    let config: Config =
        serde_json::from_slice(&read(&root.join("config/capture-source.json"), 65536)?)
            .map_err(|_| invalid())?;
    if config.collector_id == [0; 16]
        || config.routes.len() > 128
        || (config.source == CaptureSource::Operational) == config.routes.is_empty()
    {
        return Err(invalid());
    }
    let mut routes = Vec::new();
    for r in config.routes {
        transport::service_name(&r.endpoint)?;
        if r.model.trim().is_empty() {
            return Err(invalid());
        }
        let key = match r.gateway_path {
            Some(path) if !path.starts_with('/') => return Err(invalid()),
            Some(path) => gateway_key(&r.endpoint, &path, &r.model, false, 0),
            None => key(&r.endpoint, &r.model, 0),
        };
        if routes.contains(&key) {
            return Err(invalid());
        }
        routes.push(key);
    }
    let routes_sha256 = if routes.is_empty() {
        None
    } else {
        Some(Sha256::digest(serde_json::to_vec(&routes)?).into())
    };
    Ok((
        Recording {
            source: config.source,
            collector_id: config.collector_id,
            routes_sha256,
        },
        routes,
    ))
}

pub fn collect_capture(
    root: &Path,
    spec: &Path,
    signing_key: &Path,
    source_key: &Path,
    output: &Path,
) -> io::Result<()> {
    let w: Window = serde_json::from_slice(&read(spec, 8192)?).map_err(|_| invalid())?;
    let signed_at_ms = anchor::now()?;
    if w.version != 1
        || w.end_ms > signed_at_ms
        || signed_at_ms.saturating_sub(w.start_ms) >= MODEL_TTL_MS
    {
        return Err(invalid());
    }
    let (snapshot, history) = Journal::read(root)?;
    let (journal, ids) = history
        .and_then(|h| h.collection_window(w.class, w.start_ms, w.end_ms))
        .ok_or_else(invalid)?;
    if snapshot.damaged
        || match snapshot.recorded {
            Some(r) => {
                r.recording.source != w.source
                    || r.recording.collector_id != w.collector_id
                    || ids.iter().any(|[_, seq]| *seq <= r.after_generation)
            }
            None => w.source != CaptureSource::Synthetic,
        }
    {
        return Err(invalid());
    }
    let collection = if w.source == CaptureSource::Operational {
        let (current, routes) = recording(root)?;
        if snapshot.recorded.is_none_or(|r| r.recording != current)
            || !journal.external_window(&routes)
        {
            return Err(invalid());
        }
        2
    } else {
        1
    };
    let sessions = journal
        .study_sessions(w.start_ms, w.end_ms)
        .ok_or_else(invalid)?;
    let signer = SecretKey::from_bytes(&*key_bytes(signing_key)?);
    let source = SecretKey::from_bytes(&*key_bytes(source_key)?);
    if source.public() == signer.public() {
        return Err(invalid());
    }
    let payload = Payload {
        version: FORMAT,
        source: w.source,
        history: journal.deidentified().ok_or_else(invalid)?,
        analysis_version: Some(ANALYSIS_VERSION),
        mission: None,
    };
    let capture = Envelope {
        sha256: payload.checksum()?,
        payload,
    };
    let units = ids
        .into_iter()
        .map(|[at, seq]| {
            let mut msg = b"iyagi/collected-attempt/v1\0".to_vec();
            msg.extend_from_slice(&w.study);
            msg.extend_from_slice(&at.to_le_bytes());
            msg.extend_from_slice(&seq.to_le_bytes());
            let mut id = [0; 16];
            id.copy_from_slice(&Sha256::digest(source.sign(&msg).to_bytes())[..16]);
            id
        })
        .collect();
    let mut manifest = Manifest {
        collection: Some(collection),
        payload_sha256: capture.sha256,
        study: w.study,
        role: w.role,
        start_ms: w.start_ms,
        end_ms: w.end_ms,
        target: w.target,
        units,
        origin: Some(trust::Origin {
            collector_id: w.collector_id,
            key_id: trust::fingerprint(&signer.public()),
            signed_at_ms,
            sessions,
        }),
    };
    let proof = source::attest_snapshot(&journal, &source, &mut manifest, &capture)?;
    store_signed(output, signer, capture, manifest, Some(proof))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recording_requires_a_leading_slash_for_gateway_routes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir(root.join("config")).unwrap();
        let load = |path: &str| {
            let config = serde_json::json!({
                "collector_id": ([7u8; 16]),
                "source": "operational",
                "routes": [{"endpoint": "https://a.invalid", "model": "test", "gateway_path": path}]
            });
            std::fs::write(root.join("config/capture-source.json"), config.to_string()).unwrap();
            recording(root)
        };
        assert!(load("/v1/messages").is_ok());
        assert!(load("v1/messages").is_err());
        assert!(load("").is_err());
    }

    #[test]
    fn recording_binds_route_list_and_rejects_local_and_unregistered_sources() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir(root.join("config")).unwrap();
        let load = |source: &str, endpoint: &str| {
            let config = serde_json::json!({"collector_id":[7,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15],
                "source":source,"routes":[{"endpoint":endpoint,"model":"test"}]});
            std::fs::write(root.join("config/capture-source.json"), config.to_string()).unwrap();
            recording(root)
        };
        assert!(load("operational", "https://127.0.0.1").is_err());
        assert!(load("synthetic", "https://a.invalid").is_err());
        let a = load("operational", "https://a.invalid").unwrap();
        let b = load("operational", "https://b.invalid").unwrap();
        assert_ne!(a.0.routes_sha256, b.0.routes_sha256);
        assert!(!serde_json::to_string(&a.0).unwrap().contains("a.invalid"));
    }
}
