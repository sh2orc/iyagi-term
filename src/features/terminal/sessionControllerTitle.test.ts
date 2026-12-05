/**
 * 동적 제목(OSC 0/2) 묶기: 에이전트 스피너는 프레임마다 제목을 바꾸고 저널 재생은 그
 * 프레임 수천 개를 한 번에 다시 보낸다. 같은 파싱 구간의 제목은 마이크로태스크 하나에서
 * 마지막 것만 store에 넣어, 모든 탭·pane 구독자를 제목 수만큼 깨우지 않는다.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type RegistryDom } from "./registry";

type TitleQueue = { queueTerminalTitle(leafId: string, title: string): void };

function pane(leafId: string): PaneMeta {
  return {
    leafId,
    viewId: `view-${leafId}`,
    sessionId: `sess-${leafId}`,
    workloadId: null,
    title: "zsh",
    cwd: null,
    phase: "live",
    error: null,
    usage: null,
    flowBlocked: false,
    agent: null,
  } as PaneMeta;
}

function controller(): SessionController {
  const registry = new TerminalRegistry({
    createTerminal: () => {
      throw new Error("not used");
    },
    createDom: (): RegistryDom => ({ className: "", parentElement: null, remove: () => undefined }),
  });
  return new SessionController({
    client: {} as unknown as DaemonClient,
    registry,
    platform: "darwin",
  });
}

let initial: ReturnType<typeof useWorkbenchStore.getState>;

beforeEach(() => {
  initial = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ panes: { a: pane("a"), b: pane("b") } });
});

afterEach(() => {
  useWorkbenchStore.setState(initial, true);
});

describe("SessionController 동적 제목", () => {
  it("한 파싱 구간의 스피너 프레임은 pane마다 마지막 제목 한 번으로 store에 들어간다", async () => {
    const queue = controller() as unknown as TitleQueue;
    let updates = 0;
    const unsubscribe = useWorkbenchStore.subscribe(() => {
      updates += 1;
    });
    const frames = ["✢", "✳", "✶", "✻", "✽"];
    for (let i = 0; i < 500; i += 1) queue.queueTerminalTitle("a", `${frames[i % frames.length]} Fix login`);
    queue.queueTerminalTitle("b", "✳ Write tests");
    // 같은 작업 안에서는 아직 넣지 않는다.
    expect(useWorkbenchStore.getState().panes.a.terminalTitle).toBeUndefined();
    await Promise.resolve();
    unsubscribe();
    expect(useWorkbenchStore.getState().panes.a.terminalTitle).toBe("✽ Fix login");
    expect(useWorkbenchStore.getState().panes.b.terminalTitle).toBe("✳ Write tests");
    expect(updates).toBe(2);

    // 다음 구간의 제목은 다시 들어간다(살아 있는 애니메이션은 그대로).
    queue.queueTerminalTitle("a", "✶ Fix login");
    await Promise.resolve();
    expect(useWorkbenchStore.getState().panes.a.terminalTitle).toBe("✶ Fix login");
  });

  it("버린 controller나 그 사이 닫힌 pane의 제목은 넣지 않는다", async () => {
    const live = controller();
    (live as unknown as TitleQueue).queueTerminalTitle("gone", "✳ Old");
    await Promise.resolve();
    expect(useWorkbenchStore.getState().panes.gone).toBeUndefined();

    const disposed = controller();
    (disposed as unknown as TitleQueue).queueTerminalTitle("a", "✳ Late");
    disposed.dispose();
    await Promise.resolve();
    expect(useWorkbenchStore.getState().panes.a.terminalTitle).toBeUndefined();
  });
});
