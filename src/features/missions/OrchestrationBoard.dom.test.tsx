import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { TaskState } from "../../generated/TaskState";
import { endTimeText } from "../automation/automationSpec";
import { t } from "../../i18n";
import { selectActiveTab, useWorkbenchStore } from "../../store/workbenchStore";
import { initialOfficeSelection } from "../../app/office/OfficeConversation";
import { RpcClientError } from "../daemon/client";
import { MissionPage } from "./MissionPage";
import { resetMissionUiStoreForTests, showMissionBoard, useMissionUiStore } from "./uiStore";
import { OrchestrationBoard } from "./OrchestrationBoard";
import { updateAnswer } from "./decisionAnswers";
import { editWaits, modelChoiceTarget } from "./orchestrationLanes";
import { EditWaitLinks } from "./TaskPrerequisites";
import { fleetOfficeReturn, missionListReturn, openFleetOffice, openWorkspaceOffice, rememberMissionList, rememberOfficeChat } from "./entryPoints";
import { setMissionClient } from "./clientAccess";
import { notifyBindingEdited } from "./usePendingBinding";
import { newBinding } from "./configuration";
import type { TaskStatusDisplay } from "./labels";
import * as labels from "./labels";
import { BATCH_KEY, newBatch, parseBatch } from "./missionBatchJournal";
import { restoreMissionBatch, useMissionBatch } from "./missionBatchStore";
import { startMissionSync, syncMissionFromHint, upsertMissionSummaries, useMissionStore } from "./store";
import { click, compatibleBinding, fakeCandidate, fakeDecision, fakeMessage, fakeMission, fakeRef, fakeRun, fakeTask, fakeVerification, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, seedStore, setValue, uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);

it("한눈에 보기에서 실패 원인 좌석으로 이동하고 상세 관제의 검색 조건과 복구 요청을 유지한다", () => {
  const mission = fakeMission();
  const failed = fakeTask(mission.id, "failed", { ordinal: 5 });
  const waiting = fakeTask(mission.id, "blocked", {
    ordinal: 6, depends_on: [failed.id], blocked_code: "dependency_failed",
  });
  const recovery = fakeDecision(mission.id, {
    kind: "recovery", affected_task_ids: [failed.id], options: [{ id: "stop_failed_mission", label: "중지" }],
  });
  const openDecision = vi.fn();
  seedStore({ missions: [mission], tasks: [waiting, failed], decisions: [recovery] });
  useMissionUiStore.getState().patchUi(mission.id, { boardQuery: "hidden" });
  showMissionBoard(mission, { overview: true, focusTaskId: waiting.id });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[recovery]} disconnected={false}
    open={vi.fn()} openDecision={openDecision} openLead={vi.fn()} openTab={vi.fn()} />);
  const selected = () => ui.container.querySelector("[data-overview-seat][aria-pressed=true]");
  const action = () => ui.container.querySelector(".board-overview-selection button.primary");
  try {
    expect(ui.container.querySelector(".mission-flow, .team-talk, .board-task-list")).toBeNull();
    expect(selected()?.getAttribute("data-overview-seat")).toBe(waiting.id);
    expect(selected()?.getAttribute("data-tone")).toBe("waiting");
    expect(action()?.textContent).toContain("#6");
    click(action());
    expect(selected()?.getAttribute("data-overview-seat")).toBe(failed.id);
    expect(document.activeElement).toBe(selected());
    expect(action()?.textContent).toContain(t("missions.office.retryOptions"));
    expect(openDecision).not.toHaveBeenCalled();
    click(action());
    expect(openDecision).toHaveBeenCalledWith(recovery.id);
    click(ui.container.querySelector('[data-testid="board-detailed"]'));
    expect(ui.container.querySelector(".mission-flow")).not.toBeNull();
    expect(ui.container.querySelector<HTMLInputElement>(".board-task-list input[type=search]")?.value).toBe("hidden");
    click(ui.container.querySelector('[data-testid="board-overview"]'));
    expect(selected()?.getAttribute("data-overview-seat")).toBe(failed.id);
  } finally { ui.unmount(); }
});

it("한눈에 보기에서 확인이 필요한 좌석이 다음 페이지에 있어도 먼저 표시한다", () => {
  const mission = fakeMission();
  const done = Array.from({ length: 12 }, (_, ordinal) => fakeTask(mission.id, "succeeded", { ordinal }));
  const failed = fakeTask(mission.id, "failed", { ordinal: 12 });
  seedStore({ missions: [mission], tasks: [...done, failed] });
  showMissionBoard(mission, { overview: true });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openDecision={vi.fn()} openLead={vi.fn()} openTab={vi.fn()} />);
  try {
    expect(ui.container.querySelector("[data-overview-seat]")?.getAttribute("data-overview-seat")).toBe(failed.id);
    click(ui.container.querySelector(".board-overview-pages button"));
    expect(ui.container.querySelectorAll("[data-overview-seat]")).toHaveLength(12);
    click(ui.container.querySelector('.board-overview-bar [data-tone="attention"]'));
    expect(ui.container.querySelector("[data-overview-seat]")?.getAttribute("data-overview-seat")).toBe(failed.id);
    expect(ui.container.querySelector(".orchestration-card")).toBeNull();
  } finally { ui.unmount(); }
});

it("한눈에 보기의 상세 기록에 같은 좌석을 표시하고 핵심만 보면서 문제와 앞뒤 기록을 찾는다", async () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { ordinal: 3, role: "reviewer" });
  const run = fakeRun(mission.id, task, "running");
  const client = installMockClient({ resourceIntervalMs: 0 });
  const body = await uploadMockText(client, [
    "## 진행 상황", "[read:done] cat app.ts", "[review:approved] build",
    "[command:failed] build · exit 1", "[files:done] ~ app.ts", "수정했습니다.",
  ].join("\n"));
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  showMissionBoard(mission, { overview: true });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    click(ui.container.querySelector(".board-overview-selection button:last-child"));
    await flushAsync();
    const record = ui.container.querySelector("[data-board-record]")!;
    const seat = record.querySelector(".board-record-seat[data-role=reviewer]")!;
    expect(seat.querySelector("b")?.textContent).toBe("#4");
    const robot = seat.querySelector(".office-head use")?.getAttribute("href");
    expect([...seat.querySelectorAll("symbol")].some(symbol => "#" + symbol.id === robot)).toBe(true);
    const log = record.querySelector<HTMLElement>("[data-testid=activity-log]")!;
    expect(log.textContent).toContain("cat app.ts");
    click(record.querySelector("[data-activity-filter=highlights]"));
    expect(log.textContent).not.toContain("cat app.ts");
    expect(log.querySelector("[data-reading-row=heading]")?.textContent).toBe("진행 상황");
    expect(log.querySelector("[data-event-kind=files]")?.textContent).toContain("~ app.ts");
    pressKey(log, "F8");
    expect(log.querySelector("[data-current-issue]")?.textContent).toContain("exit 1");
    click(record.querySelector("[data-activity-context]"));
    expect(log.querySelector("[data-event-kind=read]")?.classList.contains("mission-activity-context")).toBe(true);
    click(record.querySelector(".mission-board-back"));
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-overview-seat="${task.id}"]`));
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("에이전트의 기록·변경·검증에서 돌아올 때 목록 필터와 관계없이 같은 좌석으로 복귀한다", () => {
  const mission = fakeMission({ phase: "reviewing" });
  const done = fakeTask(mission.id, "succeeded");
  const candidate = fakeCandidate(mission.id);
  mission.candidate_id = candidate.id;
  const client = installMockClient({ resourceIntervalMs: 0 });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  seedStore({ missions: [mission], tasks: [done], runs: [fakeRun(mission.id, done, "succeeded")] });
  useMissionUiStore.getState().patchUi(mission.id, { rightPane: "board", boardQuery: "hidden" });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  const seat = () => ui.container.querySelector(`[data-crew-task="${done.id}"]`);
  const list = () => ui.container.querySelector<HTMLDetailsElement>(".board-task-list")!;
  try {
    expect(list().open).toBe(false);
    expect(ui.container.querySelector("[data-seat-changes], [data-seat-checks]")).toBeNull();
    act(() => seedStore({ candidates: [candidate], verifications: [fakeVerification(mission.id, candidate.id)] }));
    for (const [target, tab] of [["crew-task", "activity"], ["seat-changes", "changes"], ["seat-checks", "verification"]]) {
      click(ui.container.querySelector(`[data-${target}="${done.id}"]`));
      expect(useMissionUiStore.getState().getUi(mission.id)).toMatchObject({
        rightPane: "detail", selectedTaskId: done.id, detailTab: tab, boardQuery: "hidden",
      });
      click(ui.container.querySelector(".mission-board-back"));
      expect(document.activeElement).toBe(seat());
      expect(list().open).toBe(false);
    }
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("열려 있는 팀 관제로 오피스 좌석을 넘기면 필터 밖 카드도 찾아가고 검색 조건을 보존한다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "planned", { title: "Review UI" });
  seedStore({ missions: [mission], tasks: [task] });
  useMissionUiStore.getState().patchUi(mission.id, { boardQuery: "backend" });
  const board = () => <OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    returnTo={useMissionUiStore.getState().getUi(mission.id).boardOrigin}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />;
  const ui = renderUi(board());
  try {
    expect(ui.container.querySelector("[data-board-task]")).toBeNull();
    act(() => showMissionBoard(mission, { expandCurrentStage: true, focusTaskId: task.id }));
    ui.rerender(board());
    const card = ui.container.querySelector(`[data-board-task="${task.id}"] .orchestration-title`);
    expect(card).not.toBeNull();
    expect(card?.closest("details")?.open).toBe(true);
    expect(document.activeElement).toBe(card);
    expect(useMissionUiStore.getState().getUi(mission.id).boardQuery).toBe("backend");
    click(ui.container.querySelector(".orchestration-peek button"));
    expect(ui.container.querySelector("[data-board-task]")).toBeNull();
  } finally { ui.unmount(); }
});

it("오피스에서 직접 연 단계는 한 번만 초점을 받고 진행 단계가 바뀌어도 유지된다", () => {
  const mission = fakeMission({ phase: "implementing" });
  const task = fakeTask(mission.id, "planned");
  seedStore({ missions: [mission], tasks: [task] });
  const view = (phase: typeof mission.phase) => <OrchestrationBoard mission={{ ...mission, phase }} decisions={[]}
    disconnected={false} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />;
  const ui = renderUi(view("implementing"));
  try {
    act(() => showMissionBoard(mission, { stage: "reviewing" }));
    const review = ui.container.querySelector(".mission-flow [data-phase=reviewing] button");
    expect(document.activeElement).toBe(review);
    expect(useMissionUiStore.getState().getUi(mission.id).focusBoardStage).toBeUndefined();
    const search = ui.container.querySelector<HTMLInputElement>(".orchestration-summary input[type=search]")!;
    act(() => search.focus());
    ui.rerender(view("validating"));
    expect(review?.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(search);
  } finally { ui.unmount(); }
});

it("3D 공간에서 열면 현재 단계를 따라가고, 사용자가 고른 이력은 따라가기를 다시 켤 때까지 유지한다", () => {
  const mission = fakeMission({ phase: "implementing" });
  const impl = fakeTask(mission.id, "succeeded");
  seedStore({ missions: [mission], tasks: [impl] });
  showMissionBoard(mission, { expandCurrentStage: true });
  const board = (phase: typeof mission.phase) => <OrchestrationBoard mission={{ ...mission, phase }} decisions={[]}
    disconnected={false} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />;
  const ui = renderUi(board("implementing"));
  const expanded = () => ui.container.querySelector('.mission-flow [aria-expanded="true"]')?.parentElement?.dataset.phase;
  const follow = () => ui.container.querySelector(".mission-flow-follow");
  try {
    expect(expanded()).toBe("implementing");
    expect(follow()?.getAttribute("aria-pressed")).toBe("true");
    act(() => ui.container.querySelector<HTMLButtonElement>(".mission-flow-tasks button")!.focus());
    ui.rerender(board("validating"));
    expect(expanded()).toBe("validating");
    expect(document.activeElement).toBe(ui.container.querySelector('.mission-flow [aria-current="step"]'));
    click(ui.container.querySelector("[data-phase=implementing] button"));
    expect(follow()?.getAttribute("aria-pressed")).toBe("false");
    ui.rerender(board("reviewing"));
    expect(expanded()).toBe("implementing");
    click(follow());
    expect(expanded()).toBe("reviewing");
    ui.rerender(board("planning"));
    expect(expanded()).toBe("planning");
    click(follow());
    ui.rerender(board("implementing"));
    expect(expanded()).toBe("planning");
  } finally { ui.unmount(); }
});

it("팀 관제를 유지한 채 확정 조건을 열고 직접 확인한 뒤 돌아오면 같은 결과에만 체크가 반영된다", async () => {
  const mission = fakeMission({ phase: "validating" });
  mission.policy.require_independent_review = false;
  mission.requirements[0].verification_ids = [];
  const candidate = fakeCandidate(mission.id);
  mission.candidate_id = candidate.id;
  const client = installMockClient({ resourceIntervalMs: 0 });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  seedStore({ missions: [mission], candidates: [candidate] });
  showMissionBoard(mission, { expandCurrentStage: true });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  const acceptance = { ...mission, phase: "awaiting_acceptance" as const, revision: "6" };
  const pending = () => ui.container.querySelector('[data-flow-link="checklist:confirmations"]');
  try {
    act(() => seedStore({ missions: [acceptance] }));
    expect(ui.container.querySelector('[data-testid="toggle-board"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(ui.container.querySelector('[data-testid="result-pending-dot"]')).not.toBeNull();
    expect(ui.container.querySelector(".mission-flow-header")?.textContent).toContain(t("missions.flow.remaining", { count: 1 }));
    click(pending());
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(document.activeElement?.getAttribute("data-anchor")).toBe("checklist:confirmations");
    click(document.activeElement?.querySelector('[data-testid="checklist-link"]') ?? null);
    expect(document.activeElement?.getAttribute("data-testid")).toBe("human-check");
    click(document.activeElement);
    click(ui.container.querySelector(".result-back-to-board"));
    expect(pending()).toBeNull();
    expect(ui.container.querySelector(".mission-flow-header")?.textContent).toContain(t("missions.flow.confirm"));
    const replacement = fakeCandidate(mission.id, { revision: 2 });
    act(() => seedStore({ missions: [{ ...acceptance, revision: "7", candidate_id: replacement.id }], candidates: [replacement] }));
    expect(pending()).not.toBeNull();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("전체 흐름에서 현재 결과의 검증과 미해결 리뷰 지적을 구분하고 필터 밖 작업으로 이동한다", () => {
  const mission = fakeMission({ phase: "reviewing" });
  const candidate = fakeCandidate(mission.id);
  mission.candidate_id = candidate.id;
  const verify = fakeTask(mission.id, "succeeded", { kind: "verify", role: null });
  verify.contract.verification_ids = ["vcmd-1"];
  const review = fakeTask(mission.id, "running", { title: "독립 리뷰", kind: "review", role: "reviewer" });
  const impl = fakeTask(mission.id, "awaiting_review", { title: "구현" });
  seedStore({ missions: [mission], tasks: [verify, review, impl], candidates: [candidate],
    verifications: [
      fakeVerification(mission.id, candidate.id, { task_id: verify.id, status: "failed" }),
      fakeVerification(mission.id, candidate.id, { task_id: verify.id }),
      fakeVerification(mission.id, candidate.id, { task_id: verify.id }),
    ],
  });
  const finding = {
    id: "issue", mission_id: mission.id, candidate_id: candidate.id, reviewer_run_id: "run", severity: "major",
    path: "src/login.ts", line: 14, evidence_ref: fakeRef(), requirement_id: null, resolution: "open", resolution_ref: null,
  } as const;
  useMissionStore.setState({ findings: {
    issue: finding, old: { ...finding, id: "old", candidate_id: "previous" },
    minor: { ...finding, id: "minor", severity: "minor" }, fixed: { ...finding, id: "fixed", resolution: "fixed" },
  } });
  const openResult = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openResult={openResult} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const flow = ui.container.querySelector(".mission-flow")!;
    expect([...flow.querySelectorAll("li")].map(li => li.dataset.phase)).toEqual([
      "planning", "implementing", "integrating", "validating", "reviewing", "awaiting_acceptance",
    ]);
    expect(flow.querySelector('[aria-current="step"]')?.textContent).toContain(t("missions.flow.reviewing"));
    expect(flow.querySelector("[data-phase=validating]")?.textContent).toContain(t("missions.flow.checks", { done: 1, total: 1 }));
    expect(flow.textContent).toContain(t("missions.flow.blockers", { count: 1 }));
    const shortcut = flow.querySelector('.mission-flow-header [data-flow-link="finding:issue"]');
    expect(shortcut?.textContent).toContain("src/login.ts:14");
    click(shortcut);
    expect(openResult).toHaveBeenCalledWith({ section: "findings", candidateId: candidate.id, anchor: "finding:issue" });
    openResult.mockClear();
    setValue(ui.container.querySelector<HTMLInputElement>('input[type="search"]')!, impl.title);
    click(flow.querySelector("[data-phase=reviewing] button"));
    expect(flow.textContent).toContain(t("missions.flow.findings", { total: 3, open: 2, blocking: 1 }));
    const issues = [...flow.querySelectorAll<HTMLButtonElement>("[data-flow-link]")];
    expect(issues.map(button => button.dataset.flowLink)).toEqual(["finding:issue", "finding:minor"]);
    expect(issues[0].textContent).toContain("src/login.ts:14");
    expect(issues[0].hasAttribute("data-blocking")).toBe(true);
    expect(issues[1].hasAttribute("data-blocking")).toBe(false);
    click(issues[0]);
    expect(openResult).toHaveBeenCalledWith({ section: "findings", candidateId: candidate.id, anchor: "finding:issue" });
    expect(flow.querySelectorAll(".mission-flow-tasks [data-flow-locate]")).toHaveLength(1);
    click(flow.querySelector(".mission-flow-header button"));
    expect(openResult).toHaveBeenCalledWith("findings");
    click(flow.querySelector(".mission-flow-tasks button"));
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${review.id}"] .orchestration-title`));
    click(ui.container.querySelector(".orchestration-restore"));
    expect(document.activeElement).toBe(flow.querySelector(".mission-flow-tasks button"));
    expect(ui.container.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe(impl.title);
    expect(ui.container.querySelector(`[data-board-task="${review.id}"]`)).toBeNull();
    click(flow.querySelector("[data-phase=validating] button"));
    click(flow.querySelector(".mission-flow-header button"));
    expect(openResult).toHaveBeenCalledWith("verification");
  } finally { ui.unmount(); }
});

it("현재 결과에서 해결되지 않은 최신 검증 실패를 열고 팀 관제로 돌아오면 같은 항목에 초점을 둔다", async () => {
  const mission = fakeMission({ phase: "validating" });
  const candidate = fakeCandidate(mission.id);
  mission.candidate_id = candidate.id;
  const verify = fakeTask(mission.id, "failed", { kind: "verify", role: null, title: "verify: 로그인" });
  verify.contract.verification_ids = ["vcmd-1"];
  const latest = fakeVerification(mission.id, candidate.id, {
    task_id: verify.id, status: "failed", ended_at: "2026-09-13T02:00:00.000Z",
  });
  seedStore({ missions: [mission], tasks: [verify], candidates: [candidate], verifications: [
    latest, fakeVerification(mission.id, candidate.id, { task_id: verify.id, status: "failed" }),
    fakeVerification(mission.id, "previous", { task_id: verify.id }),
  ] });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    click(ui.container.querySelector('[data-testid="toggle-board"]'));
    click(ui.container.querySelector('[data-testid="board-detailed"]'));
    const shortcut = ui.container.querySelector<HTMLButtonElement>(".mission-flow-header [data-flow-link]");
    expect(shortcut?.dataset.flowLink).toBe("verification:" + latest.id);
    click(shortcut);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(document.activeElement?.getAttribute("data-anchor")).toBe("verification:" + latest.id);
    click(ui.container.querySelector(".result-back-to-board"));
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-flow-header [data-flow-link]"));
    click(ui.container.querySelector("[data-phase=validating] button"));
    const links = ui.container.querySelectorAll<HTMLButtonElement>("[data-flow-link]");
    expect(links).toHaveLength(1);
    expect(links[0].dataset.flowLink).toBe("verification:" + latest.id);
    click(links[0]);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(document.activeElement?.getAttribute("data-anchor")).toBe("verification:" + latest.id);
    click(ui.container.querySelector(".result-back-to-board"));
    expect(document.activeElement?.getAttribute("data-flow-link")).toBe("verification:" + latest.id);
    click(document.activeElement);
    await act(async () => { await vi.dynamicImportSettled(); });
    act(() => seedStore({ verifications: [fakeVerification(mission.id, candidate.id, { task_id: verify.id })] }));
    click(ui.container.querySelector(".result-back-to-board"));
    expect(ui.container.querySelector("[data-flow-link]")).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector('[data-phase=validating] [aria-expanded="true"]'));
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("좁은 화면에서 팀 전송 문제를 다른 담당자로 넘기고 초안과 목록 복귀 위치를 보존한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  const mission = fakeMission();
  const api = fakeTask(mission.id, "running", { ordinal: 0, title: "API" });
  const run = fakeRun(mission.id, api, "running");
  const docs = fakeTask(mission.id, "ready", { ordinal: 1, title: "가이드" });
  const first = fakeMessage(mission.id, "user", { target_task_id: api.id, run_id: run.id, delivery: "unknown",
    body_ref: await uploadMockText(client, "요청 형식 확인") });
  const other = fakeMessage(mission.id, "user", { target_task_id: docs.id, delivery: "rejected",
    created_at: "2026-09-13T02:00:00Z", body_ref: await uploadMockText(client, "예제 확인") });
  const followUp = fakeMessage(mission.id, "user", { target_task_id: api.id, run_id: run.id, delivery: "rejected",
    supersedes_message_id: first.id, created_at: "2026-09-13T03:00:00Z", body_ref: await uploadMockText(client, "후속 요청") });
  seedStore({ missions: [mission], tasks: [api, docs], runs: [run], messages: [other, first] });
  const filters = { filter: "done", search: "missing" } as const;
  useMissionUiStore.setState({ showFleetOutput: false });
  useMissionUiStore.getState().patchUi(mission.id, filters);
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  const loaded = (id: string) => read.mock.calls.some(([params]) => params.artifact_id === id);
  const width = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 480 });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  const selected = () => useMissionUiStore.getState().getUi(mission.id);
  const picker = () => ui.container.querySelector<HTMLSelectElement>(".team-delivery-review select")!;
  const editor = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=message-replacement-body]")!;
  const next = () => ui.container.querySelector(".team-delivery-review .review-next");
  const item = (id: string) => ui.container.querySelector(`[data-team-issue="${id}"]`);
  try {
    ui.container.querySelector<HTMLDetailsElement>(".team-delivery-issues")!.open = true;
    click(item(first.id));
    await flushAsync(15);
    expect(picker().value).toBe(first.id);
    expect(picker().options[1].textContent).toContain("#2 · 가이드");
    expect(loaded(other.body_ref.id)).toBe(false);
    click(ui.container.querySelector("[data-testid=message-replace-open]"));
    setValue(editor(), "API 전용 초안");
    setValue(picker(), other.id);
    await flushAsync(5);
    expect(picker().options[0].textContent).toContain(t("missions.talk.draft"));
    expect(picker().options[1].textContent).not.toContain(t("missions.talk.draft"));
    expect(selected()).toMatchObject({ ...filters, selectedTaskId: docs.id });
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("예제 확인");
    expect(editor()).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector(".task-instruction-review"));
    click(ui.container.querySelector("[data-testid=toggle-detail]"));
    expect(document.activeElement).toBe(item(other.id));
    expect(item(first.id)?.textContent).toContain(t("missions.talk.draft"));
    expect(item(first.id)?.textContent).not.toContain("API 전용 초안");
    expect(item(other.id)?.textContent).not.toContain(t("missions.talk.draft"));
    click(item(first.id));
    await flushAsync(5);
    expect(ui.container.querySelector("[data-testid=message-replace-open]")?.textContent).toBe(t("missions.talk.resumeDraft"));
    click(ui.container.querySelector("[data-testid=message-replace-open]"));
    expect(editor().value).toBe("API 전용 초안");
    act(() => seedStore({ messages: [followUp] }));
    expect(next()?.textContent).toContain(t("missions.talk.reviewFollowUp"));
    expect(loaded(followUp.body_ref.id)).toBe(false);
    click(next());
    await flushAsync(5);
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("후속 요청");
    act(() => seedStore({ messages: [{ ...followUp, delivery: "delivered" }] }));
    expect(next()?.textContent).toContain("#2 · 가이드");
    expect(ui.container.querySelector(".team-original")).toBeNull();
    click(next());
    await flushAsync(5);
    expect(selected()).toMatchObject({ ...filters, selectedTaskId: docs.id });
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("예제 확인");
    act(() => seedStore({ messages: [{ ...other, delivery: "delivered" }] }));
    expect(next()).toBeNull();
    expect(ui.container.querySelector(".team-delivery-review")?.textContent).toContain(t("missions.team.noMoreIssues"));
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("팀 전체 전송 문제에서 배정 전 지시를 골라 원문을 하나씩 열고 자동 재전송하지 않는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "ready");
  const first = fakeMessage(mission.id, "user", { target_task_id: task.id, delivery: "unknown",
    body_ref: await uploadMockText(client, "먼저 확인") });
  const second = fakeMessage(mission.id, "user", { target_task_id: task.id, delivery: "rejected",
    created_at: "2026-09-13T02:00:00Z", body_ref: await uploadMockText(client, "두 번째 지시") });
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  const loaded = (id: string) => read.mock.calls.some(([params]) => params.artifact_id === id);
  seedStore({ missions: [mission], tasks: [task], messages: [second, first] });
  useMissionUiStore.setState({ showFleetOutput: false });
  useMissionUiStore.getState().patchUi(mission.id, { filter: "done" });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const group = ui.container.querySelector<HTMLDetailsElement>(".team-delivery-issues")!;
    group.open = true;
    await flushAsync();
    expect(group.textContent).toContain(t("missions.team.issueHint"));
    expect(loaded(first.body_ref.id)).toBe(false);
    expect(loaded(second.body_ref.id)).toBe(false);
    click(group.querySelector(`[data-team-issue="${first.id}"]`));
    await flushAsync(15);
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("먼저 확인");
    expect(loaded(second.body_ref.id)).toBe(false);
    click(ui.container.querySelector("[data-testid=message-replace-open]"));
    setValue(ui.container.querySelector<HTMLTextAreaElement>("[data-testid=message-replacement-body]")!, "첫 지시 수정 중");
    expect(group.querySelector(`[data-team-issue="${first.id}"]`)?.textContent).toContain(t("missions.talk.draft"));
    expect(group.querySelector(`[data-team-issue="${second.id}"]`)?.textContent).not.toContain(t("missions.talk.draft"));
    click(group.querySelector(`[data-team-issue="${second.id}"]`));
    await flushAsync(5);
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("두 번째 지시");
    expect(ui.container.querySelector("[data-testid=message-replacement-body]")).toBeNull();
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("대기 작업에서 담당자의 미확인 지시를 열고 돌아오면 대기 중인 지시로 연결한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running", { ordinal: 0 });
  const waiting = fakeTask(mission.id, "ready", { ordinal: 1 });
  owner.contract.allowed_paths = ["src/"];
  waiting.contract.allowed_paths = ["src/menu.ts"];
  const run = fakeRun(mission.id, owner, "running");
  const target = { target_task_id: owner.id, run_id: run.id };
  const failed = fakeMessage(mission.id, "user", { ...target, delivery: "unknown",
    body_ref: await uploadMockText(client, "수정 전 확인") });
  const queued = fakeMessage(mission.id, "user", { ...target, delivery: "queued",
    body_ref: await uploadMockText(client, "메뉴 변경") });
  const latest = fakeMessage(mission.id, "user", { ...target, created_at: "2026-09-13T02:12:00Z",
    body_ref: await uploadMockText(client, "적용 후 검토") });
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  const loaded = (id: string) => read.mock.calls.some(([params]) => params.artifact_id === id);
  const separate = fakeMessage(mission.id, "user", { target_task_id: waiting.id, delivery: "rejected" });
  seedStore({ missions: [mission], tasks: [owner, waiting], runs: [run], messages: [failed, latest, queued, separate] });
  useMissionUiStore.setState({ showFleetOutput: false });
  useMissionUiStore.getState().patchUi(mission.id, { filter: "waiting", search: "#2" });
  useMissionUiStore.getState().selectTask(mission.id, waiting.id);
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  const link = () => ui.container.querySelector(".mission-workspace-content [data-task-delivery]");
  const back = () => ui.container.querySelector("[data-return-waiting]");
  try {
    await flushAsync();
    expect(link()?.textContent).toContain(t("missions.office.reviewHidden", { count: 1 }));
    expect(loaded(failed.body_ref.id)).toBe(false);
    click(link());
    await flushAsync(5);
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("수정 전 확인");
    expect(ui.container.querySelector(".team-delivery-review select")).toBeNull();
    expect(loaded(queued.body_ref.id)).toBe(false);
    expect(document.activeElement).toBe(ui.container.querySelector(".task-instruction-review"));
    act(() => seedStore({ messages: [{ ...failed, delivery: "delivered" }] }));
    expect(ui.container.querySelector(".team-delivery-review .review-next")).toBeNull();
    expect(loaded(separate.body_ref.id)).toBe(false);
    click(back());
    expect(document.activeElement).toBe(link());
    expect(link()?.getAttribute("data-delivery")).toBe("queued");
    click(link());
    await flushAsync();
    expect(document.activeElement).toBe(ui.container.querySelector(".receipt-history"));
    expect(loaded(queued.body_ref.id)).toBe(false);
    click(ui.container.querySelector(".receipt-reveal"));
    await flushAsync(5);
    expect(ui.container.querySelector(".receipt-text")?.textContent).toBe("메뉴 변경");
    expect(loaded(latest.body_ref.id)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    click(back());
    expect(useMissionUiStore.getState().getUi(mission.id)).toMatchObject({
      selectedTaskId: waiting.id, filter: "waiting", search: "#2",
    });
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("편집 담당자에게 지시를 작성하고 초안과 관제에서 열었던 작업의 탭을 유지한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running", { ordinal: 0, title: "API" });
  const next = fakeTask(mission.id, "ready", { ordinal: 1, title: "API 문서" });
  owner.contract.allowed_paths = ["src/api/"];
  next.contract.allowed_paths = ["src/api/schema.ts"];
  const run = fakeRun(mission.id, owner, "running");
  seedStore({ missions: [mission], tasks: [owner, next], runs: [run] });
  const state = () => useMissionUiStore.getState().getUi(mission.id);
  useMissionUiStore.getState().patchUi(mission.id, { filter: "waiting", search: "#2", boardQuery: "API" });
  useMissionUiStore.getState().selectTask(mission.id, next.id, { from: "board", seatTab: "changes" });
  const origin = state().boardOrigin;
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  const contact = () => ui.container.querySelector(".mission-workspace-content [data-contact-owner]");
  const back = () => ui.container.querySelector("[data-return-waiting]");
  const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
  try {
    click(contact());
    await flushAsync();
    expect(state().selectedTaskId).toBe(owner.id);
    expect(document.activeElement).toBe(field());
    setValue(field(), "확인 후 변경 사항을 공유해 주세요");
    click(back());
    expect(state()).toMatchObject({ selectedTaskId: next.id, detailTab: "changes", boardOrigin: origin,
      filter: "waiting", search: "#2", boardQuery: "API" });
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(contact());
    click(contact());
    await flushAsync();
    expect(field().value).toBe("확인 후 변경 사항을 공유해 주세요");
    act(() => seedStore({ runs: [{ ...run, state: "succeeded" }],
      tasks: [{ ...owner, active_run_id: null, state: "succeeded" }] }));
    click(back());
    expect(state().selectedTaskId).toBe(next.id);
    expect(contact()).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-detail-title"));
    expect(send).not.toHaveBeenCalled();
    click(ui.container.querySelector(".mission-board-back"));
    expect(state().rightPane).toBe("board");
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("수정 대기 중인 담당자의 대화에서 먼저 편집 중인 작업을 보고 초안으로 돌아간다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running", { ordinal: 0, title: "API" });
  const next = fakeTask(mission.id, "ready", { ordinal: 1, title: "API 문서" });
  owner.contract.allowed_paths = ["src/api/index.ts"];
  next.contract.allowed_paths = ["src/api/"];
  const run = fakeRun(mission.id, owner, "running");
  seedStore({ missions: [mission], tasks: [owner, next], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    click(ui.container.querySelector(".crew-edit-waits summary"));
    click(ui.container.querySelector(`[data-edit-chat="${next.id}"]`));
    await flushAsync();
    expect(ui.container.querySelector<HTMLSelectElement>(".team-editor select")?.value).toBe(next.id);
    const field = ui.container.querySelector<HTMLTextAreaElement>(".team-editor textarea")!;
    setValue(field, "최신 규격 확인");
    const link = ui.container.querySelector(".team-delivery [data-chat-locate]")!;
    expect(link.parentElement?.textContent).toContain("src/api/index.ts");
    click(link);
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${owner.id}"] .orchestration-title`));
    click(ui.container.querySelector(".orchestration-restore"));
    expect(document.activeElement).toBe(link);
    expect(field.value).toBe("최신 규격 확인");
    const editor = () => ui.container.querySelector<HTMLTextAreaElement>(".team-editor textarea")!;
    const contact = () => ui.container.querySelector(`.team-delivery [data-contact-owner="${owner.id}"]`);
    click(contact());
    await flushAsync();
    expect(ui.container.querySelector(".team-editor select")).toHaveProperty("value", owner.id);
    expect(editor().value).toBe("");
    setValue(editor(), "API 변경 내용을 알려 주세요");
    click(ui.container.querySelector(`[data-chat-back-waiting="${next.id}"]`));
    await flushAsync();
    expect(editor().value).toBe("최신 규격 확인");
    click(contact());
    await flushAsync();
    expect(editor().value).toBe("API 변경 내용을 알려 주세요");
    pressKey(editor(), "Escape");
    await flushAsync();
    expect(editor().value).toBe("최신 규격 확인");
    act(() => seedStore({ runs: [{ ...run, state: "succeeded" }] }));
    expect(ui.container.querySelector(".team-delivery [data-chat-locate]")).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it("관제를 다시 열어도 편집 대기 작업의 시작을 알리고 기존 초안은 수신자 확인 전까지 보내지 않는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running", { ordinal: 0 });
  const waiting = fakeTask(mission.id, "ready", { ordinal: 1, title: "문서 갱신" });
  owner.contract.allowed_paths = ["api/"];
  waiting.contract.allowed_paths = ["api/users.ts"];
  const run = fakeRun(mission.id, owner, "running");
  seedStore({ missions: [mission], tasks: [owner, waiting], runs: [run] });
  const board = (key: string) => <OrchestrationBoard key={key} mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board("before"));
  const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-editor textarea")!;
  const status = () => ui.container.querySelector(".team-edit-context [role=status]")?.textContent;
  try {
    click(ui.container.querySelector(".crew-edit-waits summary"));
    click(ui.container.querySelector(`[data-edit-chat="${waiting.id}"]`));
    await flushAsync();
    setValue(field(), "새 규격을 반영해 주세요");
    click(ui.container.querySelector(".team-delivery [data-contact-owner]"));
    await flushAsync();
    setValue(field(), "현재 규격은 무엇인가요?");
    ui.rerender(board("reopened"));
    await flushAsync();
    expect(status()).toContain("api/users.ts");
    click(ui.container.querySelector(".team-collapse-chat"));
    expect(ui.container.querySelector(".team-edit-context")).toBeNull();
    ui.rerender(board("after"));
    click(ui.container.querySelector(".team-next-draft"));
    await flushAsync();
    expect(status()).toContain("api/users.ts");
    expect(field().value).toBe("현재 규격은 무엇인가요?");
    click(ui.container.querySelector(".team-talk > header button"));
    click(ui.container.querySelector(".team-talk > header button"));
    await flushAsync();
    expect(ui.container.querySelector("[data-chat-back-waiting]")?.getAttribute("aria-keyshortcuts")).toBe("Escape");
    const started = { ...waiting, state: "running" as const };
    const next = fakeRun(mission.id, started, "running");
    act(() => seedStore({
      tasks: [{ ...owner, state: "succeeded", active_run_id: null }, started],
      runs: [{ ...run, state: "succeeded" }, next],
    }));
    expect(status()).toBe(t("missions.taskStatus.running"));
    expect(field().value).toBe("현재 규격은 무엇인가요?");
    pressKey(field(), "Escape");
    await flushAsync();
    expect(ui.container.querySelector(".team-editor select")).toHaveProperty("value", waiting.id);
    expect(field().value).toBe("새 규격을 반영해 주세요");
    expect(ui.container.querySelector(".team-editor [data-testid=draft-recipient]")).not.toBeNull();
    expect(ui.container.querySelector(".team-editor .mission-composer-send")).toHaveProperty("disabled", true);
    click(ui.container.querySelector(".team-collapse-chat"));
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-crew-task="${waiting.id}"]`));
  } finally { ui.unmount(); client.dispose(); }
});

it("편집 담당자에게 쓰던 중 대기가 풀리면 남은 결정과 시작한 작업의 요청을 대화 전환 없이 연다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running", { ordinal: 0 });
  const waiting = fakeTask(mission.id, "ready", { ordinal: 1 });
  owner.contract.allowed_paths = ["src/"];
  waiting.contract.allowed_paths = ["src/form.ts"];
  const run = fakeRun(mission.id, owner, "running");
  const limit = fakeDecision(mission.id, { kind: "budget", blocking: true });
  seedStore({ missions: [mission], tasks: [owner, waiting], runs: [run], decisions: [limit] });
  const open = vi.fn();
  const board = (decisions: Array<typeof limit>, disconnected = false) => <OrchestrationBoard mission={mission}
    decisions={decisions} disconnected={disconnected} openDecision={open} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board([limit]));
  const context = () => ui.container.querySelector(".team-edit-context")!;
  const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-editor textarea")!;
  try {
    click(ui.container.querySelector(".crew-edit-waits summary"));
    click(ui.container.querySelector(`[data-edit-chat="${owner.id}"]`));
    await flushAsync();
    setValue(field(), "현재 파일 상태 확인");
    expect(context().textContent).toContain("src/form.ts");
    expect(context().querySelector("[data-chat-gate]")?.textContent).toContain(t("missions.banner.kind.budget"));
    act(() => seedStore({ tasks: [{ ...owner, state: "succeeded", active_run_id: null }], runs: [{ ...run, state: "succeeded" }] }));
    expect(context().textContent).not.toContain("src/form.ts");
    click(context().querySelector("[data-chat-gate]"));
    expect(open).toHaveBeenLastCalledWith(limit.id);
    const started = { ...waiting, state: "running" as const };
    const next = fakeRun(mission.id, started, "running");
    const approval = fakeDecision(mission.id, { kind: "approval", blocking: true,
      requesting_run_id: next.id, affected_task_ids: [started.id] });
    act(() => seedStore({ tasks: [started], runs: [next], decisions: [{ ...limit, state: "answered" }, approval] }));
    ui.rerender(board([approval], true));
    expect(context().querySelector("[data-chat-gate], [data-waiter-request]")).toBeNull();
    ui.rerender(board([approval]));
    expect(context().querySelector("[data-chat-gate]")).toBeNull();
    const action = context().querySelector<HTMLButtonElement>("[data-waiter-request]")!;
    expect(action.textContent).toContain(t("missions.talk.reviewApproval"));
    action.focus();
    click(action);
    expect(open).toHaveBeenLastCalledWith(approval.id);
    act(() => seedStore({ decisions: [{ ...approval, state: "answered" }] }));
    click(action);
    expect(open).toHaveBeenCalledTimes(2);
    ui.rerender(board([]));
    expect(document.activeElement).toBe(context().querySelector("[data-chat-back-waiting]"));
    expect(ui.container.querySelector(".team-editor select")).toHaveProperty("value", owner.id);
    expect(field().value).toBe("현재 파일 상태 확인");
    setValue(ui.container.querySelector<HTMLSelectElement>(".team-editor select")!, started.id);
    expect(ui.container.querySelector(".team-edit-context")).toBeNull();
    expect(useMissionUiStore.getState().getUi(mission.id).teamChat?.editLink).toBeUndefined();
  } finally { ui.unmount(); client.dispose(); }
});

it("같은 담당자와 연결된 대기 작업을 바꾸고 완료한 작업을 확인해도 대화 상대와 검색을 유지한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running", { ordinal: 0 });
  const first = fakeTask(mission.id, "ready", { ordinal: 1 });
  const second = fakeTask(mission.id, "ready", { ordinal: 2 });
  owner.contract.allowed_paths = ["src/"];
  first.contract.allowed_paths = ["src/a.ts"];
  second.contract.allowed_paths = ["src/b.ts"];
  const run = fakeRun(mission.id, owner, "running");
  seedStore({ missions: [mission], tasks: [owner, first, second], runs: [run] });
  useMissionUiStore.getState().patchUi(mission.id, { boardQuery: "hidden" });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const link = (id: string) => ui.container.querySelector(`[data-edit-waiter="${id}"] [data-edit-chat="${owner.id}"]`);
  const related = () => ui.container.querySelector(".team-edit-context button");
  const recipient = () => ui.container.querySelector<HTMLSelectElement>(".team-editor select")!;
  try {
    click(ui.container.querySelector(".crew-edit-waits summary"));
    click(link(first.id));
    await flushAsync();
    expect(related()?.getAttribute("data-chat-back-waiting")).toBe(first.id);
    click(link(second.id));
    expect(related()?.getAttribute("data-chat-back-waiting")).toBe(second.id);
    expect(recipient().value).toBe(owner.id);
    act(() => seedStore({ tasks: [{ ...second, state: "succeeded" }] }));
    expect(related()?.textContent).toContain(t("missions.crew.locate"));
    click(related());
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${second.id}"] .orchestration-title`));
    click(ui.container.querySelector(".orchestration-restore"));
    expect(document.activeElement).toBe(related());
    expect(recipient().value).toBe(owner.id);
    expect(useMissionUiStore.getState().getUi(mission.id).boardQuery).toBe("hidden");
    click(link(first.id));
    click(related());
    expect(recipient().value).toBe(first.id);
    expect(related()).toBeNull();
    setValue(recipient(), owner.id);
    expect(related()).toBeNull();
    setValue(recipient(), first.id);
    await flushAsync();
    const draft = () => ui.container.querySelector<HTMLTextAreaElement>(".team-editor textarea")!;
    setValue(draft(), "새 규격 정리");
    click(ui.container.querySelector(".team-delivery [data-contact-owner]"));
    await flushAsync();
    act(() => seedStore({ tasks: [{ ...first, state: "succeeded" }] }));
    expect(related()?.textContent).toContain(t("missions.talk.readOnlyDraft"));
    click(related());
    await flushAsync();
    expect(draft().value).toBe("새 규격 정리");
    expect(draft().readOnly).toBe(true);
  } finally { ui.unmount(); client.dispose(); }
});

it("대화 없이 작업이 끝나도 선택한 담당자의 작업 흐름과 기록을 유지한다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "succeeded");
  const run = fakeRun(mission.id, task, "succeeded");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const board = (state: typeof mission.state) => <OrchestrationBoard mission={{ ...mission, state }} decisions={[]}
    disconnected={false} openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board("running"));
  try {
    click(ui.container.querySelector(`[data-crew-explore="${task.id}"]`));
    ui.rerender(board("completed"));
    expect(ui.container.querySelector(".crew-flow")?.textContent).toContain(task.title);
    expect(ui.container.querySelector(".team-talk > header")).toBeNull();
    click(ui.container.querySelector(".crew-flow-heading button"));
    expect(ui.container.querySelector(`[data-crew-task="${task.id}"]`)).not.toBeNull();
  } finally { ui.unmount(); }
});

it("편집 대기는 중복 실행과 읽기 작업을 빼고 선행 작업이 끝난 작업만 집계한다", () => {
  const mission = fakeMission();
  const writer = fakeTask(mission.id, "running");
  const reader = fakeTask(mission.id, "running", { kind: "research" });
  const waiting = fakeTask(mission.id, "ready");
  const later = fakeTask(mission.id, "planned", { depends_on: [writer.id] });
  const limited = fakeTask(mission.id, "blocked", { blocked_code: "provider_rate_limited" });
  const scheduled = fakeTask(mission.id, "ready", { dispatch_after_unix_ms: "4000000000000" });
  const tasks = [writer, reader, waiting, later, limited, scheduled];
  for (const task of tasks) task.contract.allowed_paths = ["app/"];
  const byId = new Map(tasks.map(task => [task.id, task]));
  const held = [writer.id, reader.id, writer.id];
  expect([...editWaits(mission, byId, held)]).toEqual([[waiting.id, [{ owner: writer, paths: ["app/"] }]]]);
  expect(editWaits({ ...mission, state: "paused" }, byId, held).size).toBe(0);
});

it("겹치는 경로를 더 구체적인 범위로 한 번씩만 표시하고 비슷한 폴더는 제외한다", () => {
  const mission = fakeMission();
  const writer = fakeTask(mission.id, "running");
  const waiting = fakeTask(mission.id, "ready");
  writer.contract.allowed_paths = ["src/ui/a.ts", "src/ui/b.ts", "src/ui-kit/c.ts", "docs/", "index.ts"];
  waiting.contract.allowed_paths = ["src/ui/", "src/ui/a.ts", "docs/guide/", "docs/guide/", "index.ts", "docs/intro.md"];
  const byId = new Map([writer, waiting].map(task => [task.id, task]));
  expect(editWaits(mission, byId, [writer.id, writer.id]).get(waiting.id)).toEqual([
    { owner: writer, paths: ["src/ui/a.ts", "src/ui/b.ts", "docs/guide/", "index.ts", "docs/intro.md"] },
  ]);
});

it("겹치는 경로를 읽던 중 담당자가 끝나면 남은 담당자 링크로 초점을 옮긴다", () => {
  const mission = fakeMission();
  const first = { owner: fakeTask(mission.id, "running"), paths: ["a.ts", "b.ts"] };
  const second = { owner: fakeTask(mission.id, "running"), paths: ["c.ts"] };
  const locate = vi.fn();
  const ui = renderUi(<EditWaitLinks source="card" wait={[first, second]} locate={locate} />);
  try {
    click(ui.container.querySelector(".more-edit-paths button"));
    ui.container.querySelector<HTMLElement>(".more-edit-paths ul")!.focus();
    ui.rerender(<EditWaitLinks source="card" wait={[second]} locate={locate} />);
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-edit-owner="${second.owner.id}"]`));
    expect(locate).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("여러 담당자가 편집 중이면 한 대기 작업에서 전부 찾아가고 끝난 담당자만 제거한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const api = fakeTask(mission.id, "running", { ordinal: 0, title: "API" });
  const uiTask = fakeTask(mission.id, "running", { ordinal: 1, title: "화면" });
  const next = fakeTask(mission.id, "ready", { ordinal: 2, title: "정리" });
  api.contract.allowed_paths = ["src/api/a.ts", "src/api/b.ts"];
  uiTask.contract.allowed_paths = ["src/ui/"];
  next.contract.allowed_paths = ["src/"];
  const first = fakeRun(mission.id, api, "running");
  const second = fakeRun(mission.id, uiTask, "running");
  seedStore({ missions: [mission], tasks: [api, uiTask, next], runs: [second, first] });
  const board = (disconnected = false) => <OrchestrationBoard mission={mission} decisions={[]} disconnected={disconnected}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board());
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  const ids = () => [...ui.container.querySelectorAll<HTMLElement>("[data-crew-owner]")].map(el => el.dataset.crewOwner);
  try {
    expect(find(".crew-edit-waits summary").textContent).toContain(t("missions.crew.editQueue", { count: 1 }));
    expect(ids()).toEqual([api.id, uiTask.id]);
    expect(find(".crew-edit-waits").textContent).toContain("src/api/a.ts");
    expect(find(".crew-edit-waits").textContent).toContain("src/ui/");
    expect(ui.container.querySelectorAll("[data-edit-owner]")).toHaveLength(2);
    const stage = find(".mission-flow [data-phase=implementing] button");
    if (stage.getAttribute("aria-expanded") !== "true") click(stage);
    const flowLink = find(`.mission-flow [data-flow-parent="${uiTask.id}"]`);
    click(flowLink);
    expect(document.activeElement).toBe(find(`[data-board-task="${uiTask.id}"] .orchestration-title`));
    click(find(".orchestration-restore"));
    expect(document.activeElement).toBe(flowLink);
    const list = find(".board-task-list") as HTMLDetailsElement;
    if (!list.open) click(find(".board-task-list > summary"));
    const search = find(".board-task-list input[type=search]") as HTMLInputElement;
    setValue(search, "b.ts #3");
    const card = find(`[data-board-task="${next.id}"]`);
    expect(card.querySelector(".edit-wait-scopes bdi")?.textContent).toBe("src/api/b.ts");
    expect(card.querySelector(".more-edit-paths li")).toBeNull();
    const more = card.querySelector<HTMLButtonElement>(".more-edit-paths button")!;
    expect(more.getAttribute("aria-expanded")).toBe("false");
    click(more);
    expect(card.querySelector(".more-edit-paths li")?.textContent).toBe("src/api/a.ts");
    expect(card.querySelectorAll("[data-edit-owner]")).toHaveLength(2);
    pressKey(more, "Escape");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more);
    setValue(search, "");
    for (const selector of [".mission-flow", `[data-board-task="${next.id}"]`]) {
      const contact = find(`${selector} [data-contact-owner="${uiTask.id}"]`);
      expect(contact.dataset.instructRun).toBe(second.id);
      click(contact);
      await flushAsync();
      expect(find(".team-editor select")).toHaveProperty("value", uiTask.id);
      const context = find(".team-edit-context");
      expect(context.textContent).toContain(t("missions.board.editWaitMany", { count: 2 }));
      expect(context.textContent).toContain("src/ui/");
      expect(context.textContent).not.toContain("src/api/");
      expect(find(".team-collapse-chat").getAttribute("aria-keyshortcuts")).toBe("Escape");
      click(find(".team-collapse-chat"));
      expect(document.activeElement).toBe(contact);
    }
    click(find(".crew-edit-waits summary"));
    const ownerChat = find(`[data-edit-chat="${uiTask.id}"]`);
    click(ownerChat);
    await flushAsync();
    expect(find(".team-editor select")).toHaveProperty("value", uiTask.id);
    const toggle = find("[data-edit-others]");
    click(toggle);
    expect(find(".team-edit-peers .edit-wait-links").textContent).toContain("src/api/a.ts");
    const morePeer = find(".team-edit-peers .more-edit-paths button");
    click(morePeer);
    expect(find(".team-edit-peers .more-edit-paths li").textContent).toBe("src/api/b.ts");
    pressKey(morePeer, "Escape");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(morePeer.getAttribute("aria-expanded")).toBe("false");
    expect(find(`.team-edit-peers [data-contact-owner="${uiTask.id}"]`)).toBeNull();
    const peerLink = find(`[data-chat-locate="parent:peer:${api.id}"]`);
    click(peerLink);
    expect(document.activeElement).toBe(find(`[data-board-task="${api.id}"] .orchestration-title`));
    click(find(".orchestration-restore"));
    expect(document.activeElement).toBe(peerLink);
    pressKey(peerLink, "Escape", { isComposing: true });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    pressKey(peerLink, "Escape");
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(find(".team-editor select")).toHaveProperty("value", uiTask.id);
    ui.rerender(board(true));
    expect(find(".team-edit-context").textContent).not.toContain("src/ui/");
    ui.rerender(board());
    expect(find(".team-edit-context").textContent).toContain("src/ui/");
    const restoredChat = find(`[data-edit-chat="${uiTask.id}"]`);
    click(find(".team-collapse-chat"));
    expect(document.activeElement).toBe(restoredChat);
    click(find(`[data-edit-chat="${next.id}"]`));
    await flushAsync();
    const draft = find(".team-editor textarea") as HTMLTextAreaElement;
    setValue(draft, "두 변경 확인 후 진행");
    const link = find(`[data-chat-locate="parent:edit:${uiTask.id}"]`);
    click(link);
    expect(document.activeElement).toBe(find(`[data-board-task="${uiTask.id}"] .orchestration-title`));
    act(() => seedStore({ runs: [{ ...first, state: "succeeded" }] }));
    expect(ids()).toEqual([uiTask.id]);
    click(find(".orchestration-restore"));
    expect(document.activeElement).toBe(link);
    expect(draft.value).toBe("두 변경 확인 후 진행");
    click(find(`[data-crew-explore="${uiTask.id}"]`));
    click(find(`[data-edit-peer="${next.id}"]`));
    expect(find(`[data-edit-peer="${uiTask.id}"]`).textContent).toContain(uiTask.title);
    ui.rerender(board(true));
    expect(ids()).toEqual([]);
    ui.rerender(board());
    expect(ids()).toEqual([uiTask.id]);
    act(() => seedStore({ runs: [{ ...second, state: "succeeded" }] }));
    expect(find(".crew-edit-waits")).toBeNull();
    expect(find(".crew-edit-peers")).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it("대기 작업에서 두 편집 담당자를 오가며 각 초안을 유지하고 마지막 담당자에게 바로 이어 쓴다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const api = fakeTask(mission.id, "running", { ordinal: 0, title: "개선" });
  const view = fakeTask(mission.id, "running", { ordinal: 1, title: "개선" });
  const waiting = fakeTask(mission.id, "ready", { ordinal: 2 });
  api.contract.allowed_paths = ["app/api.ts"];
  view.contract.allowed_paths = ["app/view.ts"];
  waiting.contract.allowed_paths = ["app/"];
  const apiRun = fakeRun(mission.id, api, "running");
  const viewRun = fakeRun(mission.id, view, "running");
  seedStore({ missions: [mission], tasks: [api, view, waiting], runs: [apiRun, viewRun] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-editor textarea")!;
  const recipient = () => ui.container.querySelector<HTMLSelectElement>(".team-editor select")!.value;
  const contact = (id: string) => ui.container.querySelector(`.team-edit-peers [data-contact-owner="${id}"]`);
  const toggle = () => ui.container.querySelector("[data-edit-others]");
  try {
    click(ui.container.querySelector(".crew-edit-waits summary"));
    const start = ui.container.querySelector(`[data-edit-chat="${waiting.id}"]`);
    click(start);
    await flushAsync();
    setValue(field(), "두 변경 확인");
    click(ui.container.querySelector(`.team-delivery [data-contact-owner="${api.id}"]`));
    await flushAsync();
    setValue(field(), "API 초안");
    click(toggle());
    expect(contact(view.id)?.getAttribute("data-instruct-run")).toBe(viewRun.id);
    click(contact(view.id));
    await flushAsync();
    expect(recipient()).toBe(view.id);
    expect(field().value).toBe("");
    setValue(field(), "화면 초안");
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    click(toggle());
    click(contact(api.id));
    await flushAsync();
    expect(field().value).toBe("API 초안");
    act(() => seedStore({ tasks: [{ ...api, state: "succeeded", active_run_id: null }],
      runs: [{ ...apiRun, state: "succeeded" }] }));
    expect(recipient()).toBe(api.id);
    expect(toggle()).toBeNull();
    expect(contact(view.id)).not.toBeNull();
    click(contact(view.id));
    await flushAsync();
    expect(field().value).toBe("화면 초안");
    pressKey(field(), "Escape");
    await flushAsync();
    expect(recipient()).toBe(waiting.id);
    expect(field().value).toBe("두 변경 확인");
    click(ui.container.querySelector(".team-collapse-chat"));
    expect(document.activeElement).toBe(start);
  } finally { ui.unmount(); client.dispose(); }
});

it("다른 편집 담당자의 질문과 승인에 직접 접근하고, 종료 중에는 작업 기록만 열 수 있다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const first = fakeTask(mission.id, "running", { ordinal: 0 });
  const quiet = fakeTask(mission.id, "running", { ordinal: 1 });
  const second = fakeTask(mission.id, "running", { ordinal: 2 });
  const waiting = fakeTask(mission.id, "ready", { ordinal: 3 });
  quiet.contract.allowed_paths = ["lib/utils.ts"];
  const quietRun = fakeRun(mission.id, quiet, "running");
  first.contract.allowed_paths = ["lib/a.ts"];
  second.contract.allowed_paths = ["lib/b.ts"];
  waiting.contract.allowed_paths = ["lib/"];
  const a = fakeRun(mission.id, first, "running");
  const b = fakeRun(mission.id, second, "running");
  const request = fakeDecision(mission.id, { requesting_run_id: b.id, affected_task_ids: [second.id],
    kind: "approval", blocking: true });
  const old = { ...request, id: "previous", requesting_run_id: "past" };
  const question = fakeDecision(mission.id, { requesting_run_id: b.id, affected_task_ids: [second.id],
    kind: "product", blocking: false });
  const decisions = [old, question, request];
  useMissionUiStore.setState({ showFleetOutput: false });
  seedStore({ missions: [mission], tasks: [first, quiet, second, waiting], runs: [a, quietRun, b], decisions });
  const openDecision = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={decisions} disconnected={false}
    openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    click(ui.container.querySelector(".crew-edit-waits summary"));
    click(ui.container.querySelector(`[data-edit-chat="${first.id}"]`));
    await flushAsync();
    const toggle = ui.container.querySelector<HTMLButtonElement>("[data-edit-others]")!;
    expect(toggle.textContent).toContain(t("missions.talk.requestCount", { count: 2 }));
    expect(ui.container.querySelector(".team-edit-context [data-chat-gate]")?.getAttribute("data-chat-gate")).toBe(request.id);
    click(toggle);
    expect(ui.container.querySelector(".team-edit-context [data-chat-gate]")).toBeNull();
    expect(ui.container.querySelector(".team-edit-peers [data-contact-owner]")?.getAttribute("data-contact-owner")).toBe(second.id);
    const action = ui.container.querySelector<HTMLButtonElement>(".team-edit-peers .task-contact-request")!;
    click(action);
    expect(openDecision).toHaveBeenCalledWith(request.id);
    const more = ui.container.querySelector<HTMLDetailsElement>(".team-edit-peers .chat-requests")!;
    act(() => {
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
    });
    const other = more.querySelector("button")!;
    expect(more.querySelectorAll("button")).toHaveLength(1);
    click(other);
    expect(openDecision).toHaveBeenLastCalledWith(question.id);
    // The board can still hold the previous decision list while the store has already received an answer.
    act(() => seedStore({ decisions: [{ ...question, state: "answered" }] }));
    click(other);
    expect(openDecision).toHaveBeenCalledTimes(2);
    pressKey(other, "Escape");
    expect(more.open).toBe(false);
    expect(document.activeElement).toBe(more.querySelector("summary"));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(ui.container.querySelector(".team-editor select")).toHaveProperty("value", first.id);
    act(() => seedStore({ runs: [{ ...quietRun, state: "succeeded" }] }));
    action.focus();
    act(() => seedStore({ runs: [{ ...b, state: "stopping" }] }));
    expect(toggle.querySelector("strong")).toBeNull();
    expect(ui.container.querySelector(".team-edit-peers .chat-requests")).toBeNull();
    expect(ui.container.querySelector(".team-edit-peers [data-contact-owner]")).toBeNull();
    expect(document.activeElement).toBe(toggle);
    const record = ui.container.querySelector<HTMLButtonElement>(".team-edit-peers [data-chat-locate]")!;
    record.focus();
    act(() => seedStore({ runs: [{ ...b, state: "cancelled" }] }));
    expect(ui.container.querySelector("[data-edit-others]")).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector("[data-chat-back-waiting]"));
  } finally { ui.unmount(); client.dispose(); }
});

it("편집 담당자가 재시도해도 이전 지시는 새 실행에 보내지 않고 대기 작업 제목으로 복귀한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running", { ordinal: 0 });
  const waiting = fakeTask(mission.id, "ready", { ordinal: 1 });
  owner.contract.allowed_paths = ["app/"];
  waiting.contract.allowed_paths = ["app/view.ts"];
  const run = fakeRun(mission.id, owner, "running");
  seedStore({ missions: [mission], tasks: [owner, waiting], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const contact = () => ui.container.querySelector(`[data-edit-chat="${owner.id}"]`);
  try {
    click(ui.container.querySelector(".crew-edit-waits summary"));
    click(contact());
    await flushAsync();
    setValue(ui.container.querySelector<HTMLTextAreaElement>(".team-editor textarea")!, "이전 시도에 대한 지시");
    const retry = { ...owner, attempt_count: owner.attempt_count + 1 };
    const next = fakeRun(mission.id, retry, "running");
    act(() => seedStore({ tasks: [retry], runs: [{ ...run, state: "failed" }, next] }));
    expect(contact()?.getAttribute("data-instruct-run")).toBe(next.id);
    expect(ui.container.querySelector(".team-editor .mission-composer-send")).toHaveProperty("disabled", true);
    click(ui.container.querySelector(".team-collapse-chat"));
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-edit-task="${waiting.id}"]`));
    click(contact());
    await flushAsync();
    expect(ui.container.querySelector(".team-editor textarea")).toHaveProperty("value", "이전 시도에 대한 지시");
    expect(ui.container.querySelector(".team-editor .mission-composer-send")).toHaveProperty("disabled", true);
  } finally { ui.unmount(); client.dispose(); }
});

it("편집 대기 항목에서 현재 실행의 승인과 답변 초안을 우선하고 종료 중에는 담당 작업만 안내한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running", { ordinal: 0 });
  const waiting = fakeTask(mission.id, "ready", { ordinal: 1 });
  owner.contract.allowed_paths = ["src/"];
  waiting.contract.allowed_paths = ["src/api.ts"];
  const run = fakeRun(mission.id, owner, "running");
  const request = { requesting_run_id: run.id, affected_task_ids: [owner.id] };
  const question = fakeDecision(mission.id, { ...request, kind: "product", blocking: false, options: [] });
  const approval = fakeDecision(mission.id, { ...request, kind: "approval", blocking: true });
  const old = fakeDecision(mission.id, { ...request, kind: "approval", requesting_run_id: "previous" });
  const decisions = [old, question, approval];
  seedStore({ missions: [mission], tasks: [owner, waiting], runs: [run], decisions });
  const decide = vi.fn();
  const board = (items: typeof decisions) => <OrchestrationBoard mission={mission} decisions={items} disconnected={false}
    openDecision={decide} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board(decisions));
  const row = () => ui.container.querySelector(`[data-edit-waiter="${waiting.id}"]`)!;
  const card = () => ui.container.querySelector(`[data-board-task="${waiting.id}"] [data-contact-owner]`);
  try {
    click(ui.container.querySelector(".crew-edit-waits summary"));
    expect(row().querySelector(`[data-edit-chat="${owner.id}"]`)).toBeNull();
    expect(card()?.textContent).toContain(t("missions.talk.reviewApproval"));
    click(row().querySelector(".task-contact-request"));
    expect(decide).toHaveBeenLastCalledWith(approval.id);
    click(row().querySelector(`[data-edit-chat="${waiting.id}"]`));
    await flushAsync();
    const delivery = ui.container.querySelector(".team-delivery")!;
    expect(delivery.textContent).toContain("src/api.ts");
    click(delivery.querySelector(".task-contact-request"));
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide).toHaveBeenLastCalledWith(approval.id);
    expect(delivery.querySelector("[data-chat-gate]")).toBeNull();
    expect(ui.container.querySelector("[data-edit-decision]")).toBeNull();
    const limit = fakeDecision(mission.id, { kind: "budget", blocking: true, created_at: "2026-09-14T00:00:00Z" });
    act(() => seedStore({ decisions: [limit] }));
    ui.rerender(board([...decisions, limit]));
    expect(delivery.textContent).toContain("src/api.ts");
    expect(delivery.querySelector("[data-owner-request]")?.getAttribute("data-owner-request")).toBe(approval.id);
    expect(ui.container.querySelector("[data-edit-decision]")?.getAttribute("data-edit-decision")).toBe(limit.id);
    const shortcut = delivery.querySelector("[data-chat-gate]");
    expect(shortcut?.textContent).toContain(t("missions.banner.kind.budget"));
    click(shortcut);
    expect(decide).toHaveBeenLastCalledWith(limit.id);
    // The store can receive an answer before the board gets updated props.
    act(() => seedStore({ decisions: [{ ...limit, state: "answered" }] }));
    click(shortcut);
    expect(decide).toHaveBeenCalledTimes(3);
    act(() => {
      seedStore({ decisions: [{ ...approval, state: "answered" }] });
      updateAnswer(question, { text: "이전 규격 유지" });
    });
    ui.rerender(board([old, question]));
    expect(card()?.textContent).toContain(t("missions.decision.resumeDraft"));
    click(card());
    expect(decide).toHaveBeenLastCalledWith(question.id);
    act(() => seedStore({ runs: [{ ...run, state: "stopping" }] }));
    expect(card()).toBeNull();
    expect(row().querySelector(".task-contact-request")).toBeNull();
    expect(row().querySelector("[data-crew-owner]")).not.toBeNull();
  } finally {
    ui.unmount();
    updateAnswer(question, { text: "" });
    client.dispose();
  }
});

it("같은 담당자를 기다리는 여러 항목에서 대화와 카드 복귀는 선택한 항목과 검색 조건을 유지한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running", { ordinal: 0 });
  const first = fakeTask(mission.id, "ready", { ordinal: 1 });
  const second = fakeTask(mission.id, "ready", { ordinal: 2 });
  owner.contract.allowed_paths = ["src/"];
  first.contract.allowed_paths = ["src/a.ts"];
  second.contract.allowed_paths = ["src/b.ts"];
  const run = fakeRun(mission.id, owner, "running");
  seedStore({ missions: [mission], tasks: [owner, first, second], runs: [run] });
  useMissionUiStore.getState().patchUi(mission.id, { boardQuery: "hidden" });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  try {
    click(find(".crew-edit-waits summary"));
    const row = find(`[data-edit-waiter="${second.id}"]`);
    const chat = row.querySelector(`[data-edit-chat="${owner.id}"]`)!;
    click(chat);
    await flushAsync();
    click(find(".team-collapse-chat"));
    expect(document.activeElement).toBe(chat);
    const link = row.querySelector("[data-crew-owner]")!;
    click(link);
    expect(document.activeElement).toBe(find(`[data-board-task="${owner.id}"] .orchestration-title`));
    click(find(".orchestration-restore"));
    expect(document.activeElement).toBe(link);
    expect(find("[data-board-task]")).toBeNull();
    const title = row.querySelector("[data-edit-task]")!;
    click(title);
    expect(document.activeElement).toBe(find(`[data-board-task="${second.id}"] .orchestration-title`));
    click(find(".orchestration-restore"));
    expect(document.activeElement).toBe(title);
    expect(useMissionUiStore.getState().getUi(mission.id).boardQuery).toBe("hidden");
    click(link);
    const started = { ...second, state: "running" as const };
    const nextRun = fakeRun(mission.id, started, "running");
    act(() => seedStore({
      tasks: [{ ...owner, state: "succeeded", active_run_id: null }, started],
      runs: [{ ...run, state: "succeeded" }, nextRun],
    }));
    click(find(".orchestration-restore"));
    expect(find(".crew-edit-waits")).toBeNull();
    expect(document.activeElement).toBe(find(`[data-crew-task="${second.id}"]`));
  } finally { ui.unmount(); client.dispose(); }
});

it("여러 편집 담당자에 대한 한 결정에서 기다리는 작업 수와 경로를 중복 없이 보여 준다", () => {
  const mission = fakeMission();
  const api = fakeTask(mission.id, "running", { ordinal: 0 });
  const ui = fakeTask(mission.id, "running", { ordinal: 1 });
  const all = fakeTask(mission.id, "ready", { ordinal: 2 });
  const onlyApi = fakeTask(mission.id, "ready", { ordinal: 3 });
  api.contract.allowed_paths = ["src/api/"];
  ui.contract.allowed_paths = ["src/ui/"];
  all.contract.allowed_paths = ["src/"];
  onlyApi.contract.allowed_paths = ["src/api/a.ts", "src/api/b.ts"];
  const gate = fakeDecision(mission.id, { blocking: true, kind: "plan", affected_task_ids: [api.id, ui.id] });
  const first = fakeRun(mission.id, api, "running");
  const second = fakeRun(mission.id, ui, "running");
  seedStore({ missions: [mission], tasks: [api, ui, all, onlyApi], runs: [first, second] });
  const view = renderUi(<OrchestrationBoard mission={mission} decisions={[gate]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const find = (selector: string) => view.container.querySelector<HTMLElement>(selector)!;
  const label = (count: number) => t("missions.crew.editImpact", { count });
  try {
    expect(find(".crew-attention-list").textContent).toContain(label(2));
    expect(find(`[data-crew-explore="${api.id}"]`).textContent).toContain(label(2));
    expect(find(`[data-crew-explore="${ui.id}"]`).textContent).toContain(label(1));
    click(find(`[data-crew-explore="${api.id}"]`));
    expect(find(`[data-edit-peer="${onlyApi.id}"]`).textContent).toContain("src/api/a.ts");
    click(find(".crew-edit-peers .more-edit-paths button"));
    expect(find(".crew-edit-peers .more-edit-paths li").textContent).toBe("src/api/b.ts");
    const filter = find(".board-task-list .orchestration-summary select") as HTMLSelectElement;
    setValue(filter, "missions.team.editWait");
    expect(view.container.querySelectorAll("[data-board-task]")).toHaveLength(2);
    const search = find(".board-task-list input[type=search]") as HTMLInputElement;
    setValue(search, "src/api/a.ts #4");
    expect(view.container.querySelectorAll("[data-board-task]")).toHaveLength(1);
    expect(find("[data-board-task]").dataset.boardTask).toBe(onlyApi.id);
    act(() => seedStore({ runs: [{ ...first, state: "succeeded" }] }));
    expect(find(".crew-attention-list").textContent).toContain(label(1));
    expect(find(".crew-edit-peers")).toBeNull();
    expect(find("[data-board-task]")).toBeNull();
    setValue(search, "");
    expect(view.container.querySelectorAll("[data-board-task]")).toHaveLength(1);
    expect(find("[data-board-task]").dataset.boardTask).toBe(all.id);
  } finally { view.unmount(); }
});

it("편집 외에 새 실행을 막는 결정이 있으면 현재 결정 중 가장 오래된 것부터 안내한다", () => {
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running");
  const waiting = fakeTask(mission.id, "ready");
  owner.contract.allowed_paths = ["src/"];
  waiting.contract.allowed_paths = ["src/a.ts"];
  const run = fakeRun(mission.id, owner, "running");
  seedStore({ missions: [mission], tasks: [owner, waiting], runs: [run] });
  const stale = fakeDecision(mission.id, { kind: "approval", blocking: true, requesting_run_id: "old",
    affected_task_ids: [owner.id], created_at: "2026-09-10T00:00:00Z" });
  const first = fakeDecision(mission.id, { blocking: true, created_at: "2026-09-11T00:00:00Z" });
  const last = fakeDecision(mission.id, { blocking: true, created_at: "2026-09-12T00:00:00Z" });
  seedStore({ decisions: [stale, last, first] });
  const openDecision = vi.fn();
  const board = (decisions: Array<typeof first>) => <OrchestrationBoard mission={mission} decisions={decisions} disconnected={false}
    openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board([stale, last, first]));
  try {
    click(ui.container.querySelector(".crew-edit-waits summary"));
    click(ui.container.querySelector("[data-edit-decision]"));
    expect(openDecision).toHaveBeenCalledWith(first.id);
    ui.rerender(board([stale, last, { ...first, state: "answered" }]));
    click(ui.container.querySelector("[data-edit-decision]"));
    expect(openDecision).toHaveBeenLastCalledWith(last.id);
    ui.rerender(board([stale, { ...last, blocking: false }]));
    expect(ui.container.querySelector("[data-edit-decision]")).toBeNull();
    expect(ui.container.querySelector(".crew-edit-waits")?.textContent).toContain(t("missions.board.editResume"));
  } finally { ui.unmount(); }
});

it("수정 범위가 겹치는 카드에서 담당 작업으로 이동하고 실행 종료 시 안내를 지운다", () => {
  const mission = fakeMission();
  const owner = fakeTask(mission.id, "running");
  const next = fakeTask(mission.id, "ready");
  const sibling = fakeTask(mission.id, "ready");
  owner.contract.allowed_paths = ["src/ui/a.ts"];
  next.contract.allowed_paths = ["src/ui/"];
  sibling.contract.allowed_paths = ["src/ui-kit/"];
  const run = fakeRun(mission.id, owner, "running");
  seedStore({ missions: [mission], tasks: [owner, next, sibling], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    const card = ui.container.querySelector(`[data-board-task="${next.id}"]`)!;
    expect(card.textContent).toContain(t("missions.board.editWait", { path: "src/ui/a.ts" }));
    const queue = ui.container.querySelector(".crew-edit-waits")!;
    expect(queue.textContent).toContain("src/ui/a.ts");
    expect(queue.textContent).not.toContain(sibling.title);
    click(queue.querySelector("summary"));
    click(queue.querySelector(`[data-crew-owner="${owner.id}"]`));
    expect(ui.container.querySelector<HTMLDetailsElement>(".board-task-list")?.open).toBe(true);
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${owner.id}"] .orchestration-title`));
    click(ui.container.querySelector(".orchestration-restore"));
    expect(ui.container.querySelector<HTMLDetailsElement>(".board-task-list")?.open).toBe(false);
    expect(ui.container.querySelectorAll("[data-edit-owner]")).toHaveLength(1);
    click(ui.container.querySelector(".board-task-list > summary"));
    click(card.querySelector("[data-edit-owner]"));
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${owner.id}"] .orchestration-title`));
    act(() => seedStore({ runs: [{ ...run, state: "succeeded" }] }));
    expect(ui.container.querySelector("[data-edit-owner]")).toBeNull();
    expect(ui.container.querySelector(".crew-edit-waits")).toBeNull();
  } finally { ui.unmount(); }
});

it("현재 단계에서 실제 병렬 실행과 선행 작업 대기를 구분하고 선행 실패부터 조치 대상으로 표시한다", () => {
  const mission = fakeMission();
  const api = fakeTask(mission.id, "running"), uiTask = fakeTask(mission.id, "running");
  const starting = fakeTask(mission.id, "running");
  const next = fakeTask(mission.id, "blocked", { blocked_code: "awaiting_dependency", depends_on: [api.id] });
  const runs = [fakeRun(mission.id, api, "running"), fakeRun(mission.id, uiTask, "running"),
    fakeRun(mission.id, starting, "starting")];
  seedStore({ missions: [mission], tasks: [api, uiTask, starting, next], runs });
  const board = (disconnected = false) => <OrchestrationBoard mission={mission} decisions={[]} disconnected={disconnected}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board());
  try {
    const header = ui.container.querySelector(".mission-flow-header")!;
    const parallel = t("missions.flow.parallel", { count: 2 });
    expect(header.textContent).toContain(parallel);
    expect(header.textContent).toContain(t("missions.flow.dependencies", { count: 1 }));
    expect(ui.container.querySelector(".crew-attention")).toBeNull();
    expect(ui.container.querySelector(`[data-lane=waiting] [data-board-task="${next.id}"]`)?.textContent)
      .toContain(t("missions.blocked.awaitingDependency"));
    ui.rerender(board(true));
    expect(header.textContent).not.toContain(parallel);
    ui.rerender(board());
    act(() => seedStore({ tasks: [{ ...next, blocked_code: "dependency_failed" }] }));
    expect(header.textContent).not.toContain(t("missions.flow.dependencies", { count: 1 }));
    expect(ui.container.querySelector(".crew-attention")?.textContent).toContain(t("missions.blocked.dependencyFailed"));
  } finally { ui.unmount(); }
});

it("오피스에서 쓰던 답장과 원문을 따로 이어 가고 읽던 메모와 고정한 로그를 관제에 돌려준다", async () => {
  const previous = useWorkbenchStore.getState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const sender = fakeTask(mission.id, "running", { title: "API" });
  const receiver = fakeTask(mission.id, "running", { title: "Review", ordinal: 1 });
  const a = fakeRun(mission.id, sender, "running");
  const b = fakeRun(mission.id, receiver, "running");
  const note = fakeMessage(mission.id, "agent", { target_task_id: receiver.id, run_id: b.id,
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${sender.id} ${a.id}] first`) });
  const newer = { ...note, id: "second", created_at: "2026-09-13T01:02:00.000Z",
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${sender.id} ${a.id}] second`) };
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  seedStore({ missions: [mission], tasks: [sender, receiver], runs: [a, b], messages: [note, newer] });
  useMissionUiStore.setState({ showFleetOutput: false });
  const cursor = { id: note.id, latest: newer.id };
  const reply = { taskId: sender.id, runId: a.id, returnNote: { taskId: receiver.id, runId: b.id, cursor } };
  const inspector = { missionId: mission.id, source: b.id, chat: reply };
  const tabId = previous.openMissionTab(mission.id, mission.title)!;
  rememberMissionList(tabId, { source: previous.activeTabId, filter: "all", query: "", fleetPage: 0,
    inspectedId: mission.id, dashboardPosition: { inspector } });
  const saved = () => missionListReturn(useWorkbenchStore.getState())?.dashboardPosition?.inspector;
  showMissionBoard(mission, { chat: reply });
  const board = (entry = false) => <OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    returnTo={entry ? useMissionUiStore.getState().getUi(mission.id).boardOrigin : undefined}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board(true));
  const draft = () => ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
  const recipient = () => ui.container.querySelector<HTMLSelectElement>(".team-talk select")!.value;
  const message = () => ui.container.querySelector(".team-reading .team-note p")?.textContent;
  try {
    await flushAsync();
    ui.rerender(board());
    expect(recipient()).toBe(sender.id);
    expect(document.activeElement).toBe(draft());
    expect(ui.container.querySelector(".team-inbox-heading")?.textContent).toContain("Review");
    expect(read.mock.calls.some(([p]) => [note.body_ref.id, newer.body_ref.id].includes(p.artifact_id))).toBe(false);
    setValue(draft(), "API 초안");
    click(ui.container.querySelector(".team-reading input"));
    await flushAsync();
    expect(message()).toBe("first");
    expect(read.mock.calls.some(([p]) => p.artifact_id === newer.body_ref.id)).toBe(false);
    act(() => seedStore({ messages: [{ ...newer, id: "third", created_at: "2026-09-13T01:03:00.000Z" }] }));
    expect(message()).toBe("first");
    expect(ui.container.querySelector(".fleet-peer-nav .link")?.textContent).toContain(t("missions.talk.newPeers", { count: 1 }));
    click(ui.container.querySelectorAll(".fleet-peer-nav button")[1]);
    await flushAsync();
    expect(message()).toBe("second");
    expect(saved()).toEqual(inspector);
    const incoming = fakeMessage(mission.id, "agent", { run_id: a.id, target_task_id: sender.id,
      created_at: "2026-09-13T01:04:00.000Z",
      body_ref: await uploadMockText(client, `[TEAM_NOTE ${receiver.id} ${b.id}] reviewed`) });
    act(() => seedStore({ messages: [incoming] }));
    click(ui.container.querySelector(".team-next-note"));
    await flushAsync();
    expect(message()).toBe("reviewed");
    expect(draft().value).toBe("API 초안");
    click(ui.container.querySelector(".team-resume-inbox"));
    expect(message()).toBeUndefined();
    click(ui.container.querySelector(".team-reading input"));
    await flushAsync();
    expect(message()).toBe("second");
    expect(recipient()).toBe(sender.id);
    expect(saved()).toEqual(inspector);
    click(ui.container.querySelector(".team-note-return"));
    await flushAsync();
    expect(recipient()).toBe(receiver.id);
    expect(message()).toBe("first");
    expect(saved()).toEqual({ ...inspector, chat: { taskId: receiver.id, runId: b.id, noteCursor: cursor } });
    setValue(draft(), "리뷰 초안");
    click(ui.container.querySelector(".fleet-peer-nav .link"));
    await flushAsync();
    expect(saved()).toEqual({ ...inspector, chat: {
      taskId: receiver.id, runId: b.id, noteCursor: { id: "third", latest: "third" },
    } });
    // A second visit must not inherit the previous visit's local permission to show bodies.
    act(() => showMissionBoard(mission, { chat: { taskId: receiver.id, runId: b.id, noteCursor: cursor } }));
    ui.rerender(board(true));
    await flushAsync();
    expect(message()).toBeUndefined();
    expect(draft().value).toBe("리뷰 초안");
    click(ui.container.querySelector(".team-reading input"));
    await flushAsync();
    expect(message()).toBe("first");
    click(ui.container.querySelector(".team-reading .team-note button:not([data-chat-locate])"));
    await flushAsync();
    expect(recipient()).toBe(sender.id);
    expect(draft().value).toBe("API 초안");
    expect(saved()).toEqual(inspector);
    const retry = { ...receiver, attempt_count: 2 };
    const replacement = fakeRun(mission.id, retry, "running");
    act(() => seedStore({ tasks: [retry], runs: [replacement] }));
    expect(ui.container.querySelector(".team-note-return")).toBeNull();
    expect(ui.container.querySelector(".team-note")).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.talk.inboxEnded"));
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
});

it.each(["최신 활동", "실행 고정", "대화 상대"])("오피스에서 대화를 바꾸고 닫아도 통합 관제의 로그 설정을 유지한다 · %s", mode => {
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission();
  const inspector = {
    missionId: mission.id, source: mode === "최신 활동" ? "" : "review-run",
    ...(mode === "대화 상대" && { followChat: true as const }),
  };
  const expected = mode === "대화 상대" ? { ...inspector, source: "api-run" } : inspector;
  try {
    openFleetOffice(mission.id, { query: "", filter: "all", fleetPage: 0, dashboardPosition: { inspector } });
    rememberOfficeChat(mission.id, { taskId: "api", runId: "api-run" });
    const saved = () => fleetOfficeReturn(useWorkbenchStore.getState())?.dashboardPosition?.inspector;
    expect(saved()).toEqual({ ...expected, chat: { taskId: "api", runId: "api-run" } });
    rememberOfficeChat(mission.id);
    expect(saved()).toEqual(expected);
  } finally { useWorkbenchStore.setState(previous); }
});

it("팀 관제에서 직접 선택한 로봇의 대화와 오피스 복귀는 실행이 바뀌면 좌석만 가리킨다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  useMissionUiStore.setState({ showFleetOutput: false });
  const tabId = previous.openMissionTab(mission.id, mission.title)!;
  const scope = { source: previous.activeTabId, filter: "all" as const, query: "API", fleetPage: 1,
    inspectedId: mission.id, dashboardPosition: { spaces: { side: -1 as const, cursor: mission.id, limit: 48 } } };
  rememberMissionList(tabId, scope);
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const office = () => ui.container.querySelector("[data-testid=board-open-office]");
  const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
  try {
    click(ui.container.querySelector(".team-speaker"));
    await flushAsync();
    setValue(field(), "응답 형식 확인");
    expect(office()?.textContent).toBe(t("missions.office.continueInOffice") + " · #" + (task.ordinal + 1));
    expect(useMissionUiStore.getState().getUi(mission.id).officeReturn?.chat).toEqual({ taskId: task.id, runId: run.id });
    click(office());
    expect(selectActiveTab(useWorkbenchStore.getState())).toMatchObject({ kind: "ai-office", missionId: mission.id, fromBoard: true });
    expect(fleetOfficeReturn(useWorkbenchStore.getState())).toMatchObject(scope);
    const reading = { taskId: task.id, runId: run.id, noteCursor: { id: "seen", latest: "latest" } };
    rememberOfficeChat(mission.id, reading);
    act(() => useWorkbenchStore.getState().setActiveTab(tabId));
    expect(missionListReturn(useWorkbenchStore.getState())?.dashboardPosition?.inspector?.chat).toEqual(reading);
    const retry = { ...task, attempt_count: task.attempt_count + 1 };
    const replacement = fakeRun(mission.id, retry, "running");
    act(() => seedStore({ tasks: [retry], runs: [replacement] }));
    expect(office()?.textContent).toBe(t("missions.office.showSeat") + " · #" + (task.ordinal + 1));
    expect(field().value).toBe("응답 형식 확인");
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")?.disabled).toBe(true);
    click(ui.container.querySelector(".team-delivery button"));
    expect(useMissionUiStore.getState().getUi(mission.id).officeReturn?.chat?.runId).toBe(replacement.id);
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
});

it("관제에서 넘어온 대화는 실행이 교체되면 새 담당자에게 자동으로 연결하지 않는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  const send = vi.spyOn(client, "missionMessage");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  useMissionUiStore.getState().patchUi(mission.id, {
    teamChat: { expanded: true, target: task.id, lastPeer: null },
  });
  const board = (chatRunId?: string) => <OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    returnTo={chatRunId ? { taskId: task.id, chatRunId } : undefined}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board("previous"));
  try {
    expect(ui.container.querySelector(".team-talk")?.textContent).toContain(t("missions.fleet.previousChatEnded"));
    expect(ui.container.querySelector(".team-talk textarea")).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${task.id}"] .orchestration-title`));
    const resume = ui.container.querySelector(".team-talk .fleet-chat-change")!;
    expect(resume.textContent).toContain(task.title);
    click(resume.querySelector("button"));
    await flushAsync();
    expect(ui.container.querySelector(".team-talk .fleet-chat-change")).toBeNull();
    expect(useMissionUiStore.getState().getUi(mission.id).teamChat?.replyRunId).toBe(run.id);
    const field = ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
    expect(document.activeElement).toBe(field);
    setValue(field, "검토 중인 내용");
    ui.rerender(board());
    const retry = { ...task, attempt_count: task.attempt_count + 1 };
    const replacement = fakeRun(mission.id, retry, "running");
    act(() => seedStore({ tasks: [retry], runs: [replacement] }));
    expect(field.value).toBe("검토 중인 내용");
    expect(ui.container.querySelector(".team-delivery")?.textContent).toContain(t("missions.talk.replyChanged"));
    expect(ui.container.querySelector<HTMLButtonElement>(".team-talk [data-testid=task-composer-send]")?.disabled).toBe(true);
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("팀 대화에서 누락된 배정을 새로고침하고 초안을 확인한다 (이전 실행 답장 %s)", async reply => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const binding = { ...newBinding("codex"), model_id: "restored-model" };
  const task = fakeTask(mission.id, "ready", { binding_id: binding.id });
  const read = vi.spyOn(client, "bindingList").mockResolvedValueOnce({ bindings: [] })
    .mockResolvedValue({ bindings: [binding] });
  const send = vi.spyOn(client, "missionMessage");
  seedStore({ missions: [mission], tasks: [task] });
  useMissionUiStore.getState().patchUi(mission.id, {
    teamChat: { expanded: true, target: task.id, lastPeer: null, ...(reply && { replyRunId: "previous" }) },
  });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    await flushAsync();
    const chat = ui.container.querySelector(".team-talk")!;
    const field = chat.querySelector<HTMLTextAreaElement>("textarea")!;
    const submit = chat.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")!;
    setValue(field, "검토 중인 지시");
    expect(submit.disabled).toBe(true);
    if (reply) expect(chat.querySelector<HTMLButtonElement>(".team-recipient-change button")?.disabled).toBe(true);
    expect(chat.querySelector(".mission-catalog-error")?.textContent).toContain(t("missions.team.missingBinding"));
    click(chat.querySelector(".mission-catalog-error button"));
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(2);
    expect(chat.querySelector(".mission-catalog-error")).toBeNull();
    expect(chat.textContent).toContain(binding.model_id);
    expect(field.value).toBe("검토 중인 지시");
    expect(submit.disabled).toBe(true);
    click(chat.querySelector(reply ? ".team-recipient-change button" : "[data-testid=draft-recipient]"));
    expect(submit.disabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("배정 조회 실패 시 이전 실행의 모델을 대신 표시하지 않고 배정 정보만 다시 읽는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const binding = { ...newBinding("codex"), model_id: "current-model" };
  const task = fakeTask(mission.id, "ready", { binding_id: binding.id });
  const run = fakeRun(mission.id, task, "failed", { observed_model: "previous-model" });
  task.active_run_id = null;
  const read = vi.spyOn(client, "bindingList").mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ bindings: [binding] });
  const control = vi.spyOn(client, "missionTaskControl");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    await flushAsync();
    const assignment = () => ui.container.querySelector(".board-assignment")?.textContent;
    expect(assignment()).toContain(t("missions.office.modelUnknown"));
    expect(assignment()).not.toContain("previous-model");
    click(ui.container.querySelector(".mission-catalog-error button"));
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(2);
    expect(assignment()).toContain("current-model");
    expect(ui.container.querySelector(".mission-catalog-error")).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("같은 모델의 대기 배정을 제공자로 구분하고 연결 편집 후 검색 결과를 갱신한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const base = { ...newBinding("opencode"), provider_id: "provider-a", model_id: "shared-model" };
  const next = { ...base, id: newBinding("opencode").id, provider_id: "provider-b" };
  const mission = fakeMission({ role_bindings: [{ role: "builder", primary_binding_id: base.id, fallback_binding_ids: [] }] });
  const first = fakeTask(mission.id, "ready");
  const second = fakeTask(mission.id, "ready", { binding_id: next.id });
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [base, next] });
  seedStore({ missions: [mission], tasks: [first, second] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    await flushAsync();
    const assignment = (id: string) => ui.container.querySelector(`[data-board-task="${id}"] .board-assignment`);
    const search = ui.container.querySelector<HTMLInputElement>('.orchestration-summary input[type="search"]')!;
    expect(assignment(first.id)?.textContent).toContain("OpenCode · provider-a · shared-model");
    expect(assignment(second.id)?.textContent).toContain("OpenCode · provider-b · shared-model");
    setValue(search, "PROVIDER-B shared-model");
    expect(assignment(first.id)).toBeNull();
    expect(assignment(second.id)).not.toBeNull();
    list.mockResolvedValue({ bindings: [base, { ...next, provider_id: "provider-c" }] });
    act(() => notifyBindingEdited(client, next.id));
    await flushAsync();
    expect(assignment(second.id)).toBeNull();
    setValue(search, "provider-c");
    expect(assignment(second.id)?.textContent).toContain("OpenCode · provider-c · shared-model");
    expect(list).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); client.dispose(); }
});

it("팀 현황과 대화는 재시도 전의 실행 대신 역할 기본값과 새 배정을 구분해 표시한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const base = { ...newBinding("codex"), model_id: "team-model", effort: "medium" };
  const next = { ...newBinding("codex"), model_id: "new-model", effort: "high" };
  client.bindingList = vi.fn(async () => ({ bindings: [base, next] }));
  const mission = fakeMission({ role_bindings: [{ role: "builder", primary_binding_id: base.id, fallback_binding_ids: [] }] });
  const task = fakeTask(mission.id, "ready");
  const previous = fakeRun(mission.id, task, "failed", { binding_snapshot: newBinding("claude"), observed_model: "old-model" });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [previous] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    click(ui.container.querySelector(`[data-crew-contact="${task.id}"]`));
    await flushAsync();
    const surfaces = [".crew-model", ".team-delivery", ".board-assignment"];
    for (const selector of surfaces) {
      const content = ui.container.querySelector(selector)?.textContent;
      expect(content).toContain(t("missions.crew.default"));
      expect(content).toContain("team-model");
      expect(content).toContain("Effort medium");
      expect(content).not.toContain("old-model");
    }
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    act(() => seedStore({ tasks: [{ ...task, binding_id: next.id }] }));
    await flushAsync();
    for (const selector of surfaces) {
      const content = ui.container.querySelector(selector)?.textContent;
      expect(content).toContain(t("missions.office.assignedModel"));
      expect(content).toContain("new-model");
      expect(content).toContain("Effort high");
      expect(content).not.toContain("team-model");
    }
    const history = ui.container.querySelector<HTMLDetailsElement>(".board-previous-run")!;
    expect(history.open).toBe(false);
    expect(history.textContent).toContain("old-model");
    expect(history.textContent).toContain(t("missions.office.observedModel"));
    const search = ui.container.querySelector<HTMLInputElement>('.orchestration-summary input[type="search"]')!;
    const card = () => ui.container.querySelector("[data-board-task]");
    setValue(search, "anthropic");
    expect(card()).toBeNull();
    setValue(search, "old-model");
    expect(card()).toBeNull();
    setValue(search, `Codex high #0${task.ordinal + 1}`);
    expect(card()?.getAttribute("data-board-task")).toBe(task.id);
    setValue(search, `#${task.ordinal + 11}`);
    expect(card()).toBeNull();
    setValue(search, "");
    act(() => notifyBindingEdited(client, "unrelated"));
    expect(client.bindingList).toHaveBeenCalledTimes(2);
    client.bindingList = vi.fn(async () => ({ bindings: [base, { ...next, effort: "low" }] }));
    act(() => notifyBindingEdited(client, next.id));
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    for (const selector of surfaces) {
      expect(ui.container.querySelector(selector)?.textContent).toContain("Effort low");
    }
  } finally { ui.unmount(); client.dispose(); }
});

it("질문을 남긴 작업의 같은 연결을 편집하면 좌석과 대화, 카드 검색은 다음 배정을 사용한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const before = { ...compatibleBinding(), model_id: "before-edit", effort: "medium" };
  const task = fakeTask(mission.id, "awaiting_input", { binding_id: before.id });
  const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: before, observed_model: "author-model" });
  task.active_run_id = null;
  const question = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id });
  const catalog = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [before] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [question] });
  useMissionUiStore.setState({ showFleetOutput: false });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[question]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    await flushAsync();
    const seat = () => ui.container.querySelector(".crew-station .crew-model")?.textContent;
    const card = () => ui.container.querySelector(`[data-board-task="${task.id}"]`);
    expect(seat()).toContain("author-model");
    expect(card()?.querySelector(".board-assignment")).toBeNull();
    catalog.mockResolvedValue({ bindings: [{ ...before, model_id: "next-model", effort: "high" }] });
    act(() => notifyBindingEdited(client, before.id));
    await flushAsync();
    expect(seat()).toContain("next-model · Effort high");
    expect(ui.container.querySelector(".team-request-stamp")?.textContent)
      .toContain(t("missions.talk.afterReply", { model: "Codex · next-model · Effort high" }));
    const search = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(search, "author-model");
    expect(card()).toBeNull();
    setValue(search, "next-model high");
    expect(card()?.querySelector(".board-assignment")?.textContent).toContain("next-model · Effort high");
    expect(card()?.querySelector(".board-previous-run")?.textContent).toContain("author-model · Effort medium");
    expect(catalog).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["binding_changed", "provider_rate_limited"])("같은 연결에서 %s 대기에 들어가면 편집 알림 없이도 최신 모델을 한 번 다시 읽는다", async code => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const binding = { ...newBinding("codex"), model_id: "before-edit" };
  const mission = fakeMission();
  const task = fakeTask(mission.id, "ready", { binding_id: binding.id, active_run_id: null });
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  seedStore({ missions: [mission], tasks: [task] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const model = () => ui.container.querySelector(".board-assignment")?.textContent ?? "";
  try {
    await flushAsync();
    expect(model()).toContain("before-edit");
    vi.mocked(client.bindingList).mockResolvedValue({ bindings: [{ ...binding, model_id: "after-edit" }] });
    const blocked = { ...task, state: "blocked" as const, blocked_code: code };
    act(() => seedStore({ tasks: [blocked] }));
    expect(model()).not.toContain("before-edit");
    await flushAsync();
    expect(model()).toContain("after-edit");
    act(() => seedStore({ tasks: [{ ...blocked, title: "Updated title", dispatch_after_unix_ms: "123456" }] }));
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("통합 관제에서 본 배정과 일치할 때만 필터를 유지하며 모델 선택을 연다 (배정 변경 %s)", async changed => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const model = { ...compatibleBinding(), model_id: "codex-team" };
  mission.policy.allowed_binding_ids = [model.id];
  client.bindingList = vi.fn(async () => ({ bindings: [model] }));
  const control = vi.spyOn(client, "missionTaskControl");
  const held = fakeTask(mission.id, "blocked", { binding_id: model.id, blocked_code: "binding_changed", attempt_count: 0 });
  seedStore({ missions: [mission], tasks: [held] });
  useMissionUiStore.getState().patchUi(mission.id, { boardQuery: "hidden" });
  showMissionBoard(mission, {
    focusTaskId: held.id, modelChoice: modelChoiceTarget(changed ? { ...held, binding_id: "previous" } : held),
  });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    returnTo={useMissionUiStore.getState().getUi(mission.id).boardOrigin}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]");
    if (changed) {
      expect(picker).toBeNull();
      expect(useWorkbenchStore.getState().toast).toBe(t("missions.board.choiceChanged"));
    } else {
      expect(document.activeElement).toBe(picker);
      expect(picker?.textContent).toContain(model.model_id);
      expect(picker?.textContent).toContain(t("missions.detail.assignOnPick"));
      pressKey(picker!, "Escape");
      expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector(".orchestration-card .orchestration-summary h3"));
    }
    expect(useMissionUiStore.getState().getUi(mission.id).boardQuery).toBe("hidden");
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.getState().setToast(null); }
});

it("한도 대기는 대기 열에서 다음 모델과 해제 시각을 보여 주고 시각이 바뀌면 선택을 닫는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const binding = { ...compatibleBinding(), model_id: "next-model", effort: "high" };
  const alternative = { ...compatibleBinding(), model_id: "available-model", effort: "medium" };
  mission.policy.allowed_binding_ids = [binding.id, alternative.id];
  const after = Date.now() + 60000;
  const task = fakeTask(mission.id, "blocked", {
    binding_id: binding.id, blocked_code: "provider_rate_limited", dispatch_after_unix_ms: String(after),
  });
  const old = fakeRun(mission.id, task, "failed", {
    requested_model: "prior-model", binding_snapshot: { ...binding, model_id: "prior-model", effort: "low" },
  });
  task.active_run_id = null;
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding, alternative] });
  const control = vi.spyOn(client, "missionTaskControl");
  seedStore({ missions: [mission], tasks: [task], runs: [old] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const picker = () => ui.container.querySelector("[data-testid=reassign-picker]");
  try {
    await flushAsync();
    const station = ui.container.querySelector(`.crew-station[data-crew-task="${task.id}"]`);
    expect(station?.textContent).toContain(endTimeText(after, Date.now(), "ko"));
    const card = ui.container.querySelector(`[data-lane="waiting"] [data-board-task="${task.id}"]`);
    for (const place of [station, card?.querySelector(".board-assignment")]) {
      expect(place?.textContent).toContain("next-model");
      expect(place?.textContent).toContain("Effort high");
      expect(place?.textContent).not.toContain("prior-model");
    }
    expect(card?.querySelector(".board-previous-run")?.textContent).toContain("prior-model");
    const choice = ui.container.querySelector(`.crew-seat [data-model-choice="${task.id}"]`);
    expect(choice?.textContent).toContain(t("missions.cost.changeModel"));
    click(choice);
    await flushAsync();
    expect(picker()).not.toBeNull();
    act(() => seedStore({ tasks: [{ ...task, dispatch_after_unix_ms: String(after + 60000) }] }));
    expect(picker()).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("팀 대화에서 기본 배정을 비교하다가 역할의 모델이 바뀌면 이전 선택을 버리고 다시 확인한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const old = { ...compatibleBinding(), model_id: "alpha" };
  const next = { ...compatibleBinding(), model_id: "beta", revision: "8" };
  const mission = fakeMission({ role_bindings: [{ role: "builder", primary_binding_id: old.id, fallback_binding_ids: [] }] });
  mission.policy.allowed_binding_ids = [old.id, next.id];
  const task = fakeTask(mission.id, "ready", { binding_id: null, attempt_count: 0 });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [old, next] });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [task.id],
  });
  const board = (current: typeof mission) => <OrchestrationBoard mission={current} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board(mission));
  const compare = async (id: string) => {
    click(ui.container.querySelector(".team-delivery [data-model-choice]"));
    await flushAsync();
    click(ui.container.querySelector(`[data-model-option="${id}"]`));
    expect(ui.container.querySelector("[data-testid=confirm-model-assignment]")).not.toBeNull();
    expect(control).not.toHaveBeenCalled();
  };
  try {
    click(ui.container.querySelector(`[data-crew-contact="${task.id}"]`));
    await flushAsync();
    await compare(next.id);
    const changed = { ...mission, revision: "6", role_bindings: [{ ...mission.role_bindings[0], primary_binding_id: next.id }] };
    act(() => seedStore({ missions: [changed] }));
    ui.rerender(board(changed));
    expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
    await compare(old.id);
    click(ui.container.querySelector("[data-testid=confirm-model-assignment]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: "reassign", task_id: task.id, binding_id: old.id, expected_revision: "6",
    }));
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["ready", "planned"] as const)("팀 대화에서 %s 작업의 모델을 비교하며 수신자나 배정이 바뀌면 닫는다", async state => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const old = { ...compatibleBinding(), model_id: "alpha", effort: "high" };
  const next = { ...compatibleBinding(), model_id: "beta", effort: "low" };
  mission.policy.allowed_binding_ids = [old.id, next.id];
  const task = fakeTask(mission.id, state, { binding_id: old.id, attempt_count: 0 });
  const peer = fakeTask(mission.id, "ready", { binding_id: old.id });
  seedStore({ missions: [mission], tasks: [task, peer] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [old, next] });
  const control = vi.spyOn(client, "missionTaskControl");
  const send = vi.spyOn(client, "missionMessage");
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const picker = () => ui.container.querySelector("[data-testid=reassign-picker]");
  const recipient = () => ui.container.querySelector<HTMLSelectElement>(".team-editor select")!;
  const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-editor textarea")!;
  const compare = async () => {
    click(ui.container.querySelector(`.team-delivery [data-model-choice="${task.id}"]`));
    await flushAsync();
    click(picker()!.querySelector(`[data-model-option="${next.id}"]`));
    expect(picker()!.querySelector("[data-testid=confirm-model-assignment]")).not.toBeNull();
    expect(picker()!.querySelector("[data-testid=retry-comparison]")?.textContent).toMatch(/alpha.*beta/);
  };
  try {
    await flushAsync();
    click(ui.container.querySelector(".team-talk > header button"));
    setValue(recipient(), task.id);
    await flushAsync();
    setValue(field(), "기존 지시");
    await compare();
    const back = ui.container.querySelector(".team-delivery [data-model-choice]")!;
    expect(back.textContent).toContain(t("missions.talk.returnComparison"));
    expect(ui.container.querySelector("[data-testid=task-delivery-hint]")?.textContent).toBe(t("missions.talk.comparing"));
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")?.disabled).toBe(true);
    expect(field().readOnly).toBe(false);
    pressKey(field(), "Enter", { ctrlKey: true });
    expect(send).not.toHaveBeenCalled();
    click(back);
    expect(document.activeElement).toBe(picker()!.querySelector(`[data-model-option="${next.id}"]`));
    field().focus();
    pressKey(field(), "Escape", { isComposing: true });
    expect(picker()).not.toBeNull();
    pressKey(field(), "Escape");
    expect(picker()).toBeNull();
    expect(document.activeElement).toBe(field());
    expect(field().value).toBe("기존 지시");
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")?.disabled).toBe(false);
    await compare();
    // The old session check may finish after the user moves to another agent.
    const check = client.bindingProbe.bind(client);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const probe = vi.spyOn(client, "bindingProbe").mockImplementationOnce(async params => {
      await pending;
      return check(params);
    });
    click(picker()!.querySelector("[data-testid=confirm-model-assignment]"));
    await flushAsync();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector("[data-testid=task-delivery-hint]")?.textContent).toBe(t("missions.composer.assigning"));
    pressKey(field(), "Escape");
    expect(picker()).not.toBeNull();
    setValue(recipient(), peer.id);
    expect(picker()).toBeNull();
    release();
    await flushAsync();
    expect(control).not.toHaveBeenCalled();
    setValue(recipient(), task.id);
    await flushAsync();
    await compare();
    act(() => seedStore({ tasks: [{ ...task, binding_id: next.id }] }));
    await flushAsync();
    expect(picker()).toBeNull();
    expect(field().value).toBe("기존 지시");
    expect(ui.container.querySelector("[data-testid=draft-recipient]")).not.toBeNull();
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")?.disabled).toBe(true);
    expect(control).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("필터 밖에서 멈춘 작업의 모델을 진행 흐름과 에이전트에서 바로 선택하고 현재 시도만 재배정한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const model = { ...compatibleBinding(), model_id: "codex-team", effort: "high", revision: "7" };
  mission.policy.allowed_binding_ids = [model.id];
  const held = fakeTask(mission.id, "blocked", {
    title: "API", binding_id: model.id, attempt_count: 0, blocked_code: "binding_changed",
  });
  const peer = fakeTask(mission.id, "running", { title: held.title, binding_id: model.id });
  seedStore({ missions: [mission], tasks: [held, peer], runs: [fakeRun(mission.id, peer, "running")] });
  client.bindingList = vi.fn(async () => ({ bindings: [model] }));
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [held.id],
  });
  useMissionUiStore.getState().patchUi(mission.id, { boardQuery: "hidden", boardStage: "implementing" });
  const open = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={open} openTab={vi.fn()} openLead={vi.fn()} />);
  const picker = () => ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]");
  try {
    await flushAsync();
    expect(ui.container.querySelector("[data-board-task]")).toBeNull();
    expect(ui.container.querySelector(".crew-attention")).toBeNull();
    expect(ui.container.querySelector(`[data-model-choice="${peer.id}"]`)).toBeNull();
    const header = ui.container.querySelector<HTMLButtonElement>(".mission-flow-header [data-model-choice]")!;
    expect(header.dataset.modelChoice).toBe(held.id);
    header.focus();
    click(header);
    await flushAsync();
    expect(document.activeElement).toBe(picker());
    expect(picker()?.textContent).toContain("Effort high");
    expect(ui.container.querySelector("[data-testid=task-cancel]")).toBeNull();
    pressKey(picker()!, "Escape");
    expect(document.activeElement).toBe(header);
    expect(picker()).toBeNull();
    expect(control).not.toHaveBeenCalled();
    click(ui.container.querySelector(`.crew-seat [data-model-choice="${held.id}"]`));
    await flushAsync();
    click([...picker()!.querySelectorAll("button")].find(button => button.textContent?.includes(model.model_id))!);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      task_id: held.id, action: "reassign", binding_id: model.id, expected_binding_revision: model.revision,
    }));
    expect(open).not.toHaveBeenCalled();
    expect(useMissionUiStore.getState().getUi(mission.id).boardQuery).toBe("hidden");
  } finally { ui.unmount(); client.dispose(); }
});

it("리뷰와 팀 대화에서 선행 작업의 모델을 고를 때 후속 작업의 초안을 유지하고 배정이 바뀌면 선택기를 닫는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const model = compatibleBinding();
  mission.policy.allowed_binding_ids = [model.id];
  client.bindingList = vi.fn(async () => ({ bindings: [model] }));
  const control = vi.spyOn(client, "missionTaskControl");
  const parent = fakeTask(mission.id, "blocked", { binding_id: model.id, blocked_code: "capability_scoped_write" });
  const child = fakeTask(mission.id, "blocked", { depends_on: [parent.id], blocked_code: "awaiting_dependency" });
  seedStore({ missions: [mission], tasks: [parent, child] });
  useMissionUiStore.getState().patchUi(mission.id, { boardStage: "reviewing" });
  const board = (disconnected: boolean) => <OrchestrationBoard mission={mission} decisions={[]} disconnected={disconnected}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board(true));
  try {
    expect(ui.container.querySelector<HTMLButtonElement>(".crew-seat [data-model-choice]")?.disabled).toBe(true);
    ui.rerender(board(false));
    await flushAsync();
    const choice = `.task-prerequisite [data-model-choice="${parent.id}"]`;
    expect(ui.container.querySelector(".mission-flow-prerequisites " + choice)).not.toBeNull();
    click(ui.container.querySelector(`[data-flow-chat="${child.id}"]`));
    await flushAsync();
    const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
    setValue(field(), "선행 작업이 끝나면 알려 주세요");
    click(ui.container.querySelector(".team-delivery " + choice));
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=reassign-picker]")).not.toBeNull();
    act(() => seedStore({ tasks: [{ ...parent, binding_id: "different-connection" }] }));
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
    expect(ui.container.querySelector<HTMLSelectElement>(".team-talk select")?.value).toBe(child.id);
    expect(field().value).toBe("선행 작업이 끝나면 알려 주세요");
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("팀 현황에서 같은 이름의 병렬 작업을 오가도 모델과 초안은 선택한 실행에 남는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const first = fakeTask(mission.id, "running", { title: "API", ordinal: 0 });
  const second = fakeTask(mission.id, "running", { title: "API", ordinal: 1 });
  const run = fakeRun(mission.id, second, "running", {
    binding_snapshot: { ...newBinding("codex"), effort: "high" }, observed_model: "second-model",
  });
  seedStore({ missions: [mission], tasks: [first, second], runs: [fakeRun(mission.id, first, "running"), run] });
  const open = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={open} openTab={vi.fn()} openLead={vi.fn()} />);
  const contact = (id: string) => ui.container.querySelector(`[data-crew-contact="${id}"]`);
  const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
  const target = () => ui.container.querySelector<HTMLSelectElement>(".team-talk select")!.value;
  try {
    const seat = contact(second.id)?.closest(".crew-seat");
    expect(seat?.querySelectorAll("[data-speaker-task]")).toHaveLength(1);
    expect(seat?.querySelectorAll("[data-crew-contact]")).toHaveLength(1);
    expect(seat?.querySelector(".team-speaker svg")).toBeNull();
    expect(seat?.querySelector(".crew-model")?.textContent).toContain("second-model");
    expect(ui.container.querySelector(".team-talk > .team-speakers")).toBeNull();
    click(contact(second.id));
    await flushAsync();
    expect(document.activeElement).toBe(field());
    expect(target()).toBe(second.id);
    const delivery = ui.container.querySelector(".team-delivery")!;
    expect(delivery.textContent).toContain("second-model");
    expect(delivery.textContent).toContain("Effort high");
    setValue(field(), "응답 형식도 확인");
    pressKey(field(), "Escape", { isComposing: true });
    expect(field().value).toBe("응답 형식도 확인");
    pressKey(field(), "Escape");
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(contact(second.id));
    click(contact(second.id));
    await flushAsync();
    expect(field().value).toBe("응답 형식도 확인");
    click(ui.container.querySelector(".team-show-agent"));
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-crew-task="${second.id}"]`));
    click(contact(first.id));
    await flushAsync();
    expect(target()).toBe(first.id);
    expect(field().value).toBe("");
    click(contact(second.id));
    await flushAsync();
    expect(field().value).toBe("응답 형식도 확인");
    const retry = { ...second, attempt_count: second.attempt_count + 1 };
    act(() => seedStore({ tasks: [retry], runs: [fakeRun(mission.id, retry, "running")] }));
    expect(ui.container.querySelector(".team-recipient-change")).not.toBeNull();
    expect(ui.container.querySelector(".team-show-agent")).toBeNull();
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("단계에서 같은 이름의 작업을 번갈아 선택해도 팀 대화의 수신자와 초안이 섞이지 않는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const builder = fakeTask(mission.id, "running", { title: "API" });
  const peer = fakeTask(mission.id, "ready", { title: "API" });
  const done = fakeTask(mission.id, "succeeded");
  seedStore({ missions: [mission], tasks: [builder, peer, done], runs: [fakeRun(mission.id, builder, "running")] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const chat = (id: string) => ui.container.querySelector(`[data-flow-chat="${id}"]`);
  const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
  const target = () => ui.container.querySelector<HTMLSelectElement>(".team-talk select")!.value;
  try {
    click(ui.container.querySelector(".mission-flow [data-phase=implementing] button"));
    expect(chat(done.id)).toBeNull();
    click(chat(builder.id));
    await flushAsync();
    expect(document.activeElement).toBe(field());
    expect(target()).toBe(builder.id);
    setValue(field(), "오류 응답 형식도 확인");
    click(chat(peer.id));
    await flushAsync();
    expect(target()).toBe(peer.id);
    expect(field().value).toBe("");
    click(ui.container.querySelector(".team-show-agent"));
    expect(ui.container.querySelector(`.crew-path [data-crew-task="${peer.id}"]`)).not.toBeNull();
    click(chat(builder.id));
    await flushAsync();
    expect(target()).toBe(builder.id);
    expect(field().value).toBe("오류 응답 형식도 확인");
  } finally { ui.unmount(); client.dispose(); }
});

it("구현과 동시에 진행하는 수정 계획을 세고 이전 실행의 승인 대신 현재 Lead 질문으로 연결한다", () => {
  const mission = fakeMission();
  const lead = fakeTask(mission.id, "running", { kind: "plan", role: "lead", repair_cycle: 1 });
  const builder = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, lead, "running");
  const stale = fakeDecision(mission.id, { kind: "approval", blocking: true,
    requesting_run_id: "old", affected_task_ids: [lead.id] });
  seedStore({ missions: [mission], tasks: [lead, builder], runs: [run, fakeRun(mission.id, builder, "running")] });
  const openDecision = vi.fn();
  const board = (decisions = [stale], disconnected = false) => <OrchestrationBoard mission={mission}
    decisions={decisions} disconnected={disconnected} openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board());
  try {
    const flow = ui.container.querySelector(".mission-flow")!;
    const header = flow.querySelector(".mission-flow-header")!;
    const planning = flow.querySelector("[data-phase=planning] button")!;
    expect(header.textContent).toContain(t("missions.flow.parallel", { count: 2 }));
    expect(header.textContent).not.toContain(t("missions.flow.decision"));
    expect(planning.textContent).toContain(t("missions.flow.runningTasks", { count: 1 }));
    expect(flow.querySelector("[data-phase=implementing]")?.textContent).toContain(t("missions.flow.runningTasks", { count: 1 }));
    click(planning);
    expect(flow.querySelector("[data-flow-request]")).toBeNull();
    const question = fakeDecision(mission.id, { requesting_run_id: run.id, affected_task_ids: [lead.id] });
    act(() => seedStore({ runs: [{ ...run, state: "awaiting_input" }] }));
    ui.rerender(board([stale, question]));
    expect(header.textContent).toContain(t("missions.flow.stillRunning"));
    expect(planning.textContent).toContain(t("missions.flow.waitingTasks", { count: 1 }));
    click(header.querySelector("button"));
    click(flow.querySelector("[data-flow-request]"));
    expect(openDecision.mock.calls).toEqual([[question.id], [question.id]]);
    ui.rerender(board([stale, question], true));
    expect(flow.querySelector(".mission-flow-live")).toBeNull();
    expect(flow.querySelector<HTMLButtonElement>("[data-flow-request]")?.disabled).toBe(true);
  } finally { ui.unmount(); }
});

it("리뷰 요건이 충족되어도 미완료 필수 작업이 있으면 확정 단계에서 해당 카드로 이동한다", () => {
  const mission = fakeMission({ phase: "reviewing", candidate_id: "current" });
  mission.policy.require_independent_review = false;
  const pending = fakeTask(mission.id, "ready");
  const tasks = [fakeTask(mission.id, "superseded"), fakeTask(mission.id, "succeeded"),
    fakeTask(mission.id, "planned", { required: false }), pending];
  seedStore({ missions: [mission], tasks });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    const flow = ui.container.querySelector(".mission-flow")!;
    const left = t("missions.flow.requiredLeft", { count: 1 });
    expect(flow.querySelector(".mission-flow-header")?.textContent).toContain(left);
    click(flow.querySelector("[data-phase=awaiting_acceptance] button"));
    expect(flow.querySelectorAll(".mission-flow-tasks [data-flow-locate]")).toHaveLength(1);
    click(flow.querySelector(".mission-flow-tasks [data-flow-locate]"));
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${pending.id}"] .orchestration-title`));
    act(() => seedStore({ tasks: [{ ...pending, state: "succeeded" }] }));
    expect(flow.textContent).not.toContain(left);
    expect(flow.querySelector(".mission-flow-tasks")).toBeNull();
  } finally { ui.unmount(); }
});

it("리뷰에서 검색 밖의 병렬 작업과 수정 계획을 보고 질문에 답하거나 담당자에게 말을 건다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  const mission = fakeMission();
  const worker = fakeTask(mission.id, "running");
  const dependent = fakeTask(mission.id, "blocked", { blocked_code: "awaiting_dependency", depends_on: [worker.id] });
  const lead = fakeTask(mission.id, "running", { kind: "plan", role: "lead", repair_cycle: 1 });
  const run = fakeRun(mission.id, lead, "awaiting_input");
  const question = fakeDecision(mission.id, { requesting_run_id: run.id, affected_task_ids: [lead.id] });
  const tasks = [worker, dependent, lead, fakeTask(mission.id, "succeeded"), fakeTask(mission.id, "superseded"),
    fakeTask(mission.id, "failed", { required: false }), fakeTask(mission.id, "cancelled", { required: false }),
    fakeTask(mission.id, "planned", { kind: "verify" }), fakeTask(mission.id, "planned", { kind: "review" })];
  seedStore({ missions: [mission], tasks, runs: [run, fakeRun(mission.id, worker, "running")] });
  useMissionUiStore.getState().patchUi(mission.id, { boardQuery: "hidden" });
  const openDecision = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[question]} disconnected={false}
    openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    const review = ui.container.querySelector(".mission-flow [data-phase=reviewing] button")!;
    expect(review.textContent).toContain(t("missions.flow.beforeReviewTasks", { count: 3 }));
    click(review);
    const list = ui.container.querySelector(".mission-flow-prerequisites")!;
    expect(list.textContent).toContain(t("missions.flow.plannedChecks", { count: 1 }));
    expect([...list.querySelectorAll<HTMLButtonElement>("[data-flow-locate]")].map(button => button.dataset.flowLocate))
      .toEqual([lead.id, worker.id, dependent.id]);
    const parent = list.querySelector(`[data-flow-parent="${worker.id}"]`);
    expect(parent?.textContent).toContain(`#${worker.ordinal + 1} ${worker.title}`);
    expect(parent?.textContent).toContain(t("missions.taskStatus.running"));
    click(parent);
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${worker.id}"] .orchestration-title`));
    click(ui.container.querySelector(".orchestration-restore"));
    expect(document.activeElement).toBe(parent);
    expect(ui.container.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("hidden");
    click(list.querySelector("[data-flow-request]"));
    expect(openDecision).toHaveBeenCalledWith(question.id);
    click(list.querySelector(`[data-flow-chat="${worker.id}"]`));
    await flushAsync();
    expect(ui.container.querySelector<HTMLSelectElement>(".team-talk select")?.value).toBe(worker.id);
    expect(send).not.toHaveBeenCalled();
    const locate = list.querySelector(`[data-flow-locate="${worker.id}"]`);
    click(locate);
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${worker.id}"] .orchestration-title`));
    click(ui.container.querySelector(".orchestration-restore"));
    expect(document.activeElement).toBe(locate);
    expect(ui.container.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("hidden");
  } finally { ui.unmount(); client.dispose(); }
});

it("선행 작업이 필터 밖으로 이동해도 카드를 유지하고 완료 후에는 출발한 후속 작업으로 돌아간다", () => {
  const mission = fakeMission({ phase: "implementing" });
  const done = fakeTask(mission.id, "succeeded");
  const failed = fakeTask(mission.id, "failed");
  const parent = fakeTask(mission.id, "running");
  const pending = fakeTask(mission.id, "awaiting_input");
  const child = fakeTask(mission.id, "blocked", {
    blocked_code: "dependency_failed", depends_on: [done.id, parent.id, failed.id, pending.id],
  });
  const run = fakeRun(mission.id, parent, "running");
  seedStore({ missions: [mission], tasks: [done, failed, parent, child], runs: [run] });
  useMissionUiStore.getState().patchUi(mission.id, { boardStage: "implementing", boardFilter: "missions.board.hideCompleted" });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    const row = ui.container.querySelector(`[data-flow-locate="${child.id}"]`)!;
    const parents = row.closest(".mission-flow-task")!.querySelector(".mission-flow-parents")!;
    expect(parents.querySelectorAll("[data-flow-parent]")).toHaveLength(2);
    expect(parents.querySelector("details")?.textContent).toContain(t("missions.board.missing"));
    expect(parents.querySelector("button")?.dataset.flowParent).toBe(failed.id);
    expect(parents.querySelector(`[data-flow-parent="${failed.id}"]`)?.textContent).toContain(t("missions.taskStatus.failed"));
    click(parents.querySelector(`[data-flow-parent="${parent.id}"]`));
    expect(ui.container.querySelector(".orchestration-peek")).toBeNull();
    // The previously missing request moves ahead of the running task while its card is open.
    act(() => seedStore({ tasks: [pending] }));
    expect(parents.querySelector("button")?.dataset.flowParent).toBe(pending.id);
    click(ui.container.querySelector(".orchestration-restore"));
    const overflow = parents.querySelector("details")!;
    expect(overflow.open).toBe(true);
    expect(document.activeElement).toBe(overflow.querySelector(`[data-flow-parent="${parent.id}"]`));
    click(document.activeElement);
    act(() => seedStore({ tasks: [{ ...parent, state: "succeeded", active_run_id: null }],
      runs: [{ ...run, state: "succeeded" }] }));
    expect(parents.querySelector("details")).toBeNull();
    expect(parents.querySelector(`[data-flow-parent="${parent.id}"]`)).toBeNull();
    expect(ui.container.querySelector(".orchestration-peek")).not.toBeNull();
    click(ui.container.querySelector(`[data-board-task="${parent.id}"] .orchestration-restore`));
    expect(document.activeElement).toBe(row);
    expect(ui.container.querySelector(`[data-board-task="${parent.id}"]`)).toBeNull();
  } finally { ui.unmount(); }
});

it("리뷰와 팀 대화에서 같은 이름의 선행 작업을 구분하고 현재 승인과 담당자 초안으로 연결한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  const mission = fakeMission();
  const api = fakeTask(mission.id, "running", { title: "API" });
  const peer = fakeTask(mission.id, "running", { title: "API" });
  const child = fakeTask(mission.id, "blocked", { blocked_code: "awaiting_dependency", depends_on: [peer.id, api.id] });
  const run = fakeRun(mission.id, api, "running");
  const stale = fakeDecision(mission.id, { kind: "approval", blocking: true, affected_task_ids: [api.id], requesting_run_id: "old" });
  const approval = fakeDecision(mission.id, { kind: "approval", blocking: true, affected_task_ids: [api.id], requesting_run_id: run.id });
  seedStore({ missions: [mission], tasks: [api, peer, child], runs: [run, fakeRun(mission.id, peer, "running")] });
  useMissionUiStore.getState().patchUi(mission.id, { boardStage: "reviewing", boardQuery: "hidden" });
  const openDecision = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[stale, approval]} disconnected={false}
    openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  const select = () => ui.container.querySelector<HTMLSelectElement>(".team-talk select")!;
  const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
  try {
    const flow = ui.container.querySelector(".mission-flow-prerequisites .mission-flow-parents")!;
    expect(flow.querySelector("button")?.dataset.flowParent).toBe(api.id);
    click(flow.querySelector(".task-contact-request"));
    click(flow.querySelector(".task-contact-chat"));
    await flushAsync();
    expect(select().value).toBe(peer.id);
    setValue(field(), "오류 응답 형식도 확인");
    click(ui.container.querySelector(`[data-flow-chat="${child.id}"]`));
    await flushAsync();
    setValue(field(), "선행 작업 후 확인");
    const delivery = ui.container.querySelector(".team-delivery")!;
    expect(delivery.querySelectorAll("[data-chat-locate]")).toHaveLength(2);
    expect(delivery.querySelector(":scope > button")).toBeNull();
    click(delivery.querySelector(".task-contact-request"));
    expect(openDecision.mock.calls).toEqual([[approval.id], [approval.id]]);
    const link = delivery.querySelector(`[data-chat-locate="parent:${child.id}:${peer.id}"]`);
    click(link);
    expect(useMissionUiStore.getState().getUi(mission.id).officeReturn?.taskId).toBe(peer.id);
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${peer.id}"] .orchestration-title`));
    click(ui.container.querySelector(".orchestration-restore"));
    expect(useMissionUiStore.getState().getUi(mission.id).officeReturn?.taskId).toBe(child.id);
    expect(document.activeElement).toBe(link);
    expect(field().value).toBe("선행 작업 후 확인");
    click(delivery.querySelector(".task-contact-chat"));
    await flushAsync();
    expect(select().value).toBe(peer.id);
    expect(field().value).toBe("오류 응답 형식도 확인");
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("필수 작업 취소를 알리고 리뷰가 생략되거나 연결이 끊기면 대기 목록을 숨긴다", () => {
  const mission = fakeMission();
  const cancelled = fakeTask(mission.id, "cancelled");
  seedStore({ missions: [mission], tasks: [cancelled] });
  const board = (required: boolean, disconnected = false) => <OrchestrationBoard
    mission={{ ...mission, policy: { ...mission.policy, require_independent_review: required } }}
    decisions={[]} disconnected={disconnected} openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board(true));
  try {
    const flow = ui.container.querySelector(".mission-flow")!;
    expect(flow.querySelector(`.mission-flow-header [data-flow-locate="attention:${cancelled.id}"]`)).not.toBeNull();
    click(flow.querySelector("[data-phase=reviewing] button"));
    expect(flow.querySelector(`.mission-flow-prerequisites [data-flow-locate="${cancelled.id}"]`)).not.toBeNull();
    ui.rerender(board(false));
    expect(flow.querySelector(".mission-flow-prerequisites")).toBeNull();
    ui.rerender(board(true, true));
    expect(flow.querySelector(".mission-flow-prerequisites")).toBeNull();
    ui.rerender(board(true));
    act(() => seedStore({ tasks: [{ ...cancelled, state: "superseded" }] }));
    expect(flow.querySelector(".mission-flow-prerequisites")?.textContent).toContain(t("missions.flow.waitIntegration"));
    click(flow.querySelector(".mission-flow-prerequisites .link"));
    expect(document.activeElement).toBe(flow.querySelector("[data-phase=implementing] button"));
  } finally { ui.unmount(); }
});

it("리뷰 시작 전 현재 결과에 남은 필수 검증만 세고 검증 단계로 이동한다", () => {
  const mission = fakeMission({ phase: "validating", candidate_id: "current" });
  const verify = fakeTask(mission.id, "planned", { kind: "verify" });
  verify.contract.verification_ids = ["vcmd-1"];
  seedStore({ missions: [mission], tasks: [verify],
    verifications: [fakeVerification(mission.id, "older", { task_id: verify.id })] });
  const openResult = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openResult={openResult} openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    const review = ui.container.querySelector(".mission-flow [data-phase=reviewing] button")!;
    const checks = ui.container.querySelector(".mission-flow [data-phase=validating] button")!;
    expect(review.textContent).toContain(t("missions.flow.beforeReview", { count: 1 }));
    click(review);
    expect(ui.container.querySelector(`.mission-flow-prerequisites [data-flow-locate="${verify.id}"]`)).not.toBeNull();
    expect(ui.container.querySelector(".mission-flow-detail")?.textContent)
      .not.toContain(t("missions.flow.findings", { total: 0, open: 0, blocking: 0 }));
    click(ui.container.querySelector(".mission-flow-header button"));
    expect(openResult).toHaveBeenCalledWith("verification");
    click(ui.container.querySelector(".mission-flow-detail .link"));
    expect(document.activeElement).toBe(checks);
    expect(checks.getAttribute("aria-expanded")).toBe("true");
    act(() => seedStore({ verifications: [fakeVerification(mission.id, "current", { task_id: verify.id })] }));
    expect(review.textContent).toContain(t("missions.flow.waitChecks"));
    act(() => seedStore({ tasks: [{ ...verify, state: "succeeded" }] }));
    expect(review.textContent).not.toContain(t("missions.flow.waitChecks"));
  } finally { ui.unmount(); }
});

it("응답 대기 중인 필수 리뷰는 다음 단계 대신 해당 카드로 안내하고 차단 결정이 있으면 먼저 연다", () => {
  const mission = fakeMission({ phase: "reviewing" });
  const review = fakeTask(mission.id, "running", { kind: "review", role: "reviewer" });
  const run = fakeRun(mission.id, review, "awaiting_input");
  const decision = fakeDecision(mission.id, { blocking: true, affected_task_ids: [review.id] });
  const openDecision = vi.fn();
  seedStore({ missions: [mission], tasks: [review], runs: [run] });
  const board = (blocked: boolean) => <OrchestrationBoard mission={mission} decisions={blocked ? [decision] : []}
    disconnected={false} openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board(false));
  try {
    const header = ui.container.querySelector(".mission-flow-header")!;
    expect(header.textContent).toContain(t("missions.flow.attention", { status: t("missions.taskStatus.awaitingInput") }));
    click(header.querySelector("button"));
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${review.id}"] .orchestration-title`));
    const question = fakeDecision(mission.id, { kind: "product", blocking: false, requesting_run_id: run.id, affected_task_ids: [review.id] });
    ui.rerender(<OrchestrationBoard mission={mission} decisions={[question]} disconnected={false}
      openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
    click(header.querySelector("button"));
    expect(openDecision).toHaveBeenCalledWith(question.id);
    expect(ui.container.querySelector(".crew-attention-nav button")).toBeNull();
    click(ui.container.querySelector(".crew-attention .mission-crew-decision"));
    click(ui.container.querySelector(".team-speaker"));
    expect(openDecision.mock.calls).toEqual([[question.id], [question.id], [question.id]]);
    ui.rerender(board(true));
    expect(header.textContent).toContain(t("missions.flow.decision"));
    click(header.querySelector("button"));
    expect(openDecision).toHaveBeenCalledWith(decision.id);
  } finally { ui.unmount(); }
});

it("리뷰 승인 요청을 한 번만 세고 함께 실행 중인 다른 리뷰와 구분한다", () => {
  const mission = fakeMission({ phase: "reviewing" });
  const review = fakeTask(mission.id, "running", { kind: "review", role: "reviewer", title: "접근성 리뷰" });
  const peer = fakeTask(mission.id, "running", { kind: "review", role: "reviewer", title: "성능 리뷰", ordinal: 0 });
  const run = fakeRun(mission.id, review, "awaiting_input");
  const approval = fakeDecision(mission.id, { kind: "approval", requesting_run_id: run.id, affected_task_ids: [review.id] });
  const peerRun = fakeRun(mission.id, peer, "running");
  seedStore({ missions: [mission], tasks: [review, peer], runs: [run, peerRun], decisions: [approval] });
  const openDecision = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[approval]} disconnected={false}
    openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    const header = ui.container.querySelector(".mission-flow-header")!;
    expect(header.textContent).toContain(t("missions.flow.stillRunning"));
    expect(ui.container.querySelector(".crew-attention-nav button")).toBeNull();
    expect(ui.container.querySelector('[data-lane="running"]')?.textContent).toContain(peer.title);
    const card = ui.container.querySelector(`[data-lane="attention"] [data-board-task="${review.id}"]`)!;
    expect(card.textContent).toContain(t("missions.taskStatus.awaitingInput"));
    const stage = ui.container.querySelector(".mission-flow [data-phase=reviewing] button")!;
    expect(stage.textContent).toContain(t("missions.flow.runningTasks", { count: 1 }));
    expect(stage.textContent).toContain(t("missions.flow.waitingTasks", { count: 1 }));
    click(stage);
    expect(ui.container.querySelector(".mission-flow-task [data-flow-locate]")?.textContent).toContain(review.title);
    expect(ui.container.querySelectorAll("[data-flow-request]")).toHaveLength(1);
    expect(ui.container.querySelector(`.task-contact-chat[data-crew-contact="${peer.id}"]`)).not.toBeNull();
    for (const button of [header.querySelector("button"), ui.container.querySelector("[data-flow-request]"),
      ui.container.querySelector(`.task-contact-request[data-crew-contact="${review.id}"]`),
      ui.container.querySelector(".crew-attention .mission-crew-decision"),
      ui.container.querySelector(".team-speaker-request .team-speaker"), card.querySelector("button.primary")]) {
      expect(button?.textContent).toContain(t("missions.talk.reviewApproval"));
      click(button);
    }
    expect(openDecision.mock.calls).toEqual(Array(6).fill([approval.id]));
    expect(ui.container.querySelector(".team-talk textarea")).toBeNull();
    const question = fakeDecision(mission.id, { requesting_run_id: peerRun.id, affected_task_ids: [peer.id] });
    act(() => seedStore({ runs: [{ ...peerRun, state: "awaiting_input" }], decisions: [question] }));
    ui.rerender(<OrchestrationBoard mission={mission} decisions={[approval, question]} disconnected={false}
      openDecision={openDecision} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
    expect(stage.textContent).toContain(t("missions.flow.waitingTasks", { count: 2 }));
    expect(stage.textContent).not.toContain(t("missions.flow.runningTasks", { count: 1 }));
    openDecision.mockClear();
    for (const task of [peer, review]) {
      const row = ui.container.querySelector(`.mission-flow-task [data-flow-locate="${task.id}"]`)?.parentElement;
      click(row!.querySelector("[data-flow-request]"));
    }
    expect(openDecision.mock.calls).toEqual([[question.id], [approval.id]]);
  } finally { ui.unmount(); }
});

it("실행 시각과 무관하게 현재 결과와 일치한 리뷰만 완료로 표시하고 보고서는 펼칠 때 읽는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ phase: "awaiting_acceptance" });
  const candidate = fakeCandidate(mission.id, { created_at: "2026-09-13T02:00:00.000Z" });
  mission.candidate_id = candidate.id;
  const review = fakeTask(mission.id, "succeeded", { kind: "review", role: "reviewer" });
  const report = await uploadMockText(client, "요구사항을 확인했고 추가 지적은 없습니다.");
  const result = (id: string) => uploadMockText(client, JSON.stringify({
    kind: "review", candidate_id: id, findings: [], report_ref: report,
  }));
  const previous = await result("old");
  const current = await result(candidate.id);
  const read = vi.spyOn(client, "artifactRead");
  const run = fakeRun(mission.id, review, "succeeded", { result_ref: previous, started_at: "2026-09-13T03:00:00.000Z" });
  review.active_run_id = null;
  seedStore({ missions: [mission], tasks: [review], candidates: [candidate], runs: [run] });
  const board = (phase: typeof mission.phase) => <OrchestrationBoard mission={{ ...mission, phase }} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />;
  const ui = renderUi(board("reviewing"));
  try {
    const flow = ui.container.querySelector(".mission-flow")!;
    await flushAsync();
    const notice = flow.querySelector(".mission-flow-header button");
    expect(notice?.textContent).toContain(t("missions.flow.locateReview"));
    click(notice);
    expect(document.activeElement).toBe(flow.querySelector("[data-phase=reviewing] button"));
    expect(flow.textContent).toContain(t("missions.flow.reviewEvidence.other"));
    ui.rerender(board("awaiting_acceptance"));
    expect(flow.textContent).toContain(t("missions.flow.reviewUnconfirmed"));
    expect(flow.textContent).toContain(t("missions.flow.reviewEvidence.other"));
    expect(flow.textContent).not.toContain(t("missions.flow.confirm"));
    expect(flow.querySelector(".mission-review-report")).toBeNull();
    act(() => seedStore({ runs: [{ ...run, id: "new-review", result_ref: current, started_at: null }] }));
    await flushAsync();
    expect(flow.textContent).toContain(t("missions.flow.reviewed"));
    expect(flow.textContent).toContain(t("missions.flow.findings", { total: 0, open: 0, blocking: 0 }));
    expect(flow.textContent).not.toContain(t("missions.flow.reviewUnconfirmed"));
    expect(read.mock.calls.some(([params]) => params.artifact_id === report.id)).toBe(false);
    click(flow.querySelector(".mission-review-report button"));
    await flushAsync();
    expect(flow.querySelector(".mission-review-report pre")?.textContent).toContain("요구사항을 확인했고");
  } finally { ui.unmount(); client.dispose(); }
});

it("수정 계획으로 되돌아간 뒤 새 후보에 이전 검증이나 생략한 리뷰를 완료로 표시하지 않는다", () => {
  const mission = fakeMission({ phase: "planning", candidate_id: "old" });
  const plan = fakeTask(mission.id, "running", { kind: "plan", role: "lead", repair_cycle: 2 });
  const verify = fakeTask(mission.id, "succeeded", { kind: "verify" });
  verify.contract.verification_ids = ["vcmd-1"];
  seedStore({ tasks: [plan, verify], runs: [fakeRun(mission.id, plan, "running")],
    verifications: [fakeVerification(mission.id, "old", { task_id: verify.id, status: "failed" })] });
  const board = (m: typeof mission) => <OrchestrationBoard mission={m} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />;
  const ui = renderUi(board(mission));
  try {
    const flow = ui.container.querySelector(".mission-flow")!;
    expect(flow.textContent).toContain(t("missions.flow.replanning", { count: 2 }));
    click(flow.querySelector("[data-phase=planning] button"));
    expect(flow.textContent).toContain(t("missions.flow.repairFrom", { stage: t("missions.flow.validating"), count: 2 }));
    ui.rerender(board({ ...mission, phase: "validating", candidate_id: "new",
      policy: { ...mission.policy, require_independent_review: false } }));
    expect(flow.textContent).toContain(t("missions.flow.checks", { done: 0, total: 1 }));
    expect(flow.querySelector(".mission-flow-repair")).toBeNull();
    expect(flow.textContent).toContain(t("missions.flow.optional"));
    expect(flow.textContent).toContain(t("missions.flow.next", { stage: t("missions.flow.awaiting_acceptance") }));
    click(flow.querySelector("[data-phase=reviewing] button"));
    expect(flow.textContent).toContain(t("missions.flow.hint.skipReview"));
    expect(flow.textContent).not.toContain(t("missions.flow.reviewed"));
    ui.rerender(board({ ...mission, phase: "done", state: "completed", accepted_at: mission.updated_at }));
    expect(flow.querySelector('[aria-current="step"]')?.textContent).toContain(t("missions.flow.accepted"));
  } finally { ui.unmount(); }
});

function expectSummary(container: ParentNode, waiting: number, live: number, done: number, failures: number) {
  const summary = container.querySelector(".board-counts[role=status]")!;
  const counts = [...summary.querySelectorAll("span, strong")].map(el => el.textContent);
  expect(counts).toEqual(expect.arrayContaining([
    t("missions.board.waitingCount", { count: waiting }), t("missions.team.liveCount", { count: live }),
    t("missions.team.doneCount", { count: done }), t("missions.board.failedCount", { count: failures }),
  ]));
}

it("보드의 투영 모델은 할 일이 없는 배정 좌석에도 표시하고 마지막 좌석이 사라지면 해제한다", async () => {
  const mission = fakeMission({ role_bindings: [] });
  const board = (bindings: typeof mission.role_bindings) =>
    <OrchestrationBoard mission={{ ...mission, role_bindings: bindings }} decisions={[]} disconnected={false}
      open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />;
  const ui = renderUi(board([]));
  const symbols = () => ui.container.querySelectorAll(".mission-crew symbol");
  try {
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(symbols()).toHaveLength(0);
    ui.rerender(board([{ role: "builder", primary_binding_id: "builder-one", fallback_binding_ids: [] }]));
    await act(async () => { await vi.dynamicImportSettled(); });
    const bot = ui.container.querySelector(".crew-station .office-head use")?.getAttribute("href");
    expect(bot).toBeTruthy();
    expect([...symbols()].some(symbol => "#" + symbol.id === bot)).toBe(true);
    ui.rerender(board([]));
    expect(symbols()).toHaveLength(0);
  } finally { ui.unmount(); }
});

it("빈 보드는 초안에서 시작을 안내하고 실행 후 첫 계획이 도착하면 카드를 표시한다", async () => {
  const mission = fakeMission({ state: "draft", phase: "planning", plan_revision: 0, revision: "5" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const control = vi.spyOn(client, "missionControl").mockResolvedValueOnce({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  seedStore({ missions: [mission] });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    click(ui.container.querySelector('[data-testid="toggle-board"]'));
    click(ui.container.querySelector('[data-testid="board-detailed"]'));
    const board = ui.container.querySelector(".orchestration-board")!;
    const start = ui.container.querySelector<HTMLButtonElement>('[data-testid="mission-start"]')!;
    const draftHint = t("missions.draft.empty", { start: start.textContent! });
    const runningHint = t("missions.detail.noTasks", { lead: t("missions.workspace.lead") });
    expect(board.textContent).toContain(draftHint);
    expect(board.textContent).not.toContain(runningHint);
    expect(control).not.toHaveBeenCalled();
    click(start);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, action: "start" }));
    act(() => seedStore({ missions: [{ ...mission, state: "running", revision: "6" }] }));
    expect(board.textContent).not.toContain(draftHint);
    expect(board.textContent).toContain(runningHint);
    expect(board.querySelector("[data-board-task]")).toBeNull();
    const plan = fakeTask(mission.id, "ready", { kind: "plan", role: "lead", title: "계획 수립" });
    act(() => seedStore({ tasks: [plan] }));
    expect(board.textContent).not.toContain(runningHint);
    expect(board.querySelector(`[data-board-task="${plan.id}"] .orchestration-title`)?.textContent).toBe(plan.title);
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("보드에서 시작 실패 단계와 원인을 알리고 같은 초안을 한 번만 재시도한다", async () => {
  const mission = fakeMission({ state: "draft", phase: "planning", revision: "5" });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const control = vi.spyOn(client, "missionControl")
    .mockRejectedValueOnce(new RpcClientError("PROVIDER_UNAVAILABLE", "offline"))
    .mockResolvedValueOnce({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
  seedStore({ missions: [mission] });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    click(ui.container.querySelector('[data-testid="toggle-board"]'));
    click(ui.container.querySelector('[data-testid="mission-start"]'));
    await flushAsync();
    const alert = ui.container.querySelector('[data-testid="mission-control-error"] [role="alert"]')!;
    expect(alert.textContent).toContain(t("missions.create.startFailedLead"));
    expect(alert.textContent).toContain(t("missions.error.code.providerUnavailable"));
    const retry = alert.querySelector('[data-action="retry"]')!;
    expect(retry.textContent).toBe(t("missions.error.action.retry"));
    expect(control).toHaveBeenCalledTimes(1);
    click(retry);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(2);
    expect(control.mock.calls[1][0]).toMatchObject({ mission_id: mission.id, action: "start" });
    expect(ui.container.querySelector('[data-testid="mission-control-error"]')).toBeNull();
    expect(ui.container.querySelector(".orchestration-board")).not.toBeNull();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("서버 스냅샷 복원과 변경 알림 후 보드의 대기·실행·완료·실패 요약을 다시 집계한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ revision: "5" });
  const ready = fakeTask(mission.id, "ready");
  const first = fakeTask(mission.id, "running");
  const second = fakeTask(mission.id, "running");
  const firstRun = fakeRun(mission.id, first, "running");
  const secondRun = fakeRun(mission.id, second, "running");
  const done = fakeTask(mission.id, "succeeded");
  const failed = fakeTask(mission.id, "failed");
  const base = { mission_id: mission.id, next_cursor: null, expires_at: mission.created_at };
  const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValueOnce({
    ...base, revision: "5", at_seq: "5", snapshot_id: "initial",
    entities: [
      { kind: "mission", value: mission }, { kind: "task", value: ready },
      { kind: "task", value: first }, { kind: "run", value: firstRun },
      { kind: "task", value: second }, { kind: "run", value: secondRun },
      { kind: "task", value: done }, { kind: "task", value: failed },
    ],
  });
  const next = { ...ready, state: "running" as const };
  const nextRun = fakeRun(mission.id, next, "running");
  snapshot.mockResolvedValue({
    ...base, revision: "6", at_seq: "6", snapshot_id: "updated",
    entities: [
      { kind: "mission", value: { ...mission, revision: "6" } },
      { kind: "task", value: next }, { kind: "run", value: nextRun },
      { kind: "task", value: { ...first, state: "succeeded", active_run_id: null } },
      { kind: "run", value: { ...firstRun, state: "succeeded" } },
      { kind: "task", value: { ...second, state: "failed", active_run_id: null } },
      { kind: "run", value: { ...secondRun, state: "failed" } },
      { kind: "task", value: done }, { kind: "task", value: failed },
    ],
  });
  const stop = startMissionSync(client);
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    await flushAsync(4);
    expectSummary(ui.container, 1, 2, 1, 1);
    setValue(ui.container.querySelector<HTMLSelectElement>(".orchestration-summary select")!, "missions.taskStatus.failed");
    act(() => { syncMissionFromHint(mission.id, "6"); });
    await flushAsync(4);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(2);
    expectSummary(ui.container, 0, 1, 2, 2);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
  }
});

it("상태 요약은 필터와 무관하게 현재 미션의 대기·실행·완료·실패 건수를 갱신한다", () => {
  const mission = fakeMission();
  const ready = fakeTask(mission.id, "ready");
  const running = fakeTask(mission.id, "running");
  const failed = fakeTask(mission.id, "failed");
  const run = fakeRun(mission.id, running, "running");
  const other = fakeTask("other", "running");
  seedStore({
    missions: [mission],
    tasks: [ready, running, failed, fakeTask(mission.id, "planned"), fakeTask(mission.id, "succeeded"),
      fakeTask(mission.id, "cancelled"), fakeTask(mission.id, "blocked"), other, fakeTask("other", "failed")],
    runs: [run, fakeRun("other", other, "running")],
  });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    expectSummary(ui.container, 2, 1, 1, 1);
    setValue(ui.container.querySelector<HTMLSelectElement>("select")!, "missions.taskStatus.failed");
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(1);
    expectSummary(ui.container, 2, 1, 1, 1);
    act(() => seedStore({
      tasks: [{ ...running, state: "succeeded" }, { ...failed, state: "ready" }],
      runs: [{ ...run, state: "succeeded" }],
    }));
    expectSummary(ui.container, 3, 0, 2, 0);
  } finally { ui.unmount(); }
});

it("필터로 가려진 진행 불가 작업을 실패와 별도로 집계하고 차단 해제를 반영한다", () => {
  const mission = fakeMission();
  const blocked = fakeTask(mission.id, "blocked");
  seedStore({ missions: [mission], tasks: [blocked, fakeTask("other", "blocked")] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const counts = () => [...ui.container.querySelectorAll(".board-counts[role=status] span")]
      .map(el => el.textContent);
    setValue(ui.container.querySelector<HTMLInputElement>('input[type="search"]')!, "missing");
    expect(ui.container.querySelector("[data-board-task]")).toBeNull();
    expectSummary(ui.container, 0, 0, 0, 0);
    expect(counts()).toContain(`${t("missions.taskStatus.blocked")} 1`);
    act(() => seedStore({ tasks: [{ ...blocked, state: "ready" }] }));
    expectSummary(ui.container, 1, 0, 0, 0);
    expect(counts()).toContain(`${t("missions.taskStatus.blocked")} 0`);
  } finally { ui.unmount(); }
});

it.each([10, 300])("검색어만 변경하면 숨겨진 카드 %i개의 의존 관계를 다시 읽지 않는다", size => {
  const mission = fakeMission();
  const parent = fakeTask(mission.id, "ready", { title: "준비 단계" });
  let reads = 0;
  const tasks = Array.from({ length: size }, (_, i) => ({
    ...fakeTask(mission.id, "planned", { title: `구현 ${i}` }),
    get depends_on() { reads++; return [parent.id]; },
  }));
  seedStore({ missions: [mission], tasks: [parent, ...tasks] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const search = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(search, "준비");
    expect(reads).toBeGreaterThanOrEqual(size);
    reads = 0;
    setValue(search, "준비 단계");
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(1);
    expect(ui.container.querySelectorAll(".orchestration-card details button")).toHaveLength(size);
    expect(reads).toBe(0);
  } finally { ui.unmount(); }
});

it("보드 검색 시 300개 카드의 동일한 선행 작업 표시를 다시 계산하지 않고 실행 상태와 제목 변경은 반영한다", () => {
  const mission = fakeMission();
  const parent = fakeTask(mission.id, "running", { title: "준비" });
  const run = fakeRun(mission.id, parent, "starting");
  const tasks = Array.from({ length: 300 }, (_, i) =>
    fakeTask(mission.id, "planned", { title: `API ${i}`, depends_on: [parent.id] }));
  seedStore({ missions: [mission], tasks: [parent, ...tasks], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  const display = vi.spyOn(labels, "taskStatusDisplay");
  const link = () => ui.container.querySelector(".orchestration-deps button")?.textContent;
  try {
    expect(link()).toContain(t("missions.taskStatus.starting"));
    setValue(ui.container.querySelector<HTMLInputElement>('input[type="search"]')!, "API");
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(300);
    expect(display).not.toHaveBeenCalledWith("running", "starting");
    act(() => seedStore({ runs: [{ ...run, state: "running" }] }));
    expect(link()).toContain(t("missions.taskStatus.running"));
    act(() => seedStore({ tasks: [{ ...parent, title: "준비 변경" }] }));
    expect(link()).toContain("준비 변경");
  } finally {
    display.mockRestore();
    ui.unmount();
  }
});

it("보드 동기화 알림만으로 300개 작업의 상태를 다시 읽지 않고 실제 상태 변경은 반영한다", () => {
  const mission = fakeMission();
  let reads = 0;
  const tasks = Array.from({ length: 300 }, (_, ordinal) => ({
    ...fakeTask(mission.id, "succeeded", { ordinal }),
    get state(): TaskState { reads++; return "succeeded"; },
  }));
  seedStore({ missions: [mission], tasks });
  useMissionStore.setState({ sync: { [mission.id]: {
    atSeq: "1", revision: "1", loading: false, error: null, dirty: false, hintSeq: null,
  } } });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(300);
    reads = 0;
    act(() => {
      for (let seq = 2; seq <= 11; seq++) useMissionStore.getState().applyEventHint(mission.id, String(seq));
    });
    expect(useMissionStore.getState().sync[mission.id].hintSeq).toBe("11");
    expect(reads).toBe(0);
    act(() => seedStore({ tasks: [{ ...tasks[0], state: "running" }] }));
    setValue(ui.container.querySelector<HTMLSelectElement>("select")!, "missions.taskStatus.running");
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(1);
    expect(ui.container.querySelector("[data-board-task]")?.getAttribute("data-board-task")).toBe(tasks[0].id);
  } finally { ui.unmount(); }
});

it("새로고침 후 서버의 대기·실행 카드와 저장된 순차 대기열을 재제출 없이 복원한다", async () => {
  const draft = fakeMission({ state: "draft" });
  const next = fakeMission({ state: "draft", title: "다음 미션" });
  const mission = { ...draft, state: "running" as const, revision: "6" };
  const running = fakeTask(mission.id, "running", { title: "API 구현" });
  const waiting = fakeTask(mission.id, "planned", { title: "UI 연결", depends_on: [running.id] });
  const run = fakeRun(mission.id, running, "running", { observed_model: "restored-model" });
  const sequence = newBatch([draft, next], "sequential");
  localStorage.setItem(BATCH_KEY, JSON.stringify({ ...sequence, through: 0 }));
  try {
    for (let mount = 0; mount < 2; mount++) {
      resetAllMissionState();
      const client = installMockClient({ resourceIntervalMs: 0 });
      const control = vi.spyOn(client, "missionControl");
      vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission, next], next_cursor: null });
      vi.spyOn(client, "missionSnapshot").mockResolvedValue({
        mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "board",
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "mission", value: mission }, { kind: "task", value: waiting },
          { kind: "task", value: running }, { kind: "run", value: run }],
      });
      vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
      const stop = startMissionSync(client);
      const ui = renderUi(<MissionPage missionId={mission.id} />);
      try {
        await act(async () => { await restoreMissionBatch(); });
        await flushAsync(4);
        click(ui.container.querySelector('[data-testid="toggle-board"]'));
        click(ui.container.querySelector('[data-testid="board-detailed"]'));
        expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(2);
        expect(ui.container.querySelector(`[data-lane="waiting"] [data-board-task="${waiting.id}"]`)?.textContent).toContain(waiting.title);
        expect(ui.container.querySelector(`[data-lane="running"] [data-board-task="${running.id}"]`)?.textContent).toContain("restored-model");
        expect(ui.container.querySelectorAll(".orchestration-queue li")).toHaveLength(1);
        expect(ui.container.querySelector(".orchestration-queue li")?.textContent).toContain(next.title);
        expect(control).not.toHaveBeenCalled();
      } finally {
        ui.unmount();
        stop();
        setMissionClient(null);
        client.dispose();
      }
    }
  } finally { localStorage.removeItem(BATCH_KEY); }
});

it.each(["진행", "재접속", "마지막까지 제외"])("대기열에서 선택한 초안만 제거하고 남은 순서를 유지한다 · %s", async scenario => {
  const removeLast = scenario === "마지막까지 제외";
  const client = installMockClient({ resourceIntervalMs: 0 });
  const first = fakeMission({ state: "draft" });
  const second = fakeMission({ state: "draft", title: "제외할 초안" });
  const third = fakeMission({ state: "draft", title: "다음 초안" });
  const running = { ...first, state: "running" as const, revision: "6" };
  const sequence = newBatch([first, second, third], "sequential");
  localStorage.setItem(BATCH_KEY, JSON.stringify({ ...sequence, through: 0 }));
  const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [running, second, third], next_cursor: null });
  const control = vi.spyOn(client, "missionControl").mockResolvedValue({
    mission_id: third.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const ui = renderUi(<OrchestrationBoard mission={running} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  const buttons = () => [...ui.container.querySelectorAll<HTMLButtonElement>(".orchestration-queue li button")];
  try {
    await act(async () => { await restoreMissionBatch(); });
    const remove = useMissionBatch.getState().batch!.removeWaiting;
    expect(buttons()).toHaveLength(2);
    expect(buttons()[0].getAttribute("aria-label")).toContain(second.title);
    buttons()[0].focus();
    click(buttons()[0]);
    expect(buttons()).toHaveLength(1);
    expect(document.activeElement).toBe(ui.container.querySelector(".orchestration-queue [role=status]"));
    expect(buttons()[0].getAttribute("aria-label")).toContain(third.title);
    expect(parseBatch(localStorage.getItem(BATCH_KEY)!)).toMatchObject({
      through: 0, requests: [sequence.requests[0], sequence.requests[2]],
    });
    if (removeLast) {
      buttons()[0].focus();
      click(buttons()[0]);
      expect(ui.container.querySelector(".orchestration-queue")).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector(".board-task-list > summary"));
      expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    }
    expect(control).not.toHaveBeenCalled();
    expect(useMissionStore.getState().missions[second.id].state).toBe("draft");
    const completed = { ...running, state: "completed" as const, revision: "7" };
    if (scenario === "진행") {
      buttons()[0].focus();
      await act(async () => {
        upsertMissionSummaries([completed]);
        // 다음 시작은 같은 응답의 목록 대조를 마친 뒤(마이크로태스크)에 한다. 시작한 뒤의 제외 요청은 무시한다.
        await Promise.resolve();
        remove(third.id);
        expect(useMissionBatch.getState().batch?.entries[1]).toMatchObject({ mission: { id: third.id }, status: "sending" });
      });
      expect(document.activeElement).toBe(ui.container.querySelector(".board-task-list > summary"));
      await flushAsync();
    } else {
      act(() => { setMissionClient(null); setMissionClient(client); });
      list.mockResolvedValue({ items: [completed, second, third], next_cursor: null });
      await act(async () => { await restoreMissionBatch(); });
    }
    expect(control).toHaveBeenCalledTimes(removeLast ? 0 : 1);
    if (!removeLast) expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: "start", mission_id: third.id, request_id: sequence.requests[2].requestId,
    }));
  } finally {
    ui.unmount();
    setMissionClient(null);
    localStorage.removeItem(BATCH_KEY);
    client.dispose();
  }
});

it.each(["수정", "실행", "보관", "누락"] as const)(
  "보드에서 대기 초안의 %s 상태를 경고하고 동명 작업의 최신 정보와 제외 대상을 구분한다", change => {
    const mission = fakeMission();
    const queued = fakeMission({ state: "draft", title: "이전 이름", repository_path: "/old" });
    const other = fakeMission({ state: "draft", title: "배포", repository_path: "/new" });
    const removeWaiting = vi.fn();
    const batch = {
      runId: "queue-review", mode: "sequential" as const, stopWaiting: vi.fn(), removeWaiting, dismiss: vi.fn(),
      entries: [
        { mission, status: "sent" as const },
        { mission: queued, status: "waiting" as const },
        { mission: other, status: "waiting" as const },
      ],
    };
    seedStore({ missions: [mission, queued, other] });
    useMissionBatch.setState({ batch });
    const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
      open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
    try {
      const [first, second] = ui.container.querySelectorAll<HTMLElement>(".orchestration-queue li");
      const button = first.querySelector("button")!;
      expect(first.querySelector("[role=alert]")).toBeNull();
      button.focus();
      act(() => {
        if (change === "누락") {
          useMissionStore.setState({ missions: { [mission.id]: mission, [other.id]: other } });
        } else {
          upsertMissionSummaries([{
            ...queued, title: other.title, repository_path: other.repository_path, revision: "6",
            state: change === "실행" ? "running" : "draft", archived_at: change === "보관" ? queued.created_at : null,
          }]);
        }
      });
      const label = change === "누락" ? queued.title : [other.title, other.repository_path, queued.id].join(" · ");
      const warning = first.querySelector("[role=alert]")!;
      expect(warning.textContent).toContain(t("missions.batch.queueChanged", { title: label }));
      if (change === "실행") expect(warning.textContent).toContain(t("missions.missionState.running"));
      if (change === "보관") expect(warning.textContent).toContain(t("missions.list.group.archived"));
      expect(button.getAttribute("aria-describedby")).toBe(warning.id);
      expect(button.getAttribute("aria-label")).toBe(t("missions.board.removeQueuedMission", { title: label, position: 2 }));
      expect(second.querySelector("[role=alert]")).toBeNull();
      expect(second.querySelector("button")?.hasAttribute("aria-describedby")).toBe(false);
      if (change === "누락") {
        act(() => upsertMissionSummaries([queued]));
        expect(first.querySelector("[role=alert]")).toBeNull();
        expect(button.hasAttribute("aria-describedby")).toBe(false);
      }
      expect(document.activeElement).toBe(button);
      expect(removeWaiting).not.toHaveBeenCalled();
      click(button);
      expect(removeWaiting).toHaveBeenCalledWith(queued.id);
    } finally { ui.unmount(); useMissionBatch.setState({ batch: null }); }
  },
);

it("보드에서 마지막 대기 제외를 저장하지 못하면 미션 이름과 통합 관제 진입점을 제공한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const first = fakeMission({ state: "draft" });
  const next = fakeMission({ state: "draft", title: "다음 미션" });
  const running = { ...first, state: "running" as const, revision: "6" };
  const raw = JSON.stringify({ ...newBatch([first, next], "sequential"), through: 0 });
  localStorage.setItem(BATCH_KEY, raw);
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [running, next], next_cursor: null });
  const control = vi.spyOn(client, "missionControl");
  const modal = useWorkbenchStore.getState().modal;
  const remove = vi.spyOn(localStorage, "removeItem");
  const ui = renderUi(<OrchestrationBoard mission={running} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    await act(async () => { await restoreMissionBatch(); });
    const button = ui.container.querySelector<HTMLButtonElement>(".orchestration-queue li button")!;
    button.focus();
    remove.mockImplementationOnce(() => { throw new Error("storage unavailable"); });
    click(button);
    const alert = ui.container.querySelector(".orchestration-queue [role=alert]")!;
    expect(alert.textContent).toBe(t("missions.board.removeUnconfirmed", { title: next.title }));
    const review = ui.container.querySelector(".orchestration-queue button")!;
    expect(review.getAttribute("aria-describedby")).toBe(alert.id);
    expect(document.activeElement).toBe(review);
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    click(review);
    expect(selectActiveTab(useWorkbenchStore.getState())?.kind).toBe("fleet");
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    remove.mockRestore();
    setMissionClient(null);
    useMissionBatch.setState({ recovery: null });
    useWorkbenchStore.setState({ modal });
    localStorage.removeItem(BATCH_KEY);
    client.dispose();
  }
});

it("현재 순차 묶음의 대기 미션만 원래 실행 순서로 표시하고 다음 제출과 취소를 반영한다", () => {
  const mission = fakeMission();
  const second = fakeMission({ title: "Zulu", state: "draft" });
  const third = fakeMission({ title: "Alpha", state: "draft" });
  const batch = {
    runId: "queue-order", mode: "sequential" as const, stopWaiting: vi.fn(), removeWaiting: vi.fn(), dismiss: vi.fn(),
    entries: [
      { mission, status: "sent" as const },
      { mission: second, status: "waiting" as const },
      { mission: third, status: "waiting" as const },
    ],
  };
  const board = (current: typeof mission) => <OrchestrationBoard mission={current} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />;
  const modal = useWorkbenchStore.getState().modal;
  seedStore({ missions: [mission, second, third] });
  useMissionBatch.setState({ batch });
  const ui = renderUi(board(mission));
  const rows = () => [...ui.container.querySelectorAll<HTMLLIElement>(".orchestration-queue li")];
  try {
    expect(rows().map(row => row.value)).toEqual([2, 3]);
    expect(rows()[0].textContent).toContain(second.title);
    expect(rows()[1].textContent).toContain(third.title);
    ui.rerender(board(third));
    expect(rows()[1].getAttribute("aria-current")).toBe("true");
    const resume = vi.fn();
    act(() => useMissionBatch.setState({ batch: { ...batch, failure: { mission, resume } } }));
    const alert = ui.container.querySelector(".orchestration-queue [role=alert]")!;
    expect(alert.textContent).toBe(t("missions.batch.failed", { title: mission.title }));
    // 요약 캐시에 초안이 남아도 전체 활성 목록에서 사라진 순서에만 경고한다.
    const markMissing = (index: number) => act(() => useMissionBatch.setState({ batch: {
      ...batch, failure: { mission, resume },
      entries: batch.entries.map((entry, i) => ({ ...entry, missing: i === index })),
    } }));
    markMissing(1);
    expect(alert.textContent).toBe(t("missions.batch.failedBlocked", { title: mission.title }));
    const warning = rows()[0].querySelector("[role=alert]")!;
    expect(warning.textContent).toContain(t("missions.batch.queueChanged", { title: second.title }));
    expect(rows()[0].querySelector("button")?.getAttribute("aria-describedby")).toBe(warning.id);
    markMissing(2);
    expect(alert.textContent).toBe(t("missions.batch.failed", { title: mission.title }));
    expect(rows()[0].querySelector("[role=alert]")).toBeNull();
    expect(rows()[1].querySelector("[role=alert]")?.textContent).toContain(third.title);
    act(() => upsertMissionSummaries([{ ...mission, state: "failed", revision: "6", title: "변경된 이름" }]));
    expect(alert.textContent).toBe(t("missions.batch.failed", { title: "변경된 이름" }));
    const review = ui.container.querySelector(".orchestration-queue > button")!;
    expect(review.getAttribute("aria-describedby")).toBe(alert.id);
    click(review);
    expect(selectActiveTab(useWorkbenchStore.getState())?.kind).toBe("fleet");
    expect(resume).not.toHaveBeenCalled();
    expect(batch.stopWaiting).not.toHaveBeenCalled();
    ui.rerender(board(fakeMission()));
    expect(rows()).toHaveLength(0);
    ui.rerender(board(mission));
    act(() => useMissionBatch.setState({ batch: { ...batch, mode: "parallel" } }));
    expect(rows()).toHaveLength(0);
    act(() => useMissionBatch.setState({ batch }));
    rows()[0].querySelector("button")!.focus();
    act(() => useMissionBatch.setState({ batch: { ...batch, entries: [
      batch.entries[0], { mission: second, status: "sending" }, batch.entries[2],
    ] } }));
    expect(rows().map(row => row.value)).toEqual([3]);
    expect(document.activeElement).toBe(ui.container.querySelector(".orchestration-queue [role=status]"));
    expect(ui.container.querySelector(".orchestration-queue [role=status]")?.textContent)
      .toBe(t("missions.board.queue", { count: 1 }));
    const filter = ui.container.querySelector<HTMLSelectElement>(".orchestration-summary select")!;
    filter.focus();
    act(() => useMissionBatch.setState({ batch: { ...batch, entries: [
      batch.entries[0], { mission: second, status: "sent" }, { mission: third, status: "skipped" },
    ] } }));
    expect(ui.container.querySelector(".orchestration-queue")).toBeNull();
    expect(document.activeElement).toBe(filter);
  } finally {
    ui.unmount();
    useMissionBatch.setState({ batch: null });
    useWorkbenchStore.setState({ modal });
  }
});

it("대기 카드의 계획 순서는 필터를 바꿔도 유지되고 실행이 시작되면 사라진다", () => {
  const mission = fakeMission();
  const first = fakeTask(mission.id, "ready", { ordinal: 0 });
  const next = fakeTask(mission.id, "planned", { ordinal: 1, depends_on: [first.id] });
  seedStore({ missions: [mission], tasks: [next, first] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const cards = () => [...ui.container.querySelectorAll("[data-lane=waiting] [data-board-task]")];
    expect(cards().map(card => card.getAttribute("data-board-task"))).toEqual([first.id, next.id]);
    expect(cards()[0].textContent).toContain(t("missions.board.planOrder", { position: 1 }));
    const filter = ui.container.querySelector<HTMLSelectElement>("select")!;
    setValue(filter, "missions.taskStatus.planned");
    expect(cards()[0].textContent).toContain(t("missions.board.planOrder", { position: 2 }));
    setValue(filter, "all");
    act(() => seedStore({ tasks: [{ ...first, state: "running" }] }));
    expect(ui.container.querySelector("[data-lane=running]")?.textContent).not.toContain(t("missions.board.planOrder", { position: 1 }));
  } finally { ui.unmount(); }
});

it("미션 중단 시 실행이 끝날 때까지 중단 중으로 표시하고 종료 신호를 실패로 표시하지 않는다", () => {
  const mission = fakeMission({ state: "stopping" });
  const task = fakeTask(mission.id, "cancelled");
  const run = fakeRun(mission.id, task, "stopping");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  const card = () => ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
  try {
    expectSummary(ui.container, 0, 1, 0, 0);
    expect(card().textContent).toContain(t("missions.runState.stopping"));
    expect(card().closest("[data-lane]")?.getAttribute("data-lane")).toBe("running");
    const filter = ui.container.querySelector<HTMLSelectElement>("select")!;
    setValue(filter, "missions.runState.stopping");
    expect(card()).toBeTruthy();
    setValue(filter, "all");

    // 중단 직후 어댑터가 Failed로 종료하면 데몬은 진단 코드를 남기고 실행은 취소로 확정한다.
    act(() => seedStore({
      tasks: [{ ...task, active_run_id: null, blocked_code: "ProviderUnavailable" }],
      runs: [{ ...run, state: "cancelled", failure_code: "PROVIDER_UNAVAILABLE" }],
    }));
    expectSummary(ui.container, 0, 0, 0, 0);
    expect(card().closest("[data-lane]")?.getAttribute("data-lane")).toBe("finished");
    expect(card().textContent).toContain(t("missions.taskStatus.cancelled"));
    expect(card().textContent).not.toContain(t("missions.blocked.providerUnavailable"));
  } finally { ui.unmount(); }
});

it("각 작업 상태와 시작·중단 상태를 한 번씩 표시하고 목록에 없는 선택은 무시한다", () => {
  const mission = fakeMission();
  const labels = {
    planned: "missions.taskStatus.planned", ready: "missions.taskStatus.ready",
    running: "missions.taskStatus.running", awaiting_input: "missions.taskStatus.awaitingInput",
    awaiting_review: "missions.taskStatus.awaitingReview", blocked: "missions.taskStatus.blocked",
    succeeded: "missions.taskStatus.succeeded", failed: "missions.taskStatus.failed",
    cancelled: "missions.taskStatus.cancelled", superseded: "missions.taskStatus.superseded",
  } satisfies Record<TaskState, TaskStatusDisplay["labelKey"]>;
  const tasks = (Object.keys(labels) as TaskState[]).map(state => fakeTask(mission.id, state));
  // 선행 작업이 있어야 planned가 "선행 할 일 대기"다(없으면 "실행 대기").
  tasks[0].depends_on = [tasks[2].id];
  const expected = new Map<TaskStatusDisplay["labelKey"], string[]>(tasks.map(task => [labels[task.state], [task.id]]));
  const starting = fakeTask(mission.id, "running");
  const prepared = fakeTask(mission.id, "running");
  const stopping = fakeTask(mission.id, "running");
  expected.set("missions.taskStatus.starting", [starting.id, prepared.id]);
  expected.set("missions.runState.stopping", [stopping.id]);
  seedStore({ missions: [mission], tasks: [...tasks, starting, prepared, stopping], runs: [
    fakeRun(mission.id, starting, "starting"), fakeRun(mission.id, prepared, "prepared"), fakeRun(mission.id, stopping, "stopping"),
  ] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const filter = ui.container.querySelector<HTMLSelectElement>("select")!;
    const cards = () => [...ui.container.querySelectorAll<HTMLElement>("[data-board-task]")].map(el => el.dataset.boardTask);
    expect(filter.options).toHaveLength(expected.size + 2);
    expect([...filter.options].slice(0, 2).map(option => option.value)).toEqual(["all", "missions.board.hideCompleted"]);
    for (const [key, ids] of expected) {
      setValue(filter, key);
      expect(filter.value).toBe(key);
      expect(filter.options[filter.selectedIndex].textContent).toBe(t(key));
      expect(cards().sort()).toEqual([...ids].sort());
    }
    setValue(filter, "invalid");
    expect(filter.value).toBe("missions.runState.stopping");
    expect(cards()).toEqual([stopping.id]);
  } finally { ui.unmount(); }
});

it("보드에서 같은 열의 실패와 차단을 구분하고 실행 상태 변경과 전체 복귀를 반영한다", () => {
  const mission = fakeMission();
  const failed = fakeTask(mission.id, "failed");
  const blocked = fakeTask(mission.id, "blocked");
  const running = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, running, "running");
  seedStore({ missions: [mission], tasks: [failed, blocked, running], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const filter = ui.container.querySelector<HTMLSelectElement>("select")!;
    const cards = () => [...ui.container.querySelectorAll<HTMLElement>("[data-board-task]")].map(el => el.dataset.boardTask);
    expect(filter?.getAttribute("aria-label")).toBe(t("missions.list.filterAria"));
    expect(cards()).toHaveLength(3);
    setValue(filter, "missions.taskStatus.failed");
    expect(cards()).toEqual([failed.id]);
    expect(ui.container.querySelector('[data-lane="attention"] h3')?.textContent).toBe(t("missions.board.attention") + " · 1");
    setValue(filter, "missions.taskStatus.running");
    expect(cards()).toEqual([running.id]);
    click(ui.container.querySelector(".orchestration-controls button[aria-expanded]"));
    const panel = ui.container.querySelector(".orchestration-board > .orchestration-card")!;
    act(() => seedStore({ runs: [{ ...run, state: "stopping" }] }));
    expect(cards()).toEqual([]);
    expect(filter.value).toBe("missions.taskStatus.running");
    expect(ui.container.textContent).toContain(t("missions.team.noMatch"));
    expect(panel.isConnected).toBe(true);
    expect(panel.textContent).toContain(t("missions.runState.stopping"));
    click(panel.querySelector(".orchestration-summary button"));
    expect(filter.value).toBe("all");
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${running.id}"] .orchestration-title`));
    setValue(filter, "missions.runState.stopping");
    expect(cards()).toEqual([running.id]);
    setValue(filter, "all");
    expect(cards()).toHaveLength(3);
  } finally { ui.unmount(); }
});

it("숨겨진 실패 중 두 번째 실행 기록에서 돌아온 카드에서 검색과 필터를 복원한다", async () => {
  const mission = fakeMission({ state: "failed" });
  const done = fakeTask(mission.id, "succeeded", { title: "문서 정리" });
  const failed = fakeTask(mission.id, "failed", { title: "결제 구현" });
  const other = fakeTask(mission.id, "failed", { title: "화면 구현" });
  const run = fakeRun(mission.id, failed, "failed", { failure_code: "MODEL_UNAVAILABLE" });
  const otherRun = fakeRun(mission.id, other, "failed", { failure_code: "INTERNAL" });
  failed.active_run_id = other.active_run_id = null;
  const client = installMockClient({ resourceIntervalMs: 0 });
  const body = await uploadMockText(client, "Second task log");
  const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({
    body_ref: body, next_offset: body.bytes, complete: true,
  });
  seedStore({ missions: [mission], tasks: [done, failed, other], runs: [run, otherRun] });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  showMissionBoard(mission);
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const filter = () => ui.container.querySelector<HTMLSelectElement>(".orchestration-summary select")!;
    const search = () => ui.container.querySelector<HTMLInputElement>(".orchestration-summary input[type=search]")!;
    const reveal = () => [...ui.container.querySelectorAll("button")].find(button =>
      button.textContent === t("missions.board.showHiddenFailures", { count: 2 }));
    setValue(filter(), "missions.taskStatus.succeeded");
    setValue(search(), "문서");
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(1);
    click(reveal()!);
    const card = ui.container.querySelector(`[data-board-task="${failed.id}"]`)!;
    expect(document.activeElement).toBe(card.querySelector(".orchestration-title"));
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(3);
    expect(reveal()).toBeUndefined();
    const second = () => ui.container.querySelector(`[data-board-task="${other.id}"]`)!;
    click([...second().querySelectorAll("button")].find(button => button.textContent === t("missions.detail.tab.activity"))!);
    await flushAsync(4);
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, run_id: otherRun.id }));
    expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("Second task log");
    click(ui.container.querySelector(".mission-board-back"));
    expect(document.activeElement).toBe(second().querySelector(".orchestration-title"));
    expect(ui.container.querySelectorAll(".orchestration-restore")).toHaveLength(1);
    click(second().querySelector(".orchestration-restore")!);
    expect(search().value).toBe("문서");
    expect(filter().value).toBe("missions.taskStatus.succeeded");
    expect(document.activeElement).toBe(search());
    expect(reveal()).toBeDefined();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it.each([
  ["all", "title"], ["all", "activity"],
  ["missions.board.hideCompleted", "title"], ["missions.board.hideCompleted", "activity"],
] as const)("카드가 완료되면 같은 동작이나 검색창에서 탐색을 이어간다 (%s, %s)", (filter, target) => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const select = ui.container.querySelector<HTMLSelectElement>(".orchestration-summary select")!;
    const search = ui.container.querySelector<HTMLInputElement>(".orchestration-summary input[type=search]")!;
    const control = () => ui.container.querySelector<HTMLButtonElement>(
      `[data-board-task="${task.id}"] ${target === "title" ? ".orchestration-title" : "[data-board-activity]"}`);
    setValue(select, filter);
    act(() => control()!.focus());
    expect(document.activeElement).toBe(control());
    act(() => seedStore({
      tasks: [{ ...task, state: "succeeded", active_run_id: null }],
      runs: [{ ...run, state: "succeeded" }],
    }));
    expect(select.value).toBe(filter);
    if (filter === "all") {
      expect(control()?.closest("[data-lane]")?.getAttribute("data-lane")).toBe("finished");
      expect(document.activeElement).toBe(control());
      if (target === "activity") expect(control()?.textContent).toBe(t("missions.detail.tab.activity"));
    } else {
      expect(control()).toBeNull();
      expect(document.activeElement).toBe(search);
    }
  } finally { ui.unmount(); }
});

it("완료 숨기기는 새로 완료된 카드도 숨기고 전체로 복귀하면 실행 기록을 다시 연다", () => {
  const mission = fakeMission();
  const done = fakeTask(mission.id, "succeeded");
  const running = fakeTask(mission.id, "running");
  const failed = fakeTask(mission.id, "failed");
  const waiting = fakeTask(mission.id, "ready");
  const run = fakeRun(mission.id, running, "running");
  const completed = fakeRun(mission.id, done, "succeeded");
  seedStore({ missions: [mission], tasks: [done, running, failed, waiting], runs: [completed, run] });
  const open = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={open} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const filter = ui.container.querySelector<HTMLSelectElement>("select")!;
    const card = (id: string) => ui.container.querySelector(`[data-board-task="${id}"]`);
    setValue(filter, "missions.board.hideCompleted");
    expect(filter.selectedOptions[0].textContent).toBe(t("missions.board.hideCompleted"));
    expect(card(done.id)).toBeNull();
    for (const task of [running, failed, waiting]) expect(card(task.id)).not.toBeNull();
    act(() => seedStore({
      tasks: [{ ...running, state: "succeeded" }],
      runs: [{ ...run, state: "succeeded" }],
    }));
    expect(card(running.id)).toBeNull();
    expect(ui.container.querySelector(".board-counts")?.textContent).toContain(t("missions.team.doneCount", { count: 2 }));
    setValue(filter, "all");
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(4);
    expect(useMissionStore.getState().runs[completed.id]).toEqual(completed);
    click([...card(done.id)!.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.tab.activity"))!);
    expect(open).toHaveBeenCalledWith(done.id, false);
  } finally { ui.unmount(); }
});

it("새로고침 후 같은 미션의 보드 검색어와 상태 필터만 복원하고 초기화도 기억한다", () => {
  const mission = fakeMission();
  const other = fakeMission();
  const target = fakeTask(mission.id, "failed", { title: "API build" });
  seedStore({ missions: [mission, other], tasks: [
    target, fakeTask(mission.id, "running", { title: "API test" }),
    fakeTask(mission.id, "failed", { title: "UI build" }),
  ] });
  const key = `iyagi.mission-board.v1.${mission.id}`;
  const mount = () => renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  let ui = mount();
  const search = () => ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const filter = () => ui.container.querySelector<HTMLSelectElement>("select")!;
  const reload = () => {
    ui.unmount();
    resetMissionUiStoreForTests();
    useMissionUiStore.getState().chooseRightPane(mission.id, "board");
    ui = mount();
  };
  try {
    setValue(search(), "API");
    setValue(filter(), "missions.taskStatus.failed");
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ boardQuery: "API", boardFilter: "missions.taskStatus.failed" });
    reload();
    expect(useMissionUiStore.getState().getUi(other.id)).toMatchObject({ boardQuery: "", boardFilter: "all" });
    expect(search().value).toBe("API");
    expect(filter().value).toBe("missions.taskStatus.failed");
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(1);
    expect(ui.container.querySelector(`[data-board-task="${target.id}"]`)).not.toBeNull();
    setValue(search(), "");
    setValue(filter(), "all");
    expect(localStorage.getItem(key)).toBeNull();
    reload();
    expect(search().value).toBe("");
    expect(filter().value).toBe("all");
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(3);
    click(ui.container.querySelector(".crew-density"));
    reload();
    expect(ui.container.querySelector(".crew-density")?.getAttribute("aria-pressed")).toBe("true");
    expect(ui.container.querySelector(".mission-crew-grid")?.hasAttribute("data-compact")).toBe(true);
    expect(useMissionUiStore.getState().getUi(other.id).boardCompact).toBe(false);
    click(ui.container.querySelector(".crew-density"));
    expect(localStorage.getItem(key)).toBeNull();
  } finally {
    ui.unmount();
    localStorage.removeItem(key);
  }
});

it("손상된 보드 설정과 알 수 없는 필터는 무시하고 저장 실패 시에도 검색할 수 있다", () => {
  const mission = fakeMission();
  const key = `iyagi.mission-board.v1.${mission.id}`;
  const store = useMissionUiStore.getState();
  try {
    for (const raw of ["{", JSON.stringify({ boardQuery: 1, boardFilter: "unknown", startRequested: true })]) {
      localStorage.setItem(key, raw);
      expect(store.getUi(mission.id)).toMatchObject({ boardQuery: "", boardFilter: "all", startRequested: false });
    }
    const save = vi.fn(() => { throw new Error("quota"); });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: save });
    try {
      store.patchUi(mission.id, { boardQuery: "API" });
      expect(save).toHaveBeenCalled();
      expect(useMissionUiStore.getState().getUi(mission.id).boardQuery).toBe("API");
    } finally { vi.unstubAllGlobals(); }
  } finally { localStorage.removeItem(key); }
});

it("저장된 검색과 필터가 첫 계획을 가리면 빈 결과에서 초기화해 카드를 표시한다", () => {
  const mission = fakeMission({ state: "running", phase: "planning" });
  seedStore({ missions: [mission] });
  const key = `iyagi.mission-board.v1.${mission.id}`;
  localStorage.setItem(key, JSON.stringify({ boardQuery: "missing", boardFilter: "missions.taskStatus.failed" }));
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  const reset = () => [...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.team.resetFilters"));
  try {
    expect(reset()).toBeUndefined();
    const plan = fakeTask(mission.id, "ready", { kind: "plan", role: "lead", title: "첫 계획" });
    act(() => seedStore({ tasks: [plan] }));
    expect(ui.container.textContent).toContain(t("missions.team.noMatch"));
    expect(ui.container.querySelector("[data-board-task]")).toBeNull();
    click(reset()!);
    const search = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("");
    expect(ui.container.querySelector("select")?.value).toBe("all");
    expect(localStorage.getItem(key)).toBeNull();
    expect(ui.container.querySelector(".orchestration-title")?.textContent).toBe(plan.title);
    expect(reset()).toBeUndefined();
  } finally {
    ui.unmount();
    localStorage.removeItem(key);
  }
});

it("미션 제목·저장소 경로·할 일 제목 검색을 상태 필터와 함께 적용한다", () => {
  const mission = fakeMission({ title: "Mobile 배포", repository_path: "/work/앱/Client".normalize("NFD") });
  const running = fakeTask(mission.id, "running", { title: "Build" });
  const failed = fakeTask(mission.id, "failed", { title: "Upload", role: "reviewer" });
  seedStore({ missions: [mission], tasks: [running, failed] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const search = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const filter = ui.container.querySelector<HTMLSelectElement>("select")!;
    const cards = () => [...ui.container.querySelectorAll<HTMLElement>("[data-board-task]")].map(el => el.dataset.boardTask);
    expect(search.getAttribute("aria-label")).toBe(t("missions.board.search"));
    setValue(search, "missing");
    expect(cards()).toEqual([]);
    expect(ui.container.textContent).toContain(t("missions.team.noMatch"));
    setValue(search, "  MOBILE  ");
    expect(cards()).toHaveLength(2);
    setValue(search, "mobile reviewer");
    expect(cards()).toEqual([failed.id]);
    setValue(search, "build");
    expect(cards()).toEqual([running.id]);
    setValue(filter, "missions.taskStatus.failed");
    expect(cards()).toEqual([]);
    setValue(search, "앱/client");
    expect(cards()).toEqual([failed.id]);
    setValue(search, "  ");
    expect(cards()).toEqual([failed.id]);
    setValue(filter, "all");
    expect(cards()).toHaveLength(2);
  } finally { ui.unmount(); }
});

it("같은 제목의 후속 작업만 계획 순서로 구분하고 선택한 카드로 이동한다", () => {
  const mission = fakeMission();
  const parent = fakeTask(mission.id, "running", { ordinal: 0 });
  const children = ["검증", "문서화", "검증"].map((title, index) =>
    fakeTask(mission.id, "planned", { title, ordinal: index + 1, depends_on: [parent.id] }));
  seedStore({ missions: [mission], tasks: [parent, ...children] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const details = ui.container.querySelector<HTMLDetailsElement>(`[data-board-task="${parent.id}"] details`)!;
    details.open = true;
    const links = [...details.querySelectorAll("button")];
    expect(links.map(link => link.textContent)).toEqual([
      `검증 · ${t("missions.board.planOrder", { position: 2 })}`,
      "문서화",
      `검증 · ${t("missions.board.planOrder", { position: 4 })}`,
    ]);
    for (const index of [0, 2]) {
      click(links[index]);
      expect(document.activeElement).toBe(ui.container.querySelector(
        `[data-board-task="${children[index].id}"] .orchestration-title`));
    }
  } finally { ui.unmount(); }
});

it("제목과 상태가 같은 선행 작업은 계획 순서로 구분하고 이동한 제목에 상태를 연결한다", () => {
  const mission = fakeMission();
  const parents = ["검증", "문서화", "검증"].map((title, ordinal) =>
    fakeTask(mission.id, "running", { title, ordinal }));
  const child = fakeTask(mission.id, "planned", { ordinal: 3, depends_on: parents.map(task => task.id) });
  seedStore({ missions: [mission], tasks: [...parents, child] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const links = ui.container.querySelectorAll<HTMLButtonElement>(`[data-board-task="${child.id}"] .orchestration-deps button`);
    const status = t("missions.taskStatus.running");
    expect(links[1].textContent).toContain(`문서화 · ${status}`);
    for (const index of [0, 2]) {
      const link = links[index];
      act(() => link.focus());
      expect(document.activeElement).toBe(link);
      expect(link.textContent).toContain(`검증 · ${status} · ${t("missions.board.planOrder", { position: index + 1 })}`);
      act(() => link.click());
      const title = ui.container.querySelector(`[data-board-task="${parents[index].id}"] .orchestration-title`)!;
      expect(document.activeElement).toBe(title);
      const description = document.getElementById(title.getAttribute("aria-describedby")!)!;
      expect(description.textContent).toBe(status);
      expect(description.getAttribute("aria-live")).toBe("polite");
    }
  } finally { ui.unmount(); }
});

it.each([false, true])("필터 밖의 선행 작업을 보고 저장된 검색 조건과 출발한 카드로 돌아온다 (다른 상세 경유 %s)", viaDetail => {
  const mission = fakeMission();
  const parent = fakeTask(mission.id, "running");
  const child = fakeTask(mission.id, "planned", { depends_on: [parent.id] });
  const other = fakeTask(mission.id, "failed", { title: "별도 검토" });
  seedStore({ missions: [mission], tasks: [parent, child, other] });
  const board = (taskId?: string) => <OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    returnTo={taskId ? { taskId } : undefined} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />;
  const ui = renderUi(board());
  try {
    const filter = ui.container.querySelector<HTMLSelectElement>("select")!;
    setValue(filter, "missions.taskStatus.planned");
    const search = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(search, child.title);
    const parentTitle = () => ui.container.querySelector(`[data-board-task="${parent.id}"] .orchestration-title`);
    expect(parentTitle()).toBeNull();
    click(ui.container.querySelector(".orchestration-deps button"));
    expect(filter.value).toBe("all");
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(parentTitle());
    const key = `iyagi.mission-board.v1.${mission.id}`;
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      boardQuery: child.title, boardFilter: "missions.taskStatus.planned",
    });
    if (viaDetail) ui.rerender(board(other.id));
    const current = ui.container.querySelector(`[data-board-task="${viaDetail ? other.id : parent.id}"]`)!;
    expect(document.activeElement).toBe(current.querySelector(".orchestration-title"));
    expect(ui.container.querySelectorAll(".orchestration-restore")).toHaveLength(1);
    click(current.querySelector(".orchestration-restore"));
    expect(search.value).toBe(child.title);
    expect(filter.value).toBe("missions.taskStatus.planned");
    expect(parentTitle()).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${child.id}"] .orchestration-title`));
    click(ui.container.querySelector(".orchestration-deps button"));
    click(ui.container.querySelector(".orchestration-peek button:last-child"));
    expect(localStorage.getItem(key)).toBeNull();
    expect(ui.container.querySelector(".orchestration-restore")).toBeNull();
    expect(document.activeElement).toBe(search);
  } finally { ui.unmount(); }
});

it.each(["unknown", "interrupted"] as const)("%s 실행 관리에서 종료 확인 가능 여부와 직접 확인 결과를 반영한다", async state => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
  const run = fakeRun(mission.id, task, state, { exec_id: "exec-stuck" });
  const attest = vi.spyOn(client, "missionRunAttestExited").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [run.id],
  });
  const identity = { pid: 4242, start_token: "1", boot_id: "boot" };
  const exec = {
    id: run.exec_id!, mission_id: mission.id, run_id: run.id, state: "unknown" as const,
    identity, group_kind: "observed_tree" as const, group_reference: "pgid 4242",
    group_identity: { kind: "macos_guardian" as const, guardian: identity, endpoint: "guardian.sock" },
    resource_policy: newBinding().resource_policy, launch_manifest_ref: run.context_ref,
    owner_daemon_id: "previous-owner", started_at: run.started_at, ended_at: null, exit_code: null,
  };
  seedStore({ missions: [mission], tasks: [task], runs: [run], execs: [exec] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  const action = (id: string) => ui.container.querySelector<HTMLElement>(`[data-testid="run-attest-${id}"]`);
  try {
    const title = ui.container.querySelector(".orchestration-title")!;
    const status = () => document.getElementById(title.getAttribute("aria-describedby")!)!.textContent;
    expect(status()).toContain(t(`missions.runState.${state}`));
    expect(title.closest("[data-lane]")?.getAttribute("data-lane")).toBe("attention");
    click(ui.container.querySelector(".orchestration-controls button[aria-expanded]"));
    expect(action("supervised-line")?.textContent).toBe(t("missions.attest.supervisedLine"));
    expect(action("open")).toBeNull();
    act(() => seedStore({ execs: [{ ...exec, group_identity: null }] }));
    click(action("open"));
    expect(action("pid")?.textContent).toBe(t("missions.attest.pid", { pid: identity.pid }));
    const submit = ui.container.querySelector<HTMLButtonElement>('[data-testid="run-attest-submit"]')!;
    expect(submit.disabled).toBe(true);
    expect(attest).not.toHaveBeenCalled();
    click(action("check"));
    expect(submit.disabled).toBe(false);
    click(submit);
    await flushAsync();
    expect(attest).toHaveBeenCalledTimes(1);
    expect(attest).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, run_id: run.id }));
    act(() => seedStore({ runs: [{ ...run, reconciliation_ref: run.context_ref, reconciliation_kind: "user_attested" }] }));
    expect(status()).not.toContain(t(`missions.runState.${state}`));
    expect(title.closest("article")?.textContent).not.toContain(t("missions.blocked.outcomeUnknown"));
    expect(action("submit")).toBeNull();
    expect(ui.container.querySelector('[data-testid="run-attested-notice-line"]')?.textContent).toBe(t("missions.attest.label"));
  } finally { ui.unmount(); client.dispose(); }
});

it("같은 실행 카드에서 배정·요청·관측 모델을 구별하고 공백 값은 건너뛴다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { attempt_count: 2 });
  const run = fakeRun(mission.id, task, "running", {
    binding_snapshot: { ...newBinding("codex"), model_id: "assigned-model" },
    observed_model: null, requested_model: "  ",
  });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
    expect(card.textContent).toContain(t("missions.office.assignedModel") + " · Codex · openai · assigned-model");
    const requested = { ...run, requested_model: " requested-model ", observed_model: "  " };
    act(() => seedStore({ runs: [requested] }));
    expect(card.textContent).toContain(t("missions.office.requestedModel") + " · Codex · openai · requested-model");
    expect(card.textContent).not.toContain("assigned-model");
    act(() => seedStore({ runs: [{ ...requested, observed_model: " actual-model " }] }));
    expect(card.textContent).toContain(t("missions.office.observedModel") + " · Codex · openai · actual-model");
    expect(card.textContent).not.toContain("requested-model");
    expect(card.textContent).not.toContain(t("missions.office.requestedModel"));
  } finally { ui.unmount(); }
});

it("같은 모델을 쓰는 카드도 각 실행에 저장된 CLI와 제공자로 구분한다", () => {
  const mission = fakeMission();
  const first = fakeTask(mission.id, "running");
  const second = fakeTask(mission.id, "succeeded");
  const firstRun = fakeRun(mission.id, first, "running", {
    binding_snapshot: { ...newBinding("opencode"), provider_id: "anthropic" },
    observed_model: "shared-model",
  });
  const secondRun = fakeRun(mission.id, second, "succeeded", {
    binding_snapshot: { ...newBinding("opencode"), provider_id: "custom-provider" },
    observed_model: "shared-model",
  });
  seedStore({ missions: [mission], tasks: [first, second], runs: [firstRun, secondRun] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = (id: string) => ui.container.querySelector(`[data-board-task="${id}"]`)!.textContent;
    expect(card(first.id)).toContain("OpenCode · anthropic · shared-model");
    expect(card(second.id)).toContain("OpenCode · custom-provider · shared-model");
    const search = ui.container.querySelector<HTMLInputElement>('.orchestration-summary input[type="search"]')!;
    const visible = () => [...ui.container.querySelectorAll("[data-board-task]")].map(el => el.getAttribute("data-board-task"));
    setValue(search, "OpenCode CUSTOM-provider shared-model");
    expect(visible()).toEqual([second.id]);
    setValue(search, "anthropic shared-model");
    expect(visible()).toEqual([first.id]);
    act(() => seedStore({ runs: [{ ...firstRun, binding_snapshot: null }] }));
    expect(visible()).toEqual([]);
    setValue(search, "shared-model");
    expect(card(first.id)).toContain("shared-model");
    expect(card(first.id)).not.toContain("OpenCode");
    expect(card(first.id)).not.toContain("anthropic");
  } finally { ui.unmount(); }
});

it("재시도 실패가 실행 기록보다 먼저 도착하면 이전 모델과 저장소 복구 안내를 표시하지 않는다", () => {
  installMockClient();
  const mission = fakeMission({ phase: "planning" });
  const task = fakeTask(mission.id, "failed", { kind: "plan", role: "lead" });
  const previous = fakeRun(mission.id, task, "failed", {
    requested_model: "previous-model", failure_code: "INTERNAL", dispatch_state: "unsent", workspace_id: "workspace",
  });
  const retry = { ...task, active_run_id: null, attempt_count: task.attempt_count + 1 };
  seedStore({ missions: [mission], tasks: [retry], runs: [previous] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = ui.container.querySelector<HTMLElement>(`[data-board-task="${task.id}"]`)!;
    const message = t("missions.detail.planSetupFailed", { path: mission.repository_path, commit: mission.base_oid.slice(0, 12) });
    expect(card.textContent).not.toContain("previous-model");
    expect(card.textContent).not.toContain(message);
    click([...card.querySelectorAll("button")].find(b => b.textContent === t("missions.board.recoveryOptions"))!);
    const panel = ui.container.querySelector(".orchestration-card[aria-labelledby]")!;
    expect(panel.textContent).not.toContain(message);
    expect(panel.querySelector("[data-testid=task-choose-repository]")).toBeNull();
    const current = fakeRun(mission.id, { ...retry }, "failed", {
      requested_model: "replacement-model", failure_code: "MODEL_UNAVAILABLE",
    });
    act(() => seedStore({ runs: [current] }));
    expect(panel.textContent).toContain("replacement-model");
    expect(panel.textContent).toContain(t("missions.error.code.modelUnavailable"));
    expect(panel.querySelector("[data-testid=task-choose-repository]")).toBeNull();
  } finally { ui.unmount(); }
});

it("새 실행 기록이 먼저 도착하면 실패 카드의 시도 번호가 일치할 때부터 새 모델과 원인을 표시한다", () => {
  installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const previous = fakeRun(mission.id, { ...task }, "failed", {
    requested_model: "previous-model", failure_code: "AUTH_REQUIRED",
  });
  const retry = { ...task, attempt_count: task.attempt_count + 1 };
  const next = fakeRun(mission.id, { ...retry }, "failed", {
    requested_model: "replacement-model", failure_code: "MODEL_UNAVAILABLE",
  });
  seedStore({ missions: [mission], tasks: [task], runs: [previous] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = () => ui.container.querySelector(`[data-board-task="${task.id}"]`)!.textContent;
    const reason = t("missions.error.code.modelUnavailable");
    expect(card()).toContain("previous-model");
    act(() => seedStore({ runs: [next] }));
    expect(card()).not.toContain("replacement-model");
    expect(card()).not.toContain(reason);
    act(() => seedStore({ tasks: [retry] }));
    expect(card()).toContain("replacement-model");
    expect(card()).toContain(reason);
    expect(card()).not.toContain("previous-model");
  } finally { ui.unmount(); }
});

it.each([
  ["unsent", true], ["acknowledged", true], ["unsent", false],
] as const)("CLI 연결이 있고 전송 전 실패한 경우에만 실행 준비 오류를 안내한다 (%s, 연결 %s)", (dispatch, bound) => {
  installMockClient();
  const mission = fakeMission();
  const binding = bound ? compatibleBinding() : null;
  const task = fakeTask(mission.id, "failed", { binding_id: binding?.id ?? null });
  const run = fakeRun(mission.id, task, "failed", {
    binding_snapshot: binding, failure_code: "INTERNAL", dispatch_state: dispatch, started_at: null,
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
    const setup = t("missions.detail.beforeDispatchFailure");
    const generic = t("missions.detail.internalFailure");
    const unsentCli = dispatch === "unsent" && bound;
    expect(card.textContent).toContain(unsentCli ? setup : generic);
    expect(card.textContent).not.toContain(unsentCli ? generic : setup);
  } finally { ui.unmount(); }
});

it("계획 작업 공간에 파일이 있으면 보드와 실행 관리에서 파일 충돌을 안내하고 저장소 변경은 제안하지 않는다", () => {
  const mission = fakeMission({ phase: "planning" });
  const task = fakeTask(mission.id, "failed", {
    kind: "plan", role: "lead", blocked_code: "workspace_directory_collision",
  });
  const run = fakeRun(mission.id, task, "failed", {
    failure_code: "INTERNAL", dispatch_state: "unsent", workspace_id: "workspace", started_at: null,
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const message = t("missions.detail.workspaceDirectoryCollision", { missionId: mission.id });
    expect(message).toContain(`missions/${mission.id}/workspaces`);
    const card = ui.container.querySelector<HTMLElement>(`[data-board-task="${task.id}"]`)!;
    expect(card.textContent).toContain(message);
    expect(ui.container.querySelector(".mission-flow-header")?.textContent).toContain(message);
    click([...card.querySelectorAll("button")].find(b => b.textContent === t("missions.board.recoveryOptions"))!);
    const panel = ui.container.querySelector(".orchestration-card[aria-labelledby]")!;
    expect(panel.textContent).toContain(message);
    expect(panel.querySelector("[data-testid=task-retry]")?.textContent).toBe(t("missions.detail.actionRetryAfterMove"));
    expect(panel.querySelector("[data-testid=task-reassign]")?.textContent).toBe(t("missions.detail.actionReassignAfterMove"));
    expect(panel.querySelector("[data-testid=task-choose-repository]")).toBeNull();
  } finally { ui.unmount(); }
});

it.each([[false, false], [true, false], [false, true]] as const)(
  "계획 준비 실패 시 관리 화면을 유지한 경우에만 원래 목표로 저장소를 다시 선택한다 (닫기 %s, 대기 중 저장소 변경 %s)", async (close, redirected) => {
  const client = installMockClient();
  const goal = "배포 전 점검\n문서 갱신";
  const mission = fakeMission({ phase: "planning", repository_path: "/missing", goal_ref: await uploadMockText(client, goal) });
  const task = fakeTask(mission.id, "failed", {
    kind: "plan", role: "lead", blocked_code: redirected ? "planning_base_unavailable" : null,
  });
  const run = fakeRun(mission.id, task, "failed", {
    failure_code: redirected ? "INVALID_STATE" : "INTERNAL", dispatch_state: "unsent",
    workspace_id: redirected ? null : "workspace", started_at: null,
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const control = vi.spyOn(client, "missionTaskControl");
  const { page, modal, missionCreate } = useWorkbenchStore.getState();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = ui.container.querySelector<HTMLElement>(`[data-board-task="${task.id}"]`)!;
    const message = t(redirected ? "missions.detail.planBaseUnavailable" : "missions.detail.planSetupFailed",
      { path: mission.repository_path, commit: mission.base_oid.slice(0, 12) });
    expect(card.textContent).toContain(message);
    expect(card.textContent).not.toContain(t("missions.error.code.internal"));
    expect(card.textContent).not.toContain(t("missions.detail.internalFailure"));
    expect(card.textContent).not.toContain(t("missions.blocked.unknown"));
    click([...card.querySelectorAll("button")].find(b => b.textContent === t("missions.board.recoveryOptions"))!);
    const choose = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-choose-repository]")!;
    expect(choose.closest("section")?.textContent).toContain(message);
    click(choose);
    if (close) {
      const panel = choose.closest("section")!;
      click([...panel.querySelectorAll("button")].find(button => button.textContent === t("missions.common.close"))!);
      expect(choose.isConnected).toBe(false);
    }
    await flushAsync();
    expect(control).not.toHaveBeenCalled();
    if (close) {
      expect(useWorkbenchStore.getState().missionCreate).toBe(missionCreate);
      return;
    }
    expect(useWorkbenchStore.getState().missionCreate).toEqual({
      kind: "mission-create", repositoryPath: null, goal, sameGoalOf: mission.id,
    });
    const next = { ...task, state: "running" as const, attempt_count: 2 };
    act(() => seedStore({ tasks: [next], runs: [fakeRun(mission.id, next, "running")] }));
    expect(ui.container.querySelector("[data-testid=task-choose-repository]")).toBeNull();
    expect(card.textContent).not.toContain(message);
  } finally {
    ui.unmount();
    useWorkbenchStore.setState({ page, modal, missionCreate });
  }
});

it.each(["transient_retry", "plan_format_repair", "provider_rate_limited"])(
  "%s 대기 카드에는 작업과 시도 번호가 일치하는 실행만 표시한다", code => {
    const mission = fakeMission({ phase: "planning" });
    const task = fakeTask(mission.id, "blocked", {
      kind: "plan", role: "lead", blocked_code: code, attempt_count: 1,
    });
    const first = fakeRun(mission.id, task, "failed", { observed_model: "first-model" });
    task.active_run_id = null;
    const second = { ...first, id: crypto.randomUUID(), attempt: 2, observed_model: "second-model" };
    const third = { ...first, id: crypto.randomUUID(), attempt: 3, observed_model: "third-model" };
    seedStore({ missions: [mission], tasks: [task], runs: [first] });
    const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
      open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
    const card = () => ui.container.querySelector(`[data-board-task="${task.id}"]`)!.textContent;
    try {
      expect(card()).toContain("first-model");
      act(() => seedStore({ tasks: [{ ...task, attempt_count: 2 }] }));
      expect(card()).not.toContain("first-model");
      act(() => seedStore({ runs: [second] }));
      expect(card()).toContain("second-model");
      act(() => seedStore({ runs: [third] }));
      expect(card()).not.toContain("third-model");
      act(() => seedStore({ tasks: [{ ...task, attempt_count: 3 }] }));
      expect(card()).toContain("third-model");
    } finally { ui.unmount(); }
  },
);

it("자동 재개를 기다리는 계획은 실행이나 진행 불가로 세지 않고 갱신된 상태로 이어진다", () => {
  const mission = fakeMission({ phase: "planning", plan_revision: 0 });
  const task = fakeTask(mission.id, "blocked", { kind: "plan", role: "lead", blocked_code: "plan_format_repair" });
  seedStore({ missions: [mission], tasks: [task] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const header = ui.container.querySelector(".mission-flow-header")!;
    const stage = ui.container.querySelector("[data-phase=planning]")!;
    expectSummary(ui.container, 1, 0, 0, 0);
    expect(ui.container.querySelector(".board-counts")?.textContent).toContain(t("missions.taskStatus.blocked") + " 0");
    expect(header.textContent).toContain(t("missions.planRepair.short"));
    expect(header.textContent).not.toContain(t("missions.flow.next", { stage: t("missions.flow.implementing") }));
    expect(stage.textContent).toContain(t("missions.blocked.planFormatRepair"));
    expect(stage.textContent).not.toContain(t("missions.missionState.running"));
    expect(ui.container.querySelector(".crew-attention")).toBeNull();
    const next = { ...task, state: "running" as const, blocked_code: null, attempt_count: 2 };
    act(() => seedStore({ tasks: [next], runs: [fakeRun(mission.id, next, "running")] }));
    expectSummary(ui.container, 0, 1, 0, 0);
    expect(header.querySelector("[data-flow-wait]")).toBeNull();
    expect(stage.textContent).toContain(t("missions.flow.runningTasks", { count: 1 }));
    expect(stage.textContent).not.toContain(t("missions.blocked.planFormatRepair"));
  } finally { ui.unmount(); }
});

it("병렬 작업 중 가장 이른 재개 시각과 관리 대상을 맞추고 결정과 연결 상태를 우선한다", () => {
  const mission = fakeMission();
  const after = Date.now() + 600000;
  const later = fakeTask(mission.id, "blocked", { title: "Later", blocked_code: "transient_retry",
    dispatch_after_unix_ms: String(after + 120000) });
  const first = fakeTask(mission.id, "blocked", { title: "First", blocked_code: "provider_rate_limited",
    dispatch_after_unix_ms: String(after) });
  const peer = fakeTask(mission.id, "running", { title: "Peer" });
  const run = fakeRun(mission.id, peer, "running");
  const future = fakeTask(mission.id, "blocked", { kind: "review", role: "reviewer",
    blocked_code: "transient_retry", dispatch_after_unix_ms: String(after - 1000) });
  const approval = fakeDecision(mission.id, { kind: "approval", requesting_run_id: run.id, blocking: true,
    affected_task_ids: [peer.id] });
  seedStore({ missions: [mission], tasks: [later, first, peer, future], runs: [run] });
  const openDecision = vi.fn();
  const board = (blocked = false, disconnected = false) => <OrchestrationBoard mission={mission}
    decisions={blocked ? [approval] : []} disconnected={disconnected} open={vi.fn()} openTab={vi.fn()}
    openLead={vi.fn()} openDecision={openDecision} />;
  const ui = renderUi(board());
  try {
    const header = ui.container.querySelector(".mission-flow-header")!;
    const stage = ui.container.querySelector("[data-phase=implementing] button")!;
    const shortcut = () => header.querySelector<HTMLButtonElement>("[data-flow-wait]");
    const search = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(search, "Peer");
    expect(shortcut()?.dataset.flowWait).toBe(first.id);
    expect(header.textContent).toContain(t("missions.notice.rateLimit", { reset: endTimeText(after, Date.now(), "ko") }));
    expect(header.textContent).toContain(t("missions.flow.stillRunning"));
    expect(stage.textContent).toContain(t("missions.flow.scheduled", { count: 2 }));
    expect(stage.textContent).toContain(t("missions.flow.runningTasks", { count: 1 }));
    click(shortcut());
    const panel = ui.container.querySelector(".orchestration-board > .orchestration-card")!;
    expect(panel.querySelector("h3")?.textContent).toContain(first.title);
    click(panel.querySelector(".orchestration-summary button"));
    expect(document.activeElement).toBe(shortcut());
    expect(search.value).toBe("Peer");
    click(stage);
    expect(ui.container.querySelectorAll("[data-flow-manage]")).toHaveLength(2);
    act(() => seedStore({ tasks: [{ ...first, dispatch_after_unix_ms: null }] }));
    expect(shortcut()?.dataset.flowWait).toBe(later.id);
    ui.rerender(board(true));
    expect(shortcut()).toBeNull();
    click(header.querySelector("button"));
    expect(openDecision).toHaveBeenCalledWith(approval.id);
    ui.rerender(board(false, true));
    expect(header.textContent).toContain(t("missions.office.unconfirmed"));
    expect(ui.container.querySelector("[data-flow-manage]")).toBeNull();
    expect(shortcut()).toBeNull();
  } finally { ui.unmount(); }
});

it("Lead가 맡은 실패는 대기로 옮기고 병렬 실행 중에도 원본과 수정 계획을 오간다", () => {
  const mission = fakeMission();
  const source = fakeTask(mission.id, "failed", { title: "Catalog endpoint" });
  const failed = fakeRun(mission.id, source, "failed", {
    failure_code: "INTERNAL", dispatch_state: "unsent", binding_snapshot: compatibleBinding(), started_at: null,
  });
  source.active_run_id = null;
  const lead = fakeTask(mission.id, "running", { kind: "plan", role: "lead", repair_cycle: 1,
    failure_repair_run_ids: [failed.id], title: "Repair plan" });
  const run = fakeRun(mission.id, lead, "running");
  const peer = fakeTask(mission.id, "running", { kind: "research", role: "researcher" });
  seedStore({ missions: [mission], tasks: [source, lead, peer], runs: [failed, run, fakeRun(mission.id, peer, "running")] });
  const openDecision = vi.fn();
  const board = (decisions: ReturnType<typeof fakeDecision>[] = []) => <OrchestrationBoard mission={mission}
    decisions={decisions} disconnected={false} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={openDecision} />;
  const ui = renderUi(board());
  try {
    const header = ui.container.querySelector(".mission-flow-header")!;
    expectSummary(ui.container, 1, 2, 0, 0);
    expect(header.textContent).toContain(t("missions.flow.parallel", { count: 2 }));
    expect(header.textContent).toContain(t("missions.requiredRepair.summary", {
      count: 1, cycle: 1, status: t("missions.taskStatus.running"),
    }));
    expect(header.querySelector("[data-flow-recovery]")).toBeNull();
    expect(ui.container.querySelector(".crew-attention")).toBeNull();
    expect(ui.container.querySelector("[data-lane=waiting] [data-board-task]")?.textContent)
      .toContain(t("missions.requiredRepair.assigned"));
    const history = ui.container.querySelector(`[data-board-task="${source.id}"] .board-previous-run`);
    expect(history?.textContent).toContain(t("missions.detail.attemptInternal"));
    expect(history?.textContent).toContain(t("missions.notice.cliNotSent"));
    expect(history?.textContent).not.toContain(t("missions.error.code.internal"));
    click(ui.container.querySelector('[data-crew-explore="' + source.id + '"]'));
    click(ui.container.querySelector('[data-crew-repair="' + lead.id + '"]'));
    click(ui.container.querySelector('[data-crew-source="' + source.id + '"]'));
    expect(ui.container.querySelector(".crew-flow-heading")?.textContent).toContain(source.title);
    const search = ui.container.querySelector<HTMLInputElement>(".orchestration-summary input[type=search]")!;
    setValue(search, "Catalog");
    click(ui.container.querySelector("[data-board-repair]"));
    expect(document.activeElement).toBe(ui.container.querySelector('[data-board-task="' + lead.id + '"] .orchestration-title'));
    click(ui.container.querySelector(".orchestration-restore"));
    expect(search.value).toBe("Catalog");
    expect(ui.container.querySelector("[data-board-source]")).toBeNull();
    const recovery = fakeDecision(mission.id, { kind: "recovery", blocking: false, requesting_run_id: run.id,
      affected_task_ids: [lead.id], options: [{ id: "stop_failed_mission", label: "Stop" }] });
    act(() => seedStore({ tasks: [{ ...lead, state: "failed", active_run_id: null }],
      runs: [{ ...run, state: "failed", failure_code: "PROVIDER_UNAVAILABLE" }], decisions: [recovery] }));
    ui.rerender(board([recovery]));
    expectSummary(ui.container, 1, 1, 0, 1);
    click(header.querySelector('[data-flow-recovery="' + lead.id + '"]'));
    expect(openDecision).toHaveBeenCalledWith(recovery.id);
  } finally { ui.unmount(); }
});

it("같은 수정 계획에만 의존하는 후속 작업은 대기하고 다른 실패가 섞이면 확인 대상으로 남는다", () => {
  const mission = fakeMission();
  const source = fakeTask(mission.id, "failed");
  const failed = fakeRun(mission.id, source, "failed");
  const previous = fakeTask(mission.id, "succeeded", { kind: "plan", role: "lead", repair_cycle: 1,
    failure_repair_run_ids: [failed.id] });
  const lead = fakeTask(mission.id, "ready", { kind: "plan", role: "lead", repair_cycle: 1,
    failure_repair_run_ids: [failed.id] });
  const child = fakeTask(mission.id, "blocked", { blocked_code: "dependency_failed", depends_on: [source.id] });
  const next = fakeTask(mission.id, "blocked", { blocked_code: "dependency_failed", depends_on: [child.id] });
  const other = fakeTask(mission.id, "failed");
  const mixed = fakeTask(mission.id, "blocked", { blocked_code: "dependency_failed", depends_on: [child.id, other.id] });
  seedStore({ missions: [mission], tasks: [next, mixed, source, other, lead, child, previous], runs: [failed] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    expectSummary(ui.container, 4, 0, 1, 1);
    expect(ui.container.querySelectorAll('[data-lane=waiting] [data-board-repair="' + lead.id + '"]')).toHaveLength(3);
    expect(ui.container.querySelector('[data-lane=attention] [data-board-task="' + mixed.id + '"]')).not.toBeNull();
    expect(ui.container.querySelectorAll("[data-board-source]")).toHaveLength(1);
    act(() => seedStore({ tasks: [{ ...lead, state: "cancelled" }] }));
    expect(ui.container.querySelector("[data-board-repair]")).toBeNull();
    expectSummary(ui.container, 0, 0, 1, 2);
  } finally { ui.unmount(); }
});

it("수정 계획 적용 요청을 바로 열고 원본의 새 실패를 이전 계획에 묶지 않는다", () => {
  const mission = fakeMission({ phase: "planning" });
  const source = fakeTask(mission.id, "failed");
  const first = fakeRun(mission.id, source, "failed");
  const lead = fakeTask(mission.id, "succeeded", { kind: "plan", role: "lead", repair_cycle: 1,
    failure_repair_run_ids: [first.id] });
  const run = fakeRun(mission.id, lead, "succeeded");
  const apply = fakeDecision(mission.id, { kind: "plan", blocking: true, requesting_run_id: run.id,
    affected_task_ids: [lead.id] });
  seedStore({ missions: [mission], tasks: [source, lead], runs: [first, run], decisions: [apply] });
  const openDecision = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[apply]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={openDecision} />);
  try {
    const header = ui.container.querySelector(".mission-flow-header")!;
    expect(header.textContent).toContain(t("missions.requiredRepair.applyPending"));
    expect(header.querySelector("button")?.textContent).toContain(t("missions.requiredRepair.review"));
    setValue(ui.container.querySelector<HTMLSelectElement>(".orchestration-summary select")!, "missions.board.hideCompleted");
    expect(ui.container.querySelector('[data-board-task="' + lead.id + '"]')?.textContent)
      .toContain(t("missions.requiredRepair.applyPending"));
    expectSummary(ui.container, 1, 0, 0, 0);
    click(header.querySelector("button"));
    expect(openDecision).toHaveBeenCalledWith(apply.id);
    const retried = { ...source, attempt_count: 2 };
    const second = fakeRun(mission.id, retried, "failed");
    retried.active_run_id = null;
    act(() => seedStore({ tasks: [retried], runs: [second] }));
    expect(ui.container.querySelector("[data-board-repair]")).toBeNull();
    expect(header.textContent).not.toContain(t("missions.requiredRepair.applyPending"));
    expectSummary(ui.container, 0, 0, 1, 1);
  } finally { ui.unmount(); }
});

it("병렬 구현 중 질문과 실패를 구분하고 단계에서 실패한 시도의 복구를 바로 연다", () => {
  const mission = fakeMission();
  const working = fakeTask(mission.id, "running", { ordinal: 0 });
  const failed = fakeTask(mission.id, "failed", { ordinal: 1, attempt_count: 2 });
  const asking = fakeTask(mission.id, "running", { ordinal: 2 });
  const run = fakeRun(mission.id, working, "running");
  const previous = fakeRun(mission.id, failed, "failed", { attempt: 1 });
  const failure = fakeRun(mission.id, failed, "failed");
  // The question can reach the board before the provider changes its run state.
  const waiting = fakeRun(mission.id, asking, "running");
  const question = fakeDecision(mission.id, { requesting_run_id: waiting.id, affected_task_ids: [asking.id] });
  const recovery = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: failure.id,
    affected_task_ids: [failed.id], options: [{ id: "stop_failed_mission", label: "Stop" }] });
  const stale = { ...recovery, id: "previous-recovery", requesting_run_id: previous.id };
  const general = { ...recovery, id: "task-recovery", requesting_run_id: null };
  const decisions = [question, stale, general, recovery];
  seedStore({ missions: [mission], tasks: [working, failed, asking], runs: [run, previous, failure, waiting], decisions });
  const openDecision = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={decisions} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={openDecision} />);
  try {
    const stage = ui.container.querySelector(".mission-flow [data-phase=implementing] button")!;
    expect(stage.textContent).toContain(t("missions.flow.runningTasks", { count: 1 }));
    expect(stage.textContent).toContain(t("missions.flow.waitingTasks", { count: 1 }));
    expect(stage.textContent).toContain(t("missions.flow.failedTasks", { count: 1 }));
    click(stage);
    const rows = ui.container.querySelector(".mission-flow-tasks")!;
    expect([...rows.querySelectorAll<HTMLButtonElement>("[data-flow-locate]")].map(b => b.dataset.flowLocate))
      .toEqual([asking.id, failed.id, working.id]);
    click(rows.querySelector("[data-flow-recovery]"));
    expect(openDecision).toHaveBeenCalledWith(recovery.id);
    act(() => seedStore({ tasks: [{ ...failed, state: "ready", active_run_id: null }] }));
    expect(rows.querySelector("[data-flow-recovery]")).toBeNull();
    expect(stage.textContent).not.toContain(t("missions.flow.failedTasks", { count: 1 }));
  } finally { ui.unmount(); }
});

it("필터 밖의 병렬 실패는 여러 단계가 막힌 원인부터 보여 주고 중복된 후속 작업은 한 번만 센다", () => {
  const mission = fakeMission();
  const first = fakeTask(mission.id, "failed", { title: "문서", ordinal: 0 });
  const root = fakeTask(mission.id, "failed", { title: "인증", ordinal: 4 });
  const left = fakeTask(mission.id, "blocked", { ordinal: 1, blocked_code: "dependency_failed", depends_on: [root.id] });
  const right = fakeTask(mission.id, "blocked", { ordinal: 2, blocked_code: "dependency_failed", depends_on: [root.id] });
  const shared = fakeTask(mission.id, "blocked", {
    ordinal: 3, blocked_code: "dependency_failed", depends_on: [left.id, right.id],
  });
  const decisions = [first, root].map(task => fakeDecision(mission.id, {
    kind: "recovery", affected_task_ids: [task.id], options: [{ id: "stop_failed_mission", label: "Stop" }],
  }));
  const openDecision = vi.fn();
  seedStore({ missions: [mission], tasks: [first, left, right, shared, root], decisions });
  useMissionUiStore.getState().patchUi(mission.id, { boardQuery: "hidden", boardStage: "implementing" });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={decisions} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={openDecision} />);
  try {
    const header = ui.container.querySelector(".mission-flow-header")!;
    const items = ui.container.querySelectorAll("[data-attention-task]");
    const count = t("missions.office.impact", { count: 3 });
    expect(items).toHaveLength(2);
    expect(items[0].getAttribute("data-attention-task")).toBe(root.id);
    expect(items[0].textContent).toContain(count);
    expect(header.textContent).toContain("#5 인증");
    expect(header.textContent).toContain(count);
    expect(ui.container.querySelector(".mission-flow-task [data-flow-locate]")?.getAttribute("data-flow-locate")).toBe(root.id);
    const seat = ui.container.querySelector(".crew-seat [data-crew-task]")!;
    expect(seat.getAttribute("data-crew-task")).toBe(root.id);
    expect(seat.textContent).toContain("#5");
    expect(ui.container.querySelector(`[data-crew-explore="${root.id}"]`)?.textContent)
      .toContain(t("missions.board.attention") + " 1");
    click(header.querySelector("[data-flow-recovery]"));
    expect(openDecision).toHaveBeenCalledWith(decisions[1].id);
    act(() => seedStore({ tasks: [{ ...shared, state: "succeeded", blocked_code: null }] }));
    expect(header.textContent).toContain(t("missions.office.impact", { count: 2 }));
  } finally { ui.unmount(); }
});

it("병렬 실패에서 진행을 막는 작업의 번호와 원인을 표시하고 복구 대상이 바뀌면 초점을 옮긴다", () => {
  const mission = fakeMission();
  const first = fakeTask(mission.id, "failed", { title: "API", ordinal: 0 });
  const second = fakeTask(mission.id, "failed", { title: "API", ordinal: 1, attempt_count: 2 });
  const auth = fakeRun(mission.id, first, "failed", { failure_code: "AUTH_REQUIRED" });
  const offline = fakeRun(mission.id, second, "failed", { failure_code: "PROVIDER_UNAVAILABLE" });
  first.active_run_id = second.active_run_id = null;
  const recovery = fakeDecision(mission.id, { kind: "recovery", blocking: true, requesting_run_id: offline.id,
    affected_task_ids: [second.id], options: [{ id: "stop_failed_mission", label: "Stop" }] });
  seedStore({ missions: [mission], tasks: [first, second], runs: [auth, offline], decisions: [recovery] });
  const openDecision = vi.fn();
  const board = (decisions: typeof recovery[]) => <OrchestrationBoard mission={mission} decisions={decisions}
    disconnected={false} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={openDecision} />;
  const ui = renderUi(board([recovery]));
  try {
    const header = ui.container.querySelector(".mission-flow-header")!;
    const action = header.querySelector<HTMLButtonElement>("[data-flow-recovery]")!;
    expect(header.textContent).toContain("#2 API");
    expect(header.textContent).toContain(t("missions.error.code.providerUnavailable"));
    expect(action.getAttribute("aria-label")).toContain("#2 · API");
    const rows = [...ui.container.querySelectorAll("[data-attention-task]")];
    expect(rows.map(row => row.getAttribute("data-attention-task"))).toEqual([second.id, first.id]);
    expect(rows[0].textContent).toContain(t("missions.team.attempt", { n: 2 }));
    expect(rows[0].textContent).toContain(t("missions.blocked.providerUnavailable"));
    expect(rows[1].textContent).toContain(t("missions.blocked.authRequired"));
    click(action);
    expect(openDecision).toHaveBeenCalledWith(recovery.id);
    action.focus();
    ui.rerender(board([]));
    expect(action.isConnected).toBe(false);
    expect(header.querySelector("[data-flow-recovery]")?.getAttribute("data-flow-recovery")).toBe(first.id);
    expect(document.activeElement).toBe(ui.container.querySelector('.mission-flow [aria-current="step"]'));
  } finally { ui.unmount(); }
});

it("접힌 목록 밖에서도 현재 Codex 시도의 강도 거절 사유만 보여 준다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ phase: "planning" });
  const task = fakeTask(mission.id, "failed", { kind: "plan", role: "lead" });
  const run = fakeRun(mission.id, task, "failed", {
    failure_code: "PROVIDER_UNAVAILABLE", binding_snapshot: { ...newBinding("codex"), effort: "xhigh" },
    result_ref: await uploadMockText(client, "Codex turn/start rejected [effort]"),
  });
  const unknown = await uploadMockText(client, "private CLI output");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    await flushAsync(12);
    const header = ui.container.querySelector(".mission-flow-header")!;
    expect(header.textContent).toContain(t("missions.codexSession.effort"));
    expect(header.textContent).toContain("Effort xhigh");
    const retry = { ...task, attempt_count: 2 };
    const newer = fakeRun(mission.id, retry, "failed", { attempt: 2, failure_code: "PROVIDER_UNAVAILABLE",
      binding_snapshot: newBinding("codex"), result_ref: unknown });
    act(() => seedStore({ tasks: [retry], runs: [newer] }));
    await flushAsync(12);
    expect(header.textContent).not.toContain(t("missions.codexSession.effort"));
    expect(header.textContent).not.toContain("private CLI output");
    expect(header.textContent).toContain(t("missions.error.code.providerUnavailable"));
  } finally { ui.unmount(); client.dispose(); }
});

it("계획 실패는 해당 실행의 원인과 복구 버튼을 표시하고 비어 있는 열은 숨긴다", () => {
  const mission = fakeMission({ phase: "planning" });
  const task = fakeTask(mission.id, "failed", { kind: "plan", role: "lead", attempt_count: 2 });
  const previous = fakeRun(mission.id, task, "failed", { attempt: 1, observed_model: "previous-model" });
  const run = fakeRun(mission.id, task, "failed", {
    requested_model: "retry-model", observed_model: null,
    failure_code: "PROVIDER_UNAVAILABLE", binding_snapshot: { ...newBinding("codex"), effort: "high" },
  });
  task.active_run_id = null;
  const decision = fakeDecision(mission.id, { kind: "recovery", blocking: false, requesting_run_id: run.id,
    affected_task_ids: [task.id], options: [{ id: "stop_failed_mission", label: "Stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run, previous], decisions: [decision] });
  const openDecision = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[decision]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={openDecision} />);
  try {
    const flow = ui.container.querySelector(".mission-flow")!;
    expect(flow.querySelector("[data-phase=planning]")?.textContent).toContain(t("missions.taskStatus.failed"));
    const header = flow.querySelector(".mission-flow-header")!;
    expect(header.textContent).toContain(t("missions.error.code.providerUnavailable"));
    expect(header.textContent).toContain(t("missions.team.attempt", { n: 2 }));
    expect(header.textContent).toContain(t("missions.office.requestedModel") + " · Codex · retry-model");
    expect(header.textContent).not.toContain("previous-model");
    act(() => seedStore({ runs: [{ ...run, observed_model: "actual-model" }] }));
    expect(header.textContent).toContain(t("missions.office.observedModel") + " · Codex · actual-model");
    expect(header.textContent).not.toContain("retry-model");
    expect(ui.container.querySelectorAll(".orchestration-lanes > section")).toHaveLength(1);
    expect(ui.container.querySelector("[data-board-task]")?.textContent).toContain("Effort high");
    click(flow.querySelector("[data-flow-recovery]"));
    expect(openDecision).toHaveBeenCalledWith(decision.id);
  } finally { ui.unmount(); }
});

it("보드에서 실패한 CLI 실행을 관리하면 설정 안내가 보이고 다음 시도에는 사라진다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const run = fakeRun(mission.id, task, "failed", {
    failure_code: "PROVIDER_UNAVAILABLE", binding_snapshot: { ...newBinding("claude"), program: "/tools/claude" },
  });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = () => ui.container.querySelector<HTMLElement>(`[data-board-task="${task.id}"]`)!;
    expect(card().textContent).toContain(t("missions.error.code.providerUnavailable"));
    click([...card().querySelectorAll("button")].find(b => b.textContent === t("missions.board.recoveryOptions"))!);
    expect(ui.container.querySelector<HTMLButtonElement>('[data-testid="task-retry"]')?.disabled).toBe(false);
    const notice = () => ui.container.querySelector('[data-testid="cli-failure"]');
    expect(notice()?.textContent).toContain("Claude Code");
    const next = { ...task, state: "running" as const, attempt_count: 2 };
    act(() => seedStore({ tasks: [next], runs: [fakeRun(mission.id, next, "running")] }));
    expect(notice()).toBeNull();
    expect(card().textContent).not.toContain(t("missions.error.code.providerUnavailable"));
    expect(card().textContent).not.toContain(t("missions.board.recoveryOptions"));
  } finally { ui.unmount(); }
});

it("실패 코드가 없고 연결이 끊겨도 카드에서 실행 기록을 열 수 있다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const run = fakeRun(mission.id, task, "failed", { failure_code: null });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const open = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected
    open={open} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = ui.container.querySelector('[data-board-task]')!;
    expect(card.textContent).toContain(t("missions.outcome.failedNoCode"));
    const buttons = [...card.querySelectorAll("button")];
    expect(buttons.find(b => b.textContent === t("missions.board.recoveryOptions"))?.disabled).toBe(true);
    click(buttons.find(b => b.textContent === t("missions.detail.tab.activity"))!);
    expect(open).toHaveBeenCalledWith(task.id, false);
  } finally { ui.unmount(); }
});

it("선행 작업의 실행 상태만 바뀌어도 후속 카드의 이동 버튼과 실행 관리에 같은 상태를 표시한다", () => {
  const mission = fakeMission();
  const parent = fakeTask(mission.id, "running", { title: "API" });
  const child = fakeTask(mission.id, "planned", { depends_on: [parent.id] });
  const run = fakeRun(mission.id, parent, "starting");
  seedStore({ missions: [mission], tasks: [parent, child], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = ui.container.querySelector(`[data-board-task="${parent.id}"]`)!;
    click(card.querySelector(".orchestration-controls button[aria-expanded]"));
    const panel = ui.container.querySelector(".orchestration-board > .orchestration-card")!;
    const dependency = ui.container.querySelector(`[data-board-task="${child.id}"] .orchestration-deps button`)!;
    const checkStatus = (label: string) => {
      expect(card.textContent).toContain(label);
      expect(panel.textContent).toContain(label);
      expect(dependency.textContent).toContain(`${parent.title} · ${label}`);
    };
    checkStatus(t("missions.taskStatus.starting"));
    act(() => seedStore({ runs: [{ ...run, state: "running" }] }));
    checkStatus(t("missions.taskStatus.running"));
    act(() => seedStore({ runs: [{ ...run, state: "stopping" }] }));
    checkStatus(t("missions.runState.stopping"));
    click(dependency);
    expect(document.activeElement).toBe(card.querySelector(".orchestration-title"));
  } finally { ui.unmount(); }
});

it.each(["completed", "failed"] as const)("새로고침 후 %s 미션의 서버 기록과 결과 파일을 보드에서 다시 연다", async state => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ state, phase: "done" });
  if (state === "completed") mission.accepted_at = mission.updated_at;
  const task = fakeTask(mission.id, state === "completed" ? "succeeded" : "failed");
  const previous = fakeRun(mission.id, task, "failed", { attempt: 1, result_ref: await uploadMockText(client, "old") });
  const result = await uploadMockText(client, `result-${state}`);
  const run = fakeRun(mission.id, task, state === "completed" ? "succeeded" : "failed", { attempt: 2, result_ref: result });
  task.attempt_count = 2;
  task.active_run_id = null;
  const path = `src/${state}.ts`;
  const candidate = fakeCandidate(mission.id, {
    manifest_ref: await uploadMockText(client, JSON.stringify({ entries: [{ path, change: "modified" }] })),
  });
  mission.candidate_id = candidate.id;
  const body = await uploadMockText(client, `log-${run.id}`);
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "history",
    expires_at: mission.created_at, next_cursor: null,
    entities: [{ kind: "mission", value: mission }, { kind: "task", value: task },
      { kind: "run", value: run }, { kind: "run", value: previous }, { kind: "candidate", value: candidate }],
  });
  const read = vi.spyOn(client, "artifactRead");
  const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({
    body_ref: body, next_offset: body.bytes, complete: true,
  });
  const control = vi.spyOn(client, "missionControl");
  const stop = startMissionSync(client);
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  const find = (id: string) => ui.container.querySelector(`[data-testid="${id}"]`);
  try {
    await flushAsync();
    click(find("toggle-board"));
    click(find("board-detailed"));
    const card = ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
    const toggle = [...card.querySelectorAll("button")].find(b => b.textContent === t("missions.board.runResult"))!;
    expect(toggle.getAttribute("aria-label")).toBe(`${t("missions.board.runResult")} · ${task.title}`);
    expect(read).not.toHaveBeenCalledWith(expect.objectContaining({ artifact_id: result.id }));
    if (state === "failed") read.mockRejectedValueOnce(new Error("offline"));
    click(toggle);
    await flushAsync();
    if (state === "failed") {
      expect(card.querySelector('[role="alert"]')?.textContent).toContain(t("missions.board.runResultError"));
      click(card.querySelector('[role="alert"] button'));
      await flushAsync();
    }
    expect(card.querySelector("pre")?.textContent).toBe(`result-${state}`);
    expect(read).not.toHaveBeenCalledWith(expect.objectContaining({ artifact_id: previous.result_ref!.id }));
    click(toggle);
    expect(card.querySelector("pre")).toBeNull();
    click([...card.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.tab.activity"))!);
    await flushAsync();
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, run_id: run.id }));
    expect(find("activity-log")?.textContent).toBe(`log-${run.id}`);
    click(find("toggle-result"));
    await act(async () => { await import("./ResultReview"); });
    await flushAsync();
    expect(find("result-status")?.textContent).toBe(t(state === "completed" ? "missions.result.statusAccepted" : "missions.missionState.failed"));
    expect(find("result-file")?.textContent).toContain(path);
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
  }
});

it.each(["prepared", "starting"] as const)("시작 중인 실행 카드(%s)는 활동이 3분 없을 때부터 상태 확인을 안내한다", state => {
  vi.useFakeTimers();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, state, {
    started_at: new Date(Date.now() - (state === "prepared" ? 150_000 : 300_000)).toISOString(),
    last_activity_at: state === "prepared" ? null : new Date(Date.now() - 150_000).toISOString(),
  });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = () => ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
    expect(card().textContent).toContain(t("missions.taskStatus.starting"));
    expect(card().querySelector('[data-testid="running-activity"]')).toBeNull();
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(card().textContent).toContain(t("missions.team.staleActivity", { minutes: 3 }));
    expect(card().textContent).toContain(t("missions.taskStatus.starting"));
    act(() => seedStore({ runs: [{ ...run, last_activity_at: new Date().toISOString() }] }));
    expect(card().querySelector('[data-testid="running-activity"]')).toBeNull();
  } finally {
    ui.unmount();
    vi.useRealTimers();
  }
});

it("실행 카드에서 경과 시간과 활동 지연을 구분하고 새 활동과 종료를 반영한다", () => {
  vi.useFakeTimers();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running", {
    started_at: new Date(Date.now() - 300_000).toISOString(),
    last_activity_at: new Date(Date.now() - 150_000).toISOString(),
  });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const activity = () => ui.container.querySelector(`[data-board-task="${task.id}"] [data-testid="running-activity"]`);
    const elapsed = t("missions.team.runningFor", { elapsed: t("missions.team.elapsedMinutes", { minutes: 5 }) });
    expect(activity()?.textContent).toBe(elapsed);
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(activity()?.textContent).toBe(t("missions.team.staleActivity", { minutes: 3 }));
    act(() => seedStore({ runs: [{ ...run, last_activity_at: new Date().toISOString() }] }));
    expect(activity()?.textContent).toBe(elapsed);
    act(() => seedStore({ runs: [{ ...run, state: "stopping" }] }));
    expect(activity()).toBeNull();
    act(() => seedStore({ tasks: [{ ...task, state: "succeeded" }], runs: [{ ...run, state: "succeeded" }] }));
    expect(activity()).toBeNull();
  } finally {
    ui.unmount();
    vi.useRealTimers();
  }
});

it.each([
  ["보드", false], ["상세", false], ["보드", true], ["상세", true],
] as const)("%s에서 전체 중단을 취소하면 요청하지 않고 확인할 때만 미션을 중단한다 (첫 요청 실패 %s)", async (view, failFirst) => {
  const mission = fakeMission({ state: "running", revision: "5" });
  const tasks = ["API", "UI"].map(title => fakeTask(mission.id, "running", { title }));
  const runs = tasks.map(task => fakeRun(mission.id, task, "running"));
  const client = installMockClient({ resourceIntervalMs: 0 });
  const stopMission = vi.spyOn(client, "missionControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  if (failFirst) stopMission.mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "offline"));
  const stopTask = vi.spyOn(client, "missionTaskControl");
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  seedStore({ missions: [mission], tasks, runs });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  const find = (id: string) => ui.container.querySelector(`[data-testid="${id}"]`);
  try {
    const card = ui.container.querySelector(`[data-board-task="${tasks[0].id}"]`)!;
    const action = t(view === "보드" ? "missions.board.manage" : "missions.board.openActivity");
    click([...card.querySelectorAll("button")].find(button => button.textContent === action)!);
    const pane = view === "보드" ? ui.container.querySelector(".orchestration-board") : find("run-detail");
    expect(pane?.querySelector('[data-testid="task-cancel"]')).toBeTruthy();
    click(find("mission-quick-stop"));
    const dialog = find("mission-cancel-confirm")!;
    expect(dialog.textContent).toContain(t("missions.control.cancelBody", { runs: 2 }));
    click([...dialog.querySelectorAll("button")].find(b => b.textContent === t("missions.common.cancel"))!);
    expect(find("mission-cancel-confirm")).toBeNull();
    expect(stopMission).not.toHaveBeenCalled();
    click(find("mission-quick-stop"));
    expect(stopMission).not.toHaveBeenCalled();
    click(find("mission-cancel-ok"));
    await flushAsync();
    expect(stopMission).toHaveBeenCalledTimes(1);
    expect(stopMission).toHaveBeenCalledWith(expect.objectContaining({
      mission_id: mission.id, expected_revision: "5", action: "cancel",
    }));
    if (failFirst) {
      const alert = find("mission-control-error")!.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain(t("missions.control.cancelFailed"));
      expect(alert.textContent).toContain(t("missions.error.code.storageUnavailable"));
      expect(pane?.isConnected).toBe(true);
      expect(find("mission-cancel-confirm")).toBeNull();
      click(alert.querySelector('[data-action="retry"]'));
      expect(find("mission-cancel-confirm")?.textContent).toContain(t("missions.control.cancelBody", { runs: 2 }));
      expect(stopMission).toHaveBeenCalledTimes(1);
      click(find("mission-cancel-ok"));
      await flushAsync();
      expect(stopMission).toHaveBeenCalledTimes(2);
      expect(stopMission).toHaveBeenLastCalledWith(expect.objectContaining({
        mission_id: mission.id, expected_revision: "5", action: "cancel",
      }));
      expect(find("mission-control-error")).toBeNull();
    }
    expect(stopTask).not.toHaveBeenCalled();
    expect(find("mission-cancel-confirm")).toBeNull();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("CLI 프로세스는 현재 실행을 제어하고 이전 시도는 같은 기록으로 이동한 뒤 해당 행으로 돌아온다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { attempt_count: 2 });
  const previous = fakeRun(mission.id, task, "failed", {
    attempt: 1, binding_snapshot: newBinding("codex"), exec_id: "previous",
  });
  const current = fakeRun(mission.id, task, "running", {
    binding_snapshot: { ...newBinding("gemini"), effort: "high" }, exec_id: "current", observed_model: "example-model",
  });
  const other = fakeMission();
  const foreignTask = fakeTask(other.id, "running");
  const foreign = fakeRun(other.id, foreignTask, "running", { binding_snapshot: newBinding("claude") });
  const exec = {
    id: "current", mission_id: mission.id, run_id: current.id, state: "spawned" as const,
    identity: { pid: 1234, start_token: "1", boot_id: "boot" }, group_kind: "observed_tree" as const,
    group_reference: "pgid 1234", group_identity: null, resource_policy: newBinding().resource_policy,
    launch_manifest_ref: current.context_ref, owner_daemon_id: "daemon", started_at: current.started_at,
    ended_at: null, exit_code: null,
  };
  seedStore({ missions: [mission, other], tasks: [task, foreignTask], runs: [previous, current, foreign],
    execs: [exec, { ...exec, id: "previous", run_id: previous.id, identity: null, state: "exited", exit_code: 1 }] });
  const open = vi.fn();
  const board = (disconnected: boolean, returning = false) => <OrchestrationBoard key={String(returning)}
    mission={mission} decisions={[]} disconnected={disconnected}
    returnTo={returning ? useMissionUiStore.getState().getUi(mission.id).boardOrigin : undefined}
    open={open} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />;
  const ui = renderUi(board(false));
  const row = (id: string) => ui.container.querySelector<HTMLElement>(`[data-process-run="${id}"]`)!;
  try {
    click(ui.container.querySelector(".mission-processes > button"));
    expect(row(foreign.id)).toBeNull();
    expect(row(previous.id).querySelectorAll("button")).toHaveLength(1);
    const previousLink = row(previous.id).querySelector("button")!;
    expect(previousLink.textContent).toBe(t("missions.detail.tab.activity"));
    click(previousLink);
    expect(open).not.toHaveBeenCalled();
    expect(useMissionUiStore.getState().getUi(mission.id)).toMatchObject({
      selectedTaskId: task.id, selectedRunId: previous.id, boardOrigin: { processRunId: previous.id },
    });
    expect(row(previous.id).textContent).toContain(t("missions.process.exitCode", { code: 1 }));
    expect(row(current.id).textContent).toContain("Gemini CLI");
    expect(row(current.id).textContent).toContain("example-model");
    expect(row(current.id).textContent).toContain("Effort high");
    expect(row(current.id).textContent).toContain("PID 1234");
    click([...row(current.id).querySelectorAll("button")].find(b => b.textContent === t("missions.detail.tab.activity"))!);
    expect(open).toHaveBeenCalledWith(task.id, false);
    ui.rerender(board(true));
    expect(row(current.id).querySelector("button")!.disabled).toBe(true);
    expect(row(current.id).textContent).not.toContain(t("missions.process.spawned"));
    ui.rerender(board(false));
    act(() => seedStore({ execs: [{ ...exec, run_id: previous.id }] }));
    expect(row(current.id).textContent).not.toContain("PID 1234");
    act(() => seedStore({ execs: [{ ...exec, state: "stopping" }] }));
    expect(row(current.id).textContent).toContain(t("missions.process.stopping"));
    act(() => seedStore({ execs: [{ ...exec, state: "exited", exit_code: 0 }] }));
    expect(row(current.id).textContent).toContain(t("missions.process.exitCode", { code: 0 }));
    ui.rerender(board(false, true));
    expect(document.activeElement).toBe(row(previous.id).querySelector("button"));
  } finally { ui.unmount(); }
});

it.each(["보드", "상세", "프로세스"])("%s에서 중단할 작업명을 표시하고 확인한 작업만 중단한다", async view => {
  const mission = fakeMission();
  const tasks = ["API", "UI"].map(title => fakeTask(mission.id, "running", { title, required: false }));
  const runs = tasks.map((task, index) => fakeRun(mission.id, task, "running", {
    binding_snapshot: newBinding(index === 0 ? "claude" : "opencode"),
  }));
  const client = installMockClient({ resourceIntervalMs: 0 });
  const stopMission = vi.spyOn(client, "missionControl");
  const stopTask = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  seedStore({ missions: [mission], tasks, runs });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const task = tasks[1];
    const card = ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
    if (view === "프로세스") click(ui.container.querySelector(".mission-processes > button"));
    const target = view === "프로세스" ? ui.container.querySelector(`[data-process-run="${runs[1].id}"]`)! : card;
    const action = t(view === "상세" ? "missions.board.openActivity" : "missions.board.manage");
    click([...target.querySelectorAll("button")].find(button => button.textContent === action)!);
    click(ui.container.querySelector('[data-testid="task-cancel"]'));
    const dialog = ui.container.querySelector('[data-testid="task-cancel-confirm"]')!;
    const title = dialog.querySelector("h4")!;
    expect(title?.textContent).toBe(`${t("missions.detail.actionCancel")} · ${task.title}`);
    expect(dialog.getAttribute("aria-labelledby")).toBe(title.id);
    expect(stopTask).not.toHaveBeenCalled();
    click(dialog.querySelector("button.danger"));
    await flushAsync();
    expect(stopTask).toHaveBeenCalledTimes(1);
    expect(stopTask).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, task_id: task.id, action: "cancel" }));
    expect(stopMission).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("새 실패가 도착하면 열어 둔 원문과 초점은 직전 실행에 남고 새 원문은 접혀 있다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { attempt_count: 1 });
  const first = fakeRun(mission.id, task, "failed", {
    failure_code: "INTERNAL", result_ref: await uploadMockText(client, "first diagnostic"),
  });
  task.active_run_id = null;
  const nextTask = { ...task, attempt_count: 2 };
  const result = await uploadMockText(client, "second diagnostic");
  const next = fakeRun(mission.id, nextTask, "failed", { failure_code: "INTERNAL", result_ref: result });
  nextTask.active_run_id = null;
  const read = vi.spyOn(client, "artifactRead");
  seedStore({ missions: [mission], tasks: [task], runs: [first] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
    click([...card.querySelectorAll("button")].find(b => b.textContent === t("missions.board.recoveryOptions"))!);
    const panel = ui.container.querySelector(".orchestration-board > .orchestration-card")!;
    const latest = () => [...panel.querySelectorAll("button")].find(b => b.textContent === t("missions.board.runResult"))!;
    click(latest());
    await flushAsync();
    const original = panel.querySelector<HTMLElement>(".orchestration-result")!;
    original.focus();
    act(() => seedStore({ tasks: [nextTask], runs: [next] }));
    expect(panel.querySelector(".board-previous-run .orchestration-result")).toBe(original);
    expect(document.activeElement).toBe(original);
    expect(original.textContent).toBe("first diagnostic");
    expect(original.getAttribute("aria-label")).toContain(t("missions.team.attempt", { n: 1 }));
    expect(latest().getAttribute("aria-expanded")).toBe("false");
    expect(read).not.toHaveBeenCalledWith(expect.objectContaining({ artifact_id: result.id }));
    click(latest());
    await flushAsync();
    expect([...panel.querySelectorAll(".orchestration-result")].map(el => el.textContent))
      .toEqual(["second diagnostic", "first diagnostic"]);
  } finally { ui.unmount(); client.dispose(); }
});

it("연속 내부 오류에서 재시도 없이 최신·직전 기록을 확인하고 보드로 돌아간다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { attempt_count: 3, blocked_code: "Internal" });
  const older = fakeRun(mission.id, task, "failed", { attempt: 1, failure_code: "INTERNAL" });
  const previous = fakeRun(mission.id, task, "failed", {
    attempt: 2, failure_code: "INTERNAL", requested_model: "requested-old", observed_model: "observed-old",
    result_ref: await uploadMockText(client, "old error"),
  });
  const result = await uploadMockText(client, "create detached Git worktree: permission denied");
  const latest = fakeRun(mission.id, task, "failed", {
    attempt: 3, failure_code: "INTERNAL", requested_model: "requested-new", result_ref: result,
  });
  task.active_run_id = null;
  const read = vi.spyOn(client, "artifactRead");
  const control = vi.spyOn(client, "missionTaskControl");
  const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  seedStore({ missions: [mission], tasks: [task], runs: [older, latest] });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const card = ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
    const message = t("missions.detail.repeatedInternal");
    const single = t("missions.detail.internalFailure");
    const header = ui.container.querySelector(".mission-flow-header")!;
    for (const node of [header, card]) {
      expect(node.textContent).toContain(single);
      expect(node.textContent).not.toContain(message);
      expect(node.textContent).not.toContain(t("missions.error.code.internal"));
    }
    expect([...card.querySelectorAll("button")].some(button => button.textContent === t("missions.detail.tab.activity"))).toBe(true);
    expect(card.textContent).not.toContain(t("missions.blocked.unknown"));
    act(() => seedStore({ runs: [previous] }));
    for (const node of [header, card]) {
      expect(node.textContent).toContain(message);
      expect(node.textContent).not.toContain(single);
      expect(node.textContent).not.toContain(t("missions.error.code.internal"));
    }
    click([...card.querySelectorAll("button")].find(b => b.textContent === t("missions.board.recoveryOptions"))!);
    const panel = ui.container.querySelector(".orchestration-board > .orchestration-card")!;
    expect(panel.textContent).toContain(message);
    expect(panel.textContent).not.toContain(t("missions.blocked.unknown"));
    const raw = [...panel.querySelectorAll("button")].find(b => b.textContent === t("missions.board.runResult"))!;
    expect(raw.getAttribute("aria-expanded")).toBe("false");
    expect(read).not.toHaveBeenCalledWith(expect.objectContaining({ artifact_id: result.id }));
    click(raw);
    await flushAsync();
    expect(panel.querySelector(".orchestration-result")?.textContent).toBe("create detached Git worktree: permission denied");
    expect(read).not.toHaveBeenCalledWith(expect.objectContaining({ artifact_id: previous.result_ref!.id }));
    expect(panel.textContent).toContain("requested-new");
    const prior = panel.querySelector(".board-previous-run")!;
    expect(prior.textContent).toContain(t("missions.office.observedModel"));
    expect(prior.textContent).toContain("observed-old");
    const priorButton = prior.querySelector("button")!;
    expect(priorButton.getAttribute("aria-label")).toContain(t("missions.team.attempt", { n: 2 }));
    click(priorButton);
    await flushAsync();
    expect(prior.querySelector(".orchestration-result")?.textContent).toBe("old error");
    expect(raw.getAttribute("aria-expanded")).toBe("true");
    act(() => seedStore({ runs: [{ ...previous, failure_code: "AUTH_REQUIRED" }] }));
    expect(panel.textContent).toContain(single);
    expect(panel.textContent).not.toContain(message);
    expect(panel.querySelector(".board-previous-run")).toBeNull();
    expect(panel.textContent).not.toContain("old error");
    act(() => seedStore({ runs: [previous] }));
    expect(panel.querySelector(".board-previous-run button")?.getAttribute("aria-expanded")).toBe("false");
    expect(control).not.toHaveBeenCalled();
    click([...panel.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.tab.activity"))!);
    await flushAsync(6);
    expect(ui.container.querySelector("[data-testid=run-failure]")?.textContent).toContain(message);
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ run_id: latest.id }));
    // 저장된 결과가 없어도 직전 시도의 로그를 읽고 원래 보드 경로로 돌아간다.
    act(() => seedStore({ runs: [{ ...previous, result_ref: null }] }));
    const priorLog = ui.container.querySelector("[data-testid=run-failure] button")!;
    expect(priorLog.textContent).toContain(t("missions.team.attempt", { n: 2 }));
    activity.mockClear();
    click(priorLog);
    await flushAsync(6);
    expect(ui.container.querySelector("[data-testid=attempt-record]")?.textContent).toContain("observed-old");
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ run_id: previous.id }));
    expect(activity).not.toHaveBeenCalledWith(expect.objectContaining({ run_id: latest.id }));
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.team.currentTask"))!);
    await flushAsync(6);
    expect(ui.container.querySelector("[data-testid=attempt-record]")).toBeNull();
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ run_id: latest.id }));
    act(() => seedStore({ runs: [{ ...previous, failure_code: "AUTH_REQUIRED" }] }));
    expect(ui.container.querySelector("[data-testid=run-failure] button")).toBeNull();
    click(ui.container.querySelector(".mission-board-back"));
    await flushAsync();
    expect(ui.container.querySelector(".orchestration-board")).not.toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("검색으로 카드가 숨겨져도 실행 관리에서 해당 작업의 최신 로그와 상세 제어를 연다", async () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { title: "API" });
  const other = fakeTask(mission.id, "running", { title: "UI" });
  const run = fakeRun(mission.id, task, "running");
  const client = installMockClient();
  const first = await uploadMockText(client, "Building\n");
  const latest = await uploadMockText(client, "Testing");
  const activity = vi.spyOn(client, "missionActivity")
    .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
    .mockResolvedValueOnce({ body_ref: latest, next_offset: String(Number(first.bytes) + Number(latest.bytes)), complete: true });
  seedStore({ missions: [mission], tasks: [other, task], runs: [fakeRun(mission.id, other, "running"), run] });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const card = `[data-board-task="${task.id}"]`;
    click(ui.container.querySelector(card + " .orchestration-controls button[aria-expanded]"));
    setValue(ui.container.querySelector<HTMLInputElement>('.orchestration-summary input[type="search"]')!, "missing");
    expect(ui.container.querySelector(card)).toBeNull();
    const panel = ui.container.querySelector(".orchestration-board > .orchestration-card")!;
    const logs = [...panel.querySelectorAll("button")].find(b => b.textContent === t("missions.board.openActivity"));
    expect(logs?.getAttribute("aria-label")).toBe(`${t("missions.board.openActivity")} · ${task.title}`);
    expect(activity).not.toHaveBeenCalled();
    click(logs!);
    await flushAsync(6);
    expect(activity).toHaveBeenNthCalledWith(2, expect.objectContaining({ run_id: run.id, after_offset: first.bytes }));
    const detail = ui.container.querySelector("[data-testid=run-detail]")!;
    expect(detail.querySelector("[data-testid=activity-log]")?.textContent).toBe("Building\nTesting");
    expect(detail.querySelector<HTMLButtonElement>("[data-testid=task-cancel]")?.disabled).toBe(false);
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it.each(["running", "succeeded", "cancelled", "superseded"] as const)("%s 카드에서 해당 실행의 기록과 상세 탭을 열고 돌아와도 검색과 상태 필터를 유지한다", async state => {
  const mission = fakeMission();
  const endedState = state === "running" ? "succeeded" : state;
  const done = fakeTask(mission.id, endedState, { title: "API build" });
  const neverStarted = fakeTask(mission.id, state === "superseded" ? "superseded" : "cancelled",
    { title: "UI build", active_run_id: null });
  const running = fakeTask(mission.id, "running", { title: "API test" });
  const liveRun = fakeRun(mission.id, running, "running");
  const completedRun = fakeRun(mission.id, done, endedState === "superseded" ? "failed" : endedState);
  done.active_run_id = null;
  const run = state === "running" ? liveRun : completedRun;
  const client = installMockClient();
  const body = await uploadMockText(client, "Checking files");
  const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({
    body_ref: body, next_offset: body.bytes, complete: true,
  });
  seedStore({ missions: [mission], tasks: [done, running, neverStarted], runs: [completedRun, liveRun] });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const search = () => ui.container.querySelector<HTMLInputElement>('.orchestration-summary input[type="search"]')!;
    const filter = () => ui.container.querySelector<HTMLSelectElement>(".orchestration-summary select")!;
    const unstartedCard = ui.container.querySelector(`[data-board-task="${neverStarted.id}"]`)!;
    expect(unstartedCard.textContent).not.toContain(t("missions.detail.tab.activity"));
    setValue(search(), "API");
    setValue(filter(), `missions.taskStatus.${state}`);
    const card = ui.container.querySelector(`[data-board-task="${run.task_id}"]`)!;
    const button = (key: string) => [...card.querySelectorAll("button")].find(el => el.textContent === t(key));
    expect(button("missions.board.runResult")).toBeUndefined();
    if (state === "succeeded" || state === "superseded") {
      expect(button("missions.board.openActivity")).toBeUndefined();
      expect(button("missions.board.manage")).toBeUndefined();
      expect(button("missions.board.recoveryOptions")).toBeUndefined();
      expect(button("missions.detail.instruct")).toBeUndefined();
    }
    const open = button(state === "running" ? "missions.board.openActivity" : "missions.detail.tab.activity");
    expect(open?.disabled).toBe(false);
    click(open!);
    await flushAsync(4);
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, run_id: run.id }));
    expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("Checking files");
    if (state === "succeeded") {
      for (const tab of ["changes", "verification"]) {
        click(ui.container.querySelector(`[data-testid=detail-tab-${tab}]`));
        expect(ui.container.querySelector(`#mission-detail-panel-${tab}`)?.hasAttribute("hidden")).toBe(false);
      }
    }
    expect(ui.container.querySelector(".mission-board-back")?.textContent).toContain(t("missions.flow.back"));
    click(ui.container.querySelector(state === "running" ? '[data-testid="toggle-board"]' : ".mission-board-back"));
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${run.task_id}"] .orchestration-title`));
    expect(search().value).toBe("API");
    expect(filter().value).toBe(`missions.taskStatus.${state}`);
    expect([...ui.container.querySelectorAll("[data-board-task]")].map(el => el.getAttribute("data-board-task")))
      .toEqual([run.task_id]);
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("관제에서 연 상세를 보는 중 확정 대기에 도착해도 화면을 유지하고 필터에서 빠진 카드를 다시 찾는다", () => {
  const client = installMockClient();
  const mission = fakeMission({ phase: "reviewing" });
  const task = fakeTask(mission.id, "running", { kind: "review", role: "reviewer" });
  seedStore({ missions: [mission], tasks: [task] });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  showMissionBoard(mission, { expandCurrentStage: true });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const filter = () => ui.container.querySelector<HTMLSelectElement>(".orchestration-summary select")!;
    setValue(filter(), "missions.board.hideCompleted");
    click(ui.container.querySelector(".orchestration-title"));
    act(() => seedStore({
      missions: [{ ...mission, phase: "awaiting_acceptance", revision: "6" }],
      tasks: [{ ...task, state: "succeeded" }],
    }));
    expect(ui.container.querySelector('[data-testid="result-pending-dot"]')).not.toBeNull();
    click(ui.container.querySelector(".mission-board-back"));
    expect(filter().value).toBe("all");
    expect(document.activeElement).toBe(ui.container.querySelector(".orchestration-title"));
    expect(ui.container.querySelector('[data-phase="awaiting_acceptance"] button')?.getAttribute("aria-expanded")).toBe("true");
    click(ui.container.querySelector(".orchestration-restore"));
    expect(filter().value).toBe("missions.board.hideCompleted");
    expect(ui.container.querySelector(".orchestration-title")).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector('.orchestration-summary input[type="search"]'));
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("카드별 이동·실행 관리 버튼 이름에 동작과 대상 작업을 함께 안내한다", () => {
  const mission = fakeMission();
  const tasks = ["API", "UI"].map(title => fakeTask(mission.id, "running", { title }));
  const runs = tasks.map(task => fakeRun(mission.id, task, "running"));
  seedStore({ missions: [mission], tasks, runs });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    for (const task of tasks) {
      const card = ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
      const buttons = [...card.querySelectorAll("button:not(.orchestration-title)")];
      expect(buttons.map(button => button.textContent)).toEqual(expect.arrayContaining([
        t("missions.board.manage"), t("missions.workspace.openTab"), t("missions.board.openActivity"),
      ]));
      for (const button of buttons) {
        expect(button.getAttribute("aria-label")).toBe(`${button.textContent} · ${task.title}`);
      }
    }
  } finally { ui.unmount(); }
});

it("관리 패널을 닫으면 해당 관리 버튼으로, 완료로 버튼이 사라지면 카드 제목으로 포커스를 돌린다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { title: "API" });
  seedStore({ missions: [mission], tasks: [task, fakeTask(mission.id, "ready")] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  const card = () => ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
  const close = () => ui.container.querySelector<HTMLButtonElement>(".orchestration-card .orchestration-summary button")!;
  try {
    const manage = card().querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    manage.focus();
    act(() => manage.click());
    expect(document.activeElement).toBe(ui.container.querySelector(".orchestration-summary h3"));
    expect(manage.getAttribute("aria-expanded")).toBe("true");
    close().focus();
    act(() => close().click());
    expect(document.activeElement).toBe(manage);
    expect(manage.getAttribute("aria-expanded")).toBe("false");

    act(() => manage.click());
    act(() => seedStore({ tasks: [{ ...task, state: "succeeded" }] }));
    expect(card().querySelector("button[aria-expanded]")).toBeNull();
    close().focus();
    act(() => close().click());
    expect(document.activeElement).toBe(card().querySelector(".orchestration-title"));
  } finally { ui.unmount(); }
});

it("현재 미션의 실행과 선행 관계를 표시하고 카드가 이동해도 같은 할 일을 관리한다", () => {
  const mission = fakeMission();
  const first = fakeTask(mission.id, "running", { title: "API" });
  const second = fakeTask(mission.id, "ready", { title: "UI" });
  const join = fakeTask(mission.id, "planned", { depends_on: [first.id, second.id] });
  const other = fakeTask("other", "running");
  const run = fakeRun(mission.id, first, "running", { observed_model: "observed", requested_model: "requested" });
  seedStore({ missions: [mission], tasks: [first, second, join, other], runs: [run] });
  const open = vi.fn();
  const openTab = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={open} openTab={openTab} openLead={vi.fn()} openDecision={vi.fn()} />);
  const card = (id: string) => ui.container.querySelector<HTMLElement>(`[data-board-task="${id}"]`)!;
  const action = (id: string, key: string) => [...card(id).querySelectorAll("button")].find(b => b.textContent === t(key))!;
  try {
    expect(card(other.id)).toBeNull();
    expect(card(first.id).textContent).toContain("observed");
    expect(card(first.id).textContent).not.toContain("requested");
    const parents = card(join.id).querySelectorAll(".orchestration-deps button");
    expect(parents).toHaveLength(2);
    click(parents[0]);
    expect(document.activeElement).toBe(card(first.id).querySelector(".orchestration-title"));
    click(action(first.id, "missions.detail.instruct"));
    expect(open).toHaveBeenCalledWith(first.id, true);
    click(action(second.id, "missions.workspace.openTab"));
    expect(openTab).toHaveBeenCalledWith(second);
    click(action(second.id, "missions.board.manage"));
    expect(ui.container.querySelector('[data-testid="task-reassign"]')).not.toBeNull();
    const heading = ui.container.querySelector(".orchestration-summary h3")!;
    expect(heading.textContent).toContain("UI");
    act(() => seedStore({ tasks: [{ ...second, state: "running" }] }));
    expect(card(second.id).closest("[data-lane]")?.getAttribute("data-lane")).toBe("running");
    expect(heading.isConnected).toBe(true);
    click(ui.container.querySelector('[data-testid="task-cancel"]'));
    const dialog = ui.container.querySelector('[role="alertdialog"]')!;
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toContain("UI");
  } finally {
    ui.unmount();
  }
});

it("진행 불가 카드에서 상세 사유를 열고 응답이 필요한 카드에서는 결정을 안내한다", async () => {
  const mission = fakeMission();
  const blocked = fakeTask(mission.id, "blocked", { blocked_code: "dependency_failed" });
  const waiting = fakeTask(mission.id, "awaiting_input");
  const decision = fakeDecision(mission.id, { affected_task_ids: [waiting.id] });
  seedStore({ missions: [mission], tasks: [waiting, blocked], decisions: [decision] });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    await flushAsync();
    const buttons = (id: string) => [...ui.container.querySelectorAll<HTMLButtonElement>(`[data-board-task="${id}"] button`)];
    const details = t("missions.board.blockedDetails");
    expect(buttons(waiting.id).some(b => b.textContent === t("missions.board.decide"))).toBe(true);
    expect(buttons(waiting.id).some(b => b.textContent === details)).toBe(false);
    const button = buttons(blocked.id).find(b => b.textContent === details)!;
    expect(button.getAttribute("aria-label")).toBe(`${details} · ${blocked.title}`);
    click(button);
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=run-detail] [data-testid=blocked-reason]")?.textContent)
      .toContain(t("missions.detail.blockedReason", { reason: t("missions.blocked.dependencyFailed") }));
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
  }
});

it("결정이 있는 카드는 확인 필요로 이동하며 연결이 끊기면 제어 없이 기록만 열 수 있다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const decision = fakeDecision(mission.id, { affected_task_ids: [task.id] });
  seedStore({ missions: [mission], tasks: [task], decisions: [decision] });
  const openDecision = vi.fn();
  const open = vi.fn();
  const board = (disconnected: boolean) => <OrchestrationBoard mission={mission} decisions={[decision]}
    disconnected={disconnected} open={open} openTab={vi.fn()} openLead={vi.fn()} openDecision={openDecision} />;
  const ui = renderUi(board(false));
  try {
    const decide = ui.container.querySelector<HTMLButtonElement>('[data-lane="attention"] button.primary')!;
    click(decide);
    expect(openDecision).toHaveBeenCalledWith(decision.id);
    ui.rerender(board(true));
    expect(decide.disabled).toBe(true);
    click(ui.container.querySelector(".orchestration-title"));
    expect(open).toHaveBeenCalledWith(task.id, false);
  } finally {
    ui.unmount();
  }
});

it.each([
  ["retry", false], ["retry", true], ["cancel", false], ["cancel", true],
] as const)("%s 실패 후 패널을 다시 열어도 재시도 결과 반영까지 중복 요청을 막는다 (선행 조회 %s)", async (action, priorSync) => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ revision: "5" });
  const task = fakeTask(mission.id, "failed");
  seedStore({ missions: [mission], tasks: [task] });
  useMissionStore.setState({ sync: { [mission.id]: {
    hasSnapshot: true, atSeq: "5", revision: "5", loading: false, error: null, dirty: false, hintSeq: null,
  } } });
  let refresh!: () => void;
  const refreshing = new Promise<void>(resolve => { refresh = resolve; });
  const snapshot = vi.spyOn(client, "missionSnapshot");
  const base = { mission_id: mission.id, next_cursor: null, expires_at: mission.created_at };
  let releasePrior!: () => void;
  const prior = new Promise<void>(resolve => { releasePrior = resolve; });
  if (priorSync) snapshot.mockImplementationOnce(async () => {
    await prior;
    return {
      ...base, revision: "5", at_seq: "5", snapshot_id: "prior",
      entities: [{ kind: "mission", value: mission }, { kind: "task", value: task }],
    };
  });
  snapshot.mockImplementationOnce(async () => {
    await refreshing;
    return {
      ...base, revision: "6", at_seq: "6", snapshot_id: "updated",
      entities: [
        { kind: "mission", value: { ...mission, revision: "6" } },
        { kind: "task", value: { ...task, state: action === "retry" ? "ready" : "cancelled" } },
      ],
    };
  });
  const stop = startMissionSync(client);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("BUSY", "busy"))
    .mockImplementation(async () => {
      await pending;
      return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
    });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  const manage = () => click(ui.container.querySelector(`[data-board-task="${task.id}"] button[aria-expanded]`));
  const button = () => ui.container.querySelector<HTMLButtonElement>(`[data-testid=task-${action}]`)!;
  const submit = () => {
    act(() => button().click());
    const confirm = ui.container.querySelector("[data-testid=task-cancel-confirm] button.danger");
    if (confirm) click(confirm);
  };
  const lane = () => ui.container.querySelector(`[data-board-task="${task.id}"]`)?.closest("[data-lane]")?.getAttribute("data-lane");
  try {
    manage();
    submit();
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=mission-error][role=alert]")).not.toBeNull();
    expect(lane()).toBe("attention");
    click(ui.container.querySelector("[data-testid=mission-error] [data-action=retry]"));
    expect(control).toHaveBeenCalledTimes(2);
    expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
      mission_id: mission.id, task_id: task.id, action, expected_revision: "5",
    }));
    expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
    expect(ui.container.querySelector(".mission-task-actions [role=status]")?.textContent).toBe(t(action === "retry" ? "missions.detail.retryPending" : "missions.detail.cancelPending"));
    click(ui.container.querySelector(".orchestration-card .orchestration-summary button"));
    manage();
    submit();
    expect(control).toHaveBeenCalledTimes(2);
    expect(button().disabled).toBe(true);
    if (priorSync) act(() => { void useMissionStore.getState().syncMission(mission.id); });
    finish();
    await flushAsync();
    expect(snapshot).toHaveBeenCalledTimes(1);
    if (priorSync) {
      releasePrior();
      await flushAsync();
      expect(snapshot).toHaveBeenCalledTimes(2);
    }
    submit();
    expect(control).toHaveBeenCalledTimes(2);
    expect(button().disabled).toBe(true);
    expect(lane()).toBe("attention");
    refresh();
    await flushAsync();
    expect(lane()).toBe(action === "retry" ? "waiting" : "finished");
    expectSummary(ui.container, action === "retry" ? 1 : 0, 0, 0, 0);
    expect(button()).toBeNull();
    expect(ui.container.querySelector(".mission-task-actions [role=status]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
  } finally {
    finish();
    releasePrior();
    refresh();
    stop();
    ui.unmount();
    client.dispose();
  }
});

it("300개 카드 중 한 작업의 상태 변경 시 다른 카드의 실행 표시를 다시 계산하지 않는다", () => {
  const mission = fakeMission();
  const target = fakeTask(mission.id, "ready", { ordinal: 0 });
  let reads = 0;
  const others = Array.from({ length: 299 }, (_, i) => ({
    ...fakeTask(mission.id, "ready", { ordinal: i + 1 }),
    get blocked_code() { reads++; return null; },
  }));
  seedStore({ missions: [mission], tasks: [target, ...others] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    expect(ui.container.querySelectorAll("[data-board-task]")).toHaveLength(300);
    expect(reads).toBeGreaterThanOrEqual(others.length);
    reads = 0;
    act(() => seedStore({ tasks: [{ ...target, state: "running" }] }));
    expect(ui.container.querySelector('[data-lane="running"] [data-board-task]')?.getAttribute("data-board-task")).toBe(target.id);
    expect(reads).toBe(0);
  } finally { ui.unmount(); }
});

it("팀 현황은 실제 실행 모델과 성공 수를 표시하고 필터 밖의 확인 필요 작업으로 이동한다", () => {
  const mission = fakeMission();
  const running = fakeTask(mission.id, "running", { role: "builder", title: "구현" });
  const blocked = fakeTask(mission.id, "blocked", { role: "reviewer", title: "검토 대기" });
  const done = fakeTask(mission.id, "succeeded", { role: "reviewer", title: "첫 검토" });
  const run = fakeRun(mission.id, running, "running", {
    binding_snapshot: newBinding("claude"), observed_model: "observed-model", requested_model: "requested-model",
  });
  const blocking = fakeDecision(mission.id, { blocking: true, affected_task_ids: [blocked.id] });
  const openDecision = vi.fn();
  seedStore({ missions: [mission], tasks: [running, done, blocked], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} disconnected={false}
    decisions={[fakeDecision(mission.id, { blocking: false }), blocking]} openDecision={openDecision}
    open={vi.fn()} openLead={vi.fn()} openTab={vi.fn()} />);
  try {
    const crew = ui.container.querySelector(".mission-crew")!;
    expect(crew.querySelector("progress")?.value).toBe(1);
    expect(crew.querySelector("progress")?.max).toBe(3);
    expect(crew.querySelector('[data-role="builder"]')?.textContent).toContain("Claude Code · observed-model");
    expect(crew.querySelector('[data-role="reviewer"]')?.textContent).toContain(blocked.title);
    click(crew.querySelector(".mission-crew-decision"));
    expect(openDecision).toHaveBeenCalledWith(blocking.id);
    setValue(ui.container.querySelector<HTMLInputElement>('input[type="search"]')!, "구현");
    const title = () => ui.container.querySelector(`[data-board-task="${blocked.id}"] .orchestration-title`);
    expect(title()).toBeNull();
    click(crew.querySelector('[data-role="reviewer"]'));
    expect(title()).toBe(document.activeElement);
    click(ui.container.querySelector(`[data-board-task="${blocked.id}"] .orchestration-restore`));
    expect(ui.container.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("구현");
    expect(title()).toBeNull();
    expect(document.activeElement).toBe(crew.querySelector(`[data-crew-task="${blocked.id}"]`));
  } finally { ui.unmount(); }
});

it("같은 이름의 병렬 작업을 오피스에서 찾아도 원래 대화와 초안의 수신자는 유지한다", async () => {
  const previous = useWorkbenchStore.getState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  const mission = fakeMission();
  const first = fakeTask(mission.id, "running", { title: "API", ordinal: 0 });
  const other = fakeTask(mission.id, "running", { title: "API", ordinal: 1 });
  const live = fakeRun(mission.id, first, "running");
  const parallel = fakeRun(mission.id, other, "running");
  seedStore({ missions: [mission], tasks: [first, other], runs: [live, parallel] });
  useMissionUiStore.setState({ showFleetOutput: false });
  showMissionBoard(mission);
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openDecision={vi.fn()} openLead={vi.fn()} openTab={vi.fn()} />);
  try {
    click(ui.container.querySelector(".team-speaker"));
    await flushAsync();
    const field = () => ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
    setValue(field(), "원래 담당자에게");
    const recipient = useMissionUiStore.getState().getUi(mission.id).teamChat!;
    const next = recipient.target === first.id ? other : first;
    click(ui.container.querySelector(`[data-crew-explore="${recipient.target}"]`));
    click(ui.container.querySelector(`.crew-parallel [data-flow-task="${next.id}"]`));
    const office = ui.container.querySelector("[data-testid=board-open-office]");
    expect(office?.textContent).toContain("#" + (next.ordinal + 1));
    click(office);
    expect(initialOfficeSelection(mission.id)).toEqual({ kind: "seat", taskId: next.id });
    act(() => useWorkbenchStore.getState().closeModal());
    act(() => openWorkspaceOffice(mission.id));
    expect(initialOfficeSelection(mission.id)).toEqual({ kind: "seat", taskId: next.id });
    expect(useMissionUiStore.getState().getUi(mission.id).teamChat).toEqual(recipient);
    expect(field().value).toBe("원래 담당자에게");
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
});

it("상단 오피스는 직접 선택한 실행 기록만 열고 다른 미션이나 결과 화면에 적용하지 않는다", () => {
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const state = useMissionUiStore.getState();
  try {
    state.autoSelectTask(mission.id, task.id);
    openWorkspaceOffice(mission.id);
    expect(initialOfficeSelection(mission.id)).toBeNull();
    state.openTaskDetail(mission.id, task.id, "past");
    openWorkspaceOffice(mission.id);
    expect(initialOfficeSelection(mission.id)).toEqual({ kind: "seat", taskId: task.id, recordId: "past" });
    expect(initialOfficeSelection("other")).toBeNull();
    expect(fleetOfficeReturn(useWorkbenchStore.getState())).toBeUndefined();
    state.patchUi(mission.id, { selectedRunId: null, detailTab: "verification" });
    openWorkspaceOffice(mission.id);
    expect(initialOfficeSelection(mission.id)).toMatchObject({ kind: "seat", taskId: task.id, detailTab: "verification" });
    state.patchUi(mission.id, { detailTab: "exec" });
    openWorkspaceOffice(mission.id);
    expect(initialOfficeSelection(mission.id)).toEqual({ kind: "seat", taskId: task.id });
    state.chooseRightPane(mission.id, "result");
    openWorkspaceOffice(mission.id);
    expect(initialOfficeSelection(mission.id)).toBeNull();
  } finally { useWorkbenchStore.setState(previous); }
});

it("같은 역할의 병렬 작업과 의존 관계를 탐색하고 검색을 보존한 채 원래 역할로 돌아온다", () => {
  const mission = fakeMission();
  const lead = fakeTask(mission.id, "succeeded", { role: "lead", title: "설계" });
  const first = fakeTask(mission.id, "running", { title: "API", depends_on: [lead.id] });
  const other = fakeTask(mission.id, "running", { title: "UI", depends_on: [lead.id] });
  const review = fakeTask(mission.id, "planned", { role: "reviewer", title: "통합 리뷰", depends_on: [first.id, other.id] });
  const live = fakeRun(mission.id, first, "running", { observed_model: "builder-one" });
  const waiting = fakeRun(mission.id, other, "awaiting_input", { observed_model: "builder-two" });
  seedStore({ missions: [mission], tasks: [lead, first, other, review], runs: [live, waiting] });
  const open = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={open} openDecision={vi.fn()} openLead={vi.fn()} openTab={vi.fn()} />);
  try {
    const crew = ui.container.querySelector(".mission-crew")!;
    const search = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(search, "통합 리뷰");
    const explore = () => crew.querySelector('[data-flow-role="builder"]');
    expect(crew.querySelector('[data-role="builder"]')?.textContent).toContain("builder-two");
    expect(crew.querySelectorAll('.crew-station[data-role="builder"]')).toHaveLength(2);
    expect(crew.querySelector(`[data-crew-task="${first.id}"][data-live]`)?.textContent).toContain("builder-one");
    expect(crew.querySelector(`[data-crew-task="${other.id}"][data-state="attention"]`)?.textContent)
      .toContain(t("missions.taskStatus.awaitingInput"));
    click(explore());
    expect(crew.querySelector(".crew-flow-heading h3")).toBe(document.activeElement);
    expect(crew.querySelectorAll(".crew-parallel button")).toHaveLength(2);
    click(crew.querySelector(`.crew-parallel [data-flow-task="${first.id}"]`));
    expect(crew.querySelector(".crew-path .crew-station")?.textContent).toContain("builder-one");
    click(crew.querySelector(".crew-flow-actions button"));
    expect(open).toHaveBeenCalledWith(first.id, false, "builder");
    click(crew.querySelector(`.crew-relations [data-flow-task="${review.id}"]`));
    expect(crew.querySelector(".crew-path .crew-station")?.textContent).toContain(review.title);
    expect(crew.querySelectorAll(".crew-relations button")).toHaveLength(2);
    pressKey(crew.querySelector(".crew-flow-heading h3")!, "Escape");
    expect(crew.querySelector(".crew-flow")).toBeNull();
    expect(document.activeElement).toBe(explore());
    const firstFlow = () => crew.querySelector(`[data-crew-explore="${first.id}"]`);
    click(firstFlow());
    expect(crew.querySelector(".crew-path .crew-station")?.textContent).toContain("builder-one");
    pressKey(crew.querySelector(".crew-flow-heading h3")!, "Escape");
    expect(document.activeElement).toBe(firstFlow());
    act(() => seedStore({ tasks: [{ ...first, state: "succeeded", active_run_id: null }],
      runs: [{ ...live, state: "succeeded" }] }));
    expect(firstFlow()).toBeNull();
    expect(document.activeElement).toBe(crew.querySelector(`[data-crew-explore="${other.id}"]`));
    expect(search.value).toBe("통합 리뷰");
  } finally { ui.unmount(); }
});

it("좁은 화면에서 리뷰 상세를 닫으면 탐색 중인 작업 흐름과 처음 선택한 역할로 돌아간다", () => {
  const client = installMockClient();
  const mission = fakeMission();
  const build = fakeTask(mission.id, "succeeded", { title: "API" });
  const review = fakeTask(mission.id, "planned", { kind: "review", role: "reviewer", title: "리뷰", depends_on: [build.id] });
  seedStore({ missions: [mission], tasks: [build, review] });
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: async () => undefined });
  useMissionUiStore.getState().chooseRightPane(mission.id, "board");
  const width = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 480 });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const explore = () => ui.container.querySelector('[data-flow-role="builder"]');
    const search = () => ui.container.querySelector<HTMLInputElement>('.orchestration-summary input[type="search"]')!;
    setValue(search(), build.title);
    click(explore());
    click(ui.container.querySelector(`.crew-relations [data-flow-task="${review.id}"]`));
    click(ui.container.querySelector(".crew-flow-actions button"));
    const back = ui.container.querySelector(".mission-board-back")!;
    pressKey(back, "Escape", { isComposing: true });
    expect(back.isConnected).toBe(true);
    pressKey(back, "Escape");
    expect(search().value).toBe(build.title);
    expect(ui.container.querySelector(".crew-path .crew-station")?.textContent).toContain(review.title);
    expect(document.activeElement).toBe(ui.container.querySelector(".crew-flow-heading h3"));
    pressKey(document.activeElement!, "Escape");
    expect(document.activeElement).toBe(explore());
  } finally {
    ui.unmount();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    useMissionStore.setState({ syncMission });
    client.dispose();
  }
});

it("동명 리뷰의 승인과 질문을 각각 열고 지난 실행의 승인은 숨긴다", () => {
  const mission = fakeMission({ phase: "reviewing" });
  const first = fakeTask(mission.id, "running", { role: "reviewer", kind: "review", title: "API", ordinal: 0 });
  const second = fakeTask(mission.id, "running", { role: "reviewer", kind: "review", title: "API", ordinal: 1 });
  const run = fakeRun(mission.id, first, "running");
  const peer = fakeRun(mission.id, second, "running");
  const question = fakeDecision(mission.id, { affected_task_ids: [first.id], requesting_run_id: run.id });
  const approval = fakeDecision(mission.id, {
    kind: "approval", blocking: true, requesting_run_id: peer.id, affected_task_ids: [second.id],
  });
  const stale = { ...approval, id: "past", requesting_run_id: "prior-run" };
  const openDecision = vi.fn();
  const board = (decisions: typeof question[], disconnected = false) =>
    <OrchestrationBoard mission={mission} decisions={decisions} disconnected={disconnected}
      open={vi.fn()} openDecision={openDecision} openTab={vi.fn()} openLead={vi.fn()} />;
  seedStore({ missions: [mission], tasks: [first, second], runs: [run, peer] });
  const ui = renderUi(board([question, stale, approval]));
  const requests = () => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-attention-decision]")];
  try {
    const search = ui.container.querySelector<HTMLInputElement>('.orchestration-summary input[type="search"]')!;
    setValue(search, "hidden");
    expect(requests().map(row => row.dataset.attentionDecision)).toEqual([approval.id, question.id]);
    const header = ui.container.querySelector(".mission-flow-header")!;
    expect(header.textContent).toContain("#2 API");
    expect(header.querySelector("button")?.getAttribute("aria-label")).toContain("#2 · API");
    expect(requests()[0].textContent).toContain("#2 API");
    expect(requests()[0].textContent).toContain(t("missions.talk.reviewApproval"));
    expect(requests()[1].textContent).toContain("#1 API");
    expect(requests()[1].textContent).toContain(t("missions.talk.answer"));
    expect(ui.container.querySelector(`[data-crew-task="${first.id}"]`)?.textContent)
      .toContain(t("missions.banner.kind.product"));
    click(requests()[1]);
    click(requests()[0]);
    expect(openDecision.mock.calls).toEqual([[question.id], [approval.id]]);
    expect(search.value).toBe("hidden");
    ui.rerender(board([approval, question], true));
    expect(requests().every(button => button.disabled)).toBe(true);
    expect(header.textContent).not.toContain("#2 API");
    ui.rerender(board([question]));
    expect(header.textContent).toContain("#1 API");
    const answer = header.querySelector("button")!;
    answer.focus();
    ui.rerender(board([approval, question]));
    expect(answer.isConnected).toBe(false);
    expect(document.activeElement).toBe(ui.container.querySelector('.mission-flow [aria-current="step"]'));
    ui.rerender(board([question]));
    requests()[0].focus();
    ui.rerender(board([]));
    expect(ui.container.querySelector(".crew-attention")).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-crew-header strong"));
  } finally { ui.unmount(); }
});

it("같은 에이전트의 계획 결정과 실행 승인은 작업 흐름에서도 각각 열 수 있다", () => {
  const mission = fakeMission({ phase: "reviewing" });
  const review = fakeTask(mission.id, "running", { kind: "review", role: "reviewer" });
  const run = fakeRun(mission.id, review, "awaiting_input");
  const gate = fakeDecision(mission.id, { kind: "plan", affected_task_ids: [review.id], blocking: true });
  const approval = fakeDecision(mission.id, {
    kind: "approval", affected_task_ids: [review.id], requesting_run_id: run.id,
  });
  seedStore({ missions: [mission], tasks: [review], runs: [run] });
  const openDecision = vi.fn();
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[approval, gate]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={openDecision} />);
  try {
    const requests = ui.container.querySelectorAll(".crew-attention-list button");
    expect(requests).toHaveLength(2);
    expect(requests[0].textContent).toContain(t("missions.banner.kind.plan"));
    expect(requests[1].textContent).toContain(t("missions.banner.kind.approval"));
    click(ui.container.querySelector(`[data-crew-explore="${review.id}"]`));
    const actions = [...ui.container.querySelectorAll(".crew-flow-actions button")];
    click(actions.find(button => button.textContent === t("missions.talk.reviewApproval"))!);
    click(actions.find(button => button.textContent === t("missions.board.decide"))!);
    expect(openDecision.mock.calls).toEqual([[approval.id], [gate.id]]);
  } finally { ui.unmount(); }
});

it("선행 실패로 막힌 후속 작업은 영향 수에 포함하고 별도 요청만 따로 연다", () => {
  const mission = fakeMission();
  const failed = fakeTask(mission.id, "failed", { title: "API" });
  const blocked = fakeTask(mission.id, "blocked", {
    title: "API 리뷰", kind: "review", role: "reviewer", blocked_code: "dependency_failed", depends_on: [failed.id],
  });
  const recovery = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [failed.id],
    options: [{ id: "stop_failed_mission", label: "Stop" }] });
  const independent = fakeDecision(mission.id, { kind: "budget", affected_task_ids: [blocked.id] });
  const openDecision = vi.fn();
  const board = (decisions: typeof recovery[]) => <OrchestrationBoard mission={mission} decisions={decisions}
    disconnected={false} open={vi.fn()} openDecision={openDecision} openTab={vi.fn()} openLead={vi.fn()} />;
  seedStore({ missions: [mission], tasks: [failed, blocked] });
  const ui = renderUi(board([recovery]));
  const rows = () => ui.container.querySelectorAll(".crew-attention-list button");
  try {
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain(t("missions.office.impact", { count: 1 }));
    expect(rows()[0].textContent).toContain(t("missions.board.recoveryOptions"));
    click(rows()[0]);
    ui.rerender(board([independent, recovery]));
    expect(rows()).toHaveLength(2);
    expect(rows()[1].textContent).toContain(t("missions.banner.kind.budget"));
    click(rows()[1]);
    expect(openDecision.mock.calls).toEqual([[recovery.id], [independent.id]]);
  } finally { ui.unmount(); }
});

it("우선 확인에서 결정과 응답 요청을 먼저 열고 후속 작업이 많은 문제부터 복구한다", () => {
  const mission = fakeMission();
  const failed = fakeTask(mission.id, "failed", { title: "문서 빌드" });
  const blocked = fakeTask(mission.id, "blocked", { title: "API 연결" });
  const waiting = fakeTask(mission.id, "running", { title: "입력 대기" });
  const run = fakeRun(mission.id, waiting, "awaiting_input");
  const decision = fakeDecision(mission.id, { blocking: true, affected_task_ids: [] });
  const next = fakeTask(mission.id, "planned", { depends_on: [blocked.id] });
  const finished = fakeTask(mission.id, "succeeded", { depends_on: [blocked.id] });
  const openDecision = vi.fn(), open = vi.fn();
  seedStore({ missions: [mission], tasks: [failed, blocked, waiting, next, finished], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[decision]} disconnected={false}
    open={open} openDecision={openDecision} openTab={vi.fn()} openLead={vi.fn()} />);
  try {
    const strip = ui.container.querySelector(".crew-attention")!;
    const actions = () => [...strip.querySelectorAll<HTMLButtonElement>(".crew-attention-list button")];
    const toggle = () => strip.querySelector<HTMLButtonElement>(".crew-attention-nav button");
    expect(actions()).toHaveLength(3);
    expect(actions()[0].textContent).toContain(t("missions.office.whole"));
    expect(actions()[1].textContent).toContain(waiting.title);
    expect(actions()[2].textContent).toContain(blocked.title);
    expect(actions()[2].textContent).toContain(t("missions.office.impact", { count: 1 }));
    expect(toggle()?.textContent).toContain(t("missions.crew.more", { count: 1 }));
    click(toggle());
    expect(actions()[3].textContent).toContain(failed.title);
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    click(toggle());
    expect(actions()).toHaveLength(3);
    click(actions()[0]);
    expect(openDecision).toHaveBeenCalledWith(decision.id);
    click(actions()[1]);
    expect(ui.container.querySelector<HTMLSelectElement>(".team-talk select")?.value).toBe(waiting.id);
    expect(open).not.toHaveBeenCalled();
    click(actions()[2]);
    expect(ui.container.querySelector(".orchestration-summary h3")?.textContent).toContain(blocked.title);
    click(ui.container.querySelector(".orchestration-card .orchestration-summary button"));
    expect(document.activeElement).toBe(actions()[2]);
    act(() => seedStore({ tasks: [{ ...blocked, state: "succeeded" }] }));
    expect(document.activeElement).toBe(strip);
    expect(toggle()).toBeNull();
    expect(actions()[2].textContent).toContain(failed.title);
    expect(strip.textContent).toContain(t("missions.office.whole"));
    expect(ui.container.querySelector('[data-flow-role="builder"]')).not.toBeNull();
  } finally { ui.unmount(); }
});
