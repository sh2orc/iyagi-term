//! 접수된 '지금 보내기'가 쓰기를 시작하기 전에 대상이 끝나거나 대상에서 빠질 때의 기록.
//!
//! 그런 예약은 터미널에 닿은 것이 없다. 쓰다가 결과를 모르게 된 전송(`Unconfirmed`)과 섞이지 않도록 따로 남긴다.
//! - 대상이 목록에 남으면 그 영수증이 `NotRun`이 된다(`TargetRt::finish`).
//! - 어느 경우든 그 터미널의 기록 하나를 남긴다: `TargetDone`과 아래 이유. 모든 터미널 규칙은 대상을 목록에서
//!   빼므로 영수증이 남지 않는다 — 이 기록이 유일한 흔적이다.
//!
//! `Failed`로 남기지 않는다: 그 변화는 실행 버전을 올리고(`Engine::record`) 롤아웃이 후보 버전의 오류로 센다
//! (`versions::rollout::observe`). 터미널이 끝난 것은 규칙의 실패가 아니다 — 쓰는 중이던 AI 입력도
//! `TargetDone`·`ai-session-ended`로 남긴다.

use term_contracts::automation::{AutomationChange, AutomationFireStatus, AutomationRule};

use super::{Outbox, TargetRt};

/// 터미널이 끝났다.
pub(super) const SESSION_EXITED: &str = "fire-session-exited";
/// 살아 있는 터미널이 규칙의 대상에서 빠졌다 — 조건을 벗어난 채 맡아 둔 시간이 지났거나 다른 AI CLI로 바뀌었다.
pub(super) const TARGET_EXCLUDED: &str = "fire-target-excluded";
/// 그 터미널에서 규칙이 끝났다(멈춤 문구·끝 시각·차례 소진).
pub(super) const TARGET_DONE: &str = "fire-target-done";

/// 대상을 끝내거나 버리기 직전에 부른다: 접수만 되고 쓰기를 시작하지 않은 예약이 있으면 기록에 남긴다.
pub(super) fn note(
    rule: &AutomationRule,
    target: &TargetRt,
    reason: &'static str,
    out: &mut Outbox,
) {
    let reserved = target
        .manual_fire
        .as_ref()
        .is_some_and(|receipt| receipt.status == AutomationFireStatus::Pending);
    if reserved && !target.in_flight() {
        out.event(
            rule,
            AutomationChange::TargetDone,
            Some(&target.session_id),
            Some(reason),
            None,
        );
    }
}
