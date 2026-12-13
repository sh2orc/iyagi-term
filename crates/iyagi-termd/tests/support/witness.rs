//! Two independently signed external logs, reusing the synthetic v2 journals.
use super::*;
use iyagi_termd_lib::{validate_witnessed_study, witness_registry};
use std::process::Command;

pub(super) fn exercise(root: &Path, r: &Value, rt: &tokio::runtime::Runtime) {
    assert_eq!(r["source"], "synthetic");
    let external = tempfile::tempdir().unwrap();
    let dir = external.path();
    let local = tempfile::tempdir().unwrap();
    let state = local.path();
    let pins = dir.join("witnesses.json");
    let keys = [iroh::SecretKey::generate(), iroh::SecretKey::generate()];
    let logs = [dir.join("a.log"), dir.join("b.log")];
    let seeds = [dir.join("a.seed"), dir.join("b.seed")];
    for i in 0..2 {
        fs::write(&seeds[i], keys[i].to_bytes()).unwrap();
    }
    let views = [0, 1].map(|i| json!({"ledger":logs[i],"public_key":keys[i].public().as_bytes()}));
    fs::write(&pins, json!({"version":1,"witnesses":views}).to_string()).unwrap();
    let first = root.join("gen2");
    let issuer = root.join("authority.pub");
    let a = root.join("origin-a");
    let b = root.join("origin-b");
    let validate = |db: &Path, registry: &Path, authority: &Path| {
        validate_witnessed_study(&a, &b, registry, authority, db, &pins)
    };
    let append = |i: usize, registry: &Path, authority: &Path, prev, revoked| {
        witness_registry(&logs[i], registry, authority, &seeds[i], prev, revoked)
    };
    let genesis = append(0, &first, &issuer, [0; 32], vec![]).unwrap();
    let cli = Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
        .arg("capture-witness")
        .arg("--ledger")
        .arg(&logs[1])
        .arg("--keyring")
        .arg(&first)
        .arg("--authority-key")
        .arg(&issuer)
        .arg("--witness-seed")
        .arg(&seeds[1])
        .arg("--previous")
        .arg("0".repeat(64))
        .output()
        .unwrap();
    assert!(cli.status.success(), "{:?}", cli.stderr);
    assert_eq!(
        append(1, &first, &issuer, [0; 32], vec![]).unwrap(),
        genesis
    );
    let report = validate(state, &first, &issuer).unwrap();
    assert!(report.synthetic && report.policy_cap_bps.is_none());
    // Use a separate daemon state to exercise route binding, while keeping
    // the local rollback simulation below isolated from daemon lifecycle.
    let service = tempfile::tempdir().unwrap();
    let config = service.path().join("config");
    fs::create_dir(&config).unwrap();
    let mut rules = read(&root.join("config/dispatch-slo.json"));
    let study = &mut rules["routes"][0]["validation"][0];
    study["revision"]["model"] = json!(vec![81u8; 16]);
    study["witnesses"] = json!(pins);
    fs::write(config.join("dispatch-slo.json"), rules.to_string()).unwrap();
    let start = || Daemon::start(service.path().to_owned(), rt.handle().clone());
    let daemon = start().unwrap();
    assert!(daemon
        .state
        .ledger
        .dispatch_policy()
        .validation_guard(route(), ResourceClass::Writer)
        .is_none());
    drop(daemon);
    let before = fs::read(state.join("capture-authorities-v2.sqlite")).unwrap();
    let baseline = logs.each_ref().map(|p| fs::read(p).unwrap());
    let local_pins = state.join("untrusted.json");
    fs::copy(&pins, &local_pins).unwrap();
    assert!(validate_witnessed_study(&a, &b, &first, &issuer, state, &local_pins).is_err());
    fs::write(&logs[1], &baseline[1][..baseline[1].len() - 1]).unwrap();
    assert!(validate(state, &first, &issuer).is_err());
    fs::write(&logs[1], &baseline[0]).unwrap();
    assert!(validate(state, &first, &issuer).is_err());
    fs::write(&logs[1], &baseline[1]).unwrap();
    let next = iroh::SecretKey::generate();
    let new_key = dir.join("issuer.pub");
    let seed = dir.join("issuer.seed");
    fs::write(&new_key, next.public().as_bytes()).unwrap();
    fs::write(&seed, next.to_bytes()).unwrap();
    let issue = |name: &str, generation: u64, mut input: Value, signer: &Path| {
        input["generation"] = json!(generation);
        let file = dir.join("registry");
        fs::write(&file, input.to_string()).unwrap();
        let out = dir.join(name);
        certify_registry(&file, signer, &out).unwrap();
        out
    };
    let current = issue("new-issuer", 3, r.clone(), &seed);
    assert!(validate(state, &current, &new_key).is_err());
    let old_id = <[u8; 32]>::from(Sha256::digest(fs::read(&issuer).unwrap()));
    let rotate = |i| append(i, &current, &new_key, genesis, vec![old_id]);
    let head = rotate(0).unwrap();
    assert!(start().is_err());
    // One lagging view and then two valid, mutually incompatible signatures.
    assert!(validate(state, &first, &issuer).is_err());
    let mut alternative = r.clone();
    alternative["seal"]["expires_at_ms"] =
        json!(r["seal"]["expires_at_ms"].as_u64().unwrap() - 100);
    let fork = issue("fork", 3, alternative, &seed);
    append(1, &fork, &new_key, genesis, vec![old_id]).unwrap();
    assert!(validate(state, &current, &new_key).is_err());
    assert!(validate(state, &fork, &new_key).is_err());
    fs::write(&logs[1], &baseline[1]).unwrap();
    assert_eq!(rotate(1).unwrap(), head);
    let checked = validate(state, &current, &new_key).unwrap();
    assert!(checked.independent_sessions && checked.synthetic && checked.policy_cap_bps.is_none());
    let value = serde_json::to_value(&checked).unwrap();
    let history = &value["anchor"]["consensus"]["history"];
    assert_eq!(history[0]["checkpoint"], json!(genesis));
    assert_eq!(history[1]["checkpoint"], json!(head));
    assert_eq!(history[1]["revoked"], json!([old_id]));
    assert_ne!(
        history[0]["authority_sha256"],
        history[1]["authority_sha256"]
    );
    let cli = Command::new(env!("CARGO_BIN_EXE_iyagi-termd"))
        .arg("--data-dir")
        .arg(state)
        .args(["capture-validate", "--reference"])
        .arg(&a)
        .arg("--holdout")
        .arg(&b)
        .arg("--keyring")
        .arg(&current)
        .arg("--authority-key")
        .arg(&new_key)
        .arg("--witnesses")
        .arg(&pins)
        .output()
        .unwrap();
    assert!(cli.status.success(), "{:?}", cli.stderr);
    assert_eq!(cli.stdout, serde_json::to_vec(&checked).unwrap());
    assert!(validate_pinned_study(&a, &b, &first, &issuer, state).is_err());
    // Both logs restored: local ancestry must catch it. Restore the entire
    // client's old state separately: the external heads must catch that too.
    let rotated = logs.each_ref().map(|p| fs::read(p).unwrap());
    for i in 0..2 {
        fs::write(&logs[i], &baseline[i]).unwrap();
    }
    assert!(validate(state, &first, &issuer).is_err());
    for i in 0..2 {
        fs::write(&logs[i], &rotated[i]).unwrap();
    }
    fs::write(state.join("capture-authorities-v2.sqlite"), before).unwrap();
    assert!(validate(state, &first, &issuer).is_err());
    let empty = tempfile::tempdir().unwrap();
    assert!(validate(empty.path(), &first, &issuer).is_err());
    assert!(validate(state, &current, &new_key).is_ok());
    // Two freshly signed matching logs with a different
    // branch must not be allowed to replace our witnessed history.
    for i in 0..2 {
        fs::write(&logs[i], &baseline[i]).unwrap();
        append(i, &fork, &new_key, genesis, vec![old_id]).unwrap();
    }
    assert!(validate(state, &fork, &new_key).is_err());
    for i in 0..2 {
        fs::write(&logs[i], &rotated[i]).unwrap();
    }
    let old = issue("retired", 4, r.clone(), &root.join("authority.seed"));
    assert!(append(0, &old, &issuer, head, vec![]).is_err());
    // The journal source rotates. Old proofs cannot be replayed under it.
    let source = iroh::SecretKey::generate();
    let source_seed = dir.join("new-source");
    fs::write(&source_seed, source.to_bytes()).unwrap();
    let mut updated = r.clone();
    updated["seal"]["source_public_key"] = json!(source.public().as_bytes());
    let fourth = issue("new-source-registry", 4, updated.clone(), &seed);
    let source_id = checked.anchor.unwrap().source_key_sha256;
    let commit = |i| append(i, &fourth, &new_key, head, vec![source_id]).unwrap();
    let h4 = commit(0);
    assert_eq!(commit(1), h4);
    assert!(validate(state, &fourth, &new_key).is_err());
    let attest = |name: &str, journal: &str, signer: &str| {
        let out = dir.join(name);
        let folder = root.join(journal);
        sign_from_journal(
            &folder.join("synthetic.json"),
            &root.join(format!("{name}.meta")),
            &root.join(signer),
            &out,
            Some((&folder, &source_seed)),
        )
        .unwrap();
        out
    };
    let ref2 = attest("origin-a", "cluster-train", "seed");
    let eval2 = attest("origin-b", "cluster-eval", "next-seed");
    let check =
        |registry: &Path| validate_witnessed_study(&ref2, &eval2, registry, &new_key, state, &pins);
    assert!(check(&fourth).unwrap().policy_cap_bps.is_none());
    let stale = issue("old-source", 5, r.clone(), &seed);
    assert!(append(0, &stale, &new_key, h4, vec![]).is_err());
    let fifth = issue("next", 5, updated.clone(), &seed);
    let mut changed = updated.clone();
    changed["seal"]["expires_at_ms"] = json!(r["seal"]["expires_at_ms"].as_u64().unwrap() - 10);
    let other = issue("other", 5, changed, &seed);
    let candidates = [&fifth, &other];
    let winner = std::thread::scope(|s| {
        let k = &new_key;
        let attempts = candidates.map(|v| s.spawn(move || append(0, v, k, h4, vec![])));
        let outcomes = attempts.map(|h| h.join().unwrap().is_ok());
        assert_ne!(outcomes[0], outcomes[1]);
        usize::from(outcomes[1])
    });
    let h5 = append(1, candidates[winner], &new_key, h4, vec![]).unwrap();
    assert!(check(candidates[winner]).is_ok());
    let disabled = issue("disabled", 6, updated, &seed);
    let active = <[u8; 32]>::from(Sha256::digest(next.public().as_bytes()));
    for i in 0..2 {
        append(i, &disabled, &new_key, h5, vec![active]).unwrap();
    }
    assert!(check(&disabled).is_err());
    assert!(check(candidates[winner]).is_err());
}
