/** 멈춘 데몬은 소켓을 열어 둔 채 답하지 않는다 — 브리지는 계속 연결됨이라 답을 따로 확인한다. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ tauri: true, ask: vi.fn<(args: { id: string; method: string }) => Promise<unknown>>() }));

vi.mock("../bridge/ipc", () => ({
  isTauri: () => bridge.tauri,
  tauriIpcAdapter: {
    invoke: (command: string, args: { id: string; method: string }) =>
      command === "bridge_rpc" ? bridge.ask(args) : Promise.resolve({ control_alive: true, daemon_outdated: false }),
    channel: () => ({}),
  },
}));

import { resetMissionClientForTests, setMissionClient } from "../missions/clientAccess";
import { checkMissionConnection, observeMissionConnection, resetMissionConnectionForTests, useMissionConnectionStore } from "../missions/missionConnection";
import type { DaemonClient } from "./client";
import { lastTransportStatus, publishTransportStatus, resetTransportFeedForTests } from "./transportFeed";

const DEADLINE = { code: "BUSY", message: "rpc timed out", retryable: true, details: { reason_code: "rpc_deadline" } };
/** 브리지와 같은 5초 제한: 멈춘 동안의 요청은 5초 뒤 시간초과, 그 전에 깨어나면 답을 받는다. */
const frozen = () => {
  let wake!: () => void;
  const awake = new Promise<void>((resolve) => { wake = resolve; });
  bridge.ask.mockImplementation(() => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(DEADLINE), 5000);
    void awake.then(() => { clearTimeout(timer); resolve({}); });
  }));
  return () => { bridge.ask.mockImplementation(async () => ({})); wake(); };
};
/** 세션 제어기의 점검: 2초마다 브리지가 본 상태를 알린다. */
const watch = async (seconds: number, connected = true) => {
  for (let i = 0; i < seconds / 2; i += 1) {
    publishTransportStatus({ connected, generation: 1 });
    await vi.advanceTimersByTimeAsync(2000);
  }
};

beforeEach(() => {
  vi.useFakeTimers();
  bridge.tauri = true;
  bridge.ask.mockReset().mockImplementation(async () => ({}));
});
afterEach(() => {
  resetTransportFeedForTests();
  resetMissionConnectionForTests();
  resetMissionClientForTests();
  vi.useRealTimers();
});

it("답하는 데몬에는 10초에 한 번만 묻고 연결됨으로 둔다", async () => {
  await watch(60);
  expect(lastTransportStatus()).toEqual({ connected: true, generation: 1 });
  expect(bridge.ask).toHaveBeenCalledTimes(5);
  const ids = bridge.ask.mock.calls.map(([args]) => args.id);
  expect(new Set(ids).size).toBe(ids.length);
});

it("소켓이 열린 채 답이 없으면 끊김으로 알리고, 다시 답하면 같은 연결로 돌아온다", async () => {
  await watch(10);
  const wake = frozen();
  await watch(24);
  expect(lastTransportStatus()).toEqual({ connected: false, generation: 1 });
  await watch(30);
  expect(lastTransportStatus()?.connected).toBe(false);
  // 멈춘 데몬 앞에 요청을 쌓지 않는다: 한 번에 하나씩, 5초 제한을 기다린 뒤에만 묻는다.
  expect(bridge.ask.mock.calls.length).toBeLessThanOrEqual(11);
  wake();
  await watch(4);
  expect(lastTransportStatus()).toEqual({ connected: true, generation: 1 });
});

it("한 번 늦은 답은 끊김으로 보지 않는다", async () => {
  await watch(10);
  bridge.ask.mockImplementationOnce(() => new Promise((_, reject) => { setTimeout(() => reject(DEADLINE), 5000); }));
  const seen: boolean[] = [];
  for (let i = 0; i < 15; i += 1) {
    await watch(2);
    seen.push(lastTransportStatus()!.connected);
  }
  expect(seen).not.toContain(false);
});

it.each([
  ["데몬이 직접 거절한 BUSY", { code: "BUSY", details: { reason_code: "pending_budget" } }],
  ["모르는 메서드", { code: "METHOD_NOT_FOUND" }],
  ["닫힌 연결", { code: "DAEMON_UNAVAILABLE" }],
  ["내용 없는 오류", null],
])("%s은 무응답이 아니다", async (_, error) => {
  bridge.ask.mockImplementation(() => Promise.reject(error));
  await watch(60);
  expect(lastTransportStatus()?.connected).toBe(true);
});

it("멈췄던 데몬의 연결이 닫혔다가 다시 붙으면 이전 무응답을 이어받지 않는다", async () => {
  await watch(10);
  frozen();
  await watch(24);
  expect(lastTransportStatus()?.connected).toBe(false);
  bridge.ask.mockImplementation(async () => ({}));
  await watch(12, false);
  await watch(4);
  expect(lastTransportStatus()?.connected).toBe(true);
});

it("AI 작업 화면이 연결을 직접 확인해도 멈춘 데몬을 연결됨으로 되돌리지 않고, 깨어나면 한 번만 다시 읽게 한다", async () => {
  setMissionClient({ transportStatus: async () => ({ controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false }) } as unknown as DaemonClient);
  const stop = observeMissionConnection();
  await watch(10);
  const wake = frozen();
  await watch(24);
  expect(useMissionConnectionStore.getState()).toMatchObject({ status: "disconnected", reconnects: 0 });
  await checkMissionConnection();
  expect(useMissionConnectionStore.getState()).toMatchObject({ status: "disconnected", reconnects: 0 });
  wake();
  await watch(4);
  expect(useMissionConnectionStore.getState()).toMatchObject({ status: "connected", reconnects: 1 });
  stop();
});

it("Tauri 밖에서는 묻지 않는다", async () => {
  bridge.tauri = false;
  await watch(60);
  expect(bridge.ask).not.toHaveBeenCalled();
  expect(lastTransportStatus()?.connected).toBe(true);
});
