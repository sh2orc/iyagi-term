import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { applyConnection, resetMissionConnectionForTests } from "./missionConnection";
import { getMessageJournal } from "./messageJournal";
import { MessageRecovery } from "./MessageRecovery";
import { notifyBindingEdited } from "./usePendingBinding";
import { newBinding } from "./configuration";
import { MISSION_TEXT_MAX_BYTES, uploadTextArtifact } from "./artifactUpload";
import { t, useI18nStore } from "../../i18n";
import { click, fakeDecision, fakeMessage, fakeMission, fakeRef, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";

vi.mock("./artifactUpload", async original => ({ ...await original<typeof import("./artifactUpload")>(), uploadTextArtifact: vi.fn() }));
beforeEach(() => { resetAllMissionState(); vi.mocked(uploadTextArtifact).mockReset(); });

function setup() {
  const client = installMockClient();
  const mission = fakeMission();
  const message = fakeMessage(mission.id, "user", { delivery: "unknown" });
  const reference = fakeRef();
  vi.mocked(uploadTextArtifact).mockResolvedValue(reference);
  const send = vi.spyOn(client, "missionMessage").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: ["replacement"] });
  seedStore({ missions: [mission], messages: [message] });
  return { client, props: { mission, message, text: "Original instruction.", bodyError: false }, reference, send };
}
async function open(ui: ReturnType<typeof renderUi>) {
  await flushAsync(3);
  click(ui.container.querySelector('[data-testid="message-replace-open"]')!);
  return ui.container.querySelector<HTMLTextAreaElement>("textarea")!;
}
function submit(ui: ReturnType<typeof renderUi>) { click(ui.container.querySelector('[data-testid="message-replacement-send"]')!); }

it.each([["ko", false], ["ko", true], ["en", false], ["en", true]] as const)(
  "%s 재연결 뒤 같은 요청의 복구 단추와 상태 안내가 일치한다 (미전송: %s)", async (language, unsent) => {
  useI18nStore.setState({ language });
  const { props, send } = setup();
  applyConnection("connected", 1);
  const ui = renderUi(<MessageRecovery {...props} />);
  try {
    const field = await open(ui);
    const button = ui.container.querySelector<HTMLButtonElement>('[data-testid="message-replacement-send"]')!;
    setValue(field, "수정한 지시");
    const status = ui.container.querySelector('[role="status"]')!;
    const disconnect = async () => {
      applyConnection("disconnected", 1);
      throw new Error("lost reply");
    };
    if (unsent) vi.spyOn(getMessageJournal(), "save").mockImplementationOnce(disconnect);
    else send.mockImplementationOnce(disconnect);
    submit(ui);
    await flushAsync();
    expect(field.value).toBe("수정한 지시");
    expect(field.disabled).toBe(true);
    const action = t(unsent ? "missions.composer.retrySend" : "missions.messageRecovery.checkReceipt");
    expect(button.textContent).toBe(action);
    act(() => button.click());
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(unsent ? 0 : 1);
    expect(button.disabled).toBe(true);
    expect(status.textContent).toBe(t("missions.composer.lockedOffline"));
    act(() => applyConnection("connected", 2));
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(unsent ? 0 : 1);
    expect(button.disabled).toBe(false);
    expect(ui.container.textContent).not.toContain(t("missions.composer.lockedOffline"));
    expect(status.textContent).toBe(t("missions.messageRecovery.reconnected", { action }));
    expect(status.textContent).toContain(action);
    expect(ui.container.querySelector('[role="status"]')).toBe(status);
    act(() => { button.click(); button.click(); });
    expect(status.textContent).toBe(t("missions.messageRecovery.processing"));
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(unsent ? 1 : 2);
    if (!unsent) expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
    expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.messageRecovery.saved"));
  } finally {
    ui.unmount();
    resetMissionConnectionForTests();
  }
});

it.each(["ko", "en"] as const)("%s 내용을 확인하고 원본을 연결한 새 메시지를 보낸다", async language => {
  useI18nStore.setState({ language });
  const { client, props, reference, send } = setup();
  const ui = renderUi(<MessageRecovery {...props} />);
  expect(ui.container.querySelector("textarea")).toBeNull();
  const field = await open(ui);
  expect(field.value).toBe("Original instruction.");
  expect(ui.container.querySelector("label")?.htmlFor).toBe(field.id);
  expect(ui.container.textContent).toContain(t("missions.messageRecovery.unknown"));
  setValue(field, "  Reviewed replacement.  ");
  const status = ui.container.querySelector('[role="status"]');
  submit(ui);
  expect(status?.textContent).toBe(t("missions.messageRecovery.processing"));
  await flushAsync();
  expect(ui.container.querySelector('[role="status"]')).toBe(status);
  const upload = vi.mocked(uploadTextArtifact).mock.calls[0];
  expect(upload[0] === client).toBe(true);
  expect(upload[1]).toBe("Reviewed replacement.");
  expect(upload[2]).toMatchObject({ missionId: props.mission.id });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ mission_id: props.mission.id, expected_revision: props.mission.revision,
    target_task_id: null, body_ref: reference, supersedes_message_id: props.message.id }));
  expect(props.message.delivery).toBe("unknown");
  expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.messageRecovery.saved"));
  ui.unmount();
});

it("응답 불명에는 본문과 요청 ID를 유지하고 같은 요청으로 결과를 확인한다", async () => {
  const { props, send } = setup();
  send.mockRejectedValueOnce(new Error("receipt unavailable"));
  const ui = renderUi(<MessageRecovery {...props} />);
  const field = await open(ui);
  setValue(field, "Reviewed once.");
  submit(ui);
  await flushAsync();
  expect(ui.container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect(ui.container.querySelector('[role="status"]')?.textContent).toBe("");
  expect(field.disabled).toBe(true);
  expect(field.value).toBe("Reviewed once.");
  expect(ui.container.querySelector('[data-testid="message-replacement-send"]')?.textContent).toBe(t("missions.messageRecovery.checkReceipt"));
  // Terminal state must still permit resolving the exact existing receipt.
  ui.rerender(<MessageRecovery {...props} mission={{ ...props.mission, revision: "8", state: "cancelled" }} />);
  submit(ui);
  expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.messageRecovery.processing"));
  expect(ui.container.querySelector('[role="alert"]')).toBeNull();
  await flushAsync();
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
  ui.unmount();
});

it.each([false, true])("입력 거절 후 다른 곳으로 이동하지 않았을 때만 본문에 초점을 복구한다 (이동: %s)", async moved => {
  const { props, send } = setup();
  send.mockRejectedValueOnce({ code: "INVALID_ARGUMENT", message: "invalid message" });
  const ui = renderUi(<MessageRecovery {...props} />);
  const field = await open(ui);
  const button = ui.container.querySelector<HTMLButtonElement>('[data-testid="message-replacement-send"]')!;
  const other = ui.container.appendChild(document.createElement("button"));
  button.focus();
  submit(ui);
  expect(button.disabled).toBe(true);
  // 브라우저에서 비활성화된 단추가 초점을 잃는 상황을 재현한다.
  button.blur();
  if (moved) other.focus();
  await flushAsync();
  expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
  expect(field.disabled).toBe(false);
  expect(document.activeElement === (moved ? other : field)).toBe(true);
  ui.unmount();
});

it("대화를 다시 열고 결과 확인 중 거절되면 편집본에서 바로 수정해 새 요청으로 보낸다", async () => {
  const { props, send } = setup();
  send.mockRejectedValueOnce(new Error("lost reply"))
    .mockRejectedValueOnce({ code: "REVISION_CONFLICT", message: "refresh" });
  const first = renderUi(<MessageRecovery {...props} />);
  setValue(await open(first), "수정한 지시");
  submit(first);
  await flushAsync();
  first.unmount();

  const ui = renderUi(<MessageRecovery {...props} />);
  await flushAsync();
  const field = ui.container.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(field.disabled).toBe(true);
  expect(ui.container.querySelector('[data-testid="message-replace-open"]')).toBeNull();
  const check = ui.container.querySelector<HTMLButtonElement>('[data-testid="message-replacement-send"]')!;
  check.focus();
  submit(ui);
  await flushAsync();
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
  expect(ui.container.querySelector("textarea")).toBe(field);
  expect(field.disabled).toBe(false);
  expect(field.value).toBe("수정한 지시");
  expect(document.activeElement).toBe(field);
  setValue(field, "다시 수정한 지시");
  submit(ui);
  await flushAsync();
  expect(vi.mocked(uploadTextArtifact).mock.calls.map(call => call[1])).toEqual(["수정한 지시", "다시 수정한 지시"]);
  expect(send.mock.calls[2][0].request_id).not.toBe(send.mock.calls[0][0].request_id);
  expect(send.mock.calls[2][0].supersedes_message_id).toBe(props.message.id);
  expect(ui.container.querySelector('[data-testid="message-replacement-saved"]')).not.toBeNull();
  ui.unmount();
});

it("확인된 revision 거절은 최신 revision으로만 새 요청을 만든다", async () => {
  const { props, send } = setup();
  send.mockRejectedValueOnce({ code: "REVISION_CONFLICT", message: "refresh" });
  const ui = renderUi(<MessageRecovery {...props} />);
  await open(ui); submit(ui);
  await flushAsync();
  seedStore({ missions: [{ ...props.mission, revision: "9" }] });
  ui.rerender(<MessageRecovery {...props} mission={{ ...props.mission, revision: "9" }} />);
  submit(ui); await flushAsync();
  expect(send.mock.calls[1][0].request_id).not.toBe(send.mock.calls[0][0].request_id);
  expect(send.mock.calls[1][0].expected_revision).toBe("9");
  expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
  ui.unmount();
});

it("재전송 초안의 담당자가 다시 바뀌면 원래 지시와 초안의 모델을 구분하고 실행을 확인한 뒤 선택한다", async () => {
  const { client, props, send } = setup();
  const task = fakeTask(props.mission.id, "running");
  const first = fakeRun(props.mission.id, task, "failed", { binding_snapshot: newBinding("claude"), requested_model: "first" });
  const message = { ...props.message, target_task_id: task.id, run_id: first.id };
  const second = { ...task, attempt_count: 2 };
  const draftRun = fakeRun(props.mission.id, second, "running", {
    binding_snapshot: { ...newBinding("codex"), effort: "medium" }, observed_model: "draft-codex",
  });
  const third = { ...task, attempt_count: 3 };
  const current = fakeRun(props.mission.id, third, "running", {
    binding_snapshot: { ...newBinding("codex"), effort: "high" }, observed_model: "current-codex",
  });
  seedStore({ tasks: [second], runs: [first, draftRun], messages: [message] });
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  const choose = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-recipient]")!;
  const button = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-send]")!;
  try {
    const field = await open(ui);
    click(choose());
    setValue(field, "두 번째 담당자에게 쓰던 요청");
    expect(button().disabled).toBe(false);
    act(() => seedStore({ tasks: [third] }));
    expect(choose().disabled).toBe(true);
    expect(button().disabled).toBe(true);
    expect(ui.container.querySelector(".team-check-run")?.textContent).toContain(t("missions.composer.checkRun"));
    act(() => seedStore({ runs: [current] }));
    expect(ui.container.querySelector("label")?.textContent).toContain("current-codex · Effort high");
    expect(ui.container.querySelector("label")?.textContent).not.toContain("draft-codex");
    expect(ui.container.querySelector(".mission-message-recovery-form [role=status]")?.textContent)
      .toContain("draft-codex · Effort medium");
    expect(button().disabled).toBe(true);
    act(() => seedStore({ runs: [{ ...draftRun, attempt: 4 }] }));
    expect(ui.container.textContent).not.toContain("draft-codex");
    click(choose());
    expect(button().disabled).toBe(false);
    expect(field.value).toBe("두 번째 담당자에게 쓰던 요청");
    expect(uploadTextArtifact).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([true, false])("이전 지시를 새 실행에 보내려면 담당자를 다시 선택한다 (편집 중 교체: %s)", async duringEdit => {
  const { props, send } = setup();
  const task = fakeTask(props.mission.id, "running");
  const run = fakeRun(props.mission.id, task, "running", { binding_snapshot: newBinding("claude") });
  const next = { ...task, attempt_count: task.attempt_count + 1 };
  const retry = fakeRun(props.mission.id, next, "running", { binding_snapshot: newBinding("codex"), observed_model: "new-model" });
  const message = { ...props.message, target_task_id: task.id, run_id: run.id };
  seedStore({ tasks: [duringEdit ? task : next], messages: [message], runs: [run, retry] });
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  try {
    const field = await open(ui);
    setValue(field, "Review this change");
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-send]")!;
    if (duringEdit) {
      expect(button.disabled).toBe(false);
      act(() => seedStore({ tasks: [next] }));
    }
    expect(button.disabled).toBe(true);
    expect(ui.container.textContent).toContain("Claude Code");
    expect(ui.container.querySelector("label")?.textContent).toContain("Codex");
    expect(ui.container.querySelector("label")?.textContent).not.toContain("Claude Code");
    expect(ui.container.querySelector("label")?.textContent).toContain("new-model");
    click(ui.container.querySelector("[data-testid=message-replacement-recipient]"));
    expect(button.disabled).toBe(false);
    expect(field.value).toBe("Review this change");
    expect(send).not.toHaveBeenCalled();
    submit(ui);
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ target_task_id: task.id, supersedes_message_id: message.id });
  } finally { ui.unmount(); }
});

it.each([false, true])("재전송 본문을 지운 뒤 다시 열면 빈 상태를 유지한다 (원문 조회 오류 %s)", async bodyError => {
  const { client, props, send } = setup();
  const ui = renderUi(<MessageRecovery {...props} />);
  try {
    const field = await open(ui);
    expect(field.value).toBe(props.text);
    setValue(field, "");
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.messageRecovery.close"))!);
    if (bodyError) ui.rerender(<MessageRecovery {...props} bodyError text={null} />);
    const reopened = await open(ui);
    expect(reopened.value).toBe("");
    expect(ui.container.querySelector<HTMLButtonElement>('[data-testid="message-replacement-send"]')?.disabled).toBe(true);
    submit(ui);
    expect(uploadTextArtifact).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    setValue(reopened, "새로 작성한 지시");
    submit(ui);
    await flushAsync();
    expect(vi.mocked(uploadTextArtifact).mock.calls[0][1]).toBe("새로 작성한 지시");
    expect(send).toHaveBeenCalledOnce();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("원문이 늦게 도착하거나 조회에 실패해도 수정한 초안으로 재전송한다 (조회 오류 %s)", async bodyError => {
  const { client, props, send } = setup();
  const unavailable = () => <MessageRecovery {...props} text={null} bodyError={bodyError} />;
  let ui = renderUi(unavailable());
  try {
    await flushAsync();
    const opener = () => ui.container.querySelector<HTMLButtonElement>('[data-testid="message-replace-open"]')!;
    expect(opener().disabled).toBe(true);
    ui.rerender(<MessageRecovery {...props} />);
    const original = await open(ui);
    setValue(original, "수정한 지시");
    ui.unmount();

    ui = renderUi(unavailable());
    await flushAsync();
    expect(opener().disabled).toBe(false);
    const restored = await open(ui);
    expect(restored.value).toBe("수정한 지시");
    if (!bodyError) {
      ui.rerender(<MessageRecovery {...props} />);
      expect(ui.container.querySelector("textarea")?.value).toBe("수정한 지시");
    }
    expect(uploadTextArtifact).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    submit(ui);
    await flushAsync();
    expect(vi.mocked(uploadTextArtifact).mock.calls[0][1]).toBe("수정한 지시");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].supersedes_message_id).toBe(props.message.id);
  } finally { ui.unmount(); client.dispose(); }
});

it.each([[false, false], [false, true], [true, false], [true, true]] as const)(
  "재전송 검토를 다시 열 때 처음 확인한 배정과 비교한다 (제공자 변경 %s, 본문 수정 %s)", async (changed, edited) => {
  const { client, props, send } = setup();
  const before = { ...newBinding("claude"), model_id: "same-model", provider_id: "anthropic" };
  const after = changed ? { ...before, provider_id: "zai-coding-plan" } : before;
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [before] });
  const task = fakeTask(props.mission.id, "ready", { binding_id: before.id });
  const message = { ...props.message, target_task_id: task.id };
  seedStore({ tasks: [task], messages: [message] });
  const editor = () => renderUi(<MessageRecovery {...props} message={message} />);
  let ui = editor();
  try {
    const first = await open(ui);
    await flushAsync();
    if (edited) setValue(first, "보충할 내용");
    ui.unmount();
    list.mockResolvedValue({ bindings: [after] });
    ui = editor();
    const field = await open(ui);
    await flushAsync();
    expect(field.value).toBe(edited ? "보충할 내용" : props.text);
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-send]")!;
    expect(button.disabled).toBe(changed);
    const review = ui.container.querySelector("[data-testid=message-replacement-recipient]");
    if (changed) {
      setValue(field, "보충할 내용 수정");
      expect(button.disabled).toBe(true);
      expect(ui.container.querySelector("label")?.textContent).toContain(after.provider_id);
      expect(ui.container.querySelector(".mission-message-recovery-form [role=status]")?.textContent).toContain(before.provider_id);
      click(review);
      expect(field.value).toBe("보충할 내용 수정");
    } else expect(review).toBeNull();
    expect(button.disabled).toBe(false);
    expect(uploadTextArtifact).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    submit(ui);
    await flushAsync(8);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].supersedes_message_id).toBe(message.id);
  } finally { ui.unmount(); client.dispose(); }
});

it("편집 중 역할 기본 모델이 바뀌면 초안을 유지하고 업로드 중 다시 바뀌어도 재전송하지 않는다", async () => {
  const { client, props, send, reference } = setup();
  const old = { ...newBinding("claude"), model_id: "old-model", effort: "medium" };
  const next = { ...newBinding("codex"), model_id: "new-model", effort: "high" };
  client.bindingList = vi.fn(async () => ({ bindings: [old, next] }));
  const task = fakeTask(props.mission.id, "ready", { binding_id: null, role: "builder" });
  const message = { ...props.message, target_task_id: task.id };
  const missionFor = (id: string) => ({ ...props.mission,
    role_bindings: [{ role: "builder" as const, primary_binding_id: id, fallback_binding_ids: [] }] });
  const before = missionFor(old.id);
  const after = missionFor(next.id);
  seedStore({ missions: [before], tasks: [task], messages: [message] });
  const ui = renderUi(<MessageRecovery {...props} mission={before} message={message} />);
  try {
    const field = await open(ui);
    await flushAsync();
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-send]")!;
    expect(ui.container.querySelector("label")?.textContent).toMatch(/Claude Code.*old-model.*Effort medium/);
    setValue(field, "Keep this draft");
    expect(button.disabled).toBe(false);
    act(() => seedStore({ missions: [after] }));
    ui.rerender(<MessageRecovery {...props} mission={after} message={message} />);
    await flushAsync();
    expect(button.disabled).toBe(true);
    expect(ui.container.querySelector("label")?.textContent).toMatch(/Codex.*new-model.*Effort high/);
    expect(ui.container.querySelector("label")?.textContent).not.toContain("old-model");
    click(ui.container.querySelector("[data-testid=message-replacement-recipient]"));
    expect(button.disabled).toBe(false);
    vi.mocked(uploadTextArtifact).mockImplementationOnce(async () => {
      seedStore({ missions: [before] });
      return reference;
    });
    submit(ui);
    await flushAsync();
    expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(field.value).toBe("Keep this draft");
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.messageRecovery.changed"));
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["조회 실패", "연결 누락"])("재전송 모델 %s 후 목록을 갱신하고 수신자를 확인할 때까지 업로드하지 않는다", async reason => {
  const { client, props, send } = setup();
  const binding = { ...newBinding("codex"), model_id: "restored-model" };
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  if (reason === "조회 실패") list.mockRejectedValueOnce(new Error("offline"));
  else list.mockResolvedValueOnce({ bindings: [] });
  const task = fakeTask(props.mission.id, "ready", { binding_id: binding.id });
  const message = { ...props.message, target_task_id: task.id };
  seedStore({ tasks: [task], messages: [message] });
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  try {
    const field = await open(ui);
    await flushAsync();
    setValue(field, "초안 유지");
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-send]")!;
    expect(button.disabled).toBe(true);
    expect(ui.container.textContent).toContain(t(reason === "조회 실패" ? "missions.office.catalogError" : "missions.composer.modelMissing"));
    expect(ui.container.querySelector("[data-testid=message-replacement-recipient]")).toBeNull();
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!);
    await flushAsync();
    expect(field.value).toBe("초안 유지");
    expect(ui.container.querySelector("label")?.textContent).toContain(binding.model_id);
    expect(button.disabled).toBe(true);
    click(ui.container.querySelector("[data-testid=message-replacement-recipient]"));
    expect(button.disabled).toBe(false);
    expect(uploadTextArtifact).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    submit(ui);
    await flushAsync(8);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); client.dispose(); }
});

it("꺼진 연결의 지시 재전송은 재활성화 후 수신자를 다시 확인한다", async () => {
  const { client, props, send } = setup();
  const binding = { ...newBinding("codex"), model_id: "next", enabled: false };
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const task = fakeTask(props.mission.id, "ready", { binding_id: binding.id });
  const message = { ...props.message, target_task_id: task.id };
  seedStore({ tasks: [task], messages: [message] });
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  try {
    const field = await open(ui);
    await flushAsync();
    setValue(field, "수정된 지시");
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-send]")!;
    expect(button.disabled).toBe(true);
    expect(ui.container.querySelector("[data-testid=disabled-connection]")).not.toBeNull();
    expect(uploadTextArtifact).not.toHaveBeenCalled();
    list.mockResolvedValue({ bindings: [{ ...binding, enabled: true }] });
    act(() => notifyBindingEdited(client, binding.id));
    await flushAsync();
    expect(field.value).toBe("수정된 지시");
    expect(button.disabled).toBe(true);
    click(ui.container.querySelector("[data-testid=message-replacement-recipient]"));
    expect(button.disabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
    submit(ui);
    await flushAsync(8);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["비활성화", "인증 변경"])("재전송 직전 %s 시 초안을 보존하고 다시 확인한 뒤에만 전송한다", async mode => {
  const { client, props, send } = setup();
  const binding = { ...newBinding("codex"), model_id: "next" };
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const task = fakeTask(props.mission.id, "ready", { binding_id: binding.id });
  const message = { ...props.message, target_task_id: task.id };
  seedStore({ tasks: [task], messages: [message] });
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  try {
    const field = await open(ui);
    await flushAsync();
    setValue(field, "수정된 지시");
    if (mode === "비활성화") list.mockResolvedValueOnce({ bindings: [{ ...binding, enabled: false }] });
    else list.mockResolvedValue({ bindings: [{ ...binding, auth_route: "api_key" }] });
    submit(ui);
    await flushAsync(8);
    expect(send).not.toHaveBeenCalled();
    expect(field.value).toBe("수정된 지시");
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(
      t(mode === "비활성화" ? "missions.composer.modelDisabled" : "missions.composer.modelChanged"));
    if (mode === "인증 변경") {
      expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-send]")?.disabled).toBe(true);
      click(ui.container.querySelector("[data-testid=message-replacement-recipient]"));
      expect(document.activeElement).toBe(field);
      expect(send).not.toHaveBeenCalled();
    }
    submit(ui);
    await flushAsync(8);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].supersedes_message_id).toBe(message.id);
    expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["Effort", "공급자"])("다시 보내기에서 같은 연결의 %s 변경을 확인하고 전송 결과 조회에는 원래 요청을 사용한다", async change => {
  const { client, props, send } = setup();
  let binding = { ...newBinding(change === "공급자" ? "claude" : "codex"), model_id: "next", effort: "high" };
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  const task = fakeTask(props.mission.id, "ready", { binding_id: binding.id });
  const message = { ...props.message, target_task_id: task.id };
  seedStore({ tasks: [task], messages: [message] });
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  try {
    const field = await open(ui);
    await flushAsync();
    setValue(field, "수정된 지시");
    binding = change === "공급자" ? { ...binding, provider_id: "zai-coding-plan" } : { ...binding, effort: "medium" };
    act(() => notifyBindingEdited(client, binding.id));
    await flushAsync();
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-send]")!;
    expect(button.disabled).toBe(true);
    expect(ui.container.querySelector("label")?.textContent).toContain(change === "공급자" ? "zai-coding-plan" : "Effort medium");
    click(ui.container.querySelector("[data-testid=message-replacement-recipient]"));
    expect(field.value).toBe("수정된 지시");
    expect(send).not.toHaveBeenCalled();
    send.mockRejectedValueOnce(new Error("lost reply"));
    submit(ui);
    await flushAsync(8);
    expect(send).toHaveBeenCalledTimes(1);
    binding = { ...binding, model_id: "different" };
    vi.mocked(client.bindingList).mockClear();
    submit(ui);
    await flushAsync(8);
    expect(client.bindingList).not.toHaveBeenCalled();
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  } finally { ui.unmount(); client.dispose(); }
});

it("실행 전에는 지시를 검토할 때만 다음 담당자를 조회하고 이전 CLI와 구별한다", async () => {
  const { client, props, send } = setup();
  const next = { ...newBinding("codex"), model_id: "next-codex" };
  client.bindingList = vi.fn(async () => ({ bindings: [next] }));
  const task = fakeTask(props.mission.id, "ready", { binding_id: next.id });
  const prior = fakeRun(props.mission.id, { ...task }, "failed", { binding_snapshot: newBinding("claude") });
  const message = { ...props.message, target_task_id: task.id, run_id: prior.id };
  seedStore({ tasks: [task], runs: [prior], messages: [message] });
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  try {
    await flushAsync();
    expect(client.bindingList).not.toHaveBeenCalled();
    await open(ui);
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector("label")?.textContent).toMatch(/Codex.*next-codex/);
    expect(ui.container.querySelector("label")?.textContent).not.toContain("Claude Code");
    expect(ui.container.querySelector("[data-testid=message-replacement-recipient]")?.textContent)
      .toBe(t("missions.messageRecovery.selectNext"));
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it.each([false, true])("대화를 다시 열어 미전송 지시를 보낼 때 최초 배정을 최신 연결과 대조한다 (CLI 경로 변경 %s)", async changed => {
  const { client, props, send } = setup();
  const binding = { ...newBinding("codex"), model_id: "next" };
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const task = fakeTask(props.mission.id, "ready", { binding_id: binding.id });
  const message = { ...props.message, target_task_id: task.id };
  seedStore({ tasks: [task], messages: [message] });
  const save = vi.spyOn(getMessageJournal(), "save").mockRejectedValueOnce(new Error("storage unavailable"));
  const editor = () => renderUi(<MessageRecovery {...props} message={message} />);
  let ui = editor();
  try {
    const field = await open(ui);
    await flushAsync();
    setValue(field, "수정된 지시");
    submit(ui);
    await flushAsync(8);
    expect(send).not.toHaveBeenCalled();
    const original = save.mock.calls[0][0];
    ui.unmount();
    if (changed) list.mockResolvedValue({ bindings: [{ ...binding, program: "/fixture/bin/codex" }] });
    ui = editor();
    await flushAsync();
    expect(ui.container.querySelector('[data-testid="message-replacement-send"]')?.textContent)
      .toBe(t("missions.composer.retrySend"));
    list.mockClear();
    submit(ui);
    await flushAsync(8);
    expect(list).toHaveBeenCalled();
    expect(uploadTextArtifact).toHaveBeenCalledOnce();
    if (changed) {
      expect(send).not.toHaveBeenCalled();
      expect(ui.container.textContent).toContain(t("missions.composer.modelChanged"));
      expect(ui.container.querySelector("textarea")?.value).toBe("수정된 지시");
    } else {
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith(original);
    }
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["인증 변경", "이름 변경", "응답 유실"])("기록 저장 후 재전송할 때 최초 연결 설정과 전송 여부를 구분한다 · %s", async mode => {
  const { client, props, send } = setup();
  const binding = { ...newBinding("codex"), model_id: "next" };
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const task = fakeTask(props.mission.id, "ready", { binding_id: binding.id });
  const message = { ...props.message, target_task_id: task.id };
  seedStore({ tasks: [task], messages: [message] });
  const save = vi.spyOn(getMessageJournal(), "save");
  if (mode === "응답 유실") send.mockRejectedValueOnce(new Error("lost reply"));
  else save.mockRejectedValueOnce(new Error("storage unavailable"));
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  try {
    const field = await open(ui);
    await flushAsync();
    setValue(field, "수정된 지시");
    submit(ui);
    await flushAsync(8);
    expect(field.disabled).toBe(true);
    const original = save.mock.calls[0][0];
    const updated = { ...binding, revision: "2" };
    if (mode === "이름 변경") updated.label = "Renamed";
    else updated.credential_ref = "keyring:" + crypto.randomUUID();
    list.mockResolvedValue({ bindings: [updated] });
    act(() => notifyBindingEdited(client, binding.id));
    await flushAsync();
    submit(ui);
    await flushAsync(8);
    if (mode === "인증 변경") {
      expect(send).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledOnce();
      expect(field.value).toBe("수정된 지시");
      expect(field.disabled).toBe(false);
      expect(ui.container.textContent).toContain(t("missions.composer.modelChanged"));
      expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=message-replacement-send]")?.disabled).toBe(true);
      click(ui.container.querySelector("[data-testid=message-replacement-recipient]"));
      expect(send).not.toHaveBeenCalled();
      submit(ui);
      await flushAsync(8);
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0].request_id).not.toBe(original.request_id);
    } else {
      expect(send).toHaveBeenCalledTimes(mode === "응답 유실" ? 2 : 1);
      expect(send).toHaveBeenLastCalledWith(original);
    }
    expect(uploadTextArtifact).toHaveBeenCalledOnce();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([true, false])("실행이 바뀌면 미전송 요청은 중지하고 응답을 잃은 요청은 그대로 확인한다 (미전송: %s)", async unsent => {
  const { props, send } = setup();
  const task = fakeTask(props.mission.id, "running");
  const run = fakeRun(props.mission.id, task, "running");
  const message = { ...props.message, target_task_id: task.id, run_id: run.id };
  seedStore({ tasks: [task], runs: [run], messages: [message] });
  if (unsent) vi.spyOn(getMessageJournal(), "save").mockRejectedValueOnce(new Error("storage unavailable"));
  else send.mockRejectedValueOnce(new Error("lost reply"));
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  try {
    const field = await open(ui);
    setValue(field, "Keep this draft");
    submit(ui);
    await flushAsync();
    expect(field.disabled).toBe(true);
    act(() => seedStore({ tasks: [{ ...task, active_run_id: "next-run" }] }));
    submit(ui);
    await flushAsync();
    if (unsent) {
      expect(send).not.toHaveBeenCalled();
      expect(field.value).toBe("Keep this draft");
      expect(field.disabled).toBe(false);
      expect(ui.container.querySelector("[data-testid=message-replacement-recipient]")).not.toBeNull();
    } else {
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
    }
  } finally { ui.unmount(); }
});

it("본문 업로드 중 편집기를 닫고 모델이 바뀌면 새 담당자에게 전송하지 않는다", async () => {
  const { client, props, reference, send } = setup();
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [{ ...newBinding("claude"), id: "claude", model_id: "original" }] });
  const task = fakeTask(props.mission.id, "planned", { binding_id: "claude" });
  const message = { ...props.message, target_task_id: task.id };
  seedStore({ tasks: [task], messages: [message] });
  let finish!: (ref: typeof reference) => void;
  vi.mocked(uploadTextArtifact).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  await open(ui);
  await flushAsync();
  submit(ui);
  expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
  ui.unmount();
  seedStore({ tasks: [{ ...task, binding_id: "codex" }] });
  finish(reference);
  await flushAsync();
  expect(send).not.toHaveBeenCalled();
});

it("업로드 도중 다른 클라이언트가 대체하면 두 번째 메시지를 보내지 않는다", async () => {
  const { props, reference, send } = setup();
  let finish!: (ref: typeof reference) => void;
  vi.mocked(uploadTextArtifact).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const ui = renderUi(<MessageRecovery {...props} />);
  await open(ui); submit(ui);
  const replacement = fakeMessage(props.mission.id, "user", { supersedes_message_id: props.message.id });
  ui.rerender(<MessageRecovery {...props} replacement={replacement} />);
  finish(reference); await flushAsync();
  expect(send).not.toHaveBeenCalled();
  expect(ui.container.querySelector('[data-testid="message-replacement-link"]')).not.toBeNull();
  expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.messageRecovery.changed"));
  ui.unmount();
});

it("재전송 편집기를 닫은 뒤 업로드가 끝나도 다른 창의 후속 메시지와 중복 전송하지 않는다", async () => {
  const { props, reference, send } = setup();
  let finish!: (ref: typeof reference) => void;
  vi.mocked(uploadTextArtifact).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const ui = renderUi(<MessageRecovery {...props} />);
  await open(ui);
  submit(ui);
  ui.unmount();
  seedStore({ messages: [fakeMessage(props.mission.id, "user", { supersedes_message_id: props.message.id })] });
  finish(reference);
  await flushAsync();
  expect(send).not.toHaveBeenCalled();
});

it("종료 상태·확인된 전달·다른 미션·승인 답변에는 재전송을 제공하지 않는다", () => {
  const { props } = setup();
  for (const changed of [
    { ...props, mission: { ...props.mission, state: "cancelled" as const } },
    { ...props, message: { ...props.message, delivery: "delivered" as const } },
    { ...props, message: { ...props.message, delivery: "queued" as const } },
    { ...props, message: { ...props.message, mission_id: "another-mission" } },
    { ...props, message: { ...props.message, role: "agent" as const } },
    { ...props, message: { ...props.message, target_task_id: "missing-task" } },
  ]) {
    const ui = renderUi(<MessageRecovery {...changed} />);
    expect(ui.container.querySelector('[data-testid="message-replace-open"]')).toBeNull(); ui.unmount();
  }
  const decision = fakeDecision(props.mission.id, { kind: "approval", answer_message_id: props.message.id, state: "answered" });
  seedStore({ decisions: [decision] });
  const ui = renderUi(<MessageRecovery {...props} />);
  expect(ui.container.querySelector('[data-testid="message-replace-open"]')).toBeNull(); ui.unmount();
});

it("작업 수신자와 UTF-8 상한을 유지하고 빈 메시지를 차단한다", async () => {
  const { props, send } = setup();
  const task = fakeTask(props.mission.id, "running");
  const message = { ...props.message, target_task_id: task.id };
  seedStore({ tasks: [task], messages: [message] });
  const ui = renderUi(<MessageRecovery {...props} message={message} />);
  const field = await open(ui);
  expect(ui.container.querySelector("label")?.textContent).toContain(task.title);
  setValue(field, " ");
  expect(ui.container.querySelector<HTMLButtonElement>('[data-testid="message-replacement-send"]')?.disabled).toBe(true);
  const atLimit = "a".repeat(MISSION_TEXT_MAX_BYTES - 3) + "한";
  const overLimit = atLimit + "🙂";
  setValue(field, overLimit);
  expect(field.hasAttribute("maxlength")).toBe(false);
  expect(field.value).toBe(overLimit);
  const alert = ui.container.querySelector('[role="alert"]')!;
  expect(alert.textContent).toBe(t("missions.messageRecovery.tooLarge", { excess: 4 }));
  expect(field.getAttribute("aria-describedby")).toBe(alert.id);
  expect(ui.container.querySelector<HTMLButtonElement>('[data-testid="message-replacement-send"]')?.disabled).toBe(true);
  submit(ui);
  expect(uploadTextArtifact).not.toHaveBeenCalled();
  setValue(field, " " + atLimit + " ");
  expect(ui.container.querySelector('[role="alert"]')).toBeNull();
  submit(ui); await flushAsync();
  expect(vi.mocked(uploadTextArtifact).mock.calls[0][1]).toBe(atLimit);
  expect(send.mock.calls[0][0].target_task_id).toBe(task.id); ui.unmount();
});

it("열면 본문 칸으로, 닫으면 여는 단추로 초점을 옮긴다 — 누른 단추가 사라져 초점이 문서 맨 앞으로 빠졌다", async () => {
  const { props } = setup();
  const ui = renderUi(<MessageRecovery {...props} />);
  await flushAsync(3);
  const opener = () => ui.container.querySelector<HTMLButtonElement>('[data-testid="message-replace-open"]');
  opener()!.focus();
  click(opener()!);
  expect(document.activeElement).toBe(ui.container.querySelector("textarea"));
  const close = [...ui.container.querySelectorAll("button")].find((b) => b.textContent === t("missions.messageRecovery.close"))!;
  click(close);
  expect(ui.container.querySelector("textarea")).toBeNull();
  expect(document.activeElement).toBe(opener());
  ui.unmount();
});
