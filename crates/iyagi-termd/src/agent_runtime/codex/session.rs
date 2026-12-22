//! Shared session validation. Never forward arbitrary RPC messages or data to the UI.
use super::*;
use term_contracts::mission::error::MissionRpcError;
use term_contracts::mission::rpc::CodexSessionCheck;

const TIMEOUT: Duration = Duration::from_secs(12);

fn rejection(error: &Value) -> (MissionErrorCode, &'static str) {
    use MissionErrorCode::*;
    let info = error["data"].get("codexErrorInfo");
    let code = map_codex_error(info);
    match code {
        AuthRequired => return (code, "auth"),
        ModelUnavailable => return (code, "model"),
        PolicyDenied => return (code, "policy"),
        ProviderRateLimited => return (code, "rate_limit"),
        BudgetExceeded | ContextTooLarge => return (code, "rejected"),
        _ => {}
    }
    let message = error["message"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    // Text only selects a fixed diagnostic. It never authorizes retry or a policy change.
    if message.contains("askforapproval.granular")
        || message.contains("experimentalapi")
        || message.contains("experimental api")
    {
        (CapabilityUnsupported, "experimental")
    } else if message.contains("approval") || message.contains("sandbox") {
        (PolicyDenied, "permissions")
    } else if message.contains("effort") {
        (ModelUnavailable, "effort")
    } else if message.contains("mcp_servers") || message.contains("config") {
        (CapabilityUnsupported, "config")
    } else if error["code"] == -32602 {
        // Some invalid-params replies identify the rejected choice only in
        // data.param. A missing/unknown field is still a protocol error.
        let data = &error["data"];
        match (data["code"].as_str(), data["param"].as_str()) {
            (Some("model_not_found"), _) | (Some("unsupported_value"), Some("model")) => {
                (ModelUnavailable, "model")
            }
            (
                Some("unsupported_value"),
                Some("effort" | "reasoning.effort" | "reasoning_effort"),
            ) => (ModelUnavailable, "effort"),
            _ => (CapabilityUnsupported, "parameters"),
        }
    } else if error["code"] == -32601 {
        (CapabilityUnsupported, "parameters")
    } else {
        (code, "rejected")
    }
}

impl Engine {
    pub(super) fn reject_request(&self, method: &str, error: &Value) {
        let (code, reason) = rejection(error);
        let rpc = error["code"]
            .as_i64()
            .map(|n| n.to_string())
            .unwrap_or_else(|| "unknown".into());
        self.fail(
            code,
            format!("Codex {method} rejected [{reason}] (RPC {rpc})"),
        );
    }

    pub(super) fn check_model(&mut self) -> bool {
        let mut params = json!({});
        let mut cursors = HashSet::new();
        for _ in 0..models::MAX_PAGES {
            let id = self.shared.next_id();
            let Some(response) = self.request(id, "model/list", params) else {
                return false;
            };
            if let Some(error) = response.get("error") {
                self.reject_request("model/list", error);
                return false;
            }
            let result = &response["result"];
            let Some(entries) = result["data"].as_array() else {
                self.fail(
                    MissionErrorCode::ResultInvalid,
                    "model/list response lacks data",
                );
                return false;
            };
            for entry in entries {
                let Some(model) = models::probe_model(entry) else {
                    continue;
                };
                if model.id != self.cfg.model_id
                    && entry["id"].as_str() != Some(self.cfg.model_id.as_str())
                {
                    continue;
                }
                // A default alone does not define the complete set of supported efforts.
                let explicit = [
                    "supportedReasoningEfforts",
                    "supported_reasoning_efforts",
                    "supported_reasoning_levels",
                ]
                .iter()
                .any(|key| entry[*key].as_array().is_some_and(|a| !a.is_empty()));
                if explicit
                    && !model.efforts.is_empty()
                    && self
                        .cfg
                        .effort
                        .as_ref()
                        .is_some_and(|e| !model.efforts.contains(e))
                {
                    self.fail(
                        MissionErrorCode::ModelUnavailable,
                        "Codex model/list rejected [effort]",
                    );
                    return false;
                }
                return true;
            }
            match &result["nextCursor"] {
                Value::Null => {
                    self.fail(
                        MissionErrorCode::ModelUnavailable,
                        "Codex model/list rejected [model]",
                    );
                    return false;
                }
                Value::String(cursor) if !cursor.is_empty() && cursors.insert(cursor.clone()) => {
                    params = json!({"cursor":cursor});
                }
                _ => break,
            }
        }
        // A partial catalog provides no evidence that the selected model is unavailable.
        self.fail(
            MissionErrorCode::ResultInvalid,
            "Codex model/list rejected [catalog]",
        );
        false
    }
}

fn issue(code: MissionErrorCode, reason: &str) -> MissionRpcError {
    let mut error = MissionRpcError::new(code, "Codex session check failed");
    error.details.reason_code = Some(format!("codex_{reason}"));
    error
}

fn probe_failure(code: MissionErrorCode, message: &str) -> MissionRpcError {
    let reason = match code {
        MissionErrorCode::AuthRequired => "auth",
        MissionErrorCode::ModelUnavailable if message.contains("[effort]") => "effort",
        MissionErrorCode::ModelUnavailable => "model",
        MissionErrorCode::PolicyDenied if message.contains("[permissions]") => "permissions",
        MissionErrorCode::PolicyDenied => "policy",
        MissionErrorCode::ProviderRateLimited => "rate_limit",
        _ if message.contains("[experimental]") => "experimental",
        _ if message.contains("[config]") => "config",
        _ if message.contains("[parameters]") => "parameters",
        _ if message.starts_with("initialize response")
            || message.starts_with("Codex initialize rejected") =>
        {
            "initialize"
        }
        _ if message.starts_with("model/list response")
            || message.starts_with("Codex model/list rejected") =>
        {
            "catalog"
        }
        _ if message.starts_with("Codex thread/start rejected") => "rejected",
        _ => "connection",
    };
    let mut error = issue(code, reason);
    if message.starts_with("Codex thread/start rejected [")
        || message.starts_with("Codex model/list rejected [")
        || message.starts_with("Codex initialize rejected [")
    {
        error.message = message.to_owned();
    }
    error
}

fn check_thread(
    peer: Arc<dyn ProtocolPeer>,
    cfg: CodexBindingConfig,
    additional: Option<CodexBindingConfig>,
    cwd: PathBuf,
) -> Result<(), MissionRpcError> {
    let bus = Arc::new(BoundedFanout::new());
    let (tx, mut events) = mpsc::unbounded_channel();
    let _queued = bus.add_subscriber(tx);
    let mut engine = Engine {
        run_id: Id::generate(),
        token: 1,
        shared: Arc::new(RunShared::new(&cfg)),
        cfg,
        peer,
        bus,
        streamed_items: HashSet::new(),
        team_items: HashSet::new(),
        activity_at_line_start: true,
        file_changes: approvals::FileChanges::default(),
        task_kind: None,
        cwd,
        prompt: String::new(),
        context_path: PathBuf::new(),
        authenticated: false,
        task_submitted: false,
    };
    if engine.prepare_thread(true, additional) {
        return Ok(());
    }
    while let Ok(event) = events.try_recv() {
        match event {
            AdapterEvent::Failed { code, message, .. }
            | AdapterEvent::FailedBeforeSubmission { code, message, .. } => {
                return Err(probe_failure(code, &message));
            }
            _ => {}
        }
    }
    Err(issue(MissionErrorCode::ProviderUnavailable, "connection"))
}

/// Check each required access mode once, sequentially under one deadline.
/// No API keys, repository path, model turn, usage request or binding mutation.
pub(crate) fn check(binding: &Binding, check: &CodexSessionCheck) -> Result<(), MissionRpcError> {
    use MissionErrorCode::*;
    if binding.auth_route != AuthRoute::Subscription || !(check.read_only || check.writable) {
        return Err(issue(InvalidArgument, "config"));
    }
    let workspace = tempfile::Builder::new()
        .prefix("iyagi-session-")
        .tempdir()
        .map_err(|_| issue(Internal, "connection"))?;
    let auth = auth::AuthLaunch::for_binding(binding, None, workspace.path())
        .map_err(|_| issue(PolicyDenied, "config"))?;
    let mut configs = Vec::new();
    for (needed, write) in [(check.read_only, false), (check.writable, true)] {
        if !needed {
            continue;
        }
        let access = match (write, check.full_access) {
            (true, true) => WorkspaceAccess::FullAccess,
            (true, false) => WorkspaceAccess::Write,
            (false, true) => WorkspaceAccess::DelegatedReadOnly,
            (false, false) => WorkspaceAccess::ReadOnly,
        };
        configs.push(
            CodexBindingConfig::for_access(binding, access, check.allow_network)
                .map_err(|_| issue(InvalidArgument, "config"))?,
        );
    }
    let mut configs = configs.into_iter();
    let first = configs
        .next()
        .ok_or_else(|| issue(InvalidArgument, "config"))?;
    let cwd = workspace.path().to_owned();
    let peer = LivePeer::launch(Path::new(&binding.program), &auth.argv, &cwd, Some(&auth))
        .map_err(|_| issue(ProviderUnavailable, "connection"))?;
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = peer.clone();
    let spawned = std::thread::Builder::new()
        .name("codex-session-check".into())
        .spawn(move || {
            let _ = tx.send(check_thread(worker, first, configs.next(), cwd));
        });
    let result = match spawned {
        Ok(_) => rx
            .recv_timeout(TIMEOUT)
            .unwrap_or_else(|_| Err(issue(ProviderUnavailable, "timeout"))),
        Err(_) => Err(issue(Internal, "connection")),
    };
    peer.close();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(access: WorkspaceAccess) -> CodexBindingConfig {
        let mut binding = crate::agent_runtime::fake::fake_binding();
        binding.runtime = RuntimeKind::Codex;
        binding.model_id = "selected".into();
        binding.provider_id = "openai".into();
        binding.auth_route = AuthRoute::Subscription;
        binding.effort = Some("xhigh".into());
        CodexBindingConfig::for_access(&binding, access, false).unwrap()
    }

    fn recorded(effort: &str, thread: Value) -> Arc<RecordedPeer> {
        RecordedPeer::new(vec![
            TranscriptLine::S {
                msg: json!({"id":1,"result":{"userAgent":"codex"}}),
            },
            TranscriptLine::S {
                msg: json!({"id":2,"result":{"account":{"type":"chatgpt"}}}),
            },
            TranscriptLine::S {
                msg: json!({"id":3,"result":{"data":[],"nextCursor":"page2"}}),
            },
            TranscriptLine::S {
                msg: json!({"id":4,"result":{"data":[{
                    "model":"selected","supportedReasoningEfforts":[{"reasoningEffort":effort}]
                }]}}),
            },
            TranscriptLine::S { msg: thread },
            TranscriptLine::S {
                msg: json!({"id":6,"result":{"model":"selected","thread":{"id":"write"}}}),
            },
            TranscriptLine::Eof,
        ])
    }

    #[test]
    fn session_check_negotiates_granular_rules_without_a_turn() {
        let peer = recorded(
            "xhigh",
            json!({"id":5,"result":{"model":"selected","thread":{"id":"read"}}}),
        );
        check_thread(
            peer.clone(),
            config(WorkspaceAccess::DelegatedReadOnly),
            Some(config(WorkspaceAccess::FullAccess)),
            std::env::temp_dir(),
        )
        .unwrap();
        assert_eq!(
            peer.sent_methods(),
            [
                "initialize",
                "initialized",
                "account/read",
                "model/list",
                "model/list",
                "thread/start",
                "thread/start"
            ]
        );
        let sent = peer.sent_messages();
        assert_eq!(sent[0]["params"]["capabilities"]["experimentalApi"], true);
        assert_eq!(sent[4]["params"]["cursor"], "page2");
        for (msg, sandbox) in sent[5..].iter().zip(["read-only", "workspace-write"]) {
            assert_eq!(msg["params"]["ephemeral"], true);
            assert_eq!(msg["params"]["sandbox"], sandbox);
            assert_eq!(
                msg["params"]["approvalPolicy"]["granular"]["sandbox_approval"],
                false
            );
            assert!(msg["params"].get("input").is_none());
        }
    }

    #[test]
    fn a_repeated_cursor_does_not_disqualify_the_model() {
        let peer = RecordedPeer::new(vec![
            TranscriptLine::S {
                msg: json!({"id":1,"result":{"userAgent":"codex"}}),
            },
            TranscriptLine::S {
                msg: json!({"id":2,"result":{"account":{"type":"chatgpt"}}}),
            },
            TranscriptLine::S {
                msg: json!({"id":3,"result":{"data":[],"nextCursor":"same"}}),
            },
            TranscriptLine::S {
                msg: json!({"id":4,"result":{"data":[],"nextCursor":"same"}}),
            },
            TranscriptLine::Eof,
        ]);
        let error = check_thread(
            peer.clone(),
            config(WorkspaceAccess::ReadOnly),
            None,
            std::env::temp_dir(),
        )
        .unwrap_err();
        assert_eq!(error.details.reason_code.as_deref(), Some("codex_catalog"));
        assert_eq!(
            peer.sent_methods(),
            [
                "initialize",
                "initialized",
                "account/read",
                "model/list",
                "model/list"
            ]
        );
    }

    #[test]
    fn invalid_effort_stops_before_session_creation() {
        let peer = recorded("low", Value::Null);
        let error = check_thread(
            peer.clone(),
            config(WorkspaceAccess::Write),
            None,
            std::env::temp_dir(),
        )
        .unwrap_err();
        assert_eq!(error.details.reason_code.as_deref(), Some("codex_effort"));
        assert!(!peer
            .sent_methods()
            .iter()
            .any(|method| method == "thread/start"));
    }

    #[test]
    fn invalid_selection_and_incompatible_protocol_have_distinct_repairs() {
        for (field, reason) in [
            ("model", "codex_model"),
            ("reasoning.effort", "codex_effort"),
            ("unrecognized", "codex_parameters"),
        ] {
            let peer = recorded(
                "xhigh",
                json!({"id":5,"error":{
                    "code":-32602, "message":"invalid params private-text",
                    "data":{"code":"unsupported_value","param":field,"value":"private-value"}
                }}),
            );
            let error = check_thread(
                peer.clone(),
                config(WorkspaceAccess::Write),
                None,
                std::env::temp_dir(),
            )
            .unwrap_err();
            assert_eq!(error.details.reason_code.as_deref(), Some(reason));
            assert!(!error.message.contains("private"));
            assert!(!peer
                .sent_methods()
                .iter()
                .any(|method| method == "turn/start"));
        }
    }

    #[test]
    fn rejection_preserves_stage_and_rpc_code_but_never_raw_provider_output() {
        let peer = recorded(
            "xhigh",
            json!({"id":5,"error":{
                "code":-32602, "message":"askForApproval.granular requires experimentalApi private-text",
                "data":{"token":"private-token"}
            }}),
        );
        let error = check_thread(
            peer.clone(),
            config(WorkspaceAccess::FullAccess),
            None,
            std::env::temp_dir(),
        )
        .unwrap_err();
        assert_eq!(error.code, MissionErrorCode::CapabilityUnsupported);
        assert_eq!(
            error.details.reason_code.as_deref(),
            Some("codex_experimental")
        );
        assert_eq!(
            error.message,
            "Codex thread/start rejected [experimental] (RPC -32602)"
        );
        assert!(!peer
            .sent_methods()
            .iter()
            .any(|method| method == "turn/start"));
    }
}
