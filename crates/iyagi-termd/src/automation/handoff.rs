//! Bind a one-shot CLI handoff to one incarnation of an AI rule's target.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Binding {
    pub rule_id: AutomationId,
    daemon_id: String,
    generation: u64,
}

/// Longer than the handoff loop's 2 s pass plus a slow quota probe.
const QUOTA_HOLD_MS: u64 = 10_000;

pub(crate) struct Intent {
    pub goal: String,
    pub writer_exhausted: bool,
    pub commit_note: Option<String>,
}

impl Binding {
    pub fn new(
        state: &DaemonState,
        id: AutomationId,
        source: &SessionId,
        agent: &str,
    ) -> Result<Self, RpcError> {
        let guard = engine();
        if guard
            .as_ref()
            .and_then(|e| e.routes.get(&id))
            .is_some_and(versions::rollout::Route::has_pilot)
        {
            return Err(invalid("finish the rollout before handing off"));
        }
        let rt = guard
            .as_ref()
            .and_then(|e| e.rules.iter().find(|rt| rt.rule.rule_id == id))
            .filter(|rt| {
                rt.rule.status == AutomationStatus::Active && rt.rule.spec.writer.is_some()
            })
            .ok_or_else(|| invalid("AI automation rule is no longer active"))?;
        let target = rt
            .targets
            .iter()
            .find(|t| {
                &t.session_id == source
                    && t.phase != AutomationTargetPhase::Done
                    && t.accepts_agent(&rt.rule.spec, Some(agent))
            })
            .ok_or_else(|| invalid("AI automation target changed"))?;
        Ok(Self {
            rule_id: id,
            generation: target.generation,
            daemon_id: state.daemon_id.clone(),
        })
    }

    fn rule<'a>(&self, state: &DaemonState, engine: &'a mut Engine) -> Option<&'a mut RuleRt> {
        if state.daemon_id != self.daemon_id
            || engine.publishing.as_ref() == Some(&self.rule_id)
            || engine
                .routes
                .get(&self.rule_id)
                .is_some_and(versions::rollout::Route::has_pilot)
        {
            return None;
        }
        engine
            .rules
            .iter_mut()
            .find(|rt| rt.rule.rule_id == self.rule_id)
    }

    pub fn intent(
        &self,
        state: &DaemonState,
        source: &SessionId,
        claim: bool,
    ) -> Result<Option<Intent>, RpcError> {
        let mut guard = engine();
        let rt = guard
            .as_mut()
            .and_then(|e| self.rule(state, e))
            .ok_or_else(|| invalid("AI automation target changed"))?;
        let (rule, t) = bound_target(rt, self.generation, source)
            .ok_or_else(|| invalid("AI automation target changed"))?;
        if rule.status == AutomationStatus::Ended
            || rule.spec.end_at_ms.is_some_and(|end| end <= wall_now_ms())
        {
            return Err(invalid("AI automation target ended"));
        }
        if t.phase == AutomationTargetPhase::Done {
            return Err(invalid("AI automation target ended"));
        }
        let writer_exhausted =
            t.phase == AutomationTargetPhase::Paused && t.reason == Some(AI_QUOTA);
        if rule.status == AutomationStatus::Paused
            || t.in_flight()
            || t.report.as_ref().is_some_and(|r| r.commits.busy())
            || t.handoff_claimed
            || (t.phase == AutomationTargetPhase::Paused && !writer_exhausted)
        {
            return Ok(None);
        }
        let writer = rule
            .spec
            .writer
            .as_ref()
            .ok_or_else(|| invalid("AI automation writer changed"))?;
        t.handoff_claimed = claim;
        Ok(Some(Intent {
            goal: writer.goal.clone(),
            writer_exhausted,
            commit_note: (writer.suggest_commits == Some(true) && rule.spec.submit
                && !matches!(rule.spec.trigger, AutomationTrigger::ManualContext)).then(|| {
                let delegated = writer.delegate_commits == Some(true) && rule.spec.full_access == Some(true);
                let mut note = String::from(if delegated {
                    "Iyagi's AI writer handles local commit approval. Report changed repository-relative paths at completion. Do not stage, commit or push."
                } else {
                    "The user reviews local commits in Iyagi. Leave staging, commits and pushes to them."
                });
                if let Some(report) = &t.report {
                    if let Some(oid) = &report.commits.last_commit {
                        let by = if report.commits.last_by_ai { "AI" } else { "user" };
                        note.push_str(&format!(" Latest local commit ({by} approved): {oid}."));
                    }
                    if report.commits.index_warning {
                        note.push_str(" The Git index update failed. Leave recovery to the user.");
                    }
                    if let Some(p) = report.commits.proposal() {
                        note.push_str(&format!(
                            " A proposal for {} candidate files still awaits review. It is not a commit.",
                            p.count
                        ));
                    }
                }
                note
            }),
        }))
    }

    pub fn writer_exhausted(&self, state: &DaemonState, source: &SessionId) -> bool {
        engine()
            .as_mut()
            .and_then(|e| self.rule(state, e))
            .and_then(|rt| bound_target(rt, self.generation, source))
            .is_some_and(|(_, target)| {
                target.phase == AutomationTargetPhase::Paused && target.reason == Some(AI_QUOTA)
            })
    }

    /// The source is at or below the switch threshold: keep the writer from
    /// starting another turn for a few seconds.
    pub fn hold(&self, state: &DaemonState, source: &SessionId) {
        if let Some((_, t)) = engine()
            .as_mut()
            .and_then(|e| self.rule(state, e))
            .and_then(|rt| bound_target(rt, self.generation, source))
        {
            t.quota_hold_until = state.now_ms().saturating_add(QUOTA_HOLD_MS);
        }
    }

    pub fn release(&self, state: &DaemonState, source: &SessionId) {
        if let Some((_, t)) = engine()
            .as_mut()
            .and_then(|e| self.rule(state, e))
            .and_then(|rt| bound_target(rt, self.generation, source))
        {
            t.handoff_claimed = false;
        }
    }

    pub fn transfer(
        &self,
        state: &Arc<DaemonState>,
        source: &SessionId,
        dest: &SessionId,
        agent: &str,
    ) {
        let mut out = Outbox::default();
        {
            let mut guard = engine();
            let Some(engine) = guard.as_mut() else { return };
            let Some(rt) = self.rule(state, engine) else {
                return;
            };
            move_target(
                rt,
                self.generation,
                source,
                dest,
                agent,
                state.now_ms(),
                &mut out,
            );
            engine.commit(&mut out);
        }
        out.flush(state);
    }
}

fn bound_target<'a>(
    rt: &'a mut RuleRt,
    generation: u64,
    source: &SessionId,
) -> Option<(&'a mut AutomationRule, &'a mut TargetRt)> {
    let target = rt
        .targets
        .iter_mut()
        .chain(&mut rt.parked)
        .find(|t| &t.session_id == source && t.generation == generation)?;
    Some((&mut rt.rule, target))
}

pub(super) fn move_target(
    rt: &mut RuleRt,
    generation: u64,
    source: &SessionId,
    dest: &SessionId,
    agent: &str,
    now: u64,
    out: &mut Outbox,
) {
    let Some((rule, old)) = bound_target(rt, generation, source) else {
        return;
    };
    old.handoff_claimed = false;
    if old.phase == AutomationTargetPhase::Done || rule.status == AutomationStatus::Ended {
        return;
    }
    let mut next = TargetRt::attached(dest.clone(), now, &rule.spec.trigger);
    next.handoff_agent = Some(agent.to_owned());
    next.fires = old.fires;
    next.last_fired_wall = old.last_fired_wall;
    next.report = old.report.take();
    if let Some(report) = &mut next.report {
        report.wait_cursor = None;
        report.commits.invalidate_preview();
    }
    next.ai_sent = std::mem::take(&mut old.ai_sent);
    // The destination has its own output stream.
    for sent in &mut next.ai_sent {
        sent.cursor = None;
    }
    next.stalls = old.stalls;
    next.tree_fingerprint = old.tree_fingerprint;
    // The CLI has the goal and can work on its own. The writer still needs
    // its connection restored before it can compose another instruction.
    if old.phase == AutomationTargetPhase::Paused {
        next.phase = old.phase;
        next.paused_at = old.paused_at;
        next.reason = old.reason;
        next.next_fire_mono = old.next_fire_mono;
        next.detail = old.detail.clone();
    }
    old.finish("ai-transferred");
    if let AutomationTarget::Sessions { session_ids } = &mut rule.spec.target {
        if let Some(id) = session_ids.iter_mut().find(|id| *id == source) {
            *id = dest.clone();
        }
    }
    rule.updated_at_ms = wall_now_ms();
    out.event(
        rule,
        AutomationChange::Updated,
        Some(dest),
        Some("ai-transferred"),
        None,
    );
    out.persist_rule(rule);
    let selected = matches!(rule.spec.target, AutomationTarget::Sessions { .. });
    rt.targets
        .retain(|t| &t.session_id != dest && (!selected || &t.session_id != source));
    rt.parked
        .retain(|t| &t.session_id != dest && (!selected || &t.session_id != source));
    rt.targets.push(next);
}

/// No output, typing or daemon input for `quiet_ms`.
pub(crate) fn screen_quiet(state: &DaemonState, session: &SessionId, quiet_ms: u64) -> bool {
    watches()
        .as_mut()
        .and_then(|w| w.get_mut(session))
        .is_some_and(|w| {
            [w.last_output_ms, w.last_user_input_ms, w.last_injected_ms]
                .into_iter()
                .flatten()
                .max()
                .is_none_or(|at| state.now_ms().saturating_sub(at) >= quiet_ms)
        })
}

pub(crate) fn input_clear(state: &DaemonState, session: &SessionId) -> bool {
    watches()
        .as_mut()
        .and_then(|w| w.get_mut(session))
        .is_some_and(|w| {
            decide::guard(
                &GuardFacts {
                    user_input_at: w.last_user_input_ms,
                    line_dirty: w.line_dirty,
                    approval_requested: w.approval_requested_ms.is_some(),
                    agent_busy: w.agent_status.as_deref().is_some_and(screen::agent_working),
                    screen_block: w.screen_block(),
                    last_fired: w.last_injected_ms,
                    ..GuardFacts::default()
                },
                state.now_ms(),
            )
            .is_none()
        })
}
