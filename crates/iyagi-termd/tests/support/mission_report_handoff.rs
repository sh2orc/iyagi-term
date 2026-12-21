//! A read-only task's product is its report. The stored result only points at
//! it and agents have no artifact reader (08 §3), so the dependent's context
//! must carry the text itself.
use super::*;

fn completed_handoff(with_explicit_input: bool, with_note: bool) -> (Value, Id) {
    let rig = Rig::new(true, &["status", "--porcelain"]);
    let artifacts = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"));
    let input = workflow::store_artifact(
        &artifacts,
        &rig.id,
        "text/plain",
        b"Use the shared CSV RFC 4180 contract.",
    )
    .unwrap();
    let input_id = input.id.clone();
    let before = rig.snapshot().mission;
    let mut policy = before.policy.clone();
    policy.allowed_roles.push(Role::Specialist);
    let mut roles = before.role_bindings.clone();
    let mut specialist = roles[0].clone();
    specialist.role = Role::Specialist;
    roles.push(specialist);
    let update = json!({"request_id":Id::generate(),"mission_id":rig.id,
        "expected_revision":before.revision,"policy":policy,"role_bindings":roles});
    rpc(&rig.service, &rig.conn, "mission.policy.update", update);

    let handed = Arc::new(Mutex::new(None));
    let seen = handed.clone();
    let provider: AdapterFactory = Arc::new(move |run| {
        let ctx = context(run);
        let result = match ctx["task_kind"].as_str().unwrap() {
            "plan" => {
                let requirement = &ctx["requirements"][0]["id"];
                let task = |key: &str, kind: &str, role: &str, deps: &[&str], paths: &[&str]| {
                    serde_json::from_value(json!({"local_key":key,"title":key,"kind":kind,
                        "role":role,"required":true,"parent_key":null,"depends_on_keys":deps,
                        "objective_text":key,"requirement_ids":[requirement],
                        "input_artifact_ids":[],"allowed_paths":paths,
                        "expected_outputs":[if paths.is_empty() { "report" } else { "patch" }],
                        "verification_ids":[],"specialty":null,"binding_id":null,
                        "replacement_of":null}))
                    .unwrap()
                };
                let mut implementation: ProviderTaskSpec =
                    task("api", "implement", "builder", &["advice"], &["api.txt"]);
                if with_explicit_input {
                    implementation.input_artifact_ids = vec![input.id.clone()];
                }
                ProviderResult::Plan {
                    based_on_plan_revision: 0,
                    tasks: vec![
                        task("advice", "consult", "specialist", &[], &[]),
                        implementation,
                    ],
                    retire_task_ids: vec![],
                    rationale_text: "The writer needs the specialist's advice first.".into(),
                }
            }
            "consult" => {
                let mut report_text = String::from("Use tabs, never spaces.");
                if with_note {
                    let peer = ctx["tasks"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|t| t["title"] == "api")
                        .unwrap();
                    let id = peer["id"].as_str().unwrap();
                    report_text.push_str(&format!(
                        "\nTEAM_NOTE {id} Field delimiter is a tab.\r\nKeep 헤더.\nTEAM_NOTE syntax example."
                    ));
                }
                ProviderResult::Report {
                    report_text,
                    knowledge: vec![],
                }
            }
            "implement" => {
                *seen.lock().unwrap() = Some(ctx);
                ProviderResult::Patch {
                    report_text: "Implemented.".into(),
                    verification_claims: vec![],
                }
            }
            other => panic!("unexpected adapter task {other}"),
        };
        Ok(scripted(script(result)))
    });
    let mut actor = rig.actor(provider);
    rig.tick_until(&mut actor, |_| handed.lock().unwrap().is_some());
    let context = handed.lock().unwrap().clone().unwrap();
    actor.shutdown();
    (context, input_id)
}

#[test]
fn a_dependent_task_receives_the_text_of_the_consult_report_it_waited_for() {
    let (context, _) = completed_handoff(false, false);
    let inputs = &context["dependency_results"];
    assert_eq!(inputs[0]["report_text"], "Use tabs, never spaces.");
    assert_eq!(inputs[0]["report_truncated"], false);
}

#[test]
fn a_dependent_task_receives_an_explicit_input_artifacts_text() {
    let (context, input_id) = completed_handoff(true, false);
    let inputs = &context["input_artifacts"];
    assert_eq!(inputs[0]["artifact"]["id"], json!(input_id));
    assert_eq!(inputs[0]["text"], "Use the shared CSV RFC 4180 contract.");
    assert_eq!(inputs[0]["truncated"], false);
    assert_eq!(
        context["dependency_results"][0]["report_text"],
        "Use tabs, never spaces."
    );
}

#[test]
fn a_worker_receives_the_addressed_note_in_its_initial_context() {
    let (context, _) = completed_handoff(false, true);
    assert_eq!(
        context["dependency_results"][0]["report_text"],
        "Use tabs, never spaces.\nKeep 헤더.\nTEAM_NOTE syntax example."
    );
    let notes: Vec<_> = context["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] == "agent")
        .collect();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0]["delivery"], "queued");
    assert!(notes[0]["body"]
        .as_str()
        .unwrap()
        .ends_with("Field delimiter is a tab."));
}

#[test]
fn invalid_dependency_results_block_the_dependent_before_adapter_selection() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use term_contracts::mission::MissionErrorCode;

    for case in ["missing_result", "missing_required_field", "wrong_kind"] {
        let rig = Rig::new(true, &["status", "--porcelain"]);
        let artifacts = ArtifactStore::new(rig.storage.clone(), rig.dir.path().join("missions"));
        let before = rig.snapshot().mission;
        let mut policy = before.policy.clone();
        policy.allowed_roles.push(Role::Specialist);
        let mut roles = before.role_bindings.clone();
        let mut specialist = roles[0].clone();
        specialist.role = Role::Specialist;
        roles.push(specialist);
        rpc(
            &rig.service,
            &rig.conn,
            "mission.policy.update",
            json!({"request_id":Id::generate(),"mission_id":rig.id,
                "expected_revision":before.revision,"policy":policy,"role_bindings":roles}),
        );

        let dependent_calls = Arc::new(AtomicUsize::new(0));
        let calls = dependent_calls.clone();
        let provider: AdapterFactory = Arc::new(move |run| {
            let ctx = context(run);
            let result = match ctx["task_kind"].as_str().unwrap() {
                "plan" => {
                    let requirement = &ctx["requirements"][0]["id"];
                    let task =
                        |key: &str, kind: &str, role: &str, deps: &[&str], paths: &[&str]| {
                            serde_json::from_value(json!({"local_key":key,"title":key,"kind":kind,
                            "role":role,"required":true,"parent_key":null,"depends_on_keys":deps,
                            "objective_text":key,"requirement_ids":[requirement],
                            "input_artifact_ids":[],"allowed_paths":paths,
                            "expected_outputs":[if paths.is_empty() { "report" } else { "patch" }],
                            "verification_ids":[],"specialty":null,"binding_id":null,
                            "replacement_of":null}))
                            .unwrap()
                        };
                    ProviderResult::Plan {
                        based_on_plan_revision: 0,
                        tasks: vec![
                            task("advice", "consult", "specialist", &[], &[]),
                            task("api", "implement", "builder", &["advice"], &["api.txt"]),
                        ],
                        retire_task_ids: vec![],
                        rationale_text: "The writer needs the specialist's advice first.".into(),
                    }
                }
                "consult" => {
                    return Ok(scripted(FakeScript {
                        steps: vec![
                            FakeStep::Started {
                                session_id: None,
                                turn_id: None,
                            },
                            FakeStep::Delay { ms: 500 },
                            FakeStep::Result {
                                value: ProviderResult::Report {
                                    report_text: "Use tabs.".into(),
                                    knowledge: vec![],
                                },
                            },
                        ],
                        ..Default::default()
                    }));
                }
                "implement" => {
                    calls.fetch_add(1, Ordering::SeqCst);
                    ProviderResult::Patch {
                        report_text: "Must not run.".into(),
                        verification_claims: vec![],
                    }
                }
                other => panic!("unexpected adapter task {other}"),
            };
            Ok(scripted(script(result)))
        });
        let mut actor = rig.actor(provider);
        rig.tick_until(&mut actor, |s| {
            s.tasks
                .iter()
                .any(|task| task.kind == TaskKind::Consult && task.state == TaskState::Running)
        });
        actor.set_dispatch_permitted(false);
        rig.tick_until(&mut actor, |s| {
            s.tasks
                .iter()
                .any(|task| task.kind == TaskKind::Consult && task.state == TaskState::Succeeded)
        });

        let snapshot = rig.snapshot();
        let source = snapshot
            .tasks
            .iter()
            .find(|task| task.kind == TaskKind::Consult)
            .unwrap();
        let dependent = snapshot
            .tasks
            .iter()
            .find(|task| task.kind == TaskKind::Implement)
            .unwrap();
        let dependent_id = dependent.id.clone();
        let mut source_run = snapshot
            .runs
            .iter()
            .filter(|run| run.task_id == source.id && run.state == RunState::Succeeded)
            .max_by_key(|run| run.attempt)
            .unwrap()
            .clone();
        source_run.result_ref = match case {
            "missing_result" => None,
            "missing_required_field" => Some(
                workflow::store_artifact(
                    &artifacts,
                    &rig.id,
                    "application/json",
                    br#"{"kind":"report","knowledge":[]}"#,
                )
                .unwrap(),
            ),
            "wrong_kind" => {
                let report_ref = workflow::store_artifact(
                    &artifacts,
                    &rig.id,
                    "text/plain",
                    b"Not a consult report result.",
                )
                .unwrap();
                Some(
                    workflow::store_artifact(
                        &artifacts,
                        &rig.id,
                        "application/json",
                        &serde_json::to_vec(&AgentResult::Patch {
                            report_ref,
                            verification_claims: vec![],
                        })
                        .unwrap(),
                    )
                    .unwrap(),
                )
            }
            _ => unreachable!(),
        };
        workflow::commit_upserts(
            &rig.service,
            snapshot.mission,
            "fixture.invalid_dependency_result",
            case,
            MissionEventType::Changed,
            vec![Entity::Run(Box::new(source_run))],
        )
        .unwrap();

        actor.set_dispatch_permitted(true);
        rig.tick_until(&mut actor, |s| {
            dependent_calls.load(Ordering::SeqCst) > 0
                || s.tasks
                    .iter()
                    .any(|task| task.id == dependent_id && task.state == TaskState::Failed)
        });
        let after = rig.snapshot();
        actor.shutdown();
        assert_eq!(dependent_calls.load(Ordering::SeqCst), 0, "{case}");
        let failed = after
            .runs
            .iter()
            .find(|run| run.task_id == dependent_id)
            .unwrap();
        assert_eq!(failed.state, RunState::Failed, "{case}");
        assert_eq!(
            failed.failure_code,
            Some(MissionErrorCode::ResultInvalid),
            "{case}"
        );
    }
}
