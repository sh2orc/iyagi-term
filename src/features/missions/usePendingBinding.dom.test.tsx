import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { setMissionClient } from "./clientAccess";
import { useMissionConnectionStore } from "./missionConnection";
import { useMissionStore } from "./store";
import { compatibleBinding, fakeMission, fakeTask, flushAsync, installMockClient, renderUi, type RenderHandle } from "./testSupport";
import { useBindingCatalog } from "./usePendingBinding";

let ui: RenderHandle | null = null;
afterEach(() => {
  ui?.unmount();
  ui = null;
});

/** 저장소 변경 한 번에 컴포넌트 함수가 몇 번 실행되는지 센다. */
function rendersPerStoreChange(withCatalog: boolean): number {
  setMissionClient(null);
  let renders = 0;
  function Probe() {
    renders++;
    useMissionStore(s => s.tasks);
    if (withCatalog) useBindingCatalog(["binding-1"]);
    return null;
  }
  ui = renderUi(<Probe />);
  const before = renders;
  const task = fakeTask(fakeMission().id, "ready");
  act(() => useMissionStore.setState(s => ({ tasks: { ...s.tasks, [task.id]: task } })));
  return renders - before;
}

it("저장소 변경 한 번은 훅이 없는 컴포넌트를 한 번 그린다", () => {
  expect(rendersPerStoreChange(false)).toBe(1);
});

it("클라이언트가 없으면 모델 조회 훅이 추가 렌더를 만들지 않는다", () => {
  expect(rendersPerStoreChange(true)).toBe(1);
});

it.each(["재연결", "연결 세대 변경", "클라이언트 재등록"] as const)("같은 클라이언트의 %s 후 이전 응답이 새 모델을 덮어쓰지 않는다", async mode => {
  const original = useMissionConnectionStore.getState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const binding = { ...compatibleBinding(), model_id: "old-model" };
  let finish!: () => void;
  const list = vi.spyOn(client, "bindingList")
    .mockResolvedValueOnce({ bindings: [binding] })
    .mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ bindings: [{ ...binding, model_id: "late-model" }] });
    }))
    .mockResolvedValueOnce({ bindings: [{ ...binding, model_id: "current-model" }] });
  function Probe() {
    const { models, retry } = useBindingCatalog([binding.id]);
    return <button onClick={retry}>{models?.get(binding.id)?.model_id ?? "waiting"}</button>;
  }
  try {
    useMissionConnectionStore.setState({ status: "connected", reconnects: 0 });
    const view = renderUi(<Probe />);
    ui = view;
    await flushAsync();
    expect(view.container.textContent).toBe("old-model");
    act(() => view.container.querySelector("button")!.click());
    expect(list).toHaveBeenCalledTimes(2);
    if (mode === "재연결") {
      act(() => useMissionConnectionStore.setState({ status: "disconnected" }));
      expect(view.container.textContent).toBe("waiting");
      expect(list).toHaveBeenCalledTimes(2);
      act(() => useMissionConnectionStore.setState({ status: "connected", reconnects: 1 }));
    } else if (mode === "연결 세대 변경") {
      act(() => useMissionConnectionStore.setState({ reconnects: 1 }));
    } else {
      act(() => {
        setMissionClient(null);
        setMissionClient(client);
      });
    }
    await flushAsync();
    expect(list).toHaveBeenCalledTimes(3);
    expect(view.container.textContent).toBe("current-model");
    await act(async () => finish());
    expect(view.container.textContent).toBe("current-model");
  } finally {
    ui?.unmount();
    ui = null;
    setMissionClient(null);
    useMissionConnectionStore.setState(original);
    client.dispose();
  }
});
