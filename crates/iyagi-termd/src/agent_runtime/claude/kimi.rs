//! Kimi Code CLI through its Agent Client Protocol server (`kimi acp`), a new
//! session per run on the user's CLI sign-in. Prompt mode (`kimi -p`) reads no
//! stdin, refuses `--plan` and runs every tool unasked, so it cannot keep a
//! read-only task read-only. Over ACP the task travels on stdin and each file
//! change or command asks this adapter first.
use std::collections::{BTreeMap, HashSet};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use term_contracts::mission::{types::RuntimeKind, MissionErrorCode};

use super::{ExecChildSource, LaunchPlan, PrintProcess, PrintStreamSource};
use crate::agent_runtime::{capability_evidence, RunStart};
use crate::exec::{input::ExecInput, output::InboxError, ExecSupervisor, MAX_LINE_BYTES};

type Failure = (MissionErrorCode, &'static str);

pub(super) fn launch_plan(run: &RunStart) -> io::Result<LaunchPlan> {
    let binding = &run.binding;
    let model = binding.model_id.trim();
    let program = PathBuf::from(&binding.program);
    if binding.runtime != RuntimeKind::Kimi
        || !capability_evidence::adapter_supports_route(binding)
        || !program.is_absolute()
        || model.is_empty()
        || model.chars().any(char::is_control)
        || binding.effort.is_some()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid Kimi CLI binding",
        ));
    }
    let cwd = run
        .workspace
        .clone()
        .filter(|p| p.is_absolute())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Kimi requires a workspace"))?;
    // Only the CLI's own sign-in: no provider key reaches the binding, argv or environment.
    let mut env = BTreeMap::new();
    for name in [
        "HOME",
        "USERPROFILE",
        "PATH",
        "LANG",
        "LC_ALL",
        "SystemRoot",
        "PATHEXT",
        "TMPDIR",
        "TEMP",
        "TMP",
        "KIMI_CODE_HOME",
    ] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.to_owned(), value);
        }
    }
    if let Some(path) = term_integrations::system::path_env_for(&program) {
        env.insert("PATH".into(), path.to_string_lossy().into_owned());
    }
    let config_dir = crate::agent_session::kimi_code_home()
        .filter(|p| p.is_absolute())
        .ok_or_else(|| io::Error::other("Kimi CLI login home unavailable"))?;
    Ok(LaunchPlan {
        program,
        argv: vec!["acp".to_owned()],
        cwd,
        env,
        env_clear: true,
        stdin: run.prompt_stdin.as_bytes().to_vec(),
        config_dir,
        resume_session: None,
        auth_scope: None,
        redactor: None,
        private: None,
    })
}

pub(super) fn spawn(
    run: &RunStart,
    plan: &LaunchPlan,
    supervisor: &Arc<ExecSupervisor>,
    runtime: &tokio::runtime::Handle,
    cancel: Arc<std::sync::atomic::AtomicBool>,
) -> io::Result<PrintProcess> {
    let inner = super::spawn_child(run, plan, supervisor, runtime, cancel, true)?;
    let handle = inner.handle.clone();
    let input = handle
        .input()
        .ok_or_else(|| io::Error::other("Kimi ACP process has no stdin"))?;
    Ok(PrintProcess {
        source: Box::new(AcpSource {
            inner,
            input,
            runtime: runtime.clone(),
            session: Session::new(
                run.binding.model_id.trim(),
                &plan.cwd,
                run.workspace_access.writable(),
                run.allow_network,
            ),
            prompt: Some(plan.stdin.clone()),
            failure: None,
            initialized: false,
            ended: false,
        }),
        exec: Some(handle),
    })
}

/// Whether `path` stays in the workspace once links are followed. The file may
/// not exist yet, so the nearest existing ancestor is the one resolved.
fn inside(workspace: &Path, path: &Path) -> bool {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return false;
    }
    let mut probe = path;
    loop {
        if let Ok(real) = std::fs::canonicalize(probe) {
            return real.starts_with(workspace);
        }
        // A link whose target is missing: a write through it lands wherever it points.
        if probe.symlink_metadata().is_ok_and(|file| file.is_symlink()) {
            return false;
        }
        match probe.parent() {
            Some(parent) => probe = parent,
            None => return false,
        }
    }
}

/// What one decoded ACP line asks of the adapter.
#[derive(Default)]
struct Step {
    /// Frames to write back to the CLI, in order.
    replies: Vec<Value>,
    /// A line for the run driver, already in its stream-json shape.
    line: Option<Value>,
    /// The prompt turn ended: close stdin so the CLI exits.
    done: bool,
    /// The CLI started a tool this task may not use: stop the run now.
    denied: bool,
}

/// Protocol state without any I/O, so recorded transcripts drive it in tests.
struct Session {
    model: String,
    workspace: PathBuf,
    writable: bool,
    network: bool,
    id: Option<String>,
    /// Tool calls the CLI announced as file edits.
    edits: HashSet<String>,
    /// Every tool call that passed `permits` when it was announced.
    known: HashSet<String>,
    /// Assistant text since the last tool call: the final answer when the turn ends.
    answer: String,
    oversized: bool,
}

const PROMPT_ID: u64 = 5;

impl Session {
    fn new(model: &str, workspace: &Path, writable: bool, network: bool) -> Self {
        Session {
            model: model.to_owned(),
            // Compare against the real path: the CLI reports resolved locations.
            workspace: std::fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf()),
            writable,
            network,
            id: None,
            edits: HashSet::new(),
            known: HashSet::new(),
            answer: String::new(),
            oversized: false,
        }
    }

    /// Whether the run may go on once the CLI starts this tool. Manual approval
    /// covers edits and commands only: Kimi 2.10.1 fetched a URL without asking
    /// (2026-12-22), and its MCP, agent and scheduling tools were not observed.
    /// So a tool is named here or the run stops, before the call's input is complete.
    fn permits(&self, call: &Value) -> bool {
        match call["title"].as_str() {
            // Read-only, or asked about first (`allows`).
            Some(
                "Read" | "ReadMediaFile" | "Glob" | "Grep" | "Edit" | "Write" | "Bash" | "TodoList"
                | "select_tools",
            ) => true,
            Some("FetchURL" | "WebSearch") => self.network,
            _ => false,
        }
    }

    /// Only a file edit inside the workspace of a writing task runs. Commands,
    /// deletes, moves and fetches are refused, like the Claude adapter's tool
    /// list (Read, Glob, Grep, Edit, Write).
    fn allows(&self, call: &Value) -> bool {
        let locations = call["locations"].as_array();
        self.writable
            && call["toolCallId"]
                .as_str()
                .is_some_and(|id| self.edits.contains(id))
            && locations.is_some_and(|list| {
                !list.is_empty()
                    && list.iter().all(|location| {
                        location["path"]
                            .as_str()
                            .is_some_and(|path| inside(&self.workspace, Path::new(path)))
                    })
            })
    }

    fn permission(&self, id: &Value, params: &Value) -> Value {
        let wanted = if self.allows(&params["toolCall"]) {
            "allow_once"
        } else {
            "reject_once"
        };
        let option = params["options"].as_array().and_then(|options| {
            options
                .iter()
                .find(|option| option["kind"] == wanted)
                .and_then(|option| option["optionId"].as_str())
        });
        let outcome = match option {
            Some(option) => json!({"outcome":"selected","optionId":option}),
            // Without the exact option, never fall back to a broader one.
            None => json!({"outcome":"cancelled"}),
        };
        json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})
    }

    fn note_tool(&mut self, update: &Value) {
        let Some(id) = update["toolCallId"].as_str() else {
            return;
        };
        match update["kind"].as_str() {
            Some("edit") => {
                self.edits.insert(id.to_owned());
            }
            // The kind the CLI gave last stands.
            Some(_) => {
                self.edits.remove(id);
            }
            None => {}
        }
    }

    /// One stdout line after the prompt was sent.
    fn feed(&mut self, line: &[u8]) -> Step {
        let mut step = Step::default();
        let Ok(message) = serde_json::from_slice::<Value>(line) else {
            return step;
        };
        let method = message["method"].as_str();
        if let (Some(method), Some(id)) = (method, message.get("id")) {
            step.replies.push(if method == "session/request_permission" {
                self.permission(id, &message["params"])
            } else {
                // No client file system or terminal is offered.
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"not supported"}})
            });
            return step;
        }
        if method == Some("session/update") {
            let update = &message["params"]["update"];
            match update["sessionUpdate"].as_str() {
                Some("agent_message_chunk") => {
                    let Some(text) = update["content"]["text"].as_str() else {
                        return step;
                    };
                    if self.answer.len() + text.len() > MAX_LINE_BYTES {
                        self.oversized = true;
                        return step;
                    }
                    self.answer.push_str(text);
                    step.line = Some(json!({"type":"stream_event",
                        "event":{"delta":{"type":"text_delta","text":text}}}));
                }
                Some(kind @ ("tool_call" | "tool_call_update")) => {
                    let id = update["toolCallId"].as_str().unwrap_or_default();
                    let announced = kind == "tool_call";
                    if announced {
                        // Text before a tool call is commentary, not the result.
                        self.answer.clear();
                    }
                    self.note_tool(update);
                    // A later update renames the call ("Fetching: …"), so the name is
                    // judged once, and a call that was never announced has none.
                    let passes = if announced {
                        self.permits(update) && {
                            self.known.insert(id.to_owned());
                            true
                        }
                    } else {
                        self.known.contains(id)
                    };
                    if !passes {
                        let name: String = update["title"]
                            .as_str()
                            .unwrap_or("unnamed")
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(80)
                            .collect();
                        step.line = Some(json!({"type":"stream_event","event":{"delta":
                            {"type":"text_delta","text":format!("\nStopped: the {name} tool is not allowed in this task.\n")}}}));
                        step.denied = true;
                    }
                }
                _ => {}
            }
            return step;
        }
        if message["id"] == PROMPT_ID {
            let ended = message["result"]["stopReason"] == "end_turn" && !self.oversized;
            let output = serde_json::from_str::<Value>(self.answer.trim()).ok();
            step.line = Some(json!({"type":"result","is_error":!ended,
                "session_id":self.id,"structured_output":output}));
            step.done = true;
        }
        step
    }
}

struct AcpSource {
    inner: ExecChildSource,
    input: ExecInput,
    runtime: tokio::runtime::Handle,
    session: Session,
    prompt: Option<Vec<u8>>,
    failure: Option<Failure>,
    initialized: bool,
    ended: bool,
}

impl AcpSource {
    fn fail(&mut self, code: MissionErrorCode, message: &'static str) -> bool {
        self.failure = Some((code, message));
        self.input.close();
        false
    }

    fn cancelled(&self) -> bool {
        self.inner.cancel.load(Ordering::Acquire)
    }

    fn send(&mut self, value: &Value) -> bool {
        let mut bytes = match serde_json::to_vec(value) {
            Ok(bytes) if bytes.len() < MAX_LINE_BYTES => bytes,
            _ => {
                return self.fail(
                    MissionErrorCode::ResultInvalid,
                    "Kimi input frame exceeds its byte limit",
                )
            }
        };
        bytes.push(b'\n');
        if self.cancelled() {
            self.input.close();
            return false;
        }
        if self.input.write_blocking(&bytes).is_err() {
            return self.fail(
                MissionErrorCode::OutcomeUnknown,
                "Kimi input delivery was not confirmed",
            );
        }
        true
    }

    /// Send one request and wait for its answer. The CLI may ask for something
    /// meanwhile; before the task is sent every such request is refused.
    fn call(&mut self, id: u64, method: &str, params: Value, deadline: Instant) -> Option<Value> {
        if !self.send(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})) {
            return None;
        }
        loop {
            if self.cancelled() {
                self.input.close();
                return None;
            }
            if Instant::now() >= deadline {
                self.fail(
                    MissionErrorCode::ProviderUnavailable,
                    "Kimi session setup timed out",
                );
                return None;
            }
            let line = match self.inner.lines.recv_timeout(Duration::from_millis(25)) {
                Ok(line) => line,
                Err(InboxError::Timeout) if !self.inner.handle.stdout_done() => continue,
                _ => {
                    self.fail(
                        MissionErrorCode::ProviderUnavailable,
                        "Kimi session setup stream ended",
                    );
                    return None;
                }
            };
            let Ok(message) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            if message.get("method").is_some() {
                if let Some(request) = message.get("id") {
                    let refusal = json!({"jsonrpc":"2.0","id":request,
                        "error":{"code":-32601,"message":"not supported"}});
                    if !self.send(&refusal) {
                        return None;
                    }
                }
                continue;
            }
            if message["id"] != id {
                continue;
            }
            if message.get("error").is_some() {
                // ACP's auth_required. Any other refusal means this CLI cannot run the task.
                if message["error"]["code"] == -32000 {
                    self.fail(MissionErrorCode::AuthRequired, "Kimi sign-in is required");
                } else {
                    self.fail(
                        MissionErrorCode::ProviderUnavailable,
                        "Kimi refused the session setup",
                    );
                }
                return None;
            }
            return Some(message["result"].clone());
        }
    }

    /// Set one session option and confirm the CLI now reports that value.
    fn set_option(&mut self, id: u64, option: &str, value: &str, deadline: Instant) -> bool {
        let Some(session) = self.session.id.clone() else {
            return false;
        };
        let params = json!({"sessionId":session,"configId":option,"value":value});
        let Some(result) = self.call(id, "session/set_config_option", params, deadline) else {
            return false;
        };
        let applied = result["configOptions"].as_array().is_some_and(|options| {
            options
                .iter()
                .any(|entry| entry["id"] == option && entry["currentValue"] == value)
        });
        applied
            || self.fail(
                MissionErrorCode::PolicyDenied,
                "Kimi did not apply the session settings",
            )
    }

    fn handshake(&mut self) -> bool {
        let deadline = Instant::now() + Duration::from_secs(30);
        let client = json!({"protocolVersion":1,"clientCapabilities":
            {"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}});
        if self.call(1, "initialize", client, deadline).is_none() {
            return false;
        }
        let workspace = self.session.workspace.to_string_lossy().into_owned();
        let Some(created) = self.call(
            2,
            "session/new",
            json!({"cwd":workspace,"mcpServers":[]}),
            deadline,
        ) else {
            return false;
        };
        let Some(session) = created["sessionId"].as_str() else {
            return self.fail(MissionErrorCode::ResultInvalid, "Kimi returned no session");
        };
        self.session.id = Some(session.to_owned());
        // The user's own default can be an auto-approving mode. Manual approval is what lets
        // this adapter refuse a change, so the task is not sent unless the CLI confirms it.
        let model = self.session.model.clone();
        self.set_option(3, "mode", "default", deadline)
            && self.set_option(4, "model", &model, deadline)
    }
}

impl PrintStreamSource for AcpSource {
    fn initialize(&mut self) -> Result<(), Failure> {
        if self.initialized {
            return Ok(());
        }
        if self.failure.is_none() && self.handshake() {
            self.initialized = true;
            Ok(())
        } else {
            Err(self.failure.unwrap_or((
                MissionErrorCode::OutcomeUnknown,
                "Kimi session setup was cancelled",
            )))
        }
    }

    fn next_line(&mut self) -> Option<Vec<u8>> {
        if self.initialize().is_err() {
            return None;
        }
        if let Some(prompt) = self.prompt.take() {
            let Ok(prompt) = String::from_utf8(prompt) else {
                self.fail(MissionErrorCode::ResultInvalid, "Kimi prompt is not UTF-8");
                return None;
            };
            // ACP has no output schema, so the task's own `result_schema` is asked for in words.
            let web = if self.session.network {
                ", FetchURL, WebSearch"
            } else {
                ""
            };
            let text = format!(
                "Follow the task below. Use only the Read, Glob, Grep, Edit, Write{web} and \
                 TodoList tools: any other tool call ends this task. Return only one JSON object \
                 that matches its result_schema, without Markdown.\n\n{prompt}"
            );
            let task = json!({"jsonrpc":"2.0","id":PROMPT_ID,"method":"session/prompt","params":
                {"sessionId":self.session.id,"prompt":[{"type":"text","text":text}]}});
            if !self.send(&task) {
                return None;
            }
            let started = json!({"type":"system","subtype":"init",
                "session_id":self.session.id,"model":self.session.model});
            return Some(started.to_string().into_bytes());
        }
        loop {
            if self.cancelled() {
                self.input.close();
                return None;
            }
            let line = self.inner.next_line()?;
            if line.len() > MAX_LINE_BYTES {
                // The reader's mark for output past its limit: the driver fails the run for
                // it, and nothing reads this CLI any more, so it must not keep working.
                let _ = self
                    .inner
                    .handle
                    .stop_blocking(Duration::ZERO, Duration::from_secs(5));
                return Some(line);
            }
            if self.ended {
                // Drain to EOF so the exit code is observed.
                continue;
            }
            let step = self.session.feed(&line);
            if step.denied {
                self.fail(
                    MissionErrorCode::PolicyDenied,
                    "Kimi started a tool this task does not allow",
                );
                self.ended = true;
                // The call's input is still streaming: end the CLI before it can run.
                let _ = self
                    .inner
                    .handle
                    .stop_blocking(Duration::ZERO, Duration::from_secs(5));
            }
            for reply in &step.replies {
                if !self.send(reply) {
                    return None;
                }
            }
            if step.done {
                self.ended = true;
                self.input.close();
            }
            if let Some(line) = step.line {
                return Some(line.to_string().into_bytes());
            }
        }
    }

    fn exit_code(&mut self) -> Option<i32> {
        self.inner.exit_code()
    }

    fn failure(&self) -> Option<Failure> {
        self.failure
    }

    fn task_not_submitted(&self) -> bool {
        self.prompt.is_some()
    }

    fn requires_structured_result(&self) -> bool {
        true
    }
}

impl Drop for AcpSource {
    fn drop(&mut self) {
        self.input.close();
        let exec = self.inner.handle.clone();
        self.runtime.spawn_blocking(move || {
            while exec
                .stop_blocking(Duration::from_secs(10), Duration::from_secs(5))
                .is_err()
            {
                std::thread::sleep(Duration::from_millis(100));
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_runtime::{
        claude::{FanOut, PrintRunDriver},
        fake::fake_binding,
        AdapterEvent, WorkspaceAccess,
    };
    use term_contracts::mission::types::{AuthRoute, Id, ProviderResult};

    fn run(workspace: &Path) -> RunStart {
        let mut binding = fake_binding();
        binding.runtime = RuntimeKind::Kimi;
        binding.provider_id = "kimi".into();
        binding.auth_route = AuthRoute::Subscription;
        binding.program = std::env::temp_dir()
            .join("CLI tools/kimi")
            .to_string_lossy()
            .into();
        binding.model_id = "kimi-code/k3".into();
        RunStart {
            task_kind: None,
            mission_id: Id::generate(),
            owner_daemon_id: Id::generate(),
            workspace_access: WorkspaceAccess::Write,
            allow_network: false,
            run_id: Id::generate(),
            fencing_token: 1,
            binding,
            context_path: std::env::temp_dir(),
            workspace: Some(workspace.to_path_buf()),
            prompt_stdin: "private task".into(),
        }
    }

    #[test]
    fn kimi_launch_keeps_the_task_out_of_argv_and_needs_a_plain_sign_in_route() {
        let dir = tempfile::tempdir().unwrap();
        let mut run = run(dir.path());
        let plan = launch_plan(&run).unwrap();
        assert_eq!(plan.argv, ["acp"]);
        assert_eq!(plan.stdin, b"private task");
        assert!(plan.env_clear);
        run.binding.effort = Some("high".into());
        assert!(launch_plan(&run).is_err());
        run.binding.effort = None;
        run.binding.auth_route = AuthRoute::ApiKey;
        assert!(launch_plan(&run).is_err());
        run.binding.auth_route = AuthRoute::Subscription;
        run.workspace = None;
        assert!(launch_plan(&run).is_err());
    }

    fn permission(session: &Session, call: &str, path: Option<&Path>) -> Value {
        let mut tool = json!({"toolCallId":call});
        if let Some(path) = path {
            tool["locations"] = json!([{"path":path}]);
        }
        // The option list Kimi 2.10.1 sent on 2026-12-21.
        let params = json!({"toolCall":tool,"options":[
            {"optionId":"approve_once","name":"Approve once","kind":"allow_once"},
            {"optionId":"approve_always","name":"Approve for this session","kind":"allow_always"},
            {"optionId":"reject","name":"Reject","kind":"reject_once"}]});
        session.permission(&json!(7), &params)["result"]["outcome"]["optionId"].clone()
    }

    fn announce(session: &mut Session, call: &str, kind: &str) {
        let line = json!({"jsonrpc":"2.0","method":"session/update","params":{"update":
            {"sessionUpdate":"tool_call","toolCallId":call,"title":"Write","kind":kind,"status":"pending"}}});
        let step = session.feed(line.to_string().as_bytes());
        assert!(step.replies.is_empty() && !step.denied);
    }

    #[test]
    fn only_a_writing_task_may_edit_and_only_inside_its_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let file = dir.path().join("src/new.rs");
        let mut writer = Session::new("m", dir.path(), true, false);
        announce(&mut writer, "edit", "edit");
        announce(&mut writer, "shell", "execute");
        assert_eq!(permission(&writer, "edit", Some(&file)), "approve_once");
        assert_eq!(
            permission(&writer, "edit", Some(&outside.path().join("x"))),
            "reject"
        );
        assert_eq!(
            permission(&writer, "edit", Some(&dir.path().join("../x"))),
            "reject"
        );
        // A command names no file, and an unannounced call has no kind to trust.
        assert_eq!(permission(&writer, "shell", None), "reject");
        assert_eq!(permission(&writer, "edit", None), "reject");
        assert_eq!(permission(&writer, "unknown", Some(&file)), "reject");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
            let dangling = dir.path().join("dangling");
            std::os::unix::fs::symlink(outside.path().join("missing"), &dangling).unwrap();
            assert_eq!(permission(&writer, "edit", Some(&dangling)), "reject");
            assert_eq!(
                permission(&writer, "edit", Some(&dir.path().join("link/x"))),
                "reject"
            );
        }
        let mut reader = Session::new("m", dir.path(), false, false);
        announce(&mut reader, "edit", "edit");
        assert_eq!(permission(&reader, "edit", Some(&file)), "reject");
        // No reject option to choose: cancel instead of picking an approval.
        let bare = reader.permission(
            &json!(1),
            &json!({"toolCall":{"toolCallId":"edit"},"options":[
            {"optionId":"approve_once","kind":"allow_once"}]}),
        );
        assert_eq!(bare["result"]["outcome"], json!({"outcome":"cancelled"}));
    }

    #[test]
    fn a_tool_that_runs_without_asking_stops_the_run_unless_the_task_allows_it() {
        let dir = tempfile::tempdir().unwrap();
        let start = |session: &mut Session, title: Value| {
            // The announcement Kimi 2.10.1 sent for FetchURL on 2026-12-22.
            let line = json!({"jsonrpc":"2.0","method":"session/update","params":{"update":
                {"sessionUpdate":"tool_call","toolCallId":"0:tool_a","title":title,"kind":"other","status":"pending"}}});
            session.feed(line.to_string().as_bytes())
        };
        let mut offline = Session::new("m", dir.path(), true, false);
        let step = start(&mut offline, json!("FetchURL"));
        assert!(step.denied);
        let said = step.line.unwrap()["event"]["delta"]["text"].to_string();
        assert!(said.contains("FetchURL"), "{said}");
        for tool in [
            "WebSearch",
            "Agent",
            "CronCreate",
            "mcp__blender__execute_blender_code",
        ] {
            assert!(start(&mut offline, json!(tool)).denied, "{tool}");
        }
        assert!(start(&mut offline, Value::Null).denied, "an unnamed tool");
        let update = |session: &mut Session, id: &str| {
            let line = json!({"jsonrpc":"2.0","method":"session/update","params":{"update":
                {"sessionUpdate":"tool_call_update","toolCallId":id,"title":"Reading a.rs","status":"in_progress"}}});
            session.feed(line.to_string().as_bytes()).denied
        };
        let mut quiet = Session::new("m", dir.path(), true, false);
        assert!(update(&mut quiet, "never announced"));
        assert!(!start(&mut quiet, json!("Read")).denied);
        assert!(
            !update(&mut quiet, "0:tool_a"),
            "the renamed call was already judged"
        );
        for tool in ["Read", "Glob", "Grep", "Edit", "Write", "Bash", "TodoList"] {
            assert!(!start(&mut offline, json!(tool)).denied, "{tool}");
        }
        let mut online = Session::new("m", dir.path(), true, true);
        assert!(!start(&mut online, json!("FetchURL")).denied);
        assert!(start(&mut online, json!("Agent")).denied);
    }

    /// A real child that answers the prompt with `reply` and would leave a marker two
    /// seconds later: the log, the failure, and whether it got that far.
    #[cfg(unix)]
    async fn stopped_child(reply: &str) -> (String, Option<MissionErrorCode>, bool) {
        use crate::agent_runtime::claude::{default_admission_config, healthy_host, noop_persist};
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("kimi");
        std::fs::write(
            &program,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{}}' ;;
    *'"method":"session/new"'*) echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s"}}' ;;
    *'"configId":"mode"'*) echo '{"jsonrpc":"2.0","id":3,"result":{"configOptions":[{"id":"mode","currentValue":"default"}]}}' ;;
    *'"configId":"model"'*) echo '{"jsonrpc":"2.0","id":4,"result":{"configOptions":[{"id":"model","currentValue":"kimi-code/k3"}]}}' ;;
    *'"method":"session/prompt"'*)
      REPLY
      /bin/sleep 2; : > "$0.ran"; exec /bin/sleep 90 ;;
  esac
done
"#
            .replace("REPLY", reply),
        )
        .unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut run = run(dir.path());
        run.binding.program = program.to_string_lossy().into();
        let plan = launch_plan(&run).unwrap();
        let supervisor = Arc::new(ExecSupervisor::new(
            default_admission_config(),
            noop_persist(),
            healthy_host(),
        ));
        let (worker, runtime) = (supervisor.clone(), tokio::runtime::Handle::current());
        let (log, failure) = tokio::task::spawn_blocking(move || {
            let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let mut process = spawn(&run, &plan, &worker, &runtime, cancel).unwrap();
            let mut log = Vec::new();
            while let Some(line) = process.source.next_line() {
                log.extend(line);
            }
            (String::from_utf8(log).unwrap(), process.source.failure())
        })
        .await
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while supervisor.ledger().active_count() > 0 {
            assert!(Instant::now() < deadline, "the CLI is still running");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        (
            log,
            failure.map(|f| f.0),
            dir.path().join("kimi.ran").exists(),
        )
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_refused_tool_ends_the_cli_before_the_call_can_run() {
        let (log, failure, ran) = stopped_child(
            r#"echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call","toolCallId":"t","title":"FetchURL","kind":"other","status":"pending"}}}'"#,
        )
        .await;
        assert_eq!(failure, Some(MissionErrorCode::PolicyDenied));
        assert!(log.contains("the FetchURL tool is not allowed"), "{log}");
        assert!(!ran);
    }

    /// Past the line limit nothing reads the CLI any more, so nothing would refuse its tools.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn output_past_the_line_limit_reaches_the_driver_and_ends_the_cli() {
        let (log, _, ran) =
            stopped_child("/usr/bin/head -c 1200000 /dev/zero | /usr/bin/tr '\\0' x; echo").await;
        assert!(log.len() > MAX_LINE_BYTES, "{}", log.len());
        assert!(!ran);
    }

    fn events(answer: &str, stop: Value, exit: i32) -> Vec<AdapterEvent> {
        let fanout = Arc::new(FanOut::default());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        fanout.add_subscriber(tx);
        let mut driver = PrintRunDriver::new(Id::generate(), 1, fanout);
        driver.requires_structured_result = true;
        let dir = tempfile::tempdir().unwrap();
        let mut session = Session::new("kimi-code/k3", dir.path(), false, false);
        session.id = Some("session_fixture".into());
        driver.feed_line(br#"{"type":"system","subtype":"init","session_id":"session_fixture","model":"kimi-code/k3"}"#);
        let update = |update: Value| json!({"jsonrpc":"2.0","method":"session/update","params":{"update":update}});
        // Shapes recorded from Kimi 2.10.1 on 2026-12-21.
        for message in [
            update(
                json!({"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"private thought"}}),
            ),
            update(
                json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Checking"}}),
            ),
            update(
                json!({"sessionUpdate":"tool_call","toolCallId":"t","title":"Read","kind":"read","status":"pending"}),
            ),
            update(
                json!({"sessionUpdate":"tool_call_update","toolCallId":"t","status":"completed","rawOutput":"private file"}),
            ),
            update(
                json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"{\"result\":"}}),
            ),
            update(
                json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":answer}}),
            ),
            json!({"jsonrpc":"2.0","id":PROMPT_ID,"result":stop}),
            update(json!({"sessionUpdate":"usage_update","used":7,"size":9})),
        ] {
            let step = session.feed(message.to_string().as_bytes());
            if let Some(line) = step.line {
                driver.feed_line(line.to_string().as_bytes());
            }
        }
        driver.finalize(Some(exit), false);
        std::iter::from_fn(|| rx.try_recv().ok()).collect()
    }

    #[test]
    fn kimi_turn_needs_a_finished_turn_a_clean_exit_and_a_valid_final_answer() {
        let body = r#"{"kind":"report","report_text":"done","knowledge":[]}}"#;
        let done = json!({"stopReason":"end_turn"});
        let result = events(body, done.clone(), 0);
        assert!(
            matches!(result.first(), Some(AdapterEvent::Started { provider_session_id: Some(id), .. }) if id == "session_fixture")
        );
        let activity: String = result
            .iter()
            .filter_map(|event| match event {
                AdapterEvent::Activity { chunk, .. } => Some(chunk.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(activity, format!("Checking{{\"result\":{body}"));
        assert!(
            matches!(result.last(), Some(AdapterEvent::Result { result: ProviderResult::Report { report_text, .. }, .. }) if report_text == "done")
        );
        assert!(matches!(
            events("invalid", done.clone(), 0).last(),
            Some(AdapterEvent::InvalidResult { .. })
        ));
        for (stop, exit) in [(json!({"stopReason":"refusal"}), 0), (done, 1)] {
            assert!(matches!(
                events(body, stop, exit).last(),
                Some(AdapterEvent::Failed { .. })
            ));
        }
    }

    #[test]
    fn a_request_this_adapter_does_not_serve_is_refused_not_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = Session::new("m", dir.path(), true, false);
        let step = session.feed(
            br#"{"jsonrpc":"2.0","id":3,"method":"fs/write_text_file","params":{"path":"/etc/x"}}"#,
        );
        assert_eq!(step.replies[0]["error"]["code"], -32601);
        assert!(step.line.is_none() && !step.done);
    }
}
