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

import { useEffect, useId, useRef, useState } from "react";
import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { Role } from "../../generated/Role";
import type { RoleBinding } from "../../generated/RoleBinding";
import { useI18n } from "../../i18n";
import { bindingSupportsRole } from "./bindingSupport";
import { getMissionClient } from "./clientAccess";
import { MissionErrorNotice, missionError, StaleActionError, type MissionUiError } from "./errors";
import { roleLabel } from "./labels";
import { mutateWithResync } from "./mutation";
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

type TeamEdits = Partial<Record<Role, { previous: string | null; value: string | null }>>;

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
  const [confirmed, setConfirmed] = useState<Pick<Mission, "id" | "revision" | "policy" | "role_bindings"> | null>(null);
  const withConfirmedTeam = (snapshot: Mission) =>
    confirmed?.id === snapshot.id && BigInt(confirmed.revision) > BigInt(snapshot.revision)
      ? { ...snapshot, ...confirmed }
      : snapshot;
  const mission = withConfirmedTeam(props.mission);
  const { t } = useI18n();
  const titleId = useId();
  const [bindings, setBindings] = useState<Binding[] | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<MissionUiError | null>(null);
  const [edits, setEdits] = useState<TeamEdits>({});
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<MissionUiError | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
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
    };
    // 선택지 목록은 편집기를 열거나 조회를 다시 시도할 때 읽는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mission.id, loadAttempt]);

  // 메뉴 항목에서 열면 그 항목이 사라져 초점이 문서 맨 앞에 남는다(Esc도 닿지 않았다) — 목록을 읽은 뒤
  // 첫 칸으로 옮긴다. 사용자가 이미 다른 곳에 둔 초점은 빼앗지 않는다.
  useEffect(() => {
    if (bindings === null || (document.activeElement !== null && document.activeElement !== document.body)) return;
    sectionRef.current?.querySelector<HTMLElement>("select:not(:disabled), button:not(:disabled)")?.focus();
  }, [bindings]);

  // 저장 결과가 스토어에 반영된 역할은 이후의 원격 변경도 그대로 따라간다.
  useEffect(() => {
    setEdits((current) => {
      const applied = ROLE_ORDER.filter((role) => current[role]?.value === primaryFor(mission.role_bindings, role));
      return withoutRoles(current, applied);
    });
  }, [mission.role_bindings]);

  const pickFor = (role: Role) => edits[role] ? edits[role].value : primaryFor(mission.role_bindings, role);
  const dirty = roles.some((role) => pickFor(role) !== primaryFor(mission.role_bindings, role));
  const missingRequired = roles.filter((role) => requiredTeamRole(mission, role) && !pickFor(role));
  const disabled = busy || !editable || bindings === null || loadError !== null;
  const canSave = !disabled && dirty && missingRequired.length === 0;

  const save = async () => {
    if (!canSave) return;
    const client = getMissionClient();
    if (!client) {
      setError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const team = await mutateWithResync(mission.id, async (snapshot) => {
        const latest = withConfirmedTeam(snapshot);
        const conflicts = ROLE_ORDER.filter((role) => {
          const edit = edits[role];
          if (!edit) return false;
          const primary = primaryFor(latest.role_bindings, role);
          if (edit.value !== null && !latest.policy.allowed_roles.includes(role)) return true;
          return primary !== edit.previous && primary !== edit.value;
        });
        if (conflicts.length) {
          setEdits((current) => withoutRoles(current, conflicts));
          throw new StaleActionError();
        }
        // 다른 편집자가 방금 등록한 fallback도 현재 연결 목록으로 확인한다.
        const hasFallbacks = latest.role_bindings.some((binding) => binding.fallback_binding_ids.length > 0);
        const catalog = hasFallbacks ? (await client.bindingList()).bindings : [];
        const enabled = new Set(catalog.filter((binding) => binding.enabled).map((binding) => binding.id));
        const chosen: RoleBinding[] = [];
        for (const role of ROLE_ORDER) {
          const previous = latest.role_bindings.find((binding) => binding.role === role);
          const primary = edits[role] ? edits[role].value : previous?.primary_binding_id;
          if (!primary) continue;
          chosen.push({
            role,
            primary_binding_id: primary,
            fallback_binding_ids: (previous?.fallback_binding_ids ?? []).filter((id) => id !== primary && enabled.has(id)),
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
      setConfirmed(team);
      setSaved(true);
      props.onSaved?.();
    } catch (cause) {
      setError(missionError(t, cause));
    } finally {
      setBusy(false);
    }
  };

  const roleRow = (role: Role) => {
    const picked = pickFor(role);
    const known = (bindings ?? []).some((binding) => binding.id === picked);
    return (
      // 팀 목록의 할 일 행(단추)과 class를 나누어 쓴다 — 같은 이름이면 손가락 커서·강조 테두리가 붙고 격자가 덮였다.
      <div className="mission-team-editor-row" key={role} data-testid={`team-row-${role}`}>
        <label>
          {roleLabel(t, role)}
          <select
            value={picked ?? NONE}
            disabled={disabled}
            data-testid={`team-pick-${role}`}
            onChange={(event) => {
              const value = event.target.value || null;
              const previous = primaryFor(mission.role_bindings, role);
              setSaved(false);
              setError(null);
              setEdits((current) => {
                if (value === previous) return withoutRoles(current, [role]);
                return { ...current, [role]: { previous, value } };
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
            {picked && !known ? (
              <option value={picked}>{t("missions.team.missingBinding")}</option>
            ) : null}
            {(bindings ?? []).map((binding) => {
              const supported = bindingSupportsRole(binding, role);
              const name = binding.label || binding.model_id;
              return (
                <option key={binding.id} value={binding.id} disabled={!supported}>
                  {supported
                    ? binding.label
                      ? `${binding.label} · ${binding.model_id}`
                      : binding.model_id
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
      </div>
    );
  };

  return (
    <section ref={sectionRef} className="mission-team-editor" aria-labelledby={titleId} data-testid="mission-team-editor">
      <h4 id={titleId}>{t("missions.team.title")}</h4>
      <p className="muted">{t("missions.team.applies")}</p>
      {bindings === null ? <p className="muted">…</p> : loadError === null ? roles.map(roleRow) : null}
      {bindings !== null && loadError === null && bindings.length === 0 ? (
        <p className="muted" data-testid="team-no-bindings">{t("missions.detail.noModel")}</p>
      ) : null}
      {loadError ? <MissionErrorNotice error={{ ...loadError, action: "retry" }}
        onRetry={() => setLoadAttempt((attempt) => attempt + 1)} /> : null}
      {!editable ? <p className="muted" data-testid="team-not-editable">{t("missions.team.notEditable")}</p> : null}
      {missingRequired.length > 0 ? (
        <p className="mission-area-error" role="alert" data-testid="team-missing-required">
          {t("missions.team.missingRequired", { roles: missingRequired.map((role) => roleLabel(t, role)).join(", ") })}
        </p>
      ) : null}
      <div className="mission-limits-actions">
        <button
          type="button"
          className="primary"
          disabled={!canSave}
          onClick={() => void save()}
          data-testid="team-save"
        >
          {t("missions.team.save")}
        </button>
        {props.onClose ? (
          <button type="button" onClick={props.onClose} data-testid="team-close">
            {t("missions.common.close")}
          </button>
        ) : null}
      </div>
      {saved ? <p role="status" data-testid="team-saved">{t("missions.team.saved")}</p> : null}
      {error ? (
        <MissionErrorNotice error={error} onRetry={canSave ? () => void save() : undefined} />
      ) : null}
    </section>
  );
}
