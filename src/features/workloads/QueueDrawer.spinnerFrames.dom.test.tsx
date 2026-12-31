/**
 * 작업 중인 AI CLI는 저마다 초당 한 번 터미널 제목 맨 앞의 스피너만 바꾼다. 서랍은 터미널 목록 전체를 구독해
 * 그 프레임마다 통째로 다시 그렸다 — 보이는 글은 그대로인데(제목에서 스피너를 뗀다) 대기 행과 최근 종료 행을
 * 매번 다시 그렸고, 터미널이 많을수록 프레임 수 × 목록 크기로 비용이 늘었다(128개에서 초당 129번).
 * 프레임만 다른 목록에는 깨지 않고, 그 밖의 변경은 그대로 따라간다.
 * 인계 예약 행만은 원본 터미널의 이름을 스피너까지 그대로 보인다 — 그 행은 자기 터미널의 제목을 따로 구독해
 * 프레임을 따라가고, 다른 행은 그때도 다시 그리지 않는다. 단추의 접근성 이름에는 프레임을 넣지 않는다(화면
 * 낭독기가 읽는 이름이 프레임마다 바뀌지 않게). 제목이 스피너뿐이면 프레임을 떼고 남는 이름이 없다 — 그때는
 * 세션 ID만 남기지 않고 창이 닫힌 때처럼 폴더로 부른다. 실행 중 작업 행도 같다: 제목이 스피너뿐이면 보이는 제목은
 * 스피너가 돌고, 단추 이름은 실행 제목으로 불러 프레임마다 바뀌지 않는다.
 */
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { QueueEntry } from "../../generated/QueueEntry";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { t, useI18nStore } from "../../i18n";
import { exitReasonText } from "../monitor/statusStrings";
import { useHandoffRules } from "../terminal/autoHandoff";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { QueueDrawer } from "./QueueDrawer";

const TERMINALS = 24;
const FRAMES = ["◐", "◓", "◑", "◒"];

const workload = (id: string, more: Partial<WorkloadSummary> = {}): WorkloadSummary => ({
  workload_id: id, session_id: `s-${id}`, title: id, cwd: "/work", program: "zsh",
  mode: "shell", state: "RUNNING", priority: 1, cpu_slots: 1, reservation_bytes: "0",
  enforcement: "observe", root_exited: false, cancel_requested: false,
  connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false, ...more,
});
const pane = (index: number, more: Partial<PaneMeta> = {}): PaneMeta => ({
  leafId: `pane-${index}`, viewId: `view-${index}`, workloadId: `job-${index}`, sessionId: `s-job-${index}`,
  title: `${FRAMES[0]} claude task ${index}`, terminalTitle: `${FRAMES[0]} claude task ${index}`, cwd: "/work",
  phase: "live", error: null, usage: null, flowBlocked: false, ...more,
});

let root: Root;
let host: HTMLElement;
let commits = 0;
/** 행을 그릴 때만 읽는 값(제목 툴팁의 program · 대기 행의 우선순위)으로 센 행 렌더 횟수. */
let rowRenders = { running: 0, queued: 0, finished: 0 };
let previous: ReturnType<typeof useWorkbenchStore.getState>;
let language: ReturnType<typeof useI18nStore.getState>["language"];

beforeEach(() => {
  previous = useWorkbenchStore.getState();
  language = useI18nStore.getState().language;
  useI18nStore.setState({ language: "ko" });
  rowRenders = { running: 0, queued: 0, finished: 0 };
  const running = Array.from({ length: TERMINALS }, (_, index) => Object.defineProperty(
    workload(`job-${index}`), "program", { enumerable: true, get() { rowRenders.running += 1; return "zsh"; } },
  ));
  // 끝난 터미널 하나는 창이 남아 있다(종료 사유는 그 창에서 읽는다).
  const finished = ["done-0", "done-1"].map(id => Object.defineProperty(
    workload(id, { state: "FAILED", connection: "detached" }), "program",
    { enumerable: true, get() { rowRenders.finished += 1; return "zsh"; } },
  ));
  const waiting = workload("wait-0", { state: "QUEUED", session_id: null, mode: "managed" });
  const queue = [Object.defineProperty({
    workload_id: "wait-0", request_id: "req-wait-0", priority: 1, queued_at_ms: 0, wait_reason: "WAIT_CPU_SLOTS",
  } as QueueEntry, "effective_priority", { enumerable: true, get() { rowRenders.queued += 1; return 1; } })];
  const panes = Object.fromEntries([
    ...running.map((_, index) => pane(index)),
    { ...pane(900), workloadId: "done-0", sessionId: "s-done-0", title: "zsh", terminalTitle: null, phase: "exited" as const },
  ].map(item => [item.leafId, item]));
  useWorkbenchStore.setState({
    queueDrawerOpen: true, workloads: [...finished, ...running, waiting], queue, panes, workloadMemory: {}, toast: null,
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={{} as SessionController}>
      <Profiler id="queue" onRender={() => { commits += 1; }}><QueueDrawer /></Profiler>
    </ControllerContext.Provider>,
  ));
  // 터미널이 제목을 처음 보고하면 작업별 마지막 제목으로 기억한다(서랍이 읽는다) — 그 뒤의 프레임만 센다.
  for (let index = 0; index < TERMINALS; index += 1) {
    act(() => useWorkbenchStore.getState().paneTerminalTitle(`pane-${index}`, `${FRAMES[0]} claude task ${index}`));
  }
  commits = 0;
  rowRenders = { running: 0, queued: 0, finished: 0 };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useHandoffRules.setState({ rules: {} });
  useWorkbenchStore.setState(previous, true);
  useI18nStore.setState({ language });
});

/** 모든 터미널이 스피너를 한 프레임씩 넘긴다(모든 AI가 작업 중인 1초). */
const sweep = (frame: number) => {
  for (let index = 0; index < TERMINALS; index += 1) {
    act(() => useWorkbenchStore.getState().paneTerminalTitle(`pane-${index}`, `${FRAMES[frame % FRAMES.length]} claude task ${index}`));
  }
};
const row = (index: number) => host.querySelectorAll<HTMLElement>(".workload-row")[index];
const titleOf = (index: number) => row(index).querySelector(".workload-title")?.textContent;
const attachButton = (index: number) => [...row(index).querySelectorAll("button")].find(button => button.textContent === t("queue.attach"))!;

it("작업 중인 터미널들이 스피너 프레임을 넘겨도 서랍을 다시 그리지 않는다", () => {
  const before = host.textContent;
  expect(titleOf(7)).toBe("claude task 7");
  for (let frame = 1; frame <= 3; frame += 1) sweep(frame);
  expect({ commits, rowRenders, textChanged: host.textContent !== before })
    .toEqual({ commits: 0, rowRenders: { running: 0, queued: 0, finished: 0 }, textChanged: false });
  // 스토어는 프레임을 그대로 받았다 — 서랍만 깨지 않은 것이다.
  expect(useWorkbenchStore.getState().panes["pane-7"].terminalTitle).toBe(`${FRAMES[3]} claude task 7`);
});

it("프레임이 아닌 제목 변경은 프레임을 건너뛴 뒤에도 곧바로 보인다", () => {
  sweep(1);
  act(() => useWorkbenchStore.getState().paneTerminalTitle("pane-7", `${FRAMES[2]} claude build 42%`));
  expect({ title: titleOf(7), commits }).toEqual({ title: "claude build 42%", commits: 1 });
  // 스피너가 대기 표시로 바뀌는 것도 상태 변화다.
  act(() => useWorkbenchStore.getState().paneTerminalTitle("pane-3", "✳ claude task 3"));
  expect({ title: titleOf(3), commits }).toEqual({ title: "✳ claude task 3", commits: 2 });
  expect(titleOf(5)).toBe("claude task 5");
});

it("창이 닫히거나 종료 사유가 생기면 프레임을 건너뛴 뒤에도 행이 따라간다", () => {
  sweep(1);
  expect(attachButton(4).disabled).toBe(true);
  // 창을 닫는다 — 그 터미널은 다시 연결할 수 있게 된다.
  act(() => useWorkbenchStore.setState(state => {
    const { "pane-4": _closed, ...panes } = state.panes;
    return { panes };
  }));
  expect(attachButton(4).disabled).toBe(false);
  expect(host.textContent).toContain(t("queue.attachAll", { n: 1 }));
  // 끝난 터미널의 창에 종료 사유가 붙는다.
  const exit = { reason: "process_exit", code: 3, detail: null } as NonNullable<PaneMeta["exit"]>;
  sweep(2);
  act(() => useWorkbenchStore.setState(state => ({ panes: { ...state.panes, "pane-900": { ...state.panes["pane-900"], exit } } })));
  const reasons = [...host.querySelectorAll(".finished-row")].map(item => item.querySelector(".finished-reason")?.textContent ?? null);
  expect(reasons).toContain(exitReasonText(exit));
});

it("사용량 표본은 프레임을 건너뛴 뒤에도 행에 보인다", () => {
  sweep(1);
  const metric = <T,>(value: T) => ({ value, source: "sampled", quality: "exact", reason: null });
  act(() => {
    useWorkbenchStore.getState().applyUsage([
      { workload_id: "job-2", cpu_cores: metric(1.5), resident_bytes: metric(String(3 * 1024 ** 3)) },
    ] as unknown as Parameters<ReturnType<typeof useWorkbenchStore.getState>["applyUsage"]>[0]);
  });
  expect(row(2).querySelector(".workload-usage")?.textContent).toContain("1.5");
  expect(row(1).querySelector(".workload-usage")).toBeNull();
});

/** 5번 터미널(세션 s-job-5)에서 다른 AI로 넘기는 예약을 걸고, 그 행을 처음 그린 뒤부터 센다. */
const reserve = (status: "armed" | "review" = "armed", cwd: string | null = "/work/repo") => {
  act(() => useHandoffRules.setState({ rules: {
    "s-job-5": { source_id: "s-job-5", request_id: "req-handoff", provider: "codex", cwd: cwd ?? undefined, status },
  } }));
  commits = 0;
  rowRenders = { running: 0, queued: 0, finished: 0 };
};
const reservation = () => host.querySelector<HTMLElement>(`section[aria-label="${t("handoff.reservations")}"] .queue-entry`)!;
const reservationName = () => reservation().querySelector("span")?.textContent;
const reservationLabels = () => Array.from(reservation().querySelectorAll("button"), button => button.getAttribute("aria-label"));
const reservationLabel = () => reservationLabels()[0];
const labelFor = (source: string) => t("handoff.reservationAction", { source, action: t("handoff.disarm") });

it("인계 예약 행은 보이는 이름만 원본 터미널의 스피너 프레임을 따라가고 다른 행은 다시 그리지 않는다", () => {
  // 검토 대기 행에는 단추가 둘이다(이어서 전환 · 예약 취소) — 둘 다 같은 이름으로 원본을 부른다.
  reserve("review");
  const labels = (source: string) => ["handoff.resumeCheckpoint", "handoff.disarm"]
    .map(action => t("handoff.reservationAction", { source, action: t(action) }));
  for (let frame = 0; frame <= 3; frame += 1) {
    if (frame > 0) sweep(frame);
    // 보이는 이름은 프레임을 따라 돌고, 단추 이름에는 프레임이 없다.
    expect({ name: reservationName(), labels: reservationLabels() })
      .toEqual({ name: `${FRAMES[frame]} claude task 5 (s-job-5) → codex`, labels: labels("claude task 5 (s-job-5)") });
  }
  // 프레임 72개 가운데 원본 터미널의 3개만 그렸고, 그때도 예약 행만 그렸다.
  expect({ commits, rowRenders }).toEqual({ commits: 3, rowRenders: { running: 0, queued: 0, finished: 0 } });
  // 프레임이 아닌 제목 변경은 단추 이름에도 곧바로 들어간다.
  act(() => useWorkbenchStore.getState().paneTerminalTitle("pane-5", `${FRAMES[0]} claude build 42%`));
  expect({ name: reservationName(), labels: reservationLabels() })
    .toEqual({ name: `${FRAMES[0]} claude build 42% (s-job-5) → codex`, labels: labels("claude build 42% (s-job-5)") });
});

it("인계 예약 행은 원본 터미널이 닫히면 저장된 폴더로, 새 창이 붙으면 그 창의 제목으로 바뀐다", () => {
  reserve();
  sweep(1);
  act(() => useWorkbenchStore.setState(state => {
    const { "pane-5": _closed, ...panes } = state.panes;
    return { panes };
  }));
  expect({ name: reservationName(), label: reservationLabel() })
    .toEqual({ name: "/work/repo (s-job-5) → codex", label: labelFor("/work/repo (s-job-5)") });
  // 같은 세션을 다른 창이 이어받는다 — 아직 터미널 제목을 보고하지 않아 창 이름으로 부른다.
  act(() => useWorkbenchStore.setState(state => ({
    panes: { ...state.panes, "pane-77": { ...pane(77), workloadId: "job-5", sessionId: "s-job-5", title: "zsh", terminalTitle: null } },
  })));
  expect(reservationName()).toBe("zsh (s-job-5) → codex");
  // 그 창의 프레임도 따라간다(점자 스피너) — 단추 이름은 프레임 없이 새 제목만 받는다.
  for (const frame of ["⠂", "⠐"]) {
    act(() => useWorkbenchStore.getState().paneTerminalTitle("pane-77", `${frame} codex resumed`));
    expect({ name: reservationName(), label: reservationLabel() })
      .toEqual({ name: `${frame} codex resumed (s-job-5) → codex`, label: labelFor("codex resumed (s-job-5)") });
  }
});

it("제목이 스피너뿐인 터미널의 인계 예약 단추도 폴더와 세션, 동작으로 불린다", () => {
  reserve("review");
  const title = (text: string) => act(() => useWorkbenchStore.getState().paneTerminalTitle("pane-5", text));
  // 점자·반원 스피너와, 대기 표시만 남은 제목 — 어느 것도 이름이 아니다.
  for (const glyph of ["⠂", "⠐", "◐", "✳"]) {
    title(glyph);
    expect({ name: reservationName(), labels: reservationLabels() }).toEqual({
      // 보이는 이름은 받은 제목 그대로다(스피너가 돈다).
      name: `${glyph} (s-job-5) → codex`,
      labels: ["/work/repo (s-job-5): 저장된 기록으로 전환", "/work/repo (s-job-5): 예약한 자동 전환 취소"],
    });
  }
  // 다른 언어에서도 같은 틀(원본: 동작)이다.
  act(() => useI18nStore.setState({ language: "en" }));
  expect(reservationLabels()).toEqual(["/work/repo (s-job-5): Continue from saved output", "/work/repo (s-job-5): Cancel scheduled switch"]);
  act(() => useI18nStore.setState({ language: "ko" }));
  // 이름이 생기면 곧바로 그 이름으로 부른다.
  title("⠂ fix login");
  expect(reservationLabels()).toEqual(["fix login (s-job-5): 저장된 기록으로 전환", "fix login (s-job-5): 예약한 자동 전환 취소"]);
});

it("폴더도 모르는 예약은 제목이 스피너뿐이면 세션으로만 부른다(창이 닫힌 때와 같다)", () => {
  reserve("armed", null);
  act(() => useWorkbenchStore.getState().paneTerminalTitle("pane-5", "⠂"));
  expect({ name: reservationName(), label: reservationLabel() })
    .toEqual({ name: "⠂ (s-job-5) → codex", label: "s-job-5: 예약한 자동 전환 취소" });
});

it("제목이 스피너뿐인 실행 중 터미널의 단추 이름은 프레임마다 바뀌지 않고, 보이는 제목은 스피너가 돈다", () => {
  const labels = () => Array.from(row(7).querySelectorAll("button"), button => button.getAttribute("aria-label"));
  const title = (text: string) => act(() => useWorkbenchStore.getState().paneTerminalTitle("pane-7", text));
  // 실행할 때 정해진 제목(데몬의 작업 요약) — 터미널 제목에 이름이 없으면 이것으로 부른다.
  act(() => useWorkbenchStore.getState().upsertWorkload({ ...useWorkbenchStore.getState().workloads.find(w => w.workload_id === "job-7")!, title: "claude" }));
  const named = (name: string) => [`${name} (job-7): 터미널 연결`, `${name} (job-7): 일시정지`, `${name} (job-7): 작업 종료 후 닫기`];
  for (const glyph of ["⠂", "⠐", "◐", "✳"]) {
    title(glyph);
    expect({ shown: titleOf(7), labels: labels() }).toEqual({ shown: glyph, labels: named("claude") });
  }
  // 이름이 생기면 곧바로 그 이름으로 부른다 — 스피너는 이름에 들지 않는다.
  title("⠂ fix login");
  expect({ shown: titleOf(7), labels: labels() }).toEqual({ shown: "fix login", labels: named("fix login") });
  // 저장용 목록에 없는 글리프로 도는 스피너와 대기 표시는 보이는 제목에 남는다 — 단추 이름은 그때도 같다.
  for (const glyph of ["✶", "✻", "✳"]) {
    title(`${glyph} fix login`);
    expect({ shown: titleOf(7), labels: labels() }).toEqual({ shown: `${glyph} fix login`, labels: named("fix login") });
  }
  // 다른 행은 그대로다.
  expect(row(6).querySelector("button")?.getAttribute("aria-label")).toBe("claude task 6 (job-6): 터미널 연결");
});
