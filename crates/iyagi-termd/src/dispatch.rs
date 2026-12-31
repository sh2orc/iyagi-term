//! RPC routing (spec `01-contracts.md` §4 — the complete method table).
//!
//! Control connections may call anything; data connections carry ONLY
//! `session.output` events and the `session.ack` method (a second violation
//! closes them).

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use serde_json::json;
use term_contracts::error::ErrorCode;
use term_contracts::ids::{ConnectionId, RequestId, SessionId, ViewId, WorkloadId};
use term_contracts::launch::{Enforcement, LaunchPolicy, LaunchRequest, Priority};
use term_contracts::rpc::{methods, RpcRequest, RpcResponse};
use term_contracts::session::{
    AttachAccess, AttachParams, AttachResult, GuardPolicyParams, InputParams, InputResult,
    ReliefAction, ReliefPolicyParams, ResizeParams, ResizeResult, SessionAck, SessionFocusParams,
    SessionFocusResult, SessionReliefParams, SessionReliefResult, WorkloadGuardResult,
    WorkloadSuspendParams,
};
use term_contracts::state::WorkloadState;
use term_contracts::RpcError;
use term_contracts::U64String;
use term_pty::actor::{ActorError, InputReply};

use crate::automation::diagnostics::observed;
use crate::orchestrator::{self, LaunchOutcome};
use crate::sessions::{self, SessionEntry, ViewEntry};
use crate::state::{ConnRole, DaemonState};

mod mission_lane;

/// What the connection loop should do after routing one request.
pub enum Outcome {
    /// Send this encoded response frame.
    Reply(serde_json::Value),
    /// Validated in wire order; only the completion waits, off the request
    /// loop (input/resize writes, and slow calls via `defer_blocking`).
    Deferred(std::pin::Pin<Box<dyn std::future::Future<Output = serde_json::Value> + Send>>),
    /// No response (`session.ack` on success — spec §4).
    None,
    /// Send (optional) response, then close the connection.
    Close(Option<serde_json::Value>),
}

// Closed object fields mirror LaunchRequest, LaunchPolicy, ExecutorChoice and
// ClaudeProvider. env_overrides is an open string map; argv is a string array.
// Values and shapes are validated by LaunchRequest deserialization below.
fn launch_has_unknown_fields(params: &serde_json::Value) -> bool {
    fn unknown(value: &serde_json::Value, allowed: &[&str]) -> bool {
        value
            .as_object()
            .is_some_and(|fields| fields.keys().any(|key| !allowed.contains(&key.as_str())))
    }
    const REQUEST_FIELDS: &[&str] = &[
        "request_id",
        "profile_id",
        "cwd",
        "program",
        "argv",
        "env_overrides",
        "mode",
        "executor",
        "cols",
        "rows",
        "priority",
        "max_duration_ms",
        "policy",
        "claude_provider",
        "required_architecture",
        "atomic_placement",
        "required_disk_bytes",
        "require_gpu",
        "expected_connection_id",
    ];
    const POLICY_FIELDS: &[&str] = &[
        "reservation_bytes",
        "cpu_slots",
        "enforcement",
        "memory_max_bytes",
        "cpu_max_cores",
        "pids_max",
    ];
    if unknown(params, REQUEST_FIELDS) {
        return true;
    }
    if params
        .get("policy")
        .is_some_and(|value| unknown(value, POLICY_FIELDS))
    {
        return true;
    }
    if let Some(executor) = params.get("executor") {
        let allowed = if executor.get("kind").and_then(|kind| kind.as_str()) == Some("remote") {
            &["kind", "host_id"][..]
        } else {
            &["kind"][..]
        };
        if unknown(executor, allowed) {
            return true;
        }
    }
    params
        .get("claude_provider")
        .is_some_and(|provider| unknown(provider, &["kind", "main_model"]))
}

/// Route one RPC request. `linked_control` is set for data connections;
/// `violations` tracks this connection's data-role violations.
pub async fn route(
    state: Arc<DaemonState>,
    conn: &ConnectionId,
    role: ConnRole,
    linked_control: Option<ConnectionId>,
    request: &RpcRequest,
    violations: &mut u32,
) -> Outcome {
    // Data connections: ack only. Repeated violations close (spec §3).
    if role == ConnRole::Data && request.method != methods::SESSION_ACK {
        *violations += 1;
        let response = RpcResponse::err(
            request.id.clone(),
            RpcError::new(
                ErrorCode::InvalidArgument,
                "data connections carry session.ack only",
            ),
        );
        let value = serde_json::to_value(&response).unwrap_or_default();
        return if *violations >= 2 {
            Outcome::Close(Some(value))
        } else {
            Outcome::Reply(value)
        };
    }

    // O1 mission methods carry their own error vocabulary with structured
    // details (01 §7); they bypass the R1 RpcError wrapper below and answer
    // with a fully formed response frame. Gate off still answers honestly
    // (CAPABILITY_UNSUPPORTED), never an empty fake result.
    if crate::mission::service::is_mission_method(&request.method) {
        return dispatch_mission(Arc::clone(&state), conn.clone(), request).await;
    }

    let result: Result<Option<serde_json::Value>, RpcError> = match request.method.as_str() {
        methods::HELLO => Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "hello is only valid as the first message",
        )),
        methods::SYSTEM_SNAPSHOT => system_snapshot(&state).map(Some),
        methods::WORKLOAD_LAUNCH
        | methods::WORKLOAD_LAUNCH_RESERVED_SHELL
        | methods::WORKLOAD_LAUNCH_RESERVED_SHELL_ARCH
        | methods::WORKLOAD_LAUNCH_RESERVED_SHELL_GPU
        | methods::WORKLOAD_LAUNCH_RESERVED_SHELL_RESOURCES => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            let resources = request.method == methods::WORKLOAD_LAUNCH_RESERVED_SHELL_RESOURCES;
            let gpu = request.method == methods::WORKLOAD_LAUNCH_RESERVED_SHELL_GPU
                || (resources && params.get("require_gpu") == Some(&json!(true)));
            let guarded_arch = request.method == methods::WORKLOAD_LAUNCH_RESERVED_SHELL_ARCH
                || ((gpu || resources) && params.get("required_architecture").is_some());
            let reserved_shell = request.method != methods::WORKLOAD_LAUNCH;
            let conn = conn.clone();
            run_blocking(move || {
                // An automatic placement names the control connection it was
                // decided on. Checking it in the request that executes closes
                // the reconnect race a client-side check leaves open.
                match params.get("expected_connection_id") {
                    None => {}
                    Some(_) if !reserved_shell => {
                        return Err(RpcError::new(
                            ErrorCode::InvalidArgument,
                            "expected_connection_id requires a reserved shell launch",
                        ));
                    }
                    Some(serde_json::Value::String(expected)) if expected == conn.as_str() => {}
                    Some(serde_json::Value::String(_)) => {
                        return Err(RpcError::new(
                            ErrorCode::InvalidState,
                            "the connection changed since placement",
                        )
                        .with_details(json!({ "reason_code": "connection_changed" })));
                    }
                    Some(_) => {
                        return Err(RpcError::new(
                            ErrorCode::InvalidArgument,
                            "expected_connection_id must be a string",
                        ));
                    }
                }
                // Unknown resource requirements cannot be silently ignored.
                if launch_has_unknown_fields(&params) {
                    return Err(RpcError::new(
                        ErrorCode::InvalidArgument,
                        "launch request contains unsupported fields",
                    ));
                }
                let disk_bytes = if resources {
                    if params
                        .get("require_gpu")
                        .is_some_and(|value| !value.is_boolean())
                    {
                        return Err(RpcError::new(
                            ErrorCode::InvalidArgument,
                            "require_gpu must be a boolean",
                        ));
                    }
                    Some(
                        params
                            .get("required_disk_bytes")
                            .and_then(|value| value.as_str())
                            .filter(|value| {
                                !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
                            })
                            .and_then(|value| value.parse::<u64>().ok())
                            .filter(|value| *value > 0)
                            .ok_or_else(|| {
                                RpcError::new(
                                    ErrorCode::InvalidArgument,
                                    "required_disk_bytes must be a positive decimal string",
                                )
                            })?,
                    )
                } else {
                    if params.get("required_disk_bytes").is_some()
                        || params.get("require_gpu").is_some()
                    {
                        return Err(RpcError::new(
                            ErrorCode::InvalidArgument,
                            "use workload.launch_reserved_shell_resources_v1 for disk requirements",
                        ));
                    }
                    None
                };
                if params.get("atomic_placement").is_some() {
                    return Err(RpcError::new(
                        ErrorCode::InvalidArgument,
                        "use workload.launch_reserved_shell for atomic shell placement",
                    ));
                }
                if guarded_arch {
                    let architecture = params.get("required_architecture").and_then(|v| v.as_str());
                    if !matches!(architecture, Some("aarch64" | "x86_64")) {
                        return Err(RpcError::new(
                            ErrorCode::InvalidArgument,
                            "required_architecture must be aarch64 or x86_64",
                        ));
                    }
                    if architecture != Some(std::env::consts::ARCH) {
                        return Err(RpcError::new(
                            ErrorCode::CapabilityUnavailable,
                            "daemon architecture does not match the required architecture",
                        ));
                    }
                } else if params.get("required_architecture").is_some() {
                    return Err(RpcError::new(
                        ErrorCode::InvalidArgument,
                        "use workload.launch_reserved_shell_arch for architecture requirements",
                    ));
                }
                let req: LaunchRequest = serde_json::from_value(params)
                    .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
                let outcome = if let Some(bytes) = disk_bytes {
                    orchestrator::launch_reserved_shell_resources(
                        Arc::clone(&state),
                        req,
                        guarded_arch,
                        gpu,
                        bytes,
                    )
                } else if gpu {
                    orchestrator::launch_reserved_shell_gpu(Arc::clone(&state), req, guarded_arch)
                } else if guarded_arch {
                    orchestrator::launch_reserved_shell_arch(Arc::clone(&state), req)
                } else if reserved_shell {
                    orchestrator::launch_reserved_shell(Arc::clone(&state), req)
                } else {
                    orchestrator::launch(Arc::clone(&state), req)
                };
                outcome.map(|o| {
                    let device = gpu
                        .then(|| state.ledger.gpu_device_for(&o.workload_id))
                        .flatten();
                    let disk = resources
                        .then(|| state.ledger.disk_for(&o.workload_id))
                        .flatten();
                    let mut result = launch_result(o);
                    if gpu {
                        result["gpu_device_id"] = json!(device);
                    }
                    if resources {
                        result["disk_reservation"] =
                            json!(disk
                                .map(|d| json!({"mount": d.mount, "bytes": d.bytes.to_string()})));
                    }
                    Some(result)
                })
            })
            .await
        }
        methods::WORKLOAD_CANCEL_QUEUED => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || {
                let workload_id: WorkloadId = parse_id(&params, "workload_id")?;
                let state = orchestrator::cancel_queued_workload(state, &workload_id)?;
                Ok(Some(json!({ "state": state })))
            })
            .await
        }
        methods::WORKLOAD_CANCEL => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || {
                let workload_id: WorkloadId = parse_id(&params, "workload_id")?;
                let force = match params.get("force") {
                    None => false,
                    Some(value) => value.as_bool().ok_or_else(|| {
                        RpcError::new(ErrorCode::InvalidArgument, "force must be a boolean")
                    })?,
                };
                let state = orchestrator::cancel_workload_with_force(state, &workload_id, force)?;
                Ok(Some(json!({ "state": state })))
            })
            .await
        }
        methods::WORKLOAD_REPRIORITIZE => workload_reprioritize(&state, &request.params).map(Some),
        methods::WORKLOAD_UPDATE_POLICY => {
            workload_update_policy(&state, &request.params).map(Some)
        }
        // 프로세스 표 전체 스캔(관리 그룹 멤버 열거 또는 셸 PTY 루트 트리
        // 훑기)은 블로킹 OS 호출이다 — async 연결 루프의 워커를 붙잡지 않게
        // blocking worker로 보낸다(search·relief와 같은 패턴).
        methods::WORKLOAD_PROCESSES => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            return defer_blocking(&request.id, move || {
                workload_processes(&state, &params).map(Some)
            });
        }
        methods::SESSION_ATTACH => {
            let state = Arc::clone(&state);
            let conn = conn.clone();
            let params = request.params.clone();
            run_blocking(move || session_attach(&state, &conn, &params).map(Some)).await
        }
        methods::SESSION_DETACH => session_detach(&state, conn, &request.params).map(Some),
        methods::SESSION_INPUT => {
            // Split in two: validation (session/epoch/ownership/guard checks
            // and the `input_in_flight` reservation — a handful of mutex
            // locks, never blocks) runs INLINE in wire order; only the PTY
            // write (up to 750 ms on a stalled program) defers to the
            // blocking pool. Deferring the whole thing let a later
            // `session.take_control`/`session.detach` on the same connection
            // execute first, so this input failed NOT_INPUT_OWNER /
            // STALE_EPOCH and the client answered with a full pane reattach
            // (screen clear + journal replay). Awaiting the write inline,
            // in turn, parked a runtime worker AND the connection's read
            // loop — one pane whose program stopped reading delayed every
            // other pane's keys on the same control connection.
            match session_input_begin(&state, conn, &request.params) {
                Ok(pending) => {
                    let state = Arc::clone(&state);
                    let id = request.id.clone();
                    return Outcome::Deferred(Box::pin(async move {
                        let result =
                            run_blocking(move || session_input_finish(&state, pending).map(Some))
                                .await
                                .map(Option::unwrap_or_default);
                        let response = match result {
                            Ok(value) => RpcResponse::ok(id, value),
                            Err(error) => RpcResponse::err(id, error),
                        };
                        serde_json::to_value(response).unwrap_or_default()
                    }));
                }
                Err(error) => Err(error),
            }
        }
        methods::SESSION_RESIZE => match session_resize(&state, conn, &request.params) {
            Ok(pending) => {
                let state = Arc::clone(&state);
                let conn = conn.clone();
                let id = request.id.clone();
                return Outcome::Deferred(Box::pin(async move {
                    let response = match pending.complete(&state, &conn).await {
                        Ok(value) => RpcResponse::ok(id, value),
                        Err(error) => RpcResponse::err(id, error),
                    };
                    serde_json::to_value(response).unwrap_or_default()
                }));
            }
            Err(error) => Err(error),
        },
        methods::SESSION_ACK => session_ack(&state, linked_control, &request.params),
        // session.search는 저널 수십 MiB를 읽는 블로킹 스캔(스토리지 조회
        // 포함) — async 연결 루프의 워커를 붙잡지 않게 blocking worker로
        // 보낸다(launch/attach와 같은 패턴).
        methods::SESSION_SEARCH => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            return defer_blocking(&request.id, move || {
                session_search(&state, &params).map(Some)
            });
        }
        methods::SESSION_HANDOFF_RULES => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || crate::handoff_rules::rpc(&state, params).map(Some)).await
        }
        methods::SESSION_HANDOFF => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            return defer_blocking(&request.id, move || {
                crate::handoff::prepare(&state, params).map(Some)
            });
        }
        methods::SESSION_TAKE_CONTROL => {
            session_take_control(&state, conn, &request.params).map(Some)
        }
        methods::SESSION_FOCUS => session_focus(&state, conn, &request.params).map(Some),
        // 08 §2: 수동 완화는 OS 호출(프로세스 트리 관측 + setpriority)을
        // 포함한다 — `ResourcePlatform`은 블로킹 계약이므로 async executor가
        // 아니라 blocking worker에서 돈다.
        methods::SESSION_RELIEF => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || session_relief(&state, &params).map(Some)).await
        }
        methods::RELIEF_SET_POLICY => relief_set_policy(&state, &request.params).map(Some),
        methods::GATEWAY_STATUS => gateway_status(&state).map(Some),
        methods::GATEWAY_SET_POLICY => gateway_set_policy(&state, &request.params).map(Some),
        methods::WORKLOAD_SUSPEND => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || workload_guard(&state, &params, true).map(Some)).await
        }
        methods::WORKLOAD_RESUME => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || workload_guard(&state, &params, false).map(Some)).await
        }
        methods::GUARD_SET_POLICY => guard_set_policy(&state, &request.params).map(Some),
        methods::INTERVENTION_REPORT => intervention_report(&state, &request.params).map(Some),
        methods::INTERVENTION_LIST => intervention_list(&state).map(Some),
        // 에이전트 세션 식별(02 §8): 모두 스토리지를 건드리므로 blocking
        // worker에서 돈다(launch/cancel과 같은 패턴).
        methods::AGENT_SESSION_REPORT => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || agent_session_report(&state, &params).map(Some)).await
        }
        methods::AGENT_SESSION_LIST => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            return defer_blocking(&request.id, move || {
                agent_session_list(&state, &params).map(Some)
            });
        }
        methods::AGENT_SESSION_FORGET => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || agent_session_forget(&state, &params).map(Some)).await
        }
        // 예약 명령: 셋 다 스토리지를 건드린다 — blocking worker 패턴.
        methods::SCHEDULE_CREATE => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || schedule_create(&state, &params).map(Some)).await
        }
        methods::SCHEDULE_LIST => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            return defer_blocking(&request.id, move || {
                schedule_list(&state, &params).map(Some)
            });
        }
        methods::SCHEDULE_CANCEL => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || schedule_cancel(&state, &params).map(Some)).await
        }
        // 자동 입력 규칙: 스토리지를 건드린다 — blocking worker 패턴.
        methods::TERMINAL_PROJECT => {
            let params = request.params.clone();
            run_blocking(move || {
                let input = serde_json::from_value(params).map_err(|_| {
                    RpcError::new(ErrorCode::InvalidArgument, "invalid project request")
                })?;
                encode(&crate::terminal_project::request(&state, input)?).map(Some)
            })
            .await
        }
        methods::TERMINAL_PALETTE => {
            let params = request.params.clone();
            run_blocking(move || {
                let input = serde_json::from_value(params).map_err(|_| {
                    RpcError::new(ErrorCode::InvalidArgument, "invalid palette request")
                })?;
                encode(&crate::automation::palette::request(&state, input)?).map(Some)
            })
            .await
        }
        methods::TERMINAL_LINK => {
            let params = request.params.clone();
            run_blocking(move || {
                let input = serde_json::from_value(params).map_err(|_| {
                    RpcError::new(ErrorCode::InvalidArgument, "invalid terminal link request")
                })?;
                encode(&crate::automation::links::request(&state, input)?).map(Some)
            })
            .await
        }
        methods::AUTOMATION_FIELDS => {
            let params = request.params.clone();
            run_blocking(observed(
                Arc::clone(&state),
                &request.method,
                move |state| {
                    let input = serde_json::from_value(params).map_err(|_| {
                        RpcError::new(ErrorCode::InvalidArgument, "invalid field request")
                    })?;
                    encode(&crate::automation::fields::request(state, input)?).map(Some)
                },
            ))
            .await
        }
        methods::AUTOMATION_COMMIT => {
            let params = request.params.clone();
            run_blocking(observed(
                Arc::clone(&state),
                &request.method,
                move |state| {
                    let input = serde_json::from_value(params).map_err(|_| {
                        RpcError::new(ErrorCode::InvalidArgument, "invalid commit review request")
                    })?;
                    encode(&crate::automation::commit::request(state, input)?).map(Some)
                },
            ))
            .await
        }
        methods::AUTOMATION_CONTEXT => {
            let params = request.params.clone();
            run_blocking(observed(
                Arc::clone(&state),
                &request.method,
                move |state| {
                    let input = serde_json::from_value(params).map_err(|_| {
                        RpcError::new(
                            ErrorCode::InvalidArgument,
                            "context request requires a compatible daemon; update and reconnect",
                        )
                        .with_details(json!({ "reason_code": "context_incompatible" }))
                    })?;
                    encode(&crate::automation::context::request(state, input)?).map(Some)
                },
            ))
            .await
        }
        methods::AUTOMATION_PROVIDERS => {
            let params = request.params.clone();
            run_blocking(observed(
                Arc::clone(&state),
                &request.method,
                move |state| {
                    let input = serde_json::from_value(params).map_err(|_| {
                        RpcError::new(ErrorCode::InvalidArgument, "invalid provider request")
                    })?;
                    encode(&crate::automation::providers::request(state, input)?).map(Some)
                },
            ))
            .await
        }
        methods::AUTOMATION_VERSIONS => {
            let params = request.params.clone();
            run_blocking(observed(
                Arc::clone(&state),
                &request.method,
                move |state| {
                    let input = serde_json::from_value(params).map_err(|_| {
                        RpcError::new(
                            ErrorCode::InvalidArgument,
                            "invalid automation version request",
                        )
                    })?;
                    encode(&crate::automation::versions::request(state, input)?).map(Some)
                },
            ))
            .await
        }
        methods::AUTOMATION_HEALTH => encode(&state.automation_monitor.health(&state)).map(Some),
        methods::AUTOMATION_DIAGNOSTICS => {
            encode(&state.automation_monitor.snapshot(&state)).map(Some)
        }
        methods::AUTOMATION_CREATE | methods::AUTOMATION_CREATE_PROTECTED => {
            let protected = request.method == methods::AUTOMATION_CREATE_PROTECTED;
            let params = request.params.clone();
            run_blocking(observed(
                Arc::clone(&state),
                &request.method,
                move |state| automation_create(state, &params, protected).map(Some),
            ))
            .await
        }
        methods::AUTOMATION_QUALITY => {
            let params = request.params.clone();
            return defer_blocking(
                &request.id,
                observed(Arc::clone(&state), &request.method, move |state| {
                    #[derive(serde::Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct QualityQuery {
                        #[serde(default)]
                        offset: u32,
                        revision: Option<String>,
                    }
                    let request: QualityQuery = serde_json::from_value(params).map_err(|_| {
                        RpcError::new(ErrorCode::InvalidArgument, "invalid quality query")
                    })?;
                    encode(&crate::automation::quality_page(
                        state,
                        request.offset,
                        request.revision.as_deref(),
                    )?)
                    .map(Some)
                }),
            );
        }
        methods::AUTOMATION_HISTORY_QUERY => {
            let params = request.params.clone();
            return defer_blocking(
                &request.id,
                observed(Arc::clone(&state), &request.method, move |state| {
                    let query = serde_json::from_value(params).map_err(|_| {
                        RpcError::new(ErrorCode::InvalidArgument, "invalid history query")
                    })?;
                    encode(&crate::automation::query_history(state, query)?).map(Some)
                }),
            );
        }
        methods::AUTOMATION_HISTORY_MANAGE => {
            let params = request.params.clone();
            run_blocking(observed(
                Arc::clone(&state),
                &request.method,
                move |state| {
                    let action = serde_json::from_value(params).map_err(|_| {
                        RpcError::new(ErrorCode::InvalidArgument, "invalid history operation")
                    })?;
                    encode(&crate::automation::manage_history(state, action)?).map(Some)
                },
            ))
            .await
        }
        methods::AUTOMATION_HISTORY => {
            let params = request.params.clone();
            return defer_blocking(
                &request.id,
                observed(Arc::clone(&state), &request.method, move |state| {
                    #[derive(serde::Deserialize)]
                    struct Page {
                        before: Option<String>,
                    }
                    let page: Page = serde_json::from_value(params).map_err(|_| {
                        RpcError::new(ErrorCode::InvalidArgument, "invalid history cursor")
                    })?;
                    encode(&crate::automation::history(state, page.before.as_deref())?).map(Some)
                }),
            );
        }
        methods::AUTOMATION_LIST => {
            // 읽기 전용 조회 — 엔진 잠금·저장소를 기다리는 동안 같은 연결의 attach·입력을 막지 않는다.
            return defer_blocking(
                &request.id,
                observed(Arc::clone(&state), &request.method, move |state| {
                    encode(&crate::automation::list(state)?).map(Some)
                }),
            );
        }
        methods::AUTOMATION_UPDATE | methods::AUTOMATION_UPDATE_PROTECTED => {
            let protected = request.method == methods::AUTOMATION_UPDATE_PROTECTED;
            let params = request.params.clone();
            run_blocking(observed(
                Arc::clone(&state),
                &request.method,
                move |state| automation_update(state, &params, protected).map(Some),
            ))
            .await
        }
        methods::AUTOMATION_DELETE => {
            let params = request.params.clone();
            run_blocking(observed(
                Arc::clone(&state),
                &request.method,
                move |state| automation_delete(state, &params).map(Some),
            ))
            .await
        }
        // AI 작성기 연결: 설정 파일·OS 자격 증명 저장소·외부 API를 건드린다 — blocking.
        methods::AUTOMATION_AI_GET => {
            return defer_blocking(
                &request.id,
                observed(Arc::clone(&state), &request.method, move |state| {
                    let mut config = encode(&crate::automation::ai_get(state)?)?;
                    config["supports_outline_generation"] = serde_json::Value::Bool(true);
                    Ok(Some(config))
                }),
            );
        }
        methods::AUTOMATION_AI_SET => {
            let params = request.params.clone();
            return defer_blocking(
                &request.id,
                observed(Arc::clone(&state), &request.method, move |state| {
                    automation_ai_set(state, &params).map(Some)
                }),
            );
        }
        methods::AUTOMATION_AI_CLEAR => {
            let params = request.params.clone();
            return defer_blocking(
                &request.id,
                observed(Arc::clone(&state), &request.method, move |state| {
                    let params: term_contracts::automation::AutomationAiClearParams =
                        serde_json::from_value(params).map_err(|_| {
                            RpcError::new(
                                ErrorCode::InvalidArgument,
                                "invalid AI connection address",
                            )
                        })?;
                    let result = crate::automation::ai_clear(state, params.base_url.as_deref())?;
                    encode(&result).map(Some)
                }),
            );
        }
        methods::AUTOMATION_AI_OUTLINE => {
            match state
                .outlines
                .begin_outline(conn, &request.id, &request.params)
            {
                Err(error) => Err(error),
                Ok(ticket) => {
                    let params = request.params.clone();
                    return defer_blocking(
                        &request.id,
                        observed(Arc::clone(&state), &request.method, move |state| {
                            crate::automation::outline::generate(state, params, ticket).map(Some)
                        }),
                    );
                }
            }
        }
        methods::AUTOMATION_AI_OUTLINE_CANCEL => {
            state.outlines.cancel(conn, &request.params).map(Some)
        }
        methods::AUTOMATION_AI_TEST => {
            return defer_blocking(
                &request.id,
                observed(Arc::clone(&state), &request.method, move |state| {
                    encode(&crate::automation::ai_test(state)).map(Some)
                }),
            );
        }
        methods::AUTOMATION_AI_MODELS => {
            let params = request.params.clone();
            return defer_blocking(
                &request.id,
                observed(Arc::clone(&state), &request.method, move |state| {
                    automation_ai_models(state, &params).map(Some)
                }),
            );
        }
        methods::RETENTION_SET_LIMIT => retention_set_limit(&state, &request.params).map(Some),
        methods::SUMMARY_CONFIG_GET => encode(&state.summary.config()).map(Some),
        methods::SUMMARY_CONFIG_SET => summary_config_set(&state, &request.params).map(Some),
        methods::SUMMARY_LIST => summary_list(&state, &request.params).map(Some),
        // A person's reviewed draft: validated in wire order like
        // `session.input`, then written only if the PTY writer — with output
        // intake fenced — still sees no output past the reviewed seq.
        methods::SUMMARY_DRAFT_SEND => match draft_send_begin(&state, conn, &request.params) {
            Ok((pending, expected_output_seq)) => {
                let state = Arc::clone(&state);
                let id = request.id.clone();
                return Outcome::Deferred(Box::pin(async move {
                    let result = run_blocking(move || {
                        draft_send_finish(&state, pending, expected_output_seq).map(Some)
                    })
                    .await
                    .map(Option::unwrap_or_default);
                    let response = match result {
                        Ok(value) => RpcResponse::ok(id, value),
                        Err(error) => RpcResponse::err(id, error),
                    };
                    serde_json::to_value(response).unwrap_or_default()
                }));
            }
            Err(error) => Err(error),
        },
        methods::SUMMARY_SET => summary_set(&state, &request.params).map(Some),
        methods::SUMMARY_RUN_NOW => match state.summary.requests.begin(conn, &request.id) {
            Err(error) => Err(error),
            Ok(ticket) => {
                let state = Arc::clone(&state);
                let params = request.params.clone();
                return defer_blocking(&request.id, move || {
                    summary_run_now(&state, &params, ticket).map(Some)
                });
            }
        },
        methods::SUMMARY_CANCEL => state
            .summary
            .requests
            .cancel(conn, &request.params)
            .map(Some),
        methods::REMOTE_STATUS => remote_status(&state).map(Some),
        methods::REMOTE_ENABLE => remote_enable(&state, &request.params).map(Some),
        methods::REMOTE_DISABLE => remote_disable(&state).map(Some),
        methods::REMOTE_PAIR_BEGIN => remote_pair_begin(&state, &request.params).map(Some),
        methods::REMOTE_PAIR_CANCEL => remote_pair_cancel(&state, &request.params).map(Some),
        methods::REMOTE_DEVICES => Ok(Some(json!({ "devices": state.remote.devices() }))),
        methods::REMOTE_REVOKE => remote_revoke(&state, &request.params).map(Some),
        methods::REMOTE_INPUT_SOURCES => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            return defer_blocking(&request.id, move || {
                remote_input_sources(&state, &params).map(Some)
            });
        }
        methods::HOST_INFO => {
            let state = Arc::clone(&state);
            let target = request.params.get("mission_queue_v1").cloned();
            run_blocking(move || Ok(Some(host_info_for(&state, target.as_ref())))).await
        }
        methods::HOST_LIST_CLIS => {
            run_blocking(|| encode(&term_integrations::system::scan_clis()).map(Some)).await
        }
        methods::HOST_LOCATE_PROGRAM => {
            let params = request.params.clone();
            run_blocking(move || host_locate_program(&params).map(Some)).await
        }
        methods::HOST_LIST_SHELLS => {
            run_blocking(|| encode(&term_integrations::system::detect_shells()).map(Some)).await
        }
        methods::HOST_QUERY_VERSION => host_query_version(&request.params).await.map(Some),
        methods::HOST_GIT_BRANCH => host_git_branch(&request.params).await.map(Some),
        methods::HOST_UPLOAD_BEGIN => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || host_upload_begin(&state, &params).map(Some)).await
        }
        methods::HOST_UPLOAD_CHUNK => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || host_upload_chunk(&state, &params).map(Some)).await
        }
        methods::HOST_UPLOAD_END => {
            let state = Arc::clone(&state);
            let params = request.params.clone();
            run_blocking(move || host_upload_end(&state, &params).map(Some)).await
        }
        methods::DAEMON_SHUTDOWN => daemon_shutdown(&state, &request.params).map(Some),
        // 스웜은 작업 등록부를 훑고 `.git`을 찾아 올라간다 — blocking worker에서 돈다.
        method if crate::swarm::is_method(method) => {
            let state = Arc::clone(&state);
            let (method, params) = (method.to_string(), request.params.clone());
            run_blocking(move || crate::swarm::rpc(&state, &method, &params).map(Some)).await
        }
        other => Err(RpcError::new(
            ErrorCode::InvalidArgument,
            format!("unknown method {other:?}"),
        )),
    };

    match result {
        Ok(Some(value)) => {
            let response = RpcResponse::ok(request.id.clone(), value);
            Outcome::Reply(serde_json::to_value(&response).unwrap_or_default())
        }
        // session.ack success: no response frame.
        Ok(None) => Outcome::None,
        Err(e) => {
            let response = RpcResponse::err(request.id.clone(), e);
            Outcome::Reply(serde_json::to_value(&response).unwrap_or_default())
        }
    }
}

/// Slow, order-independent work (AI endpoint calls, journal scans, process
/// table walks) answered off the connection's request loop. Awaited inline,
/// one such call held every later request on the connection — attach,
/// input, resize — past the client's 5 s timeout ("rpc timed out").
fn defer_blocking<F>(id: &str, work: F) -> Outcome
where
    F: FnOnce() -> Result<Option<serde_json::Value>, RpcError> + Send + 'static,
{
    let id = id.to_string();
    Outcome::Deferred(Box::pin(async move {
        let response = match run_blocking(work).await {
            Ok(value) => RpcResponse::ok(id, value.unwrap_or_default()),
            Err(error) => RpcResponse::err(id, error),
        };
        serde_json::to_value(response).unwrap_or_default()
    }))
}

/// Run a blocking RPC body (launch/cancel do PTY + storage work).
async fn run_blocking<F>(work: F) -> Result<Option<serde_json::Value>, RpcError>
where
    F: FnOnce() -> Result<Option<serde_json::Value>, RpcError> + Send + 'static,
{
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|e| {
        Err(RpcError::new(
            ErrorCode::DaemonUnavailable,
            format!("rpc worker panicked: {e}"),
        ))
    })
}

fn launch_result(outcome: LaunchOutcome) -> serde_json::Value {
    json!({
        "workload_id": outcome.workload_id,
        "session_id": outcome.session_id,
        "state": outcome.state,
        "effective_policy": outcome.effective_policy,
        "missing_capabilities": outcome.missing_capabilities,
    })
}

/// UUID-v4 id parsing via the contract newtypes' `parse`.
trait ParseId {
    fn parse_text(s: &str) -> Result<Self, RpcError>
    where
        Self: Sized;
}

macro_rules! impl_parse_id {
    ($($t:ty),*) => {
        $(impl ParseId for $t {
            fn parse_text(s: &str) -> Result<Self, RpcError> {
                <$t>::parse(s).map_err(|_| {
                    RpcError::new(
                        ErrorCode::InvalidArgument,
                        concat!(stringify!($t), " must be a UUID v4"),
                    )
                })
            }
        })*
    };
}

impl_parse_id!(RequestId, SessionId, ViewId, WorkloadId);

fn parse_id<T: ParseId>(params: &serde_json::Value, field: &str) -> Result<T, RpcError> {
    let text = params
        .get(field)
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, format!("{field} missing")))?;
    T::parse_text(text)
}

// ---------------------------------------------------------------------------
// Methods

/// `session.search` (W2): 저널 전체 substring 검색. 스캔은 바이트 예산으로
/// 유계다 — 검색이 데몬의 다른 역할을 굶기지 않게 한다.
fn session_search(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::session::search_limits as lim;
    use term_contracts::session::{SessionSearchParams, SessionSearchResult};

    let params: SessionSearchParams = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, format!("search payload: {e}")))?;
    // 검증과 검색 모두 트림된 질의로 — 앞뒤 공백이 매칭을 흐리지 않게.
    let query = params.query.trim().to_string();
    if query.is_empty() || query.len() > lim::QUERY_MAX {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            format!("query must be 1..={} chars", lim::QUERY_MAX),
        ));
    }
    let needle = if params.case_sensitive {
        query.clone()
    } else {
        query.to_lowercase()
    };

    // 스캔 대상: 살아 있는 세션(먼저) → 종료 세션(스토리지 created_at 역순).
    // live 세션과 저널 경로가 같으므로 스토리지 순회에서는 live에 이미
    // 있는 id는 건너뛴다(중복 스캔 방지). session_id 지정 여부와 무관하게
    // 종료 세션도 항상 후보가 된다 — 특정 세션 검색이 live 여부와
    // 무관하게 동작해야 한다.
    let mut targets: Vec<(term_contracts::ids::SessionId, std::path::PathBuf)> = Vec::new();
    let mut live_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    {
        let sessions = state.sessions.lock().unwrap_or_else(|p| p.into_inner());
        for (id, entry) in sessions.iter() {
            if params.session_id.as_ref() == Some(id) || params.session_id.is_none() {
                live_ids.insert(id.to_string());
                targets.push((id.clone(), entry.journal_path.clone()));
            }
        }
    }
    // 디렉터리는 검색마다 한 번만 열거한다(세션마다 열거하면 O(세션 × 파일)).
    let runs = term_pty::segments::list_runs(&state.paths.journals_dir()).unwrap_or_default();
    if let Ok(records) = state.storage.sessions() {
        for record in records.into_iter().rev() {
            if record.replay_status == "deleted" || live_ids.contains(record.id.as_str()) {
                continue;
            }
            if params
                .session_id
                .as_ref()
                .is_some_and(|want| *want != record.id)
            {
                continue;
            }
            let path = state.paths.journal(record.id.as_str());
            if runs.contains_key(&path) {
                targets.push((record.id, path));
            }
        }
    }

    let mut matches: Vec<term_contracts::SessionSearchMatch> = Vec::new();
    let mut truncated = false;
    let mut total_scanned: u64 = 0;
    let mut scanned = 0u32;
    for (session_id, path) in targets {
        if total_scanned >= lim::TOTAL_SCAN_BYTES {
            truncated = true;
            break;
        }
        scanned += 1;
        // 열거 뒤에 생긴 활성 저널은 목록에 없다 — 닫힌 세그먼트 없이 본다.
        let closed = runs.get(&path).map_or(&[][..], Vec::as_slice);
        let outcome = crate::search_scan::scan_run(&path, closed, &params, &needle);
        total_scanned += outcome.scanned_bytes;
        if outcome.truncated {
            truncated = true;
        }
        matches.extend(crate::search_scan::matches_for_session(
            &session_id,
            outcome.matches,
        ));
        if matches.len() >= lim::MAX_MATCHES {
            truncated = true;
            break;
        }
    }

    // 세션 내 seq 내림차순(최근 것부터), 상한 초과분은 자른다.
    matches.sort_by(|a, b| {
        a.session_id
            .as_str()
            .cmp(b.session_id.as_str())
            .then(b.seq.cmp(&a.seq))
    });
    if matches.len() > lim::MAX_MATCHES {
        matches.truncate(lim::MAX_MATCHES);
        truncated = true;
    }

    let result = SessionSearchResult {
        matches,
        truncated,
        sessions_scanned: scanned,
    };
    serde_json::to_value(&result)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, format!("search encode: {e}")))
}

fn intervention_report(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let report: term_contracts::InterventionReport = serde_json::from_value(params.clone())
        .map_err(|e| {
            RpcError::new(
                ErrorCode::InvalidArgument,
                format!("intervention payload: {e}"),
            )
        })?;
    // 승인 요청이 어느 터미널의 것인지 가려지면 자동 입력이 그 터미널에
    // 보내지 않게 알린다(중복 보고여도 — 같은 요청이 아직 떠 있다는 뜻이다).
    if report.kind == term_contracts::InterventionKind::Permission && report.validate().is_ok() {
        if let Some(workload_id) = match_origin_workload(
            state,
            report.workload_id.as_deref(),
            report.pty_session_id.as_deref(),
            &report.ancestor_pids,
        ) {
            crate::automation::note_approval_request(state, &workload_id);
        }
    }
    match state.report_intervention(report)? {
        Some(notice) => serde_json::to_value(notice).map_err(|e| {
            RpcError::new(
                ErrorCode::DaemonUnavailable,
                format!("intervention encode: {e}"),
            )
        }),
        None => Ok(serde_json::json!({"deduplicated": true})),
    }
}

// ---------------------------------------------------------------------------
// 에이전트 세션 식별·복구 (spec `02-runner.md` §8)

/// `agent_session.report`: CLI 공식 hook이 보낸 세션 수명 이벤트.
///
/// hook 등록은 **전역**이라 iyagi 밖에서 실행된 CLI의 신호도 여기로
/// 온다. 어느 pane인지 확정하지 못하면 `recorded: false`로 조용히 무시한다
/// — 남의 실행을 우리 목록에 넣지 않는다.
fn agent_session_report(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::agent_session::{
        AgentSessionEvent, AgentSessionReport, AgentSessionReportResult, AgentSessionSource,
    };

    let report: AgentSessionReport = serde_json::from_value(params.clone()).map_err(|e| {
        RpcError::new(
            ErrorCode::InvalidArgument,
            format!("agent session payload: {e}"),
        )
    })?;
    report
        .validate()
        .map_err(|message| RpcError::new(ErrorCode::InvalidArgument, message))?;

    let Some((workload_id, matched_pid)) = match_hook_workload(state, &report) else {
        return encode(&AgentSessionReportResult {
            workload_id: None,
            recorded: false,
        });
    };
    let Some(entry) = state.workload_entry(&workload_id) else {
        return encode(&AgentSessionReportResult {
            workload_id: None,
            recorded: false,
        });
    };
    // 그 pane의 AI CLI가 아닌 프로세스의 보고는 배지·목록·차례 신호 어디에도 쓰지 않는다
    // — 자동 입력이 다른 CLI의 차례 끝에 이 pane으로 보내지 않게.
    let badge = entry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .agent
        .as_ref()
        .map(|status| (status.agent.clone(), status.pid));
    if foreign_report(
        badge.as_ref().map(|(agent, pid)| (agent.as_str(), *pid)),
        &report,
        term_platform::proc_scan::process_exists,
    ) {
        tracing::debug!(workload = %workload_id, agent = %report.agent, "hook report from another process tree ignored");
        return encode(&AgentSessionReportResult {
            workload_id: None,
            recorded: false,
        });
    }

    // `clear`/`startup`은 새 id가 발급된 것이므로 관찰로 알아낸 값도
    // 갈아엎는다. 그 밖의 이벤트는 관찰(registry/lock_file)이 이미 다른
    // id를 확정해 뒀으면 건드리지 않는다 — 관찰이 hook보다 확실하다.
    let replaces_resolved = matches!(
        report.event,
        AgentSessionEvent::Clear | AgentSessionEvent::Start
    );
    // 끝났다는 보고는 배지에 세션을 **싣지 않는다**. 예전엔 End도 일단
    // `session_id`를 찍어 둬서, 감시 루프의 다음 틱이 고쳐 줄 때까지
    // 목록이 방금 끝난 대화를 `active: true`로 보여 주고 UI가 복구 대신
    // "이 pane으로 이동"을 권했다.
    let ends_session = report.event == AgentSessionEvent::End;
    let (previous_session, cwd, pty_session_id) = {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        let previous = guard
            .agent
            .as_ref()
            .and_then(|status| status.session_id.clone());
        // A new CLI may report before the process watcher notices the switch.
        // Never attach an OpenCode ID to a stale Claude/Codex badge.
        if !ends_session
            && guard
                .agent
                .as_ref()
                .is_some_and(|status| status.agent != report.agent)
        {
            guard.agent = None;
        }
        match guard.agent.as_mut() {
            // 보고된 id가 지금 싣고 있는 그것이면 세션 칸만 비운다 —
            // 에이전트·pid는 그대로다(프로세스는 아직 살아 있을 수 있고,
            // 다음 관찰이 새 대화를 채운다).
            Some(status) if ends_session => {
                if status.agent == report.agent
                    && status.session_id.as_deref() == Some(report.session_id.as_str())
                {
                    status.session_id = None;
                    status.session_source = None;
                    status.session_name = None;
                    status.session_status = None;
                }
            }
            Some(status) => {
                let resolved_by_observation = matches!(
                    status.session_source,
                    Some(AgentSessionSource::Registry) | Some(AgentSessionSource::LockFile)
                );
                let differs = status.session_id.as_deref() != Some(report.session_id.as_str());
                if !resolved_by_observation || !differs || replaces_resolved {
                    if matched_pid != 0 {
                        status.pid = matched_pid;
                    }
                    status.session_id = Some(report.session_id.clone());
                    status.session_source = Some(AgentSessionSource::Hook);
                }
            }
            // 끝났다는 보고로 배지를 새로 만들 이유는 없다.
            None if ends_session => {}
            None => {
                guard.agent = Some(term_contracts::snapshot::AgentStatus {
                    agent: report.agent.clone(),
                    pid: matched_pid,
                    detected_at_ms: state.now_ms(),
                    session_id: Some(report.session_id.clone()),
                    session_name: None,
                    session_source: Some(AgentSessionSource::Hook),
                    session_status: None,
                    provider: None,
                    model: None,
                    effort: None,
                    model_source: None,
                    usage_limits: None,
                });
            }
        }
        if let Some(status) = guard.agent.as_mut().filter(|status| {
            matches!(report.agent.as_str(), "kimi" | "opencode")
                && status.agent == report.agent
                && status.session_id.as_deref() == Some(&report.session_id)
        }) {
            match report.event {
                AgentSessionEvent::Quota => {
                    use term_contracts::snapshot::{AgentUsageLimitWindow, AgentUsageLimits};
                    status.usage_limits = Some(AgentUsageLimits {
                        provider_window: Some(AgentUsageLimitWindow {
                            used_percent: 100,
                            resets_at_unix_ms: None,
                        }),
                        five_hour: None,
                        seven_day: None,
                        observed_at_unix_ms: crate::scheduled_commands::wall_now_ms(),
                    });
                    status.session_status = Some("idle".into());
                }
                AgentSessionEvent::Prompt => {
                    status.usage_limits = None;
                    status.session_status = Some("busy".into());
                }
                AgentSessionEvent::Stop => status.session_status = Some("idle".into()),
                AgentSessionEvent::Start | AgentSessionEvent::Clear | AgentSessionEvent::Resume
                    if previous.as_ref() != Some(&report.session_id) =>
                {
                    status.usage_limits = None;
                    status.session_status = None;
                }
                _ => {}
            }
        }
        (previous, guard.cwd.clone(), guard.session_id.clone())
    };

    if !ends_session {
        crate::handoff_rules::observe(state, &pty_session_id)?;
    }
    match report.event {
        AgentSessionEvent::End => {
            if let Err(error) = state.storage.end_agent_session(
                &workload_id,
                &report.agent,
                &report.session_id,
                "hook_end",
            ) {
                tracing::warn!(workload = %workload_id, %error, "hook session end failed");
            }
        }
        event => {
            // `clear`는 새 id 발급이다 — 직전 대화를 먼저 닫는다.
            if event == AgentSessionEvent::Clear {
                if let Some(previous) = previous_session.filter(|p| *p != report.session_id) {
                    if let Err(error) = state.storage.end_agent_session(
                        &workload_id,
                        &report.agent,
                        &previous,
                        "replaced",
                    ) {
                        tracing::warn!(workload = %workload_id, %error, "hook session replace failed");
                    }
                }
            }
            let upsert = term_storage::AgentSessionUpsert {
                workload_id: workload_id.clone(),
                pty_session_id: Some(pty_session_id),
                agent: report.agent.clone(),
                agent_session_id: report.session_id.clone(),
                cwd: report.cwd.clone().unwrap_or(cwd),
                title: None,
                program: None,
                source: AgentSessionSource::Hook,
            };
            if let Err(error) = state.storage.upsert_agent_session(upsert) {
                tracing::warn!(workload = %workload_id, %error, "hook session upsert failed");
            }
        }
    }
    // 차례 신호는 자동 입력의 "응답이 끝나면"이 쓴다(상태를 스스로 알리지 않는
    // CLI는 이것이 유일한 신호다).
    match report.event {
        AgentSessionEvent::Stop => crate::automation::note_agent_stop(state, &workload_id),
        AgentSessionEvent::Prompt => crate::automation::note_agent_prompt(state, &workload_id),
        _ => {}
    }

    state.workload_state_changed(&workload_id);
    encode(&AgentSessionReportResult {
        workload_id: Some(workload_id),
        recorded: true,
    })
}

/// hook 보고를 어느 워크로드에 붙일지. 근거가 강한 순:
/// (1) 보고가 들고 온 `workload_id`가 살아 있는 워크로드일 때,
/// (2) `pty_session_id`가 어떤 워크로드의 PTY 세션과 같을 때,
/// (3) 조상 pid 사슬(가까운 순)이 RUNNING 워크로드의 에이전트 pid나 셸
///     pid와 맞을 때. 직접 연결된 보고도 알려진 에이전트/플러그인 pid를 보존한다.
fn match_hook_workload(
    state: &Arc<DaemonState>,
    report: &term_contracts::agent_session::AgentSessionReport,
) -> Option<(WorkloadId, u32)> {
    if let Some(id) = &report.workload_id {
        if let Ok(parsed) = WorkloadId::parse(id) {
            if let Some(entry) = state.workload_entry(&parsed) {
                let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
                return Some((parsed, hook_agent_pid(guard.agent.as_ref(), report)));
            }
        }
    }

    let registry: Vec<_> = state
        .workloads
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .cloned()
        .collect();

    if let Some(session_id) = &report.pty_session_id {
        for entry in &registry {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            if guard.session_id.as_str() == session_id {
                return Some((
                    guard.workload_id.clone(),
                    hook_agent_pid(guard.agent.as_ref(), report),
                ));
            }
        }
    }

    // 가까운 조상부터 — hook은 CLI의 자식이고 CLI는 셸의 자손이다.
    for pid in &report.ancestor_pids {
        for entry in &registry {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            if guard.state != WorkloadState::Running {
                continue;
            }
            let agent_pid = guard.agent.as_ref().map(|a| a.pid);
            if agent_pid == Some(*pid)
                || (guard.shell_pid == Some(*pid)
                    && shell_pid_is_current(state.shell_identity(&guard.workload_id), *pid))
            {
                return Some((guard.workload_id.clone(), *pid));
            }
        }
    }
    None
}

/// 이 셸 pid가 아직 스폰 때의 그 프로세스인가. 셸이 나간 뒤 pid가 재사용되면
/// 남의 프로세스에서 온 보고가 이 워크로드에 붙는다. 신원을 기록하지 못한
/// 셸은 견줄 것이 없어 예전처럼 pid만 본다.
fn shell_pid_is_current(recorded: Option<term_contracts::ids::ProcessIdentity>, pid: u32) -> bool {
    recorded.is_none_or(|recorded| {
        term_platform::identity::process_identity(pid)
            .is_some_and(|live| recorded.same_process(&live))
    })
}

/// 이 hook 보고가 그 pane의 AI CLI(`badge`: 감지된 이름·루트 pid)가 아닌 다른 프로세스에서
/// 왔다고 확신할 수 있는가. 환경 변수(`IYAGI_*`)는 자손에게 그대로 물려지므로 그것만으로는
/// 모자라다:
/// * pane 에이전트 아래에서 돈 다른 CLI(Claude가 띄운 `codex exec`) — pane 에이전트가 조상에
///   있는데 CLI가 다르다.
/// * 다른 프로세스 나무(이 pane에서 띄운 tmux 서버 안의 에이전트 등) — pane 에이전트가 살아
///   있는데 조상에 없다. 죽었으면 그 자리에서 새로 띄운 CLI다(감시가 아직 못 봤다).
///
/// 견줄 것이 없으면(감지된 에이전트·조상 사슬이 없으면) 받아들인다.
fn foreign_report(
    badge: Option<(&str, u32)>,
    report: &term_contracts::agent_session::AgentSessionReport,
    alive: impl Fn(u32) -> bool,
) -> bool {
    let Some((agent, pid)) = badge.filter(|&(_, pid)| pid != 0) else {
        return false;
    };
    if report.ancestor_pids.is_empty() {
        return false;
    }
    if report.ancestor_pids.contains(&pid) {
        return agent != report.agent;
    }
    alive(pid)
}

/// hook 보고의 출처(PTY 환경 변수·조상 pid)로 workload를 가린다 —
/// [`match_hook_workload`]와 같은 근거·순서지만 에이전트 pid는 고치지 않는다.
pub(crate) fn match_origin_workload(
    state: &Arc<DaemonState>,
    workload_id: Option<&str>,
    pty_session_id: Option<&str>,
    ancestor_pids: &[u32],
) -> Option<WorkloadId> {
    if let Some(parsed) = workload_id.and_then(|id| WorkloadId::parse(id).ok()) {
        if state.workload_entry(&parsed).is_some() {
            return Some(parsed);
        }
    }
    let registry: Vec<_> = state
        .workloads
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .cloned()
        .collect();
    if let Some(session_id) = pty_session_id {
        for entry in &registry {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            if guard.session_id.as_str() == session_id {
                return Some(guard.workload_id.clone());
            }
        }
    }
    for pid in ancestor_pids {
        for entry in &registry {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            if guard.state != WorkloadState::Running {
                continue;
            }
            if guard.agent.as_ref().map(|a| a.pid) == Some(*pid)
                || (guard.shell_pid == Some(*pid)
                    && shell_pid_is_current(state.shell_identity(&guard.workload_id), *pid))
            {
                return Some(guard.workload_id.clone());
            }
        }
    }
    None
}

fn hook_agent_pid(
    current: Option<&term_contracts::snapshot::AgentStatus>,
    report: &term_contracts::agent_session::AgentSessionReport,
) -> u32 {
    current
        .filter(|status| {
            status.agent == report.agent
                && (report.ancestor_pids.is_empty() || report.ancestor_pids.contains(&status.pid))
        })
        .map(|status| status.pid)
        // Our OpenCode plugin spawns the hook directly, without an intervening
        // shell. Bind early reports to its PID so the first watcher tick keeps
        // them instead of discarding a placeholder pid=0.
        .or_else(|| {
            (report.agent == "opencode")
                .then(|| report.ancestor_pids.first().copied())
                .flatten()
        })
        .unwrap_or(0)
}

/// `agent_session.list`: 복구 후보 목록. 지금 살아 있는 pane에서 관찰
/// 중인 대화는 `active`로 표시해 UI가 "복구"가 아니라 "이동"을 권하게 한다.
fn agent_session_list(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::agent_session::AgentSessionListParams;

    let params: AgentSessionListParams = if params.is_null() {
        AgentSessionListParams::default()
    } else {
        serde_json::from_value(params.clone()).map_err(|e| {
            RpcError::new(
                ErrorCode::InvalidArgument,
                format!("agent session list payload: {e}"),
            )
        })?
    };
    let mut records = state
        .storage
        .list_agent_sessions_filtered(
            params.effective_limit(),
            params.cwd.as_deref(),
            params.workload_id.as_ref(),
            params.pty_session_id.as_ref(),
        )
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))?;

    // 살아 있는 관찰: RUNNING 워크로드의 에이전트가 이 세션을 붙들고 있나.
    // 대상 조회가 이전 워크로드의 행을 반환해도, 다른 pane에서 이미 재개한
    // 같은 대화를 다시 실행 가능하다고 표시하지 않는다.
    let live: std::collections::HashSet<(String, String)> = state
        .workloads
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .filter_map(|entry| {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            if guard.state != WorkloadState::Running {
                return None;
            }
            let agent = guard.agent.as_ref()?;
            Some((agent.agent.clone(), agent.session_id.clone()?))
        })
        .collect();
    for record in &mut records {
        record.active = live.contains(&(record.agent.clone(), record.agent_session_id.clone()));
    }
    // 개수 상한(`limit`)만으로는 프레임 예산을 지킬 수 없다 — cwd·제목·
    // program이 긴 기록 200건이면 64 KiB를 넘는다. 바이트로 한 번 더 깎는다.
    let requested = records.len();
    let bytes = bound_agent_session_list(&mut records);
    if records.len() < requested {
        tracing::warn!(
            requested,
            returned = records.len(),
            bytes,
            "agent session list trimmed to the frame budget"
        );
    }
    encode(&records)
}

/// `agent_session.list` 응답 배열의 바이트 예산: 프레임 64 KiB
/// (`rpc::MAX_FRAME_BYTES`) − envelope 여유분. 응답 프레임에는 배열 말고도
/// `v`/`id`/`result` 래퍼와 JSON 이스케이프가 함께 들어간다.
const AGENT_SESSION_LIST_BUDGET_BYTES: usize = 48 * 1024;

/// 인코딩 길이가 예산 안에 드는 만큼만 남기고 목록 **끝**을 잘라 낸다
/// (목록은 `last_seen_at` 내림차순이므로 가장 오래된 것이 먼저 빠진다).
/// 돌려주는 값은 남은 배열의 인코딩 바이트 수다.
///
/// 깎지 않으면 `ipc`가 프레임 인코딩에서 `TooLarge`를 받고 **연결을 닫는다**
/// — 목록 한 번 때문에 UI의 컨트롤 연결이 통째로 끊기는 것보다 오래된
/// 몇 건을 빼고 보내는 것이 낫다.
///
/// 한 건씩 빼고 전체를 다시 인코딩하면 비용이 건수의 제곱으로 늘어난다.
/// 배열 인코딩은 공백이 없으므로 길이가 `대괄호 2 + 원소 길이 합 +
/// 쉼표(n-1)`로 정확히 쪼개진다 — 원소를 한 번씩만 인코딩해 들어가는
/// 개수를 세면 결과가 같으면서 비용은 선형이다.
fn bound_agent_session_list(
    records: &mut Vec<term_contracts::agent_session::AgentSessionRecord>,
) -> usize {
    let mut total = "[]".len();
    let mut fits = 0usize;
    for record in records.iter() {
        // 문자열·bool·Option뿐이라 직렬화가 실패할 수 없지만, 실패하면
        // 거기서 멈춘다(짧은 목록이 끊긴 연결보다 낫다).
        let Ok(encoded) = serde_json::to_vec(record) else {
            break;
        };
        let separator = usize::from(fits > 0);
        let with_record = total + separator + encoded.len();
        if with_record > AGENT_SESSION_LIST_BUDGET_BYTES {
            break;
        }
        total = with_record;
        fits += 1;
    }
    records.truncate(fits);
    total
}

/// `agent_session.forget`: 목록에서 한 건을 영구히 지운다(사용자 동작).
/// 에이전트 자신의 기록 파일은 건드리지 않는다 — 우리 색인만 지운다.
fn agent_session_forget(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::agent_session::{AgentSessionForgetParams, AgentSessionForgetResult};

    let params: AgentSessionForgetParams = serde_json::from_value(params.clone()).map_err(|e| {
        RpcError::new(
            ErrorCode::InvalidArgument,
            format!("agent session forget payload: {e}"),
        )
    })?;
    let forgotten = state
        .storage
        .forget_agent_session(&params.id)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))?;
    encode(&AgentSessionForgetResult { forgotten })
}

fn encode<T: serde::Serialize>(value: &T) -> Result<serde_json::Value, RpcError> {
    serde_json::to_value(value)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, format!("encode: {e}")))
}

/// `schedule.create`: 예약을 저장한다. 검증(길이·NUL·시각 창)은 계약이
/// 하고, 여기서는 대상 세션이 지금 살아 있는지만 본다. 만료까지 사이에
/// 세션이 끝나면 종료 훅이 pending을 건너뛴다.
fn schedule_create(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::ids::ScheduleId;
    use term_contracts::schedule::{
        ScheduleCreateParams, ScheduleCreateResult, ScheduledCommand, ScheduledCommandStatus,
    };

    let params: ScheduleCreateParams = serde_json::from_value(params.clone()).map_err(|e| {
        RpcError::new(
            ErrorCode::InvalidArgument,
            format!("schedule create payload: {e}"),
        )
    })?;
    let now = crate::scheduled_commands::wall_now_ms();
    params
        .validate(now)
        .map_err(|message| RpcError::new(ErrorCode::InvalidArgument, message))?;
    // 끝난 세션의 기록은 보관 링에 남아 있어 조회된다 — 종료 훅이 이미 지나갔으니 받지 않는다.
    // shortcut: 종료 훅과 actor_finalized 사이 몇 ms에 온 요청은 pending으로 남는다(만료 때 session-gone), 문제가 되면 훅을 플래그 뒤로 옮기고 저장 뒤에 다시 본다.
    if state
        .session(&params.session_id)
        .is_none_or(|session| session.actor_finalized.load(Ordering::Acquire))
    {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "session not found",
        ));
    }
    let record = ScheduledCommand {
        schedule_id: ScheduleId::generate(),
        session_id: params.session_id,
        command: params.command,
        fire_at_ms: params.fire_at_ms,
        status: ScheduledCommandStatus::Pending,
        attempts: 0,
        created_at_ms: now,
        fired_at_ms: None,
        reason_code: None,
    };
    state
        .storage
        .insert_scheduled_command(record.clone())
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))?;
    encode(&ScheduleCreateResult {
        schedule_id: record.schedule_id,
    })
}

/// Decode an opaque keyset cursor. Binding it to the session filter prevents
/// accidentally reusing a position from a different list.
fn parse_schedule_cursor(
    value: &str,
    session_id: Option<&SessionId>,
) -> Result<term_storage::ScheduledCommandCursor, RpcError> {
    use term_contracts::ids::ScheduleId;
    let invalid = || RpcError::new(ErrorCode::InvalidArgument, "invalid schedule cursor");
    if value.len() > 128 {
        return Err(invalid());
    }
    let mut parts = value.split(':');
    let scope = parts.next().ok_or_else(invalid)?;
    let active = match parts.next() {
        Some("a") => true,
        Some("h") => false,
        _ => return Err(invalid()),
    };
    let time_ms = parts
        .next()
        .ok_or_else(invalid)?
        .parse::<i64>()
        .map_err(|_| invalid())?;
    let schedule_id =
        ScheduleId::parse(parts.next().ok_or_else(invalid)?).map_err(|_| invalid())?;
    if parts.next().is_some() || time_ms < 0 || scope != session_id.map_or("all", SessionId::as_str)
    {
        return Err(invalid());
    }
    Ok(term_storage::ScheduledCommandCursor {
        active,
        time_ms,
        schedule_id,
    })
}

fn schedule_cursor_for(
    record: &term_contracts::schedule::ScheduledCommand,
    session_id: Option<&SessionId>,
) -> String {
    use term_contracts::schedule::ScheduledCommandStatus;
    let active = matches!(
        record.status,
        ScheduledCommandStatus::Pending | ScheduledCommandStatus::Firing
    );
    let time = if active {
        record.fire_at_ms
    } else {
        record.fired_at_ms.unwrap_or(record.fire_at_ms)
    };
    format!(
        "{}:{}:{}:{}",
        session_id.map_or("all", SessionId::as_str),
        if active { "a" } else { "h" },
        time,
        record.schedule_id
    )
}

/// `schedule.list`: 진행 중인 예약을 먼저, 다음으로 최근 종착 기록을 반환한다.
/// 개수와 바이트 예산을 지키면서 잘린 마지막 행 뒤의 커서를 돌려준다.
fn schedule_list(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::schedule::limits::{
        LIST_BUDGET_BYTES, LIST_PAGE_ROW_LIMIT, LIST_ROW_LIMIT,
    };
    use term_contracts::schedule::{ScheduleListParams, ScheduleListResult};

    let params: ScheduleListParams = if params.is_null() {
        ScheduleListParams {
            session_id: None,
            cursor: None,
        }
    } else {
        serde_json::from_value(params.clone()).map_err(|e| {
            RpcError::new(
                ErrorCode::InvalidArgument,
                format!("schedule list payload: {e}"),
            )
        })?
    };
    let page_size = if params.cursor.is_some() {
        LIST_PAGE_ROW_LIMIT
    } else {
        LIST_ROW_LIMIT
    };
    let cursor = match params.cursor.as_deref() {
        None | Some("") => None,
        Some(value) => Some(parse_schedule_cursor(value, params.session_id.as_ref())?),
    };
    // 한 건을 더 읽어 정확한 마지막 페이지 여부를 판단한다.
    let mut records = state
        .storage
        .list_scheduled_commands_after(params.session_id.as_ref(), page_size + 1, cursor.as_ref())
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))?;
    let requested = records.len();
    let mut total = "[]".len();
    let mut fits = 0usize;
    for record in records.iter().take(page_size as usize) {
        let encoded = serde_json::to_vec(record).map_err(|_| {
            RpcError::new(ErrorCode::DaemonUnavailable, "could not encode schedule")
        })?;
        let with_record = total + usize::from(fits > 0) + encoded.len();
        if with_record > LIST_BUDGET_BYTES {
            break;
        }
        total = with_record;
        fits += 1;
    }
    if fits == 0 && requested > 0 {
        return Err(RpcError::new(
            ErrorCode::DaemonUnavailable,
            "schedule exceeds list frame budget",
        ));
    }
    let next_cursor = if fits < requested {
        Some(schedule_cursor_for(
            &records[fits - 1],
            params.session_id.as_ref(),
        ))
    } else {
        None
    };
    records.truncate(fits);
    encode(&ScheduleListResult {
        items: records,
        next_cursor,
        pagination_supported: true,
    })
}

/// `automation.create`: 검증(길이·범위·자기 발동)은 계약이, 대상 터미널이
/// 살아 있는지는 엔진이 본다.
fn automation_ai_set(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: term_contracts::automation::AutomationAiSetParams =
        serde_json::from_value(params.clone()).map_err(|_| {
            // 받은 값(키가 들어 있다)을 오류 문구에 싣지 않는다.
            RpcError::new(
                ErrorCode::InvalidArgument,
                "automation.ai.set payload: expected base_url, model and an optional api_key",
            )
        })?;
    encode(&crate::automation::ai_set(state, &params)?)
}

fn automation_ai_models(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: term_contracts::automation::AutomationAiModelsParams =
        serde_json::from_value(params.clone()).map_err(|_| {
            // 받은 값(키가 들어 있을 수 있다)을 오류 문구에 싣지 않는다.
            RpcError::new(
                ErrorCode::InvalidArgument,
                "automation.ai.models payload: expected base_url and an optional api_key",
            )
        })?;
    encode(&crate::automation::ai_models(state, &params))
}

fn automation_create(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
    protected: bool,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::automation::{AutomationCreateParams, AutomationRuleResult};
    let params: AutomationCreateParams = serde_json::from_value(params.clone()).map_err(|_| {
        RpcError::new(
            ErrorCode::InvalidArgument,
            "invalid automation create payload",
        )
    })?;
    if protected && params.spec.protected != Some(true) {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "protected automation requires spec.protected = true",
        ));
    }
    let rule = crate::automation::create(state, params.spec)?;
    encode(&AutomationRuleResult {
        rule,
        correlation_id: None,
    })
}

/// `automation.update`: 멈춤·재개 또는 정의 교체.
fn automation_update(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
    protected: bool,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::automation::{AutomationRuleResult, AutomationUpdateParams};
    let params: AutomationUpdateParams = serde_json::from_value(params.clone()).map_err(|_| {
        RpcError::new(
            ErrorCode::InvalidArgument,
            "invalid automation update payload",
        )
    })?;
    if protected && params.spec.as_ref().and_then(|spec| spec.protected) != Some(true) {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "protected automation requires spec.protected = true",
        ));
    }
    let (rule, correlation_id) = crate::automation::update(state, params)?;
    encode(&AutomationRuleResult {
        rule,
        correlation_id,
    })
}

/// `automation.delete`: 없던 규칙이면 `deleted: false`(에러가 아니다).
fn automation_delete(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::automation::{AutomationDeleteParams, AutomationDeleteResult};
    let params: AutomationDeleteParams = serde_json::from_value(params.clone()).map_err(|_| {
        RpcError::new(
            ErrorCode::InvalidArgument,
            "invalid automation delete payload",
        )
    })?;
    let deleted = crate::automation::delete(state, &params.rule_id)?;
    encode(&AutomationDeleteResult { deleted })
}

/// `schedule.cancel`: pending일 때만 취소된다. 이미 발사했거나 클레임
/// 중이면 `cancelled: false`(에러가 아니다).
fn schedule_cancel(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::schedule::{ScheduleCancelParams, ScheduleCancelResult};

    let params: ScheduleCancelParams = serde_json::from_value(params.clone()).map_err(|e| {
        RpcError::new(
            ErrorCode::InvalidArgument,
            format!("schedule cancel payload: {e}"),
        )
    })?;
    let cancelled = state
        .storage
        .cancel_scheduled_command(
            &params.schedule_id,
            crate::scheduled_commands::wall_now_ms(),
        )
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))?;
    encode(&ScheduleCancelResult { cancelled })
}

/// `intervention.list` (W1-5): 최근 개입 알림을 오래된 순으로.
fn intervention_list(state: &Arc<DaemonState>) -> Result<serde_json::Value, RpcError> {
    let recent = state
        .interventions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .recent();
    serde_json::to_value(&recent).map_err(|e| {
        RpcError::new(
            ErrorCode::DaemonUnavailable,
            format!("intervention encode: {e}"),
        )
    })
}

fn system_snapshot(state: &Arc<DaemonState>) -> Result<serde_json::Value, RpcError> {
    let snapshot = state.build_snapshot();
    let value = serde_json::to_value(&snapshot).map_err(|e| {
        RpcError::new(
            ErrorCode::DaemonUnavailable,
            format!("snapshot encode: {e}"),
        )
    })?;
    // Whole-frame budget (01 §2: JSON escaping 포함 64 KiB가 먼저 적용된다).
    // Terminal workloads already omit usage; if a pathological registry still
    // overflows, degrade to summaries without any usage, and only then fail
    // with a retryable error — never a silently oversized frame.
    //
    // The result value travels inside an RpcResponse envelope
    // ({"v":1,"id":"<uuid>","result":...}), so the value budget reserves the
    // prefix plus envelope slack. Sizing the check to the bare value let a
    // 65_521-byte result pass here and then fail frame encode in ipc, which
    // surfaced as client-side CONNECTION_LOST (O01 regression b25).
    const ENVELOPE_RESERVE: usize = 4 + 128;
    let fits = |value: &serde_json::Value| -> Result<bool, RpcError> {
        Ok(serde_json::to_vec(value)
            .map_err(|e| {
                RpcError::new(
                    ErrorCode::DaemonUnavailable,
                    format!("snapshot encode: {e}"),
                )
            })?
            .len()
            + ENVELOPE_RESERVE
            <= term_contracts::rpc::MAX_FRAME_BYTES)
    };
    let encoded_len = |value: &serde_json::Value| -> Result<usize, RpcError> {
        serde_json::to_vec(value)
            .map(|bytes| bytes.len())
            .map_err(|e| {
                RpcError::new(
                    ErrorCode::DaemonUnavailable,
                    format!("snapshot encode: {e}"),
                )
            })
    };
    if fits(&value)? {
        return Ok(value);
    }
    let mut degraded = value;
    if let Some(list) = degraded.get_mut("workloads").and_then(|w| w.as_array_mut()) {
        for summary in list.iter_mut() {
            if let Some(object) = summary.as_object_mut() {
                object.remove("usage");
            }
        }
    }
    if !fits(&degraded)? {
        // Second rung: non-active summaries (QUEUED + terminal) drop their
        // longest strings (cwd/program with escaped separators). Queued work
        // stays fully visible through the queue array + title; active
        // workloads keep everything.
        if let Some(list) = degraded.get_mut("workloads").and_then(|w| w.as_array_mut()) {
            for summary in list.iter_mut() {
                let active = matches!(
                    summary.get("state").and_then(|s| s.as_str()),
                    Some("STARTING" | "RUNNING" | "STOPPING" | "DRAINING")
                );
                if !active {
                    if let Some(object) = summary.as_object_mut() {
                        object.insert("cwd".into(), serde_json::json!(""));
                        object.insert("program".into(), serde_json::json!(""));
                    }
                }
            }
        }
    }
    if fits(&degraded)? {
        tracing::warn!(
            bytes = encoded_len(&degraded)?,
            "snapshot exceeded frame budget; usage metrics omitted"
        );
        return Ok(degraded);
    }
    Err(RpcError::new(
        ErrorCode::Busy,
        format!(
            "snapshot ({} workloads, {} bytes) exceeds the frame budget; query workload.processes pages",
            degraded
                .get("workloads")
                .and_then(|w| w.as_array())
                .map_or(0, Vec::len),
            encoded_len(&degraded)?
        ),
    ))
}

fn workload_reprioritize(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let workload_id: WorkloadId = parse_id(params, "workload_id")?;
    let priority = params
        .get("priority")
        .and_then(|v| v.as_u64())
        .and_then(|v| u8::try_from(v).ok())
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "priority must be 0..=2"))?;
    if priority > 2 {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "priority must be 0..=2",
        ));
    }
    let priority = Priority(priority);

    let entry = state
        .workload_entry(&workload_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "workload not found"))?;
    let current_state = {
        let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        guard.state
    };
    // 실행 중 작업에는 적용하지 않음 (spec §4).
    if current_state != WorkloadState::Queued {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "only QUEUED workloads can be reprioritized",
        ));
    }
    // Keep the item queued throughout the change; aging restarts as before.
    if !state.queue.reprioritize(&workload_id, priority) {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "workload is no longer queued",
        ));
    }
    {
        let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        guard.priority = priority;
    }
    state.broadcast_queue_changed();
    let queue = state.queue.snapshot();
    Ok(json!({ "revision": state.revision(), "queue": queue }))
}

fn workload_update_policy(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let workload_id: WorkloadId = parse_id(params, "workload_id")?;
    let policy: LaunchPolicy = params
        .get("policy")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "policy missing or invalid"))?;
    if policy.cpu_slots == 0 || policy.cpu_slots > 1024 {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "cpu_slots out of 1..=1024",
        ));
    }
    if policy.reservation_bytes.get() == 0 {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "reservation_bytes must be positive",
        ));
    }

    let entry = state
        .workload_entry(&workload_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "workload not found"))?;
    let current = entry.lock().unwrap_or_else(|p| p.into_inner()).state;
    if current != WorkloadState::Queued {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "policy changes are QUEUED-only",
        ));
    }

    // Capability re-check for `require`.
    let request_like = LaunchRequest {
        request_id: RequestId::generate(),
        profile_id: String::new(),
        cwd: String::new(),
        program: String::new(),
        argv: Vec::new(),
        env_overrides: Default::default(),
        mode: term_contracts::launch::LaunchMode::Managed,
        executor: term_contracts::remote::ExecutorChoice::Local,
        cols: 80,
        rows: 24,
        priority: Priority(1),
        policy: policy.clone(),
        max_duration_ms: None,
        claude_provider: None,
    };
    let missing = orchestrator::missing_capabilities(state, &request_like);
    if !missing.is_empty() && policy.enforcement == Enforcement::Require {
        return Err(RpcError::new(
            ErrorCode::CapabilityUnavailable,
            "requested limits cannot be enforced on this platform",
        )
        .with_details(json!({ "missing": missing })));
    }

    // 실행과 같은 규칙: 이 호스트가 받을 수 없는 크기(예산·CPU 슬롯 초과)는 거절하지
    // 않고 맞춰 받는다. 원래 요청은 남겨 두어 스케줄러가 호스트 사정에 따라 다시
    // 맞춘다(`orchestrator::fit_policy_to_host`). 응답은 유효 정책이다.
    let effective = orchestrator::fit_policy_to_host(state, &state.admission_host(), &policy);
    apply_queued_policy(state, &workload_id, &entry, policy, effective.clone())?;
    state.workload_state_changed(&workload_id);
    Ok(json!({ "workload_id": workload_id, "policy": effective }))
}

pub(crate) fn apply_queued_policy(
    state: &Arc<DaemonState>,
    workload_id: &WorkloadId,
    entry: &Arc<std::sync::Mutex<crate::state::WorkloadEntry>>,
    requested: LaunchPolicy,
    effective: LaunchPolicy,
) -> Result<(), RpcError> {
    let invalid = || RpcError::new(ErrorCode::InvalidState, "policy changes are QUEUED-only");
    state
        .queue
        .when_queued(workload_id, || {
            let mut guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            if guard.state != WorkloadState::Queued || guard.cancel_requested {
                return Err(invalid());
            }
            guard.requested_policy = requested;
            guard.policy = effective.clone();
            if let Some(descriptor) = guard.descriptor.as_mut() {
                descriptor.policy = effective;
            }
            Ok(())
        })
        .unwrap_or_else(|| Err(invalid()))
}

fn workload_processes(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let workload_id: WorkloadId = parse_id(params, "workload_id")?;
    let cursor = params.get("cursor").and_then(|v| v.as_u64()).unwrap_or(0);
    let limit = params
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(100)
        .clamp(1, 100);

    let entry = state
        .workload_entry(&workload_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "workload not found"))?;
    let group = {
        let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
        guard.group.clone()
    };
    let members = match group {
        Some(group) => state
            .platform
            .member_identities(&group)
            .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))?,
        // 직접 셸에는 자원 그룹이 없다(02-runner §3). 관측 단위는 PTY 루트
        // pid의 프로세스 트리이며(08 §1.2, 04-ui의 "direct shell workload는
        // session 단위 자원 관측"), `usage`가 이미 그 트리를 쓴다. 여기서만
        // 빈 목록을 돌려주면 셸 pane의 프로세스 표가 영영 비어 있게 된다.
        // 루트는 스폰 시점 신원으로 검증한다 — 맨 pid는 재사용되면 남의 트리다.
        None => match state.shell_identity(&workload_id) {
            Some(root) => {
                crate::telemetry_loop::scan_shell_tree_verified(state, &workload_id, &root)
            }
            // 대기 중이거나 이미 끝난 워크로드: 볼 프로세스가 없다.
            None => Vec::new(),
        },
    };
    let start = (cursor as usize).min(members.len());
    let end = (start + limit as usize).min(members.len());
    let page: Vec<serde_json::Value> = members[start..end]
        .iter()
        .map(|identity| {
            json!({
                "identity": {
                    "pid": identity.pid,
                    "start_token": identity.start_token,
                    "boot_id": identity.boot_id,
                },
                // Process names are not collected by the identity probe;
                // `null` per the metrics contract (never a fake value).
                "name": serde_json::Value::Null,
                "measured": false,
            })
        })
        .collect();
    let next_cursor = if end < members.len() {
        Some(end as u64)
    } else {
        None
    };
    Ok(json!({ "processes": page, "next_cursor": next_cursor }))
}

fn validate_client_label(label: Option<&str>) -> Result<(), RpcError> {
    if label.is_some_and(|label| {
        label.chars().count() > term_contracts::session::limits::CLIENT_LABEL_MAX_CHARS
    }) {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "client_label must be at most 64 characters",
        ));
    }
    Ok(())
}

fn owner_changed_payload(
    session_id: &SessionId,
    old_owner: Option<&ViewId>,
    new_owner: Option<&ViewId>,
    epoch: &str,
    new_owner_label: Option<&str>,
) -> serde_json::Value {
    let mut payload = json!({
        "session_id": session_id,
        "old_owner": old_owner,
        "new_owner": new_owner,
        "epoch": epoch,
    });
    if let Some(label) = new_owner_label {
        payload
            .as_object_mut()
            .expect("owner payload is an object")
            .insert("new_owner_label".to_owned(), json!(label));
    }
    payload
}

/// A retired session may have been reloaded under the same ID while attach
/// was in flight. Only the exact registered entry can own the new view.
fn validate_attached_session(
    state: &Arc<DaemonState>,
    session: &Arc<SessionEntry>,
    view_id: &ViewId,
    epoch: &str,
) -> Result<(), RpcError> {
    if state
        .session(&session.session_id)
        .is_some_and(|registered| Arc::ptr_eq(&registered, session))
    {
        return Ok(());
    }
    // Follow the attach lock order; do not remove a newer attach of this view.
    let mut flow = session.flow.lock().unwrap_or_else(|p| p.into_inner());
    let mut views = session.views.lock().unwrap_or_else(|p| p.into_inner());
    let mut owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
    if views.get(view_id).is_some_and(|view| view.epoch == epoch) {
        views.remove(view_id);
        flow.detach_view(view_id);
        if owner.as_ref() == Some(view_id) {
            *owner = None;
        }
    }
    Err(RpcError::new(
        ErrorCode::InvalidArgument,
        "session not found",
    ))
}

fn session_attach(
    state: &Arc<DaemonState>,
    conn: &ConnectionId,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: AttachParams = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    validate_client_label(params.client_label.as_deref())?;
    let session = crate::session_recovery::load(state, &params.session_id)?;

    // Attach limit: 4 views per session (spec §4).
    {
        let views = session.views.lock().unwrap_or_else(|p| p.into_inner());
        if !views.contains_key(&params.view_id)
            && views.len() >= term_contracts::session::limits::VIEWS_PER_SESSION
        {
            return Err(RpcError::new(
                ErrorCode::InvalidState,
                "session already has the maximum number of views",
            ));
        }
    }

    let epoch = uuid::Uuid::new_v4().to_string();
    let last_seq = session.last_seq.load(Ordering::Acquire);
    let (cols, rows) = *session.size.lock().unwrap_or_else(|p| p.into_inner());
    // 롤링 저널(02-runner §5): 재생은 보존된 첫 레코드(세그먼트 머리의 크기
    // 레코드)부터다. 잘린 바이트는 UI가 "앞부분 N MiB 지워짐"으로 알린다.
    let head = session.journal_segments.snapshot();
    let retained_from = head.first_seq.max(1);
    // 스냅샷 복원: UI가 이미 `resume_from_seq - 1`까지의 화면을 그렸다. 그 다음
    // 레코드가 아직 보존돼 있으면(헤드 이후, 마지막 레코드 + 1 이하) 거기서부터만
    // 재생한다. 범위를 벗어나면 조용히 무시하고 헤드부터 재생한다 — UI는
    // `replay_from_seq`가 요청값과 같을 때만 스냅샷을 쓴다.
    let replay_from = params
        .resume_from_seq
        .as_ref()
        .map(U64String::get)
        .filter(|seq| *seq >= retained_from && *seq <= last_seq.saturating_add(1))
        .unwrap_or(retained_from);
    // 재생 바이트 예산(AttachParams.max_replay_bytes): 보존된 저널이 예산보다
    // 크면 뒤쪽 세그먼트 머리부터만 재생한다. 건너뛴 앞부분은 잘린 헤드처럼
    // 알린다(replay_dropped_bytes) — UI가 live 전환 때 크기를 흔들어 TUI가
    // 화면을 다시 그리고, 그보다 앞선 스냅샷은 replay_from_seq 불일치로 스스로
    // 버린다. 예산 안의 재개 지점은 그대로 존중한다.
    let (replay_from, skipped_bytes) = match params.max_replay_bytes.as_ref().map(U64String::get) {
        Some(budget) if budget > 0 => crate::sessions::bounded_replay_start(
            &session.journal_path,
            &head,
            &session.journal_offsets,
            replay_from,
            budget,
        ),
        _ => (replay_from, 0),
    };

    // Match the delivery pump's flow -> views lock order, then lock the owner.
    // This makes conditional writer reattach atomic with a concurrent takeover.
    let old_owner = {
        let mut flow = session.flow.lock().unwrap_or_else(|p| p.into_inner());
        let mut views = session.views.lock().unwrap_or_else(|p| p.into_inner());
        let mut owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
        if !views.contains_key(&params.view_id)
            && views.len() >= term_contracts::session::limits::VIEWS_PER_SESSION
        {
            return Err(RpcError::new(
                ErrorCode::InvalidState,
                "session already has the maximum number of views",
            ));
        }
        if params.require_current_owner == Some(true)
            && (params.access != AttachAccess::Writer || owner.as_ref() != Some(&params.view_id))
        {
            return Err(RpcError::new(
                ErrorCode::InvalidState,
                "view no longer owns the session",
            ));
        }
        let old_owner = match params.access {
            AttachAccess::Writer => owner.as_ref().filter(|id| *id != &params.view_id).cloned(),
            AttachAccess::Reader => owner.as_ref().filter(|id| *id == &params.view_id).cloned(),
        };
        if let Some(old) = &old_owner {
            if let Some(view) = views.get_mut(old) {
                view.access = AttachAccess::Reader;
            }
        }
        views.insert(
            params.view_id.clone(),
            ViewEntry {
                view_id: params.view_id.clone(),
                access: params.access,
                client_label: params.client_label.clone(),
                conn: conn.clone(),
                epoch: epoch.clone(),
                // 보존된 헤드부터 재생한다(잘리지 않았으면 seq 1, spec §5).
                next_seq: replay_from,
                input_in_flight: false,
            },
        );
        if params.access == AttachAccess::Writer {
            // 같은 뷰가 다시 붙어도 이전 작성 권한은 이어받지 않는다.
            *session.epoch.lock().unwrap_or_else(|p| p.into_inner()) = epoch.clone();
            *owner = Some(params.view_id.clone());
        } else if owner.as_ref() == Some(&params.view_id) {
            *owner = None;
        }
        flow.attach_view(params.view_id.clone(), epoch.clone());
        // 스냅샷 재개: UI는 이미 `replay_from - 1`까지의 화면을 갖고 있어 그
        // 자리를 ACK한다(아무것도 보내기 전에도). 원장에 밑받침해 두면 그 ACK는
        // "beyond the last sent seq" 오류 없이 중복으로 무시된다.
        if replay_from > 1 {
            flow.seed_view_acked(&params.view_id, &epoch, replay_from - 1);
        }
        old_owner
    };
    // 회수(retire)와의 경쟁: 보관 링에서 밀려난 종료 세션은 뷰가 0인 동안
    // 레지스트리에서 사라질 수 있다. 뷰를 넣은 뒤 한 번 더 확인한다 —
    // 이미 사라졌거나 같은 ID로 다른 객체가 생겼다면 이 항목은 아무도
    // 도달할 수 없다. 방금 넣은 뷰만 정리하고 세션 없음 오류로 답한다.
    validate_attached_session(state, &session, &params.view_id, &epoch)?;
    // A late attach to a finished session (all views detached earlier, pump
    // exited) must restart delivery so the journal replay actually streams
    // (spec 02 §5: 종료 세션 재생; B20/B22).
    crate::sessions::ensure_pump(Arc::clone(state), Arc::clone(&session));
    session.wake();
    if let Some(entry) = state.workload_entry(&session.workload_id) {
        entry.lock().unwrap_or_else(|p| p.into_inner()).connection =
            term_contracts::state::TerminalConnection::Attached;
    }
    if let Some(old) = old_owner {
        state.bump_revision();
        state.broadcast_control(
            term_contracts::rpc::RpcEventKind::SessionOwnerChanged,
            owner_changed_payload(
                &params.session_id,
                Some(&old),
                (params.access == AttachAccess::Writer).then_some(&params.view_id),
                &epoch,
                params.client_label.as_deref(),
            ),
        );
    }

    let (owner_view_id, owner_label) = {
        let views = session.views.lock().unwrap_or_else(|p| p.into_inner());
        let owner = session
            .owner_view
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let label = owner
            .as_ref()
            .and_then(|id| views.get(id))
            .and_then(|view| view.client_label.clone());
        (owner, label)
    };
    let result = AttachResult {
        epoch,
        replay_from_seq: U64String::new(replay_from).expect("seq fits i64"),
        last_seq: U64String::new(last_seq).expect("fits"),
        cols,
        rows,
        replay_dropped_bytes: (head.dropped_bytes.saturating_add(skipped_bytes) > 0).then(|| {
            U64String::new(head.dropped_bytes.saturating_add(skipped_bytes)).expect("bytes fit i64")
        }),
        exited: Some(session.actor_finalized.load(Ordering::Acquire)),
        owner_view_id,
        owner_label,
    };
    serde_json::to_value(&result)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

fn session_detach(
    state: &Arc<DaemonState>,
    conn: &ConnectionId,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let session_id: SessionId = parse_id(params, "session_id")?;
    let view_id: ViewId = parse_id(params, "view_id")?;
    let session = state
        .session(&session_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "session not found"))?;
    if detach_collected_views(&session, conn, std::slice::from_ref(&view_id)) == 0 {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "view not attached by this connection",
        ));
    }
    state.bump_revision();
    if session
        .views
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .is_empty()
    {
        if let Some(entry) = state.workload_entry(&session.workload_id) {
            entry.lock().unwrap_or_else(|p| p.into_inner()).connection =
                term_contracts::state::TerminalConnection::Detached;
        }
        // 마지막 뷰가 떠났다: 이미 종료했고 보관 링 밖인 세션은 여기서
        // 회수한다(살아 있는 세션은 절대 건드리지 않는다).
        state.retire_session_if_cold(&session_id);
    }
    Ok(json!({ "detached": true }))
}

/// Detach every view a closing control connection owned (slow-reader / lost
/// client semantics: only the connection goes away, spec §4).
pub fn detach_all_views_of(state: &Arc<DaemonState>, conn: &ConnectionId) {
    let sessions: Vec<Arc<SessionEntry>> = state
        .sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .cloned()
        .collect();
    for session in sessions {
        let mine = DaemonState::views_for_conn(&session, conn);
        if mine.is_empty() {
            continue;
        }
        if detach_collected_views(&session, conn, &mine) == 0 {
            continue;
        }
        state.bump_revision();
        // 연결이 닫히며 마지막 뷰가 사라진 종료 세션도 회수 대상이다.
        if session
            .views
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty()
        {
            state.retire_session_if_cold(&session.session_id);
        }
    }
}

/// A view can reattach with the same id after `mine` was collected. Remove
/// only views still owned by this connection, atomically with their flow and
/// writer ownership, in the same lock order as session_attach.
fn detach_collected_views(session: &SessionEntry, conn: &ConnectionId, mine: &[ViewId]) -> usize {
    let mut flow = session.flow.lock().unwrap_or_else(|p| p.into_inner());
    let mut views = session.views.lock().unwrap_or_else(|p| p.into_inner());
    let mut owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
    let mut removed = 0;
    for id in mine {
        if !views.get(id).is_some_and(|view| &view.conn == conn) {
            continue;
        }
        views.remove(id);
        flow.detach_view(id);
        if owner.as_ref() == Some(id) {
            *owner = None;
        }
        removed += 1;
    }
    removed
}

/// Locate the (at most one) view on `conn` for `session` matching `epoch`.
fn find_view(
    session: &Arc<SessionEntry>,
    conn: &ConnectionId,
    epoch: &str,
) -> Result<Option<ViewId>, RpcError> {
    let views = session.views.lock().unwrap_or_else(|p| p.into_inner());
    let exact: Vec<ViewId> = views
        .iter()
        .filter(|(_, v)| &v.conn == conn && v.epoch == epoch)
        .map(|(id, _)| id.clone())
        .collect();
    match exact.len() {
        0 => Ok(None),
        1 => Ok(Some(exact[0].clone())),
        _ => Err(RpcError::new(ErrorCode::InvalidArgument, "ambiguous epoch")),
    }
}

/// `session.input`의 인라인 검증 통과분. [`session_input_begin`]은 락 몇 개로
/// 즉시 끝나는 검증과 `input_in_flight` 예약만 하고(연결 루프가 wire 순서대로
/// 부른다), [`session_input_finish`]가 최대 750ms 블로킹될 수 있는 PTY 쓰기를
/// blocking worker에서 이어서 마무리한다.
struct PendingInput {
    session: Arc<SessionEntry>,
    view_id: ViewId,
    epoch: String,
    workload_id: WorkloadId,
    input_id: String,
    data: Vec<u8>,
    actor: Arc<term_pty::actor::SessionActorHandle>,
}

/// `session.input`의 검증 절반 — 에포크·소유권·가드·in-flight 예약. 절대
/// 블로킹되지 않으므로 연결 루프에서 인라인으로 돌아, 뒤따르는
/// `session.take_control`/`session.detach`와의 순서가 뒤집히지 않는다.
fn session_input_begin(
    state: &Arc<DaemonState>,
    conn: &ConnectionId,
    params: &serde_json::Value,
) -> Result<PendingInput, RpcError> {
    let params: InputParams = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    begin_input(state, conn, params)
}

/// The validation half shared by `session.input` and `summary.draft_send`.
fn begin_input(
    state: &Arc<DaemonState>,
    conn: &ConnectionId,
    params: InputParams,
) -> Result<PendingInput, RpcError> {
    let session = state
        .session(&params.session_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "session not found"))?;

    // 08 §5: 자원 가드로 일시정지 중인 세션은 입력을 받지 않는다. 정지된
    // 자식은 PTY 슬레이브를 읽지 않아 tty 큐가 차면 writer가 막히고, 막힌
    // writer는 취소 처리까지 밀어낸다. 재개하면 다시 받는다.
    if state.guard_view(&session.workload_id).0.is_suspended() {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "session is suspended by the resource guard; resume it first",
        )
        .with_details(json!({ "reason_code": REASON_GUARD_SUSPENDED })));
    }

    let view_id = find_view(&session, conn, &params.epoch)?.ok_or_else(|| {
        RpcError::new(
            ErrorCode::StaleEpoch,
            "epoch does not match any attached view",
        )
    })?;
    let is_owner = {
        let owner = session
            .owner_view
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        owner == Some(view_id.clone())
    };
    if !is_owner {
        return Err(RpcError::new(
            ErrorCode::NotInputOwner,
            "input requires the session writer view",
        ));
    }

    let data = base64::engine::general_purpose::STANDARD
        .decode(&params.data_b64)
        .map_err(|_| RpcError::new(ErrorCode::InvalidArgument, "data_b64 is not valid base64"))?;
    if data.is_empty() {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "input chunk is empty",
        ));
    }
    if data.len() > term_contracts::session::limits::INPUT_CHUNK_BYTES {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "input chunk exceeds 4 KiB",
        ));
    }

    // One outstanding input per writer (spec §4). The reservation is taken
    // in wire order here, so a second input from the same view is refused
    // before the first one's write even starts.
    {
        let mut views = session.views.lock().unwrap_or_else(|p| p.into_inner());
        let Some(view) = views.get_mut(&view_id) else {
            return Err(RpcError::new(ErrorCode::StaleEpoch, "view detached"));
        };
        if view.input_in_flight {
            return Err(RpcError::new(
                ErrorCode::Busy,
                "one outstanding input per writer",
            ));
        }
        view.input_in_flight = true;
    }

    let Some(actor) = state
        .workload_entry(&session.workload_id)
        .and_then(|e| e.lock().unwrap_or_else(|p| p.into_inner()).actor.clone())
    else {
        // Leaving `input_in_flight` set here turned every later key into
        // BUSY "one outstanding input per writer" until a reattach.
        clear_in_flight(&session, &view_id);
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "session has no live actor",
        ));
    };

    Ok(PendingInput {
        workload_id: session.workload_id.clone(),
        session,
        view_id,
        epoch: params.epoch,
        input_id: params.input_id,
        data,
        actor,
    })
}

/// `summary.draft_send`'s validation half: everything `session.input` checks,
/// plus a reviewed seq that the journal has actually reached.
fn draft_send_begin(
    state: &Arc<DaemonState>,
    conn: &ConnectionId,
    params: &serde_json::Value,
) -> Result<(PendingInput, u64), RpcError> {
    let params: term_contracts::summary::SummaryDraftSendParams =
        serde_json::from_value(params.clone())
            .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    let expected = params.expected_output_seq.get();
    let pending = begin_input(
        state,
        conn,
        InputParams {
            session_id: params.session_id,
            epoch: params.epoch,
            input_id: params.input_id,
            data_b64: params.data_b64,
        },
    )?;
    // A seq the journal never reached cannot be what the person saw — a
    // client bug that would otherwise turn the guard off.
    if expected > pending.session.last_seq.load(Ordering::Acquire) {
        clear_in_flight(&pending.session, &pending.view_id);
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "expected_output_seq is ahead of the session journal",
        ));
    }
    Ok((pending, expected))
}

/// `details.reason_code` of a `summary.draft_send` refused because the
/// terminal produced output after the reviewed seq (code `INVALID_STATE`).
pub const REASON_OUTPUT_CHANGED: &str = "OUTPUT_CHANGED";

/// How long a reviewed draft may wait for the program to accept its first
/// byte; past it the draft is refused, never left queued (the same budget as
/// `session.input`'s honest-Queued cutoff).
const DRAFT_SEND_WINDOW: Duration = Duration::from_millis(750);

/// `summary.draft_send`'s write half (blocking worker). Every answer is
/// definite except `INPUT_OUTCOME_UNKNOWN`: errors mean nothing was written.
fn draft_send_finish(
    state: &Arc<DaemonState>,
    pending: PendingInput,
    expected_output_seq: u64,
) -> Result<serde_json::Value, RpcError> {
    let PendingInput {
        session,
        view_id,
        epoch,
        workload_id,
        input_id,
        data,
        actor,
    } = pending;
    let owner_session = Arc::clone(&session);
    let owner_view = view_id.clone();
    // Evaluated by the PTY writer at the write itself.
    let still_owner = move || view_owns_input(&owner_session, &owner_view, &epoch);
    let reply = actor.write_input_guarded_await(
        &input_id,
        &data,
        expected_output_seq,
        still_owner,
        DRAFT_SEND_WINDOW,
    );
    clear_in_flight(&session, &view_id);
    let outcome = match reply {
        Ok(InputReply::Written { bytes }) => {
            // A replay returns the original result without submitting the line again.
            crate::model_watch::note_input(state.now_ms(), &workload_id);
            crate::automation::note_client_input(state, &session, &data);
            Ok(bytes)
        }
        Ok(InputReply::Replayed { outcome }) => match outcome {
            term_pty::input::InputOutcome::Accepted(bytes) => Ok(bytes),
            term_pty::input::InputOutcome::Refused(refusal) => Err(ActorError::Refused(refusal)),
            // A request with this id is still running, or its write broke
            // part-way: either way this answer cannot say what happened.
            term_pty::input::InputOutcome::InFlight | term_pty::input::InputOutcome::Unknown => {
                Err(ActorError::InputOutcomeUnknown)
            }
        },
        Ok(InputReply::Queued { .. }) => Err(ActorError::InputOutcomeUnknown),
        Err(error) => Err(error),
    };
    let bytes = match outcome {
        Ok(bytes) => bytes,
        Err(error) => return Err(draft_send_error(&session, &actor, error)),
    };
    serde_json::to_value(InputResult {
        input_id,
        accepted_bytes: bytes,
        queued: Some(false),
    })
    .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

/// Still the same attach of the same view, and still the writer:
/// take_control, detach and re-attach (new epoch) all make this false.
fn view_owns_input(session: &SessionEntry, view_id: &ViewId, epoch: &str) -> bool {
    let views = session.views.lock().unwrap_or_else(|p| p.into_inner());
    let owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
    owner.as_ref() == Some(view_id) && views.get(view_id).is_some_and(|view| view.epoch == epoch)
}

fn draft_send_error(
    session: &SessionEntry,
    actor: &term_pty::actor::SessionActorHandle,
    error: ActorError,
) -> RpcError {
    use term_pty::input::GuardRefusal;
    match error {
        ActorError::Input(term_pty::input::InputQueueError::DraftHistoryFull) => RpcError::new(
            ErrorCode::InvalidState,
            "draft history full for this terminal; nothing was sent",
        )
        .with_details(json!({ "reason_code": "DRAFT_HISTORY_FULL" })),
        ActorError::Refused(GuardRefusal::OutputChanged) => RpcError::new(
            ErrorCode::InvalidState,
            "the terminal printed new output after the draft was reviewed; nothing was sent",
        )
        .with_details(json!({
            "reason_code": REASON_OUTPUT_CHANGED,
            "last_seq": session.last_seq.load(Ordering::Acquire).to_string(),
        })),
        ActorError::Refused(GuardRefusal::NotAllowed) => RpcError::new(
            ErrorCode::NotInputOwner,
            "this view no longer owns input; nothing was sent",
        ),
        ActorError::Refused(GuardRefusal::Expired) => RpcError::new(
            ErrorCode::Busy,
            "the program did not accept input in time; nothing was sent",
        )
        .with_details(json!({
            "reason_code": REASON_INPUT_STALLED,
            "blocked_ms": actor.input_blocked_for().map_or(0, |b| b.as_millis() as u64),
        })),
        ActorError::Refused(GuardRefusal::Unavailable) => RpcError::new(
            ErrorCode::CapabilityUnavailable,
            "this terminal cannot check output and write atomically; nothing was sent",
        ),
        ActorError::InputStalled { blocked_ms } => RpcError::new(
            ErrorCode::Busy,
            "the program in this terminal is not reading input; nothing was sent",
        )
        .with_details(json!({
            "reason_code": REASON_INPUT_STALLED,
            "retry_after_ms": 1_000,
            "blocked_ms": blocked_ms,
        })),
        ActorError::Input(term_pty::input::InputQueueError::ChunkTooLarge { .. }) => {
            RpcError::new(ErrorCode::InvalidArgument, "input chunk exceeds 4 KiB")
        }
        ActorError::Input(term_pty::input::InputQueueError::QueueFull { .. }) => {
            RpcError::new(ErrorCode::Busy, "input queue is full; nothing was sent")
                .with_details(json!({ "reason_code": REASON_INPUT_QUEUE_FULL }))
        }
        ActorError::InputOutcomeUnknown => RpcError::new(
            ErrorCode::InputOutcomeUnknown,
            "draft write outcome unknown; check the terminal and do not resend automatically",
        ),
        other => RpcError::new(ErrorCode::InvalidState, other.to_string()),
    }
}

/// `session.input`의 쓰기 절반 — blocking worker 전용. 입력은 이미 검증을
/// 지났으므로 여기서 하는 일은 PTY 쓰기와 응답 조립뿐이다.
fn session_input_finish(
    state: &Arc<DaemonState>,
    pending: PendingInput,
) -> Result<serde_json::Value, RpcError> {
    let PendingInput {
        session,
        view_id,
        epoch: _,
        workload_id,
        input_id,
        data,
        actor,
    } = pending;
    // W2(ADR-5 해소): 쓰기 완료까지 기다련 응답한다. 정상 쓰기는
    // 마이크로초 단위로 끝나고, 막힌 PTY에서만 상한(750ms) 후 정직한
    // Queued로 떨어진다.
    let reply =
        match actor.write_input_await(&input_id, &data, std::time::Duration::from_millis(750)) {
            Ok(reply) => reply,
            Err(ActorError::Input(term_pty::input::InputQueueError::QueueFull { .. })) => {
                clear_in_flight(&session, &view_id);
                let error = RpcError::new(ErrorCode::Busy, "input queue is full");
                // A full queue behind a stalled write is the same "program is
                // not reading" condition: say so, so the pane can show it. A
                // full queue with a healthy program is a client-side burst —
                // its own reason keeps the "stalled" badge off.
                return Err(match actor.input_blocked_for() {
                    Some(blocked) => error.with_details(json!({
                        "reason_code": REASON_INPUT_STALLED,
                        "retry_after_ms": 1_000,
                        "blocked_ms": blocked.as_millis() as u64,
                    })),
                    None => error.with_details(json!({
                        "reason_code": REASON_INPUT_QUEUE_FULL,
                    })),
                });
            }
            Err(ActorError::InputStalled { blocked_ms }) => {
                clear_in_flight(&session, &view_id);
                return Err(RpcError::new(
                    ErrorCode::Busy,
                    "the program in this terminal is not reading input",
                )
                .with_details(json!({
                    "reason_code": REASON_INPUT_STALLED,
                    "retry_after_ms": 1_000,
                    "blocked_ms": blocked_ms,
                })));
            }
            Err(ActorError::Input(term_pty::input::InputQueueError::ChunkTooLarge { .. })) => {
                clear_in_flight(&session, &view_id);
                return Err(RpcError::new(
                    ErrorCode::InvalidArgument,
                    "input chunk exceeds 4 KiB",
                ));
            }
            Err(ActorError::InputOutcomeUnknown) => {
                clear_in_flight(&session, &view_id);
                return Err(RpcError::new(
                    ErrorCode::InputOutcomeUnknown,
                    "write outcome unknown; do not auto-retry",
                ));
            }
            Err(e) => {
                clear_in_flight(&session, &view_id);
                return Err(RpcError::new(ErrorCode::InvalidState, e.to_string()));
            }
        };
    clear_in_flight(&session, &view_id);
    // A replay may also be a draft id. It must not update the last input
    // time or clear a partially typed line with a previously submitted Enter.
    if !matches!(reply, InputReply::Replayed { .. }) {
        crate::model_watch::note_input(state.now_ms(), &workload_id);
        crate::automation::note_client_input(state, &session, &data);
    }

    let accepted = match reply {
        InputReply::Queued { bytes } => bytes,
        InputReply::Written { bytes } => bytes,
        InputReply::Replayed { outcome } => match outcome {
            term_pty::input::InputOutcome::Accepted(bytes) => bytes,
            term_pty::input::InputOutcome::Unknown => {
                return Err(RpcError::new(
                    ErrorCode::InputOutcomeUnknown,
                    "previous write outcome unknown; do not auto-retry",
                ))
            }
            term_pty::input::InputOutcome::InFlight => data.len() as u32,
            // The id belonged to a refused reviewed draft: nothing was written.
            term_pty::input::InputOutcome::Refused(_) => {
                return Err(RpcError::new(
                    ErrorCode::InvalidState,
                    "this input_id was already refused; nothing was written",
                ))
            }
        },
    };
    // W2의 750 ms Queued는 아직 tty에 쓰지 않은 입력이다 — 클라이언트가
    // '전달됨'(막힘 배지 해제)과 구분하게 싣는다(구 데몬은 생략).
    let queued = match &reply {
        InputReply::Written { .. } => false,
        InputReply::Queued { .. } => true,
        InputReply::Replayed { outcome } => {
            !matches!(outcome, term_pty::input::InputOutcome::Accepted(_))
        }
    };
    let result = InputResult {
        input_id,
        accepted_bytes: accepted,
        queued: Some(queued),
    };
    serde_json::to_value(&result)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

/// `details.reason_code` of a `session.input` refused because the resource
/// guard suspended the session (code `INVALID_STATE`).
pub const REASON_GUARD_SUSPENDED: &str = "GUARD_SUSPENDED";
/// `details.reason_code` of a `session.input` refused because the program
/// has not read its tty input past the stall threshold (code `BUSY`).
pub const REASON_INPUT_STALLED: &str = "INPUT_STALLED";
/// `details.reason_code` of a `session.input` refused because the actor's
/// input queue is full while the program is **healthy** (code `BUSY`) — a
/// client-side burst, not a hung program, so the pane must NOT show the
/// "input stalled" badge for it. Old daemons sent no reason for either
/// state, which is why the client also keeps a message-sniffing fallback.
pub const REASON_INPUT_QUEUE_FULL: &str = "INPUT_QUEUE_FULL";
/// `details.reason_code` of a `session.input`/`session.resize` refused by
/// the per-connection pending-completion budget (code `BUSY`, ipc.rs). The
/// request was rejected **before dispatch** — nothing reached the session —
/// so the client may safely retry the same input after `retry_after_ms`.
pub const REASON_PENDING_BUDGET: &str = "PENDING_BUDGET";

fn clear_in_flight(session: &Arc<SessionEntry>, view_id: &ViewId) {
    if let Some(view) = session
        .views
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get_mut(view_id)
    {
        view.input_in_flight = false;
    }
}

fn session_resize(
    state: &Arc<DaemonState>,
    conn: &ConnectionId,
    params: &serde_json::Value,
) -> Result<PendingResize, RpcError> {
    let params: ResizeParams = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    let session = state
        .session(&params.session_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "session not found"))?;

    // 08 §5: 자원 가드로 일시정지 중인 세션은 입력을 받지 않는다. 정지된
    // 자식은 PTY 슬레이브를 읽지 않아 tty 큐가 차면 writer가 막히고, 막힌
    // writer는 취소 처리까지 밀어낸다. 재개하면 다시 받는다.
    if state.guard_view(&session.workload_id).0.is_suspended() {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "session is suspended by the resource guard; resume it first",
        ));
    }

    let view_id = find_view(&session, conn, &params.epoch)?.ok_or_else(|| {
        RpcError::new(
            ErrorCode::StaleEpoch,
            "epoch does not match any attached view",
        )
    })?;
    let is_owner = {
        let owner = session
            .owner_view
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        owner == Some(view_id)
    };
    if !is_owner {
        return Err(RpcError::new(
            ErrorCode::NotInputOwner,
            "resize requires the session writer view",
        ));
    }
    if !(2..=1000).contains(&params.cols) || !(2..=1000).contains(&params.rows) {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "cols/rows out of 2..=1000",
        ));
    }

    // One outstanding resize per session. Other sessions never share this
    // guard; ownership checks and actor submissions still happen in wire order.
    let pending = PendingResize::begin(session, params)?;
    let actor = state
        .workload_entry(&pending.session.workload_id)
        .and_then(|e| e.lock().unwrap_or_else(|p| p.into_inner()).actor.clone())
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidState, "session has no live actor"))?;
    actor
        .resize(pending.params.cols, pending.params.rows)
        .map_err(|e| RpcError::new(ErrorCode::Busy, e.to_string()))?;
    *pending
        .session
        .size
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = (pending.params.cols, pending.params.rows);
    Ok(pending)
}

struct PendingResize {
    session: Arc<SessionEntry>,
    params: ResizeParams,
    known_seq: u64,
    allow_existing: bool,
}

impl PendingResize {
    fn begin(session: Arc<SessionEntry>, params: ResizeParams) -> Result<Self, RpcError> {
        session
            .resize_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| RpcError::new(ErrorCode::Busy, "session resize already in flight"))?;
        let known_seq = session.last_seq.load(Ordering::Acquire);
        let allow_existing =
            *session.size.lock().unwrap_or_else(|p| p.into_inner()) == (params.cols, params.rows);
        Ok(Self {
            session,
            params,
            known_seq,
            allow_existing,
        })
    }

    async fn applied_seq(&self) -> Result<u64, RpcError> {
        let wait = async {
            loop {
                // Register before checking the journal so an actor notification
                // between the check and await cannot be lost.
                let notified = self.session.resize_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let applied = {
                    let ring = self
                        .session
                        .recent_resizes
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    ring.iter().rev().find_map(|&(seq, cols, rows, _)| {
                        (cols == self.params.cols
                            && rows == self.params.rows
                            && (seq > self.known_seq
                                || (self.allow_existing
                                    && ring.last().is_some_and(|last| last.0 == seq))))
                        .then_some(seq)
                    })
                };
                if let Some(seq) = applied {
                    return seq;
                }
                notified.await;
            }
        };
        tokio::time::timeout(Duration::from_millis(600), wait)
            .await
            .map_err(|_| {
                RpcError::new(
                    ErrorCode::Busy,
                    "resize was not applied before the deadline",
                )
            })
    }

    async fn complete(
        self,
        state: &Arc<DaemonState>,
        conn: &ConnectionId,
    ) -> Result<serde_json::Value, RpcError> {
        let seq = self.applied_seq().await?;
        // A detach/owner change can now run while we wait. Do not publish a
        // completion for a writer that has since lost its view or epoch.
        let view = find_view(&self.session, conn, &self.params.epoch)?;
        if view.is_none()
            || *self
                .session
                .owner_view
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                != view
        {
            return Err(RpcError::new(
                ErrorCode::StaleEpoch,
                "resize writer changed while awaiting completion",
            ));
        }
        let result = ResizeResult {
            resize_id: self.params.resize_id.clone(),
            applied_seq: U64String::new(seq).expect("fits"),
        };
        state.broadcast_control(
            term_contracts::rpc::RpcEventKind::SessionResizeApplied,
            json!({
                "session_id": self.params.session_id,
                "epoch": self.params.epoch,
                "seq": result.applied_seq,
                "cols": self.params.cols,
                "rows": self.params.rows,
            }),
        );
        serde_json::to_value(result)
            .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
    }
}

impl Drop for PendingResize {
    fn drop(&mut self) {
        self.session
            .resize_in_flight
            .store(false, Ordering::Release);
    }
}

/// Data-connection ACK: applies to the linked control connection's views.
/// Returns `Ok(None)` — no response frame on success (spec §4).
fn session_ack(
    state: &Arc<DaemonState>,
    linked_control: Option<ConnectionId>,
    params: &serde_json::Value,
) -> Result<Option<serde_json::Value>, RpcError> {
    let ack: SessionAck = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    let Some(control) = linked_control else {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "ack requires a linked control connection",
        ));
    };
    let session = state
        .session(&ack.session_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "session not found"))?;
    sessions::apply_ack(state, &session, &control, &ack.epoch, ack.through_seq.get())?;
    Ok(None)
}

/// `session.focus` — 이 창(컨트롤 연결)이 지금 보고 있는 세션 보고
/// (spec `08-pressure-relief.md` §1). 압력 완화는 보이는 pane을 건드리지
/// 않으므로 데몬이 포커스 집합을 알아야 한다. 연결당 최대 하나이며,
/// `session_id`가 없으면 "이 창은 아무것도 보고 있지 않다"는 뜻이다.
fn session_focus(
    state: &Arc<DaemonState>,
    conn: &ConnectionId,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: SessionFocusParams = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    if let Some(session_id) = &params.session_id {
        // 살아 있는 워크로드의 세션만 포커스가 된다 — 종료된(또는 모르는)
        // 세션을 포커스로 광고하면 완화 로직이 유령을 보호하게 된다.
        let live = state.session(session_id).is_some_and(|session| {
            state.workload_entry(&session.workload_id).is_some_and(|w| {
                !w.lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .state
                    .is_terminal()
            })
        });
        if !live {
            return Err(RpcError::new(
                ErrorCode::InvalidArgument,
                "session not found",
            ));
        }
    }
    // 보이는 세션 목록은 살아 있는 것만 남긴다(거부하지 않는다 — 막 끝난
    // pane이 섞여 있어도 보고 전체를 버릴 이유는 없다).
    let visible: Vec<SessionId> = params
        .visible_session_ids
        .unwrap_or_default()
        .into_iter()
        .filter(|session_id| {
            state.session(session_id).is_some_and(|session| {
                state.workload_entry(&session.workload_id).is_some_and(|w| {
                    !w.lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .state
                        .is_terminal()
                })
            })
        })
        .collect();
    // 같은 보고를 반복해도 revision은 움직이지 않는다(UI가 1초마다 다시
    // 보고해도 스냅샷이 매번 무효화되지 않게).
    if state.set_focus(conn, params.session_id, visible) {
        state.bump_revision();
    }
    let result = SessionFocusResult {
        focused_session_ids: state.focused_session_ids(),
    };
    serde_json::to_value(&result)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

/// `session.relief` — 세션 하나의 완화를 사용자가 직접 조작한다
/// (spec `08-pressure-relief.md` §2). 수동은 항상 자동보다 우선한다(§0-2):
/// 수동 양보는 압력이 풀려도 자동 복원되지 않고, 압력 중 수동 복원한 세션은
/// NORMAL로 돌아갈 때까지 다시 양보되지 않는다.
///
/// 블로킹: 계획한 조작을 이 자리에서 OS에 걸고 결과까지 기록한 뒤 답한다.
fn session_relief(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: SessionReliefParams = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    // `session.focus`와 같은 검증: 살아 있는 워크로드의 세션만 대상이다 —
    // 끝난 세션의 완화를 조작하면 유령 기록이 남는다.
    let session = state
        .session(&params.session_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "session not found"))?;
    let workload_id = session.workload_id.clone();
    let live = state.workload_entry(&workload_id).is_some_and(|entry| {
        !entry
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .state
            .is_terminal()
    });
    if !live {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "workload already finished",
        ));
    }

    let now = state.now_ms();
    let cpu_level = *state
        .cpu_pressure_level
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let ops = {
        let mut relief = state.relief.lock().unwrap_or_else(|p| p.into_inner());
        relief.manual(&workload_id, params.action, cpu_level)
    };
    for op in ops {
        let outcome = crate::relief::apply(state, &op);
        let mut relief = state.relief.lock().unwrap_or_else(|p| p.into_inner());
        relief.record(&op, &outcome, now);
    }
    // 보호는 가드에도 통한다: 자동으로 얼어 있던 pane이면 함께 푼다(보호한
    // pane이 여전히 멈춰 있으면 보호가 반쪽이다). 수동 정지는 그대로 둔다.
    if params.action == ReliefAction::Protect && state.suspend_resume_supported {
        let ops = {
            let mut guard = state.guard.lock().unwrap_or_else(|p| p.into_inner());
            match guard.view(&workload_id).0 {
                term_contracts::snapshot::GuardState::Suspended { manual: false, .. } => {
                    guard.manual(&workload_id, false)
                }
                _ => Vec::new(),
            }
        };
        for op in ops {
            let outcome = crate::guard::apply(state, &op);
            let mut guard = state.guard.lock().unwrap_or_else(|p| p.into_inner());
            guard.record(&op, &outcome, now);
        }
    }
    // 보호 표시만 바뀌어도 요약은 달라진다 — revision을 올리고
    // `workload.changed`로 알린다.
    state.workload_state_changed(&workload_id);

    let (relief, protected) = state.relief_view(&workload_id);
    let result = SessionReliefResult { relief, protected };
    serde_json::to_value(&result)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

fn host_info_for(
    state: &Arc<DaemonState>,
    target: Option<&serde_json::Value>,
) -> serde_json::Value {
    let mut info = host_info(state);
    // Return only the requested task's rank, never the host's list of identifiers.
    if let Some((position, total)) = target.and_then(|target| {
        state.missions.as_ref()?.host_queue_position(
            target.get("mission_id")?.as_str()?,
            target.get("task_id")?.as_str()?,
        )
    }) {
        info["mission_queue_v1"] = json!({ "position": position, "total": total });
    }
    info
}

fn host_info(state: &Arc<DaemonState>) -> serde_json::Value {
    let config = state.remote.config();
    let mut info = json!({
        "host_name": config.host_name,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "home_dir": term_integrations::shell_profiles::home_dir()
            .map(|path| path.to_string_lossy().into_owned()),
        "daemon_build": crate::ipc::build_version(),
        "journal_disk_mount": crate::retention::journal_disk_mount(state),
    });
    // Reservations can outlive a shell's root and terminal workload state.
    let active = state.ledger.active_workloads();
    let totals = active
        .iter()
        .try_fold((0u64, 0u64), |(bytes, slots), workload| {
            Some((
                bytes.checked_add(workload.reservation_bytes)?,
                slots.checked_add(u64::from(workload.cpu_slots))?,
            ))
        });
    if let Some((bytes, slots)) = totals {
        info["reservation_placement_v1"] = json!({
            "reservation_bytes": bytes.to_string(),
            "cpu_slots": slots,
            // Admission refuses a reservation while `active >= concurrency`.
            "active": active.len(),
            "concurrency": state.config.managed_concurrency(),
            // Counted from the CPUs this daemon may use (affinity, cgroup
            // quota), which the sample's `logical_cpu_count` does not see.
            "cpu_slot_capacity": state.ledger.config().cpu_slot_capacity(),
        });
        let total_bytes = state
            .host
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .0
            .as_ref()
            .and_then(|sample| sample.total_bytes());
        if let Some(total_bytes) = total_bytes {
            let admission = state.ledger.config();
            info["reservation_placement_v1"]["host_reserve_bytes"] =
                json!(admission.host_reserve_bytes(total_bytes).to_string());
            info["reservation_placement_v1"]["managed_budget_bytes"] =
                json!(admission.managed_budget_bytes(total_bytes).to_string());
        }
    }
    // Mission dispatch holding ready work off the host is no mission event (02 §3).
    if let Some(wait) = state
        .missions
        .as_ref()
        .and_then(|missions| missions.host_wait())
    {
        info["mission_wait_v1"] = wait.wire();
    }
    let provider = state
        .gpu_inventory
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    if let Some(provider) = provider {
        let mut bindings = std::collections::HashMap::new();
        if let Ok(capacity) = state.ledger.gpu_availability(|| {
            crate::orchestrator::bound_gpu_inventory(provider.as_ref(), &mut bindings)
        }) {
            info["gpu_placement_v1"] =
                json!({"total": capacity.total, "available": capacity.available});
        }
    }
    if let Some((mount, available)) = state
        .ledger
        .disk_availability_with(|| crate::retention::placement_journal_disk_observation(state))
    {
        info["journal_disk_placement_v1"] =
            json!({"mount": mount, "available_bytes": available.to_string()});
    }
    info
}

fn required_host_str<'a>(params: &'a serde_json::Value, field: &str) -> Result<&'a str, RpcError> {
    params
        .get(field)
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, format!("{field} missing")))
}

fn host_locate_program(params: &serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let name = required_host_str(params, "name")?;
    if !term_integrations::system::is_bare_program_name(name) {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "program name must be a bare file name",
        ));
    }
    encode(&term_integrations::system::locate_program(name))
}

async fn host_query_version(params: &serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let program = required_host_str(params, "program")?;
    let arg = required_host_str(params, "arg")?;
    let version = term_integrations::system::query_version(program, arg)
        .await
        .map_err(|error| error.into_rpc())?;
    encode(&version)
}

async fn host_git_branch(params: &serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let cwd = required_host_str(params, "cwd")?;
    let branch = term_integrations::system::git_branch(cwd)
        .await
        .map_err(|error| error.into_rpc())?;
    encode(&branch)
}

fn host_upload_begin(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let name = required_host_str(params, "name")?;
    let size = params
        .get("size")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "size must be an integer"))?;
    let upload_id = state.uploads.begin(name, size)?;
    Ok(json!({ "upload_id": upload_id }))
}

fn host_upload_chunk(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let upload_id = required_host_str(params, "upload_id")?;
    let seq = params
        .get("seq")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "seq must be an integer"))?;
    let data_b64 = required_host_str(params, "data_b64")?;
    let received = state.uploads.chunk(upload_id, seq, data_b64)?;
    Ok(json!({ "received": received }))
}

fn host_upload_end(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let upload_id = required_host_str(params, "upload_id")?;
    let path = state.uploads.end(upload_id)?;
    Ok(json!({ "path": path }))
}

fn remote_status(state: &Arc<DaemonState>) -> Result<serde_json::Value, RpcError> {
    let config = state.remote.config();
    // Only inspect local interfaces. No probes are sent to peers.
    let interfaces = crate::remote::tailscale_interface_addresses();
    let candidates: std::collections::BTreeSet<_> = interfaces
        .iter()
        .flatten()
        .map(|entry| std::net::SocketAddr::new(entry.ip, crate::remote::DEFAULT_REMOTE_PORT))
        .collect();
    let listener = match state.remote.listener_status() {
        crate::remote::RemoteListenerStatus::Disabled => json!({ "state": "disabled" }),
        crate::remote::RemoteListenerStatus::Open(address) => {
            json!({ "state": "open", "address": address.to_string() })
        }
        crate::remote::RemoteListenerStatus::Stopped => {
            json!({ "state": "stopped", "reason": "remote listener stopped" })
        }
        crate::remote::RemoteListenerStatus::AddressRejected(reason) => {
            json!({ "state": "address_rejected", "reason": reason })
        }
        crate::remote::RemoteListenerStatus::BindFailed(reason) => {
            json!({ "state": "bind_failed", "reason": reason })
        }
    };
    Ok(json!({
        "enabled": config.enabled,
        "listen": config.listen,
        "host_id": state.remote.host_id().to_string(),
        "host_name": config.host_name,
        "listener": listener,
        "listen_candidates": candidates,
        "interface_scan_ok": interfaces.is_ok(),
        "daemon_build": crate::ipc::build_version(),
        "pairing_expires_at_ms": state.remote.pairing_expiry(crate::remote::wall_now_ms()),
        "connected_devices": state.connected_remote_devices(),
    }))
}

/// `remote.input_sources`: 출처별 입력량(이 컴퓨터·페어링 기기). 횟수와 바이트만이다 — 입력한
/// 글은 어디에도 없다. `since_ms`가 없으면 최근 30일.
fn remote_input_sources(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    use term_contracts::remote::{InputOrigin, InputSourceTotal, InputSourcesResult};
    const DAY_MS: u64 = 86_400_000;
    let since_ms = match params.get("since_ms") {
        None | Some(serde_json::Value::Null) => {
            crate::remote::wall_now_ms().saturating_sub(30 * DAY_MS)
        }
        Some(value) => value.as_u64().ok_or_else(|| {
            RpcError::new(
                ErrorCode::InvalidArgument,
                "since_ms must be a non-negative integer (unix ms)",
            )
        })?,
    };
    // The ledger keeps unix ms as a signed integer.
    if since_ms > i64::MAX as u64 {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "since_ms is too far in the future",
        ));
    }
    // The report adds rows up, so the minutes still being counted can be written now.
    crate::ipc::input_ledger::flush(&state.storage);
    let stored = state
        .storage
        .input_source_totals(since_ms)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))?;
    let sources = stored
        .into_iter()
        .map(|row| InputSourceTotal {
            origin: match row.origin {
                term_storage::InputOrigin::Local => InputOrigin::Local,
                term_storage::InputOrigin::Remote => InputOrigin::Remote,
            },
            device_id: row.device_id,
            inputs: row.inputs,
            bytes: row.bytes,
            first_minute_ms: row.first_minute_ms,
            last_minute_ms: row.last_minute_ms,
        })
        .collect();
    encode(&InputSourcesResult { sources })
}

fn remote_enable(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let listen = match params.get("listen") {
        None => None,
        Some(serde_json::Value::String(listen)) => Some(listen.clone()),
        Some(_) => {
            return Err(RpcError::new(
                ErrorCode::InvalidArgument,
                "listen must be a socket address string",
            ));
        }
    };
    state
        .remote
        .set_enabled(true, listen)
        .map_err(|_| RpcError::new(ErrorCode::DaemonUnavailable, "could not save remote config"))?;
    remote_status(state)
}

fn remote_disable(state: &Arc<DaemonState>) -> Result<serde_json::Value, RpcError> {
    state
        .remote
        .set_enabled(false, None)
        .map_err(|_| RpcError::new(ErrorCode::DaemonUnavailable, "could not save remote config"))?;
    state.close_remote_connections();
    state.notify_remote_changed();
    remote_status(state)
}

fn remote_pair_begin(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    if params
        .get("device_name")
        .is_some_and(|value| !value.is_string())
    {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "device_name must be a string",
        ));
    }
    let (code, expires_at_ms, address) = state
        .remote
        .begin_pairing(crate::remote::wall_now_ms())
        .ok_or_else(|| {
        RpcError::new(ErrorCode::DaemonUnavailable, "remote listener is not open")
    })?;
    let config = state.remote.config();
    let host_id = state.remote.host_id().to_string();
    let invite = format!("IYAGI1/{host_id}/{address}/{code}/{expires_at_ms}").to_ascii_uppercase();
    state.notify_remote_changed();
    Ok(json!({
        "code": code,
        "expires_at_ms": expires_at_ms,
        "listen": address.to_string(),
        "invite": invite,
        "host_id": host_id,
        "host_name": config.host_name,
    }))
}

fn remote_pair_cancel(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let expires_at_ms = params
        .get("expires_at_ms")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "expires_at_ms missing"))?;
    let cancelled = state.remote.cancel_pairing(expires_at_ms);
    if cancelled {
        state.notify_remote_changed();
    }
    Ok(json!({ "cancelled": cancelled }))
}

fn remote_revoke(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let device_id = params
        .get("device_id")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "device_id missing"))?;
    let device_id: iroh::EndpointId = device_id.parse().map_err(|_| {
        RpcError::new(
            ErrorCode::InvalidArgument,
            "device_id must be an EndpointId",
        )
    })?;
    let revoked = state.remote.revoke(&device_id).map_err(|_| {
        RpcError::new(
            ErrorCode::DaemonUnavailable,
            "could not save remote devices",
        )
    })?;
    if revoked {
        state.close_remote_device(&device_id);
        state.notify_remote_changed();
    }
    Ok(json!({ "revoked": revoked }))
}

/// `relief.set_policy` — 데몬 전체의 자동 완화 스위치(08 §2).
/// 끄는 것만으로는 이미 양보 중인 세션이 복원되지 않는다: NORMAL 회복
/// 경로나 수동 복원이 되돌린다.
/// `gateway.status` — 관측 게이트웨이의 정책·수신 상태·토큰 장부.
fn gateway_status(state: &Arc<DaemonState>) -> Result<serde_json::Value, RpcError> {
    serde_json::to_value(state.gateway.status())
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

/// `gateway.set_policy` — 관측 라우팅 on/off(`enabled`)와 킬 스위치
/// (`blocked`). 지정한 것만 바뀐다. 결과는 적용된 정책 전체.
fn gateway_set_policy(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: term_contracts::gateway::GatewayPolicyParams =
        serde_json::from_value(params.clone())
            .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    let policy = state
        .gateway
        .set_policy(params.enabled, params.blocked, params.pool_strategy);
    serde_json::to_value(policy)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

fn relief_set_policy(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: ReliefPolicyParams = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    let policy = term_contracts::snapshot::ReliefPolicy {
        auto_yield: params.auto_yield,
    };
    let changed = state
        .relief
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .set_policy(policy);
    if changed {
        state.bump_revision();
    }
    serde_json::to_value(policy)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

/// `workload.suspend` / `workload.resume` — 자원 가드의 수동 조작(08 §5).
/// 블로킹: 이 자리에서 OS에 걸고 결과까지 기록한 뒤 답한다. 수동 정지는
/// 자동 재개 대상이 아니다.
fn workload_guard(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
    suspend: bool,
) -> Result<serde_json::Value, RpcError> {
    let params: WorkloadSuspendParams = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    let live = state
        .workload_entry(&params.workload_id)
        .is_some_and(|entry| {
            !entry
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .state
                .is_terminal()
        });
    if !live {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "workload already finished",
        ));
    }
    // 정지 경로가 없는 플랫폼(Windows)에서 상태만 SUSPENDED로 바꾸면 입력·
    // 리사이즈가 모두 거부된 채 프로세스는 계속 돈다 — 거부한다.
    if !state.suspend_resume_supported {
        return Err(RpcError::new(
            ErrorCode::CapabilityUnavailable,
            "suspend/resume is not available on this platform",
        ));
    }
    let now = state.now_ms();
    let ops = {
        let mut guard = state.guard.lock().unwrap_or_else(|p| p.into_inner());
        guard.manual(&params.workload_id, suspend)
    };
    let mut failure = None;
    for op in ops {
        let outcome = crate::guard::apply(state, &op);
        if let Err(error) = &outcome {
            failure = Some(error.to_string());
        }
        let mut guard = state.guard.lock().unwrap_or_else(|p| p.into_inner());
        guard.record(&op, &outcome, now);
    }
    state.workload_state_changed(&params.workload_id);
    // 상태는 OS 조작이 성공했을 때만 바뀐다 — 실패는 그대로 알린다.
    if let Some(message) = failure {
        return Err(RpcError::new(ErrorCode::InvalidState, message));
    }
    let (guard, _) = state.guard_view(&params.workload_id);
    let result = WorkloadGuardResult { guard };
    serde_json::to_value(&result)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

/// `guard.set_policy` — 데몬 전체의 자원 가드 정책(08 §5).
fn guard_set_policy(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: GuardPolicyParams = serde_json::from_value(params.clone())
        .map_err(|e| RpcError::new(ErrorCode::InvalidArgument, e.to_string()))?;
    let policy = params.policy;
    crate::config::validate_guard_policy(&policy)
        .map_err(|message| RpcError::new(ErrorCode::InvalidArgument, message))?;
    let changed = state
        .guard
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .set_policy(policy.clone());
    if changed {
        state.bump_revision();
    }
    serde_json::to_value(policy)
        .map_err(|e| RpcError::new(ErrorCode::DaemonUnavailable, e.to_string()))
}

fn session_take_control(
    state: &Arc<DaemonState>,
    conn: &ConnectionId,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let session_id: SessionId = parse_id(params, "session_id")?;
    let view_id: ViewId = parse_id(params, "view_id")?;
    let expected_owner: Option<ViewId> = match params.get("expected_owner") {
        None | Some(serde_json::Value::Null) => None,
        Some(v) => {
            let text = v.as_str().ok_or_else(|| {
                RpcError::new(
                    ErrorCode::InvalidArgument,
                    "expected_owner must be a view id or null",
                )
            })?;
            Some(ViewId::parse_text(text)?)
        }
    };
    let session = state
        .session(&session_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "session not found"))?;

    let new_epoch = uuid::Uuid::new_v4().to_string();
    let (old_owner, new_owner_label) = {
        let mut flow = session.flow.lock().unwrap_or_else(|p| p.into_inner());
        let mut views = session.views.lock().unwrap_or_else(|p| p.into_inner());
        let mut owner = session.owner_view.lock().unwrap_or_else(|p| p.into_inner());
        let old_owner = owner.clone();
        if old_owner != expected_owner {
            return Err(RpcError::new(
                ErrorCode::InvalidState,
                "expected_owner does not match the current owner",
            ));
        }
        if old_owner.as_ref() == Some(&view_id) {
            return Err(RpcError::new(
                ErrorCode::InvalidArgument,
                "view already owns the session",
            ));
        }
        let view = views
            .get(&view_id)
            .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "view not attached"))?;
        if &view.conn != conn {
            return Err(RpcError::new(
                ErrorCode::InvalidArgument,
                "view not attached by this connection",
            ));
        }
        let label = view.client_label.clone();
        if let Some(old) = &old_owner {
            if let Some(view) = views.get_mut(old) {
                view.access = AttachAccess::Reader;
            }
        }
        if let Some(view) = views.get_mut(&view_id) {
            view.access = AttachAccess::Writer;
            view.epoch = new_epoch.clone();
        }
        *session.epoch.lock().unwrap_or_else(|p| p.into_inner()) = new_epoch.clone();
        *owner = Some(view_id.clone());
        flow.attach_view(view_id.clone(), new_epoch.clone());
        (old_owner, label)
    };
    session.wake();
    state.bump_revision();
    state.broadcast_control(
        term_contracts::rpc::RpcEventKind::SessionOwnerChanged,
        owner_changed_payload(
            &session_id,
            old_owner.as_ref(),
            Some(&view_id),
            &new_epoch,
            new_owner_label.as_deref(),
        ),
    );
    Ok(json!({ "epoch": new_epoch, "owner": view_id }))
}

fn retention_set_limit(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let session_id: SessionId = parse_id(params, "session_id")?;
    let max_bytes = params
        .get("max_bytes")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "max_bytes missing"))?;
    if max_bytes == 0 || max_bytes > i64::MAX as u64 {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            "max_bytes out of range",
        ));
    }
    let session = state
        .session(&session_id)
        .ok_or_else(|| RpcError::new(ErrorCode::InvalidArgument, "session not found"))?;

    // Disk-space check: free bytes on the journal's volume must cover the
    // new cap (02-runner §5: 상한 증가는 여유 디스크 확인 후 명시적으로).
    {
        let host = state
            .host
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .0
            .clone();
        let free: Option<u64> = host.and_then(|h| {
            h.disks
                .iter()
                .filter(|d| !d.mount.is_empty())
                .filter_map(|d| {
                    d.free_bytes
                        .value
                        .as_ref()
                        .map(|v| (v.get(), d.mount.clone()))
                })
                .filter(|(_, mount)| session.journal_path.starts_with(mount))
                .map(|(free, _)| free)
                .max()
                .or_else(|| {
                    h.disks
                        .iter()
                        .filter_map(|d| d.free_bytes.value.as_ref().map(|v| v.get()))
                        .max()
                })
        });
        if let Some(free) = free {
            if free < max_bytes {
                return Err(RpcError::new(
                    ErrorCode::DiskFull,
                    "insufficient disk space for the requested journal limit",
                ));
            }
        }
    }

    // 상한은 살아 있는 writer에 걸려야 한다. cap에 걸려 멈춘 actor는
    // 세션은 살아 있어도 reader 정지가 고정(sticky)이라 출력 수집을 되살릴
    // 수 없다 — 성공을 가장하지 않고 INVALID_STATE로 답한다(상한은 cap에
    // 닿기 전에 올려야 한다).
    let journal_error = state
        .workload_entry(&session.workload_id)
        .and_then(|entry| {
            entry
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .actor
                .clone()
        })
        .and_then(|actor| actor.status().journal_error);
    if journal_error.is_some() || session.actor_finalized.load(Ordering::Acquire) {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "session journal is already stopped; raise the limit before the cap is reached",
        ));
    }
    let inner = session
        .journal_inner
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    let Some(inner) = inner else {
        return Err(RpcError::new(
            ErrorCode::InvalidState,
            "session has no live journal writer",
        ));
    };
    inner
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .set_session_limit(max_bytes);
    session.journal_limit.store(max_bytes, Ordering::Release);
    Ok(json!({ "session_id": session_id, "max_bytes": max_bytes }))
}

fn daemon_shutdown(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let stop_workloads = params
        .get("stop_workloads")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if stop_workloads {
        state
            .stop_workloads_on_shutdown
            .store(true, Ordering::Release);
    }
    let _ = state.shutdown.send(true);
    Ok(json!({ "shutting_down": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn summary_cancel_stops_the_deferred_request_before_session_lookup() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::Daemon::start(dir.path().into(), tokio::runtime::Handle::current())
            .unwrap()
            .state;
        let conn = ConnectionId::generate();
        let run = RpcRequest::new(
            "run",
            "summary.run_now",
            serde_json::json!({
                "session_id": term_contracts::ids::SessionId::generate()
            }),
        );
        let cancel = RpcRequest::new(
            "stop",
            "summary.cancel",
            serde_json::json!({"request_id": "run"}),
        );
        let Outcome::Deferred(reply) =
            route(state.clone(), &conn, ConnRole::Control, None, &run, &mut 0).await
        else {
            panic!("summary blocked the cancellation channel");
        };
        let Outcome::Reply(ack) =
            route(state, &conn, ConnRole::Control, None, &cancel, &mut 0).await
        else {
            panic!("missing cancellation acknowledgment");
        };
        assert!(ack.get("error").is_none());
        assert_eq!(reply.await["error"]["message"], "summary_cancelled");
    }

    /// `binding.probe` and `runtime.detect` run a CLI for over a second. Awaited
    /// inline they held every later request on the connection, typed input too.
    #[tokio::test]
    async fn a_cli_probe_is_answered_off_the_request_loop() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::Daemon::start(dir.path().into(), tokio::runtime::Handle::current())
            .unwrap()
            .state;
        let conn = ConnectionId::generate();
        let probe = RpcRequest::new(
            "probe",
            "binding.probe",
            serde_json::json!({"binding_id": term_contracts::ids::SessionId::generate()}),
        );
        let Outcome::Deferred(reply) = route(
            state.clone(),
            &conn,
            ConnRole::Control,
            None,
            &probe,
            &mut 0,
        )
        .await
        else {
            panic!("binding.probe held the connection's request loop");
        };
        let reply = reply.await;
        assert_eq!(reply["id"], "probe");
        assert!(reply.get("error").is_some(), "no such binding: {reply}");
        // Every other mission RPC is answered off the loop too, in wire order among
        // themselves (`mission_lane`).
        let list = RpcRequest::new("list", "mission.list", serde_json::json!({}));
        let Outcome::Deferred(reply) =
            route(state, &conn, ConnRole::Control, None, &list, &mut 0).await
        else {
            panic!("mission.list held the connection's request loop");
        };
        assert_eq!(reply.await["id"], "list");
    }

    /// 셸 pid가 재사용되면(같은 pid, 다른 시작 토큰) 그 프로세스의 hook 보고를
    /// 이 셸의 것으로 보지 않는다. 신원이 없는 셸은 pid만 본다.
    #[test]
    fn a_recycled_shell_pid_does_not_claim_a_hook_report() {
        let pid = std::process::id();
        let live = term_platform::identity::process_identity(pid).expect("own identity");
        let mut recycled = live.clone();
        recycled.start_token.push('0');
        assert!(shell_pid_is_current(Some(live), pid));
        assert!(!shell_pid_is_current(Some(recycled), pid));
        assert!(shell_pid_is_current(None, pid));
    }

    #[test]
    fn host_gpu_capacity_and_reservation_require_valid_unique_bindings() {
        use term_contracts::metrics::PressureLevel;
        use term_core::admission::{AdmissionHost, AdmissionRequest};
        use term_core::reservation::GpuReservationError;

        struct MockGpu {
            devices: Vec<String>,
            binding: Option<&'static str>,
        }
        impl crate::state::GpuInventory for MockGpu {
            fn devices(&self) -> Option<Vec<String>> {
                Some(self.devices.clone())
            }
            fn cuda_visible_device(&self, _: &str) -> Option<String> {
                self.binding.map(str::to_owned)
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let host = AdmissionHost {
            total_bytes: 16 << 30,
            available_bytes: Some(12 << 30),
            sample_age_ms: 0,
            reconciliation_required: false,
            pressure: PressureLevel::Normal,
        };
        let request = AdmissionRequest {
            reservation_bytes: 1 << 20,
            cpu_slots: 1,
        };
        for (devices, binding) in [
            (vec!["gpu-0".into()], None),
            (vec!["gpu-0".into()], Some("")),
            (vec!["gpu-0".into()], Some("0\0")),
            (vec!["gpu-0".into()], Some("0,1")),
            (vec!["gpu-0".into()], Some("-1")),
            (vec!["gpu-0".into()], Some("0 1")),
            (vec!["gpu-0".into(), "gpu-1".into()], Some("0")),
        ] {
            let provider = Arc::new(MockGpu { devices, binding });
            *state.gpu_inventory.lock().unwrap() = Some(provider.clone());
            assert!(host_info(&state).get("gpu_placement_v1").is_none());
            let result = state.ledger.try_admit_and_reserve_gpu(
                &host,
                WorkloadId::generate(),
                request,
                || {
                    crate::orchestrator::bound_gpu_inventory(
                        provider.as_ref(),
                        &mut std::collections::HashMap::new(),
                    )
                },
            );
            assert_eq!(result, Err(GpuReservationError::InventoryUnavailable));
            assert_eq!(state.ledger.active_count(), 0);
        }
        let empty = Arc::new(MockGpu {
            devices: vec![],
            binding: None,
        });
        *state.gpu_inventory.lock().unwrap() = Some(empty.clone());
        assert_eq!(
            host_info(&state)["gpu_placement_v1"],
            json!({"total": 0, "available": 0})
        );
        let result =
            state
                .ledger
                .try_admit_and_reserve_gpu(&host, WorkloadId::generate(), request, || {
                    crate::orchestrator::bound_gpu_inventory(
                        empty.as_ref(),
                        &mut std::collections::HashMap::new(),
                    )
                });
        assert_eq!(result, Err(GpuReservationError::InsufficientDevices));
        let provider = Arc::new(MockGpu {
            devices: vec!["gpu-0".into()],
            binding: Some("0"),
        });
        *state.gpu_inventory.lock().unwrap() = Some(provider.clone());
        assert_eq!(
            host_info(&state)["gpu_placement_v1"],
            json!({"total": 1, "available": 1})
        );
        let id = WorkloadId::generate();
        state
            .ledger
            .try_admit_and_reserve_gpu(&host, id.clone(), request, || {
                crate::orchestrator::bound_gpu_inventory(
                    provider.as_ref(),
                    &mut std::collections::HashMap::new(),
                )
            })
            .unwrap();
        assert_eq!(host_info(&state)["gpu_placement_v1"]["available"], 0);
        assert!(state.ledger.release(&id));
        assert_eq!(host_info(&state)["gpu_placement_v1"]["available"], 1);
    }

    #[test]
    fn host_info_names_why_mission_dispatch_holds_work_off_the_host() {
        use crate::mission::engine::{HostWait, WaitReason};
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        // Release builds gate the mission service off.
        let Some(missions) = state.missions.clone() else {
            return;
        };
        assert!(host_info(&state).get("mission_wait_v1").is_none());
        *missions.host_wait.lock().unwrap() = Some(HostWait {
            reason: WaitReason::Exec(term_contracts::snapshot::QueueReason::WaitMemoryHeadroom),
            active: 0,
            need_bytes: 2 << 30,
        });
        // The mission team list reads exactly this (src/features/missions/hostWait.ts).
        let expected =
            json!({"reason": "WAIT_MEMORY_HEADROOM", "active": 0, "need_bytes": "2147483648"});
        assert_eq!(host_info(&state)["mission_wait_v1"], expected);

        use term_contracts::mission::types::Id;
        let (mission, task) = (Id::generate(), Id::generate());
        *missions.host_queue.lock().unwrap() = vec![
            (Id::generate(), Id::generate()),
            (mission.clone(), task.clone()),
        ];
        let query = json!({"mission_id": mission, "task_id": task});
        let other = json!({"mission_id": Id::generate(), "task_id": task});
        assert!(host_info_for(&state, None)
            .get("mission_queue_v1")
            .is_none());
        assert!(host_info_for(&state, Some(&other))
            .get("mission_queue_v1")
            .is_none());
        assert_eq!(
            host_info_for(&state, Some(&query))["mission_queue_v1"],
            json!({"position": 2, "total": 2})
        );
    }

    #[test]
    fn host_info_reports_reservations_even_without_a_live_workload() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        *state.gpu_inventory.lock().unwrap() = None;
        let id = WorkloadId::generate();
        state.ledger.reserve(id.clone(), 7 << 30, 3).unwrap();
        // Half of the daemon's own CPU count, as admission enforces it.
        let capacity = (state.logical_cpus / 2).max(1);
        let total_bytes = state
            .host
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .0
            .as_ref()
            .and_then(|sample| sample.total_bytes())
            .unwrap();
        let host_reserve = state.ledger.config().host_reserve_bytes(total_bytes);
        let managed_budget = state.ledger.config().managed_budget_bytes(total_bytes);
        assert_eq!(
            host_info(&state)["reservation_placement_v1"],
            json!({
                "reservation_bytes": (7u64 << 30).to_string(), "cpu_slots": 3,
                "active": 1, "concurrency": state.config.managed_concurrency(),
                "cpu_slot_capacity": capacity,
                "host_reserve_bytes": host_reserve.to_string(),
                "managed_budget_bytes": managed_budget.to_string(),
            })
        );
        assert!(state.ledger.release(&id));
        assert_eq!(
            host_info(&state)["reservation_placement_v1"],
            json!({
                "reservation_bytes": "0", "cpu_slots": 0,
                "active": 0, "concurrency": state.config.managed_concurrency(),
                "cpu_slot_capacity": capacity,
                "host_reserve_bytes": host_reserve.to_string(),
                "managed_budget_bytes": managed_budget.to_string(),
            })
        );
    }

    #[test]
    fn host_info_disk_capacity_tracks_reserved_and_released_bytes() {
        use term_contracts::ids::U64String;
        use term_contracts::metrics::{DiskSample, Metric, PressureLevel};
        use term_core::admission::{AdmissionHost, AdmissionRequest};
        use term_core::reservation::DiskObservation;

        let dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        *state.gpu_inventory.lock().unwrap() = None;
        let mount = state.paths.journals_dir().to_string_lossy().into_owned();
        let mut sample = state.host.lock().unwrap().0.clone().unwrap();
        sample.disk_sample_age_ms = Some(0);
        sample.disks = vec![DiskSample {
            mount: mount.clone(),
            capacity_bytes: Metric::measured("test", U64String::new(20 << 30).unwrap()),
            free_bytes: Metric::measured("test", U64String::new(10 << 30).unwrap()),
        }];
        *state.host.lock().unwrap() = (Some(sample), state.now_ms());
        let host = AdmissionHost {
            total_bytes: 16 << 30,
            available_bytes: Some(12 << 30),
            sample_age_ms: 0,
            reconciliation_required: false,
            pressure: PressureLevel::Normal,
        };
        let id = WorkloadId::generate();
        state
            .ledger
            .try_admit_and_reserve_disk(
                &host,
                id.clone(),
                AdmissionRequest {
                    reservation_bytes: 1 << 20,
                    cpu_slots: 1,
                },
                2 << 30,
                || {
                    Some(DiskObservation {
                        mount: mount.clone(),
                        free_bytes: 10 << 30,
                        floor_bytes: 2 << 30,
                    })
                },
                None::<fn() -> Option<Vec<String>>>,
            )
            .unwrap();
        assert_eq!(
            host_info(&state)["journal_disk_placement_v1"]["available_bytes"],
            (6u64 << 30).to_string()
        );
        assert!(state.ledger.release(&id));
        assert_eq!(
            host_info(&state)["journal_disk_placement_v1"]["available_bytes"],
            (8u64 << 30).to_string()
        );
    }

    #[test]
    fn attach_rejects_retired_entry_replaced_under_same_session_id() {
        let state_dir = tempfile::tempdir().unwrap();
        let old_dir = tempfile::tempdir().unwrap();
        let new_dir = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let state = crate::Daemon::start(state_dir.path().into(), runtime.handle().clone())
            .unwrap()
            .state;
        let id = SessionId::generate();
        let (old, _old_journal, _) =
            crate::sessions::journal_release_tests::session_entry(old_dir.path(), &id);
        let (replacement, _new_journal, _) =
            crate::sessions::journal_release_tests::session_entry(new_dir.path(), &id);
        let view_id = ViewId::generate();
        let attach = |session: &SessionEntry, epoch: &str| {
            session
                .flow
                .lock()
                .unwrap()
                .attach_view(view_id.clone(), epoch);
            session.views.lock().unwrap().insert(
                view_id.clone(),
                ViewEntry {
                    view_id: view_id.clone(),
                    access: AttachAccess::Writer,
                    client_label: None,
                    conn: ConnectionId::generate(),
                    epoch: epoch.into(),
                    next_seq: 1,
                    input_in_flight: false,
                },
            );
            *session.owner_view.lock().unwrap() = Some(view_id.clone());
        };

        state
            .sessions
            .lock()
            .unwrap()
            .insert(id.clone(), Arc::clone(&old));
        // Attach already holds the old Arc, but retirement wins before it
        // inserts its view. Recovery then registers a fresh entry at the same ID.
        old.actor_finalized.store(true, Ordering::Release);
        assert!(Arc::ptr_eq(
            &state.sessions.lock().unwrap().remove(&id).unwrap(),
            &old
        ));
        attach(&old, "old");
        attach(&replacement, "new");
        state
            .sessions
            .lock()
            .unwrap()
            .insert(id.clone(), Arc::clone(&replacement));
        assert_eq!(
            validate_attached_session(&state, &old, &view_id, "old")
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument
        );
        assert!(!old.views.lock().unwrap().contains_key(&view_id));
        assert_eq!(*old.owner_view.lock().unwrap(), None);
        assert!(old.flow.lock().unwrap().view_epoch(&view_id).is_none());
        assert_eq!(
            replacement
                .views
                .lock()
                .unwrap()
                .get(&view_id)
                .map(|view| view.epoch.as_str().to_owned()),
            Some("new".to_owned())
        );
        assert_eq!(
            *replacement.owner_view.lock().unwrap(),
            Some(view_id.clone())
        );
        assert_eq!(
            replacement
                .flow
                .lock()
                .unwrap()
                .view_epoch(&view_id)
                .as_deref(),
            Some("new")
        );
        assert!(validate_attached_session(&state, &replacement, &view_id, "new").is_ok());

        // Another in-flight attach of the old object must not lose its newer epoch.
        attach(&old, "old-newer");
        assert!(validate_attached_session(&state, &old, &view_id, "old").is_err());
        assert_eq!(
            old.views
                .lock()
                .unwrap()
                .get(&view_id)
                .map(|view| view.epoch.as_str().to_owned()),
            Some("old-newer".to_owned())
        );
        assert_eq!(
            old.flow.lock().unwrap().view_epoch(&view_id).as_deref(),
            Some("old-newer")
        );
    }

    #[test]
    fn reviewed_draft_owner_check_follows_take_control_detach_and_reattach() {
        let dir = tempfile::tempdir().unwrap();
        let (session, _journal, _) = crate::sessions::journal_release_tests::session_entry(
            dir.path(),
            &SessionId::generate(),
        );
        let (view, other) = (ViewId::generate(), ViewId::generate());
        let attach = |id: &ViewId, epoch: &str| {
            session.views.lock().unwrap().insert(
                id.clone(),
                ViewEntry {
                    view_id: id.clone(),
                    access: AttachAccess::Writer,
                    client_label: None,
                    conn: ConnectionId::generate(),
                    epoch: epoch.into(),
                    next_seq: 1,
                    input_in_flight: false,
                },
            );
            *session.owner_view.lock().unwrap() = Some(id.clone());
        };
        attach(&view, "e1");
        assert!(view_owns_input(&session, &view, "e1"));
        attach(&other, "e2");
        assert!(
            !view_owns_input(&session, &view, "e1"),
            "another writer took control"
        );
        attach(&view, "e3");
        assert!(
            !view_owns_input(&session, &view, "e1"),
            "re-attached under a new epoch"
        );
        assert!(view_owns_input(&session, &view, "e3"));
        session.views.lock().unwrap().remove(&view);
        assert!(!view_owns_input(&session, &view, "e3"), "detached");
    }

    #[test]
    fn stale_view_cleanup_keeps_reconnected_and_other_session_flows() {
        let dir = tempfile::tempdir().unwrap();
        let (old_session, _old_journal, _) = crate::sessions::journal_release_tests::session_entry(
            dir.path(),
            &SessionId::generate(),
        );
        let (other_session, _other_journal, _) =
            crate::sessions::journal_release_tests::session_entry(
                dir.path(),
                &SessionId::generate(),
            );
        let old_conn = ConnectionId::generate();
        let new_conn = ConnectionId::generate();
        let id = ViewId::generate();
        let attach = |session: &SessionEntry, conn: &ConnectionId, epoch: &str| {
            let mut flow = session.flow.lock().unwrap();
            let mut views = session.views.lock().unwrap();
            let mut owner = session.owner_view.lock().unwrap();
            views.insert(
                id.clone(),
                ViewEntry {
                    view_id: id.clone(),
                    access: AttachAccess::Writer,
                    client_label: None,
                    conn: conn.clone(),
                    epoch: epoch.to_owned(),
                    next_seq: 1,
                    input_in_flight: false,
                },
            );
            *owner = Some(id.clone());
            flow.attach_view(id.clone(), epoch);
        };
        attach(&old_session, &old_conn, "old");
        let stale_snapshot = DaemonState::views_for_conn(&old_session, &old_conn);
        attach(&other_session, &new_conn, "other-session");
        attach(&old_session, &new_conn, "reconnected");

        assert_eq!(
            detach_collected_views(&old_session, &old_conn, &stale_snapshot),
            0
        );
        for (session, expected) in [
            (&old_session, "reconnected"),
            (&other_session, "other-session"),
        ] {
            assert_eq!(
                session
                    .views
                    .lock()
                    .unwrap()
                    .get(&id)
                    .map(|v| v.conn.clone()),
                Some(new_conn.clone())
            );
            assert_eq!(*session.owner_view.lock().unwrap(), Some(id.clone()));
            assert_eq!(
                session.flow.lock().unwrap().view_epoch(&id).as_deref(),
                Some(expected)
            );
            assert!(session.flow.lock().unwrap().can_send(&id));
        }
        // An explicit detach of the new connection must remove only its session's view.
        assert_eq!(
            detach_collected_views(&old_session, &new_conn, std::slice::from_ref(&id)),
            1
        );
        assert!(old_session.views.lock().unwrap().is_empty());
        assert_eq!(old_session.flow.lock().unwrap().view_epoch(&id), None);
        assert_eq!(
            other_session
                .flow
                .lock()
                .unwrap()
                .view_epoch(&id)
                .as_deref(),
            Some("other-session")
        );
        assert_eq!(*other_session.owner_view.lock().unwrap(), Some(id));
    }

    #[test]
    fn disconnect_cleanup_preserves_a_view_reattached_by_another_connection() {
        let dir = tempfile::tempdir().unwrap();
        let session_id = SessionId::generate();
        let (session, _journal, _) =
            crate::sessions::journal_release_tests::session_entry(dir.path(), &session_id);
        let old_conn = ConnectionId::generate();
        let new_conn = ConnectionId::generate();
        let reattached = ViewId::generate();
        let abandoned = ViewId::generate();
        let view = |id: &ViewId, conn: &ConnectionId, epoch: &str| ViewEntry {
            view_id: id.clone(),
            access: AttachAccess::Writer,
            client_label: None,
            conn: conn.clone(),
            epoch: epoch.to_owned(),
            next_seq: 1,
            input_in_flight: false,
        };
        {
            let mut views = session.views.lock().unwrap();
            views.insert(reattached.clone(), view(&reattached, &old_conn, "old"));
            views.insert(abandoned.clone(), view(&abandoned, &old_conn, "abandoned"));
        }
        let stale_snapshot = DaemonState::views_for_conn(&session, &old_conn);
        assert_eq!(stale_snapshot.len(), 2);
        // The replacement attach wins between the old connection's snapshot and cleanup.
        session
            .views
            .lock()
            .unwrap()
            .insert(reattached.clone(), view(&reattached, &new_conn, "new"));
        *session.owner_view.lock().unwrap() = Some(reattached.clone());
        {
            let mut flow = session.flow.lock().unwrap();
            flow.attach_view(reattached.clone(), "new");
            flow.attach_view(abandoned.clone(), "abandoned");
        }

        assert_eq!(
            detach_collected_views(&session, &old_conn, &stale_snapshot),
            1
        );
        let views = session.views.lock().unwrap();
        assert_eq!(
            views.get(&reattached).map(|view| &view.conn),
            Some(&new_conn)
        );
        assert!(!views.contains_key(&abandoned));
        drop(views);
        assert_eq!(
            *session.owner_view.lock().unwrap(),
            Some(reattached.clone())
        );
        let flow = session.flow.lock().unwrap();
        assert_eq!(flow.view_epoch(&reattached).as_deref(), Some("new"));
        assert_eq!(flow.view_epoch(&abandoned), None);
    }

    #[test]
    fn launch_field_schema_accepts_contract_fields_and_open_string_data() {
        let request = json!({
            "request_id": "b1d2cb04-1b87-4d24-9f07-31f86e827819",
            "profile_id": "gpu profile", "cwd": "/tmp", "program": "/bin/sh",
            "argv": ["--gpu"], "env_overrides": {"GPU_MODE": "gpu"}, "mode": "shell",
            "executor": {"kind": "local"}, "cols": 80, "rows": 24, "priority": 1,
            "policy": {"reservation_bytes": "1", "cpu_slots": 1, "enforcement": "observe",
                "memory_max_bytes": null, "cpu_max_cores": null, "pids_max": null},
            "claude_provider": {"kind": "zai_coding_plan", "main_model": "glmgpu"}
        });
        assert!(!launch_has_unknown_fields(&request));
        assert!(serde_json::from_value::<LaunchRequest>(request.clone()).is_ok());
        let mut remote = request.clone();
        remote["executor"] = json!({"kind": "remote", "host_id": "gpu-host"});
        assert!(!launch_has_unknown_fields(&remote));
        assert!(serde_json::from_value::<LaunchRequest>(remote).is_ok());
        let mut invalid = request;
        invalid["claude_provider"]["resources"] = json!({"accelerators": [1]});
        assert!(launch_has_unknown_fields(&invalid));
    }

    #[test]
    fn client_label_limit_counts_unicode_characters() {
        assert!(validate_client_label(None).is_ok());
        assert!(validate_client_label(Some(&"맥".repeat(64))).is_ok());
        assert!(validate_client_label(Some(&"맥".repeat(65))).is_err());
    }

    #[test]
    fn owner_changed_label_is_present_only_when_attached() {
        let session = SessionId::generate();
        let old_owner = ViewId::generate();
        let new_owner = ViewId::generate();
        let with_label = owner_changed_payload(
            &session,
            Some(&old_owner),
            Some(&new_owner),
            "epoch",
            Some("phone"),
        );
        assert_eq!(with_label["new_owner_label"], "phone");
        let without_label =
            owner_changed_payload(&session, Some(&old_owner), Some(&new_owner), "epoch", None);
        assert!(without_label.get("new_owner_label").is_none());
    }

    #[test]
    fn hook_reports_from_another_process_tree_are_foreign() {
        use term_contracts::agent_session::{AgentSessionEvent, AgentSessionReport};
        let report = |agent: &str, ancestors: &[u32]| AgentSessionReport {
            agent: agent.into(),
            session_id: "s".into(),
            event: AgentSessionEvent::Stop,
            cwd: None,
            transcript_path: None,
            pty_session_id: None,
            workload_id: None,
            ancestor_pids: ancestors.to_vec(),
            source: "test".into(),
        };
        let alive = |_: u32| true;
        let dead = |_: u32| false;
        // 견줄 것이 없으면 받아들인다(감지 전·pid 모름·조상 사슬 없음).
        assert!(!foreign_report(None, &report("codex", &[10, 20]), alive));
        assert!(!foreign_report(
            Some(("claude", 0)),
            &report("codex", &[10]),
            alive
        ));
        assert!(!foreign_report(
            Some(("claude", 20)),
            &report("claude", &[]),
            alive
        ));
        // pane 에이전트가 낸 보고(hook은 CLI의 자손이다).
        assert!(!foreign_report(
            Some(("claude", 20)),
            &report("claude", &[10, 20, 30]),
            alive
        ));
        // Claude가 띄운 codex exec의 보고 — 차례 끝은 Claude의 것이 아니다.
        assert!(foreign_report(
            Some(("claude", 20)),
            &report("codex", &[5, 10, 20, 30]),
            alive
        ));
        // 다른 프로세스 나무(이 pane에서 띄운 tmux 서버 안의 에이전트).
        assert!(foreign_report(
            Some(("claude", 20)),
            &report("claude", &[7, 8, 1]),
            alive
        ));
        // pane 에이전트가 끝나고 새로 띄운 CLI — 감시가 아직 못 봤다.
        assert!(!foreign_report(
            Some(("claude", 20)),
            &report("opencode", &[7, 8]),
            dead
        ));
    }

    /// 모든 문자열 필드를 계약 상한까지 채운 기록 한 건(최악의 크기).
    fn fat_agent_session_record(index: usize) -> term_contracts::agent_session::AgentSessionRecord {
        use term_contracts::agent_session::{limits, AgentSessionRecord, AgentSessionSource};
        AgentSessionRecord {
            id: uuid::Uuid::new_v4().to_string(),
            workload_id: WorkloadId::generate(),
            pty_session_id: Some(SessionId::generate()),
            agent: "x".repeat(limits::AGENT_MAX),
            agent_session_id: format!("{index:0>width$}", width = limits::SESSION_ID_MAX),
            cwd: format!("/{}", "c".repeat(limits::PATH_MAX - 1)),
            title: Some("t".repeat(limits::TITLE_MAX)),
            program: Some(format!("/{}", "p".repeat(limits::PATH_MAX - 1))),
            source: AgentSessionSource::Registry,
            first_seen_at: "2026-09-13T00:00:00.000Z".into(),
            last_seen_at: "2026-09-13T00:00:01.000Z".into(),
            ended_at: Some("2026-09-13T00:00:02.000Z".into()),
            end_reason: Some("workload_exited".into()),
            active: false,
        }
    }

    /// 제일 큰 기록 500건이라도 응답은 컨트롤 프레임(64 KiB) 안에 든다 —
    /// 프레임을 넘기면 `ipc`가 인코딩 실패로 연결을 닫는다.
    #[test]
    fn agent_session_list_is_bounded_by_bytes_not_by_count() {
        let mut records: Vec<_> = (0..500).map(fat_agent_session_record).collect();
        let bytes = bound_agent_session_list(&mut records);
        assert!(
            bytes <= AGENT_SESSION_LIST_BUDGET_BYTES,
            "{bytes} bytes exceeds the budget"
        );
        assert!(
            bytes + 4 <= term_contracts::rpc::MAX_FRAME_BYTES,
            "{bytes} bytes + length prefix must fit one frame"
        );
        assert!(!records.is_empty(), "at least one record must survive");
        assert!(records.len() < 500, "fat records must have been trimmed");
        // 돌려준 길이는 실제 인코딩 길이와 정확히 같아야 한다.
        assert_eq!(bytes, serde_json::to_vec(&records).unwrap().len());
        // 남은 것은 앞쪽(가장 최근) 기록이다.
        assert_eq!(
            records[0].agent_session_id,
            format!(
                "{:0>width$}",
                0,
                width = term_contracts::agent_session::limits::SESSION_ID_MAX
            )
        );

        // 예산 안에 드는 목록은 한 건도 깎지 않는다.
        let mut small = vec![fat_agent_session_record(1)];
        let bytes = bound_agent_session_list(&mut small);
        assert_eq!(small.len(), 1);
        assert!(bytes <= AGENT_SESSION_LIST_BUDGET_BYTES);

        let mut empty: Vec<term_contracts::agent_session::AgentSessionRecord> = Vec::new();
        assert_eq!(bound_agent_session_list(&mut empty), 2);
    }

    #[test]
    fn routing_table_covers_the_full_spec_method_set() {
        let all = [
            methods::HELLO,
            methods::SYSTEM_SNAPSHOT,
            methods::WORKLOAD_LAUNCH,
            methods::WORKLOAD_CANCEL,
            methods::WORKLOAD_REPRIORITIZE,
            methods::WORKLOAD_UPDATE_POLICY,
            methods::WORKLOAD_PROCESSES,
            methods::SESSION_ATTACH,
            methods::SESSION_DETACH,
            methods::SESSION_INPUT,
            methods::SESSION_RESIZE,
            methods::SESSION_ACK,
            methods::SESSION_TAKE_CONTROL,
            methods::SESSION_FOCUS,
            methods::SESSION_RELIEF,
            methods::RELIEF_SET_POLICY,
            methods::RETENTION_SET_LIMIT,
            methods::AGENT_SESSION_REPORT,
            methods::AGENT_SESSION_LIST,
            methods::AGENT_SESSION_FORGET,
            methods::SCHEDULE_CREATE,
            methods::SCHEDULE_LIST,
            methods::SCHEDULE_CANCEL,
            methods::AUTOMATION_CREATE,
            methods::AUTOMATION_CREATE_PROTECTED,
            methods::AUTOMATION_LIST,
            methods::AUTOMATION_HISTORY,
            methods::AUTOMATION_VERSIONS,
            methods::AUTOMATION_HEALTH,
            methods::TERMINAL_PALETTE,
            methods::TERMINAL_LINK,
            methods::TERMINAL_PROJECT,
            methods::AUTOMATION_FIELDS,
            methods::AUTOMATION_CONTEXT,
            methods::AUTOMATION_COMMIT,
            methods::AUTOMATION_PROVIDERS,
            methods::AUTOMATION_DIAGNOSTICS,
            methods::AUTOMATION_QUALITY,
            methods::AUTOMATION_HISTORY_QUERY,
            methods::AUTOMATION_HISTORY_MANAGE,
            methods::AUTOMATION_UPDATE,
            methods::AUTOMATION_UPDATE_PROTECTED,
            methods::AUTOMATION_DELETE,
            methods::AUTOMATION_AI_GET,
            methods::AUTOMATION_AI_SET,
            methods::AUTOMATION_AI_CLEAR,
            methods::AUTOMATION_AI_OUTLINE,
            methods::AUTOMATION_AI_OUTLINE_CANCEL,
            methods::AUTOMATION_AI_TEST,
            methods::AUTOMATION_AI_MODELS,
            methods::DAEMON_SHUTDOWN,
        ];
        assert_eq!(all.len(), 51, "every spec method is routed");
    }
}

#[cfg(test)]
mod search_tests {
    use crate::search_scan::context_line;

    #[test]
    fn context_line_extracts_the_matching_line() {
        let text = "first line\nDo you want to proceed? (y/n)\nlast line";
        let at = text.find("proceed").unwrap();
        assert_eq!(context_line(text, at, 7), "Do you want to proceed? (y/n)");
    }

    #[test]
    fn context_line_never_panics_on_non_boundary_indices() {
        // 대소문자 접기로 인해 원문과 길이가 달라지는 예: 'İ'(U+0130).
        let folded = "İstem".to_lowercase();
        assert_ne!(folded.len(), "İstem".len());
        let text = "İstem kontrolü";
        // folded 인덱스를 원문에 그대로 적용해도 경계 방어로 근사한다.
        let _ = context_line(text, 2, 3);
        let _ = context_line(text, 0, text.len() + 10);
        let _ = context_line("짧", 5, 9);
    }

    #[test]
    fn context_line_bounds_long_lines_with_marker() {
        let long = format!("x{}y", "a".repeat(600));
        let at = long.find('y').unwrap();
        let line = context_line(&long, at, 1);
        assert!(line.starts_with('…'));
        assert!(line.len() <= term_contracts::session::search_limits::LINE_CONTEXT + 4);
    }
}

/// Mission RPC arm: feature gate, blocking execution, `mission.changed`
/// broadcast after commit, and verbatim MissionRpcError responses.
async fn dispatch_mission(
    state: Arc<DaemonState>,
    conn: ConnectionId,
    request: &RpcRequest,
) -> Outcome {
    use term_contracts::mission::error::{MissionErrorCode, MissionRpcError};

    let unsupported = |message: &str| {
        let error = MissionRpcError::new(MissionErrorCode::CapabilityUnsupported, message);
        let response = serde_json::json!({
            "v": term_contracts::rpc::PROTOCOL_VERSION,
            "id": request.id,
            "error": error,
        });
        Outcome::Reply(response)
    };
    let Some(service) = state.missions.clone() else {
        return unsupported("mission orchestration is disabled on this daemon");
    };
    let params = request.params.clone();
    let method = request.method.clone();
    let id = request.id.clone();
    // These RPCs can start provider CLIs even without a mission Run.
    let starts_cli = {
        use term_contracts::mission::rpc::methods;
        matches!(
            method.as_str(),
            methods::BINDING_PROBE | methods::RUNTIME_DETECT
        )
    };
    // `workspace.usage` only reads, and walks sizes and asks Git for up to 3 s: it is answered
    // off the loop as well (`tests/workspace_usage_off_loop.rs`).
    let off_loop = starts_cli || method == term_contracts::mission::rpc::methods::WORKSPACE_USAGE;
    // Every other mission RPC is answered off the loop as well, in wire order among themselves:
    // its place is taken here, while dispatching (`tests/workspace_usage_off_loop.rs`).
    let turn = (!off_loop).then(|| mission_lane::enter(&conn));
    let refused = serde_json::json!({
        "v": term_contracts::rpc::PROTOCOL_VERSION,
        "id": request.id,
        "error": MissionRpcError::new(
            MissionErrorCode::Internal,
            "this connection's mission requests were interrupted before this one finished",
        ),
    });
    let admission = state.clone();
    let work = move || {
        // Control, cancellation and recovery must remain available at capacity.
        let _lease = if starts_cli {
            Some(admission.model_lease().map_err(|message| {
                MissionRpcError::new(MissionErrorCode::ProviderUnavailable, message)
            })?)
        } else {
            None
        };
        let handle = || service.handle(&conn, &method, &params);
        let handled = match &_lease {
            Some(call) => call.measure_result(handle),
            None => handle(),
        };
        // Off the request loop a connection can close before its request ends, and what the
        // request then caches for it (`mission.snapshot`) would never be released.
        // `remove_connection` forgets the connection first and releases its cache after, so
        // a cache entry that missed that release is caught here.
        let closed = !admission
            .connections
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(&conn);
        if closed {
            service.drop_connection(&conn);
        }
        handled
    };
    let reply = async move {
        // They used to queue on the request loop. Keep one at a time: each asks
        // for an admission lease once, and one asked at capacity is refused.
        static CLI_PROBES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _turn = if starts_cli {
            Some(CLI_PROBES.lock().await)
        } else {
            None
        };
        let handled = tokio::task::spawn_blocking(work)
            .await
            .unwrap_or_else(|join| {
                Err(MissionRpcError::new(
                    MissionErrorCode::Internal,
                    format!("mission handler panicked: {join}"),
                ))
            });
        match handled {
            Ok(handled) => {
                if let Some((mission_id, latest_seq)) = handled.notify {
                    state.broadcast_control(
                        term_contracts::rpc::RpcEventKind::MissionChanged,
                        serde_json::json!({
                            "mission_id": mission_id.to_string(),
                            "latest_seq": latest_seq.to_string(),
                        }),
                    );
                }
                let response = RpcResponse::ok(id, handled.result);
                serde_json::to_value(&response).unwrap_or_default()
            }
            Err(error) => serde_json::json!({
                "v": term_contracts::rpc::PROTOCOL_VERSION,
                "id": id,
                "error": error,
            }),
        }
    };
    let Some(turn) = turn else {
        // Running a CLI takes over a second. Awaited inline it held every later
        // request on this connection, typed input included (see `defer_blocking`).
        return Outcome::Deferred(Box::pin(reply));
    };
    let crowded = turn.crowded;
    let ordered = async move { mission_lane::run(turn, reply).await.unwrap_or(refused) };
    if crowded {
        Outcome::Reply(ordered.await)
    } else {
        Outcome::Deferred(Box::pin(ordered))
    }
}

#[cfg(test)]
mod resize_tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, Arc<SessionEntry>) {
        let dir = tempfile::tempdir().unwrap();
        let (session, _, _) = crate::sessions::journal_release_tests::session_entry(
            dir.path(),
            &SessionId::generate(),
        );
        (dir, session)
    }

    fn request(session: &Arc<SessionEntry>, cols: u16) -> PendingResize {
        PendingResize::begin(
            Arc::clone(session),
            ResizeParams {
                session_id: session.session_id.clone(),
                epoch: session.current_epoch(),
                resize_id: "test-resize".into(),
                cols,
                rows: 24,
            },
        )
        .unwrap()
    }

    #[tokio::test]
    async fn resize_completion_before_or_after_wait_is_never_lost() {
        let (_dir, session) = fixture();
        {
            let pending = request(&session, 100);
            session.record_resize(1, 100, 24, 0);
            assert_eq!(pending.applied_seq().await.unwrap(), 1);
        }
        let pending = request(&session, 120);
        let wait = pending.applied_seq();
        tokio::pin!(wait);
        tokio::select! {
            biased;
            _ = &mut wait => panic!("must wait for the actual journal record"),
            _ = tokio::task::yield_now() => {}
        }
        session.record_resize(2, 120, 24, 0);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), wait)
                .await
                .unwrap()
                .unwrap(),
            2
        );
    }

    #[tokio::test]
    async fn unchanged_size_resolves_existing_record_without_waiting() {
        let (_dir, session) = fixture();
        session.record_resize(1, 80, 24, 0);
        session.last_seq.store(2, Ordering::Release); // later output
        let pending = request(&session, 80);
        assert_eq!(
            tokio::time::timeout(Duration::from_millis(100), pending.applied_seq())
                .await
                .unwrap()
                .unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn historical_size_is_not_reported_as_a_new_application() {
        let (_dir, session) = fixture();
        session.record_resize(1, 100, 24, 0);
        session.record_resize(2, 80, 24, 0);
        session.last_seq.store(2, Ordering::Release);
        let pending = request(&session, 100);
        // No matching new record: timeout is an error, never a made-up seq.
        let error = pending.applied_seq().await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Busy);
    }

    #[tokio::test]
    async fn cancelled_wait_releases_only_its_own_session() {
        let (_a, session_a) = fixture();
        let (_b, session_b) = fixture();
        let pending_a = request(&session_a, 100);
        let pending_b = request(&session_b, 120);
        assert!(session_a.resize_in_flight.load(Ordering::Acquire));
        let duplicate = PendingResize::begin(Arc::clone(&session_a), pending_a.params.clone());
        assert_eq!(duplicate.err().unwrap().code, ErrorCode::Busy);
        let task = tokio::spawn(async move { pending_a.applied_seq().await });
        task.abort();
        let _ = task.await;
        assert!(!session_a.resize_in_flight.load(Ordering::Acquire));
        assert!(session_b.resize_in_flight.load(Ordering::Acquire));
        let _next = request(&session_a, 140);
        drop(pending_b);
        assert!(!session_b.resize_in_flight.load(Ordering::Acquire));
    }
}

fn summary_config_set(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let config: term_contracts::summary::SummaryConfig = serde_json::from_value(params.clone())
        .map_err(|error| RpcError::new(ErrorCode::InvalidArgument, error.to_string()))?;
    encode(&state.summary.set_config(config)?)
}

fn summary_list(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: term_contracts::summary::SummaryListParams = serde_json::from_value(params.clone())
        .map_err(|error| RpcError::new(ErrorCode::InvalidArgument, error.to_string()))?;
    encode(&term_contracts::summary::SummaryListResult {
        items: state.summary.list(state, params.session_ids),
    })
}

fn summary_set(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, RpcError> {
    let params: term_contracts::summary::SummarySetParams = serde_json::from_value(params.clone())
        .map_err(|error| RpcError::new(ErrorCode::InvalidArgument, error.to_string()))?;
    encode(
        &state
            .summary
            .set_enabled(state, params.session_id, params.enabled)?,
    )
}

fn summary_run_now(
    state: &Arc<DaemonState>,
    params: &serde_json::Value,
    ticket: crate::automation::outline::Ticket,
) -> Result<serde_json::Value, RpcError> {
    let params: term_contracts::summary::SummaryRunNowParams =
        serde_json::from_value(params.clone())
            .map_err(|error| RpcError::new(ErrorCode::InvalidArgument, error.to_string()))?;
    encode(&state.summary.run(
        state,
        params.session_id,
        true,
        Some(&|| !ticket.is_cancelled()),
    )?)
}
