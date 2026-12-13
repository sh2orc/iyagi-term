import type { AutomationRolloutDecision as Assessment } from "../../generated/AutomationRolloutDecision";
import type { AutomationRolloutReason as Reason } from "../../generated/AutomationRolloutReason";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import type { AutomationAiConfig } from "../../generated/AutomationAiConfig";
import type { AutomationVersionRequest } from "../../generated/AutomationVersionRequest";
import type { AutomationVersions } from "../../generated/AutomationVersions";
import { aiConnectionError, automationSpecError } from "../automation/automationSpec";
import { validSafety } from "../automation/executionSafety";
import { validPolicy } from "../automation/rolloutPolicy";
import { auditText } from "../automation/auditMask";
import { RpcClientError } from "./client";

export type MockBook = AutomationVersions & { snapshots: Record<number, AutomationSpec>; approvedAt?: number; lastOperation?: string };

function fail(reason: string): never {
  throw new RpcClientError("INVALID_ARGUMENT", "Version operation failed", false, { reason_code: reason });
}

// Mirror the daemon gate for browser fixtures. Only live window counts enter this comparison.
function assess(d: Assessment, rule: AutomationRule): Reason {
  const { candidate: a, control: b, policy: p } = d;
  if (a.errors >= d.max_errors) return "errors";
  if (a.rejected >= d.max_rejections) return "rejections";
  if (rule.status !== "active") return "paused";
  if (d.elapsed_seconds < d.observe_seconds) return "observing";
  if (rule.targets.some(t => t.in_flight || t.review_status === "pending" || t.review_status === "partial")) return "pending";
  const n = a.approved + a.rejected, m = b.approved + b.rejected;
  if (Math.min(n, m) < p.min_samples) return "samples";
  const totalA = a.executed + a.errors, totalB = b.executed + b.errors;
  if (100 * a.approved < p.min_approval_pct * n) return "approval";
  if (100 * a.errors > p.max_error_pct * totalA) return "error";
  if (100 * a.rejected > p.max_rejection_pct * n) return "rejection";
  if (100 * (b.approved * n - a.approved * m) > p.max_approval_drop_pp * n * m) return "control_approval";
  if (100 * (a.rejected * m - b.rejected * n) > p.max_rejection_increase_pp * n * m) return "control_rejection";
  if (!totalA || !totalB) return "outcomes";
  if (100 * (a.errors * totalB - b.errors * totalA) > p.max_error_increase_pp * totalA * totalB) return "control_error";
  return a.executed ? "passed" : "outcomes";
}

// Development transport only. The real daemon owns validation and storage.
export function mockVersions(books: Map<string, MockBook>, request: AutomationVersionRequest,
  rules: AutomationRule[], config: AutomationAiConfig | null, uuid: () => string,
  changed: (rule: AutomationRule, change: "updated" | "created") => void): AutomationVersions {
  const key = request.rule_id ?? "new";
  const rule = rules.find(r => r.rule_id === key);
  if (request.rule_id && !rule?.spec.writer) fail("version_conflict");
  const current = structuredClone(rule?.spec ?? null);
  if (current?.writer && !current.writer.policy && config) {
    current.writer.policy = { base_url: config.base_url, model: config.model, threshold: "risky" };
  }
  const book: MockBook = structuredClone(books.get(key) ?? {
    rule_id: request.rule_id ?? null, current, draft: null, stage: null, rollback_from: null,
    active_version: null, rollout: null, candidate_policy: null, metrics: [], snapshots: {}, history: [], stale: false, revision: uuid(),
  });
  const operation = ["canary","stop","revert","promote"].includes(request.action) ? JSON.stringify(request) : undefined;
  let action = operation && operation === book.lastOperation ? "read" : request.action;
  if (JSON.stringify(current) !== JSON.stringify(book.current)) {
    book.current = current;
    book.stale = !!book.draft;
    book.revision = uuid();
  }
  if (action !== "read" && request.revision !== book.revision) fail("version_conflict");
  const now = Date.now();
  const pilot = book.rollout;
  const rolling = pilot && (pilot.phase === "observing" || pilot.phase === "stopped");
  if (action !== "read" && rolling && !["stop","promote","revert"].includes(action)) fail("rollout_active");
  const decision = book.history[0]?.decision;
  const automatic = !!(decision && rule && pilot?.plan.auto && action === "read" && pilot.phase === "observing");
  if (automatic && decision && rule && pilot) {
    decision.elapsed_seconds = Math.floor((now - pilot.started_at_ms) / 1000);
    decision.at_ms = now;
    decision.reason = assess(decision, rule);
    if (decision.reason === "passed") action = "promote";
    else if (!["paused","samples","pending","observing","outcomes"].includes(decision.reason)) {
      pilot.stop_reason = "policy";
      action = "revert";
    }
  }
  if (pilot?.phase === "observing") pilot.ready = !pilot.plan.auto && now >= pilot.started_at_ms + pilot.plan.observe_seconds * 1000
    && book.metrics.some(m => m.version === pilot.candidate && m.executed > 0);
  if (action === "stop" || action === "promote" || action === "revert") {
    if (!pilot || !rule || book.draft || pilot.phase === "rolled_back" || (!rolling && action !== "revert")) fail("version_conflict");
    if (action === "promote" && !automatic && !pilot.ready) fail("rollout_wait");
    if (action === "promote" && rule.targets.some(t => t.in_flight || t.review_status === "pending" || t.review_status === "partial")) fail("version_busy");
    const undoPromotion = pilot.phase === "promoted";
    pilot.phase = action === "stop" ? "stopped" : action === "promote" ? "promoted" : "rolled_back";
    if (decision && decision.phase !== "promoted") {
      decision.phase = pilot.phase;
      if (!automatic) decision.reason = "manual";
      decision.at_ms = now;
    }
    pilot.ready = false;
    pilot.changed_at_ms = now;
    if (action === "stop") pilot.stop_reason = "manual";
    book.active_version = action === "promote" ? pilot.candidate : pilot.stable;
    book.current = book.snapshots[book.active_version];
    rule.spec = structuredClone(book.current);
    for (const target of rule.targets.filter(t => undoPromotion || pilot.plan.sessions.includes(t.session_id))) {
      if (target.phase === "done" || target.review_status === "partial") continue;
      target.phase = action === "stop" ? "held" : "watching";
      target.reason_code = action === "stop" ? "rollout-stopped" : null;
      delete target.safety;
      delete target.review_id;
      delete target.pending_text;
      delete target.review_status;
    }
    changed(rule, "updated");
  } else if (action === "save" || action === "rollback") {
    const spec = action === "save" ? request.spec : book.snapshots[request.version!];
    if (!spec?.writer?.policy || (action === "rollback" && (book.draft || request.version === book.active_version))) fail("version_conflict");
    if (spec.writer.policy.safety && !validSafety(spec.writer.policy.safety)) fail("version_safety");
    if (auditText(JSON.stringify(spec)) === "[redacted]" || /[@?#]/.test(spec.writer.policy.base_url + (spec.writer.policy.fallback?.base_url ?? ""))) fail("version_sensitive");
    book.draft = structuredClone(spec);
    book.stale = false;
    book.stage = "draft";
    book.rollback_from = request.version ?? null;
  } else if (action === "discard") {
    book.stale = false;
    book.draft = book.rollback_from = book.stage = null;
  } else if (action !== "read") {
    const spec = book.draft;
    if (!spec?.writer?.policy || !book.stage || book.stale) fail("version_conflict");
    const { fallback, base_url, model, timeout_secs } = spec.writer.policy;
    if (!config || aiConnectionError(spec.writer.policy) ||
        (timeout_secs != null && (!Number.isInteger(timeout_secs) || timeout_secs < 1 || timeout_secs > 120)) ||
        (fallback && (aiConnectionError(fallback) || (fallback.base_url === base_url && fallback.model === model)))) fail("version_provider");
    if (automationSpecError(spec) || !spec.protected) fail("version_rule");
    if (action === "validate" && book.stage === "draft") book.stage = "validated";
    else if (action === "compare" && book.stage === "validated") book.stage = "compared";
    else if (action === "approve" && book.stage === "compared") {
      book.stage = "approved";
      book.approvedAt = now;
    } else if ((action === "publish" || action === "canary") && book.stage === "approved" && book.approvedAt != null) {
      if (rule?.spec.writer?.policy && JSON.stringify(current) === JSON.stringify(spec)) fail("version_unchanged");
      if (!rule && rules.filter(r => r.status !== "ended").length >= 32) fail("automation_rule_limit");
      if (rule?.targets.some(t => t.in_flight || t.review_status === "pending" || t.review_status === "partial")) fail("version_busy");
      if (current?.protected && !book.history.length) {
        book.snapshots[0] = current;
        book.history.push({ version: 0, published_at_ms: rule!.updated_at_ms, approved_at_ms: null, rollback_from: null });
      }
      const version = (book.history[0]?.version ?? 0) + 1;
      book.snapshots[version] = spec;
      book.history.unshift({ version, published_at_ms: now, approved_at_ms: book.approvedAt, rollback_from: book.rollback_from });
      if (action === "canary") {
        const plan = request.plan;
        if (!rule || !rule.spec.writer?.policy || book.active_version == null ||
          JSON.stringify({...spec, writer: current?.writer}) !== JSON.stringify(current)) fail("rollout_scope");
        const eligible = rule.targets.filter(t => t.phase !== "done");
        if (!plan || !plan.sessions.length || plan.sessions.length > 3 || plan.sessions.length >= eligible.length ||
          plan.sessions.some(id => !eligible.some(t => t.session_id === id)) ||
          new Set(plan.sessions).size !== plan.sessions.length || plan.observe_seconds < 1 || plan.observe_seconds > 86400 ||
          [plan.max_errors, plan.max_rejections].some(n => n < 1 || n > 20)) fail("rollout_plan");
        if (plan.auto) {
          const auto = plan.auto;
          if (!validPolicy(auto)) fail("rollout_auto");
          const empty = (version: number) => ({version, approved: 0, rejected: 0, executed: 0, errors: 0});
          book.history[0].decision = { policy: auto, observe_seconds: plan.observe_seconds, elapsed_seconds: 0,
            max_errors: plan.max_errors, max_rejections: plan.max_rejections, candidate: empty(version),
            control: empty(book.active_version), reason: "observing", phase: "observing", at_ms: now };
        }
        book.rollout = { stable: book.active_version, candidate: version, plan, started_at_ms: now,
          changed_at_ms: now, phase: "observing", ready: false, stop_reason: null };
      } else {
        book.active_version = version;
        book.rollout = null;
      }
      if (book.history.length > 20) delete book.snapshots[book.history.splice(book.history.at(-1)?.version === book.active_version ? -2 : -1, 1)[0].version];
      book.metrics = book.history.map(h => book.metrics.find(m => m.version === h.version)
        ?? {version: h.version, approved: 0, rejected: 0, executed: 0, errors: 0});
      const saved: AutomationRule = rule ?? { rule_id: uuid(), status: "paused", spec, created_at_ms: now, updated_at_ms: now, targets: [] };
      saved.spec = structuredClone(book.snapshots[book.active_version!]);
      if (saved.spec.trigger.kind === "manual_context") Object.assign(saved, { rule_revision: uuid() });
      saved.updated_at_ms = now;
      if (action === "publish") saved.targets = [];
      if (!rule) rules.push(saved);
      book.current = saved.spec;
      book.rule_id = saved.rule_id;
      book.draft = book.rollback_from = book.stage = null;
      books.delete(key);
      changed(saved, rule ? "updated" : "created");
    } else fail("version_conflict");
  }
  if (action !== "read") { book.revision = uuid(); book.lastOperation = operation; }
  book.candidate_policy = book.rollout ? book.snapshots[book.rollout.candidate]?.writer?.policy ?? null : null;
  books.set(book.rule_id ?? "new", book);
  const { snapshots: _, approvedAt: _time, lastOperation: _op, ...result } = book;
  return structuredClone(result);
}
