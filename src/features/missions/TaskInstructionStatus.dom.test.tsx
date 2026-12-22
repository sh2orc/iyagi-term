import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RunDetail } from "./RunDetail";
import { applyConnection, resetMissionConnectionForTests } from "./missionConnection";
import { useMissionUiStore } from "./uiStore";
import {
  click, compatibleBinding, fakeDecision, fakeMessage, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient,
  pressKey, renderUi, resetAllMissionState, seedStore, setValue, uploadMockText,
} from "./testSupport";

beforeEach(() => { resetAllMissionState(); resetMissionConnectionForTests(); });

it("이전 실행이나 교체된 지시의 바로가기를 열어도 다른 실패 원문을 대신 불러오지 않는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  const failed = fakeMessage(mission.id, "user", { target_task_id: task.id, run_id: run.id, delivery: "rejected",
    body_ref: await uploadMockText(client, "처음 보낸 지시") });
  const replacement = fakeMessage(mission.id, "user", { target_task_id: task.id, run_id: run.id, delivery: "unknown",
    supersedes_message_id: failed.id, body_ref: await uploadMockText(client, "이후 교체한 지시") });
  seedStore({ missions: [mission], tasks: [task], runs: [run], messages: [failed, replacement] });
  const read = vi.spyOn(client, "artifactRead");
  const detail = (messageId: string, runId: string) => <RunDetail mission={mission} task={task} detailTab="changes"
    onDetailTabChange={vi.fn()} revealComposer deliveryTarget={{ messageId, runId, review: true }} />;
  const view = renderUi(detail(failed.id, run.id));
  try {
    await flushAsync();
    expect(view.container.querySelector(".task-instruction-review")).toBeNull();
    view.rerender(detail(replacement.id, "previous"));
    await flushAsync();
    expect(view.container.querySelector(".task-instruction-review")).toBeNull();
    expect(read.mock.calls.some(([p]) => [failed.body_ref.id, replacement.body_ref.id].includes(p.artifact_id))).toBe(false);
    view.rerender(detail(replacement.id, run.id));
    await flushAsync(5);
    expect(view.container.querySelector(".team-original")?.textContent).toBe("이후 교체한 지시");
    // AI Office keeps revealComposer set while a draft is visible.
    view.rerender(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={vi.fn()} revealComposer />);
    click(view.container.querySelector(".task-review-toggle"));
    expect(view.container.querySelector(".task-instruction-review")).not.toBeNull();
    click(view.container.querySelector(".task-review-toggle"));
    expect(view.container.querySelector(".task-instruction-review")).toBeNull();
  } finally { view.unmount(); client.dispose(); }
});

it("추가 지시에 현재 실행의 전달 시점과 전송 기록을 표시하고 다른 담당과 결정 답변은 제외한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running", {
    binding_snapshot: { ...compatibleBinding(), effort: "high" }, requested_model: "live-model",
  });
  const target = { target_task_id: task.id, run_id: run.id };
  const body = await uploadMockText(client, "메뉴를 먼저 검토하세요.");
  const last = fakeMessage(mission.id, "user", { ...target, body_ref: body, delivery: "unknown" });
  const later = { delivery: "rejected" as const, created_at: "2026-09-13T01:05:00.000Z" };
  const other = fakeMessage(mission.id, "user", { ...later, target_task_id: "another-task" });
  const answer = fakeMessage(mission.id, "user", { ...target, ...later });
  const decision = fakeDecision(mission.id, { state: "answered", answer_message_id: answer.id });
  seedStore({ missions: [mission], tasks: [task], runs: [run], messages: [other, answer, last], decisions: [decision] });
  useMissionUiStore.setState({ showFleetOutput: false });
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={vi.fn()} />);
  const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
  try {
    click(ui.container.querySelector("[data-testid=instruct-toggle]"));
    await flushAsync();
    const hint = ui.container.querySelector("[data-testid=task-delivery-hint]")!;
    expect(hint.textContent).toBe(t("missions.talk.now"));
    expect(document.activeElement).toBe(field());
    expect(field().getAttribute("aria-describedby")).toContain(hint.id);
    expect(ui.container.querySelector("[data-testid=task-recipient]")?.textContent).toContain("Codex · live-model · Effort high");
    expect(ui.container.querySelector(".task-review-toggle")?.textContent).toBe(t("missions.office.reviewHidden", { count: 1 }));
    setValue(field(), "다음 지시 초안");
    const receipt = ui.container.querySelector(".receipt-toggle")!;
    click(receipt);
    await flushAsync();
    expect(read.mock.calls.some(([p]) => p.artifact_id === body.id)).toBe(false);
    expect(ui.container.querySelector(".receipt-reveal")).not.toBeNull();
    click(ui.container.querySelector(".receipt-review"));
    await flushAsync(5);
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("메뉴를 먼저 검토하세요.");
    expect(field()).toBeNull();
    click(ui.container.querySelector("[data-testid=message-replace-open]"));
    const correction = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=message-replacement-body]")!;
    setValue(correction, "이전 지시 수정");
    pressKey(correction, "Escape", { isComposing: true });
    expect(correction.isConnected).toBe(true);
    pressKey(correction, "Escape");
    expect(document.activeElement).toBe(receipt);
    expect(field().value).toBe("다음 지시 초안");
    expect(send).not.toHaveBeenCalled();
    act(() => seedStore({ messages: [{ ...last, delivery: "delivered" }] }));
    expect(ui.container.querySelector(".task-review-toggle")).toBeNull();
    expect(receipt.querySelector("[data-delivery=delivered]")).not.toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it("다음 실행을 기다리는 지시만 표시하고 실행 교체와 연결 끊김에도 초안을 유지한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "ready");
  const message = fakeMessage(mission.id, "user", { target_task_id: task.id, delivery: "queued",
    body_ref: await uploadMockText(client, "새 화면을 살펴보세요.") });
  seedStore({ missions: [mission], tasks: [task], messages: [message] });
  const detail = (item: typeof task) =>
    <RunDetail mission={mission} task={item} detailTab="changes" onDetailTabChange={vi.fn()} />;
  const ui = renderUi(detail(task));
  try {
    click(ui.container.querySelector("[data-testid=instruct-toggle]"));
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=task-delivery-hint]")?.textContent).toBe(t("missions.talk.next"));
    const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
    setValue(field, "검토 후 보고");
    click(ui.container.querySelector(".receipt-toggle"));
    expect(ui.container.querySelector(".receipt-history")?.textContent).toContain(t("missions.talk.waitingAssignment"));
    const active = { ...task, state: "running" as const };
    const run = fakeRun(mission.id, active, "running");
    const approval = fakeDecision(mission.id, { kind: "approval", requesting_run_id: run.id, affected_task_ids: [task.id] });
    act(() => seedStore({ tasks: [active], runs: [run], messages: [{ ...message, run_id: run.id }], decisions: [approval] }));
    ui.rerender(detail(active));
    expect(ui.container.querySelector(".receipt-history")).toBeNull();
    expect(ui.container.querySelector("[data-testid=task-delivery-hint]")?.textContent).toBe(t("missions.talk.separateApproval"));
    click(ui.container.querySelector(".receipt-toggle"));
    expect(ui.container.querySelector(".receipt-history")?.textContent).toContain(t("missions.talk.waitingAcceptance"));
    act(() => applyConnection("disconnected", 1));
    expect(ui.container.querySelector(".receipt-history")).toBeNull();
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")?.disabled).toBe(true);
    expect(field.value).toBe("검토 후 보고");
    expect(ui.container.querySelector("[data-testid=composer-offline]")).not.toBeNull();
  } finally { ui.unmount(); client.dispose(); resetMissionConnectionForTests(); }
});
