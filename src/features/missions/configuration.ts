import type { Binding } from "../../generated/Binding";
import type { Policy } from "../../generated/Policy";
import type { Role } from "../../generated/Role";
import type { RoleBinding } from "../../generated/RoleBinding";
import type { RuntimeKind } from "../../generated/RuntimeKind";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import { canAssignRole, isExperimentalBinding, roleTaskKind, validResourcePolicy } from "./bindingSupport";
import defaults from "../../../docs/orchestration/defaults.json";
import { newRequestId } from "./viewUtils";

/** Daemon policy ceiling for one run's time limit; larger mission policies are rejected. */
export const RUN_TIME_LIMIT_CEILING_MS: number = defaults.policy_ceiling.run_time_limit_ms;
export const MAX_ATTEMPTS_PER_TASK = defaults.policy_ceiling.max_attempts_per_task;

export function missionPolicy(bindingIds: string[] = []): Policy {
  return { max_parallel_runs: defaults.max_parallel_runs_per_mission, max_attempts_per_task: defaults.max_attempts_per_task,
    max_repair_cycles: defaults.max_repair_cycles, max_automatic_starts: defaults.max_automatic_mission_starts,
    active_time_limit_ms: String(defaults.mission_active_time_limit_ms), run_time_limit_ms: String(defaults.run_time_limit_ms),
    max_cost_usd_micros: null, unknown_cost: "allow_with_notice", allow_network: false, allow_automatic_plan_apply: true,
    allow_recovery_of_unsent: true, allowed_binding_ids: bindingIds, allowed_roles: ["lead", "builder", "reviewer", "integrator"],
    allowed_verification_ids: [], require_independent_review: true, require_enforced_verification: false };
}
/** 리뷰를 포함한 팀의 역할(빠른 설정·설정의 팀 저장이 만드는 네 역할). */
export const REVIEWED_TEAM_ROLES: readonly Role[] = ["lead", "builder", "reviewer", "integrator"];
/** Value of the "enter manually" option in model selects — a mode switch, never a model id. */
export const CUSTOM_MODEL_OPTION = "__manual__";

/**
 * 작업을 시작하기 전에 자동 실행이 가능한 연결을 확인할 역할(계약 B · 데몬 start 검사와 같다).
 * 리뷰 포함이면 lead·builder·reviewer, 리뷰 생략이면 lead·builder가 필수다.
 * integrator는 선택 역할이라 팀에 있을 때만 기능을 검사한다 — 없으면 통합 충돌 때
 * "Integrator에게 해결 요청" 선택지가 없을 뿐 시작은 막지 않는다.
 */
export function requiredMissionRoles(requireReview: boolean, teamRoles: readonly Role[]): Role[] {
  const roles: Role[] = requireReview ? ["lead", "builder", "reviewer"] : ["lead", "builder"];
  if (teamRoles.includes("integrator")) roles.push("integrator");
  return roles;
}

/** 리뷰어가 연결되어 있고 팀 정책이 독립 리뷰를 요구할 때 기본으로 리뷰를 포함한다. */
export function teamRequiresReview(template: TeamTemplate): boolean {
  return template.policy.require_independent_review !== false &&
    template.role_bindings.some(entry => entry.role === "reviewer");
}

export function findReadyTeam(templates: TeamTemplate[], bindings: Binding[], preferredId?: string | null) {
  const ready = (team: TeamTemplate) =>
    checkTeamRoles(team, bindings, teamRequiresReview(team)).missing.length === 0;
  const preferred = preferredId ? templates.find(team => team.id === preferredId) : undefined;
  return preferred && ready(preferred) ? preferred : templates.find(ready);
}

/** 시작 안내와 작성 패널은 같은 필수 역할과 기본 연결을 검사한다. */
export function checkTeamRoles(template: TeamTemplate | null, bindings: Binding[] | null, requireReview: boolean) {
  const missing: Role[] = [];
  let experimental = false;
  if (!template || !bindings) return { missing, experimental };
  const configured = new Map(bindings.map(binding => [binding.id, binding]));
  const roles = template.role_bindings.map(entry => entry.role);
  for (const role of requiredMissionRoles(requireReview, roles)) {
    const entry = template.role_bindings.find(candidate => candidate.role === role);
    const model = entry && configured.get(entry.primary_binding_id);
    if (!model || !canAssignRole(model, role)) missing.push(role);
    else if (isExperimentalBinding(model, roleTaskKind(role))) experimental = true;
  }
  return { missing, experimental };
}

/**
 * 리뷰 포함/생략을 정책에 반영한다(계약 B). 생략이면 독립 리뷰를 끄고 허용 역할에서
 * reviewer를 뺀다 — 역할 연결에서 reviewer를 빼는 일은 missionRoleBindings가 맡는다.
 */
export function policyWithReviewMode(policy: Policy, requireReview: boolean): Policy {
  if (requireReview) return { ...policy, require_independent_review: true };
  return { ...policy, require_independent_review: false, allowed_roles: policy.allowed_roles.filter((role) => role !== "reviewer") };
}

/** Every connection that takes a role's new tasks: the primary and the CLIs that share its work. */
export const roleMembers = (entry: RoleBinding) => [entry.primary_binding_id, ...(entry.pool_binding_ids ?? [])];

/** 리뷰 생략이면 reviewer 역할 연결을 뺀다. */
export function missionRoleBindings<T extends { role: Role }>(bindings: readonly T[], requireReview: boolean): T[] {
  return requireReview ? [...bindings] : bindings.filter((binding) => binding.role !== "reviewer");
}

/** Keep the same name visible in the empty field and in the save request. */
export function suggestedTeamName(models: string[], teams: readonly TeamTemplate[]): string {
  const labels = [...new Set(models.filter(Boolean))];
  if (!labels.length) return "";
  const base = labels.join(" + ");
  const used = new Set(teams.map(team => team.label));
  if (!used.has(base)) return base;
  let index = 2;
  while (used.has(base + " (" + index + ")")) index++;
  return base + " (" + index + ")";
}

/** 이 앱이 만드는 모든 연결의 자원 정책 — 설정 화면은 이 값을 보여 주거나 고치지 않는다. */
export function defaultResourcePolicy(): Binding["resource_policy"] {
  return { reservation_bytes: "2147483648", cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null };
}

export function newBinding(runtime: RuntimeKind = "codex"): Binding {
  const unknown = { supported: false, reason_code: "not_checked" };
  return { id: newRequestId(), revision: "0", label: "", runtime, program: "", runtime_version: null, experimental_version: null, local_evidence: null,
    provider_id: runtime === "claude" ? "anthropic" : runtime === "gemini" ? "google" : runtime === "kimi" ? "kimi" : "openai", model_id: "", effort: null, auth_route: runtime === "opencode" ? "api_key" : "subscription",
    credential_ref: null, endpoint_ref: null, checked_at: null, enabled: true, estimated_run_cost_usd_micros: null,
    resource_policy: defaultResourcePolicy(),
    capabilities: { structured_result: unknown, events: unknown, cancel: unknown, resume: unknown, steer: unknown, approval_reply: unknown,
      read_only: unknown, scoped_write: unknown, model_listing: unknown, usage: unknown, native_terminal_attach: unknown } };
}
/** Reject accidental key pastes before a binding crosses RPC. */
export function validConnectionRefs(binding: Pick<Binding, "credential_ref" | "endpoint_ref">): boolean {
  const uuid="[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
  return (binding.credential_ref===null || new RegExp(`^keyring:${uuid}$`).test(binding.credential_ref))
    && (binding.endpoint_ref===null || new RegExp(`^${uuid}$`).test(binding.endpoint_ref));
}
export { validResourcePolicy };
/**
 * 설정 화면은 연결의 resource_policy를 보여 주지 않으니, binding.save가 범위를 검사하기 전에 저장된
 * 올바르지 않은 정책은 보낼 때 템플릿 값으로 바로잡는다. 올바른 값은 다른 클라이언트가 저장한 것도 그대로 둔다.
 */
export function bindingForSave(binding: Binding): Binding {
  return validResourcePolicy(binding.resource_policy) ? binding : { ...binding, resource_policy: defaultResourcePolicy() };
}
export { parseCommandArgs } from "../app/commandArgs";
/** Parse dollars without floating-point rounding or accepting NaN/negative caps. */
export function dollarsToMicros(text: string): string | null {
  if (!text.trim()) return null;
  // A leading $ is how people write a USD amount; the field is labelled USD anyway.
  const amount = text.trim().replace(/^\$\s*/, "");
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(amount.startsWith(".") ? "0" + amount : amount);
  if (!match) throw new Error("invalid_cost");
  const value=BigInt(match[1])*1_000_000n+BigInt((match[2] ?? "").padEnd(6,"0"));
  if (value<=0n || value>9_223_372_036_854_775_807n) throw new Error("invalid_cost");
  return value.toString();
}
