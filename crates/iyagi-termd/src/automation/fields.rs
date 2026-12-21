//! Edit the one-use review, never the PTY. Only the ordinary guarded approval
//! path can consume the resulting draft and schedule a write.
use super::*;
use term_contracts::automation::{
    AutomationFieldAction as Action, AutomationFieldChoice as Choice,
    AutomationFieldDecision as Decision, AutomationFieldIssue as Issue,
    AutomationFieldReport as Report, AutomationFieldRequest as Request,
    AutomationFieldResult as Row, AutomationFieldRisk,
};

fn parts(text: &str) -> Vec<&str> {
    // Keep unusually long instructions intact instead of silently dropping lines.
    if text.split('\n').count() > 32 {
        vec![text]
    } else {
        text.split('\n').collect()
    }
}

/// 검토 본문의 전송 크기. 프레임 상한은 JSON으로 인코딩한 바이트 기준이라 `"`·`\`·`\n`은
/// 2바이트가 된다 — 원문 바이트 수로만 재면 상한 안인 글도 한 프레임을 넘을 수 있다.
fn wire_bytes(text: &str) -> usize {
    super::json_len(text)
}

/// 길이 상한은 두지 않는다 — AI 원안도, 사람이 고친 줄도 그대로 통과한다(전부 입력).
/// 다만 검토 본문은 목록·검토 응답 한 프레임에 실려야 하므로, 그 전송 상한을 넘는 글만
/// 길이 오류로 알린다(검토 없이 바로 치는 자동 입력 경로에는 상한이 없다).
fn check(text: &str, edit: bool, avoid: &[String]) -> Option<Issue> {
    if wire_bytes(text) > limits::REVIEW_TEXT_MAX_BYTES {
        Some(Issue::Length)
    } else if text.chars().any(|c| {
        c.is_control() && (edit || c != '\n')
            || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) {
        Some(Issue::Format)
    } else if edit && !super::writer::has_visible_text(text) {
        Some(Issue::Empty)
    } else if safety::risk(text) == AutomationFieldRisk::Sensitive {
        Some(Issue::Sensitive)
    } else if avoid.iter().any(|p| contains_ignore_ascii_case(text, p)) {
        Some(Issue::Trigger)
    } else {
        None
    }
}

// Match the original proposal to its last human verdict. Edits are misses for
// the proposed value. Apply/undo, retries and automatic sends add no evidence.
fn calibrate(events: &VecDeque<AutomationChangedPayload>, job: &FireJob, rows: &mut [Row]) {
    let lines = parts(&job.text);
    let mut verdicts = HashMap::new();
    for event in events.iter().filter(|e| {
        e.rule_id == job.rule_id
            && e.session_id.as_ref() == Some(&job.session_id)
            && e.config_version == job.config_version
    }) {
        let Some(a) = &event.audit else { continue };
        let id = &a.proposal_id;
        match (event.change, event.reason_code.as_deref()) {
            (AutomationChange::Updated, Some(reason @ ("approved" | "rejected"))) => {
                verdicts
                    .entry(id)
                    .or_insert((reason == "approved", a.fields.as_deref()));
            }
            (AutomationChange::Paused, Some(AI_APPROVAL)) if a.submit == job.submit => {
                let Some((approved, fields)) = verdicts.remove(id) else {
                    continue;
                };
                let Some(stored) = event.text.as_deref() else {
                    continue;
                };
                // 긴 제안은 이벤트에 잘린 채로 남는다 — 같은 원문이면 잘리기 전 줄로 맞춘다.
                let text = if history::same_text(stored, &job.text) {
                    job.text.as_str()
                } else {
                    stored
                };
                for (i, value) in parts(text).into_iter().enumerate() {
                    if lines.get(i) != Some(&value) {
                        continue;
                    }
                    if approved && fields.is_none_or(|f| f.get(i) == Some(&Decision::Accepted)) {
                        rows[i].accepted += 1;
                    } else {
                        rows[i].misses += 1;
                    }
                }
            }
            _ => {}
        }
    }
    for r in rows {
        r.confidence = (100 * (r.accepted + 1) / (r.accepted + r.misses + 2)) as u8;
    }
}

fn validate(
    original: &str,
    choices: &[Choice],
    submit: bool,
    allowed: bool,
    avoid: &[String],
) -> Result<(Report, Vec<Decision>), RpcError> {
    let lines = parts(original);
    if choices.len() != lines.len() {
        return Err(invalid("expected one choice per field"));
    }
    let mut retained = Vec::new();
    let mut rows = Vec::new();
    let mut decisions = Vec::new();
    for (choice, line) in choices.iter().zip(lines) {
        let (value, decision) = match choice {
            Choice::Accept {} => (line, Decision::Accepted),
            Choice::Edit { text } => (text.as_str(), Decision::Edited),
            Choice::Reject {} => ("", Decision::Rejected),
        };
        if decision != Decision::Rejected {
            retained.push(value);
        }
        rows.push(Row {
            bytes: wire_bytes(value) as u32,
            issue: check(value, decision == Decision::Edited, avoid),
            accepted: 0,
            misses: 0,
            confidence: 50,
        });
        decisions.push(decision);
    }
    let text = retained.join("\n");
    let issue = rows
        .iter()
        .find_map(|r| r.issue)
        .or_else(|| check(&text, false, avoid))
        // 보이지 않는 글자만 남은 본문도 빈 것으로 본다 — Accept 경로도 데몬이 먼저 빈
        // 편집으로 본다.
        .or_else(|| (!super::writer::has_visible_text(&text)).then_some(Issue::Empty))
        .or_else(|| (submit && !allowed).then_some(Issue::Submit));
    Ok((
        Report {
            rows,
            bytes: wire_bytes(&text) as u32,
            // 검토 본문의 전송 상한 — 화면은 이보다 큰 글만 길이 오류로 거절한다.
            limit: limits::REVIEW_TEXT_MAX_BYTES as u32,
            text: issue.is_none().then_some(text),
            submit,
            issue,
            confirmation: false,
        },
        decisions,
    ))
}

fn prepare(
    events: &VecDeque<AutomationChangedPayload>,
    pending: &PendingReview,
    req: &Request,
) -> Result<(Report, Option<PendingReview>), RpcError> {
    let undo = req.action == Action::Undo;
    if undo != pending.original.is_some() || undo && (!req.choices.is_empty() || req.submit) {
        return Err(changed());
    }
    let source = pending.original.as_deref().unwrap_or(&pending.job);
    let choices = if undo {
        parts(&source.text)
            .iter()
            .map(|_| Choice::Accept {})
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    // 되돌리기는 원문을 그대로 복원할 수 있을 때만 성공한다 — 방향·서식 제어 문자가 든 옛
    // 초안은 이 API로 복원할 수 없어 되돌리기가 형식 오류로 끝난다.
    let (mut report, decisions) = validate(
        &source.text,
        if undo { &choices } else { &req.choices },
        if undo { source.submit } else { req.submit },
        source.submit,
        source.writer.as_ref().map_or(&[], |w| w.avoid.as_slice()),
    )?;
    // 적용할 때는 원문을 다시 검사하지 않는다. 전송될 본문은 이미 `validate`가 줄별·합친
    // 글 모두로 검사했고, 원문을 한 번 더 보면 사람이 고쳐 넣은 글이 원문의 문제(방향
    // 제어 문자·줄에 걸쳐 나뉜 비밀 값) 때문에 영영 적용되지 못한다.
    calibrate(events, source, &mut report.rows);
    let Some(text) = report.text.as_ref() else {
        return Ok((report, None));
    };
    let mut job = source.clone();
    let restricted = |d: AutomationSafetyDecision| {
        matches!(
            d.action,
            AutomationDisposition::Block | AutomationDisposition::Preview
        )
    };
    let original = source.audit.as_ref().ok_or_else(changed)?;
    if !undo {
        job.submit = req.submit;
        job.text.clone_from(text);
        let duplicate = quality::repeated(events, &job, text, wall_now_ms());
        let mut safety = safety::assess(events, &job, text, duplicate);
        if original.safety.is_some_and(restricted) || safety.is_some_and(restricted) {
            report.issue = Some(Issue::Policy);
            report.text = None;
            return Ok((report, None));
        }
        if let Some(d) = &mut safety {
            d.action = AutomationDisposition::Approve;
        }
        let audit = job.audit.as_mut().ok_or_else(changed)?;
        audit.submit = job.submit;
        audit.duplicate = duplicate.then_some(true);
        audit.safety = safety;
        if let Some(previous) = &mut audit.fields {
            // After interrupted delivery only retained lines are shown again.
            // History and confidence still refer to the original proposal.
            let retained = previous.iter_mut().filter(|d| **d != Decision::Rejected);
            for (prior, decision) in retained.zip(decisions) {
                if decision != Decision::Accepted {
                    *prior = decision;
                }
            }
        } else {
            audit.fields = Some(decisions);
        }
    }
    report.confirmation = versions::needs_confirmation(&job);
    let next = (req.action != Action::Preview).then(|| PendingReview {
        id: uuid::Uuid::new_v4().to_string(),
        job,
        original: (!undo).then(|| Box::new(source.clone())),
    });
    Ok((report, next))
}

fn changed() -> RpcError {
    rejected(
        ErrorCode::InvalidState,
        "refresh pending review",
        "automation_review_changed",
    )
}

pub(crate) fn request(state: &Arc<DaemonState>, req: Request) -> Result<Report, RpcError> {
    ensure_loaded(state)?;
    let mutation = req.action != Action::Preview;
    let _changes = mutation.then(versions::changes);
    let _writer = mutation.then(|| PERSIST_WRITER.lock().unwrap_or_else(|p| p.into_inner()));
    let context = draft_context_times();
    let mut out = Outbox::default();
    let (report, next) = {
        let mut guard = engine();
        let e = guard.as_mut().ok_or_else(changed)?;
        if e.publishing.as_ref() == Some(&req.rule_id)
            || e.editing_fields.as_ref() == Some(&req.rule_id)
            || e.paused && req.action == Action::Apply
        {
            return Err(changed());
        }
        let rt = e
            .rules
            .iter()
            .find(|r| r.rule.rule_id == req.rule_id && r.rule.status == AutomationStatus::Active)
            .ok_or_else(changed)?;
        let t = rt
            .targets
            .iter()
            .find(|t| {
                t.session_id == req.session_id
                    && t.reason == Some(AI_APPROVAL)
                    && t.phase == AutomationTargetPhase::Paused
                    && !t.in_flight()
            })
            .ok_or_else(changed)?;
        let pending = t
            .pending
            .as_ref()
            .filter(|p| p.id == req.review_id)
            .ok_or_else(changed)?;
        if req.action != Action::Undo && t.draft_stale(&context) {
            return Err(changed());
        }
        let (report, next) = prepare(&e.history, pending, &req)?;
        let Some(next) = next else { return Ok(report) };
        if !HISTORY_QUEUE
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty()
        {
            return Err(rejected(
                ErrorCode::Busy,
                "pending history",
                "automation_history_unavailable",
            ));
        }
        let reason = if req.action == Action::Undo {
            "fields-undone"
        } else {
            "fields-applied"
        };
        out.event(
            &rt.rule,
            AutomationChange::Updated,
            Some(&req.session_id),
            Some(reason),
            None,
        );
        let event = out.events.last_mut().unwrap();
        event.config_version = next.job.config_version;
        event.audit = next.job.audit.clone();
        // Reserve the rule across SQLite I/O. Approval and ticks honor this
        // reservation. Leave the old review and its token intact on failure.
        e.editing_fields = Some(req.rule_id.clone());
        (report, next)
    };
    let saved = state
        .storage
        .append_automation_history(out.events.clone(), limits::HISTORY_RETAINED);
    {
        let mut guard = engine();
        let e = guard.as_mut().ok_or_else(changed)?;
        e.editing_fields = None;
        saved.map_err(unavailable)?;
        let t = e
            .rules
            .iter_mut()
            .find(|r| r.rule.rule_id == req.rule_id)
            .and_then(|r| {
                r.targets
                    .iter_mut()
                    .find(|t| t.session_id == req.session_id)
            })
            .ok_or_else(changed)?;
        t.safety = next.job.audit.as_ref().and_then(|a| a.safety);
        t.pending = Some(next);
        e.record(&out.events);
    }
    drop(_writer);
    drop(_changes);
    for event in out.events {
        if let Ok(value) = serde_json::to_value(event) {
            state.broadcast_control(RpcEventKind::AutomationChanged, value);
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn edit(text: &str) -> Choice {
        Choice::Edit {
            text: text.to_owned(),
        }
    }

    #[test]
    fn reapplying_after_interrupted_delivery_keeps_original_field_positions() {
        let job = FireJob {
            config_version: None,
            correlation_id: uuid::Uuid::new_v4(),
            started: std::time::Instant::now(),
            audit: Some(AutomationAudit {
                fields: None,
                safety: None,
                proposal_id: "proposal".into(),
                submit: false,
                trigger: "manual".into(),
                feedback: None,
                duplicate: None,
            }),
            rule_id: AutomationId::generate(),
            generation: 1,
            decided_at: 0,
            session_id: SessionId::generate(),
            workload_id: WorkloadId::generate(),
            text: "one\ntwo\nthree".into(),
            submit: false,
            probe: None,
            writer: None,
            agent_pid: None,
            agent_identity: None,
            protected: true,
            approved: true,
            full_access: false,
            approve_only: false,
        };
        let apply = |job: FireJob, choices| {
            let req = Request {
                rule_id: job.rule_id.clone(),
                session_id: job.session_id.clone(),
                review_id: "review".into(),
                action: Action::Apply,
                choices,
                submit: false,
            };
            let pending = PendingReview {
                id: req.review_id.clone(),
                original: None,
                job,
            };
            prepare(&VecDeque::new(), &pending, &req)
                .unwrap()
                .1
                .unwrap()
                .job
        };
        let first = apply(job, vec![Choice::Reject {}, edit("new"), Choice::Accept {}]);
        let retry = apply(
            safety::interrupted(&first),
            vec![Choice::Accept {}, edit("last")],
        );
        assert_eq!(retry.text, "new\nlast");
        assert_eq!(
            retry.audit.unwrap().fields.unwrap(),
            vec![Decision::Rejected, Decision::Edited, Decision::Edited]
        );
    }

    #[test]
    fn validate_whole_selection_without_echoing_invalid_values() {
        for (value, issue) in [
            (" ", Issue::Empty),
            ("a\nb", Issue::Format),
            ("a\tb", Issue::Format),
            ("\u{1b}A", Issue::Format),
            ("token=hidden123456", Issue::Sensitive),
            ("finished", Issue::Trigger),
        ] {
            let (report, _) =
                validate("one", &[edit(value)], false, true, &["FINISHED".into()]).unwrap();
            assert_eq!(report.issue, Some(issue));
            assert_eq!(report.rows[0].issue, Some(issue));
            assert!(report.text.is_none());
        }
        // 길이 상한은 없다 — 긴 줄도 그대로 통과한다.
        let long = "가".repeat(1333);
        let check = |c: &[Choice]| validate("one\ntwo", c, true, true, &[]).unwrap().0;
        assert_eq!(check(&[edit(&long), edit("x")]).issue, None);
        // bytes는 전송 크기(JSON 인코딩)다 — 줄바꿈 하나가 2바이트가 되고 따옴표가 붙는다.
        assert_eq!(check(&[edit(&long), edit("x")]).bytes, 4_004);
        assert_eq!(check(&[edit(&long), Choice::Reject {}]).bytes, 4_001);
        assert_eq!(
            check(&[Choice::Reject {}, Choice::Reject {}]).issue,
            Some(Issue::Empty)
        );
        assert_eq!(
            validate("one", &[Choice::Accept {}], true, false, &[])
                .unwrap()
                .0
                .issue,
            Some(Issue::Submit)
        );
        assert!(validate("one", &[], false, false, &[]).is_err());
    }
    #[test]
    fn preserve_blank_lines_and_block_combined_secrets() {
        let approve = Choice::Accept {};
        let (result, decisions) = validate(
            "a\n\nb\nc",
            &[edit("x"), approve, Choice::Reject {}, Choice::Accept {}],
            false,
            true,
            &[],
        )
        .unwrap();
        assert_eq!(result.text.as_deref(), Some("x\n\nc"));
        assert_eq!(
            decisions,
            vec![
                Decision::Edited,
                Decision::Accepted,
                Decision::Rejected,
                Decision::Accepted
            ]
        );
        let result = validate(
            "a\nb",
            &[edit("password"), edit("hidden")],
            false,
            false,
            &[],
        )
        .unwrap()
        .0;
        assert_eq!(result.issue, Some(Issue::Sensitive));
        assert!(result.text.is_none());
    }

    #[test]
    fn a_long_proposal_still_calibrates_from_its_clipped_event_text() {
        let long = "가".repeat(2_000); // 6,000 bytes — 이벤트에는 잘려 남는다
        let job = FireJob {
            config_version: None,
            correlation_id: uuid::Uuid::new_v4(),
            started: std::time::Instant::now(),
            audit: Some(AutomationAudit {
                fields: None,
                safety: None,
                proposal_id: "proposal".into(),
                submit: false,
                trigger: "manual".into(),
                feedback: None,
                duplicate: None,
            }),
            rule_id: AutomationId::generate(),
            generation: 1,
            decided_at: 0,
            session_id: SessionId::generate(),
            workload_id: WorkloadId::generate(),
            text: long.clone(),
            submit: false,
            probe: None,
            writer: None,
            agent_pid: None,
            agent_identity: None,
            protected: true,
            approved: true,
            full_access: false,
            approve_only: false,
        };
        let make = |change, reason: Option<&str>| AutomationChangedPayload {
            config_version: None,
            event_id: None,
            audit: job.audit.clone(),
            rule_id: job.rule_id.clone(),
            change,
            session_id: Some(job.session_id.clone()),
            reason_code: reason.map(str::to_owned),
            name: None,
            text: Some(clip_for_event(&long)),
            detail: None,
            at_ms: 1,
        };
        // 기록은 최신이 앞 — 검토 대기(오래된 것) 뒤에 승인 결정이 온다.
        let events = VecDeque::from([
            make(AutomationChange::Updated, Some("approved")),
            make(AutomationChange::Paused, Some(AI_APPROVAL)),
        ]);
        let mut rows = vec![Row {
            bytes: long.len() as u32,
            issue: None,
            accepted: 0,
            misses: 0,
            confidence: 50,
        }];
        calibrate(&events, &job, &mut rows);
        assert_eq!((rows[0].accepted, rows[0].misses), (1, 0));
    }

    #[test]
    fn a_review_text_beyond_the_transport_ceiling_is_refused() {
        // 검토 본문은 한 프레임에 실려야 한다 — 전송 상한을 넘는 글만 길이 오류가 된다.
        let over = "가".repeat(11_000); // 33,000 bytes
        let (report, _) = validate("one", &[edit(&over)], false, true, &[]).unwrap();
        assert_eq!(report.issue, Some(Issue::Length));
        assert_eq!(report.rows[0].issue, Some(Issue::Length));
        assert!(report.text.is_none());
        let fits = "가".repeat(10_000); // 30,000 bytes
        let (report, _) = validate("one", &[edit(&fits)], false, true, &[]).unwrap();
        assert_eq!(report.issue, None);
        assert_eq!(report.limit, limits::REVIEW_TEXT_MAX_BYTES as u32);
    }

    #[test]
    fn the_ceiling_counts_encoded_bytes_so_a_quote_dense_body_cannot_overflow_a_frame() {
        // 프레임 상한은 JSON으로 인코딩한 바이트 기준이다. 따옴표는 2바이트가 되므로 원문
        // 16,384바이트짜리 글도 전송 크기는 상한을 넘는다 — 원문 바이트 수로 재면 이 글이
        // 검토 창에 실리다 응답 한 프레임을 넘겨, 저장은 됐는데 화면은 오류를 받는다.
        let over = "\"".repeat(16_384);
        let (report, _) = validate("one", &[edit(&over)], false, true, &[]).unwrap();
        assert_eq!(report.issue, Some(Issue::Length));
        assert_eq!(report.rows[0].issue, Some(Issue::Length));
        assert_eq!(report.rows[0].bytes, 32_770);
        assert!(report.text.is_none());
        // 바로 앞 한 글자는 상한 안이다(따옴표 2개 포함 32,768바이트).
        let fits = "\"".repeat(16_383);
        let (report, _) = validate("one", &[edit(&fits)], false, true, &[]).unwrap();
        assert_eq!(report.issue, None);
        assert_eq!(report.bytes, 32_768);
    }
}
