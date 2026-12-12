import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { GitBranchBadge } from "./GitBranchBadge";
import type { GitBranchInfo } from "./gitBranch";
import type { SessionController } from "./sessionController";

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
