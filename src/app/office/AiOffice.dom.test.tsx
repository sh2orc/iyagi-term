import { act } from "react";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../controllerContext";
import type { SessionController } from "../../features/terminal/sessionController";
import { missionListReturn, openFleetOffice, openMissionFleet } from "../../features/missions/entryPoints";
import { MissionPage } from "../../features/missions/MissionPage";
import { InspectorExecutionCounts } from "../../features/missions/MissionFleet";
import { restoreMessageDraft, setMessageDraft } from "../../features/missions/messageSubmission";
import { applyConnection, useMissionConnectionStore } from "../../features/missions/missionConnection";
import { officeAssignment } from "../../features/missions/officeAssignment";
import { startMissionSync, useMissionStore } from "../../features/missions/store";
import { useMissionUiStore } from "../../features/missions/uiStore";
import { clearTerminalActivity, recordSessionOutput } from "../../features/terminal/activity";
import {
  click, compatibleBinding, fakeCandidate, fakeDecision, fakeMessage, fakeMission, fakeRef, fakeRun, fakeTask, fakeVerification,
  flushAsync, installMockClient,
  pressKey, renderUi, resetAllMissionState, seedStore, setValue, uploadMockText,
} from "../../features/missions/testSupport";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import AiOffice from "./AiOffice";
import * as deskModule from "./Desk";

it("마지막 터미널이 사라져도 초안을 읽을 수 있고 같은 자리에 들어온 새 AI와는 분리한다", () => {
  resetAllMissionState();
  const controller = {
    agentScreen: () => ({ seq: "1", text: "Ready" }), draftOutputSeq: () => "1",
    draftInputGuard: () => () => true, sendDraft: vi.fn(),
  } as unknown as SessionController;
  const office = (pid?: number) => <ControllerContext.Provider value={controller}>
    <AiOffice terminals={pid ? [{
      id: "seat", title: "API", cli: "Codex", group: "Project", phase: "live",
      cwd: null, activity: null, error: false, action: "Open", open: vi.fn(),
      pane: {
        leafId: "a", viewId: "a", title: "API", phase: "live", sessionId: "s", workloadId: null,
        agent: { agent: "codex", pid, detected_at_ms: 1 }, cwd: null, error: null, usage: null, flowBlocked: false,
      },
    }] : []} />
  </ControllerContext.Provider>;
  const ui = renderUi(office(1));
  try {
    const toggle = () => ui.container.querySelector(".office-chat-toggle");
    click(toggle());
    setValue(ui.container.querySelector("textarea")!, "Review API");
    click(toggle());
    expect(toggle()?.textContent).toContain(t("missions.talk.draft"));
    ui.rerender(office());
    const prior = ui.container.querySelector<HTMLDetailsElement>(".fleet-chat-previous")!;
    prior.open = true;
    expect(prior.querySelector("summary")?.textContent).toContain("API");
    expect(prior.querySelector("textarea")?.readOnly).toBe(true);
    expect(prior.querySelector("textarea")?.value).toBe("Review API");
    ui.rerender(office(2));
    expect(ui.container.querySelector(".fleet-chat-previous")).not.toBeNull();
    click(toggle());
    expect(ui.container.querySelector<HTMLTextAreaElement>(".fleet-talk-send textarea")?.value).toBe("");
    expect(controller.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("Three.js 투영 모델은 투명한 덧칠 없이 세 면과 두 음영만 그린다", () => {
  const ui = renderUi(deskModule.workstation);
  try {
    const boxes = ui.container.querySelectorAll("symbol g[fill]");
    expect(boxes.length).toBeGreaterThan(0);
    expect(ui.container.querySelectorAll('symbol polygon[opacity="0"]').length).toBe(0);
    for (const box of boxes) {
      const faces = box.querySelectorAll("polygon:not([opacity])");
      const shadows = box.querySelectorAll('polygon[fill="black"]');
      expect(box.children).toHaveLength(5);
      expect(faces).toHaveLength(3);
      expect(shadows).toHaveLength(2);
      for (const face of faces) {
        expect(face.getAttribute("points")?.split(" ")).toHaveLength(4);
        expect(face.getAttribute("points")).toMatch(/^(?:-?\d+\.\d,-?\d+\.\d ?){4}$/);
      }
      for (const [i, opacity] of ["0.35", "0.13"].entries()) {
        expect(shadows[i].getAttribute("opacity")).toBe(opacity);
        expect(shadows[i].getAttribute("points")).toBe(faces[i].getAttribute("points"));
      }
    }
  } finally {
    ui.unmount();
  }
});

it("AI 오피스에서 같은 저장소의 동명 미션을 구별해 선택하고 해당 미션의 작업만 연다", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const first = fakeMission({ title: "빌드", repository_path: "/repo" });
  const second = fakeMission({ title: "빌드", repository_path: "/repo" });
  const other = fakeMission({ title: "빌드", repository_path: "/other" });
  const task = fakeTask(second.id, "ready", { title: "패키지 검사" });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [first, second, other], next_cursor: null });
  const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: second.id, next_cursor: null, expires_at: second.created_at,
    revision: "5", at_seq: "5", snapshot_id: "office-selection",
    entities: [{ kind: "mission", value: second }, { kind: "task", value: task }],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice terminals={[]} />);
  try {
    await flushAsync(3);
    const select = ui.container.querySelector("select")!;
    const label = (id: string) => [...select.options].find(option => option.value === id)?.textContent;
    expect(label(first.id)).toContain(first.id);
    expect(label(second.id)).toContain(second.id);
    expect(label(other.id)).toBe("빌드 · /other");
    setValue(select, second.id);
    await flushAsync(3);
    expect(snapshot).toHaveBeenCalledOnce();
    expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ mission_id: second.id }));
    expect(ui.container.querySelector(".office-desk")?.textContent).toContain(task.title);
    expect(ui.container.querySelector('.office-desk use[href="#office-visor"]')).not.toBeNull();
    expect(ui.container.querySelectorAll('symbol[id="office-visor"]')).toHaveLength(1);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("refreshes on reconnect and only assigns the selected task after confirmation", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  const connection = useMissionConnectionStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ state: "paused" });
  const first = fakeTask(mission.id, "ready", { attempt_count: 0, ordinal: 1 });
  const second = fakeTask(mission.id, "ready", { attempt_count: 0, ordinal: 2 });
  const binding = { ...compatibleBinding(), model_id: "assigned-model" };
  mission.policy.allowed_binding_ids = [binding.id];
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: "5", at_seq: "5", snapshot_id: "office",
    entities: [{ kind: "mission", value: mission }, { kind: "task", value: first }, { kind: "task", value: second }],
  });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [second.id],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  try {
    await flushAsync(3);
    expect(ui.container.querySelectorAll(".office-desk")).toHaveLength(2);
    act(() => applyConnection("disconnected", 1));
    expect(ui.container.textContent).toContain(t("missions.fleet.disconnected"));
    expect(ui.container.querySelector("[data-testid=run-detail]")).toBeNull();
    act(() => applyConnection("connected", 2));
    await flushAsync(3);
    expect(ui.container.querySelector(".office-connection")?.textContent).toBe(t("missions.office.connected"));
    expect(snapshot).toHaveBeenCalledTimes(2);
    click(ui.container.querySelectorAll(".office-desk")[1]);
    click(ui.container.querySelector("[data-testid=task-reassign]"));
    await flushAsync(2);
    click(ui.container.querySelector(".mission-reassign-picker button[aria-pressed]"));
    click(ui.container.querySelector('.mission-reassign-picker button[aria-keyshortcuts="Escape"]'));
    expect(control).not.toHaveBeenCalled();
    click(ui.container.querySelector("[data-testid=task-reassign]"));
    await flushAsync(2);
    expect(ui.container.querySelector(".mission-reassign-picker button.primary")).toBeNull();
    const target = ui.container.querySelector(".mission-reassign-picker button[aria-pressed]")!;
    const drop = (id: string) => {
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: {
        getData: (type: string) => type === "application/x-iyagi-task" ? id : "",
      } });
      act(() => { target.dispatchEvent(event); });
    };
    drop(first.id);
    expect(target.getAttribute("aria-pressed")).toBe("false");
    drop(second.id);
    expect(target.getAttribute("aria-pressed")).toBe("true");
    expect(control).not.toHaveBeenCalled();
    const confirm = ui.container.querySelector<HTMLButtonElement>(".mission-reassign-picker button.primary")!;
    snapshot.mockResolvedValueOnce({
      mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
      revision: "6", at_seq: "6", snapshot_id: "office-assigned",
      entities: [
        { kind: "mission", value: { ...mission, revision: "6" } },
        { kind: "task", value: first },
        { kind: "task", value: { ...second, binding_id: binding.id } },
      ],
    });
    act(() => { confirm.click(); confirm.click(); });
    await flushAsync(4);
    expect(ui.container.querySelector(".mission-reassign-picker")).toBeNull();
    expect(ui.container.querySelector('[data-testid="detail-model"]')?.textContent).toBe(binding.model_id);
    expect(ui.container.querySelector('.office-desk[aria-pressed="true"]')?.textContent).toContain(binding.model_id);
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      task_id: second.id, binding_id: binding.id, action: "reassign", expected_revision: "5",
    }));
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
    useMissionConnectionStore.setState(connection);
  }
});

it("목록 조회 실패 후 빈 결과로 갱신하면 터미널과 구분해 AI 작업만 비어 있다고 안내한다", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const list = vi.spyOn(client, "missionList").mockRejectedValue(new Error("offline"));
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice terminals={[{
    id: "one", title: "API", cli: "Shell", group: "Group", phase: "live",
    cwd: null, activity: null, error: false, action: "Open", open: vi.fn(),
  }]} />);
  try {
    expect(ui.container.textContent).toContain(t("missions.fleet.loading"));
    await flushAsync(3);
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toBe(t("missions.fleet.staleList"));
    expect(ui.container.textContent).not.toContain(t("missions.office.noMissions"));
    list.mockResolvedValue({ items: [], next_cursor: null });
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
    await flushAsync(3);
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    expect(ui.container.querySelector(".office-desk")?.textContent).toContain("API");
    expect(ui.container.textContent).not.toContain(t("missions.list.empty"));
    expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.office.noMissions"));
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("keeps terminal navigation available while a failed mission snapshot is retried", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  const snapshot = vi.spyOn(client, "missionSnapshot").mockRejectedValueOnce(new Error("offline")).mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: "5", at_seq: "5", snapshot_id: "retry", entities: [{ kind: "mission", value: mission }],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice terminals={[]} />);
  try {
    await flushAsync(2);
    expect(snapshot).not.toHaveBeenCalled();
    const select = ui.container.querySelector("select")!;
    setValue(select, mission.id);
    await flushAsync(2);
    expect(ui.container.textContent).toContain(t("missions.fleet.error"));
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
    await flushAsync(2);
    expect(ui.container.textContent).toContain(t("missions.team.empty"));
    expect(snapshot).toHaveBeenCalledTimes(2);
    setValue(select, "");
    expect(ui.container.textContent).toContain(t("terminalOverview.empty"));
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("tracks success, unresolved decisions, dependencies and the active seat without reassigning", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const binding = { ...compatibleBinding(), model_id: "assigned-model" };
  const parent = fakeTask(mission.id, "succeeded", { ordinal: 1, title: "Design" });
  const active = fakeTask(mission.id, "running", { ordinal: 2, title: "Build", depends_on: [parent.id] });
  const child = fakeTask(mission.id, "planned", {
    ordinal: 3, title: "Check", depends_on: [active.id], binding_id: binding.id,
  });
  const cancelled = fakeTask(mission.id, "cancelled", { ordinal: 4, title: "Skipped" });
  const decision = fakeDecision(mission.id, { affected_task_ids: [child.id] });
  const run = fakeRun(mission.id, active, "running", {
    observed_model: "Current", requested_model: "Requested",
    binding_snapshot: { ...binding, estimated_run_cost_usd_micros: null },
    usage: { input_tokens: null, output_tokens: null, cost_usd_micros: null, cost_source: "unknown" },
  });
  const control = vi.spyOn(client, "missionTaskControl");
  const catalog = vi.spyOn(client, "bindingList")
    .mockRejectedValueOnce(new Error("catalog offline"))
    .mockResolvedValue({ bindings: [binding] });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: "5", at_seq: "5", snapshot_id: "floor",
    entities: [{ kind: "mission", value: mission }, { kind: "task", value: parent },
      { kind: "task", value: active }, { kind: "task", value: child }, { kind: "task", value: cancelled },
      { kind: "run", value: run }, { kind: "decision", value: decision }],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  const selected = () => ui.container.querySelector('.office-desk[aria-pressed="true"]');
  try {
    await flushAsync(3);
    expect(ui.container.querySelector("progress")).toMatchObject({ value: 1, max: 4 });
    expect(selected()?.textContent).toContain("Current");
    expect(ui.container.querySelector('[data-testid="detail-requested-model"]')?.textContent).toBe("Requested");
    expect(ui.container.querySelector(".office-brief > details summary")?.textContent)
      .toContain(t("missions.office.unpriced", { count: 1 }));
    expect(selected()?.getAttribute("data-typing")).toBe("true");
    expect(ui.container.querySelectorAll(".office-wires > path")).toHaveLength(2);
    click(ui.container.querySelector('.office-summary [data-tone="attention"]'));
    expect(selected()?.textContent).toContain("Check");
    expect(selected()?.textContent).toContain(t("missions.decision.title"));
    expect(ui.container.querySelector(".office-requests button")?.textContent).toContain("Check");
    expect(ui.container.querySelector(".office-attention button")?.textContent).toContain("Check");
    expect(ui.container.querySelector(".office-links strong")?.textContent).toBe(t("missions.office.waitingFor"));
    expect(ui.container.querySelectorAll(".office-wires > path[data-waiting]")).toHaveLength(1);
    expect(ui.container.querySelector('[data-testid="detail-model"]')?.textContent).toBe(t("missions.office.modelUnknown"));
    expect(ui.container.querySelector(".office-catalog-error")?.textContent).toContain(t("missions.office.catalogError"));
    click(ui.container.querySelector(".office-catalog-error button"));
    await flushAsync(3);
    expect(catalog).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelector(".office-catalog-error")).toBeNull();
    expect(selected()?.textContent).toContain("Check");
    expect(selected()?.textContent).toContain(binding.model_id);
    expect(ui.container.querySelector('[data-testid="detail-model"]')?.textContent).toBe(binding.model_id);
    const prerequisite = ui.container.querySelector<HTMLButtonElement>(".office-links button")!;
    prerequisite.focus();
    click(prerequisite);
    expect(selected()?.textContent).toContain("Build");
    expect(document.activeElement === selected()).toBe(true);
    click(ui.container.querySelector(".office-links button"));
    expect(selected()?.textContent).toContain("Design");
    const successor = ui.container.querySelector<HTMLButtonElement>(".office-links button")!;
    successor.focus();
    click(successor);
    expect(selected()?.textContent).toContain("Build");
    expect(document.activeElement === selected()).toBe(true);
    click(ui.container.querySelector(".office-links button"));
    expect(selected()?.textContent).toContain("Design");
    click(ui.container.querySelector(".office-camera button[aria-pressed]"));
    expect(selected()?.textContent).toContain("Build");
    click(ui.container.querySelector(`.office-camera [aria-label="${t("missions.office.in")}"]`));
    expect(ui.container.querySelector(".office-camera")?.textContent).toContain("120%");
    click(ui.container.querySelector('.office-summary [data-tone="attention"]'));
    expect(ui.container.querySelector(".office-open-board")?.textContent).toContain(t("missions.office.locateOnBoard"));
    click(ui.container.querySelector(".office-open-board"));
    expect(useMissionUiStore.getState().getUi(mission.id).boardOrigin?.taskId).toBe(child.id);
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("오피스에서 동시에 진행하는 단계와 현재 결과의 검증·리뷰를 구분하고 리뷰 열람 뒤 대화로 복귀한다", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission({ phase: "implementing" });
  const candidate = fakeCandidate(mission.id);
  mission.candidate_id = candidate.id;
  const worker = fakeTask(mission.id, "running", { title: "API pagination" });
  const planning = fakeTask(mission.id, "running", { kind: "plan", role: "lead", repair_cycle: 1 });
  const waiting = fakeTask(mission.id, "awaiting_input");
  const check = fakeTask(mission.id, "failed", { kind: "verify", role: null });
  check.contract.verification_ids = ["vcmd-1"];
  const run = fakeRun(mission.id, worker, "running");
  const planner = fakeRun(mission.id, planning, "running");
  const failure = fakeVerification(mission.id, candidate.id, { task_id: check.id, status: "failed" });
  const issue = { id: "current", mission_id: mission.id, candidate_id: candidate.id, reviewer_run_id: "reviewer",
    severity: "major", path: "api.ts", line: 8, evidence_ref: fakeRef(), requirement_id: null,
    resolution: "open", resolution_ref: null } as const;
  useMissionUiStore.setState({ showFleetOutput: false });
  useWorkbenchStore.setState({ missionProtocol: 1, modal: { kind: "ai-office", missionId: mission.id } });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: "5", snapshot_id: "office-stage",
    entities: [{ kind: "mission", value: mission }, { kind: "candidate", value: candidate },
      ...[worker, planning, waiting, check].map(value => ({ kind: "task" as const, value })),
      { kind: "run", value: run }, { kind: "run", value: planner },
      { kind: "verification", value: failure },
      { kind: "verification", value: fakeVerification(mission.id, "previous", { task_id: check.id }) },
      { kind: "finding", value: issue }, { kind: "finding", value: { ...issue, id: "past", candidate_id: "previous" } },
      { kind: "finding", value: { ...issue, id: "fixed", resolution: "fixed" } }],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  const stage = (name: string) => ui.container.querySelector(`.office-stages [data-phase="${name}"]`)!;
  const field = () => ui.container.querySelector<HTMLTextAreaElement>(".fleet-agent-chat textarea")!;
  try {
    await flushAsync();
    expect(ui.container.querySelectorAll(".office-stages button")).toHaveLength(6);
    expect(stage("implementing").getAttribute("aria-current")).toBe("step");
    expect(stage("planning").textContent).toContain(t("missions.flow.runningTasks", { count: 1 }));
    expect(stage("implementing").textContent).toContain(t("missions.flow.runningTasks", { count: 1 }));
    expect(stage("implementing").textContent).toContain(t("missions.flow.waitingTasks", { count: 1 }));
    expect(stage("validating").textContent).toContain(t("missions.flow.failedChecks", { count: 1 }));
    expect(stage("reviewing").textContent).toContain(t("missions.flow.open", { count: 1 }));
    expect(stage("reviewing").getAttribute("aria-label")).toContain(t("missions.flow.blockers", { count: 1 }));
    click([...ui.container.querySelectorAll(".office-desk")].find(node => node.textContent?.includes(worker.title))!);
    click(ui.container.querySelector(".office-seat-chat"));
    await flushAsync();
    setValue(field(), "검토 후 보낼 지시");
    click(stage("reviewing"));
    const saved = useMissionUiStore.getState().getUi(mission.id);
    expect(saved.boardStage).toBe("reviewing");
    expect(saved.boardOrigin).toBeUndefined();
    expect(saved.officeReturn?.chat).toEqual({ taskId: worker.id, runId: run.id });
    ui.rerender(<MissionPage missionId={mission.id} />);
    await flushAsync();
    expect(ui.container.querySelector(".mission-flow [data-phase=reviewing] button")?.getAttribute("aria-expanded")).toBe("true");
    expect(ui.container.querySelector(".team-talk textarea")).toBeNull();
    click(ui.container.querySelector(".mission-workspace-nav [data-testid=board-open-office]"));
    ui.rerender(<AiOffice initialMission={mission.id} terminals={[]} />);
    await flushAsync();
    expect(field().value).toBe("검토 후 보낼 지시");
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("3D 공간에서 입장한 작업은 좌석이 없어도 팀 관제로 이어지고 복귀할 방과 검색 조건을 유지한다", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission({ title: "Release", phase: "awaiting_acceptance" });
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: "5", snapshot_id: "office-board",
    entities: [{ kind: "mission", value: mission }],
  });
  const stop = startMissionSync(client);
  const scope = {
    query: "Release", filter: "attention", fleetPage: 0,
    fleetView: { view: "spaces", manage: false, moreFilters: false, pinnedOnly: false },
    dashboardPosition: { spaces: { side: -1, limit: 48, cursor: mission.id } },
  } as const;
  openFleetOffice(mission.id, scope);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  try {
    await flushAsync(3);
    expect(ui.container.querySelector(".office-tools")?.textContent).toContain(t("missions.fleet.backToSpaces"));
    expect(ui.container.querySelector(".office-brief > strong")?.textContent).toBe(t("missions.phase.awaitingAcceptance"));
    click(ui.container.querySelector(".office-open-board"));
    await flushAsync(2);
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(useMissionUiStore.getState().getUi(mission.id)).toMatchObject({
      rightPane: "board", observedPhase: mission.phase, boardStage: "current", sheetOpen: false,
    });
    ui.rerender(<div />);
    openMissionFleet();
    expect(missionListReturn(useWorkbenchStore.getState())).toMatchObject({ ...scope, inspectedId: mission.id });
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["대화", "로그", "교체된 대화", "끝난 로그", "읽던 메모", "메모 순환", "메모 왕복"])("관제에서 오피스에 입장할 때 실행을 대조한다 · %s", async mode => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  useMissionUiStore.setState({ showFleetOutput: false });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const tasks = ["Plan", "API", "UI"].map((title, ordinal) => fakeTask(mission.id, "running", { title, ordinal }));
  const runs = tasks.map(task => fakeRun(mission.id, task, "running"));
  const [, api, uiTask] = tasks;
  const [, sender, recipient] = runs;
  const note = fakeMessage(mission.id, "agent", { target_task_id: uiTask.id, run_id: recipient.id,
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${api.id} ${sender.id}] API ready`) });
  const nextNote = fakeMessage(mission.id, "agent", { target_task_id: uiTask.id, run_id: recipient.id,
    created_at: "2026-09-13T01:01:00.000Z",
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${tasks[0].id} ${runs[0].id}] Plan ready`) });
  await restoreMessageDraft(mission.id, uiTask.id);
  setMessageDraft(mission.id, uiTask.id, "UI 초안");
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: mission.revision, snapshot_id: "office-conversation",
    entities: [{ kind: "mission", value: mission }, ...tasks.map(value => ({ kind: "task" as const, value })),
      ...runs.map(value => ({ kind: "run" as const, value })), { kind: "message", value: nextNote }, { kind: "message", value: note }],
  });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  const send = vi.spyOn(client, "missionMessage");
  const read = vi.spyOn(client, "artifactRead");
  const stop = startMissionSync(client);
  const cursor = { id: note.id, latest: nextNote.id };
  const reading = { taskId: uiTask.id, runId: recipient.id, noteCursor: cursor };
  const reply = { taskId: api.id, runId: sender.id, returnNote: { taskId: uiTask.id, runId: recipient.id, cursor } };
  const stamp = { id: nextNote.id, created_at: nextNote.created_at };
  const notes = {
    initial: new Map([[recipient.id, stamp]]),
    bookmarks: new Map([[recipient.id, { cursor, lastSeen: stamp }]]),
  };
  const earlier = { id: note.id, created_at: note.created_at };
  const inspector = {
    missionId: mission.id, source: mode === "끝난 로그" ? "ended" : mode === "읽던 메모" ? runs[0].id : sender.id,
    chat: mode === "읽던 메모" ? reading
      : mode.endsWith("대화") ? { taskId: uiTask.id, runId: mode === "대화" ? recipient.id : "previous" } : undefined,
    notes: mode === "메모 왕복" ? {
      initial: new Map([[recipient.id, earlier]]),
      bookmarks: new Map([[recipient.id, { cursor: { id: note.id, latest: note.id }, lastSeen: earlier }]]),
    } : undefined,
  };
  const spaces = { side: -1, limit: 48, cursor: mission.id } as const;
  openFleetOffice(mission.id, { query: "", filter: "all", fleetPage: 0, dashboardPosition: { spaces, inspector } });
  const saved = () => missionListReturn(useWorkbenchStore.getState())?.dashboardPosition;
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  const selected = () => ui.container.querySelector('.office-desk[aria-pressed="true"]')?.textContent;
  const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]");
  try {
    await flushAsync();
    expect(selected()).toContain(mode === "로그" || mode === "메모 순환" || mode === "메모 왕복" ? "API" : mode === "끝난 로그" ? "Plan" : "UI");
    expect(read.mock.calls.some(([p]) => p.artifact_id === note.body_ref.id)).toBe(false);
    expect(read.mock.calls.some(([p]) => p.artifact_id === nextNote.body_ref.id)).toBe(false);
    if (mode === "메모 왕복") {
      expect(ui.container.querySelector(".office-note-count[data-fresh]")?.closest(".office-desk")?.textContent).toContain("UI");
      click(ui.container.querySelector(".office-note-seats"));
      expect(ui.container.querySelector(".fleet-peer-note")).toBeNull();
      click(ui.container.querySelector(".fleet-note-toggle input"));
      await flushAsync();
      expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("API ready");
      click(ui.container.querySelector(".fleet-peer-nav .link"));
      await flushAsync();
      expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("Plan ready");
      expect(ui.container.querySelector(".office-note-count[data-fresh]")).toBeNull();
      click(ui.container.querySelector(".fleet-peer-nav button"));
      pressKey(field()!, "Escape");
      click([...ui.container.querySelectorAll(".office-tools button")].find(b => b.textContent === t("missions.fleet.title"))!);
      const restored = saved()?.inspector;
      expect(restored).toEqual({ missionId: mission.id, source: sender.id, notes: {
        initial: inspector.notes?.initial, bookmarks: notes.bookmarks,
      } });
      expect(inspector.notes?.bookmarks.get(recipient.id)?.cursor.latest).toBe(note.id);
      ui.rerender(<InspectorExecutionCounts mission={mission} primaryClis="" showOutput={false}
        initialPosition={restored} refreshKey="return" />);
      await flushAsync();
      expect(ui.container.querySelector(".fleet-next-note")).toBeNull();
      click(ui.container.querySelector(".fleet-notes-action"));
      await flushAsync();
      expect(ui.container.querySelector(".fleet-peer-note")).toBeNull();
      click(ui.container.querySelector(".fleet-note-toggle input"));
      await flushAsync();
      expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("API ready");
      expect(ui.container.querySelector(".fleet-peer-nav .link")).toBeNull();
      expect(field()).toBeNull();
    } else if (mode === "메모 순환") {
      const jump = () => click(ui.container.querySelector(".office-note-seats"));
      const toggle = () => ui.container.querySelector<HTMLInputElement>(".fleet-note-toggle input");
      const from = () => ui.container.querySelector(".office-wires [data-note-from]")?.getAttribute("data-note-from");
      const fresh = () => ui.container.querySelectorAll(".office-note-count[data-fresh]");
      expect(ui.container.querySelectorAll(".office-note-count")).toHaveLength(1);
      expect(fresh()).toHaveLength(0);
      jump();
      await flushAsync();
      expect(selected()).toContain("UI");
      expect(document.activeElement).toBe(toggle());
      expect(read.mock.calls.some(([p]) => [note.body_ref.id, nextNote.body_ref.id].includes(p.artifact_id))).toBe(false);
      click(toggle());
      await flushAsync();
      expect(from()).toBe(tasks[0].id);
      click(ui.container.querySelector(".fleet-peer-nav button"));
      await flushAsync();
      expect(from()).toBe(api.id);
      expect(saved()?.inspector).toEqual({ ...inspector, notes, chat: reading });

      const extra = fakeMessage(mission.id, "agent", { run_id: sender.id, target_task_id: api.id,
        created_at: "2026-09-13T01:02:00.000Z",
        body_ref: await uploadMockText(client, `[TEAM_NOTE ${uiTask.id} ${recipient.id}] UI reply`) });
      act(() => seedStore({ messages: [extra, { ...nextNote, id: "new-ui", created_at: "2026-09-13T01:03:00.000Z" }] }));
      expect(fresh()).toHaveLength(2);
      expect(ui.container.querySelector(".office-note-seats")?.textContent).toContain(t("missions.office.noteSeats", { count: 2 }));
      expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("API ready");
      jump();
      await flushAsync();
      expect(selected()).toContain("API");
      expect(toggle()?.checked).toBe(false);
      expect(from()).toBeUndefined();
      expect(read.mock.calls.some(([p]) => p.artifact_id === extra.body_ref.id)).toBe(false);
      setValue(field()!, "API 초안");
      jump();
      await flushAsync();
      expect(selected()).toContain("UI");
      expect(toggle()?.checked).toBe(false);
      expect(saved()?.inspector).toEqual({ ...inspector, notes, chat: reading });
      click(toggle());
      await flushAsync();
      expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("API ready");
      expect(ui.container.querySelector(".fleet-peer-nav .link")?.textContent).toContain(t("missions.talk.newPeers", { count: 1 }));
      expect(from()).toBe(api.id);
      act(() => seedStore({ messages: [{ ...note, delivery: "rejected" }] }));
      expect(from()).toBeUndefined();
      expect(ui.container.querySelector(".office-note-sender")).toBeNull();
      act(() => seedStore({ messages: [note] }));
      click(ui.container.querySelector(".office-note-sender button"));
      await flushAsync();
      expect(selected()).toContain("API");
      expect(field()?.value).toBe("API 초안");
      expect(document.activeElement).toBe(field());
      expect(saved()?.inspector).toEqual({ ...inspector, notes, chat: reply });
      click(ui.container.querySelector(".fleet-note-return"));
      await flushAsync();
      expect(saved()?.inspector).toEqual({ ...inspector, notes, chat: reading });
      expect(field()?.value).toBe("UI 초안");
      click(toggle());
      await flushAsync();
      click(ui.container.querySelector(".fleet-peer-nav .link"));
      await flushAsync();
      expect(from()).toBe(tasks[0].id);
      expect(fresh()).toHaveLength(1);
      expect(fresh()[0].closest(".office-desk")?.textContent).toContain("API");
      click(ui.container.querySelector(".office-open-board"));
      expect(useMissionUiStore.getState().getUi(mission.id).boardOrigin).toEqual({
        taskId: uiTask.id, chatRunId: recipient.id,
        chatNote: { taskId: uiTask.id, runId: recipient.id, cursor: { id: "new-ui", latest: "new-ui" } },
      });
    } else if (mode === "읽던 메모") {
      expect(field()?.value).toBe("UI 초안");
      click(ui.container.querySelector(".fleet-note-toggle input"));
      await flushAsync();
      expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("API ready");
      expect(read.mock.calls.some(([p]) => p.artifact_id === nextNote.body_ref.id)).toBe(false);
      click(ui.container.querySelector(".fleet-peer-note button"));
      await flushAsync();
      expect(selected()).toContain("API");
      setValue(field()!, "API 초안");
      click([...ui.container.querySelectorAll(".office-tools button")].find(b => b.textContent === t("missions.fleet.title"))!);
      expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
      expect(saved()).toEqual({ spaces, inspector: { ...inspector, notes, chat: reply } });
    } else if (mode === "대화") {
      expect(field()?.value).toBe("UI 초안");
      expect(document.activeElement).not.toBe(field());
      click(ui.container.querySelector(".office-seat-chat"));
      expect(document.activeElement).toBe(field());
      click(ui.container.querySelector(".fleet-note-toggle input"));
      await flushAsync();
      expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("Plan ready");
      expect(read.mock.calls.some(([p]) => p.artifact_id === note.body_ref.id)).toBe(false);
      click(ui.container.querySelector(".fleet-peer-nav button"));
      await flushAsync();
      expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("API ready");
      expect(saved()?.inspector).toEqual({ ...inspector, notes, chat: reading });
      click(ui.container.querySelector(".fleet-peer-note button"));
      await flushAsync();
      expect(selected()).toContain("API");
      expect(field()?.value).toBe("");
      expect(document.activeElement).toBe(field());
      setValue(field()!, "API 초안");
      expect(saved()?.inspector).toEqual({ ...inspector, notes, chat: reply });
      click(ui.container.querySelector(".fleet-note-return"));
      await flushAsync();
      expect(selected()).toContain("UI");
      expect(saved()?.inspector).toEqual({ ...inspector, notes, chat: reading });
      expect(field()?.value).toBe("UI 초안");
      expect(ui.container.querySelector(".fleet-peer-note")).toBeNull();
      click(ui.container.querySelector(".fleet-note-toggle input"));
      await flushAsync();
      expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("API ready");
      click(ui.container.querySelector(".fleet-peer-note button"));
      await flushAsync();
      expect(field()?.value).toBe("API 초안");
      pressKey(field()!, "Escape");
      expect(field()).toBeNull();
      expect(saved()?.inspector).toEqual({ missionId: mission.id, source: inspector.source, notes });
      expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=instruct-toggle]"));
      click([...ui.container.querySelectorAll(".office-desk")].find(node => node.textContent?.includes("UI"))!);
      click(ui.container.querySelector(".office-seat-chat"));
      await flushAsync();
      expect(field()?.value).toBe("UI 초안");
      const question = fakeDecision(mission.id, { requesting_run_id: recipient.id, affected_task_ids: [uiTask.id] });
      act(() => seedStore({
        tasks: [{ ...uiTask, active_run_id: null, state: "awaiting_input" }],
        runs: [{ ...recipient, state: "succeeded" }], decisions: [question],
      }));
      expect(field()).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.fleet.returnedQuestion"));
      expect(ui.container.querySelector("[data-testid=detail-answer-question]")).not.toBeNull();
      const retry = { ...uiTask, attempt_count: uiTask.attempt_count + 1 };
      const nextRun = fakeRun(mission.id, retry, "running");
      act(() => seedStore({ tasks: [retry], runs: [nextRun], decisions: [{ ...question, state: "answered" }] }));
      expect(field()).toBeNull();
      expect(ui.container.querySelector(".office-note-seats")).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.fleet.previousChatEnded"));
      click(ui.container.querySelector(".office-seat-chat"));
      expect(field()?.value).toBe("UI 초안");
      expect(saved()?.inspector).toEqual({ ...inspector, notes, chat: { taskId: uiTask.id, runId: nextRun.id } });
      const continueChat = ui.container.querySelector(".office-open-board");
      expect(continueChat?.textContent).toContain(t("missions.office.continueOnBoard"));
      click(continueChat);
      expect(useMissionUiStore.getState().getUi(mission.id).boardOrigin)
        .toEqual({ taskId: uiTask.id, chatRunId: nextRun.id });
    } else {
      expect(field()).toBeNull();
      expect(saved()?.inspector).toEqual({ ...inspector, notes: { initial: notes.initial, bookmarks: new Map() } });
      if (mode === "로그") {
        act(() => seedStore({ messages: [{ ...nextNote, id: "later", created_at: "2026-09-13T01:02:00.000Z" }] }));
        expect(ui.container.querySelector(".office-note-count[data-fresh]")).not.toBeNull();
        click([...ui.container.querySelectorAll(".office-tools button")].find(b => b.textContent === t("missions.fleet.title"))!);
        expect(saved()?.inspector?.notes?.initial.get(recipient.id)).toEqual(stamp);
        expect(saved()?.inspector?.chat).toBeUndefined();
        expect(saved()?.inspector?.source).toBe(sender.id);
      }
      if (mode === "교체된 대화") expect(ui.container.textContent).toContain(t("missions.fleet.previousChatEnded"));
      if (mode === "끝난 로그") expect(ui.container.textContent).toContain(t("missions.office.sourceEnded"));
    }
    expect(send).not.toHaveBeenCalled();
    // 오피스 안에서는 한 번만 대조하고, 업무 지도로 나가면 그 탭이 한 번 더 읽는다.
    expect(snapshot).toHaveBeenCalledTimes(mode === "메모 왕복" ? 3 : mode === "대화" || mode === "메모 순환" ? 2 : 1);
    expect(saved()?.spaces).toEqual(spaces);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("지도에서 다른 좌석의 새 메모를 읽는 동안 대화·초안과 고정 로그를 유지하고 답장할 때만 발신자로 이동한다", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  useMissionUiStore.setState({ showFleetOutput: false });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const tasks = ["Plan", "API", "UI", "Review"].map((title, ordinal) => fakeTask(mission.id, "running", { title, ordinal }));
  const runs = tasks.map(task => fakeRun(mission.id, task, "running"));
  const [plan, api, web, review] = runs;
  const note = async (from: typeof api, to: typeof api, minute: number, text: string) =>
    fakeMessage(mission.id, "agent", { target_task_id: to.task_id, run_id: to.id,
      created_at: `2026-09-13T01:0${minute}:00.000Z`,
      body_ref: await uploadMockText(client, `[TEAM_NOTE ${from.task_id} ${from.id}] ${text}`) });
  const own = await note(plan, api, 1, "API task");
  const first = await note(api, web, 2, "API ready");
  const second = await note(review, plan, 3, "Review complete");
  const later = await note(api, web, 4, "Later");
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: mission.revision, snapshot_id: "office-preview",
    entities: [{ kind: "mission", value: mission }, ...tasks.map(value => ({ kind: "task" as const, value })),
      ...runs.map(value => ({ kind: "run" as const, value }))],
  });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  const stop = startMissionSync(client);
  const chat = { taskId: api.task_id, runId: api.id };
  openFleetOffice(mission.id, { query: "", filter: "all", fleetPage: 0,
    dashboardPosition: { inspector: { missionId: mission.id, source: plan.id, chat } } });
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  const saved = () => missionListReturn(useWorkbenchStore.getState())?.dashboardPosition?.inspector;
  const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
  const next = () => ui.container.querySelector<HTMLButtonElement>(".office-next-note");
  const panel = () => ui.container.querySelector<HTMLElement>(".office-map .fleet-note-preview")!;
  const wire = () => ui.container.querySelector(".office-wires [data-note-from]");
  const reveal = () => click(panel().querySelector(".fleet-note-toggle input"));
  const selected = () => ui.container.querySelector('.office-desk[aria-pressed="true"]')?.textContent;
  try {
    await flushAsync();
    const composer = field();
    setValue(composer, "API 초안");
    expect(next()).toBeNull();
    act(() => seedStore({ messages: [later, second, own, first] }));
    expect(next()?.textContent).toContain(t("missions.talk.otherNotes", { count: 3 }));
    expect(next()?.textContent).toContain("UI");
    click(next());
    await flushAsync();
    expect(document.activeElement).toBe(panel().querySelector(".fleet-note-toggle input"));
    expect(wire()).toBeNull();
    expect(read.mock.calls.some(([p]) => p.artifact_id === first.body_ref.id)).toBe(false);
    read.mockRejectedValueOnce(new Error("timeout"));
    reveal();
    await flushAsync();
    expect(next()?.textContent).toContain(t("missions.talk.otherNotes", { count: 3 }));
    expect(saved()?.notes?.bookmarks.has(web.id)).toBe(false);
    expect(wire()).toBeNull();
    click(panel().querySelector(".fleet-note-retry"));
    await flushAsync();
    expect(panel().querySelector("p")?.textContent).toBe("API ready");
    expect(wire()?.getAttribute("data-note-from")).toBe(api.task_id);
    expect(wire()?.getAttribute("data-note-to")).toBe(web.task_id);
    expect(next()?.textContent).toContain(t("missions.talk.otherNotes", { count: 2 }));
    expect(next()?.textContent).toContain("Plan");
    expect(saved()?.notes?.bookmarks.get(web.id)?.cursor.id).toBe(first.id);
    expect(saved()?.chat).toEqual(chat);
    expect(saved()?.source).toBe(plan.id);
    const retry = { ...tasks[2], attempt_count: 2 };
    const replacement = fakeRun(mission.id, retry, "running");
    act(() => seedStore({ tasks: [retry], runs: [replacement] }));
    expect(panel().textContent).toContain(t("missions.fleet.previewEnded"));
    expect(panel().querySelector(".fleet-peer-note button")).toBeNull();
    expect(wire()).toBeNull();
    expect(next()?.textContent).toContain(t("missions.talk.otherNotes", { count: 1 }));
    pressKey(panel(), "Escape");
    expect(document.activeElement).toBe(next());
    click(next());
    expect(panel().querySelector(".fleet-peer-note")).toBeNull();
    reveal();
    await flushAsync();
    expect(panel().querySelector("p")?.textContent).toBe("Review complete");
    expect(wire()?.getAttribute("data-note-from")).toBe(review.task_id);
    expect(wire()?.getAttribute("data-note-to")).toBe(plan.task_id);
    expect(next()).toBeNull();
    expect(selected()).toContain("API");
    expect(field()).toBe(composer);
    expect(field().value).toBe("API 초안");
    click(panel().querySelector(".fleet-peer-note button"));
    await flushAsync();
    expect(panel()).toBeNull();
    expect(selected()).toContain("Review");
    expect(saved()?.chat?.returnNote?.cursor.id).toBe(second.id);
    expect(saved()?.chat?.returnChat).toEqual(chat);
    expect(ui.container.querySelector(".fleet-chat-return")?.textContent).toContain(t("missions.talk.resumeDraft"));
    setValue(field(), "Review 초안");
    // 답장 대상이 먼저 퇴장해도 원래 대화가 살아 있으면 그 입력창으로 돌아간다.
    act(() => seedStore({ tasks: [{ ...tasks[3], active_run_id: null, state: "succeeded" }],
      runs: [{ ...review, state: "succeeded" }] }));
    expect(ui.container.querySelector(".fleet-note-return")).toBeNull();
    click(ui.container.querySelector(".fleet-chat-return"));
    await flushAsync();
    expect(selected()).toContain("API");
    expect(field().value).toBe("API 초안");
    expect(document.activeElement).toBe(field());
    expect(saved()?.chat).toEqual(chat);
    expect(ui.container.querySelector(".fleet-chat-return")).toBeNull();
    expect(saved()?.source).toBe(plan.id);
    expect(read.mock.calls.some(([p]) => [own.body_ref.id, later.body_ref.id].includes(p.artifact_id))).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(snapshot).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("전송 확인은 실행 상태와 별도로 좌석을 순환하고 선택한 지시만 읽는다", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const tasks = ["Plan", "API", "UI", "Review"].map((title, ordinal) =>
    fakeTask(mission.id, ordinal === 3 ? "planned" : "running", { title, ordinal }));
  const runs = tasks.slice(0, 3).map(task => fakeRun(mission.id, task, "running"));
  const [plan, api, uiTask, pending] = tasks;
  const rejected = fakeMessage(mission.id, "user", {
    target_task_id: api.id, run_id: runs[1].id, delivery: "rejected", body_ref: await uploadMockText(client, "API docs"),
  });
  const delivered = fakeMessage(mission.id, "user", {
    target_task_id: api.id, run_id: runs[1].id, created_at: "2026-09-13T03:00:00.000Z",
  });
  const uncertain = fakeMessage(mission.id, "user", {
    target_task_id: uiTask.id, run_id: runs[2].id, delivery: "unknown", body_ref: await uploadMockText(client, "UI docs"),
  });
  const queued = fakeMessage(mission.id, "user", { target_task_id: api.id, delivery: "queued" });
  const messages = [delivered, rejected, uncertain, queued,
    fakeMessage(mission.id, "user", { target_task_id: plan.id, run_id: "old", delivery: "rejected" }),
    fakeMessage(mission.id, "user", { target_task_id: plan.id, run_id: runs[0].id }),
    fakeMessage(mission.id, "user", { target_task_id: pending.id, delivery: "queued" }),
    fakeMessage(mission.id, "agent", { target_task_id: pending.id, delivery: "queued" }),
  ];
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: mission.revision, snapshot_id: "office-delivery",
    entities: [{ kind: "mission", value: mission }, ...tasks.map(value => ({ kind: "task" as const, value })),
      ...runs.map(value => ({ kind: "run" as const, value })), ...messages.map(value => ({ kind: "message" as const, value }))],
  });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  const send = vi.spyOn(client, "missionMessage");
  const read = vi.spyOn(client, "artifactRead");
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  const next = () => ui.container.querySelector<HTMLButtonElement>(".office-delivery-seats");
  const seat = () => ui.container.querySelector('.office-desk[aria-pressed="true"]')!;
  try {
    await flushAsync();
    expect(ui.container.querySelectorAll(".office-desk[data-typing]")).toHaveLength(3);
    expect(ui.container.querySelector(".office-attention")).toBeNull();
    expect(seat().querySelector("[data-instruction=delivered]")).not.toBeNull();
    expect(ui.container.querySelector("[data-instruction=queued]")?.textContent)
      .toBe(t("missions.talk.queuedInstructions", { count: 1 }));
    expect(next()?.textContent).toContain(t("missions.office.deliverySeats", { count: 2 }));
    click(next());
    expect(seat().textContent).toContain("API");
    expect(seat().querySelector("[data-instruction=review]")).not.toBeNull();
    expect(seat().getAttribute("aria-description")).toContain(t("missions.delivery.rejected"));
    const search = ui.container.querySelector<HTMLInputElement>(".office-finder input")!;
    setValue(search, t("missions.delivery.rejected"));
    expect(ui.container.querySelector(".office-finder output")?.textContent).toBe("1/1");
    setValue(search, "");
    expect(ui.container.querySelector(".office-inspector [data-delivery=delivered]")?.textContent)
      .toContain(t("missions.talk.queuedInstructions", { count: 1 }));
    click(next());
    expect(seat().textContent).toContain("UI");
    click(next());
    expect(seat().textContent).toContain("API");
    expect(read).not.toHaveBeenCalled();
    click(ui.container.querySelector("button.office-review"));
    await flushAsync();
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("API docs");
    expect(read.mock.calls.map(([params]) => params.artifact_id)).toEqual([rejected.body_ref.id]);
    pressKey(ui.container.querySelector(".fleet-agent-chat")!, "Escape");
    expect(ui.container.querySelector("[data-testid=task-composer-input]")).not.toBeNull();
    pressKey(ui.container.querySelector("[data-testid=task-composer-input]")!, "Escape");
    ui.container.querySelector<HTMLButtonElement>("button.office-review")!.focus();
    act(() => seedStore({ messages: [{ ...rejected, delivery: "delivered" }] }));
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=instruct-toggle]"));
    expect(next()?.textContent).toContain(t("missions.office.deliverySeats", { count: 1 }));
    expect(seat().querySelector("[data-instruction=queued]")).not.toBeNull();
    act(() => useMissionUiStore.setState({ showFleetOutput: false }));
    click(next());
    expect(ui.container.querySelector("button.office-review")).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.office.reviewHidden", { count: 1 }));
    next()!.focus();
    act(() => seedStore({ messages: [{ ...uncertain, delivery: "delivered" }] }));
    expect(next()).toBeNull();
    expect(document.activeElement).toBe(seat());
    expect(read).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["seat", "chat", "peer"])("returns to the original %s after reviewing a request while a peer keeps working", async mode => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission({ open_decision_count: 2 });
  const task = fakeTask(mission.id, "awaiting_input");
  const peer = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "awaiting_input");
  const peerRun = fakeRun(mission.id, peer, "running");
  const decision = fakeDecision(mission.id, { kind: "approval", requesting_run_id: run.id, affected_task_ids: [task.id] });
  const question = fakeDecision(mission.id, { requesting_run_id: run.id, affected_task_ids: [task.id],
    created_at: "2026-09-14T02:00:00.000Z" });
  useMissionUiStore.setState({ showFleetOutput: false });
  useWorkbenchStore.setState({ missionProtocol: 1, modal: { kind: "ai-office", missionId: mission.id } });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: "5", snapshot_id: "office-approval",
    entities: [{ kind: "mission", value: mission }, { kind: "task", value: task }, { kind: "task", value: peer },
      { kind: "run", value: run }, { kind: "run", value: peerRun },
      { kind: "decision", value: decision }, { kind: "decision", value: question }],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  try {
    await flushAsync(3);
    click(ui.container.querySelector('.office-summary [data-tone="attention"]'));
    expect(ui.container.querySelector('.office-desk[aria-pressed="true"]')?.textContent).toContain(t("missions.banner.kind.approval"));
    expect(ui.container.querySelectorAll('.office-desk[data-typing="true"]')).toHaveLength(1);
    if (mode === "peer") {
      click(ui.container.querySelector('.office-desk[data-typing="true"]'));
      click(ui.container.querySelector(".office-seat-chat"));
      await flushAsync();
      setValue(ui.container.querySelector<HTMLTextAreaElement>(".fleet-agent-chat textarea")!, "다른 좌석의 지시 초안");
      click(ui.container.querySelector(".office-requests button"));
    } else if (mode === "chat") {
      const read = vi.spyOn(client, "artifactRead");
      click(ui.container.querySelector(".office-seat-chat"));
      await flushAsync();
      setValue(ui.container.querySelector<HTMLTextAreaElement>(".fleet-agent-chat textarea")!, "요청과 별개인 지시 초안");
      expect(ui.container.querySelector("[data-testid=detail-answer-question]")).toBeNull();
      const more = ui.container.querySelector<HTMLDetailsElement>(".fleet-agent-chat .chat-requests")!;
      act(() => {
        more.open = true;
        more.dispatchEvent(new Event("toggle"));
      });
      await flushAsync();
      expect(read.mock.calls.some(([params]) => params.artifact_id === question.question_ref.id)).toBe(false);
      click(more.querySelector("button"));
    } else click(ui.container.querySelector('[data-testid="detail-answer-question"]'));
    const uiState = useMissionUiStore.getState().getUi(mission.id);
    expect(uiState.decisionPanelId).toBe(mode === "chat" ? question.id : decision.id);
    expect(uiState.boardOrigin).toEqual({ taskId: task.id });
    expect(uiState.officeReturn?.chat).toEqual(mode === "peer" ? { taskId: peer.id, runId: peerRun.id }
      : mode === "chat" ? { taskId: task.id, runId: run.id } : undefined);
    ui.rerender(<MissionPage missionId={mission.id} />);
    await flushAsync();
    expect(useMissionUiStore.getState().getUi(mission.id).boardOrigin).toBeUndefined();
    expect(ui.container.querySelector(".team-talk textarea")).toBeNull();
    act(() => seedStore({ decisions: [{ ...decision, state: "answered" }, { ...question, state: "answered" }] }));
    expect(ui.container.querySelector("[data-testid=decision-question]")).toBeNull();
    click(ui.container.querySelector(".mission-workspace-nav [data-testid=board-open-office]"));
    ui.rerender(<AiOffice initialMission={mission.id} terminals={[]} />);
    await flushAsync();
    expect(ui.container.querySelector('.office-desk[aria-pressed="true"]')?.textContent).toContain(mode === "peer" ? peer.title : task.title);
    const draft = () => ui.container.querySelector<HTMLTextAreaElement>(".fleet-agent-chat textarea");
    if (mode === "chat") {
      expect(draft()?.value).toBe("요청과 별개인 지시 초안");
      const retry = { ...task, state: "running" as const, attempt_count: task.attempt_count + 1 };
      const replacement = fakeRun(mission.id, retry, "running");
      act(() => seedStore({ tasks: [retry], runs: [replacement] }));
      expect(ui.container.textContent).toContain(t("missions.fleet.previousChatEnded"));
    }
    if (mode === "peer") expect(draft()?.value).toBe("다른 좌석의 지시 초안");
    else expect(draft()).toBeNull();
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("opens a mission-wide decision without a task and keeps unreported cost distinct from zero", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission({ active_time_ms: "90000" });
  const earlier = fakeDecision(mission.id, { kind: "product", blocking: false });
  const decision = fakeDecision(mission.id, { kind: "budget", blocking: true });
  useWorkbenchStore.setState({ missionProtocol: 1, modal: { kind: "ai-office", missionId: mission.id } });
  const client = installMockClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: "5", snapshot_id: "office-budget",
    entities: [{ kind: "mission", value: mission }, { kind: "decision", value: earlier },
      { kind: "decision", value: decision }],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  try {
    await flushAsync(3);
    expect(ui.container.querySelector(".office-desk")).toBeNull();
    expect(ui.container.querySelector(".office-brief")?.textContent).toContain("0:01:30");
    expect(ui.container.querySelector('[data-testid="usage-summary"]')?.textContent).toContain(t("missions.cost.notReported"));
    expect(ui.container.querySelector(".office-brief > details summary")?.textContent).toContain(t("missions.cost.notReported"));
    const review = ui.container.querySelector(".office-requests > button");
    expect(review?.textContent).toContain(t("missions.decision.blocking"));
    expect(review?.textContent).toContain(t("missions.banner.kind.budget"));
    const other = ui.container.querySelector(".office-requests details button");
    expect(other?.textContent).toContain(t("missions.office.nonBlocking"));
    expect(other?.textContent).toContain(t("missions.banner.kind.product"));
    expect(review?.textContent).toContain(t("missions.office.whole"));
    click(review);
    await flushAsync(2);
    const store = useWorkbenchStore.getState();
    expect(store.modal).toBeNull();
    expect(store.tabs.find(tab => tab.id === store.activeTabId)).toMatchObject({ kind: "mission", missionId: mission.id });
    expect(useMissionUiStore.getState().getUi(mission.id).decisionPanelId).toBe(decision.id);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("keeps an earlier model out of a reassigned task and a missing new attempt", () => {
  const mission = fakeMission();
  const old = { ...compatibleBinding(), id: "old", model_id: "old-model" };
  const next = { ...compatibleBinding(), id: "new", model_id: "new-model" };
  const task = fakeTask(mission.id, "running", { binding_id: old.id });
  const previous = fakeRun(mission.id, task, "failed", { binding_snapshot: old, observed_model: "old-model" });
  const ready = { ...task, state: "ready" as const, binding_id: next.id, active_run_id: null };
  expect(officeAssignment(ready, previous, next)).toMatchObject({ run: null, binding: next, model: "new-model" });
  expect(officeAssignment(ready, previous, old).model).toBeNull();
  expect(officeAssignment(task, { ...previous, binding_snapshot: null, observed_model: " ", requested_model: " A " }, old))
    .toMatchObject({ binding: null, model: "A", differentRequest: null, labelKey: "missions.office.requestedModel" });
  expect(officeAssignment({ ...ready, state: "blocked" }, previous, next).model).toBe("new-model");
  const awaiting = { ...ready, state: "awaiting_input" as const };
  const returned = { ...previous, state: "succeeded" as const };
  expect(officeAssignment(awaiting, returned, next).run).toBeNull();
  expect(officeAssignment(awaiting, { ...returned, binding_snapshot: next, attempt: awaiting.attempt_count - 1 }, next).run).toBeNull();
  expect(officeAssignment({ ...ready, state: "running", active_run_id: "new-run" }, previous).run).toBeNull();
  expect(officeAssignment({ ...ready, state: "running", active_run_id: "new-run" },
    { ...previous, id: "new-run", state: "running", binding_snapshot: next, observed_model: "verified" }, next)
    .model).toBe("verified");
});

it("터미널 좌석의 응답 대기를 표시하고 대화 초안을 다른 좌석이나 교체된 AI에 넘기지 않는다", () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  const terminals = ["API", "UI"].map((id, i) => ({
    id, title: id, group: "Project", cli: "Codex", cwd: null, phase: "live" as const, sessionId: id,
    activity: null, error: false, action: "Open", open: vi.fn(),
    pane: { leafId: id, sessionId: id, viewId: id, phase: "live" as const, title: id,
      workloadId: null, cwd: null, error: null, usage: null, flowBlocked: false,
      agent: { agent: "codex", pid: i + 1, detected_at_ms: 1, session_status: i ? "waiting" : "busy" } },
  }));
  const sendDraft = vi.fn();
  const controller = {
    agentScreen: (id: string) => ({ seq: "1", text: "Screen " + id }), draftOutputSeq: () => "1",
    draftInputGuard: () => () => true, sendDraft,
  } as unknown as SessionController;
  const view = (rows: typeof terminals) => <ControllerContext.Provider value={controller}>
    <AiOffice terminals={rows} />
  </ControllerContext.Provider>;
  const ui = renderUi(view(terminals));
  try {
    const toggle = () => ui.container.querySelector(".office-chat-toggle");
    const editor = () => ui.container.querySelector<HTMLTextAreaElement>(".fleet-talk-send textarea")!;
    expect(ui.container.querySelector('.office-desk[data-tone="attention"]')?.textContent).toContain("UI");
    click(toggle());
    expect(ui.container.querySelector(".fleet-talk pre")?.textContent).toBe("Screen API");
    setValue(editor(), "API only");
    editor().focus();
    editor().setSelectionRange(0, 3, "backward");
    click(ui.container.querySelector('.office-summary [data-tone="attention"]'));
    expect(editor()).toBeNull();
    click(toggle());
    expect(editor().value).toBe("");
    expect(ui.container.querySelector(".fleet-talk pre")?.textContent).toBe("Screen UI");
    click(ui.container.querySelector('.office-summary [data-tone="live"]'));
    click(toggle());
    expect(editor().value).toBe("API only");
    expect([editor().selectionStart, editor().selectionEnd, editor().selectionDirection]).toEqual([0, 3, "backward"]);
    const [first, second] = terminals;
    ui.rerender(view([{ ...first, pane: { ...first.pane, agent: { ...first.pane.agent, pid: 10 } } }, second]));
    expect(editor()).toBeNull();
    click(toggle());
    expect(editor().value).toBe("");
    expect(sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); resetAllMissionState(); useWorkbenchStore.setState(previous); }
});

it("빈 오피스에는 투영 모델을 두지 않고 좌석이 있을 때만 한 세트를 공유한다", () => {
  resetAllMissionState();
  const terminals = ["one", "two"].map(id => ({
    id, title: id, cli: "Shell", group: "Group", cwd: null, phase: "live" as const,
    activity: null, error: false, action: "Open", open: vi.fn(),
  }));
  const ui = renderUi(<AiOffice terminals={[]} />);
  try {
    expect(ui.container.querySelectorAll("symbol")).toHaveLength(0);
    ui.rerender(<AiOffice terminals={terminals} />);
    expect(ui.container.querySelectorAll('symbol[id="office-bot"]')).toHaveLength(1);
    expect(ui.container.querySelectorAll('.office-desk use[href="#office-bot"]')).toHaveLength(2);
    // 터미널 좌석에는 역할 장비가 없다. 참조하지 않는 모델의 도형도 만들지 않는다.
    const used = new Set([...ui.container.querySelectorAll(".office-desk use")].map(node => node.getAttribute("href")));
    const symbols = [...ui.container.querySelectorAll("symbol")];
    expect(new Set(symbols.map(symbol => "#" + symbol.id))).toEqual(used);
    ui.rerender(<AiOffice terminals={[]} />);
    expect(ui.container.querySelectorAll("symbol")).toHaveLength(0);
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});

it("마지막 터미널 세션 종료 시 출력 표시와 타이머 구독을 정리하고 재연결 시 복원한다", () => {
  resetAllMissionState();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const add = vi.spyOn(document, "addEventListener");
  const remove = vi.spyOn(document, "removeEventListener");
  const terminal = {
    id: "seat", sessionId: "office-output", title: "Terminal", cli: "Shell", group: "Group",
    cwd: null, phase: "live" as const, activity: null, error: false, action: "Open", open: vi.fn(),
  };
  const ui = renderUi(<AiOffice terminals={[terminal]} />);
  const output = () => ui.container.querySelector(".office-desk .office-output");
  try {
    const listener = add.mock.calls.find(([type]) => type === "visibilitychange")?.[1];
    expect(listener).toBeDefined();
    expect(vi.getTimerCount()).toBe(1);
    expect(output()).toBeNull();
    recordSessionOutput(terminal.sessionId);
    act(() => { vi.advanceTimersByTime(3000); });
    expect(output()).not.toBeNull();

    ui.rerender(<AiOffice terminals={[{ ...terminal, phase: "exited" }]} />);
    expect(output()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith("visibilitychange", listener);
    ui.rerender(<AiOffice terminals={[]} />);
    expect(vi.getTimerCount()).toBe(0);
    ui.rerender(<AiOffice terminals={[{ ...terminal, sessionId: null }]} />);
    expect(vi.getTimerCount()).toBe(0);

    ui.rerender(<AiOffice terminals={[terminal]} />);
    expect(vi.getTimerCount()).toBe(1);
    expect(output()).not.toBeNull();
    act(() => { vi.advanceTimersByTime(30000); });
    expect(output()).toBeNull();
    ui.rerender(<></>);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    ui.unmount();
    clearTerminalActivity(terminal.sessionId);
    add.mockRestore();
    remove.mockRestore();
    vi.useRealTimers();
    resetAllMissionState();
  }
});

it("키보드로 탐색하던 좌석이 사라지면 카메라가 선택한 좌석에서 탐색을 이어 간다", () => {
  resetAllMissionState();
  const terminals = ["API", "UI", "Docs"].map(title => ({
    id: title, title, cli: "Shell", group: "Group", phase: "live" as const,
    cwd: null, activity: null, error: false, action: "Open", open: vi.fn(),
  }));
  const ui = renderUi(<AiOffice terminals={terminals} />);
  const selected = () => ui.container.querySelector<HTMLButtonElement>('.office-desk[aria-pressed="true"]')!;
  try {
    selected().focus();
    pressKey(selected(), "End");
    expect(selected().textContent).toContain("Docs");
    expect(document.activeElement === selected()).toBe(true);
    ui.rerender(<AiOffice terminals={terminals.slice(0, 2)} />);
    expect(selected().textContent).toContain("API");
    expect(document.activeElement === selected()).toBe(true);
    pressKey(document.activeElement!, "ArrowRight");
    expect(selected().textContent).toContain("UI");
    expect(ui.container.querySelectorAll('.office-desk[tabindex="0"]')).toHaveLength(1);

    const search = ui.container.querySelector<HTMLInputElement>(".office-finder input")!;
    search.focus();
    ui.rerender(<AiOffice terminals={terminals.slice(0, 1)} />);
    expect(document.activeElement === search).toBe(true);
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});

it("마지막 줄이 짧으면 아래 방향키로 가장 가까운 좌석까지 이동한다", () => {
  resetAllMissionState();
  const terminals = ["API", "UI", "Docs", "Build", "QA"].map(title => ({
    id: title, title, cli: "Shell", group: "Group", phase: "live" as const,
    cwd: null, activity: null, error: false, action: "Open", open: vi.fn(),
  }));
  const ui = renderUi(<AiOffice terminals={terminals} />);
  const selected = () => ui.container.querySelector<HTMLButtonElement>('.office-desk[aria-pressed="true"]')!;
  try {
    selected().focus();
    pressKey(document.activeElement!, "ArrowRight");
    pressKey(document.activeElement!, "ArrowRight");
    expect(selected().textContent).toContain("Docs");
    pressKey(document.activeElement!, "ArrowDown");
    expect(selected().textContent).toContain("QA");
    expect(document.activeElement === selected()).toBe(true);
    pressKey(document.activeElement!, "ArrowLeft");
    pressKey(document.activeElement!, "ArrowDown");
    expect(selected().textContent).toContain("Build");
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});

it("배율 한도에서도 확대·축소 버튼에 포커스를 유지하고 추가 입력을 무시한다", () => {
  resetAllMissionState();
  const ui = renderUi(<AiOffice terminals={[{
    id: "one", title: "API", cli: "Shell", group: "Group", phase: "live",
    cwd: null, activity: null, error: false, action: "Open", open: vi.fn(),
  }]} />);
  try {
    const reset = ui.container.querySelector<HTMLButtonElement>(".office-camera button[title]")!;
    for (const [label, steps, limit] of [["missions.office.in", 3, "160%"], ["missions.office.out", 1, "80%"]] as const) {
      const button = ui.container.querySelector<HTMLButtonElement>(`.office-camera [aria-label="${t(label)}"]`)!;
      button.focus();
      for (let i = 0; i < steps; i++) click(button);
      expect(reset.textContent).toBe(limit);
      expect(button.disabled).toBe(false);
      expect(document.activeElement === button).toBe(true);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      click(button);
      expect(reset.textContent).toBe(limit);
      click(reset);
      expect(reset.textContent).toBe("100%");
      expect(button.getAttribute("aria-disabled")).not.toBe("true");
    }
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});

it("배율 복원 버튼은 보이는 배율과 복원 동작을 함께 알린다", () => {
  resetAllMissionState();
  const ui = renderUi(<AiOffice terminals={[{
    id: "one", title: "API", cli: "Shell", group: "Group", phase: "live",
    cwd: null, activity: null, error: false, action: "Open", open: vi.fn(),
  }]} />);
  try {
    const reset = ui.container.querySelector<HTMLButtonElement>(".office-camera button[title]")!;
    const zoomIn = ui.container.querySelector<HTMLButtonElement>(`.office-camera [aria-label="${t("missions.office.in")}"]`)!;
    for (const [steps, value] of [[0, 100], [1, 120], [2, 140]] as const) {
      for (let i = 0; i < steps; i++) click(zoomIn);
      expect(reset.textContent).toBe(`${value}%`);
      // 보이는 배율이 접근 가능한 이름에 들어 있고, 복원 동작도 함께 알린다.
      const label = reset.getAttribute("aria-label") ?? "";
      expect(label).toContain(`${value}%`);
      expect(label).toContain(t("missions.office.reset"));
      click(reset);
      expect(reset.textContent).toBe("100%");
    }
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});

it("같은 좌석을 다시 고르면 보고 있던 상세 탭을 유지하고 다른 좌석은 활동부터 연다", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const design = fakeTask(mission.id, "succeeded", { ordinal: 1, title: "Design" });
  const build = fakeTask(mission.id, "planned", { ordinal: 2, title: "Build" });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: "5", at_seq: "5", snapshot_id: "office-tab",
    entities: [{ kind: "mission", value: mission }, { kind: "task", value: design }, { kind: "task", value: build }],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  const desks = () => [...ui.container.querySelectorAll<HTMLButtonElement>(".office-desk")];
  const tab = (name: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid="detail-tab-${name}"]`)!;
  try {
    await flushAsync(3);
    // 다른 좌석을 고르면 활동 탭부터 연다.
    click(desks()[1]);
    expect(desks()[1].getAttribute("aria-pressed")).toBe("true");
    expect(tab("activity").getAttribute("aria-selected")).toBe("true");
    click(tab("changes"));
    expect(tab("changes").getAttribute("aria-selected")).toBe("true");
    // 같은 좌석을 다시 고르면 보고 있던 탭을 유지한다.
    click(desks()[1]);
    expect(desks()[1].getAttribute("aria-pressed")).toBe("true");
    expect(tab("changes").getAttribute("aria-selected")).toBe("true");
    // 다른 좌석을 고르면 다시 활동 탭부터 연다.
    click(desks()[0]);
    expect(desks()[0].getAttribute("aria-pressed")).toBe("true");
    expect(tab("activity").getAttribute("aria-selected")).toBe("true");
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("검색어를 입력할 때 변경 없는 좌석 30개를 다시 렌더링하지 않는다", () => {
  resetAllMissionState();
  const terminals = Array.from({ length: 30 }, (_, i) => ({
    id: String(i), title: "Terminal " + i, cli: i === 17 ? "Codex" : "Shell", group: "Group",
    cwd: null, phase: "live" as const, activity: null, error: false, action: "Open", open: vi.fn(),
  }));
  const renderDesk = vi.spyOn(deskModule, "Desk");
  const ui = renderUi(<AiOffice terminals={terminals} />);
  try {
    expect(renderDesk).toHaveBeenCalledTimes(30);
    renderDesk.mockClear();
    const input = ui.container.querySelector<HTMLInputElement>(".office-finder input")!;
    for (const query of ["C", "Co", "Cod", "Code", "Codex"]) setValue(input, query);
    expect(ui.container.querySelector(".office-finder output")?.textContent).toContain("1");
    expect(renderDesk).toHaveBeenCalledTimes(0);
    pressKey(input, "Enter");
    expect(ui.container.querySelector('.office-desk[aria-pressed="true"]')?.textContent).toContain("Terminal 17");
  } finally {
    renderDesk.mockRestore();
    ui.unmount();
    resetAllMissionState();
  }
});

it("uses one tab stop for thirty seats and preserves the selection through search, list and zoom", () => {
  resetAllMissionState();
  const open = vi.fn();
  const terminals = Array.from({ length: 30 }, (_, i) => ({
    id: String(i), title: "Terminal " + i, cli: i === 17 ? "Codex" : "Shell", group: "Group",
    cwd: "/example", phase: "live" as const, activity: null, error: false, action: "Open", open,
  }));
  const ui = renderUi(<AiOffice terminals={terminals} />);
  const selected = () => ui.container.querySelector<HTMLButtonElement>('.office-desk[aria-pressed="true"]')!;
  const press = (node: Element, key: string) => act(() => {
    node.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key }));
  });
  try {
    expect(ui.container.querySelectorAll('.office-desk[tabindex="0"]')).toHaveLength(1);
    selected().focus();
    press(selected(), "End");
    expect(selected().textContent).toContain("Terminal 29");
    expect(document.activeElement === selected()).toBe(true);
    press(selected(), "Home");
    press(selected(), "ArrowRight");
    expect(selected().textContent).toContain("Terminal 1");
    const input = ui.container.querySelector<HTMLInputElement>(".office-finder input")!;
    setValue(input, " CODEX ");
    press(input, "Enter");
    expect(selected().textContent).toContain("Terminal 17");
    press(input, "Escape");
    expect(input.value).toBe("");
    click(ui.container.querySelector(".office-finder button[aria-pressed]"));
    expect(ui.container.querySelector(".office-viewport[data-compact]")).not.toBeNull();
    press(selected(), "ArrowDown");
    expect(selected().textContent).toContain("Terminal 18");
    click(ui.container.querySelector(".office-finder button[aria-pressed]"));
    click(ui.container.querySelector(`.office-camera [aria-label="${t("missions.office.in")}"]`));
    expect(ui.container.querySelector(".office-terminal h3")?.textContent).toBe("Terminal 18");
    expect(open).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});

it("ignores a late snapshot from the previous connection while showing the same mission", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  const connection = useMissionConnectionStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const mission = fakeMission();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const oldTask = fakeTask(mission.id, "ready", { title: "Old connection" });
  const newTask = fakeTask(mission.id, "ready", { title: "New connection" });
  const snapshot = (task: typeof newTask) => ({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: "5", snapshot_id: task.id,
    entities: [{ kind: "mission" as const, value: mission }, { kind: "task" as const, value: task }],
  });
  let resolveOld!: (value: ReturnType<typeof snapshot>) => void;
  const old = new Promise<ReturnType<typeof snapshot>>(resolve => { resolveOld = resolve; });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockReturnValueOnce(old).mockResolvedValue(snapshot(newTask));
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  try {
    await flushAsync(2);
    act(() => applyConnection("disconnected", 1));
    act(() => applyConnection("connected", 2));
    await flushAsync(3);
    expect(ui.container.querySelector(".office-desk")?.textContent).toContain(newTask.title);
    await act(async () => { resolveOld(snapshot(oldTask)); await old; });
    await flushAsync(2);
    expect(ui.container.textContent).not.toContain(oldTask.title);
    expect(ui.container.querySelector(".mission-detail-title")?.textContent).toBe(newTask.title);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
    useMissionConnectionStore.setState(connection);
  }
});

it.each(["Home", "End"])("%s 키로 같은 좌석에 머무르면 실행 자동 추적을 유지한다", async key => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const active = fakeTask(mission.id, "running", { ordinal: key === "Home" ? 1 : 2 });
  const other = fakeTask(mission.id, "planned", { ordinal: key === "Home" ? 2 : 1 });
  const run = fakeRun(mission.id, active, "running");
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: "5", snapshot_id: "boundary",
    entities: [{ kind: "mission", value: mission }, { kind: "task", value: active },
      { kind: "task", value: other }, { kind: "run", value: run }],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  try {
    await flushAsync(3);
    const desks = ui.container.querySelectorAll<HTMLButtonElement>(".office-desk");
    const follow = ui.container.querySelector(".office-camera button[aria-pressed]")!;
    const seat = desks[key === "Home" ? 0 : 1];
    expect(seat.getAttribute("aria-pressed")).toBe("true");
    expect(follow.getAttribute("aria-pressed")).toBe("true");
    seat.focus();
    pressKey(seat, key);
    expect(follow.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement === seat).toBe(true);
    pressKey(seat, key === "Home" ? "End" : "Home");
    expect(follow.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement === desks[key === "Home" ? 1 : 0]).toBe(true);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("follows confirmed runs past a waiting lead and preserves a pinned seat across a pause", async () => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const lead = fakeTask(mission.id, "running", { role: "lead", title: "Plan", ordinal: 1 });
  const build = fakeTask(mission.id, "running", { title: "Build", ordinal: 2 });
  const test = fakeTask(mission.id, "running", { title: "Test", ordinal: 3 });
  const missing = fakeTask(mission.id, "running", { active_run_id: "missing", title: "Deploy", ordinal: 4 });
  const runs = [
    fakeRun(mission.id, lead, "awaiting_input"),
    fakeRun(mission.id, build, "running", { observed_model: "Builder" }),
    fakeRun(mission.id, test, "running", { observed_model: "Tester" }),
  ];
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, next_cursor: null, expires_at: mission.created_at,
    revision: mission.revision, at_seq: "5", snapshot_id: "active-runs",
    entities: [
      { kind: "mission", value: mission },
      ...[lead, build, test, missing].map(value => ({ kind: "task" as const, value })),
      ...runs.map(value => ({ kind: "run" as const, value })),
    ],
  });
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  const selected = () => ui.container.querySelector('.office-desk[aria-pressed="true"]');
  const setPhase = (state: "running" | "paused") => act(() => {
    useMissionStore.setState(s => ({ missions: { ...s.missions, [mission.id]: { ...mission, state } } }));
  });
  try {
    await flushAsync(3);
    expect(selected()?.textContent).toContain("Build");
    expect(ui.container.querySelector(".office-running-seat")?.textContent).toContain("Builder");
    expect(ui.container.querySelectorAll(".office-desk[data-typing]")).toHaveLength(2);
    expect(ui.container.querySelectorAll(".office-desk")[3].textContent).toContain(t("missions.office.runUnconfirmed"));
    const nextRun = ui.container.querySelector<HTMLButtonElement>(".office-running button[aria-label]")!;
    nextRun.focus();
    click(nextRun);
    expect(selected()?.textContent).toContain("Test");
    expect(ui.container.querySelector(".office-running-seat")?.textContent).toContain("Tester");
    setPhase("paused");
    expect(ui.container.querySelector(".office-running")).toBeNull();
    expect(document.activeElement === selected()).toBe(true);
    expect(ui.container.querySelector(".office-desk[data-typing]")).toBeNull();
    expect(selected()?.textContent).toContain(t("missions.missionState.paused"));
    expect(ui.container.querySelector(".mission-task-state-label")?.textContent).toBe(t("missions.missionState.paused"));
    setPhase("running");
    expect(selected()?.textContent).toContain("Test");
    click(ui.container.querySelector(".office-camera button[aria-pressed]"));
    expect(selected()?.textContent).toContain("Build");
    click(ui.container.querySelector(".office-running-seat"));
    expect(document.activeElement === selected()).toBe(true);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["recover", "leave"])("checks for missed mission hints without overlapping requests · %s", async mode => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "ready");
  const page = (done: boolean) => {
    const revision = done ? "7" : "5";
    return {
      mission_id: mission.id, revision, at_seq: revision, snapshot_id: revision,
      next_cursor: null, expires_at: mission.created_at,
      entities: [
        { kind: "mission" as const, value: done ? { ...mission, revision, state: "completed" as const } : mission },
        { kind: "task" as const, value: done ? { ...task, state: "succeeded" as const } : task },
      ],
    };
  };
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValueOnce(page(false)).mockResolvedValue(page(true));
  const update = { events: [], high_watermark: "7", next_after_seq: "6" };
  let resolve!: (value: typeof update) => void;
  const delayed = new Promise<typeof update>(done => { resolve = done; });
  const events = vi.spyOn(client, "missionEvents")
    .mockResolvedValueOnce({ events: [], high_watermark: "5", next_after_seq: "5" })
    .mockReturnValueOnce(delayed);
  const stop = startMissionSync(client);
  const ui = renderUi(<AiOffice initialMission={mission.id} terminals={[]} />);
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  try {
    await flushAsync(3);
    await tick();
    expect(snapshot).toHaveBeenCalledTimes(1);
    // No mission.changed and no reconnect. The latest event is beyond the first page.
    await tick();
    await tick();
    expect(events).toHaveBeenCalledTimes(2);
    if (mode === "leave") setValue(ui.container.querySelector("select")!, "");
    await act(async () => { resolve(update); await delayed; });
    await flushAsync(2);
    if (mode === "leave") {
      await tick();
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(events).toHaveBeenCalledTimes(2);
      return;
    }
    expect(ui.container.querySelector("progress")).toMatchObject({ value: 1, max: 1 });
    expect(events).toHaveBeenCalledWith({ mission_id: mission.id, after_seq: "5", limit: 1 });
    await tick();
    expect(events).toHaveBeenCalledTimes(2);
    expect(snapshot).toHaveBeenCalledTimes(2);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    vi.useRealTimers();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});
