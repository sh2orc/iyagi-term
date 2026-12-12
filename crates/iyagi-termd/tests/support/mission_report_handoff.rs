//! A read-only task's product is its report. The stored result only points at
//! it and agents have no artifact reader (08 §3), so the dependent's context
//! must carry the text itself.
use super::*;

#[test]
fn a_dependent_task_receives_the_text_of_the_consult_report_it_waited_for() {
    let rig = Rig::new(true, &["status", "--porcelain"]);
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
            "consult" => ProviderResult::Report {
                report_text: "Use tabs, never spaces.".into(),
                knowledge: vec![],
            },
            "implement" => {
                *seen.lock().unwrap() = Some(ctx["dependency_results"].clone());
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
    let inputs: Value = handed.lock().unwrap().clone().unwrap();
    assert_eq!(inputs[0]["report_text"], "Use tabs, never spaces.");
    assert_eq!(inputs[0]["report_truncated"], false);
    actor.shutdown();
}
