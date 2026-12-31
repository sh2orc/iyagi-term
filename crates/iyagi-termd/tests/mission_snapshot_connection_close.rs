//! 연결이 닫히면 그 연결 몫으로 캐시한 작업 스냅샷이 실제로 비워지는지 본다 — 진짜 소켓과 진짜 연결 정리로.
//!
//! 스냅샷 캐시(`src/mission/snapshot.rs`)는 연결마다 2개, 각 8 MiB까지 둔다. 유효 기간(60초)은 그 연결이
//! 다시 읽을 때만 보므로, 닫힌 연결의 몫은 연결 정리(`remove_connection`)가 버리지 않으면 데몬이 끝날 때까지
//! 남는다. 작업 요청은 요청 루프 밖에서 답하므로(`src/dispatch/mission_lane.rs`) 연결이 닫힌 뒤에 끝나는
//! 요청도 있다: 그 요청이 남긴 스냅샷도 남지 않아야 한다(`dispatch_mission`).
//!
//! 캐시는 밖에서 보이지 않는다. 그래서 데몬을 이 프로세스에서 띄우고, 작업 서비스에 그 연결의 이름으로
//! 스냅샷 ID를 다시 물어 본다: 캐시에 있으면 쪽을 주고 없으면 `SNAPSHOT_EXPIRED`다.
#![cfg(unix)]

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use common::Client;
use iyagi_termd_lib::dispatch::{route, Outcome};
use iyagi_termd_lib::state::{ConnRole, DaemonState};
use iyagi_termd_lib::Daemon;
use serde_json::{json, Value};
use term_contracts::ids::ConnectionId;
use term_contracts::mission::types::{Entity, Id, Mission, MissionEventType};
use term_contracts::mission::MissionErrorCode;
use term_contracts::rpc::RpcRequest;
use term_storage::mission::types::{ApplyMissionTransition, ApplyMode};

/// 이 프로세스에서 띄운 데몬(진짜 연결 루프를 포함), 그 소켓 주소와 토큰.
struct Rig {
    state: Arc<DaemonState>,
    endpoint: String,
    token: String,
    runtime: tokio::runtime::Runtime,
    _dir: tempfile::TempDir,
}

impl Rig {
    fn new() -> Rig {
        let runtime = tokio::runtime::Runtime::new().expect("runtime");
        let dir = tempfile::tempdir().expect("data dir");
        let state = Daemon::start(dir.path().to_path_buf(), runtime.handle().clone())
            .expect("daemon")
            .state;
        // `Daemon::start`는 상태까지만 올린다: 소켓은 `Daemon::run`이 하듯 여기서 연다.
        let serving = Arc::clone(&state);
        runtime.spawn(async move { iyagi_termd_lib::ipc::serve(serving).await });
        let read = |name: &str| {
            let path = dir.path().join("runtime").join(name);
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                match std::fs::read_to_string(&path) {
                    Ok(text) if !text.trim().is_empty() => return text.trim().to_string(),
                    _ => assert!(Instant::now() < deadline, "no {name} file"),
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        Rig {
            endpoint: read("endpoint"),
            token: read("token"),
            state,
            runtime,
            _dir: dir,
        }
    }

    /// 컨트롤 연결 하나와 데몬이 그 연결에 붙인 ID.
    fn connect(&self) -> (Client, ConnectionId) {
        let (client, hello) = Client::control(&self.endpoint, &self.token);
        let id = serde_json::from_value(hello["connection_id"].clone()).expect("connection id");
        (client, id)
    }

    /// 초안 작업 하나를 저장소에 둔다(스냅샷으로 읽을 것).
    fn seed_mission(&self) -> Id {
        let id = Id::generate();
        let goal = json!({
            "id": Id::generate(), "sha256": "a".repeat(64), "bytes": "1", "media_type": "text/plain",
        });
        let mission: Mission = serde_json::from_value(json!({
            "id": id, "revision": "1", "state": "draft", "phase": "implementing", "title": "snapshot fixture",
            "repository_path": "/fixture", "repository_id": Id::generate(), "base_oid": "a".repeat(40),
            "goal_ref": goal, "requirements": [], "policy": {
                "max_parallel_runs": 4, "max_attempts_per_task": 3, "max_repair_cycles": 3,
                "max_automatic_starts": 64, "active_time_limit_ms": "14400000", "run_time_limit_ms": "2700000",
                "max_cost_usd_micros": null, "unknown_cost": "allow_with_notice", "allow_network": false,
                "allow_automatic_plan_apply": true, "allow_recovery_of_unsent": true,
                "allowed_binding_ids": [], "allowed_roles": ["builder"], "allowed_verification_ids": [],
                "require_independent_review": true, "require_enforced_verification": false
            }, "role_bindings": [], "plan_revision": 0, "candidate_id": null, "open_decision_count": 0,
            "active_time_ms": "0", "automatic_start_count": 0,
            "created_at": "2026-09-15T00:00:00Z", "updated_at": "2026-09-15T00:00:00Z",
            "archived_at": null, "accepted_at": null, "failure_code": null
        }))
        .expect("mission");
        self.state
            .storage
            .apply_mission_transition(ApplyMissionTransition {
                request_id: Id::generate(),
                method: "fixture".into(),
                fingerprint: "b".repeat(64),
                mission_id: id.clone(),
                mode: ApplyMode::Create,
                transaction_id: Id::generate(),
                event_type: MissionEventType::Created,
                upserts: vec![Entity::Mission(Box::new(mission))],
                deletes: vec![],
                changes_ref: None,
                outbox: vec![],
                outbox_updates: vec![],
                adopt_staged_artifacts: vec![],
                created_at: "2026-09-15T00:00:00Z".into(),
            })
            .expect("mission stored");
        id
    }

    /// 그 연결의 캐시에 이 스냅샷이 있는가. 디스패치를 거치지 않고 작업 서비스에 묻는다: 캐시를 바꾸지 않는 읽기다.
    fn cached(&self, conn: &ConnectionId, mission: &Id, snapshot: &Value) -> bool {
        let read = json!({ "mission_id": mission, "snapshot_id": snapshot, "cursor": "0" });
        let service = self.state.missions.as_ref().expect("mission service");
        match service.handle(conn, "mission.snapshot", &read) {
            Ok(_) => true,
            Err(error) if error.code == MissionErrorCode::SnapshotExpired => false,
            Err(error) => panic!("snapshot read: {error:?}"),
        }
    }

    /// 연결을 완전히 닫고(앱이 끝날 때처럼), 데몬이 그 연결의 캐시를 버릴 때까지 기다린다.
    fn close(&self, mut client: Client, conn: &ConnectionId, mission: &Id, snapshot: &Value) {
        client.kill();
        drop(client);
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.cached(conn, mission, snapshot) {
            assert!(
                Instant::now() < deadline,
                "the closed connection's snapshot stayed cached"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        let connections = self.state.connections.lock().expect("connections");
        assert!(!connections.contains_key(conn), "the connection is gone");
    }

    /// 그 연결의 이름으로 새 스냅샷 요청 하나를 디스패치에 넣고 답을 받는다(요청 루프가 하는 그대로).
    fn dispatch_snapshot(&self, conn: &ConnectionId, mission: &Id) -> Value {
        let request = RpcRequest::new("late", "mission.snapshot", fresh(mission));
        self.runtime.block_on(async {
            let state = Arc::clone(&self.state);
            match route(state, conn, ConnRole::Control, None, &request, &mut 0).await {
                Outcome::Deferred(reply) => reply.await,
                Outcome::Reply(reply) => reply,
                _ => panic!("no reply to mission.snapshot"),
            }
        })
    }
}

/// 새 스냅샷을 달라는 인자.
fn fresh(mission: &Id) -> Value {
    json!({ "mission_id": mission, "snapshot_id": null, "cursor": null })
}

/// 닫힌 연결의 스냅샷은 모두 버리고, 열려 있는 다른 연결의 스냅샷은 그대로 둔다.
#[test]
fn closing_a_connection_empties_its_snapshot_cache_and_no_other_connections() {
    let rig = Rig::new();
    let mission = rig.seed_mission();
    let (mut keeper, keeper_id) = rig.connect();
    let (mut leaver, leaver_id) = rig.connect();
    let take = |client: &mut Client| {
        client
            .request("mission.snapshot", fresh(&mission))
            .expect("snapshot")["snapshot_id"]
            .clone()
    };
    // 떠날 연결은 제 몫을 다 채운다(연결마다 2개).
    let left = [take(&mut leaver), take(&mut leaver)];
    let kept = take(&mut keeper);
    assert_ne!(left[0], left[1]);
    for snapshot in &left {
        assert!(rig.cached(&leaver_id, &mission, snapshot));
    }
    assert!(rig.cached(&keeper_id, &mission, &kept));
    // 남의 스냅샷은 읽을 수 없다(캐시는 연결마다 따로다).
    assert!(!rig.cached(&keeper_id, &mission, &left[0]));

    rig.close(leaver, &leaver_id, &mission, &left[0]);

    assert!(
        !rig.cached(&leaver_id, &mission, &left[1]),
        "the closed connection kept a snapshot"
    );
    assert!(
        rig.cached(&keeper_id, &mission, &kept),
        "another connection lost its snapshot"
    );
    // 열려 있는 연결은 제 스냅샷을 소켓으로도 계속 읽는다.
    let again = keeper
        .request(
            "mission.snapshot",
            json!({ "mission_id": mission, "snapshot_id": kept, "cursor": "0" }),
        )
        .expect("the open connection reads its snapshot");
    assert_eq!(again["snapshot_id"], kept);
}

/// 요청 루프 밖에서 답하는 스냅샷 요청이 연결 정리가 끝난 뒤에야 끝나도, 그 요청이 캐시한 것은 남지 않는다.
/// 열려 있는 연결의 같은 요청은 캐시에 남는다(다음 쪽을 읽을 수 있어야 한다).
#[test]
fn a_snapshot_request_that_ends_after_its_connection_closed_leaves_nothing_cached() {
    let rig = Rig::new();
    let mission = rig.seed_mission();
    let (_live, live_id) = rig.connect();
    let (mut gone, gone_id) = rig.connect();
    // 닫히기 전의 스냅샷 하나: 이것이 사라진 것으로 연결 정리가 캐시까지 끝났음을 안다.
    let before = gone
        .request("mission.snapshot", fresh(&mission))
        .expect("snapshot")["snapshot_id"]
        .clone();
    rig.close(gone, &gone_id, &mission, &before);

    // 연결이 닫히기 전에 받은 요청이 이제야 처리된다.
    let late = rig.dispatch_snapshot(&gone_id, &mission);
    let snapshot = &late["result"]["snapshot_id"];
    assert!(
        snapshot.is_string(),
        "the late request is still answered: {late}"
    );
    assert!(
        !rig.cached(&gone_id, &mission, snapshot),
        "a request that ended after its connection closed left its snapshot cached"
    );

    let kept = rig.dispatch_snapshot(&live_id, &mission);
    let snapshot = &kept["result"]["snapshot_id"];
    assert!(snapshot.is_string(), "{kept}");
    assert!(
        rig.cached(&live_id, &mission, snapshot),
        "an open connection lost the snapshot it just asked for"
    );
}
