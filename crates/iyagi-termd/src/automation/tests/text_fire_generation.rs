//! 한 글 규칙 "지금 보내기"의 세대(`text_fire.rs`): 쓰기를 끝낸 기록마다 바뀌고, 누를 때 본 값이 지금과 다르면
//! 거절한다. 요청이 데몬에 닿는 길과 동시 요청은 `tests/automation_text_fire_generation.rs`가 실제 데몬으로 본다.

use super::*;

/// 규칙 하나를 가진 엔진과 그 규칙(이벤트를 만들 때 쓴다).
fn engine_with(rt: RuleRt, epoch: u64) -> (Engine, AutomationRule) {
    let rule = rt.rule.clone();
    let mut engine = Engine {
        execution_epoch: epoch,
        ..Default::default()
    };
    engine.rules.push(rt);
    (engine, rule)
}

fn text_rule() -> RuleRt {
    rule(AutomationTarget::Sessions {
        session_ids: vec![SessionId::generate(), SessionId::generate()],
    })
}

fn happen(engine: &mut Engine, rule: &AutomationRule, change: AutomationChange) {
    let mut out = Outbox::default();
    out.event(rule, change, None, None, None);
    engine.record(&out.events);
}

fn shown(engine: &Engine, rule: &AutomationRule) -> u128 {
    engine
        .versioned(rule.clone())
        .fire_generation
        .expect("a text rule shows its generation")
        .parse()
        .unwrap()
}

#[test]
fn a_text_rule_generation_moves_with_every_finished_write_and_edit_but_not_with_a_hold() {
    let (mut engine, rule) = engine_with(text_rule(), 7);
    let mut last = shown(&engine, &rule);
    assert_eq!(last, 7u128 << 64, "nothing happened in this daemon run");

    // 보냄 · 결과 미확인을 포함한 실패 · 멈춤 · 고침은 모두 "누를 때 본 것과 달라졌다"이다.
    for change in [
        AutomationChange::Fired,
        AutomationChange::Failed,
        AutomationChange::Paused,
        AutomationChange::Updated,
    ] {
        happen(&mut engine, &rule, change);
        let next = shown(&engine, &rule);
        assert!(next > last, "{change:?} must move the generation");
        last = next;
    }
    // 보류는 쓴 것이 없다 — 매 틱 되풀이되어도 누름을 막지 않는다.
    for change in [AutomationChange::Held, AutomationChange::TargetDone] {
        happen(&mut engine, &rule, change);
        assert_eq!(shown(&engine, &rule), last, "{change:?}");
    }

    // 한 글 규칙의 다른 버전은 지금처럼 내보내지 않는다(화면의 중단·재개가 버전 없이 간다).
    let snapshot = engine.versioned(rule.clone());
    assert_eq!(snapshot.rule_revision, None);
    assert_eq!(snapshot.execution_revision, None);
}

#[test]
fn a_generation_read_before_a_send_is_refused_after_it() {
    let (mut engine, rule) = engine_with(text_rule(), 3);
    let id = &rule.rule_id;
    let seen = shown(&engine, &rule).to_string();
    let check = |engine: &Engine, expected: &str| {
        text_fire::check(
            &engine.execution_revisions,
            engine.execution_epoch,
            id,
            expected,
        )
    };
    // 아직 아무 일도 없었으면 같은 값의 요청은 몇 번이든 받는다(한 예약으로 합쳐진다).
    check(&engine, &seen).unwrap();
    check(&engine, &seen).unwrap();

    happen(&mut engine, &rule, AutomationChange::Fired);
    let error = check(&engine, &seen).unwrap_err();
    assert_eq!(error.code, ErrorCode::RevisionConflict);
    assert_eq!(
        error.details.unwrap()["reason_code"],
        "automation_request_superseded"
    );
    assert!(!error.retryable, "a transport retry must not resend it");
    check(&engine, &shown(&engine, &rule).to_string()).unwrap();
}

#[test]
fn a_restarted_daemon_refuses_a_generation_from_the_previous_run() {
    let rt = text_rule();
    let rule = rt.rule.clone();
    let (mut before, _) = engine_with(rt, 12);
    happen(&mut before, &rule, AutomationChange::Fired);
    let seen = shown(&before, &rule);

    // 재시작: 규칙은 그대로 읽히고 기록 수는 처음부터 다시 센다. 상위 64비트만 올라간다.
    let (after, _) = engine_with(
        RuleRt {
            rule: rule.clone(),
            targets: Vec::new(),
            parked: Vec::new(),
        },
        13,
    );
    assert!(shown(&after, &rule) > seen);
    assert!(text_fire::check(
        &after.execution_revisions,
        after.execution_epoch,
        &rule.rule_id,
        &seen.to_string()
    )
    .is_err());
}

#[test]
fn a_late_record_of_a_deleted_rule_is_not_counted() {
    let (mut engine, rule) = engine_with(text_rule(), 1);
    happen(&mut engine, &rule, AutomationChange::Fired);
    assert!(engine.execution_revisions.contains_key(&rule.rule_id));

    engine.remove_rule(&rule.rule_id);
    happen(&mut engine, &rule, AutomationChange::Failed);
    assert!(engine.execution_revisions.is_empty());
}

#[test]
fn an_ai_rule_keeps_its_own_generation() {
    let (mut engine, rule) = engine_with(ai_rule(&SessionId::generate()), 5);
    engine
        .rule_revisions
        .insert(rule.rule_id.clone(), "0".into());
    let before = engine.versioned(rule.clone());
    // AI 규칙의 세대는 터미널의 마지막 AI 요청이다 — 규칙의 기록으로는 움직이지 않는다.
    assert_eq!(before.fire_generation.as_deref(), Some("0"));
    happen(&mut engine, &rule, AutomationChange::Fired);
    let after = engine.versioned(rule.clone());
    assert_eq!(after.fire_generation.as_deref(), Some("0"));
    assert_ne!(after.execution_revision, before.execution_revision);
}

/// 요청 처리(`update_rule`의 `fire_now` 가지)가 엔진 잠금 한 번 안에서 하는 일을 그 순서대로 한다: 세대를 견주고,
/// 받을 터미널을 예약하고, 기록한다. 진짜 처리기와 잠금은 `tests/automation_text_fire_generation.rs`가 본다.
fn press(
    engine: &mut Engine,
    live: &[Live],
    now: u64,
    seen: &str,
    ids: &[SessionId],
) -> Result<(), RpcError> {
    let rule_id = engine.rules[0].rule.rule_id.clone();
    text_fire::check(
        &engine.execution_revisions,
        engine.execution_epoch,
        &rule_id,
        seen,
    )?;
    let mut out = Outbox::default();
    fire_now_targets(&mut engine.rules[0], live, now, &mut out, None, Some(ids))?;
    engine.commit(&mut out);
    Ok(())
}

fn targets(engine: &Engine) -> std::slice::Iter<'_, TargetRt> {
    engine.rules[0].targets.iter()
}

fn refusal(error: RpcError) -> String {
    error.details.unwrap()["reason_code"]
        .as_str()
        .unwrap()
        .to_string()
}

/// 한 세대의 요청이 쓰기 전 · 쓰는 중 · 쓴 뒤에 받는 답을 틱과 쓰기 결과를 손으로 돌려 차례로 본다.
#[test]
fn one_generation_writes_once_before_during_and_after_the_write() {
    // 받은 터미널이 그대로 다시 받을 수 있게 남는 세 결과: 보냄, 닿았는지 모름, Enter 없이 남음.
    // 뒤의 둘은 보낸 횟수도 그대로여서, 화면의 목록만으로는 쓰기 전과 구별되지 않는다.
    for result in [Ok(()), Err(DELIVERY_UNCONFIRMED), Err("left-unsent")] {
        let (a, b) = (SessionId::generate(), SessionId::generate());
        let ids = [a.clone(), b.clone()];
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: ids.to_vec(),
        });
        // 규칙이 스스로 보내는 일은 없다 — 누름만 본다.
        rt.rule.spec.trigger = AutomationTrigger::Every {
            interval_ms: 3_600_000,
        };
        rt.rule.spec.max_fires = None;
        let live = vec![terminal(&a, None), terminal(&b, None)];
        let (mut engine, rule) = engine_with(rt, 9);
        let seen = shown(&engine, &rule).to_string();

        // 쓰기 전: 같은 세대의 요청은 거듭 받지만 예약은 터미널마다 하나로 합쳐진다. 예약은 세대를 올리지 않는다.
        press(&mut engine, &live, 1_000, &seen, &ids).unwrap();
        press(&mut engine, &live, 1_001, &seen, &ids).unwrap();
        assert_eq!(shown(&engine, &rule).to_string(), seen);
        let mut tick = Outbox::default();
        step_rule(
            &mut engine.rules[0],
            &live,
            &HashMap::new(),
            5_000,
            &mut tick,
        );
        let jobs = std::mem::take(&mut tick.fires);
        engine.commit(&mut tick);
        assert_eq!(jobs.len(), 2, "{result:?}: one write per terminal");
        assert_ne!(jobs[0].session_id, jobs[1].session_id);

        // 쓰는 중: 세대는 아직 같다. 받을 수 있는 터미널이 누를 때와 달라 거절된다.
        assert_eq!(shown(&engine, &rule).to_string(), seen);
        assert_eq!(
            refusal(press(&mut engine, &live, 5_100, &seen, &ids).unwrap_err()),
            "automation_targets_changed"
        );

        // 한 터미널의 결과가 기록된 순간부터는 세대가 다르다 — 다른 터미널이 아직 쓰는 중이어도.
        let mut done = complete(&mut engine.rules[0], &jobs[0], result);
        engine.commit(&mut done);
        assert_eq!(
            refusal(press(&mut engine, &live, 5_200, &seen, &ids).unwrap_err()),
            "automation_request_superseded",
            "{result:?}"
        );
        let mut done = complete(&mut engine.rules[0], &jobs[1], result);
        engine.commit(&mut done);

        // 쓴 뒤: 두 터미널 모두 다시 받을 수 있어 대상 목록은 누를 때와 같다. 막는 것은 세대뿐이다.
        assert!(
            targets(&engine).all(|t| ready_for_fire(t, None)),
            "{result:?}"
        );
        assert_eq!(
            refusal(press(&mut engine, &live, 5_300, &seen, &ids).unwrap_err()),
            "automation_request_superseded",
            "{result:?}"
        );
        // 거절은 아무것도 예약하지 않는다: 다음 틱에 쓰기가 시작되지 않는다.
        assert!(targets(&engine).all(|t| !t.fire_now), "{result:?}");
        let mut next = Outbox::default();
        step_rule(
            &mut engine.rules[0],
            &live,
            &HashMap::new(),
            6_000,
            &mut next,
        );
        assert!(next.fires.is_empty(), "{result:?}");

        // 목록을 다시 읽은 누름은 새 실행이다.
        let fresh = shown(&engine, &rule).to_string();
        assert_ne!(fresh, seen);
        press(&mut engine, &live, 6_100, &fresh, &ids).unwrap();
        assert!(targets(&engine).all(|t| t.fire_now), "{result:?}");
    }
}
