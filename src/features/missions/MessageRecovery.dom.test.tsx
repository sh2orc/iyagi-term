import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { applyConnection, resetMissionConnectionForTests } from "./missionConnection";
import { getMessageJournal } from "./messageJournal";
import { MessageRecovery } from "./MessageRecovery";
import { MISSION_TEXT_MAX_BYTES, uploadTextArtifact } from "./artifactUpload";
import { t, useI18nStore } from "../../i18n";
import { click, fakeDecision, fakeMessage, fakeMission, fakeRef, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";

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
  seedStore({ tasks: [task] });
  const ui = renderUi(<MessageRecovery {...props} message={{ ...props.message, target_task_id: task.id }} />);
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
