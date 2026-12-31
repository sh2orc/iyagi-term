/**
 * 스피너 프레임과 사용량 표본에는 깨지 않는 자동 입력 화면의 작업 공간 선택자.
 *
 * 작업 중인 CLI마다 초당 한 번 오는 프레임과 초당 사용량 표본이 자동 입력 화면 전체를 다시 그리게 하던 것을
 * 막는다. 그 밖의 변경은 하나도 놓치면 안 된다 — 놓치면 화면이 옛 상태로 남고, 재개 표시가 따라오지 않는다.
 */

import { expect, it } from "vitest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { PaneMeta, WorkbenchState } from "../../store/workbenchStore";
import { createQuietPanesSelector, createQuietWorkbenchSelector, type QuietWorkbench } from "./quietPanes";

type Panes = WorkbenchState["panes"];

function pane(leafId: string, title: string, overrides: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`, title, terminalTitle: title,
    cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null, ...overrides,
  } as PaneMeta;
}

/** 스토어의 `paneTerminalTitle`처럼 pane 하나만 새 객체로 바꾼 목록. */
function retitled(panes: Panes, leafId: string, title: string): Panes {
  return { ...panes, [leafId]: { ...panes[leafId], title, terminalTitle: title } };
}

it("스피너 프레임만 다른 목록에는 이전 목록을 돌려주고, 같은 상태를 다시 물어도 같은 값을 준다", () => {
  const select = createQuietPanesSelector();
  const first: Panes = { a: pane("a", "◐ build"), b: pane("b", "⠋ test"), c: pane("c", "zsh") };
  expect(select({ panes: first })).toBe(first);

  // 여러 터미널의 프레임이 번갈아 온다(반원·점자 모두) — 한 바퀴 돌아 처음 프레임으로 와도 같다.
  let panes = first;
  for (const [leafId, title] of [["a", "◓ build"], ["b", "⠙ test"], ["a", "◑ build"], ["b", "⠹ test"], ["a", "◐ build"]] as const) {
    panes = retitled(panes, leafId, title);
    expect(select({ panes }), title).toBe(first);
    expect(select({ panes }), title).toBe(first);
  }
});

it("프레임이 아닌 제목 변경은 그때의 최신 목록으로 바꾼다 — 그사이 지나간 프레임도 함께 보인다", () => {
  const select = createQuietPanesSelector();
  const first: Panes = { a: pane("a", "◐ build"), b: pane("b", "◐ test") };
  select({ panes: first });
  const spun = retitled(first, "a", "◑ build");
  expect(select({ panes: spun })).toBe(first);

  for (const [why, title] of [
    ["글이 바뀜", "◑ deploy"],
    ["스피너가 대기 표시로 바뀜", "✳ test"],
    ["스피너가 사라짐", "test"],
  ] as const) {
    const fresh = createQuietPanesSelector();
    fresh({ panes: first });
    fresh({ panes: spun });
    const changed = retitled(spun, "b", title);
    expect(fresh({ panes: changed }), why).toBe(changed);
    expect(fresh({ panes: changed }).a.title, why).toBe("◑ build");
  }

  // 스피너가 새로 생기는 것(셸 → 작업 중)과 스피너만 남은 제목도 변경이다.
  const idle: Panes = { a: pane("a", "build") };
  const started = retitled(idle, "a", "◐ build");
  const appear = createQuietPanesSelector();
  appear({ panes: idle });
  expect(appear({ panes: started })).toBe(started);
  const bare = retitled(started, "a", "◓");
  expect(appear({ panes: bare })).toBe(bare);
});

it("사용량 표본만 다른 목록에는 이전 목록을 돌려준다 — 양보 상태가 같은 값의 새 객체로 와도 같다", () => {
  const select = createQuietPanesSelector();
  const yielded = { kind: "YIELDED", sinceMs: 5, manual: false, partial: false } as const;
  const first: Panes = {
    a: pane("a", "◐ build", { relief: { kind: "NONE" }, protected: false }),
    b: pane("b", "zsh", { relief: yielded, protected: true }),
  };
  select({ panes: first });
  // 스토어의 표본 반영(`syncPaneResources`)처럼 pane마다 사용량·양보 상태를 새 객체로 쓴다.
  let panes = first;
  for (let value = 1; value <= 3; value++) {
    panes = {
      a: { ...panes.a, usage: { cpuCores: value, residentBytes: value * 1024 }, relief: { kind: "NONE" }, protected: false },
      b: { ...panes.b, usage: null, relief: { ...yielded }, protected: true },
    };
    expect(select({ panes }), String(value)).toBe(first);
  }
  // 표본 사이에 낀 스피너 프레임도 같다.
  panes = retitled(panes, "a", "◓ build");
  expect(select({ panes })).toBe(first);
});

it("제목·사용량 말고 어떤 필드가 바뀌어도, pane이 늘거나 줄어도 새 목록을 돌려준다", () => {
  const first: Panes = { a: pane("a", "◐ build", { relief: { kind: "NONE" }, protected: false }), b: pane("b", "zsh") };
  const changes: [string, Panes][] = [
    ["양보 시작", { ...first, a: { ...first.a, relief: { kind: "YIELDED", sinceMs: 5, manual: false, partial: false } } }],
    ["보호 표시", { ...first, a: { ...first.a, protected: true } }],
    ["사용량과 다른 변경이 함께", { ...first, a: { ...first.a, usage: { cpuCores: 1, residentBytes: 2 }, phase: "exited" } }],
    ["상태", { ...first, a: { ...first.a, phase: "exited" } }],
    ["세션", { ...first, a: { ...first.a, sessionId: "sess-new" } }],
    ["작업 경로", { ...first, a: { ...first.a, cwd: "/work" } }],
    ["감지된 CLI", { ...first, a: { ...first.a, agent: { agent: "claude" } as PaneMeta["agent"] } }],
    ["새 필드", { ...first, a: { ...first.a, reconnecting: true } }],
    ["프레임과 다른 변경이 함께", { ...first, a: { ...first.a, title: "◓ build", terminalTitle: "◓ build", flowBlocked: true } }],
    ["제목만 프레임이고 터미널 제목은 다른 글", { ...first, a: { ...first.a, title: "◓ build", terminalTitle: "◓ other" } }],
    ["필드가 사라짐", { ...first, a: Object.fromEntries(Object.entries(first.a).filter(([key]) => key !== "cwd")) as unknown as PaneMeta }],
    ["pane 추가", { ...first, c: pane("c", "zsh") }],
    ["pane 제거", { a: first.a }],
    ["pane 교체", { a: first.a, c: pane("c", "zsh") }],
  ];
  for (const [why, changed] of changes) {
    const select = createQuietPanesSelector();
    select({ panes: first });
    expect(select({ panes: changed }), why).toBe(changed);
  }
});

const work = (id: string, sessionId: string, more: Record<string, unknown> = {}) =>
  ({ workload_id: id, session_id: sessionId, state: "RUNNING", ...more }) as unknown as WorkloadSummary;
const index = (...items: WorkloadSummary[]) => new Map(items.map(item => [item.session_id!, item]));

it("사용량 표본이 pane·색인을 모두 새로 만들어도 같은 작업 공간을 돌려준다", () => {
  const select = createQuietWorkbenchSelector();
  const first: QuietWorkbench = {
    panes: { a: pane("a", "◐ build") },
    workloadBySession: index(work("wl-old", "sess-old"), work("wl-a", "sess-a")),
    workloadMemory: { "wl-old": { title: null, agent: null, recoveredBy: "wl-a" } },
  };
  const kept = select(first);
  expect(kept).toEqual(first);
  let state = first;
  for (let value = 1; value <= 3; value++) {
    // 표본마다 작업 요약(usage)과 색인 Map이 새 객체다 — 세션이 가리키는 작업은 그대로다.
    state = {
      panes: { a: { ...state.panes.a, usage: { cpuCores: value, residentBytes: 1 } } },
      workloadBySession: index(work("wl-old", "sess-old"), work("wl-a", "sess-a", { usage: { value } })),
      workloadMemory: first.workloadMemory,
    };
    expect(select(state), String(value)).toBe(kept);
    expect(select(state), String(value)).toBe(kept);
  }
  expect(kept.panes).toBe(first.panes);
  expect(kept.workloadBySession).toBe(first.workloadBySession);
});

it("재개 판정이 읽는 값이 바뀌면 그 부분만 새 값인 작업 공간을 돌려준다", () => {
  const base: QuietWorkbench = {
    panes: { a: pane("a", "zsh") },
    workloadBySession: index(work("wl-old", "sess-old"), work("wl-a", "sess-a")),
    workloadMemory: {},
  };
  const changes: [string, Partial<QuietWorkbench>, keyof QuietWorkbench][] = [
    ["이어받은 연결 기록", { workloadMemory: { "wl-old": { title: null, agent: null, recoveredBy: "wl-a" } } }, "workloadMemory"],
    ["끝난 세션의 작업이 색인에 옴", { workloadBySession: index(work("wl-old", "sess-old"), work("wl-a", "sess-a"), work("wl-b", "sess-b")) }, "workloadBySession"],
    ["세션이 색인에서 빠짐", { workloadBySession: index(work("wl-a", "sess-a")) }, "workloadBySession"],
    ["세션이 다른 세션으로 바뀜", { workloadBySession: index(work("wl-old", "sess-other"), work("wl-a", "sess-a")) }, "workloadBySession"],
    ["세션의 작업이 바뀜", { workloadBySession: index(work("wl-new", "sess-old"), work("wl-a", "sess-a")) }, "workloadBySession"],
    ["세션의 호스트가 바뀜", { workloadBySession: index(work("wl-old", "sess-old", { hostId: "remote" }), work("wl-a", "sess-a")) }, "workloadBySession"],
    ["pane의 작업이 바뀜", { panes: { a: pane("a", "zsh", { workloadId: "wl-a2" }) } }, "panes"],
  ];
  for (const [why, change, part] of changes) {
    const select = createQuietWorkbenchSelector();
    const before = select(base);
    const next = { ...base, ...change };
    const result = select(next);
    expect(result, why).not.toBe(before);
    for (const key of ["panes", "workloadBySession", "workloadMemory"] as const) {
      expect(result[key], `${why}: ${key}`).toBe(key === part ? next[key] : base[key]);
    }
  }
});
