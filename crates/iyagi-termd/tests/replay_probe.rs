//! 재생 프로브(W1-11): 살아 있는 세션에서 detach → 재attach 시 저널 재생이
//! data 연결로 흐르는지 확인한다.
//!
//! 과거 2 MiB 재attach 재생이 중간에 정지한 사례의 회귀 시험이다.
//! 첫 수신과 재생의 레코드 순서·내용을 비교하고 흐름 제어를 넘어 끝까지 ACK한다.

mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

#[test]
fn detach_reattach_replays_whole_journal_while_alive() {
    let daemon = DaemonProc::spawn("replay-probe", None);
    let (mut control, hello) = Client::control(&daemon.endpoint, &daemon.token);
    let token_str = hello["data_token"].as_str().unwrap().to_string();
    let mut data = Client::data(&daemon.endpoint, &token_str);
    let cwd = daemon.data_dir.clone();

    let launch = control
        .request(
            "workload.launch",
            json!({
                "request_id": common::uuid_v4(),
                "profile_id": "p",
                "cwd": cwd.to_string_lossy(),
                "program": common::fixture_bin(),
                "argv": ["flood", "--bytes", "2097152", "--chunk", "16384", "--seed", "3", "--hold-ms", "60000"],
                "env_overrides": {},
                "mode": "shell",
                "executor": {"kind": "local"},
                "cols": 80, "rows": 24, "priority": 1,
                "policy": {"reservation_bytes": "536870912", "cpu_slots": 1, "enforcement": "observe",
                           "memory_max_bytes": null, "cpu_max_cores": null, "pids_max": null}
            }),
        )
        .expect("launch");
    let session = launch["session_id"].as_str().unwrap().to_string();
    let workload = launch["workload_id"].as_str().unwrap().to_string();
    let view1 = common::uuid_v4();

    let attach = control
        .request(
            "session.attach",
            json!({"session_id": session, "view_id": view1, "access": "writer"}),
        )
        .expect("attach1");
    let epoch1 = attach["epoch"].as_str().unwrap().to_string();
    let last_seq_live: u64 = attach["last_seq"].as_str().unwrap().parse().unwrap();

    // 1단계: flood가 끝날 때까지(3초 무출력) ACK.
    let mut last_output = Instant::now();
    let mut max_seq = 0u64;
    let mut original = Vec::new();
    let mut output_bytes = 0u64;
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(frame) = data.recv_any(Duration::from_millis(50)) {
            let p = &frame["payload"];
            if p["session_id"].as_str() == Some(session.as_str()) {
                if let Some(seq) = p["seq"].as_str().and_then(|v: &str| v.parse::<u64>().ok()) {
                    last_output = Instant::now();
                    if seq > max_seq {
                        assert_eq!(seq, max_seq + 1, "live delivery must be contiguous");
                        max_seq = seq;
                        output_bytes += p["raw_len"].as_u64().unwrap_or(0);
                        original.push(record_content(p));
                        data.send_ack(&session, &epoch1, seq);
                    }
                }
            }
        } else if last_output.elapsed() > Duration::from_secs(3) {
            break;
        }
        assert!(Instant::now() < deadline, "flood did not finish");
    }
    println!("probe: flood drained, max_seq={max_seq}, last_seq(at attach)={last_seq_live}");
    assert!(
        max_seq > 0,
        "no output frames arrived on data conn in phase 1"
    );
    // fixture의 완료 메시지(stderr)도 PTY 출력에 합쳐진다.
    assert!(
        output_bytes >= 2_097_152,
        "the complete flood must be journaled"
    );

    // 2단계: detach → 재attach(전체 재생).
    control
        .request(
            "session.detach",
            json!({"session_id": session, "view_id": view1}),
        )
        .expect("detach1");

    let attach2 = control
        .request(
            "session.attach",
            json!({"session_id": session, "view_id": common::uuid_v4(), "access": "writer"}),
        )
        .expect("attach2");
    let epoch2 = attach2["epoch"].as_str().unwrap().to_string();
    let last_seq2: u64 = attach2["last_seq"].as_str().unwrap().parse().unwrap();
    println!("probe: re-attach last_seq={last_seq2}");

    let started = Instant::now();
    let mut replayed = 0u64;
    let mut acked2 = 0u64;
    let mut replay = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(frame) = data.recv_any(Duration::from_millis(50)) {
            let p = &frame["payload"];
            if p["session_id"].as_str() == Some(session.as_str()) {
                if let Some(seq) = p["seq"].as_str().and_then(|v: &str| v.parse::<u64>().ok()) {
                    replayed += 1;
                    if replayed <= 5 || replayed.is_multiple_of(100) {
                        eprintln!(
                            "probe recv #{replayed} seq={seq} at {:?}",
                            started.elapsed()
                        );
                    }
                    if seq > acked2 {
                        assert_eq!(seq, acked2 + 1, "replay must be contiguous");
                        acked2 = seq;
                        replay.push(record_content(p));
                        data.send_ack(&session, &epoch2, seq);
                        if seq >= last_seq2 {
                            break;
                        }
                    }
                }
            }
        }
        if Instant::now() > deadline {
            panic!(
                "replay stalled: replayed={replayed} acked2={acked2} last_seq={last_seq2} data_conn_closed={} after {:?}",
                data.closed(Duration::from_millis(200)),
                started.elapsed()
            );
        }
    }
    println!(
        "probe: replay complete in {:?} ({} frames, last={acked2})",
        started.elapsed(),
        replayed
    );
    assert_eq!(last_seq2, max_seq, "journal must not change between reads");
    assert_eq!(
        replay, original,
        "replay must preserve each record's content"
    );

    let _ = control.request(
        "workload.cancel",
        json!({"request_id": common::uuid_v4(), "workload_id": workload}),
    );
}

fn record_content(payload: &Value) -> Value {
    json!({
        "seq": payload["seq"],
        "kind": payload["kind"],
        "data_b64": payload["data_b64"],
        "raw_len": payload["raw_len"],
        "cols": payload["cols"],
        "rows": payload["rows"],
    })
}
