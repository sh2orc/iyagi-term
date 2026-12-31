import { act } from "react";
import { expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { requestNewMission } from "./entryPoints";
import { MissionCreateSidebar } from "./MissionCreateSidebar";
import { flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";

it("작성 패널을 닫거나 언마운트하면 visualViewport의 resize·scroll 구독을 해제한다", async () => {
  const previous = useWorkbenchStore.getState();
  resetAllMissionState();
  installMockClient();
  useWorkbenchStore.setState({ page: "terminal", missionProtocol: 1, missionCreate: null });
  const viewport = Object.assign(new EventTarget(), { height: 667, offsetTop: 0, scale: 1 });
  const add = vi.spyOn(viewport, "addEventListener");
  const remove = vi.spyOn(viewport, "removeEventListener");
  vi.stubGlobal("visualViewport", viewport);
  const view = renderUi(<MissionCreateSidebar />);
  let unmounted = false;
  try {
    for (const exit of ["close", "unmount"]) {
      add.mockClear();
      remove.mockClear();
      act(() => { requestNewMission(); });
      await flushAsync(2);
      expect(add.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(["resize", "scroll"]));
      if (exit === "close") act(() => useWorkbenchStore.getState().closeMissionCreate());
      else {
        view.unmount();
        unmounted = true;
      }
      for (const [type, listener] of add.mock.calls) expect(remove).toHaveBeenCalledWith(type, listener);
    }
  } finally {
    if (!unmounted) view.unmount();
    vi.unstubAllGlobals();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("새 AI 작업 명령으로 열린 작성 패널에 돌아오면 초안을 유지하고 목표 입력에 초점을 둔다", async () => {
  const previous = useWorkbenchStore.getState();
  resetAllMissionState();
  installMockClient();
  useWorkbenchStore.setState({ page: "terminal", missionProtocol: 1, missionCreate: null });
  const terminal = document.body.appendChild(document.createElement("textarea"));
  const view = renderUi(<MissionCreateSidebar />);
  try {
    act(() => { requestNewMission(); });
    await flushAsync(2);
    const goal = view.container.querySelector<HTMLTextAreaElement>('[data-testid="create-goal"]')!;
    expect(document.activeElement).toBe(goal);
    setValue(goal, "진행 중인 초안");
    terminal.focus();
    expect(document.activeElement).toBe(terminal);

    act(() => { requestNewMission(); });
    expect(document.activeElement).toBe(goal);
    expect(goal.value).toBe("진행 중인 초안");
    pressKey(goal, "Escape");
    expect(useWorkbenchStore.getState().missionCreate).toBeNull();
  } finally {
    view.unmount();
    terminal.remove();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it.each([
  ["terminal", "", true], ["terminal", "/work/chosen", true], ["fleet", "/work/chosen", false],
] as const)("터미널의 폴더를 알기 전에 쓴 초안만 그 터미널에서 이어 쓴다 (%s에서 연 초안, 고른 폴더 '%s')", async (from, chosen, moves) => {
  const previous = useWorkbenchStore.getState();
  resetAllMissionState();
  installMockClient();
  const show = (activeTabId: string, cwd: string | null) =>
    useWorkbenchStore.setState({ activeTabId, focusedLeafId: "a", panes: { a: { leafId: "a", hostId: "local", cwd } } as never });
  useWorkbenchStore.setState({ page: "terminal", missionProtocol: 1, missionCreate: null, tabs: [
    { id: "terminal", title: "t", kind: "terminal", root: { kind: "leaf", id: "a", hostId: "local" } }, { id: "fleet", title: "f", kind: "fleet" },
  ] as never });
  const view = renderUi(<MissionCreateSidebar />);
  const values = () => ["create-goal", "create-repo"].map(id => view.container.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!.value);
  const open = async () => { act(() => { requestNewMission(); }); await flushAsync(8); return values(); };
  const close = () => act(() => useWorkbenchStore.getState().closeMissionCreate());
  try {
    show(from, null);
    await open();
    setValue(view.container.querySelector<HTMLTextAreaElement>('[data-testid="create-goal"]')!, "로그인 개선");
    if (chosen) setValue(view.container.querySelector<HTMLInputElement>('[data-testid="create-repo"]')!, chosen);
    close();
    show("terminal", "/work/app");
    expect(await open()).toEqual(moves ? ["로그인 개선", chosen || "/work/app"] : ["", "/work/app"]);
    close();
    show("fleet", null);
    // 옮긴 초안은 두 벌로 남지 않는다.
    expect(await open()).toEqual(moves ? ["", ""] : ["로그인 개선", chosen]);
  } finally {
    view.unmount();
    resetAllMissionState();
    useWorkbenchStore.setState(previous, true);
  }
});
