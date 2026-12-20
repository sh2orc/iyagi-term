/**
 * 팀 편집기(05-ui §5): 만든 뒤에도 역할별 모델 연결을 바꾼다.
 *
 * - 대상은 작업 정책이 허용한 역할(`policy.allowed_roles`)이다. lead·builder와,
 *   독립 리뷰가 켜져 있으면 reviewer는 뺄 수 없다(데몬 policy.update와 같은 규칙).
 *   integrator처럼 선택 역할은 `맡기지 않음`으로 뺀다.
 * - 목록은 활성 연결 전부다. 역할이 맡는 할 일 종류를 지원하지 않는 연결은 비활성 +
 *   이유를 보인다 — 임의 모델 대체는 하지 않는다(05 §3).
 * - 저장은 mission.policy.update다. 고른 연결을 `allowed_binding_ids`에 합집합으로
 *   더하기만 하고 빼지 않는다(실행 중인 Run이 쓰는 연결을 지우면 데몬이 거절한다).
 *   더 이상 활성이 아닌 fallback은 저장할 때 떨군다 — 데몬은 primary·fallback 모두
 *   활성 연결을 요구한다.
 * - 이미 보낸 할 일은 그대로 두고 다음 배정부터 새 연결을 쓴다.
 * - 저장은 mutateWithResync, 오류는 MissionErrorNotice.
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { Role } from "../../generated/Role";
import type { RoleBinding } from "../../generated/RoleBinding";
import { useI18n } from "../../i18n";
import { bindingSupportsRole } from "./bindingSupport";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { MissionErrorNotice, missionError, StaleActionError, type MissionUiError } from "./errors";
import { roleLabel, runtimeNames } from "./labels";
import { mutateWithResync } from "./mutation";
import { useMissionUiStore, type TeamEdits } from "./uiStore";
import { newRequestId } from "./viewUtils";
import "./decisions.css";

/**
 * 화면에 두는 역할 순서. 팀 템플릿이 쓰는 네 역할을 앞에 두고 나머지 역할을 뒤에
 * 둔다 — 정책이 허용했거나 이미 배정된 역할만 남기므로, 목록에서 빠진 역할이
 * 저장할 때 조용히 사라지는 일은 없다.
 */
const ROLE_ORDER: readonly Role[] = [
  "lead", "builder", "reviewer", "integrator",
  "researcher", "architect", "test_author", "specialist", "diagnostician", "documenter",
];
/** 데몬 policy.update가 받는 상태. */
const EDITABLE_STATES = ["draft", "running", "paused"];
/** 역할을 비울 수 없을 때 select가 쓰는 값. */
const NONE = "";

export interface MissionTeamEditorProps {
  mission: Mission;
  onClose?: () => void;
  onSaved?: () => void;
}

/** 역할 → 현재 primary 연결 ID(없으면 null). */
function primaryFor(bindings: RoleBinding[], role: Role): string | null {
  return bindings.find((binding) => binding.role === role)?.primary_binding_id ?? null;
}

const EMPTY_EDITS: TeamEdits = {};
const backups = (mission: Pick<Mission, "role_bindings">, role: Role) =>
  mission.role_bindings.find(row => row.role === role)?.fallback_binding_ids ?? [];
const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => b[i] === id);

function withoutRoles(edits: TeamEdits, roles: Role[]): TeamEdits {
  if (!roles.length) return edits;
  const remaining = { ...edits };
  for (const role of roles) delete remaining[role];
  return remaining;
}

/** lead·builder는 언제나, reviewer는 독립 리뷰가 켜져 있을 때 필수다(데몬 start 검사와 같다). */
export function requiredTeamRole(mission: Mission, role: Role): boolean {
  if (role === "lead" || role === "builder") return true;
  return role === "reviewer" && mission.policy.require_independent_review;
}

export function MissionTeamEditor(props: MissionTeamEditorProps): JSX.Element {
  // 저장 응답이 스토어보다 먼저 오면 다음 편집과 저장은 방금 확정된 배정을 기준으로 한다.
  const teamSave = useMissionUiStore(s => s.perMission[props.mission.id]?.teamSave);
  const confirmed = teamSave?.confirmed;
  const withConfirmedTeam = (snapshot: Mission) =>
    confirmed?.id === snapshot.id && BigInt(confirmed.revision) > BigInt(snapshot.revision)
      ? { ...snapshot, ...confirmed }
      : snapshot;
  const mission = withConfirmedTeam(props.mission);
  const { t } = useI18n();
  const titleId = useId();
  const missingRequiredId = useId();
  const [bindings, setBindings] = useState<Binding[] | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<MissionUiError | null>(null);
  const edits = useMissionUiStore(s => s.perMission[mission.id]?.teamEdits ?? EMPTY_EDITS);
  const setEdits = useCallback((change: (current: TeamEdits) => TeamEdits) => {
    const store = useMissionUiStore.getState();
    const current = store.getUi(mission.id).teamEdits ?? EMPTY_EDITS;
    const next = change(current);
    if (next !== current) store.patchUi(mission.id, { teamEdits: next });
  }, [mission.id]);
  const busy = teamSave?.status === "pending";
  const saved = teamSave?.status === "saved";
  const error = teamSave?.error;
  const sectionRef = useRef<HTMLElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const emptyNotice = useRef<HTMLParagraphElement>(null);
  const editable = EDITABLE_STATES.includes(mission.state);
  // 허용 역할 + 이미 배정된 역할(정책과 어긋난 기록도 저장에서 잃지 않는다).
  const roles = ROLE_ORDER.filter(
    (role) => mission.policy.allowed_roles.includes(role) || mission.role_bindings.some((binding) => binding.role === role),
  );

  useEffect(() => {
    let alive = true;
    setBindings(null);
    setLoadError(null);
    const client = getMissionClient();
    if (!client) {
      setBindings([]);
      setLoadError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    const unsubscribe = subscribeMissionClient(() => {
      alive = false;
      setLoadAttempt(attempt => attempt + 1);
    });
    client.bindingList().then(
      (result) => {
        if (alive) setBindings(result.bindings.filter((binding) => binding.enabled));
      },
      (cause) => {
        if (alive) {
          setBindings([]);
          setLoadError(missionError(t, cause));
        }
      },
    );
    return () => {
      alive = false;
      unsubscribe();
    };
    // 편집기 진입과 연결 교체, 수동 재시도 때만 선택지를 읽는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mission.id, loadAttempt]);

  // 메뉴가 사라져도 조회 중 Esc와 Tab을 받는다. 사용자가 옮긴 초점은 응답 후에도 유지한다.
  useEffect(() => {
    const active = document.activeElement;
    if (active && active !== document.body && active !== sectionRef.current) return;
    if (bindings === null) {
      sectionRef.current?.focus();
      return;
    }
    (emptyNotice.current
      ?? sectionRef.current?.querySelector<HTMLSelectElement>('select[aria-invalid="true"]:enabled')
      ?? sectionRef.current?.querySelector<HTMLElement>("select:not(:disabled), button:not(:disabled)"))?.focus();
  }, [bindings]);

  // 저장 결과가 스토어에 반영된 역할은 이후의 원격 변경도 그대로 따라간다.
  useEffect(() => {
    setEdits((current) => {
      const applied = ROLE_ORDER.filter(role => {
        const edit = current[role];
        return edit && edit.value === primaryFor(mission.role_bindings, role) &&
          (!edit.fallback || sameOrder(edit.fallback.value, backups(mission, role)));
      });
      return withoutRoles(current, applied);
    });
  }, [mission.role_bindings, setEdits]);

  const pickFor = (role: Role) => edits[role] ? edits[role].value : primaryFor(mission.role_bindings, role);
  const dirty = roles.some((role) => pickFor(role) !== primaryFor(mission.role_bindings, role) || !!edits[role]?.fallback);
  const showSaved = saved && confirmed?.id === mission.id && ROLE_ORDER.every(
    role => primaryFor(confirmed.role_bindings, role) === primaryFor(mission.role_bindings, role)
      && sameOrder(backups(confirmed, role), backups(mission, role)),
  );
  const missingRequired = roles.filter((role) => requiredTeamRole(mission, role) && !pickFor(role));
  // 저장 시 선택 역할까지 모든 배정을 보내므로 기존 연결도 사용 가능해야 한다.
  const missingBindings = roles.filter((role) => {
    const picked = pickFor(role);
    return picked && !bindings?.some((binding) => binding.id === picked);
  });
  const disabled = busy || !editable || bindings === null || loadError !== null;
  const canSave = !disabled && dirty && missingRequired.length === 0 && missingBindings.length === 0;

  // 재시도 버튼이 사라지거나 저장 버튼이 비활성화되어 초점을 잃은 경우만 복귀한다.
  useEffect(() => {
    if (busy || (document.activeElement !== document.body && document.activeElement !== saveButton.current)) return;
    if (saved) closeButton.current?.focus();
    else if (error && canSave) saveButton.current?.focus();
  }, [busy, saved, error, canSave]);

  const save = async () => {
    const store = useMissionUiStore.getState();
    if (!canSave || store.getUi(mission.id).teamSave?.status === "pending") return;
    const fail = (cause: unknown) => store.patchUi(mission.id, {
      teamSave: { status: "failed", confirmed, error: missionError(t, cause) },
    });
    const client = getMissionClient();
    if (!client) {
      fail(new Error(t("missions.sync.noClient")));
      return;
    }
    // 저장 중 닫고 다시 편집한 역할은 이전 요청의 응답으로 지우지 않는다.
    const clearSubmitted = (roles: readonly Role[]) => setEdits(current =>
      withoutRoles(current, roles.filter(role => edits[role] && current[role] === edits[role])),
    );
    const pending = { status: "pending" as const, confirmed };
    store.patchUi(mission.id, { teamSave: pending });
    const current = () => store.getUi(mission.id).teamSave === pending;
    try {
      const team = await mutateWithResync(mission.id, async (snapshot) => {
        const latest = withConfirmedTeam(snapshot);
        const conflicts = ROLE_ORDER.filter((role) => {
          const edit = edits[role];
          if (!edit) return false;
          const primary = primaryFor(latest.role_bindings, role);
          if (edit.fallback && !sameOrder(backups(latest, role), edit.fallback.previous)
            && !sameOrder(backups(latest, role), edit.fallback.value)) return true;
          if (edit.value !== null && !latest.policy.allowed_roles.includes(role)) return true;
          return primary !== edit.previous && primary !== edit.value;
        });
        if (conflicts.length) {
          clearSubmitted(conflicts);
          throw new StaleActionError();
        }
        // 다른 편집자가 방금 등록한 fallback도 현재 연결 목록으로 확인한다.
        const hasFallbacks = latest.role_bindings.some((binding) => binding.fallback_binding_ids.length > 0)
          || ROLE_ORDER.some(role => edits[role]?.fallback?.value.length);
        const catalog = hasFallbacks ? (await client.bindingList()).bindings : [];
        const enabled = new Set(catalog.filter((binding) => binding.enabled).map((binding) => binding.id));
        const chosen: RoleBinding[] = [];
        for (const role of ROLE_ORDER) {
          const previous = latest.role_bindings.find((binding) => binding.role === role);
          const primary = edits[role] ? edits[role].value : previous?.primary_binding_id;
          if (!primary) continue;
          const requested = edits[role]?.fallback?.value;
          const route = catalog.find(b => b.id === primary)?.auth_route;
          if (requested?.some(id => !catalog.some(b => b.id === id && b.enabled &&
            b.auth_route === route && (route === "local" || route === "subscription") && bindingSupportsRole(b, role)))) {
            throw new StaleActionError();
          }
          chosen.push({
            role,
            primary_binding_id: primary,
            fallback_binding_ids: (requested ?? previous?.fallback_binding_ids ?? []).filter((id) => id !== primary && enabled.has(id)),
          });
        }
        // 허용 목록은 더하기만 한다: 실행 중인 Run이 쓰는 연결을 빼면 데몬이 거절한다.
        const allowed = new Set(latest.policy.allowed_binding_ids);
        for (const binding of chosen) {
          allowed.add(binding.primary_binding_id);
          for (const id of binding.fallback_binding_ids) allowed.add(id);
        }
        const policy = { ...latest.policy, allowed_binding_ids: [...allowed] };
        const result = await client.missionPolicyUpdate({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          policy,
          role_bindings: chosen,
        });
        return { id: latest.id, revision: result.revision, policy, role_bindings: chosen };
      });
      if (!current()) return;
      store.patchUi(mission.id, { teamSave: { status: "saved", confirmed: team } });
      // 저장 중에는 입력이 잠긴다. 외부 변경으로 저장한 버전을 건너뛰어도
      // 확정된 초안이 더 최신 배정을 가리지 않도록 여기서 비운다.
      clearSubmitted(ROLE_ORDER);
      props.onSaved?.();
    } catch (cause) {
      if (current()) fail(cause);
    }
  };

  const roleRow = (role: Role) => {
    const picked = pickFor(role);
    const missing = missingBindings.includes(role);
    const unassigned = missingRequired.includes(role);
    const route = bindings?.find(b => b.id === picked)?.auth_route;
    const alternatives = bindings?.filter(b => b.id !== picked && b.auth_route === route &&
      (route === "subscription" || route === "local") && bindingSupportsRole(b, role)) ?? [];
    const ordered = edits[role]?.fallback?.value ?? backups(mission, role);
    return (
      // 팀 목록의 할 일 행(단추)과 class를 나누어 쓴다 — 같은 이름이면 손가락 커서·강조 테두리가 붙고 격자가 덮였다.
      <div className="mission-team-editor-row" key={role} data-testid={`team-row-${role}`}>
        <label>
          {roleLabel(t, role)}
          <select
            value={picked ?? NONE}
            disabled={disabled}
            aria-invalid={missing || unassigned || undefined}
            aria-describedby={unassigned ? missingRequiredId : undefined}
            data-testid={`team-pick-${role}`}
            onChange={(event) => {
              const value = event.target.value || null;
              const previous = primaryFor(mission.role_bindings, role);
              useMissionUiStore.getState().patchUi(mission.id, { teamSave: { status: "editing", confirmed } });
              setEdits((current) => {
                const edited = current[role]?.fallback;
                const route = bindings?.find(b => b.id === value)?.auth_route;
                const fallback = edited && value ? {
                  previous: edited.previous,
                  value: edited.value.filter(id => id !== value && bindings?.some(b => b.id === id && b.auth_route === route)),
                } : undefined;
                if (value === previous && (!fallback || sameOrder(fallback.previous, fallback.value))) {
                  return withoutRoles(current, [role]);
                }
                return { ...current, [role]: { previous, value, fallback } };
              });
            }}
          >
            {requiredTeamRole(mission, role) ? (
              // 필수 역할은 비울 수 없다. 아직 비어 있으면 첫 연결이 고른 것처럼
              // 보이지 않도록 고를 수 없는 자리를 둔다.
              picked ? null : <option value={NONE} disabled>{t("missions.team.choose")}</option>
            ) : (
              <option value={NONE}>{t("missions.team.unassigned")}</option>
            )}
            {picked && missing ? (
              <option value={picked}>{t("missions.team.missingBinding")}</option>
            ) : null}
            {(bindings ?? []).map((binding) => {
              const supported = bindingSupportsRole(binding, role);
              const name = binding.label || binding.model_id;
              return (
                <option key={binding.id} value={binding.id} disabled={!supported}>
                  {supported
                    ? [runtimeNames[binding.runtime], binding.label, binding.model_id].filter(Boolean).join(" · ")
                    : t("missions.team.unsupportedOption", { model: name })}
                </option>
              );
            })}
          </select>
        </label>
        {requiredTeamRole(mission, role) ? (
          <span className="muted">{t("missions.team.required")}</span>
        ) : (
          <span className="muted">{t("missions.team.optional")}</span>
        )}
        {picked && alternatives.length > 0 && <details className="mission-fallbacks">
          <summary>{t("missions.team.fallback", { count: alternatives.filter(b => ordered.includes(b.id)).length })}</summary>
          <small>{t("missions.team.fallbackHint")}</small>
          {alternatives.map(b => {
            const index = ordered.indexOf(b.id);
            return <label key={b.id}>
              <input type="checkbox" checked={index >= 0} disabled={disabled} data-fallback-id={b.id}
                onChange={() => {
                  const value = (index >= 0 ? ordered.filter(id => id !== b.id) : [...ordered, b.id])
                    .filter(id => alternatives.some(candidate => candidate.id === id));
                  const previous = primaryFor(mission.role_bindings, role);
                  const original = edits[role]?.fallback?.previous ?? backups(mission, role);
                  useMissionUiStore.getState().patchUi(mission.id, { teamSave: { status: "editing", confirmed } });
                  setEdits(current => {
                    if (picked === previous && sameOrder(original, value)) return withoutRoles(current, [role]);
                    return { ...current, [role]: { previous: current[role] ? current[role].previous : previous, value: picked,
                      fallback: { previous: original, value } } };
                  });
                }} />
              {index >= 0 && <b>{index + 1}</b>}
              {[runtimeNames[b.runtime], b.label, b.model_id].filter(Boolean).join(" · ")}
            </label>;
          })}
        </details>}
      </div>
    );
  };

  return (
    <section ref={sectionRef} tabIndex={-1} className="mission-team-editor" aria-labelledby={titleId} data-testid="mission-team-editor">
      <h4 id={titleId}>{t("missions.team.title")}</h4>
      <p id={`team-applies-${mission.id}`} className="muted">{t("missions.team.applies")}</p>
      {bindings === null ? (
        <p className="muted" role="status">{t("missions.detail.reassignLoading")}</p>
      ) : loadError === null ? roles.map(roleRow) : null}
      {bindings !== null && loadError === null && bindings.length === 0 ? (
        <p ref={emptyNotice} className="muted" role="status" tabIndex={-1} data-testid="team-no-bindings">
          {t("missions.error.reason.bindingsMissing")}
        </p>
      ) : null}
      {loadError ? <MissionErrorNotice error={{ ...loadError, action: "retry" }}
        onRetry={() => setLoadAttempt((attempt) => attempt + 1)} /> : null}
      {!editable ? <p className="muted" data-testid="team-not-editable">{t("missions.team.notEditable")}</p> : null}
      {missingRequired.length > 0 ? (
        <p id={missingRequiredId} className="mission-area-error" role="alert" data-testid="team-missing-required">
          {t("missions.team.missingRequired", { roles: missingRequired.map((role) => roleLabel(t, role)).join(", ") })}
        </p>
      ) : null}
      <div className="mission-limits-actions">
        <button
          type="button"
          className="primary"
          disabled={!canSave}
          onClick={() => void save()}
          ref={saveButton}
          data-testid="team-save"
        >
          {t("missions.team.save")}
        </button>
        {props.onClose ? (
          <button ref={closeButton} type="button" onClick={props.onClose} data-testid="team-close">
            {t("missions.common.close")}
          </button>
        ) : null}
        <span role="status" data-testid={showSaved ? "team-saved" : undefined}>
          {busy ? t("missions.common.saving") : showSaved ? t("missions.team.saved")
            : dirty ? t("missions.team.unsaved") : null}
        </span>
      </div>
      {error ? (
        <MissionErrorNotice error={error} onRetry={canSave ? () => void save() : undefined} />
      ) : null}
    </section>
  );
}
