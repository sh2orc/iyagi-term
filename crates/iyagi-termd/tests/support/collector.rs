//! Synthetic journals only. Never change their provenance to exercise a live cap.
use iyagi_termd_lib::{certify_registry, sign_from_journal, validate_pinned_study, Daemon};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};
use term_core::reservation::{ModelKey, ResourceClass};

#[path = "quorum.rs"]
mod quorum;
#[path = "witness.rs"]
mod witness;
pub fn collect(root: &Path, start: u64, first: bool) {
    let seed = root.join("source.seed");
    let (dir, role, sk) = if first {
        fs::write(&seed, iroh::SecretKey::generate().to_bytes()).unwrap();
        ("cluster-train", "reference", "seed")
    } else {
        ("cluster-eval", "holdout", "next-seed")
    };
    let spec = root.join(format!("{role}.spec"));
    fs::write(&spec,json!({"version":1,"study":vec![35u8;16],"collector_id":vec![24u8;16],
        "source":"synthetic","role":role,"class":"Writer","start_ms":start,"end_ms":now(),"target":2}).to_string()).unwrap();
    let out = root.join(format!("{role}.collected"));
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
        .arg("--data-dir")
        .arg(root.join(dir))
        .args(["capture-collect", "--spec"])
        .arg(&spec)
        .arg("--source-key")
        .arg(&seed)
        .arg("--signing-key")
        .arg(root.join(sk))
        .arg("--output")
        .arg(&out)
        .output()
        .unwrap();
    assert!(result.status.success(), "{:?}", result.stderr);
    assert_eq!(read(&out)["capture"]["payload"]["source"], "synthetic");
    let mut mislabeled = read(&spec);
    mislabeled["source"] = json!("operational");
    let bad = root.join("mislabeled.spec");
    fs::write(&bad, mislabeled.to_string()).unwrap();
    assert!(iyagi_termd_lib::collect_capture(
        &root.join(dir),
        &bad,
        &root.join(sk),
        &seed,
        &root.join("forbidden")
    )
    .is_err());
}

const URL: &str = "https://collector.invalid";
pub fn route() -> ModelKey {
    let digest = |parts: &[&str]| {
        let mut h = Sha256::new();
        for s in parts {
            h.update((s.len() as u64).to_le_bytes());
            h.update(s.as_bytes());
        }
        <[u8; 32]>::from(h.finalize())
    };
    ModelKey::route(
        digest(&["chat", URL])[..16].try_into().unwrap(),
        digest(&[URL, "/chat/completions", "test"]),
        false,
        200,
    )
}
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn read(p: &Path) -> Value {
    serde_json::from_slice(&fs::read(p).unwrap()).unwrap()
}

pub fn exercise(root: &Path, rt: &tokio::runtime::Runtime, mut r: Value, start: u64, split: u64) {
    assert_eq!(r["source"], "synthetic");
    let authority = iroh::SecretKey::generate();
    let source = iroh::SecretKey::from_bytes(
        &fs::read(root.join("source.seed"))
            .unwrap()
            .try_into()
            .unwrap(),
    );
    let key = root.join("authority.pub");
    let seed = root.join("authority.seed");
    let sk = root.join("source.seed");
    fs::write(&seed, authority.to_bytes()).unwrap();
    fs::write(&key, authority.public().as_bytes()).unwrap();
    fs::write(&sk, source.to_bytes()).unwrap();
    let end = now();
    let sign = |name: &str, dir: &str, meta: &str, first: bool, source_key: &Path| {
        let journal = root.join(dir);
        let mut manifest = read(&root.join(format!("{meta}.manifest")));
        let (from, to, signer) = if first {
            (start, split - 1, "seed")
        } else {
            (split, end, "next-seed")
        };
        manifest["start_ms"] = json!(from);
        manifest["end_ms"] = json!(to);
        manifest["origin"]["signed_at_ms"] = json!(to);
        let file = root.join(format!("{name}.meta"));
        fs::write(&file, manifest.to_string()).unwrap();
        let out = root.join(name);
        sign_from_journal(
            &journal.join("synthetic.json"),
            &file,
            &root.join(signer),
            &out,
            Some((&journal, source_key)),
        )
        .map(|_| out)
    };
    let a = sign("origin-a", "cluster-train", "cert-a", true, &sk).unwrap();
    let b = sign("origin-b", "cluster-eval", "cert-b", false, &sk).unwrap();
    let mut sparse = read(&root.join("thin.manifest"));
    let original = read(&root.join("cert-a.manifest"));
    sparse["role"] = json!("reference");
    sparse["origin"]["key_id"] = original["origin"]["key_id"].clone();
    sparse["units"] = json!((1..=8u8).map(|i| [i; 16]).collect::<Vec<_>>());
    fs::write(root.join("sparse-ref.manifest"), sparse.to_string()).unwrap();
    let thin = sign("origin-sparse", "sparse", "sparse-ref", true, &sk).unwrap();
    let false_origin = sign("wrong-origin", "cluster-eval", "cert-b", false, &seed).unwrap();
    assert!(sign_from_journal(
        &root.join("cluster-eval/synthetic.json"),
        &root.join("origin-b.meta"),
        &root.join("next-seed"),
        &root.join("wrong-journal"),
        Some((&root.join("cluster-train"), &sk))
    )
    .is_err());
    let deployment = &read(&a)["proof"]["deployment_sha256"];
    assert_eq!(deployment, &read(&b)["proof"]["deployment_sha256"]);
    r["version"] = json!(2);
    r["keys"][0]["valid_until_ms"] = json!(split);
    r["keys"][1]["valid_from_ms"] = json!(split);
    r["keys"][1]["valid_until_ms"] = json!(end + 600000);
    r["seal"] = json!({"issued_at_ms":end,"expires_at_ms":end+600000,
        "source_public_key":source.public().as_bytes(),"deployment_sha256":deployment});
    let issue = |name: &str, gen: u64, mut v: Value| {
        v["generation"] = json!(gen);
        let input = root.join("issuer-input");
        fs::write(&input, v.to_string()).unwrap();
        let p = root.join(name);
        certify_registry(&input, &seed, &p).unwrap();
        p
    };
    let pin = |path: &Path| validate_pinned_study(&a, &b, path, &key, root);
    let mut one = r.clone();
    one["keys"].as_array_mut().unwrap().pop();
    let first = issue("gen1", 1, one);
    assert!(pin(&first).is_err()); // second signature needs the rotation
    let second = issue("gen2", 2, r.clone());
    let sparse_report = validate_pinned_study(&thin, &b, &second, &key, root).unwrap();
    assert_eq!(
        serde_json::to_value(&sparse_report.assessment).unwrap()["verdict"],
        "sparse"
    );
    assert!(sparse_report.policy_cap_bps.is_none());
    let replay = pin(&second).unwrap();
    assert!(replay.synthetic && replay.rotated && replay.policy_cap_bps.is_none());
    assert_eq!(replay.anchor.as_ref().unwrap().generation, 2);
    let report = serde_json::to_value(&replay).unwrap();
    assert_eq!(report["assessment"]["verdict"], "supported");
    assert_eq!(report["reference"]["selection"]["selected_bps"], 5000);
    assert_eq!(report["assessment"]["selection_drift_bps"], 0);
    assert!(validate_pinned_study(&a, &false_origin, &second, &key, root).is_err());
    assert!(validate_pinned_study(&a, &root.join("cert-b.signed"), &second, &key, root).is_err());
    assert!(pin(&root.join("trust.json")).is_err());
    assert!(pin(&first).is_err());
    let mut conflict = r.clone();
    conflict["seal"]["expires_at_ms"] = json!(end + 300000);
    assert!(pin(&issue("conflict", 2, conflict)).is_err());
    let fake = root.join("tampered-registry");
    fs::write(
        &fake,
        fs::read_to_string(&second)
            .unwrap()
            .replace("\"generation\":2", "\"generation\":999"),
    )
    .unwrap();
    assert!(pin(&fake).is_err());
    let cli = std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
        .arg("--data-dir")
        .arg(root)
        .args(["capture-validate", "--reference"])
        .arg(&a)
        .arg("--holdout")
        .arg(&b)
        .arg("--keyring")
        .arg(&second)
        .arg("--authority-key")
        .arg(&key)
        .output()
        .unwrap();
    assert!(cli.status.success(), "{:?}", cli.stderr);
    assert_eq!(cli.stdout, serde_json::to_vec(&replay).unwrap());
    // Load through real route resolution. Even a fully supported signed
    // synthetic pair installs neither a ceiling nor a fallback veto.
    let config = root.join("config");
    fs::create_dir_all(&config).unwrap();
    let configure = |rev: u8| {
        fs::write(config.join("dispatch-slo.json"),json!({"routes":[{
        "endpoint":URL,"model":"test","quote":{},"validation":[{
            "study":r["study"],"reference":a,"holdout":b,"keyring":second,"authority_key":key,
            "revision":{"provider":vec![80u8;16],"model":vec![rev;16]}
        }]
    }]}).to_string()).unwrap()
    };
    configure(81);
    let daemon = Daemon::start(root.to_owned(), rt.handle().clone()).unwrap();
    assert!(daemon
        .state
        .ledger
        .dispatch_policy()
        .validation_guard(route(), ResourceClass::Writer)
        .is_none());
    drop(daemon);
    // No external pins or operational captures. Only count denials.
    let isolated = tempfile::tempdir().unwrap();
    let path = isolated.path();
    fs::create_dir_all(path.join("config")).unwrap();
    fs::write(
        path.join("config/dispatch-slo.json"),
        json!({"routes":[{
            "endpoint":URL,"model":"test","quote":{},"require_external":true,
            "canary":{"share_bps":500,"min_availability_bps":8000,"max_fallback_bps":2000}
        }]})
        .to_string(),
    )
    .unwrap();
    let daemon = Daemon::start(path.to_owned(), rt.handle().clone()).unwrap();
    assert!(daemon
        .state
        .ledger
        .waiter()
        .acquire_model(route(), true, || panic!("no admission before proof"))
        .is_err());
    drop(daemon);
    let trace = path.join("canary-v1.json");
    let replay = iyagi_termd_lib::replay_canaries(&trace).unwrap();
    let metrics: Value = serde_json::from_slice(&replay).unwrap();
    assert_eq!(metrics[0][1][0]["counts"]["rejected"], 1);
    assert_eq!(metrics[0][1][1]["eligible"], false);
    assert!(metrics[0][1][1]["availability_bps"].is_null());
    let cli = std::process::Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
        .arg("--data-dir")
        .arg(path)
        .args(["canary-replay", "--input"])
        .arg(&trace)
        .output()
        .unwrap();
    assert!(cli.status.success());
    assert_eq!(cli.stdout, replay);
    configure(82);
    assert!(Daemon::start(root.to_owned(), rt.handle().clone()).is_err());
    witness::exercise(root, &r, rt);
    quorum::exercise(root, r.clone());
    let mut stale = r.clone();
    stale["seal"]["issued_at_ms"] = json!(end - 1);
    assert!(pin(&issue("stale", 3, stale)).is_err());
    let revisions: Vec<_> = (3..=6)
        .map(|i| issue(&format!("gen{i}"), i, r.clone()))
        .collect();
    std::thread::scope(|s| {
        let ops: Vec<_> = revisions.iter().map(|p| s.spawn(move || pin(p))).collect();
        for (i, op) in ops.into_iter().enumerate() {
            let result = op.join().unwrap();
            if i == 3 {
                assert!(result.is_ok())
            }
        }
    });
    assert!(pin(&revisions[2]).is_err());
    assert!(pin(&revisions[3]).is_ok());
    let mut revoked = r.clone();
    revoked["keys"][0]["revoked_at_ms"] = json!(end);
    let latest = issue("revoked", 7, revoked);
    assert!(pin(&latest).is_err());
    assert!(pin(&revisions[3]).is_err());
    assert!(pin(&issue("resurrection", 8, r.clone())).is_err());
    let clean = tempfile::tempdir().unwrap();
    let mut expired = r.clone();
    expired["seal"]["issued_at_ms"] = json!(end - 100);
    expired["seal"]["expires_at_ms"] = json!(end);
    let old = issue("expired", 9, expired);
    assert!(validate_pinned_study(&a, &b, &old, &key, clean.path()).is_err());
    assert!(validate_pinned_study(&a, &b, &second, &key, clean.path()).is_err());
}
