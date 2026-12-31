/** 새 AI 작업의 CLI 스웜: 기본 구성, 동의, 준비 실패, 재시도, 지난 구성, 팀 편집기의 풀 유지. */
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MissionCreateParams } from "../../generated/MissionCreateParams";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { missionPolicy } from "./configuration";
import { MissionCreate } from "./MissionCreate";
import { MissionTeamEditor } from "./MissionTeamEditor";
import { lastCrew, rememberCrew } from "./swarm";
import { click, compatibleBinding, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";
import { newRequestId } from "./viewUtils";

let client: ReturnType<typeof installMockClient>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
  localStorage.removeItem("iyagi.missionCrew.v1");
  client = installMockClient();
});
afterEach(() => { client.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function open(props: Partial<Parameters<typeof MissionCreate>[0]> = {}) {
  const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} {...props} />);
  await flushAsync(30);
  const find = <T extends HTMLElement>(id: string) => ui.container.querySelector<T>(`[data-testid="${id}"]`);
  const on = () => [...ui.container.querySelectorAll<HTMLElement>(".swarm-cli[data-on]")].map(card => card.dataset.llm);
  const goal = ui.container.querySelector<HTMLTextAreaElement>("textarea");
  if (goal) setValue(goal, "Fix the sign-in error");
  await flushAsync(6);
  return { ui, find, on, toggle: (key: string) => click(find(`swarm-${key}`)!),
    submit: async () => { click(find("create-submit")!); await flushAsync(60); } };
}

it("준비된 CLI를 모두 켜고 구현을 나눠 맡기며, 다시 열면 같은 구성으로 시작한다", async () => {
  const create = vi.spyOn(client, "missionCreate");
  const form = await open();
  expect(form.on()).toEqual(["codex", "claude"]);
  expect(form.find("create-submit")!.textContent).toBe(t("missions.swarm.start", { count: 2 }));
  setValue(form.find<HTMLSelectElement>("swarm-lead")!, "claude");
  expect(form.find("swarm-flow")!.textContent).toContain(t("missions.swarm.planBackup", { name: "Codex" }));
  await form.submit();
  form.ui.unmount();

  const params = create.mock.calls[0][0] as MissionCreateParams;
  const names = new Map((await client.bindingList()).bindings.map(binding => [binding.id, binding.runtime]));
  const roles = Object.fromEntries(params.role_bindings.map(entry =>
    [entry.role, [entry.primary_binding_id, ...(entry.pool_binding_ids ?? [])].map(id => names.get(id))]));
  expect(roles).toEqual({ lead: ["claude"], builder: ["codex", "claude"], reviewer: ["codex"], integrator: ["claude"] });
  // Codex plans when Claude Code fails. Its connection was saved just now, which is no change made elsewhere.
  expect(params.role_bindings.map(entry => entry.fallback_binding_ids.map(id => names.get(id)))).toEqual([["codex"], [], [], []]);
  // The daemon refuses a pool member that the policy does not allow.
  expect(new Set(params.policy.allowed_binding_ids)).toEqual(new Set(names.keys()));
  expect(params.policy.max_parallel_runs).toBe(4);

  const again = await open();
  expect(again.on()).toEqual(["codex", "claude"]);
  expect(again.find<HTMLSelectElement>("swarm-lead")!.value).toBe("claude");
  again.ui.unmount();
});

it("검증하지 않은 조합은 동의한 뒤에만 시작하고 모델을 바꾸면 다시 묻는다", async () => {
  const save = vi.spyOn(client, "bindingSave");
  const form = await open();
  form.toggle("claude:zai-coding-plan");
  await flushAsync(6);
  const submit = form.find<HTMLButtonElement>("create-submit")!;
  expect(submit.disabled).toBe(true);
  expect(form.ui.container.textContent).toContain(t("missions.swarm.consentNeeded", { names: "GLM" }));
  click(form.find("swarm-consent")!);
  await flushAsync(6);
  expect(submit.disabled).toBe(false);
  const model = form.ui.container.querySelector<HTMLSelectElement>('[data-llm="claude:zai-coding-plan"] > select')!;
  const other = [...model.options].find(option => option.value !== model.value);
  if (other) {
    setValue(model, other.value);
    await flushAsync(6);
    expect(submit.disabled).toBe(true);
    click(form.find("swarm-consent")!);
    await flushAsync(6);
  }
  await form.submit();
  expect(save.mock.calls.map(([params]) => params.binding.experimental_version).filter(Boolean)).toHaveLength(1);
  form.ui.unmount();
});

it("꺼진 채 나온 CLI는 켜기 전에 이유를 알리고, 동의를 마친 조합에는 더 묻지 않는다", async () => {
  const { runtimes } = await client.runtimeDetect();
  const [codex, claude] = runtimes;
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [codex, { ...claude, login: "unknown" },
    { ...claude, runtime: "kimi", program: "/bin/kimi", login: "unknown", grade: "unverified", suggested_provider_id: "kimi",
      alt_models: [], models: codex.models }] });
  let form = await open();
  const card = (key: string) => form.ui.container.querySelector(`.swarm-cli[data-llm="${key}"]`)!.textContent;
  const consent = t("missions.swarm.offConsent"), login = t("missions.quickSetup.login.unknown"), glm = "claude:zai-coding-plan";
  expect(form.on()).toEqual(["codex"]);
  expect(card("codex")).not.toMatch(new RegExp(`${consent}|${login}`));
  expect(card("claude")).toContain(login);
  expect(card(glm)).toContain(consent);
  expect(card("kimi")).toContain(consent);

  // 켜면 아래의 동의 상자가 이어서 묻는다. 직접 끄면 이유가 다시 보인다.
  form.toggle(glm);
  await flushAsync(6);
  expect(card(glm)).not.toContain(consent);
  expect(form.find("swarm-consent")).not.toBeNull();
  form.toggle(glm);
  await flushAsync(6);
  expect(card(glm)).toContain(consent);

  form.toggle(glm);
  await flushAsync(6);
  click(form.find("swarm-consent")!);
  await flushAsync(6);
  await form.submit();
  form.ui.unmount();
  form = await open();
  expect(form.on()).toEqual(["codex", glm]);
  form.toggle(glm);
  await flushAsync(6);
  expect(card(glm)).not.toContain(consent);
  form.ui.unmount();
});

it("한 CLI를 준비하지 못하면 작업을 만들지 않고, 그 CLI를 끄면 나머지로 시작한다", async () => {
  const probe = client.bindingProbe.bind(client);
  vi.spyOn(client, "bindingProbe").mockImplementation(async params => {
    const binding = (await client.bindingList()).bindings.find(item => item.id === params.binding_id);
    if (binding?.runtime === "claude") throw new RpcClientError("MODEL_UNAVAILABLE", "down", true);
    return probe(params);
  });
  const create = vi.spyOn(client, "missionCreate");
  const form = await open();
  await form.submit();
  expect(create).not.toHaveBeenCalled();
  const failed = form.ui.container.querySelector<HTMLElement>(".swarm-cli[data-failed]")!;
  expect(failed.dataset.llm).toBe("claude");
  expect(failed.querySelector('[role="alert"]')!.textContent).toContain(t("missions.swarm.failedHint"));
  // The keyboard lands on the one control that resolves it.
  expect(document.activeElement).toBe(form.find("swarm-claude"));
  form.toggle("claude");
  await flushAsync(6);
  await form.submit();
  expect(create).toHaveBeenCalledTimes(1);
  const { role_bindings } = create.mock.calls[0][0] as MissionCreateParams;
  expect(role_bindings.some(entry => entry.pool_binding_ids)).toBe(false);
  form.ui.unmount();
});

it("고른 CLI와 개수는 창을 닫아도 남고, 저장된 팀으로 갔다가 돌아올 수 있다", async () => {
  let form = await open();
  form.toggle("codex");
  await flushAsync(6);
  expect(form.on()).toEqual(["claude"]);
  form.ui.unmount();
  form = await open();
  expect(form.on()).toEqual(["claude"]);
  click(form.find("create-crew-mode")!);
  await flushAsync(20);
  expect(form.find("swarm-picker")).toBeNull();
  click(form.find("create-crew-mode")!);
  await flushAsync(20);
  expect(form.on()).toEqual(["codex", "claude"]);
  form.toggle("codex");
  form.toggle("claude");
  await flushAsync(6);
  expect(form.find<HTMLButtonElement>("create-submit")!.disabled).toBe(true);
  form.ui.unmount();
});

it("지난번 팀이 남아 있으면 그 팀으로, 지워졌으면 스웜으로 연다", async () => {
  const binding = { ...compatibleBinding(), label: "Saved", model_id: "saved" };
  await client.bindingSave({ request_id: newRequestId(), expected_revision: "0", binding });
  const { template } = await client.templateSave({ request_id: newRequestId(), expected_revision: "0", template: {
    id: newRequestId(), revision: "0", label: "My team", repository_id: null, policy: missionPolicy([binding.id]),
    role_bindings: (["lead", "builder", "reviewer"] as const).map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })) } });
  rememberCrew({ templateId: template.id });
  let form = await open();
  expect(form.find("swarm-picker")).toBeNull();
  await form.submit();
  expect(lastCrew()).toEqual({ templateId: template.id });
  form.ui.unmount();
  rememberCrew({ templateId: newRequestId() });
  form = await open();
  expect(form.on()).toEqual(["codex", "claude"]);
  form.ui.unmount();
});

it("생성 응답을 잃으면 같은 요청을 다시 보내고, 거절된 Codex 로그인은 그 카드로 안내한다", async () => {
  const create = vi.spyOn(client, "missionCreate").mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "lost", true));
  const probe = client.bindingProbe.bind(client);
  const check = vi.spyOn(client, "bindingProbe").mockImplementation(async params => {
    if (params.session_check) throw new RpcClientError("MODEL_UNAVAILABLE", "refused", false, { reason_code: "codex_model" });
    return probe(params);
  });
  const form = await open();
  await form.submit();
  expect(create).not.toHaveBeenCalled();
  const action = [...form.find("create-error")!.querySelectorAll("button")].find(button => button.textContent === t("missions.error.action.changeModel"))!;
  click(action);
  expect(document.activeElement).toBe(form.ui.container.querySelector('[data-llm="codex"] > select'));
  check.mockImplementation(probe);
  await form.submit();
  expect(form.find("create-error")).not.toBeNull();
  await form.submit();
  expect(create).toHaveBeenCalledTimes(2);
  expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
  expect(client.missions).toHaveLength(1);
  form.ui.unmount();
});

it("팀 편집은 함께 구현하는 CLI를 지키고, 한 모델로 통일할 때만 뺀다", async () => {
  const [lead, other, third] = ["Lead model", "Other model", "Third model"].map(label => ({ ...compatibleBinding(), label }));
  const mission = fakeMission({ state: "running" });
  mission.policy.allowed_roles = ["lead", "builder", "reviewer"];
  mission.policy.allowed_binding_ids = [lead.id, other.id];
  mission.role_bindings = [
    { role: "lead", primary_binding_id: lead.id, fallback_binding_ids: [] },
    { role: "builder", primary_binding_id: lead.id, fallback_binding_ids: [], pool_binding_ids: [other.id] },
    { role: "reviewer", primary_binding_id: lead.id, fallback_binding_ids: [] },
  ];
  seedStore({ missions: [mission] });
  client.bindingList = vi.fn(async () => ({ bindings: [lead, other, third] }));
  const update = vi.spyOn(client, "missionPolicyUpdate").mockRejectedValue(new RpcClientError("INTERNAL", "stop here", false));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  await flushAsync();
  const find = <T extends HTMLElement>(id: string) => ui.container.querySelector<T>(`[data-testid="${id}"]`);
  const builder = () => update.mock.calls.at(-1)![0].role_bindings.find(entry => entry.role === "builder");
  expect(find("team-pool-builder")!.textContent).toContain("Other model");
  // Every role already names the lead model, yet the shared CLI makes this more than one model.
  expect(find<HTMLSelectElement>("team-common")!.value).not.toBe(lead.id);
  setValue(find<HTMLSelectElement>("team-pick-reviewer")!, third.id);
  await act(async () => click(find("team-save")!));
  await flushAsync();
  expect(builder()).toEqual(mission.role_bindings[1]);
  setValue(find<HTMLSelectElement>("team-common")!, lead.id);
  await flushAsync();
  expect(find("team-pool-builder")).toBeNull();
  await act(async () => click(find("team-save")!));
  await flushAsync();
  expect(builder()).toEqual({ role: "builder", primary_binding_id: lead.id, fallback_binding_ids: [] });
  ui.unmount();
});
