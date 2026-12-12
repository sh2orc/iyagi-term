import { afterEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import { listAllMissions, resetMissionStoreForTests, startMissionSync, useMissionStore, type MissionSyncClient } from "./store";

afterEach(resetMissionStoreForTests);

it("rejects a cursor cycle without looping, then permits a fresh paginated request", async () => {
  const mission = { id: "m1", revision: "1", title: "Existing" } as Mission;
  const missionList = vi.fn()
    .mockResolvedValueOnce({ items: [mission], next_cursor: "a" })
    .mockResolvedValueOnce({ items: [], next_cursor: "b" })
    .mockResolvedValueOnce({ items: [], next_cursor: "a" })
    .mockResolvedValueOnce({ items: [mission], next_cursor: "a" })
    .mockResolvedValueOnce({ items: [], next_cursor: null });
  const client = { missionList };
  await expect(listAllMissions(client, false)).rejects.toThrow("Mission list cursor repeated");
  expect(missionList).toHaveBeenCalledTimes(3);
  await expect(listAllMissions(client, false)).resolves.toEqual([mission]);
  expect(missionList).toHaveBeenCalledTimes(5);
});

it("keeps the previous summaries when a refresh receives a repeated cursor", async () => {
  const mission = { id: "m1", revision: "2", title: "Saved" } as Mission;
  useMissionStore.setState({ missions: { m1: mission } });
  const missionList = vi.fn()
    .mockResolvedValueOnce({ items: [{ ...mission, revision: "3", title: "Partial" }], next_cursor: "a" })
    .mockResolvedValueOnce({ items: [], next_cursor: "a" })
    .mockResolvedValueOnce({ items: [{ ...mission, revision: "4", title: "Fresh" }], next_cursor: null });
  const stop = startMissionSync({ missionList, events: { subscribe: () => ({ dispose() {} }) } } as unknown as MissionSyncClient);
  try {
    await expect(useMissionStore.getState().refreshSummaries()).resolves.toBe(false);
    expect(useMissionStore.getState().missions.m1.title).toBe("Saved");
    await expect(useMissionStore.getState().refreshSummaries()).resolves.toBe(true);
    expect(useMissionStore.getState().missions.m1.title).toBe("Fresh");
  } finally {
    stop();
  }
});
