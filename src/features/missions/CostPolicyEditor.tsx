/**
 * 작업 한도 편집기.
 *
 * - PolicyLimitsEditor: 활성 시간 · 자동 시작 수 · 수정 사이클 · 할 일당 시도 ·
 *   병렬 수 · 비용 상한(+미확인 비용 정책). 현재 사용량/한도를 같이 보여 주고
 *   입력은 daemon policy_ceiling(defaults.json)으로 맞춘다.
 * - 저장은 mission.policy.update + mutateWithResync. 사용자가 건드린 필드만
 *   최신 정책 위에 덮어써 다른 곳의 동시 변경을 지우지 않는다.
 * - CostPolicyEditor: 기존 비용 전용 접이식 편집기(호환 export).
 */

import { useEffect, useId, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Mission } from "../../generated/Mission";
import type { UnknownCostPolicy } from "../../generated/UnknownCostPolicy";
import defaults from "../../../docs/orchestration/defaults.json";
import { useI18n } from "../../i18n";
import { isTauri } from "../bridge/ipc";
import { getMissionClient } from "./clientAccess";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { dollarsToMicros } from "./configuration";
import { microsToDollars, summarizeUsage } from "./costs";
import { MissionErrorNotice, missionError, type MissionUiError } from "./errors";
import { mutateWithResync } from "./mutation";
import { selectLiveRunCount, selectMissionRuns, selectTaskList } from "./selectors";
import { formatElapsedTime, newRequestId } from "./viewUtils";
import "./decisions.css";

const CEILING = defaults.policy_ceiling;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const EDITABLE_STATES = ["running", "paused", "draft"];

type TimeUnit = "minutes" | "hours";
type LimitField = "active" | "starts" | "repair" | "attempts" | "parallel" | "cost" | "unknown";

function parseLimitCost(text: string): string | null | undefined {
  try {
    return dollarsToMicros(text);
  } catch {
    return undefined;
  }
}

const unitMs = (unit: TimeUnit): number => (unit === "hours" ? HOUR_MS : MINUTE_MS);

/** 시간 단위로 소수 7자리까지 표시하면 반올림 오차가 최대 0.18ms여서 저장 시 원래 ms로 돌아온다. */
function msToUnitText(ms: number, unit: TimeUnit): string {
  const value = ms / unitMs(unit);
  return String(Math.round(value * 1e7) / 1e7);
}

/** 정수 한도를 [min, max]로 맞춘다. 정수가 아니면 null. */
export function clampLimit(text: string, min: number, max: number): { value: number; clamped: boolean } | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  const value = Math.min(max, Math.max(min, parsed));
  return { value, clamped: value !== parsed };
}

/** 분/시간 입력을 ms로 바꿔 [1분, ceiling]으로 맞춘다. 숫자가 아니면 null. */
export function clampActiveTime(text: string, unit: TimeUnit): { ms: number; clamped: boolean } | null {
  const trimmed = text.trim();
  if (!/^(?:\d+|\d*\.\d+)$/.test(trimmed)) return null;
  const raw = Math.round(Number(trimmed) * unitMs(unit));
  const ms = Math.min(CEILING.active_time_limit_ms, Math.max(MINUTE_MS, raw));
  return { ms, clamped: ms !== raw };
}

// selectTaskList는 할 일 스냅샷별로 같은 배열을 돌려준다. 한도 입력 중에는 집계를 재사용한다.
const taskUsage = new WeakMap<ReturnType<typeof selectTaskList>, { maxRepairCycle: number; maxAttempt: number }>();

export function PolicyLimitsEditor(props: { mission: Mission; onClose?: () => void; onSaved?: () => void }): JSX.Element {
  const { t } = useI18n();
  const titleId = useId();
  const activeTimeId = useId();
  const stored = useMissionStore((s) => s.missions[props.mission.id]);
  const mission = stored ?? props.mission;
  const policy = mission.policy;
  const previousPolicy = useRef(policy);
  const savedRevision = useRef<bigint | null>(null);
  const initial = previousPolicy.current;
  const liveRuns = useMissionStore((s) => selectLiveRunCount(s, mission.id));
  const { maxRepairCycle, maxAttempt } = useMissionStore(useShallow((s) => {
    const tasks = selectTaskList(s, mission.id);
    const cached = taskUsage.get(tasks);
    if (cached) return cached;
    const maxima = { maxRepairCycle: 0, maxAttempt: 0 };
    for (const task of tasks) {
      maxima.maxRepairCycle = Math.max(maxima.maxRepairCycle, task.repair_cycle);
      maxima.maxAttempt = Math.max(maxima.maxAttempt, task.attempt_count);
    }
    taskUsage.set(tasks, maxima);
    return maxima;
  }));
  const runs = useMissionStore(useShallow((s) => selectMissionRuns(s, mission.id)));
  const usage = summarizeUsage(runs);

  const initialMs = Number(initial.active_time_limit_ms);
  const [draft] = useState(() => useMissionUiStore.getState().getUi(mission.id).limitsDraft);
  const [unit, setUnit] = useState<TimeUnit>(draft?.unit ?? (initialMs % HOUR_MS === 0 ? "hours" : "minutes"));
  const [activeText, setActiveText] = useState(() => draft?.active ?? msToUnitText(initialMs, unit));
  const [startsText, setStartsText] = useState(draft?.starts ?? String(initial.max_automatic_starts));
  const [repairText, setRepairText] = useState(draft?.repair ?? String(initial.max_repair_cycles));
  const [attemptsText, setAttemptsText] = useState(draft?.attempts ?? String(initial.max_attempts_per_task));
  const [parallelText, setParallelText] = useState(draft?.parallel ?? String(initial.max_parallel_runs));
  const [costText, setCostText] = useState(() => draft?.cost ?? (initial.max_cost_usd_micros === null ? "" : microsToDollars(BigInt(initial.max_cost_usd_micros))));
  const [unknown, setUnknown] = useState<UnknownCostPolicy>(draft?.unknown ?? initial.unknown_cost);
  const [touched, setTouched] = useState<Partial<Record<LimitField, boolean>>>(() => ({
    active: draft?.active !== undefined, starts: draft?.starts !== undefined, repair: draft?.repair !== undefined,
    attempts: draft?.attempts !== undefined, parallel: draft?.parallel !== undefined,
    cost: draft?.cost !== undefined, unknown: draft?.unknown !== undefined,
  }));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [clamped, setClamped] = useState(false);
  const [validation, setValidation] = useState<{ field: LimitField; messageKey: string } | null>(null);
  const invalidInput = useRef<HTMLInputElement>(null);
  const validationId = useId();
  const [error, setError] = useState<MissionUiError | null>(null);
  const editable = EDITABLE_STATES.includes(mission.state);
  const dirty = Object.values(touched).some(Boolean);

  // 다시 열 때 편집하지 않은 항목은 최신 정책에서 가져온다.
  const pendingDraft = useRef(draft);
  useEffect(() => {
    if (!dirty && !pendingDraft.current) return;
    pendingDraft.current = dirty ? {
      ...(touched.active && { active: activeText, unit }),
      ...(touched.starts && { starts: startsText }),
      ...(touched.repair && { repair: repairText }),
      ...(touched.attempts && { attempts: attemptsText }),
      ...(touched.parallel && { parallel: parallelText }),
      ...(touched.cost && { cost: costText }),
      ...(touched.unknown && { unknown }),
    } : undefined;
    useMissionUiStore.getState().patchUi(mission.id, { limitsDraft: pendingDraft.current });
  }, [mission.id, dirty, touched, activeText, unit, startsText, repairText, attemptsText, parallelText, costText, unknown]);

  useEffect(() => {
    if (!dirty || isTauri()) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // 동기화로 바뀐 필드만 갱신한다. 저장 응답보다 늦게 도착하는 정책이 편집값을 되돌리지 않도록 한다.
  useEffect(() => {
    if (savedRevision.current !== null && BigInt(mission.revision) < savedRevision.current) return;
    const prev = previousPolicy.current;
    if (prev === policy) return;
    previousPolicy.current = policy;
    if (!touched.active && prev.active_time_limit_ms !== policy.active_time_limit_ms) {
      setActiveText(msToUnitText(Number(policy.active_time_limit_ms), unit));
    }
    if (!touched.starts && prev.max_automatic_starts !== policy.max_automatic_starts) setStartsText(String(policy.max_automatic_starts));
    if (!touched.repair && prev.max_repair_cycles !== policy.max_repair_cycles) setRepairText(String(policy.max_repair_cycles));
    if (!touched.attempts && prev.max_attempts_per_task !== policy.max_attempts_per_task) setAttemptsText(String(policy.max_attempts_per_task));
    if (!touched.parallel && prev.max_parallel_runs !== policy.max_parallel_runs) setParallelText(String(policy.max_parallel_runs));
    if (!touched.cost && prev.max_cost_usd_micros !== policy.max_cost_usd_micros) {
      setCostText(policy.max_cost_usd_micros === null ? "" : microsToDollars(BigInt(policy.max_cost_usd_micros)));
    }
    if (!touched.unknown && prev.unknown_cost !== policy.unknown_cost) setUnknown(policy.unknown_cost);
  }, [policy, mission.revision, touched, unit]);

  useEffect(() => {
    if (validation) invalidInput.current?.focus();
  }, [validation]);

  // 저장 중에는 진행 안내에 초점을 두고, 사용자가 이동하지 않았다면 결과에 맞는 단추로 돌려준다.
  const saveButton = useRef<HTMLButtonElement>(null);
  const saveStatus = useRef<HTMLSpanElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (!returnFocus.current) return;
    if (!busy) returnFocus.current = false;
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== saveButton.current && focused !== saveStatus.current) return;
    (busy ? saveStatus.current : saved ? closeButton.current : saveButton.current)?.focus();
  }, [busy, saved]);

  const touch = (field: LimitField, value: string, valid = true) => {
    // 원래 값으로 되돌린 항목은 이탈 경고와 다음 저장 대상에서 제외한다.
    const baseline = previousPolicy.current;
    const values = {
      active: msToUnitText(Number(baseline.active_time_limit_ms), unit),
      starts: String(baseline.max_automatic_starts),
      repair: String(baseline.max_repair_cycles),
      attempts: String(baseline.max_attempts_per_task),
      parallel: String(baseline.max_parallel_runs),
      cost: baseline.max_cost_usd_micros === null ? "" : microsToDollars(BigInt(baseline.max_cost_usd_micros)),
      unknown: baseline.unknown_cost,
    };
    const changed = value !== values[field];
    setTouched(current => !!current[field] === changed ? current : { ...current, [field]: changed });
    setSaved(false);
    // "범위 안으로 맞췄습니다"도 저장 안내처럼 다시 고치면 지운다 — 예전에는 범위 안 값으로 고친 뒤에도 남았다.
    setClamped(false);
    if (validation?.field === field && valid) setValidation(null);
    if (error?.code === "INVALID_ARGUMENT" ||
        (error?.action === "retry" && !changed && !Object.entries(touched).some(([key, edited]) => key !== field && edited))) {
      setError(null);
    }
  };

  const changeUnit = (next: TimeUnit) => {
    const parsed = clampActiveTime(activeText, unit);
    if (parsed) setActiveText(msToUnitText(parsed.ms, next));
    setUnit(next);
  };

  const save = async () => {
    setValidation(null);
    setError(null);
    setSaved(false);
    // 저장 버튼으로 초점이 옮겨질 때 이미 조정된 값의 안내는 다음 편집까지 유지한다.
    const active = clampActiveTime(activeText, unit);
    const starts = clampLimit(startsText, 1, CEILING.max_automatic_starts);
    const repair = clampLimit(repairText, 0, CEILING.max_repair_cycles);
    const attempts = clampLimit(attemptsText, 1, CEILING.max_attempts_per_task);
    const parallel = clampLimit(parallelText, 1, CEILING.max_parallel_runs);
    if (!active) return setValidation({ field: "active", messageKey: "missions.limits.invalidTime" });
    if (!starts) return setValidation({ field: "starts", messageKey: "missions.limits.invalidNumber" });
    if (!repair) return setValidation({ field: "repair", messageKey: "missions.limits.invalidNumber" });
    if (!attempts) return setValidation({ field: "attempts", messageKey: "missions.limits.invalidNumber" });
    if (!parallel) return setValidation({ field: "parallel", messageKey: "missions.limits.invalidNumber" });
    const cost = parseLimitCost(costText);
    if (cost === undefined) {
      setValidation({ field: "cost", messageKey: "missions.create.costInvalid" });
      return;
    }
    if (active.clamped || starts.clamped || repair.clamped || attempts.clamped || parallel.clamped) {
      setActiveText(msToUnitText(active.ms, unit));
      setStartsText(String(starts.value));
      setRepairText(String(repair.value));
      setAttemptsText(String(attempts.value));
      setParallelText(String(parallel.value));
      setClamped(true);
    }
    const client = getMissionClient();
    if (!client) {
      setError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    returnFocus.current = true;
    setBusy(true);
    try {
      const savedPolicy = await mutateWithResync(mission.id, (latest) => {
        if (!EDITABLE_STATES.includes(latest.state)) return null;
        const next = {
          ...latest.policy,
          ...(touched.active ? { active_time_limit_ms: String(active.ms) } : {}),
          ...(touched.starts ? { max_automatic_starts: starts.value } : {}),
          ...(touched.repair ? { max_repair_cycles: repair.value } : {}),
          ...(touched.attempts ? { max_attempts_per_task: attempts.value } : {}),
          ...(touched.parallel ? { max_parallel_runs: parallel.value } : {}),
          ...(touched.cost ? { max_cost_usd_micros: cost } : {}),
          ...(touched.unknown ? { unknown_cost: unknown } : {}),
        };
        return client.missionPolicyUpdate({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          policy: next,
          role_bindings: latest.role_bindings,
        }).then(result => BigInt(result.revision) > BigInt(latest.revision) ? { revision: result.revision, policy: next } : null);
      });
      // 동기화가 저장 직후의 버전을 건너뛰어도 확정한 값과 다음 정책을 비교한다.
      if (savedPolicy) {
        previousPolicy.current = savedPolicy.policy;
        savedRevision.current = BigInt(savedPolicy.revision);
      }
      const ui = useMissionUiStore.getState();
      if (ui.getUi(mission.id).limitsDraft === pendingDraft.current) {
        ui.patchUi(mission.id, { limitsDraft: undefined });
      }
      pendingDraft.current = undefined;
      setSaved(true);
      setTouched({});
      props.onSaved?.();
    } catch (cause) {
      setError(missionError(t, cause));
    } finally {
      setBusy(false);
    }
  };

  const disabled = busy || !editable;
  const canSave = !disabled && dirty;
  const validationProps = (field: LimitField) => validation?.field === field
    ? { ref: invalidInput, "aria-invalid": true, "aria-describedby": validationId }
    : {};
  const fieldError = (field: LimitField) => validation?.field === field ? (
    <p id={validationId} className="mission-area-error" role="alert">{t(validation.messageKey)}</p>
  ) : null;
  const countRow = (
    field: LimitField,
    label: string,
    text: string,
    setText: (value: string) => void,
    min: number,
    max: number,
    usageText: string,
  ) => (
    <div className="mission-limits-row" data-testid={`limits-row-${field}`}>
      <label>
        {label}
        <input
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          value={text}
          disabled={disabled}
          data-testid={`limits-${field}`}
          {...validationProps(field)}
          onChange={(event) => {
            setText(event.target.value);
            touch(field, event.target.value, clampLimit(event.target.value, min, max) !== null);
          }}
          onBlur={() => {
            const next = clampLimit(text, min, max);
            if (next?.clamped) {
              setText(String(next.value));
              setClamped(true);
            }
          }}
        />
      </label>
      <span className="muted">{t("missions.limits.max", { max })}</span>
      <span className="mission-limits-usage">{usageText}</span>
      {fieldError(field)}
    </div>
  );

  return (
    <section className="mission-limits-editor" aria-labelledby={titleId} data-testid="policy-limits-editor">
      <h4 id={titleId}>{t("missions.limits.title")}</h4>
      <div className="mission-limits-row" data-testid="limits-row-active">
        <div className="mission-limits-time">
          <label htmlFor={activeTimeId}>{t("missions.limits.activeTime")}</label>
          <input
            id={activeTimeId}
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
            value={activeText}
            disabled={disabled}
            data-testid="limits-active"
            {...validationProps("active")}
            onChange={(event) => {
              setActiveText(event.target.value);
              touch("active", event.target.value, clampActiveTime(event.target.value, unit) !== null);
            }}
            onBlur={() => {
              const next = clampActiveTime(activeText, unit);
              if (next?.clamped) {
                setActiveText(msToUnitText(next.ms, unit));
                setClamped(true);
              }
            }}
          />
          <select
            value={unit}
            disabled={disabled}
            aria-label={t("missions.limits.activeTimeUnit")}
            data-testid="limits-active-unit"
            onChange={(event) => changeUnit(event.target.value as TimeUnit)}
          >
            <option value="minutes">{t("missions.limits.unit.minutes")}</option>
            <option value="hours">{t("missions.limits.unit.hours")}</option>
          </select>
        </div>
        <span className="muted">{t("missions.limits.max", { max: formatElapsedTime(String(CEILING.active_time_limit_ms)) })}</span>
        <span className="mission-limits-usage">
          {t("missions.limits.usage", { used: formatElapsedTime(mission.active_time_ms), limit: formatElapsedTime(policy.active_time_limit_ms) })}
        </span>
        {fieldError("active")}
      </div>
      {countRow("starts", t("missions.limits.automaticStarts"), startsText, setStartsText, 1, CEILING.max_automatic_starts,
        t("missions.limits.usage", { used: mission.automatic_start_count, limit: policy.max_automatic_starts }))}
      {countRow("repair", t("missions.limits.repairCycles"), repairText, setRepairText, 0, CEILING.max_repair_cycles,
        t("missions.limits.usage", { used: maxRepairCycle, limit: policy.max_repair_cycles }))}
      {countRow("attempts", t("missions.limits.attempts"), attemptsText, setAttemptsText, 1, CEILING.max_attempts_per_task,
        t("missions.limits.usage", { used: maxAttempt, limit: policy.max_attempts_per_task }))}
      {countRow("parallel", t("missions.limits.parallel"), parallelText, setParallelText, 1, CEILING.max_parallel_runs,
        t("missions.limits.usageParallel", { used: liveRuns, limit: policy.max_parallel_runs }))}
      <div className="mission-limits-row" data-testid="limits-row-cost">
        <label>
          {t("missions.create.costCap")}
          <input
            className="mission-limits-cost"
            inputMode="decimal"
            value={costText}
            disabled={disabled}
            data-testid="limits-cost"
            {...validationProps("cost")}
            onChange={(event) => {
              setCostText(event.target.value);
              touch("cost", event.target.value, validation?.field !== "cost" || parseLimitCost(event.target.value) !== undefined);
            }}
          />
        </label>
        <label>
          {t("missions.cost.unknownPolicy")}
          <select
            value={unknown}
            disabled={disabled}
            data-testid="limits-unknown-cost"
            onChange={(event) => {
              setUnknown(event.target.value as UnknownCostPolicy);
              touch("unknown", event.target.value);
            }}
          >
            <option value="block">{t("missions.cost.blockUnknown")}</option>
            <option value="allow_with_notice">{t("missions.cost.allowUnknown")}</option>
          </select>
        </label>
        <span className="mission-limits-usage">
          {t("missions.limits.usageCost", { observed: `$${microsToDollars(usage.observed)}`, estimated: `$${microsToDollars(usage.estimated)}` })}
          {" · "}
          {policy.max_cost_usd_micros === null
            ? t("missions.create.costCapNone")
            : t("missions.create.costCapSummary", { cap: microsToDollars(BigInt(policy.max_cost_usd_micros)) })}
        </span>
        {fieldError("cost")}
      </div>
      <details className="mission-decision-details">
        <summary>{t("missions.common.details")}</summary>
        <div>
          <p>{t("missions.time.definition")}</p>
          <p>{t("missions.cost.admissionNote")}</p>
        </div>
      </details>
      {!editable ? <p className="muted">{t("missions.limits.notEditable")}</p> : null}
      <div className="mission-limits-actions">
        <button ref={saveButton} type="button" className="primary" disabled={!canSave} onClick={() => void save()} data-testid="limits-save">
          {t("missions.limits.save")}
        </button>
        {props.onClose ? (
          <button ref={closeButton} type="button" onClick={props.onClose} data-testid="limits-close">
            {t("missions.common.close")}
          </button>
        ) : null}
        <span ref={saveStatus} tabIndex={-1} role="status" data-testid={saved ? "limits-saved" : undefined}>
          {busy ? t("missions.common.saving") : saved ? t("missions.limits.saved") : null}
        </span>
      </div>
      {clamped ? <p className="muted" role="status" data-testid="limits-clamped">{t("missions.limits.clamped")}</p> : null}
      {error ? <MissionErrorNotice error={error} onRetry={canSave ? () => void save() : undefined} /> : null}
    </section>
  );
}

/** 비용 정책만 바꾸는 접이식 편집기(기존 호출부 호환). */
export function CostPolicyEditor({ mission }: { mission: Mission }): JSX.Element {
  const { t } = useI18n();
  const [cap, setCap] = useState(mission.policy.max_cost_usd_micros === null ? "" : microsToDollars(BigInt(mission.policy.max_cost_usd_micros)));
  const [unknown, setUnknown] = useState(mission.policy.unknown_cost);
  const [busy, setBusy] = useState(false);
  const [validation, setValidation] = useState<string | null>(null);
  const [error, setError] = useState<MissionUiError | null>(null);
  const [saved, setSaved] = useState(false);
  const save = async () => {
    setValidation(null);
    setError(null);
    setSaved(false);
    let cost: string | null;
    try {
      cost = dollarsToMicros(cap);
    } catch {
      setValidation(t("missions.create.costInvalid"));
      return;
    }
    const client = getMissionClient();
    if (!client) {
      setError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    setBusy(true);
    try {
      await mutateWithResync(mission.id, (latest) =>
        client.missionPolicyUpdate({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          policy: { ...latest.policy, max_cost_usd_micros: cost, unknown_cost: unknown },
          role_bindings: latest.role_bindings,
        }),
      );
      setSaved(true);
    } catch (cause) {
      setError(missionError(t, cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="mission-cost-policy" data-testid="cost-policy-editor">
      <summary>{t("missions.cost.editPolicy")}</summary>
      <label>{t("missions.create.costCap")}<input inputMode="decimal" value={cap} disabled={busy} onChange={(e) => setCap(e.target.value)} /></label>
      <label>{t("missions.cost.unknownPolicy")}<select value={unknown} disabled={busy} onChange={(e) => setUnknown(e.target.value as typeof unknown)}>
        <option value="block">{t("missions.cost.blockUnknown")}</option><option value="allow_with_notice">{t("missions.cost.allowUnknown")}</option>
      </select></label>
      <p className="muted">{t("missions.cost.admissionNote")}</p>
      <button type="button" disabled={busy || !EDITABLE_STATES.includes(mission.state)} onClick={() => void save()}>{t("missions.cost.savePolicy")}</button>
      {saved ? <p role="status">{t("missions.cost.policySaved")}</p> : null}
      {validation ? <p className="mission-area-error" role="alert">{validation}</p> : null}
      {error ? <MissionErrorNotice error={error} onRetry={() => void save()} /> : null}
    </details>
  );
}
