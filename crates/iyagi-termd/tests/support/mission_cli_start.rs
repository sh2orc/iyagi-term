//! Real IPC, binding probe, actor, adapter selection and gated subprocess.
//! The temporary CLI records its PID only for the expected mode and waits for cancellation.
use super::*;
use iyagi_termd_lib::{
    agent_runtime::fake::fake_binding,
    connections::{ConnectionPreset, ConnectionStore},
    mission::{artifacts::ArtifactStore, MissionService},
};
use std::{fs, os::unix::fs::PermissionsExt, sync::Arc};
use term_contracts::mission::types::{Entity, ExecState, Id, MissionState, RunState, TaskState};
use zeroize::Zeroizing;

#[path = "credentials.rs"]
mod credentials;

#[test]
fn codex_app_server() {
    check_start(
        Some(ConnectionPreset::CodexApi),
        "codex-cli 1.2.3",
        "app-server",
    );
}

#[test]
fn claude_print() {
    check_start(
        Some(ConnectionPreset::ClaudeApi),
        "1.2.3 (Claude Code)",
        "-p",
    );
}

#[test]
fn opencode_serve() {
    check_start(Some(ConnectionPreset::OpenaiApi), "1.2.3", "serve");
}

#[test]
fn gemini_headless() {
    check_start(None, "1.2.3", "stream-json");
}

fn check_start(preset: Option<ConnectionPreset>, version: &str, mode: &str) {
    let dir = tempfile::tempdir().unwrap();
    let program = dir.path().join("fixture cli");
    let marker = dir.path().join("fixture cli.called");
    let script = format!(
        r#"#!/bin/sh
case " $* " in
  *" --version "*) echo '{version}'; exit 0 ;;
  *" {mode} "*)
    if [ "{mode}" = stream-json ]; then
      printf '%s\n' "$@" > "$0.args"
      /bin/cat > "$0.prompt"
      echo '{{"type":"init","session_id":"fixture","model":"gemini-test"}}'
    fi
    pwd -P > "$0.cwd"; echo "$$" > "$0.called"; exec /bin/sleep 90 ;;
esac
exit 1
"#
    );
    fs::write(&program, script).unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
    let connections = Arc::new(ConnectionStore::with_credentials(
        dir.path().join("connections"),
        credentials::MemoryCredentials::new(),
    ));
    let info = preset.map(|preset| {
        connections
            .create(preset, Zeroizing::new("fixture-only-not-a-real-key".into()))
            .unwrap()
    });
    let daemon = binding_evidence_daemon::EvidenceDaemon::with_setup(
        |state| {
            // Keep real file identity and version checks. Skip unrelated catalog and local diagnostics.
            state.missions = Some(Arc::new(
                MissionService::new(
                    state.storage.clone(),
                    ArtifactStore::new(state.storage.clone(), state.paths.missions_dir()),
                )
                .with_daemon_id(Id::parse(&state.daemon_id).unwrap())
                .with_model_lister(|_, _, _| Vec::new())
                .without_local_probe(),
            ));
        },
        Some(connections),
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut binding = fake_binding();
    if let Some(info) = info {
        binding.runtime = info.runtime;
        binding.provider_id = info.provider_id;
        binding.auth_route = info.auth_route;
        binding.credential_ref = Some(info.credential_ref);
        binding.endpoint_ref = Some(info.endpoint_ref);
    } else {
        binding.runtime = term_contracts::mission::types::RuntimeKind::Gemini;
        binding.provider_id = "google".into();
        binding.auth_route = term_contracts::mission::types::AuthRoute::Subscription;
        binding.model_id = "gemini-test".into();
    }
    binding.program = program.to_str().unwrap().into();
    binding.experimental_version = Some("1.2.3".into());
    client
        .request(
            "binding.save",
            json!({"request_id":uuid(),"expected_revision":"0","binding":binding}),
        )
        .unwrap();
    let probe = client
        .request("binding.probe", json!({"binding_id":binding.id}))
        .unwrap();
    assert_eq!(probe["installation"], "verified");
    assert!(!marker.exists());

    let repo = tempfile::tempdir().unwrap();
    run_git(repo.path(), &["init", "-q"]);
    run_git(
        repo.path(),
        &["config", "user.email", "fixture@example.test"],
    );
    run_git(repo.path(), &["config", "user.name", "fixture"]);
    run_git(repo.path(), &["commit", "-qm", "base", "--allow-empty"]);
    let goal = upload_artifact(&mut client, "text/plain", b"CLI invocation fixture");
    let mut params = create_params(goal, repo.path().to_str().unwrap(), binding.id.as_str());
    params["expected_base_oid"] = json!(run_git(repo.path(), &["rev-parse", "HEAD"]));
    let made = client.request("mission.create", params).unwrap();
    let id = &made["mission_id"];
    let start =
        || json!({"request_id":uuid(),"mission_id":id,"expected_revision":"1","action":"start"});

    // A successful probe is not proof that the executable is still installed.
    let moved = dir.path().join("moved");
    fs::rename(&program, &moved).unwrap();
    let error = client.request("mission.control", start()).unwrap_err();
    assert_eq!(
        error["details"]["reason_code"], "cli_unavailable",
        "{error}"
    );
    let message = error["message"].as_str().unwrap();
    assert!(
        message.contains("install") && message.contains("path"),
        "{message}"
    );
    let snapshot = client
        .request(
            "mission.snapshot",
            json!({"mission_id":id,"snapshot_id":null,"cursor":null}),
        )
        .unwrap();
    let entities: Vec<Entity> = serde_json::from_value(snapshot["entities"].clone()).unwrap();
    assert!(entities.iter().any(|e| matches!(e, Entity::Mission(m) if m.state == MissionState::Draft && m.revision.get() == 1 && m.automatic_start_count == 0)));
    assert!(!entities
        .iter()
        .any(|e| matches!(e, Entity::Run(_) | Entity::Task(_) | Entity::Exec(_))));
    assert!(!marker.exists());

    fs::rename(&moved, &program).unwrap();
    client.request("mission.control", start()).unwrap();
    let pid = eventually(
        || {
            fs::read_to_string(&marker)
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
        },
        Duration::from_secs(12),
    )
    .expect("the selected CLI adapter must launch the configured executable");
    let identity = term_platform::identity::process_identity(pid).expect("CLI must be alive");
    let mission_id = id.as_str().unwrap();
    let active = mission_entities(&mut client, mission_id);
    assert!(active
        .iter()
        .any(|e| matches!(e, Entity::Mission(m) if m.state == MissionState::Running)));
    let run_id = active
        .iter()
        .find_map(|e| match e {
            Entity::Exec(exec)
                if exec.identity.as_ref() == Some(&identity) && exec.state != ExecState::Exited =>
            {
                Some(&exec.run_id)
            }
            _ => None,
        })
        .expect("live CLI execution");
    let workspace_id = active
        .iter()
        .find_map(|e| match e {
            Entity::Run(run) if &run.id == run_id => run.workspace_id.as_ref(),
            _ => None,
        })
        .expect("workspace assigned to the CLI run");
    let workspace = active
        .iter()
        .find_map(|e| match e {
            Entity::Workspace(w) if &w.id == workspace_id => Some(&w.path),
            _ => None,
        })
        .expect("assigned workspace path");
    let cwd = fs::read_to_string(dir.path().join("fixture cli.cwd")).unwrap();
    assert_eq!(
        fs::canonicalize(workspace).unwrap(),
        std::path::Path::new(cwd.trim_end_matches('\n'))
    );
    if mode == "stream-json" {
        let args = fs::read_to_string(dir.path().join("fixture cli.args")).unwrap();
        assert!(args.contains("--model\ngemini-test\n"));
        assert!(args.contains("--approval-mode\nplan\n"));
        assert!(!args.contains("CLI invocation fixture"));
        let prompt = fs::read_to_string(dir.path().join("fixture cli.prompt")).unwrap();
        assert!(prompt.contains("CLI invocation fixture"));
        assert!(prompt.contains("result_schema"));
    }
    cancel_and_settle(&mut client, mission_id);
    #[cfg(target_os = "macos")]
    let remaining = term_platform::identity::process_identity_checked(pid).unwrap();
    #[cfg(not(target_os = "macos"))]
    let remaining = term_platform::identity::process_identity(pid);
    assert_ne!(
        remaining.as_ref(),
        Some(&identity),
        "cancelled CLI still alive"
    );
    let ended = mission_entities(&mut client, mission_id);
    assert!(ended.iter().any(|e| matches!(e, Entity::Exec(exec)
        if exec.identity.as_ref() == Some(&identity) && exec.state == ExecState::Exited)));
    assert!(ended
        .iter()
        .any(|e| matches!(e, Entity::Run(run) if run.state == RunState::Cancelled)));
    assert!(ended
        .iter()
        .any(|e| matches!(e, Entity::Task(task) if task.state == TaskState::Cancelled)));
}
