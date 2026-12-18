import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { GitBranchBadge } from "./GitBranchBadge";
import type { GitBranchInfo } from "./gitBranch";
import { SessionController, type ControllerDeps } from "./sessionController";

let host: HTMLElement;
let root: Root;
let hidden = false;
const initial = useWorkbenchStore.getState();
const lookup = vi.fn<SessionController["gitBranchForPane"]>();
const branch = (name: string): GitBranchInfo => ({ name, detached: false, top_level: "/repo" });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const pane: PaneMeta = { leafId: "remote", viewId: "view", hostId: "server", sessionId: null, workloadId: null,
    cwd: "/repo", title: "shell", phase: "live", error: null, usage: null, flowBlocked: false };
  useWorkbenchStore.setState({ panes: { remote: pane } });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.setState(initial);
  lookup.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function render() {
  await act(async () => root.render(
    <ControllerContext.Provider value={{ gitBranchForPane: lookup } as unknown as SessionController}>
      <GitBranchBadge leafId="remote" cwd="/repo" />
    </ControllerContext.Provider>,
  ));
}

function deferred() {
  let resolve!: (value: GitBranchInfo | null) => void;
  const promise = new Promise<GitBranchInfo | null>((done) => { resolve = done; });
  return { promise, resolve };
}

it("원격 브랜치 조회 실패 직후 같은 폴더를 열면 즉시 재조회해 두 창의 배지를 복구한다", async () => {
  const hostGitBranch = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(branch("main"));
  const controller = new SessionController({
    client: {} as ControllerDeps["client"],
    hosts: { get: () => ({ hostGitBranch }) } as unknown as ControllerDeps["hosts"],
    registry: { setVisibilityListener: vi.fn() } as unknown as ControllerDeps["registry"],
    platform: "darwin",
  });
  const pane = useWorkbenchStore.getState().panes.remote;
  useWorkbenchStore.setState({ panes: { remote: pane, second: { ...pane, leafId: "second", viewId: "second" } } });
  const show = (second: boolean) => act(async () => root.render(
    <ControllerContext.Provider value={controller}>
      <GitBranchBadge leafId="remote" cwd="/repo" />
      {second && <GitBranchBadge leafId="second" cwd="/repo" />}
    </ControllerContext.Provider>,
  ));
  await show(false);
  expect(hostGitBranch).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("");
  await show(true);
  expect(hostGitBranch).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe("git:maingit:main");
});

it("같은 원격 저장소의 배지 12개가 최초 조회와 4초 주기 폴링을 공유한다", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `leaf-${i}`);
  const pane = useWorkbenchStore.getState().panes.remote;
  useWorkbenchStore.setState({ panes: Object.fromEntries(ids.map(leafId => [leafId, { ...pane, leafId }])) });
  lookup.mockResolvedValue(branch("main"));
  const controller = { gitBranchForPane: lookup } as unknown as SessionController;
  const show = (visible: string[]) => act(async () => root.render(
    <ControllerContext.Provider value={controller}>
      {visible.map(id => <GitBranchBadge key={id} leafId={id} cwd="/repo" />)}
    </ControllerContext.Provider>,
  ));
  await show(ids);
  expect(host.querySelectorAll(".pane-git-branch")).toHaveLength(12);
  lookup.mockResolvedValue(branch("next"));
  await act(async () => vi.advanceTimersByTimeAsync(8000));
  expect(host.textContent).toBe("git:next".repeat(12));
  expect(lookup).toHaveBeenCalledTimes(3);
  await show(ids.slice(1));
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(lookup).toHaveBeenLastCalledWith(ids[1], "/repo");
  await show([]);
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(lookup).toHaveBeenCalledTimes(4);
});

it("다른 원격 호스트나 폴더의 브랜치 조회는 공유하지 않는다", async () => {
  const pane = useWorkbenchStore.getState().panes.remote;
  useWorkbenchStore.setState({ panes: {
    remote: pane,
    other: { ...pane, leafId: "other", hostId: "another-server" },
    sub: { ...pane, leafId: "sub", cwd: "/repo/sub" },
  } });
  lookup.mockImplementation(async id => branch(id));
  await act(async () => root.render(
    <ControllerContext.Provider value={{ gitBranchForPane: lookup } as unknown as SessionController}>
      <GitBranchBadge leafId="remote" cwd="/repo" />
      <GitBranchBadge leafId="other" cwd="/repo" />
      <GitBranchBadge leafId="sub" cwd="/repo/sub" />
    </ControllerContext.Provider>,
  ));
  expect(lookup).toHaveBeenCalledTimes(3);
  expect(host.textContent).toBe("git:remotegit:othergit:sub");
});

it("원격 조회가 오래 걸려도 중복 요청 없이 완료 후 다음 폴링을 시작한다", async () => {
  const slow = deferred();
  lookup.mockReturnValueOnce(slow.promise).mockResolvedValue(branch("next"));
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(12_000));
  expect(lookup).toHaveBeenCalledTimes(1);
  await act(async () => slow.resolve(branch("first")));
  expect(host.textContent).toBe("git:first");
  await act(async () => vi.advanceTimersByTimeAsync(3_999));
  expect(lookup).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe("git:next");
});

it("숨었다 돌아오는 동안의 낡은 결과는 버리고 최신 브랜치를 다시 조회한다", async () => {
  const slow = deferred();
  lookup.mockReturnValueOnce(slow.promise).mockResolvedValue(branch("current"));
  await render();
  hidden = true;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  hidden = false;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(lookup).toHaveBeenCalledTimes(1);
  await act(async () => slow.resolve(branch("stale")));
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe("git:current");
  expect(useWorkbenchStore.getState().panes.remote.project).toBe("/repo");
});

it("숨은 동안 완료된 조회는 표시하지 않고 돌아온 뒤 한 번만 갱신한다", async () => {
  const slow = deferred();
  lookup.mockReturnValueOnce(slow.promise).mockResolvedValue(branch("current"));
  await render();
  hidden = true;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await act(async () => slow.resolve(branch("stale")));
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  expect(host.textContent).toBe("");
  expect(lookup).toHaveBeenCalledTimes(1);
  hidden = false;
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(host.textContent).toBe("git:current");
  expect(lookup).toHaveBeenCalledTimes(2);
});
