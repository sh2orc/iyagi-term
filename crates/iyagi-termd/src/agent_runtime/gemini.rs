//! Gemini CLI headless adapter. A new session per run, using the user's CLI login.
//! The final result event carries status and counters, not the assistant's answer.
use std::{collections::BTreeMap, io, path::PathBuf, sync::Arc};

use serde_json::{json, Value};
use term_contracts::mission::types::RuntimeKind;

use super::claude::{ClaudePrintAdapter, LaunchPlan, PrintRunDriver};
use super::{capability_evidence, AgentAdapter, RunStart, WorkspaceAccess};
use crate::exec::{ExecSupervisor, MAX_LINE_BYTES};

pub fn adapter(
    supervisor: Arc<ExecSupervisor>,
    runtime: tokio::runtime::Handle,
) -> Arc<dyn AgentAdapter> {
    ClaudePrintAdapter::gemini(supervisor, runtime)
}

pub(super) fn launch_plan(run: &RunStart) -> io::Result<LaunchPlan> {
    let binding = &run.binding;
    let model = binding.model_id.trim();
    let program = PathBuf::from(&binding.program);
    if binding.runtime != RuntimeKind::Gemini
        || !capability_evidence::adapter_supports_route(binding)
        || !program.is_absolute()
        || model.is_empty()
        || model.starts_with('-')
        || model.chars().any(char::is_control)
        || binding.effort.is_some()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid Gemini CLI binding",
        ));
    }
    let cwd = run
        .workspace
        .clone()
        .filter(|p| p.is_absolute())
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "Gemini requires a workspace")
        })?;
    let approval = match run.workspace_access {
        WorkspaceAccess::ReadOnly | WorkspaceAccess::DelegatedReadOnly => "plan",
        WorkspaceAccess::Write | WorkspaceAccess::FullAccess => "auto_edit",
    };
    // Use only the CLI's local sign-in. Never copy provider keys into the binding or argv.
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
    ] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.to_owned(), value);
        }
    }
    if let Some(path) = term_integrations::system::path_env_for(&program) {
        env.insert("PATH".into(), path.to_string_lossy().into_owned());
    }
    let home = env
        .get(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| io::Error::other("Gemini CLI login home unavailable"))?;
    Ok(LaunchPlan {
        program,
        argv: [
            "--output-format",
            "stream-json",
            "--model",
            model,
            "--approval-mode",
            approval,
            "--prompt",
            "Follow the task on stdin. Return only the required JSON envelope without Markdown.",
        ]
        .map(str::to_owned)
        .into(),
        cwd,
        env,
        env_clear: true,
        stdin: run.prompt_stdin.as_bytes().to_vec(),
        config_dir: home.join(".gemini"),
        resume_session: None,
        auth_scope: None,
        redactor: None,
        private: None,
    })
}

#[derive(Default)]
pub(super) struct Stream {
    answer: String,
    failed: bool,
}

impl Stream {
    // Normalize only recognized Gemini events. User echoes and tool payloads must
    // never become activity or a provider result.
    pub(super) fn feed(&mut self, driver: &mut PrintRunDriver, line: &[u8]) {
        if line.len() > MAX_LINE_BYTES {
            self.failed = true;
            return;
        }
        let Ok(event) = serde_json::from_slice::<Value>(line) else {
            return;
        };
        let normalized = match event["type"].as_str() {
            Some("init") => json!({"type":"system", "subtype":"init",
                "session_id":event["session_id"], "model":event["model"]}),
            Some("message") if event["role"] == "assistant" => {
                let Some(text) = event["content"].as_str() else {
                    return;
                };
                if self.answer.len() + text.len() > MAX_LINE_BYTES {
                    self.failed = true;
                    return;
                }
                self.answer.push_str(text);
                json!({"type":"stream_event","event":{"delta":{"type":"text_delta","text":text}}})
            }
            Some("tool_use" | "tool_result") => {
                self.answer.clear();
                return;
            }
            Some("error") => {
                self.failed |= event["severity"] == "error";
                return;
            }
            Some("result") => {
                let output = serde_json::from_str::<Value>(self.answer.trim()).ok();
                json!({"type":"result","is_error":self.failed || event["status"] != "success",
                    "structured_output":output, "usage":event["stats"]})
            }
            _ => return,
        };
        driver.feed_line(normalized.to_string().as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_runtime::{claude::FanOut, fake::fake_binding, AdapterEvent};
    use term_contracts::mission::types::{AuthRoute, Id, ProviderResult};

    #[test]
    fn gemini_launch_is_scoped_to_the_bound_route_and_workspace() {
        let mut binding = fake_binding();
        binding.runtime = RuntimeKind::Gemini;
        binding.provider_id = "google".into();
        binding.auth_route = AuthRoute::Subscription;
        binding.program = std::env::temp_dir()
            .join("CLI tools/gemini")
            .to_string_lossy()
            .into();
        binding.model_id = "auto".into();
        let mut run = RunStart {
            task_kind: None,
            mission_id: Id::generate(),
            owner_daemon_id: Id::generate(),
            workspace_access: WorkspaceAccess::Write,
            allow_network: false,
            run_id: Id::generate(),
            fencing_token: 1,
            binding,
            context_path: std::env::temp_dir(),
            workspace: Some(std::env::temp_dir()),
            prompt_stdin: "private task".into(),
        };
        let plan = launch_plan(&run).unwrap();
        assert!(plan.argv.contains(&"auto_edit".to_owned()));
        assert!(!plan.argv.join(" ").contains("private task"));
        assert_eq!(plan.stdin, b"private task");
        assert!(plan.env_clear);
        run.binding.model_id = "--invalid-option".into();
        assert!(launch_plan(&run).is_err());
        run.binding.model_id = "auto".into();
        run.binding.auth_route = AuthRoute::ApiKey;
        assert!(launch_plan(&run).is_err());
        run.binding.auth_route = AuthRoute::Subscription;
        run.workspace = None;
        assert!(launch_plan(&run).is_err());
    }

    fn events(answer: &str, status: &str, exit: i32) -> Vec<AdapterEvent> {
        let fanout = Arc::new(FanOut::default());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        fanout.add_subscriber(tx);
        let mut driver = PrintRunDriver::new(Id::generate(), 1, fanout);
        driver.requires_structured_result = true;
        let mut stream = Stream::default();
        for event in [
            json!({"type":"init","session_id":"fixture","model":"gemini-test"}),
            json!({"type":"message","role":"user","content":"private prompt"}),
            json!({"type":"message","role":"assistant","content":"Checking"}),
            json!({"type":"tool_result","output":"private tool data"}),
            json!({"type":"message","role":"assistant","delta":true,"content":"{\"result\":"}),
            json!({"type":"message","role":"assistant","delta":true,"content":answer}),
            json!({"type":"result","status":status,"stats":{"input_tokens":7,"output_tokens":9}}),
        ] {
            stream.feed(&mut driver, event.to_string().as_bytes());
        }
        driver.finalize(Some(exit), false);
        std::iter::from_fn(|| rx.try_recv().ok()).collect()
    }

    #[test]
    fn gemini_stream_requires_success_exit_and_a_valid_assistant_result() {
        let body = r#"{"kind":"report","report_text":"done","knowledge":[]}}"#;
        let result = events(body, "success", 0);
        assert!(result.iter().any(|event| matches!(
            event,
            AdapterEvent::ModelObserved { model, fencing_token: 1, .. } if model == "gemini-test"
        )));
        assert!(
            matches!(result.first(), Some(AdapterEvent::Started { provider_session_id: Some(id), .. }) if id == "fixture")
        );
        let activity: String = result
            .iter()
            .filter_map(|e| match e {
                AdapterEvent::Activity { chunk, .. } => Some(chunk.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(activity, format!("Checking{{\"result\":{body}"));
        assert!(result.iter().any(|e| matches!(
            e,
            AdapterEvent::Usage {
                input_tokens: Some(7),
                output_tokens: Some(9),
                ..
            }
        )));
        assert!(
            matches!(result.last(), Some(AdapterEvent::Result { result: ProviderResult::Report { report_text, .. }, .. }) if report_text == "done")
        );
        assert!(matches!(
            events("invalid", "success", 0).last(),
            Some(AdapterEvent::InvalidResult { .. })
        ));
        for (status, exit) in [("error", 0), ("success", 1)] {
            assert!(matches!(
                events(body, status, exit).last(),
                Some(AdapterEvent::Failed { .. })
            ));
        }
    }
}
