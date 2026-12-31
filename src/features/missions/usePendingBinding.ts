import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { shallow } from "zustand/shallow";
import type { Binding } from "../../generated/Binding";
import type { BindingUsage } from "../../generated/BindingUsage";
import type { Task } from "../../generated/Task";
import { sha256Hex } from "../daemon/sha256";
import { bindingSupportsTask, canAssignTask, installationCheckFailed } from "./bindingSupport";
import { blockedByBinding, waitingForQuota } from "./executionKind";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { missionReadGuard, useMissionConnectionStore } from "./missionConnection";
import type { LabelTranslate } from "./labels";
import { assignmentKey, type OfficeBinding } from "./officeAssignment";

type BindingName = OfficeBinding & { label: string };

// Keep opaque references off display objects and out of serialized UI keys.
type LaunchSettings = Pick<Binding,
  "program" | "runtime_version" | "experimental_version" | "auth_route" | "credential_ref" | "endpoint_ref" |
  "estimated_run_cost_usd_micros" | "resource_policy" | "capabilities">;
const launchDetails = new WeakMap<OfficeBinding, LaunchSettings & { installationFailed: boolean }>();

export function reviewedInstallationFailed(binding?: OfficeBinding) {
  return !!binding && launchDetails.get(binding)?.installationFailed === true;
}

export function reviewedCodexSubscription(binding?: OfficeBinding) {
  return binding?.runtime === "codex" && binding.provider_id === "openai" &&
    launchDetails.get(binding)?.auth_route === "subscription";
}

export function reviewedTaskUnsupported(binding: OfficeBinding | undefined, kind: Task["kind"]) {
  const capabilities = binding && launchDetails.get(binding)?.capabilities;
  return !!binding && !!capabilities && !bindingSupportsTask({
    enabled: binding.enabled !== false, runtime: binding.runtime, capabilities,
  }, kind);
}

export function reviewedEstimate(binding?: OfficeBinding) {
  return binding && launchDetails.get(binding)?.estimated_run_cost_usd_micros;
}

export function reviewedResources(binding?: OfficeBinding) {
  return binding && launchDetails.get(binding)?.resource_policy;
}

// Keep the same identity after restoring a draft without storing the CLI
// path or account and endpoint references. Labels and run statistics don't
// change where an instruction goes. Cache only immutable catalog projections.
const routeKeys = new WeakMap<OfficeBinding, string>();
export function instructionRouteKey(binding: OfficeBinding | Binding) {
  const projected = launchDetails.get(binding);
  const route = projected ?? ("auth_route" in binding ? binding : undefined);
  if (!route) return undefined;
  const cached = projected && routeKeys.get(binding);
  if (cached) return cached;
  const key = sha256Hex(new TextEncoder().encode(JSON.stringify([
    binding.id, route.program, route.auth_route, route.credential_ref, route.endpoint_ref,
  ])));
  if (projected) routeKeys.set(binding, key);
  return key;
}

// A model or Effort edit alone does not change sign-in. A connection can keep
// its ID while switching providers, executables, endpoints or credentials.
export function sameAuthSettings(before: Binding, target: Binding | OfficeBinding): boolean | undefined {
  if (before.runtime !== target.runtime ||
      (target.provider_id !== undefined && before.provider_id !== target.provider_id)) return false;
  const route = "auth_route" in target ? target : launchDetails.get(target);
  if (!route || target.provider_id === undefined) return undefined;
  return before.auth_route === route.auth_route && before.program === route.program &&
    before.credential_ref === route.credential_ref && before.endpoint_ref === route.endpoint_ref;
}

export function retryAuthStatus(failed: Binding | null, retryId: string | null | undefined, saved?: OfficeBinding) {
  if (!retryId) return "current";
  if (!saved || saved.id !== retryId || saved.enabled === false) return "unconfirmed";
  if (!failed) return "current";
  const same = sameAuthSettings(failed, saved);
  if (same === undefined) return "unconfirmed";
  if (!same) return "changed";
  return failed.id !== saved.id || failed.model_id !== saved.model_id || (failed.effort ?? null) !== (saved.effort ?? null)
    ? "shared" : "current";
}

// Return only display-safe changes, never paths or opaque references.
export function retryRouteChanges(t: LabelTranslate, before: Binding, target: Binding | OfficeBinding) {
  const next = "auth_route" in target ? target : launchDetails.get(target);
  const changes: string[] = [];
  if (!next) return changes;
  if (before.auth_route !== next.auth_route) {
    changes.push(t("missions.settings.auth") + " · " + t(`missions.settings.auth.${before.auth_route}`) +
      " → " + t(`missions.settings.auth.${next.auth_route}`));
  }
  if (before.runtime === target.runtime && before.program !== next.program) changes.push(t("missions.detail.programChanged"));
  if (before.credential_ref !== next.credential_ref) changes.push(t("missions.detail.credentialChanged"));
  if (before.endpoint_ref !== next.endpoint_ref) changes.push(t("missions.detail.endpointChanged"));
  return changes;
}

function sameLaunchSettings(a: LaunchSettings, b: LaunchSettings, retry: boolean) {
  return a.program === b.program && a.auth_route === b.auth_route &&
    a.credential_ref === b.credential_ref && a.endpoint_ref === b.endpoint_ref &&
    (!retry || (a.estimated_run_cost_usd_micros === b.estimated_run_cost_usd_micros &&
      shallow(a.resource_policy, b.resource_policy)));
}

export function matchesReviewedBinding(reviewed: OfficeBinding | undefined, fresh: Binding, retryKind?: Task["kind"]) {
  const details = reviewed && launchDetails.get(reviewed);
  return !!details && reviewed?.enabled !== false && fresh.enabled && assignmentKey(reviewed) === assignmentKey(fresh) &&
    (!retryKind || canAssignTask(fresh, retryKind)) && sameLaunchSettings(details, fresh, !!retryKind);
}

// A model or effort rejected by one CLI version may work after an upgrade.
function sameCliVersion(a: LaunchSettings, b: LaunchSettings) {
  return a.runtime_version === b.runtime_version && (a.experimental_version ?? null) === (b.experimental_version ?? null);
}

export function matchesReviewedSession(reviewed: OfficeBinding | undefined, binding: Binding, kind: Task["kind"]) {
  const details = reviewed && launchDetails.get(reviewed);
  return !!details && sameCliVersion(details, binding) && matchesReviewedBinding(reviewed, binding, kind);
}

// Decisions can reopen in another view with a fresh catalog projection.
export function sameReviewedSession(checked: OfficeBinding, current: OfficeBinding | undefined) {
  if (!current || !current.enabled || assignmentKey(checked) !== assignmentKey(current)) return false;
  const a = launchDetails.get(checked), b = launchDetails.get(current);
  return !!a && !!b && !b.installationFailed && sameCliVersion(a, b) && sameLaunchSettings(a, b, true);
}

// Editing a connection keeps its ID. Invalidate only mounted views that display it.
const edits = new Set<(id: string) => void>();

export function notifyBindingEdited(client: NonNullable<ReturnType<typeof getMissionClient>>, id: string) {
  if (client === getMissionClient()) for (const update of edits) update(id);
}

export function subscribeBindingEdits(update: (id: string) => void) {
  edits.add(update);
  return () => { edits.delete(update); };
}

// 새 연결이나 설치 확인 결과는 목록을 갱신하되 기존 메시지 수신자 변경으로 처리하지 않는다.
const availability = new Set<(id: string) => void>();

export function notifyBindingAvailability(client: NonNullable<ReturnType<typeof getMissionClient>>, id: string) {
  if (client === getMissionClient()) for (const update of availability) update(id);
}

export function subscribeBindingCatalog(update: (id: string) => void) {
  const unsubscribe = subscribeBindingEdits(update);
  availability.add(update);
  return () => { unsubscribe(); availability.delete(update); };
}

// An attempt that needs a reply or retry can reveal edits made in another window.
export function bindingBlockKey(tasks?: readonly Task[] | null, includeEndedAttempts = false) {
  return JSON.stringify(tasks?.filter(task => task.binding_id && (blockedByBinding(task) || waitingForQuota(task) ||
    (includeEndedAttempts && (task.state === "awaiting_input" || task.state === "failed") && !task.active_run_id)))
    .map(task => [task.id, task.binding_id, task.blocked_code, task.attempt_count]) ?? []);
}

// 한 계획에서 여러 연결을 비교할 때도 카탈로그는 한 번만 읽고 표시용 필드만 남긴다.
export function useBindingCatalog(ids: readonly string[], refresh = 0, tasks?: readonly Task[] | null) {
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const session = useMissionConnectionStore(s => !ids.length || s.status === "disconnected" ? null : s.reconnects);
  const key = useMemo(() => ids.length ? JSON.stringify([...new Set(ids)].sort()) : "", [ids]);
  const [revision, setRevision] = useState(0);
  const blocks = useMemo(() => key ? bindingBlockKey(tasks, true) : "", [tasks, key]);
  const request = useMemo(() => ({ clientVersion, session, key, revision, refresh, blocks }),
    [clientVersion, session, key, revision, refresh, blocks]);
  const [result, setResult] = useState<{ request: typeof request; models: Map<string, BindingName> | null; usage?: BindingUsage[] | null }>();
  useEffect(() => {
    const client = getMissionClient();
    if (!client || request.session === null || !request.key || request.clientVersion !== getMissionClientVersion()) return;
    const connected = missionReadGuard(client);
    if (!connected() || request.session !== useMissionConnectionStore.getState().reconnects) return;
    const wanted = new Set<string>(JSON.parse(request.key));
    let active = true;
    const update = (id: string) => {
      if (wanted.has(id)) setRevision(value => value + 1);
    };
    const unsubscribe = subscribeBindingCatalog(update);
    void client.bindingList().then(({ bindings, usage }) => {
      if (!active || !connected()) return;
      const models = new Map<string, BindingName>();
      for (const binding of bindings) {
        if (!wanted.has(binding.id)) continue;
        const { id, label, model_id, runtime, provider_id, effort, program, auth_route, credential_ref, endpoint_ref } = binding;
        const name = { id, label, model_id, runtime, provider_id, effort, enabled: binding.enabled };
        launchDetails.set(name, { capabilities: binding.capabilities, installationFailed: installationCheckFailed(binding), program, auth_route, credential_ref, endpoint_ref,
          runtime_version: binding.runtime_version, experimental_version: binding.experimental_version,
          estimated_run_cost_usd_micros: binding.estimated_run_cost_usd_micros, resource_policy: { ...binding.resource_policy } });
        models.set(id, name);
      }
      setResult({ request, models, usage });
    }, () => { if (active && connected()) setResult({ request, models: null }); });
    return () => { active = false; unsubscribe(); };
  }, [request]);
  const models = result?.request === request ? result.models : undefined;
  return { models: models ?? undefined, usage: models && result?.usage || undefined, failed: models === null, retry: () => setRevision(value => value + 1) };
}

export function usePendingBindings(ids: readonly string[]) {
  return useBindingCatalog(ids).models;
}

export function usePendingBinding(id: string | null, task?: Task) {
  const names = useBindingCatalog(id ? [id] : [], 0, task ? [task] : undefined).models;
  return id ? names?.get(id) : undefined;
}
