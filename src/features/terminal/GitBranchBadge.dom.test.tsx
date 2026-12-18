import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { tauriIpcAdapter } from "../bridge/ipc";
import { GitBranchBadge } from "./GitBranchBadge";
import type { GitBranchInfo } from "./gitBranch";

const main = { name: "main", detached: false, top_level: "/repo" };
const detached = { name: "abcdef0", detached: true, top_level: "/other" };
const detachedBadge = () => t("terminal.git.detachedBadge", { branch: detached.name });
let host: HTMLElement;
let root: Root;
let hidden = false;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout", "Date"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  host = document.createElement("div");
  root = createRoot(host);
  const panes: Record<string, PaneMeta> = {};
  for (const id of ["a", "b", "c"]) {
    panes[id] = { leafId: id, viewId: id, sessionId: null, workloadId: null, cwd: "/repo", title: "shell",
      phase: "starting", usage: null, error: null, flowBlocked: false };
  }
  useWorkbenchStore.setState({ panes });
});

afterEach(() => {
  act(() => root.unmount());
  useWorkbenchStore.setState({ panes: {} });
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function render(...paths: Array<[string, string | null]>) {
  await act(async () => root.render(
    <StrictMode>
      {paths.map(([id, cwd]) => <GitBranchBadge key={id} leafId={id} cwd={cwd} />)}
    </StrictMode>,
  ));
}

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const badges = () => Array.from(host.querySelectorAll(".pane-git-branch"), (el) => el.textContent);
const project = (id: string) => useWorkbenchStore.getState().panes[id].project ?? null;

describe("split pane Git branch badges", () => {
  it("같은 이름의 브랜치와 분리된 HEAD를 툴팁 없이 구분하고 브랜치 복귀를 표시한다", async () => {
    const named = { ...detached, detached: false };
    vi.spyOn(tauriIpcAdapter, "invoke")
      .mockResolvedValueOnce(named).mockResolvedValueOnce(detached).mockResolvedValue(named);
    await render(["a", "/other"]);
    expect(badges()).toEqual(["git:abcdef0"]);
    await tick(4_000);
    expect(badges()).not.toEqual(["git:abcdef0"]);
    expect(badges()).toEqual([detachedBadge()]);
    expect(badges()[0]).toContain(detached.name);
    await tick(4_000);
    expect(badges()).toEqual(["git:abcdef0"]);
  });

  it("stops watching visibility when a pending lookup finishes without a badge", async () => {
    let finish!: (value: GitBranchInfo) => void;
    const slow = new Promise<GitBranchInfo>(resolve => { finish = resolve; });
    const invoke = vi.spyOn(tauriIpcAdapter, "invoke").mockReturnValueOnce(slow).mockResolvedValue(main);
    await render(["a", "/repo"]);
    await render();
    await act(async () => finish(main));
    document.dispatchEvent(new Event("visibilitychange"));
    await tick(8_000);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("discards a stale lookup when the app was hidden between badge mounts", async () => {
    let finish!: (value: GitBranchInfo) => void;
    const slow = new Promise<GitBranchInfo>(resolve => { finish = resolve; });
    const invoke = vi.spyOn(tauriIpcAdapter, "invoke").mockReturnValueOnce(slow).mockResolvedValue(main);
    await render(["a", "/repo"]);
    await render();
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await render(["b", "/repo"]);
    await act(async () => finish({ ...main, name: "old-branch" }));
    expect(badges()).toEqual(["git:main"]);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each(["hidden", "visible"])("discards a pre-hide lookup completed while %s and shares one fresh lookup", async (phase) => {
    let finish!: (value: GitBranchInfo) => void;
    const slow = new Promise<GitBranchInfo>((resolve) => { finish = resolve; });
    const invoke = vi.spyOn(tauriIpcAdapter, "invoke").mockReturnValueOnce(slow).mockResolvedValue(main);
    await render(["a", "/repo"], ["b", "/repo"]);
    hidden = true;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    if (phase === "hidden") {
      await act(async () => finish(detached));
      expect(badges()).toEqual([]);
      expect(project("a")).toBeNull();
    }
    expect(invoke).toHaveBeenCalledTimes(1);
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    if (phase === "visible") {
      expect(invoke).toHaveBeenCalledTimes(1);
      await act(async () => finish(detached));
    }
    expect(badges()).toEqual(["git:main", "git:main"]);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("shares a slow lookup, reuses a fresh result, and refreshes all panes at expiry and on the next poll", async () => {
    let finish!: (value: GitBranchInfo) => void;
    const slow = new Promise<GitBranchInfo>((resolve) => { finish = resolve; });
    const invoke = vi.spyOn(tauriIpcAdapter, "invoke").mockReturnValueOnce(slow).mockResolvedValue(main);
    await render(["a", "/repo"], ["b", "/repo"]);
    await tick(8_000);
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => finish(main));
    expect(badges()).toEqual(["git:main", "git:main"]);

    await tick(4_000);
    expect(invoke).toHaveBeenCalledTimes(2);
    await tick(2_999);
    await render(["a", "/repo"], ["b", "/repo"], ["c", "/repo"]);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(badges()).toHaveLength(3);
    await render(["a", "/repo"], ["b", "/repo"]);
    await tick(1);
    invoke.mockResolvedValue(detached);
    await render(["a", "/repo"], ["b", "/repo"], ["c", "/repo"]);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(badges()).toEqual(Array(3).fill(detachedBadge()));
    expect([project("a"), project("b"), project("c")]).toEqual(Array(3).fill("/other"));
    await tick(4_000);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("shares a non-repository result, clears badges on failure, and retries a failed lookup", async () => {
    const invoke = vi.spyOn(tauriIpcAdapter, "invoke").mockResolvedValueOnce(null).mockResolvedValue(main);
    await render(["a", "/repo"]);
    await render(["a", "/repo"], ["b", "/repo"]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(badges()).toEqual([]);
    await tick(4_000);
    expect(badges()).toEqual(["git:main", "git:main"]);
    invoke.mockRejectedValueOnce(new Error("Git unavailable"));
    await tick(4_000);
    expect(badges()).toEqual([]);
    expect([project("a"), project("b")]).toEqual([null, null]);
    await render(["a", "/repo"], ["b", "/repo"], ["c", "/repo"]);
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(badges()).toEqual(Array(3).fill("git:main"));
    invoke.mockRejectedValueOnce(new Error("Git unavailable"));
    await tick(4_000);
    expect(badges()).toEqual([]);
    await tick(4_000);
    expect(badges()).toEqual(Array(3).fill("git:main"));
  });

  it("routes a late result only to panes still watching its cwd", async () => {
    let finish!: (value: GitBranchInfo) => void;
    const slow = new Promise<GitBranchInfo>((resolve) => { finish = resolve; });
    const invoke = vi.spyOn(tauriIpcAdapter, "invoke")
      .mockResolvedValueOnce(main).mockReturnValueOnce(slow).mockResolvedValueOnce(detached);
    await render(["a", "/repo"], ["b", "/repo"]);
    await tick(4_000);
    await render(["a", "/other"], ["b", "/repo"]);
    expect(invoke).toHaveBeenLastCalledWith("system_git_branch", { cwd: "/other" });
    await act(async () => finish({ ...main, name: "release" }));
    expect(badges()).toEqual([detachedBadge(), "git:release"]);
    expect([project("a"), project("b")]).toEqual(["/other", "/repo"]);
    await render(["a", null]);
    await tick(8_000);
    expect(project("a")).toBeNull();
    expect(badges()).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("waits while hidden, refreshes once on visibility, and drops the cache after the last pane leaves", async () => {
    const invoke = vi.spyOn(tauriIpcAdapter, "invoke").mockResolvedValue(main);
    hidden = true;
    await render(["a", "/repo"], ["b", "/repo"]);
    await tick(8_000);
    expect(invoke).not.toHaveBeenCalled();
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(invoke).toHaveBeenCalledTimes(1);
    hidden = true;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await tick(8_000);
    expect(invoke).toHaveBeenCalledTimes(1);
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(invoke).toHaveBeenCalledTimes(2);
    await render();
    invoke.mockResolvedValue(detached);
    await render(["a", "/repo"]);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(badges()).toEqual([detachedBadge()]);
  });
});
