import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { SafetyFields } from "./SafetyFields";
import { policySummary, validSafety } from "./executionSafety";
import type { AutomationSafetyPolicy } from "../../generated/AutomationSafetyPolicy";
import { DecisionReport } from "./AutomaticRollout";
import { safeDecision } from "./rolloutPolicy";
import { RolloutEditor, RolloutStatus, VersionMetrics } from "./RolloutControls";
import type { AutomationRolloutPlan } from "../../generated/AutomationRolloutPlan";
import type { AutomationPolicy } from "../../generated/AutomationPolicy";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import type { AutomationVersionAction as Action } from "../../generated/AutomationVersionAction";
import type { AutomationVersions as Book } from "../../generated/AutomationVersions";
import { useI18n } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { commitOptions, specCommitsEnabled, triggerSummary } from "./automationSpec";
import { auditText, isRedactedGoal } from "./auditMask";
import type { AutomationPageClient } from "./AutomationPage";
import { refreshIfCurrent } from "./automationStore";

export type VersionImport = { id: string | null; spec: AutomationSpec; opener?: HTMLElement; onSaved: () => void };
const next = { draft: "validate", validated: "compare", compared: "approve", approved: "publish" } as const;
const failures = ["version_safety", "rollout_auto", "rollout_stop_unsaved", "rollout_wait", "rollout_active", "rollout_scope", "rollout_plan", "version_provider", "version_sensitive", "version_rule", "version_conflict",
  "version_busy", "version_target", "version_protection", "version_unchanged", "automation_rule_limit"];
const thresholds = ["risky", "submit", "always"] as const;

function startingSpec(policy: AutomationPolicy): AutomationSpec {
  return {
    name: "", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
    text: "", writer: { goal: "", policy }, submit: false, protected: true, max_fires: 1,
    pause_on_user_input: true,
  };
}

function fields(spec: AutomationSpec | null) {
  if (!spec) return {};
  const policy = spec.writer?.policy;
  return {
    name: spec.name, priority: spec.priority ?? 0,
    target: spec.target.kind === "all" ? "all" : spec.target.session_ids.join(", "),
    agents: spec.agents == null ? "any" : spec.agents.length ? spec.agents.join(", ") : "ai",
    trigger: JSON.stringify(spec.trigger), goal: spec.writer?.goal, provider: policy?.base_url,
    timeout: policy?.timeout_secs ?? 120, fallbackUrl: policy?.fallback?.base_url,
    fallbackModel: policy?.fallback?.model,
    safety: policy?.safety ? JSON.stringify(policy.safety) : null,
    model: policy?.model, threshold: policy?.threshold, submit: spec.submit, protected: !!spec.protected,
    continuous: !!spec.writer?.continuous, max: spec.max_fires, stop: spec.stop_phrase,
    suggestCommits: !spec.full_access && specCommitsEnabled(spec),
    fullAccess: !!spec.full_access, delegateCommits: !!spec.full_access && specCommitsEnabled(spec),
    stall: spec.stall_limit, end: spec.end_at_ms ? new Date(spec.end_at_ms).toISOString() : null,
  };
}

function Comparison({ before, after }: { before: AutomationSpec | null; after: AutomationSpec }) {
  const { t } = useI18n();
  const old: Record<string, unknown> = fields(before);
  function show(key: string, value: unknown) {
    if (value == null || value === "") return "—";
    if (key === "safety") return policySummary(JSON.parse(String(value)) as AutomationSafetyPolicy, t);
    if (key === "trigger") return auditText(triggerSummary(JSON.parse(String(value)), t));
    if (typeof value === "boolean") return t(value ? "automation.ver.yes" : "automation.ver.no");
    if (key === "threshold" || (key === "agents" && ["ai", "any"].includes(String(value))) ||
      (key === "target" && value === "all")) return t(`automation.ver.value.${value}`);
    return auditText(String(value));
  }
  const changes = Object.entries(fields(after)).filter(([key, value]) => (old[key] ?? null) !== (value ?? null));
  return <section aria-label={t("automation.ver.diff")} className="version-diff">
    <h3>{t("automation.ver.diff")}</h3>
    {!changes.length && <p>{t("automation.ver.same")}</p>}
    <dl>{changes.map(([key, value]) => <div key={key}>
      <dt>{t(`automation.ver.field.${key}`)}</dt>
      <dd><span>{t("automation.ver.before")}</span> {show(key, old[key])}</dd>
      <dd><strong>{t("automation.ver.after")}</strong> {show(key, value)}</dd>
    </div>)}</dl>
  </section>;
}

export function VersionPanel({ client, rules, incoming, labelFor, initiallyOpen = false }: {
  initiallyOpen?: boolean;
  client: AutomationPageClient; rules: AutomationRule[]; incoming?: VersionImport; labelFor: (id: string) => string;
}) {
  const { t } = useI18n();
  const root = useRef<HTMLDetailsElement>(null);
  const opener = useRef<HTMLElement>();
  const status = useRef<HTMLParagraphElement>(null);
  const focusStatus = useRef(false);
  const loadFocus = useRef<HTMLElement | null>(null);
  const active = useRef(0);
  const sending = useRef(false);
  const [open, setOpen] = useState(initiallyOpen);
  const [selected, select] = useState<string | null>(null);
  const [book, setBook] = useState<Book>();
  const [spec, setSpec] = useState<AutomationSpec>();
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [discard, setDiscard] = useState(false);
  const keepDraft = () => {
    setDiscard(false);
    status.current?.focus();
  };
  const [confirmed, setConfirmed] = useState(false);
  const [staged, setStaged] = useState(false);
  const pilot = book?.rollout;
  const watching = pilot?.phase === "observing" || (pilot?.phase === "stopped" && !!pilot.plan.auto &&
    ["policy", "errors", "rejections"].includes(pilot.stop_reason ?? ""));
  const locked = pilot?.phase === "observing" || pilot?.phase === "stopped";
  const selectedRule = rules.find(r => r.rule_id === selected);
  const targets = selectedRule?.targets.filter(t => t.phase !== "done").map(t => t.session_id) ?? [];
  const [savedUrls, setSavedUrls] = useState<string[]>([]);
  useLayoutEffect(() => {
    if (busy) return;
    const previous = loadFocus.current;
    loadFocus.current = null;
    if (focusStatus.current) {
      focusStatus.current = false;
      status.current?.focus();
    } else if (document.activeElement === document.body && root.current?.open) {
      previous?.focus();
    }
  });
  const source = useRef<VersionImport>();
  const load = useCallback(async (id: string | null, imported?: VersionImport, retryRevision?: string) => {
    source.current = imported;
    if (!client.automationVersions) return;
    // 조회 중 비활성화로 초점을 잃은 컨트롤만 복구하고 사용자가 옮긴 초점은 유지한다.
    const focused = document.activeElement;
    loadFocus.current = (focused instanceof HTMLSelectElement || focused instanceof HTMLButtonElement)
      && root.current?.contains(focused) ? focused : null;
    const serial = ++active.current;
    setBusy(true);
    select(id);
    // 소량 배포 실패 후 재조회 중에는 입력 폼을 비활성 상태로 유지한다.
    const clearEditor = () => {
      setStaged(false);
      setBook(undefined);
      setSpec(undefined);
    };
    if (retryRevision === undefined) clearEditor();
    setNotice("");
    setError("");
    setDirty(false);
    setConfirmed(false);
    setDiscard(false);
    try {
      const [result, ai] = await Promise.all([
        client.automationVersions({ action: "read", rule_id: id }), client.automationAiGet(),
      ]);
      if (serial !== active.current) return;
      // 기록이 없는 빈 응답은 버전 목록으로 받지 않는다: 그대로 그리면 화면 전체가 오류 화면으로 바뀐다.
      if (!Array.isArray(result?.history)) throw new Error("empty reply");
      const policy = result.draft?.writer?.policy ?? result.current?.writer?.policy ?? {
        base_url: auditText(ai.config?.base_url ?? ""), model: auditText(ai.config?.model ?? ""), threshold: "risky" as const,
      };
      setSavedUrls((ai.endpoints ?? (ai.config ? [ai.config] : [])).map(entry => entry.base_url));
      if (result.rollout?.phase === "observing" || result.rollout?.phase === "stopped") {
        if (imported) setError("rollout_active");
        imported = undefined;
        source.current = undefined;
      }
      const value = imported?.spec ?? result.draft ?? result.current ?? startingSpec(policy);
      if ([value, result.current, result.draft].some(item => item && auditText(JSON.stringify(item)) === "[redacted]")) {
        clearEditor();
        setError("version_sensitive");
        return;
      }
      if (/[@?#]/.test(policy.base_url + (policy.fallback?.base_url ?? ""))) {
        clearEditor();
        setError("version_sensitive");
        return;
      }
      if (retryRevision !== undefined) {
        setStaged(result.rule_id === id && result.revision === retryRevision && result.stage === "approved" && !result.stale);
        focusStatus.current = true;
      }
      setSpec({ ...value, protected: true, writer: { ...value.writer!, policy } });
      setDirty(!!imported);
      setBook(result);
      if (imported) setNotice("imported");
    } catch {
      if (serial === active.current) {
        clearEditor();
        setError("loadError");
      }
    } finally {
      if (serial === active.current) setBusy(false);
    }
  }, [client]);

  // 첫 펼치기는 청크가 도착하기 전에 일어났다. 이후 펼치기는 아래 summary가 처리한다.
  useEffect(() => {
    if (!initiallyOpen || incoming) return;
    void load(null);
    if (document.activeElement === document.body) root.current?.querySelector("summary")?.focus();
  }, []);

  useEffect(() => {
    if (incoming) {
      opener.current = incoming.opener;
      setOpen(true);
      void load(incoming.id, incoming);
      root.current?.querySelector("summary")?.focus();
    }
    return () => { active.current++; };
  }, [incoming, load]);

  useEffect(() => {
    if (!open || busy || !selected || !watching || !client.automationVersions) return;
    const read = client.automationVersions.bind(client);
    let cancelled = false;
    let pending = false;
    const serial = active.current;
    const timer = window.setInterval(async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const result = await read({action: "read", rule_id: selected});
        if (cancelled || serial !== active.current) return;
        if (result.revision !== book?.revision) {
          const finished = result.rollout && result.rollout.phase !== "observing" &&
            result.rollout.candidate === pilot?.candidate && !result.draft && result.rule_id === selected;
          if (!finished || !result.current || auditText(JSON.stringify(result.current)) === "[redacted]") {
            setError("version_conflict");
            return;
          }
          const focused = document.activeElement;
          focusStatus.current = !!focused?.closest(".automation-rollout") && !!root.current?.contains(focused);
          setSpec(result.current);
          setConfirmed(false);
          setError("");
          void refreshIfCurrent(client);
        }
        setBook(result);
        if (result.rollout?.phase === "stopped") void refreshIfCurrent(client);
        setError(previous => previous === "watchError" ? "" : previous);
      } catch {
        if (!cancelled && serial === active.current) setError(previous => previous || "watchError");
      } finally { pending = false; }
    }, 3000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [busy, client, open, selected, watching, pilot?.candidate, book?.revision]);

  const edit = (value: AutomationSpec) => {
    setStaged(false);
    if (value.writer && value.full_access && value.trigger.kind !== "manual_context") {
      value = { ...value, submit: true, writer: { ...value.writer, ...commitOptions(true, specCommitsEnabled(value)) } };
    }
    setSpec(value);
    setDirty(true);
    setError("");
    setNotice("");
    setConfirmed(false);
  };
  const policy = spec?.writer?.policy;
  const goalWarningId = useId();
  const discardHintId = useId();
  const ruleHintId = useId();
  const redactedGoal = isRedactedGoal(spec?.writer?.goal);
  const patchPolicy = (patch: Partial<AutomationPolicy>) => {
    if (spec && policy) edit({ ...spec, writer: { ...spec.writer!, policy: { ...policy, ...patch } } });
  };
  async function run(action: Action, version?: number, plan?: AutomationRolloutPlan) {
    if (!book || !client.automationVersions || sending.current || busy) return;
    if (action === "save" && spec && policy && (auditText(JSON.stringify(spec)) === "[redacted]" || /[@?#]/.test(policy.base_url + (policy.fallback?.base_url ?? "")))) {
      // Clear detected secrets from editable fields before they can reach the bridge.
      const clean = (value: string) => auditText(value) === "[redacted]" ? "" : value;
      edit({
        ...spec, name: clean(spec.name),
        trigger: spec.trigger.kind === "output" ? { ...spec.trigger, phrase: clean(spec.trigger.phrase) } : spec.trigger,
        writer: { ...spec.writer!, goal: clean(spec.writer!.goal), policy: {
          ...policy, fallback: undefined, model: clean(policy.model), base_url: /[@?#]/.test(policy.base_url) ? "" : clean(policy.base_url),
        } },
      });
      focusStatus.current = true;
      setError("version_sensitive");
      return;
    }
    if (action === "save" && policy?.safety && !validSafety(policy.safety)) return;
    sending.current = true;
    const serial = ++active.current;
    setBusy(true);
    setError("");
    setNotice("");
    // 삭제 확인 버튼이 사라지기 전에 진행과 결과를 알리는 영역으로 초점을 옮긴다.
    if (action === "discard") status.current?.focus();
    setDiscard(false);
    setConfirmed(false);
    try {
      const result = await client.automationVersions({
        action, revision: book.revision, rule_id: book.rule_id, ...(plan ? { plan } : {}),
        ...(action === "save" ? { spec } : {}), ...(version != null ? { version } : {}),
      });
      if (["publish", "canary", "stop", "revert", "promote"].includes(action)) await refreshIfCurrent(client);
      if (serial !== active.current) return;
      if (action === "discard") {
        focusStatus.current = true;
        await load(selected);
        return;
      }
      // 빈 응답이나 초안 없는 저장 응답은 확인으로 보지 않는다: 저장으로 읽으면 작성 폼과 편집 중인 초안이 함께 지워졌다.
      if (!Array.isArray(result?.history) || (action === "save" && !result.draft)) throw new Error("empty reply");
      if (action === "save") {
        source.current?.onSaved();
        source.current = undefined;
      }
      setBook(result);
      setSpec(result.draft ?? result.current ?? undefined);
      select(result.rule_id);
      setStaged(false);
      setDirty(false);
      setNotice(action === "publish" ? "published" : action === "rollback" ? "restored" : "");
    } catch (err) {
      if (serial !== active.current) return;
      const reason = err instanceof RpcClientError ? String(err.details?.reason_code) : "";
      setError(failures.includes(reason) ? reason : action === "publish" ? "publishError" : "requestError");
    } finally {
      sending.current = false;
      if (serial === active.current) {
        setBusy(false);
        focusStatus.current = document.activeElement === document.body || !!root.current?.contains(document.activeElement);
      }
    }
  }

  const stage = book?.stage;
  const action = stage && next[stage];
  const comparing = !dirty && (stage === "compared" || stage === "approved");
  const choices = rules.filter(r => r.spec.writer);
  const noWriterRules = rules.length > 0 && choices.length === 0;
  const reload = (revision?: string) => void load(selected, error === "loadError" ? source.current : undefined, revision);
  const close = () => {
    setOpen(false);
    setDiscard(false);
    const trigger = opener.current;
    opener.current = undefined;
    trigger?.focus();
    if (!trigger || document.activeElement !== trigger) root.current?.querySelector("summary")?.focus();
  };
  return <details ref={root} className="automation-versions" open={open}>
    <summary onClick={event => {
      event.preventDefault();
      if (open) return close();
      if (!busy && !dirty) reload();
      setOpen(true);
    }}>{t("automation.ver.title")}</summary>
    {open && <>
      <p>{t("automation.ver.scope")}</p>
      <label>{t("automation.ver.rule")}
        <select disabled={busy || dirty} value={selected ?? ""} aria-describedby={noWriterRules ? ruleHintId : undefined}
          onChange={e => void load(e.target.value || null)}>
          <option value="">{t("automation.ver.new")}</option>
          {choices.map(rule => <option key={rule.rule_id} value={rule.rule_id}>
            {auditText(rule.spec.name)} · {rule.rule_id.slice(-8)}
          </option>)}
        </select>
      </label>
      {noWriterRules && <p id={ruleHintId} className="automation-hint" role="status">{t("automation.ver.noWriterRules")}</p>}
      <button type="button" disabled={busy} onClick={() => reload(staged && error === "requestError" ? book?.revision : undefined)}>
        {t(dirty ? "automation.ver.reset" : "automation.ver.reload")}
      </button>
      {book && spec && policy && <>
        <p>{t("automation.ver.field.target")} · {spec.target.kind === "all" ? t("automation.ver.value.all") : spec.target.session_ids.join(", ")}</p>
        <p>{t("automation.ver.field.agents")} · {spec.agents == null ? t("automation.ver.value.any") : spec.agents.join(", ") || t("automation.ver.value.ai")}</p>
        {book.stale && <p role="alert">{t("automation.ver.stale")}</p>}
        {book.rollback_from != null && !dirty && <p>{t("automation.ver.rollbackNote", { n: book.rollback_from })}</p>}
        {!locked && <fieldset disabled={busy || discard}>
          <legend>{t("automation.ver.settings")}</legend>
          <label>{t("automation.ver.field.name")}
            <input value={spec.name} onChange={e => edit({ ...spec, name: e.target.value })} />
          </label>
          <label>{t("automation.ver.field.trigger")}
            <select value={spec.trigger.kind} onChange={event => {
              const kind = event.target.value;
              edit({ ...spec, trigger: kind === "manual_context" ? { kind } : kind === "idle" ? { kind, quiet_ms: 300000 }
                : kind === "every" ? { kind, interval_ms: 60000 }
                : kind === "output" ? { kind, phrase: "" } : { kind: "agent_done" } });
            }}>
              {["idle", "every", "agent_done", "output", "manual_context"].map(kind =>
                <option key={kind} value={kind}>{t(`automation.form.trigger.${kind}`)}</option>)}
            </select>
          </label>
          {spec.trigger.kind === "output" && <label>{t("automation.form.output.label")}
            <input value={spec.trigger.phrase} onChange={e => edit({ ...spec, trigger: { kind: "output", phrase: e.target.value } })} />
          </label>}
          {(spec.trigger.kind === "idle" || spec.trigger.kind === "every") && <label>
            {t(spec.trigger.kind === "idle" ? "automation.form.idle.label" : "automation.form.every.label")} (ms)
            <input type="number" min={1} value={spec.trigger.kind === "idle" ? spec.trigger.quiet_ms : spec.trigger.interval_ms}
              onChange={e => edit({ ...spec, trigger: spec.trigger.kind === "idle"
                ? { kind: "idle", quiet_ms: Number(e.target.value) } : { kind: "every", interval_ms: Number(e.target.value) } })} />
          </label>}
          {!spec.writer?.continuous && <label>{t("automation.ver.field.max")}
            <input type="number" min={1} value={spec.max_fires ?? ""} onChange={e =>
              edit({ ...spec, max_fires: e.target.value ? Number(e.target.value) : null })} />
          </label>}
          <label>{t("automation.ver.field.goal")}
            <textarea rows={3} value={spec.writer!.goal} aria-describedby={redactedGoal ? goalWarningId : undefined}
              onChange={e => edit({ ...spec, writer: { ...spec.writer!, goal: e.target.value } })} />
          </label>
          {redactedGoal && <p id={goalWarningId} className="automation-goal-warning" role="status">
            {t("automation.form.goal.redacted")}
          </p>}
          <label>{t("automation.ver.field.provider")}
            <input autoComplete="off" value={policy.base_url} onChange={e => patchPolicy({ base_url: e.target.value })} />
          </label>
          <label>{t("automation.ver.field.model")}
            <input autoComplete="off" value={policy.model} onChange={e => patchPolicy({ model: e.target.value })} />
          </label>
          <p>{t(savedUrls.includes(policy.base_url) ? "automation.ver.key" : "automation.ver.noKey")}</p>
          <label>{t("automation.ver.field.timeout")}
            <input type="number" min={1} max={120} step={1} value={policy.timeout_secs ?? 120}
              onChange={e => patchPolicy({ timeout_secs: Number(e.target.value) })} />
          </label>
          <label><input type="checkbox" checked={!!policy.fallback} aria-describedby="fallback-scope"
            onChange={e => patchPolicy({ fallback: e.target.checked ? { base_url: "", model: "" } : undefined })} />
            {t("automation.provider.enable")}</label>
          <p id="fallback-scope">{t("automation.provider.scope")}</p>
          {policy.fallback && <>
            <label>{t("automation.ver.field.fallbackUrl")}
              <input autoComplete="off" spellCheck={false} value={policy.fallback.base_url}
                onChange={e => patchPolicy({ fallback: { ...policy.fallback!, base_url: e.target.value } })} />
            </label>
            <label>{t("automation.ver.field.fallbackModel")}
              <input autoComplete="off" spellCheck={false} value={policy.fallback.model}
                onChange={e => patchPolicy({ fallback: { ...policy.fallback!, model: e.target.value } })} />
            </label>
          </>}
          <label>{t("automation.ver.field.threshold")}
            <select value={policy.threshold} onChange={e => patchPolicy({ threshold: e.target.value as AutomationPolicy["threshold"] })}>
              {thresholds.map(v => <option key={v} value={v}>{t(`automation.ver.value.${v}`)}</option>)}
            </select>
          </label>
          <SafetyFields policy={policy.safety} cap={spec.writer?.continuous ? null : spec.max_fires}
            change={safety => patchPolicy({ safety })} />
          <label><input type="checkbox" checked={!!spec.full_access || spec.submit} disabled={!!spec.full_access} onChange={e => edit({ ...spec, submit: e.target.checked })} />
            {t("automation.ver.field.submit")}</label>
          {(spec.submit || spec.full_access) && spec.trigger.kind !== "manual_context" && <>
            <label><input type="checkbox" checked={specCommitsEnabled(spec)}
              aria-describedby="automation-version-commit-hint"
              onChange={e => edit({ ...spec, writer: { ...spec.writer!, ...commitOptions(!!spec.full_access, e.target.checked) } })} />
              {t(spec.full_access ? "automation.commit.auto" : "automation.commit.enable")}</label>
            <p id="automation-version-commit-hint">{t(spec.full_access ? "automation.commit.delegated" : "automation.commit.hint")}</p>
          </>}
          <p>{t("automation.ver.guard")}</p>
          <button type="button" disabled={(!dirty && !!stage && !book.stale) || (!!policy.safety && !validSafety(policy.safety))}
            onClick={() => void run("save")}>{t(book.draft ? "automation.ver.replace" : "automation.ver.save")}</button>
        </fieldset>}
      </>}
      <p tabIndex={-1} ref={status} role={error ? "alert" : "status"} aria-atomic="true">
        {error ? t(`automation.ver.${error}`) : busy ? t("automation.ver.loading")
          : book?.stale && !dirty ? t("automation.ver.stage.stale")
          : pilot && !dirty && !stage ? t(`automation.roll.${pilot.phase}`)
          : [notice && t(`automation.ver.${notice}`), t(`automation.ver.stage.${dirty ? "editing" : stage ?? "none"}`)].filter(Boolean).join(" · ")}
      </p>
      {book && spec && policy && <>
        {pilot && !dirty && <RolloutStatus key={pilot.candidate + pilot.phase} book={book} paused={selectedRule?.status === "paused"} busy={busy} labelFor={labelFor} run={a => void run(a)} />}
        {comparing && book.draft && <Comparison before={book.current} after={book.draft} />}
        {action && !dirty && !book.stale && !discard && <>
          {action === "publish" && book.active_version != null && book.current?.writer?.policy && <>
            <label><input type="checkbox" checked={staged} disabled={busy || (!staged && targets.length < 2)}
              onChange={e => { setStaged(e.target.checked); setConfirmed(false); }} />{t("automation.roll.choose")}</label>
            <p>{t("automation.roll.eligible")}</p>
          </>}
          {staged ? <RolloutEditor key={targets.join(",")} targets={targets} rule={selectedRule} labelFor={labelFor} busy={busy}
            start={plan => void run("canary", undefined, plan)} /> : <>
          {comparing && <label className="version-confirm">
            <input type="checkbox" checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)} />
            {t(stage === "approved" ? "automation.ver.confirmPublish" : "automation.ver.confirmApprove")}
          </label>}
          <button className="primary" type="button" disabled={busy || (comparing && !confirmed)}
            onClick={() => void run(action)}>{t(`automation.ver.${action}`)}</button>
          </>}
        </>}
        {book.draft && !discard && <button type="button" disabled={busy} onClick={() => setDiscard(true)}>{t("automation.ver.discard")}</button>}
        {discard && <div role="group" aria-label={t("automation.ver.discard")} aria-describedby={discardHintId}
          onKeyDown={event => {
            // 삭제 확인을 연 Enter가 새로 초점을 받은 버튼까지 누르지 않게 한다.
            if (event.key === "Enter" && event.repeat) {
              event.preventDefault();
              return;
            }
            if (event.key !== "Escape" || event.defaultPrevented || event.repeat ||
                event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            keepDraft();
          }}>
          <p id={discardHintId}>{t("automation.ver.discardHint")}</p>
          <button type="button" autoFocus aria-keyshortcuts="Escape" onClick={keepDraft}>{t("automation.ver.keep")}</button>
          <button type="button" aria-describedby={discardHintId} onClick={() => void run("discard")}>{t("automation.ver.remove")}</button>
        </div>}
        <VersionMetrics book={book} />
        <h3>{t("automation.ver.history")}</h3>
        {!book.history.length && <p>{t("automation.ver.empty")}</p>}
        <ol aria-label={t("automation.ver.history")}>
          {book.history.map(item => <li key={item.version}>
            <PublicationDetails item={item} active={item.version === book.active_version} />
            {item.version !== book.active_version && <button type="button" disabled={busy || dirty || locked || !!book.draft}
              onClick={() => void run("rollback", item.version)}>{t("automation.ver.rollback", { n: item.version })}</button>}
          </li>)}
        </ol>
      </>}
      <button type="button" aria-keyshortcuts="Escape" onClick={close}>{t("automation.ver.close")}</button>
    </>}
  </details>;
}

const PublicationDetails = memo(function PublicationDetails({ item, active }: {
  item: Book["history"][number]; active: boolean;
}) {
  const { t, language } = useI18n();
  return <>
    <strong>v{item.version} {active && t("automation.ver.active")}</strong>
    {" · "}{new Date(item.published_at_ms).toLocaleString(language)}
    {item.rollback_from != null && <> · {t("automation.ver.source", { n: item.rollback_from })}</>}
    <div>{item.approved_at_ms ? t("automation.ver.approvedAt", { time: new Date(item.approved_at_ms).toLocaleString(language) })
      : t("automation.ver.baseline")}</div>
    {item.decision && item.decision.phase !== "observing" && <details>
      <summary>{t("automation.auto.history", { n: item.version })} {safeDecision(item.decision) && <>· {t(`automation.roll.${item.decision.phase}`)}</>}</summary>
      <DecisionReport decision={item.decision} />
    </details>}
  </>;
});
