/**
 * 대기열의 일괄 재개가 일부만 실패했을 때의 요약 안내.
 *
 * "일시정지 모두 재개"는 개수만 알렸고("일시정지 해제 2개, 실패 1개"), 끝난 대화의 "모두 재개"는 이름만 적었다 —
 * 항목마다 뜬 사유 안내는 같은 자리의 요약에 곧바로 덮였다. 요약이 실패한 터미널의 이름과 사유를 함께 적는다.
 * 사유는 그 줄의 단추(재개 · 터미널 연결)로 하나만 다시 시도했을 때 뜨는 문장과 같다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { t } from "../../i18n";
import { packCatalog } from "../../i18n/catalog";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { DaemonClient } from "../daemon/client";
import { RpcClientError } from "../daemon/client";
import { failedItemsText } from "./failedItemsText";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { SessionController } from "./sessionController";
import { makeLeaf } from "./splitTree";

const more = (count: number) => t("queue.resumeAll.more", { count });

const fakeTerminal = (): TerminalLike => ({
  open: () => undefined, write: () => undefined, resize: () => undefined, dispose: () => undefined,
  onData: () => ({ dispose: () => undefined }), hasSelection: () => false, getSelection: () => "",
  attachCustomKeyEventHandler: () => undefined, loadAddon: () => undefined, element: null, options: { fontSize: 13 },
});
const registry = () => new TerminalRegistry({
  createTerminal: fakeTerminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
});
const workload = (id: string, more: Partial<WorkloadSummary> = {}): WorkloadSummary => ({
  workload_id: `w-${id}`, session_id: `s-${id}`, state: "RUNNING", mode: "shell", priority: 1, title: `term ${id}`,
  cwd: "/work/iyagi", program: "/bin/zsh", reservation_bytes: "0", cpu_slots: 1, enforcement: "observe",
  root_exited: false, cancel_requested: false, connection: "detached",
  relief: { kind: "NONE" }, guard: { kind: "NONE" }, guard_warning: null, protected: false, ...more,
} as WorkloadSummary);

const original = useWorkbenchStore.getState();
beforeEach(() => {
  useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, workloads: [], workloadMemory: {}, toast: null });
});
afterEach(() => {
  vi.useRealTimers();
  useWorkbenchStore.setState(original, true);
});
const toast = () => useWorkbenchStore.getState().toast;

describe("failedItemsText", () => {
  it("사유를 모르면 이름만 적고, 셋째부터는 줄인다", () => {
    expect(failedItemsText([{ title: "a" }], more)).toBe("a");
    expect(failedItemsText([{ title: "a" }, { title: "b", reason: null }, { title: "c", reason: "" }], more))
      .toBe(`a, b${more(1)}`);
  });

  it("사유가 모두 같으면 끝에 한 번만 적는다", () => {
    expect(failedItemsText([{ title: "a", reason: "꽉 찼습니다" }], more)).toBe("a — 꽉 찼습니다");
    expect(failedItemsText(["a", "b", "c", "d"].map(title => ({ title, reason: "꽉 찼습니다" })), more))
      .toBe(`a, b${more(2)} — 꽉 찼습니다`);
  });

  it("사유가 다르면 적은 이름마다 붙이고, 사유를 모르는 이름은 이름만 적는다", () => {
    expect(failedItemsText([{ title: "a", reason: "꽉 찼습니다" }, { title: "b", reason: "이미 끝났습니다" }, { title: "c" }], more))
      .toBe(`a — 꽉 찼습니다; b — 이미 끝났습니다${more(1)}`);
    expect(failedItemsText([{ title: "a" }, { title: "b", reason: "이미 끝났습니다" }], more)).toBe("a; b — 이미 끝났습니다");
  });
});

describe("일시정지 모두 재개의 부분 실패", () => {
  const SUSPENDED = { kind: "SUSPENDED", reason: "manual" } as unknown as WorkloadSummary["guard"];
  /** 일시정지된 작업 셋(build 0·1·2). `refuse`가 돌려준 오류의 작업은 재개가 거절된다. */
  function setup(refuse: (workloadId: string) => Error | null) {
    const resumed: string[] = [];
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      workloadResume: async (params: { workload_id: string }) => {
        const error = refuse(params.workload_id);
        if (error) throw error;
        resumed.push(params.workload_id);
        return {};
      },
    } as unknown as DaemonClient;
    useWorkbenchStore.setState({ workloads: [0, 1, 2].map(n => workload(String(n), { title: `build ${n}`, guard: SUSPENDED })) });
    return { controller: new SessionController({ client, registry: registry(), platform: "darwin" }), resumed };
  }
  const summary = (n: number, failed: number) => t("terminal.workload.resumeAllPartial", { n, failed });
  const sentence = (code: string, message: string) => `${t("terminal.workload.resumeFailed")} (${code}): ${message}`;

  it("실패한 터미널의 이름과 사유를 적고, 그 사유는 그 줄의 재개를 눌렀을 때의 문장과 같다", async () => {
    const stack = setup(id => id === "w-1" ? new RpcClientError("INVALID_STATE", "workload already finished") : null);
    try {
      await stack.controller.resumeAllSuspended();
      const reason = sentence("INVALID_STATE", "workload already finished");
      expect(toast()).toBe(`${summary(2, 1)}: build 1 — ${reason}`);
      expect(stack.resumed).toEqual(["w-0", "w-2"]);
      // 줄의 재개(하나만 다시 시도) — 같은 사유가 그 문장만으로 뜬다.
      useWorkbenchStore.getState().setToast(null);
      await stack.controller.resumeWorkload("w-1", "local");
      expect(toast()).toBe(reason);
    } finally { stack.controller.dispose(); }
  });

  it("모두 같은 사유로 실패하면 사유를 한 번만 적고 셋째부터는 줄인다", async () => {
    const stack = setup(() => new RpcClientError("DAEMON_UNAVAILABLE", "connection closed"));
    try {
      await stack.controller.resumeAllSuspended();
      expect(toast()).toBe(`${summary(0, 3)}: build 0, build 1${more(1)} — ${sentence("DAEMON_UNAVAILABLE", "connection closed")}`);
    } finally { stack.controller.dispose(); }
  });

  it("사유가 서로 다르면 이름마다 붙인다", async () => {
    const stack = setup(id => id === "w-0" ? new RpcClientError("INVALID_STATE", "workload already finished")
      : id === "w-2" ? new RpcClientError("BUSY", "request timed out") : null);
    try {
      await stack.controller.resumeAllSuspended();
      expect(toast()).toBe(`${summary(1, 2)}: build 0 — ${sentence("INVALID_STATE", "workload already finished")}; `
        + `build 2 — ${sentence("BUSY", "request timed out")}`);
    } finally { stack.controller.dispose(); }
  });

  it("모두 재개되면 예전처럼 개수만 알린다", async () => {
    const stack = setup(() => null);
    try {
      await stack.controller.resumeAllSuspended();
      expect(toast()).toBe(t("terminal.workload.resumeAllDone", { n: 3 }));
    } finally { stack.controller.dispose(); }
  });
});

describe("끝난 대화 모두 재개의 부분 실패", () => {
  const record = (id: string, more: Partial<AgentSessionRecord> = {}): AgentSessionRecord => ({
    id: `rec-${id}`, workload_id: `w-${id}`, pty_session_id: `s-${id}`, agent: "claude", agent_session_id: `agent-session-${id}`,
    cwd: "/work/iyagi", title: `conv ${id}`, program: "/usr/local/bin/claude", source: "registry",
    first_seen_at: "2026-09-12T00:00:00Z", last_seen_at: "2026-09-12T01:00:00Z", ended_at: "2026-09-12T01:05:00Z",
    end_reason: "workload_exited", active: false, ...more,
  });
  const ended = (id: string) => workload(id, { state: "FAILED", root_exited: true });
  const summary = (n: number, failed: number, names: string) => t("queue.resumeAll.partialWithNames", { n, failed, names, extra: "" });
  const focus: PaneMeta = { leafId: "leaf-f", viewId: "view-f", sessionId: "s-f", workloadId: "w-f", title: "zsh", cwd: "/here",
    phase: "live", error: null, usage: null, flowBlocked: false };

  /** 끝난 대화 `ids`. `records`가 그 대화의 기록을 돌려주고(없으면 일반 터미널), `launch`가 시작 요청에 답한다. */
  function setup(ids: string[], records: (id: string) => AgentSessionRecord[], launch?: (request: LaunchRequest) => never | undefined) {
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"],
    });
    const launches: LaunchRequest[] = [];
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      agentSessionList: async (params: { workload_id?: string }) => records((params.workload_id ?? "").replace(/^w-/, "")),
      workloadLaunch: async (request: LaunchRequest) => {
        launches.push(request);
        launch?.(request);
        return { session_id: `new-s-${launches.length}`, workload_id: `new-w-${launches.length}` };
      },
      sessionAttach: async () => { throw new Error("attach not needed in this test"); },
    } as unknown as DaemonClient;
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "탭 1", root: makeLeaf("leaf-f", "view-f", "s-f") }],
      activeTabId: "tab-1", focusedLeafId: "leaf-f", panes: { "leaf-f": focus }, workloads: ids.map(ended),
    });
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    return { controller, launches };
  }
  /** 이 컴퓨터의 살아 있는 세션을 상한까지 채운다 — 새 창을 만들기 전에 화면이 먼저 거절한다. */
  const fillSessions = (controller: SessionController) => {
    const live = (controller as unknown as { liveSessions: Set<string> }).liveSessions;
    for (let n = 0; n < 32; n += 1) live.add(`busy-${n}`);
  };

  it("실행 파일을 찾지 못한 대화는 이름 옆에 그 사유를 적는다 — 연 대화의 개수는 그대로 센다", async () => {
    // b는 기록에 실행 파일이 없고 이 컴퓨터에서도 찾지 못한다.
    const stack = setup(["a", "b"], id => [record(id, id === "b" ? { program: null } : {})]);
    try {
      await stack.controller.resumeAgentWorkloads(["w-a", "w-b"]);
      expect(toast()).toBe(summary(1, 1, `term b — ${t("terminal.resume.noProgram", { name: "Claude Code" })}`));
      expect(stack.launches).toHaveLength(1);
    } finally { stack.controller.dispose(); }
  });

  it("세션 상한에 걸린 대화들은 이름을 둘까지 적고 사유(상한)를 한 번 적는다", async () => {
    const stack = setup(["a", "b", "c"], id => [record(id)]);
    try {
      fillSessions(stack.controller);
      await stack.controller.resumeAgentWorkloads(["w-a", "w-b", "w-c"]);
      expect(toast()).toBe(summary(0, 3, `term a, term b${more(1)} — ${t("terminal.session.limit", { count: 32 })}`));
      expect(stack.launches).toHaveLength(0);
    } finally { stack.controller.dispose(); }
  });

  it("줄의 '터미널 연결'로 하나만 다시 시도하면 같은 사유가 그 문장만으로 뜨고, 거듭 눌러도 일반 문구로 바뀌지 않는다", async () => {
    const stack = setup(["a"], id => [record(id)]);
    try {
      fillSessions(stack.controller);
      expect(await stack.controller.attachWorkloadTerminal("w-a", { expectedHostId: "local" })).toBe(false);
      expect(toast()).toBe(t("terminal.session.limit", { count: 32 }));
      // 안내가 떠 있는 동안 다시 누른다 — 예전에는 "세션을 이어서 열지 못했습니다"가 사유를 덮었다.
      expect(await stack.controller.attachWorkloadTerminal("w-a", { expectedHostId: "local" })).toBe(false);
      expect({ toast: toast(), count: useWorkbenchStore.getState().toastCount })
        .toEqual({ toast: t("terminal.session.limit", { count: 32 }), count: 2 });
    } finally { stack.controller.dispose(); }
  });

  it("시작이 거절된 대화는 그 창에 남은 오류를 사유로 적는다", async () => {
    const stack = setup(["a"], id => [record(id)], () => { throw new RpcClientError("SESSION_LIMIT", "live session limit reached"); });
    try {
      await stack.controller.resumeAgentWorkloads(["w-a"]);
      const failed = Object.values(useWorkbenchStore.getState().panes).find(pane => pane.phase === "failed");
      expect(failed?.error).toContain("SESSION_LIMIT");
      expect(toast()).toBe(summary(0, 1, `term a — ${failed!.error}`));
    } finally { stack.controller.dispose(); }
  });

  it("사유가 서로 다르면 이름마다 붙이고, 기록이 없어 건너뛴 터미널은 이름만 적는다", async () => {
    // a: 실행 파일 없음, plain: 대화 기록이 없는 일반 터미널(사유 안내가 없다).
    const stack = setup(["a", "plain"], id => id === "plain" ? [] : [record(id, { program: null })]);
    try {
      await stack.controller.resumeAgentWorkloads(["w-a", "w-plain"]);
      expect(toast()).toBe(summary(0, 2, `term a — ${t("terminal.resume.noProgram", { name: "Claude Code" })}; term plain`));
    } finally { stack.controller.dispose(); }
  });

  it("그사이 다른 일로 뜬 안내를 실패 사유로 적지 않는다", async () => {
    let finish!: () => void;
    const pending = new Promise<AgentSessionRecord[]>(resolve => { finish = () => resolve([]); });
    const stack = setup(["plain"], () => pending as unknown as AgentSessionRecord[]);
    try {
      const run = stack.controller.resumeAgentWorkloads(["w-plain"]);
      // 기록을 묻는 동안 다른 동작이 안내를 띄운다(이 터미널의 실패와 무관하다).
      stack.controller.toast("다른 터미널의 안내");
      finish();
      await run;
      expect(toast()).toBe(summary(0, 1, "term plain"));
    } finally { finish(); stack.controller.dispose(); }
  });
});

it("요약에 쓰는 문구는 프로덕션에서 이 동작들이 도는 화면(워크벤치)의 사전에 두 언어 모두 들어 있다", () => {
  // 개발 서버와 vitest는 모든 문구를 함께 읽어 프로덕션 분할에서 빠진 키(원시 키 노출)를 놓친다.
  // 두 일괄 재개는 워크벤치(메뉴·대기열·확인 창)에서만 부른다 — 시작 사전과 워크벤치 사전이 함께 올라와 있다.
  const loaded = [packCatalog("startup"), packCatalog("workbench")];
  for (const key of ["terminal.workload.resumeAllPartial", "terminal.workload.resumeFailed", "queue.resumeAll.partialWithNames",
    "queue.resumeAll.more", "terminal.resume.noProgram", "terminal.session.limit"]) {
    const found = (lang: "ko" | "en") => loaded.some(catalog => !!catalog[lang][catalog.keys.indexOf(key)]);
    expect({ key, ko: found("ko"), en: found("en") }).toEqual({ key, ko: true, en: true });
  }
});
