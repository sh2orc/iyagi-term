//! 한 글 규칙 "지금 보내기"의 세대 — 늦은 화면의 누름과 같은 요청의 재전송을 가려낸다.
//!
//! 한 글 규칙에는 설정 버전도 요청 ID도 없다(버전 없는 구 클라이언트의 요청을 그대로 받는다). 화면이 받을 수
//! 있는 터미널을 적어 보내도, 그 터미널이 모두 이미 받은 뒤에는 목록이 같아 같은 글이 한 번 더 갔다.
//!
//! 계약: 규칙 목록의 `fire_generation`은 이 규칙이 쓰기를 끝내거나(보냄·실패·결과 미확인) 멈추거나 고쳐질
//! 때마다 바뀐다(`Engine::record`). 화면이 누를 때 본 값을 `expected_fire_generation`으로 돌려주면 예약과
//! 같은 엔진 잠금에서 견줘, 다르면 아무것도 예약하지 않는다. 그래서 같은 세대의 요청은 몇 번을 와도 터미널마다
//! 한 번만 쓴다 — 쓰기 전에는 한 예약으로 합쳐지고(`TargetRt::arm_now`), 쓰는 중에는 받을 수 있는 터미널이
//! 달라 거절되고(`automation_targets_changed`), 쓴 뒤에는 세대가 달라 거절된다. 보류(`Held`)는 쓴 것이
//! 없어 세대를 올리지 않는다. 값을 보내지 않는 클라이언트는 지금처럼 받는다.
//!
//! 값은 실행 버전과 같은 수다(상위 64비트는 데몬 시작마다 새로 받아, 재시작 전의 화면도 거절된다). 한 글
//! 규칙에 `execution_revision`을 내보내지는 않는다 — 화면이 그 값을 보면 중단·재개에도 버전을 대조한다.

use std::collections::HashMap;

use term_contracts::error::{ErrorCode, RpcError};
use term_contracts::ids::AutomationId;

use super::rejected;

/// 이 규칙의 지금 세대. 아직 아무 일도 없었으면 이번 데몬 실행의 첫 값이다.
pub(super) fn generation(
    revisions: &HashMap<AutomationId, String>,
    epoch: u64,
    rule_id: &AutomationId,
) -> String {
    revisions
        .get(rule_id)
        .cloned()
        .unwrap_or_else(|| (u128::from(epoch) << 64).to_string())
}

/// 화면이 누를 때 본 세대가 지금과 다르면 거절한다 — 그 사이 이 규칙이 보냈거나 바뀌었다.
pub(super) fn check(
    revisions: &HashMap<AutomationId, String>,
    epoch: u64,
    rule_id: &AutomationId,
    expected: &str,
) -> Result<(), RpcError> {
    if generation(revisions, epoch, rule_id) == expected {
        return Ok(());
    }
    Err(rejected(
        ErrorCode::RevisionConflict,
        "this rule sent or changed after the request was made",
        "automation_request_superseded",
    ))
}
