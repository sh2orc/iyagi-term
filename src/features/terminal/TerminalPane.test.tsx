import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneExitInfo, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "./sessionController";
import { agentMissionMenuItems, TerminalPane } from "./TerminalPane";
import type { AgentStatus } from "../../generated/AgentStatus";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { t, useI18nStore } from "../../i18n";
import { clearTerminalActivity, recordSessionOutput } from "./activity";

// React's server snapshot is fixed when the Zustand store is created. Read the
// current state directly so each case can exercise the requested pane phase.
vi.mock("../../store/workbenchStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../store/workbenchStore")>();
  const store = actual.useWorkbenchStore;
  return {
    ...actual,
    useWorkbenchStore: Object.assign(
      (selector: (state: ReturnType<typeof store.getState>) => unknown) => selector(store.getState()),
      store,
    ),
  };
});

// useI18n의 언어도 서버 렌더에서는 처음 값에 고정된다 — 시험이 고른 언어를 읽게 한다.
vi.mock("../../i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../i18n")>();
  return {
    ...actual,
    useI18n: () => ({ language: actual.resolveLanguage(actual.useI18nStore.getState().language), t: actual.t }),
  };
});

const initialLanguage = useI18nStore.getState().language;

const pane: PaneMeta = {
  leafId: "leaf-1",
  viewId: "view-1",
  sessionId: "session-1",
  workloadId: "workload-1",
  title: "zsh",
  cwd: "/tmp",
  phase: "replaying",
  error: null,
  usage: null,
  flowBlocked: false,
};

function renderPaneWith(overrides: Partial<PaneMeta>): string {
  useWorkbenchStore.setState({
    panes: { [pane.leafId]: { ...pane, ...overrides } },
    focusedLeafId: pane.leafId,
    broadcastInput: false,
  });
  return renderToStaticMarkup(
    <ControllerContext.Provider value={{ registry: {} } as SessionController}>
      <TerminalPane leafId={pane.leafId} />
    </ControllerContext.Provider>,
  );
}

function renderPane(phase: PaneMeta["phase"]): string {
  return renderPaneWith({ phase });
}

afterEach(() => {
  useWorkbenchStore.setState({ panes: {}, focusedLeafId: null, broadcastInput: false });
});

describe("TerminalPane replay visibility", () => {
  it("복구 중인 pane을 busy로 표시하고 replay phase를 DOM에 노출한다", () => {
    const html = renderPane("replaying");

    expect(html).toContain('class="pane-body" data-phase="replaying" aria-busy="true"');
    expect(html).toContain("기록 재생 중…");
  });

  it("재생 중 오버레이는 터미널을 가리지 않고 반투명 배지로만 알린다", () => {
    const html = renderPane("replaying");

    // 화면을 통째로 덮는 오버레이가 아니라 위에 얹는 배지 판(pill)이다 —
    // 터미널이 비치므로 재생이 살아 보이고 숨김→드러냄 깜빡임도 없다.
    expect(html).toContain('class="pane-overlay pane-overlay-replay" role="status"');
    expect(html).toContain('class="pane-replay-badge"');
    expect(html).toContain("기록 재생 중…");
  });

  it("재생 중 모아 둔 입력이 있을 때만 배지에 \"입력 보관 중\"을 덧붙인다", () => {
    // 입력은 화면에 보이지 않고 모여 있다 — 사용자가 입력이 들어갔는지 알 수 있게 한다.
    expect(renderPane("replaying")).not.toContain("입력 보관 중");
    const html = renderPaneWith({ heldInput: true });
    expect(html).toContain("기록 재생 중… · 입력 보관 중");
    expect(html).toContain(`title="${t("terminal.overlay.replayingHeldDetail")}"`);
  });

  it("시작·실패·종료 오버레이는 그대로 화면을 덮는다", () => {
    expect(renderPane("starting")).toContain('<div class="pane-overlay" role="status">');
    expect(renderPaneWith({ phase: "failed", error: "boom" })).toContain(
      'class="pane-overlay pane-overlay-error" role="alert"',
    );
    expect(renderPane("exited")).toContain('class="pane-overlay pane-overlay-exited" role="status"');
  });

  it.each(["ko", "en"] as const)("저널이 없는 복원 실패는 원인과 다음 행동을 앱 언어로 안내한다 (%s)", (language) => {
    useI18nStore.setState({ language });
    try {
      const raw = "세션에 연결하지 못했습니다 (INVALID_ARGUMENT): session journal is unavailable";
      const html = renderPaneWith({ phase: "failed", error: raw });
      const expected = `${t("terminal.session.attachFailed")}. ${t("terminal.session.journalUnavailable")}`.replaceAll("'", "&#x27;");
      expect(html).toContain(expected);
      expect(html).toContain(`title="${raw}"`);
      expect(html).toContain(t("terminal.resume.newShell"));
    } finally {
      useI18nStore.setState({ language: initialLanguage });
    }
  });

  it("live 전환 뒤에는 busy 표시를 제거한다", () => {
    const html = renderPane("live");

    expect(html).toContain('class="pane-body" data-phase="live"');
    expect(html).not.toContain('aria-busy="true"');
  });

  it("정상 상태(live)의 '실행 중' 문구는 헤더에 적지 않고, 그 밖의 phase만 적는다", () => {
    expect(renderPane("live")).not.toContain("pane-state");
    const replaying = renderPane("replaying");
    expect(replaying).toContain("pane-state state-replaying");
    expect(replaying).toContain(t("monitor.phase.replaying"));
  });
});

/**
 * pane 메뉴 버튼(04-ui §2-5): 메뉴 자체는 클릭으로만 열리므로(포털·초점은
 * 브라우저의 일) 여기서는 "여는 길이 헤더에 있고, 처음부터 열려 있지는
 * 않다"만 고정한다.
 */
describe("pane 메뉴 버튼(04-ui §2-5)", () => {
  it("닫기 버튼 앞에 서고, 메뉴를 여는 버튼임을 알린다", () => {
    const html = renderPaneWith({ phase: "live" });

    expect(html).toContain('class="pane-menu"');
    expect(html).toContain(`aria-label="${t("app.paneMenu.aria")}"`);
    expect(html).toContain('aria-haspopup="menu"');
    expect(html.indexOf("pane-menu")).toBeLessThan(html.indexOf("pane-close"));
    // 눌러야 열린다 — 처음부터 떠 있지 않다.
    expect(html).not.toContain('role="menu"');
  });
});

describe("에이전트 세션 배지(04-ui §5)", () => {
  const agent = {
    agent: "claude",
    pid: 4321,
    detected_at_ms: 1000,
    session_id: "0123456789abcdef",
    session_name: null,
    session_source: "registry" as const,
    session_status: null as string | null,
  };

  it("세션 이름이 없으면 id 앞 8자를 이름 뒤에 붙이고 툴팁에 재개 명령을 담는다", () => {
    const html = renderPaneWith({ phase: "live", agent });

    expect(html).toContain("pane-agent-badge agent-claude");
    expect(html).toContain("Claude Code");
    expect(html).toContain("01234567");
    expect(html).toContain("세션 id: 0123456789abcdef");
    expect(html).toContain("claude --resume 0123456789abcdef");
    expect(html).not.toContain("agent-busy");
  });

  it("에이전트가 붙인 이름이 있으면 그 이름을 쓴다", () => {
    const html = renderPaneWith({ phase: "live", agent: { ...agent, session_name: "iyagi-7d" } });
    // 보이는 표시는 이름, 전체 id는 툴팁에만 남는다.
    expect(html).toContain('<span class="pane-agent-session"> \u00b7 iyagi-7d</span>');
    expect(html).not.toContain("\u00b7 01234567");
  });

  it("세션 id를 모르면 아무 표시도 붙이지 않는다", () => {
    const html = renderPaneWith({ phase: "live", agent: { ...agent, session_id: null } });
    expect(html).toContain("Claude Code");
    expect(html).not.toContain("pane-agent-session");
    expect(html).not.toContain("세션 id");
  });

  it("busy를 보고해도 배지에는 상태 점을 붙이지 않는다 — 타이틀 앞 마커로만 알린다", () => {
    const html = renderPaneWith({ phase: "live", agent: { ...agent, session_status: "busy" } });
    expect(html).toContain('class="pane-agent-badge agent-claude"');
    expect(html).not.toContain("agent-busy");
  });

  it("busy·shell이면 타이틀 앞에 작업 중 마커를 둔다", () => {
    for (const session_status of ["busy", "shell"]) {
      const html = renderPaneWith({ phase: "live", agent: { ...agent, session_status } });
      expect(html).toContain('class="pane-agent-marker working"');
      expect(html).toContain(t("terminal.agent.working", { name: "Claude Code" }));
      // 마커는 타이틀 앞이다 — iTerm2에서 CLI가 제목에 스피너를 넣는 그 자리.
      expect(html.indexOf("pane-agent-marker")).toBeLessThan(html.indexOf("pane-title"));
    }
  });

  it("waiting이면 확인 대기 마커를 둔다", () => {
    const html = renderPaneWith({ phase: "live", agent: { ...agent, session_status: "waiting" } });
    expect(html).toContain('class="pane-agent-marker waiting"');
    expect(html).toContain(t("terminal.agent.waiting", { name: "Claude Code" }));
    expect(html).not.toContain("agent-busy");
  });

  it("idle이거나 상태를 모르고 출력도 없으면 마커가 없다", () => {
    for (const session_status of ["idle", null]) {
      const html = renderPaneWith({ phase: "live", agent: { ...agent, session_status } });
      expect(html).not.toContain("pane-agent-marker");
    }
  });

  it("live가 아닌 pane에는 마커를 두지 않는다", () => {
    const html = renderPaneWith({ phase: "exited", agent: { ...agent, session_status: "busy" } });
    expect(html).not.toContain("pane-agent-marker");
  });

  it("codex는 그 CLI의 재개 명령을 툴팁에 넣는다", () => {
    const html = renderPaneWith({ phase: "live", agent: { ...agent, agent: "codex" } });
    expect(html).toContain("codex resume 0123456789abcdef");
  });
});

describe("이어서 열 수 있는 종료 pane 오버레이(04-ui §5)", () => {
  const resume = {
    recordId: "rec-1",
    agent: "claude" as const,
    agentSessionId: "0123456789abcdef",
    cwd: "/work/iyagi",
    title: "iyagi",
    program: "/opt/bin/claude",
  };

  it("어떤 세션을 어디서 여는지와 세 가지 선택지를 낸다", () => {
    const html = renderPaneWith({ phase: "exited", sessionId: null, workloadId: null, resume });

    expect(html).toContain("pane-overlay-resume");
    expect(html).toContain(t("terminal.resume.title", { agent: "Claude Code" }));
    expect(html).toContain("iyagi");
    expect(html).toContain("/work/iyagi");
    expect(html).toContain(t("terminal.resume.open"));
    expect(html).toContain(t("terminal.resume.newShell"));
    expect(html).toContain(t("terminal.overlay.close"));
    // 평범한 종료 문구는 이 오버레이가 대신한다.
    expect(html).not.toContain(t("terminal.overlay.exited"));
  });

  it("세션 이름과 작업 경로를 한 줄에 둬 제목·위치·선택지 세 줄로 그린다", () => {
    const html = renderPaneWith({ phase: "exited", sessionId: null, workloadId: null, resume });
    const where = html.match(/<p class="pane-resume-where">(.*?)<\/p>/s)?.[1] ?? "";
    expect(where).toContain("iyagi");
    expect(where).toContain("/work/iyagi");
    // 예전처럼 경로를 별도 <p>로 그리지 않는다.
    expect(html).not.toMatch(/<p class="pane-resume-cwd"/);
  });

  it("홈 아래 경로는 ~로 줄여 보이고 툴팁에는 원문을 남긴다", () => {
    useWorkbenchStore.setState({ homeDir: "/work" });
    try {
      const html = renderPaneWith({ phase: "exited", sessionId: null, workloadId: null, resume, cwd: "/work/other" });
      expect(html).toContain(">~/iyagi<");
      expect(html).toContain(`${t("terminal.resume.cwdLabel")}: /work/iyagi`);
      // 헤더의 cwd도 같은 규칙, 툴팁은 원문.
      expect(html).toContain('<span class="pane-cwd"><span class="pane-cwd-dir">~/</span><span class="pane-cwd-base">other</span></span>');
      expect(html).toContain('title="/work/other"');
    } finally {
      useWorkbenchStore.setState({ homeDir: null });
    }
  });

  it("헤더 경로는 마지막 폴더 이름을 따로 그린다 — 좁은 창에서는 앞쪽부터 줄어든다", () => {
    // 예전에는 경로 끝이 잘려 좁은 분할 창들이 모두 "/Users/dev/work/comp…"로 같아 보였다.
    const posix = renderPaneWith({ cwd: "/Users/dev/work/company/services/billing-api" });
    expect(posix).toContain('<span class="pane-cwd-dir">/Users/dev/work/company/services/</span><span class="pane-cwd-base">billing-api</span>');
    const windows = renderPaneWith({ cwd: "C:\\work\\services\\billing-worker" });
    expect(windows).toContain('<span class="pane-cwd-dir">C:\\work\\services\\</span><span class="pane-cwd-base">billing-worker</span>');
  });

  it("세션 이름 툴팁에 전체 id와 그 CLI의 재개 명령을 넣는다(배지와 같은 규칙)", () => {
    const html = renderPaneWith({ phase: "exited", sessionId: null, workloadId: null, resume });
    expect(html).toContain(t("terminal.agent.sessionId", { id: "0123456789abcdef" }));
    expect(html).toContain("claude --resume 0123456789abcdef");
  });

  it("재접속 뒤 이어서 열 대화가 있어도 데몬 재시작 사유를 표시한다", () => {
    const error = t("terminal.session.daemonRestarted");
    const html = renderPaneWith({ phase: "exited", resume, error, exit: null });
    expect(html).toContain(error);
    expect(html).toContain(t("terminal.resume.open"));
  });

  it("비정상 종료면 제목 아래에 사유 한 줄을 더한다", () => {
    const exit: PaneExitInfo = { code: 1, reason: "process_exit", detail: null };
    const html = renderPaneWith({ phase: "exited", sessionId: null, workloadId: null, resume, exit });
    expect(html).toContain("pane-exit-reason");
    expect(html).toContain(t("monitor.exit.processExit", { code: 1 }));
    // 사유는 제목과 위치 줄 사이에 온다.
    expect(html.indexOf("pane-resume-title")).toBeLessThan(html.indexOf("pane-exit-reason"));
    expect(html.indexOf("pane-exit-reason")).toBeLessThan(html.indexOf("pane-resume-where"));
  });

  it.each(["ko", "en"] as const)("출력 저장 중단 시 디스크 부족과 저널 한도를 구분한다 (%s)", language => {
    useI18nStore.setState({ language });
    try {
      for (const [detail, key] of [["DISK_FULL", "monitor.exit.diskFull"], ["JOURNAL_LIMIT", "monitor.exit.journalCap"]] as const) {
        const exit: PaneExitInfo = { code: 0, reason: "journal_limit", detail };
        for (const target of [undefined, resume]) {
          const html = renderPaneWith({ phase: "exited", resume: target, exit });
          expect(html).not.toContain(t("monitor.exit.journalLimit"));
          expect(html).toContain(t(key));
          expect(html).toContain(t("monitor.exit.detail", { detail }));
          expect(html).toContain(t(target ? "terminal.resume.open" : "terminal.overlay.restart"));
        }
      }
      const exit: PaneExitInfo = { code: null, reason: "journal_limit", detail: null };
      expect(renderPaneWith({ phase: "exited", exit })).toContain(t("monitor.exit.journalLimit"));
    } finally {
      useI18nStore.setState({ language: initialLanguage });
    }
  });

  const quietExits: Array<[string, PaneExitInfo]> = [
    ["정상 종료(코드 0)", { code: 0, reason: "process_exit", detail: null }],
    ["사용자 취소", { code: null, reason: "cancelled", detail: null }],
  ];
  it.each(quietExits)("%s는 세 줄 그대로 — 사유 줄을 붙이지 않는다", (_label, exit) => {
    const html = renderPaneWith({ phase: "exited", sessionId: null, workloadId: null, resume, exit });
    expect(html).not.toContain("pane-exit-reason");
  });

  it("이어서 열 대화가 둘 이상이면(데몬 재시작 등) 한 번에 여는 버튼을 더한다 — 같은 대화·줄에 선 pane은 세지 않는다", () => {
    const other = { ...resume, recordId: "rec-2", agentSessionId: "fedcba9876543210" };
    const self: PaneMeta = { ...pane, phase: "exited", resume };
    const withPanes = (...extra: PaneMeta[]) => {
      useWorkbenchStore.setState({
        panes: Object.fromEntries([self, ...extra].map((p) => [p.leafId, p])),
        focusedLeafId: pane.leafId,
      });
      return renderToStaticMarkup(
        <ControllerContext.Provider value={{ registry: {} } as SessionController}>
          <TerminalPane leafId={pane.leafId} />
        </ControllerContext.Provider>,
      );
    };
    const openAll = (n: number) => t("terminal.resume.openAll", { n });
    const exited = (leafId: string, info: typeof resume, extra: Partial<PaneMeta> = {}): PaneMeta =>
      ({ ...pane, leafId, viewId: `view-${leafId}`, phase: "exited", resume: info, ...extra });

    expect(withPanes()).not.toContain(openAll(1));
    expect(withPanes(exited("leaf-2", resume))).not.toContain("모두 이어서 열기");
    expect(withPanes(exited("leaf-2", other, { pendingStart: "turn" }))).not.toContain("모두 이어서 열기");
    const queued = exited("leaf-2", other, { pendingStart: "turn" });
    const duplicate = exited("leaf-3", other);
    expect(withPanes(queued, duplicate)).not.toContain(openAll(2));
    expect(withPanes(duplicate, queued)).not.toContain(openAll(2));
    expect(withPanes(queued, { ...duplicate, hostId: "remote" })).toContain(openAll(2));
    expect(withPanes(exited("leaf-2", other, { phase: "live" }))).not.toContain("모두 이어서 열기");
    const html = withPanes(exited("leaf-2", other), exited("leaf-3", resume));
    expect(html).toContain(`>${openAll(2)}</button>`);
    expect(html).toContain(t("terminal.resume.openAll.title", { n: 2 }));
  });

  it("재개 기록이 없으면 기존 종료 오버레이 그대로다", () => {
    const html = renderPaneWith({ phase: "exited", resume: null });
    expect(html).toContain(t("terminal.overlay.exited"));
    expect(html).not.toContain("pane-overlay-resume");
  });
});

describe("시작 줄 대기 표시(P2-5)", () => {
  const resume = {
    recordId: "rec-1",
    agent: "claude" as const,
    agentSessionId: "0123456789abcdef",
    cwd: "/work/iyagi",
    title: "iyagi",
    program: "/opt/bin/claude",
  };

  it("메모리 여유를 기다리면 그 이유와 '지금 시작'을 이어서 열기 오버레이 대신 보인다", () => {
    const html = renderPaneWith({ phase: "exited", sessionId: null, workloadId: null, resume, pendingStart: "memory" });
    expect(html).toContain("pane-overlay-waiting");
    expect(html).toContain(t("terminal.resume.waitingMemory"));
    expect(html).toContain(t("terminal.resume.startNow"));
    expect(html).toContain(t("terminal.resume.title", { agent: "Claude Code" }));
    expect(html).not.toContain("pane-overlay-resume");
    // 제목은 같지만 "이어서 열기" 버튼은 없다 — 이미 열기로 했다.
    expect(html).not.toContain(`>${t("terminal.resume.open")}</button>`);
  });

  it("빌드·시험이 끝나기를 기다리면 그 이유와 '지금 시작'을 보인다", () => {
    const html = renderPaneWith({ phase: "exited", sessionId: null, workloadId: null, resume, pendingStart: "heavy" });
    expect(html).toContain(t("terminal.resume.waitingHeavy"));
    expect(html).toContain(t("terminal.resume.startNow"));
  });

  it("차례를 기다리는 새 pane(시작 중)도 같은 표시를 쓴다", () => {
    const html = renderPaneWith({ phase: "starting", sessionId: null, workloadId: null, resume, pendingStart: "turn" });
    expect(html).toContain(t("terminal.resume.waitingTurn"));
    expect(html).not.toContain(t("terminal.overlay.starting"));
  });
});

describe("가드 경고 칩(08 §5 guard_warning)", () => {
  it("shows guard state only for the pane's host when workload IDs collide", () => {
    const previous = useWorkbenchStore.getState();
    const base = {
      workload_id: "workload-1", session_id: "session-1", mode: "shell" as const, state: "RUNNING" as const, priority: 1, title: "zsh", cwd: "/tmp",
      program: "/bin/zsh", reservation_bytes: "0", cpu_slots: 1, enforcement: "observe" as const, root_exited: false,
      cancel_requested: false, connection: "attached" as const, relief: { kind: "NONE" as const },
      guard: { kind: "SUSPENDED" as const, since_ms: "1", reason: "memory_limit" as const, manual: false, partial: false },
      guard_warning: "cpu_limit" as const, protected: false,
    };
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map() });
      useWorkbenchStore.getState().upsertWorkload(base);
      useWorkbenchStore.getState().upsertWorkload({ ...base, hostId: "remote", guard: { kind: "NONE" }, guard_warning: null } as unknown as WorkloadSummary);
      const remote = renderPaneWith({ phase: "live", hostId: "remote" });
      expect(remote).not.toContain('class="pane-guard"');
      expect(remote).not.toContain("pane-guard-warning");
      const local = renderPaneWith({ phase: "live", hostId: "local" });
      expect(local).toContain('class="pane-guard"');
      expect(local).toContain("pane-guard-warning");
    } finally { useWorkbenchStore.setState(previous); }
  });

  function renderWithWarning(warning: "host_memory_pressure" | "cpu_limit" | null, state: "RUNNING" | "SUCCEEDED" = "RUNNING"): string {
    useWorkbenchStore.getState().upsertWorkload({
      workload_id: "workload-1", session_id: "session-1", mode: "shell", state, priority: 1, title: "zsh", cwd: "/tmp",
      program: "/bin/zsh", reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", root_exited: false,
      cancel_requested: false, connection: "attached", relief: { kind: "NONE" }, guard: { kind: "NONE" },
      guard_warning: warning, protected: false,
    });
    try {
      return renderPaneWith({ phase: "live" });
    } finally {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map() });
    }
  }

  it("보고 있는 세션이 메모리 압력의 주범이면 경고 칩과 설명을 단다", () => {
    const html = renderWithWarning("host_memory_pressure");
    expect(html).toContain('class="pane-guard-warning"');
    expect(html).toContain(t("terminal.pane.guardWarning.memory"));
    expect(html).toContain(t("terminal.pane.guardWarning.hostMemoryDetail"));
  });

  it("CPU 한도 경고는 CPU 문구로, 경고가 없거나 끝난 작업이면 칩이 없다", () => {
    expect(renderWithWarning("cpu_limit")).toContain(t("terminal.pane.guardWarning.cpu"));
    expect(renderWithWarning(null)).not.toContain("pane-guard-warning");
    expect(renderWithWarning("host_memory_pressure", "SUCCEEDED")).not.toContain("pane-guard-warning");
  });
});

describe("에이전트 배지의 현재 모델·effort(/model·/effort 즉시 반영)", () => {
  const base = {
    agent: "claude",
    pid: 42,
    detected_at_ms: 1,
    session_id: "0123456789abcdef",
    session_name: null,
    session_source: null,
    session_status: "idle",
  };

  it.each(["glm-5", "GLM-4.7", " glm-5.1 "])("Claude의 %s 모델은 Z.ai로 표시한다", (model) => {
    const html = renderPaneWith({ phase: "live", agent: { ...base, model } });
    expect(html).toContain("Z.ai");
    expect(html).toContain(t("terminal.agent.tooltip", { name: "Z.ai" }));
    expect(html).not.toContain(">Claude Code");
  });

  it("GLM이 아닌 Claude와 다른 CLI는 이름을 유지한다", () => {
    expect(renderPaneWith({ phase: "live", agent: { ...base, model: "Opus 5" } })).toContain(">Claude Code");
    expect(renderPaneWith({ phase: "live", agent: { ...base, agent: "codex", model: "glm-5" } })).toContain(">Codex");
  });

  it("모델과 effort를 줄여 배지에 붙이고 원문은 툴팁에 둔다", () => {
    const html = renderPaneWith({
      phase: "live",
      agent: { ...base, model: "Opus 5 (1M context)", effort: "xhigh", model_source: "status_line" },
    });
    expect(html).toContain('<span class="pane-agent-model"> · Opus 5 (1M) · xhigh</span>');
    expect(html).toContain(t("terminal.agent.model", { model: "Opus 5 (1M context)" }));
    expect(html).toContain(t("terminal.agent.effort", { effort: "xhigh" }));
    expect(html).not.toContain(t("terminal.agent.modelProvisional"));
  });

  it("Kimi Code의 provider·모델·effort를 배지에 표시한다", () => {
    const html = renderPaneWith({
      phase: "live",
      agent: {
        ...base,
        agent: "kimi",
        provider: "Kimi Code",
        model: "K3.1 Pro",
        effort: "high",
        model_source: "config",
      },
    });
    expect(html).toContain(">Kimi Code");
    expect(html).toContain('<span class="pane-agent-model"> · K3.1 Pro · high</span>');
  });

  it("세션 기록 전 잠정값은 provisional로 구분하고 툴팁에 알린다", () => {
    const html = renderPaneWith({
      phase: "live",
      agent: { ...base, model: "sonnet", effort: "high", model_source: "defaults" },
    });
    expect(html).toContain('class="pane-agent-model provisional"');
    expect(html).toContain(t("terminal.agent.modelProvisional"));
  });

  it("모델·effort를 모르면 모델 표시를 붙이지 않는다", () => {
    const html = renderPaneWith({ phase: "live", agent: { ...base } });
    expect(html).not.toContain("pane-agent-model");
  });
});

describe("pane 제목의 mcode 표시(프로그램·모델·effort)", () => {
  const mcode = {
    agent: "mcode",
    pid: 77,
    detected_at_ms: 1,
    session_id: "0123456789abcdef",
    session_name: null,
    session_source: null,
    session_status: "idle",
  };

  it("화면 상태줄에서 읽은 모델·effort를 제목 뒤에 붙인다", () => {
    const html = renderPaneWith({ phase: "live", mcodeStatus: { model: "M4", effort: "max" } });
    expect(html).toContain('class="pane-status-label"');
    expect(html).toContain("MiniMax Code · M4 · max");
  });

  it("좁아서 상태줄에 값이 없으면 데몬이 mcode 기록에서 읽은 값으로 대신한다", () => {
    const html = renderPaneWith({
      phase: "live",
      agent: { ...mcode, model: "M4", effort: "max", model_source: "transcript" },
    });
    expect(html).toContain('class="pane-status-label"');
    expect(html).toContain("MiniMax Code · M4 · max");
    // 배지에는 모델을 또 붙이지 않는다 — 제목 라벨이 정본이다(툴팁에는 남는다).
    expect(html).not.toContain("pane-agent-model");
    expect(html).toContain(t("terminal.agent.model", { model: "M4" }));
  });

  it("화면 값이 데몬 값과 다르면 화면에 보이는 값을 제목에 쓴다", () => {
    const html = renderPaneWith({
      phase: "live",
      agent: { ...mcode, model: "M4", effort: "max", model_source: "transcript" },
      mcodeStatus: { model: "M4", effort: "high" },
    });
    expect(html).toContain("MiniMax Code · M4 · high");
    expect(html).not.toContain("MiniMax Code · M4 · max");
  });

  it("다른 에이전트는 제목 라벨을 붙이지 않고 배지에 모델을 보여 준다", () => {
    const html = renderPaneWith({
      phase: "live",
      agent: { ...mcode, agent: "codex", model: "gpt-5.6-sol", effort: "high" },
    });
    expect(html).not.toContain("pane-status-label");
    expect(html).toContain('<span class="pane-agent-model"> · gpt-5.6-sol · high</span>');
  });
});

describe("마지막 출력 경과 배지(에이전트 pane)", () => {
  const agent = {
    agent: "claude",
    pid: 4321,
    detected_at_ms: 1000,
    session_id: null,
    session_name: null,
    session_source: null,
    session_status: null as string | null,
  };

  afterEach(() => {
    clearTerminalActivity(pane.sessionId ?? "session-1");
    vi.useRealTimers();
    useI18nStore.setState({ language: initialLanguage });
  });

  /** 시각을 고정하고 pane 세션의 마지막 출력을 elapsedMs 전으로 둔다. */
  function seedLastOutput(elapsedMs: number): void {
    vi.useFakeTimers({ now: new Date("2026-01-15T14:00:00").getTime() });
    recordSessionOutput("session-1");
    vi.advanceTimersByTime(elapsedMs);
  }

  it("에이전트가 감지된 live pane에 경과를 적는다 — 90초면 '1분'", () => {
    seedLastOutput(90_000);
    const html = renderPaneWith({ phase: "live", agent });

    expect(html).toContain("pane-last-output");
    expect(html).toContain(t("terminal.pane.lastOutput.label", { elapsed: t("terminal.pane.lastOutput.minutes", { n: 1 }) }));
    expect(html).not.toContain("pane-last-output stale");
  });

  it.each([
    ["ko", /오후\s2:00:00/],
    ["en", /2:00:00\sPM/],
  ] as const)("툴팁의 마지막 출력 시각은 시스템이 아닌 앱 언어로 쓴다 (%s)", (language, time) => {
    // 절대 시각은 툴팁에 — 배지 텍스트와 함께 근거를 남긴다. 한국어 화면에 "2:00:00 PM"이 섞여 나왔다.
    useI18nStore.setState({ language });
    seedLastOutput(90_000);
    const html = renderPaneWith({ phase: "live", agent });
    const tooltip = t("terminal.pane.lastOutput.tooltip", { time: new Date("2026-01-15T14:00:00").toLocaleTimeString(language) });
    expect(tooltip).toMatch(time);
    expect(html).toContain(`title="${tooltip}"`);
  });

  it("30분 이상 조용하면 한 단계 더 강조한다", () => {
    seedLastOutput(40 * 60_000);
    const html = renderPaneWith({ phase: "live", agent });

    expect(html).toContain('class="pane-last-output stale-old"');
    expect(html).toContain(t("terminal.pane.lastOutput.minutes", { n: 40 }));
  });

  it("마지막 출력이 10초 이내면 띄우지 않고, 10초부터 초 단위로 적는다", () => {
    seedLastOutput(9_000);
    expect(renderPaneWith({ phase: "live", agent })).not.toContain("pane-last-output");

    vi.advanceTimersByTime(1_000);
    const html = renderPaneWith({ phase: "live", agent });
    expect(html).toContain(t("terminal.pane.lastOutput.label", { elapsed: t("terminal.pane.lastOutput.seconds", { n: 10 }) }));
  });

  it("출력 기록이 없으면(세션 막 시작) 배지를 띄우지 않는다", () => {
    const html = renderPaneWith({ phase: "live", agent });
    expect(html).not.toContain("pane-last-output");
  });

  it("에이전트가 없는 pane에는 경과를 보이지 않는다", () => {
    seedLastOutput(40 * 60_000);
    const html = renderPaneWith({ phase: "live", agent: null });
    expect(html).not.toContain("pane-last-output");
  });

  it("live가 아닌 pane에는 경과를 보이지 않는다", () => {
    seedLastOutput(90_000);
    const html = renderPaneWith({ phase: "exited", agent });
    expect(html).not.toContain("pane-last-output");
  });
});

/**
 * 압력 완화 배지(08-pressure-relief §2): 상태만 알리고, 툴팁이 자동/수동·
 * 경과·부분 적용을 설명한다. 보호 표시는 따로 선다.
 */
describe("TerminalPane 완화 배지", () => {
  afterEach(() => useWorkbenchStore.setState({ host: null }));

  it("양보 중인 pane에 배지를 세우고 자동 양보 사유를 툴팁에 담는다", () => {
    const html = renderPaneWith({
      phase: "live",
      relief: { kind: "YIELDED", sinceMs: null, manual: false, partial: false },
    });

    expect(html).toContain('class="pane-relief" role="status"');
    expect(html).toContain(t("terminal.pane.yielded"));
    expect(html).toContain(t("terminal.pane.yieldedAuto"));
    expect(html).not.toContain(t("terminal.pane.yieldedPartial"));
    expect(html).not.toContain("pane-protected");
  });

  it("수동 양보와 부분 적용, 경과를 툴팁 한 줄에 잇는다", () => {
    // 경과는 데몬의 monotonic 시계 기준이다 — 마지막 host sample과 비교한다.
    useWorkbenchStore.setState({
      host: { monotonic_ms: 100_000 } as unknown as NonNullable<
        ReturnType<typeof useWorkbenchStore.getState>["host"]
      >,
    });
    const html = renderPaneWith({
      phase: "live",
      relief: { kind: "YIELDED", sinceMs: 40_000, manual: true, partial: true },
    });

    expect(html).toContain(t("terminal.pane.yieldedManual"));
    expect(html).toContain(
      t("terminal.pane.yieldedSince", { elapsed: t("terminal.pane.lastOutput.minutes", { n: 1 }) }),
    );
    expect(html).toContain(t("terminal.pane.yieldedPartial"));
  });

  it("보호 표시는 양보와 별개로 선다", () => {
    const html = renderPaneWith({ phase: "live", protected: true });

    expect(html).toContain("pane-protected");
    expect(html).toContain(t("terminal.pane.protected"));
    expect(html).not.toContain("pane-relief");
  });

  it("완화가 없으면 아무 배지도 그리지 않는다", () => {
    const html = renderPaneWith({ phase: "live", relief: { kind: "NONE" }, protected: false });

    expect(html).not.toContain("pane-relief");
    expect(html).not.toContain("pane-protected");
  });
});

describe("TerminalPane ⋯ 메뉴 — 이 저장소에서 AI 팀에 맡기기", () => {
  const agent = { agent: "claude" } as AgentStatus;

  afterEach(() => useWorkbenchStore.setState({ modal: null }));

  it("에이전트가 없는 pane에는 항목이 없다", () => {
    expect(agentMissionMenuItems({ agent: null, project: "/repo", cwd: "/repo/src" }, 1, t)).toEqual([]);
  });

  it("에이전트 pane은 git 최상위(없으면 cwd)로 새 AI 작업 대화상자를 열고, 대화가 옮겨지지 않음을 툴팁으로 알린다", () => {
    const [item] = agentMissionMenuItems({ agent, project: "/repo", cwd: "/repo/src" }, 1, t);
    expect(item).toMatchObject({
      label: t("terminal.pane.missionFromAgent"),
      disabled: false,
      title: t("terminal.pane.missionFromAgentHint"),
    });
    item.onSelect();
    expect(useWorkbenchStore.getState().missionCreate).toEqual({ kind: "mission-create", repositoryPath: "/repo" });
    const [fromCwd] = agentMissionMenuItems({ agent, project: null, cwd: "/work/app" }, 1, t);
    fromCwd.onSelect();
    expect(useWorkbenchStore.getState().missionCreate).toEqual({ kind: "mission-create", repositoryPath: "/work/app" });
  });

  it("데몬이 프로토콜을 선언하지 않으면(개발 빌드) 사유와 함께 흐리게 둔다", () => {
    const [item] = agentMissionMenuItems({ agent, project: "/repo", cwd: "/repo" }, null, t);
    expect(item).toMatchObject({ disabled: true, title: t("missions.newMission.unavailable") });
  });
});
