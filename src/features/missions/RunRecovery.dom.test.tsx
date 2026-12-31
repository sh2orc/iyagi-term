import { act } from "react";
import { compatibleBinding, uploadMockText } from "./testSupport";
import { beforeEach, expect, it, vi } from "vitest";
import { AttemptRecord, RunDetail } from "./RunDetail";
import { MissionSettings } from "./MissionSettings";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { DecisionPanel } from "./DecisionPanel";
import { RecoveryNotice } from "./RecoveryNotice";
import { newBinding } from "./configuration";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { useI18nStore, t } from "../../i18n";
import { click, fakeDecision, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

it("로그와 결과가 없는 이전 시도도 해당 실패 원인만 표시하고 현재 실행으로 돌아오면 지운다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { attempt_count: 3 });
  const first = fakeRun(mission.id, task, "failed", { attempt: 1, failure_code: "INTERNAL", result_ref: null });
  const second = fakeRun(mission.id, task, "failed", { attempt: 2, failure_code: "MODEL_UNAVAILABLE", result_ref: null });
  const latest = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [first, second, latest] });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const ui = renderUi(<AttemptRecord task={task} runId={first.id} />);
  const reason = () => ui.container.querySelector("[data-testid=attempt-failure]")?.textContent;
  try {
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=activity-empty]")).not.toBeNull();
    expect(reason()).toContain(t("missions.detail.attemptInternal"));
    expect(reason()).toContain("INTERNAL");
    ui.rerender(<AttemptRecord task={task} runId={second.id} />);
    expect(reason()).toContain(t("missions.blocked.modelUnavailable"));
    expect(reason()).toContain("MODEL_UNAVAILABLE");
    expect(reason()).not.toContain("INTERNAL");
    ui.rerender(<AttemptRecord task={task} runId={latest.id} />);
    expect(reason()).toBeUndefined();
  } finally { ui.unmount(); client.dispose(); }
});

it("이전 시도는 해당 로그만 읽고 다른 작업의 기록이나 현재 실행 제어를 노출하지 않는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { attempt_count: 2 });
  const previous = fakeRun(mission.id, task, "succeeded", { attempt: 1, requested_model: "original-model" });
  const latest = fakeRun(mission.id, task, "running", { requested_model: "latest-model" });
  const other = fakeTask(mission.id, "ready");
  const question = fakeDecision(mission.id, { state: "answered", affected_task_ids: [task.id], requesting_run_id: previous.id });
  seedStore({ missions: [mission], tasks: [task, other], runs: [previous, latest], decisions: [question] });
  const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const ui = renderUi(<AttemptRecord task={task} runId={previous.id} />);
  try {
    await flushAsync();
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ run_id: previous.id }));
    expect(ui.container.textContent).toContain("original-model");
    expect(ui.container.textContent).toContain(t("missions.detail.questionReturned"));
    act(() => seedStore({ decisions: [{ ...question, kind: "recovery", options: [{ id: "stop_mission", label: "Stop" }] }] }));
    expect(ui.container.textContent).toContain(t("missions.blocked.providerBlocked"));
    expect(ui.container.textContent).not.toContain(t("missions.detail.questionReturned"));
    expect(ui.container.querySelector("[data-testid=task-cancel]")).toBeNull();
    activity.mockClear();
    ui.rerender(<AttemptRecord task={other} runId={previous.id} />);
    await flushAsync();
    expect(ui.container.textContent).toContain(t("missions.team.attemptMissing"));
    expect(activity).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([["may_have_sent", true], ["acknowledged", true], ["unsent", false]] as const)(
  "이전 기록 전환 시 전송 전 실패 표시를 다른 시도에 남기지 않는다 (%s, 연결 %s)", async (dispatch, bound) => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed", { attempt_count: 2 });
    const binding = compatibleBinding();
    const first = fakeRun(mission.id, task, "failed", {
      attempt: 1, failure_code: "INTERNAL", dispatch_state: "unsent", binding_snapshot: binding, started_at: null,
    });
    const second = fakeRun(mission.id, task, "failed", {
      attempt: 2, failure_code: "INTERNAL", dispatch_state: dispatch, binding_snapshot: bound ? binding : null,
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [first, second] });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
    const ui = renderUi(<AttemptRecord task={task} runId={first.id} />);
    const reason = () => ui.container.querySelector("[data-testid=attempt-failure]")?.textContent;
    try {
      await flushAsync();
      expect(reason()).toContain(t("missions.notice.cliNotSent"));
      expect(reason()).toContain("INTERNAL");
      ui.rerender(<AttemptRecord task={task} runId={second.id} />);
      await flushAsync();
      expect(reason()).toContain(t("missions.detail.attemptInternal"));
      expect(reason()).not.toContain(t("missions.notice.cliNotSent"));
    } finally { ui.unmount(); client.dispose(); }
  },
);

it("활동이 없는 실패 기록에서 선택한 시도의 원문만 펼치고 시도를 바꾸면 닫는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { attempt_count: 3 });
  const first = fakeRun(mission.id, task, "failed", {
    attempt: 1, failure_code: "INTERNAL", result_ref: await uploadMockText(client, "first diagnostic"),
  });
  const second = fakeRun(mission.id, task, "failed", {
    attempt: 2, failure_code: "INTERNAL", result_ref: await uploadMockText(client, "second diagnostic"),
  });
  const latest = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [first, second, latest] });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const ui = renderUi(<AttemptRecord task={task} runId={first.id} />);
  const result = () => [...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.board.runResult"));
  try {
    await flushAsync(6);
    expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent)
      .toBe(t("missions.detail.activityEmptyWithResult", { action: t("missions.board.runResult") }));
    expect(ui.container.textContent).not.toContain("first diagnostic");
    click(result()!);
    await flushAsync();
    expect(ui.container.textContent).toContain("first diagnostic");
    ui.rerender(<AttemptRecord task={task} runId={second.id} />);
    expect(result()?.getAttribute("aria-expanded")).toBe("false");
    expect(ui.container.textContent).not.toContain("first diagnostic");
    expect(ui.container.textContent).not.toContain("second diagnostic");
    click(result()!);
    await flushAsync();
    expect(ui.container.textContent).toContain("second diagnostic");
    expect(ui.container.textContent).not.toContain("first diagnostic");
    ui.rerender(<AttemptRecord task={task} runId={latest.id} />);
    expect(result()).toBeUndefined();
    expect(ui.container.textContent).not.toContain("second diagnostic");
  } finally { ui.unmount(); client.dispose(); }
});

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
    const more = ui.container.querySelector<HTMLDetailsElement>(".mission-detail-request .chat-requests")!;
    act(() => {
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
    });
    await flushAsync();
    click(more.querySelector("button"));
    expect(open.mock.calls).toEqual([[approval.id]]);
    open.mockClear();
    click(button());
    act(() => seedStore({ decisions: [{ ...question, state: "answered" }] }));
    expect(ui.container.querySelector(".mission-detail-request .chat-requests")).toBeNull();
    expect(button()?.textContent).toBe(t("missions.talk.reviewApproval"));
    click(button());
    expect(open.mock.calls).toEqual([[question.id], [approval.id]]);
  } finally { ui.unmount(); }
});

it.each([false, true])("답변 전 재배정하면 이전 질문 기록과 다음 모델을 구분한다 (오피스 %s)", async office => {
  const client = installMockClient();
  const mission = fakeMission();
  const binding = { ...compatibleBinding(), model_id: "assigned-codex", effort: "high" };
  const task = fakeTask(mission.id, "awaiting_input", { binding_id: binding.id });
  const run = fakeRun(mission.id, task, "succeeded", {
    binding_snapshot: { ...newBinding("claude"), effort: "medium" }, requested_model: "previous-claude",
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
    expect(ui.container.querySelector("[data-testid=detail-effort]")?.textContent).toBe("high");
    expect(ui.container.querySelector("[data-testid=question-history]")?.textContent).toContain("previous-claude · Effort medium");
    click(ui.container.querySelector("[data-testid=detail-answer-question]"));
    expect(open).toHaveBeenCalledWith(question.id);
  } finally { ui.unmount(); }
});

it.each([false, true])("계획 수정 대기 중 재배정해도 해당 시도의 수정 안내를 유지한다 (오피스 %s)", async office => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ phase: "planning" });
  const original = { ...compatibleBinding(), model_id: "original-model" };
  const replacement = { ...compatibleBinding(), model_id: "replacement-model" };
  mission.policy.allowed_binding_ids = [original.id, replacement.id];
  const task = fakeTask(mission.id, "blocked", {
    kind: "plan", role: "lead", attempt_count: 1, binding_id: original.id, blocked_code: "plan_format_repair",
  });
  const run = fakeRun(mission.id, task, "failed", {
    binding_snapshot: original, requested_model: original.model_id, failure_code: "RESULT_INVALID",
    retry_evidence: { basis: "plan_format_rejected", plan_revision: 0, rejected_result_ref: null },
  });
  task.active_run_id = null;
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [original, replacement] });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const detail = (binding: typeof original, attempt = 1) =>
    <RunDetail mission={mission} task={{ ...task, binding_id: binding.id, attempt_count: attempt }}
      office={office} officeAssignment={office ? binding : undefined} detailTab="changes" onDetailTabChange={vi.fn()} />;
  const ui = renderUi(detail(original));
  try {
    const notice = () => ui.container.querySelector("[data-testid=plan-repair-notice]");
    expect(notice()?.textContent).toContain(t("missions.planRepair.waiting"));
    ui.rerender(detail(replacement));
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=detail-model]")?.textContent).toBe(replacement.model_id);
    expect(notice()?.textContent).toContain(t("missions.planRepair.waiting"));
    ui.rerender(detail(replacement, 2));
    expect(notice()).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([
  ["transient_retry", "missions.blocked.transientRetry"],
  ["cli_exit_retry", "missions.blocked.exitRetry"],
  ["plan_format_repair", "missions.blocked.planFormatRepair"],
  ["provider_rate_limited", "missions.blocked.providerRateLimited"],
] as const)("%s 재배정 후 직전 실패 로그와 다음 모델을 구분한다", async (code, label) => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ phase: "planning" });
  const original = { ...compatibleBinding(), model_id: "original-model" };
  const next = { ...compatibleBinding(), model_id: "next-model" };
  const task = fakeTask(mission.id, "blocked", {
    kind: "plan", role: "lead", binding_id: next.id, attempt_count: 1, blocked_code: code,
  });
  const run = fakeRun(mission.id, task, "failed", {
    binding_snapshot: original, requested_model: original.model_id, active_time_ms: "65000",
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const body = await uploadMockText(client, "previous attempt output");
  const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({
    body_ref: body, next_offset: body.bytes, complete: true,
  });
  const detail = (attempt: number) => <RunDetail mission={mission} task={{ ...task, attempt_count: attempt }}
    office officeAssignment={next} detailTab="activity" onDetailTabChange={vi.fn()} />;
  const ui = renderUi(detail(1));
  try {
    await flushAsync(8);
    const history = () => ui.container.querySelector("[data-testid=retry-history], [data-testid=quota-history]");
    expect(ui.container.querySelector("[data-testid=detail-model]")?.textContent).toBe(next.model_id);
    expect(ui.container.querySelector("[data-testid=detail-run-state]")?.textContent).toBe(t(label));
    expect(ui.container.querySelector("[data-testid=detail-elapsed]")?.textContent).toBe("—");
    expect(history()?.textContent).toContain(original.model_id);
    expect(history()?.textContent).toContain("0:01:05");
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ run_id: run.id }));
    expect(ui.container.textContent).toContain("previous attempt output");
    activity.mockClear();
    ui.rerender(detail(2));
    await flushAsync();
    expect(history()).toBeNull();
    expect(ui.container.textContent).not.toContain("previous attempt output");
    expect(activity).not.toHaveBeenCalled();
    const current = { ...run, id: crypto.randomUUID(), attempt: 2 };
    const currentBody = await uploadMockText(client, "current attempt output");
    activity.mockResolvedValue({ body_ref: currentBody, next_offset: currentBody.bytes, complete: true });
    act(() => seedStore({ runs: [current] }));
    await flushAsync(8);
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ run_id: current.id }));
    expect(history()?.textContent).toContain(t("missions.team.attempt", { n: 2 }));
    expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("current attempt output");
  } finally { ui.unmount(); client.dispose(); }
});

it.each([
  ["transient_retry", false],
  ["transient_retry", true],
  ["cli_exit_retry", true],
  ["plan_format_repair", true],
  ["provider_rate_limited", true],
] as const)(
  "%s 대기 중 로그가 비면 해당 시도의 실패 원문을 직접 펼칠 수 있다 (오피스 %s)", async (code, office) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ phase: "planning" });
    const original = compatibleBinding();
    const next = code === "transient_retry" ? original : compatibleBinding();
    const task = fakeTask(mission.id, "blocked", {
      kind: "plan", role: "lead", binding_id: next.id, attempt_count: 1, blocked_code: code,
    });
    const result = await uploadMockText(client, "saved diagnostic");
    const run = fakeRun(mission.id, task, "failed", { binding_snapshot: original, result_ref: result });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
    const read = vi.spyOn(client, "artifactRead");
    const detail = (attempt: number) => <RunDetail mission={mission} task={{ ...task, attempt_count: attempt }}
      office={office} officeAssignment={office ? next : undefined}
      detailTab="activity" onDetailTabChange={vi.fn()} />;
    const ui = renderUi(detail(1));
    const action = t("missions.board.runResult");
    const button = () => [...ui.container.querySelectorAll("button")].find(b => b.textContent === action);
    try {
      await flushAsync(6);
      expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent)
        .toBe(t("missions.detail.activityEmptyWithResult", { action }));
      expect(button()?.getAttribute("aria-expanded")).toBe("false");
      expect(read).not.toHaveBeenCalled();
      click(button()!);
      await flushAsync();
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ artifact_id: result.id }));
      expect(ui.container.textContent).toContain("saved diagnostic");
      ui.rerender(detail(2));
      expect(ui.container.querySelector("[data-testid=detail-elapsed]")?.textContent).toBe("—");
      expect(ui.container.querySelector("[data-testid=quota-history]")).toBeNull();
      expect(button()).toBeUndefined();
      expect(ui.container.textContent).not.toContain("saved diagnostic");
      expect(ui.container.textContent).not.toContain(t("missions.detail.activityEmptyWithResult", { action }));
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each([false, true])("한도 대기 중 같은 연결의 다음 모델과 지난 실행 기록을 구분한다 (오피스 %s)", async office => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const binding = { ...newBinding("codex"), model_id: "new-model", effort: "high" };
  const task = fakeTask(mission.id, "blocked", { binding_id: binding.id, blocked_code: "provider_rate_limited" });
  const run = fakeRun(mission.id, task, "failed", {
    binding_snapshot: { ...binding, model_id: "old-model", effort: "medium" }, requested_model: "old-model",
  });
  task.active_run_id = null;
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<RunDetail mission={mission} task={task} office={office}
    officeAssignment={office ? binding : undefined} detailTab="activity" onDetailTabChange={vi.fn()} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=detail-model]")?.textContent).toBe("new-model");
    expect(ui.container.querySelector("[data-testid=detail-effort]")?.textContent).toBe("high");
    expect(ui.container.querySelector("[data-testid=quota-history]")?.textContent).toContain("old-model · Effort medium");
    expect(ui.container.querySelector("[data-testid=rate-limit-notice]")).not.toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("같은 연결을 편집하면 지시창을 열기 전부터 다음 모델과 질문 기록을 구분한다 (오피스 %s)", async office => {
  const client = installMockClient();
  const mission = fakeMission();
  const binding = { ...newBinding("codex"), model_id: "new-model", provider_id: "new-provider", effort: null };
  const task = fakeTask(mission.id, "awaiting_input", { binding_id: binding.id });
  const run = fakeRun(mission.id, task, "succeeded", {
    binding_snapshot: { ...binding, model_id: "old-model", provider_id: "previous", effort: "medium" }, requested_model: "old-model",
  });
  task.active_run_id = null;
  const question = fakeDecision(mission.id, { requesting_run_id: run.id, affected_task_ids: [task.id] });
  const read = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [question] });
  const ui = renderUi(<RunDetail mission={mission} task={task} office={office}
    officeAssignment={office ? binding : undefined}
    detailTab="activity" onDetailTabChange={vi.fn()} onOpenQuestion={vi.fn()} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=detail-model]")?.textContent).toBe("new-model");
    expect(ui.container.querySelector("[data-testid=detail-provider]")?.textContent).toBe("new-provider");
    expect(ui.container.querySelector("[data-testid=detail-effort]")?.textContent).toBe(t("missions.settings.effortDefault"));
    expect(ui.container.querySelector("[data-testid=question-history]")?.textContent).toContain("old-model · Effort medium");
    click(ui.container.querySelector("[data-testid=instruct-toggle]"));
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(office ? 0 : 1);
    expect(ui.container.querySelector("[data-testid=task-recipient]")?.textContent)
      .toContain("Codex · new-model · Effort " + t("missions.settings.effortDefault"));
  } finally { ui.unmount(); client.dispose(); }
});

it("새 실행 ID만 도착하면 이전 모델과 로그를 숨기고 새 실행 정보가 도착하면 갱신한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { attempt_count: 2 });
  const old = fakeRun(mission.id, task, "failed", {
    attempt: 1, observed_model: "old-model", binding_snapshot: newBinding("claude"), failure_code: "AUTH_REQUIRED",
  });
  const next = fakeRun(mission.id, task, "running", { observed_model: "new-model", binding_snapshot: newBinding("codex") });
  seedStore({ missions: [mission], tasks: [task], runs: [old] });
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={vi.fn()} />);
  const field = (name: string) => ui.container.querySelector(`[data-testid=detail-${name}]`)?.textContent;
  try {
    expect(field("model")).toBe(t("missions.office.modelUnknown"));
    expect(field("run-state")).toBe(t("missions.office.runUnconfirmed"));
    expect(field("elapsed")).toBe("—");
    act(() => seedStore({ runs: [next] }));
    await flushAsync();
    expect(field("model")).toBe("new-model");
    expect(field("run-state")).toBe(t("missions.runState.running"));
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["reassigned", "edited", "default", "binding_changed", "binding_unavailable", "capability_resource_policy"] as const)("다음 실행을 기다리는 동안 이전 실패와 현재 배정을 구분한다 (%s)", async mode => {
  const client = installMockClient();
  const mission = fakeMission();
  const binding = { ...compatibleBinding(), model_id: "new-codex", effort: "high" };
  mission.role_bindings = [{ role: "builder", primary_binding_id: binding.id, fallback_binding_ids: [] }];
  const blocked = mode === "binding_changed" || mode === "binding_unavailable" || mode === "capability_resource_policy";
  const task = fakeTask(mission.id, blocked ? "blocked" : "ready", {
    binding_id: mode === "default" ? null : binding.id, attempt_count: 1, blocked_code: blocked ? mode : null,
  });
  const run = fakeRun(mission.id, task, "failed", {
    binding_snapshot: blocked || mode === "edited" ? { ...binding, model_id: "old-model", effort: "low" } : newBinding("claude"),
    observed_model: blocked ? "old-observed" : null,
    requested_model: "old-model", failure_code: "AUTH_REQUIRED",
  });
  task.active_run_id = null;
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={vi.fn()} />);
  try {
    const model = () => ui.container.querySelector("[data-testid=detail-model]")?.textContent;
    expect(model()).not.toBe("old-model");
    expect(model()).not.toBe("old-observed");
    await flushAsync();
    expect(model()).toBe(binding.model_id);
    expect(ui.container.querySelector("[data-testid=detail-effort]")?.textContent).toBe("high");
    expect(ui.container.querySelector("[data-testid=detail-run-state]")?.textContent).toBe("—");
    expect(ui.container.querySelector("[data-testid=detail-elapsed]")?.textContent).toBe("—");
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

it.each(["응답 전", "응답 후"])("모델 사용 불가 %s 다음 시도로 넘어가면 이전 오류와 모델 변경 안내를 숨긴다", async timing => {
  const client = installMockClient();
  const mission = fakeMission({ phase: "implementing" });
  const task = fakeTask(mission.id, "failed");
  const first = fakeRun(mission.id, task, "failed");
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [first] });
  let reject!: (cause: unknown) => void;
  const control = vi.spyOn(client, "missionTaskControl")
    .mockImplementationOnce(() => new Promise<never>((_, fail) => { reject = fail; }));
  const view = (current: typeof task) =>
    <RunDetail mission={mission} task={current} detailTab="changes" onDetailTabChange={() => undefined} />;
  const ui = renderUi(view(task));
  const changeModel = () => ui.container.querySelector('[data-testid=mission-error-action][data-action="change_model"]');
  const fail = () => act(async () => reject({ code: "MODEL_UNAVAILABLE", message: "model unavailable" }));
  try {
    click(ui.container.querySelector("[data-testid=task-retry]"));
    await flushAsync();
    if (timing === "응답 후") {
      await fail();
      expect(changeModel()).not.toBeNull();
      act(() => seedStore({ missions: [{ ...mission, revision: "6" }] }));
      expect(changeModel()).not.toBeNull();
    }
    const next = { ...task, attempt_count: task.attempt_count + 1 };
    const second = fakeRun(mission.id, next, "failed");
    next.active_run_id = null;
    act(() => seedStore({ tasks: [next], runs: [second] }));
    ui.rerender(view(next));
    if (timing === "응답 전") await fail();
    expect(changeModel()).toBeNull();
    expect(ui.container.textContent).not.toContain(t("missions.error.code.modelUnavailable"));
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-reassign]")!.disabled).toBe(false);
    expect(control).toHaveBeenCalledTimes(1);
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
  task.active_run_id = null;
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

it.each(["record", "detail"])("결과 미확인 실행의 저장된 진단은 직접 펼칠 때만 표시한다 (%s)", async view => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended" });
  const run = fakeRun(mission.id, task, "unknown", {
    failure_code: "OUTCOME_UNKNOWN", result_ref: await uploadMockText(client, "provider interrupted the turn"),
  });
  run.reconciliation_ref = run.context_ref;
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const ui = renderUi(view === "record" ? <AttemptRecord task={task} runId={run.id} />
    : <RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={vi.fn()} />);
  try {
    await flushAsync(6);
    expect(ui.container.textContent).not.toContain("provider interrupted the turn");
    expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent)
      .toBe(t("missions.detail.activityEmptyWithResult", { action: t("missions.board.runResult") }));
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.board.runResult"))!);
    await flushAsync();
    expect(ui.container.querySelector(".orchestration-result")?.textContent).toBe("provider interrupted the turn");
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["ko", "en"] as const)("%s 종료 증거와 명시적 새 시도 선택을 표시한다", async (language) => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended", active_run_id: null });
  const run = fakeRun(mission.id, task, "unknown");
  task.active_run_id = null;
  run.reconciliation_ref = run.context_ref;
  const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
    options: [{ id: "retry_reconciled_task", label: "Host retry" }, { id: "stop_reconciled_mission", label: "Host stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [decision.id] });
  const openAttempt = vi.fn();
  const handle = renderUi(<><RecoveryNotice run={run} /><DecisionPanel mission={mission} decision={decision}
    currentDecisionId={null} onJumpToCurrent={() => undefined} onOpenAttempt={openAttempt} /></>);
  click(handle.container.querySelector("[data-testid=decision-open-attempt]")!);
  expect(openAttempt).toHaveBeenCalledWith(run);
  expect(answer).not.toHaveBeenCalled();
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

it.each(["retry", "reassign"] as const)("종료 확인 후 %s 응답을 기다리는 동안 같은 작업의 복구 재시도와 모델 변경을 함께 막는다", async first => {
  const client = installMockClient();
  const mission = fakeMission();
  const binding = { ...compatibleBinding(), label: "Recovered connection" };
  mission.policy.allowed_binding_ids = [binding.id];
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended" });
  const run = fakeRun(mission.id, task, "unknown");
  task.active_run_id = null;
  run.reconciliation_ref = run.context_ref;
  const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
    options: [{ id: "retry_reconciled_task", label: "Retry" }, { id: "stop_reconciled_mission", label: "Stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const respond = async () => {
    await pending;
    return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [first === "retry" ? decision.id : task.id] };
  };
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockImplementation(respond);
  const control = vi.spyOn(client, "missionTaskControl").mockImplementation(respond);
  const ui = renderUi(<>
    <DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />
    <RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={vi.fn()} />
  </>);
  const retry = () => ui.container.querySelector<HTMLButtonElement>("[data-option-id=retry_reconciled_task]")!;
  const change = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=task-reassign]")!;
  try {
    await flushAsync();
    expect(retry().disabled).toBe(false);
    expect(change().disabled).toBe(false);
    if (first === "retry") {
      click(retry());
    } else {
      click(change());
      await flushAsync();
      click([...ui.container.querySelectorAll("[data-testid=reassign-picker] button")].find(b => b.textContent?.includes(binding.label))!);
    }
    await flushAsync();
    expect(retry().disabled).toBe(true);
    expect(change().disabled).toBe(true);
    expect(ui.container.textContent).toContain(t(first === "retry" ? "missions.detail.retryPending" : "missions.detail.reassignPending"));
    click(first === "retry" ? change() : retry());
    expect(answer).toHaveBeenCalledTimes(first === "retry" ? 1 : 0);
    expect(control).toHaveBeenCalledTimes(first === "reassign" ? 1 : 0);
    await act(async () => finish());
    await flushAsync();
    expect(retry().disabled).toBe(false);
    expect(change().disabled).toBe(false);
  } finally { finish(); ui.unmount(); client.dispose(); }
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

it.each(["binding_missing", "binding_unavailable", "binding_changed"])("%s 차단은 재시도 없이 허용된 모델로 재배정한다", async code => {
  const client = installMockClient();
  const binding = { ...compatibleBinding(), label: "Assigned connection", revision: "4" };
  const other = { ...compatibleBinding(), label: "Other connection" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [binding.id, other.id];
  const task = fakeTask(mission.id, "blocked", {
    blocked_code: code, binding_id: code === "binding_missing" ? null : binding.id,
    active_run_id: null,
  });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [other, binding] }));
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [task.id],
  });
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={() => {}} />);
  try {
    const change = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-reassign]")!;
    if (code === "binding_changed") {
      expect(ui.container.querySelector("[data-testid=blocked-reason]")?.textContent).toContain(t("missions.blocked.bindingChanged"));
    }
    expect(change.disabled).toBe(false);
    expect(ui.container.querySelector("[data-testid=task-retry]")).toBeNull();
    click(change);
    await flushAsync();
    const choices = ui.container.querySelectorAll("[data-testid=reassign-picker] button");
    const assignedLabel = t("missions.detail.assignedConnection");
    if (code === "binding_missing") {
      expect(choices[0].textContent).toContain(other.label);
      expect(ui.container.textContent).not.toContain(assignedLabel);
    } else {
      expect(choices[0].textContent).toContain(binding.label);
      expect(choices[0].textContent).toContain(assignedLabel);
      expect(choices[1].textContent).not.toContain(assignedLabel);
    }
    expect(control).not.toHaveBeenCalled();
    click(choices[0]);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    const chosen = code === "binding_missing" ? other : binding;
    expect(control.mock.calls[0][0]).toMatchObject({
      mission_id: mission.id, task_id: task.id, action: "reassign",
      binding_id: chosen.id, expected_binding_revision: chosen.revision,
    });
  } finally { ui.unmount(); }
});

it.each([false, true])("허용된 대안이 없는 연결 차단에서 모델 추가와 재배정을 구분한다 (팀 연결 비활성 %s)", async disabledRole => {
  const client = installMockClient();
  const disabled = { ...compatibleBinding(), revision: "3", label: "Old connection", enabled: false,
    program: "/fixture/cli", model_id: "original-model" };
  const extra = { ...compatibleBinding(), label: "New connection" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [disabled.id];
  if (disabledRole) {
    mission.role_bindings = [{ role: "builder", primary_binding_id: disabled.id, fallback_binding_ids: [] }];
  }
  const task = fakeTask(mission.id, "blocked", { blocked_code: "binding_unavailable", binding_id: disabled.id });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [disabled, extra] }));
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [task.id],
  });
  const detail = (current: typeof mission) =>
    <RunDetail mission={current} task={task} detailTab="changes" onDetailTabChange={() => {}} />;
  const ui = renderUi(detail(mission));
  try {
    click(ui.container.querySelector("[data-testid=task-reassign]"));
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    if (disabledRole) {
      expect(picker.textContent).toContain(disabled.label);
      expect(picker.querySelector("button[aria-expanded]")).toBeNull();
      const previous = useWorkbenchStore.getState();
      const previousSync = useMissionStore.getState().syncMission;
      const sync = vi.fn(async () => undefined);
      try {
        click([...picker.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.openDisabledBinding"))!);
        expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "missions", settingsBindingId: disabled.id });
        client.runtimeDetect = vi.fn(async () => ({ runtimes: [] }));
        client.bindingList = vi.fn(async () => ({ bindings: [{ ...disabled, id: "same-name" }, disabled] }));
        const save = vi.spyOn(client, "bindingSave").mockResolvedValue({
          binding: { ...disabled, enabled: true, revision: "4" },
        });
        ui.rerender(<MissionSettings client={client} />);
        await flushAsync();
        const form = ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
        expect(form.open).toBe(true);
        const select = form.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.savedModels")}"]`)!;
        expect(select.value).toBe(disabled.id);
        expect(document.activeElement).toBe(select);
        expect(form.querySelector<HTMLInputElement>("[data-testid=mission-enable-binding]")?.checked).toBe(false);
        expect(save).not.toHaveBeenCalled();
        expect(useWorkbenchStore.getState().settingsBindingId).toBeNull();
        click(form.querySelector("[data-testid=mission-enable-binding]"));
        expect(form.querySelector("[data-testid=binding-return-task]")).toBeNull();
        click([...form.querySelectorAll("button")].find(button => button.textContent === t("missions.settings.saveModel"))!);
        await flushAsync();
        expect(save.mock.calls[0][0].binding).toMatchObject({ id: disabled.id, enabled: true });
        const back = form.querySelector<HTMLButtonElement>("[data-testid=binding-return-task]")!;
        expect(back.textContent).toContain(task.title);
        act(() => useWorkbenchStore.setState({ profileDirty: true }));
        expect(back.disabled).toBe(true);
        act(() => useWorkbenchStore.setState({ profileDirty: false }));
        useMissionStore.setState({ syncMission: sync });
        click(back);
        const workbench = useWorkbenchStore.getState();
        expect(workbench.page).toBe("terminal");
        expect(workbench.tabs.find(tab => tab.id === workbench.activeTabId)).toMatchObject({
          kind: "mission", missionId: mission.id,
        });
        expect(useMissionUiStore.getState().getUi(mission.id)).toMatchObject({
          selectedTaskId: task.id, rightPane: "detail", sheetOpen: true,
        });
        expect(sync).toHaveBeenCalledWith(mission.id);
      } finally {
        act(() => {
          useWorkbenchStore.setState(previous);
          useMissionStore.setState({ syncMission: previousSync });
        });
      }
      expect(update).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
      return;
    }
    expect(picker.textContent).toContain(t("missions.detail.openDisabledBinding"));
    expect(picker.textContent).toContain(disabled.label);
    expect(picker.querySelector("button[aria-expanded=true]")).not.toBeNull();
    expect(picker.textContent).toContain(t("missions.detail.allowBindingHint"));
    expect(update).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    click([...picker.querySelectorAll("button")].find(b => b.textContent?.includes(extra.label))!);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    const policy = { ...mission.policy, allowed_binding_ids: [disabled.id, extra.id] };
    expect(update.mock.calls[0][0]).toMatchObject({ policy, role_bindings: mission.role_bindings });
    const refreshed = { ...mission, revision: "6", policy };
    act(() => seedStore({ missions: [refreshed] }));
    ui.rerender(detail(refreshed));
    expect(control).not.toHaveBeenCalled();
    click([...picker.querySelectorAll("button")].find(b => b.textContent?.includes(extra.label))!);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control.mock.calls[0][0]).toMatchObject({
      action: "reassign", task_id: task.id, expected_revision: "6",
      binding_id: extra.id, expected_binding_revision: extra.revision,
    });
  } finally { ui.unmount(); }
});

it.each(["model", "default"])("모델 선택 중에는 기존 재시도를 숨기고 확정한 요청만 한 번 보낸다 (%s)", async first => {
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
    expect(ui.container.querySelector("[data-testid=task-retry]")).toBeNull();
    click(model);
    expect(control).not.toHaveBeenCalled();
    expect(ui.container.querySelector("[data-testid=retry-comparison]")).not.toBeNull();
    if (first === "default") {
      click(ui.container.querySelector('[data-testid=reassign-picker] button[aria-keyshortcuts="Escape"]'));
      expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    }
    const retry = ui.container.querySelector<HTMLButtonElement>(
      first === "model" ? "[data-testid=confirm-model-retry]" : "[data-testid=task-retry]")!;
    click(retry);
    click(retry);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control.mock.calls[0][0]).toMatchObject({ action: "retry", binding_id: first === "model" ? binding.id : null });
    expect(retry.disabled).toBe(true);
    await act(async () => finish());
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")?.disabled).toBe(false);
  } finally {
    ui.unmount();
  }
});

it.each([
  ["INTERNAL", "acknowledged", "missions.detail.internalFailure"],
  ["INTERNAL", "unsent", "missions.detail.planSetupFailed"],
  ["WORKSPACE_BUSY", "unsent", "missions.detail.workspaceSetupFailed"],
] as const)("%s · %s 실패에 저장된 결과가 없어도 재시도 없이 실행 기록으로 이동한다", async (code, dispatch, message) => {
  const client = installMockClient();
  const mission = fakeMission({ phase: "planning" });
  const task = fakeTask(mission.id, "failed", { kind: "plan", role: "lead", attempt_count: 1 });
  const run = fakeRun(mission.id, task, "failed", {
    failure_code: code, dispatch_state: dispatch, workspace_id: "workspace", result_ref: null,
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const control = vi.spyOn(client, "missionTaskControl");
  const change = vi.fn();
  const detail = (tab: "changes" | "activity") =>
    <RunDetail mission={mission} task={task} detailTab={tab} onDetailTabChange={change} />;
  const ui = renderUi(detail("changes"));
  try {
    const jump = () => ui.container.querySelector("[data-testid=run-failure] button");
    expect(ui.container.querySelector("[data-testid=run-failure-line]")?.textContent)
      .toBe(t(message, { path: mission.repository_path, commit: mission.base_oid.slice(0, 12) }));
    expect(jump()?.textContent).toBe(t("missions.detail.tab.activity"));
    click(jump());
    expect(change).toHaveBeenCalledWith("activity");
    ui.rerender(detail("activity"));
    await flushAsync(6);
    expect(jump()).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=detail-tab-activity]"));
    expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent).toBe(t("missions.detail.activityFinishedEmpty"));
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("전송 전 실패 안내를 유지하면서 연속 내부 오류의 직전 시도만 열 수 있다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { attempt_count: 3 });
  const older = fakeRun(mission.id, task, "failed", { attempt: 1, failure_code: "INTERNAL" });
  const previous = fakeRun(mission.id, task, "failed", { attempt: 2, failure_code: "INTERNAL" });
  const latest = fakeRun(mission.id, task, "failed", {
    binding_snapshot: compatibleBinding(), failure_code: "INTERNAL", dispatch_state: "unsent", started_at: null,
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [older, latest] });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const control = vi.spyOn(client, "missionTaskControl");
  const openPrevious = vi.fn();
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity"
    onDetailTabChange={vi.fn()} onOpenPreviousAttempt={openPrevious} />);
  try {
    await flushAsync();
    const jump = () => ui.container.querySelector("[data-testid=run-failure] button");
    expect(jump()).toBeNull();
    act(() => seedStore({ runs: [previous] }));
    expect(ui.container.querySelector("[data-testid=run-failure-line]")?.textContent)
      .toBe(t("missions.detail.beforeDispatchFailure"));
    expect(jump()?.textContent).toContain(t("missions.team.attempt", { n: 2 }));
    click(jump());
    expect(openPrevious).toHaveBeenCalledWith(previous.id);
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("계획 준비 실패 안내에서 실행 기록으로 이동하고 원문은 직접 펼칠 때만 표시한다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ phase: "planning" });
  const task = fakeTask(mission.id, "failed", { kind: "plan", role: "lead" });
  const diagnostic = "fixture workspace write failed";
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const run = fakeRun(mission.id, task, "failed", {
    failure_code: "INTERNAL", dispatch_state: "unsent", workspace_id: "workspace", started_at: null,
    result_ref: await uploadMockText(client, diagnostic),
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const change = vi.fn();
  const control = vi.spyOn(client, "missionTaskControl");
  const detail = (tab: "changes" | "activity") =>
    <RunDetail mission={mission} task={task} detailTab={tab} onDetailTabChange={change} />;
  const ui = renderUi(detail("changes"));
  try {
    const jump = () => ui.container.querySelector("[data-testid=run-failure] button");
    expect(jump()?.textContent).toBe(t("missions.detail.failureResultTab"));
    click(jump());
    expect(change).toHaveBeenCalledWith("activity");
    ui.rerender(detail("activity"));
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=detail-tab-activity]"));
    expect(jump()).toBeNull();
    await flushAsync(6);
    expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent)
      .toBe(t("missions.detail.activityEmptyWithResult", { action: t("missions.board.runResult") }));
    expect(ui.container.textContent).not.toContain(diagnostic);
    click([...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.board.runResult"))!);
    await flushAsync();
    expect(ui.container.textContent).toContain(diagnostic);
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("계획 준비 실패는 원래 저장소와 커밋을 안내하고 추가 모델 허용만으로 재시도하지 않는다", async () => {
  const client = installMockClient();
  const current = compatibleBinding();
  const existing = { ...compatibleBinding(), label: "Existing alternative" };
  const extra = { ...compatibleBinding(), label: "Codex · alternate", model_id: "alternate" };
  const mission = fakeMission({ phase: "planning" });
  mission.policy.allowed_binding_ids = [current.id, existing.id];
  const task = fakeTask(mission.id, "failed", { kind: "plan", role: "lead", binding_id: current.id });
  const run = fakeRun(mission.id, task, "failed", {
    binding_snapshot: current, failure_code: "INTERNAL", dispatch_state: "unsent", workspace_id: "workspace",
    started_at: null, ended_at: "2026-09-15T00:00:00.000Z",
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  client.bindingList = vi.fn(async () => ({ bindings: [current, existing, extra] }));
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={vi.fn()} />);
  try {
    const notice = ui.container.querySelector("[data-testid=run-failure]")!;
    expect(notice.textContent).not.toContain(t("missions.detail.failureResultTab"));
    expect(notice.textContent).toContain(mission.repository_path);
    expect(notice.textContent).toContain(mission.base_oid.slice(0, 12));
    click(ui.container.querySelector("[data-testid=task-reassign]")!);
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    expect(picker.textContent).not.toContain("alternate");
    click(picker.querySelector("button[aria-expanded=false]")!);
    const allow = [...picker.querySelectorAll("button")].find(b => b.textContent?.includes("alternate"))!;
    expect(allow.textContent).toBe(t("missions.detail.allowBinding") + " · Codex · alternate");
    click(allow);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toMatchObject({
      mission_id: mission.id, expected_revision: mission.revision, role_bindings: mission.role_bindings,
      policy: { ...mission.policy, allowed_binding_ids: [current.id, existing.id, extra.id] },
    });
    // 저장 응답보다 오래된 목록에서는 같은 정책을 재전송하지 않고 조회만 재시도한다.
    expect(picker.textContent).toContain(t("missions.detail.bindingSyncPending"));
    expect(picker.querySelector("button[aria-expanded]")).toBeNull();
    const syncMission = useMissionStore.getState().syncMission;
    const sync = vi.fn(async () => undefined);
    try {
      useMissionStore.setState({ syncMission: sync });
      click(picker.querySelector("[data-testid=reassign-sync]")!);
      await flushAsync();
      expect(sync).toHaveBeenCalledWith(mission.id);
      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      useMissionStore.setState({ syncMission });
    }
    const refreshed = { ...mission, revision: "6", policy: update.mock.calls[0][0].policy };
    act(() => seedStore({ missions: [refreshed] }));
    ui.rerender(<RunDetail mission={refreshed} task={task} detailTab="changes" onDetailTabChange={vi.fn()} />);
    expect(picker.querySelector("[data-testid=reassign-sync]")).toBeNull();
    expect(picker.textContent).toContain(t("missions.detail.bindingAllowed", { model: "Codex · alternate" }));
    expect(control).not.toHaveBeenCalled();
    control.mockResolvedValue({ mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [task.id] });
    // happy-dom은 :enabled를 지원하지 않는다 — 모델 선택 단추를 직접 고른다.
    const first = picker.querySelector("button[data-model-option]")!;
    expect(first.textContent).toBe("Codex · alternate · " + t("missions.detail.newlyAllowed"));
    expect(picker.textContent).toContain("Existing alternative");
    click(first);
    expect(control).not.toHaveBeenCalled();
    click(picker.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control.mock.calls[0][0]).toMatchObject({
      action: "retry", task_id: task.id, binding_id: extra.id, expected_revision: "6",
    });
  } finally { ui.unmount(); }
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
  // 꺼진 연결은 고를 수 있는 선택지가 아니라 '사용할 수 없는 모델' 안내에 사유와 함께 나온다.
  expect(picker.querySelector("[data-testid=unavailable-bindings]")?.textContent).toContain("Disabled model");
  expect([...picker.querySelectorAll("button[data-model-option]")].some((b) => b.textContent?.includes("Disabled model"))).toBe(false);
  click([...picker.querySelectorAll("button")].find((b) => b.textContent?.includes("Recovery model"))!);
  expect(control).not.toHaveBeenCalled();
  click(picker.querySelector("[data-testid=confirm-model-retry]"));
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
