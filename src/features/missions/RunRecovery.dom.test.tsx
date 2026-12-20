import { act } from "react";
import { compatibleBinding } from "./testSupport";
import { beforeEach, expect, it, vi } from "vitest";
import { RunDetail } from "./RunDetail";
import { DecisionPanel } from "./DecisionPanel";
import { RecoveryNotice } from "./RecoveryNotice";
import { newBinding } from "./configuration";
import { useI18nStore, t } from "../../i18n";
import { click, fakeDecision, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

it.each([false, true])("질문을 반환한 Codex 실행은 구현 성공으로 표시하지 않고 그 질문을 연다 (오피스 %s)", office => {
  installMockClient();
  const mission = fakeMission();
  const binding = compatibleBinding();
  const task = fakeTask(mission.id, "awaiting_input", { binding_id: binding.id, attempt_count: 3 });
  const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: binding });
  task.active_run_id = null;
  const decision = fakeDecision(mission.id, { requesting_run_id: run.id, affected_task_ids: [task.id] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const open = vi.fn();
  const ui = renderUi(<RunDetail mission={mission} task={task} office={office} detailTab="activity"
    onDetailTabChange={vi.fn()} onOpenQuestion={open} />);
  try {
    expect(ui.container.querySelector("[data-testid=detail-run-state]")?.textContent).toBe(t("missions.detail.questionReturned"));
    expect(ui.container.querySelector("[data-testid=task-reassign]")).toBeNull();
    click(ui.container.querySelector("[data-testid=detail-answer-question]"));
    expect(open).toHaveBeenCalledWith(decision.id);
  } finally { ui.unmount(); }
});

it.each([false, true])("같은 실행의 남은 승인만 순서대로 열고 이전 실행의 요청은 제외한다 (오피스 %s)", office => {
  installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  const first = fakeDecision(mission.id, { kind: "approval", affected_task_ids: [task.id], requesting_run_id: run.id });
  const second = { ...first, id: "second", created_at: "2026-10-01T00:00:00.000Z" };
  const stale = { ...first, id: "earlier", requesting_run_id: "previous-run" };
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [stale, second, first] });
  const open = vi.fn();
  const ui = renderUi(<RunDetail mission={mission} task={task} office={office} detailTab="activity"
    onDetailTabChange={vi.fn()} onOpenQuestion={open} />);
  const button = () => ui.container.querySelector("[data-testid=detail-answer-question]");
  try {
    expect(button()?.textContent).toBe(t("missions.talk.reviewApproval"));
    click(button());
    act(() => seedStore({ decisions: [{ ...first, state: "answered" }] }));
    click(button());
    expect(open.mock.calls).toEqual([[first.id], [second.id]]);
    act(() => seedStore({ decisions: [{ ...second, state: "answered" }] }));
    expect(button()).toBeNull();
    expect(ui.container.querySelector("[data-testid=detail-run-state]")?.textContent).toBe(t("missions.runState.running"));
  } finally { ui.unmount(); }
});

it.each([false, true])("실행 중에도 차단 질문을 먼저 열고 응답 후 남은 승인을 연결한다 (오피스 %s)", async office => {
  installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  const owner = { affected_task_ids: [task.id], requesting_run_id: run.id };
  const approval = fakeDecision(mission.id, { ...owner, kind: "approval" });
  const question = fakeDecision(mission.id, {
    ...owner, kind: "product", blocking: true, created_at: "2026-10-01T00:00:00.000Z",
  });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [approval, question] });
  const open = vi.fn();
  const ui = renderUi(<RunDetail mission={mission} task={task} office={office} detailTab="activity"
    onDetailTabChange={vi.fn()} onOpenQuestion={open} />);
  const button = () => ui.container.querySelector("[data-testid=detail-answer-question]");
  try {
    expect(ui.container.querySelector("[data-testid=detail-run-state]")?.textContent).toBe(t("missions.runState.awaitingInput"));
    click(button());
    act(() => seedStore({ decisions: [{ ...question, state: "answered" }] }));
    expect(button()?.textContent).toBe(t("missions.talk.reviewApproval"));
    click(button());
    expect(open.mock.calls).toEqual([[question.id], [approval.id]]);
  } finally { ui.unmount(); }
});

it.each([false, true])("답변 전 재배정하면 이전 질문 기록과 다음 모델을 구분한다 (오피스 %s)", async office => {
  const client = installMockClient();
  const mission = fakeMission();
  const binding = { ...compatibleBinding(), model_id: "assigned-codex" };
  const task = fakeTask(mission.id, "awaiting_input", { binding_id: binding.id });
  const run = fakeRun(mission.id, task, "succeeded", {
    binding_snapshot: newBinding("claude"), requested_model: "previous-claude",
  });
  task.active_run_id = null;
  const question = fakeDecision(mission.id, { requesting_run_id: run.id, affected_task_ids: [task.id] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [question] });
  const open = vi.fn();
  const ui = renderUi(<RunDetail mission={mission} task={task} office={office}
    officeAssignment={office ? binding : undefined} detailTab="activity" onDetailTabChange={vi.fn()} onOpenQuestion={open} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=detail-model]")?.textContent).toBe(binding.model_id);
    expect(ui.container.querySelector("[data-testid=question-history]")?.textContent).toContain("previous-claude");
    click(ui.container.querySelector("[data-testid=detail-answer-question]"));
    expect(open).toHaveBeenCalledWith(question.id);
  } finally { ui.unmount(); }
});

it("모델 변경 후 다음 실행을 기다릴 때 이전 Claude 실패를 현재 배정으로 표시하지 않는다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const binding = { ...compatibleBinding(), model_id: "new-codex" };
  const task = fakeTask(mission.id, "ready", { binding_id: binding.id, attempt_count: 1 });
  const run = fakeRun(mission.id, task, "failed", {
    binding_snapshot: newBinding("claude"), requested_model: "old-claude", failure_code: "AUTH_REQUIRED",
  });
  task.active_run_id = null;
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={vi.fn()} />);
  try {
    const model = () => ui.container.querySelector("[data-testid=detail-model]")?.textContent;
    expect(model()).not.toBe("old-claude");
    await flushAsync();
    expect(model()).toBe(binding.model_id);
    expect(ui.container.querySelector("[data-testid=auth-recovery]")).toBeNull();
  } finally { ui.unmount(); }
});

// 시도 횟수 상한은 없어졌다. 현재 횟수만 보이고 "n/상한" 표기는 남지 않아야 한다.
const attemptText = (language: "ko" | "en", n: number) => new RegExp(`${language === "ko" ? "시도" : "attempt"} ${n}(?![\\d/])`);

it("실패한 작업의 재시도 요청 중 중복을 막고 미션이 실패하면 오류의 재시도도 거둔다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ state: "running", phase: "implementing" });
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  let reject!: (cause: unknown) => void;
  const control = vi.spyOn(client, "missionTaskControl")
    .mockImplementationOnce(() => new Promise<never>((_, fail) => { reject = fail; }))
    .mockRejectedValue({ code: "DAEMON_UNAVAILABLE", message: "timeout" });
  const view = (current: typeof mission) =>
    <RunDetail mission={current} task={task} detailTab="activity" onDetailTabChange={() => undefined} />;
  const ui = renderUi(view(mission));
  const retry = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")!;
  const errorRetry = () => ui.container.querySelector<HTMLButtonElement>('[data-testid=mission-error-action][data-action="retry"]');
  try {
    expect(retry().disabled).toBe(false);
    click(retry());
    expect(retry().disabled).toBe(true);
    click(retry());
    expect(control).toHaveBeenCalledTimes(1);
    await act(async () => reject({ code: "DAEMON_UNAVAILABLE", message: "timeout" }));
    expect(retry().disabled).toBe(false);
    expect(errorRetry()).not.toBeNull();

    const failed = { ...mission, state: "failed" as const, revision: "6" };
    act(() => seedStore({ missions: [failed] }));
    ui.rerender(view(failed));
    expect(retry().disabled).toBe(true);
    const stale = errorRetry();
    if (stale) click(stale);
    expect(control).toHaveBeenCalledTimes(1);
    expect(stale).toBeNull();
  } finally { ui.unmount(); }
});

it.each(["cancel", "retry"] as const)("%s 요청 실패 후 다시 시도는 같은 실행에만 적용된다", async action => {
  const client = installMockClient();
  const mission = fakeMission({ phase: "implementing" });
  const state = action === "cancel" ? "running" : "failed";
  const task = fakeTask(mission.id, state);
  const first = fakeRun(mission.id, task, state);
  if (state === "failed") task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [first] });
  const timeout = { code: "DAEMON_UNAVAILABLE", message: "timeout" };
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout)
    .mockResolvedValue({ mission_id: mission.id, revision: "8", event_seq: "8", entity_ids: [task.id] });
  const view = (current: typeof task) =>
    <RunDetail mission={mission} task={current} detailTab="activity" onDetailTabChange={() => undefined} />;
  const ui = renderUi(view(task));
  const issue = () => {
    click(ui.container.querySelector(`[data-testid=task-${action}]`));
    if (action === "cancel") click(ui.container.querySelector("[data-testid=task-cancel-confirm] button.danger"));
  };
  const retry = () => ui.container.querySelector('[data-testid=mission-error-action][data-action="retry"]');
  try {
    issue();
    const status = () => ui.container.querySelector('.mission-task-actions [role="status"]')?.textContent;
    expect(status()).toBe(t(action === "cancel" ? "missions.control.cancelPending" : "missions.detail.retryPending"));
    await flushAsync();
    expect(status()).toBeFalsy();
    expect(retry()).not.toBeNull();
    const label = t(action === "cancel" ? "missions.detail.actionCancel" : "missions.detail.actionRetry");
    const alert = retry()!.closest('[role="alert"]')!;
    expect(alert.textContent).toContain(t("missions.detail.controlFailed", { task: task.title, action: label }));
    expect(alert.textContent).toContain(t("missions.error.code.connection"));
    expect(retry()!.getAttribute("aria-label")).toContain(task.title);
    expect(retry()!.getAttribute("aria-label")).toContain(label);
    // 다른 할 일의 변경으로 미션 버전만 올랐다면 원래 요청을 다시 보낼 수 있다.
    act(() => seedStore({ missions: [{ ...mission, revision: "6" }] }));
    click(retry());
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(2);
    expect(control.mock.calls[1][0]).toMatchObject({ action, task_id: task.id, expected_revision: "6" });
    expect(retry()).not.toBeNull();

    // 같은 할 일이 다음 시도에서도 같은 상태가 됐지만 이전 실행의 요청은 끝났다.
    const next = { ...task, attempt_count: 2 };
    const second = fakeRun(mission.id, next, state);
    if (state === "failed") next.active_run_id = null;
    act(() => seedStore({ missions: [{ ...mission, revision: "7" }], tasks: [next],
      runs: [{ ...first, state: "failed" }, second] }));
    ui.rerender(view(next));
    expect(retry()).toBeNull();
    expect(control).toHaveBeenCalledTimes(2);
    issue();
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(3);
    expect(control.mock.calls[2][0]).toMatchObject({ action, task_id: task.id, expected_revision: "7" });
    expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
  } finally { ui.unmount(); }
});

it.each(["ko", "en"] as const)("%s 충돌 후보 제외는 기록 보존과 필수 대체 계획을 안내한다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission({ phase: "integrating" });
  const task = fakeTask(mission.id, "failed", { kind: "integrate", role: "integrator", active_run_id: null });
  const run = fakeRun(mission.id, task, "failed");
  const decision = fakeDecision(mission.id, { kind: "conflict", requesting_run_id: run.id, affected_task_ids: [task.id],
    options: [{ id: "exclude_candidate", label: "Host exclude" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [decision.id] });
  const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
  expect(handle.container.querySelector("[data-testid=integration-exclusion-note]")?.textContent).toBe(t("missions.integration.excludeNote"));
  const button = handle.container.querySelector("[data-testid=decision-option]")!;
  expect(button.textContent).toBe(t("missions.integration.exclude"));
  click(button); await flushAsync();
  expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "exclude_candidate", expected_revision: mission.revision });
  handle.unmount();
});

it.each(["ko", "en"] as const)("%s 취소한 필수 작업은 조건 보존 안내와 명시적 재시도를 제공한다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission({ phase: "implementing" });
  const task = fakeTask(mission.id, "cancelled", { required: true, active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  const retry = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [task.id] });
  const handle = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />);
  expect(handle.container.querySelector("[data-testid=required-cancelled-notice]")?.textContent).toBe(t("missions.detail.requiredCancelled"));
  const button = handle.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")!;
  expect(button.disabled).toBe(false);
  click(button); await flushAsync();
  expect(retry.mock.calls[0][0]).toMatchObject({ action: "retry", task_id: task.id, binding_id: null });
  handle.unmount();
});

it.each(["stopping", "pending-cleanup", "later-phase"])("취소 작업의 %s 상태에서는 재시도와 모델 변경을 막는다", mode => {
  installMockClient();
  const mission = fakeMission({ phase: mode === "later-phase" ? "reviewing" : "implementing" });
  const task = fakeTask(mission.id, "cancelled", { active_run_id: mode === "stopping" ? "owned-run" : null });
  const run = fakeRun(mission.id, task, mode === "pending-cleanup" ? "cancelled" : "stopping");
  if (mode === "later-phase") task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: mode !== "later-phase" ? [run] : [] });
  const handle = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />);
  expect(handle.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")?.disabled).toBe(true);
  expect(handle.container.querySelector<HTMLButtonElement>("[data-testid=task-reassign]")?.disabled).toBe(true);
  handle.unmount();
});

it.each(["ko", "en"] as const)("%s 불명 통합은 격리 결과를 보존하고 새 공간에서 재구성하도록 안내한다", async (language) => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission({ phase: "integrating" });
  const task = fakeTask(mission.id, "blocked", { kind: "integrate", role: "integrator", blocked_code: "outcome_unknown_ended", active_run_id: null });
  task.integration = { plan_ref: task.contract.objective_ref, step: { resolving: { conflict_run_id: "original-conflict" } } };
  const run = fakeRun(mission.id, task, "unknown");
  run.reconciliation_ref = run.context_ref;
  const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
    options: [{ id: "retry_reconciled_task", label: "Host retry" }, { id: "stop_reconciled_mission", label: "Host stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [decision.id] });
  const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
  const attempt = { task: task.title, attempt: task.attempt_count, limit: mission.policy.max_attempts_per_task };
  expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(t("missions.decision.situation.integrationRecovery", attempt));
  expect(handle.container.querySelector("[data-testid=decision-details]")?.textContent).toContain(t("missions.integration.recoveryQuestion", attempt));
  const button = handle.container.querySelector("[data-testid=decision-option]")!;
  expect(button.textContent).toBe(t("missions.integration.rebuild"));
  click(button); await flushAsync();
  expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "retry_reconciled_task" });
  handle.unmount();
});

it.each(["ko", "en"] as const)("%s 통합 담당과 충돌 해결 요청을 표시하고 실행 없이 담당만 변경한다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const binding = { ...compatibleBinding(), label: "Assigned integrator", model_id: "integrator-model" };
  const replacement = { ...compatibleBinding(), label: "Replacement integrator", model_id: "replacement-model" };
  client.bindingList = vi.fn(async () => ({ bindings: [binding, replacement] }));
  const mission = fakeMission({ phase: "integrating" });
  mission.policy.allowed_binding_ids = [binding.id, replacement.id];
  const task = fakeTask(mission.id, "failed", { kind: "integrate", role: "integrator", binding_id: binding.id, active_run_id: null });
  task.integration = { plan_ref: task.contract.objective_ref, step: "automatic" };
  const run = fakeRun(mission.id, task, "failed"); run.binding_snapshot = null; run.requested_model = null;
  const decision = fakeDecision(mission.id, { kind: "conflict", requesting_run_id: run.id, affected_task_ids: [task.id],
    options: [{ id: "resolve_and_reintegrate", label: "Host resolution" }, { id: "stop_mission", label: "Host stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [task.id] });
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [decision.id] });
  const handle = renderUi(<><RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />
    <DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} /></>);
  await flushAsync();
  expect(handle.container.querySelector("[data-testid=integration-assignment]")?.textContent).toContain("Assigned integrator · integrator-model");
  expect(handle.container.querySelector("[data-testid=detail-model]")?.textContent).toBe(t("missions.detail.noModel"));
  expect((handle.container.querySelector("[data-testid=task-retry]") as HTMLButtonElement).disabled).toBe(true);
  click(handle.container.querySelector("[data-testid=task-reassign]")!); await flushAsync();
  click([...handle.container.querySelectorAll("[data-testid=reassign-picker] button")].find(b => b.textContent?.includes(replacement.label))!);
  await flushAsync();
  expect(control.mock.calls[0][0]).toMatchObject({ action: "reassign", task_id: task.id, binding_id: replacement.id });
  expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(t("missions.decision.situation.conflict"));
  expect(handle.container.querySelector("[data-testid=decision-details]")?.textContent).toContain(t("missions.integration.question"));
  click([...handle.container.querySelectorAll("[data-testid=decision-option]")].find(b => b.textContent === t("missions.integration.resolve"))!);
  await flushAsync();
  expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "resolve_and_reintegrate" });
  handle.unmount();
});

it("자동 통합 충돌의 결정을 기다리는 동안 같은 입력의 재시도를 막는다", () => {
  installMockClient();
  const mission = fakeMission({ phase: "integrating" });
  const task = fakeTask(mission.id, "failed", { kind: "integrate", role: null, binding_id: null, active_run_id: null });
  const run = fakeRun(mission.id, task, "failed");
  run.binding_snapshot = null;
  const decision = fakeDecision(mission.id, { kind: "conflict", requesting_run_id: run.id, affected_task_ids: [task.id] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const handle = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />);
  expect((handle.container.querySelector("[data-testid='task-retry']") as HTMLButtonElement).disabled).toBe(true);
  handle.unmount();
});

it.each(["ko", "en"] as const)("%s 취소한 자동 통합은 명시적으로 재시도하며 모델/지시 입력을 제공하지 않는다", async (language) => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission({ phase: "integrating" });
  const task = fakeTask(mission.id, "cancelled", { kind: "integrate", role: null, binding_id: null, active_run_id: null });
  const run = fakeRun(mission.id, task, "cancelled");
  task.active_run_id = null;
  run.binding_snapshot = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const retry = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [task.id] });
  const handle = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />);
  expect(handle.container.querySelector("[data-testid='integration-instructions']")?.textContent).toBe(t("missions.detail.integrationInstructions"));
  expect(handle.container.querySelector("[data-testid='task-composer-input']")).toBeNull();
  expect(handle.container.querySelector("[data-testid='task-reassign']")).toBeNull();
  click(handle.container.querySelector("[data-testid='task-retry']")!);
  await flushAsync();
  expect(retry.mock.calls[0][0]).toMatchObject({ task_id: task.id, action: "retry", binding_id: null });
  handle.unmount();
});

it.each(["ko", "en"] as const)("%s 종료 증거와 명시적 새 시도 선택을 표시한다", async (language) => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended", active_run_id: null });
  const run = fakeRun(mission.id, task, "unknown");
  run.reconciliation_ref = run.context_ref;
  const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
    options: [{ id: "retry_reconciled_task", label: "Host retry" }, { id: "stop_reconciled_mission", label: "Host stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [decision.id] });
  const handle = renderUi(<><RecoveryNotice run={run} /><DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} /></>);
  expect(handle.container.querySelector("[data-testid='recovery-notice-line']")?.textContent).toBe(t("missions.recovery.summary"));
  expect(handle.container.querySelector("[data-testid='recovery-notice']")?.textContent).toContain(t("missions.recovery.ended"));
  expect(handle.container.querySelector("[data-testid='decision-question']")?.textContent).toMatch(attemptText(language, task.attempt_count));
  const buttons = handle.container.querySelectorAll("[data-testid='decision-option']");
  expect(buttons[0].textContent).toBe(t("missions.recovery.retry"));
  expect(buttons[1].textContent).toBe(t("missions.recovery.stop"));
  click(buttons[0]);
  await flushAsync();
  expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "retry_reconciled_task", expected_revision: mission.revision });
  handle.unmount();
});

it("종료 미확인 안내를 표시하고 확인된 실행에서만 모델을 변경한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended", active_run_id: null });
  const run = fakeRun(mission.id, task, "unknown");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  let handle = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={() => undefined} />);
  expect(handle.container.querySelector("[data-testid='recovery-notice-line']")?.textContent).toBe(t("missions.notice.recoveryUnconfirmed"));
  expect(handle.container.querySelector("[data-testid='recovery-notice']")?.textContent).toContain(t("missions.recovery.unconfirmed"));
  expect((handle.container.querySelector("[data-testid='task-reassign']") as HTMLButtonElement).disabled).toBe(true);
  handle.unmount();
  run.reconciliation_ref = run.context_ref;
  const binding = { ...compatibleBinding(), label: "Recovered connection" };
  mission.policy.allowed_binding_ids = [binding.id];
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [task.id] });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  handle = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={() => undefined} />);
  expect(handle.container.querySelector("[data-testid='task-retry']")).toBeNull();
  click(handle.container.querySelector("[data-testid='task-reassign']")!);
  await flushAsync();
  click([...handle.container.querySelectorAll("[data-testid='reassign-picker'] button")].find(b => b.textContent?.includes(binding.label))!);
  await flushAsync();
  expect(control.mock.calls[0][0]).toMatchObject({ action: "reassign", binding_id: binding.id });
  handle.unmount();
});

it.each(["model", "default"])("모델 선택과 기본 재시도를 연달아 눌러도 첫 요청만 보낸다 (%s 먼저)", async first => {
  const client = installMockClient();
  const binding = compatibleBinding();
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [binding.id];
  const task = fakeTask(mission.id, "failed");
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const control = vi.spyOn(client, "missionTaskControl").mockImplementation(async () => {
    await pending;
    return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [task.id] };
  });
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={() => {}} />);
  try {
    click(ui.container.querySelector("[data-testid=task-reassign]"));
    await flushAsync();
    const model = ui.container.querySelector<HTMLButtonElement>("[data-testid=reassign-picker] button")!;
    const retry = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")!;
    const [start, other] = first === "model" ? [model, retry] : [retry, model];
    click(start);
    click(other);
    expect(control).toHaveBeenCalledTimes(1);
    expect(control.mock.calls[0][0]).toMatchObject({ action: "retry", binding_id: first === "model" ? binding.id : null });
    expect(other.disabled).toBe(true);
    await act(async () => finish());
    expect(retry.disabled).toBe(false);
  } finally {
    ui.unmount();
  }
});

it("모델 변경 후 재시도는 허용된 모델만 표시하고 한 요청으로 저장한다", async () => {
  const client = installMockClient();
  const binding = { ...compatibleBinding(), label: "Recovery model", model_id: "replacement" };
  const outside = { ...compatibleBinding(), label: "Outside policy" };
  const disabled = { ...newBinding(), enabled: false, label: "Disabled model" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [binding.id, disabled.id];
  const task = fakeTask(mission.id, "failed");
  const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", ended_at: "2026-09-15T00:00:00.000Z" });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  client.bindingList = vi.fn(async () => ({ bindings: [binding, outside, disabled] }));
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [task.id] });
  const handle = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={() => undefined} />);
  click(handle.container.querySelector("[data-testid='task-reassign']")!);
  await flushAsync();
  const picker = handle.container.querySelector("[data-testid='reassign-picker']")!;
  expect(picker.textContent).toContain("Recovery model");
  expect(picker.textContent).not.toContain("Outside policy");
  expect(picker.textContent).not.toContain("Disabled model");
  click([...picker.querySelectorAll("button")].find((b) => b.textContent?.includes("Recovery model"))!);
  await flushAsync();
  expect(control).toHaveBeenCalledTimes(1);
  expect(control.mock.calls[0][0]).toMatchObject({ mission_id: mission.id, task_id: task.id,
    action: "retry", binding_id: binding.id, expected_revision: mission.revision });
  expect(handle.container.querySelector("[role='alert']")).toBeNull();
  handle.unmount();
});

it.each(["unknown", "interrupted", "running"] as const)("소유 실행이 %s이면 모델 변경과 재시도를 막는다", (state) => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const run = fakeRun(mission.id, task, state);
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const handle = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={() => undefined} />);
  expect((handle.container.querySelector("[data-testid='task-reassign']") as HTMLButtonElement).disabled).toBe(true);
  expect((handle.container.querySelector("[data-testid='task-retry']") as HTMLButtonElement).disabled).toBe(true);
  expect(handle.container.querySelector("[data-testid='detail-elapsed']")?.textContent).toBe("0:01:00");
  // 저장 시각 설명은 활성 시간 옆 설명 아이콘(툴팁)으로만 둔다.
  expect(handle.container.querySelector("[data-testid='detail-saved-note']")?.getAttribute("title")).toBe(t("missions.time.savedNote"));
  expect(handle.container.textContent).not.toContain(t("missions.time.savedNote"));
  handle.unmount();
});

it.each(["succeeded", "superseded"] as const)("%s 작업을 재시도 가능한 실패로 표시하지 않는다", (state) => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, state);
  seedStore({ missions: [mission], tasks: [task] });
  const handle = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={() => undefined} />);
  expect(handle.container.querySelector("[data-testid='task-retry']")).toBeNull();
  expect((handle.container.querySelector("[data-testid='task-reassign']") as HTMLButtonElement).disabled).toBe(true);
  handle.unmount();
});

it.each(["ko", "en"] as const)("%s 실패 결정에 원인·시도 한도·복구 선택지를 표시한다", async (language) => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { title: "Prepare deployment" });
  const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED" });
  const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
    options: [{ id: "retry_failed_task", label: "Host retry" }, { id: "stop_failed_mission", label: "Host stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [decision.id] });
  const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
  const question = handle.container.querySelector("[data-testid='decision-question']")!.textContent;
  expect(question).toContain("Prepare deployment");
  expect(question).toContain(t("missions.blocked.authRequired"));
  expect(question).toMatch(attemptText(language, task.attempt_count));
  // 원문 code와 긴 복구 안내는 자세히 안에만 둔다.
  expect(question).not.toContain("AUTH_REQUIRED");
  expect(handle.container.querySelector("[data-testid='decision-details']")?.textContent).toContain("AUTH_REQUIRED");
  const buttons = handle.container.querySelectorAll("[data-testid='decision-option']");
  expect(buttons[0].textContent).toBe(t("missions.decision.retryFailedTask"));
  expect(buttons[1].textContent).toBe(t("missions.decision.stopFailedMission"));
  click(buttons[0]);
  await flushAsync();
  expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "retry_failed_task" });
  handle.unmount();
});


it.each(["ko", "en"] as const)("%s 관찰 기반 종료 범위를 상세와 재시도 결정에 표시한다", (language) => {
  useI18nStore.setState({ language });
  installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended" });
  const run = fakeRun(mission.id, task, "unknown", { exec_id: "owned-exec" });
  run.reconciliation_ref = run.context_ref;
  const exec = { id: run.exec_id!, mission_id: mission.id, run_id: run.id, state: "exited" as const,
    identity: null, group_kind: "observed_tree" as const, group_reference: "private-observer", group_identity: null,
    resource_policy: newBinding().resource_policy, launch_manifest_ref: run.context_ref, owner_daemon_id: "previous-owner",
    started_at: run.started_at, ended_at: "2026-09-16T00:00:00Z", exit_code: null };
  const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
    options: [{ id: "retry_reconciled_task", label: "retry" }, { id: "stop_reconciled_mission", label: "stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], execs: [exec], decisions: [decision] });
  let handle = renderUi(<><RecoveryNotice run={run} /><DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} /></>);
  const notices = handle.container.querySelectorAll("[data-testid='recovery-coverage-notice']");
  expect(notices).toHaveLength(2);
  for (const notice of notices) {
    expect(notice.querySelector("[data-testid='recovery-coverage-notice-line']")?.textContent).toBe(t("missions.notice.recoveryCoverage"));
    expect(notice.textContent).toContain(t("missions.recovery.observedCoverage"));
  }
  handle.unmount();
  seedStore({ execs: [{ ...exec, mission_id: "another-mission" }] });
  handle = renderUi(<RecoveryNotice run={run} />);
  expect(handle.container.querySelector("[data-testid='recovery-coverage-notice']")).toBeNull();
  handle.unmount();
  seedStore({ execs: [{ ...exec, group_kind: "cgroup" }] });
  handle = renderUi(<RecoveryNotice run={run} />);
  expect(handle.container.querySelector("[data-testid='recovery-coverage-notice']")).toBeNull();
  handle.unmount();
});
