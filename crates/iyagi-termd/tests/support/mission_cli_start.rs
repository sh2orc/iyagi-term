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

/// Kimi is driven over ACP: the fixture answers the session setup and takes the task on stdin.
#[test]
fn kimi_acp() {
    check_start(None, "1.2.3", "acp");
}

/// Live evidence for the Kimi adapter: a planning and a building turn on the installed CLI and the
/// user's own sign-in. It spends real quota, so it runs only when asked for:
/// `IYAGI_KIMI_LIVE_PROGRAM=/abs/kimi [IYAGI_KIMI_LIVE_MODEL=alias] cargo test … -- --ignored installed_kimi`.
#[test]
#[ignore = "requires IYAGI_KIMI_LIVE_PROGRAM; runs two real Kimi turns"]
fn installed_kimi_plans_and_builds_a_mission_over_acp() {
    let program = std::env::var("IYAGI_KIMI_LIVE_PROGRAM").expect("IYAGI_KIMI_LIVE_PROGRAM");
    let version = std::process::Command::new(&program)
        .arg("--version")
        .output()
        .unwrap();
    let version = String::from_utf8(version.stdout).unwrap().trim().to_owned();
    let daemon = binding_evidence_daemon::EvidenceDaemon::with_setup(
        |state| {
            state.missions = Some(Arc::new(
                MissionService::new(
                    state.storage.clone(),
                    ArtifactStore::new(state.storage.clone(), state.paths.missions_dir()),
                )
                .with_daemon_id(Id::parse(&state.daemon_id).unwrap()),
            ));
        },
        None,
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    // Kimi answers `--version` and `--help` slowly: the second detection reuses both.
    let asked = std::time::Instant::now();
    client.request("runtime.detect", json!({})).unwrap();
    let first = asked.elapsed();
    let asked = std::time::Instant::now();
    let detected = client.request("runtime.detect", json!({})).unwrap();
    eprintln!("detect: first {first:?}, again {:?}", asked.elapsed());
    eprintln!("kimi row: {}", detected["runtimes"][4]);
    let mut binding = fake_binding();
    binding.runtime = term_contracts::mission::types::RuntimeKind::Kimi;
    binding.provider_id = "kimi".into();
    binding.auth_route = term_contracts::mission::types::AuthRoute::Subscription;
    binding.model_id = std::env::var("IYAGI_KIMI_LIVE_MODEL").unwrap_or_else(|_| {
        detected["runtimes"][4]["configured_model_id"]
            .as_str()
            .unwrap()
            .into()
    });
    binding.program = program;
    binding.experimental_version = Some(version);
    client
        .request(
            "binding.save",
            json!({"request_id":uuid(),"expected_revision":"0","binding":binding}),
        )
        .unwrap();
    let probe = client
        .request("binding.probe", json!({"binding_id":binding.id}))
        .unwrap();
    assert_eq!(probe["installation"], "verified", "{probe}");

    let repo = tempfile::tempdir().unwrap();
    run_git(repo.path(), &["init", "-q"]);
    run_git(
        repo.path(),
        &["config", "user.email", "fixture@example.test"],
    );
    run_git(repo.path(), &["config", "user.name", "fixture"]);
    fs::write(repo.path().join("README.md"), "# fixture\n").unwrap();
    run_git(repo.path(), &["add", "."]);
    run_git(repo.path(), &["commit", "-qm", "base"]);
    let goal = upload_artifact(
        &mut client,
        "text/plain",
        b"Add a file named HELLO.txt that contains the single word hello.",
    );
    let mut params = create_params(goal, repo.path().to_str().unwrap(), binding.id.as_str());
    params["expected_base_oid"] = json!(run_git(repo.path(), &["rev-parse", "HEAD"]));
    let made = client.request("mission.create", params).unwrap();
    let mission_id = made["mission_id"].as_str().unwrap().to_owned();
    client
        .request(
            "mission.control",
            json!({"request_id":uuid(),"mission_id":mission_id,"expected_revision":"1","action":"start"}),
        )
        .unwrap();
    let run = eventually(
        || {
            mission_entities(&mut client, &mission_id)
                .into_iter()
                .find_map(|entity| match entity {
                    Entity::Run(run) if run.ended_at.is_some() => Some(run),
                    _ => None,
                })
        },
        Duration::from_secs(600),
    )
    .expect("the planning run must end");
    eprintln!(
        "run: state={:?} failure={:?} model={:?}/{:?} session={:?}",
        run.state,
        run.failure_code,
        run.requested_model,
        run.observed_model,
        run.provider_session_id
    );
    let after = mission_entities(&mut client, &mission_id);
    let tasks: Vec<_> = after
        .iter()
        .filter_map(|entity| match entity {
            Entity::Task(task) => Some(format!("{:?}/{:?}", task.kind, task.state)),
            _ => None,
        })
        .collect();
    eprintln!("tasks: {tasks:?}");
    // The writing turn: Kimi asks before each edit, and only edits inside the workspace pass.
    let built = eventually(
        || {
            mission_entities(&mut client, &mission_id)
                .into_iter()
                .find_map(|entity| match entity {
                    Entity::Run(next) if next.id != run.id && next.ended_at.is_some() => Some(next),
                    _ => None,
                })
        },
        Duration::from_secs(600),
    )
    .expect("the building run must end");
    let wrote = mission_entities(&mut client, &mission_id)
        .iter()
        .find_map(|entity| match entity {
            Entity::Workspace(w) if Some(&w.id) == built.workspace_id.as_ref() => {
                fs::read_to_string(std::path::Path::new(&w.path).join("HELLO.txt")).ok()
            }
            _ => None,
        });
    eprintln!(
        "build: state={:?} failure={:?} wrote={wrote:?}",
        built.state, built.failure_code
    );
    cancel_and_settle(&mut client, &mission_id);
    assert_eq!(built.state, RunState::Succeeded);
    assert_eq!(wrote.as_deref().map(str::trim), Some("hello"));
    assert_eq!(run.state, RunState::Succeeded);
    assert!(
        run.result_ref.is_some(),
        "the plan was stored as the run's result"
    );
    assert!(tasks.len() > 1, "the plan added tasks: {tasks:?}");
    assert_eq!(
        run_git(repo.path(), &["status", "--porcelain"]),
        "",
        "planning is read-only"
    );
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
    if [ "{mode}" = acp ]; then
      printf '%s\n' "$@" > "$0.args"
      while IFS= read -r line; do
        case "$line" in
          *'"method":"initialize"'*) echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1}}}}' ;;
          *'"method":"session/new"'*) echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"fixture"}}}}' ;;
          *'"configId":"mode"'*) echo '{{"jsonrpc":"2.0","id":3,"result":{{"configOptions":[{{"id":"mode","currentValue":"default"}}]}}}}' ;;
          *'"configId":"model"'*) echo '{{"jsonrpc":"2.0","id":4,"result":{{"configOptions":[{{"id":"model","currentValue":"kimi-test"}}]}}}}' ;;
          *'"method":"session/prompt"'*) printf '%s\n' "$line" > "$0.prompt"; break ;;
        esac
      done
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
    } else if mode == "acp" {
        binding.runtime = term_contracts::mission::types::RuntimeKind::Kimi;
        binding.provider_id = "kimi".into();
        binding.auth_route = term_contracts::mission::types::AuthRoute::Subscription;
        binding.model_id = "kimi-test".into();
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
    if mode == "acp" {
        // The task reaches the CLI only after it confirmed manual approval and the model.
        assert_eq!(
            fs::read_to_string(dir.path().join("fixture cli.args")).unwrap(),
            "acp\n"
        );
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
