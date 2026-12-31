/**
 * 자동 입력 화면 — 터미널이 많을 때의 스피너 프레임과 사용량 표본.
 *
 * 작업 중인 CLI는 저마다 초당 한 번 제목 맨 앞 스피너만 바꾼다. 화면이 프레임마다 전체를 다시 그리면
 * 터미널 24개에서 초당 24번, 128개에서 128번이다. 초당 사용량 표본(CPU·RAM)도 모든 pane을 새 객체로
 * 바꾸지만 이 화면이 보이는 값은 아니다. 둘 다로는 그리지 않고, 그 밖의 변경은 전처럼 바로 보이는지를 고정한다.
 */

import { afterEach, expect, it } from "vitest";
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { gridLayout, makeLeaf } from "../terminal/splitTree";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

const FRAMES = ["◐", "◓", "◑", "◒"];
const TERMINALS = 24;
let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  useAutomationStore.setState({ rules: [], history: [], loaded: false });
  useWorkbenchStore.setState({ tabs: [], panes: {}, workloads: [], workloadById: new Map(), workloadBySession: new Map(), workloadMemory: {} });
});

function seedTerminals(): string[] {
  const leaves = Array.from({ length: TERMINALS }, (_, i) => `p${i}`);
  const panes: Record<string, PaneMeta> = {};
  for (const id of leaves) {
    panes[id] = {
      leafId: id, viewId: `view-${id}`, sessionId: `sess-${id}`, workloadId: `wl-${id}`, title: `${FRAMES[0]} task ${id}`,
      terminalTitle: `${FRAMES[0]} task ${id}`, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
    } as PaneMeta;
  }
  let split = 0;
  const workloads = leaves.map(id => ({ workload_id: `wl-${id}`, session_id: `sess-${id}`, title: id, cwd: null, state: "RUNNING" } as unknown as WorkloadSummary));
  useWorkbenchStore.setState({
    workloads, workloadById: new Map(workloads.map(work => [work.workload_id, work])),
    workloadBySession: new Map(workloads.map(work => [work.session_id!, work])),
    tabs: [0, 8, 16].map(start => ({
      kind: "terminal" as const, id: `tab-${start}`, title: `work ${start}`,
      root: gridLayout(leaves.slice(start, start + 8).map(id => makeLeaf(id, `view-${id}`)), () => `split-${++split}`)!,
    })),
    panes, page: "automation", homeDir: null, automationLeafId: "p0", modal: null, toast: null,
  });
  // 실제로는 제목이 처음 올 때 작업 기억에도 남는다 — 그 뒤의 프레임은 기억을 바꾸지 않는다.
  for (const id of leaves) useWorkbenchStore.getState().paneTerminalTitle(id, panes[id].title);
  return leaves;
}

function rule(id: string, leaves: readonly string[] | null): AutomationRule {
  return {
    rule_id: id, status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: {
      name: id, target: leaves ? { kind: "sessions", session_ids: leaves.map(leaf => `sess-${leaf}`) } : { kind: "all" }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null, pause_on_user_input: true,
    },
    targets: (leaves ?? []).map(leaf => ({ session_id: `sess-${leaf}`, phase: "watching", fires: 1 })),
  } as AutomationRule;
}

it("스피너 프레임만으로는 화면을 다시 그리지 않고, 제목·상태가 바뀌면 그때의 최신 제목을 보인다", async () => {
  useI18nStore.setState({ language: "ko" });
  const leaves = seedTerminals();
  const rules = [rule("모든 터미널", null), rule("앞 여덟", leaves.slice(0, 8))];
  const client = {
    automationList: async () => ({ rules, history: [] }),
    automationAiGet: async () => ({ config: null, supports_continuous: true }),
    scheduleList: async () => [],
  } as unknown as AutomationPageClient;
  let commits = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<Profiler id="page" onRender={() => { commits++; }}><AutomationPage client={client} /></Profiler>);
  });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const labels = () => [...host!.querySelectorAll(".automation-target-name")].map(el => el.textContent);
  expect(labels()).toContain("◐ task p0");

  // 터미널마다 프레임 네 장(한 바퀴): 화면은 한 번도 그리지 않는다.
  const store = useWorkbenchStore.getState();
  const before = commits;
  for (let frame = 1; frame <= 4; frame++) {
    for (const leaf of leaves) act(() => store.paneTerminalTitle(leaf, `${FRAMES[frame % 4]} task ${leaf}`));
  }
  act(() => store.paneTerminalTitle("p0", "◓ task p0"));
  expect(commits - before).toBe(0);
  expect(labels()).toContain("◐ task p0");

  // 글이 바뀌면 바로 보이고, 그사이 지나간 다른 터미널의 프레임도 함께 따라온다.
  act(() => store.paneTerminalTitle("p1", "◓ deploy p1"));
  expect(commits - before).toBeGreaterThan(0);
  expect(labels()).toEqual(expect.arrayContaining(["◓ deploy p1", "◓ task p0"]));

  // 스피너가 대기 표시로 바뀌는 것은 상태 변화다.
  act(() => store.paneTerminalTitle("p0", "✳ task p0"));
  expect(labels()).toContain("✳ task p0");

  // 초당 사용량 표본(실제 스토어 동작)은 모든 pane·작업 목록·색인을 바꾸지만 화면은 그리지 않는다.
  const metric = { source: "test", quality: "measured", reason: null } as const;
  const sample = (value: number) => act(() => {
    expect(store.applyUsage(leaves.map(leaf => ({
      workload_id: `wl-${leaf}`, cpu_cores: { ...metric, value }, resident_bytes: { ...metric, value: String(1024 * value) },
    })))).toBe(true);
  });
  // pane의 첫 표본은 양보·보호 필드를 처음 쓴다(한 번뿐인 변경) — 그다음 표본부터 센다.
  sample(0);
  act(() => store.paneTerminalTitle("p2", "◑ task p2"));
  const sampled = commits;
  for (let value = 1; value <= 5; value++) sample(value);
  expect(useWorkbenchStore.getState().panes.p3.usage).toEqual({ cpuCores: 5, residentBytes: 5120 });
  expect(commits - sampled).toBe(0);
  expect(labels()).toContain("◐ task p2");

  // 제목이 아닌 다른 변경은 전처럼 화면을 깨운다 — 이름표의 스피너도 그때 최신 프레임이 된다.
  act(() => store.paneTitle("p3", "◐ task p3", "/work"));
  expect(commits).toBeGreaterThan(sampled);
  expect(labels()).toContain("◑ task p2");
});
