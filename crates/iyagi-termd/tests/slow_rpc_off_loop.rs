//! 느린 RPC 하나가 컨트롤 연결의 요청 루프를 붙잡으면 그 뒤의 attach·입력이
//! 모두 클라이언트 5초 상한을 넘겨 "세션에 연결하지 못했습니다 (BUSY): rpc
//! timed out"이 된다. 응답하지 않는 AI 주소로 `automation.ai.models`(상한 20초)를
//! 걸어 두고, 같은 연결의 가벼운 요청이 곧바로 돌아오는지 본다.

mod common;

use serde_json::json;
use std::time::{Duration, Instant};

use common::{Client, DaemonProc};

#[test]
fn slow_ai_call_does_not_hold_later_requests() {
    // 받기만 하고 답하지 않는 서버: 모델 목록 요청은 제 상한까지 기다린다.
    let silent = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = silent.local_addr().expect("addr").port();

    let daemon = DaemonProc::spawn("slow-rpc-off-loop", None);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    let slow = control.next_request_id();
    control.fire(
        "automation.ai.models",
        json!({ "base_url": format!("http://127.0.0.1:{port}/v1") }),
    );
    // 요청이 데몬에 닿아 처리 중이 될 시간.
    std::thread::sleep(Duration::from_millis(300));

    let started = Instant::now();
    control
        .request_timeout("system.snapshot", json!(null), Duration::from_secs(3))
        .expect("snapshot must not wait behind the slow AI call")
        .expect("snapshot ok");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "snapshot took {:?}",
        started.elapsed()
    );

    // 서버를 닫으면 느린 요청도 제 응답을 받는다(응답이 사라지지 않는다).
    drop(silent);
    assert!(control.wait_fired(&slow, Duration::from_secs(25)).is_some());
}
