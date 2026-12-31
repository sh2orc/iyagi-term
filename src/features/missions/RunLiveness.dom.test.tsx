/** 실행 기록 아래 생존 표시 — happy-dom. 원본은 미션 store의 runs/execs뿐이다. */

import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { Run } from "../../generated/Run";
import { useI18nStore } from "../../i18n";
import { getMissionClient, setMissionClient } from "./clientAccess";
import { useMissionConnectionStore } from "./missionConnection";
import { RunLiveness, StalledMark } from "./RunLiveness";
import { resetMissionStoreForTests, useMissionStore } from "./store";
import { click, installMockClient, renderUi, type RenderHandle } from "./testSupport";

const NOW = Date.parse("2026-12-21T14:40:00.000Z");
const run = (state: Run["state"], last_activity_at: string | null): Run => ({
  id: "r1", mission_id: "m1", task_id: "t1", attempt: 1, state, exec_id: "x1", reconciliation_ref: null, last_activity_at,
} as unknown as Run);
const exec = (state: ExecRecord["state"]): ExecRecord => ({
  id: "x1", mission_id: "m1", run_id: "r1", state, identity: { pid: 72733 }, exit_code: null,
} as unknown as ExecRecord);

let ui: RenderHandle | null = null;
function show(r: Run, e: ExecRecord[] = [exec("spawned")], noOutput = false): string | null {
  useMissionStore.setState({ runs: { r1: r }, execs: Object.fromEntries(e.map(x => [x.id, x])) });
  ui = renderUi(<RunLiveness runId="r1" noOutput={noOutput} />);
  return ui.container.querySelector("[data-testid=run-liveness]")?.textContent ?? null;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  useI18nStore.setState({ language: "ko" });
  resetMissionStoreForTests();
});
afterEach(() => { ui?.unmount(); ui = null; vi.useRealTimers(); });

it("조용한 실행도 프로세스 상태·PID와 마지막 출력 뒤 지난 시간을 보인다", () => {
  expect(show(run("running", "2026-12-21T14:31:23.840Z"))).toBe("프로세스 실행 중 · PID 72733 · 마지막 출력 8분 전");
});

it("1분 안의 출력은 초로 보인다", () => {
  expect(show(run("running", "2026-12-21T14:39:48.000Z"))).toBe("프로세스 실행 중 · PID 72733 · 마지막 출력 12초 전");
});

it("출력이 한 번도 없으면 그렇게 말하고, 프로세스 기록이 없으면 추적 불가로 보인다", () => {
  const text = show(run("running", null), []);
  expect(text).toContain("아직 출력 없음");
  expect(text).not.toContain("PID");
});

it("프로세스가 끝났는데 실행이 열려 있으면 결과를 저장하는 중이라고 말한다", () => {
  const exited = { ...exec("exited"), exit_code: 0 } as ExecRecord;
  expect(show(run("running", "2026-12-21T14:31:23.840Z"), [exited]))
    .toBe("프로세스 종료 · PID 72733 · 종료 코드 0 · 결과 저장 중 · 마지막 출력 8분 전");
});

it("기록이 비어 있는 화면에서는 시작 시각을 마지막 출력으로 말하지 않는다", () => {
  expect(show(run("running", "2026-12-21T14:39:56.000Z"), undefined, true)).toBe("프로세스 실행 중 · PID 72733 · 아직 출력 없음");
});

it("프로세스가 끝난 지 1분이 넘도록 실행이 닫히지 않으면 할 수 있는 일을 알린다", () => {
  const stuck = () => ui?.container.querySelector("[data-testid=run-result-stuck]")?.textContent ?? null;
  // 한 줄의 프로세스 상태도 같은 기준으로 바뀐다(보드 카드·프로세스 목록이 같은 표시를 쓴다).
  expect(show(run("running", "2026-12-21T14:31:23.840Z"), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T14:39:30.000Z" } as ExecRecord]))
    .toContain("결과 저장 중");
  expect(stuck()).toBeNull();
  ui?.unmount();
  expect(show(run("running", "2026-12-21T14:31:23.840Z"), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T14:35:00.000Z" } as ExecRecord]))
    .toContain("종료 코드 0 · 결과 저장 지연 · 마지막 출력");
  expect(stuck()).toBe("CLI가 정상 종료됐습니다. 종료 후 5분째 데몬이 완료 처리를 마치지 못해 후속 작업이 대기합니다. 중단하면 이번 변경분이 통합에서 빠질 수 있습니다.");
  ui?.unmount();
  // 몇 시간째 멈춘 실행은 시간과 분으로 말한다.
  show(run("running", "2026-12-21T12:20:00.000Z"), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T12:24:30.000Z" } as ExecRecord]);
  expect(stuck()).toBe("CLI가 정상 종료됐습니다. 종료 후 2시간 15분째 데몬이 완료 처리를 마치지 못해 후속 작업이 대기합니다. 중단하면 이번 변경분이 통합에서 빠질 수 있습니다.");
  ui?.unmount();
  // 중단 중인 실행은 이미 사용자가 조치한 것이다.
  show(run("stopping", "2026-12-21T14:31:23.840Z"), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T14:35:00.000Z" } as ExecRecord]);
  expect(stuck()).toBeNull();
});

it.each([true, false])("저장 지연 시 데몬 버전을 한 번만 확인하고 자동 재시작하지 않는다 (불일치 %s)", async outdated => {
  const previous = getMissionClient();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const transportStatus = vi.fn().mockResolvedValue({
    controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: outdated,
  });
  const restartDaemon = vi.fn();
  Object.assign(client, { transportStatus, restartDaemon });
  try {
    show(run("running", null), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T14:35:00.000Z" }]);
    await act(async () => { await Promise.resolve(); });
    ui!.rerender(<RunLiveness runId="r1" />);
    expect(transportStatus).toHaveBeenCalledTimes(1);
    expect(ui!.container.textContent?.includes("일반 설정 열기")).toBe(outdated);
    expect(restartDaemon).not.toHaveBeenCalled();
  } finally {
    act(() => setMissionClient(previous));
    client.dispose();
  }
});

it("비정상 종료를 정상으로 표시하지 않고 새로고침은 결과만 다시 조회한다", () => {
  const sync = vi.fn().mockResolvedValue(undefined);
  const { syncMission } = useMissionStore.getState();
  useMissionStore.setState({ syncMission: sync });
  try {
    show(run("running", null), [{ ...exec("exited"), exit_code: 1, ended_at: "2026-12-21T14:35:00.000Z" } as ExecRecord]);
    expect(ui!.container.textContent).not.toContain("정상 종료");
    click(ui!.container.querySelector("[data-testid=run-refresh-result]"));
  } finally {
    useMissionStore.setState({ syncMission });
  }
  expect(sync).toHaveBeenCalledWith("m1");
  expect(useMissionStore.getState().runs.r1.state).toBe("running");
});

it.each([
  { code: "METHOD_NOT_FOUND", unsupported: true },
  // 구 데몬(0.1.49)이 실제로 보내는 응답.
  { code: "INVALID_ARGUMENT", message: 'unknown method "mission.run.save_status"', unsupported: true },
  { code: "INVALID_ARGUMENT", message: "bad run id", unsupported: false },
  { code: "TIMEOUT", unsupported: false },
])("저장 상태 조회 오류 $code $message에 맞게 자동 조회를 조절한다", async ({ unsupported, ...error }) => {
  const previous = getMissionClient();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const read = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ pending: null });
  Object.assign(client, { missionRunSaveStatus: read });
  try {
    show(run("running", null), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T14:35:00.000Z" }]);
    await act(async () => { await Promise.resolve(); });
    expect(ui!.container.textContent).toContain(unsupported
      ? "저장 재시도 요청을 지원하지 않습니다" : "자동으로 다시 확인합니다");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(read).toHaveBeenCalledTimes(unsupported ? 1 : 2);
    expect(ui!.container.querySelector("[data-testid=run-retry-save]")).toBeNull();
    expect(ui!.container.textContent).not.toContain("자동으로 다시 확인합니다");
  } finally {
    act(() => setMissionClient(previous));
    client.dispose();
  }
});

it("결과 저장만 재시도하고 데몬의 완료 응답 뒤 작업 상태를 다시 읽는다", async () => {
  const previous = getMissionClient();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const { syncMission } = useMissionStore.getState();
  const sync = vi.fn().mockResolvedValue(undefined);
  useMissionStore.setState({ syncMission: sync });
  const pending = {
    ticket: "save-3", failures: 3, reason: "revision_conflict", journaled: true,
    stage: "file_receipt", reserved_retry: true,
    requested: false, retry_after_ms: 500,
  };
  const requested = { pending: { ...pending, requested: true, retry_after_ms: 0 } };
  const read = vi.fn().mockResolvedValue({ pending });
  const retry = vi.fn().mockResolvedValue(requested);
  const control = vi.fn();
  Object.assign(client, { missionRunSaveStatus: read, missionRunRetrySave: retry, missionTaskControl: control });
  try {
    show(run("running", null), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T14:35:00.000Z" }]);
    await act(async () => { await Promise.resolve(); });
    expect(ui!.container.textContent).toContain("저장 실패 3회 · 최근 원인은 동시 변경 충돌입니다.");
    expect(ui!.container.textContent).toContain("복구 기록을 별도 파일에 보관했습니다");
    expect(ui!.container.textContent).toContain("다른 변경과 겹치지 않게");
    const button = () => ui!.container.querySelector<HTMLButtonElement>("[data-testid=run-retry-save]");
    read.mockResolvedValue(requested);
    click(button());
    await act(async () => { await Promise.resolve(); });
    expect(retry).toHaveBeenCalledWith({ mission_id: "m1", run_id: "r1", ticket: "save-3" });
    expect(button()?.disabled).toBe(true);
    expect(sync).not.toHaveBeenCalled();
    read.mockResolvedValue({ pending: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(sync).toHaveBeenCalledWith("m1");
    expect(button()).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally {
    useMissionStore.setState({ syncMission });
    act(() => setMissionClient(previous));
    client.dispose();
  }
});

it("끝난 실행에는 보이지 않는다", () => {
  expect(show(run("succeeded", "2026-12-21T14:31:23.840Z"), [exec("exited")])).toBeNull();
});

it("목록용 표시는 프로세스가 끝난 지 1분이 넘은 실행에만 나오고, 연결이 끊기면 말하지 않는다", () => {
  const mark = (ended_at: string) => {
    ui?.unmount();
    useMissionStore.setState({ runs: { r1: run("running", null) }, execs: { x1: { ...exec("exited"), exit_code: 0, ended_at } as ExecRecord } });
    ui = renderUi(<p>실행 중<StalledMark runId="r1" /></p>);
    return ui.container.textContent;
  };
  expect(mark("2026-12-21T14:39:30.000Z")).toBe("실행 중");
  expect(mark("2026-12-21T12:25:00.000Z")).toBe("실행 중 · 결과 저장 지연");
  const before = useMissionConnectionStore.getState().status;
  useMissionConnectionStore.setState({ status: "disconnected" });
  expect(mark("2026-12-21T12:25:00.000Z")).toBe("실행 중");
  useMissionConnectionStore.setState({ status: before });
});
