/**
 * 배치 편집 화면 — 터미널이 많을 때의 스피너 프레임과 사용량 표본.
 *
 * 작업 중인 CLI는 저마다 초당 한 번 제목 맨 앞 스피너만 바꾼다. 보드 블록의 글이 그때마다 바뀌면 WebKit은
 * 보드의 카드 전체를 다시 배치하고 칠한다(행 높이가 내용으로 정해지는 격자) — 프로덕션 번들에서 작업 중인
 * 터미널 128개일 때 4초 240프레임 중 212~214프레임만 그렸다. 프레임과 사용량 표본으로는 보드도 목록도
 * 건드리지 않고, 그 밖의 제목·상태 변경은 두 곳에 함께 바로 보이는지를 고정한다.
 */

import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, expect, it } from "vitest";
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useI18nStore } from "../i18n";
import type { WorkloadSummary } from "../generated/WorkloadSummary";
import type { SessionController } from "../features/terminal/sessionController";
import { gridLayout, makeLeaf } from "../features/terminal/splitTree";
import { useWorkbenchStore, type PaneMeta } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { LayoutEditorPage } from "./LayoutEditorPage";

const FRAMES = ["◐", "◓", "◑", "◒"];
const TERMINALS = 16;
const initial = useWorkbenchStore.getState();
let root: Root | null = null;
let host: HTMLElement | null = null;
let commits = 0;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  useWorkbenchStore.setState(initial, true);
});

async function mountEditor(): Promise<string[]> {
  useI18nStore.setState({ language: "ko" });
  const leaves = Array.from({ length: TERMINALS }, (_, i) => `p${i}`);
  const panes: Record<string, PaneMeta> = {};
  for (const [i, id] of leaves.entries()) {
    panes[id] = {
      leafId: id, viewId: `view-${id}`, sessionId: `sess-${id}`, workloadId: `wl-${id}`, title: "zsh", terminalTitle: null,
      cwd: `/work/repo-${i % 3}`, phase: "live", error: null, usage: null, flowBlocked: false,
      agent: { agent: i % 2 ? "codex" : "claude", pid: 100 + i, detected_at_ms: 1 },
    } as unknown as PaneMeta;
  }
  let split = 0;
  const workloads = leaves.map(id => ({ workload_id: `wl-${id}`, session_id: `sess-${id}`, title: id, cwd: null, state: "RUNNING" } as unknown as WorkloadSummary));
  const tabs = [0, 8].map(start => ({
    kind: "terminal" as const, id: `tab-${start}`, title: `work ${start}`,
    root: gridLayout(leaves.slice(start, start + 8).map(id => makeLeaf(id, `view-${id}`)), () => `split-${++split}`)!,
  }));
  useWorkbenchStore.setState({
    workloads, workloadById: new Map(workloads.map(work => [work.workload_id, work])),
    workloadBySession: new Map(workloads.map(work => [work.session_id!, work])),
    tabs, activeTabId: tabs[0].id, focusedLeafId: leaves[0], panes, page: "layout", homeDir: null, modal: null, toast: null,
    queue: [], workloadMemory: {},
  });
  // 실제로는 제목이 처음 올 때 작업 기억에도 남는다 — 그 뒤의 프레임은 기억을 바꾸지 않는다.
  for (const id of leaves) useWorkbenchStore.getState().paneTerminalTitle(id, `${FRAMES[0]} task ${id}`);
  const controller = { focusPaneTerminal() {}, hostManager: undefined, paneHasSelection: () => false } as unknown as SessionController;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <ControllerContext.Provider value={controller}>
        <Profiler id="editor" onRender={() => { commits++; }}><LayoutEditorPage platform="darwin" /></Profiler>
      </ControllerContext.Provider>,
    );
  });
  await act(async () => { await Promise.resolve(); });
  // 첫 사용량 표본은 pane마다 양보·보호 값을 한 번 쓴다 — 그 뒤의 표본만 센다.
  act(() => usageSample(leaves, 0));
  expect(host.querySelectorAll(".layout-block")).toHaveLength(TERMINALS);
  expect(host.querySelectorAll("[data-layout-roster-leaf]")).toHaveLength(TERMINALS);
  commits = 0;
  return leaves;
}

const metric = { source: "test", quality: "measured", reason: null } as const;
function usageSample(leaves: readonly string[], value: number): void {
  useWorkbenchStore.getState().applyUsage(leaves.map(leaf => ({
    workload_id: `wl-${leaf}`, cpu_cores: { ...metric, value }, resident_bytes: { ...metric, value: String(1024 * value) },
  })) as Parameters<ReturnType<typeof useWorkbenchStore.getState>["applyUsage"]>[0]);
}

// 제목 칸은 에이전트 아이콘(이름을 글로 가진다) 뒤에 제목 글이 온다 — 제목 글만 읽는다.
const blockTitle = (leaf: string) => host!.querySelector(`.layout-block[data-layout-leaf-id="${leaf}"] .layout-block-title`)?.lastChild?.textContent;
const rosterTitle = (leaf: string) => host!.querySelector(`[data-layout-roster-leaf="${leaf}"] .layout-roster-title`)?.lastChild?.textContent;
const setTitle = (leaf: string, title: string) => act(() => useWorkbenchStore.getState().paneTerminalTitle(leaf, title));

it("모든 터미널의 스피너가 돌 때 보드 블록과 목록의 글을 바꾸지 않는다", async () => {
  const leaves = await mountEditor();
  const blocks = [...host!.querySelectorAll(".layout-block")];
  let mutations = 0;
  const observer = new MutationObserver(records => { mutations += records.length; });
  observer.observe(host!, { subtree: true, childList: true, characterData: true, attributes: true });

  for (let frame = 1; frame <= 3; frame++) {
    for (const leaf of leaves) setTitle(leaf, `${FRAMES[frame]} task ${leaf}`);
  }
  await act(async () => { await Promise.resolve(); });
  observer.disconnect();

  expect(commits).toBe(0);
  expect(mutations).toBe(0);
  expect([...host!.querySelectorAll(".layout-block")]).toEqual(blocks);
  // 저장소의 제목은 프레임을 따라가고, 화면은 마지막으로 그린 글을 그대로 둔다.
  expect(useWorkbenchStore.getState().panes.p3.title).toBe("◒ task p3");
  expect(blockTitle("p3")).toBe("◐ task p3");
  expect(rosterTitle("p3")).toBe("◐ task p3");
});

it("제목의 글이 바뀌면 블록과 목록에 함께 바로 보이고, 두 곳은 늘 같은 글이다", async () => {
  const leaves = await mountEditor();
  for (const leaf of leaves) setTitle(leaf, `${FRAMES[1]} task ${leaf}`);

  setTitle("p3", "◑ deploy 2/5");

  expect(blockTitle("p3")).toBe("◑ deploy 2/5");
  expect(rosterTitle("p3")).toBe("◑ deploy 2/5");
  for (const leaf of leaves) expect(blockTitle(leaf)).toBe(rosterTitle(leaf));
  expect(host!.querySelectorAll(".layout-block")).toHaveLength(TERMINALS);
});

it("스피너가 대기 표시로 바뀌거나 사라지는 것은 상태 변화라 바로 보인다", async () => {
  await mountEditor();

  setTitle("p2", "✳ task p2");
  expect(blockTitle("p2")).toBe("✳ task p2");
  expect(rosterTitle("p2")).toBe("✳ task p2");

  setTitle("p2", "task p2");
  expect(blockTitle("p2")).toBe("task p2");
  expect(rosterTitle("p2")).toBe("task p2");
});

it("화면을 다시 열면 그 사이의 변경을 모두 반영한다", async () => {
  await mountEditor();
  act(() => root!.unmount());
  host!.remove();
  root = host = null;

  // 화면이 닫힌 동안의 실제 변경과 프레임.
  act(() => useWorkbenchStore.getState().paneTerminalTitle("p4", "◓ review"));
  act(() => useWorkbenchStore.getState().paneTerminalTitle("p6", "◓ task p6"));

  const controller = { focusPaneTerminal() {}, hostManager: undefined, paneHasSelection: () => false } as unknown as SessionController;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ControllerContext.Provider value={controller}><LayoutEditorPage platform="darwin" /></ControllerContext.Provider>);
  });

  expect(blockTitle("p4")).toBe("◓ review");
  expect(rosterTitle("p4")).toBe("◓ review");
  expect(blockTitle("p6")).toBe(rosterTitle("p6"));
});

function reopen(): Promise<void> {
  const controller = { focusPaneTerminal() {}, hostManager: undefined, paneHasSelection: () => false } as unknown as SessionController;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  return act(async () => {
    root!.render(<ControllerContext.Provider value={controller}><LayoutEditorPage platform="darwin" /></ControllerContext.Provider>);
  });
}

async function close(): Promise<void> {
  await act(async () => { root!.unmount(); });
  host!.remove();
  root = host = null;
}

it("닫혀 있는 동안 스피너만 돈 터미널도, 다시 열면 닫기 전의 목록이 아니라 지금의 글을 보인다", async () => {
  await mountEditor();
  await close();

  act(() => useWorkbenchStore.getState().paneTerminalTitle("p6", "◓ task p6"));
  await reopen();

  expect(blockTitle("p6")).toBe("◓ task p6");
  expect(rosterTitle("p6")).toBe("◓ task p6");
});

// Jest의 누수 검사와 같은 방법으로 수집기를 부른다 — 실행 옵션이 필요 없다.
function collectGarbage(): void {
  const hidden = (globalThis as { gc?: unknown }).gc == null;
  v8.setFlagsFromString("--expose-gc");
  (vm.runInNewContext("gc") as () => void)();
  if (hidden) v8.setFlagsFromString("--no-expose-gc");
}

// 시험의 지역 변수가 목록을 쥐지 않도록 따로 둔다.
async function listsReadBeforeClosing(): Promise<WeakRef<object>[]> {
  await mountEditor();
  const shown = new WeakRef<object>(useWorkbenchStore.getState().panes);
  // 열려 있는 동안의 프레임 하나: 화면은 그려 둔 목록과 최신 목록, 둘을 읽은 상태가 된다.
  setTitle("p3", "◓ task p3");
  expect(blockTitle("p3")).toBe("◐ task p3");
  const latest = new WeakRef<object>(useWorkbenchStore.getState().panes);
  const pane = new WeakRef<object>(useWorkbenchStore.getState().panes.p3);
  await close();
  return [shown, latest, pane];
}

it("화면을 닫으면 마지막으로 읽은 터미널 목록을 놓는다", async () => {
  const lists = await listsReadBeforeClosing();
  // 저장소가 다음 상태로 넘어가면 예전 목록을 쥘 수 있는 것은 남아 있는 구독자뿐이다.
  useWorkbenchStore.setState(initial, true);
  for (let turn = 0; turn < 3; turn++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    collectGarbage();
  }

  expect(lists.map(list => list.deref() !== undefined)).toEqual([false, false, false]);
});

