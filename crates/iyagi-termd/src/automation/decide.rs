//! 대상 하나에 대한 판정(순수 — 단위 테스트가 조건표를 고정한다).
//!
//! 시각은 모두 데몬 단조 ms다.

use term_contracts::automation::AutomationTrigger;

/// 출력 문구를 본 뒤(또는 마지막 출력 뒤) 프로그램이 입력을 받을 준비가 되도록
/// 기다리는 시간.
pub(crate) const OUTPUT_SETTLE_MS: u64 = 1_500;
/// 사람이 마지막으로 친 뒤 이만큼은 끼어들지 않는다.
pub(crate) const USER_TYPING_GRACE_MS: u64 = 5_000;
/// 같은 터미널에 연달아 보내는 최소 간격(출력 문구 조건의 되먹임 방지).
pub(crate) const MIN_REFIRE_MS: u64 = 3_000;
/// 보낸 뒤 이보다 빨리 끝난 차례는 "일을 하지 못한" 차례로 본다 — 사용량 한도·인증
/// 오류 같은 즉시 실패이거나, 할 일이 없다는 짧은 답이다.
pub(crate) const QUICK_TURN_MS: u64 = 15_000;
/// 빠른 차례가 이어질 때 쉬는 시간의 시작값과 상한(두 번째부터 두 배씩).
pub(crate) const BACKOFF_BASE_MS: u64 = 30_000;
pub(crate) const BACKOFF_MAX_MS: u64 = 30 * 60_000;
/// 사용량 한도가 풀린 뒤 보내기 전에 더 기다리는 여유.
pub(crate) const LIMIT_RESET_MARGIN_MS: u64 = 60_000;

/// 대상의 시계.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct TargetClock {
    /// 감시를 시작한(또는 재개한) 시각.
    pub attached_at: u64,
    /// 터미널에 닿은 마지막 보냄을 정한 시각 — 조건(문구·다음 차례·조용한 시간)은
    /// 닿았을 때 쓴 것으로 친다. 쓰지 못했거나 미룬 보냄은 조건을 그대로 둔다.
    pub last_fired: Option<u64>,
    /// `every`의 다음 차례.
    pub next_every_at: u64,
    /// `output` 문구를 마지막으로 본 시각.
    pub phrase_hit_at: Option<u64>,
    /// 보낸 뒤 빨리 끝난 차례가 이어진 수(제대로 된 차례 하나면 0으로).
    pub quick_streak: u32,
    /// 그 뒤의 차례를 이미 잰 보냄(같은 보냄을 두 번 세지 않는다).
    pub measured_fire: Option<u64>,
    /// 터미널에 쓰지 못한 보냄이 이어진 수(닿으면 0으로)와 그 마지막 시도.
    pub fail_streak: u32,
    pub last_failed: Option<u64>,
    /// 마지막 실패에 상대가 알린, 그 전에는 다시 하지 않을 시각(AI API의 Retry-After).
    pub retry_not_before: Option<u64>,
    /// 직접 입력이 한동안 없어 저절로 다시 돌린 시각. 재개는 `last_fired`를 잊으므로,
    /// 그 뒤의 직접 입력은 이 시각과 견줘 다시 멈춘다 — 사람이 누른 재개는 비운다.
    pub resumed_at: Option<u64>,
}

/// 세션의 시계.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct SessionClock {
    pub last_output: Option<u64>,
    pub last_user_input: Option<u64>,
    /// 사람이 Enter로 제출한 마지막 시각.
    pub last_user_submit: Option<u64>,
    /// 사람이 넘겨받은 마지막 입력(에이전트의 물음에 답한 키는 빠진다).
    pub last_takeover_input: Option<u64>,
    /// 데몬이 대신 입력한 것이 이 터미널에 닿은 마지막 시도(어느 규칙·예약이든).
    pub last_delivered: Option<u64>,
    /// 사람이 Esc·Ctrl-C로 멈추라고 한 마지막 시각.
    pub last_user_cancel: Option<u64>,
    /// 에이전트 차례가 시작된·끝난 마지막 시각(상태 보고·hook).
    pub turn_started: Option<u64>,
    pub turn_ended: Option<u64>,
    /// 대화가 있는 에이전트가 지금 프롬프트 대기 중이라고 스스로 알린다(Claude `idle`) —
    /// 이어 갈 응답이 있다. 새로 띄운 세션의 대기는 넣지 않는다.
    pub agent_idle: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Due {
    /// 아직. 알 수 있으면 예상 시각.
    NotYet(Option<u64>),
    Now,
}

/// 조건이 찼는가.
pub(crate) fn due(trigger: &AutomationTrigger, t: &TargetClock, s: &SessionClock, now: u64) -> Due {
    match trigger {
        AutomationTrigger::Every { .. } => {
            if now >= t.next_every_at {
                Due::Now
            } else {
                Due::NotYet(Some(t.next_every_at))
            }
        }
        AutomationTrigger::Idle { quiet_ms } => {
            let baseline = [
                Some(t.attached_at),
                s.last_output,
                s.last_user_input,
                t.last_fired,
            ]
            .into_iter()
            .flatten()
            .max()
            .unwrap_or(t.attached_at);
            let at = baseline.saturating_add(*quiet_ms);
            if now >= at {
                Due::Now
            } else {
                Due::NotYet(Some(at))
            }
        }
        AutomationTrigger::Output { .. } => {
            let since = t.last_fired.unwrap_or(0).max(t.attached_at);
            let Some(hit) = t.phrase_hit_at.filter(|&hit| hit >= since) else {
                return Due::NotYet(None);
            };
            let at = hit.max(s.last_output.unwrap_or(0)) + OUTPUT_SETTLE_MS;
            if now >= at {
                Due::Now
            } else {
                Due::NotYet(Some(at))
            }
        }
        AutomationTrigger::AgentDone => {
            // 끝난 차례는 그 뒤에 터미널에 닿은 자동 입력(어느 규칙·예약이든)·사람이
            // 제출한 것·새로 시작한 차례가 없을 때만 아직 답하지 않은 차례다. 쓰지 못한
            // 시도는 답이 아니다 — 다시 보낸다.
            let answered = [s.last_delivered, s.last_user_submit, s.turn_started]
                .into_iter()
                .flatten()
                .max();
            // 사람이 Esc·Ctrl-C로 멈춘 차례에는 답하지 않는다 — 멈추라는 뜻이었다.
            let interrupted = |ended: u64| {
                s.last_user_cancel
                    .is_some_and(|cancel| cancel <= ended && answered.is_none_or(|at| cancel > at))
            };
            let unanswered = s
                .turn_ended
                .filter(|&ended| answered.is_none_or(|at| ended > at) && !interrupted(ended));
            // 만든(또는 재개한) 뒤로 보낸 것도, 사람이 제출하거나 멈춘 것도, 시작하거나
            // 끝난 차례도 없는데 에이전트가 이미 프롬프트 대기 중이면 지금이 그 차례다 —
            // 언제 끝났는지 몰라도 기다릴 차례가 없다.
            let untouched = [answered, s.last_user_cancel, s.turn_ended]
                .into_iter()
                .flatten()
                .max()
                .is_none_or(|at| at < t.attached_at);
            let since = match unanswered {
                Some(ended) => ended,
                None if untouched && s.agent_idle => t.attached_at,
                None => return Due::NotYet(None),
            };
            let at = since.max(s.last_output.unwrap_or(0)) + OUTPUT_SETTLE_MS;
            if now >= at {
                Due::Now
            } else {
                Due::NotYet(Some(at))
            }
        }
    }
}

/// 지난 보냄 뒤의 차례가 끝났으면 그 길이를 한 번 잰다. 빨리 끝났으면 빠른 차례가
/// 이어진 수를 늘리고, 제대로 일했으면 0으로 돌린다.
pub(crate) fn note_turn(t: &mut TargetClock, turn_ended: Option<u64>) {
    let Some(fired) = t.last_fired else {
        return;
    };
    if t.measured_fire == Some(fired) {
        return;
    }
    let Some(ended) = turn_ended.filter(|&ended| ended > fired) else {
        return;
    };
    t.measured_fire = Some(fired);
    if ended - fired < QUICK_TURN_MS {
        t.quick_streak = t.quick_streak.saturating_add(1);
    } else {
        t.quick_streak = 0;
    }
}

/// 빠른 차례가 `streak`번 이어졌을 때 지난 보냄 뒤 쉬는 시간. 첫 번째는 봐준다
/// ("다 했습니다" 한 번은 흔하다).
pub(crate) fn backoff_ms(streak: u32) -> u64 {
    if streak < 2 {
        return 0;
    }
    let doublings = (streak - 2).min(16);
    BACKOFF_BASE_MS
        .saturating_mul(1 << doublings)
        .min(BACKOFF_MAX_MS)
}

/// 조건이 찼어도 지금 보내지 않고 기다릴 시각과 이유. 보낸 뒤의 차례가 빨리
/// 끝났는데 에이전트가 사용량 한도를 다 썼다고 알리면 리셋까지(`usage-limit`),
/// 빠른 차례가 이어지면 늘어나는 쉬는 시간만큼(`backoff`) 기다린다 — 실패하는
/// 차례에 몇 초마다 다시 치는 고리를 끊는다.
pub(crate) fn throttle(
    t: &TargetClock,
    limit_reset: Option<u64>,
    now: u64,
) -> Option<(u64, &'static str)> {
    // 쓰지 못한 보냄은 30초, 1분, 2분 … 뒤에 다시 한다(막힌 터미널을 두드리지 않게).
    // 상대가 더 오래 기다리라고 했으면(AI API의 Retry-After) 그때까지.
    if let Some(failed) = t.last_failed.filter(|_| t.fail_streak > 0) {
        let until = failed
            .saturating_add(backoff_ms(t.fail_streak.saturating_add(1)))
            .max(t.retry_not_before.unwrap_or(0));
        if now < until {
            return Some((until, "retry-wait"));
        }
    }
    let fired = t.last_fired?;
    if t.quick_streak == 0 {
        return None;
    }
    if let Some(until) = limit_reset
        .map(|reset| reset.saturating_add(LIMIT_RESET_MARGIN_MS))
        .filter(|&until| until > now)
    {
        return Some((until, "usage-limit"));
    }
    let until = fired.saturating_add(backoff_ms(t.quick_streak));
    (now < until).then_some((until, "backoff"))
}

/// 보내기 직전의 안전장치 사실.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct GuardFacts {
    pub guard_suspended: bool,
    /// AI CLI 필터가 있는데 지금 그 CLI가 돌지 않는다.
    pub agent_missing: bool,
    pub user_input_at: Option<u64>,
    pub line_dirty: bool,
    pub approval_requested: bool,
    /// 에이전트가 사람의 확인(권한·질문·대화상자)을 기다린다고 스스로 알린다.
    pub agent_waiting: bool,
    pub screen_block: Option<&'static str>,
    /// 에이전트가 응답을 만들거나 도구를 돌리는 중이라고 스스로 알린다 — 지금
    /// 치면 차례 중간에 끼어든다(CLI는 다음 메시지로 줄 세우거나 섞는다).
    pub agent_busy: bool,
    pub last_fired: Option<u64>,
}

/// 막는 이유(없으면 보낸다). 순서가 곧 우선순위다.
pub(crate) fn guard(g: &GuardFacts, now: u64) -> Option<&'static str> {
    if g.guard_suspended {
        return Some("guard-suspended");
    }
    if g.agent_missing {
        return Some("agent-missing");
    }
    if g.user_input_at
        .is_some_and(|at| now.saturating_sub(at) < USER_TYPING_GRACE_MS)
    {
        return Some("user-typing");
    }
    if g.line_dirty {
        return Some("unsent-input");
    }
    if g.approval_requested {
        return Some("approval-pending");
    }
    if g.agent_waiting {
        return Some("agent-waiting");
    }
    if let Some(reason) = g.screen_block {
        return Some(reason);
    }
    if g.agent_busy {
        return Some("agent-busy");
    }
    if g.last_fired
        .is_some_and(|at| now.saturating_sub(at) < MIN_REFIRE_MS)
    {
        return Some("cooldown");
    }
    None
}

/// 사람이 봐야 하는 보류 이유인가(토스트·알림 센터로 흘린다). 나머지는 목록에만
/// 보인다 — 곧 풀리거나(입력 중·쿨다운) 사람이 할 일이 없다(CLI 없음·가드).
pub(crate) fn hold_needs_attention(reason: &str) -> bool {
    matches!(
        reason,
        "approval-pending" | "agent-waiting" | "secret-prompt" | "unsent-input" | super::CLI_QUOTA
    )
}

/// 자동 입력을 보낸 뒤 사람이 직접 입력했는가(그 터미널에서 멈출 조건). 에이전트의
/// 물음에 답한 키는 세지 않는다 — 승인해 주면 규칙은 이어서 돈다.
pub(crate) fn user_took_over(
    pause_on_user_input: bool,
    fires: u32,
    t: &TargetClock,
    s: &SessionClock,
) -> bool {
    // 마지막 보냄, 또는 그 뒤 저절로 재개했으면 재개한 때부터의 입력만 넘겨받은 것이다.
    let since = match (t.last_fired, t.resumed_at) {
        (Some(fired), Some(resumed)) => Some(fired.max(resumed)),
        (fired, resumed) => fired.or(resumed),
    };
    pause_on_user_input
        && fires > 0
        && matches!((s.last_takeover_input, since), (Some(input), Some(since)) if input > since)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clock(attached_at: u64) -> TargetClock {
        TargetClock {
            attached_at,
            next_every_at: attached_at + 60_000,
            ..TargetClock::default()
        }
    }

    #[test]
    fn quick_turns_after_a_fire_back_off_and_a_real_turn_resets_the_streak() {
        let mut t = clock(0);
        // 보낸 적이 없으면 잴 것이 없다.
        note_turn(&mut t, Some(5_000));
        assert_eq!(t.quick_streak, 0);

        // 첫 빠른 차례는 봐준다.
        t.last_fired = Some(10_000);
        note_turn(&mut t, Some(9_000)); // 보내기 전에 끝난 차례는 이 보냄의 것이 아니다
        assert_eq!(t.quick_streak, 0);
        note_turn(&mut t, Some(12_000));
        assert_eq!(t.quick_streak, 1);
        note_turn(&mut t, Some(13_000)); // 같은 보냄은 한 번만 잰다
        assert_eq!(t.quick_streak, 1);
        assert_eq!(throttle(&t, None, 14_000), None);

        // 두 번째부터 30초, 1분, 2분 … 쉰다.
        t.last_fired = Some(20_000);
        note_turn(&mut t, Some(21_000));
        assert_eq!(t.quick_streak, 2);
        assert_eq!(throttle(&t, None, 25_000), Some((50_000, "backoff")));
        assert_eq!(throttle(&t, None, 50_000), None);
        t.last_fired = Some(60_000);
        note_turn(&mut t, Some(61_000));
        assert_eq!(throttle(&t, None, 61_000), Some((120_000, "backoff")));
        assert_eq!(backoff_ms(4), 120_000);
        assert_eq!(backoff_ms(40), BACKOFF_MAX_MS, "상한에서 멈춘다");

        // 제대로 일한 차례 하나면 처음으로 돌아간다.
        t.last_fired = Some(200_000);
        note_turn(&mut t, Some(200_000 + QUICK_TURN_MS));
        assert_eq!(t.quick_streak, 0);
        assert_eq!(throttle(&t, None, 200_000 + QUICK_TURN_MS), None);
    }

    #[test]
    fn a_used_up_usage_limit_holds_until_the_reset_after_a_quick_turn() {
        let mut t = clock(0);
        t.last_fired = Some(10_000);
        // 한도를 다 썼어도 보낸 뒤 제대로 일하고 있으면 막지 않는다(추가 사용량 등).
        assert_eq!(throttle(&t, Some(3_600_000), 11_000), None);
        // 보낸 뒤 곧바로 끝났으면 리셋 뒤 여유까지 기다린다 — 첫 빠른 차례부터.
        note_turn(&mut t, Some(11_000));
        assert_eq!(t.quick_streak, 1);
        let until = 3_600_000 + LIMIT_RESET_MARGIN_MS;
        assert_eq!(
            throttle(&t, Some(3_600_000), 12_000),
            Some((until, "usage-limit"))
        );
        assert_eq!(
            throttle(&t, Some(3_600_000), until - 1),
            Some((until, "usage-limit"))
        );
        // 리셋과 여유가 지나면 다시 보낸다.
        assert_eq!(throttle(&t, Some(3_600_000), until), None);
    }

    #[test]
    fn every_fires_on_schedule() {
        let trigger = AutomationTrigger::Every {
            interval_ms: 60_000,
        };
        let t = clock(1_000);
        let s = SessionClock::default();
        assert_eq!(due(&trigger, &t, &s, 60_999), Due::NotYet(Some(61_000)));
        assert_eq!(due(&trigger, &t, &s, 61_000), Due::Now);
    }

    #[test]
    fn idle_waits_for_quiet_after_the_latest_activity() {
        let trigger = AutomationTrigger::Idle { quiet_ms: 10_000 };
        let mut t = clock(1_000);
        let mut s = SessionClock::default();
        // 아무 출력이 없으면 감시 시작부터 센다.
        assert_eq!(due(&trigger, &t, &s, 10_999), Due::NotYet(Some(11_000)));
        assert_eq!(due(&trigger, &t, &s, 11_000), Due::Now);
        // 출력·입력·지난 발사가 기준을 민다.
        s.last_output = Some(5_000);
        assert_eq!(due(&trigger, &t, &s, 11_000), Due::NotYet(Some(15_000)));
        s.last_user_input = Some(8_000);
        assert_eq!(due(&trigger, &t, &s, 15_000), Due::NotYet(Some(18_000)));
        t.last_fired = Some(20_000);
        assert_eq!(due(&trigger, &t, &s, 29_999), Due::NotYet(Some(30_000)));
        assert_eq!(due(&trigger, &t, &s, 30_000), Due::Now);
    }

    #[test]
    fn output_fires_after_the_phrase_once_output_settles() {
        let trigger = AutomationTrigger::Output {
            phrase: "Tests passed".into(),
        };
        let mut t = clock(1_000);
        let mut s = SessionClock::default();
        assert_eq!(due(&trigger, &t, &s, 50_000), Due::NotYet(None));
        t.phrase_hit_at = Some(10_000);
        s.last_output = Some(10_400);
        assert_eq!(due(&trigger, &t, &s, 11_000), Due::NotYet(Some(11_900)));
        assert_eq!(due(&trigger, &t, &s, 11_900), Due::Now);
        // 보낸 뒤에는 새로 본 문구만 센다.
        t.last_fired = Some(12_000);
        assert_eq!(due(&trigger, &t, &s, 20_000), Due::NotYet(None));
        t.phrase_hit_at = Some(12_000);
        assert_eq!(due(&trigger, &t, &s, 20_000), Due::Now);
    }

    #[test]
    fn agent_done_answers_each_finished_turn_once() {
        let trigger = AutomationTrigger::AgentDone;
        let mut t = clock(1_000);
        let mut s = SessionClock::default();
        // 신호가 없으면(상태도 hook도) 기다린다.
        assert_eq!(due(&trigger, &t, &s, 90_000), Due::NotYet(None));
        // 차례가 끝나면 화면이 가라앉은 뒤 보낸다.
        s.turn_started = Some(2_000);
        s.turn_ended = Some(10_000);
        s.last_output = Some(10_200);
        assert_eq!(due(&trigger, &t, &s, 11_000), Due::NotYet(Some(11_700)));
        assert_eq!(due(&trigger, &t, &s, 11_700), Due::Now);
        // 보낸 것이 닿은 뒤에는 새로 끝난 차례만 답한다.
        t.last_fired = Some(12_000);
        s.last_delivered = Some(12_000);
        assert_eq!(due(&trigger, &t, &s, 60_000), Due::NotYet(None));
        s.turn_started = Some(12_500);
        assert_eq!(
            due(&trigger, &t, &s, 60_000),
            Due::NotYet(None),
            "차례가 도는 중"
        );
        s.turn_ended = Some(30_000);
        s.last_output = Some(29_000);
        assert_eq!(due(&trigger, &t, &s, 31_500), Due::Now);
        // 사람이 직접 제출한 뒤의 끝은 그 사람의 차례였다 — 그다음 끝을 답한다.
        s.last_user_submit = Some(31_000);
        assert_eq!(due(&trigger, &t, &s, 40_000), Due::NotYet(None));
        // 다른 규칙·예약이 먼저 답한 끝도 다시 답하지 않는다.
        s.turn_ended = Some(50_000);
        assert_eq!(due(&trigger, &t, &s, 52_000), Due::Now);
        s.last_delivered = Some(51_000);
        assert_eq!(due(&trigger, &t, &s, 52_000), Due::NotYet(None));
    }

    #[test]
    fn agent_done_resends_an_undelivered_answer_and_skips_a_turn_the_user_stopped() {
        let trigger = AutomationTrigger::AgentDone;
        let mut t = clock(1_000);
        let mut s = SessionClock {
            turn_started: Some(2_000),
            turn_ended: Some(10_000),
            ..SessionClock::default()
        };
        // 보내려다 쓰지 못했으면(입력이 막힘) 그 끝은 아직 답하지 않은 것이다.
        t.last_fired = Some(11_500);
        assert_eq!(due(&trigger, &t, &s, 20_000), Due::Now);
        s.last_delivered = Some(20_000);
        assert_eq!(due(&trigger, &t, &s, 21_000), Due::NotYet(None));

        // 사람이 Esc로 멈춘 차례가 끝나도 답하지 않는다 — 다음 제출의 끝을 기다린다.
        s.turn_started = Some(30_000);
        s.last_user_cancel = Some(40_000);
        s.turn_ended = Some(40_300);
        assert_eq!(due(&trigger, &t, &s, 60_000), Due::NotYet(None));
        s.last_user_submit = Some(70_000);
        s.turn_started = Some(70_200);
        s.turn_ended = Some(90_000);
        assert_eq!(
            due(&trigger, &t, &s, 92_000),
            Due::Now,
            "그다음 차례는 답한다"
        );

        // 멈춘 뒤에 만든(재개한) 규칙도 멈춘 차례를 첫 차례로 삼지 않는다.
        let fresh = clock(35_000);
        let stopped = SessionClock {
            agent_idle: true,
            turn_started: Some(30_000),
            last_user_cancel: Some(40_000),
            turn_ended: Some(40_300),
            ..SessionClock::default()
        };
        assert_eq!(due(&trigger, &fresh, &stopped, 60_000), Due::NotYet(None));
        // 멈춘 것보다 뒤에 만들었으면 대기 중인 에이전트에 곧바로 보낸다(사람이 방금 맡겼다).
        let later = clock(50_000);
        assert_eq!(due(&trigger, &later, &stopped, 51_500), Due::Now);
    }

    #[test]
    fn a_failed_send_waits_longer_each_time_before_retrying() {
        let mut t = clock(0);
        // 쓰지 못한 시도에서 센다(조건은 닿은 보냄만 쓴다 — 처음이면 그런 보냄이 없다).
        t.last_failed = Some(10_000);
        t.fail_streak = 1;
        assert_eq!(throttle(&t, None, 11_000), Some((40_000, "retry-wait")));
        assert_eq!(throttle(&t, None, 40_000), None);
        t.fail_streak = 3;
        assert_eq!(throttle(&t, None, 11_000), Some((130_000, "retry-wait")));
        // 한도 대기보다 쓰기 재시도가 먼저다(쓰지 못했으니 한도와 상관이 없다).
        t.quick_streak = 1;
        assert_eq!(
            throttle(&t, Some(1_000_000), 11_000),
            Some((130_000, "retry-wait"))
        );
    }

    #[test]
    fn agent_done_starts_right_away_when_the_agent_already_waits_at_the_prompt() {
        let trigger = AutomationTrigger::AgentDone;
        let mut t = clock(5_000);
        let mut s = SessionClock {
            agent_idle: true,
            ..SessionClock::default()
        };
        assert_eq!(due(&trigger, &t, &s, 6_000), Due::NotYet(Some(6_500)));
        assert_eq!(due(&trigger, &t, &s, 6_500), Due::Now);
        // 보낸 뒤에는 "대기 중"만으로 다시 보내지 않는다(되풀이 방지).
        t.last_fired = Some(7_000);
        s.last_delivered = Some(7_000);
        assert_eq!(due(&trigger, &t, &s, 60_000), Due::NotYet(None));
        // 재개하면(감시 시작이 보낸 뒤로 옮겨진다) 다시 첫 차례다.
        t.attached_at = 70_000;
        s.last_output = Some(69_000);
        assert_eq!(due(&trigger, &t, &s, 71_500), Due::Now);
        // 에이전트가 작업 중이라고 알리면 첫 차례도 끝을 기다린다.
        s.agent_idle = false;
        assert_eq!(due(&trigger, &t, &s, 71_500), Due::NotYet(None));
        // 만든 뒤 사람이 먼저 프롬프트를 제출했으면(상태가 아직 idle이어도) 그 차례의
        // 끝을 기다린다.
        s.agent_idle = true;
        s.last_user_submit = Some(71_000);
        assert_eq!(due(&trigger, &t, &s, 72_000), Due::NotYet(None));
    }

    #[test]
    fn guard_order_and_grace() {
        let now = 100_000;
        let mut g = GuardFacts::default();
        assert_eq!(guard(&g, now), None);
        g.last_fired = Some(now - 1_000);
        assert_eq!(guard(&g, now), Some("cooldown"));
        g.agent_busy = true;
        assert_eq!(guard(&g, now), Some("agent-busy"));
        g.screen_block = Some("secret-prompt");
        assert_eq!(guard(&g, now), Some("secret-prompt"));
        g.agent_waiting = true;
        assert_eq!(guard(&g, now), Some("agent-waiting"));
        g.approval_requested = true;
        assert_eq!(guard(&g, now), Some("approval-pending"));
        g.line_dirty = true;
        assert_eq!(guard(&g, now), Some("unsent-input"));
        g.user_input_at = Some(now - 4_999);
        assert_eq!(guard(&g, now), Some("user-typing"));
        g.user_input_at = Some(now - 5_000);
        assert_eq!(
            guard(&g, now),
            Some("unsent-input"),
            "유예가 지나면 다음 이유"
        );
        g.agent_missing = true;
        assert_eq!(guard(&g, now), Some("agent-missing"));
        g.guard_suspended = true;
        assert_eq!(guard(&g, now), Some("guard-suspended"));
    }

    #[test]
    fn attention_reasons_are_the_ones_a_person_must_resolve() {
        assert!(hold_needs_attention("approval-pending"));
        assert!(hold_needs_attention("agent-waiting"));
        assert!(!hold_needs_attention("agent-busy"));
        assert!(hold_needs_attention("secret-prompt"));
        assert!(hold_needs_attention("unsent-input"));
        assert!(!hold_needs_attention("user-typing"));
        assert!(!hold_needs_attention("cooldown"));
        assert!(!hold_needs_attention("agent-missing"));
    }

    #[test]
    fn takeover_needs_a_fire_then_later_input() {
        let mut t = clock(0);
        let mut s = SessionClock {
            last_takeover_input: Some(500),
            ..SessionClock::default()
        };
        assert!(
            !user_took_over(true, 0, &t, &s),
            "보내기 전 입력은 인계가 아니다"
        );
        t.last_fired = Some(1_000);
        assert!(!user_took_over(true, 1, &t, &s));
        // 물음에 답한 키(넘겨받은 입력이 아님)는 멈추지 않는다.
        s.last_user_input = Some(1_200);
        assert!(!user_took_over(true, 1, &t, &s));
        s.last_takeover_input = Some(1_500);
        assert!(user_took_over(true, 1, &t, &s));
        assert!(
            !user_took_over(false, 1, &t, &s),
            "옵션이 꺼져 있으면 멈추지 않는다"
        );
    }
}
