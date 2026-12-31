/**
 * 작업 한도 편집기.
 *
 * - PolicyLimitsEditor: 수정 사이클 · 병렬 수 · 비용 상한과 사용량을 보여 주고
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
import { ALL_MISSIONS, setAutopilot, useAutopilotOn } from "./decisionAutopilot";
import { MissionErrorNotice, missionError, type MissionUiError } from "./errors";
import { mutateWithResync } from "./mutation";
import { selectLiveRunCount, selectMissionRuns, selectTaskList } from "./selectors";
import { newRequestId } from "./viewUtils";
import "./decisions.css";

const CEILING = defaults.policy_ceiling;
const EDITABLE_STATES = ["running", "paused", "draft"];

type LimitField = "fullAccess" | "repair" | "parallel" | "cost" | "unknown";

function parseLimitCost(text: string): string | null | undefined {
  try {
    return dollarsToMicros(text);
  } catch {
    return undefined;
  }
}

/** 정수 한도를 [min, max]로 맞춘다. 정수가 아니면 null. */
export function clampLimit(text: string, min: number, max: number): { value: number; clamped: boolean } | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  const value = Math.min(max, Math.max(min, parsed));
  return { value, clamped: value !== parsed };
}

// selectTaskList는 할 일 스냅샷별로 같은 배열을 돌려준다. 한도 입력 중에는 집계를 재사용한다.
const taskUsage = new WeakMap<ReturnType<typeof selectTaskList>, { maxRepairCycle: number }>();

export function PolicyLimitsEditor(props: { mission: Mission; onClose?: () => void; onSaved?: () => void }): JSX.Element {
  const { t } = useI18n();
  const titleId = useId();
  const delegationId = useId();
  const autopilotId = useId();
  const autopilot = useAutopilotOn(props.mission.id);
  const autopilotAll = useAutopilotOn(ALL_MISSIONS);
  const stored = useMissionStore((s) => s.missions[props.mission.id]);
  const mission = stored ?? props.mission;
  const policy = mission.policy;
  const previousPolicy = useRef(policy);
  const savedRevision = useRef<bigint | null>(null);
  const initial = previousPolicy.current;
  const liveRuns = useMissionStore((s) => selectLiveRunCount(s, mission.id));
  const { maxRepairCycle } = useMissionStore(useShallow((s) => {
    const tasks = selectTaskList(s, mission.id);
    const cached = taskUsage.get(tasks);
    if (cached) return cached;
    const maxima = { maxRepairCycle: 0 };
    for (const task of tasks) {
      maxima.maxRepairCycle = Math.max(maxima.maxRepairCycle, task.repair_cycle);
    }
    taskUsage.set(tasks, maxima);
    return maxima;
  }));
  const runs = useMissionStore(useShallow((s) => selectMissionRuns(s, mission.id)));
  const usage = summarizeUsage(runs);

  const [draft] = useState(() => useMissionUiStore.getState().getUi(mission.id).limitsDraft);
  const [fullAccess, setFullAccess] = useState(draft?.fullAccess ?? (initial.full_access === true));
  const [repairText, setRepairText] = useState(draft?.repair ?? String(initial.max_repair_cycles));
  const [parallelText, setParallelText] = useState(draft?.parallel ?? String(initial.max_parallel_runs));
  const [costText, setCostText] = useState(() => draft?.cost ?? (initial.max_cost_usd_micros === null ? "" : microsToDollars(BigInt(initial.max_cost_usd_micros))));
  const [unknown, setUnknown] = useState<UnknownCostPolicy>(draft?.unknown ?? initial.unknown_cost);
  const [touched, setTouched] = useState<Partial<Record<LimitField, boolean>>>(() => ({
    fullAccess: draft?.fullAccess !== undefined,
    repair: draft?.repair !== undefined,
    parallel: draft?.parallel !== undefined,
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
      ...(touched.fullAccess && { fullAccess }),
      ...(touched.repair && { repair: repairText }),
      ...(touched.parallel && { parallel: parallelText }),
      ...(touched.cost && { cost: costText }),
      ...(touched.unknown && { unknown }),
    } : undefined;
    useMissionUiStore.getState().patchUi(mission.id, { limitsDraft: pendingDraft.current });
  }, [mission.id, dirty, touched, fullAccess, repairText, parallelText, costText, unknown]);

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
    if (!touched.fullAccess && prev.full_access !== policy.full_access) setFullAccess(policy.full_access === true);
    if (!touched.repair && prev.max_repair_cycles !== policy.max_repair_cycles) setRepairText(String(policy.max_repair_cycles));
    if (!touched.parallel && prev.max_parallel_runs !== policy.max_parallel_runs) setParallelText(String(policy.max_parallel_runs));
    if (!touched.cost && prev.max_cost_usd_micros !== policy.max_cost_usd_micros) {
      setCostText(policy.max_cost_usd_micros === null ? "" : microsToDollars(BigInt(policy.max_cost_usd_micros)));
    }
    if (!touched.unknown && prev.unknown_cost !== policy.unknown_cost) setUnknown(policy.unknown_cost);
  }, [policy, mission.revision, touched]);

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
      fullAccess: String(baseline.full_access === true),
      repair: String(baseline.max_repair_cycles),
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

  const save = async () => {
    setValidation(null);
    setError(null);
    setSaved(false);
    // 저장 버튼으로 초점이 옮겨질 때 이미 조정된 값의 안내는 다음 편집까지 유지한다.
    const repair = clampLimit(repairText, 0, CEILING.max_repair_cycles);
    const parallel = clampLimit(parallelText, 1, CEILING.max_parallel_runs);
    if (!repair) return setValidation({ field: "repair", messageKey: "missions.limits.invalidNumber" });
    if (!parallel) return setValidation({ field: "parallel", messageKey: "missions.limits.invalidNumber" });
    const cost = parseLimitCost(costText);
    if (cost === undefined) {
      setValidation({ field: "cost", messageKey: "missions.create.costInvalid" });
      return;
    }
    if (repair.clamped || parallel.clamped) {
      setRepairText(String(repair.value));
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
          ...(touched.fullAccess ? {
            full_access: fullAccess,
            allow_automatic_plan_apply: fullAccess || latest.policy.allow_automatic_plan_apply,
          } : {}),
          ...(touched.repair ? { max_repair_cycles: repair.value } : {}),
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
      <label className="mission-create-check">
        <input type="checkbox" checked={fullAccess} disabled={disabled}
          data-testid="limits-full-access" aria-describedby={delegationId}
          onChange={(event) => {
            setFullAccess(event.target.checked);
            touch("fullAccess", String(event.target.checked));
          }} />
        {t("missions.create.fullAccess")}
      </label>
      <p className="muted" id={delegationId}>{t("missions.limits.fullAccessHint")}</p>
      {/* 정책이 아니라 이 기기의 설정이라 ‘한도 저장’을 거치지 않고 바로 적용한다. */}
      <label className="mission-create-check">
        <input type="checkbox" checked={autopilot} disabled={!editable || autopilotAll}
          data-testid="limits-autopilot" aria-describedby={autopilotId}
          onChange={(event) => setAutopilot(mission.id, event.target.checked)} />
        {t("missions.autopilot.label")}
      </label>
      <label className="mission-create-check">
        <input type="checkbox" checked={autopilotAll}
          data-testid="limits-autopilot-all" aria-describedby={autopilotId}
          onChange={(event) => setAutopilot(ALL_MISSIONS, event.target.checked)} />
        {t("missions.autopilot.all")}
      </label>
      <p className="muted" id={autopilotId}>{t("missions.autopilot.hint", { max: CEILING.max_repair_cycles })}</p>
      {countRow("repair", t("missions.limits.repairCycles"), repairText, setRepairText, 0, CEILING.max_repair_cycles,
        t("missions.limits.usage", { used: maxRepairCycle, limit: policy.max_repair_cycles }))}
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
