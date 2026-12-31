//! 접수된 '지금 보내기'가 쓰기를 시작하기 전에 대상이 끝나거나 대상에서 빠지면 `NotRun`과 그 이유의 기록으로
//! 남는다 — 쓰다가 결과를 모르게 된 전송(`Unconfirmed`)과 섞이지 않는다(`not_run.rs`).

use super::*;

/// 이 터미널에 남은 "실행하지 못한 예약" 기록의 이유들.
fn notes(out: &Outbox, id: &SessionId) -> Vec<String> {
    out.events
        .iter()
        .filter(|e| e.change == AutomationChange::TargetDone && e.session_id.as_ref() == Some(id))
        .filter_map(|e| e.reason_code.clone())
        .filter(|reason| reason.starts_with("fire-"))
        .collect()
}

fn receipt(rt: &RuleRt, id: &SessionId) -> Option<AutomationFireStatus> {
    rt.targets
        .iter()
        .find(|t| &t.session_id == id)
        .and_then(|t| t.manual_fire.as_ref())
        .map(|r| r.status)
}

/// 터미널마다 '지금 보내기'를 접수한다(아직 틱이 돌지 않았다).
fn reserve(rt: &mut RuleRt, live: &[Live], out: &mut Outbox) {
    let request = RequestId::generate();
    fire_now_targets(rt, live, 1_000, out, Some(&request), None).unwrap();
}

#[test]
fn a_reserved_send_closed_by_terminal_exit_is_not_run_with_its_reason() {
    let (a, b) = (SessionId::generate(), SessionId::generate());
    let mut rt = rule(AutomationTarget::Sessions {
        session_ids: vec![a.clone(), b.clone()],
    });
    let live = vec![terminal(&a, None), terminal(&b, None)];
    let mut out = Outbox::default();
    reserve(&mut rt, &live, &mut out);
    assert_eq!(receipt(&rt, &a), Some(AutomationFireStatus::Pending));

    // 다음 틱이 돌기 전에 a가 끝났다.
    step_rule(&mut rt, &live[1..], &HashMap::new(), 5_000, &mut out);
    assert_eq!(rt.targets[0].reason, Some("session-exited"));
    assert_eq!(receipt(&rt, &a), Some(AutomationFireStatus::NotRun));
    assert_eq!(notes(&out, &a), ["fire-session-exited"]);
    assert_eq!(
        serde_json::to_string(&rt.targets[0].state(5_000, 0).manual_fire.unwrap().status).unwrap(),
        "\"not_run\""
    );
    // 살아 있는 b에는 그대로 보낸다.
    assert_eq!(out.fires.len(), 1);
    assert_eq!(out.fires[0].session_id, b);
    assert!(notes(&out, &b).is_empty());

    // 끝난 대상은 다시 기록하지 않는다.
    step_rule(&mut rt, &live[1..], &HashMap::new(), 6_000, &mut out);
    assert_eq!(notes(&out, &a).len(), 1);
}

/// 쓰기를 시작한 전송은 터미널이 끝나도 결과대로 남는다 — 실행하지 못한 예약으로 바뀌지 않는다.
#[test]
fn a_send_cut_off_by_terminal_exit_keeps_its_own_result() {
    for (result, expected) in [
        (Err("submit-timeout"), AutomationFireStatus::Unconfirmed),
        (Err("left-unsent"), AutomationFireStatus::Unconfirmed),
        (
            Err("delivery-unconfirmed"),
            AutomationFireStatus::Unconfirmed,
        ),
        (Ok(()), AutomationFireStatus::Completed),
    ] {
        let id = SessionId::generate();
        let mut rt = rule(AutomationTarget::Sessions {
            session_ids: vec![id.clone()],
        });
        let live = vec![terminal(&id, None)];
        let mut out = Outbox::default();
        reserve(&mut rt, &live, &mut out);
        step_rule(&mut rt, &live, &HashMap::new(), 5_000, &mut out);
        let job = out.fires.pop().unwrap();

        // 쓰는 중에 터미널이 끝났다: 결과가 날 때까지 대상을 닫지 않는다.
        step_rule(&mut rt, &[], &HashMap::new(), 5_500, &mut out);
        assert_ne!(rt.targets[0].phase, AutomationTargetPhase::Done);
        assert_eq!(receipt(&rt, &id), Some(AutomationFireStatus::Pending));

        let done = complete(&mut rt, &job, result);
        assert_eq!(receipt(&rt, &id), Some(expected), "{result:?}");
        // 닿았을 수 있는 전송은 그 터미널의 기록을 남긴다.
        assert!(done.events.iter().any(|e| {
            e.session_id.as_ref() == Some(&id)
                && matches!(e.change, AutomationChange::Fired | AutomationChange::Failed)
        }));

        step_rule(&mut rt, &[], &HashMap::new(), 6_000, &mut out);
        assert_eq!(rt.targets[0].phase, AutomationTargetPhase::Done);
        assert_eq!(receipt(&rt, &id), Some(expected), "{result:?}");
        assert!(notes(&out, &id).is_empty() && notes(&done, &id).is_empty());
    }
}

#[test]
fn an_all_terminals_rule_records_the_reserved_send_it_drops_with_an_ended_terminal() {
    let (a, b) = (SessionId::generate(), SessionId::generate());
    let mut rt = rule(AutomationTarget::All);
    let live = vec![terminal(&a, None), terminal(&b, None)];
    let mut out = Outbox::default();
    reserve(&mut rt, &live, &mut out);

    // a가 끝났다: 대상은 목록에서 빠지고 영수증도 함께 사라진다 — 기록이 유일한 흔적이다.
    step_rule(&mut rt, &live[1..], &HashMap::new(), 5_000, &mut out);
    assert_eq!(receipt(&rt, &a), None);
    assert!(rt.targets.iter().all(|t| t.session_id != a));
    assert_eq!(notes(&out, &a), ["fire-session-exited"]);
    assert_eq!(out.fires.len(), 1);
    assert_eq!(out.fires[0].session_id, b);
    assert!(notes(&out, &b).is_empty());
}

#[test]
fn an_all_terminals_rule_stays_quiet_about_a_terminal_without_a_reserved_send() {
    let id = SessionId::generate();
    let live = vec![terminal(&id, None)];

    // 예약이 없던 터미널이 끝나는 것은 전처럼 조용하다.
    let mut rt = rule(AutomationTarget::All);
    let mut out = Outbox::default();
    step_rule(&mut rt, &live, &HashMap::new(), 1_000, &mut out);
    step_rule(&mut rt, &[], &HashMap::new(), 2_000, &mut out);
    assert!(rt.targets.is_empty());
    assert!(out.events.is_empty());

    // 쓰다가 결과를 모르게 된 전송은 그 결과만 남는다 — 대상이 빠질 때 미실행으로 덧붙이지 않는다.
    let mut rt = rule(AutomationTarget::All);
    let mut out = Outbox::default();
    reserve(&mut rt, &live, &mut out);
    step_rule(&mut rt, &live, &HashMap::new(), 5_000, &mut out);
    let job = out.fires.pop().unwrap();
    step_rule(&mut rt, &[], &HashMap::new(), 5_500, &mut out);
    assert_eq!(
        rt.targets.len(),
        1,
        "쓰는 중인 대상은 결과가 날 때까지 둔다"
    );
    let done = complete(&mut rt, &job, Err("left-unsent"));
    assert_eq!(receipt(&rt, &id), Some(AutomationFireStatus::Unconfirmed));
    assert!(done
        .events
        .iter()
        .any(|e| e.change == AutomationChange::Failed && e.session_id.as_ref() == Some(&id)));
    step_rule(&mut rt, &[], &HashMap::new(), 6_000, &mut out);
    assert!(rt.targets.is_empty());
    assert!(notes(&out, &id).is_empty() && notes(&done, &id).is_empty());
}

/// 조건을 잠깐 벗어난 살아 있는 터미널은 예약째 맡아 둔다 — 돌아오면 보내고, 버릴 때에만 기록한다.
#[test]
fn a_parked_reserved_send_is_recorded_only_when_it_is_dropped() {
    let id = SessionId::generate();
    let with_agent = vec![terminal(&id, Some("claude"))];
    let without = vec![terminal(&id, None)];
    let parked = |out: &mut Outbox| {
        let mut rt = rule(AutomationTarget::All);
        rt.rule.spec.agents = Some(vec!["claude".into()]);
        reserve(&mut rt, &with_agent, out);
        step_rule(&mut rt, &without, &HashMap::new(), 1_500, out);
        assert!(rt.targets.is_empty());
        assert_eq!(rt.parked.len(), 1);
        assert!(
            notes(out, &id).is_empty(),
            "맡아 둔 예약은 아직 버린 것이 아니다"
        );
        rt
    };

    // 같은 CLI가 돌아왔다: 그대로 보낸다.
    let mut out = Outbox::default();
    let mut rt = parked(&mut out);
    step_rule(&mut rt, &with_agent, &HashMap::new(), 5_000, &mut out);
    assert_eq!(out.fires.len(), 1);
    assert_eq!(receipt(&rt, &id), Some(AutomationFireStatus::Pending));
    assert!(notes(&out, &id).is_empty());

    // 맡아 둔 시간이 지났다.
    let mut out = Outbox::default();
    let mut rt = parked(&mut out);
    step_rule(
        &mut rt,
        &without,
        &HashMap::new(),
        1_500 + PARK_TTL_MS + 1,
        &mut out,
    );
    assert!(rt.parked.is_empty());
    assert_eq!(notes(&out, &id), ["fire-target-excluded"]);

    // 맡아 둔 사이에 터미널이 끝났다.
    let mut out = Outbox::default();
    let mut rt = parked(&mut out);
    step_rule(&mut rt, &[], &HashMap::new(), 2_000, &mut out);
    assert!(rt.parked.is_empty());
    assert_eq!(notes(&out, &id), ["fire-session-exited"]);

    // 다른 AI CLI로 돌아왔다: 맡아 둔 진행을 되살리지 않고 새 대상을 세운다.
    let mut out = Outbox::default();
    let mut rt = parked(&mut out);
    let mut other = terminal(&id, Some("claude"));
    other.agent_pid = Some(9_999);
    step_rule(&mut rt, &[other], &HashMap::new(), 2_000, &mut out);
    assert_eq!(notes(&out, &id), ["fire-target-excluded"]);
    assert_eq!(receipt(&rt, &id), None);
    assert!(out.fires.is_empty());

    // 맡아 둔 사이에 규칙의 끝 시각이 왔다.
    let mut out = Outbox::default();
    let mut rt = parked(&mut out);
    rt.rule.spec.end_at_ms = Some(10);
    end_if_past(&mut rt, 11, &mut out);
    assert!(rt.parked.is_empty());
    assert_eq!(notes(&out, &id), ["fire-target-done"]);
}

#[test]
fn a_reserved_send_is_recorded_when_another_cli_replaces_its_target() {
    let id = SessionId::generate();
    let mut rt = rule(AutomationTarget::All);
    rt.rule.spec.agents = Some(vec!["claude".into()]);
    let live = vec![terminal(&id, Some("claude"))];
    let mut out = Outbox::default();
    reserve(&mut rt, &live, &mut out);

    let mut other = terminal(&id, Some("claude"));
    other.agent_pid = Some(9_999);
    step_rule(&mut rt, &[other], &HashMap::new(), 1_500, &mut out);
    assert_eq!(notes(&out, &id), ["fire-target-excluded"]);
    assert_eq!(
        receipt(&rt, &id),
        None,
        "새 대상은 지난 예약을 물려받지 않는다"
    );
    assert!(out.fires.is_empty());
}

#[test]
fn a_reserved_send_closed_because_the_rule_finished_on_its_terminal_is_not_run() {
    // 멈춤 문구가 먼저 나왔다.
    let id = SessionId::generate();
    let mut rt = rule(AutomationTarget::Sessions {
        session_ids: vec![id.clone()],
    });
    let live = vec![terminal(&id, None)];
    let mut out = Outbox::default();
    reserve(&mut rt, &live, &mut out);
    let facts = HashMap::from([(
        id.clone(),
        WatchFacts {
            scan_text: "ALL DONE\n".into(),
            ..WatchFacts::default()
        },
    )]);
    step_rule(&mut rt, &live, &facts, 5_000, &mut out);
    assert_eq!(rt.targets[0].reason, Some("stop-phrase"));
    assert_eq!(receipt(&rt, &id), Some(AutomationFireStatus::NotRun));
    assert_eq!(notes(&out, &id), ["fire-target-done"]);
    assert!(out.fires.is_empty());

    // 끝 시각이 먼저 왔다.
    let mut rt = rule(AutomationTarget::Sessions {
        session_ids: vec![id.clone()],
    });
    let mut out = Outbox::default();
    reserve(&mut rt, &live, &mut out);
    rt.rule.spec.end_at_ms = Some(10);
    end_if_past(&mut rt, 11, &mut out);
    assert_eq!(rt.rule.status, AutomationStatus::Ended);
    assert_eq!(receipt(&rt, &id), Some(AutomationFireStatus::NotRun));
    assert_eq!(notes(&out, &id), ["fire-target-done"]);

    // 보낼 차례가 남지 않았다.
    let mut rt = rule(AutomationTarget::Sessions {
        session_ids: vec![id.clone()],
    });
    let mut out = Outbox::default();
    reserve(&mut rt, &live, &mut out);
    rt.rule.spec.steps = Some(vec!["one".into()]);
    rt.targets[0].fires = 1;
    step_rule(&mut rt, &live, &HashMap::new(), 5_000, &mut out);
    assert_eq!(rt.targets[0].reason, Some("steps-done"));
    assert_eq!(receipt(&rt, &id), Some(AutomationFireStatus::NotRun));
    assert_eq!(notes(&out, &id), ["fire-target-done"]);
    assert!(out.fires.is_empty());
}
