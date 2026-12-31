import { act } from "react";
import { selectActiveTab, useWorkbenchStore } from "../../store/workbenchStore";
import { missionListReturn } from "./entryPoints";
import { beforeEach, expect, it, vi } from "vitest";
import type { BindingSaveParams } from "../../generated/BindingSaveParams";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import type { RuntimeDetectResult } from "../../generated/RuntimeDetectResult";
import { RpcClientError } from "../daemon/client";
import type { MockDaemonClient } from "../daemon/mockClient";
import { ModelReassignPicker } from "./ModelReassignPicker";
import { RunDetail } from "./RunDetail";
import { MissionSettings } from "./MissionSettings";
import { subscribeBindingEdits } from "./usePendingBinding";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { selectTaskActionGuard } from "./selectors";
import { CUSTOM_MODEL_OPTION, defaultResourcePolicy, missionPolicy, newBinding } from "./configuration";
import { t, useI18nStore } from "../../i18n";
import { click, compatibleBinding, fakeDecision, fakeMission, fakeRun, fakeTask, seedStore, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";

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

it.each(["빠른 설정", "직접 저장"])("%s에서 새 연결을 확인하면 열린 재시도 목록에 자동 실행 없이 반영한다", async mode => {
  const model = "gpt-5.6-luna";
  const client = stubDetect(installMockClient(), mode === "빠른 설정" ? [{
    ...detectedRuntime("codex", []), version: "0.154.0", proven_model_id: model,
    grade: "verified", verified_roles: [...teamRoles],
  }] : []);
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const edited = vi.fn();
  const unsubscribe = subscribeBindingEdits(edited);
  const settings = renderUi(<MissionSettings client={client} />);
  const picker = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    expect(picker.container.textContent).not.toContain(model);
    if (mode === "빠른 설정") {
      click(buttonIn(settings.container.querySelector("[data-testid=mission-quick-setup]")!, "missions.quickSetup.create"));
    } else {
      const form = settings.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
      form.open = true;
      setValue(fieldIn(form, "missions.settings.label"), "Replacement");
      setValue(fieldIn(form, "missions.settings.program"), "/fixture/codex");
      setValue(manualModelIn(form)!, model);
      click(buttonIn(form, "missions.settings.saveModel"));
      await flushAsync();
      expect(picker.container.querySelector("[data-testid=unavailable-bindings]")?.textContent).toContain(model);
      click(buttonIn(form, "missions.settings.probeNow"));
    }
    await flushAsync(8);
    const allow = [...picker.container.querySelectorAll("button")].find(button => button.textContent?.includes(model));
    expect(allow?.textContent).toContain(t("missions.detail.allowBinding"));
    expect(allow?.disabled).toBe(false);
    expect(picker.container.querySelector("button.primary")).toBeNull();
    expect(edited).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
    picker.unmount();
    settings.unmount();
    client.dispose();
  }
});

it.each([true,false])("설정 중 원래 미션이 사라지면 설정을 유지한 채 목록을 연다 (보관 %s)", async archived=>{
  const previous=useWorkbenchStore.getState();
  const client=stubDetect(installMockClient());
  const mission=fakeMission();
  const binding={...compatibleBinding(),revision:"1",label:"Current"};
  const task=fakeTask(mission.id,"failed",{binding_id:binding.id});
  seedStore({missions:[mission],tasks:[task]});
  vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[binding]});
  const save=vi.spyOn(client,"bindingSave");
  const control=vi.spyOn(client,"missionTaskControl");
  useWorkbenchStore.setState({missionProtocol:1,profileDirty:false,missionCreate:null});
  useWorkbenchStore.getState().openSettings("missions",binding.id,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=binding-return-task]")).not.toBeNull();
    const label=fieldIn(ui.container.querySelector("[data-testid=mission-model-advanced]")!,"missions.settings.label");
    if (!archived) setValue(label,"Draft");
    if (archived) act(()=>seedStore({missions:[{...mission,archived_at:"2026-09-17T00:00:00Z"}]}));
    else act(()=>useMissionStore.setState({missions:{}}));
    expect(ui.container.querySelector("[data-testid=binding-return-task], [data-testid=retry-back-to-task]")).toBeNull();
    const list=ui.container.querySelector("[data-testid=settings-open-mission-list]");
    expect(list?.textContent).toBe(t(archived ? "missions.list.showArchived" : "missions.error.action.openList"));
    click(list);
    const state=useWorkbenchStore.getState();
    expect(state).toMatchObject({page:"settings",modal:{kind:"mission-list"}});
    expect(missionListReturn(state)).toMatchObject({filter:archived ? "archived" : "all",query:""});
    expect(missionListReturn(state)?.focusMissionId).toBe(archived ? mission.id : undefined);
    act(()=>state.closeModal());
    expect(label.value).toBe(archived ? "Current" : "Draft");
    expect(save).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each([false,true])("설정 중 원래 할 일이 사라지면 해당 선택만 정리하고 관제로 돌아간다 (편집 %s)", async edited=>{
  const previous=useWorkbenchStore.getState();
  const previousSync=useMissionStore.getState().syncMission;
  const client=stubDetect(installMockClient());
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed");
  const other=fakeTask(mission.id,"running");
  seedStore({missions:[mission],tasks:[task,other]});
  const store=useMissionUiStore.getState();
  store.openTaskDetail(mission.id,task.id,"old-run",{
    id:"old-binding",revision:"1",guard:selectTaskActionGuard(useMissionStore.getState(),task),
  });
  store.patchUi(mission.id,{boardOrigin:{taskId:task.id},boardJump:{taskId:task.id,showAll:true},
    officeReturn:{taskId:other.id},boardQuery:"keep"});
  const control=vi.spyOn(client,"missionTaskControl");
  const save=vi.spyOn(client,"bindingSave");
  useWorkbenchStore.getState().openSettings("missions",undefined,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    if (edited) {
      const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
      form.open=true;
      setValue(fieldIn(form,"missions.settings.label"),"Draft");
    }
    act(()=>useMissionStore.setState({tasks:{[other.id]:other},syncMission:vi.fn(async()=>undefined)}));
    const back=ui.container.querySelector("[data-testid=retry-back-to-task]");
    expect(back?.textContent).toBe(t(edited ? "missions.settings.discardAndBackToBoard" : "missions.flow.back"));
    click(back);
    expect(store.getUi(mission.id)).toMatchObject({
      rightPane:"board",sheetOpen:false,selectedTaskId:null,selectedRunId:null,selectedByUser:false,
      retryBindingHint:undefined,boardOrigin:undefined,boardJump:undefined,officeReturn:{taskId:other.id},boardQuery:"keep",
    });
    store.autoSelectTask(mission.id,other.id);
    expect(store.getUi(mission.id).selectedTaskId).toBe(other.id);
    expect(control).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({syncMission:previousSync});
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each(["진입 직후","목록 조회 실패","예상 비용만 입력"])("연결 추가를 중단해도 저장·재시도 없이 원래 할 일로 돌아간다 · %s", async mode=>{
  const previous=useWorkbenchStore.getState();
  const previousSync=useMissionStore.getState().syncMission;
  const client=stubDetect(installMockClient());
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed");
  seedStore({missions:[mission],tasks:[task]});
  if (mode==="목록 조회 실패") vi.spyOn(client,"bindingList").mockRejectedValue(new Error("offline"));
  const save=vi.spyOn(client,"bindingSave");
  const control=vi.spyOn(client,"missionTaskControl");
  useWorkbenchStore.getState().openSettings("missions",undefined,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    if (mode==="목록 조회 실패") expect(ui.container.querySelector("[data-testid=settings-binding-load-error]")).not.toBeNull();
    if (mode==="예상 비용만 입력") {
      const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
      form.open=true;
      setValue(fieldIn(form,"missions.settings.estimatedCost"),"0.25");
    }
    expect(ui.container.querySelector("[data-testid=binding-return-task]")).toBeNull();
    const back=ui.container.querySelector("[data-testid=retry-back-to-task]");
    expect(back?.textContent).toBe(t(mode==="예상 비용만 입력" ? "missions.settings.retryDiscardAndBack" : "missions.settings.retryBack"));
    useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
    click(back);
    const detail=useMissionUiStore.getState().getUi(mission.id);
    expect(detail).toMatchObject({selectedTaskId:task.id,rightPane:"detail",sheetOpen:true});
    expect(detail.retryBindingHint).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({syncMission:previousSync});
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each([
  ["빠른 설정",false,false], ["빠른 설정",true,false], ["직접 저장",false,false], ["직접 저장",true,false],
  ["빠른 설정",false,true], ["직접 저장",false,true], ["빠른 설정",true,true],
] as const)("특정 연결 없이 %s 후 같은 시도에만 모델을 추천한다 (새 시도 %s, 재시도 확인 중 %s)", async (mode,changed,review) => {
  const previous=useWorkbenchStore.getState();
  const previousSync=useMissionStore.getState().syncMission;
  const sync=vi.fn(async()=>undefined);
  const client=stubDetect(installMockClient(),mode==="빠른 설정" ? [{
    ...detectedRuntime("codex",[]),version:"0.154.0",proven_model_id:"gpt-5.6-luna",
    grade:"verified",verified_roles:[...teamRoles],
  }] : []);
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed");
  seedStore({missions:[mission],tasks:[task]});
  const control=vi.spyOn(client,"missionTaskControl");
  useWorkbenchStore.getState().openSettings("missions",undefined,{missionId:mission.id,taskId:task.id,
    ...(review && {retryGuard:selectTaskActionGuard(useMissionStore.getState(),task)})});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const back=()=>ui.container.querySelector("[data-testid=binding-return-task]");
    expect(back()).toBeNull();
    expect(useWorkbenchStore.getState().settingsBindingOrigin).toBeNull();
    const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    if (mode==="빠른 설정") {
      click(buttonIn(ui.container.querySelector("[data-testid=mission-quick-setup]")!,"missions.quickSetup.create"));
    } else {
      form.open=true;
      setValue(fieldIn(form,"missions.settings.label"),"Replacement");
      setValue(fieldIn(form,"missions.settings.program"),"/fixture/codex");
      setValue(manualModelIn(form)!,"gpt-5.6-luna");
      expect(back()).toBeNull();
      const probe=client.bindingProbe.bind(client);
      const check=vi.spyOn(client,"bindingProbe")
        .mockImplementationOnce(async params=>({...await probe(params),installation:"not_found" as const}))
        .mockImplementationOnce(async params=>{
          const result=await probe(params);
          const capabilities={...result.binding.capabilities,scoped_write:{supported:false,reason_code:"read_only"}};
          return {...result,binding:{...result.binding,capabilities}};
        });
      click(buttonIn(form,"missions.settings.saveModel"));
      await flushAsync();
      expect(check).not.toHaveBeenCalled();
      expect(back()).toBeNull();
      const hint=t("missions.settings.checkBeforeReturn",{action:t("missions.settings.probeNow")});
      expect(form.textContent).toContain(hint);
      const verify=buttonIn(form,"missions.settings.probeNow");
      click(verify);
      await flushAsync();
      expect(back()).toBeNull();
      expect(form.textContent).not.toContain(hint);
      expect(ui.container.textContent).toContain(t("missions.settings.probeStatus.not_found"));
      click(verify);
      await flushAsync();
      expect(back()).toBeNull();
      expect(form.textContent).toContain(t("missions.settings.taskConnectionNeeded",{task:task.title}));
      click(verify);
    }
    await flushAsync();
    expect(back()?.textContent).toContain(task.title);
    if (mode==="직접 저장") {
      setValue(fieldIn(form,"missions.settings.label"),"Unsaved edit");
      expect(back()).toBeNull();
      setValue(fieldIn(form,"missions.settings.label"),"Replacement");
    }
    expect(back()?.hasAttribute("aria-describedby")).toBe(true);
    if (changed) {
      act(()=>seedStore({tasks:[{...task,attempt_count:task.attempt_count+1}]}));
      expect(back()?.hasAttribute("aria-describedby")).toBe(review);
      if (review) expect(ui.container.textContent).toContain(t("missions.settings.retryStale"));
    }
    useMissionStore.setState({syncMission:sync});
    click(back());
    expect(sync).toHaveBeenCalledWith(mission.id);
    expect(useMissionUiStore.getState().getUi(mission.id)).toMatchObject({
      selectedTaskId:task.id,rightPane:"detail",sheetOpen:true,
    });
    const hint=useMissionUiStore.getState().getUi(mission.id).retryBindingHint;
    if (changed) expect(hint).toBeUndefined();
    else expect(hint?.openPicker).toBe(review);
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({syncMission:previousSync});
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each(["유지","시도 변경","결정 유지","결정 종료"])("재시도 연결 설정에서 원래 실패가 유지될 때만 선택 모델을 다시 확인한다 (%s)", async mode=>{
  const changed=mode==="시도 변경" || mode==="결정 종료";
  const previous=useWorkbenchStore.getState();
  const previousSync=useMissionStore.getState().syncMission;
  const client=stubDetect(installMockClient());
  const mission=fakeMission();
  const target={...compatibleBinding(),revision:"2"};
  const task=fakeTask(mission.id,"failed",{binding_id:compatibleBinding().id,active_run_id:null});
  mission.policy.allowed_binding_ids=[target.id];
  const run=fakeRun(mission.id,task,"failed");
  task.active_run_id=null;
  const decision=fakeDecision(mission.id,{kind:"recovery",affected_task_ids:[task.id],requesting_run_id:run.id,
    options:[{id:"retry_failed_task",label:"Retry"},{id:"stop_failed_mission",label:"Stop"}]});
  const fromDecision=mode==="결정 유지" || mode==="결정 종료";
  seedStore({missions:[mission],tasks:[task],runs:[run],decisions:fromDecision?[decision]:[]});
  const guard=selectTaskActionGuard(useMissionStore.getState(),task);
  if (fromDecision) guard.failureDecisionId=decision.id;
  vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[target]});
  const control=vi.spyOn(client,"missionTaskControl");
  const policy=vi.spyOn(client,"missionPolicyUpdate");
  useWorkbenchStore.getState().openSettings("missions",target.id,{missionId:mission.id,taskId:task.id,retryGuard:guard});
  if (mode==="시도 변경") seedStore({tasks:[{...task,attempt_count:task.attempt_count+1}]});
  if (mode==="결정 종료") seedStore({decisions:[{...decision,state:"obsolete"}]});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const back=ui.container.querySelector("[data-testid=binding-return-task]")!;
    const hint=document.getElementById(back.getAttribute("aria-describedby")!)!;
    expect(hint.textContent?.includes(t("missions.settings.retryStale"))).toBe(changed);
    useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
    click(back);
    const detail=useMissionUiStore.getState().getUi(mission.id);
    expect(detail.selectedTaskId).toBe(task.id);
    if (changed) expect(detail.retryBindingHint).toBeUndefined();
    else expect(detail.retryBindingHint).toMatchObject({id:target.id,revision:target.revision,guard,openPicker:true});
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({syncMission:previousSync});
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each([
  [true,true], [true,false], [false,true], [false,false],
] as const)("대체 연결의 허용 여부를 안내하고 원래 할 일로 돌아간다 (기존 연결 누락 %s, 허용 %s)", async (missing,allowed) => {
  const previous=useWorkbenchStore.getState();
  const previousSync=useMissionStore.getState().syncMission;
  const client=stubDetect(installMockClient());
  const mission=fakeMission();
  const original={...compatibleBinding(),label:"Original",revision:"1",runtime_version:null};
  const task=fakeTask(mission.id,"failed",{binding_id:original.id});
  const other={...compatibleBinding(),label:"Replacement",revision:"1"};
  mission.policy.allowed_binding_ids=allowed ? [original.id,other.id] : [original.id];
  seedStore({missions:[mission],tasks:[task]});
  vi.spyOn(client,"bindingList").mockResolvedValue({bindings:missing ? [other] : [original,other]});
  const control=vi.spyOn(client,"missionTaskControl");
  const update=vi.spyOn(client,"missionPolicyUpdate");
  useWorkbenchStore.getState().openSettings("missions",original.id,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    const select=fieldIn(form,"missions.settings.savedModels");
    const back=()=>form.querySelector("[data-testid=binding-return-task]");
    expect(form.open).toBe(true);
    expect(document.activeElement).toBe(select);
    expect(select.value).toBe(missing ? "" : original.id);
    if (missing) {
      expect(document.getElementById(select.getAttribute("aria-describedby")!)?.textContent).toContain(t("missions.settings.bindingGone"));
    } else {
      expect(form.textContent).toContain(t("missions.settings.checkBeforeReturn",{action:t("missions.settings.probeNow")}));
    }
    expect(back()).toBeNull();
    setValue(select,other.id);
    expect(select.hasAttribute("aria-describedby")).toBe(false);
    expect(ui.container.textContent).not.toContain(t("missions.settings.bindingGone"));
    expect(back()?.textContent).toContain(task.title);
    const hint=document.getElementById(back()!.getAttribute("aria-describedby")!)?.textContent;
    expect(hint).toContain(other.label);
    expect(hint).toContain(t("missions.detail.actionReassign"));
    expect(hint?.includes(t("missions.detail.allowBinding"))).toBe(!allowed);
    if (!missing) {
      const label=fieldIn(form,"missions.settings.label");
      setValue(label,"Unsaved");
      expect(back()).toBeNull();
      expect(ui.container.querySelector("[data-testid=retry-back-to-task]")?.textContent)
        .toContain(t("missions.settings.retryDiscardAndBack"));
      setValue(label,other.label);
      expect(back()?.textContent).toContain(task.title);
      expect(ui.container.querySelector("[data-testid=retry-back-to-task]")).toBeNull();
      setValue(select,original.id);
      expect(back()).toBeNull();
      setValue(select,other.id);
    }
    useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
    click(back());
    expect(useMissionUiStore.getState().getUi(mission.id)).toMatchObject({
      selectedTaskId:task.id,rightPane:"detail",sheetOpen:true,
    });
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({syncMission:previousSync});
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each(["설치 재확인","작업 복귀","목록 실패","설정 변경","연결 삭제","강도 거절","기본 강도 거절","계정 오류"] as const)(
  "재시도 연결을 확인하지 못하면 예전 확인 기록을 사용하지 않고 원래 작업으로 돌아갈 수 있다 · %s", async mode=>{
    const previous=useWorkbenchStore.getState();
    const previousSync=useMissionStore.getState().syncMission;
    const client=stubDetect(installMockClient());
    const original={...compatibleBinding(),revision:"1",model_id:"gpt-5.6-luna",effort:mode==="기본 강도 거절" ? null : "medium"};
    const mission=fakeMission();
    const task=fakeTask(mission.id,"failed",{binding_id:original.id});
    seedStore({missions:[mission],tasks:[task]});
    const list=vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[original]});
    if (mode==="목록 실패") list.mockRejectedValue(new Error("offline"));
    if (mode==="연결 삭제") list.mockResolvedValue({bindings:[{...original,id:crypto.randomUUID()}]});
    const templates=vi.spyOn(client,"templateList");
    const probe=vi.spyOn(client,"bindingProbe").mockResolvedValue({
      binding:{...original,revision:"2",effort:mode==="설정 변경" ? "high" : original.effort},
      models:[],installation:"verified",
    });
    const diagnosis=mode==="강도 거절" || mode==="기본 강도 거절" ? "codex_effort" : mode==="계정 오류" ? "codex_auth" : null;
    if (diagnosis) probe.mockRejectedValueOnce(
      new RpcClientError("MODEL_UNAVAILABLE","private-cli-output",false,{reason_code:diagnosis}));
    else if (mode!=="설정 변경") probe.mockRejectedValueOnce(new Error("offline"));
    const save=vi.spyOn(client,"bindingSave");
    const control=vi.spyOn(client,"missionTaskControl");
    const policy=vi.spyOn(client,"missionPolicyUpdate");
    useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
    useWorkbenchStore.getState().openSettings("missions",original.id,{
      missionId:mission.id,taskId:task.id,retryAttempt:task.attempt_count,
    });
    const ui=renderUi(<MissionSettings client={client}/>);
    try {
      await flushAsync();
      const extra=ui.container.querySelector<HTMLDetailsElement>("[data-testid=retry-other-settings]")!;
      expect(extra.open).toBe(false);
      expect(templates).not.toHaveBeenCalled();
      const form=ui.container.querySelector("[data-testid=mission-model-advanced]")!;
      if (mode==="목록 실패") {
        expect(ui.container.querySelector("[data-testid=settings-binding-load-error]")).not.toBeNull();
        expect(probe).not.toHaveBeenCalled();
      } else if (mode==="연결 삭제") {
        expect(form.textContent).toContain(t("missions.settings.bindingGone"));
        expect(fieldIn(form,"missions.settings.savedModels").value).toBe("");
        expect(buttonIn(form,"missions.settings.newModel").disabled).toBe(false);
      } else {
        expect(form.querySelector("[data-testid=binding-return-task]")).not.toBeNull();
        click(buttonIn(form,"missions.settings.probeNow"));
        await flushAsync();
        expect(ui.container.textContent).toContain(mode==="설정 변경" ? t("missions.detail.bindingChanged")
          : mode==="기본 강도 거절" ? t("missions.codexSession.defaultEffortRejected")
          : diagnosis ? t(diagnosis==="codex_effort" ? "missions.codexSession.effort" : "missions.codexSession.auth")
          : t("missions.settings.retryCheckFailed",{action:t("missions.settings.probeNow")}));
        expect(ui.container.textContent).not.toContain("private-cli-output");
      }
      expect(form.querySelector("[data-testid=binding-return-task]")).toBeNull();
      const back=ui.container.querySelector("[data-testid=retry-back-to-task]");
      expect(back).not.toBeNull();
      if (mode==="연결 삭제") {
        const select=fieldIn(form,"missions.settings.savedModels") as HTMLSelectElement;
        setValue(select,select.options[1].value);
        expect(form.querySelector("[data-testid=binding-return-task]")).not.toBeNull();
        expect(probe).not.toHaveBeenCalled();
      } else if (mode==="설치 재확인") {
        click(buttonIn(form,"missions.settings.probeNow"));
        await flushAsync();
        expect(probe).toHaveBeenCalledTimes(2);
        expect(form.querySelector("[data-testid=binding-return-task]")).not.toBeNull();
        expect(ui.container.querySelector("[data-testid=retry-back-to-task]")).toBeNull();
      } else {
        click(back);
        await flushAsync();
        const detail=useMissionUiStore.getState().getUi(mission.id);
        expect(detail).toMatchObject({selectedTaskId:task.id,rightPane:"detail",sheetOpen:true});
        expect(detail.retryBindingHint).toBeUndefined();
      }
      expect(save).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      useMissionStore.setState({syncMission:previousSync});
      useWorkbenchStore.setState(previous);
      client.dispose();
    }
  });

it("재시도 설정에서 같은 인증을 쓰는 새 모델과 다른 인증을 쓰는 연결을 구별한다",async()=>{
  const previous=useWorkbenchStore.getState();
  const client=stubDetect(installMockClient());
  const original={...compatibleBinding(),revision:"1",model_id:"first",credential_ref:"private-original"};
  const shared={...original,id:crypto.randomUUID(),model_id:"next",effort:"high"};
  const other={...original,id:crypto.randomUUID(),credential_ref:"private-other"};
  const mission=fakeMission();
  mission.policy.allowed_binding_ids=[original.id,shared.id,other.id];
  const task=fakeTask(mission.id,"failed",{binding_id:original.id});
  const run=fakeRun(mission.id,task,"failed",{failure_code:"AUTH_REQUIRED",binding_snapshot:original});
  task.active_run_id=null;
  seedStore({missions:[mission],tasks:[task],runs:[run]});
  vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[original,shared,other]});
  const control=vi.spyOn(client,"missionTaskControl");
  const save=vi.spyOn(client,"bindingSave");
  useWorkbenchStore.getState().openSettings("missions",original.id,{
    missionId:mission.id,taskId:task.id,retryAttempt:task.attempt_count,
  });
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const form=ui.container.querySelector("[data-testid=mission-model-advanced]")!;
    const models=fieldIn(form,"missions.settings.savedModels") as HTMLSelectElement;
    const message=()=>form.querySelector("[data-testid=retry-settings-shared-auth]");
    // happy-dom이 selectedOptions를 캐시해 선택이 바뀐 뒤에도 옛 옵션을 돌려주므로 selectedIndex로 읽는다.
    const selected=()=>models.options[models.selectedIndex].textContent;
    expect(selected()).toContain("Effort "+t("missions.settings.effortDefault"));
    setValue(models,shared.id);
    expect(message()?.textContent).toBe(t("missions.error.sharedAuthSettings",{runtime:"Codex"}));
    expect(selected()).not.toContain(t("missions.settings.differentAuth"));
    setValue(models,other.id);
    expect(selected()).toContain(t("missions.settings.differentAuth"));
    expect(message()).toBeNull();
    expect(form.innerHTML).not.toMatch(/private-original|private-other/);
    expect(save).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); useWorkbenchStore.setState(previous); client.dispose(); }
});

it.each(["원본","복사본","강도 되돌림","로그인 복구","목록 갱신"] as const)(
  "모델 변경에서 같은 실패 설정을 다시 추천하지 않는다 · %s",async mode=>{
    const previous=useWorkbenchStore.getState();
    const previousSync=useMissionStore.getState().syncMission;
    const model="gpt-6.3-astra";
    const client=stubDetect(installMockClient(),[detectedRuntime("codex",[{id:model,efforts:["low","high"]}])]);
    const original={...compatibleBinding(),model_id:model,program:"/fixture/codex",revision:"1",effort:"high"};
    const copy={...original,id:crypto.randomUUID(),label:"Copy"};
    const defaults={...original,id:crypto.randomUUID(),effort:null,revision:"2"};
    const mission=fakeMission();
    mission.policy.allowed_binding_ids=[original.id,copy.id,defaults.id];
    const task=fakeTask(mission.id,"failed",{binding_id:original.id,attempt_count:3});
    const run=fakeRun(mission.id,task,"failed",{binding_snapshot:original});
    task.active_run_id=null;
    const decision=fakeDecision(mission.id,{kind:"recovery",affected_task_ids:[task.id],requesting_run_id:run.id,
      options:[{id:"retry_failed_task",label:"Retry"},{id:"stop_failed_mission",label:"Stop"}]});
    seedStore({missions:[mission],tasks:[task],runs:[run],decisions:[decision]});
    const guard={...selectTaskActionGuard(useMissionStore.getState(),task),failureDecisionId:decision.id,
      requireFailureAlternative:mode!=="로그인 복구"};
    const list=vi.spyOn(client,"bindingList").mockResolvedValue({bindings:mode==="목록 갱신" ? [defaults] : [original,copy,defaults]});
    const save=vi.spyOn(client,"bindingSave");
    const probe=vi.spyOn(client,"bindingProbe");
    const control=vi.spyOn(client,"missionTaskControl");
    const policy=vi.spyOn(client,"missionPolicyUpdate");
    useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
    const revert=mode==="강도 되돌림" || mode==="목록 갱신";
    const selected=revert ? defaults : mode==="복사본" ? copy : original;
    useWorkbenchStore.getState().openSettings("missions",selected.id,{
      missionId:mission.id,taskId:task.id,retryAttempt:3,focusEffort:true,retryGuard:guard,
    });
    const ui=renderUi(<MissionSettings client={client}/>);
    try {
      await flushAsync(10);
      const form=ui.container.querySelector("[data-testid=mission-model-advanced]")!;
      const effort=effortSelectIn(form)!;
      const review=()=>form.querySelector<HTMLButtonElement>("[data-testid=prepare-and-review-retry]")!;
      const hint=t("missions.detail.reviewChangeRequired");
      if (mode==="로그인 복구") {
        expect(form.textContent).not.toContain(hint);
        click(form.querySelector("[data-testid=binding-return-task]"));
        expect(useMissionUiStore.getState().getUi(mission.id).retryBindingHint).toMatchObject({id:original.id,guard,openPicker:true});
      } else if (revert) {
        setValue(effort,"high");
        if (mode==="목록 갱신") {
          list.mockResolvedValue({bindings:[copy,defaults]});
          click(review());
          await flushAsync();
        }
        expect(review().disabled).toBe(true);
        expect(document.getElementById(review().getAttribute("aria-describedby")!)?.textContent).toBe(hint);
        expect(useMissionUiStore.getState().getUi(mission.id).retryBindingHint).toBeUndefined();
        setValue(effort,"low");
        expect(review().disabled).toBe(false);
      } else {
        expect(form.textContent).toContain(hint);
        const saved=fieldIn(form,"missions.settings.savedModels") as HTMLSelectElement;
        expect(saved.options[saved.selectedIndex].textContent).toContain(t(mode==="원본"
          ? "missions.detail.lastFailedBinding" : "missions.detail.sameFailedSettings"));
        expect(form.querySelector("[data-testid=binding-return-task]")).toBeNull();
        expect(ui.container.querySelector("[data-testid=retry-back-to-task]")).not.toBeNull();
        click(form.querySelector("[data-testid=retry-default-effort]"));
        expect(document.activeElement).toBe(effort);
        expect(effort.value).toBe("");
        expect(form.textContent).not.toContain(hint);
        expect(form.textContent).toContain(t("missions.settings.retryEffortChange",{before:"high",after:t("missions.settings.effortDefault")}));
        expect(useMissionUiStore.getState().getUi(mission.id).retryBindingHint).toBeUndefined();
        click(review());
        await flushAsync();
        expect(useMissionUiStore.getState().getUi(mission.id).retryBindingHint).toMatchObject({
          id:defaults.id,revision:defaults.revision,guard,openPicker:true,
        });
      }
      expect(save).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      useMissionStore.setState({syncMission:previousSync});
      useWorkbenchStore.setState(previous);
      client.dispose();
    }
  });

it.each(["직접 변경", "거절된 강도", "거절된 기본값", "설정 복귀 후 기본값 거절"] as const)("재시도 선택에서 다른 모델의 강도를 열면 원래 실패와 선택한 연결을 유지한다 · %s", async mode => {
  const previous = useWorkbenchStore.getState();
  const model = "gpt-6.3-astra";
  const client = stubDetect(installMockClient(), [detectedRuntime("codex", [{ id: model, efforts: ["low", "high"] }])]);
  const assigned = { ...compatibleBinding(), model_id: "original", revision: "1" };
  const candidate = { ...compatibleBinding(), model_id: model, revision: "2", program: "/fixture/codex",
    effort: mode === "거절된 강도" ? "high" : null };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [assigned.id, candidate.id];
  const task = fakeTask(mission.id, "failed", { binding_id: assigned.id, attempt_count: 3 });
  seedStore({ missions: [mission], tasks: [task] });
  const reviewing = mode === "설정 복귀 후 기본값 거절";
  if (reviewing) useMissionUiStore.getState().openTaskDetail(mission.id, task.id, undefined, {
    id: candidate.id, revision: candidate.revision, openPicker: true,
    guard: selectTaskActionGuard(useMissionStore.getState(), task),
  });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [assigned, candidate] });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const save = vi.spyOn(client, "bindingSave");
  const probe = vi.spyOn(client, "bindingProbe").mockRejectedValueOnce(
    new RpcClientError("MODEL_UNAVAILABLE", "rejected", false, { reason_code: "codex_effort" }));
  const close = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" reviewingRetry={reviewing}
    onClose={close} onOpenSettings={vi.fn()} />);
  try {
    await flushAsync();
    if (!reviewing) click(ui.container.querySelector(`[data-model-option="${candidate.id}"]`));
    if (mode !== "직접 변경") {
      click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
      await flushAsync();
      expect(ui.container.textContent).toContain(t(candidate.effort ? "missions.codexSession.effort" : "missions.codexSession.defaultEffortRejected"));
      expect(ui.container.querySelector("[data-testid=compare-default-effort]")).toBeNull();
    }
    const edit = ui.container.querySelector(reviewing ? "[data-testid=retry-edit-selection]" : "[data-testid=edit-retry-effort]");
    expect(edit?.textContent).toBe(t("missions.detail.editRetryEffort"));
    click(edit);
    expect(close).toHaveBeenCalledOnce();
    expect(useWorkbenchStore.getState()).toMatchObject({
      settingsBindingId: candidate.id,
      settingsBindingOrigin: { missionId: mission.id, taskId: task.id, retryAttempt: 3, focusEffort: true,
        retryGuard: { taskId: task.id, attemptCount: 3 } },
    });
    ui.rerender(<MissionSettings client={client} />);
    await flushAsync(10);
    const form = ui.container.querySelector("[data-testid=mission-model-advanced]")!;
    expect(form.textContent).not.toContain(t("missions.settings.saveModel"));
    expect(document.activeElement).toBe(effortSelectIn(form));
    expect(effortSelectIn(form)?.value).toBe(candidate.effort ?? "");
    setValue(effortSelectIn(form)!, "low");
    expect(form.querySelector("[data-testid=prepare-retry-model]")).not.toBeNull();
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledTimes(mode === "직접 변경" ? 0 : 1);
  } finally { ui.unmount(); useWorkbenchStore.setState(previous); client.dispose(); }
});

it.each(["선택 유지","실패 후 재확인","목록 변경","조회 실패","시각 누락","버전 누락","쓰기 미지원","일시정지 중"] as const)(
  "저장된 연결을 다시 확인하고 원래 할 일의 검토만 연다 · %s",async mode=>{
    const previous=useWorkbenchStore.getState();
    const previousSync=useMissionStore.getState().syncMission;
    const client=stubDetect(installMockClient());
    const twin={...compatibleBinding(),revision:"1",model_id:"gpt-6.3-astra",effort:"high"};
    const chosen={...twin,id:crypto.randomUUID(),checked_at:mode==="실패 후 재확인" ? twin.checked_at : null};
    const mission=fakeMission({state:mode==="일시정지 중" ? "pausing" : "running"});
    mission.policy.allowed_binding_ids=[twin.id];
    const task=fakeTask(mission.id,"failed",{binding_id:twin.id});
    seedStore({missions:[mission],tasks:[task]});
    const guard=selectTaskActionGuard(useMissionStore.getState(),task);
    const sync=vi.fn(async()=>undefined);
    useMissionStore.setState({syncMission:sync});
    const list=vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[twin,chosen]});
    const save=vi.spyOn(client,"bindingSave");
    const control=vi.spyOn(client,"missionTaskControl");
    const policy=vi.spyOn(client,"missionPolicyUpdate");
    const checked={...chosen,revision:"2",checked_at:mode==="시각 누락" ? null : twin.checked_at,
      runtime_version:mode==="버전 누락" ? null : twin.runtime_version,
      capabilities:mode==="쓰기 미지원"
        ? {...chosen.capabilities,scoped_write:{supported:false,reason_code:"read_only"}} : chosen.capabilities};
    const probe=vi.spyOn(client,"bindingProbe").mockResolvedValue({binding:checked,models:[],installation:"verified"});
    useWorkbenchStore.getState().openSettings("missions",chosen.id,{
      missionId:mission.id,taskId:task.id,retryAttempt:task.attempt_count,retryGuard:guard,
    });
    const ui=renderUi(<MissionSettings client={client}/>);
    try {
      await flushAsync();
      const form=ui.container.querySelector("[data-testid=mission-model-advanced]")!;
      const review=()=>form.querySelector<HTMLButtonElement>("[data-testid=prepare-and-review-retry]");
      if (mode==="실패 후 재확인") {
        expect(review()).toBeNull();
        probe.mockRejectedValueOnce(new Error("offline"));
        click(buttonIn(form,"missions.settings.probeNow"));
        await flushAsync();
      } else if (mode==="일시정지 중") {
        expect(review()).toBeNull();
        expect(form.textContent).toContain(t("missions.detail.reviewAllowPaused"));
        act(()=>seedStore({missions:[{...mission,state:"paused"}]}));
      } else {
        expect(form.textContent).toContain(t("missions.settings.retryCheckReview"));
      }
      if (mode==="목록 변경") list.mockResolvedValue({bindings:[twin,{...chosen,revision:"3",effort:"low"}]});
      if (mode==="조회 실패") list.mockRejectedValue(new Error("private-list-output"));
      expect(form.querySelector("[data-testid=binding-return-task]")).toBeNull();
      expect(review()?.disabled).toBe(false);
      click(review());
      await flushAsync(10);
      expect(save).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
      const hint=useMissionUiStore.getState().getUi(mission.id).retryBindingHint;
      if (mode==="목록 변경" || mode==="조회 실패") {
        expect(probe).not.toHaveBeenCalled();
        expect(ui.container.textContent).toContain(t(mode==="목록 변경" ? "missions.detail.bindingChanged" : "missions.detail.reassignLoadFailed"));
        expect(ui.container.textContent).not.toContain("private-list-output");
      } else {
        expect(probe).toHaveBeenCalledTimes(mode==="실패 후 재확인" ? 2 : 1);
        expect(probe).toHaveBeenLastCalledWith({binding_id:chosen.id});
        if (mode==="시각 누락" || mode==="버전 누락") {
          expect(ui.container.textContent).toContain(t("missions.settings.retryCheckIncomplete"));
          expect(ui.container.textContent).not.toContain(t("missions.settings.probeStatus.verified"));
          expect(review()?.disabled).toBe(false);
        } else if (mode==="쓰기 미지원") {
          expect(form.textContent).toContain(t("missions.settings.taskConnectionNeeded",{task:task.title}));
        } else {
          expect(hint).toMatchObject({id:chosen.id,revision:"2",guard,openPicker:true});
          return;
        }
      }
      expect(sync).not.toHaveBeenCalled();
      expect(hint).toBeUndefined();
    } finally {
      ui.unmount();
      useMissionStore.setState({syncMission:previousSync});
      useWorkbenchStore.setState(previous);
      client.dispose();
    }
  });

it.each(["다른 시도", "이전 확인 실패", "다른 설정", "새 작업", "미확인 연결"] as const)(
  "연결 확인 도중 상태가 바뀌면 자동으로 재시도 검토를 열지 않는다 · %s", async mode => {
    const previous = useWorkbenchStore.getState();
    const previousSync = useMissionStore.getState().syncMission;
    const client = stubDetect(installMockClient());
    const original = { ...compatibleBinding(), revision: "1", program: "/fixture/codex", model_id: "gpt-6.3-astra", effort: "medium" };
    const other = { ...original, id: crypto.randomUUID(), effort: "high", checked_at: null };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [original.id, other.id];
    const task = fakeTask(mission.id, "failed", { binding_id: original.id });
    seedStore({ missions: [mission], tasks: [task] });
    const sync = vi.fn(async () => undefined);
    useMissionStore.setState({ syncMission: sync });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [original, other] });
    const control = vi.spyOn(client, "missionTaskControl");
    const policy = vi.spyOn(client, "missionPolicyUpdate");
    const save = vi.spyOn(client, "bindingSave");
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const probe = vi.spyOn(client, "bindingProbe").mockImplementation(async () => {
      await pending;
      if (mode === "이전 확인 실패") throw new Error("offline");
      return { binding: { ...other, revision: "2", checked_at: mode === "미확인 연결" ? null : original.checked_at },
        models: [], installation: "verified" as const };
    });
    useWorkbenchStore.getState().openSettings("missions", original.id, {
      missionId: mission.id, taskId: task.id, retryAttempt: task.attempt_count,
    });
    const ui = renderUi(<MissionSettings client={client} />);
    try {
      await flushAsync();
      const form = ui.container.querySelector("[data-testid=mission-model-advanced]")!;
      setValue(effortSelectIn(form)!, "high");
      click(form.querySelector("[data-testid=prepare-and-review-retry]"));
      await flushAsync();
      expect(probe).toHaveBeenCalledWith({ binding_id: other.id });
      act(() => {
        if (mode === "다른 시도" || mode === "이전 확인 실패") seedStore({ tasks: [{ ...task, attempt_count: task.attempt_count + 1 }] });
        if (mode === "다른 설정") useWorkbenchStore.getState().openSettings("general");
        if (mode === "새 작업") useWorkbenchStore.getState().openModal({ kind: "mission-create" });
        release();
      });
      await flushAsync(10);
      expect(sync).not.toHaveBeenCalled();
      expect(useMissionUiStore.getState().getUi(mission.id).retryBindingHint).toBeUndefined();
      if (mode === "새 작업") expect(useWorkbenchStore.getState().missionCreate).not.toBeNull();
      if (mode === "이전 확인 실패") {
        expect(form.textContent).toContain(t("missions.settings.retryStale"));
        expect(ui.container.querySelector("[data-testid=mission-settings-error]")).toBeNull();
      }
      if (mode === "다른 설정") expect(useWorkbenchStore.getState().settingsGroup).toBe("general");
      expect(save).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
    } finally {
      release();
      ui.unmount();
      useMissionStore.setState({ syncMission: previousSync });
      useWorkbenchStore.setState(previous);
      client.dispose();
    }
  },
);

it.each(["별도 저장","저장 후 설치 실패","기존 연결","확인된 연결 우선","다른 계정","원본 변경","시도 변경","자원 복구","복구된 연결 재사용"] as const)(
  "재시도 설정에서 Effort만 바꿔도 공용 연결을 유지하고 자동 실행하지 않는다 · %s", async mode=>{
    const previous=useWorkbenchStore.getState();
    const previousSync=useMissionStore.getState().syncMission;
    const model="gpt-5.6-luna";
    const client=stubDetect(installMockClient(),[detectedRuntime("codex",[{id:model,efforts:["medium","high"]}])]);
    const repair=mode==="자원 복구" || mode==="복구된 연결 재사용";
    const reuse=mode==="기존 연결" || mode==="복구된 연결 재사용" || mode==="확인된 연결 우선";
    const resources={...defaultResourcePolicy(),cpu_slots:repair ? 0 : 2};
    const expectedResources=repair ? defaultResourcePolicy() : {...resources};
    const original={...compatibleBinding(),label:"Builder",program:"/fixture/codex",revision:"1",
      model_id:model,effort:"medium",experimental_version:"1.0.0",resource_policy:resources};
    const {cpu_slots,...limits}=expectedResources;
    const other={...original,id:crypto.randomUUID(),effort:"high",experimental_version:null,
      resource_policy:{cpu_slots,...limits},
      auth_route:mode==="다른 계정" ? "api_key" as const : original.auth_route};
    const mission=fakeMission();
    mission.policy.allowed_binding_ids=[original.id,other.id];
    const task=fakeTask(mission.id,"failed",{binding_id:original.id});
    const known=[original,...(reuse || mode==="다른 계정" ? [other] : [])];
    if (mode==="확인된 연결 우선") {
      const unchecked={...other,id:crypto.randomUUID(),checked_at:null};
      mission.policy.allowed_binding_ids.unshift(unchecked.id);
      known.unshift(unchecked);
    }
    seedStore({missions:[mission],tasks:[task]});
    const list=vi.spyOn(client,"bindingList").mockResolvedValue({bindings:known});
    const save=vi.spyOn(client,"bindingSave").mockImplementation(async ({binding})=>({binding:{...binding,revision:"1"}}));
    const probe=vi.spyOn(client,"bindingProbe").mockImplementation(async ({binding_id})=>{
      const checked={...original,id:binding_id,effort:"high",experimental_version:null,revision:"2",resource_policy:expectedResources};
      list.mockResolvedValue({bindings:[...known,checked]});
      return {binding:checked,models:[],installation:"verified" as const};
    });
    if (mode==="저장 후 설치 실패") probe.mockRejectedValueOnce(new Error("offline"));
    const control=vi.spyOn(client,"missionTaskControl");
    const policy=vi.spyOn(client,"missionPolicyUpdate");
    useWorkbenchStore.getState().openSettings("missions",original.id,{
      missionId:mission.id,taskId:task.id,retryAttempt:task.attempt_count,
    });
    const ui=renderUi(<MissionSettings client={client}/>);
    try {
      await flushAsync();
      const form=ui.container.querySelector("[data-testid=mission-model-advanced]")!;
      expect(form.textContent).toContain(task.title);
      expect(form.textContent).not.toContain(t("missions.settings.saveModel"));
      expect((fieldIn(form,"missions.settings.savedModels") as HTMLSelectElement).selectedOptions[0].textContent).toContain("Codex");
      expect(effortSelectIn(form)?.value).toBe("medium");
      setValue(effortSelectIn(form)!,"high");
      const review=mode==="별도 저장" || mode==="기존 연결" || mode==="원본 변경" || mode==="저장 후 설치 실패";
      const prepare=form.querySelector<HTMLButtonElement>(review
        ? "[data-testid=prepare-and-review-retry]" : "[data-testid=prepare-retry-model]")!;
      expect(prepare.textContent).toBe(t(review ? "missions.settings.prepareAndReview" : "missions.settings.retryPrepare"));
      const sync=vi.fn(async()=>undefined);
      useMissionStore.setState({syncMission:sync});
      const resourceHint=t("missions.settings.retryResourceHint");
      expect(form.textContent?.includes(resourceHint)).toBe(repair);
      if (repair) expect(document.getElementById(prepare.getAttribute("aria-describedby")!)?.textContent).toBe(resourceHint);
      if (mode==="원본 변경") list.mockResolvedValue({bindings:[{...original,revision:"3",model_id:"new-model"}]});
      if (mode==="시도 변경") {
        act(()=>seedStore({tasks:[{...task,attempt_count:2}]}));
        expect(form.querySelector("[data-testid=prepare-retry-model]")).toBeNull();
        expect(ui.container.querySelector("[data-testid=retry-back-to-task]")).not.toBeNull();
      } else click(prepare);
      await flushAsync(10);
      expect(control).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
      if (mode==="원본 변경" || mode==="시도 변경") {
        expect(sync).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
        expect(probe).not.toHaveBeenCalled();
        expect(ui.container.textContent).toContain(t(mode==="원본 변경" ? "missions.detail.bindingChanged" : "missions.settings.retryStale"));
        return;
      }
      expect(original.resource_policy.cpu_slots).toBe(repair ? 0 : 2);
      expect(form.textContent).not.toContain(resourceHint);
      if (mode==="저장 후 설치 실패") {
        expect(form.querySelector("[data-testid=binding-return-task]")).toBeNull();
        expect(ui.container.querySelector("[data-testid=retry-back-to-task]")).not.toBeNull();
        expect(effortSelectIn(form)?.value).toBe("high");
        click(buttonIn(form,"missions.settings.probeNow"));
        await flushAsync();
        expect(probe.mock.calls[1][0].binding_id).toBe(save.mock.calls[0][0].binding.id);
      }
      expect(save).toHaveBeenCalledTimes(reuse ? 0 : 1);
      expect(probe).toHaveBeenCalledTimes(reuse ? 0 : mode==="저장 후 설치 실패" ? 2 : 1);
      const target=reuse ? other.id : save.mock.calls[0][0].binding.id;
      expect(target).not.toBe(original.id);
      if (!reuse) {
        expect(target).not.toBe(other.id);
        expect(save.mock.calls[0][0]).toMatchObject({expected_revision:"0",binding:{
          model_id:model,effort:"high",auth_route:"subscription",experimental_version:null,
          runtime_version:null,checked_at:null,local_evidence:null,resource_policy:expectedResources,
        }});
      }
      expect(fieldIn(form,"missions.settings.savedModels").value).toBe(target);
      expect(original.effort).toBe("medium");
      if (!review || mode==="저장 후 설치 실패") {
        expect(sync).not.toHaveBeenCalled();
        expect(useWorkbenchStore.getState().page).toBe("settings");
        const back=form.querySelector("[data-testid=binding-return-task]");
        expect(back?.textContent).toBe(t("missions.settings.reviewTask",{task:task.title}));
        click(back);
      }
      expect(sync).toHaveBeenCalledTimes(1);
      expect(useMissionUiStore.getState().getUi(mission.id).retryBindingHint).toMatchObject({
        id:target,revision:reuse ? other.revision : "2",openPicker:true,
        guard:{taskId:task.id,attemptCount:task.attempt_count},
      });
      ui.rerender(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={vi.fn()}/>);
      await flushAsync(10);
      const option=ui.container.querySelector("[data-testid=reassign-picker] [data-from-settings]");
      expect(ui.container.querySelectorAll("[data-testid=reassign-picker] [data-model-option]")).toHaveLength(1);
      expect(option?.getAttribute("data-model-option")).toBe(target);
      const comparison=ui.container.querySelector("[data-testid=retry-comparison]")!;
      expect(option?.getAttribute("aria-describedby")).toBe(comparison.id);
      expect(comparison.textContent).toContain(t("missions.detail.reviewAssigned"));
      expect(comparison.textContent).toContain("Effort medium");
      expect(comparison.textContent).toContain("Effort high");
      expect(option?.textContent).toBe(t(reuse ? "missions.detail.retryWithSelected" : "missions.detail.allowBinding"));
      expect(ui.container.querySelector("[data-testid=task-retry]")).toBeNull();
      if (reuse) {
        click(ui.container.querySelector("[data-testid=retry-edit-selection]"));
        expect(useWorkbenchStore.getState().settingsBindingId).toBe(target);
        ui.rerender(<MissionSettings client={client}/>);
        await flushAsync();
        const reopened=ui.container.querySelector("[data-testid=mission-model-advanced]")!;
        expect(fieldIn(reopened,"missions.settings.savedModels").value).toBe(target);
        expect(effortSelectIn(reopened)?.value).toBe("high");
        expect(reopened.querySelector("[data-testid=binding-return-task]")).not.toBeNull();
        act(()=>seedStore({tasks:[{...task,binding_id:target}]}));
        expect(reopened.textContent).toContain(t("missions.settings.retryStale"));
        expect(reopened.querySelector("[data-testid=binding-return-task]")).toBeNull();
        expect(control).not.toHaveBeenCalled();
        expect(policy).not.toHaveBeenCalled();
        return;
      }
      click(buttonIn(ui.container.querySelector("[data-testid=reassign-picker]")!,"missions.common.cancel"));
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
      expect(ui.container.querySelector("[data-testid=task-retry-model]")?.textContent).toContain("Effort medium");
      expect(control).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      useMissionStore.setState({syncMission:previousSync});
      useWorkbenchStore.setState(previous);
      client.dispose();
    }
  });

it.each(["허용됨","허용 필요","연결 변경","새 시도","복귀 전 새 시도"] as const)(
  "설정에서 돌아오면 같은 시도와 연결 버전에서만 대체 모델을 표시하고 자동 실행하지 않는다 · %s", async mode=>{
    const previous=useWorkbenchStore.getState();
    const previousSync=useMissionStore.getState().syncMission;
    const client=stubDetect(installMockClient());
    const mission=fakeMission();
    const task=fakeTask(mission.id,"failed");
    const existing={...compatibleBinding(),label:"Existing",revision:"1"};
    const replacement={...compatibleBinding(),label:"Replacement",revision:"1"};
    mission.policy.allowed_binding_ids=mode==="허용됨" ? [existing.id,replacement.id] : [existing.id];
    seedStore({missions:[mission],tasks:[task]});
    const list=vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[existing,replacement]});
    const control=vi.spyOn(client,"missionTaskControl");
    const policy=vi.spyOn(client,"missionPolicyUpdate");
    useWorkbenchStore.getState().openSettings("missions",replacement.id,{missionId:mission.id,taskId:task.id});
    const ui=renderUi(<MissionSettings client={client}/>);
    try {
      await flushAsync();
      useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
      const current=mode==="새 시도" || mode==="복귀 전 새 시도" ? {...task,attempt_count:task.attempt_count+1} : task;
      if (mode==="복귀 전 새 시도") act(()=>seedStore({tasks:[current]}));
      click(ui.container.querySelector("[data-testid=binding-return-task]"));
      if (mode==="연결 변경") list.mockResolvedValue({bindings:[existing,{...replacement,revision:"2"}]});
      act(()=>seedStore({tasks:[current]}));
      ui.rerender(<ModelReassignPicker mission={mission} task={current} action="retry" office onClose={vi.fn()}/>);
      await flushAsync();
      const marker=t("missions.detail.fromSettings");
      const marked=[...ui.container.querySelectorAll("button")].filter(button=>button.textContent?.includes(marker));
      if (mode==="허용됨" || mode==="허용 필요") {
        expect(marked).toHaveLength(1);
        expect(marked[0].textContent).toContain(replacement.label);
        expect(marked[0].textContent?.includes(t("missions.detail.allowBinding"))).toBe(mode==="허용 필요");
      } else {
        expect(marked).toHaveLength(0);
        expect(ui.container.querySelector("button[aria-expanded=false]")).not.toBeNull();
      }
      expect(ui.container.querySelector("button.primary, button[aria-pressed=true]")).toBeNull();
      expect(policy).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      useMissionStore.setState({syncMission:previousSync});
      useWorkbenchStore.setState(previous);
      client.dispose();
    }
  },
);

it.each(["재확인","새 시도","미션 종료"])("설치 실패 후 같은 작업에만 연결 재확인을 안내한다 · %s", async mode => {
  const previousSync=useMissionStore.getState().syncMission;
  const previous=useWorkbenchStore.getState();
  const client=stubDetect(installMockClient());
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed");
  seedStore({missions:[mission],tasks:[task]});
  const first={...compatibleBinding(),label:"First",revision:"1"};
  const other={...compatibleBinding(),label:"Other",revision:"1"};
  vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[first,other]});
  const control=vi.spyOn(client,"missionTaskControl");
  const probe=vi.spyOn(client,"bindingProbe")
    .mockResolvedValueOnce({binding:{...first,revision:"2"},models:[],installation:"timed_out"})
    .mockResolvedValueOnce({binding:{...first,revision:"3"},models:[],installation:"verified"});
  useWorkbenchStore.getState().openSettings("missions",undefined,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    form.open=true;
    const select=fieldIn(form,"missions.settings.savedModels");
    const back=()=>form.querySelector("[data-testid=binding-return-task]");
    setValue(select,first.id);
    click(buttonIn(form,"missions.settings.probeNow"));
    await flushAsync();
    expect(back()).toBeNull();
    setValue(select,other.id);
    expect(back()?.textContent).toContain(task.title);
    setValue(select,first.id);
    expect(back()).toBeNull();
    const hint=t("missions.settings.checkBeforeReturn",{action:t("missions.settings.probeNow")});
    expect(form.textContent).toContain(hint);
    if (mode!=="재확인") {
      if (mode==="새 시도") act(()=>seedStore({tasks:[{...task,attempt_count:task.attempt_count+1}]}));
      else act(()=>seedStore({missions:[{...mission,state:"cancelled"}]}));
      expect(form.textContent).not.toContain(hint);
      expect(form.textContent).toContain(t("missions.settings.retryStale"));
      expect(back()).toBeNull();
      useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
      click(ui.container.querySelector("[data-testid=retry-back-to-task]"));
      const detail=useMissionUiStore.getState().getUi(mission.id);
      expect(detail.selectedTaskId).toBe(task.id);
      expect(detail.retryBindingHint).toBeUndefined();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(control).not.toHaveBeenCalled();
      return;
    }
    const label=fieldIn(form,"missions.settings.label");
    setValue(label,"Edited");
    setValue(label,first.label);
    expect(back()).toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);
    click(buttonIn(form,"missions.settings.probeNow"));
    await flushAsync();
    expect(probe).toHaveBeenLastCalledWith({binding_id:first.id});
    expect(back()?.textContent).toContain(task.title);
  } finally {
    ui.unmount();
    useMissionStore.setState({syncMission:previousSync});
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each([false,true])("저장한 팀에서 구현 가능한 연결이 하나일 때만 복귀 시 추천한다 (추가 후보 %s)", async multiple => {
  const previousSync=useMissionStore.getState().syncMission;
  const previous=useWorkbenchStore.getState();
  const client=stubDetect(installMockClient());
  const reader={...compatibleBinding(),label:"Reader",model_id:"read-only"};
  reader.capabilities.scoped_write={supported:false,reason_code:"read_only"};
  const writer={...compatibleBinding(),label:"Writer",model_id:"writer"};
  const alternate={...compatibleBinding(),label:"Alternate",model_id:"alternate"};
  client.bindingList=vi.fn(async()=>({bindings:[reader,writer,alternate]}));
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed",{kind:"implement",role:"builder"});
  seedStore({missions:[mission],tasks:[task]});
  const control=vi.spyOn(client,"missionTaskControl");
  const policy=vi.spyOn(client,"missionPolicyUpdate");
  useWorkbenchStore.getState().openSettings("missions",undefined,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const teams=ui.container.querySelector("[data-setting-id=missionTeams]")!;
    const back=()=>teams.querySelector("[data-testid=binding-return-task]");
    const hint=t("missions.settings.taskConnectionNeeded",{task:task.title});
    setValue(fieldIn(teams,"missions.settings.allRoles"),reader.id);
    setValue(fieldIn(teams,"missions.settings.teamName"),"Readers");
    click(buttonIn(teams,"missions.settings.saveTeam"));
    await flushAsync();
    expect(back()).toBeNull();
    expect(teams.textContent).toContain(hint);
    setValue(teams.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.role.builder")}"]`)!,writer.id);
    if (multiple) setValue(teams.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.role.lead")}"]`)!,alternate.id);
    setValue(fieldIn(teams,"missions.settings.teamName"),"Mixed team");
    expect(back()).toBeNull();
    click(buttonIn(teams,"missions.settings.saveTeam"));
    await flushAsync();
    expect(teams.textContent).not.toContain(hint);
    expect(back()?.textContent).toContain(task.title);
    expect(back()?.hasAttribute("aria-describedby")).toBe(!multiple);
    useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
    click(back());
    const detail=useMissionUiStore.getState().getUi(mission.id);
    expect(detail.selectedTaskId).toBe(task.id);
    if (multiple) expect(detail.retryBindingHint).toBeUndefined();
    else expect(detail.retryBindingHint).toMatchObject({id:writer.id,revision:writer.revision,openPicker:false});
    expect(policy).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({syncMission:previousSync});
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it("빠른 설정 성공 후 모델을 바꾸면 새 연결이 확인되기 전까지 이전 복귀 안내를 숨긴다", async () => {
  const previous=useWorkbenchStore.getState();
  const client=stubDetect(installMockClient(),[{
    ...detectedRuntime("codex",[{id:"another-model",efforts:[]}]),version:"0.154.0",
    proven_model_id:"gpt-5.6-luna",grade:"verified",verified_roles:[...teamRoles],
  }]);
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed");
  seedStore({missions:[mission],tasks:[task]});
  const control=vi.spyOn(client,"missionTaskControl");
  useWorkbenchStore.getState().openSettings("missions",undefined,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const quick=ui.container.querySelector("[data-testid=mission-quick-setup]")!;
    const back=()=>ui.container.querySelector("[data-testid=binding-return-task]");
    const model=quick.querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")!;
    const create=buttonIn(quick,"missions.quickSetup.create");
    setValue(model,"gpt-5.6-luna");
    click(create);
    await flushAsync();
    expect(back()?.textContent).toContain(task.title);
    setValue(model,"another-model");
    expect(back()).toBeNull();
    vi.spyOn(client,"bindingProbe").mockRejectedValueOnce(new Error("offline"));
    click(create);
    await flushAsync();
    expect(quick.querySelector("[role=alert]")).not.toBeNull();
    expect(back()).toBeNull();
    setValue(model,"gpt-5.6-luna");
    click(create);
    await flushAsync();
    expect(back()?.textContent).toContain(task.title);
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it("빠른 설정에서 설치 확인에 실패한 연결만으로는 팀 저장 후 복귀를 안내하지 않는다", async () => {
  const previous=useWorkbenchStore.getState();
  const client=stubDetect(installMockClient(),[{
    ...detectedRuntime("codex",[]),version:"0.154.0",proven_model_id:"gpt-5.6-luna",
    grade:"verified",verified_roles:[...teamRoles],
  }]);
  const other=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...compatibleBinding(),label:"Other",program:"/fixture/codex",model_id:"other-model"}})).binding;
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed",{kind:"implement",role:"builder"});
  seedStore({missions:[mission],tasks:[task]});
  const probe=client.bindingProbe.bind(client);
  const check=vi.spyOn(client,"bindingProbe").mockImplementationOnce(async params=>({
    ...await probe(params),installation:"timed_out" as const,
  }));
  const control=vi.spyOn(client,"missionTaskControl");
  useWorkbenchStore.getState().openSettings("missions",undefined,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const quick=ui.container.querySelector("[data-testid=mission-quick-setup]")!;
    click(buttonIn(quick,"missions.quickSetup.create"));
    await flushAsync();
    expect(quick.querySelector("[role=alert]")).not.toBeNull();
    const teams=ui.container.querySelector("[data-setting-id=missionTeams]")!;
    const back=()=>teams.querySelector("[data-testid=binding-return-task]");
    const hint=t("missions.settings.taskConnectionNeeded",{task:task.title});
    setValue(fieldIn(teams,"missions.settings.allRoles"),check.mock.calls[0][0].binding_id);
    setValue(fieldIn(teams,"missions.settings.teamName"),"Timed out");
    click(buttonIn(teams,"missions.settings.saveTeam"));
    await flushAsync();
    expect(back()).toBeNull();
    expect(teams.textContent).toContain(hint);
    setValue(fieldIn(teams,"missions.role.builder"),other.id);
    setValue(fieldIn(teams,"missions.settings.teamName"),"With alternative");
    click(buttonIn(teams,"missions.settings.saveTeam"));
    await flushAsync();
    expect(teams.textContent).not.toContain(hint);
    expect(back()?.textContent).toContain(task.title);
    expect(check).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each(["plan","implement","unverified","after-manual"] as const)("팀 생성이 중단돼도 확인된 연결이 원래 할 일을 지원할 때만 복귀를 안내한다 (%s)", async mode => {
  const previous=useWorkbenchStore.getState();
  const client=stubDetect(installMockClient(),[{
    ...detectedRuntime("codex",[]),version:"0.154.0",proven_model_id:"gpt-5.6-luna",
    grade:"verified",verified_roles:[...teamRoles],
  }]);
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed",mode==="implement" ? {} : {kind:"plan",role:"lead"});
  seedStore({missions:[mission],tasks:[task]});
  const probe=client.bindingProbe.bind(client);
  vi.spyOn(client,"bindingProbe").mockImplementation(async params=>{
    const result=await probe(params);
    const capabilities={...compatibleBinding().capabilities,scoped_write:{supported:false,reason_code:"read_only"}};
    return {...result,installation:mode==="unverified" ? "not_found" as const : "verified" as const,
      binding:{...result.binding,capabilities}};
  });
  const manual=mode==="after-manual" ? (await client.bindingSave({
    request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...compatibleBinding(),label:"Previous",program:"/fixture/codex",model_id:"previous-model"},
  })).binding : null;
  const team=vi.spyOn(client,"templateSave");
  const control=vi.spyOn(client,"missionTaskControl");
  useWorkbenchStore.getState().openSettings("missions",undefined,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const quick=ui.container.querySelector("[data-testid=mission-quick-setup]")!;
    const teams=ui.container.querySelector("[data-setting-id=missionTeams]")!;
    if (manual) {
      setValue(teams.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.allRoles")}"]`)!,manual.id);
      setValue(teams.querySelector("input")!,"Previous team");
      click(buttonIn(teams,"missions.settings.saveTeam"));
      await flushAsync();
      expect(teams.querySelector("[data-testid=binding-return-task]")?.textContent).toContain(task.title);
      team.mockClear();
    }
    click(buttonIn(quick,"missions.quickSetup.create"));
    expect(ui.container.querySelector("[data-testid=binding-return-task]")).toBeNull();
    await flushAsync();
    expect(client.bindingProbe).toHaveBeenCalledTimes(1);
    expect(team).not.toHaveBeenCalled();
    expect(quick.querySelector("[role=alert]")).not.toBeNull();
    const back=quick.querySelector("[data-testid=binding-return-task]");
    if (mode==="plan" || manual) expect(back?.textContent).toContain(task.title);
    else expect(back).toBeNull();
    if (manual) {
      expect(teams.textContent).toContain("Previous team");
      expect(teams.querySelector("[data-testid=binding-return-task]")).toBeNull();
    }
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each([false,true])("연결 목록 재조회 후 복구 대상과 복귀 경로를 열되 편집한 초안을 덮지 않는다 (편집 %s)", async edited => {
  const previous=useWorkbenchStore.getState();
  const previousSync=useMissionStore.getState().syncMission;
  const client=stubDetect(installMockClient());
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed");
  const target={...compatibleBinding(),label:"Target",revision:"2"};
  const origin={missionId:mission.id,taskId:task.id};
  seedStore({missions:[mission],tasks:[task]});
  const bindings=vi.spyOn(client,"bindingList").mockRejectedValue(new Error("offline"));
  const teams=vi.spyOn(client,"templateList");
  const save=vi.spyOn(client,"bindingSave");
  useWorkbenchStore.getState().openSettings("missions",target.id,origin);
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    const error=ui.container.querySelector("[data-testid=settings-binding-load-error]")!;
    expect(error.textContent).toContain(t("missions.detail.reassignLoadFailed"));
    const plainBack=()=>ui.container.querySelector("[data-testid=retry-back-to-task]");
    expect(plainBack()?.textContent).toContain(t("missions.settings.retryBack"));
    expect(useWorkbenchStore.getState()).toMatchObject({settingsBindingId:target.id,settingsBindingOrigin:origin});
    bindings.mockClear().mockResolvedValue({bindings:[{...target,id:"other"},target]});
    teams.mockClear();
    vi.mocked(client.runtimeDetect).mockClear();
    if (edited) {
      form.open=true;
      setValue(fieldIn(form,"missions.settings.label"),"New draft");
    }
    click(buttonIn(error,"missions.error.action.retry"));
    await flushAsync();
    expect(bindings).toHaveBeenCalledTimes(1);
    expect(teams).not.toHaveBeenCalled();
    expect(client.runtimeDetect).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(ui.container.querySelector("[data-testid=settings-binding-load-error]")).toBeNull();
    expect(useWorkbenchStore.getState()).toMatchObject({settingsBindingId:null,settingsBindingOrigin:null});
    expect(form.open).toBe(true);
    const select=fieldIn(form,"missions.settings.savedModels");
    expect(select.value).toBe(edited?"":target.id);
    expect(fieldIn(form,"missions.settings.label").value).toBe(edited?"New draft":target.label);
    const back=form.querySelector("[data-testid=binding-return-task]");
    if (edited) {
      expect(back).toBeNull();
      expect(plainBack()?.textContent).toContain(t("missions.settings.retryDiscardAndBack"));
      useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
      click(plainBack());
      const detail=useMissionUiStore.getState().getUi(mission.id);
      expect(detail).toMatchObject({selectedTaskId:task.id,rightPane:"detail",sheetOpen:true});
      expect(detail.retryBindingHint).toBeUndefined();
      expect(save).not.toHaveBeenCalled();
    } else {
      expect(plainBack()).toBeNull();
      expect(document.activeElement).toBe(select);
      expect(back?.textContent).toContain(task.title);
    }
  } finally {
    ui.unmount();
    useMissionStore.setState({syncMission:previousSync});
    useWorkbenchStore.setState(previous);
  }
});

it("팀 조회 지연·실패 중에도 복구 연결을 열고 팀만 다시 조회해 편집과 복귀 경로를 유지한다", async () => {
  const previous=useWorkbenchStore.getState();
  const client=stubDetect(installMockClient());
  const mission=fakeMission();
  const task=fakeTask(mission.id,"failed");
  const target={...compatibleBinding(),label:"Target",revision:"2"};
  seedStore({missions:[mission],tasks:[task]});
  const bindings=vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[target]});
  let fail!: (error: Error) => void;
  const teams=vi.spyOn(client,"templateList")
    .mockReturnValueOnce(new Promise((_,reject)=>{fail=reject;}))
    .mockResolvedValue({templates:[]});
  useWorkbenchStore.getState().openSettings("missions",target.id,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    expect(form.open).toBe(true);
    expect(fieldIn(form,"missions.settings.savedModels").value).toBe(target.id);
    const back=()=>form.querySelector("[data-testid=binding-return-task]");
    expect(back()?.textContent).toContain(task.title);
    await act(async()=>fail(new Error("offline")));
    const error=ui.container.querySelector("[data-testid=settings-team-load-error]")!;
    expect(error.textContent).toContain(t("missions.create.teamLoadError"));
    expect(ui.container.textContent).not.toContain(t("missions.settings.teamsEmpty"));
    const label=fieldIn(form,"missions.settings.label");
    setValue(label,"Edited target");
    bindings.mockClear();
    click(buttonIn(error,"missions.error.action.retry"));
    await flushAsync();
    expect(teams).toHaveBeenCalledTimes(2);
    expect(bindings).not.toHaveBeenCalled();
    expect(ui.container.querySelector("[data-testid=settings-team-load-error]")).toBeNull();
    expect(label.value).toBe("Edited target");
    expect(back()).toBeNull();
    setValue(label,target.label);
    expect(back()?.textContent).toContain(task.title);
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["누락","이전 버전","최신 버전"])("연결 목록이 저장보다 늦게 도착하면 같은 ID의 최신 설정을 한 번만 표시한다 · %s", async response => {
  const client=stubDetect(installMockClient());
  let finish!: (value: Awaited<ReturnType<typeof client.bindingList>>) => void;
  vi.spyOn(client,"bindingList").mockReturnValue(new Promise(resolve=>{finish=resolve;}));
  const save=vi.spyOn(client,"bindingSave");
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    form.open=true;
    const label=fieldIn(form,"missions.settings.label");
    setValue(label,"First");
    setValue(fieldIn(form,"missions.settings.program"),"/fixture/codex");
    setValue(manualModelIn(form)!,"example-model");
    click(buttonIn(form,"missions.settings.saveModel"));
    await flushAsync();
    const models=fieldIn(form,"missions.settings.savedModels") as HTMLSelectElement;
    const id=models.value;
    expect(id).not.toBe("");
    setValue(label,"Second");
    click(buttonIn(form,"missions.settings.saveModel"));
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(2);
    const first=save.mock.calls[0][0].binding;
    const other={...compatibleBinding(),label:"Other",revision:"1"};
    const listed=response==="누락" ? [] : [{...first,revision:response==="이전 버전"?"1":"3",label:"Listed"}];
    await act(async()=>finish({bindings:[other,...listed]}));
    await flushAsync();
    expect(models.value).toBe(id);
    const matches=[...models.options].filter(option=>option.value===id);
    expect(matches).toHaveLength(1);
    expect(matches[0].textContent).toContain(response==="최신 버전"?"Listed":"Second");
    expect(label.value).toBe("Second");
    setValue(models,other.id);
    expect(label.value).toBe("Other");
    setValue(models,id);
    expect(label.value).toBe(response==="최신 버전"?"Listed":"Second");
    expect(save).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); }
});

it("복구 대상 목록이 늦게 도착해도 그동안 편집한 연결과 초점을 유지한다", async () => {
  const previous=useWorkbenchStore.getState();
  const client=stubDetect(installMockClient());
  const target={...newBinding(),label:"Disabled",enabled:false,revision:"2"};
  let finish!: (value: Awaited<ReturnType<typeof client.bindingList>>) => void;
  vi.spyOn(client,"bindingList").mockReturnValue(new Promise(resolve=>{finish=resolve;}));
  useWorkbenchStore.getState().openSettings("missions",target.id);
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    form.open=true;
    const label=fieldIn(form,"missions.settings.label");
    label.focus();
    setValue(label,"New draft");
    await act(async()=>finish({bindings:[target]}));
    await flushAsync();
    expect(label.value).toBe("New draft");
    expect(document.activeElement).toBe(label);
    expect(fieldIn(form,"missions.settings.savedModels").value).toBe("");
    expect(useWorkbenchStore.getState().settingsBindingId).toBeNull();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["유지","조회 중 변경","저장 후 변경","연결 버전 변경","읽기 전용 예비 연결","읽기 전용 · 새 시도","읽기 전용 · 작업 완료","읽기 전용 · 미션 종료"])("연결을 복구하면 같은 실패 시도에 배정 가능한 경우에만 재시도 선택기를 연다 (%s)", async mode=>{
  const previous=useWorkbenchStore.getState();
  const previousSync=useMissionStore.getState().syncMission;
  const client=stubDetect(installMockClient());
  const disabled={...compatibleBinding(),label:"Recovered",program:"/fixture/cli",model_id:"restored-model",enabled:false,revision:"3"};
  const readOnly=mode.startsWith("읽기 전용");
  if (readOnly) disabled.capabilities.scoped_write={supported:false,reason_code:"read_only"};
  const saved={...disabled,enabled:true,revision:"4"};
  const other={...compatibleBinding(),model_id:"other-model"};
  const mission=fakeMission();
  mission.policy.allowed_binding_ids=[other.id,disabled.id];
  if (readOnly) mission.role_bindings=[{role:"lead",primary_binding_id:other.id,fallback_binding_ids:[disabled.id]}];
  const task=fakeTask(mission.id,"failed",{binding_id:readOnly ? other.id : disabled.id});
  seedStore({missions:[mission],tasks:[task]});
  const list=vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[other,disabled]});
  vi.spyOn(client,"bindingSave").mockResolvedValue({binding:saved});
  const control=vi.spyOn(client,"missionTaskControl");
  const policy=vi.spyOn(client,"missionPolicyUpdate");
  useWorkbenchStore.getState().openSettings("missions",disabled.id,{missionId:mission.id,taskId:task.id});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    const changed=mode==="조회 중 변경" || mode==="저장 후 변경";
    const revised=mode==="연결 버전 변경";
    const current=changed ? {...task,attempt_count:task.attempt_count+1} : task;
    if (mode==="조회 중 변경") act(()=>seedStore({tasks:[current]}));
    await flushAsync();
    const form=ui.container.querySelector("[data-testid=mission-model-advanced]")!;
    click(form.querySelector("[data-testid=mission-enable-binding]"));
    expect(form.querySelector("[data-testid=binding-return-task]")).toBeNull();
    click(buttonIn(form,"missions.settings.saveModel"));
    await flushAsync();
    const extra={...compatibleBinding(),model_id:"requires-approval"};
    list.mockResolvedValue({bindings:[other,revised ? {...saved,revision:"5",model_id:"changed-model"} : saved,extra]});
    if (mode==="저장 후 변경") act(()=>seedStore({tasks:[current]}));
    useMissionStore.setState({syncMission:vi.fn(async()=>undefined)});
    if (readOnly) {
      const needed=t("missions.settings.taskConnectionNeeded",{task:task.title});
      expect(form.textContent).toContain(needed);
      if (mode==="읽기 전용 · 새 시도") act(()=>seedStore({tasks:[{...task,attempt_count:task.attempt_count+1}]}));
      if (mode==="읽기 전용 · 작업 완료") act(()=>seedStore({tasks:[{...task,state:"succeeded"}]}));
      if (mode==="읽기 전용 · 미션 종료") act(()=>seedStore({missions:[{...mission,state:"cancelled"}]}));
      const stale=mode!=="읽기 전용 예비 연결";
      expect(form.textContent?.includes(needed)).toBe(!stale);
      expect(form.textContent?.includes(t("missions.settings.retryStale"))).toBe(stale);
      expect(form.querySelector("[data-testid=binding-return-task]")).toBeNull();
      const back=ui.container.querySelector("[data-testid=retry-back-to-task]")!;
      expect(back.textContent).toContain(t("missions.settings.retryBack"));
      click(back);
      const detail=useMissionUiStore.getState().getUi(mission.id);
      expect(detail).toMatchObject({selectedTaskId:task.id,rightPane:"detail",sheetOpen:true});
      expect(detail.retryBindingHint).toBeUndefined();
      expect(control).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
      return;
    }
    expect(ui.container.querySelector("[data-testid=retry-back-to-task]")).toBeNull();
    const back=form.querySelector("[data-testid=binding-return-task]")!;
    // 상태가 바뀐 시도는 복귀 단추에 `상태가 바뀌었습니다` 안내를 연결하고, 그대로면 추천 모델 안내를 연결한다.
    const hint=document.getElementById(back.getAttribute("aria-describedby")!)!;
    expect(hint.textContent?.includes(t("missions.settings.retryStale"))).toBe(changed);
    click(back);
    ui.rerender(<RunDetail mission={mission} task={current} detailTab="changes" onDetailTabChange={vi.fn()}/>);
    await flushAsync();
    const options=ui.container.querySelectorAll("[data-testid=reassign-picker] [data-model-option]");
    expect(options).toHaveLength(changed || revised ? 0 : 1);
    if (!changed) {
      const picker=ui.container.querySelector("[data-testid=reassign-picker]")!;
      if (revised) expect(picker.textContent).toContain(t("missions.detail.reviewBindingUnavailable"));
      else expect(options[0].getAttribute("data-model-option")).toBe(saved.id);
      click(buttonIn(picker,"missions.detail.showAllBindings"));
      expect(document.activeElement).toBe(picker);
      expect(picker.querySelector(`[data-model-option="${other.id}"]`)).not.toBeNull();
      expect(picker.querySelector(`[data-model-option="${extra.id}"]`)?.textContent).toContain(t("missions.detail.allowNeeded"));
      expect(picker.querySelectorAll("[data-from-settings]")).toHaveLength(revised ? 0 : 1);
      expect(picker.textContent).not.toContain(t("missions.detail.reviewBindingUnavailable"));
      expect(picker.textContent).not.toContain(t("missions.detail.retryOnPick"));
      click(picker.querySelector(`[data-model-option="${extra.id}"]`));
      expect(picker.querySelector("[data-testid=retry-comparison]")?.textContent).toContain(extra.model_id);
      expect(picker.querySelector("[data-model-option]")?.textContent).toBe(t("missions.detail.allowBinding"));
      click(buttonIn(picker,"missions.detail.showAllBindings"));
      click(picker.querySelector(`[data-model-option="${other.id}"]`));
      expect(picker.querySelector("[data-testid=retry-comparison]")?.textContent).toContain(other.model_id);
      expect(picker.querySelector("[data-model-option]")?.textContent).toBe(t("missions.detail.retryWithSelected"));
      await flushAsync();
    }
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({syncMission:previousSync});
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each(["ko","en"] as const)("%s 비활성 연결을 선택한 뒤 체크하고 저장해야 같은 연결이 활성화된다", async language => {
  useI18nStore.setState({language});
  const client=stubDetect(installMockClient());
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Existing",program:"/fixture/cli",model_id:"model",enabled:false}})).binding;
  const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const form=handle.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    const summary=form.querySelector("summary")!;
    expect(summary.textContent).toContain(t("missions.settings.disabledCount",{count:1}));
    form.open=true;
    const models=fieldIn(form,"missions.settings.savedModels") as HTMLSelectElement;
    const option=()=>[...models.options].find(item=>item.value===saved.id)!;
    expect(option().textContent).toBe(t("missions.settings.disabledModel",{model:"Existing · model"}));
    setValue(models,saved.id);
    await flushAsync();
    const toggle=form.querySelector<HTMLInputElement>("[data-testid=mission-enable-binding]")!;
    expect(toggle.checked).toBe(false);
    click(toggle);
    expect(toggle.checked).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(buttonIn(form,"missions.settings.probeNow").disabled).toBe(true);
    click(buttonIn(form,"missions.settings.saveModel"));
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatchObject({expected_revision:saved.revision,
      binding:{id:saved.id,enabled:true,program:saved.program,model_id:saved.model_id}});
    expect(form.querySelector("[data-testid=mission-enable-binding]")).toBeNull();
    expect(option().textContent).toBe("Existing · model");
    expect(summary.textContent).not.toContain(t("missions.settings.disabledCount",{count:1}));
  } finally {handle.unmount();}
});

it.each([
  {cost:null,expected:"2500000"},
  {cost:"1.25",expected:"1250000"},
])("모델 저장 충돌 뒤 초안과 최신 비활성 상태·리소스 정책을 유지한다 (비용 입력 $cost)", async ({cost,expected}) => {
  const client=stubDetect(installMockClient());
  const saved=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding(),label:"Original",program:"/fixture/cli",model_id:"model",enabled:true}})).binding;
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),saved.id);
    await flushAsync();
    setValue(fieldIn(handle.container,"missions.settings.label"),"Draft label");
    if (cost!==null) setValue(fieldIn(handle.container,"missions.settings.estimatedCost"),cost);
    const policy={...saved.resource_policy,cpu_slots:2,reservation_bytes:"4294967296"};
    const external=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:saved.revision,
      binding:{...saved,label:"External",enabled:false,resource_policy:policy,estimated_run_cost_usd_micros:"2500000"}})).binding;
    const save=vi.spyOn(client,"bindingSave").mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT","stale"));
    click(buttonIn(handle.container,"missions.settings.saveModel"));await flushAsync();
    expect(save.mock.calls[0][0].expected_revision).toBe(saved.revision);
    expect(fieldIn(handle.container,"missions.settings.label")).toHaveProperty("value","Draft label");

    click(buttonIn(handle.container,"missions.settings.saveModel"));await flushAsync();
    expect(save.mock.calls[1][0]).toMatchObject({expected_revision:external.revision,
      binding:{label:"Draft label",enabled:false,resource_policy:policy,estimated_run_cost_usd_micros:expected}});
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

it("저장된 모델에서 짧은 이름이 겹치면 CLI와 필요한 경우에만 연결 ID를 표시한다", async () => {
  const client = stubDetect(installMockClient());
  const bindings = (["codex", "codex", "claude"] as const).map(runtime =>
    ({ ...newBinding(runtime), label: "Shared", model_id: "alpha", effort: "high" }));
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const models = fieldIn(ui.container, "missions.settings.savedModels") as HTMLSelectElement;
    const names = bindings.map(binding => [...models.options].find(option => option.value === binding.id)?.textContent);
    expect(names[0]).toBe("Codex · Shared · alpha · Effort high · " + bindings[0].id.slice(-6));
    expect(names[1]).toBe("Codex · Shared · alpha · Effort high · " + bindings[1].id.slice(-6));
    expect(names[2]).toBe("Claude Code · Shared · alpha · Effort high");
  } finally { ui.unmount(); client.dispose(); }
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
  expect(card.textContent).toContain(`${t("missions.role.testAuthor")} · Writer model · writer-id`);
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
  expect(card.textContent).toContain(`${t("missions.role.integrator")} · Conflict model · integrator-id`);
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
    expect([...runtime.options].map(option => option.value)).toEqual(["codex", "claude", "opencode", "gemini", "kimi"]);
    for (const kind of ["codex", "claude", "opencode", "gemini", "kimi"]) {
      setValue(runtime, kind);
      const auth = fieldIn(form, "missions.settings.auth") as HTMLSelectElement;
      expect([...auth.options].filter(option => !option.disabled).map(option => option.value), kind)
        .toEqual(kind === "gemini" || kind === "kimi" ? ["subscription"] : ["subscription", "api_key"]);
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
    // 제공자를 바꾸면 모델과 인증 참조를 비우므로 제공자를 먼저 고른다.
    setValue(field("제공자 ID"),"zai-coding-plan");
    setValue(field("모델 ID"),"glm-5.3");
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
  // 새 연결 양식의 제공자 선택은 Codex에서 openai뿐이다. 지원하지 않는 제공자는 예전에 저장된 연결로만 남는다.
  const legacyId="22222222-2222-4222-8222-222222222222";
  const legacy=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",binding:{...newBinding("codex"),label:"Legacy",
    program:"/fixture/codex",model_id:"exact-model-id",provider_id:"anthropic",auth_route:"api_key",credential_ref:`keyring:${legacyId}`,endpoint_ref:legacyId}})).binding;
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
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),legacy.id);
    click(buttonIn(handle.container, "missions.settings.saveModel"));
    await flushAsync();
    expect(save).not.toHaveBeenCalled();
    expect(handle.container.textContent).toContain(t("missions.settings.providerRequired", { providers: "openai" }));
    setValue(fieldIn(handle.container,"missions.settings.savedModels"),"");
    setValue(field("표시 이름"),"Codex API");
    setValue(field("CLI 실행 파일의 전체 경로"),"/fixture/codex");
    setValue(field("모델 ID"),"exact-model-id");
    setValue(field("인증 방식"),"api_key");
    expect(handle.container.textContent).toContain("--preset codex-api");
    expect(field("제공자 ID").value).toBe("openai");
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

it.each(["codex", "claude"] as const)("%s 직접 입력은 종류를 고르면 감지한 실행 경로를 채우고 모델은 비워 둔다", async runtime => {
  const cli = { ...detectedRuntime(runtime, []), program: `/opt/AI Tools/bin/${runtime}` };
  const client = stubDetect(installMockClient(), [cli]);
  const save = vi.spyOn(client, "bindingSave");
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const form = ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    form.open = true;
    const kind = fieldIn(form, "missions.settings.runtime");
    // 새 연결은 Codex로 시작하므로 다른 종류를 거쳐야 그 종류를 고르는 일이 생긴다.
    setValue(kind, runtime === "codex" ? "claude" : "codex");
    expect(fieldIn(form, "missions.settings.program").value).toBe("");
    setValue(kind, runtime);
    const program = fieldIn(form, "missions.settings.program");
    expect(program.tagName).toBe("SELECT");
    expect(program.value).toBe(cli.program);
    setValue(program, "manual");
    setValue(fieldIn(form, "missions.settings.customProgram"), "/custom/cli");
    setValue(program, cli.program);
    expect(program.value).toBe(cli.program);
    expect(manualModelIn(form)?.value).toBe("");
    setValue(fieldIn(form, "missions.settings.label"), "Custom");
    setValue(fieldIn(form, "missions.settings.model"), "fixture-model");
    click(buttonIn(form, "missions.settings.saveModel"));
    await flushAsync();
    expect(save.mock.calls[0][0].binding).toMatchObject({ runtime, program: cli.program, model_id: "fixture-model" });
  } finally { ui.unmount(); client.dispose(); }
});

it("직접 쓴 실행 경로는 그 뒤에 도착한 탐지 결과로 바뀌지 않는다", async () => {
  let detect!: (result: RuntimeDetectResult) => void;
  const client = installMockClient({ resourceIntervalMs: 0 });
  client.runtimeDetect = vi.fn(() => new Promise<RuntimeDetectResult>(resolve => { detect = resolve; }));
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const form = ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    form.open = true;
    setValue(fieldIn(form, "missions.settings.runtime"), "claude");
    const program = fieldIn(form, "missions.settings.program");
    expect(program.value).toBe("");
    setValue(program, "/custom/claude");
    detect({ runtimes: [detectedRuntime("claude", [])] });
    await flushAsync();
    expect(fieldIn(form, "missions.settings.customProgram").value).toBe("/custom/claude");
    expect(fieldIn(form, "missions.settings.program").value).toBe("manual");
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
    expect(teams.textContent).toContain(`${t("missions.role.integrator")} · Codex · gpt-5.6-luna`);
    const lead=teams.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.role.lead")}"]`)!;
    expect([...lead.options].map(option=>option.textContent)).toContain("Codex · gpt-5.6-luna");
    const saved=handle.container.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.savedModels")}"]`)!;
    expect([...saved.options].map(option=>option.textContent)).toContain("Codex · gpt-5.6-luna");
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
    const option=[...saved.options].find(candidate=>candidate.textContent==="Codex · other-model");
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
      [t("missions.settings.savedConnections"),["Claude Code · opus"]],
      ["Codex",["gpt-5.6-luna","gpt-6-astra"]],
      ["Claude Code",["claude-opus-5","opus"]],
      ["Claude Code · Z.ai Coding Plan",["glm-5.3[1m]","glm-5.3-flash[1m]","glm-5.4[1m]","glm-5.3"]],
      ["OpenCode",[t("missions.settings.opencodeNeedsConnection")]],
    ]);
    expect(card.querySelector("[data-testid=team-experimental]")).toBeNull();
  } finally { handle.unmount(); }
});

it.each(["rpc","timed_out"] as const)("공급자와 모델 변경 후 연결 확인이 실패해도 팀 저장 재시도에서 기존 연결을 재사용한다 · %s", async failure => {
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("claude",[{id:"opus",efforts:[]}]),version:"2.1.271",grade:"verified",
      alt_models:[{provider_id:"zai-coding-plan",models:[{id:"glm-5.3",efforts:[]}]}]},
  ]);
  const save=vi.spyOn(client,"bindingSave");
  const check=client.bindingProbe.bind(client);
  const probe=vi.spyOn(client,"bindingProbe").mockImplementationOnce(async params=>{
    if (failure==="rpc") throw new Error("Probe unavailable");
    return {...await check(params),installation:"timed_out" as const};
  });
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

    expect(handle.container.querySelector("[data-testid=mission-settings-error]")?.textContent)
      .toContain(failure==="rpc" ? "Probe unavailable" : t("missions.settings.probeStatus.timed_out"));
    expect(card.querySelector("[data-testid=team-experimental-consent]")).toBeNull();
    expect(card.textContent).toContain(t("missions.teamPicker.reusingExperimental"));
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

it("팀 설정에서 지원이 끝난 강도만 기본값으로 바꾸고 다른 역할과 원본 연결을 보존한다",async()=>{
  const model="custom-codex";
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("codex",[{id:model,efforts:["low","medium"]}]),grade:"verified",verified_roles:[...teamRoles]},
  ]);
  const {binding}=await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...compatibleBinding(),program:"/fixture/codex",model_id:model,effort:"high"}});
  const save=vi.spyOn(client,"bindingSave");
  const template=vi.spyOn(client,"templateSave");
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync(10);
    const card=ui.container.querySelector("[data-setting-id=missionTeams]")!;
    const effort=(role:string)=>card.querySelector<HTMLSelectElement>(`[data-team-effort="${role}"]`)!;
    setValue(fieldIn(card,"missions.settings.allRoles"),binding.id);
    setValue(fieldIn(card,"missions.settings.teamName"),"Docs");
    setValue(effort("lead"),"low");
    setValue(effort("reviewer"),"medium");
    const repair=card.querySelector<HTMLButtonElement>(".mission-effort-repair")!;
    expect(repair.textContent).toBe(t("missions.teamPicker.resetUnavailable",{count:2}));
    expect(buttonIn(card,"missions.settings.saveTeam").disabled).toBe(true);
    const hint=document.getElementById(repair.getAttribute("aria-describedby")!)!;
    for (const role of ["builder","integrator"]) {
      expect(effort(role).getAttribute("aria-describedby")).toBe(hint.id);
      expect(effort(role).value).toBe("high");
      expect(hint.textContent).toContain(t("missions.role."+role));
    }
    expect(effort("lead").hasAttribute("aria-invalid")).toBe(false);
    click(repair);
    expect(teamRoles.map(role=>effort(role).value)).toEqual(["low","","medium",""]);
    expect(card.querySelector(".mission-effort-repair")).toBeNull();
    expect(fieldIn(card,"missions.settings.teamName").value).toBe("Docs");
    expect(save).not.toHaveBeenCalled();
    expect(template).not.toHaveBeenCalled();
    click(buttonIn(card,"missions.settings.saveTeam"));
    await flushAsync(12);
    expect(save).toHaveBeenCalledTimes(3);
    const {bindings}=await client.bindingList();
    expect(bindings.find(item=>item.id===binding.id)?.effort).toBe("high");
    expect(template.mock.calls[0][0].template.role_bindings.map(entry=>
      bindings.find(item=>item.id===entry.primary_binding_id)?.effort)).toEqual(["low",null,"medium",null]);
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["saved","detected"] as const)("팀에서 같은 모델에 두 강도를 지정하고 각 조합을 한 번만 준비한다 · %s", async mode => {
  const model="example";
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("codex",[{id:model,efforts:["low","high"]}]),grade:"verified",verified_roles:[...teamRoles]},
  ]);
  const saved=mode==="saved" ? (await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...compatibleBinding(),model_id:model,program:"/fixture/codex",effort:"low"}})).binding : null;
  const save=vi.spyOn(client,"bindingSave");
  const probe=vi.spyOn(client,"bindingProbe");
  const template=vi.spyOn(client,"templateSave");
  const ui=renderUi(<MissionSettings client={client}/>);
  const card=()=>ui.container.querySelector("[data-setting-id=missionTeams]")!;
  const effort=(role:string)=>card().querySelector<HTMLSelectElement>(`[data-team-effort="${role}"]`)!;
  try {
    await flushAsync();
    const all=fieldIn(card(),"missions.settings.allRoles") as HTMLSelectElement;
    setValue(all,saved?.id ?? [...all.options].find(item=>item.textContent===model)!.value);
    if (!saved) setValue(effort("all"),"low");
    setValue(effort("builder"),"high");
    expect(effort("all").selectedOptions[0].textContent).toBe(t("missions.teamPicker.mixedEffort"));
    expect(effort("lead").value).toBe("low");
    setValue(effort("all"),"low");
    expect(effort("builder").value).toBe("low");
    setValue(effort("builder"),"high");
    setValue(effort("reviewer"),"high");
    setValue(fieldIn(card(),"missions.settings.teamName"),"Effort team");
    ui.rerender(<div/>);
    ui.rerender(<MissionSettings client={client}/>);
    await flushAsync(8);
    expect(teamRoles.map(role=>effort(role).value)).toEqual(["low","high","high","low"]);
    expect(save).not.toHaveBeenCalled();
    click(buttonIn(card(),"missions.settings.saveTeam"));
    await flushAsync(10);
    expect(save).toHaveBeenCalledTimes(saved ? 1 : 2);
    expect(probe).toHaveBeenCalledTimes(saved ? 1 : 2);
    const {bindings}=await client.bindingList();
    const low=bindings.find(item=>item.effort==="low")!;
    const high=bindings.find(item=>item.effort==="high")!;
    if (saved) expect(low.id).toBe(saved.id);
    expect(high.id).not.toBe(low.id);
    expect(template.mock.calls[0][0].template.role_bindings.map(item=>item.primary_binding_id))
      .toEqual([low.id,high.id,high.id,low.id]);
  } finally { ui.unmount(); client.dispose(); }
});

it("팀 설정에서 저장 직전에 바뀐 검토자 연결로 바로 이동하고 나머지 역할을 보존한다", async()=>{
  const client=stubDetect(installMockClient());
  const first={...compatibleBinding(),label:"Primary",model_id:"first",revision:"1"};
  const second={...compatibleBinding(),label:"Review",model_id:"second",revision:"1"};
  const list=vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[first,second]});
  const template=vi.spyOn(client,"templateSave");
  const probe=vi.spyOn(client,"bindingProbe");
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=ui.container.querySelector("[data-setting-id=missionTeams]")!;
    setValue(fieldIn(card,"missions.settings.allRoles"),first.id);
    const reviewer=fieldIn(card,"missions.role.reviewer");
    setValue(reviewer,second.id);
    setValue(fieldIn(card,"missions.settings.teamName"),"Release");
    list.mockResolvedValue({bindings:[first,{...second,revision:"2",model_id:"changed"}]});
    click(buttonIn(card,"missions.settings.saveTeam"));
    await flushAsync();
    expect(template).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    const action=ui.container.querySelector("[data-testid=review-team-role]")!;
    expect(action.textContent).toContain(t("missions.role.reviewer"));
    click(action);
    expect(reviewer.closest("details")?.open).toBe(true);
    expect(document.activeElement).toBe(reviewer);
    expect(reviewer.getAttribute("aria-describedby")).toBe(ui.container.querySelector("[data-testid=mission-settings-error]")?.id);
    expect(fieldIn(card,"missions.settings.teamName").value).toBe("Release");
    expect(fieldIn(card,"missions.role.builder").value).toBe(first.id);
    setValue(reviewer,first.id);
    expect(ui.container.querySelector("[data-testid=review-team-role]")).toBeNull();
    click(buttonIn(card,"missions.settings.saveTeam"));
    await flushAsync();
    expect(template).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["detected-first","saved-first","edited"] as const)("팀 설정에서 저장 모델과 감지 모델이 같은 강도로 합쳐지면 한 번만 확인한다 · %s", async mode=>{
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("codex",[{id:"example",efforts:["low","high"]}]),grade:"verified",verified_roles:[...teamRoles]},
  ]);
  const {binding:original}=await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...compatibleBinding(),label:"Work",model_id:"example",program:"/fixture/codex",effort:"low"}});
  const save=vi.spyOn(client,"bindingSave");
  const probe=vi.spyOn(client,"bindingProbe");
  const template=vi.spyOn(client,"templateSave");
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=ui.container.querySelector("[data-setting-id=missionTeams]")!;
    const all=fieldIn(card,"missions.settings.allRoles") as HTMLSelectElement;
    const detected=[...all.options].find(item=>item.textContent==="example")!.value;
    const detectedFirst=mode==="detected-first";
    setValue(all,detectedFirst ? original.id : detected);
    setValue(fieldIn(card,"missions.role.lead"),detectedFirst ? detected : original.id);
    for (const role of teamRoles) setValue(card.querySelector<HTMLSelectElement>(`[data-team-effort="${role}"]`)!,"high");
    setValue(fieldIn(card,"missions.settings.teamName"),"Shared");
    if (mode==="edited") {
      const list=client.bindingList.bind(client);
      vi.spyOn(client,"bindingList").mockImplementation(async()=>{
        const {bindings}=await list();
        return {bindings:bindings.map(item=>item.id===original.id ? item :
          {...item,revision:"55",model_id:"changed-elsewhere"})};
      });
    }
    click(buttonIn(card,"missions.settings.saveTeam"));
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(1);
    const high=save.mock.calls[0][0].binding;
    expect(high.id).not.toBe(original.id);
    expect(high.effort).toBe("high");
    if (mode==="edited") {
      expect(template).not.toHaveBeenCalled();
      expect(fieldIn(card,"missions.settings.teamName").value).toBe("Shared");
      expect(ui.container.querySelector("[data-testid=mission-settings-error]")?.textContent)
        .toContain(t("missions.teamPicker.changed",{roles:teamRoles.map(role=>t("missions.role."+role)).join(", ")}));
    } else {
      expect(template).toHaveBeenCalledTimes(1);
      expect(template.mock.calls[0][0].template.role_bindings.map(item=>item.primary_binding_id))
        .toEqual(teamRoles.map(()=>high.id));
    }
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["effort","cost","resources","consent"] as const)("연결 확인에서 선택한 설정과 다른 %s 값이 반환되면 팀을 저장하지 않는다", async field=>{
  const client=stubDetect(installMockClient(),[
    {...detectedRuntime("codex",[{id:"example",efforts:["high"]}]),grade:"verified",verified_roles:[...teamRoles]},
  ]);
  const probe=client.bindingProbe.bind(client);
  vi.spyOn(client,"bindingProbe").mockImplementation(async params=>{
    const result=await probe(params);
    return {...result,binding:{...result.binding,
      ...(field==="effort" && {effort:"low"}),
      ...(field==="cost" && {estimated_run_cost_usd_micros:"500"}),
      ...(field==="resources" && {resource_policy:{...result.binding.resource_policy,cpu_slots:37}}),
      ...(field==="consent" && {experimental_version:"unreviewed"}),
    }};
  });
  const save=vi.spyOn(client,"templateSave");
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const card=ui.container.querySelector("[data-setting-id=missionTeams]")!;
    const all=fieldIn(card,"missions.settings.allRoles") as HTMLSelectElement;
    setValue(all,[...all.options].find(item=>item.textContent==="example")!.value);
    setValue(card.querySelector<HTMLSelectElement>("[data-team-effort=all]")!,"high");
    setValue(fieldIn(card,"missions.settings.teamName"),"High");
    click(buttonIn(card,"missions.settings.saveTeam"));
    await flushAsync(8);
    expect(save).not.toHaveBeenCalled();
    expect(ui.container.textContent).toContain(t("missions.teamPicker.probeChanged"));
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["detected","saved","removed"] as const)("같은 강도의 기존 동의만 재사용하고 연결이 사라지면 저장 전에 멈춘다 · %s", async mode=>{
  const client=stubDetect(installMockClient(),[
    detectedRuntime("codex",[{id:"example",efforts:["low","high"]}]),
  ]);
  const store=async (effort:string)=>(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
    binding:{...newBinding("codex"),label:"Codex · example",program:"/fixture/codex",
      model_id:"example",experimental_version:"0.9.0",effort}})).binding;
  const low=await store("low");
  const high=await store("high");
  const save=vi.spyOn(client,"bindingSave");
  const template=vi.spyOn(client,"templateSave");
  const probe=vi.spyOn(client,"bindingProbe");
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync(8);
    const card=ui.container.querySelector("[data-setting-id=missionTeams]")!;
    const all=fieldIn(card,"missions.settings.allRoles") as HTMLSelectElement;
    setValue(all,mode==="saved" ? low.id : [...all.options].find(option=>option.textContent==="example")!.value);
    const effort=card.querySelector<HTMLSelectElement>("[data-team-effort=all]")!;
    setValue(effort,"");
    expect(card.querySelector("[data-testid=team-experimental-consent]")).not.toBeNull();
    setValue(effort,"high");
    expect(card.querySelector("[data-testid=team-experimental-consent]")).toBeNull();
    expect(card.textContent).toContain(t("missions.teamPicker.reusingExperimental"));
    setValue(fieldIn(card,"missions.settings.teamName"),"Reuse");
    if (mode==="removed") vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[low]});
    click(buttonIn(card,"missions.settings.saveTeam"));
    await flushAsync(8);
    expect(save).not.toHaveBeenCalled();
    if (mode==="removed") {
      expect(probe).not.toHaveBeenCalled();
      expect(template).not.toHaveBeenCalled();
      expect(card.querySelector("[data-testid=team-experimental-consent]")).not.toBeNull();
      expect(ui.container.textContent).toContain(t("missions.detail.bindingChanged"));
    } else {
      expect(probe).toHaveBeenCalledWith({binding_id:high.id});
      expect(template.mock.calls[0][0].template.role_bindings.map(item=>item.primary_binding_id))
        .toEqual(teamRoles.map(()=>high.id));
    }
  } finally { ui.unmount(); client.dispose(); }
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
    setValue(all,astra);
    setValue(card.querySelector<HTMLSelectElement>('select[aria-label^="Codex · gpt-6-astra"]')!,"low");
    const consent=card.querySelector<HTMLInputElement>("[data-testid=team-experimental-consent]")!;
    if (!consent.checked) click(consent);
    setValue(card.querySelector("input")!,"Low effort team");
    click(buttonIn(card,"missions.settings.saveTeam"));await flushAsync();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].binding.id).not.toBe(savedId);
    expect(save.mock.calls[1][0].binding.effort).toBe("low");
    expect((await client.bindingList()).bindings.find(binding=>binding.id===savedId)?.effort).toBe("high");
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

it.each(["자동", "수동"])("OpenCode의 오래된 %s 확인 응답이 최신 모델 목록과 저장 버전을 덮어쓰지 않는다", async older => {
  const client=stubDetect(installMockClient(),[detectedRuntime("opencode",[])]);
  const source={...newBinding("opencode"),label:"Saved",program:"/fixture/opencode",revision:"1",
    provider_id:"provider",model_id:"base",enabled:true,
    credential_ref:"keyring:11111111-1111-4111-8111-111111111111",endpoint_ref:"11111111-1111-4111-8111-111111111111"};
  vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[source]});
  type Result=Awaited<ReturnType<typeof client.bindingProbe>>;
  const replies: Array<(value:Result)=>void>=[];
  const probe=vi.spyOn(client,"bindingProbe").mockImplementation(()=>new Promise<Result>(resolve=>replies.push(resolve)));
  const save=vi.spyOn(client,"bindingSave").mockResolvedValue({binding:{...source,revision:"4"}});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    expect(probe).toHaveBeenCalledTimes(1);
    const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    form.open=true;
    setValue(fieldIn(form,"missions.settings.savedModels"),source.id);
    const check=buttonIn(form,"missions.settings.probeNow");
    click(check);
    expect(probe).toHaveBeenCalledTimes(2);
    const stale=older==="자동"?0:1;
    await act(async()=>{
      replies[1-stale]({binding:{...source,revision:"3"},models:[{id:"latest",efforts:[]}],installation:"verified"});
      replies[stale]({binding:{...source,revision:"2"},models:[{id:"stale",efforts:[]}],installation:"timed_out"});
    });
    await flushAsync();
    expect(modelChoicesIn(form)).toEqual(["base","latest"]);
    expect(ui.container.textContent).not.toContain(t("missions.settings.probeStatus.timed_out"));
    expect(check.disabled).toBe(false);
    setValue(fieldIn(form,"missions.settings.label"),"Edited");
    click(buttonIn(form,"missions.settings.saveModel"));
    await flushAsync();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({expected_revision:"3"}));
  } finally {ui.unmount();}
});

it.each(["provider","program","auth","credentialRef","endpointRef","label"] as const)(
  "OpenCode 연결의 %s 수정 시 조회 대상이 바뀐 경우에만 저장 후 모델 목록을 갱신한다", async field => {
    const client=stubDetect(installMockClient(),[detectedRuntime("opencode",[])]);
    const id="11111111-1111-4111-8111-111111111111";
    const source=(await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",
      binding:{...newBinding("opencode"),label:"Saved",program:"/fixture/opencode",provider_id:"provider",
        model_id:"base",credential_ref:"keyring:"+id,endpoint_ref:id,enabled:true}})).binding;
    const original=client.bindingProbe.bind(client);
    let calls=0;
    const probe=vi.spyOn(client,"bindingProbe").mockImplementation(async params=>({
      ...await original(params),models:[{id:++calls===1?"old-choice":"new-choice",efforts:[]}],
    }));
    const ui=renderUi(<MissionSettings client={client}/>);
    try {
      await flushAsync();
      const form=ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
      form.open=true;
      const input=(name:string)=>fieldIn(form,"missions.settings."+name);
      setValue(input("savedModels"),source.id);
      expect(modelChoicesIn(form)).toEqual(["base","old-choice"]);
      const replacement="22222222-2222-4222-8222-222222222222";
      const values={provider:"other",program:"/other/opencode",auth:"subscription",
        credentialRef:"keyring:"+replacement,endpointRef:replacement,label:"Renamed"};
      // 감지된 경로가 있으면 실행 파일은 목록이다. 다른 경로는 직접 입력을 골라야 적을 수 있다.
      if (field==="program") setValue(input(field),"manual");
      setValue(input(field==="program"?"customProgram":field),values[field]);
      if (field==="provider") {
        setValue(input("credentialRef"),"keyring:"+id);
        setValue(input("endpointRef"),id);
        setValue(manualModelIn(form)!,"base");
      }
      expect(modelChoicesIn(form).includes("old-choice")).toBe(field==="label");
      expect(probe).toHaveBeenCalledTimes(1);
      click(buttonIn(form,"missions.settings.saveModel"));
      await flushAsync();
      expect(input("savedModels").value).toBe(source.id);
      expect(probe).toHaveBeenCalledTimes(field==="label"?1:2);
      const expected=field==="label"?"old-choice":"new-choice";
      expect(modelChoicesIn(form)).toEqual(["base",expected]);
      const lead=ui.container.querySelector<HTMLSelectElement>(`[data-setting-id=missionTeams] select[aria-label="${t("missions.role.lead")}"]`)!;
      expect(roleGroups(lead).find(([name])=>name==="OpenCode")?.[1]).toEqual([expected]);
    } finally {ui.unmount();}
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

it("같은 OpenCode 모델을 제공하는 연결 중 선택한 계정의 접속 정보를 팀에 저장한다", async () => {
  const client=stubDetect(installMockClient(),[{...detectedRuntime("opencode",[{id:"glm-5-turbo",efforts:[]}]),
    version:"1.18.30",suggested_provider_id:"zai-coding-plan"}]);
  const accounts=["Account A","Account B"].map(label=>({
    label,credential_ref:`keyring:${crypto.randomUUID()}`,endpoint_ref:crypto.randomUUID(),
  }));
  for (const account of accounts) {
    await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",binding:{
      ...newBinding("opencode"),...account,program:"/fixture/opencode",provider_id:"zai-coding-plan",
      model_id:"glm-5.3",auth_route:"subscription",enabled:true,
    }});
  }
  const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync(2);
    const card=handle.container.querySelector("[data-setting-id=missionTeams]")!;
    const all=card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.allRoles")}"]`)!;
    const choices=[...all.options].filter(option=>option.textContent?.startsWith("glm-5-turbo"));
    expect(choices.map(option=>option.textContent).sort()).toEqual(["glm-5-turbo · Account A","glm-5-turbo · Account B"]);
    for (const account of accounts) {
      expect(all.outerHTML).not.toContain(account.credential_ref);
      expect(all.outerHTML).not.toContain(account.endpoint_ref);
    }
    setValue(all,choices.find(option=>option.textContent==="glm-5-turbo · Account B")!.value);
    click(card.querySelector("[data-testid=team-experimental-consent]")!);
    setValue(card.querySelector("input")!,"Account B team");
    click(buttonIn(card,"missions.settings.saveTeam"));await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].binding).toMatchObject({label:"Account B",model_id:"glm-5-turbo",
      credential_ref:accounts[1].credential_ref,endpoint_ref:accounts[1].endpoint_ref});
    expect(all.selectedOptions[0].textContent).toBe("Account B · glm-5-turbo");
    const savedRoles=card.querySelectorAll(".mission-settings-roles > li");
    expect(savedRoles).toHaveLength(4);
    for (const role of savedRoles) expect(role.textContent).toContain("Account B · glm-5-turbo");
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

it("연결 확인이 모델 이름만 반환해도 감지된 Effort 선택지는 유지한다", async () => {
  const id="gpt-6-astra";
  const client=stubDetect(installMockClient(),[detectedRuntime("codex",[{id,efforts:["low","high"]}])]);
  const saved={...compatibleBinding(),label:"Builder",revision:"1",model_id:id,program:"/fixture/codex"};
  vi.spyOn(client,"bindingList").mockResolvedValue({bindings:[saved]});
  vi.spyOn(client,"bindingProbe").mockResolvedValue({binding:{...saved,revision:"2"},
    models:[{id,efforts:[]}],installation:"verified"});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const form=ui.container.querySelector("[data-testid=mission-model-advanced]")!;
    setValue(fieldIn(form,"missions.settings.savedModels"),saved.id);
    click(buttonIn(form,"missions.settings.probeNow"));
    await flushAsync();
    expect([...effortSelectIn(form)!.options].map(option=>option.value)).toEqual(["","low","high"]);
  } finally { ui.unmount(); client.dispose(); }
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

it("고급 설정에서 제공자를 바꾸면 해당 모델만 표시하고 이전 모델의 강도를 제거한다", async () => {
  const client=stubDetect(installMockClient(),[
    { ...detectedRuntime("claude", [{ id: "opus", efforts: ["high"] }]), configured_model_id: "opus",
      alt_models: [{ provider_id: "zai-coding-plan", models: [{ id: "glm-5.3", efforts: ["low"] }] }] },
  ]);
  const save=vi.spyOn(client,"bindingSave");
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const form=handle.container.querySelector("[data-testid=mission-model-advanced]")!;
    setValue(fieldIn(form,"missions.settings.runtime"),"claude");
    setValue(fieldIn(form,"missions.settings.model"),"opus");
    setValue(effortSelectIn(form)!,"high");
    const provider=fieldIn(form,"missions.settings.provider");
    expect(provider.tagName).toBe("SELECT");
    setValue(provider,"zai-coding-plan");
    expect(modelChoicesIn(form)).toEqual(["glm-5.3"]);
    expect(fieldIn(form,"missions.settings.model").value).toBe("");
    expect(effortSelectIn(form)).toBeNull();
    setValue(fieldIn(form,"missions.settings.model"),"glm-5.3");
    expect([...effortSelectIn(form)!.options].map(option=>option.value)).toEqual(["","low"]);
    expect(effortSelectIn(form)!.value).toBe("");
    expect(save).not.toHaveBeenCalled();
  } finally { handle.unmount(); client.dispose(); }
});

it("uses model-specific Codex efforts when detection has no levels and leaves unknown models alone", async () => {
  const client=stubDetect(installMockClient(),[detectedRuntime("codex",[{id:"gpt-6-astra",efforts:[]}])]);
  const handle=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const modelSelect=fieldIn(handle.container,"missions.settings.model") as HTMLSelectElement;
    setValue(modelSelect,"gpt-6-astra");
    expect(modelChoicesIn(handle.container)).toEqual(["gpt-6-astra"]);
    expect([...effortSelectIn(handle.container)!.options].map(option=>option.value))
      .toEqual(["","low","medium","high","xhigh","max","ultra"]);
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
    setValue(fieldIn(handle.container,"missions.settings.model"),CUSTOM_MODEL_OPTION);
    setValue(manualModelIn(handle.container)!,"new-model");
    expect(effortSelectIn(handle.container)).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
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

it("설정에서 Codex 강도를 선택하고 추천 이름으로 저장한 팀을 새 작업에 바로 쓴다", async () => {
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ page: "settings", settingsGroup: "missions", missionProtocol: 1, modal: null, missionCreate: null });
  const model = "gpt-6.3-astra";
  const client = stubDetect(installMockClient({ resourceIntervalMs: 0 }), [
    { ...detectedRuntime("codex", [{ id: model, efforts: [] }]), grade: "verified", verified_roles: [...teamRoles] },
  ]);
  const create = vi.spyOn(client, "missionCreate");
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const card = ui.container.querySelector("[data-setting-id=missionTeams]")!;
    const all = fieldIn(card, "missions.settings.allRoles") as HTMLSelectElement;
    setValue(all, [...all.options].find(option => option.textContent === model)!.value);
    setValue(card.querySelector<HTMLSelectElement>("[data-team-effort=all]")!, "ultra");
    const name = fieldIn(card, "missions.settings.teamName") as HTMLInputElement;
    expect(name.value).toBe("");
    const suggested = name.placeholder;
    expect(suggested).toContain(model);
    expect(suggested).toContain("ultra");
    click(buttonIn(card, "missions.settings.saveTeam"));
    await flushAsync(10);
    const { templates } = await client.templateList({ repository_id: null });
    expect(templates).toHaveLength(1);
    expect(templates[0].label).toBe(suggested);
    expect((await client.bindingList()).bindings[0].effort).toBe("ultra");
    click(card.querySelector("[data-testid=start-with-saved-team]"));
    expect(useWorkbenchStore.getState().missionCreate?.templateId).toBe(templates[0].id);
    expect(useWorkbenchStore.getState().missionCreate?.selectTemplate).toBe(true);
    expect(create).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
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

it.each([true,false])("시작 안내에서 설치 확인에 실패한 팀을 제외하고 정상 팀으로 작성한다 (대체 팀 %s)", async hasAlternative=>{
  const previous=useWorkbenchStore.getState();
  useWorkbenchStore.setState({page:"settings",settingsGroup:"missions",missionProtocol:1,modal:null,missionCreate:null});
  const client=stubDetect(installMockClient());
  const primary={...compatibleBinding(),label:"First",revision:"1"};
  const other={...compatibleBinding(),label:"Other",revision:"1"};
  const bindings=hasAlternative ? [primary,other] : [primary];
  const templates=bindings.map(binding=>({
    id:"team-"+binding.id,revision:"1",label:binding.label,repository_id:null,policy:missionPolicy([binding.id]),
    role_bindings:teamRoles.map(role=>({role,primary_binding_id:binding.id,fallback_binding_ids:[]})),
  }));
  vi.spyOn(client,"bindingList").mockResolvedValue({bindings});
  vi.spyOn(client,"templateList").mockResolvedValue({templates});
  const check=vi.spyOn(client,"bindingProbe")
    .mockResolvedValueOnce({binding:{...primary,revision:"2"},models:[],installation:"timed_out"})
    .mockResolvedValueOnce({binding:{...primary,revision:"3"},models:[],installation:"verified"});
  const ui=renderUi(<MissionSettings client={client}/>);
  try {
    await flushAsync();
    const guide=ui.container.querySelector(".mission-start")!;
    const first=t("missions.start.team",{team:primary.label});
    expect(guide.textContent).toContain(first);
    setValue(fieldIn(ui.container,"missions.settings.savedModels"),primary.id);
    const probe=buttonIn(ui.container,"missions.settings.probeNow");
    click(probe);
    await flushAsync();
    expect(guide.textContent).not.toContain(first);
    if (hasAlternative) {
      expect(guide.textContent).toContain(t("missions.start.team",{team:other.label}));
    } else {
      expect(guide.querySelector('[aria-current="step"]')?.textContent).toContain(t("missions.start.install"));
      click(probe);
      await flushAsync();
      expect(guide.textContent).toContain(first);
    }
    expect(check).toHaveBeenCalledTimes(hasAlternative ? 1 : 2);
    click(buttonIn(guide,"app.empty.missionNew"));
    expect(useWorkbenchStore.getState().missionCreate?.templateId).toBe(templates[hasAlternative ? 1 : 0].id);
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
    expect(current()).toContain(t(supported ? "missions.start.create" : "missions.start.install"));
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
    expect(current()).toContain(t(supported ? "missions.start.create" : "missions.start.install"));
    for (const state of ["running", "pausing", "paused", "stopping"] as const) {
      act(() => seedStore({ missions: [{ ...mission, state }] }));
      expect(current(), state).toContain(t("missions.start.manage"));
    }
    click(buttonIn(guide, "missions.fleet.title"));
    expect(selectActiveTab(useWorkbenchStore.getState())?.kind).toBe("fleet");
    expect(missionListReturn(useWorkbenchStore.getState())?.fleetPage).toBe(0);
    act(() => useWorkbenchStore.getState().closeModal());
    act(() => seedStore({ missions: [{ ...mission, state: "failed" }] }));
    expect(current()).toContain(t("missions.start.recover"));
    click(buttonIn(guide, "missions.fleet.title"));
    expect(missionListReturn(useWorkbenchStore.getState())).toMatchObject({ filter: "failed", query: "", fleetPage: 0 });
    act(() => useWorkbenchStore.getState().closeModal());
    // 더 최근에 끝난 작업이 있으면 과거 실패 때문에 복구를 계속 권하지 않는다.
    act(() => seedStore({ missions: [fakeMission({ state: "cancelled", updated_at: "2026-09-14T01:00:00.000Z" })] }));
    expect(current()).toContain(t(supported ? "missions.start.create" : "missions.start.install"));
    click(buttonIn(guide, "app.empty.missionNew"));
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", missionCreate: { kind: "mission-create" } });
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});
