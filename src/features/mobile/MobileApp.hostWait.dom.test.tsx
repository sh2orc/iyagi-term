import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import { MobileApp } from "./MobileApp";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: () => "android",
}));

const snapshot = async () => ({ workloads: [
  { workload_id: "work-a", session_id: "session-a", title: "one", state: "RUNNING", agent: null },
] });
const host = (id: string): HostDescriptor => ({
  host_id: id, name: id, direct_addr: "127.0.0.1:1234", color: "#123456", control_alive: true, data_alive: true,
});

it("홈 진입 시 세션과 호스트 정보를 함께 요청하고 호스트 정보보다 먼저 세션을 표시한다", async () => {
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  let finishSnapshot!: () => void;
  let finishInfo!: () => void;
  const systemSnapshot = vi.fn(() => new Promise(resolve => { finishSnapshot = () => resolve(snapshot()); }));
  const hostInfo = vi.fn(() => new Promise(resolve => {
    finishInfo = () => resolve({ mission_wait_v1: { reason: "WAIT_CONCURRENCY", active: 2, need_bytes: "536870912" } });
  }));
  const remote = { systemSnapshot, hostInfo };
  const hosts = [host("remote")];
  const manager = {
    local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
    get: (id: string) => id === "remote" ? remote : local,
    subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<MobileApp manager={manager} />));
    expect(systemSnapshot).toHaveBeenCalledOnce();
    expect(hostInfo).toHaveBeenCalledOnce();
    await act(async () => finishSnapshot());
    expect(container.querySelector(".mobile-session-open")?.textContent).toContain("one");
    expect(container.querySelector("[data-testid='mobile-host-wait']")).toBeNull();
    await act(async () => finishInfo());
    expect(container.querySelector("[data-testid='mobile-host-wait']")).not.toBeNull();
    expect(hostInfo).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    local.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
});

// AI 작업 배정이 호스트 자리를 기다리는 사유(host.info `mission_wait_v1`)를 데스크톱 팀 목록과 같은 문구로 보여 준다.
it.each(["ko", "en"] as const)("names why AI work is waiting for a host on mobile in %s", async (language) => {
  const previousLanguage = useI18nStore.getState().language;
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const clients: Record<string, object> = {
    waiting: { systemSnapshot: snapshot, hostInfo: async () => ({ mission_wait_v1: { reason: "WAIT_CONCURRENCY", active: 2, need_bytes: "536870912" } }) },
    // 붙잡은 실행이 없는 호스트, 구 데몬(host.info 없음), 조회 실패 — 모두 줄 없이 세션 목록만 보인다.
    idle: { systemSnapshot: snapshot, hostInfo: async () => ({ host_name: "idle" }) },
    old: { systemSnapshot: snapshot },
    failing: { systemSnapshot: snapshot, hostInfo: async () => { throw new Error("offline"); } },
  };
  const hosts = Object.keys(clients).map(host);
  const manager = {
    local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", ...Object.keys(clients)],
    get: (id: string) => clients[id] ?? local,
    subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => useI18nStore.setState({ language }));
    await act(async () => root.render(<MobileApp manager={manager} />));
    await act(async () => {});
    const cards = [...container.querySelectorAll(".mobile-host-card")];
    expect(cards.map((card) => card.querySelector("[data-testid='mobile-host-wait']")?.textContent ?? null)).toEqual([
      t("mobile.missionWait", { reason: t("monitor.queue.concurrency", { count: 2 }) }), null, null, null,
    ]);
    expect(cards.map((card) => card.querySelectorAll(".mobile-session-open").length)).toEqual([1, 1, 1, 1]);
    expect(container.querySelector("[role='alert']")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    act(() => useI18nStore.setState({ language: previousLanguage }));
    local.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
});
