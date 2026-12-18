import { act } from "react";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { missionListReturn } from "./entryPoints";
import { beforeEach, expect, it, vi } from "vitest";
import type { BindingSaveParams } from "../../generated/BindingSaveParams";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import type { RuntimeDetectResult } from "../../generated/RuntimeDetectResult";
import { RpcClientError } from "../daemon/client";
import type { MockDaemonClient } from "../daemon/mockClient";
import { MissionSettings } from "./MissionSettings";
import { CUSTOM_MODEL_OPTION, missionPolicy, newBinding } from "./configuration";
import { t, useI18nStore } from "../../i18n";
import { click, compatibleBinding, fakeMission, seedStore, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

/** Quick setup detects on mount; keep these cases independent of the host's installed CLIs. */
function stubDetect(client: MockDaemonClient, runtimes: DetectedRuntime[] = []): MockDaemonClient {
  client.runtimeDetect = vi.fn(async (): Promise<RuntimeDetectResult> => ({ runtimes }));
  return client;
}
function buttonIn(root: Element, key: string): HTMLButtonElement {
  const node = [...root.querySelectorAll("button")].find(candidate => candidate.textContent === t(key));
  if (!node) throw new Error(`Missing button: ${key}`);
  return node;
}
/** runtime.detect fixture whose interesting part is only the model list it advertises. */
function detectedRuntime(runtime: DetectedRuntime["runtime"], models: DetectedRuntime["models"]): DetectedRuntime {
  return {runtime,program:`/fixture/${runtime}`,version:"1.0.0",installation:"verified",login:"found",configured_model_id:null,
    suggested_provider_id:runtime==="claude"?"anthropic":"openai",proven_model_id:null,models,verified_roles:[],grade:"unverified",experimental_roles:[]};
}
/** Ids the model select offers, without the placeholder and the manual-entry switch; empty once the form has fallen back to a plain input. */
function modelChoicesIn(root: Element): string[] {
  const select=root.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.model")}"]`);
  return select ? [...select.options].map(option=>option.value).filter(value=>value!=="" && value!==CUSTOM_MODEL_OPTION) : [];
}
/** The free-text model field: shown without a catalog, or after choosing manual entry. */
function manualModelIn(root: Element): HTMLInputElement | null {
  return root.querySelector<HTMLInputElement>(`input[aria-label="${t("missions.settings.modelCustomInput")}"]`);
}
/** The advanced connection form looks fields up by their label text. */
function fieldIn(root: Element, key: string): HTMLInputElement | HTMLSelectElement {
  const node=[...root.querySelectorAll("label")].find(label=>label.firstChild?.textContent===t(key))?.querySelector("input,select");
  if (!node) throw new Error(`Missing field: ${key}`);
  return node as HTMLInputElement | HTMLSelectElement;
}
/** Absent (not just empty) when nothing advertises an effort for the typed model. */
function effortSelectIn(root: Element): HTMLSelectElement | null {
  return root.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.effort")}"]`);
}

it.each(["ko", "en"] as const)("%s 설치 실패를 활성화 설정과 구분하고 미저장 편집을 보호한다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient());
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Existing",program:"/fixture/cli",model_id:"model",enabled:true,runtime_version:"old-version"}})).binding;
  const probe=vi.spyOn(client,"bindingProbe").mockResolvedValue({binding:{...saved,revision:"2",runtime_version:null,checked_at:"2026-09-16T00:00:00Z"},models:[],installation:"timed_out"});
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const field=(key:string)=>[...handle.container.querySelectorAll("label")].find(label=>label.firstChild?.textContent===t(key))!.querySelector("input,select") as HTMLInputElement | HTMLSelectElement;
    setValue(field("missions.settings.savedModels"),saved.id);
    await flushAsync();
    const button=[...handle.container.querySelectorAll("button")].find(button=>button.textContent===t("missions.settings.probeNow"))!;
    setValue(field("missions.settings.label"),"Unsaved edit");
    expect(button.disabled).toBe(true);
    expect(handle.container.textContent).toContain(t("missions.settings.probeSaveFirst"));
    expect(probe).not.toHaveBeenCalled();
    setValue(field("missions.settings.label"),saved.label);
    expect(button.disabled).toBe(false);
    click(button);await flushAsync();
    expect(handle.container.querySelector('[data-testid=mission-settings-notice][role="alert"]')?.textContent).toBe(t("missions.settings.probeStatus.timed_out"));
    expect(handle.container.textContent).not.toContain("old-version");
    expect(button.disabled).toBe(false);
    // The new probe revision is used by subsequent saves, without disabling
    // this connection just because the installation check failed.
    setValue(field("missions.settings.label"),"After probe");
    const save=vi.spyOn(client,"bindingSave");
    click([...handle.container.querySelectorAll("button")].find(button=>button.textContent===t("missions.settings.saveModel"))!);
    await flushAsync();
    expect(save.mock.calls[0][0]).toMatchObject({expected_revision:"2",binding:{enabled:true,label:"After probe"}});
  } finally {handle.unmount();}
});

it("찾지 못한 CLI 경로에 검사 오류를 연결하고 수정·저장 후 재검사 성공을 구분한다", async () => {
  const client=stubDetect(installMockClient());
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Codex",program:"/missing/codex",model_id:"model"}})).binding;
  const probe=vi.spyOn(client,"bindingProbe").mockResolvedValueOnce({binding:saved,models:[],installation:"not_found"});
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const root=handle.container;
    setValue(fieldIn(root,"missions.settings.savedModels"),saved.id);
    const program=fieldIn(root,"missions.settings.program");
    const check=buttonIn(root,"missions.settings.probeNow");
    const notice=()=>root.querySelector("[data-testid=mission-settings-notice]");
    click(check);
    await flushAsync();
    expect(notice()?.getAttribute("role")).toBe("alert");
    expect(notice()?.classList.contains("mission-area-error")).toBe(true);
    expect(notice()?.textContent).toBe(t("missions.settings.probeStatus.not_found"));
    expect(program.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(program.getAttribute("aria-describedby")!)).toBe(notice());
    setValue(program,"/fixture/codex");
    expect(program.hasAttribute("aria-invalid")).toBe(false);
    expect(program.hasAttribute("aria-describedby")).toBe(false);
    expect(notice()).toBeNull();
    expect(check.disabled).toBe(true);
    click(buttonIn(root,"missions.settings.saveModel"));
    await flushAsync();
    const [updated]=(await client.bindingList()).bindings;
    expect(updated.program).toBe("/fixture/codex");
    probe.mockResolvedValueOnce({binding:{...updated,runtime_version:"1.2.3"},models:[],installation:"verified"});
    click(check);
    await flushAsync();
    expect(notice()?.getAttribute("role")).toBe("status");
    expect(notice()?.textContent).toBe(t("missions.settings.probeStatus.verified"));
  } finally {handle.unmount();}
});

it("CLI 경로를 편집하면 이전 설치 확인 결과를 숨기고 원래 경로에서만 버전과 신뢰도를 복원한다", async () => {
  const client=stubDetect(installMockClient());
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Existing",program:"/fixture/cli",model_id:"model",enabled:true}})).binding;
  const probe=vi.spyOn(client,"bindingProbe").mockResolvedValue({
    binding:{...saved,revision:"2",runtime_version:"1.2.3"},models:[],installation:"verified",
  });
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const root=handle.container;
    setValue(fieldIn(root,"missions.settings.savedModels"),saved.id);
    await flushAsync();
    const check=buttonIn(root,"missions.settings.probeNow");
    click(check);
    await flushAsync();
    const version=t("missions.settings.version",{version:"1.2.3"});
    const trust=()=>root.querySelector("[data-testid=mission-binding-trust]");
    expect(root.textContent).toContain(t("missions.settings.probeStatus.verified"));
    expect(root.textContent).toContain(version);
    expect(trust()).not.toBeNull();
    const program=fieldIn(root,"missions.settings.program");
    setValue(program,"/other/cli");
    expect(root.textContent).not.toContain(t("missions.settings.probeStatus.verified"));
    expect(root.textContent).not.toContain(version);
    expect(trust()).toBeNull();
    expect(root.textContent).toContain(t("missions.settings.probeSaveFirst"));
    expect(check.disabled).toBe(true);
    setValue(program,saved.program);
    expect(root.textContent).toContain(version);
    expect(trust()).not.toBeNull();
    expect(check.disabled).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  } finally {handle.unmount();}
});

it("모델 저장 충돌 뒤 초안을 유지한 채 최신 revision으로 다시 저장한다", async () => {
  const client=stubDetect(installMockClient());
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Original",program:"/fixture/cli",model_id:"model",enabled:true}})).binding;
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),saved.id);
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.label"),"Draft label");
    const external=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:saved.revision,
      binding:{...saved,label:"External"}})).binding;
    const save=vi.spyOn(client,"bindingSave").mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT","stale"));
    click(buttonIn(handle.container,"missions.settings.saveModel"));await flushAsync();
    expect(save.mock.calls[0][0].expected_revision).toBe(saved.revision);
    expect(fieldIn(handle.container,"missions.settings.label")).toHaveProperty("value","Draft label");

    click(buttonIn(handle.container,"missions.settings.saveModel"));await flushAsync();
    expect(save.mock.calls[1][0]).toMatchObject({expected_revision:external.revision,binding:{label:"Draft label"}});
    expect(handle.container.querySelector("[data-testid=mission-settings-notice]")?.textContent).toBe(t("missions.settings.saved"));
  } finally {handle.unmount();}
});

it.each(["ko", "en"] as const)("%s 연결 확인이 돌려준 모델 목록으로 모델 입력의 후보를 채운다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient());
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Existing",program:"/fixture/cli",model_id:"model",enabled:true}})).binding;
  vi.spyOn(client,"bindingProbe").mockResolvedValue({binding:{...saved,revision:"2"},
    models:[{id:"gpt-6-astra",efforts:[]},{id:"gpt-5.6-sol",efforts:[]}],installation:"verified"});
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const field=(key:string)=>[...handle.container.querySelectorAll("label")].find(label=>label.firstChild?.textContent===t(key))!.querySelector("input,select") as HTMLInputElement | HTMLSelectElement;
    setValue(field("missions.settings.savedModels"),saved.id);
    await flushAsync();
    // Before a probe runs, nothing has been advertised for this connection yet: the model stays a plain text field.
    expect(modelChoicesIn(handle.container)).toEqual([]);
    expect((field("missions.settings.model") as HTMLInputElement).value).toBe("model");
    const probeButton=[...handle.container.querySelectorAll("button")].find(button=>button.textContent===t("missions.settings.probeNow"))!;
    click(probeButton);await flushAsync();
    // What the connection answered becomes the select, with the stored id kept selectable ahead of it.
    const modelSelect=field("missions.settings.model") as HTMLSelectElement;
    expect(modelSelect.value).toBe("model");
    expect(modelChoicesIn(handle.container)).toEqual(["model","gpt-6-astra","gpt-5.6-sol"]);
    // Manual entry stays available for an id the catalog does not name, and the select stays on it while typing.
    setValue(modelSelect,CUSTOM_MODEL_OPTION);
    const manual=manualModelIn(handle.container)!;
    setValue(manual,"a-typed-model-not-in-the-list");
    expect(manual.value).toBe("a-typed-model-not-in-the-list");
    expect(modelSelect.value).toBe(CUSTOM_MODEL_OPTION);
  } finally {handle.unmount();}
});

it("저장된 팀 100개의 역할마다 모델 목록을 다시 순회하지 않는다", async () => {
  const client = stubDetect(installMockClient());
  let reads = 0;
  const bindings = Array.from({ length: 100 }, (_, i) => ({
    ...newBinding(), get id() { reads++; return String(i); }, label: `Model ${i}`,
  }));
  const templates = Array.from({ length: 100 }, (_, i) => ({
    id: `team-${i}`, revision: "1", label: `Team ${i}`, repository_id: null,
    role_bindings: (["lead", "test_author"] as const).map(role => ({
      role, fallback_binding_ids: [], primary_binding_id: role === "lead" ? String(i) : "missing",
    })),
    policy: missionPolicy([String(i)]),
  }));
  client.bindingList = vi.fn(async () => ({ bindings }));
  client.templateList = vi.fn(async () => ({ templates }));
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    reads = 0;
    setValue(fieldIn(ui.container, "missions.settings.teamName"), "New team");
    const rows = ui.container.querySelectorAll(".mission-settings-roles li");
    expect(rows).toHaveLength(200);
    expect(rows[198].textContent).toContain("Model 99");
    expect(rows[199].textContent).toContain("missing");
    // 모델 선택란 등에서 모델당 12회 읽는다. 역할 200개마다 전체 목록을 찾으면 16,350회다.
    expect(reads).toBeLessThanOrEqual(20 * bindings.length);
  } finally { ui.unmount(); }
});

it.each(["ko", "en"] as const)("%s 저장된 팀의 역할은 slug·키 원문이 아니라 사람 이름으로 보인다(test_author 포함)", async language => {
  useI18nStore.setState({ language });
  const client = stubDetect(installMockClient());
  const model = { ...newBinding(), label: "Writer model", model_id: "writer-id" };
  client.bindingList = vi.fn(async () => ({ bindings: [model] }));
  client.templateList = vi.fn(async () => ({ templates: [{ id: "team-1", revision: "1", label: "Test team", repository_id: null,
    role_bindings: (["lead", "test_author"] as const).map(role => ({ role, primary_binding_id: model.id, fallback_binding_ids: [] })),
    policy: missionPolicy([model.id]) }] }));
  const handle = renderUi(<MissionSettings client={client} />);
  await flushAsync();
  const card = handle.container.querySelector("[data-setting-id=missionTeams]")!;
  expect(card.textContent).toContain(`${t("missions.role.testAuthor")}: Writer model`);
  expect(card.textContent).not.toContain("missions.role.");
  expect(card.textContent).not.toContain("test_author");
  handle.unmount();
});

it.each(["ko", "en"] as const)("%s 팀의 Integrator 기본 배정과 명시적 변경을 저장해 표시한다", async language => {
  useI18nStore.setState({ language });
  const client = stubDetect(installMockClient());
  const builder = { ...newBinding(), label: "Builder model", model_id: "builder-id" };
  const integrator = { ...newBinding(), label: "Conflict model", model_id: "integrator-id" };
  client.bindingList = vi.fn(async () => ({ bindings: [builder, integrator] }));
  const save = vi.spyOn(client, "templateSave");
  const handle = renderUi(<MissionSettings client={client} />);
  await flushAsync();
  const card = handle.container.querySelector("[data-setting-id=missionTeams]")!;
  const field = (role: string) => card.querySelector<HTMLSelectElement>(`select[aria-label="${t(`missions.role.${role}`)}"]`)!;
  setValue(card.querySelector("input")!, "Default integrator");
  for (const role of ["lead", "builder", "reviewer"]) setValue(field(role), builder.id);
  expect((field("integrator") as HTMLSelectElement).value).toBe(builder.id);
  click(card.querySelector("button")!); await flushAsync();
  expect(save.mock.calls[0][0].template.role_bindings).toContainEqual({ role: "integrator", primary_binding_id: builder.id, fallback_binding_ids: [] });
  expect(save.mock.calls[0][0].template.policy.allowed_roles).toContain("integrator");
  setValue(card.querySelector("input")!, "Explicit integrator");
  setValue(field("integrator"), integrator.id);
  click(card.querySelector("button")!); await flushAsync();
  expect(save.mock.calls[1][0].template.role_bindings).toContainEqual({ role: "integrator", primary_binding_id: integrator.id, fallback_binding_ids: [] });
  expect(card.textContent).toContain(`${t("missions.role.integrator")}: Conflict model`);
  handle.unmount();
});

it("CLI를 찾지 못하면 빠른 설정에서 직접 입력을 펼치고 실행 경로에 초점을 둔다", async () => {
  const client = stubDetect(installMockClient({ resourceIntervalMs: 0 }));
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const toolbar = ui.container.querySelector(".mission-quick-setup-toolbar")!;
    const form = ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    expect(form.open).toBe(false);
    const open = buttonIn(toolbar, "missions.settings.advanced");
    click(open);
    expect(form.open).toBe(true);
    const program = fieldIn(form, "missions.settings.program");
    expect(document.activeElement === program).toBe(true);
    setValue(program, "/custom/codex");
    form.open = false;
    click(open);
    expect(form.open).toBe(true);
    expect(program.value).toBe("/custom/codex");
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it.each([false, true])("OpenCode 탐지 카드에서 직접 입력을 열고 기존 편집을 보존한다 (편집 중 %s)", async editing => {
  const runtime = { ...detectedRuntime("opencode", []), program: "/home/test/.opencode/bin/opencode" };
  const client = stubDetect(installMockClient(), [runtime]);
  const save = vi.spyOn(client, "bindingSave");
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const card = ui.container.querySelector('[data-runtime="opencode"]')!;
    const form = ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    const field = (name: string) => fieldIn(form, "missions.settings." + name);
    if (editing) {
      form.open = true;
      setValue(field("label"), "Custom");
      setValue(field("program"), "/custom/codex");
      form.open = false;
    }
    click(buttonIn(card, "missions.settings.advanced"));
    expect(form.open).toBe(true);
    expect(form.contains(document.activeElement)).toBe(true);
    expect(client.runtimeDetect).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    if (editing) {
      expect(field("runtime").value).toBe("codex");
      expect(field("program").value).toBe("/custom/codex");
      expect(field("label").value).toBe("Custom");
      return;
    }
    expect(field("runtime").value).toBe("opencode");
    expect(field("program").value).toBe(runtime.program);
    expect(field("auth").value).toBe("api_key");
    const id = crypto.randomUUID();
    setValue(field("label"), "OpenCode");
    setValue(field("model"), "fixture-model");
    setValue(field("credentialRef"), "keyring:" + id);
    setValue(field("endpointRef"), id);
    click(buttonIn(form, "missions.settings.saveModel"));
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].binding).toMatchObject({
      runtime: "opencode", program: runtime.program, credential_ref: "keyring:" + id, endpoint_ref: id,
    });
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it("직접 입력에는 실제 미션 어댑터와 실행 가능한 인증 방식만 표시한다", async () => {
  const client = stubDetect(installMockClient());
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const form = ui.container.querySelector("[data-testid=mission-model-advanced]")!;
    const runtime = fieldIn(form, "missions.settings.runtime") as HTMLSelectElement;
    expect([...runtime.options].map(option => option.value)).toEqual(["codex", "claude", "opencode", "gemini"]);
    for (const kind of ["codex", "claude", "opencode", "gemini"]) {
      setValue(runtime, kind);
      const auth = fieldIn(form, "missions.settings.auth") as HTMLSelectElement;
      expect([...auth.options].filter(option => !option.disabled).map(option => option.value), kind)
        .toEqual(kind === "gemini" ? ["subscription"] : ["subscription", "api_key"]);
    }
    setValue(runtime, "claude");
    setValue(fieldIn(form, "missions.settings.provider"), "minimax-m-plan");
    expect(fieldIn(form, "missions.settings.auth").disabled).toBe(true);
    expect(form.textContent).toContain(t("missions.settings.claudeMinimaxTeamHint"));
    expect(form.textContent).not.toContain(t("missions.settings.credentialRef"));
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["codex", "claude", "opencode"])("%s API 키 연결은 두 참조를 모두 입력하기 전에는 저장하지 않는다", async kind => {
  const client = stubDetect(installMockClient());
  const save = vi.spyOn(client, "bindingSave");
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const form = ui.container.querySelector("[data-testid=mission-model-advanced]")!;
    const field = (name: string) => fieldIn(form, "missions.settings." + name);
    setValue(field("runtime"), kind);
    setValue(field("label"), "Fixture");
    setValue(field("program"), "/fixture/" + kind);
    setValue(field("model"), "fixture-model");
    setValue(field("auth"), "api_key");
    for (const ref of ["", "keyring:" + crypto.randomUUID()]) {
      setValue(field("credentialRef"), ref);
      click(buttonIn(form, "missions.settings.saveModel"));
      await flushAsync();
      expect(save).not.toHaveBeenCalled();
      expect(ui.container.querySelector("[data-testid=mission-settings-error]")?.textContent)
        .toContain(t("missions.settings.connectionRequired"));
    }
  } finally { ui.unmount(); client.dispose(); }
});

it("rejects a raw key before RPC, then saves only the connection references", async () => {
  const client=stubDetect(installMockClient());
  const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  const field=(label:string)=>{
    const node=[...handle.container.querySelectorAll("label")].find(node=>node.firstChild?.textContent===label);
    const input=node?.querySelector("input,select");
    if (!input) throw new Error(`Missing field: ${label}`);
    return input as HTMLInputElement | HTMLSelectElement;
  };
  try {
    await flushAsync();
    setValue(field("CLI 종류"),"opencode");
    setValue(field("표시 이름"),"Z.ai Coding");
    setValue(field("CLI 실행 파일의 전체 경로"),"/fixture/opencode");
    setValue(field("모델 ID"),"glm-5.3");
    setValue(field("제공자 ID"),"zai-coding-plan");
    setValue(field("인증 방식"),"subscription");
    setValue(field("저장된 인증 참조"),"fake-key-accidentally-pasted");
    const button=[...handle.container.querySelectorAll("button")].find(button=>button.textContent==="모델 저장")!;
    click(button); await flushAsync();
    expect(save).not.toHaveBeenCalled();
    expect(handle.container.querySelector("[data-testid=mission-settings-error]")?.textContent).toContain("keyring:UUID");
    const id="11111111-1111-4111-8111-111111111111";
    setValue(field("저장된 인증 참조"),`keyring:${id}`);
    setValue(field("저장된 엔드포인트 ID"),id);
    click(button); await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].binding).toMatchObject({runtime:"opencode",credential_ref:`keyring:${id}`,endpoint_ref:id,model_id:"glm-5.3",provider_id:"zai-coding-plan",auth_route:"subscription"});
    expect(JSON.stringify(save.mock.calls)).not.toContain("fake-key-accidentally-pasted");
  } finally { handle.unmount(); }
});

it("saves Codex API references and clears them when switching to managed subscription", async () => {
  const client=stubDetect(installMockClient());
  const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  const field=(label:string)=>{
    const node=[...handle.container.querySelectorAll("label")].find(node=>node.firstChild?.textContent===label);
    const input=node?.querySelector("input,select");
    if (!input) throw new Error(`Missing field: ${label}`);
    return input as HTMLInputElement | HTMLSelectElement;
  };
  try {
    await flushAsync();
    expect(handle.container.textContent).toContain("CODEX_HOME");
    setValue(field("표시 이름"),"Codex API");
    setValue(field("CLI 실행 파일의 전체 경로"),"/fixture/codex");
    setValue(field("모델 ID"),"exact-model-id");
    setValue(field("인증 방식"),"api_key");
    expect(handle.container.textContent).toContain("--preset codex-api");
    setValue(field("제공자 ID"),"anthropic");
    click(buttonIn(handle.container, "missions.settings.saveModel"));
    await flushAsync();
    expect(save).not.toHaveBeenCalled();
    expect(handle.container.textContent).toContain(t("missions.settings.providerRequired", { providers: "openai" }));
    setValue(field("제공자 ID"),"openai");
    const id="11111111-1111-4111-8111-111111111111";
    setValue(field("저장된 인증 참조"),`keyring:${id}`);
    setValue(field("저장된 엔드포인트 ID"),id);
    const button=[...handle.container.querySelectorAll("button")].find(button=>button.textContent==="모델 저장")!;
    click(button); await flushAsync();
    expect(save.mock.calls[0][0].binding).toMatchObject({runtime:"codex",provider_id:"openai",auth_route:"api_key",credential_ref:`keyring:${id}`,endpoint_ref:id,model_id:"exact-model-id"});
    setValue(field("인증 방식"),"subscription");
    for (const label of ["저장된 인증 참조", "저장된 엔드포인트 ID"]) {
      expect([...handle.container.querySelectorAll("label")].some(node => node.firstChild?.textContent === label)).toBe(false);
    }
    click(button); await flushAsync();
    expect(save.mock.calls[1][0].binding).toMatchObject({runtime:"codex",auth_route:"subscription",credential_ref:null,endpoint_ref:null});
  } finally {handle.unmount();}
});

it("saves Claude subscription-token references and permits managed login with both references cleared", async () => {
  const client=stubDetect(installMockClient());const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  const field=(label:string)=>[...handle.container.querySelectorAll("label")].find(node=>node.firstChild?.textContent===label)!.querySelector("input,select") as HTMLInputElement | HTMLSelectElement;
  try {
    await flushAsync();
    setValue(field("CLI 종류"),"claude");
    setValue(field("표시 이름"),"Claude subscription");
    setValue(field("CLI 실행 파일의 전체 경로"),"/fixture/claude");
    setValue(field("모델 ID"),"exact-claude-model");
    expect(handle.container.textContent).toContain("claude-subscription");
    const id="11111111-1111-4111-8111-111111111111";
    setValue(field("저장된 인증 참조"),`keyring:${id}`);setValue(field("저장된 엔드포인트 ID"),id);
    const button=[...handle.container.querySelectorAll("button")].find(button=>button.textContent==="모델 저장")!;
    click(button);await flushAsync();
    expect(save.mock.calls[0][0].binding).toMatchObject({runtime:"claude",provider_id:"anthropic",auth_route:"subscription",credential_ref:`keyring:${id}`,endpoint_ref:id});
    setValue(field("저장된 인증 참조"),"");setValue(field("저장된 엔드포인트 ID"),"");
    click(button);await flushAsync();
    expect(save.mock.calls[1][0].binding).toMatchObject({runtime:"claude",auth_route:"subscription",credential_ref:null,endpoint_ref:null});
  } finally {handle.unmount();}
});

it("puts quick setup first and keeps the manual connection form collapsed under the searchable section", async () => {
  const client=stubDetect(installMockClient());
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    expect(client.runtimeDetect).toHaveBeenCalledTimes(1);
    const root=handle.container.querySelector(".mission-settings")!;
    const quick=root.querySelector("[data-testid=mission-quick-setup]")!;
    expect(root.querySelector("h2")!.nextElementSibling).toBe(quick);
    expect(quick.textContent).toContain(t("missions.quickSetup.title"));
    const guide=root.querySelector("[data-testid=mission-guide]")!;
    expect(quick.compareDocumentPosition(guide)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const models=root.querySelector("[data-setting-id=missionModels]")!;
    const advanced=models.querySelector("details[data-testid=mission-model-advanced]")!;
    expect(advanced.hasAttribute("open")).toBe(false);
    expect(advanced.querySelector("summary")?.textContent).toBe(t("missions.settings.advanced"));
    for (const key of ["missions.settings.savedModels","missions.settings.label","missions.settings.runtime","missions.settings.program","missions.settings.model"]) {
      expect([...advanced.querySelectorAll("label")].some(label=>label.firstChild?.textContent===t(key))).toBe(true);
    }
    expect(advanced.contains(buttonIn(models,"missions.settings.saveModel"))).toBe(true);
    expect(advanced.contains(buttonIn(models,"missions.settings.probeNow"))).toBe(true);
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 모든 역할에 같은 모델을 한 번에 지정하고 개별 변경을 유지한다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient());
  const first={...newBinding(),label:"First model",model_id:"first-id"};
  const second={...newBinding(),label:"Second model",model_id:"second-id"};
  client.bindingList=vi.fn(async()=>({bindings:[first,second]}));
  const save=vi.spyOn(client,"templateSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    const all=card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.allRoles")}"]`)!;
    const role=(name:string)=>card.querySelector<HTMLSelectElement>(`select[aria-label="${t(`missions.role.${name}`)}"]`)!;
    setValue(all,first.id);
    for (const name of ["lead","builder","reviewer","integrator"]) expect(role(name).value).toBe(first.id);
    expect(all.value).toBe(first.id);
    setValue(role("reviewer"),second.id);
    expect(all.value).toBe("");
    expect(role("lead").value).toBe(first.id);
    setValue(card.querySelector("input")!,"Shared model team");
    click(buttonIn(card,"missions.settings.saveTeam"));await flushAsync();
    expect(save.mock.calls[0][0].template.role_bindings).toEqual([
      {role:"lead",primary_binding_id:first.id,fallback_binding_ids:[]},
      {role:"builder",primary_binding_id:first.id,fallback_binding_ids:[]},
      {role:"reviewer",primary_binding_id:second.id,fallback_binding_ids:[]},
      {role:"integrator",primary_binding_id:first.id,fallback_binding_ids:[]},
    ]);
    expect(save.mock.calls[0][0].template.policy.allowed_binding_ids).toEqual([first.id,second.id]);
    setValue(all,first.id);
    setValue(all,"");
    for (const name of ["lead","builder","reviewer","integrator"]) expect(role(name).value).toBe("");
  } finally { handle.unmount(); }
});

it.each(["save", "discard"] as const)("설정 이탈 후 팀 이름과 역할을 복원하고 %s 뒤에는 초안을 남기지 않는다", async action => {
  const client = stubDetect(installMockClient());
  const first = { ...newBinding(), label: "First", model_id: "first" };
  const second = { ...newBinding(), label: "Second", model_id: "second" };
  client.bindingList = vi.fn(async () => ({ bindings: [first, second] }));
  const save = vi.spyOn(client, "templateSave");
  const ui = renderUi(<MissionSettings client={client} />);
  const card = () => ui.container.querySelector("[data-setting-id=missionTeams]")!;
  const name = () => fieldIn(card(), "missions.settings.teamName");
  const reopen = async () => {
    ui.rerender(<div />);
    ui.rerender(<MissionSettings client={client} />);
    await flushAsync();
  };
  try {
    await flushAsync();
    setValue(name(), "Release team");
    setValue(fieldIn(card(), "missions.settings.allRoles"), first.id);
    setValue(fieldIn(card(), "missions.role.reviewer"), second.id);
    await reopen();
    expect(name().value).toBe("Release team");
    expect(fieldIn(card(), "missions.role.reviewer").value).toBe(second.id);
    expect(fieldIn(card(), "missions.role.builder").value).toBe(first.id);
    expect(save).not.toHaveBeenCalled();
    expect(card().textContent).toContain(t("automation.ver.stage.editing"));
    click(buttonIn(card(), action === "save" ? "missions.settings.saveTeam" : "automation.ver.reset"));
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(action === "save" ? 1 : 0);
    expect(card().textContent).not.toContain(t("automation.ver.stage.editing"));
    await reopen();
    expect(name().value).toBe("");
    expect(fieldIn(card(), "missions.role.reviewer").value).toBe("");
  } finally { ui.unmount(); }
});

it.each(["기존 구성", "설정 재진입", "검토자 변경"] as const)("팀 저장 응답 유실 후 재시도 시 같은 구성만 기존 요청을 재사용한다 (%s)", async scenario => {
  const client = stubDetect(installMockClient());
  const first = { ...newBinding(), label: "First model", model_id: "first-id" };
  const second = { ...newBinding(), label: "Second model", model_id: "second-id" };
  client.bindingList = vi.fn(async () => ({ bindings: [first, second] }));
  const commit = client.templateSave.bind(client);
  const save = vi.spyOn(client, "templateSave").mockImplementationOnce(async params => {
    await commit(params);
    throw new Error("team save response lost");
  });
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    let card = ui.container.querySelector("[data-setting-id=missionTeams]")!;
    let name = fieldIn(card, "missions.settings.teamName");
    setValue(fieldIn(card, "missions.settings.allRoles"), first.id);
    setValue(name, "Release team");
    click(buttonIn(card, "missions.settings.saveTeam"));
    await flushAsync();
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("team save response lost");
    expect(name.value).toBe("Release team");

    if (scenario === "설정 재진입") {
      ui.rerender(<div />);
      ui.rerender(<MissionSettings client={client} />);
      await flushAsync();
      card = ui.container.querySelector("[data-setting-id=missionTeams]")!;
      name = fieldIn(card, "missions.settings.teamName");
      expect(name.value).toBe("Release team");
    }
    if (scenario === "검토자 변경") setValue(fieldIn(card, "missions.role.reviewer"), second.id);
    click(buttonIn(card, "missions.settings.saveTeam"));
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(2);
    const { templates } = await client.templateList({ repository_id: null });
    expect(templates).toHaveLength(scenario !== "검토자 변경" ? 1 : 2);
    expect(name.value).toBe("");
    const [[original], [retry]] = save.mock.calls;
    if (scenario !== "검토자 변경") {
      expect(retry).toEqual(original);
      expect(card.querySelectorAll(".mission-settings-list > li")).toHaveLength(1);
      expect(card.querySelector(".mission-settings-list strong")?.textContent).toBe("Release team");
    } else {
      expect(retry.request_id).not.toBe(original.request_id);
      expect(retry.template.id).not.toBe(original.template.id);
      const saved = templates.find(item => item.id === retry.template.id);
      expect(saved?.role_bindings.find(entry => entry.role === "reviewer")?.primary_binding_id).toBe(second.id);
      expect(card.querySelector(".mission-settings-list")?.textContent).toContain(second.label);
    }
  } finally { ui.unmount(); }
});

it.each(["commandTitle", "commandProgram", "commandArgs"])("검증 명령의 %s 오류를 해당 칸에 연결하고 수정 후에만 저장한다", async invalid => {
  const client = stubDetect(installMockClient());
  const save = vi.spyOn(client, "verificationSave");
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const card = ui.container.querySelector("[data-setting-id=missionVerification]")!;
    setValue(fieldIn(card, "missions.create.repo"), "/repo");
    click(buttonIn(card, "missions.create.inspect"));
    await flushAsync();
    const values = { commandTitle: "Lint", commandProgram: "npm", commandArgs: "run lint" };
    const field = (key: string) => fieldIn(card, "missions.settings." + key);
    for (const [key, value] of Object.entries(values)) setValue(field(key), value);
    const input = field(invalid);
    const bad = invalid === "commandArgs" ? 'run "lint' : "   ";
    setValue(input, bad);
    const submit = buttonIn(card, "missions.settings.saveCommand");
    submit.focus();
    click(submit);
    await flushAsync();
    expect(save).not.toHaveBeenCalled();
    for (const [key, value] of Object.entries(values)) expect(field(key).value).toBe(key === invalid ? bad : value);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const alert = document.getElementById(input.getAttribute("aria-describedby")!)!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toBe(t(invalid === "commandArgs" ? "missions.settings.argsInvalid" : "missions.settings.commandRequired"));
    expect(document.activeElement === input).toBe(true);
    setValue(input, values[invalid as keyof typeof values]);
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    click(submit);
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].command).toMatchObject({ title: "Lint", program: "npm", argv: ["run", "lint"] });
  } finally { ui.unmount(); }
});

it.each(["ko", "en"] as const)("%s 검증 명령 인수를 공백 구분이나 JSON 배열로 저장하고 짝이 맞지 않는 따옴표를 거부한다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient());
  const save=vi.spyOn(client,"verificationSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionVerification]")!;
    const field=(key:string)=>[...card.querySelectorAll("label")].find(label=>label.firstChild?.textContent===t(key))!.querySelector("input") as HTMLInputElement;
    const args=field("missions.settings.commandArgs");
    expect(args.value).toBe("");
    expect(args.placeholder).toBe("test -- --run");
    setValue(field("missions.create.repo"),"/repo");
    click(buttonIn(card,"missions.create.inspect"));await flushAsync();
    setValue(field("missions.settings.commandTitle"),"Unit tests");
    setValue(field("missions.settings.commandProgram"),"npm");
    setValue(args,'test -- --run "src/a b.test.ts"');
    click(buttonIn(card,"missions.settings.saveCommand"));await flushAsync();
    expect(save.mock.calls[0][0].command.argv).toEqual(["test","--","--run","src/a b.test.ts"]);
    setValue(field("missions.settings.commandTitle"),"Lint");
    setValue(args,'["run", "lint"]');
    click(buttonIn(card,"missions.settings.saveCommand"));await flushAsync();
    expect(save.mock.calls[1][0].command.argv).toEqual(["run","lint"]);
    setValue(field("missions.settings.commandTitle"),"No arguments");
    setValue(args,"   ");
    click(buttonIn(card,"missions.settings.saveCommand"));await flushAsync();
    expect(save.mock.calls[2][0].command.argv).toEqual([]);
    setValue(field("missions.settings.commandTitle"),"Broken");
    setValue(args,'test "unterminated');
    click(buttonIn(card,"missions.settings.saveCommand"));await flushAsync();
    expect(save).toHaveBeenCalledTimes(3);
    expect(handle.container.querySelector("[data-testid=mission-settings-error]")?.textContent).toBe(t("missions.settings.argsInvalid"));
  } finally { handle.unmount(); }
});

it("검증 명령 조회 대기와 실패를 빈 목록으로 표시하지 않고 같은 경로로 다시 조회한다", async () => {
  const client = stubDetect(installMockClient());
  let fail!: () => void;
  const list = vi.spyOn(client, "verificationList")
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("offline")); }))
    .mockResolvedValueOnce({ commands: [{
      id: "lint", title: "Lint", program: "npm", argv: ["run", "lint"], revision: "1",
      repository_id: "repo", cwd_relative: ".", timeout_ms: 60000, env_profile_ref: null, allowed_network: false,
    }] })
    .mockResolvedValueOnce({ commands: [] });
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const card = ui.container.querySelector("[data-setting-id=missionVerification]")!;
    const path = fieldIn(card, "missions.create.repo");
    const inspect = buttonIn(card, "missions.create.inspect");
    const empty = t("missions.settings.commandsEmpty");
    const error = () => ui.container.querySelector('[data-testid="mission-settings-error"]');
    setValue(path, "/repo");
    click(inspect);
    await flushAsync();
    expect(inspect.disabled).toBe(true);
    expect.soft(card.textContent).not.toContain(empty);
    fail();
    await flushAsync();
    expect(error()?.textContent).toContain("offline");
    expect.soft(card.textContent).not.toContain(empty);
    expect(path.value).toBe("/repo");
    expect(inspect.disabled).toBe(false);
    click(inspect);
    await flushAsync();
    expect(list.mock.calls[1]).toEqual(list.mock.calls[0]);
    expect(error()).toBeNull();
    expect(card.querySelector(".mission-settings-list")?.textContent).toContain("Lint");
    click(inspect);
    await flushAsync();
    expect(card.textContent).toContain(empty);
  } finally { ui.unmount(); }
});

it("새 명령 제목 입력 중에는 저장된 검증 명령 40행을 다시 만들지 않고 저장 후 목록을 갱신한다", async () => {
  const client = stubDetect(installMockClient());
  let rows = 0;
  const commands = Array.from({ length: 40 }, (_, index) => ({
    id: `cmd-${index}`, title: `Test ${index}`, program: "npm",
    get argv() { rows++; return ["test"]; },
    revision: "1", repository_id: "repo", cwd_relative: ".", timeout_ms: 60000,
    env_profile_ref: null, allowed_network: false,
  }));
  const filter = vi.spyOn(commands, "filter");
  const sort = vi.spyOn(commands, "sort");
  const list = vi.spyOn(client, "verificationList").mockResolvedValue({ commands });
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const card = ui.container.querySelector("[data-setting-id=missionVerification]")!;
    setValue(fieldIn(card, "missions.create.repo"), "/repo");
    click(buttonIn(card, "missions.create.inspect"));
    await flushAsync();
    const items = () => card.querySelectorAll(".mission-settings-list li");
    expect(items()).toHaveLength(40);
    expect(rows).toBe(40);
    rows = 0;
    const title = fieldIn(card, "missions.settings.commandTitle");
    for (const value of ["L", "Li", "Lin", "Lint"]) setValue(title, value);
    expect(list).toHaveBeenCalledTimes(1);
    expect(filter).not.toHaveBeenCalled();
    expect(sort).not.toHaveBeenCalled();
    expect(rows).toBe(0);
    setValue(fieldIn(card, "missions.settings.commandProgram"), "eslint");
    click(buttonIn(card, "missions.settings.saveCommand"));
    await flushAsync();
    expect(items()).toHaveLength(41);
    expect(items()[40].textContent).toContain("Lint");
  } finally { ui.unmount(); }
});

it("설정 이탈 후 미저장 검증 명령을 복원하고 저장 응답이 유실돼도 재진입 후 중복 등록하지 않는다", async () => {
  const client = stubDetect(installMockClient());
  const commit = client.verificationSave.bind(client);
  const save = vi.spyOn(client, "verificationSave").mockImplementationOnce(async params => {
    await commit(params);
    throw new Error("save response lost");
  });
  const ui = renderUi(<MissionSettings client={client} />);
  const card = () => ui.container.querySelector("[data-setting-id=missionVerification]")!;
  const reopen = async () => {
    ui.rerender(<div />);
    ui.rerender(<MissionSettings client={client} />);
    await flushAsync();
  };
  const fields = [
    ["missions.create.repo", "/first"], ["missions.settings.commandTitle", "Unit tests"],
    ["missions.settings.commandProgram", "npm"], ["missions.settings.commandArgs", "test"],
    ["missions.settings.commandCwd", "web"],
  ] as const;
  try {
    await flushAsync();
    for (const [key, value] of fields) setValue(fieldIn(card(), key), value);
    for (let attempt = 0; attempt < 2; attempt++) {
      await reopen();
      for (const [key, value] of fields) expect(fieldIn(card(), key).value).toBe(value);
      expect(save).toHaveBeenCalledTimes(attempt);
      expect(buttonIn(card(), "missions.settings.saveCommand").disabled).toBe(true);
      click(buttonIn(card(), "missions.create.inspect"));
      await flushAsync();
      click(buttonIn(card(), "missions.settings.saveCommand"));
      await flushAsync();
    }
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0]);
    expect(card().querySelectorAll(".mission-settings-list li")).toHaveLength(1);
    await reopen();
    expect(fieldIn(card(), "missions.settings.commandTitle").value).toBe("");
  } finally { ui.unmount(); }
});

it.each(["unchanged", "new arguments", "different repository"] as const)(
  "recovers a lost verification save response with %s",
  async change => {
    const client = stubDetect(installMockClient());
    const commit = client.verificationSave.bind(client);
    const save = vi.spyOn(client, "verificationSave").mockImplementationOnce(async params => {
      await commit(params);
      throw new Error("save response lost");
    });
    const ui = renderUi(<MissionSettings client={client} />);
    try {
      await flushAsync();
      const card = ui.container.querySelector("[data-setting-id=missionVerification]")!;
      const repo = fieldIn(card, "missions.create.repo");
      const title = fieldIn(card, "missions.settings.commandTitle");
      setValue(repo, "/first");
      click(buttonIn(card, "missions.create.inspect"));
      await flushAsync();
      setValue(title, "Unit tests");
      setValue(fieldIn(card, "missions.settings.commandProgram"), "npm");
      setValue(fieldIn(card, "missions.settings.commandArgs"), "test");
      click(buttonIn(card, "missions.settings.saveCommand"));
      await flushAsync();
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("save response lost");
      expect(title.value).toBe("Unit tests");
      const [first] = save.mock.calls[0];

      if (change === "new arguments") setValue(fieldIn(card, "missions.settings.commandArgs"), "run lint");
      if (change === "different repository") setValue(repo, "/second");
      click(buttonIn(card, "missions.create.inspect"));
      await flushAsync();
      click(buttonIn(card, "missions.settings.saveCommand"));
      await flushAsync();
      expect(save).toHaveBeenCalledTimes(2);
      const [second] = save.mock.calls[1];
      const { commands } = await client.verificationList({ repository_id: second.command.repository_id });
      const expectedCount = change === "new arguments" ? 2 : 1;
      expect(commands).toHaveLength(expectedCount);
      expect(card.querySelectorAll(".mission-settings-list li")).toHaveLength(expectedCount);
      expect(title.value).toBe("");
      if (change === "unchanged") {
        expect(second).toEqual(first);
      } else {
        expect(second.request_id).not.toBe(first.request_id);
        expect(second.command.id).not.toBe(first.command.id);
        if (change === "different repository") expect(second.command.repository_id).not.toBe(first.command.repository_id);
        else expect(second.command.argv).toEqual(["run", "lint"]);
      }
    } finally {
      ui.unmount();
    }
  },
);

it.each([
  ["codex", "openai", "gpt-5.6-luna", "/opt/AI Tools/bin/codex"],
  ["claude", "anthropic", "claude-opus-5", "/home/test/.local/bin/claude"],
] as const)("%s 카드의 탐지 경로를 빠른 설정과 저장된 연결 재편집 시 모두 유지한다", async (runtime, provider, model, program) => {
  const client = stubDetect(installMockClient(), [{
    ...detectedRuntime(runtime, []), program, grade: "verified", proven_model_id: model,
    verified_roles: ["lead", "builder", "reviewer", "integrator"],
  }]);
  const save = vi.spyOn(client, "bindingSave");
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const card = ui.container.querySelector(`[data-runtime="${runtime}"][data-provider="${provider}"]`)!;
    expect(card.querySelector(".mission-quick-setup-path")?.textContent).toBe(program);
    click(buttonIn(card, "missions.quickSetup.create"));
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    const first = save.mock.calls[0][0].binding;
    expect(first).toMatchObject({ runtime, provider_id: provider, model_id: model, program });

    const form = ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    form.open = true;
    setValue(fieldIn(form, "missions.settings.savedModels"), first.id);
    expect(fieldIn(form, "missions.settings.program").value).toBe(program);
    setValue(fieldIn(form, "missions.settings.label"), "Renamed");
    click(buttonIn(form, "missions.settings.saveModel"));
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].binding).toMatchObject({ id: first.id, runtime, program, label: "Renamed" });
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it("Gemini CLI 직접 입력은 감지한 경로와 Google 로그인 연결을 저장한다", async () => {
  const cli = { ...detectedRuntime("gemini", []), program: "/opt/AI Tools/bin/gemini", suggested_provider_id: "google" };
  const client = stubDetect(installMockClient(), [cli]);
  const save = vi.spyOn(client, "bindingSave");
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const form = ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    form.open = true;
    setValue(fieldIn(form, "missions.settings.runtime"), "gemini");
    expect(fieldIn(form, "missions.settings.program").value).toBe(cli.program);
    expect(fieldIn(form, "missions.settings.auth").disabled).toBe(true);
    expect(form.textContent).toContain(t("missions.quickSetup.login.gemini", { command: "gemini" }));
    setValue(fieldIn(form, "missions.settings.label"), "Gemini CLI");
    click(buttonIn(form, "missions.settings.saveModel"));
    await flushAsync();
    expect(save.mock.calls[0][0].binding).toMatchObject({
      runtime: "gemini", program: cli.program, provider_id: "google", model_id: "auto",
      auth_route: "subscription", credential_ref: null, endpoint_ref: null,
    });
  } finally { ui.unmount(); client.dispose(); }
});

it("shows the connection and team created by quick setup in the sections below", async () => {
  // The mock probe verifies this Codex subscription + gpt-5.6-luna combination like the daemon registry.
  const client=stubDetect(installMockClient(),[{runtime:"codex",program:"/usr/local/bin/codex",version:"0.154.0",installation:"verified",login:"found",
    configured_model_id:null,suggested_provider_id:"openai",proven_model_id:"gpt-5.6-luna",models:[],verified_roles:["lead","builder","reviewer","integrator"],grade:"verified",experimental_roles:[]}]);
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const teams=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    expect(teams.textContent).not.toContain("Codex · gpt-5.6-luna");
    const quick=handle.container.querySelector("[data-testid=mission-quick-setup]")!;
    click(buttonIn(quick,"missions.quickSetup.create"));await flushAsync();
    expect(quick.querySelector("[role=status]")?.textContent).toBe(t("missions.quickSetup.done",{label:"Codex · gpt-5.6-luna"}));
    expect(teams.querySelector("ul")?.textContent).toContain("Codex · gpt-5.6-luna");
    expect(teams.textContent).toContain(`${t("missions.role.integrator")}: Codex · gpt-5.6-luna`);
    const lead=teams.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.role.lead")}"]`)!;
    expect([...lead.options].map(option=>option.textContent)).toContain("Codex · gpt-5.6-luna · gpt-5.6-luna");
    const saved=handle.container.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.savedModels")}"]`)!;
    expect([...saved.options].map(option=>option.textContent)).toContain("Codex · gpt-5.6-luna · gpt-5.6-luna");
  } finally { handle.unmount(); }
});

it("lists the connection quick setup saved even when setup stops before creating a team", async () => {
  // Graded verified for this CLI, but here the self-check proves nothing for the connection: setup
  // stops after saving and probing it.
  const client=stubDetect(installMockClient(),[{runtime:"codex",program:"/usr/local/bin/codex",version:"0.160.0",installation:"verified",login:"found",
    configured_model_id:"other-model",suggested_provider_id:"openai",proven_model_id:null,models:[],verified_roles:[],grade:"verified",experimental_roles:[]}]);
  const probed=client.bindingProbe.bind(client);
  vi.spyOn(client,"bindingProbe").mockImplementation(async params=>{
    const result=await probed(params);
    const unknown={supported:false,reason_code:"no_compatibility_evidence"};
    return {...result,binding:{...result.binding,capabilities:{...result.binding.capabilities,
      structured_result:unknown,events:unknown,cancel:unknown,read_only:unknown,scoped_write:unknown}}};
  });
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const list=vi.spyOn(client,"bindingList");
    const templateSave=vi.spyOn(client,"templateSave");
    const quick=handle.container.querySelector("[data-testid=mission-quick-setup]")!;
    click(buttonIn(quick,"missions.quickSetup.create"));await flushAsync();
    expect(quick.querySelector("[role=alert]")?.textContent).toBe(t("missions.quickSetup.rolesBlocked",{roles:"Lead, Builder, Reviewer, Integrator"}));
    expect(templateSave).not.toHaveBeenCalled();
    // Only quick setup's own lookup ran — the sections below were updated from its callback, not a reload.
    expect(list).toHaveBeenCalledTimes(1);
    const saved=handle.container.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.savedModels")}"]`)!;
    const option=[...saved.options].find(candidate=>candidate.textContent==="Codex · other-model · other-model");
    expect(option).toBeDefined();
    // The listed copy is the probed revision: selecting and saving it does not hit a revision conflict.
    setValue(saved,option!.value);
    await flushAsync();
    expect(handle.container.textContent).not.toContain(t("missions.settings.probeSaveFirst"));
    expect(buttonIn(handle.container,"missions.settings.probeNow").disabled).toBe(false);
    const save=vi.spyOn(client,"bindingSave");
    click(buttonIn(handle.container,"missions.settings.saveModel"));await flushAsync();
    expect(save.mock.calls[0][0].expected_revision).toBe("2");
    expect(handle.container.querySelector("[data-testid=mission-settings-error]")).toBeNull();
    expect(handle.container.querySelector("[data-testid=mission-settings-notice]")?.textContent).toBe(t("missions.settings.saved"));
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 실험적 연결은 신뢰 칩으로 알리고, CLI가 업데이트돼도 다시 동의를 묻지 않는다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient());
  const experimental={supported:true,reason_code:"experimental_opt_in"};
  const base=newBinding("claude");
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",binding:{...base,label:"Claude exp",program:"/fixture/claude",model_id:"claude-opus-5",
    runtime_version:"2.1.300",experimental_version:"2.1.300",capabilities:{...base.capabilities,structured_result:experimental,events:experimental,cancel:experimental,read_only:experimental,scoped_write:experimental}}})).binding;
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const select=handle.container.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.savedModels")}"]`)!;
    setValue(select,saved.id);
    await flushAsync();
    // 칩 하나가 증거 층을 말한다: 필수 기능이 동의로 열렸으므로 `실험적`, 옆에 동의한 버전.
    const chip=handle.container.querySelector("[data-testid=mission-binding-trust]")!;
    expect(chip.getAttribute("data-trust")).toBe("experimental");
    expect(chip.textContent).toContain(t("missions.trust.experimental"));
    expect(chip.textContent).toContain(t("missions.settings.experimentalVersion",{version:"2.1.300"}));
    // 데몬이 이 PC에서 잰 것이 없으면 근거 줄도 없다.
    expect(chip.querySelector("[data-testid=mission-binding-trust-reason]")).toBeNull();

    // A probe observed an updated CLI; the registry no longer opens those capabilities.
    const unknown={supported:false,reason_code:"no_compatibility_evidence"};
    const save=vi.spyOn(client,"bindingSave");
    vi.spyOn(client,"bindingProbe").mockResolvedValue({binding:{...saved,revision:"2",runtime_version:"2.1.310",
      capabilities:{...saved.capabilities,structured_result:unknown,events:unknown,cancel:unknown,read_only:unknown,scoped_write:unknown}},models:[],installation:"verified"});
    click(buttonIn(handle.container,"missions.settings.probeNow"));await flushAsync();
    // 동의는 연결당 한 번(11 §3.4): 재동의를 요구하는 UI는 없고, 칩만 미확인으로 바뀐다.
    expect(handle.container.querySelector("[data-testid=mission-binding-trust]")?.getAttribute("data-trust")).toBe("unverified");
    expect(handle.container.textContent).toContain(t("missions.trust.unverified"));
    expect(handle.container.querySelector("[data-testid=mission-binding-reconsent]")).toBeNull();
    expect(handle.container.querySelector("[data-testid=mission-binding-consent]")).toBeNull();
    expect([...handle.container.querySelectorAll("button")].some(button=>button.textContent===t("missions.settings.experimentalAgree"))).toBe(false);
    expect(save).not.toHaveBeenCalled();
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 연결 하나에 신뢰 칩과 근거 한 줄을 붙이고, 목록에 없는 모델은 막지 않고 알린다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient());
  const base=newBinding("codex");
  const local={supported:true,reason_code:"local_probe"};
  // 데몬이 이 PC에서 잰 증거(11 §3.3)를 가진 연결 — 저장 목록으로 그대로 들어온다.
  const connection={...base,id:"binding-local",revision:"3",label:"Codex local",program:"/fixture/codex",model_id:"gpt-6-astra",runtime_version:"0.161.0",
    capabilities:{...base.capabilities,structured_result:local,events:local,cancel:local,read_only:local,scoped_write:local},
    local_evidence:{os:"macos",version:"0.161.0",model_id:"gpt-6-astra",probed_at:"2026-09-19T00:00:00Z",
      probe:{protocol_ok:true,sandbox_cases_passed:12,sandbox_cases_total:12,model_listed:false,failures:[]},
      runs:{succeeded_read_only:2,succeeded_write:1,cancelled:0,invalid_result:0,last_at:"2026-09-19T01:00:00Z"}}};
  client.bindingList=vi.fn(async()=>({bindings:[connection]}));
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),connection.id);
    await flushAsync();
    const chip=handle.container.querySelector("[data-testid=mission-binding-trust]")!;
    expect(chip.getAttribute("data-trust")).toBe("local");
    expect(chip.textContent).toContain(t("missions.trust.local"));
    expect(chip.querySelector("[data-testid=mission-binding-trust-reason]")?.textContent).toBe([
      t("missions.trust.protocolOk"),
      language === "ko" ? "샌드박스 검사 12건 중 12건 통과" : "sandbox 12/12",
      t("missions.trust.runs",{count:3}),
      t("missions.trust.probedAt",{at:new Date("2026-09-19T00:00:00Z").toLocaleString(language)}),
    ].join(" · "));
    // 모델이 CLI 목록에 없다는 경고는 알리기만 한다 — 동의도, 비활성도 없다.
    expect(chip.querySelector("[data-testid=mission-binding-model-unlisted]")?.textContent).toBe(t("missions.trust.modelNotListed"));
    expect(handle.container.querySelector("[data-testid=mission-binding-consent]")).toBeNull();
    expect(buttonIn(handle.container,"missions.settings.probeNow").disabled).toBe(false);
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 어느 증거도 열지 못한 저장 연결은 한 번의 실험적 동의를 받아 저장한다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient());
  const unknown={supported:false,reason_code:"no_compatibility_evidence"};
  const base=newBinding("codex");
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",binding:{...base,label:"Codex astra",program:"/fixture/codex",model_id:"gpt-6-astra",
    runtime_version:"0.154.0",capabilities:{...base.capabilities,structured_result:unknown,events:unknown,cancel:unknown,read_only:unknown,scoped_write:unknown}}})).binding;
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),saved.id);
    await flushAsync();
    // No consent was ever given, so this is not a renewal: the first consent is asked for, naming the model.
    expect(handle.container.querySelector("[data-testid=mission-binding-reconsent]")).toBeNull();
    const consent=handle.container.querySelector("[data-testid=mission-binding-consent]")!;
    expect(consent.textContent).toContain(t("missions.settings.experimentalConsent",{model:"gpt-6-astra",version:"0.154.0"}));
    expect(consent.textContent).toContain(t("missions.quickSetup.experimental.risk",{version:"0.154.0"}));
    expect(handle.container.querySelector("[data-testid=mission-binding-trust]")?.getAttribute("data-trust")).toBe("unverified");
    const save=vi.spyOn(client,"bindingSave").mockImplementation(async params=>({binding:{...params.binding,revision:String(Number(params.expected_revision)+1)}}));
    click(consent.querySelector("[data-testid=mission-binding-consent-agree]")!);await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].binding).toMatchObject({id:saved.id,experimental_version:"0.154.0",runtime_version:"0.154.0"});
    expect(handle.container.querySelector("[data-testid=mission-binding-consent]")).toBeNull();
    expect(handle.container.querySelector("[data-testid=mission-settings-notice]")?.textContent).toBe(t("missions.settings.saved"));
  } finally { handle.unmount(); }
});

const teamRoles=["lead","builder","reviewer","integrator"] as const;
/** The role-picker's option groups as [group label, option texts]. */
function roleGroups(select: HTMLSelectElement): Array<[string, string[]]> {
  return [...select.querySelectorAll("optgroup")].map(group=>[group.label,[...group.querySelectorAll("option")].map(option=>option.textContent ?? "")]);
}

it("1M 컨텍스트 접미사가 붙은 alias는 Z.ai가 아니라 Claude Code 그룹에 남는다", async () => {
  // `~/.claude/settings.json`의 `"model": "opus[1m]"`이 configured_model_id로 들어온다.
  // 접미사를 떼기 전에는 `claude-`도 alias 완전일치도 아니어서, 모양 기반 분류가 이 id를
  // Z.ai 경로 후보로 보내고 Anthropic 그룹에서는 빼버렸다(같은 판정을 양쪽이 쓴다).
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("claude",[{id:"opus",efforts:[]}]),version:"2.1.271",configured_model_id:"opus[1m]",experimental_roles:[...teamRoles],
      alt_models:[{provider_id:"zai-coding-plan",models:[{id:"glm-5.3",efforts:[]}]}]},
  ]);
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    const lead=card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.role.lead")}"]`)!;
    expect(roleGroups(lead)).toEqual([
      ["Claude Code",["opus[1m]","opus"]],
      ["Claude Code · Z.ai Coding Plan",["glm-5.3[1m]","glm-5.3-flash[1m]","glm-5.4[1m]","glm-5.3"]],
    ]);
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 역할 선택에 감지된 모델이 런타임별로 나오고, 고른 모델의 연결을 팀 저장 때 만들어 동의와 함께 저장한다", async language => {
  useI18nStore.setState({ language });
  // Versions match the mock daemon's installed CLIs, so a consented connection comes back experimentally usable.
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("codex",[{id:"gpt-5.6-luna",efforts:[]},{id:"gpt-6-astra",efforts:[]}]),version:"0.154.0",proven_model_id:"gpt-5.6-luna",verified_roles:[...teamRoles],grade:"verified",experimental_roles:[...teamRoles]},
    {...detectedRuntime("claude",[{id:"opus",efforts:[]}]),version:"2.1.271",configured_model_id:"claude-opus-5",experimental_roles:[...teamRoles],
      alt_models:[{provider_id:"zai-coding-plan",models:[{id:"glm-5.3",efforts:[]}]}]},
    detectedRuntime("opencode",[]),
  ]);
  const save=vi.spyOn(client,"bindingSave");
  const probe=vi.spyOn(client,"bindingProbe");
  const templateSave=vi.spyOn(client,"templateSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    const lead=card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.role.lead")}"]`)!;
    // No saved connection yet: every detected model is on offer, grouped by runtime, in catalog order.
    // OpenCode is installed but has no stored credentials to reuse, so it says what is missing instead.
    expect(roleGroups(lead)).toEqual([
      ["Codex",["gpt-5.6-luna","gpt-6-astra"]],
      ["Claude Code",["claude-opus-5","opus"]],
      // The Z.ai route the CLI's own transcripts show — the ccg equivalent, launched from the
      // daemon's key store. Its models are pickable right away; the note names the key it needs.
      ["Claude Code · Z.ai Coding Plan",["glm-5.3[1m]","glm-5.3-flash[1m]","glm-5.4[1m]","glm-5.3"]],
      ["OpenCode",[t("missions.settings.opencodeNeedsConnection")]],
    ]);
    expect(card.querySelector('[data-testid="team-hint-opencode"]')?.textContent).toBe(t("missions.settings.opencodeTeamHint"));
    expect(card.querySelector('[data-testid="team-hint-claude:zai-coding-plan"]')?.textContent).toBe(t("missions.settings.claudeZaiTeamHint"));
    expect(card.querySelector("[data-testid=team-experimental]")).toBeNull();
    const all=card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.allRoles")}"]`)!;
    const opus=[...lead.options].find(option=>option.textContent==="opus")!.value;
    setValue(all,opus);
    for (const role of teamRoles) expect(card.querySelector<HTMLSelectElement>(`select[aria-label="${t(`missions.role.${role}`)}"]`)!.value).toBe(opus);
    // Claude Code is unverified on this version: the connection would run experimentally, so the save waits for consent.
    const consent=card.querySelector<HTMLInputElement>("[data-testid=team-experimental-consent]")!;
    expect(consent).not.toBeNull();
    expect(card.textContent).toContain(t("missions.settings.teamExperimentalRisk",{models:"Claude Code · opus"}));
    expect(buttonIn(card,"missions.settings.saveTeam").disabled).toBe(true);
    expect(card.textContent).toContain(t("missions.settings.teamConsentRequired"));
    click(consent);
    expect(buttonIn(card,"missions.settings.saveTeam").disabled).toBe(false);
    setValue(card.querySelector("input")!,"Claude team");
    click(buttonIn(card,"missions.settings.saveTeam"));await flushAsync();
    // One connection for the one distinct pick, saved with the consent and checked before the team names it.
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].binding).toMatchObject({runtime:"claude",label:"Claude Code · opus",program:"/fixture/claude",provider_id:"anthropic",model_id:"opus",
      auth_route:"subscription",credential_ref:null,endpoint_ref:null,enabled:true,experimental_version:"2.1.271"});
    const id=save.mock.calls[0][0].binding.id;
    expect(probe).toHaveBeenCalledWith({binding_id:id});
    expect(templateSave).toHaveBeenCalledTimes(1);
    const template=templateSave.mock.calls[0][0].template;
    expect(template.label).toBe("Claude team");
    expect(template.role_bindings).toEqual(teamRoles.map(role=>({role,primary_binding_id:id,fallback_binding_ids:[]})));
    expect(template.policy.allowed_binding_ids).toEqual([id]);
    expect(handle.container.querySelector("[data-testid=mission-settings-notice]")?.textContent).toBe(t("missions.settings.saved"));
    // The picks now name the saved connection.
    expect(lead.value).toBe(id);
    expect(roleGroups(lead)).toEqual([
      [t("missions.settings.savedConnections"),["Claude Code · opus · opus"]],
      ["Codex",["gpt-5.6-luna","gpt-6-astra"]],
      ["Claude Code",["claude-opus-5","opus"]],
      ["Claude Code · Z.ai Coding Plan",["glm-5.3[1m]","glm-5.3-flash[1m]","glm-5.4[1m]","glm-5.3"]],
      ["OpenCode",[t("missions.settings.opencodeNeedsConnection")]],
    ]);
    expect(card.querySelector("[data-testid=team-experimental]")).toBeNull();
  } finally { handle.unmount(); }
});

it("공급자와 모델 변경 후 연결 확인이 실패해도 팀 저장 재시도에서 기존 연결을 재사용한다", async () => {
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("claude",[{id:"opus",efforts:[]}]),version:"2.1.271",grade:"verified",
      alt_models:[{provider_id:"zai-coding-plan",models:[{id:"glm-5.3",efforts:[]}]}]},
  ]);
  const save=vi.spyOn(client,"bindingSave");
  const probe=vi.spyOn(client,"bindingProbe").mockRejectedValueOnce(new Error("Probe unavailable"));
  const templateSave=vi.spyOn(client,"templateSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    const all=fieldIn(card,"missions.settings.allRoles") as HTMLSelectElement;
    const name=fieldIn(card,"missions.settings.teamName");
    const submit=buttonIn(card,"missions.settings.saveTeam");
    setValue(all,[...all.options].find(option=>option.textContent==="opus")!.value);
    const glm=[...all.options].find(option=>option.textContent==="glm-5.3")!.value;
    setValue(all,glm);
    setValue(name,"GLM team");
    click(card.querySelector("[data-testid=team-experimental-consent]")!);
    click(submit);await flushAsync();

    expect(handle.container.querySelector("[data-testid=mission-settings-error]")?.textContent).toContain("Probe unavailable");
    expect(templateSave).not.toHaveBeenCalled();
    const {bindings}=await client.bindingList();
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({provider_id:"zai-coding-plan",model_id:"glm-5.3"});
    const id=bindings[0].id;
    expect(name.value).toBe("GLM team");
    expect(all.value).toBe(glm);
    expect.soft([...all.options].map(option=>option.value)).toContain(id);
    expect(submit.disabled).toBe(false);

    click(submit);await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls).toEqual([[{binding_id:id}],[{binding_id:id}]]);
    expect(templateSave).toHaveBeenCalledTimes(1);
    expect(templateSave.mock.calls[0][0].template.role_bindings).toEqual(teamRoles.map(role=>({role,primary_binding_id:id,fallback_binding_ids:[]})));
    expect(all.value).toBe(id);
    expect(handle.container.querySelector("[data-testid=mission-settings-error]")).toBeNull();
  } finally { handle.unmount(); }
});

it("새 연결의 추론 강도를 저장하고, 같은 모델을 다시 저장하면 연결을 재사용한다", async () => {
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("codex",[{id:"gpt-6-astra",efforts:["low","high"]}]),version:"0.154.0"},
    detectedRuntime("claude",[]),
    detectedRuntime("opencode",[]),
  ]);
  const save=vi.spyOn(client,"bindingSave");
  const probeSpy=vi.spyOn(client,"bindingProbe");
  const templateSave=vi.spyOn(client,"templateSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    const all=card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.allRoles")}"]`)!;
    const astra=[...all.options].find(option=>option.textContent==="gpt-6-astra")!.value;
    setValue(all,astra);
    // The pick advertises effort rungs: one select for the one distinct pick, runtime default first.
    const effortSelect=card.querySelector<HTMLSelectElement>('select[aria-label^="Codex · gpt-6-astra"]')!;
    expect([...effortSelect.options].map(option=>option.value)).toEqual(["","low","high"]);
    setValue(effortSelect,"high");
    // stubDetect 픽스처의 검증이 unverified라 새 연결은 실험 취급 — 저장 전 동의가 필요하다.
    click(card.querySelector("[data-testid=team-experimental-consent]")!);
    setValue(card.querySelector("input")!,"Effort team");
    click(buttonIn(card,"missions.settings.saveTeam"));await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].binding).toMatchObject({runtime:"codex",model_id:"gpt-6-astra",effort:"high"});
    const savedId=save.mock.calls[0][0].binding.id;
    expect(templateSave).toHaveBeenCalledTimes(1);
    // Saving the same pick again reuses the connection: only a fresh probe, no second binding.
    setValue(card.querySelector("input")!,"Effort team");
    click(buttonIn(card,"missions.settings.saveTeam"));await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(probeSpy).toHaveBeenLastCalledWith({binding_id:savedId});
    expect(templateSave).toHaveBeenCalledTimes(2);
  } finally { handle.unmount(); }
});

/**
 * 데몬은 binding.save에서 범위 밖 resource_policy를 INVALID_ARGUMENT로 거절한다(LaunchPolicy::validate,
 * crates/iyagi-termd/tests/mission_rpc.rs). 저장에 같은 규칙을 걸어, 저장 검사 앞서 잘못 저장된 연결을
 * 다시 보내는 경로가 실패하는지 재현한다. 판정은 화면의 정규화 코드와 다른 사본이다.
 */
function refuseBrokenPolicy(client: MockDaemonClient) {
  const store=client.bindingSave.bind(client);
  const save=vi.fn(async (params: BindingSaveParams)=>{
    if (params.binding.resource_policy.cpu_slots<1) throw new RpcClientError("INVALID_ARGUMENT","cpu_slots out of 1..=1024");
    return store(params);
  });
  client.bindingSave=save;
  return save;
}

it.each(["ko", "en"] as const)("%s 잘못된 자원 정책으로 저장된 연결의 실험 동의는 정책을 기본값으로 바로잡아 저장한다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient());
  const unknown={supported:false,reason_code:"no_compatibility_evidence"};
  const base=newBinding("codex");
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",binding:{...base,label:"Codex astra",program:"/fixture/codex",model_id:"gpt-6-astra",
    runtime_version:"0.154.0",resource_policy:{...base.resource_policy,cpu_slots:0},
    capabilities:{...base.capabilities,structured_result:unknown,events:unknown,cancel:unknown,read_only:unknown,scoped_write:unknown}}})).binding;
  const save=refuseBrokenPolicy(client);
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),saved.id);
    await flushAsync();
    click(handle.container.querySelector("[data-testid=mission-binding-consent-agree]")!);await flushAsync();
    expect(handle.container.querySelector("[data-testid=mission-settings-error]")?.textContent ?? "").not.toContain("INVALID_ARGUMENT");
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatchObject({expected_revision:saved.revision,binding:{id:saved.id,experimental_version:"0.154.0",resource_policy:base.resource_policy}});
    expect(handle.container.querySelector("[data-testid=mission-binding-consent]")).toBeNull();
    expect(handle.container.querySelector("[data-testid=mission-settings-notice]")?.textContent).toBe(t("missions.settings.saved"));
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 팀 저장이 기존 연결에 동의를 적용할 때 잘못된 자원 정책을 다시 보내지 않는다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient(),[{...detectedRuntime("codex",[{id:"gpt-6-astra",efforts:[]}]),version:"1.0.0"}]);
  // The pick was saved earlier without a consent, with a policy the daemon now refuses.
  const existing=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",binding:{...newBinding("codex"),label:"Codex astra",program:"/fixture/codex",
    provider_id:"openai",model_id:"gpt-6-astra",auth_route:"subscription",credential_ref:null,endpoint_ref:null,enabled:true,experimental_version:null,
    resource_policy:{...newBinding().resource_policy,cpu_slots:0}}})).binding;
  const save=refuseBrokenPolicy(client);
  const templateSave=vi.spyOn(client,"templateSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    const all=card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.allRoles")}"]`)!;
    setValue(all,[...all.options].find(option=>option.textContent==="gpt-6-astra")!.value);
    click(card.querySelector("[data-testid=team-experimental-consent]")!);
    setValue(card.querySelector("input")!,"Legacy team");
    click(buttonIn(card,"missions.settings.saveTeam"));await flushAsync();
    expect(handle.container.querySelector("[data-testid=mission-settings-error]")?.textContent ?? "").not.toContain("INVALID_ARGUMENT");
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatchObject({expected_revision:existing.revision,binding:{id:existing.id,experimental_version:"1.0.0",resource_policy:newBinding().resource_policy}});
    expect(templateSave).toHaveBeenCalledTimes(1);
  } finally { handle.unmount(); }
});

it("offers an OpenCode connection's other models and clones its credentials for the pick", async () => {
  const client=stubDetect(installMockClient(),[{...detectedRuntime("opencode",[]),version:"1.18.30",suggested_provider_id:"zai-coding-plan"}]);
  const refs={credential_ref:"keyring:11111111-1111-4111-8111-111111111111",endpoint_ref:"11111111-1111-4111-8111-111111111111"};
  const source=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",binding:{...newBinding("opencode"),label:"Z.ai Coding",program:"/fixture/opencode",
    provider_id:"zai-coding-plan",model_id:"glm-5.3",auth_route:"subscription",...refs,enabled:true}})).binding;
  // The catalog of a stored OpenCode connection comes from a probe; here it names one model beyond the saved one.
  const originalProbe=client.bindingProbe.bind(client);
  const probe=vi.spyOn(client,"bindingProbe").mockImplementation(async params=>({...await originalProbe(params),models:[{id:"glm-5.3",efforts:[]},{id:"glm-5-turbo",efforts:[]}]}));
  const save=vi.spyOn(client,"bindingSave");
  const templateSave=vi.spyOn(client,"templateSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync(2);
    // The catalog was asked for once, for the one stored connection.
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith({binding_id:source.id});
    const card=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    const lead=card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.role.lead")}"]`)!;
    expect(roleGroups(lead)).toEqual([
      [t("missions.settings.savedConnections"),["Z.ai Coding · glm-5.3"]],
      // OpenCode 그룹은 probe된 전체 목록이라 현재 모델(glm-5.3)도 남아 있다.
      ["OpenCode",["glm-5.3","glm-5-turbo"]],
    ]);
    expect(card.querySelector("[data-testid=team-hint-opencode]")).toBeNull();
    const turbo=[...lead.options].find(option=>option.textContent==="glm-5-turbo")!.value;
    setValue(card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.allRoles")}"]`)!,turbo);
    // OpenCode has no evidence at all, so the new connection is experimental and needs consent.
    click(card.querySelector("[data-testid=team-experimental-consent]")!);
    setValue(card.querySelector("input")!,"Turbo team");
    click(buttonIn(card,"missions.settings.saveTeam"));await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].binding).toMatchObject({runtime:"opencode",label:"OpenCode · glm-5-turbo",program:"/fixture/opencode",provider_id:"zai-coding-plan",
      model_id:"glm-5-turbo",auth_route:"subscription",...refs,enabled:true,experimental_version:"1.18.30"});
    const id=save.mock.calls[0][0].binding.id;
    expect(templateSave.mock.calls[0][0].template.role_bindings.map(entry=>entry.primary_binding_id)).toEqual([id,id,id,id]);
    expect(lead.value).toBe(id);
  } finally { handle.unmount(); }
});

it("offers the detected runtime's models before any probe runs", async () => {
  const client=stubDetect(installMockClient(),[detectedRuntime("codex",[{id:"gpt-6-astra",efforts:[]},{id:"gpt-5.6-sol",efforts:[]}])]);
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Existing",program:"/fixture/cli",model_id:"model",enabled:true}})).binding;
  const probe=vi.spyOn(client,"bindingProbe");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    expect(modelChoicesIn(handle.container)).toEqual(["gpt-6-astra","gpt-5.6-sol"]);
    // Editing a stored connection shows the same candidates — the user never has to check the connection
    // first — and keeps its own id selectable even though nothing advertises it.
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),saved.id);
    await flushAsync();
    expect(modelChoicesIn(handle.container)).toEqual(["model","gpt-6-astra","gpt-5.6-sol"]);
    expect((fieldIn(handle.container,"missions.settings.model") as HTMLSelectElement).value).toBe("model");
    expect(probe).not.toHaveBeenCalled();
    // Another runtime advertises its own list (here: nothing detected for Claude Code): back to plain text.
    setValue(fieldIn(handle.container,"missions.settings.runtime"),"claude");
    expect(modelChoicesIn(handle.container)).toEqual([]);
    expect(manualModelIn(handle.container)).not.toBeNull();
  } finally { handle.unmount(); }
});

it("merges probe and detect candidates, listing a shared model id once", async () => {
  const client=stubDetect(installMockClient(),[detectedRuntime("codex",[{id:"gpt-6-astra",efforts:[]},{id:"detect-only",efforts:[]}])]);
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Existing",program:"/fixture/cli",model_id:"model",enabled:true}})).binding;
  vi.spyOn(client,"bindingProbe").mockResolvedValue({binding:{...saved,revision:"2"},
    models:[{id:"probe-only",efforts:[]},{id:"gpt-6-astra",efforts:[]}],installation:"verified"});
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),saved.id);
    await flushAsync();
    expect(modelChoicesIn(handle.container)).toEqual(["model","gpt-6-astra","detect-only"]);
    click(buttonIn(handle.container,"missions.settings.probeNow"));await flushAsync();
    // After the stored id, what this connection answered comes first; the detected list fills in the rest without repeating an id.
    expect(modelChoicesIn(handle.container)).toEqual(["model","probe-only","gpt-6-astra","detect-only"]);
  } finally { handle.unmount(); }
});

it("keeps the connection form working when runtime detection fails", async () => {
  const client=installMockClient();
  client.runtimeDetect=vi.fn(async (): Promise<RuntimeDetectResult> => { throw new Error("detect unavailable"); });
  const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    // Candidates are a convenience: losing them must not turn the settings screen into an error.
    expect(handle.container.querySelector("[data-testid=mission-settings-error]")).toBeNull();
    expect(modelChoicesIn(handle.container)).toEqual([]);
    const modelInput=fieldIn(handle.container,"missions.settings.model") as HTMLInputElement;
    setValue(fieldIn(handle.container,"missions.settings.label"),"Manual codex");
    setValue(fieldIn(handle.container,"missions.settings.program"),"/fixture/codex");
    setValue(modelInput,"typed-model");
    click(buttonIn(handle.container,"missions.settings.saveModel"));await flushAsync();
    expect(save.mock.calls[0][0].binding).toMatchObject({label:"Manual codex",model_id:"typed-model"});
    expect(handle.container.querySelector("[data-testid=mission-settings-error]")).toBeNull();
    expect(handle.container.querySelector("[data-testid=mission-settings-notice]")?.textContent).toBe(t("missions.settings.saved"));
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 모델이 광고한 추론 강도를 고르게 하고 연결에 저장한다", async language => {
  useI18nStore.setState({ language });
  const client=stubDetect(installMockClient(),[detectedRuntime("codex",[{id:"gpt-6-astra",efforts:["low","high"]},{id:"gpt-5.6-sol",efforts:[]}])]);
  const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.label"),"Codex astra");
    setValue(fieldIn(handle.container,"missions.settings.program"),"/fixture/codex");
    // No model chosen yet, so there is no advertised effort to choose from either.
    expect(effortSelectIn(handle.container)).toBeNull();
    setValue(fieldIn(handle.container,"missions.settings.model"),"gpt-6-astra");
    const effort=effortSelectIn(handle.container)!;
    expect([...effort.options].map(option=>option.value)).toEqual(["","low","high"]);
    expect(effort.options[0].textContent).toBe(t("missions.settings.effortDefault"));
    expect(effort.value).toBe("");
    setValue(effort,"high");
    click(buttonIn(handle.container,"missions.settings.saveModel"));await flushAsync();
    expect(save.mock.calls[0][0].binding).toMatchObject({model_id:"gpt-6-astra",effort:"high"});
    const notice = () => handle.container.querySelector("[data-testid=mission-settings-notice]");
    expect(notice()?.textContent).toBe(t("missions.settings.saved"));
    // The empty option means the runtime default, which is stored as no effort at all.
    setValue(effortSelectIn(handle.container)!,"");
    expect(save).toHaveBeenCalledTimes(1);
    expect(notice()).toBeNull();
    const saveButton = buttonIn(handle.container,"missions.settings.saveModel");
    click(saveButton);
    expect(saveButton.disabled).toBe(true);
    expect(notice()).toBeNull();
    await flushAsync();
    expect(save.mock.calls[1][0].binding.effort).toBeNull();
    expect(notice()?.textContent).toBe(t("missions.settings.saved"));
  } finally { handle.unmount(); }
});

it("hides the effort select when neither the model nor the connection has an effort", async () => {
  const client=stubDetect(installMockClient(),[detectedRuntime("codex",[{id:"gpt-6-astra",efforts:[]}])]);
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const modelSelect=fieldIn(handle.container,"missions.settings.model") as HTMLSelectElement;
    setValue(modelSelect,"gpt-6-astra");
    // The model is a known candidate; it just advertises no effort, so an empty dropdown is not shown.
    expect(modelChoicesIn(handle.container)).toEqual(["gpt-6-astra"]);
    expect(effortSelectIn(handle.container)).toBeNull();
    setValue(modelSelect,CUSTOM_MODEL_OPTION);
    setValue(manualModelIn(handle.container)!,"a-typed-model-not-in-the-list");
    expect(effortSelectIn(handle.container)).toBeNull();
  } finally { handle.unmount(); }
});

it("keeps a stored effort the runtime no longer advertises and saves it unchanged", async () => {
  const client=stubDetect(installMockClient(),[detectedRuntime("codex",[{id:"gpt-6-astra",efforts:["low"]}])]);
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Existing",program:"/fixture/codex",model_id:"gpt-6-astra",effort:"xhigh",enabled:true}})).binding;
  const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),saved.id);
    await flushAsync();
    const effort=effortSelectIn(handle.container)!;
    expect([...effort.options].map(option=>option.value)).toEqual(["","low","xhigh"]);
    expect(effort.value).toBe("xhigh");
    click(buttonIn(handle.container,"missions.settings.saveModel"));await flushAsync();
    expect(save.mock.calls[0][0].binding).toMatchObject({id:saved.id,effort:"xhigh"});
  } finally { handle.unmount(); }
});

it("저장소 칸에서 Enter를 누르면 옆의 저장소 확인처럼 확인한다 — 한글 조합 중 Enter는 확정일 뿐이다", async () => {
  const client=stubDetect(installMockClient());
  const inspect=vi.spyOn(client,"repositoryInspect");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionVerification]")!;
    const repo=fieldIn(card,"missions.create.repo") as HTMLInputElement;
    setValue(repo,"/fixture/repo");
    pressKey(repo,"Enter",{isComposing:true});await flushAsync();
    pressKey(repo,"Enter",{keyCode:229});await flushAsync();
    expect(inspect).not.toHaveBeenCalled();
    pressKey(repo,"Enter");await flushAsync();
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledWith({path:"/fixture/repo"});
  } finally { handle.unmount(); }
});

it("저장소 칸에서 Enter로 확인한 뒤 초점을 그 칸으로 돌려준다 — 확인 중 칸이 비활성이 되며 브라우저가 초점을 빼, 다음 Tab이 엉뚱한 곳으로 갔다", async () => {
  const client=stubDetect(installMockClient());
  const original=client.repositoryInspect.bind(client);
  let release=()=>{};
  vi.spyOn(client,"repositoryInspect").mockImplementation(params=>new Promise(resolve=>{release=()=>resolve(original(params));}));
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionVerification]")!;
    const repo=fieldIn(card,"missions.create.repo") as HTMLInputElement;
    setValue(repo,"/fixture/repo");
    repo.focus();
    pressKey(repo,"Enter");
    expect(repo.disabled).toBe(true);
    // 브라우저는 초점이 있던 칸이 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않으므로 잠깐 둔 칸에 초점을 줬다 지운다.
    const sink=document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
    expect(document.activeElement).toBe(document.body);
    release();
    await flushAsync();
    expect(card.querySelector(".mission-settings-repo")).not.toBeNull();
    expect(document.activeElement).toBe(repo);
  } finally { handle.unmount(); }
});

it("MiniMax 모델은 제 그룹에만 나오고, 팀에 넣으려면 실험적 연결 동의를 받는다", async () => {
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("claude",[{id:"opus",efforts:[]}]),version:"2.1.271",grade:"verified",experimental_roles:[...teamRoles],
      alt_models:[{provider_id:"zai-coding-plan",models:[{id:"glm-5.3",efforts:[]}]},
        {provider_id:"minimax-m-plan",models:[{id:"MiniMax-M4[1m]",efforts:[]}]}]},
  ]);
  const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    const all=card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.allRoles")}"]`)!;
    expect(roleGroups(all)).toEqual([
      ["Claude Code",["opus"]],
      ["Claude Code · Z.ai Coding Plan",["glm-5.3[1m]","glm-5.3-flash[1m]","glm-5.4[1m]","glm-5.3"]],
      ["Claude Code · MiniMax M Plan",["MiniMax-M4[1m]"]],
    ]);
    expect(card.querySelector('[data-testid="team-hint-claude:minimax-m-plan"]')?.textContent).toBe(t("missions.settings.claudeMinimaxTeamHint"));
    setValue(all,[...all.options].find(option=>option.textContent==="MiniMax-M4[1m]")!.value);
    click(card.querySelector("[data-testid=team-experimental-consent]")!);
    setValue(card.querySelector<HTMLInputElement>(`input[aria-label="${t("missions.settings.teamName")}"], input:not([type=checkbox])`)!,"MiniMax team");
    click(buttonIn(card,"missions.settings.saveTeam"));
    await flushAsync();
    expect(save.mock.calls[0][0].binding).toMatchObject({runtime:"claude",provider_id:"minimax-m-plan",model_id:"MiniMax-M4[1m]",
      auth_route:"subscription",credential_ref:null,endpoint_ref:null,experimental_version:"2.1.271"});
  } finally { handle.unmount(); }
});

it("페이지 새로고침 후 새 클라이언트가 저장된 CLI 연결과 팀을 복원하고 같은 팀으로 작업 생성을 연다", async () => {
  const previous = useWorkbenchStore.getState();
  const settings = { page: "settings", settingsGroup: "missions", missionProtocol: 1, modal: null, missionCreate: null } as const;
  useWorkbenchStore.setState(settings);
  const client = stubDetect(installMockClient(), [{
    ...detectedRuntime("codex", []), version: "0.154.0", proven_model_id: "gpt-5.6-luna",
    grade: "verified", verified_roles: [...teamRoles],
  }]);
  try {
    const first = renderUi(<MissionSettings client={client} />);
    try {
      await flushAsync();
      click(buttonIn(first.container.querySelector("[data-testid=mission-quick-setup]")!, "missions.quickSetup.create"));
      await flushAsync(8);
    } finally { first.unmount(); }

    // 새 클라이언트에는 데몬에 저장된 목록만 전달한다. 편집 세션과 감지 결과는 공유하지 않는다.
    const saved = await client.bindingList();
    const teams = await client.templateList({ repository_id: null });
    expect(saved.bindings).toHaveLength(1);
    expect(teams.templates).toHaveLength(1);
    const [binding] = saved.bindings;
    const [team] = teams.templates;
    resetAllMissionState();
    useWorkbenchStore.setState({ ...previous, ...settings });
    const fresh = stubDetect(installMockClient());
    fresh.bindingList = vi.fn(async () => saved);
    fresh.templateList = vi.fn(async () => teams);
    const save = vi.spyOn(fresh, "bindingSave");
    const saveTeam = vi.spyOn(fresh, "templateSave");
    const ui = renderUi(<MissionSettings client={fresh} />);
    try {
      await flushAsync();
      expect(fresh.bindingList).toHaveBeenCalledTimes(1);
      expect(fresh.templateList).toHaveBeenCalledWith({ repository_id: null });
      setValue(fieldIn(ui.container, "missions.settings.savedModels"), binding.id);
      expect(fieldIn(ui.container, "missions.settings.program").value).toBe(binding.program);
      expect(fieldIn(ui.container, "missions.settings.model").value).toBe(binding.model_id);
      const guide = ui.container.querySelector(".mission-start")!;
      expect(guide.textContent).toContain(t("missions.start.team", { team: team.label }));
      expect(guide.querySelector('[aria-current="step"]')?.textContent).toContain(t("missions.start.create"));
      click(buttonIn(guide, "app.empty.missionNew"));
      expect(useWorkbenchStore.getState().missionCreate?.templateId).toBe(team.id);
      expect(save).not.toHaveBeenCalled();
      expect(saveTeam).not.toHaveBeenCalled();
    } finally { ui.unmount(); fresh.dispose(); }
  } finally {
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it("설정 재진입 시 저장된 연결을 확인하는 동안 팀 생성을 안내하지 않고 확인 후 같은 팀으로 작성을 연다", async () => {
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "settings", settingsGroup: "missions", missionProtocol: 1, modal: null, missionCreate: null });
  const client = stubDetect(installMockClient());
  const binding = compatibleBinding();
  const team = {
    id: "saved-team", revision: "1", label: "Saved team", repository_id: null, policy: missionPolicy([binding.id]),
    role_bindings: teamRoles.map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
  };
  client.templateList = vi.fn(async () => ({ templates: [team] }));
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  const first = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    expect(first.container.querySelector(".mission-start")?.textContent).toContain(team.label);
  } finally { first.unmount(); }

  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  client.bindingList = vi.fn(async () => { await pending; return { bindings: [binding] }; });
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const guide = ui.container.querySelector(".mission-start")!;
    expect(guide.textContent).not.toContain(t("missions.start.setup"));
    expect(guide.querySelector("[role=status]")?.textContent).toBe(t("missions.create.submitReason.checking"));
    expect(guide.querySelector('[aria-current="step"]')).toBeNull();
    const create = buttonIn(guide, "app.empty.missionNew");
    expect(create.disabled).toBe(true);
    expect(create.getAttribute("aria-describedby")?.split(" ")).toContain(guide.querySelector("[role=status]")?.parentElement?.id);
    expect(buttonIn(guide, "missions.fleet.title").disabled).toBe(false);
    finish();
    await flushAsync();
    expect(guide.textContent).toContain(t("missions.start.team", { team: team.label }));
    expect(guide.querySelector('[aria-current="step"]')?.textContent).toContain(t("missions.start.create"));
    expect(create.disabled).toBe(false);
    click(create);
    expect(useWorkbenchStore.getState().missionCreate?.templateId).toBe(team.id);
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each([true, false])("시작 안내는 필수 역할 지원 여부에 따라 다음 단계를 표시하고 작성 화면과 통합 관제를 연다 (지원 %s)", async supported => {
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "settings", settingsGroup: "missions", missionProtocol: 1, modal: null, missionCreate: null });
  const client = stubDetect(installMockClient());
  const binding = { ...compatibleBinding(), enabled: supported };
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  client.templateList = vi.fn(async () => ({ templates: [{
    id: "first", revision: "1", label: "Demo", repository_id: null, policy: missionPolicy([binding.id]),
    role_bindings: teamRoles.map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
  }] }));
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const guide = ui.container.querySelector(".mission-start")!;
    const current = () => guide.querySelector('[aria-current="step"]')?.textContent;
    expect(current()).toContain(t(supported ? "missions.start.create" : "missions.start.setup"));
    expect(guide.textContent?.includes("Demo")).toBe(supported);
    if (!supported) {
      const setup = buttonIn(guide, "missions.start.openSetup");
      expect(setup.closest("li")?.getAttribute("aria-current")).toBe("step");
      click(setup);
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-quick-setup h3"));
      expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", missionCreate: null });
    } else {
      expect(guide.textContent).not.toContain(t("missions.start.openSetup"));
    }
    expect(client.runtimeDetect).toHaveBeenCalledTimes(1);
    act(() => useWorkbenchStore.setState({ profileDirty: true }));
    expect(buttonIn(guide, "app.empty.missionNew").disabled).toBe(true);
    expect(buttonIn(guide, "missions.fleet.title").disabled).toBe(true);
    act(() => useWorkbenchStore.setState({ profileDirty: false }));
    const mission = fakeMission({ state: "draft" });
    act(() => seedStore({ missions: [mission] }));
    expect(current()).toContain(t(supported ? "missions.start.create" : "missions.start.setup"));
    for (const state of ["running", "pausing", "paused", "stopping"] as const) {
      act(() => seedStore({ missions: [{ ...mission, state }] }));
      expect(current(), state).toContain(t("missions.start.manage"));
    }
    click(buttonIn(guide, "missions.fleet.title"));
    expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
    expect(missionListReturn(useWorkbenchStore.getState())?.fleetPage).toBe(0);
    act(() => useWorkbenchStore.getState().closeModal());
    act(() => seedStore({ missions: [{ ...mission, state: "failed" }] }));
    expect(current()).toContain(t("missions.start.recover"));
    click(buttonIn(guide, "missions.fleet.title"));
    expect(missionListReturn(useWorkbenchStore.getState())).toMatchObject({ filter: "failed", query: "", fleetPage: 0 });
    act(() => useWorkbenchStore.getState().closeModal());
    // 더 최근에 끝난 작업이 있으면 과거 실패 때문에 복구를 계속 권하지 않는다.
    act(() => seedStore({ missions: [fakeMission({ state: "cancelled", updated_at: "2026-09-14T01:00:00.000Z" })] }));
    expect(current()).toContain(t(supported ? "missions.start.create" : "missions.start.setup"));
    click(buttonIn(guide, "app.empty.missionNew"));
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", missionCreate: { kind: "mission-create" } });
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});
