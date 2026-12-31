//! Real IPC, binding probe, actor, adapter selection and gated subprocess.
//! The temporary CLI records its PID only for the expected mode and waits for cancellation.
//! With a saved connection it also reports whether the key behind the two references arrived.
//! The references come from the `connection add` command that the app runs to register a key.
use super::*;
use iyagi_termd_lib::{
    agent_runtime::fake::fake_binding,
    connections::{run_with, ConnectionCommand, ConnectionStore},
    mission::{artifacts::ArtifactStore, MissionService},
};
use std::{
    fs,
    io::{Seek, Write},
    os::unix::fs::PermissionsExt,
    sync::Arc,
};
use term_contracts::mission::types::{Entity, ExecState, Id, MissionState, RunState, TaskState};

#[path = "credentials.rs"]
mod credentials;
#[path = "../../../term-fixture/src/opencode_server.rs"]
mod opencode_server;

const KEY: &str = "fixture-only-not-a-real-key";
const ASDF_SHIM: &str = "#!/bin/sh\n# asdf-plugin: nodejs 20.0.0\n: > \"$0.ran\"\nexit 1\n";

#[test]
fn codex_app_server() {
    check_start(Some("codex-api"), "codex-cli 1.2.3", "app-server");
}

#[test]
fn claude_print() {
    check_start(Some("claude-api"), "1.2.3 (Claude Code)", "-p");
}

#[test]
fn opencode_serve() {
    check_start(Some("openai-api"), "1.2.3", "serve");
}

/// A coding plan key is a subscription route with references, unlike a CLI sign-in.
#[test]
fn opencode_serve_with_a_coding_plan_key() {
    check_start(Some("zai-coding"), "1.2.3", "serve");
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

/// The server of `opencode_completes_a_mission`, which runs this test binary as its CLI: a separately
/// built `term-fixture` can be older than the test. Does nothing in an ordinary run.
#[test]
fn opencode_fixture_server() {
    if std::env::var_os("IYAGI_FIXTURE_SERVER_VERSION").is_some() {
        println!(); // The daemon reads the address from a line of its own.
        opencode_server::run("127.0.0.1", 0).unwrap();
    }
}

/// A whole mission on a saved OpenCode connection: the key registration, one server per run, its
/// session, prompt and events, then the user's acceptance. The loopback fixture answers without a
/// model or an outside request, so this is no evidence for an installed OpenCode.
#[test]
fn opencode_completes_a_mission() {
    use term_contracts::mission::types::{Phase, TaskKind};
    let dir = tempfile::tempdir().unwrap();
    let program = dir.path().join("opencode");
    let script = format!(
        "#!/bin/sh\n[ \"$1\" = --version ] && echo 1.2.3 && exit\n\
         IYAGI_FIXTURE_SERVER_VERSION=1.2.3 exec '{}' --exact --nocapture \
         mission_cli_start::opencode_fixture_server\n",
        std::env::current_exe().unwrap().display()
    );
    fs::write(&program, script).unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
    let vault = credentials::MemoryCredentials::new();
    let store = || ConnectionStore::with_credentials(dir.path().join("connections"), vault.clone());
    let info = connection_add(store(), "openai-api");
    let daemon = start_daemon(store());
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut binding = json!(fake_binding());
    for field in [
        "runtime",
        "provider_id",
        "auth_route",
        "credential_ref",
        "endpoint_ref",
    ] {
        binding[field] = info[field].clone();
    }
    assert_eq!(binding["runtime"], "opencode");
    binding["program"] = json!(program);
    binding["experimental_version"] = json!("1.2.3");
    client
        .request(
            "binding.save",
            json!({"request_id":uuid(),"expected_revision":"0","binding":binding}),
        )
        .unwrap();
    let probe = client
        .request("binding.probe", json!({"binding_id":binding["id"]}))
        .unwrap();
    assert_eq!(probe["installation"], "verified", "{probe}");

    let repo = tempfile::tempdir().unwrap();
    run_git(repo.path(), &["init", "-q"]);
    run_git(
        repo.path(),
        &["config", "user.email", "fixture@example.test"],
    );
    run_git(repo.path(), &["config", "user.name", "fixture"]);
    run_git(repo.path(), &["commit", "-qm", "base", "--allow-empty"]);
    let base = run_git(repo.path(), &["rev-parse", "HEAD"]);
    let goal = upload_artifact(&mut client, "text/plain", b"Write opencode.txt");
    let mut params = create_params(
        goal,
        repo.path().to_str().unwrap(),
        binding["id"].as_str().unwrap(),
    );
    params["expected_base_oid"] = json!(base);
    params["requirements"][0]["human_check"] = json!(true);
    let requirement = params["requirements"][0]["id"].clone();
    let made = client.request("mission.create", params).unwrap();
    let mission_id = made["mission_id"].as_str().unwrap();
    client
        .request(
            "mission.control",
            json!({"request_id":uuid(),"mission_id":mission_id,"expected_revision":"1","action":"start"}),
        )
        .unwrap();
    let ready = eventually(
        || {
            let entities = mission_entities(&mut client, mission_id);
            entities
                .iter()
                .any(|e| matches!(e, Entity::Mission(m) if m.phase == Phase::AwaitingAcceptance))
                .then_some(entities)
        },
        Duration::from_secs(45),
    )
    .unwrap_or_else(|| panic!("{:#?}", mission_entities(&mut client, mission_id)));

    // The plan, the build and the review each came from an OpenCode session on the chosen model.
    let mut kinds = Vec::new();
    for entity in &ready {
        let Entity::Run(run) = entity else { continue };
        let Some(session) = &run.provider_session_id else {
            continue;
        };
        assert_eq!(session, "ses_fixture");
        assert_eq!(run.state, RunState::Succeeded);
        assert_eq!(run.observed_model.as_deref(), binding["model_id"].as_str());
        let task = ready.iter().find_map(|e| match e {
            Entity::Task(task) if task.id == run.task_id => Some(task.kind),
            _ => None,
        });
        kinds.push(task.unwrap());
    }
    kinds.sort_by_key(|kind| *kind as u8);
    assert_eq!(
        kinds,
        [TaskKind::Plan, TaskKind::Implement, TaskKind::Review]
    );
    let current = ready.iter().find_map(|e| match e {
        Entity::Mission(mission) => mission.candidate_id.as_ref(),
        _ => None,
    });
    let candidate = ready
        .iter()
        .find_map(|e| match e {
            Entity::Candidate(candidate) if Some(&candidate.id) == current => Some(candidate),
            _ => None,
        })
        .unwrap();
    let file = format!("{}:opencode.txt", candidate.commit_oid);
    assert_eq!(
        run_git(repo.path(), &["show", &file]),
        "from the fixture server"
    );
    at_current_revision(
        &mut client,
        mission_id,
        "mission.accept",
        json!({"mission_id":mission_id,"candidate_id":candidate.id,
            "acknowledged_verification_ids":[],"human_requirement_ids":[requirement]}),
    );
    let done = mission_entities(&mut client, mission_id);
    assert!(done
        .iter()
        .any(|e| matches!(e, Entity::Mission(m) if m.state == MissionState::Completed)));
    assert!(done
        .iter()
        .all(|e| !matches!(e, Entity::Exec(exec) if exec.state != ExecState::Exited)));
    assert!(!json!(done).to_string().contains(KEY));
    // The result waits on its own commit: the person's branch and files stay as they were.
    assert_eq!(run_git(repo.path(), &["rev-parse", "HEAD"]), base);
    assert_eq!(run_git(repo.path(), &["status", "--porcelain"]), "");
}

/// asdf's shim finds nothing under the temporary HOME of a run with a key, and starts whatever the
/// repository's `.tool-versions` names. Detection hands over the installed CLI behind it, and a
/// connection an earlier version saved with the shim moves to that CLI when its task starts.
#[test]
fn asdf_installs_start_under_the_temporary_home() {
    use iyagi_termd_lib::agent_runtime::detection::{find_program, DetectionEnv};
    use term_contracts::mission::types::RuntimeKind::{Claude, Opencode};
    for (runtime, name, preset, version, mode) in [
        (Claude, "claude", "claude-api", "1.2.3 (Claude Code)", "-p"),
        (Opencode, "opencode", "openai-api", "1.2.3", "serve"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let shim = dir.path().join(".asdf/shims").join(name);
        let installed = format!(".asdf/installs/nodejs/20.0.0/bin/{name}");
        let installed = dir.path().join(installed);
        for path in [&shim, &installed] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, ASDF_SHIM).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let env = DetectionEnv {
            home: Some(dir.path().into()),
            path: Some(shim.parent().unwrap().into()),
            ..Default::default()
        };
        assert_eq!(find_program(runtime, &env).as_deref(), installed.to_str());
        check_program(dir, installed, Some(shim), Some(preset), version, mode);
    }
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

/// The arguments of the app's `connection_key_add` and the JSON fields it reads back.
fn connection_add(store: ConnectionStore, preset: &str) -> Value {
    #[derive(clap::Parser)]
    struct Cli {
        #[command(subcommand)]
        command: ConnectionCommand,
    }
    let mut key = tempfile::tempfile().unwrap();
    writeln!(key, "{KEY}").unwrap();
    key.rewind().unwrap();
    let preset = format!("--preset={preset}");
    let cli = <Cli as clap::Parser>::parse_from(["connection", "add", "--key-stdin", &preset]);
    let mut printed = Vec::new();
    assert_eq!(run_with(Ok(store), cli.command, key, &mut printed), 0);
    let printed = String::from_utf8(printed).unwrap();
    assert!(!printed.contains(KEY));
    serde_json::from_str(&printed).unwrap()
}

fn start_daemon(connections: ConnectionStore) -> binding_evidence_daemon::EvidenceDaemon {
    binding_evidence_daemon::EvidenceDaemon::with_setup(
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
        Some(Arc::new(connections)),
    )
}

fn check_start(preset: Option<&str>, version: &str, mode: &str) {
    let dir = tempfile::tempdir().unwrap();
    let program = dir.path().join("fixture cli");
    check_program(dir, program, None, preset, version, mode);
}

fn check_program(
    dir: tempfile::TempDir,
    program: std::path::PathBuf,
    shim: Option<std::path::PathBuf>,
    preset: Option<&str>,
    version: &str,
    mode: &str,
) {
    let marker = program.with_extension("called");
    // Codex gets its key over stdin, and only after it confirmed these settings.
    let codex_config = json!({
        "model_provider": "openai", "model_providers": {}, "mcp_servers": {}, "notify": [],
        "openai_base_url": "https://api.openai.com/v1",
        "chatgpt_base_url": "https://chatgpt.com/backend-api/",
        "features": {"apps": false, "plugins": false, "hooks": false, "multi_agent": false,
            "multi_agent_v2": false, "shell_snapshot": false, "browser_use": false,
            "computer_use": false, "in_app_browser": false},
        "shell_environment_policy": {"experimental_use_profile": false},
        "allow_login_shell": false,
        "cli_auth_credentials_store": "ephemeral", "forced_login_method": "api",
    });
    let script = format!(
        r#"#!/usr/bin/env fixture-node
case " $* " in
  *" --version "*) echo '{version}'; exit 0 ;;
  *" {mode} "*)
    key="$ANTHROPIC_API_KEY$IYAGI_PROVIDER_API_KEY"
    if [ "{mode}" = app-server ]; then
      while IFS= read -r line; do
        case "$line" in
          *'"method":"initialize"'*) echo '{{"id":1,"result":{{"userAgent":"fixture","codexHome":"'"$CODEX_HOME"'"}}}}' ;;
          *'"method":"config/read"'*) echo '{{"id":2,"result":{{"config":{codex_config}}}}}' ;;
          *'"method":"account/login/start"'*) key="${{line#*'"apiKey":"'}}"; key="${{key%%'"'*}}"; break ;;
        esac
      done
    fi
    case "$*" in *"{KEY}"*) key="in the arguments" ;; esac
    [ "$key" = "{KEY}" ] && : > "$0.key"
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
    pwd -P > "$0.cwd"; echo "$HOME" > "$0.home"; echo "$$" > "$0.called"; exec /bin/sleep 90 ;;
esac
exit 1
"#
    );
    // An npm launcher names an interpreter that only its own folder has, as after a GUI launch.
    let node = program.with_file_name("fixture-node");
    fs::write(&node, "#!/bin/sh\nexec /bin/sh \"$@\"\n").unwrap();
    fs::set_permissions(&node, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(&program, script).unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
    // The command is another process: it shares only the files and the credential store.
    let vault = credentials::MemoryCredentials::new();
    let store = || ConnectionStore::with_credentials(dir.path().join("connections"), vault.clone());
    let info = preset.map(|preset| connection_add(store(), preset));
    let daemon = start_daemon(store());
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut binding = fake_binding();
    if let Some(mut info) = info {
        binding.runtime = serde_json::from_value(info["runtime"].take()).unwrap();
        binding.provider_id = serde_json::from_value(info["provider_id"].take()).unwrap();
        binding.auth_route = serde_json::from_value(info["auth_route"].take()).unwrap();
        binding.credential_ref = serde_json::from_value(info["credential_ref"].take()).unwrap();
        binding.endpoint_ref = serde_json::from_value(info["endpoint_ref"].take()).unwrap();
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
    let saved = shim.as_ref().unwrap_or(&program);
    if shim.is_some() {
        // A plain CLI at that path leaves the record an earlier version made of the shim itself.
        fs::write(saved, format!("#!/bin/sh\necho '{version}'\n")).unwrap();
    }
    binding.program = saved.to_str().unwrap().into();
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
    assert_eq!(probe["binding"]["program"].as_str(), saved.to_str());
    assert!(!marker.exists());
    if shim.is_some() {
        fs::write(saved, ASDF_SHIM).unwrap();
    }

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
    fs::rename(saved, &moved).unwrap();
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

    fs::rename(&moved, saved).unwrap();
    client.request("mission.control", start()).unwrap();
    let pid = eventually(
        || {
            fs::read_to_string(&marker)
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
        },
        Duration::from_secs(20),
    )
    .expect("the selected CLI adapter must launch the configured executable");
    assert!(!saved.with_extension("ran").exists(), "a shim never runs");
    let identity = term_platform::identity::process_identity(pid).expect("CLI must be alive");
    assert_eq!(
        program.with_extension("key").exists(),
        preset.is_some(),
        "the CLI must receive the key of the saved connection, outside its arguments"
    );
    let home = fs::read_to_string(program.with_extension("home")).unwrap();
    assert_eq!(
        home.trim_end() != std::env::var("HOME").unwrap(),
        preset.is_some(),
        "a run with a key gets a temporary HOME"
    );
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
    let cwd = fs::read_to_string(program.with_extension("cwd")).unwrap();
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
