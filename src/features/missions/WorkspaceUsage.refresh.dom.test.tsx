import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { WorkspaceUsageResult } from "../../generated/WorkspaceUsageResult";
import { resetMissionClientForTests, setMissionClient } from "./clientAccess";
import { useWorkspaceUsage, type WorkspaceUsageState } from "./WorkspaceCleanup";

let root: Root | null = null;
let container: HTMLElement | null = null;
let current: WorkspaceUsageState;

function Probe(): null {
  current = useWorkspaceUsage("mission-1");
  return null;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  resetMissionClientForTests();
});

describe("workspace usage refresh", () => {
  it.each(["missing client", "synchronous exception", "rejected request"] as const)(
    "clears a previously successful result on %s",
    async (failure) => {
      const result: WorkspaceUsageResult = { missions: [], total_bytes: "123" };
      const workspaceUsage = vi.fn(() => Promise.resolve(result));
      setMissionClient({ workspaceUsage } as unknown as DaemonClient);
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => { root?.render(<Probe />); });
      expect(current.usage).toEqual(result);
      expect(workspaceUsage).toHaveBeenCalledWith({ mission_id: "mission-1" });

      if (failure === "missing client") {
        setMissionClient(null);
      } else if (failure === "synchronous exception") {
        workspaceUsage.mockImplementation(() => { throw new Error("unavailable"); });
      } else {
        workspaceUsage.mockRejectedValue(new Error("unavailable"));
      }
      await act(async () => { current.refresh(); });
      expect(current.usage).toBeNull();
    },
  );
});
