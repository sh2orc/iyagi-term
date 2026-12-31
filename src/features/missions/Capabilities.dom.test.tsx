import { beforeEach, expect, it, vi } from "vitest";
import { useI18nStore, t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { newBinding } from "./configuration";
import { bindingSupportsRole } from "./bindingSupport";
import { CapabilityNotice } from "./CapabilityNotice";
import { RunDetail } from "./RunDetail";
import { click, compatibleBinding, fakeMission, fakeRun, fakeTask, flushAsync,
  installMockClient, renderUi, resetAllMissionState, seedStore, uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);

it("실패 진단을 읽지 못하면 작업을 재실행하지 않고 진단만 다시 읽는다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const text = "Executable changed after installation check";
  const run = fakeRun(mission.id, task, "failed", {
    failure_code: "CAPABILITY_UNSUPPORTED",
    retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    result_ref: await uploadMockText(client, text),
  });
  const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("offline"));
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<CapabilityNotice task={task} run={run} />);
  try {
    await flushAsync();
    const details = ui.container.querySelector("details")!;
    details.open = true;
    expect(details.textContent).toContain(t("missions.finding.bodyError"));
    const reload = details.querySelector("button")!;
    expect(reload.textContent).toBe(t("schedule.list.retry"));
    click(reload);
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(2);
    expect(control).not.toHaveBeenCalled();
    expect(details.textContent).toContain(text);
    expect(details.textContent).not.toContain(t("missions.finding.bodyError"));
    expect(details.querySelector("button")).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.compatibility.installationChanged"));
  } finally {
    ui.unmount();
  }
});

it("보관 기간이 지난 실패 진단은 만료만 안내하고 일시 오류만 다시 읽는다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const run = fakeRun(mission.id, task, "failed", {
    failure_code: "CAPABILITY_UNSUPPORTED",
    retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    result_ref: await uploadMockText(client, "diagnostic"),
  });
  const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "busy", true))
    .mockRejectedValue(new RpcClientError("CONTENT_EXPIRED", "expired"));
  const change = vi.fn();
  const ui = renderUi(<CapabilityNotice task={task} run={run} onChangeModel={change} />);
  try {
    await flushAsync();
    const details = ui.container.querySelector("details")!;
    details.open = true;
    click(details.querySelector("button"));
    await flushAsync();
    expect(details.textContent).toContain(t("missions.error.code.contentExpired"));
    expect(details.textContent).not.toContain(t("missions.finding.bodyError"));
    expect(details.querySelector("button")).toBeNull();
    expect(ui.container.querySelector("[data-testid=capability-change-model]")).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    ui.unmount();
  }
});

it.each(["ko", "en"] as const)("%s 호환성 대기는 검증된 모델로만 재배정한다", async language => {
  useI18nStore.setState({language});
  const client = installMockClient();
  const mission = fakeMission();
  const unsupported = {...newBinding(), label: "Unverified"};
  const supported = {...compatibleBinding(), label: "Verified"};
  mission.policy.allowed_binding_ids = [unsupported.id, supported.id];
  const task = fakeTask(mission.id, "blocked", {blocked_code:"capability_scoped_write", active_run_id:null});
  seedStore({missions:[mission], tasks:[task]});
  client.bindingList = vi.fn(async () => ({bindings:[unsupported, supported]}));
  const save = vi.spyOn(client, "missionTaskControl").mockResolvedValue({mission_id:mission.id, revision:"2", event_seq:"2", entity_ids:[task.id]});
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={()=>{}}/>);
  expect(ui.container.querySelector("[data-testid=capability-notice]")?.textContent).toContain(t("missions.compatibility.waiting"));
  click(ui.container.querySelector("[data-testid=task-reassign]")!); await flushAsync();
  const buttons = [...ui.container.querySelectorAll<HTMLButtonElement>("[data-testid=reassign-picker] button")];
  const invalid = buttons.find(b=>b.textContent?.includes("Unverified"))!;
  expect(invalid.disabled).toBe(true);
  expect(invalid.title).toBe(t("missions.compatibility.unsupported"));
  expect(invalid.textContent).toContain(t("missions.compatibility.unsupported"));
  expect(buttons.find(b=>b.textContent?.includes("Verified"))?.textContent).not.toContain(t("missions.compatibility.unsupported"));
  click(invalid); expect(save).not.toHaveBeenCalled();
  click(buttons.find(b=>b.textContent?.includes("Verified"))!); await flushAsync();
  expect(save.mock.calls[0][0]).toMatchObject({action:"reassign", binding_id:supported.id});
  ui.unmount();
});

it("쓰기 지원과 읽기 지원을 역할별로 구분하고 선택 기능은 요구하지 않는다", () => {
  const binding = compatibleBinding();
  binding.capabilities.scoped_write.supported = false;
  for (const role of ["builder", "test_author", "documenter", "integrator"] as const) expect(bindingSupportsRole(binding, role)).toBe(false);
  for (const role of ["lead", "researcher", "architect", "reviewer", "specialist", "diagnostician"] as const) expect(bindingSupportsRole(binding, role)).toBe(true);
  binding.capabilities.steer.supported = false;
  binding.capabilities.resume.supported = false;
  expect(bindingSupportsRole(binding, "lead")).toBe(true);
  binding.capabilities.cancel.supported = false;
  expect(bindingSupportsRole(binding, "lead")).toBe(false);
});

it("미전송 증거가 있을 때만 실행 전 실패라고 안내한다", () => {
  const mission = fakeMission(), task = fakeTask(mission.id, "failed");
  const run = fakeRun(mission.id, task, "failed", {failure_code:"CAPABILITY_UNSUPPORTED"});
  let ui = renderUi(<CapabilityNotice task={task} run={run}/>);
  expect(ui.container.textContent).toBe(""); ui.unmount();
  ui = renderUi(<CapabilityNotice task={task} run={{...run, retry_evidence:{basis:"request_not_submitted",observed_at_unix_ms:"1",retry_after_unix_ms:null}}}/>);
  expect(ui.container.textContent).toContain(t("missions.compatibility.changed")); ui.unmount();
});
