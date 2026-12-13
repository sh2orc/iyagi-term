//! P2-12 uses synthetic class windows and a loopback freshness service.
use super::*;
#[path = "quorum_tls.rs"]
mod tls;
use iyagi_termd_lib::{validate_witnessed_study, witness_registry};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;

fn id(k: &iroh::SecretKey) -> [u8; 32] {
    Sha256::digest(k.public().as_bytes()).into()
}

fn exchange(listener: &TcpListener, response: impl FnOnce(&[u8]) -> Vec<u8>) {
    let (mut s, _) = listener.accept().unwrap();
    s.set_nonblocking(false).unwrap();
    s.set_read_timeout(Some(std::time::Duration::from_secs(3)))
        .unwrap();
    let mut buf = BufReader::new(&s);
    let mut len = 0;
    loop {
        let mut line = String::new();
        assert!(buf.read_line(&mut line).unwrap() > 0);
        if line == "\r\n" {
            break;
        }
        if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            len = v.trim().parse().unwrap();
        }
    }
    let mut msg = vec![0; len];
    buf.read_exact(&mut msg).unwrap();
    let body = response(&msg);
    write!(
        s,
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .unwrap();
    s.write_all(&body).unwrap();
}

pub(super) fn exercise(root: &Path, mut r: Value) {
    assert_eq!(r["source"], "synthetic");
    let ext = tempfile::tempdir().unwrap();
    let dir = ext.path();
    let db = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/proof", listener.local_addr().unwrap());
    let keys = [0; 4].map(|_| iroh::SecretKey::generate());
    let logs = [0, 1, 2, 3].map(|k| dir.join(format!("{k}.log")));
    let seeds = [0, 1, 2, 3].map(|k| dir.join(format!("{k}.seed")));
    for i in 0..4 {
        fs::write(&seeds[i], keys[i].to_bytes()).unwrap();
    }
    let prover = iroh::SecretKey::generate();
    let feed = iroh::SecretKey::generate();
    let feed_seed = dir.join("feed-seed");
    fs::write(&feed_seed, feed.to_bytes()).unwrap();
    let seed = dir.join("prover");
    fs::write(&seed, prover.to_bytes()).unwrap();
    let pins = dir.join("pins");
    let authority = root.join("authority.pub");
    let reference = root.join("reference.collected");
    let holdout = root.join("holdout.collected");
    let read_pair = |reg: &Path| {
        validate_witnessed_study(&reference, &holdout, reg, &authority, db.path(), &pins)
    };
    let install = |members: [usize; 3], p: &iroh::SecretKey| {
        let witnesses =
            members.map(|i| json!({"ledger":logs[i],"public_key":keys[i].public().as_bytes()}));
        fs::write(&pins,json!({"version":2,"witnesses":witnesses,"prover":{"endpoint":endpoint,"public_key":p.public().as_bytes()}}).to_string()).unwrap();
    };
    let ids = [0, 1, 2].map(|i| id(&keys[i]));
    r["seal"]["verifiers"] = json!({"witnesses":ids,"prover":id(&prover),"feed":id(&feed)});
    install([0, 1, 2], &prover);
    let issue = |gen: u64, name: &str, mut input: Value| {
        let path = dir.join("draft");
        input["generation"] = json!(gen);
        fs::write(&path, input.to_string()).unwrap();
        let out = dir.join(name);
        certify_registry(&path, &root.join("authority.seed"), &out).unwrap();
        out
    };
    let append = |i: usize, reg: &Path, prev| {
        witness_registry(&logs[i], reg, &authority, &seeds[i], prev, vec![])
    };
    let reg = issue(2, "current", r.clone());
    let head = append(0, &reg, [0; 32]).unwrap();
    assert!(read_pair(&reg).is_err());
    append(1, &reg, [0; 32]).unwrap();
    let report = read_pair(&reg).unwrap();
    assert!(report.collected && report.synthetic && report.policy_cap_bps.is_none());
    assert_eq!(
        report
            .anchor
            .as_ref()
            .unwrap()
            .consensus
            .as_ref()
            .unwrap()
            .agreeing,
        2
    );
    assert!(report.reference.verifiable_bps >= 8000);
    let mut other = r.clone();
    other["seal"]["expires_at_ms"] = json!(r["seal"]["expires_at_ms"].as_u64().unwrap() - 1);
    let fork = issue(2, "fork", other);
    append(2, &fork, [0; 32]).unwrap();
    assert!(read_pair(&reg).is_err());
    fs::write(&logs[2], b"partial").unwrap();
    assert!(read_pair(&reg).is_ok());
    fs::write(&logs[2], b"").unwrap();
    append(2, &reg, [0; 32]).unwrap();
    let report = read_pair(&reg).unwrap();
    let batches = |a, b| {
        iyagi_termd_lib::validate_batches(
            &reference,
            &holdout,
            &reg,
            &authority,
            db.path(),
            &pins,
            &[iyagi_termd_lib::BatchPair {
                reference: a,
                holdout: b,
            }],
        )
    };
    assert!(batches(reference.clone(), holdout.clone()).is_err());
    assert!(!report.batch.as_ref().unwrap().supported);
    let verify = || {
        batches(
            root.join("batch-reference.collected"),
            root.join("batch-holdout.collected"),
        )
        .unwrap()
    };
    let extra = verify();
    let batch = extra.batch.as_ref().unwrap();
    assert_eq!((batch.pairs, batch.coverage_trials), (2, 6));
    assert!(
        batch.supported
            && extra.synthetic
            && batch.quality_bound_bps.is_none()
            && batch.availability_lower_bps.is_none()
    );
    assert_eq!(
        serde_json::to_vec(&extra).unwrap(),
        serde_json::to_vec(&verify()).unwrap()
    );
    for name in ["biased", "small"] {
        let failing = batches(
            root.join("batch-reference.collected"),
            root.join(format!("batch-{name}.collected")),
        )
        .unwrap();
        let stats = failing.batch.unwrap();
        assert!(!stats.supported && stats.quality_bound_bps.is_none());
        if name == "biased" {
            assert!(stats.max_selection_drift_bps > 2000);
        }
    }
    // Independent synthetic deployment. No loopback evidence may raise a cap.
    {
        use iyagi_termd_lib::{recover_witness, CaptureSource};
        let db = tempfile::tempdir().unwrap();
        let paths = [0, 1, 2].map(|i| dir.join(format!("rollout-{i}")));
        let fleet = dir.join("rollout-pins");
        let members =
            [0, 1, 2].map(|i| json!({"ledger":paths[i],"public_key":keys[i].public().as_bytes()}));
        fs::write(&fleet,json!({"version":2,"witnesses":members,"prover":{"endpoint":endpoint,"public_key":prover.public().as_bytes()}}).to_string()).unwrap();
        let mut deployment = r.clone();
        deployment["seal"]["rollout"] = json!({"version":1,"environment":vec![11u8;16],"release":vec![22u8;32],
            "action":"deploy","target":null,"batch_sha256":batch.digest,"pairs":2,"max_share_bps":500});
        let signed = issue(2, "rollout", deployment.clone());
        let write = |i: usize, reg: &Path, prev, revoke| {
            witness_registry(&paths[i], reg, &authority, &seeds[i], prev, revoke)
        };
        let expected = write(0, &signed, [0; 32], vec![]).unwrap();
        let restore = |i: usize, checkpoint| {
            recover_witness(
                db.path(),
                &fleet,
                &seeds[i],
                CaptureSource::Synthetic,
                checkpoint,
                &paths[i],
            )
        };
        assert!(restore(2, expected).is_err());
        write(1, &signed, [0; 32], vec![]).unwrap();
        assert!(restore(2, [7; 32]).is_err());
        assert!(recover_witness(
            db.path(),
            &fleet,
            &seeds[2],
            CaptureSource::Operational,
            expected,
            &paths[2]
        )
        .is_err());
        assert!(!paths[2].exists());
        std::thread::scope(|scope| {
            let attempts = [0, 1].map(|_| scope.spawn(|| restore(2, expected)));
            assert_eq!(
                attempts
                    .into_iter()
                    .map(|h| h.join().unwrap())
                    .filter(Result::is_ok)
                    .count(),
                1
            );
        });
        let restored = fs::read(&paths[2]).unwrap();
        fs::remove_file(&paths[2]).unwrap();
        let mut hex = String::new();
        for byte in expected {
            use std::fmt::Write;
            write!(hex, "{byte:02x}").unwrap();
        }
        let recovery = std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
            .arg("--data-dir")
            .arg(db.path())
            .args([
                "capture-recover",
                "--source",
                "synthetic",
                "--expected",
                &hex,
                "--witnesses",
            ])
            .arg(&fleet)
            .arg("--witness-seed")
            .arg(&seeds[2])
            .arg("--output")
            .arg(&paths[2])
            .output()
            .unwrap();
        assert!(recovery.status.success(), "{:?}", recovery.stderr);
        assert_eq!(fs::read(&paths[2]).unwrap(), restored);
        let run = |root_db: &Path| {
            iyagi_termd_lib::validate_batches(
                &reference,
                &holdout,
                &signed,
                &authority,
                root_db,
                &fleet,
                &[iyagi_termd_lib::BatchPair {
                    reference: root.join("batch-reference.collected"),
                    holdout: root.join("batch-holdout.collected"),
                }],
            )
        };
        let replay = || {
            let result = run(db.path()).unwrap();
            let h = result.history.as_ref().unwrap();
            assert_eq!(h.checkpoints, [expected]);
            assert_eq!(h.sessions, batch.sessions);
            assert_eq!(h.max_share_bps, 0);
            assert!(
                !h.operational
                    && !h.fallback
                    && h.quality_bps.is_none()
                    && result.policy_cap_bps.is_none()
            );
            assert_eq!(
                result
                    .anchor
                    .as_ref()
                    .unwrap()
                    .consensus
                    .as_ref()
                    .unwrap()
                    .agreeing,
                3
            );
            serde_json::to_vec(&result).unwrap()
        };
        let first = std::thread::scope(|scope| {
            let a = scope.spawn(replay);
            let b = scope.spawn(replay);
            let bytes = a.join().unwrap();
            assert_eq!(bytes, b.join().unwrap());
            bytes
        });
        assert_eq!(first, replay());
        let restarted = tempfile::tempdir().unwrap();
        assert_eq!(
            first,
            serde_json::to_vec(&run(restarted.path()).unwrap()).unwrap()
        );
        let archive = db.path().join("capture-windows-v1");
        let location = fs::read_dir(&archive)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let file = location.join("0.reference");
        let original = fs::read(&file).unwrap();
        fs::write(&file, b"corruption").unwrap();
        assert!(run(db.path()).is_err());
        fs::write(&file, &original).unwrap();
        assert_eq!(first, replay());
        let downgrade = issue(3, "without-rollout", r.clone());
        assert!(write(0, &downgrade, expected, vec![]).is_err());
        let later = |reg: &Path, local: &Path| {
            iyagi_termd_lib::validate_batches(
                &root.join("batch-later-reference.collected"),
                &root.join("batch-later-holdout.collected"),
                reg,
                &authority,
                local,
                &fleet,
                &[iyagi_termd_lib::BatchPair {
                    reference: root.join("batch-last-reference.collected"),
                    holdout: root.join("batch-last-holdout.collected"),
                }],
            )
        };
        let draft = later(&signed, db.path()).unwrap();
        assert!(draft.history.is_none());
        let second = draft.batch.unwrap();
        deployment["seal"]["rollout"]["batch_sha256"] = json!(second.digest);
        let promoted = issue(3, "second-window", deployment.clone());
        let extended = write(0, &promoted, expected, vec![]).unwrap();
        write(1, &promoted, expected, vec![]).unwrap();
        let report = later(&promoted, db.path()).unwrap();
        let history = report.history.as_ref().unwrap();
        assert_eq!(history.checkpoints, [expected, extended]);
        assert_eq!(history.sessions, batch.sessions + second.sessions);
        assert_eq!(history.quality_bps, None);
        assert!(!history.fallback);
        assert_eq!(
            serde_json::to_vec(&report).unwrap(),
            serde_json::to_vec(&later(&promoted, restarted.path()).unwrap()).unwrap()
        );
        let empty = tempfile::tempdir().unwrap();
        assert!(later(&promoted, empty.path()).is_err());
        fs::write(&file, b"old-window-corruption").unwrap();
        assert!(later(&promoted, db.path()).is_err());
        fs::write(&file, original).unwrap();
        let hold = &mut deployment["seal"]["rollout"];
        hold["action"] = json!("hold");
        hold["pairs"] = json!(0);
        hold["batch_sha256"] = json!(vec![0u8; 32]);
        hold["max_share_bps"] = json!(0);
        let suspended = issue(4, "suspended", deployment);
        let issuer: [u8; 32] = Sha256::digest(fs::read(&authority).unwrap()).into();
        let stopped = write(0, &suspended, extended, vec![issuer]).unwrap();
        assert!(run(db.path()).is_err());
        write(1, &suspended, extended, vec![issuer]).unwrap();
        fs::remove_file(&paths[2]).unwrap();
        assert!(restore(2, stopped).is_err());
        assert!(restore(2, expected).is_err());
        assert!(!paths[2].exists());
    }

    let monitor = |i: usize| {
        let out = dir.join(format!("observer-{i}"));
        iyagi_termd_lib::monitor_witnesses(
            db.path(),
            &pins,
            &seeds[i],
            iyagi_termd_lib::CaptureSource::Synthetic,
            &out,
        )
        .unwrap();
        read(&out)
    };
    let observations = [monitor(0), monitor(1)];
    let state = dir.join("state");
    let now = now();
    fs::write(
        dir.join("raw-state"),
        json!({"version":1,"observations":observations,"subject":{"study":r["study"],"source":"synthetic","generation":2,
        "checkpoint":head,"witnesses":ids},"revoked":false,"through_ms":now,
        "last_revocation":{"published_ms":now-3500,"applied_ms":now-500}})
        .to_string(),
    )
    .unwrap();
    iyagi_termd_lib::publish_revocations(&dir.join("raw-state"), &feed_seed, &state).unwrap();
    let record = dir.join("record");
    let live = std::thread::scope(|s| {
        let handle = s.spawn(|| report.record_freshness(&record));
        let mut previous = Vec::new();
        exchange(&listener, |req| {
            previous = iyagi_termd_lib::prove_freshness(&state, &seed, req).unwrap();
            previous.clone()
        });
        let metrics = handle.join().unwrap().unwrap();
        let replayed = s.spawn(|| report.record_freshness(&dir.join("reused")));
        exchange(&listener, |_| previous);
        assert!(replayed.join().unwrap().is_err());
        metrics
    });
    assert!(live.synthetic && live.policy_cap_bps.is_none());
    assert_eq!(live.revocation_delay_ms, Some(3000));
    assert_eq!(live, report.replay_freshness(&record).unwrap());
    assert!(extra.replay_freshness(&record).is_err());
    let cli = std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
        .arg("--data-dir")
        .arg(db.path())
        .args(["capture-validate", "--reference"])
        .arg(&reference)
        .arg("--holdout")
        .arg(&holdout)
        .arg("--keyring")
        .arg(&reg)
        .arg("--authority-key")
        .arg(&authority)
        .arg("--witnesses")
        .arg(&pins)
        .arg("--freshness-input")
        .arg(&record)
        .output()
        .unwrap();
    assert!(cli.status.success(), "{:?}", cli.stderr);
    assert_eq!(cli.stdout, serde_json::to_vec(&live).unwrap());
    drop(listener);
    assert!(report.record_freshness(&dir.join("offline")).is_err());
    tls::exercise(dir, || read_pair(&reg));
    let replacement = iroh::SecretKey::generate();
    let mut rotated = r.clone();
    rotated["seal"]["verifiers"] = json!({"witnesses":[id(&keys[0]),id(&keys[1]),id(&keys[3])],"prover":id(&replacement),"feed":id(&iroh::SecretKey::generate())});
    let next = issue(3, "next", rotated);
    let new_head = append(0, &next, head).unwrap();
    assert!(read_pair(&reg).is_err());
    append(1, &next, head).unwrap();
    assert!(read_pair(&next).is_err());
    install([0, 1, 3], &replacement);
    let latest = read_pair(&next).unwrap();
    assert!(latest.replay_freshness(&record).is_err());
    let mut revoked_feed = r.clone();
    revoked_feed["seal"]["verifiers"]["witnesses"] =
        json!([id(&keys[0]), id(&keys[1]), id(&keys[3])]);
    revoked_feed["seal"]["verifiers"]["prover"] = json!(id(&replacement));
    let restored_feed = issue(4, "revoked-feed", revoked_feed);
    assert!(append(1, &restored_feed, new_head).is_err());
    let restored = issue(4, "restored", r);
    assert!(append(1, &restored, new_head).is_err());
    assert!(read_pair(&reg).is_err());
    let archive =
        rusqlite::Connection::open(db.path().join("capture-authorities-v2.sqlite")).unwrap();
    let count: i64 = archive
        .query_row("SELECT COUNT(*) FROM generation_history", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 2);
    archive
        .execute("UPDATE generation_history SET entry=x'00'", [])
        .unwrap();
    assert!(read_pair(&next).is_err());
}
