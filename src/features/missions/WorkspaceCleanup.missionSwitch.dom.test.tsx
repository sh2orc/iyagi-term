import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { WorkspaceCleanupResult } from "../../generated/WorkspaceCleanupResult";
import { t } from "../../i18n";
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

it("재시도 확인창을 열고 취소할 때 남긴 경로 40행을 다시 그리지 않고 새 결과는 반영한다", async () => {
  let rows = 0;
  const kept = Array.from({ length: 40 }, (_, i) => ({
    path: `/workspaces/${i}`,
    get reason() { rows++; return "deferred"; },
  }));
  const filter = vi.spyOn(kept, "filter");
  const sort = vi.spyOn(kept, "sort");
  const workspaceCleanup = vi.fn()
    .mockResolvedValueOnce({ removed: 1, freed_bytes: "1024", kept })
    .mockResolvedValueOnce({ removed: 40, freed_bytes: "4096", kept: [] });
  setMissionClient({ workspaceCleanup } as unknown as DaemonClient);
  renderMission("mission-a");
  click("workspace-cleanup-button");
  await act(async () => click("workspace-cleanup-ok"));
  const items = () => container.querySelectorAll('[data-testid="workspace-kept-item"]');
  expect(items()).toHaveLength(40);
  expect(rows).toBe(40);
  rows = 0;
  click("workspace-cleanup-button");
  click("workspace-cleanup-cancel");
  expect(items()).toHaveLength(40);
  expect(filter).not.toHaveBeenCalled();
  expect(sort).not.toHaveBeenCalled();
  expect(rows).toBe(0);
  click("workspace-cleanup-button");
  await act(async () => click("workspace-cleanup-ok"));
  expect(items()).toHaveLength(0);
});

describe("cleanup confirmation focus", () => {
  it("정리 확인창에서 Tab과 Shift+Tab은 두 선택지를 순환하고 Escape는 열기 단추로 돌아간다", () => {
    renderMission("mission-a");
    const trigger = container.querySelector<HTMLButtonElement>("[data-testid='workspace-cleanup-button']")!;
    trigger.focus();
    click("workspace-cleanup-button");
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const [confirm, cancel] = dialog.querySelectorAll("button");
    const press = (key: string, shiftKey = false) => {
      const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
      act(() => { document.activeElement!.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
    };
    expect(document.activeElement).toBe(cancel);
    press("Tab");
    expect(document.activeElement).toBe(confirm);
    press("Tab", true);
    expect(document.activeElement).toBe(cancel);
    press("Escape");
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("취소에 초점이 갈 때 확인창 설명에 삭제 범위를 연결하고 Escape로 원래 단추에 돌아간다", () => {
    renderMission("mission-a");
    const trigger = container.querySelector<HTMLButtonElement>("[data-testid='workspace-cleanup-button']")!;
    trigger.focus();
    click("workspace-cleanup-button");
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const cancel = dialog.querySelector<HTMLButtonElement>("[data-testid='workspace-cleanup-cancel']")!;
    expect(document.activeElement).toBe(cancel);
    const description = document.getElementById(dialog.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toBe(t("missions.workspaceCleanup.confirmBody"));
    act(() => { cancel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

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

it("정리 중 다른 작업을 보고 돌아와도 중복 삭제를 막고 완료 결과를 표시한다", async () => {
  let finish!: (result: WorkspaceCleanupResult) => void;
  const pending = new Promise<WorkspaceCleanupResult>(resolve => { finish = resolve; });
  const workspaceCleanup = vi.fn(() => pending);
  setMissionClient({ workspaceCleanup } as unknown as DaemonClient);
  const button = () => container.querySelector<HTMLButtonElement>("[data-testid='workspace-cleanup-button']")!;
  renderMission("mission-a");
  click("workspace-cleanup-button");
  click("workspace-cleanup-ok");
  renderMission("mission-b");
  expect(button().disabled).toBe(false);
  renderMission("mission-a");
  expect.soft(button().disabled).toBe(true);
  click("workspace-cleanup-button");
  if (container.querySelector("[data-testid='workspace-cleanup-ok']")) click("workspace-cleanup-ok");
  expect.soft(workspaceCleanup).toHaveBeenCalledTimes(1);
  await act(async () => finish({ removed: 1, freed_bytes: "1024", kept: [] }));
  expect(container.querySelector("[data-testid='workspace-cleanup-result']")).not.toBeNull();
});
