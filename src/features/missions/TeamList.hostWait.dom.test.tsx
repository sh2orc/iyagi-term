/**
 * 호스트 용량 대기 사유(02-engine §3): 실행 대기 줄이 데몬이 알린 사유를 말한다.
 * 데몬은 사유가 바뀌어도 이벤트를 내지 않으므로 화면이 기다리는 동안 다시 묻는다.
 */

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { setMissionClient } from "./clientAccess";
import { HOST_WAIT_POLL_MS, hostWaitOf, hostWaitText } from "./hostWait";
import { TeamList } from "./TeamList";
import { click, fakeDecision, fakeMission, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";
import type { Mission } from "../../generated/Mission";

const MISSION_ID = "mission-hostwait";
const FULL = { mission_wait_v1: { reason: "WAIT_CONCURRENCY", active: 2, need_bytes: "536870912" } };

const client = (hostInfo: () => Promise<unknown>) => ({ hostInfo }) as unknown as DaemonClient;

async function renderReady(state: Mission["state"], taskState: "ready" | "planned" = "ready") {
  seedStore({ missions: [fakeMission({ id: MISSION_ID, state })], tasks: [fakeTask(MISSION_ID, taskState, { title: "대기 중" })] });
  let handle!: ReturnType<typeof renderUi>;
  await act(async () => {
    handle = renderUi(
      <TeamList
        missionId={MISSION_ID}
        selectedTaskId={null}
        filter="all"
        search=""
        onSelectTask={() => undefined}
        onFilterChange={() => undefined}
        onSearchChange={() => undefined}
      />,
    );
  });
  return handle;
}

const reasonOf = (container: HTMLElement) => container.querySelector("[data-testid='ready-reason']")?.textContent;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  resetAllMissionState();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("TeamList 호스트 용량 대기 사유", () => {
  it("계획 단계에서도 보이는 담당자 요청을 건너뛰고 검색으로 숨긴 요청은 다시 안내한다", () => {
    const mission = fakeMission();
    const owner = fakeTask(mission.id, "running", { title: "담당자", ordinal: 3 });
    const waiting = fakeTask(mission.id, "planned", { title: "대기 작업", ordinal: 4 });
    owner.contract.allowed_paths = ["app/"];
    waiting.contract.allowed_paths = ["app/view.ts"];
    const run = fakeRun(mission.id, owner, "running");
    const approval = fakeDecision(mission.id, { kind: "approval", blocking: true,
      affected_task_ids: [owner.id], requesting_run_id: run.id });
    const plan = fakeDecision(mission.id, { kind: "plan", blocking: true, created_at: "2026-09-15T00:00:00Z" });
    seedStore({ missions: [mission], tasks: [owner, waiting], runs: [run], decisions: [plan, approval] });
    const open = vi.fn();
    const list = (search: string) => <TeamList missionId={mission.id} selectedTaskId={null} filter="all" search={search}
      onSelectTask={vi.fn()} onFilterChange={vi.fn()} onSearchChange={vi.fn()} onOpenDecision={open} onOpenInstructions={vi.fn()} />;
    const ui = renderUi(list(""));
    const shortcut = () => ui.container.querySelector("[data-team-gate]");
    try {
      expect(shortcut()?.textContent).toContain(t("missions.banner.kind.plan"));
      ui.rerender(list("대기 작업"));
      expect(ui.container.querySelector("[data-owner-request]")?.getAttribute("data-owner-request")).toBe(approval.id);
      click(shortcut());
      expect(open).toHaveBeenLastCalledWith(plan.id);
      ui.rerender(list("검색 결과 없음"));
      expect(shortcut()?.textContent).toContain("#4");
      click(shortcut());
      expect(open).toHaveBeenLastCalledWith(approval.id);
      act(() => seedStore({ decisions: [{ ...approval, state: "answered" }] }));
      expect(shortcut()?.getAttribute("data-team-gate")).toBe(plan.id);
    } finally { ui.unmount(); }
  });

  it("편집과 결정이 모두 풀린 다음에만 호스트 대기를 조회한다", async () => {
    const hostInfo = vi.fn(async () => FULL);
    setMissionClient(client(hostInfo));
    const mission = fakeMission();
    const owner = fakeTask(mission.id, "running");
    const waiting = fakeTask(mission.id, "ready");
    owner.contract.allowed_paths = ["src/"];
    waiting.contract.allowed_paths = ["src/form.ts"];
    const run = fakeRun(mission.id, owner, "running");
    const gate = fakeDecision(mission.id, { blocking: true });
    seedStore({ missions: [mission], tasks: [owner, waiting], runs: [run] });
    const open = vi.fn();
    const handle = renderUi(<TeamList missionId={mission.id} selectedTaskId={null} filter="waiting" search=""
      onSelectTask={vi.fn()} onFilterChange={vi.fn()} onSearchChange={vi.fn()} onOpenDecision={open} />);
    try {
      expect(handle.container.querySelector("[data-team-owner]")?.textContent).toContain(owner.title);
      expect(reasonOf(handle.container)).toBeUndefined();
      expect(hostInfo).not.toHaveBeenCalled();
      act(() => seedStore({ runs: [{ ...run, state: "succeeded" }], decisions: [gate] }));
      expect(handle.container.querySelector("[data-team-owner]")).toBeNull();
      click(handle.container.querySelector(".mission-team-request"));
      expect(open).toHaveBeenCalledWith(gate.id);
      expect(hostInfo).not.toHaveBeenCalled();
      await act(async () => seedStore({ decisions: [{ ...gate, state: "answered" }] }));
      expect(hostInfo).toHaveBeenCalledTimes(1);
      expect(reasonOf(handle.container)).toBe(t("monitor.queue.concurrency", { count: 2 }));
    } finally { handle.unmount(); }
  });

  it.each(["settings", "background"])("%s 동안 조회를 멈추고 돌아오면 즉시 한 번만 갱신한다", async mode => {
    const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
    const page = useWorkbenchStore.getState().page;
    const hostInfo = vi.fn(async () => FULL);
    setMissionClient(client(hostInfo));
    const handle = await renderReady("running");
    const setAway = (away: boolean) => {
      if (mode === "settings") useWorkbenchStore.setState({ page: away ? "settings" : page });
      else {
        Object.defineProperty(document, "hidden", { configurable: true, value: away });
        document.dispatchEvent(new Event("visibilitychange"));
      }
    };
    try {
      expect(hostInfo).toHaveBeenCalledTimes(1);
      act(() => setAway(true));
      await act(async () => { await vi.advanceTimersByTimeAsync(HOST_WAIT_POLL_MS * 3); });
      expect(hostInfo).toHaveBeenCalledTimes(1);
      act(() => setMissionClient(client(hostInfo)));
      expect(hostInfo).toHaveBeenCalledTimes(1);
      await act(async () => setAway(false));
      expect(hostInfo).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(HOST_WAIT_POLL_MS); });
      expect(hostInfo).toHaveBeenCalledTimes(3);
    } finally {
      handle.unmount();
      if (hidden) Object.defineProperty(document, "hidden", hidden);
      else Reflect.deleteProperty(document, "hidden");
      useWorkbenchStore.setState({ page });
    }
  });

  it("호스트가 실행을 붙잡아 두면 그 사유를 말하고, 풀리면 일반 문구로 돌아온다", async () => {
    let info: unknown = FULL;
    const hostInfo = vi.fn(async () => info);
    setMissionClient(client(hostInfo));
    const handle = await renderReady("running");
    expect(reasonOf(handle.container)).toBe(t("monitor.queue.concurrency", { count: 2 }));
    expect(hostInfo).toHaveBeenCalledTimes(1);

    // 자리가 나도 이벤트가 없다 — 다음 조회에서 사라져야 한다.
    info = { host_name: "mac" };
    await act(async () => { await vi.advanceTimersByTimeAsync(HOST_WAIT_POLL_MS); });
    expect(reasonOf(handle.container)).toBe(t("missions.team.readyReason"));
    expect(hostInfo).toHaveBeenCalledTimes(2);
    handle.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(HOST_WAIT_POLL_MS); });
    expect(hostInfo).toHaveBeenCalledTimes(2);
  });

  it("메모리 여유 대기는 요청 크기를 함께 말한다", async () => {
    setMissionClient(client(async () => ({ mission_wait_v1: { reason: "WAIT_MEMORY_HEADROOM", active: 0, need_bytes: "2147483648" } })));
    const handle = await renderReady("running");
    expect(reasonOf(handle.container)).toBe(t("monitor.queue.memoryHeadroom", { need: "2 GiB", safe: "—" }));
    handle.unmount();
  });

  it("배정이 일어나지 않는 상태에서는 데몬에 묻지 않는다", async () => {
    const hostInfo = vi.fn(async () => FULL);
    setMissionClient(client(hostInfo));
    const paused = await renderReady("paused");
    expect(reasonOf(paused.container)).toBe(t("missions.team.pausedReady"));
    paused.unmount();
    resetAllMissionState();
    setMissionClient(client(hostInfo));
    const planned = await renderReady("running", "planned");
    await act(async () => { await vi.advanceTimersByTimeAsync(HOST_WAIT_POLL_MS * 2); });
    planned.unmount();
    expect(hostInfo).not.toHaveBeenCalled();
  });

  it("조회가 실패하거나 host.info가 없는 연결이면 일반 문구를 쓴다", async () => {
    setMissionClient(client(async () => { throw new Error("offline"); }));
    const failed = await renderReady("running");
    expect(reasonOf(failed.container)).toBe(t("missions.team.readyReason"));
    failed.unmount();
    setMissionClient({} as DaemonClient);
    const absent = await renderReady("running");
    expect(reasonOf(absent.container)).toBe(t("missions.team.readyReason"));
    absent.unmount();
  });

  it("같은 클라이언트로 재연결한 뒤 이전 조회가 실패해도 복구된 대기 사유를 유지한다", async () => {
    let failOld!: (error: Error) => void;
    const hostInfo = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { failOld = reject; }))
      .mockResolvedValue(FULL);
    const connection = client(hostInfo);
    setMissionClient(connection);
    const handle = await renderReady("running");
    try {
      act(() => setMissionClient(null));
      expect(reasonOf(handle.container)).toBe(t("missions.team.readyReason"));
      await act(async () => { setMissionClient(connection); });
      const recovered = t("monitor.queue.concurrency", { count: 2 });
      expect(reasonOf(handle.container)).toBe(recovered);
      await act(async () => { failOld(new Error("offline")); });
      expect(reasonOf(handle.container)).toBe(recovered);
    } finally {
      handle.unmount();
    }
  });

  it("연결이 바뀌면 이전 연결의 늦은 응답을 쓰지 않는다", async () => {
    let finishOld!: (info: unknown) => void;
    setMissionClient(client(() => new Promise((resolve) => { finishOld = resolve; })));
    const handle = await renderReady("running");
    await act(async () => { setMissionClient(client(async () => ({}))); });
    await act(async () => { finishOld(FULL); });
    expect(reasonOf(handle.container)).toBe(t("missions.team.readyReason"));
    handle.unmount();
  });
});

describe("hostWaitOf", () => {
  it("모양이 다른 응답은 사유로 읽지 않는다", () => {
    for (const info of [null, {}, { mission_wait_v1: null }, { mission_wait_v1: "WAIT_CONCURRENCY" }, { mission_wait_v1: { reason: 3 } }]) {
      expect(hostWaitOf(info)).toBeNull();
    }
    expect(hostWaitOf({ mission_wait_v1: { reason: "WAIT_HOST_PRESSURE", active: "2", need_bytes: 5 } })).toEqual({
      reason: "WAIT_HOST_PRESSURE",
      runningManaged: null,
      needBytes: null,
      freeBytes: null,
    });
  });

  it("미션 승인 정책별 대기 이유를 구분한다", () => {
    for (const [reason, key] of [
      ["WAIT_SLO_COST", "monitor.queue.sloCost"],
      ["WAIT_SLO_THROUGHPUT", "monitor.queue.sloThroughput"],
      ["WAIT_SLO_MEMORY", "monitor.queue.sloMemory"],
      ["WAIT_SLO_QUALITY", "monitor.queue.sloQuality"],
    ] as const) {
      const wait = hostWaitOf({ mission_wait_v1: { reason } });
      expect(hostWaitText(wait, null)).toBe(t(key));
    }
  });

  it("디스크 바닥 대기는 남은 공간과 바닥을 말한다", () => {
    const wait = hostWaitOf({
      mission_wait_v1: { reason: "WAIT_DISK_HEADROOM", active: 0, need_bytes: "2147483648", free_bytes: "1073741824" },
    });
    expect(hostWaitText(wait, null)).toBe(t("monitor.queue.diskHeadroom", { floor: "2 GiB", free: "1 GiB" }));
    // 구 화면이 쓰던 "사유 확인 중" 문구가 아니다.
    expect(hostWaitText(wait, null)).not.toBe(t("monitor.queue.unknown"));
  });
});
