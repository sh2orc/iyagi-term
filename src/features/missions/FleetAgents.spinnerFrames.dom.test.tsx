/**
 * 통합 관제의 에이전트 목록 — 터미널이 많을 때의 스피너 프레임과 사용량 표본.
 *
 * 작업 중인 CLI는 저마다 초당 한 번 제목 맨 앞 스피너만 바꾼다. 목록이 프레임마다 전체를 다시 그리면
 * WebKit에서 화면이 끊긴다(작업 중인 에이전트 64개: 4초 동안 46~53프레임이 25 ms를 넘었다). 프레임과
 * 사용량 표본으로는 그리지 않고, 그 밖의 제목·상태 변경은 전처럼 바로 보이는지를 고정한다.
 */

import { afterEach, expect, it } from "vitest";
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ControllerContext } from "../../app/controllerContext";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { SessionController } from "../terminal/sessionController";
import { gridLayout, makeLeaf } from "../terminal/splitTree";
import { createAgentFilters, FleetAgents } from "./FleetAgents";
import { createFleetTalkSession } from "./FleetTalk";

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

async function mountAgents(): Promise<string[]> {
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
  useWorkbenchStore.setState({
    workloads, workloadById: new Map(workloads.map(work => [work.workload_id, work])),
    workloadBySession: new Map(workloads.map(work => [work.session_id!, work])),
    tabs: [0, 8].map(start => ({
      kind: "terminal" as const, id: `tab-${start}`, title: `work ${start}`,
      root: gridLayout(leaves.slice(start, start + 8).map(id => makeLeaf(id, `view-${id}`)), () => `split-${++split}`)!,
    })),
    panes, homeDir: null, modal: null, toast: null, workloadMemory: {},
  });
  // 실제로는 제목이 처음 올 때 작업 기억에도 남는다 — 그 뒤의 프레임은 기억을 바꾸지 않는다.
  for (const id of leaves) useWorkbenchStore.getState().paneTerminalTitle(id, `${FRAMES[0]} task ${id}`);
  const controller = { focusPaneTerminal() {}, hostManager: undefined } as unknown as SessionController;
  const criteria = createAgentFilters();
  const talkSession = createFleetTalkSession();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <ControllerContext.Provider value={controller}>
        <Profiler id="agents" onRender={() => { commits++; }}><FleetAgents criteria={criteria} talkSession={talkSession} /></Profiler>
      </ControllerContext.Provider>,
    );
  });
  await act(async () => { await Promise.resolve(); });
  // 첫 사용량 표본은 pane마다 양보·보호 값을 한 번 쓴다 — 그 뒤의 표본만 센다.
  act(() => usageSample(leaves, 0));
  expect(host.querySelectorAll("[data-agent]")).toHaveLength(TERMINALS);
  commits = 0;
  return leaves;
}

const metric = { source: "test", quality: "measured", reason: null } as const;
function usageSample(leaves: readonly string[], value: number): void {
  useWorkbenchStore.getState().applyUsage(leaves.map(leaf => ({
    workload_id: `wl-${leaf}`, cpu_cores: { ...metric, value }, resident_bytes: { ...metric, value: String(1024 * value) },
  })) as Parameters<ReturnType<typeof useWorkbenchStore.getState>["applyUsage"]>[0]);
}

const cardTitle = (leaf: string) => host!.querySelector(`[data-agent="${leaf}"] strong`)?.textContent;
const setTitle = (leaf: string, title: string) => act(() => useWorkbenchStore.getState().paneTerminalTitle(leaf, title));

it("모든 에이전트의 스피너가 돌고 사용량 표본이 와도 목록을 다시 그리지 않는다", async () => {
  const leaves = await mountAgents();
  const cards = [...host!.querySelectorAll("[data-agent]")];

  for (let frame = 1; frame <= 3; frame++) {
    for (const leaf of leaves) setTitle(leaf, `${FRAMES[frame]} task ${leaf}`);
    act(() => usageSample(leaves, frame));
  }

  expect(commits).toBe(0);
  expect([...host!.querySelectorAll("[data-agent]")]).toEqual(cards);
  // 저장소의 제목은 프레임을 따라가고, 카드는 마지막으로 그린 글을 그대로 둔다.
  expect(useWorkbenchStore.getState().panes.p3.terminalTitle).toBe("◒ task p3");
  expect(cardTitle("p3")).toBe("◐ task p3");
});

it("제목의 글이 바뀌면 그 카드에 바로 보이고 다른 카드는 그대로 둔다", async () => {
  const leaves = await mountAgents();
  for (const leaf of leaves) setTitle(leaf, `${FRAMES[1]} task ${leaf}`);
  const other = host!.querySelector('[data-agent="p5"]');

  setTitle("p3", "◑ deploy 2/5");

  expect(commits).toBe(1);
  expect(cardTitle("p3")).toBe("◑ deploy 2/5");
  expect(host!.querySelector('[data-agent="p5"]')).toBe(other);
  expect(host!.querySelectorAll("[data-agent]")).toHaveLength(TERMINALS);
});

it("스피너가 대기 표시로 바뀌거나 사라지는 것은 상태 변화라 바로 보인다", async () => {
  await mountAgents();

  setTitle("p2", "✳ task p2");
  expect(cardTitle("p2")).toBe("✳ task p2");

  setTitle("p2", "◐ task p2");
  expect(cardTitle("p2")).toBe("◐ task p2");

  setTitle("p2", "task p2");
  expect(cardTitle("p2")).toBe("task p2");
  expect(commits).toBe(3);
});
