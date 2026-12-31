//! A pooled role shares its tasks between connections, and the rest of the pool
//! takes over when one of them reaches its provider limit.
use super::*;

/// Save one more connection like the fixture's, and return its ID.
fn connection(rig: &Rig, change: impl FnOnce(&mut Binding)) -> Id {
    let mut binding = rig.binding.clone();
    binding.id = Id::generate();
    change(&mut binding);
    rig.storage
        .save_mission_binding(
            Id::generate(),
            "binding.save",
            &"a".repeat(64),
            0,
            serde_json::to_value(&binding).unwrap(),
            "2026-09-15T00:00:00Z".into(),
        )
        .unwrap();
    binding.id
}

fn pooled(rig: &Rig, mission: &mut Mission, pool: &[Id]) {
    mission.policy.allowed_binding_ids.extend_from_slice(pool);
    mission.role_bindings = vec![RoleBinding {
        role: Role::Builder,
        primary_binding_id: rig.binding.id.clone(),
        fallback_binding_ids: vec![],
        pool_binding_ids: Some(pool.to_vec()),
    }];
}

fn writer(key: usize, binding: Option<&Id>) -> ProviderTaskSpec {
    serde_json::from_value(json!({
        "local_key": format!("t{key}"), "title": "writer", "kind": "implement", "role": "builder", "required": true,
        "parent_key": null, "depends_on_keys": [], "objective_text": "change one file", "requirement_ids": [],
        "input_artifact_ids": [], "allowed_paths": [format!("lib/{key}.rs")], "expected_outputs": ["patch"],
        "verification_ids": [], "specialty": null, "binding_id": binding, "replacement_of": null
    }))
    .unwrap()
}

#[test]
fn a_plan_spreads_builder_tasks_over_the_pool() {
    let rig = Rig::new();
    let first = rig.binding.id.clone();
    let second = connection(&rig, |_| {});
    let third = connection(&rig, |_| {});
    let off = connection(&rig, |b| b.enabled = false);
    let gone = connection(&rig, |b| {
        b.runtime = RuntimeKind::Codex;
        b.program = "/nonexistent/codex".into();
    });
    // The seeded mission already gave the first connection two open tasks.
    let id = rig.seed(MissionState::Running, 2, 64);
    let mut snapshot = workflow::load_entities(&rig.storage, &id).unwrap();
    let assign = |snapshot: &workflow::MissionEntities, specs: &[ProviderTaskSpec]| -> Vec<Id> {
        rig.service
            .resolve_provider_plan(snapshot, 0, specs, &[], "split the work")
            .unwrap()
            .tasks
            .into_iter()
            .map(|task| task.binding_id.unwrap())
            .collect()
    };
    let specs: Vec<_> = (0..5).map(|key| writer(key, None)).collect();

    pooled(&rig, &mut snapshot.mission, &[]);
    assert_eq!(assign(&snapshot, &specs), vec![first.clone(); 5]);

    snapshot.mission.policy.allowed_binding_ids = vec![first.clone()];
    pooled(
        &rig,
        &mut snapshot.mission,
        &[off, gone, second.clone(), third.clone()],
    );
    assert_eq!(
        assign(&snapshot, &specs),
        [&second, &third, &second, &third, &first].map(Id::clone)
    );
    // A connection the Lead names stays, and counts as that connection's share.
    let mut named = specs;
    named[0] = writer(0, Some(&third));
    assert_eq!(
        assign(&snapshot, &named),
        [&third, &second, &second, &third, &first].map(Id::clone)
    );
}

#[test]
fn a_limited_connection_hands_its_waiting_tasks_to_the_pool() {
    let mut rig = Rig::new();
    let now = Arc::new(std::sync::atomic::AtomicU64::new(1000));
    rig.service = mission_rate_limits::clock_service(&rig, now);
    let second = connection(&rig, |b| b.model_id = "second".into());
    let third = connection(&rig, |b| b.model_id = "third".into());
    mission_rate_limits::limited_run(&rig, 10_000);
    let waiting = rig.seed(MissionState::Running, 4, 64);
    let mut mission = workflow::load_entities(&rig.storage, &waiting)
        .unwrap()
        .mission;
    pooled(&rig, &mut mission, &[second.clone(), third.clone()]);
    workflow::commit_upserts(
        &rig.service,
        mission,
        "fixture.configure",
        "configure",
        MissionEventType::Changed,
        vec![],
    )
    .unwrap();
    assert_eq!(rig.service.dispatch_tick().unwrap(), 4);
    let after = workflow::load_entities(&rig.storage, &waiting).unwrap();
    let ran = |id: &Id| {
        let on = |run: &&Run| &run.binding_snapshot.as_ref().unwrap().id == id;
        after.runs.iter().filter(on).count()
    };
    assert_eq!((ran(&rig.binding.id), ran(&second), ran(&third)), (0, 2, 2));

    // New plans avoid the limited connection as well.
    let snapshot = workflow::load_entities(&rig.storage, &waiting).unwrap();
    let plan = rig
        .service
        .resolve_provider_plan(&snapshot, 0, &[writer(9, None)], &[], "more")
        .unwrap();
    assert_eq!(plan.tasks[0].binding_id.as_ref(), Some(&second));
}

/// Put every task of the mission on `binding`, and let `change` edit them.
fn queue(rig: &Rig, id: &Id, pool: &[Id], change: impl Fn(&mut Task)) {
    let snapshot = workflow::load_entities(&rig.storage, id).unwrap();
    let mut mission = snapshot.mission;
    mission.policy.max_parallel_runs = 8;
    pooled(rig, &mut mission, pool);
    let tasks = snapshot.tasks.into_iter().map(|mut task| {
        change(&mut task);
        Entity::Task(Box::new(task))
    });
    workflow::commit_upserts(
        &rig.service,
        mission,
        "fixture.queue",
        "queue",
        MissionEventType::Changed,
        tasks.collect(),
    )
    .unwrap();
}

#[test]
fn a_free_connection_takes_queued_tasks_from_a_full_one() {
    let rig = Rig::new();
    let first = rig.binding.id.clone();
    let busy = connection(&rig, |_| {});
    let gone = connection(&rig, |b| {
        b.runtime = RuntimeKind::Codex;
        b.program = "/nonexistent/codex".into();
    });
    let free = connection(&rig, |_| {});
    // Another mission already uses both seats of `busy`.
    let other = rig.seed(MissionState::Running, 2, 64);
    queue(&rig, &other, std::slice::from_ref(&busy), |task| {
        task.binding_id = Some(busy.clone())
    });
    assert_eq!(rig.service.dispatch_tick().unwrap(), 2);

    // The plan gave the first connection seven tasks. The user chose it for one.
    let id = rig.seed(MissionState::Running, 7, 64);
    queue(&rig, &id, &[busy, gone, free.clone()], |task| {
        if task.ordinal == 2 {
            task.pending_binding_fingerprint = Some("a".repeat(64));
        }
    });
    assert_eq!(rig.service.dispatch_tick().unwrap(), 4);
    let assigned = || -> Vec<(bool, Id)> {
        let mut tasks = workflow::load_entities(&rig.storage, &id).unwrap().tasks;
        tasks.sort_by_key(|task| task.ordinal);
        tasks
            .into_iter()
            .map(|task| (task.active_run_id.is_some(), task.binding_id.unwrap()))
            .collect()
    };
    let (run, wait) = (|id: &Id| (true, id.clone()), |id: &Id| (false, id.clone()));
    let expected = [
        run(&first),
        run(&first),
        wait(&first),
        run(&free),
        run(&free),
        wait(&first),
        wait(&first),
    ];
    assert_eq!(assigned(), expected);
    // Nobody has a free seat now, so nothing moves back and forth.
    assert_eq!(rig.service.dispatch_tick().unwrap(), 0);
    assert_eq!(assigned(), expected);
}

#[test]
fn a_pool_must_be_distinct_and_allowed() {
    use term_contracts::mission::validate_role_bindings;
    let rig = Rig::new();
    let id = rig.seed(MissionState::Running, 1, 64);
    let mut mission = workflow::load_entities(&rig.storage, &id).unwrap().mission;
    let peer = Id::generate();
    pooled(&rig, &mut mission, std::slice::from_ref(&peer));
    let check = |mission: &Mission, pool: Vec<Id>| {
        let mut roles = mission.role_bindings.clone();
        roles[0].pool_binding_ids = Some(pool);
        validate_role_bindings(&roles, &mission.policy).is_ok()
    };
    assert!(check(&mission, vec![peer.clone()]));
    assert!(!check(&mission, vec![peer.clone(), peer]));
    assert!(!check(&mission, vec![rig.binding.id.clone()]));
    assert!(!check(&mission, vec![Id::generate()]));
    // Requests and missions from before the pool keep their exact bytes.
    mission.role_bindings[0].pool_binding_ids = None;
    let wire = serde_json::to_value(&mission.role_bindings[0]).unwrap();
    assert!(wire.get("pool_binding_ids").is_none());
}

#[test]
fn the_connection_list_reports_seats_and_resets_over_every_mission() {
    use std::sync::atomic::{AtomicU64, Ordering};
    use term_contracts::mission::rpc::BindingListResult;
    let mut rig = Rig::new();
    let time = Arc::new(AtomicU64::new(1000));
    rig.service = mission_rate_limits::clock_service(&rig, time.clone());
    let (first, idle) = (rig.binding.id.clone(), connection(&rig, |_| {}));
    let list = |rig: &Rig| {
        let conn = term_contracts::ids::ConnectionId::generate();
        rig.service
            .handle(&conn, "binding.list", &json!({}))
            .unwrap()
            .result
    };
    let row = |rig: &Rig, id: Option<&Id>| {
        let listed: BindingListResult = serde_json::from_value(list(rig)).unwrap();
        let mut rows = listed.usage.unwrap().into_iter();
        rows.find(|row| row.binding_id.as_ref() == id).map(|row| {
            (
                row.held_runs,
                row.rate_limited_until_unix_ms.map(|v| v.get()),
            )
        })
    };
    assert_eq!(row(&rig, Some(&first)), Some((0, None)));

    // A live run of any mission takes a seat, and its reset belongs to the connection.
    let (source, run) = mission_rate_limits::limited_run(&rig, 10_000);
    assert_eq!(row(&rig, Some(&first)), Some((1, Some(10_000))));
    assert_eq!(row(&rig, Some(&idle)), Some((0, None)));
    assert_eq!(row(&rig, None), None);
    // `binding.save` takes the stored document back, so it must not carry either field.
    let stored = list(&rig)["bindings"][0].clone();
    assert!(
        stored.get("held_runs").is_none() && stored.get("rate_limited_until_unix_ms").is_none()
    );

    let commit = |rig: &Rig, change: &dyn Fn(&mut Mission, &mut Run)| {
        let snapshot = workflow::load_entities(&rig.storage, &source).unwrap();
        let (mut mission, mut run) = (snapshot.mission, snapshot.runs[0].clone());
        change(&mut mission, &mut run);
        workflow::commit_upserts(
            &rig.service,
            mission,
            "fixture.usage",
            "usage",
            MissionEventType::Changed,
            vec![Entity::Run(Box::new(run))],
        )
        .unwrap();
    };
    // The scheduler still counts an unproven end, even when its mission failed.
    commit(&rig, &|mission, run| {
        mission.state = MissionState::Failed;
        run.state = RunState::Unknown;
    });
    assert_eq!(row(&rig, Some(&first)), Some((1, Some(10_000))));
    // Termination evidence frees the seat but not the provider's limit.
    commit(&rig, &|_, run| {
        run.reconciliation_ref = Some(run.context_ref.clone())
    });
    assert_eq!(row(&rig, Some(&first)), Some((0, Some(10_000))));
    // Work the daemon runs itself uses the app-wide cap without a connection.
    commit(&rig, &|_, run| {
        run.reconciliation_ref = None;
        run.binding_snapshot = None;
    });
    assert_eq!(row(&rig, None), Some((1, None)));
    commit(&rig, &|mission, next| {
        mission.archived_at = Some("2026-09-15T00:00:00Z".into());
        next.binding_snapshot = run.binding_snapshot.clone();
    });
    assert_eq!(row(&rig, None), None);
    assert_eq!(row(&rig, Some(&first)), Some((0, Some(10_000))));
    time.store(10_000, Ordering::SeqCst);
    assert_eq!(row(&rig, Some(&first)), Some((0, None)));

    // An unreadable run leaves the usage out. The connections still arrive.
    time.store(1000, Ordering::SeqCst);
    rusqlite::Connection::open(rig._dir.path().join("state.db"))
        .unwrap()
        .execute(
            "UPDATE orch_runs SET document_json = json_remove(document_json, '$.id')",
            [],
        )
        .unwrap();
    let listed = list(&rig);
    assert_eq!(listed["bindings"].as_array().unwrap().len(), 2);
    assert!(listed.get("usage").is_none());
    // The same shape as an answer from an older daemon.
    let older: BindingListResult = serde_json::from_value(listed).unwrap();
    assert!(older.usage.is_none());
}
