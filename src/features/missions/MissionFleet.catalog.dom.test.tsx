import { act } from "react";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { newBinding } from "./configuration";
import { InspectorExecutionCounts } from "./MissionFleet";
import { notifyBindingEdited } from "./usePendingBinding";
import {
  click,
  fakeDecision,
  fakeMission,
  fakeRun,
  fakeTask,
  flushAsync,
  installMockClient,
  renderUi,
  resetAllMissionState,
  uploadMockText,
} from "./testSupport";

it.each([false, true])("통합 관제 검사기는 배정 모델 조회에 실패하면 안내하고 배정 정보만 다시 읽는다 · 같은 연결 %s", async sameId => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ open_decision_count: 1 });
  const after = { ...newBinding("codex"), model_id: "next-codex" };
  const task = fakeTask(mission.id, "awaiting_input", { title: "API", binding_id: after.id, attempt_count: 2 });
  const failed = fakeRun(mission.id, task, "failed", {
    binding_snapshot: newBinding("claude"), failure_code: "AUTH_REQUIRED", attempt: 1,
  });
  const before = sameId ? { ...after, model_id: "original-model" } : newBinding("claude");
  const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: before, attempt: 2 });
  task.active_run_id = null;
  const question = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id,
    question_ref: await uploadMockText(client, "Claude 인증을 복원할까요?") });
  const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, snapshot_id: "snap", at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission", value: mission }, { kind: "decision", value: question },
      { kind: "task", value: task }, { kind: "run", value: run }, { kind: "run", value: failed },
    ],
  });
  // 첫 조회만 실패한다 — 다시 읽으면 배정 모델이 보인다.
  const read = vi.spyOn(client, "bindingList")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ bindings: [after] });
  const open = vi.fn();
  const ui = renderUi(<aside className="fleet-inspector" tabIndex={-1}>
    <InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same" showOutput={false} onDecision={open} />
  </aside>);
  const decision = () => ui.container.querySelector<HTMLButtonElement>(".fleet-open-decision")!;
  const notice = () => ui.container.querySelector<HTMLElement>(".mission-catalog-error");
  const afterReply = (model: string) => t("missions.talk.afterReply", { model });
  try {
    await flushAsync(12);
    // 실패한 조회를 이전 실행의 모델로 메우지 않는다.
    expect(decision().textContent).toContain(afterReply(t("missions.office.modelUnknown")));
    expect(notice()?.textContent).toContain(t("missions.office.catalogError"));
    const snapshots = snapshot.mock.calls.length;
    const retry = notice()!.querySelector<HTMLButtonElement>("button")!;
    expect(retry.textContent).toBe(t("missions.detail.refreshBindings"));
    act(() => retry.focus());
    click(retry);
    await flushAsync(12);
    expect(read).toHaveBeenCalledTimes(2);
    expect(snapshot).toHaveBeenCalledTimes(snapshots);
    expect(decision().textContent).toContain(afterReply("Codex · next-codex"));
    expect(notice()).toBeNull();
    expect(open).not.toHaveBeenCalled();
    // 다시 읽는 동안 단추가 사라져도 초점은 검사기 안에 남는다.
    expect(document.activeElement).toBe(ui.container.querySelector(".fleet-inspector"));
    read.mockResolvedValue({ bindings: [{ ...after, enabled: false }] });
    act(() => notifyBindingEdited(client, after.id));
    await flushAsync();
    expect(decision().querySelector(".reply-connection-off")?.textContent).toContain("Codex · next-codex");
    expect(decision().textContent).not.toContain(afterReply("Codex · next-codex"));
    expect(snapshot).toHaveBeenCalledTimes(snapshots);
    expect(open).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    client.dispose();
    resetAllMissionState();
  }
});
