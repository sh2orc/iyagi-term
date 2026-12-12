import { afterEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import { resetMissionStoreForTests, startMissionSync, useMissionStore, type MissionSyncClient } from "./store";

afterEach(resetMissionStoreForTests);

it("keeps the previous snapshot and allows retry when a page cursor stops advancing", async () => {
  const mission = { id: "m1", revision: "2", title: "Saved" } as Mission;
  useMissionStore.setState({ missions: { m1: mission } });
  const page = (title: string, next_cursor: string | null) => ({
    snapshot_id: "snapshot", mission_id: "m1", at_seq: "4", revision: "3",
    entities: [{ kind: "mission", value: { ...mission, revision: "3", title } }],
    next_cursor, expires_at: "2026-01-01T00:00:00Z",
  });
  const missionSnapshot = vi.fn()
    .mockResolvedValueOnce(page("Partial", "0"))
    .mockResolvedValueOnce(page("Partial", "0"))
    .mockResolvedValueOnce(page("Fresh", null));
  const client = { missionSnapshot, events: { subscribe: () => ({ dispose() {} }) } } as unknown as MissionSyncClient;
  const stop = startMissionSync(client);
  try {
    await useMissionStore.getState().syncMission("m1");
    expect(missionSnapshot).toHaveBeenCalledTimes(2);
    expect(useMissionStore.getState().missions.m1.title).toBe("Saved");
    expect(useMissionStore.getState().sync.m1).toMatchObject({ loading: false, error: "Mission snapshot cursor repeated" });

    await useMissionStore.getState().syncMission("m1");
    expect(missionSnapshot).toHaveBeenCalledTimes(3);
    expect(useMissionStore.getState().missions.m1.title).toBe("Fresh");
    expect(useMissionStore.getState().sync.m1).toMatchObject({ loading: false, error: null });
  } finally {
    stop();
  }
});
