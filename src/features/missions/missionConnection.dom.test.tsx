/**
 * mission 화면의 연결 상태(05 §10)는 따로 폴링하지 않고 세션 제어기의 전송 점검
 * 결과(daemon/transportFeed)를 받는다. 처음 붙을 때 아직 관찰이 없으면 한 번만
 * 직접 읽는다.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DaemonClient } from "../daemon/client";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { resetMissionClientForTests, setMissionClient } from "./clientAccess";
import { checkMissionConnection, resetMissionConnectionForTests, useMissionConnection, useMissionConnectionStore } from "./missionConnection";

let root: Root | null = null;
let container: HTMLElement | null = null;

function Probe(): null {
  useMissionConnection();
  return null;
}

function mount(): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(<Probe />));
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.useRealTimers();
  resetTransportFeedForTests();
  resetMissionClientForTests();
  resetMissionConnectionForTests();
});

describe("useMissionConnection", () => {
  it("제어기의 관찰을 받아 반영하고 따로 타이머를 돌리지 않는다", async () => {
    vi.useFakeTimers();
    const transportStatus = vi.fn(async () => ({ controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false }));
    setMissionClient({ transportStatus } as unknown as DaemonClient);
    publishTransportStatus({ connected: true, generation: 1 });
    mount();
    expect(useMissionConnectionStore.getState().status).toBe("connected");
    expect(transportStatus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    act(() => publishTransportStatus({ connected: false, generation: null }));
    expect(useMissionConnectionStore.getState().status).toBe("disconnected");
    act(() => publishTransportStatus({ connected: true, generation: 2 }));
    expect(useMissionConnectionStore.getState()).toMatchObject({ status: "connected", generation: 2, reconnects: 1 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(transportStatus).not.toHaveBeenCalled();
  });

  it("직접 확인한 복구 상태를 다시 열 때 이전 끊김 기록으로 되돌리지 않는다", async () => {
    const transportStatus = vi.fn(async () => ({ controlAlive: true, dataAlive: true, generation: 4, daemonOutdated: false }));
    setMissionClient({ transportStatus } as unknown as DaemonClient);
    publishTransportStatus({ connected: false, generation: 3 });
    mount();
    await act(async () => { await checkMissionConnection(); });
    const recovered = { status: "connected", generation: 4, reconnects: 1 };
    expect(useMissionConnectionStore.getState()).toMatchObject(recovered);

    act(() => root?.render(null));
    act(() => root?.render(<Probe />));
    expect(useMissionConnectionStore.getState()).toMatchObject(recovered);
    act(() => publishTransportStatus({ connected: true, generation: 4 }));
    expect(useMissionConnectionStore.getState()).toMatchObject(recovered);

    act(() => root?.render(null));
    publishTransportStatus({ connected: false, generation: 4 });
    act(() => root?.render(<Probe />));
    expect(useMissionConnectionStore.getState().status).toBe("disconnected");
    expect(transportStatus).toHaveBeenCalledTimes(1);
  });

  it("아직 관찰이 없으면 처음 한 번만 직접 읽는다", async () => {
    const transportStatus = vi.fn(async () => ({ controlAlive: true, dataAlive: false, generation: 3, daemonOutdated: false }));
    setMissionClient({ transportStatus } as unknown as DaemonClient);
    mount();
    await act(async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    });
    expect(transportStatus).toHaveBeenCalledTimes(1);
    expect(useMissionConnectionStore.getState().status).toBe("disconnected");
  });

  it("화면을 여는 동안 재연결되면 늦게 도착한 조회 오류로 다시 오프라인이 되지 않는다", async () => {
    let fail!: (error: Error) => void;
    const transportStatus = vi.fn(() => new Promise<never>((_, reject) => { fail = reject; }));
    setMissionClient({ transportStatus } as unknown as DaemonClient);
    mount();
    expect(transportStatus).toHaveBeenCalledTimes(1);
    act(() => {
      publishTransportStatus({ connected: false, generation: 3 });
      publishTransportStatus({ connected: true, generation: 4 });
    });
    await act(async () => { fail(new Error("timeout")); });
    expect(useMissionConnectionStore.getState()).toMatchObject({ status: "connected", generation: 4, reconnects: 1 });
  });

  it("끊김이 확인된 뒤 이전 연결의 정상 응답이 와도 실제 복구 전까지 기다린다", async () => {
    const connected = { controlAlive: true, dataAlive: true, generation: 3, daemonOutdated: false };
    let finish!: (status: typeof connected) => void;
    const transportStatus = vi.fn()
      .mockImplementationOnce(() => new Promise<typeof connected>(resolve => { finish = resolve; }))
      .mockResolvedValue({ ...connected, generation: 4 });
    setMissionClient({ transportStatus } as unknown as DaemonClient);
    publishTransportStatus({ connected: true, generation: 3 });
    mount();

    const checking = checkMissionConnection();
    act(() => publishTransportStatus({ connected: false, generation: 3 }));
    await act(async () => { finish(connected); await checking; });
    expect(useMissionConnectionStore.getState()).toMatchObject({ status: "disconnected", generation: 3, reconnects: 0 });

    await act(async () => { await checkMissionConnection(); });
    expect(useMissionConnectionStore.getState()).toMatchObject({ status: "connected", generation: 4, reconnects: 1 });
  });
});
