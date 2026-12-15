import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { WorkspaceCleanupResult } from "../../generated/WorkspaceCleanupResult";
import { resetMissionClientForTests, setMissionClient } from "./clientAccess";
import { WorkspaceCleanup } from "./WorkspaceCleanup";

let container: HTMLDivElement;
let root: Root;

function renderMission(id: string): void {
  act(() => root.render(<WorkspaceCleanup missionId={id} variant="suggest" entry={{
    mission_id: id, workspaces: 1, bytes: "1024", cleanable: true, blocked_reason: null,
  }} />));
}

function click(testId: string): void {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  expect(button).not.toBeNull();
  act(() => button!.click());
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetMissionClientForTests();
});

describe("workspace cleanup when switching missions", () => {
  it("does not carry an open cleanup confirmation to the next mission", () => {
    renderMission("mission-a");
    click("workspace-cleanup-button");
    expect(container.querySelector("[data-testid='workspace-cleanup-confirm']")).not.toBeNull();

    renderMission("mission-b");
    expect(container.querySelector("[data-testid='workspace-cleanup-confirm']")).toBeNull();
    expect(container.querySelector("[data-testid='workspace-cleanup-button']")).not.toBeNull();
  });

  it("does not show a previous mission's late cleanup result on the new mission", async () => {
    let finish!: (result: WorkspaceCleanupResult) => void;
    const workspaceCleanup = vi.fn(() => new Promise<WorkspaceCleanupResult>((resolve) => { finish = resolve; }));
    setMissionClient({ workspaceCleanup } as unknown as DaemonClient);
    renderMission("mission-a");
    click("workspace-cleanup-button");
    click("workspace-cleanup-ok");
    expect(workspaceCleanup).toHaveBeenCalledWith(expect.objectContaining({ mission_id: "mission-a" }));

    renderMission("mission-b");
    await act(async () => { finish({ removed: 1, freed_bytes: "1024", kept: [] }); });
    expect(container.querySelector("[data-testid='workspace-cleanup-result']")).toBeNull();
    expect(container.querySelector<HTMLButtonElement>("[data-testid='workspace-cleanup-button']")?.disabled).toBe(false);
  });
});

describe("cleanup confirmation focus", () => {
  it("전체 정리가 끝나면 결과 요약으로 초점을 돌려준다", async () => {
    let finish!: (result: WorkspaceCleanupResult) => void;
    const workspaceCleanup = vi.fn(() => new Promise<WorkspaceCleanupResult>((resolve) => { finish = resolve; }));
    setMissionClient({ workspaceCleanup } as unknown as DaemonClient);
    renderMission("mission-a");
    click("workspace-cleanup-button");
    expect(document.activeElement).toBe(container.querySelector("[data-testid='workspace-cleanup-cancel']"));
    click("workspace-cleanup-ok");
    await act(async () => finish({ removed: 1, freed_bytes: "1024", kept: [] }));
    const result = container.querySelector("[data-testid='workspace-cleanup-result']");
    expect(result).not.toBeNull();
    expect(document.activeElement).toBe(result);
  });

  it("정리에 실패하면 다시 시도할 수 있는 정리 단추로 초점을 돌려준다", async () => {
    const workspaceCleanup = vi.fn(async () => { throw new Error("offline"); });
    setMissionClient({ workspaceCleanup } as unknown as DaemonClient);
    renderMission("mission-a");
    click("workspace-cleanup-button");
    click("workspace-cleanup-ok");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const trigger = container.querySelector<HTMLButtonElement>("[data-testid='workspace-cleanup-button']")!;
    expect(trigger.disabled).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });
});
