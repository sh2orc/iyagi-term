/**
 * 결정 답변 칸에 친 글은 패널이 닫혔다 다시 열려도(배너 접기·앱 탭 전환) 남고, 보낸 뒤에는 비워진다.
 * 예전에는 패널이 다시 그려질 때마다 친 글이 사라졌다.
 */

import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { ChatRequests } from "./ChatRequests";
import { updateAnswer } from "./decisionAnswers";
import { DecisionPanel } from "./DecisionPanel";
import { RpcClientError } from "../daemon/client";
import { click, fakeDecision, fakeMission, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, seedStore, setValue, uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);
afterEach(() => vi.restoreAllMocks());

it("접힌 질문의 초안은 해당 미션에만 표시하고 우선순위와 답변 내용을 보호한다", () => {
  const mission = fakeMission();
  const blocking = fakeDecision(mission.id, { kind: "approval", blocking: true });
  const pending = fakeDecision(mission.id);
  const other = { ...pending, mission_id: fakeMission().id };
  const open = vi.fn();
  const ui = renderUi(<>
    <section><ChatRequests requests={[blocking, pending]} open={open} showOutput={false} /></section>
    <aside><ChatRequests requests={[other]} open={open} showOutput={false} /></aside>
  </>);
  try {
    const count = t("missions.decision.draftCount", { count: 1 });
    const list = ui.container.querySelector<HTMLDetailsElement>(".chat-requests")!;
    act(() => updateAnswer(pending, { text: "   " }));
    expect(list.textContent).not.toContain(count);
    act(() => updateAnswer(pending, { text: "검토 중인 답변" }));
    expect(list.textContent).toContain(count);
    expect(ui.container.querySelector("aside")?.textContent).not.toContain(t("missions.decision.resumeDraft"));
    expect(ui.container.querySelector(".chat-request-first")?.textContent).toContain(t("missions.talk.reviewApproval"));
    act(() => {
      list.open = true;
      list.dispatchEvent(new Event("toggle"));
    });
    expect(list.querySelector("button")?.textContent).toContain(t("missions.decision.resumeDraft"));
    expect(ui.container.textContent).not.toContain("검토 중인 답변");
    click(list.querySelector("button"));
    expect(open).toHaveBeenCalledWith(pending.id);
    act(() => updateAnswer(pending, { busy: true }));
    expect(list.textContent).not.toContain(count);
    act(() => updateAnswer(pending, { busy: false }));
    expect(list.textContent).toContain(count);
  } finally {
    ui.unmount();
    updateAnswer(pending, { text: "", busy: false });
  }
});

it("결정 답변 칸에 친 글은 패널을 다시 열어도 남고, 보낸 뒤에는 비워진다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, { kind: "product", question_ref: await uploadMockText(client, "배포 대상 환경은?"), options: [] });
  seedStore({ missions: [mission], decisions: [decision] });
  client.artifactBegin = vi.fn(async () => ({ upload_id: "upload-1", chunk_bytes: 4096 }));
  client.artifactWrite = vi.fn(async () => ({ next_offset: "12" }));
  client.artifactCommit = vi.fn(async () => ({ id: "artifact-answer", sha256: "0".repeat(64), bytes: "12", media_type: "text/plain; charset=utf-8" }));
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
  const open = async () => {
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    await flushAsync();
    return { ui, field: ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")! };
  };

  let { ui, field } = await open();
  setValue(field, "staging에 먼저 올려 주세요");
  ui.unmount();

  ({ ui, field } = await open());
  expect(field.value).toBe("staging에 먼저 올려 주세요");
  pressKey(field, "Enter", { ctrlKey: true });
  await flushAsync();
  expect(answer).toHaveBeenCalledTimes(1);
  ui.unmount();

  ({ ui, field } = await open());
  expect(field.value).toBe("");
  ui.unmount();
});

it("Ctrl+Enter로 보내는 동안 답변 칸은 읽기 전용일 뿐 비활성이 되지 않는다 — 비활성이면 브라우저가 초점을 빼, 실패 뒤 이어 쓰거나 다시 보낼 수 없었다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, { kind: "product", question_ref: await uploadMockText(client, "배포 대상 환경은?"), options: [] });
  seedStore({ missions: [mission], decisions: [decision] });
  client.artifactBegin = vi.fn(async () => ({ upload_id: "upload-1", chunk_bytes: 4096 }));
  client.artifactWrite = vi.fn(async () => ({ next_offset: "12" }));
  client.artifactCommit = vi.fn(async () => ({ id: "artifact-answer", sha256: "0".repeat(64), bytes: "12", media_type: "text/plain; charset=utf-8" }));
  let fail!: (value: Error) => void;
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
  await flushAsync();
  const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
  setValue(field, "staging에 먼저 올려 주세요");
  field.focus();
  pressKey(field, "Enter", { ctrlKey: true });
  await flushAsync();
  expect(answer).toHaveBeenCalledTimes(1);
  expect(field.disabled).toBe(false);
  expect(field.readOnly).toBe(true);
  // 보내는 중 Ctrl+Enter를 또 눌러도 두 번 보내지 않는다.
  pressKey(field, "Enter", { ctrlKey: true });
  await flushAsync();
  expect(answer).toHaveBeenCalledTimes(1);
  fail(new Error("socket closed"));
  await flushAsync();
  expect(field.readOnly).toBe(false);
  expect(field.value).toBe("staging에 먼저 올려 주세요");
  expect(document.activeElement).toBe(field);
  ui.unmount();
});

it("보내기·선택지 단추로 보낸 뒤 실패하면 그 단추로 초점을 돌려준다 — 보내는 동안 비활성이 되며 브라우저가 초점을 빼, Enter로 다시 보낼 수 없었다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const questionRef = await uploadMockText(client, "배포 대상 환경은?");
  client.artifactBegin = vi.fn(async () => ({ upload_id: "upload-1", chunk_bytes: 4096 }));
  client.artifactWrite = vi.fn(async () => ({ next_offset: "12" }));
  client.artifactCommit = vi.fn(async () => ({ id: "artifact-answer", sha256: "0".repeat(64), bytes: "12", media_type: "text/plain; charset=utf-8" }));
  let fail!: (value: Error) => void;
  vi.spyOn(client, "missionDecisionAnswer").mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  const press = async (button: HTMLButtonElement) => {
    button.focus();
    click(button);
    await flushAsync();
    // 브라우저는 초점이 있던 단추가 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않고 비활성 단추의 blur()도
    // 무시하므로, 잠깐 둔 칸에 초점을 줬다 지워 초점을 문서로 떨어뜨린다.
    expect(button.disabled).toBe(true);
    const sink = document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
    expect(document.activeElement).toBe(document.body);
    fail(new Error("socket closed"));
    await flushAsync();
  };
  for (const options of [[], [{ id: "keep", label: "Keep" }, { id: "breaking", label: "Break" }]]) {
    const decision = fakeDecision(mission.id, { kind: "product", question_ref: questionRef, options });
    seedStore({ missions: [mission], decisions: [decision] });
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    await flushAsync();
    if (options.length === 0) setValue(ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!, "staging에 먼저 올려 주세요");
    const button = ui.container.querySelector<HTMLButtonElement>(options.length === 0 ? "[data-testid=decision-text-send]" : "[data-testid=decision-option]")!;
    await press(button);
    expect(ui.container.querySelector("[role=alert]")).not.toBeNull();
    expect(document.activeElement).toBe(button);
    ui.unmount();
  }
});

it("오류 알림의 다시 시도도 실패하면 새 알림의 다시 시도로 초점을 옮긴다 — 누른 단추가 보내는 동안 사라져 초점이 문서로 빠졌다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, { kind: "product", question_ref: await uploadMockText(client, "배포 대상 환경은?"), options: [] });
  seedStore({ missions: [mission], decisions: [decision] });
  client.artifactBegin = vi.fn(async () => ({ upload_id: "upload-1", chunk_bytes: 4096 }));
  client.artifactWrite = vi.fn(async () => ({ next_offset: "12" }));
  client.artifactCommit = vi.fn(async () => ({ id: "artifact-answer", sha256: "0".repeat(64), bytes: "12", media_type: "text/plain; charset=utf-8" }));
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockRejectedValue(new RpcClientError("INTERNAL", "socket closed"));
  const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
  await flushAsync();
  setValue(ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!, "staging에 먼저 올려 주세요");
  click(ui.container.querySelector("[data-testid=decision-text-send]")!);
  await flushAsync();
  const retry = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-error-action][data-action=retry]")!;
  retry.focus();
  click(retry);
  await flushAsync();
  expect(answer).toHaveBeenCalledTimes(2);
  expect(retry.isConnected).toBe(false);
  const next = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-error-action][data-action=retry]");
  expect(next).not.toBeNull();
  expect(document.activeElement).toBe(next);
  ui.unmount();
});

it.each(["성공", "실패"])("답변 전송 중 결정 패널을 다시 열어도 중복 요청 없이 결과를 반영한다 (%s)", async outcome => {
  const client = installMockClient();
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, { kind: "product", options: [], question_ref: await uploadMockText(client, "배포 환경은?") });
  seedStore({ missions: [mission], decisions: [decision] });
  client.artifactBegin = vi.fn(async () => ({ upload_id: "upload-1", chunk_bytes: 4096 }));
  client.artifactWrite = vi.fn(async () => ({ next_offset: "7" }));
  client.artifactCommit = vi.fn(async () => ({ id: "answer", sha256: "0".repeat(64), bytes: "7", media_type: "text/plain; charset=utf-8" }));
  const result = { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
  let finish!: () => void;
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(result)
    .mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "성공" ? resolve(result) : reject(new Error("socket closed"));
    }));
  const open = async () => {
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    await flushAsync();
    return { ...ui, field: ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")! };
  };
  const first = await open();
  setValue(first.field, "staging");
  pressKey(first.field, "Enter", { ctrlKey: true });
  await flushAsync();
  first.unmount();
  const reopened = await open();
  try {
    expect(reopened.field.value).toBe("staging");
    expect.soft(reopened.field.readOnly).toBe(true);
    pressKey(reopened.field, "Enter", { ctrlKey: true });
    await flushAsync();
    expect.soft(client.artifactBegin).toHaveBeenCalledTimes(1);
    expect.soft(answer).toHaveBeenCalledTimes(1);
    finish();
    await flushAsync();
    expect(reopened.field.readOnly).toBe(false);
    if (outcome === "실패") {
      expect(reopened.field.value).toBe("staging");
      expect(reopened.container.querySelector("[data-testid=mission-error]")).not.toBeNull();
      pressKey(reopened.field, "Enter", { ctrlKey: true });
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(2);
    }
    expect(reopened.field.value).toBe("");
  } finally {
    reopened.unmount();
  }
});
