//! One scheduler slot per rule. Only the writer varies between cohorts.
//! Counters for the safety gate are independent of audit retention.
mod automatic;
use super::*;
pub(crate) use automatic::drive;
pub(super) use automatic::still_valid;
use term_contracts::automation::AutomationRolloutReason as Reason;
use term_contracts::automation::{
    AutomationRollout as Rollout, AutomationRolloutPhase as Phase, AutomationRolloutPlan as Plan,
    AutomationVersionMetrics as Metrics, AutomationWriter,
};

pub(crate) struct Route {
    active: u32,
    pilot: Option<Rollout>,
    writer: Option<AutomationWriter>,
    since: std::time::Instant,
    observed: Metrics,
    control: Metrics,
    breach: Option<Reason>,
    retry_after: Option<std::time::Instant>,
}

impl Route {
    fn from_book(book: &Book) -> Option<Self> {
        let active = book.active()?;
        let pilot = book
            .rollout
            .clone()
            .filter(|p| matches!(p.phase, Phase::Observing | Phase::Stopped));
        let writer = pilot
            .as_ref()
            .and_then(|p| book.snapshot(p.candidate))
            .and_then(|s| s.writer.clone());
        Some(Self {
            active,
            pilot,
            writer,
            since: std::time::Instant::now(),
            observed: Metrics::default(),
            control: Metrics::default(),
            breach: None,
            retry_after: None,
        })
    }

    pub(crate) fn annotate(&self, rule: &mut AutomationRule) {
        for target in &mut rule.targets {
            target.config_version = Some(self.version(Some(&target.session_id)));
            if self.selected(&target.session_id)
                && !self.running()
                && target.phase != AutomationTargetPhase::Done
                && target.review_status != Some(AutomationReviewStatus::Partial)
            {
                target.phase = AutomationTargetPhase::Held;
                target.reason_code = Some("rollout-stopped".into());
                target.next_fire_at_ms = None;
            }
        }
    }

    pub(crate) fn accepts(&self, job: &FireJob) -> bool {
        job.config_version == Some(self.version(Some(&job.session_id)))
            && (!self.selected(&job.session_id) || self.running())
    }

    pub(crate) fn selected(&self, session: &SessionId) -> bool {
        self.pilot
            .as_ref()
            .is_some_and(|p| p.plan.sessions.contains(session))
    }

    pub(crate) fn running(&self) -> bool {
        self.pilot
            .as_ref()
            .is_some_and(|p| p.phase == Phase::Observing)
    }

    pub(crate) fn has_pilot(&self) -> bool {
        self.pilot.is_some()
    }

    pub(in crate::automation) fn version(&self, session: Option<&SessionId>) -> u32 {
        self.pilot
            .as_ref()
            .filter(|p| session.is_some_and(|s| p.plan.sessions.contains(s)))
            .map_or(self.active, |p| p.candidate)
    }

    pub(crate) fn candidate(&self, rule: &AutomationRule) -> Option<AutomationRule> {
        if !self.running() {
            return None;
        }
        let mut spec = rule.clone();
        spec.spec.writer = Some(self.writer.clone()?);
        Some(spec)
    }

    fn ready(&self) -> bool {
        self.pilot.as_ref().is_some_and(|p| {
            p.plan.auto.is_none()
                && p.phase == Phase::Observing
                && self.since.elapsed().as_secs() >= u64::from(p.plan.observe_seconds)
                && self.observed.executed > 0
                && !HISTORY_PENDING.load(Ordering::Acquire)
        })
    }
}

impl Book {
    pub(super) fn active(&self) -> Option<u32> {
        self.active_version
            .or_else(|| self.history.last().map(|s| s.meta.version))
    }

    pub(super) fn snapshot(&self, version: u32) -> Option<&AutomationSpec> {
        self.history
            .iter()
            .find(|s| s.meta.version == version)
            .map(|s| &s.spec)
    }

    pub(super) fn sync(&mut self, id: &AutomationId) {
        let guard = engine();
        let Some(e) = guard.as_ref() else {
            return;
        };
        let Some(route) = e.routes.get(id) else {
            return;
        };
        let Some(p) = &route.pilot else {
            return;
        };
        if self
            .rollout
            .as_ref()
            .is_none_or(|stored| stored.candidate != p.candidate)
        {
            return;
        }
        self.rollout = Some(Rollout {
            ready: route.ready(),
            ..p.clone()
        });
        if let Some(d) = e
            .rules
            .iter()
            .find(|rt| &rt.rule.rule_id == id)
            .and_then(|rt| route.decision(rt))
        {
            if let Some(snapshot) = self.history.last_mut() {
                snapshot.meta.decision = Some(d);
            }
        }
    }
}

// A count limit may have been checkpointed just before the daemon exited.
// The persisted rule is still the baseline. Finish only the routing change,
// preserving the breach evidence and invalidating pre-restart requests.
fn recover(book: &mut Book) -> bool {
    let active = book.active();
    let Some(pilot) = book.rollout.as_mut() else {
        return false;
    };
    if pilot.phase == Phase::Observing {
        stop(pilot, "restart");
        book.finish_decision(Some(Reason::Restart));
    } else if pilot.phase == Phase::Stopped
        && pilot.plan.auto.is_some()
        && active == Some(pilot.stable)
        && matches!(
            pilot.stop_reason.as_deref(),
            Some("errors" | "rejections" | "policy")
        )
    {
        pilot.phase = Phase::RolledBack;
        pilot.changed_at_ms = wall_now_ms();
        book.finish_decision(None);
    } else {
        return false;
    }
    book.token = uuid::Uuid::new_v4().to_string();
    book.last_operation = None;
    true
}

pub(crate) fn restore(state: &DaemonState, id: &AutomationId) -> Result<Option<Route>, RpcError> {
    let Some(raw) = state
        .storage
        .automation_versions(Some(id))
        .map_err(unavailable)?
    else {
        return Ok(None);
    };
    let mut book: Book = serde_json::from_str(&raw).map_err(unavailable)?;
    if recover(&mut book) {
        state
            .storage
            .save_automation_versions(
                Some(id.clone()),
                serde_json::to_string(&book).map_err(unavailable)?,
                None,
            )
            .map_err(unavailable)?;
    }
    Ok(Route::from_book(&book))
}

fn stop(p: &mut Rollout, reason: &str) {
    p.phase = Phase::Stopped;
    p.ready = false;
    p.stop_reason = Some(reason.into());
    p.changed_at_ms = wall_now_ms();
}

fn record(m: &mut Metrics, event: &AutomationChangedPayload) -> bool {
    match (event.change, event.reason_code.as_deref()) {
        (AutomationChange::Fired, _) => m.executed += 1,
        (AutomationChange::Failed, _)
        | (AutomationChange::Paused, Some(AI_AUTH | AI_REJECTED | AI_MAX_TOKENS | AI_QUOTA)) => {
            m.errors += 1
        }
        (AutomationChange::Updated, Some("approved")) => m.approved += 1,
        (AutomationChange::Updated, Some("rejected")) => m.rejected += 1,
        _ => return false,
    }
    true
}

pub(super) fn metrics(id: Option<&AutomationId>, history: &[Snapshot]) -> Vec<Metrics> {
    let Some(id) = id else {
        return vec![];
    };
    let mut rows: Vec<_> = history
        .iter()
        .rev()
        .map(|s| Metrics {
            version: s.meta.version,
            ..Metrics::default()
        })
        .collect();
    let events = engine().as_ref().map(|e| e.history.clone());
    if let Some(events) = events {
        for event in events.iter().filter(|e| &e.rule_id == id) {
            if let Some(row) = rows
                .iter_mut()
                .find(|row| Some(row.version) == event.config_version)
            {
                record(row, event);
            }
        }
    }
    rows
}

fn cancel(engine: &mut Engine, id: &AutomationId, sessions: &[SessionId], stopped: bool) {
    if let Some(rt) = engine.rules.iter_mut().find(|r| &r.rule.rule_id == id) {
        for t in rt
            .targets
            .iter_mut()
            .chain(&mut rt.parked)
            .filter(|t| sessions.contains(&t.session_id))
        {
            t.fire_now = false;
            if t.in_flight() {
                t.fire_state = FireState::Cancelled;
            }
            if t.phase == AutomationTargetPhase::Done || t.partial.is_some() {
                continue;
            }
            t.safety = None;
            t.pending = None;
            t.review = None;
            t.detail = None;
            t.last_failure = None;
            t.next_fire_mono = None;
            t.phase = if stopped {
                AutomationTargetPhase::Held
            } else {
                AutomationTargetPhase::Watching
            };
            t.reason = stopped.then_some("rollout-stopped");
            // Do not replay an outstanding trigger or clear the send budget.
            t.clock.phrase_hit_at = None;
            t.clock.reviewed_at = Some(t.clock.attached_at.max(t.paused_at));
        }
    }
    engine
        .drafted
        .retain(|s, (owner, _)| owner != id || !sessions.contains(s));
}

pub(crate) fn observe(engine: &mut Engine, out: &mut Outbox) {
    for job in &mut out.fires {
        if let Some(route) = engine.routes.get(&job.rule_id) {
            job.config_version = Some(route.version(Some(&job.session_id)));
        }
    }
    for event in &mut out.events {
        let Some(route) = engine.routes.get_mut(&event.rule_id) else {
            continue;
        };
        let Some(session) = event.session_id.as_ref() else {
            continue;
        };
        let version = *event
            .config_version
            .get_or_insert_with(|| route.version(Some(session)));
        let Some(p) = route.pilot.as_mut().filter(|p| p.phase == Phase::Observing) else {
            continue;
        };
        if p.candidate != version {
            if p.stable == version && p.plan.auto.is_some() && record(&mut route.control, event) {
                out.checkpoints.insert(event.rule_id.clone());
            }
            continue;
        }
        if !record(&mut route.observed, event) {
            continue;
        }
        if p.plan.auto.is_some() {
            out.checkpoints.insert(event.rule_id.clone());
        }
        let reason = if route.observed.errors >= p.plan.max_errors {
            "errors"
        } else if route.observed.rejected >= p.plan.max_rejections {
            "rejections"
        } else {
            continue;
        };
        stop(p, reason);
        if p.plan.auto.is_some() {
            route.breach = Some(if reason == "errors" {
                Reason::Errors
            } else {
                Reason::Rejections
            });
        }
        out.checkpoints.insert(event.rule_id.clone());
        let sessions = p.plan.sessions.clone();
        cancel(engine, &event.rule_id, &sessions, true);
    }
}

// Called under PERSIST_WRITER. A late flush must never overwrite a newer release.
pub(crate) fn checkpoint(state: &DaemonState, id: AutomationId) -> Result<(), RpcError> {
    let Some(raw) = state
        .storage
        .automation_versions(Some(&id))
        .map_err(unavailable)?
    else {
        return Ok(());
    };
    let mut book: Book = serde_json::from_str(&raw).map_err(unavailable)?;
    if book
        .rollout
        .as_ref()
        .is_some_and(|p| p.phase == Phase::Observing)
    {
        book.sync(&id);
        state
            .storage
            .save_automation_versions(
                Some(id),
                serde_json::to_string(&book).map_err(unavailable)?,
                None,
            )
            .map_err(unavailable)?;
    }
    Ok(())
}

pub(super) fn start(
    book: &mut Book,
    rule: &AutomationRule,
    version: u32,
    plan: Plan,
    live: &[Live],
) -> Result<(), RpcError> {
    let stable = book.active_version.ok_or_else(|| issue("rollout_scope"))?;
    let mut candidate = book.snapshot(version).ok_or_else(conflict)?.clone();
    let old = &rule.spec;
    if !managed(old)
        || old.protected != Some(true)
        || candidate
            .writer
            .as_ref()
            .and_then(|w| w.continuous)
            .unwrap_or(false)
            != old
                .writer
                .as_ref()
                .and_then(|w| w.continuous)
                .unwrap_or(false)
    {
        return Err(issue("rollout_scope"));
    }
    candidate.writer = old.writer.clone();
    if candidate != *old {
        return Err(issue("rollout_scope"));
    }
    let eligible: HashSet<_> = live
        .iter()
        .filter(|l| {
            l.mode == LaunchMode::Shell
                && agent_matches(&old.agents, l.agent.as_deref())
                && match &old.target {
                    AutomationTarget::All => true,
                    AutomationTarget::Sessions { session_ids } => {
                        session_ids.contains(&l.session_id)
                    }
                }
        })
        .map(|l| &l.session_id)
        .collect();
    if plan.auto.is_some_and(|p| !automatic::valid(p)) {
        return Err(issue("rollout_auto"));
    }
    if !(1..=3).contains(&plan.sessions.len())
        || plan.sessions.len() >= eligible.len()
        || plan.sessions.iter().collect::<HashSet<_>>().len() != plan.sessions.len()
        || plan.sessions.iter().any(|s| !eligible.contains(s))
        || !(1..=86400).contains(&plan.observe_seconds)
        || !(1..=20).contains(&plan.max_errors)
        || !(1..=20).contains(&plan.max_rejections)
    {
        return Err(issue("rollout_plan"));
    }
    let now = wall_now_ms();
    book.rollout = Some(Rollout {
        stable,
        candidate: version,
        plan,
        started_at_ms: now,
        changed_at_ms: now,
        phase: Phase::Observing,
        ready: false,
        stop_reason: None,
    });
    book.initial_decision();
    Ok(())
}

pub(super) fn transition(
    state: &Arc<DaemonState>,
    mut book: Book,
    rule: AutomationRule,
    action: Action,
    automatic: bool,
) -> Result<AutomationVersions, RpcError> {
    let p = book.rollout.as_mut().ok_or_else(conflict)?;
    let active = match (action, p.phase) {
        (Action::Stop, Phase::Observing) => {
            stop(p, "manual");
            p.stable
        }
        (Action::Revert, Phase::Observing | Phase::Stopped | Phase::Promoted) => {
            p.phase = Phase::RolledBack;
            p.stable
        }
        (Action::Promote, Phase::Observing) => {
            if automatic != p.plan.auto.is_some() || (!automatic && !p.ready) {
                return Err(issue("rollout_wait"));
            }
            p.phase = Phase::Promoted;
            p.candidate
        }
        _ => return Err(conflict()),
    };
    p.ready = false;
    p.changed_at_ms = wall_now_ms();
    let manual = !automatic && p.stop_reason.as_deref().is_none_or(|r| r == "manual");
    book.finish_decision(manual.then_some(Reason::Manual));
    book.active_version = Some(active);
    let spec = book.snapshot(active).ok_or_else(conflict)?.clone();
    safe(&spec)?;
    let live = live_terminals(state);
    if action == Action::Promote {
        validate(&spec, &live)?;
        if !writer::configured(state) {
            return Err(issue("version_provider"));
        }
    }
    let saved = publish(state, Some(rule), spec, &book, &live, action)?;
    Ok(view(book, Some(saved.rule_id), Some(saved.spec)))
}

pub(super) fn install(engine: &mut Engine, id: &AutomationId, book: &Book, action: Action) {
    let reverting_full =
        action == Action::Revert && engine.routes.get(id).is_some_and(|r| !r.has_pilot());
    if let Some(route) = Route::from_book(book) {
        engine.routes.insert(id.clone(), route);
    }
    if let Some(p) = &book.rollout {
        if reverting_full {
            let sessions: Vec<_> = engine
                .rules
                .iter()
                .filter(|rt| &rt.rule.rule_id == id)
                .flat_map(|rt| rt.targets.iter().chain(&rt.parked))
                .filter(|t| t.pending.is_some() || t.fire_now)
                .map(|t| t.session_id.clone())
                .collect();
            cancel(engine, id, &sessions, false);
        } else if matches!(action, Action::Stop | Action::Revert) {
            cancel(engine, id, &p.plan.sessions, action == Action::Stop);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pilot(session: &SessionId) -> Route {
        Route {
            active: 1,
            writer: None,
            since: std::time::Instant::now(),
            observed: Metrics::default(),
            control: Metrics::default(),
            breach: None,
            retry_after: None,
            pilot: Some(Rollout {
                plan: Plan {
                    auto: None,
                    sessions: vec![session.clone()],
                    observe_seconds: 60,
                    max_errors: 2,
                    max_rejections: 1,
                },
                phase: Phase::Observing,
                stable: 1,
                candidate: 2,
                started_at_ms: 1,
                changed_at_ms: 1,
                stop_reason: None,
                ready: false,
            }),
        }
    }

    #[test]
    fn recover_finishes_a_latched_automatic_stop_only_once() {
        let mut p = pilot(&SessionId::generate()).pilot.unwrap();
        p.plan.auto = Some(term_contracts::automation::AutomationRolloutPolicy {
            min_samples: 10,
            min_approval_pct: 90,
            max_error_pct: 5,
            max_rejection_pct: 10,
            max_approval_drop_pp: 5,
            max_error_increase_pp: 3,
            max_rejection_increase_pp: 5,
        });
        stop(&mut p, "rejections");
        let mut book = Book {
            active_version: Some(p.stable),
            rollout: Some(p),
            last_operation: Some("prior".into()),
            ..Book::default()
        };
        assert!(recover(&mut book));
        assert!(!recover(&mut book));
        assert!(book.last_operation.is_none());
        assert_eq!(book.active(), Some(1));
        assert!(!Route::from_book(&book).unwrap().has_pilot());
        let p = book.rollout.as_mut().unwrap();
        assert_eq!(p.phase, Phase::RolledBack);
        stop(p, "manual");
        assert!(!recover(&mut book));
    }

    #[test]
    fn elapsed_time_and_success_are_both_required() {
        let mut route = pilot(&SessionId::generate());
        route.observed.executed = 1;
        assert!(!route.ready());
        route.since -= Duration::from_secs(61);
        assert!(route.ready());
        route.observed.executed = 0;
        assert!(!route.ready());
    }

    #[test]
    fn auto_stop_counts_only_candidate_failures_and_latches_once() {
        let id = AutomationId::generate();
        let selected = SessionId::generate();
        let mut engine = Engine::default();
        engine.routes.insert(id.clone(), pilot(&selected));
        let mut out = Outbox::default();
        for session in [
            SessionId::generate(),
            selected.clone(),
            selected.clone(),
            selected,
        ] {
            out.events.push(AutomationChangedPayload {
                rule_id: id.clone(),
                session_id: Some(session),
                change: AutomationChange::Failed,
                reason_code: Some(AI_ERROR.into()),
                text: None,
                name: None,
                detail: None,
                at_ms: 0,
                audit: None,
                event_id: None,
                config_version: None,
            });
        }
        observe(&mut engine, &mut out);
        assert_eq!(out.events[0].config_version, Some(1));
        assert_eq!(out.events[1].config_version, Some(2));
        assert_eq!(engine.routes[&id].observed.errors, 2);
        assert!(!engine.routes[&id].running());
        assert_eq!(out.checkpoints.len(), 1);
        assert_eq!(
            engine.routes[&id]
                .pilot
                .as_ref()
                .unwrap()
                .stop_reason
                .as_deref(),
            Some("errors")
        );
    }
}
