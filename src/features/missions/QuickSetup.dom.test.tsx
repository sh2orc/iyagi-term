/**
 * 빠른 설정: CLI 감지 카드의 정직한 표시(호환 등급 배지)와 원클릭 팀 생성(연결 저장/재사용 →
 * 설치 확인 → 네 역할 검증 → 팀 저장/재사용), 미검증 버전의 실험적 사용 동의(계약 A).
 * 클라이언트는 필요한 메서드만 가진 스텁.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import type { DaemonClient } from "../daemon/client";
import type { Binding } from "../../generated/Binding";
import type { BindingProbeParams } from "../../generated/BindingProbeParams";
import type { BindingSaveParams } from "../../generated/BindingSaveParams";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import type { InstallationStatus } from "../../generated/InstallationStatus";
import type { Role } from "../../generated/Role";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import type { TemplateSaveParams } from "../../generated/TemplateSaveParams";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import * as links from "../security/linkOpener";
import { RpcClientError } from "../daemon/client";
import { CUSTOM_MODEL_OPTION, missionPolicy, newBinding } from "./configuration";
import { QuickSetup, type PrepareRoles } from "./QuickSetup";
import { newRequestId } from "./viewUtils";
import { click, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue, type RenderHandle } from "./testSupport";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});
afterEach(() => vi.unstubAllGlobals());

/**
 * The Z.ai key lives in the desktop key store behind the Tauri bridge, and the card reads it
 * through this module. `isTauri()` stays real: only the case that cares about the key installs the
 * bridge marker, so every other case keeps the "status unknown" path a browser build would take.
 */
const minimaxKeyStore = vi.hoisted(() => ({ configured: false }));
const zaiKeyStore = vi.hoisted(() => ({ configured: false, reads: 0 }));
const readZaiKey = vi.hoisted(() => vi.fn(async () => {
  zaiKeyStore.reads += 1;
  return { configured: zaiKeyStore.configured };
}));
vi.mock("../subscriptions/client", () => ({
  SUBSCRIPTION_REFRESH_EVENT: "iyagi-subscription-refresh",
  getMinimaxKeyStatus: async () => ({ configured: minimaxKeyStore.configured }),
  getZaiKeyStatus: readZaiKey,
}));
function installTauriBridge(): () => void {
  const host = window as unknown as Record<string, unknown>;
  host.__TAURI_INTERNALS__ = {};
  return () => { delete host.__TAURI_INTERNALS__; };
}

const allRoles: Role[] = ["lead", "builder", "reviewer", "integrator"];

function detected(overrides: Partial<DetectedRuntime> & Pick<DetectedRuntime, "runtime">): DetectedRuntime {
  return {
    program: `/usr/local/bin/${overrides.runtime}`, version: "0.154.0", installation: "verified", login: "found",
    configured_model_id: null, suggested_provider_id: overrides.runtime === "claude" ? "anthropic" : "openai",
    proven_model_id: null, models: [], verified_roles: [],
    grade: overrides.installation === "not_found" ? "not_installed" : "verified", experimental_roles: [], ...overrides,
  };
}

function withCapabilities(binding: Binding, reason: string | null): Binding {
  const capabilities = { ...binding.capabilities };
  for (const key of Object.keys(capabilities) as Array<keyof Binding["capabilities"]>) {
    capabilities[key] = { supported: true, reason_code: reason };
  }
  return { ...binding, capabilities, runtime_version: binding.experimental_version ?? "0.154.0", checked_at: "2026-09-17T00:00:00Z" };
}

function withVerifiedCapabilities(binding: Binding): Binding {
  const capabilities = { ...binding.capabilities };
  for (const key of Object.keys(capabilities) as Array<keyof Binding["capabilities"]>) {
    capabilities[key] = { supported: true, reason_code: null };
  }
  return { ...binding, capabilities, runtime_version: "0.154.0", checked_at: "2026-09-17T00:00:00Z" };
}

function stubClient(options: {
  runtimes: DetectedRuntime[]; bindings?: Binding[]; templates?: TeamTemplate[];
  probe?: (binding: Binding) => Binding; installation?: InstallationStatus;
}) {
  const bindings = [...(options.bindings ?? [])];
  const templates = [...(options.templates ?? [])];
  const stub = {
    runtimeDetect: vi.fn(async () => ({ runtimes: options.runtimes })),
    bindingList: vi.fn(async () => ({ bindings: bindings.map(binding => ({ ...binding })) })),
    bindingSave: vi.fn(async (params: BindingSaveParams) => {
      const saved = { ...params.binding, revision: "1" };
      // 데몬처럼 같은 id는 덮어쓴다. 쌓으면 확인이 예전 사본(잘못된 정책)을 읽는다.
      const index = bindings.findIndex(binding => binding.id === saved.id);
      if (index < 0) bindings.push(saved); else bindings[index] = saved;
      return { binding: saved };
    }),
    bindingProbe: vi.fn(async (params: BindingProbeParams) => {
      const stored = bindings.find(binding => binding.id === params.binding_id);
      if (!stored) throw new Error("unknown binding");
      const probed = { ...(options.probe ?? withVerifiedCapabilities)(stored), revision: String(Number(stored.revision) + 1) };
      return { binding: probed, models: [], installation: options.installation ?? "verified" };
    }),
    templateList: vi.fn(async () => ({ templates: templates.map(template => ({ ...template })) })),
    templateSave: vi.fn(async (params: TemplateSaveParams) => {
      const saved = { ...params.template, revision: "1" };
      templates.push(saved);
      return { template: saved };
    }),
  };
  return { stub, client: stub as unknown as DaemonClient };
}

function card(handle: RenderHandle, name: string): HTMLElement {
  const node = handle.container.querySelector<HTMLElement>(`[role=group][aria-label="${name}"]`);
  if (!node) throw new Error(`Missing card: ${name}`);
  return node;
}
function button(root: Element, key: string): HTMLButtonElement {
  const node = [...root.querySelectorAll("button")].find(candidate => candidate.textContent === t(key));
  if (!node) throw new Error(`Missing button: ${key}`);
  return node;
}

it.each(["ko", "en"] as const)("%s 검증된 Codex로 연결을 저장·확인하고 네 역할 팀을 만든다", async language => {
  useI18nStore.setState({ language });
  const { stub, client } = stubClient({ runtimes: [
    detected({ runtime: "codex", proven_model_id: "gpt-5.6-luna", configured_model_id: "gpt-5.5",
      models: [{ id: "gpt-5.6-luna", efforts: [] }, { id: "gpt-6-astra", efforts: [] }], verified_roles: [...allRoles], experimental_roles: [...allRoles] }),
    detected({ runtime: "claude", installation: "not_found", program: "", version: null, login: "unknown" }),
    detected({ runtime: "opencode", login: "unknown" }),
  ] });
  const onTeamCreated = vi.fn();
  const onBindingSaved = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} onBindingSaved={onBindingSaved} />);
  try {
    await flushAsync();
    expect(stub.runtimeDetect).toHaveBeenCalledTimes(1);
    expect(handle.container.querySelector("h3")?.textContent).toBe(t("missions.quickSetup.title"));
    expect(handle.container.textContent).toContain(t("missions.quickSetup.intro"));
    const codex = card(handle, "Codex");
    expect(codex.textContent).toContain(t("missions.quickSetup.grade.verified"));
    expect(codex.querySelector("[data-grade]")?.getAttribute("data-grade")).toBe("verified");
    expect(codex.textContent).toContain(t("missions.quickSetup.version", { version: "0.154.0" }));
    expect(codex.textContent).toContain("/usr/local/bin/codex");
    expect(codex.textContent).toContain(t("missions.quickSetup.login.found"));
    const select = codex.querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")!;
    // configured_model_id wins as the default — it's what the user set up in the CLI, not just
    // the one live evidence happened to pin.
    expect(select.value).toBe("gpt-5.5");
    // Every model is a choice, in one order: configured model, then proven model, then the runtime's
    // advertised list — deduped (gpt-5.6-luna is both proven_model_id and advertised, but appears
    // once) — and manual entry last. The proven one is labelled as such.
    expect([...select.options].map(option => option.value)).toEqual(["gpt-5.5", "gpt-5.6-luna", "gpt-6-astra", CUSTOM_MODEL_OPTION]);
    expect([...select.options].map(option => option.textContent)).toEqual(["gpt-5.5", t("missions.quickSetup.modelVerified", { model: "gpt-5.6-luna" }), "gpt-6-astra", t("missions.quickSetup.modelCustom")]);
    expect(codex.querySelector("[data-testid=quick-setup-model-manual]")).toBeNull();
    // A model other than the pinned one is a plain choice now (11 §8): the pin is a sort hint,
    // not a reason to warn or to ask for consent.
    expect(codex.querySelector(".mission-quick-setup-warning")).toBeNull();
    expect(codex.querySelector("[data-testid=quick-setup-experimental]")).toBeNull();
    setValue(select, "gpt-5.6-luna");
    expect(codex.querySelector("[data-testid=quick-setup-experimental]")).toBeNull();
    // No progress or outcome is announced before the user acts.
    expect(handle.container.querySelector("[role=status]")).toBeNull();

    click(button(codex, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    const save = stub.bindingSave.mock.calls[0][0];
    expect(save.expected_revision).toBe("0");
    expect(save.binding).toMatchObject({ runtime: "codex", label: "Codex · gpt-5.6-luna", program: "/usr/local/bin/codex", provider_id: "openai",
      model_id: "gpt-5.6-luna", auth_route: "subscription", credential_ref: null, endpoint_ref: null, enabled: true, experimental_version: null });
    expect(stub.bindingProbe).toHaveBeenCalledWith({ binding_id: save.binding.id });
    // The stored connection is reported right after saving and again with the probe result.
    expect(onBindingSaved).toHaveBeenCalledTimes(2);
    expect(onBindingSaved.mock.calls[0][0]).toMatchObject({ id: save.binding.id, revision: "1", model_id: "gpt-5.6-luna", runtime_version: null });
    expect(onBindingSaved.mock.calls[1][0]).toMatchObject({ id: save.binding.id, revision: "2", runtime_version: "0.154.0" });
    expect(onBindingSaved.mock.invocationCallOrder[1]).toBeLessThan(onTeamCreated.mock.invocationCallOrder[0]);
    expect(stub.templateList).toHaveBeenCalledWith({ repository_id: null });
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
    const template = stub.templateSave.mock.calls[0][0].template;
    expect(template).toMatchObject({ label: "Codex · gpt-5.6-luna", repository_id: null, revision: "0" });
    expect(template.role_bindings).toEqual(allRoles.map(role => ({ role, primary_binding_id: save.binding.id, fallback_binding_ids: [] })));
    expect(template.policy.allowed_binding_ids).toEqual([save.binding.id]);
    expect(template.policy.require_independent_review).toBe(true);
    expect(onTeamCreated).toHaveBeenCalledTimes(1);
    expect(onTeamCreated.mock.calls[0][0]).toMatchObject({ id: template.id, label: "Codex · gpt-5.6-luna" });
    expect(codex.querySelector("[role=status]")?.textContent).toBe(t("missions.quickSetup.done", { label: "Codex · gpt-5.6-luna" }));
    expect(handle.container.querySelector("[role=alert]")).toBeNull();
    expect(button(codex, "missions.quickSetup.create").disabled).toBe(false);
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 검증된 Codex에서 핀과 다른 모델을 골라도 동의 없이 그 모델로 팀을 만든다", async language => {
  useI18nStore.setState({ language });
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "codex", proven_model_id: "gpt-5.6-luna", configured_model_id: "gpt-6-astra",
      models: [{ id: "gpt-6-astra", efforts: [] }, { id: "gpt-5.6-sol", efforts: [] }, { id: "gpt-5.6-luna", efforts: [] }],
      verified_roles: [...allRoles], experimental_roles: [...allRoles] })],
    // 모델 적합성은 런타임이 판단한다(11 §8): 핀과 다른 모델도 이 PC의 자가 진단으로 열린다.
    probe: binding => withCapabilities(binding, "local_probe"),
  });
  const onTeamCreated = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    const select = codex.querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")!;
    // The whole catalog is on offer, and the CLI's configured model is what the card starts on.
    expect(select.value).toBe("gpt-6-astra");
    expect([...select.options].map(option => option.value)).toEqual(["gpt-6-astra", "gpt-5.6-luna", "gpt-5.6-sol", CUSTOM_MODEL_OPTION]);
    // Nothing about the pinned model blocks or warns any more.
    expect(codex.querySelector("[data-grade]")?.getAttribute("data-grade")).toBe("verified");
    expect(codex.querySelector(".mission-quick-setup-warning")).toBeNull();
    expect(codex.querySelector("[data-testid=quick-setup-experimental]")).toBeNull();
    expect(codex.querySelector(".mission-quick-setup-reason")).toBeNull();
    expect(button(codex, "missions.quickSetup.create").disabled).toBe(false);

    click(button(codex, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ runtime: "codex", label: "Codex · gpt-6-astra", model_id: "gpt-6-astra", experimental_version: null });
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
    const template = stub.templateSave.mock.calls[0][0].template;
    expect(template.label).toBe("Codex · gpt-6-astra");
    expect(template.role_bindings.map(entry => entry.role)).toEqual(allRoles);
    expect(template.policy.require_independent_review).toBe(true);
    expect(onTeamCreated).toHaveBeenCalledTimes(1);

    // Back on the pinned model nothing changes either.
    setValue(select, "gpt-5.6-luna");
    expect(codex.querySelector("[data-testid=quick-setup-experimental]")).toBeNull();
    expect(button(codex, "missions.quickSetup.create").disabled).toBe(false);

    // Manual entry is a mode: the select stays on it while an id is typed, even one the catalog names.
    setValue(select, CUSTOM_MODEL_OPTION);
    const manual = codex.querySelector<HTMLInputElement>("[data-testid=quick-setup-model-manual]")!;
    expect(manual.value).toBe("");
    expect(button(codex, "missions.quickSetup.create").disabled).toBe(true);
    setValue(manual, "gpt-5.6-luna");
    expect(select.value).toBe(CUSTOM_MODEL_OPTION);
    expect(codex.querySelector("[data-testid=quick-setup-model-manual]")).not.toBeNull();
    expect(button(codex, "missions.quickSetup.create").disabled).toBe(false);
  } finally { handle.unmount(); }
});

it("reuses a matching saved connection and team without saving either again", async () => {
  const existing = withVerifiedCapabilities({ ...newBinding("codex"), id: "binding-match", revision: "3", label: "My Codex",
    program: "/usr/local/bin/codex", provider_id: "openai", model_id: "gpt-5.6-luna" });
  // Same model through an API key is a different connection and must not be picked.
  const apiKey = { ...existing, id: "binding-api", auth_route: "api_key" as const,
    credential_ref: "keyring:11111111-1111-4111-8111-111111111111", endpoint_ref: "11111111-1111-4111-8111-111111111111" };
  const partialTeam: TeamTemplate = { id: "team-partial", revision: "1", label: "Mixed team", repository_id: null,
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: role === "integrator" ? apiKey.id : existing.id, fallback_binding_ids: [] })),
    policy: missionPolicy([existing.id, apiKey.id]) };
  const team: TeamTemplate = { id: "team-match", revision: "2", label: "Existing team", repository_id: null,
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: existing.id, fallback_binding_ids: [] })), policy: missionPolicy([existing.id]) };
  const optionalReview = { ...team, id: "team-optional-review", policy: { ...team.policy, require_independent_review: false } };
  const extraAllowed = { ...team, id: "team-extra", policy: missionPolicy([existing.id, apiKey.id]) };
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "codex", proven_model_id: "gpt-5.6-luna", verified_roles: [...allRoles] })],
    bindings: [apiKey, existing], templates: [partialTeam, optionalReview, extraAllowed, team],
  });
  const onTeamCreated = vi.fn();
  const onBindingSaved = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} onBindingSaved={onBindingSaved} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    click(button(codex, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).toHaveBeenCalledWith({ binding_id: existing.id });
    // Reuse saves nothing, but the probe still stores a new revision.
    expect(onBindingSaved).toHaveBeenCalledTimes(1);
    expect(onBindingSaved.mock.calls[0][0]).toMatchObject({ id: existing.id, revision: "4" });
    expect(stub.templateSave).not.toHaveBeenCalled();
    expect(onTeamCreated).toHaveBeenCalledWith(team);
    expect(codex.querySelector("[role=status]")?.textContent).toBe(t("missions.quickSetup.done", { label: "Existing team" }));
  } finally { handle.unmount(); }
});

it("Codex 단일 팀을 만들 때 Claude 대체 모델이 있는 기존 팀은 그대로 두고 새 팀만 재사용한다", async () => {
  const codex = withVerifiedCapabilities({ ...newBinding("codex"), program: "/usr/local/bin/codex",
    model_id: "app", effort: "high", label: "Codex" });
  const claude = withVerifiedCapabilities({ ...newBinding("claude"), model_id: "opus" });
  const mixed: TeamTemplate = {
    id: "mixed", revision: "1", repository_id: null, label: "Mixed",
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: codex.id,
      fallback_binding_ids: role === "builder" ? [claude.id] : [] })),
    policy: missionPolicy([codex.id, claude.id]),
  };
  const { stub, client } = stubClient({ bindings: [codex, claude], templates: [mixed],
    runtimes: [detected({ runtime: "codex", models: [{ id: "app", efforts: ["high"] }], verified_roles: allRoles })] });
  const created = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={created} />);
  try {
    await flushAsync();
    const panel = card(handle, "Codex");
    setValue(panel.querySelector<HTMLSelectElement>("[data-testid=mission-effort]")!, "high");
    for (let i = 0; i < 2; i++) {
      click(button(panel, "missions.quickSetup.create"));
      await flushAsync();
    }
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
    const saved = stub.templateSave.mock.calls[0][0].template;
    expect(saved.id).not.toBe(mixed.id);
    expect(saved.role_bindings).toEqual(allRoles.map(role => ({ role, primary_binding_id: codex.id, fallback_binding_ids: [] })));
    expect(saved.policy.allowed_binding_ids).toEqual([codex.id]);
    expect(created.mock.calls.map(([team]) => team.id)).toEqual([saved.id, saved.id]);
    expect(mixed.role_bindings.find(entry => entry.role === "builder")?.fallback_binding_ids).toEqual([claude.id]);
  } finally { handle.unmount(); }
});

it("빠른 모드에서 현재 모델이 지원하는 역할만 저장하고 다음 요청부터 같은 팀을 재사용한다", async () => {
  const roles: Role[] = ["lead", "builder"];
  const binding = { ...newBinding("codex"), program: "/usr/local/bin/codex", model_id: "test-model", experimental_version: "0.161.0" };
  const previousRoles: Role[] = [...roles, "integrator"];
  const previousTeam: TeamTemplate = {
    id: "team-with-integrator", revision: "1", label: "Integration team", repository_id: null,
    role_bindings: previousRoles.map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
    policy: { ...missionPolicy([binding.id]), allowed_roles: previousRoles, require_independent_review: false },
  };
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "codex", version: binding.experimental_version, grade: "unverified",
      configured_model_id: binding.model_id, experimental_roles: roles })],
    bindings: [binding], templates: [previousTeam],
  });
  const onTeamCreated = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    click(codex.querySelector<HTMLInputElement>("[data-testid=quick-setup-experimental-consent]")!);
    const create = button(codex, "missions.quickSetup.create");
    click(create);
    await flushAsync();
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
    const saved = stub.templateSave.mock.calls[0][0].template;
    expect(saved.id).not.toBe(previousTeam.id);
    expect(saved.role_bindings.map(entry => entry.role)).toEqual(roles);
    expect(saved.policy.require_independent_review).toBe(false);
    click(create);
    await flushAsync();
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
    expect(onTeamCreated).toHaveBeenCalledTimes(2);
    expect(onTeamCreated).toHaveBeenLastCalledWith(expect.objectContaining({ id: saved.id }));
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 설치 확인 후 역할 검증이 부족하면 팀을 만들지 않고 이유를 남긴다", async language => {
  useI18nStore.setState({ language });
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "claude", version: "2.1.0", configured_model_id: "claude-opus-5", verified_roles: ["lead", "reviewer"] })],
    probe: binding => {
      const probed = withVerifiedCapabilities(binding);
      return { ...probed, capabilities: { ...probed.capabilities, scoped_write: { supported: false, reason_code: "capability_unverified" } } };
    },
  });
  const onTeamCreated = vi.fn();
  const onBindingSaved = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} onBindingSaved={onBindingSaved} />);
  try {
    await flushAsync();
    const claude = card(handle, "Claude Code");
    expect(claude.textContent).toContain(t("missions.quickSetup.grade.verified"));
    expect(claude.textContent).toContain(t("missions.quickSetup.verified.partial", { roles: "Lead, Reviewer" }));
    expect(claude.textContent).toContain(t("missions.quickSetup.verified.partialNote"));
    expect(claude.querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")!.value).toBe("claude-opus-5");
    // Without a proven model there is nothing to contradict.
    expect(claude.querySelector(".mission-quick-setup-warning")).toBeNull();
    click(button(claude, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ runtime: "claude", provider_id: "anthropic", label: "Claude Code · claude-opus-5" });
    expect(stub.bindingProbe).toHaveBeenCalledTimes(1);
    expect(stub.templateList).not.toHaveBeenCalled();
    expect(stub.templateSave).not.toHaveBeenCalled();
    expect(onTeamCreated).not.toHaveBeenCalled();
    // Stopping before the team still reports the saved (and probed) connection.
    const savedId = stub.bindingSave.mock.calls[0][0].binding.id;
    expect(onBindingSaved.mock.calls.map(([binding]) => [binding.id, binding.revision])).toEqual([[savedId, "1"], [savedId, "2"]]);
    expect(claude.querySelector("[role=alert]")?.textContent).toBe(t("missions.quickSetup.rolesBlocked", { roles: "Builder, Integrator" }));
    expect(claude.querySelector("[role=status]")).toBeNull();
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s CLI 설치 확인 요청 실패를 안내하고 저장된 연결로 다시 확인한다", async language => {
  useI18nStore.setState({ language });
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "codex", proven_model_id: "gpt-5.6-luna", verified_roles: [...allRoles] })],
  });
  stub.bindingProbe.mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "storage offline"));
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    const create = button(codex, "missions.quickSetup.create");
    click(create);
    await flushAsync();
    const alert = codex.querySelector("[role=alert]")!;
    expect(alert.textContent).toContain(t("missions.error.code.storageUnavailable"));
    expect(alert.textContent).toContain(language === "ko" ? "연결은 저장" : "Connection saved");
    expect(alert.textContent).toContain(create.textContent);
    expect(stub.templateSave).not.toHaveBeenCalled();
    expect(create.disabled).toBe(false);
    click(create);
    await flushAsync();
    const id = stub.bindingSave.mock.calls[0][0].binding.id;
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingProbe.mock.calls.map(([params]) => params.binding_id)).toEqual([id, id]);
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
    expect(codex.querySelector("[role=alert]")).toBeNull();
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s CLI 설치 확인 시간 초과 후 저장된 연결로 재시도해 팀을 만든다", async language => {
  useI18nStore.setState({ language });
  const options = {
    runtimes: [detected({ runtime: "codex", proven_model_id: "gpt-5.6-luna", verified_roles: [...allRoles] })],
    installation: "timed_out" as InstallationStatus,
  };
  const { stub, client } = stubClient(options);
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    const create = button(codex, "missions.quickSetup.create");
    click(create);
    await flushAsync();
    expect(stub.bindingProbe).toHaveBeenCalledTimes(1);
    expect(stub.templateList).not.toHaveBeenCalled();
    expect(stub.templateSave).not.toHaveBeenCalled();
    expect(codex.querySelector("[role=alert]")?.textContent).toBe(t("missions.quickSetup.probeFailed", {
      reason: t("missions.settings.probeStatus.timed_out"), action: t("missions.quickSetup.create"),
    }));
    options.installation = "verified";
    expect(create.disabled).toBe(false);
    click(create);
    await flushAsync();
    const id = stub.bindingSave.mock.calls[0][0].binding.id;
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingProbe.mock.calls.map(([params]) => params.binding_id)).toEqual([id, id]);
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
    expect(codex.querySelector("[role=alert]")).toBeNull();
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 공식 설치 안내는 누락된 CLI만 열고 다시 찾기 결과를 반영한다", async language => {
  useI18nStore.setState({ language });
  const { client, stub } = stubClient({ runtimes: [] });
  const open = vi.spyOn(links, "openExternal").mockResolvedValue(false);
  const handle = renderUi(<QuickSetup client={client} />);
  const guide = (name: string) => [...handle.container.querySelectorAll("button")]
    .find(item => item.getAttribute("aria-label") === t("missions.quickSetup.installGuide", { name }));
  try {
    await flushAsync();
    expect(open).not.toHaveBeenCalled();
    for (const [name, url] of [
      ["Codex", "https://developers.openai.com/codex/cli/"],
      ["Claude Code", "https://code.claude.com/docs/en/quickstart"],
      ["Gemini CLI", "https://geminicli.com/docs/get-started/installation/"],
      ["OpenCode", "https://opencode.ai/docs/"],
    ]) {
      click(guide(name)!);
      await flushAsync();
      expect(open).toHaveBeenLastCalledWith(url);
      expect(handle.container.querySelector("[role=alert] code")?.textContent).toBe(url);
    }
    expect(stub.runtimeDetect).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave).not.toHaveBeenCalled();
    stub.runtimeDetect.mockResolvedValueOnce({ runtimes: [
      detected({ runtime: "codex" }), detected({ runtime: "claude", installation: "not_found" }),
    ] });
    click(button(handle.container, "missions.quickSetup.redetect"));
    await flushAsync();
    expect(guide("Codex")).toBeUndefined();
    expect(guide("Claude Code")).toBeDefined();
    expect(handle.container.querySelector("[role=alert] code")).toBeNull();
    open.mockResolvedValue(true);
    click(guide("Claude Code")!);
    await flushAsync();
    expect(handle.container.querySelector("[role=alert] code")).toBeNull();
  } finally {
    open.mockRestore();
    handle.unmount();
  }
});

it.each(["ko", "en"] as const)("%s CLI 탐지 실패별로 실행 경로와 재검사 방법을 안내한다", async language => {
  useI18nStore.setState({ language });
  const { client } = stubClient({ runtimes: [
    detected({ runtime: "codex", installation: "failed", grade: "unverified", version: null }),
    detected({ runtime: "claude", installation: "unrecognized_version", grade: "unverified", version: null }),
    detected({ runtime: "opencode", installation: "not_found", program: "", version: null }),
  ] });
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    const retry = button(handle.container, "missions.quickSetup.redetect");
    for (const [name, action] of [
      ["Codex", language === "ko" ? "실행 권한" : "execute permission"],
      ["Claude Code", "--version"],
      ["OpenCode", "PATH"],
    ]) {
      const group = card(handle, name);
      const create = button(group, "missions.quickSetup.create");
      const badge = group.querySelector(".mission-quick-setup-badge")!;
      expect(create.disabled).toBe(true);
      expect(badge.textContent).toContain(action);
      expect(create.getAttribute("aria-describedby")).toBe(badge.id);
    }
    expect(card(handle, "OpenCode").textContent).toContain(retry.textContent);
    expect(card(handle, "OpenCode").textContent).not.toContain(t("missions.quickSetup.opencodeManual"));
  } finally { handle.unmount(); }
});

it("로그인 상태를 확인할 수 없으면 미로그인으로 단정하지 않고 CLI별 로그인 방법을 안내한다", async () => {
  const { client } = stubClient({ runtimes: [
    detected({ runtime: "codex", login: "unknown" }),
    detected({ runtime: "claude", login: "unknown" }),
  ] });
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    for (const [name, command] of [["Codex", "codex login"], ["Claude Code", "claude"]] as const) {
      const login = card(handle, name).querySelector(".mission-quick-setup-login")!;
      expect(login.textContent).toContain(t("missions.quickSetup.login.unknown"));
      expect(login.querySelector("code")?.textContent).toBe(command);
      if (name === "Claude Code") expect(login.textContent).toContain("/login");
    }
  } finally { handle.unmount(); }
});

it("disables creation for missing CLIs, OpenCode, and empty models while stating why", async () => {
  const { stub, client } = stubClient({ runtimes: [
    detected({ runtime: "codex", version: "0.160.0", login: "not_found", verified_roles: [...allRoles] }),
    detected({ runtime: "claude", installation: "not_found", program: "", version: null, login: "not_found" }),
    detected({ runtime: "opencode", login: "unknown", configured_model_id: "glm-5.3" }),
  ] });
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    expect(codex.textContent).toContain(t("missions.quickSetup.grade.verified"));
    expect(codex.querySelector(".mission-quick-setup-login code")?.textContent).toBe("codex login");
    expect(codex.querySelector("input")!.value).toBe("");
    const codexCreate = button(codex, "missions.quickSetup.create");
    expect(codexCreate.disabled).toBe(true);
    // Installed but no model: the reason sits next to the disabled button.
    const reason = codex.querySelector<HTMLElement>(".mission-quick-setup-reason");
    expect(reason?.textContent).toBe(t("missions.quickSetup.modelRequired"));
    expect(codexCreate.getAttribute("aria-describedby")).toBe(reason?.id);
    setValue(codex.querySelector("input")!, "some-model");
    // Creation stays possible; the probe decides whether this model's roles can run.
    expect(button(codex, "missions.quickSetup.create").disabled).toBe(false);
    expect(codex.querySelector(".mission-quick-setup-reason")).toBeNull();
    expect(button(codex, "missions.quickSetup.create").hasAttribute("aria-describedby")).toBe(false);

    const claude = card(handle, "Claude Code");
    expect(claude.classList.contains("is-missing")).toBe(true);
    expect(claude.textContent).toContain(t("missions.quickSetup.grade.not_installed", { action: t("missions.quickSetup.redetect") }));
    expect(claude.querySelector("input")!.disabled).toBe(true);
    const missing = button(claude, "missions.quickSetup.create");
    expect(missing.disabled).toBe(true);
    // Missing CLIs and OpenCode already say why; no model prompt on top.
    expect(claude.querySelector(".mission-quick-setup-reason")).toBeNull();
    click(missing);

    const opencode = card(handle, "OpenCode");
    expect(opencode.textContent).toContain(t("missions.quickSetup.opencodeManual"));
    expect(opencode.querySelector("input")).toBeNull();
    const manual = button(opencode, "missions.quickSetup.create");
    expect(manual.disabled).toBe(true);
    expect(opencode.querySelector(".mission-quick-setup-reason")).toBeNull();
    click(manual);
    await flushAsync();
    expect(stub.bindingList).not.toHaveBeenCalled();
    expect(stub.bindingSave).not.toHaveBeenCalled();
  } finally { handle.unmount(); }
});

it.each(["전체 미감지", "일부 미감지"])("첫 미션에서 다시 찾기 옆에서 실행 경로 설정으로 이동한다 (%s)", async scenario => {
  const { MissionCreate } = await import("./MissionCreate");
  const client = installMockClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: scenario === "전체 미감지" ? [] : [
    detected({ runtime: "codex", installation: "verified" }),
    detected({ runtime: "claude", installation: "not_found", program: "", version: null }),
  ] });
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal", settingsGroup: null });
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await flushAsync(8);
    const toolbar = ui.container.querySelector(".mission-quick-setup-toolbar")!;
    const noneFound = t("missions.quickSetup.noneFound", { action: t("missions.quickSetup.redetect") });
    expect(toolbar.textContent?.includes(noneFound)).toBe(scenario === "전체 미감지");
    expect(toolbar.textContent).toContain(t("missions.settings.advanced"));
    expect(button(toolbar, "missions.quickSetup.redetect").disabled).toBe(false);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=create-submit]")?.disabled).toBe(true);
    click(button(toolbar, "missions.create.openSettings"));
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "missions" });
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("팀이 없는 미션 생성 화면의 OpenCode 카드에서 AI 작업 설정을 연다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const client = installMockClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [detected({ runtime: "opencode" })] });
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal", settingsGroup: null });
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await flushAsync(6);
    const open = button(card(ui, "OpenCode"), "missions.create.openSettings");
    expect(open.disabled).toBe(false);
    click(open);
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "missions" });
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it.each([null, "gemini-test"])("Gemini CLI 설정은 동의 후 로그인 경로와 모델을 저장해 팀을 만든다 (%s)", async configured => {
  const program = "/opt/AI Tools/bin/gemini";
  const { client, stub } = stubClient({ runtimes: [detected({
    runtime: "gemini", program, suggested_provider_id: "google", configured_model_id: configured,
    version: "0.30.0", grade: "unverified", experimental_roles: allRoles, login: "unknown",
  })] });
  const created = vi.fn();
  const ui = renderUi(<QuickSetup client={client} onTeamCreated={created} />);
  try {
    await flushAsync();
    const gemini = card(ui, "Gemini CLI");
    const create = button(gemini, "missions.quickSetup.create");
    expect(create.disabled).toBe(true);
    expect(gemini.querySelector(".mission-quick-setup-login code")?.textContent).toBe("gemini");
    click(gemini.querySelector("[data-testid=quick-setup-experimental-consent]"));
    click(create);
    await flushAsync(6);
    const saved = stub.bindingSave.mock.calls[0][0].binding;
    expect(saved).toMatchObject({
      runtime: "gemini", program, provider_id: "google", auth_route: "subscription",
      model_id: configured ?? "auto", experimental_version: "0.30.0", credential_ref: null, endpoint_ref: null,
    });
    expect(stub.bindingProbe).toHaveBeenCalledWith({ binding_id: saved.id });
    expect(created).toHaveBeenCalledTimes(1);
    expect(stub.templateSave.mock.calls[0][0].template.role_bindings.map(r => r.primary_binding_id)).toEqual(allRoles.map(() => saved.id));
  } finally { ui.unmount(); }
});

it("renders only the cards in compact mode and points OpenCode to settings", async () => {
  const { client } = stubClient({ runtimes: [detected({ runtime: "opencode", login: "unknown" })] });
  const handle = renderUi(<QuickSetup client={client} compact />);
  try {
    await flushAsync();
    expect(handle.container.querySelector("h3")).toBeNull();
    expect(handle.container.textContent).not.toContain(t("missions.quickSetup.intro"));
    expect(card(handle, "OpenCode").textContent).toContain(t("missions.quickSetup.opencodeManualSettings"));
    expect(button(handle.container, "missions.quickSetup.redetect").disabled).toBe(false);
  } finally { handle.unmount(); }
});

it.each([
  { language: "ko", compact: false, missing: ["codex", "claude", "opencode"] },
  { language: "en", compact: true, missing: [] },
] as const)("$language 설치된 CLI가 없으면 준비 방법을 안내하고 다시 찾으면 팀 만들기를 이어 간다", async ({ language, compact, missing }) => {
  useI18nStore.setState({ language });
  const { stub, client } = stubClient({ runtimes: [detected({ runtime: "codex" })] });
  stub.runtimeDetect.mockResolvedValueOnce({
    runtimes: missing.map(runtime =>
      detected({ runtime, installation: "not_found", program: "", version: null, login: "unknown" })),
  });
  const handle = renderUi(<QuickSetup client={client} compact={compact} />);
  try {
    const retry = button(handle.container, "missions.quickSetup.redetect");
    const hint = () => handle.container.querySelector(".mission-quick-setup-toolbar [role=status]");
    expect(hint()).toBeNull();
    await flushAsync();
    expect(handle.container.querySelectorAll(".is-missing")).toHaveLength(missing.length);
    expect(hint()).not.toBeNull();
    expect(hint()?.textContent).toContain("Codex CLI");
    expect(hint()?.textContent).toContain("Claude Code");
    expect(hint()?.textContent).toContain(language === "ko" ? "설치" : "Install");
    expect(hint()?.textContent).toContain(retry.textContent);
    expect(retry.getAttribute("aria-describedby")).toBe(hint()?.id);
    expect(retry.disabled).toBe(false);

    click(retry);
    expect(hint()).toBeNull();
    await flushAsync();
    expect(stub.runtimeDetect).toHaveBeenCalledTimes(2);
    expect(hint()).toBeNull();
    expect(retry.hasAttribute("aria-describedby")).toBe(false);
    const codex = card(handle, "Codex");
    setValue(codex.querySelector("input")!, "some-model");
    expect(button(codex, "missions.quickSetup.create").disabled).toBe(false);
    expect(stub.bindingSave).not.toHaveBeenCalled();
  } finally { handle.unmount(); }
});

it.each(["low", ""])("다시 찾기에서 사라진 강도를 자동으로 바꾸지 않고 선택한 값으로만 저장한다 · %s", async next => {
  const runtime = (efforts: string[]) => detected({ runtime: "codex", verified_roles: allRoles,
    models: [{ id: "app", efforts }] });
  const { stub, client } = stubClient({ runtimes: [runtime(next ? ["low"] : [])] });
  stub.runtimeDetect.mockResolvedValueOnce({ runtimes: [runtime(["low", "high"])] });
  const handle = renderUi(<QuickSetup client={client} />);
  const strength = () => card(handle, "Codex").querySelector<HTMLSelectElement>("[data-testid=mission-effort]")!;
  const create = () => button(card(handle, "Codex"), "missions.quickSetup.create");
  try {
    await flushAsync();
    setValue(strength(), "high");
    click(button(handle.container, "missions.quickSetup.redetect"));
    await flushAsync();
    expect(strength().value).toBe("high");
    expect(strength().getAttribute("aria-invalid")).toBe("true");
    const reason = strength().getAttribute("aria-describedby")!;
    expect(document.getElementById(reason)?.textContent).toBe(t("missions.teamPicker.effortUnavailable", { model: "app", effort: "high" }));
    expect(create().disabled).toBe(true);
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).not.toHaveBeenCalled();
    setValue(strength(), next);
    expect(create().disabled).toBe(false);
    expect(strength().hasAttribute("aria-invalid")).toBe(false);
    click(create());
    await flushAsync();
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ model_id: "app", effort: next || null });
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
  } finally { handle.unmount(); }
});

it("직접 입력한 모델의 공백은 강도를 바꾸지 않고 저장 응답이 다른 강도면 팀을 만들지 않는다", async () => {
  const { stub, client } = stubClient({ runtimes: [
    detected({ runtime: "codex", verified_roles: allRoles, models: [{ id: "app", efforts: ["high"] }] }),
  ] });
  stub.bindingSave.mockImplementationOnce(async ({ binding }) => ({ binding: { ...binding, revision: "1", effort: null } }));
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    setValue(codex.querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")!, CUSTOM_MODEL_OPTION);
    const model = codex.querySelector<HTMLInputElement>("[data-testid=quick-setup-model-manual]")!;
    setValue(model, " app ");
    const effort = codex.querySelector<HTMLSelectElement>("[data-testid=mission-effort]")!;
    setValue(effort, "high");
    setValue(model, "app");
    expect(effort.value).toBe("high");
    click(button(codex, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ model_id: "app", effort: "high" });
    expect(codex.textContent).toContain(t("missions.teamPicker.probeChanged"));
    expect(stub.bindingProbe).not.toHaveBeenCalled();
    expect(stub.templateSave).not.toHaveBeenCalled();
  } finally { handle.unmount(); }
});

it("CLI 설치 후 다시 찾으면 처음 발견한 모델로 팀 만들기를 이어 간다", async () => {
  const { stub, client } = stubClient({ runtimes: [
    detected({ runtime: "codex", models: [{ id: "gpt-5.5", efforts: [] }], verified_roles: [...allRoles] }),
  ] });
  stub.runtimeDetect.mockResolvedValueOnce({ runtimes: [
    detected({ runtime: "codex", installation: "not_found", program: "", version: null, login: "unknown" }),
  ] });
  const handle = renderUi(<QuickSetup client={client} compact />);
  try {
    await flushAsync();
    expect(button(card(handle, "Codex"), "missions.quickSetup.create").disabled).toBe(true);
    click(button(handle.container, "missions.quickSetup.redetect"));
    await flushAsync();
    const codex = card(handle, "Codex");
    const create = button(codex, "missions.quickSetup.create");
    expect(create.disabled).toBe(false);
    expect(codex.querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")?.value).toBe("gpt-5.5");
    expect(stub.bindingSave).not.toHaveBeenCalled();
    act(() => {
      create.click();
      create.click();
    });
    expect(create.disabled).toBe(true);
    await flushAsync();
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave.mock.calls[0][0].binding.model_id).toBe("gpt-5.5");
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s shows a detection failure and recovers through search again", async language => {
  useI18nStore.setState({ language });
  const { stub, client } = stubClient({ runtimes: [detected({ runtime: "codex", proven_model_id: "gpt-5.6-luna", verified_roles: [...allRoles] })] });
  stub.runtimeDetect.mockRejectedValueOnce(new Error("daemon unavailable"));
  const manual = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onOpenSettings={manual} />);
  try {
    expect(handle.container.textContent).toContain(t("missions.quickSetup.detecting"));
    expect(button(handle.container, "missions.quickSetup.redetect").disabled).toBe(true);
    await flushAsync();
    const alert = handle.container.querySelector("[role=alert]")!;
    expect(alert.textContent).toContain("daemon unavailable");
    expect(alert.textContent).toContain(t("missions.quickSetup.redetect"));
    expect(handle.container.querySelector(".mission-quick-setup-toolbar [role=status]")).toBeNull();
    expect(handle.container.querySelector("[role=group]")).toBeNull();
    expect(handle.container.textContent).not.toContain(t("missions.quickSetup.detecting"));
    const retry = button(handle.container, "missions.quickSetup.redetect");
    expect(retry.disabled).toBe(false);
    expect(document.getElementById(retry.getAttribute("aria-describedby") ?? "")).toBe(alert);
    expect(handle.container.textContent).not.toContain(t("missions.quickSetup.installGuides"));
    click(button(handle.container, "missions.settings.advanced"));
    expect(manual).toHaveBeenCalledTimes(1);
    click(retry);
    await flushAsync();
    expect(stub.runtimeDetect).toHaveBeenCalledTimes(2);
    expect(handle.container.querySelector("[role=alert]")).toBeNull();
    expect(retry.hasAttribute("aria-describedby")).toBe(false);
    expect(card(handle, "Codex").textContent).toContain(t("missions.quickSetup.grade.verified"));
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 호환 등급마다 배지를 보이고, 동의할 수 없는 미검증 버전은 팀 만들기를 막는다", async language => {
  useI18nStore.setState({ language });
  const { stub, client } = stubClient({ runtimes: [
    detected({ runtime: "codex", version: "0.161.0", grade: "same_line_unverified", proven_model_id: "gpt-5.6-luna", experimental_roles: ["lead"] }),
    detected({ runtime: "claude", version: "2.1.300", grade: "unverified", configured_model_id: "claude-opus-5" }),
  ] });
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    expect(codex.querySelector("[data-grade]")?.getAttribute("data-grade")).toBe("same_line_unverified");
    expect(codex.textContent).toContain(t("missions.quickSetup.grade.same_line_unverified"));
    // experimental_roles has no Builder: nothing to consent to.
    expect(codex.querySelector("[data-testid=quick-setup-experimental-consent]")).toBeNull();
    expect(codex.querySelector("[data-testid=quick-setup-experimental-unavailable]")?.textContent).toBe(t("missions.quickSetup.experimental.unavailable"));
    expect(button(codex, "missions.quickSetup.create").disabled).toBe(true);

    const claude = card(handle, "Claude Code");
    expect(claude.textContent).toContain(t("missions.quickSetup.grade.unverified"));
    expect(claude.querySelector("[data-testid=quick-setup-experimental-consent]")).toBeNull();
    expect(claude.querySelector("[data-testid=quick-setup-experimental-unavailable]")).not.toBeNull();
    const create = button(claude, "missions.quickSetup.create");
    expect(create.disabled).toBe(true);
    click(create);
    await flushAsync();
    expect(stub.bindingList).not.toHaveBeenCalled();
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 미검증 버전은 실험적 사용에 동의해야 팀을 만들고, 동의한 버전을 연결에 저장한다", async language => {
  useI18nStore.setState({ language });
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "claude", version: "2.1.300", grade: "unverified", configured_model_id: "claude-opus-5", experimental_roles: [...allRoles] })],
    probe: binding => withCapabilities(binding, binding.experimental_version === "2.1.300" ? "experimental_opt_in" : "no_compatibility_evidence"),
  });
  const onTeamCreated = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} />);
  try {
    await flushAsync();
    const claude = card(handle, "Claude Code");
    const consent = claude.querySelector<HTMLInputElement>("[data-testid=quick-setup-experimental-consent]")!;
    expect(consent).not.toBeNull();
    expect(consent.checked).toBe(false);
    // The risk statement is shown up front, naming the version the consent is for.
    const risk = claude.querySelector<HTMLElement>(".mission-quick-setup-experimental-risk")!;
    expect(risk.textContent).toBe(t("missions.quickSetup.experimental.risk", { version: "2.1.300" }));
    expect(consent.getAttribute("aria-describedby")).toBe(risk.id);
    expect(claude.querySelector("[data-testid=quick-setup-experimental-quick-only]")).toBeNull();
    const create = button(claude, "missions.quickSetup.create");
    expect(create.disabled).toBe(true);
    const reason = claude.querySelector<HTMLElement>(".mission-quick-setup-reason")!;
    expect(reason.textContent).toBe(t("missions.quickSetup.experimental.consentRequired"));
    expect(create.getAttribute("aria-describedby")).toBe(reason.id);

    click(consent);
    await flushAsync(2);
    expect(consent.checked).toBe(true);
    expect(button(claude, "missions.quickSetup.create").disabled).toBe(false);
    click(button(claude, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ runtime: "claude", model_id: "claude-opus-5", experimental_version: "2.1.300" });
    expect(stub.templateSave).toHaveBeenCalledTimes(1);
    const template = stub.templateSave.mock.calls[0][0].template;
    expect(template.role_bindings.map(entry => entry.role)).toEqual(allRoles);
    expect(template.policy.require_independent_review).toBe(true);
    expect(template.label).toBe("Claude Code · claude-opus-5");
    expect(onTeamCreated).toHaveBeenCalledTimes(1);

    // Withdrawing the consent locks creation again.
    click(consent);
    await flushAsync(2);
    expect(button(claude, "missions.quickSetup.create").disabled).toBe(true);
  } finally { handle.unmount(); }
});

it("Lead·Builder만 실험적으로 쓸 수 있으면 빠른 모드 전용임을 알리고 리뷰 생략 팀을 만든다", async () => {
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "codex", version: "0.161.0", grade: "same_line_unverified", proven_model_id: "gpt-5.6-luna", experimental_roles: ["lead", "builder"] })],
    probe: binding => withCapabilities(binding, "experimental_opt_in"),
  });
  const onTeamCreated = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    expect(codex.querySelector("[data-testid=quick-setup-experimental-quick-only]")?.textContent).toBe(t("missions.quickSetup.experimental.quickOnly"));
    click(codex.querySelector("[data-testid=quick-setup-experimental-consent]")!);
    await flushAsync(2);
    click(button(codex, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave.mock.calls[0][0].binding.experimental_version).toBe("0.161.0");
    const template = stub.templateSave.mock.calls[0][0].template;
    // Reviewer/Integrator are not in experimental_roles even though the probe opened their capabilities.
    expect(template.role_bindings.map(entry => entry.role)).toEqual(["lead", "builder"]);
    expect(template.policy.require_independent_review).toBe(false);
    expect(template.policy.allowed_roles).toEqual(["lead", "builder"]);
    expect(template.label).toBe(t("missions.quickSetup.reviewSkippedLabel", { label: "Codex · gpt-5.6-luna" }));
    expect(onTeamCreated).toHaveBeenCalledTimes(1);
  } finally { handle.unmount(); }
});

it("이미 동의한 연결은 CLI가 업데이트돼도 다시 동의를 기록하지 않는다", async () => {
  // 동의는 연결당 한 번(11 §3.4): 저장된 값이 관측 버전과 달라도 그대로 쓴다.
  const existing: Binding = { ...newBinding("claude"), id: "binding-old", revision: "5", label: "Claude", program: "/usr/local/bin/claude",
    provider_id: "anthropic", model_id: "claude-opus-5", experimental_version: "2.1.200" };
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "claude", version: "2.1.300", grade: "unverified", configured_model_id: "claude-opus-5", experimental_roles: [...allRoles] })],
    bindings: [existing],
    // 자가 진단도 동의도 이 기능들을 열지 못한 경우: 팀은 만들지 않는다.
    probe: binding => ({ ...binding, runtime_version: "2.1.301" }),
  });
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    const claude = card(handle, "Claude Code");
    click(claude.querySelector("[data-testid=quick-setup-experimental-consent]")!);
    await flushAsync(2);
    click(button(claude, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).toHaveBeenCalledWith({ binding_id: "binding-old" });
    expect(stub.templateSave).not.toHaveBeenCalled();
    expect(claude.querySelector("[role=alert]")?.textContent).toBe(t("missions.quickSetup.experimental.rolesBlocked", { roles: "Lead, Builder, Reviewer, Integrator" }));
  } finally { handle.unmount(); }
});

it("아직 동의가 없는 저장 연결에는 동의를 한 번 기록한다", async () => {
  const existing: Binding = { ...newBinding("claude"), id: "binding-fresh", revision: "5", label: "Claude", program: "/usr/local/bin/claude",
    provider_id: "anthropic", model_id: "claude-opus-5" };
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "claude", version: "2.1.300", grade: "unverified", configured_model_id: "claude-opus-5", experimental_roles: [...allRoles] })],
    bindings: [existing],
    probe: binding => withCapabilities(binding, "experimental_opt_in"),
  });
  const onTeamCreated = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} />);
  try {
    await flushAsync();
    const claude = card(handle, "Claude Code");
    click(claude.querySelector("[data-testid=quick-setup-experimental-consent]")!);
    await flushAsync(2);
    click(button(claude, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave.mock.calls[0][0]).toMatchObject({ expected_revision: "5", binding: { id: "binding-fresh", experimental_version: "2.1.300" } });
    expect(onTeamCreated).toHaveBeenCalledTimes(1);
  } finally { handle.unmount(); }
});

it("잘못된 자원 정책으로 저장된 기존 연결에는 동의를 기록하면서 정책을 기본값으로 바로잡는다", async () => {
  // 데몬은 binding.save에서 범위 밖 resource_policy를 거절한다(LaunchPolicy::validate) — 저장에 같은 규칙을 걸어 재현한다.
  const existing: Binding = { ...newBinding("claude"), id: "binding-legacy", revision: "5", label: "Claude", program: "/usr/local/bin/claude",
    provider_id: "anthropic", model_id: "claude-opus-5", resource_policy: { ...newBinding().resource_policy, cpu_slots: 0 } };
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "claude", version: "2.1.300", grade: "unverified", configured_model_id: "claude-opus-5", experimental_roles: [...allRoles] })],
    bindings: [existing],
    probe: binding => withCapabilities(binding, "experimental_opt_in"),
  });
  const store = stub.bindingSave;
  stub.bindingSave = vi.fn(async (params: BindingSaveParams) => {
    if (params.binding.resource_policy.cpu_slots < 1) throw new RpcClientError("INVALID_ARGUMENT", "cpu_slots out of 1..=1024");
    return store(params);
  });
  const onTeamCreated = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} />);
  try {
    await flushAsync();
    const claude = card(handle, "Claude Code");
    click(claude.querySelector("[data-testid=quick-setup-experimental-consent]")!);
    await flushAsync(2);
    click(button(claude, "missions.quickSetup.create"));
    await flushAsync();
    expect(claude.querySelector('[role="alert"]')?.textContent ?? "").not.toContain("INVALID_ARGUMENT");
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave.mock.calls[0][0]).toMatchObject({ expected_revision: "5", binding: { id: "binding-legacy", experimental_version: "2.1.300", resource_policy: newBinding().resource_policy } });
    expect(onTeamCreated).toHaveBeenCalledTimes(1);
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 이 PC에서 확인된 등급은 동의 없이 팀을 만든다", async language => {
  useI18nStore.setState({ language });
  const { stub, client } = stubClient({
    // 출시 증거는 없지만 데몬의 자가 진단이 네 역할을 열었다(11 §7 verified_locally).
    runtimes: [detected({ runtime: "codex", version: "0.161.0", grade: "verified_locally", configured_model_id: "gpt-5.6-luna",
      experimental_roles: [...allRoles] })],
    probe: binding => withCapabilities(binding, "local_probe"),
  });
  const onTeamCreated = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} />);
  try {
    await flushAsync();
    const codex = card(handle, "Codex");
    expect(codex.querySelector("[data-grade]")?.getAttribute("data-grade")).toBe("verified_locally");
    expect(codex.textContent).toContain(t("missions.quickSetup.grade.verified_locally"));
    expect(codex.querySelector(".mission-quick-setup-badge")?.classList.contains("is-verified")).toBe(true);
    // 이미 확인된 등급이라 동의 UI 자체가 없다.
    expect(codex.querySelector("[data-testid=quick-setup-experimental]")).toBeNull();
    expect(codex.querySelector("[data-testid=quick-setup-experimental-unavailable]")).toBeNull();
    click(button(codex, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ model_id: "gpt-5.6-luna", experimental_version: null });
    expect(stub.templateSave.mock.calls[0][0].template.role_bindings.map(entry => entry.role)).toEqual(allRoles);
    expect(onTeamCreated).toHaveBeenCalledTimes(1);
  } finally { handle.unmount(); }
});

it("Z.ai 경로는 Claude Code 옆의 별도 카드로 서고, 출시 증거 없는 경로임을 밝힌 뒤 연결을 저장한다", async () => {
  // Z.ai는 CLI가 아니라 Claude Code가 서비스하는 두 번째 경로라 detect에는 줄이 없다. 카드는
  // Claude Code 줄에서 파생된다 — 같은 실행 파일·버전이고 제공자와 모델만 다르다.
  const { stub, client } = stubClient({
    runtimes: [detected({ runtime: "claude", version: "2.1.277", configured_model_id: "opus", verified_roles: [...allRoles],
      experimental_roles: [...allRoles], alt_models: [{ provider_id: "zai-coding-plan", models: [{ id: "glm-5.3", efforts: [] }] }] })],
    probe: binding => withCapabilities(binding, binding.experimental_version === "2.1.277" ? "experimental_opt_in" : "no_compatibility_evidence"),
  });
  const onTeamCreated = vi.fn();
  const handle = renderUi(<QuickSetup client={client} onTeamCreated={onTeamCreated} />);
  try {
    await flushAsync();
    // Anthropic 카드는 그 경로가 실행할 수 있는 id만 남긴다 — GLM은 옆 카드의 몫이다.
    const anthropic = card(handle, "Claude Code");
    expect([...anthropic.querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")!.options].map(option => option.value))
      .toEqual(["opus", CUSTOM_MODEL_OPTION]);
    expect(anthropic.querySelector("[data-grade]")?.getAttribute("data-grade")).toBe("verified");
    const zai = card(handle, "Claude Code · Z.ai Coding Plan");
    expect(zai.getAttribute("data-provider")).toBe("zai-coding-plan");
    expect(zai.textContent).toContain("/usr/local/bin/claude");
    expect(zai.textContent).toContain(t("missions.quickSetup.version", { version: "2.1.277" }));
    expect(zai.textContent).toContain(t("missions.quickSetup.zaiRoute"));
    // 데스크톱 브리지가 없으면 키 상태를 물을 수 없다 — 모른다고 말할 뿐 막지는 않는다.
    expect(zai.textContent).toContain(t("missions.quickSetup.zaiKey.unknown"));
    expect(zai.textContent).not.toContain(t("missions.quickSetup.login.found"));
    // 출시 증거는 provider·인증 경로로 묶인다: 같은 CLI가 Anthropic 쪽에서 검증됐어도 이 경로는 아니다.
    expect(zai.querySelector("[data-grade]")?.getAttribute("data-grade")).toBe("unverified");
    expect(zai.querySelector<HTMLElement>(".mission-quick-setup-experimental-risk")!.textContent)
      .toBe(t("missions.quickSetup.experimental.zaiRisk"));
    // Coding Plan 고유 id가 먼저, 데몬이 관측한 id가 뒤에 — 한 번도 안 돌려 본 경로도 고를 것이 있다.
    const select = zai.querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")!;
    expect([...select.options].map(option => option.value))
      .toEqual(["glm-5.3[1m]", "glm-5.3-flash[1m]", "glm-5.4[1m]", "glm-5.3", CUSTOM_MODEL_OPTION]);
    expect(select.value).toBe("glm-5.3[1m]");
    setValue(select, "glm-5.3");
    const create = button(zai, "missions.quickSetup.create");
    expect(create.disabled).toBe(true);
    click(zai.querySelector("[data-testid=quick-setup-experimental-consent]")!);
    click(create);
    await flushAsync();
    // 저장되는 연결은 키 스토어로 실행되는 Z.ai 경로 그대로이고, 동의한 버전을 달고 나간다.
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ runtime: "claude", provider_id: "zai-coding-plan",
      model_id: "glm-5.3", auth_route: "subscription", credential_ref: null, endpoint_ref: null, program: "/usr/local/bin/claude",
      label: "Claude Code · Z.ai Coding Plan · glm-5.3", experimental_version: "2.1.277" });
    expect(onTeamCreated).toHaveBeenCalledTimes(1);
    expect(zai.querySelector("[role=status]")?.textContent)
      .toBe(t("missions.quickSetup.done", { label: "Claude Code · Z.ai Coding Plan · glm-5.3" }));
    // 상태도 동의도 카드 단위다 — 옆의 Anthropic 카드는 그대로다.
    expect(anthropic.querySelector("[role=status]")).toBeNull();
    expect(anthropic.querySelector("[data-testid=quick-setup-experimental]")).toBeNull();
  } finally { handle.unmount(); }
});

it.each([
  { language: "ko", compact: true, name: "Claude Code · Z.ai Coding Plan" },
  { language: "en", compact: false, name: "Claude Code · MiniMax M Plan" },
] as const)("키가 없는 $name 카드에서 연동 설정을 열고 등록 후 바로 가기를 숨긴다", async ({ language, compact, name }) => {
  useI18nStore.setState({ language });
  const previous = useWorkbenchStore.getState();
  const missionCreate = compact ? { kind: "mission-create" as const, goal: "첫 작업" } : null;
  useWorkbenchStore.setState({ page: compact ? "terminal" : "settings", settingsGroup: compact ? null : "missions", missionCreate });
  const removeBridge = installTauriBridge();
  zaiKeyStore.configured = minimaxKeyStore.configured = false;
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "claude", experimental_roles: [...allRoles],
      alt_models: [{ provider_id: "minimax-m-plan", models: [{ id: "MiniMax-M4[1m]", efforts: [] }] }] }),
  ] });
  const handle = renderUi(<QuickSetup client={client} compact={compact} />);
  try {
    await flushAsync();
    const shortcut = (root: HTMLElement) => [...root.querySelectorAll("button")].find(node => node.textContent?.includes(t("settings.integrations")));
    const provider = card(handle, name);
    expect(shortcut(card(handle, "Claude Code"))).toBeUndefined();
    expect(shortcut(provider)?.textContent).toContain(t("missions.create.openSettings"));
    click(shortcut(provider)!);
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "integrations", missionCreate });
    expect(stub.bindingList).not.toHaveBeenCalled();
    zaiKeyStore.configured = minimaxKeyStore.configured = true;
    window.dispatchEvent(new Event("iyagi-subscription-refresh"));
    await flushAsync();
    expect(shortcut(provider)).toBeUndefined();
  } finally {
    handle.unmount();
    removeBridge();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["키 없음", "오류"])("다시 찾기로 확인한 Z.ai 연결을 늦은 첫 조회가 덮지 않는다 (%s)", async outcome => {
  let finish!: () => void;
  readZaiKey.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => outcome === "오류" ? reject(new Error("offline")) : resolve({ configured: false });
  })).mockResolvedValueOnce({ configured: true });
  const removeBridge = installTauriBridge();
  const { client } = stubClient({ runtimes: [
    detected({ runtime: "claude", experimental_roles: [...allRoles],
      alt_models: [{ provider_id: "zai-coding-plan", models: [{ id: "glm-5.3", efforts: [] }] }] }),
  ] });
  const handle = renderUi(<QuickSetup client={client} compact />);
  try {
    await flushAsync();
    const zai = () => card(handle, "Claude Code · Z.ai Coding Plan");
    expect(zai().textContent).toContain(t("missions.quickSetup.zaiKey.unknown"));
    click(button(handle.container, "missions.quickSetup.redetect"));
    await flushAsync();
    expect(zai().textContent).toContain(t("missions.quickSetup.zaiKey.found"));
    click(zai().querySelector("[data-testid=quick-setup-experimental-consent]")!);
    expect(button(zai(), "missions.quickSetup.create").disabled).toBe(false);
    await act(async () => finish());
    expect(zai().textContent).toContain(t("missions.quickSetup.zaiKey.found"));
    expect(button(zai(), "missions.quickSetup.create").disabled).toBe(false);
  } finally { removeBridge(); handle.unmount(); }
});

it("Z.ai 키가 없으면 카드가 이유를 말하며 잠기고, 키를 등록하면 그 자리에서 풀린다", async () => {
  zaiKeyStore.configured = false;
  zaiKeyStore.reads = 0;
  const removeBridge = installTauriBridge();
  const { stub, client } = stubClient({ runtimes: [
    detected({ runtime: "claude", version: "2.1.277", configured_model_id: "opus", experimental_roles: [...allRoles],
      alt_models: [{ provider_id: "zai-coding-plan", models: [{ id: "glm-5.3", efforts: [] }] }] }),
  ] });
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    expect(zaiKeyStore.reads).toBe(1);
    const zai = card(handle, "Claude Code · Z.ai Coding Plan");
    expect(zai.textContent).toContain(t("missions.quickSetup.zaiKey.missing"));
    // 막는 이유는 키다 — 동의 여부는 그다음 문제이므로 그쪽 문구가 앞서지 않는다.
    const create = button(zai, "missions.quickSetup.create");
    expect(create.disabled).toBe(true);
    const reason = zai.querySelector<HTMLElement>(".mission-quick-setup-reason")!;
    expect(reason.textContent).toBe(t("missions.quickSetup.zaiKeyRequired"));
    expect(create.getAttribute("aria-describedby")).toBe(reason.id);
    click(create);
    await flushAsync();
    // 실행할 수 없는 연결은 저장조차 하지 않는다(데몬이 zai_key_missing으로 거절하기 전에 멈춘다).
    expect(stub.bindingList).not.toHaveBeenCalled();
    // 키는 같은 설정 화면 옆 카드에서 등록된다: 저장 알림 한 번이면 `다시 찾기` 없이 풀린다.
    zaiKeyStore.configured = true;
    window.dispatchEvent(new Event("iyagi-subscription-refresh"));
    await flushAsync();
    expect(zaiKeyStore.reads).toBe(2);
    expect(zai.textContent).toContain(t("missions.quickSetup.zaiKey.found"));
    expect(zai.querySelector<HTMLElement>(".mission-quick-setup-reason")!.textContent)
      .toBe(t("missions.quickSetup.experimental.consentRequired"));
  } finally { removeBridge(); handle.unmount(); }
});

it("다시 찾기가 끝나면 그 단추로 초점을 돌려준다 — 찾는 동안 비활성이 되며 브라우저가 초점을 빼, 다음 Tab·Enter가 엉뚱한 데서 시작했다", async () => {
  const runtimes = [detected({ runtime: "codex", proven_model_id: "gpt-5.6-luna", verified_roles: [...allRoles] })];
  const { stub, client } = stubClient({ runtimes });
  const handle = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    let finish = () => {};
    stub.runtimeDetect.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ runtimes }); }));
    const redetect = button(handle.container, "missions.quickSetup.redetect");
    redetect.focus();
    click(redetect);
    expect(redetect.disabled).toBe(true);
    // 브라우저는 초점이 있던 단추가 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않고 비활성 단추의 blur()도
    // 무시하므로, 잠깐 둔 칸에 초점을 줬다 지워 초점을 문서로 떨어뜨린다.
    const sink = document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
    expect(document.activeElement).toBe(document.body);
    // 감지 요청은 클릭 뒤 마이크로태스크에서 나간다 — 나간 뒤에 끝낸다.
    await flushAsync();
    expect(stub.runtimeDetect).toHaveBeenCalledTimes(2);
    finish();
    await flushAsync();
    expect(redetect.disabled).toBe(false);
    expect(document.activeElement).toBe(redetect);
  } finally { handle.unmount(); }
});

it("MiniMax 카드는 지원하는 데몬에서만 나오고, 제 키가 있을 때만 제 모델로 연결을 저장한다", async () => {
  zaiKeyStore.configured = true;
  minimaxKeyStore.configured = false;
  const removeBridge = installTauriBridge();
  const program = "/opt/Claude Code/bin/claude";
  const row = (minimax: boolean) => detected({ runtime: "claude", program, version: "2.1.277", configured_model_id: "MiniMax-M4[1m]", experimental_roles: [...allRoles],
    models: [{ id: "opus", efforts: [] }],
    alt_models: minimax ? [{ provider_id: "minimax-m-plan", models: ["MiniMax-M4[1m]", "MiniMax-M3.1-Flash"].map(id => ({ id, efforts: [] })) }] : [] });
  const old = renderUi(<QuickSetup client={stubClient({ runtimes: [row(false)] }).client} />);
  try {
    await flushAsync();
    expect([...old.container.querySelectorAll("[data-provider]")].map(node => node.getAttribute("data-provider"))).toEqual(["anthropic", "zai-coding-plan"]);
  } finally { old.unmount(); }
  const { stub, client } = stubClient({ runtimes: [row(true)],
    probe: binding => withCapabilities(binding, "experimental_opt_in") });
  const handle = renderUi(<QuickSetup client={client} />);
  const options = (name: string) => [...card(handle, name).querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")!.options].map(option => option.value);
  try {
    await flushAsync();
    // 다른 경로의 모델이 섞이지 않는다.
    expect(options("Claude Code")).toEqual(["opus", CUSTOM_MODEL_OPTION]);
    expect(options("Claude Code · Z.ai Coding Plan")).toEqual(["glm-5.3[1m]", "glm-5.3-flash[1m]", "glm-5.4[1m]", CUSTOM_MODEL_OPTION]);
    expect(options("Claude Code · MiniMax M Plan")).toEqual(["MiniMax-M4[1m]", "MiniMax-M3.1-Flash"]);
    const minimax = card(handle, "Claude Code · MiniMax M Plan");
    expect(minimax.querySelector("[data-grade]")?.getAttribute("data-grade")).toBe("unverified");
    // Z.ai 키가 있어도 이 카드는 열리지 않는다.
    expect(minimax.querySelector<HTMLElement>(".mission-quick-setup-reason")!.textContent).toBe(t("missions.quickSetup.minimaxKeyRequired"));
    minimaxKeyStore.configured = true;
    window.dispatchEvent(new Event("iyagi-subscription-refresh"));
    await flushAsync();
    click(minimax.querySelector("[data-testid=quick-setup-experimental-consent]")!);
    click(button(minimax, "missions.quickSetup.create"));
    await flushAsync();
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ runtime: "claude", program, provider_id: "minimax-m-plan", model_id: "MiniMax-M4[1m]",
      auth_route: "subscription", credential_ref: null, endpoint_ref: null, experimental_version: "2.1.277" });
  } finally { removeBridge(); handle.unmount(); }
});

it("저장된 혼합 팀을 한 모델로 바꾸고 업로드 중 설정이 바뀌면 갱신된 강도를 확인한 뒤 시작한다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const codex = withVerifiedCapabilities({ ...newBinding("codex"), label: "Main", program: "/usr/local/bin/codex",
    model_id: "alpha", effort: "high" });
  const claude = withVerifiedCapabilities({ ...newBinding("claude"), label: "Other", program: "/usr/local/bin/claude",
    model_id: "sonnet" });
  for (const binding of [codex, claude]) {
    await client.bindingSave({ binding, request_id: newRequestId(), expected_revision: "0" });
  }
  const { template } = await client.templateSave({ request_id: newRequestId(), expected_revision: "0", template: {
    id: newRequestId(), revision: "0", label: "Mixed", repository_id: null, policy: missionPolicy([codex.id, claude.id]),
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: role === "lead" ? codex.id : claude.id,
      fallback_binding_ids: role === "lead" ? [claude.id] : [] })),
  } });
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [
    detected({ runtime: "codex", models: [{ id: "alpha", efforts: ["low", "high"] }], verified_roles: allRoles }),
  ] });
  const create = vi.spyOn(client, "missionCreate");
  const save = vi.spyOn(client, "bindingSave");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await flushAsync(10);
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=create-repo]")!, "/fixture");
    const goal = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=create-goal]")!;
    setValue(goal, "검색 결과 정렬");
    const apply = () => ui.container.querySelector('.mission-team-apply button[aria-label*="Codex"]');
    const effort = () => ui.container.querySelector<HTMLSelectElement>(".mission-role-preview select")!;
    click(apply());
    await flushAsync(12);
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")?.value).toBe(codex.id);
    expect(effort().value).toBe("high");
    expect(ui.container.querySelector("[data-testid=create-custom-fallbacks]")).not.toBeNull();
    click(ui.container.querySelector("[data-testid=toggle-team-picker]"));
    expect(ui.container.querySelector("[data-testid=create-team-preview]")?.textContent).toContain("Claude Code");
    click(apply());
    await flushAsync(12);
    expect(save).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    const current = (await client.bindingList()).bindings.find(item => item.id === codex.id)!;
    const commit = client.artifactCommit.bind(client);
    vi.spyOn(client, "artifactCommit").mockImplementationOnce(async params => {
      const ref = await commit(params);
      await client.bindingSave({ request_id: newRequestId(), expected_revision: current.revision,
        binding: { ...current, effort: "low" } });
      return ref;
    });
    const submit = () => click(ui.container.querySelector("[data-testid=create-submit]"));
    submit();
    await flushAsync(60);
    expect(create).not.toHaveBeenCalled();
    expect(goal.value).toBe("검색 결과 정렬");
    expect(ui.container.querySelector("[data-testid=create-team-changed]")?.textContent).toContain(t("missions.role.builder"));
    expect(effort().value).toBe("low");
    submit();
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].role_bindings).toEqual(allRoles.map(role => ({
      role, primary_binding_id: codex.id, fallback_binding_ids: [],
    })));
    expect(create.mock.calls[0][0].policy.allowed_binding_ids).toEqual([codex.id]);
    expect((await client.templateList({ repository_id: null })).templates).toEqual([template]);
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("동일한 모델도 역할별 강도를 구별하고 다른 실행의 통계만 바뀌면 그대로 시작한다", async () => {
  const connection = (effort: string) => withVerifiedCapabilities({ ...newBinding("codex"), revision: "1",
    enabled: true, label: "Codex", program: "/usr/local/bin/codex", model_id: "m", effort });
  const lead = connection("high");
  const others = connection("low");
  const template: TeamTemplate = {
    id: "mixed", revision: "1", label: "Mixed", repository_id: null, policy: missionPolicy([lead.id, others.id]),
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: role === "lead" ? lead.id : others.id, fallback_binding_ids: [] })),
  };
  const { client, stub } = stubClient({ bindings: [lead, others], runtimes: [
    detected({ runtime: "codex", models: [{ id: "m", efforts: ["low", "high"] }], verified_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact missionTeam={{
    template, startFromTemplate: true, requireReview: true, disabled: false, prepare, onReady: vi.fn(),
  }} />);
  try {
    await flushAsync(8);
    let rows = ui.container.querySelectorAll(".mission-role-preview .mission-effort-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain(t("missions.role.lead"));
    expect(rows[0].querySelector("select")?.value).toBe("high");
    expect(rows[1].querySelector("select")?.getAttribute("aria-label")).toContain(t("missions.role.builder"));
    expect(rows[1].querySelector("select")?.value).toBe("low");
    const options = ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!.options;
    expect([...options].find(option => option.value === lead.id)?.textContent).toContain("Effort high");
    expect([...options].find(option => option.value === others.id)?.textContent).toContain("Effort low");
    // 두 연결이 초안에서만 같은 이름과 강도를 쓰게 되면 선택 목록과 미리보기 모두 구분한다.
    setValue(rows[1].querySelector("select")!, "high");
    [lead, others].forEach((binding, index) => {
      const suffix = binding.id.slice(-6);
      expect([...options].find(option => option.value === binding.id)?.textContent).toContain("Effort high · " + suffix);
      expect(rows[index].querySelector("select")?.getAttribute("aria-label")).toContain(suffix);
    });
    setValue(rows[1].querySelector("select")!, "low");
    expect([...options].find(option => option.value === lead.id)?.textContent).not.toContain(lead.id.slice(-6));
    const toggle = ui.container.querySelector("[data-testid=edit-cli-team]")!;
    click(toggle);
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-builder]")?.value).toBe(others.id);
    click(toggle);
    expect(ui.container.querySelector("[data-testid=assign-builder]")).toBeNull();
    rows = ui.container.querySelectorAll(".mission-role-preview .mission-effort-row");
    expect(rows[1].querySelector("select")?.value).toBe("low");
    click(rows[0].querySelector(".mission-team-apply"));
    expect(ui.container.querySelectorAll(".mission-role-preview .mission-effort-row")).toHaveLength(1);
    await act(async () => {
      expect((await prepare.current?.())?.map(entry => entry.primary_binding_id)).toEqual(allRoles.map(() => lead.id));
    });
    click(button(ui.container, "missions.teamPicker.undo"));
    rows = ui.container.querySelectorAll(".mission-role-preview .mission-effort-row");
    expect(rows[1].querySelector("select")?.value).toBe("low");
    const updated = { ...others, revision: "2", local_evidence: {
      os: "macos", version: others.runtime_version!, model_id: "m", probed_at: null, probe: null,
      runs: { succeeded_read_only: 0, succeeded_write: 1, cancelled: 0, invalid_result: 0, last_at: others.checked_at },
    } };
    stub.bindingList.mockResolvedValueOnce({ bindings: [lead, updated] });
    await act(async () => { expect(await prepare.current?.()).toEqual(template.role_bindings); });
    setValue(rows[0].querySelector("select")!, "low");
    stub.bindingList.mockResolvedValue({ bindings: [lead, { ...updated, revision: "3", model_id: "new-model" }] });
    await act(async () => { expect(await prepare.current?.()).toBeNull(); });
    expect(ui.container.querySelector(".mission-role-picker [role=alert]")?.textContent).toContain(t("missions.role.builder"));
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-builder]")?.selectedOptions[0].textContent)
      .toContain("new-model");
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-lead] + label select")?.value).toBe("low");
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("연결 확인 도중 같은 ID에 다른 모델이 저장되면 배정하지 않는다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles }),
  ], probe: binding => withVerifiedCapabilities({ ...binding, model_id: "beta" }) });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync(8);
    await act(async () => { expect(await prepare.current?.()).toBeNull(); });
    expect(stub.bindingProbe).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector(".mission-role-picker [role=alert]")?.textContent)
      .toContain(t("missions.teamPicker.probeChanged"));
    expect(stub.templateSave).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("저장한 팀의 Effort 변경은 새 연결 하나만 확인하고 원본을 유지한다", async () => {
  const saved = withVerifiedCapabilities({ ...newBinding("codex"), revision: "1", enabled: true,
    program: "/usr/local/bin/codex", model_id: "m", effort: "low", label: "Codex" });
  const template: TeamTemplate = {
    id: "original", revision: "1", label: "기본 팀", repository_id: null, policy: missionPolicy([saved.id]),
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: saved.id, fallback_binding_ids: [] })),
  };
  const { client, stub } = stubClient({ bindings: [saved], runtimes: [
    detected({ runtime: "codex", configured_model_id: "m", models: [{ id: "m", efforts: ["low", "high"] }], verified_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const handle = renderUi(<QuickSetup client={client} compact missionTeam={{
    template, startFromTemplate: true, requireReview: true, disabled: false, prepare, onReady: vi.fn(),
  }} />);
  try {
    await flushAsync(8);
    const effort = handle.container.querySelector<HTMLSelectElement>(".mission-role-picker [data-testid=mission-effort]")!;
    expect(effort.value).toBe("low");
    setValue(effort, "high");
    expect(stub.bindingSave).not.toHaveBeenCalled();
    await act(async () => {
      const roles = await prepare.current?.();
      expect(stub.bindingSave).toHaveBeenCalledTimes(1);
      const binding = stub.bindingSave.mock.calls[0][0].binding;
      expect(binding.id).not.toBe(saved.id);
      expect(binding.effort).toBe("high");
      expect(roles?.map(entry => entry.primary_binding_id)).toEqual(allRoles.map(() => binding.id));
    });
    expect(saved.effort).toBe("low");
    expect(stub.bindingProbe).toHaveBeenCalledTimes(1);
    expect(stub.templateSave).not.toHaveBeenCalled();
  } finally { handle.unmount(); }
});

it("저장한 팀에서 리뷰 강도만 기본값으로 바꾸면 리뷰를 켰을 때만 별도 연결을 사용한다", async () => {
  const saved = withVerifiedCapabilities({ ...newBinding("codex"), revision: "1", enabled: true,
    program: "/usr/local/bin/codex", model_id: "m", effort: "high", label: "Codex" });
  const template: TeamTemplate = {
    id: "original", revision: "1", label: "기본 팀", repository_id: null, policy: missionPolicy([saved.id]),
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: saved.id, fallback_binding_ids: [] })),
  };
  const { client, stub } = stubClient({ bindings: [saved], runtimes: [
    detected({ runtime: "codex", models: [{ id: "m", efforts: ["high"] }], verified_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const setup = (requireReview: boolean) => <QuickSetup client={client} compact missionTeam={{
    template, startFromTemplate: true, requireReview, disabled: false, prepare, onReady: vi.fn(),
  }} />;
  const ui = renderUi(setup(true));
  const reviewer = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-reviewer] + label select")!;
  try {
    await flushAsync(8);
    click(ui.container.querySelector("[data-testid=edit-cli-team]"));
    setValue(reviewer(), "");
    ui.rerender(setup(false));
    expect(reviewer()).toBeNull();
    await act(async () => {
      expect(await prepare.current?.()).toEqual(template.role_bindings.filter(item => item.role !== "reviewer"));
    });
    expect(stub.bindingSave).not.toHaveBeenCalled();
    ui.rerender(setup(true));
    expect(reviewer().value).toBe("");
    await act(async () => {
      const roles = await prepare.current?.();
      expect(stub.bindingSave).toHaveBeenCalledTimes(1);
      const changed = stub.bindingSave.mock.calls[0][0].binding;
      expect(changed.effort).toBeNull();
      expect(changed.id).not.toBe(saved.id);
      expect(roles?.map(entry => entry.primary_binding_id)).toEqual([saved.id, saved.id, changed.id, saved.id]);
    });
    expect(saved.effort).toBe("high");
    expect(stub.templateSave).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("같은 모델의 역할별 강도는 따로 유지하고 같은 강도의 역할끼리만 연결을 공유한다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles,
      models: [{ id: "alpha", efforts: ["low", "high"] }, { id: "beta", efforts: [] }] }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  const model = (role: Role) => ui.container.querySelector<HTMLSelectElement>(`[data-testid=assign-${role}]`)!;
  const effort = (role: Role) => model(role).parentElement!.querySelector<HTMLSelectElement>("[data-testid=mission-effort]")!;
  const toggle = () => click(ui.container.querySelector("[data-testid=edit-cli-team]"));
  const shared = () => ui.container.querySelector<HTMLSelectElement>(".mission-role-preview [data-testid=mission-effort]")!;
  try {
    await flushAsync(8);
    setValue(shared(), "low");
    toggle();
    expect(shared()).toBeNull();
    setValue(effort("builder"), "high");
    setValue(effort("reviewer"), "high");
    expect(effort("lead").value).toBe("low");
    expect(effort("integrator").value).toBe("low");
    setValue(model("builder"), [...model("builder").options].find(item => item.textContent?.includes("beta"))!.value);
    expect(effort("builder").value).toBe("");
    expect(effort("builder").disabled).toBe(true);
    expect(effort("reviewer").value).toBe("high");
    click(button(ui.container, "missions.teamPicker.undo"));
    expect(effort("builder").value).toBe("high");
    toggle();
    expect(shared().selectedOptions[0].textContent).toBe(t("missions.teamPicker.mixedEffort"));
    const summaries = [...ui.container.querySelectorAll(".mission-effort-summary")];
    expect(summaries).toHaveLength(2);
    const high = summaries.find(row => row.querySelector("b")?.textContent === "high")!;
    expect(high.textContent).toContain(t("missions.role.builder"));
    expect(high.textContent).toContain(t("missions.role.reviewer"));
    setValue(shared(), "low");
    expect(ui.container.querySelector(".mission-effort-summary")).toBeNull();
    click(button(ui.container, "missions.teamPicker.undo"));
    expect(stub.bindingSave).not.toHaveBeenCalled();
    await act(async () => {
      const roles = await prepare.current?.();
      const id = (level: string) => stub.bindingSave.mock.calls.find(([params]) => params.binding.effort === level)![0].binding.id;
      expect(stub.bindingSave).toHaveBeenCalledTimes(2);
      expect(stub.bindingProbe).toHaveBeenCalledTimes(2);
      expect(id("high")).not.toBe(id("low"));
      expect(roles?.map(entry => entry.primary_binding_id)).toEqual([id("low"), id("high"), id("high"), id("low")]);
    });
  } finally { ui.unmount(); }
});

it("간략 보기에서 사라진 공통 강도와 역할별 강도만 기본값으로 복구하고 되돌린다", async () => {
  const catalog = (efforts: string[]) => ({ runtimes: [detected({
    runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles, models: [{ id: "alpha", efforts }],
  })] });
  const { client, stub } = stubClient(catalog(["low", "medium", "high"]));
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  const shared = () => ui.container.querySelector<HTMLSelectElement>(".mission-role-preview [data-testid=mission-effort]")!;
  const role = (id: Role) => ui.container.querySelector<HTMLSelectElement>(`[data-testid=assign-${id}] + label select`)!;
  const toggle = () => click(ui.container.querySelector("[data-testid=edit-cli-team]"));
  const repair = () => ui.container.querySelector<HTMLButtonElement>(".mission-effort-repair");
  try {
    await flushAsync();
    setValue(shared(), "medium");
    toggle();
    setValue(role("builder"), "high");
    setValue(role("reviewer"), "low");
    toggle();
    stub.runtimeDetect.mockResolvedValue(catalog(["low"]));
    click(button(ui.container, "missions.quickSetup.redetect"));
    await flushAsync();
    expect(prepare.current).toBeNull();
    expect(shared().getAttribute("aria-invalid")).toBe("true");
    expect(ui.container.querySelectorAll(".mission-effort-summary[data-invalid]")).toHaveLength(2);
    expect(repair()?.textContent).toBe(t("missions.teamPicker.resetUnavailable", { count: 3 }));
    click(repair());
    expect(repair()).toBeNull();
    expect(prepare.current).not.toBeNull();
    click(button(ui.container, "missions.teamPicker.undo"));
    expect(prepare.current).toBeNull();
    toggle();
    expect(allRoles.map(id => role(id).value)).toEqual(["medium", "high", "low", "medium"]);
    click(repair());
    expect(allRoles.map(id => role(id).value)).toEqual(["", "", "low", ""]);
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).not.toHaveBeenCalled();
    await act(async () => {
      const assigned = await prepare.current?.();
      const byId = new Map(stub.bindingSave.mock.calls.map(([{ binding }]) => [binding.id, binding.effort] as const));
      expect(assigned?.map(item => byId.get(item.primary_binding_id))).toEqual([null, null, "low", null]);
    });
  } finally { ui.unmount(); }
});

it("한 역할의 모델을 팀 전체에 적용하면 선택 목록에 표시된 강도로 한 번만 연결한다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles,
      models: [{ id: "alpha", efforts: [] }, { id: "beta", efforts: ["high"] }] }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync(8);
    click(ui.container.querySelector("[data-testid=edit-cli-team]"));
    const builder = ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-builder]")!;
    const beta = [...builder.options].find(item => item.textContent?.includes("beta"))!.value;
    setValue(builder, beta);
    setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-builder] + label select")!, "high");
    const model = ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
    expect([...model.options].find(item => item.value === beta)?.textContent).toContain("Effort high");
    setValue(model, beta);
    expect(ui.container.querySelector<HTMLSelectElement>(".mission-role-preview select")?.value).toBe("high");
    await act(async () => { expect(await prepare.current?.()).toHaveLength(allRoles.length); });
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ model_id: "beta", effort: "high" });
    expect(stub.bindingProbe).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); }
});

it("통합 담당자를 유지하고 사용자가 직접 비운 역할은 팀 전체 적용으로 되살리지 않는다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles }),
    detected({ runtime: "claude", configured_model_id: "sonnet", verified_roles: ["lead", "builder", "reviewer"] }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  const apply = (runtime: string) => ui.container.querySelector(`.mission-effort-row[data-cli="${runtime}"] .mission-team-apply`);
  const toggle = () => click(ui.container.querySelector("[data-testid=edit-cli-team]"));
  try {
    await flushAsync(8);
    expect(apply("codex")).not.toBeNull();
    expect(apply("claude")).toBeNull();
    expect(ui.container.querySelector("[data-testid=assign-team-model]")?.textContent).not.toContain("sonnet");
    toggle();
    setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-integrator]")!, "");
    toggle();
    expect(apply("claude")).not.toBeNull();
    click(apply("codex"));
    expect(stub.bindingSave).not.toHaveBeenCalled();
    await act(async () => {
      expect((await prepare.current?.())?.map(item => item.role)).toEqual(["lead", "builder", "reviewer"]);
    });
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave.mock.calls[0][0].binding.runtime).toBe("codex");
  } finally { ui.unmount(); }
});

it("팀 전체 모델을 바꾸면 이전 모델의 강도가 새 실행에 섞이지 않는다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles,
      models: [{ id: "alpha", efforts: ["high"] }, { id: "beta", efforts: [] }] }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const handle = renderUi(<QuickSetup client={client} compact
    missionTeam={{ requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync(8);
    const model = handle.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
    const effort = () => handle.container.querySelector<HTMLSelectElement>(".mission-role-picker [data-testid=mission-effort]")!;
    setValue(model, [...model.options].find(option => option.textContent?.includes("alpha"))!.value);
    setValue(effort(), "high");
    setValue(model, [...model.options].find(option => option.textContent?.includes("beta"))!.value);
    expect(effort().disabled).toBe(true);
    expect(effort().value).toBe("");
    click(button(handle.container, "missions.teamPicker.undo"));
    expect(model.selectedOptions[0].textContent).toContain("alpha");
    expect(effort().value).toBe("high");
    setValue(model, [...model.options].find(option => option.textContent?.includes("beta"))!.value);
    await act(async () => { expect(await prepare.current?.()).toHaveLength(allRoles.length); });
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({ model_id: "beta", effort: null });
    expect(stub.bindingProbe).toHaveBeenCalledTimes(1);
  } finally { handle.unmount(); }
});

it("자동 배치에서 로컬 검증 CLI를 포함하고 팀 저장 없이 역할별 연결을 한 번씩 확인한다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "gpt-5.5", verified_roles: allRoles }),
    detected({ runtime: "claude", configured_model_id: "sonnet", grade: "verified_locally" }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const onReady = vi.fn();
  const handle = renderUi(<QuickSetup client={client} compact
    missionTeam={{ requireReview: true, disabled: false, prepare, onReady }} />);
  try {
    await flushAsync();
    expect(prepare.current).toBeNull();
    click(handle.container.querySelector("[data-testid=assign-clis]"));
    expect(onReady).toHaveBeenLastCalledWith(true);
    expect(stub.bindingSave).not.toHaveBeenCalled();
    let assignments: TeamTemplate["role_bindings"] | null | undefined;
    await act(async () => { assignments = await prepare.current?.(); });
    expect(stub.bindingProbe).toHaveBeenCalledTimes(2);
    expect(stub.templateSave).not.toHaveBeenCalled();
    const ids = stub.bindingSave.mock.calls.map(([params]) => params.binding.id);
    expect(stub.bindingSave.mock.calls.map(([params]) => params.binding.runtime)).toEqual(["codex", "claude"]);
    expect(assignments).toEqual(allRoles.map((role, index) => ({
      role, primary_binding_id: ids[index % 2], fallback_binding_ids: [],
    })));
    setValue(handle.container.querySelector<HTMLSelectElement>("[data-testid=assign-builder]")!, "");
    expect(prepare.current).toBeNull();
  } finally { handle.unmount(); }
});

it("실험적 Codex를 선택하면 목록 조회가 비어도 팀 전체 Effort를 동의 전에 고를 수 있다", async () => {
  const model = "gpt-6.3-astra";
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: model, grade: "unverified", experimental_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync();
    const pick = ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
    setValue(pick, [...pick.options].find(option => option.textContent?.includes(model))!.value);
    const effort = ui.container.querySelector<HTMLSelectElement>(".mission-role-preview select")!;
    expect(effort.disabled).toBe(false);
    expect([...effort.options].map(item => item.value)).toEqual(["", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
    setValue(effort, "ultra");
    const consent = ui.container.querySelector<HTMLInputElement>(".mission-role-picker input[type=checkbox]")!;
    click(consent);
    setValue(effort, "persistent");
    expect(consent.checked).toBe(false);
    expect(prepare.current).toBeNull();
    expect(stub.bindingSave).not.toHaveBeenCalled();
    click(consent);
    await act(async () => {
      expect((await prepare.current?.())?.map(entry => entry.role)).toEqual(allRoles);
    });
    expect(stub.bindingSave).toHaveBeenCalledTimes(1);
    expect(stub.bindingSave.mock.calls[0][0].binding).toMatchObject({
      runtime: "codex", model_id: model, effort: "persistent", experimental_version: "0.154.0",
    });
  } finally { ui.unmount(); }
});

it("이미 동의한 Codex 연결은 같은 강도로만 재사용하며 저장 직전에 사라지면 다시 동의를 받는다", async () => {
  const model = "gpt-6.3-astra";
  const binding = withVerifiedCapabilities({ ...newBinding("codex"), program: "/usr/local/bin/codex",
    model_id: model, effort: "high", experimental_version: "0.154.0" });
  const { client, stub } = stubClient({ bindings: [binding], runtimes: [
    detected({ runtime: "codex", configured_model_id: model, grade: "unverified", experimental_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync();
    const pick = ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
    setValue(pick, [...pick.options].find(option => option.value.startsWith("["))!.value);
    const effort = ui.container.querySelector<HTMLSelectElement>(".mission-role-preview select")!;
    const consent = () => ui.container.querySelector(".mission-role-picker input[type=checkbox]");
    expect(consent()).not.toBeNull();
    setValue(effort, "high");
    expect(consent()).toBeNull();
    expect(prepare.current).not.toBeNull();
    stub.bindingList.mockResolvedValueOnce({ bindings: [] });
    await act(async () => { expect(await prepare.current?.()).toBeNull(); });
    expect(consent()).not.toBeNull();
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("생성 중 모델 오류에서 목표와 저장소를 유지하고 팀의 모델 선택으로 바로 이동한다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const binding = withVerifiedCapabilities({ ...newBinding("codex"), program: "/usr/local/bin/codex", model_id: "alpha" });
  await client.bindingSave({ request_id: newRequestId(), expected_revision: "0", binding });
  await client.templateSave({ request_id: newRequestId(), expected_revision: "0", template: {
    id: newRequestId(), revision: "0", label: "Codex", repository_id: null, policy: missionPolicy([binding.id]),
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
  } });
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "beta", verified_roles: allRoles }),
  ] });
  const create = vi.spyOn(client, "missionCreate").mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "missing"));
  const save = vi.spyOn(client, "bindingSave");
  const close = vi.fn();
  const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" initialGoal="결제 문구 개선" onClose={close} />);
  try {
    await flushAsync(12);
    click(ui.container.querySelector("[data-testid=create-submit]"));
    await flushAsync(60);
    click(ui.container.querySelector('[data-testid=create-error] [data-action="change_model"]'));
    await flushAsync(12);
    const model = ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
    expect(model.closest("[hidden], details:not([open])")).toBeNull();
    expect(document.activeElement).toBe(model);
    expect(model.value).toBe(binding.id);
    expect(ui.container.querySelector('[data-testid=create-error] [data-action="change_model"]')).not.toBeNull();
    setValue(model, [...model.options].find(option => option.textContent?.includes("beta"))!.value);
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=create-error]")).toBeNull();
    expect(ui.container.querySelector<HTMLTextAreaElement>("[data-testid=create-goal]")?.value).toBe("결제 문구 개선");
    expect(ui.container.querySelector<HTMLInputElement>("[data-testid=create-repo]")?.value).toBe("/fixture");
    expect(create).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
});

it("저장한 팀에서 역할을 바로 열고 서로 다른 Effort를 편집해도 둘러보기로 이전 초안을 덮어쓰지 않는다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const codex = withVerifiedCapabilities({ ...newBinding("codex"), program: "/usr/local/bin/codex", model_id: "alpha", effort: "high" });
  const claude = withVerifiedCapabilities({ ...newBinding("claude"), program: "/usr/local/bin/claude", model_id: "sonnet" });
  for (const binding of [codex, claude]) {
    await client.bindingSave({ binding, request_id: newRequestId(), expected_revision: "0" });
  }
  await client.templateSave({ request_id: newRequestId(), expected_revision: "0", template: {
    id: newRequestId(), revision: "0", label: "개발팀", repository_id: null, policy: missionPolicy([codex.id, claude.id]),
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: role === "lead" ? claude.id : codex.id, fallback_binding_ids: [] })),
  } });
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [
    detected({ runtime: "codex", models: [{ id: "alpha", efforts: ["low", "high"] }], verified_roles: allRoles }),
  ] });
  const save = vi.spyOn(client, "bindingSave");
  const saveTeam = vi.spyOn(client, "templateSave");
  const create = vi.spyOn(client, "missionCreate");
  const ui = renderUi(<MissionCreate initialGoal="결제 내역 검색" initialRepositoryPath="/fixture" onClose={vi.fn()} />);
  const link = (role: Role) => ui.container.querySelector<HTMLButtonElement>(`[data-edit-role="${role}"]`)!;
  const model = (role: Role) => ui.container.querySelector<HTMLSelectElement>(`[data-testid=assign-${role}]`)!;
  const effort = (role: Role) => model(role).parentElement!.querySelector<HTMLSelectElement>("[data-testid=mission-effort]")!;
  const cancel = () => click(ui.container.querySelector("[data-testid=toggle-team-picker]"));
  try {
    await flushAsync(12);
    click(ui.container.querySelector("[data-testid=create-review-skip]"));
    click(ui.container.querySelector(".mission-saved-models summary"));
    expect(link("reviewer")).toBeNull();
    expect(link("builder").getAttribute("aria-label")).toContain("alpha");
    click(link("builder"));
    await flushAsync(12);
    expect(document.activeElement).toBe(model("builder"));
    expect(model("lead").value).toBe(claude.id);
    expect(model("builder").value).toBe(codex.id);
    setValue(effort("builder"), "low");
    expect(model("reviewer")).toBeNull();
    click(ui.container.querySelector("[data-testid=create-review-include]"));
    expect(model("reviewer").value).toBe(codex.id);
    click(ui.container.querySelector("[data-testid=edit-cli-team]"));
    expect(link("builder").closest(".mission-effort-summary")?.textContent).toContain("low");
    click(link("reviewer"));
    expect(document.activeElement).toBe(model("reviewer"));
    expect(effort("reviewer").value).toBe("high");
    expect(effort("builder").value).toBe("low");
    cancel();
    expect(document.activeElement).toBe(link("builder"));
    expect(link("builder").closest("details:not([open])")).toBeNull();
    click(link("reviewer"));
    const goal = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=create-goal]")!;
    act(() => { goal.focus(); });
    await flushAsync(12);
    expect(document.activeElement).toBe(goal);
    expect(effort("builder").value).toBe("high");
    cancel();
    click(ui.container.querySelector("[data-testid=restore-team-edit]"));
    await flushAsync(12);
    expect(effort("builder").value).toBe("low");
    expect(effort("reviewer").value).toBe("high");
    expect(goal.value).toBe("결제 내역 검색");
    expect(save).not.toHaveBeenCalled();
    expect(saveTeam).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
});

it("저장한 Codex 팀에서 강도만 바꾸면 새 작업 초안에 적용하고 원래 팀으로 돌아갈 수 있다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const model = "gpt-6.3-astra";
  const binding = withVerifiedCapabilities({ ...newBinding("codex"), program: "/usr/local/bin/codex",
    model_id: model, effort: "high" });
  await client.bindingSave({ request_id: newRequestId(), expected_revision: "0", binding });
  await client.templateSave({ request_id: newRequestId(), expected_revision: "0", template: {
    id: newRequestId(), revision: "0", label: "Codex", repository_id: null, policy: missionPolicy([binding.id]),
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
  } });
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [
    detected({ runtime: "codex", configured_model_id: model, verified_roles: allRoles }),
  ] });
  const save = vi.spyOn(client, "bindingSave");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} onBackToFleet={vi.fn()} />);
  try {
    await flushAsync(10);
    const field = () => ui.container.querySelector<HTMLSelectElement>("[data-saved-effort]")!;
    expect(ui.container.querySelector("[data-testid=create-team]")!.closest("[hidden], details:not([open])")).toBeNull();
    expect(field().closest("[data-testid=create-team-preview]")?.textContent).toContain(model);
    expect(field().value).toBe("high");
    expect(field().closest("details:not([open]), [hidden]")).toBeNull();
    setValue(field(), "ultra");
    await flushAsync(10);
    expect(ui.container.querySelector<HTMLSelectElement>(".mission-role-preview select")?.value).toBe("ultra");
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-role-preview select"));
    click(ui.container.querySelector("[data-testid=toggle-team-picker]"));
    await flushAsync();
    expect(field().value).toBe("high");
    click(ui.container.querySelector("[data-testid=restore-team-edit]"));
    await flushAsync(10);
    expect(ui.container.querySelector<HTMLSelectElement>(".mission-role-preview select")?.value).toBe("ultra");
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=assign-team-model]"));
    const [original] = (await client.templateList({ repository_id: null })).templates;
    const { template: next } = await client.templateSave({ request_id: newRequestId(), expected_revision: "0",
      template: { ...original, id: newRequestId(), revision: "0", label: "다른 팀" } });
    ui.rerender(<MissionCreate onClose={vi.fn()} initialTemplateId={next.id} selectTemplate openRequest={{}} />);
    await flushAsync(10);
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=create-team]")?.value).toBe(next.id);
    expect(field().value).toBe("high");
    const restore = ui.container.querySelector("[data-testid=restore-team-edit]");
    expect(restore?.textContent).toContain(original.label);
    click(restore);
    await flushAsync(10);
    expect(ui.container.querySelector<HTMLSelectElement>(".mission-role-preview select")?.value).toBe("ultra");
    expect(save).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
});

it("동명 팀별로 편집한 강도를 작업 초안에서 이어가고 변경된 팀의 편집본은 제외한다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const { hasUnsavedMissionInput, saveMissionReload } = await import("./createDraft");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const binding = withVerifiedCapabilities({ ...newBinding("codex"), program: "/usr/local/bin/codex",
    model_id: "gpt-6.3-astra", effort: "high" });
  await client.bindingSave({ request_id: newRequestId(), expected_revision: "0", binding });
  const addTeam = async () => (await client.templateSave({ request_id: newRequestId(), expected_revision: "0", template: {
    id: newRequestId(), revision: "0", label: "결제팀", repository_id: null, policy: missionPolicy([binding.id]),
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
  } })).template;
  const a = await addTeam();
  const b = await addTeam();
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [
    detected({ runtime: "codex", configured_model_id: binding.model_id, verified_roles: allRoles }),
  ] });
  const create = vi.spyOn(client, "missionCreate");
  const save = vi.spyOn(client, "bindingSave");
  const reloadKey = "iyagi.mission.create-reload.v1";
  const oldReload = sessionStorage.getItem(reloadKey);
  const open = (draftId: number) => renderUi(<MissionCreate draftId={draftId} initialRepositoryPath="/fixture"
    onClose={vi.fn()} onBackToFleet={vi.fn()} />);
  let ui = open(12);
  const team = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=create-team]")!;
  const saved = () => ui.container.querySelector<HTMLSelectElement>("[data-saved-effort]")!;
  const level = () => ui.container.querySelector<HTMLSelectElement>(".mission-role-preview select")!.value;
  const edits = () => [...team().options].filter(option => option.value.startsWith("edit:"));
  const select = async (value: string) => { setValue(team(), value); await flushAsync(12); };
  try {
    await flushAsync(12);
    setValue(saved(), "ultra");
    await flushAsync(12);
    await select(b.id);
    expect(saved().value).toBe("high");
    setValue(saved(), "low");
    await flushAsync(12);
    expect(edits().map(item => item.value)).toEqual([`edit:${a.id}`]);
    await select(`edit:${a.id}`);
    expect(level()).toBe("ultra");
    await select(`edit:${b.id}`);
    expect(level()).toBe("low");
    await select(a.id);
    expect(saved().value).toBe("high");
    expect(edits()).toHaveLength(2);
    expect(edits().find(item => item.value === `edit:${a.id}`)?.textContent).toContain("Effort ultra");
    expect(edits().find(item => item.value === `edit:${b.id}`)?.textContent).toContain("Effort low");
    const originalNames = [...team().options].filter(item => item.value === a.id || item.value === b.id);
    expect(originalNames[0].textContent).not.toBe(originalNames[1].textContent);
    expect(hasUnsavedMissionInput("/fixture", 12)).toBe(true);
    expect(saveMissionReload("project", "/fixture", false, 12)).toBe(true);
    expect(sessionStorage.getItem(reloadKey)).not.toContain("teamEdits");
    ui.unmount();
    ui = open(13);
    await flushAsync(12);
    expect(edits()).toHaveLength(0);
    ui.unmount();
    ui = open(12);
    await flushAsync(12);
    expect(edits()).toHaveLength(2);
    click(ui.container.querySelector("[data-testid=toggle-team-picker]"));
    await flushAsync(12);
    click(ui.container.querySelector("[data-testid=edit-cli-team]"));
    expect(ui.container.querySelector("[data-testid=assign-builder]")).not.toBeNull();
    click(ui.container.querySelector("[data-testid=toggle-team-picker]"));
    click(ui.container.querySelector("[data-testid=restore-team-edit]"));
    await flushAsync(12);
    expect(level()).toBe("ultra");
    await select(a.id);
    ui.unmount();
    await client.templateSave({ request_id: newRequestId(), expected_revision: b.revision, template: { ...b, label: "다른 팀" } });
    ui = open(12);
    await flushAsync(12);
    expect(edits().map(item => item.value)).toEqual([`edit:${a.id}`]);
    expect(save).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally {
    if (oldReload === null) sessionStorage.removeItem(reloadKey);
    else sessionStorage.setItem(reloadKey, oldReload);
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("설정에서 고른 팀이 사라졌다면 감지된 모델로 자동 교체하지 않는다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const create = vi.spyOn(client, "missionCreate");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} initialTemplateId="removed" selectTemplate />);
  try {
    await flushAsync(10);
    const pick = ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
    expect(pick.value).toBe("");
    expect(ui.container.querySelector("[data-testid=create-fix-blocker]")?.textContent)
      .toBe(t("missions.create.submitReason.teamGone"));
    click(ui.container.querySelector("[data-testid=create-fix-blocker]"));
    expect(document.activeElement).toBe(pick);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=create-submit]")?.disabled).toBe(true);
    expect(create).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
});

it("실험적 CLI는 동의 전 실행을 막고, 리뷰 생략 시 리뷰어를 배정하지 않는다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "gpt-5.5", grade: "unverified", experimental_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const handle = renderUi(<QuickSetup client={client} compact
    missionTeam={{ requireReview: false, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync();
    click(handle.container.querySelector("[data-testid=assign-clis]"));
    expect(prepare.current).toBeNull();
    expect(handle.container.querySelector("[data-testid=assign-reviewer]")).toBeNull();
    click(handle.container.querySelector(".mission-role-picker input[type=checkbox]"));
    await act(async () => {
      expect((await prepare.current?.())?.map(entry => entry.role)).toEqual(["lead", "builder", "integrator"]);
    });
    expect(stub.bindingSave.mock.calls[0][0].binding.experimental_version).toBe("0.154.0");
  } finally { handle.unmount(); }
});

it("직접 고른 CLI는 유지하고 남은 역할만 배치한 뒤 이전 구성으로 돌아갈 수 있다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "gpt-5.5", verified_roles: allRoles }),
    detected({ runtime: "claude", configured_model_id: "sonnet", grade: "verified_locally" }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const handle = renderUi(<QuickSetup client={client} compact
    missionTeam={{ requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync();
    const select = (role: string) => handle.container.querySelector<HTMLSelectElement>(`[data-testid="assign-${role}"]`)!;
    const lead = select("lead");
    click(lead.closest(".mission-role-line")!.querySelector('button[data-cli="claude"]'));
    const picked = lead.value;
    expect(lead.selectedOptions[0].textContent).toContain("Claude Code");
    click(button(handle.container, "missions.teamPicker.fill"));
    expect(lead.value).toBe(picked);
    expect(select("builder").selectedOptions[0].textContent).toContain("Codex");
    expect(prepare.current).not.toBeNull();
    click(button(handle.container, "missions.teamPicker.undo"));
    expect(select("builder").value).toBe("");
    expect(lead.value).toBe(picked);
    expect(prepare.current).toBeNull();
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).not.toHaveBeenCalled();
  } finally { handle.unmount(); }
});

it("저장된 팀에서 지원하는 역할만 복사하고 원본 팀을 변경하지 않는다", async () => {
  const saved = withVerifiedCapabilities({ ...newBinding("opencode"), enabled: true, model_id: "custom" });
  const template: TeamTemplate = {
    id: "original", revision: "2", label: "기본 팀", repository_id: null, policy: missionPolicy([saved.id]),
    role_bindings: allRoles.map(role => ({
      role, primary_binding_id: role === "builder" ? "missing" : saved.id, fallback_binding_ids: [],
    })),
  };
  const { client, stub } = stubClient({ bindings: [saved], runtimes: [
    detected({ runtime: "codex", configured_model_id: "gpt-5.5", verified_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const handle = renderUi(<QuickSetup client={client} compact
    missionTeam={{ template, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync(8);
    click(handle.container.querySelector(".mission-role-copy"));
    expect(prepare.current).toBeNull();
    click(button(handle.container, "missions.teamPicker.fill"));
    await act(async () => {
      const result = await prepare.current?.();
      expect(result?.find(item => item.role === "lead")?.primary_binding_id).toBe(saved.id);
      expect(result?.find(item => item.role === "builder")?.primary_binding_id).toBe(stub.bindingSave.mock.calls[0][0].binding.id);
    });
    expect(stub.templateSave).not.toHaveBeenCalled();
    expect(template.role_bindings[1].primary_binding_id).toBe("missing");
  } finally { handle.unmount(); }
});

it("다시 찾기 후 사라진 연결만 사용자가 교체하고 다른 역할의 모델은 유지한다", async () => {
  const codex = detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles,
    models: [{ id: "alpha", efforts: [] }, { id: "beta", efforts: [] }] });
  const { client, stub } = stubClient({ runtimes: [codex,
    detected({ runtime: "claude", configured_model_id: "sonnet", verified_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const handle = renderUi(<QuickSetup client={client} compact
    missionTeam={{ requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync();
    click(handle.container.querySelector("[data-testid=assign-clis]"));
    const role = (id: string) => handle.container.querySelector<HTMLSelectElement>(`[data-testid=assign-${id}]`)!;
    const beta = [...role("lead").options].find(option => option.textContent?.includes("beta"))!.value;
    setValue(role("lead"), beta);
    expect(role("builder").selectedOptions[0].textContent).toContain("Claude Code");
    stub.runtimeDetect.mockResolvedValue({ runtimes: [codex] });
    click(button(handle.container, "missions.quickSetup.redetect"));
    await flushAsync();
    expect(prepare.current).toBeNull();
    expect(role("builder").getAttribute("aria-invalid")).toBe("true");
    click(button(handle.container, "missions.teamPicker.replaceMissing"));
    expect(role("lead").value).toBe(beta);
    expect(role("builder").selectedOptions[0].textContent).toContain("alpha");
    expect(prepare.current).not.toBeNull();
    expect(stub.bindingSave).not.toHaveBeenCalled();
  } finally { handle.unmount(); }
});

it("작성 창 하단 안내에서 실험적 Codex 동의란으로 이동해도 동의하거나 저장하지 않는다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const model = "gpt-6.3-astra";
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [
    detected({ runtime: "codex", configured_model_id: model, grade: "unverified", experimental_roles: allRoles }),
  ] });
  const save = vi.spyOn(client, "bindingSave");
  const create = vi.spyOn(client, "missionCreate");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await flushAsync(8);
    const pick = ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
    setValue(pick, [...pick.options].find(option => option.textContent?.includes(model))!.value);
    const consent = ui.container.querySelector<HTMLInputElement>(".mission-role-picker input[type=checkbox]")!;
    click(ui.container.querySelector("[data-testid=create-fix-blocker]"));
    expect(document.activeElement).toBe(consent);
    expect(consent.checked).toBe(false);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=create-submit]")?.disabled).toBe(true);
    click(consent);
    expect(ui.container.querySelector("[data-testid=create-fix-blocker]")).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
});

it("작성 창을 다시 열면 선택한 모델과 강도를 복원하고 사라진 강도는 다시 선택하게 한다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const catalog = (efforts: string[]) => ({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles,
      models: [{ id: "alpha", efforts: [] }, { id: "beta", efforts }] }),
  ] });
  const detect = vi.spyOn(client, "runtimeDetect").mockResolvedValue(catalog(["low", "high"]));
  const save = vi.spyOn(client, "bindingSave");
  const create = vi.spyOn(client, "missionCreate");
  const open = () => renderUi(<MissionCreate onClose={vi.fn()} onBackToFleet={vi.fn()} />);
  let ui = open();
  const model = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
  const effort = () => ui.container.querySelector<HTMLSelectElement>(".mission-role-picker [data-testid=mission-effort]")!;
  const submit = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=create-submit]")!;
  try {
    await flushAsync(8);
    expect(model().closest("[hidden], details:not([open])")).toBeNull();
    const alpha = model().value;
    const beta = [...model().options].find(option => option.textContent?.includes("beta"))!.value;
    setValue(model(), beta);
    expect(effort().closest("[hidden], details:not([open])")).toBeNull();
    setValue(effort(), "high");
    setValue(model(), alpha);
    expect(effort().value).toBe("");
    setValue(model(), beta);
    expect(effort().value).toBe("high");
    click(ui.container.querySelector(".mission-role-save summary"));
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=role-team-name]")!, "새 팀");
    ui.unmount();
    ui = open();
    await flushAsync(8);
    expect(model().value).toBe(beta);
    expect(effort().value).toBe("high");
    expect(ui.container.querySelector<HTMLInputElement>("[data-testid=role-team-name]")?.value).toBe("새 팀");
    expect(ui.container.querySelector<HTMLDetailsElement>(".mission-role-save")?.open).toBe(true);
    ui.unmount();
    detect.mockResolvedValue(catalog(["low"]));
    ui = open();
    await flushAsync(8);
    expect(model().value).toBe(beta);
    expect(submit().disabled).toBe(true);
    expect(effort().getAttribute("aria-invalid")).toBe("true");
    click(ui.container.querySelector("[data-testid=create-fix-blocker]"));
    expect(document.activeElement).toBe(effort());
    expect(ui.container.querySelector("[data-testid=create-submit-reason]")?.textContent)
      .toContain(t("missions.teamPicker.effortUnavailable", { model: "Codex · beta", effort: "high" }));
    setValue(effort(), "low");
    expect(submit().disabled).toBe(false);
    click(button(ui.container, "missions.teamPicker.undo"));
    expect(effort().value).toBe("high");
    expect(submit().disabled).toBe(true);
    setValue(effort(), "");
    expect(submit().disabled).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("관제에서 팀만 먼저 만들면 선택한 팀과 기존 목표로 돌아가고 Esc로 관제 검색을 복원한다", async () => {
  const { MissionCreateSidebar } = await import("./MissionCreateSidebar");
  const { openMissionFromFleet, missionListReturn } = await import("./entryPoints");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1, page: "terminal", modal: null, missionCreate: null });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const create = vi.spyOn(client, "missionCreate");
  const save = vi.spyOn(client, "templateSave");
  const scope = { query: "결제", filter: "running", fleetPage: 0, agentsOpen: false } as const;
  openMissionFromFleet(scope, { path: "/fixture" });
  const ui = renderUi(<MissionCreateSidebar />);
  const goal = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=create-goal]");
  try {
    await flushAsync();
    const model = ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
    expect(model.closest("[hidden], details:not([open])")).toBeNull();
    expect(ui.container.querySelector<HTMLDetailsElement>("[data-testid=create-more]")!.open).toBe(false);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=create-submit]")!.disabled).toBe(false);
    setValue(goal()!, "환불 내역 정리");
    act(() => openMissionFromFleet(scope, { teamFirst: true }));
    await flushAsync();
    expect(goal()).toBeNull();
    expect(ui.container.querySelector("[data-testid=create-repo]")).toBeNull();
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")?.value).toBeTruthy();
    const name = ui.container.querySelector<HTMLInputElement>("[data-testid=role-team-name]")!;
    expect(name.closest("details")).toBeNull();
    expect(save).not.toHaveBeenCalled();
    setValue(name, "결제 팀");
    pressKey(name, "Enter");
    await flushAsync(20);
    expect(save).toHaveBeenCalledTimes(1);
    const team = save.mock.calls[0][0].template;
    expect(team.label).toBe("결제 팀");
    const savedTeam = ui.container.querySelector<HTMLSelectElement>("[data-testid=create-team]")!;
    expect(savedTeam.closest("[hidden], details:not([open])")).toBeNull();
    expect(savedTeam.selectedOptions[0].textContent).toContain(team.label);
    expect(team.policy.allowed_binding_ids).toHaveLength(1);
    expect(savedTeam.value).toBe(team.id);
    expect(goal()?.value).toBe("환불 내역 정리");
    expect(document.activeElement).toBe(goal());
    expect(create).not.toHaveBeenCalled();
    pressKey(goal()!, "Escape");
    expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
    expect(missionListReturn(useWorkbenchStore.getState())).toMatchObject(scope);
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("저장한 팀의 주 모델과 강도를 가져와도 이름과 리뷰를 유지하며 원래 배치로 되돌릴 수 있다", async () => {
  const saved = withVerifiedCapabilities({ ...newBinding("codex"), revision: "1",
    label: "기획용", program: "/usr/local/bin/codex", model_id: "alpha", effort: "high" });
  const source: TeamTemplate = {
    id: "base", revision: "1", label: "저장된 팀", repository_id: null, policy: missionPolicy([saved.id]),
    role_bindings: allRoles.map(role => ({ role, primary_binding_id: saved.id, fallback_binding_ids: ["backup"] })),
  };
  const templates = [source,
    { ...source, id: "no-review", label: "리뷰 없는 팀", role_bindings: source.role_bindings.filter(row => row.role !== "reviewer") },
    { ...source, id: "broken", label: "연결 끊긴 팀", role_bindings: source.role_bindings.map(row => ({ ...row, primary_binding_id: "gone" })) },
  ];
  const { client, stub } = stubClient({ bindings: [saved], templates, runtimes: [
    detected({ runtime: "codex", configured_model_id: "alpha", models: [{ id: "alpha", efforts: ["high"] }], verified_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const onReview = vi.fn();
  const onSave = vi.fn();
  const ui = renderUi(<QuickSetup client={client} compact missionTeam={{
    createTeam: true, autoAssign: true, requireReview: true, onReview, templates, disabled: false, prepare, onSave,
  }} />);
  try {
    await flushAsync();
    const model = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
    const original = model().value;
    const name = ui.container.querySelector<HTMLInputElement>("[data-testid=role-team-name]")!;
    setValue(name, "새로운 문서 팀");
    const browse = ui.container.querySelector("[data-testid=browse-saved-teams]");
    const cards = () => ui.container.querySelectorAll<HTMLButtonElement>(".saved-team-card");
    click(browse);
    expect(cards()[0].textContent).toContain("high");
    expect(cards()[1].textContent).toContain(t("missions.savedTeams.needReviewer"));
    expect(cards()[2].disabled).toBe(true);
    click(cards()[0]);
    expect(model().value).toBe(saved.id);
    expect(name.value).toBe("새로운 문서 팀");
    expect(onReview).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => {
      expect(await prepare.current?.()).toEqual(source.role_bindings.map(row => ({ ...row, fallback_binding_ids: [] })));
    });
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.templateSave).not.toHaveBeenCalled();
    click(ui.container.querySelector(".saved-team-receipt button"));
    expect(model().value).toBe(original);
    click(browse);
    click(cards()[1]);
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-reviewer]")?.value).toBe("");
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=role-team-save]")?.disabled).toBe(true);
    expect(source.role_bindings[0].fallback_binding_ids).toEqual(["backup"]);
  } finally { ui.unmount(); }
});

it("팀 만들기에서 로그인 방법을 안내하고 다시 찾은 뒤에도 입력한 팀 이름을 유지한다", async () => {
  const codex = detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles });
  const { client, stub } = stubClient({ runtimes: [{ ...codex, login: "not_found" }] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact missionTeam={{
    createTeam: true, autoAssign: true, requireReview: true, disabled: false, prepare, onSave: vi.fn(),
  }} />);
  try {
    await flushAsync();
    const name = ui.container.querySelector<HTMLInputElement>("[data-testid=role-team-name]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=role-team-save-only]")!;
    setValue(name, "문서 팀");
    expect(ui.container.textContent).toContain("codex login");
    expect(save.disabled).toBe(true);
    stub.runtimeDetect.mockResolvedValue({ runtimes: [codex] });
    click(button(ui.container, "missions.quickSetup.redetect"));
    await flushAsync();
    expect(name.value).toBe("문서 팀");
    expect(ui.container.textContent).not.toContain("codex login");
    expect(save.disabled).toBe(false);
    expect(stub.bindingSave).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("같은 폴더의 새 작업은 이전 목표를 덮어쓰지 않고 관제에서 수정한 폴더와 요청 상태를 복원한다", async () => {
  const { MissionCreateSidebar } = await import("./MissionCreateSidebar");
  const { FleetDrafts } = await import("./FleetDrafts");
  const { missionDraftKey, useMissionCreateDraftStore } = await import("./createDraft");
  const { openMissionFromFleet } = await import("./entryPoints");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1, page: "terminal", modal: null, missionCreate: null });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const create = vi.spyOn(client, "missionCreate");
  const start = vi.spyOn(client, "missionControl");
  const scope = { query: "", filter: "all", fleetPage: 0 } as const;
  const fresh = () => openMissionFromFleet(scope, { path: "/fixture", fresh: true });
  function Panel() {
    const request = useWorkbenchStore(state => state.missionCreate);
    return request ? <MissionCreateSidebar /> :
      <FleetDrafts disabled={false} open={options => openMissionFromFleet(scope, options)} />;
  }
  fresh();
  const ui = renderUi(<Panel />);
  const goal = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=create-goal]")!;
  const repo = () => ui.container.querySelector<HTMLInputElement>("[data-testid=create-repo]")!;
  const list = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=fleet-drafts] select")!;
  try {
    await flushAsync();
    setValue(goal(), "첫 목표");
    setValue(repo(), "/edited");
    pressKey(goal(), "Escape");
    act(fresh);
    await flushAsync();
    expect(goal().value).toBe("");
    expect(repo().value).toBe("/fixture");
    setValue(goal(), "두 번째 목표");
    pressKey(goal(), "Escape");
    expect(list().options).toHaveLength(2);
    expect(list().selectedOptions[0].textContent).toContain("두 번째 목표");
    setValue(list(), list().options[1].value);
    click(ui.container.querySelector("[data-testid=fleet-resume-draft]"));
    await flushAsync();
    expect(goal().value).toBe("첫 목표");
    expect(repo().value).toBe("/edited");
    pressKey(goal(), "Escape");
    setValue(list(), list().options[1].value);
    click(ui.container.querySelector("[data-testid=fleet-discard-draft]"));
    expect(ui.container.textContent).toContain("두 번째 목표");
    click(ui.container.querySelector("[data-testid=fleet-confirm-discard]"));
    expect(list()).toBeNull();
    expect(ui.container.textContent).toContain("첫 목표");
    const key = missionDraftKey("/fixture");
    act(() => useMissionCreateDraftStore.setState(state => ({
      drafts: { ...state.drafts, [key]: { ...state.drafts[key],
        createdMission: { id: "pending", revision: "1", title: "첫 목표", pendingStartId: "reuse-me" } } },
    })));
    expect(ui.container.querySelector("[data-testid=fleet-discard-draft]")).toBeNull();
    click(ui.container.querySelector("[data-testid=fleet-resume-draft]"));
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=create-retry-start]")).not.toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("관제로 돌아왔다가 팀 만들기를 이어가면 직접 고른 모델과 이름이 유지된다", async () => {
  const { MissionCreateSidebar } = await import("./MissionCreateSidebar");
  const { openMissionFromFleet } = await import("./entryPoints");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1, page: "terminal", modal: null, missionCreate: null });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const save = vi.spyOn(client, "templateSave");
  const open = () => openMissionFromFleet({ query: "", filter: "all" }, { teamFirst: true, fresh: true });
  open();
  const ui = renderUi(<MissionCreateSidebar />);
  const name = () => ui.container.querySelector<HTMLInputElement>("[data-testid=role-team-name]")!;
  const model = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
  try {
    await flushAsync();
    const alternative = Array.from(model().options).find(option => option.value && option.value !== model().value)!;
    setValue(model(), alternative.value);
    setValue(name(), "문서 팀");
    const seats = () => ui.container.querySelectorAll(".mission-team-seats button");
    const seat = (role: Role) => ui.container.querySelector<HTMLButtonElement>(`.mission-team-seats [data-role="${role}"]`)!;
    const field = (role: Role) => ui.container.querySelector<HTMLSelectElement>(`[data-testid=assign-${role}]`)!;
    expect(seats()).toHaveLength(4);
    const review = ui.container.querySelector<HTMLInputElement>(".mission-role-picker .mission-create-check input")!;
    click(review);
    expect(seats()).toHaveLength(3);
    expect(ui.container.querySelector(".mission-team-seats [data-role=reviewer]")).toBeNull();
    click(review);
    click(seat("builder"));
    const builder = field("builder");
    expect(document.activeElement).toBe(builder);
    expect(builder.value).toBe(alternative.value);
    expect(seat("builder").getAttribute("aria-expanded")).toBe("true");
    expect(field("reviewer")).toBeNull();
    const other = Array.from(builder.options).find(option => option.value && option.value !== alternative.value)!;
    setValue(builder, other.value);
    expect(seats()).toHaveLength(4);
    click(seat("reviewer"));
    expect(document.activeElement).toBe(field("reviewer"));
    expect(field("reviewer").value).toBe(alternative.value);
    expect(field("builder")).toBeNull();
    pressKey(field("reviewer"), "Escape");
    expect(document.activeElement).toBe(seat("reviewer"));
    expect(ui.container.querySelector(".mission-role-line")).toBeNull();
    click(seat("builder"));
    expect(field("builder").value).toBe(other.value);
    setValue(field("builder"), alternative.value);
    click(ui.container.querySelector(".mission-seat-done"));
    expect(document.activeElement).toBe(seat("builder"));
    click(ui.container.querySelector("[data-testid=edit-cli-team]"));
    expect(ui.container.querySelectorAll(".mission-role-line")).toHaveLength(4);
    click(ui.container.querySelector("[data-testid=edit-cli-team]"));
    expect(seats()).toHaveLength(4);
    pressKey(name(), "Escape");
    expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
    act(open);
    await flushAsync();
    expect(name().value).toBe("문서 팀");
    expect(model().value).toBe(alternative.value);
    expect(save).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("팀만 저장하면 관제로 돌아가고 사용자가 원할 때 새 작업에 팀을 적용한다", async () => {
  const { FleetDrafts } = await import("./FleetDrafts");
  const { MissionCreateSidebar } = await import("./MissionCreateSidebar");
  const { openMissionFromFleet, missionListReturn } = await import("./entryPoints");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1, page: "terminal", modal: null, missionCreate: null });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const create = vi.spyOn(client, "missionCreate");
  const save = vi.spyOn(client, "templateSave");
  const scope = { query: "보고서", filter: "running", fleetPage: 1, agentsOpen: false } as const;
  openMissionFromFleet(scope, { teamFirst: true });
  const ui = renderUi(<MissionCreateSidebar />);
  try {
    await flushAsync();
    const name = ui.container.querySelector<HTMLInputElement>("[data-testid=role-team-name]")!;
    expect(name.placeholder).toContain("Codex");
    click(ui.container.querySelector("[data-testid=role-team-save-only]"));
    await flushAsync(20);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].template.label).toBe(name.placeholder);
    expect(create).not.toHaveBeenCalled();
    const state = useWorkbenchStore.getState();
    expect(state.missionCreate).toBeNull();
    expect(state.modal?.kind).toBe("mission-list");
    const origin = missionListReturn(state);
    expect(origin).toMatchObject(scope);
    const team = save.mock.calls[0][0].template;
    expect(origin?.savedTeam?.id).toBe(team.id);
    ui.rerender(<FleetDrafts disabled={false} savedTeam={origin?.savedTeam}
      open={options => openMissionFromFleet(scope, options)} />);
    click(ui.container.querySelector("[data-testid=fleet-saved-team] button"));
    ui.rerender(<MissionCreateSidebar />);
    await flushAsync();
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=create-team]")?.value).toBe(team.id);
    pressKey(ui.container.querySelector("[data-testid=create-goal]")!, "Escape");
    ui.rerender(<FleetDrafts disabled={false} open={options => openMissionFromFleet(scope, options)} />);
    expect(ui.container.querySelector("[data-testid=fleet-resume-draft]")).not.toBeNull();
    expect(ui.container.querySelector("[data-testid=fleet-saved-team]")).toBeNull();
    expect(create).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("새 작업의 혼합 팀 저장을 재시도해도 팀 하나만 선택하고 작업은 시작하지 않는다", async () => {
  const { MissionCreate } = await import("./MissionCreate");
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "terminal" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const create = vi.spyOn(client, "missionCreate");
  const persist = client.templateSave.bind(client);
  const save = vi.spyOn(client, "templateSave").mockImplementationOnce(async params => {
    await persist(params);
    throw new Error("lost reply");
  });
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await flushAsync();
    const goal = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=create-goal]")!;
    setValue(goal, "검색 오류 수정");
    expect(ui.container.querySelector("[data-testid=auto-cli-team]")).not.toBeNull();
    click(ui.container.querySelector(".mission-role-save summary"));
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=role-team-save]")!;
    expect(button.disabled).toBe(false);
    expect(ui.container.querySelector<HTMLInputElement>("[data-testid=role-team-name]")?.placeholder).toContain("Codex");
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=role-team-name]")!, "  검색 팀  ");
    click(button);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=create-submit]")!.disabled).toBe(true);
    await flushAsync();
    expect(ui.container.querySelector(".mission-role-picker [role=alert]")).not.toBeNull();
    expect(button.disabled).toBe(false);
    click(button);
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0]);
    const { templates } = await client.templateList({ repository_id: null });
    expect(templates).toHaveLength(1);
    const [team] = templates;
    expect(team.label).toBe("검색 팀");
    expect(team.policy.allowed_binding_ids).toHaveLength(2);
    expect(team.policy.allowed_roles).toEqual(allRoles);
    expect(team.role_bindings.map(item => item.role)).toEqual(allRoles);
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=create-team]")?.value).toBe(team.id);
    expect(goal.value).toBe("검색 오류 수정");
    expect(create).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["unknown", "not_found"] as const)("다시 찾기 후 로그인 확인이 안 된 자동 배치는 사용자가 선택할 때만 교체한다 · %s", async login => {
  const codex = detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles });
  const claude = detected({ runtime: "claude", configured_model_id: "sonnet", verified_roles: allRoles });
  const { client, stub } = stubClient({ runtimes: [codex, claude] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  const search = async (current: DetectedRuntime) => {
    stub.runtimeDetect.mockResolvedValue({ runtimes: [codex, current] });
    click(button(ui.container, "missions.quickSetup.redetect"));
    await flushAsync();
  };
  const model = (role: Role) => ui.container.querySelector<HTMLSelectElement>(`[data-testid=assign-${role}]`)!;
  try {
    await flushAsync();
    expect(prepare.current).not.toBeNull();
    await search({ ...claude, login });
    expect(prepare.current).toBeNull();
    expect(model("builder").value).toBe("");
    expect(model("builder").getAttribute("aria-invalid")).toBe("true");
    expect(model("lead").selectedOptions[0].textContent).toContain("alpha");
    await search(claude);
    expect(prepare.current).not.toBeNull();
    expect(ui.container.querySelector(".mission-role-preview")?.textContent).toContain("sonnet");
    await search({ ...claude, login });
    click(button(ui.container, "missions.teamPicker.replaceMissing"));
    expect(prepare.current).not.toBeNull();
    expect(model("builder").selectedOptions[0].textContent).toContain("alpha");
    await search(claude);
    expect(model("builder").selectedOptions[0].textContent).toContain("alpha");
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("자동 배치한 모델이 모두 사라져도 간략 화면에서 대체 모델을 직접 적용할 수 있다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "claude", configured_model_id: "sonnet", verified_roles: allRoles }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const ui = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  const model = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=assign-team-model]")!;
  try {
    await flushAsync();
    expect(model().selectedOptions[0].textContent).toContain("sonnet");
    stub.runtimeDetect.mockResolvedValue({ runtimes: [
      detected({ runtime: "codex", configured_model_id: "alpha", verified_roles: allRoles }),
    ] });
    click(button(ui.container, "missions.quickSetup.redetect"));
    await flushAsync();
    expect(model().value).toBe("");
    expect(prepare.current).toBeNull();
    expect(ui.container.querySelector("[data-testid=assign-builder]")).toBeNull();
    click(button(ui.container, "missions.teamPicker.replaceMissing"));
    expect(model().selectedOptions[0].textContent).toContain("alpha");
    expect(prepare.current).not.toBeNull();
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("자율 진행은 로그인 기록과 지원 역할이 있는 CLI만 제안하고 직접 비운 배치를 복원하지 않는다", async () => {
  const { client, stub } = stubClient({ runtimes: [
    detected({ runtime: "codex", configured_model_id: "gpt-5.5", verified_roles: allRoles }),
    detected({ runtime: "claude", configured_model_id: "sonnet", grade: "verified_locally", login: "unknown" }),
  ] });
  const prepare: { current: PrepareRoles | null } = { current: null };
  const handle = renderUi(<QuickSetup client={client} compact
    missionTeam={{ autoAssign: true, requireReview: true, disabled: false, prepare, onReady: vi.fn() }} />);
  try {
    await flushAsync();
    const preview = handle.container.querySelector("[data-testid=auto-cli-team]")!;
    expect(preview.textContent).toContain("Codex");
    expect(preview.textContent).not.toContain("Claude Code");
    expect(prepare.current).not.toBeNull();
    click(handle.container.querySelector("[data-testid=edit-cli-team]"));
    click(button(handle.container, "missions.teamPicker.clear"));
    await flushAsync();
    expect(prepare.current).toBeNull();
    expect(handle.container.querySelector<HTMLSelectElement>("[data-testid=assign-lead]")!.value).toBe("");
    expect(stub.bindingSave).not.toHaveBeenCalled();
    expect(stub.bindingProbe).not.toHaveBeenCalled();
  } finally { handle.unmount(); }
});
