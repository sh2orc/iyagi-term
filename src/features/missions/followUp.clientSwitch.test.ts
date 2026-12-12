import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { Mission } from "../../generated/Mission";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { resetMissionClientForTests, setMissionClient } from "./clientAccess";
import { readArtifactText } from "./bodyCache";
import { openNewMissionFrom } from "./followUp";

vi.mock("./bodyCache", () => ({ readArtifactText: vi.fn() }));

const firstClient = {} as DaemonClient;
const secondClient = {} as DaemonClient;
const mission = {
  id: "mission-a", title: "Original", repository_path: "/repo/a",
  goal_ref: { id: "goal-a", bytes: "4", sha256: "hash", media_type: "text/plain" },
} as unknown as Mission;

beforeEach(() => {
  vi.mocked(readArtifactText).mockReset();
  resetMissionClientForTests();
  useWorkbenchStore.setState({ page: "terminal", modal: null, missionCreate: null, activeTabId: null });
});

afterEach(() => {
  resetMissionClientForTests();
  useWorkbenchStore.setState({ modal: null, missionCreate: null });
});

describe("follow-up when the mission client changes", () => {
  it.each([false, true])("does not open an old goal after a client switch (original restored: %s)", async (restore) => {
    let finish!: (text: string) => void;
    vi.mocked(readArtifactText).mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    setMissionClient(firstClient);
    const pending = openNewMissionFrom(mission, "follow-up");
    expect(readArtifactText).toHaveBeenCalledWith(firstClient, "goal-a", 4);
    setMissionClient(secondClient);
    if (restore) setMissionClient(firstClient);
    finish("old goal");
    await pending;
    expect(useWorkbenchStore.getState().missionCreate).toBeNull();
  });

  it("opens the selected follow-up when the client remains unchanged", async () => {
    vi.mocked(readArtifactText).mockResolvedValueOnce("original goal");
    setMissionClient(firstClient);
    await openNewMissionFrom(mission, "follow-up");
    expect(useWorkbenchStore.getState().missionCreate).toMatchObject({
      repositoryPath: "/repo/a", followUpOf: "mission-a",
    });
  });
});
