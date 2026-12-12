import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { resetMissionClientForTests, setMissionClient } from "./clientAccess";
import { checkMissionConnection, resetMissionConnectionForTests, useMissionConnectionStore } from "./missionConnection";

type Status = { controlAlive: boolean; dataAlive: boolean; generation: number; daemonOutdated: boolean };
const status = (alive: boolean, generation: number): Status => ({
  controlAlive: alive, dataAlive: alive, generation, daemonOutdated: false,
});

afterEach(() => {
  resetMissionClientForTests();
  resetMissionConnectionForTests();
});

describe("mission connection client changes", () => {
  it("checks the new client while the old client is still pending", async () => {
    let finishOld!: (value: Status) => void;
    const oldStatus = vi.fn(() => new Promise<Status>((resolve) => { finishOld = resolve; }));
    const newStatus = vi.fn(async () => status(true, 2));
    setMissionClient({ transportStatus: oldStatus } as unknown as DaemonClient);
    const oldCheck = checkMissionConnection();
    await checkMissionConnection();
    expect(oldStatus).toHaveBeenCalledTimes(1);

    setMissionClient({ transportStatus: newStatus } as unknown as DaemonClient);
    await checkMissionConnection();
    expect(newStatus).toHaveBeenCalledTimes(1);
    expect(useMissionConnectionStore.getState()).toMatchObject({ status: "connected", generation: 2 });

    finishOld(status(false, 1));
    await oldCheck;
    expect(useMissionConnectionStore.getState()).toMatchObject({ status: "connected", generation: 2 });
  });

  it("ignores an older request even if the original client is selected again", async () => {
    let first!: (value: Status) => void;
    let second!: (value: Status) => void;
    let replacement!: (value: Status) => void;
    const original = { transportStatus: vi.fn()
      .mockImplementationOnce(() => new Promise<Status>((resolve) => { first = resolve; }))
      .mockImplementationOnce(() => new Promise<Status>((resolve) => { second = resolve; })) } as unknown as DaemonClient;
    const other = { transportStatus: vi.fn(() => new Promise<Status>((resolve) => { replacement = resolve; })) } as unknown as DaemonClient;
    setMissionClient(original);
    const firstCheck = checkMissionConnection();
    setMissionClient(other);
    const otherCheck = checkMissionConnection();
    setMissionClient(original);
    const secondCheck = checkMissionConnection();

    first(status(false, 1));
    replacement(status(false, 2));
    await Promise.all([firstCheck, otherCheck]);
    expect(useMissionConnectionStore.getState().status).toBe("unknown");
    second(status(true, 3));
    await secondCheck;
    expect(useMissionConnectionStore.getState()).toMatchObject({ status: "connected", generation: 3 });
  });
});
