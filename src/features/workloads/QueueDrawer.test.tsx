/**
 * 관리 작업 목록 이름: 붙은 터미널의 최신 제목(OSC 0/2)을 보여 주고,
 * 제목 보고 전에는 실행 제목을 보여 준다(최근 종료 목록도 같다). 창을
 * 닫은 터미널은 마지막 제목으로 남고, 마지막으로 실행한 에이전트가
 * 있으면 그 표시를 이름 앞에 붙인다.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { SessionController } from "../terminal/sessionController";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { QueueDrawer } from "./QueueDrawer";

// 서비스 마크 SVG 대신 어떤 에이전트를 그렸는지만 남긴다.
vi.mock("../terminal/AgentIcon", () => ({
  AgentIcon: ({ agent }: { agent: string }) => <i className="agent-icon" data-agent={agent} />,
}));

// SSR은 Zustand의 초기 스냅샷을 읽는다 — 테스트가 넣은 현재 상태를 고르게 한다.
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

function workload(overrides: Partial<WorkloadSummary> = {}): WorkloadSummary {
  return {
    workload_id: "workload-1",
    session_id: "session-1",
    mode: "managed",
    state: "RUNNING",
    priority: 1,
    title: "claude",
    cwd: "/work",
    program: "claude",
    reservation_bytes: "1073741824",
    cpu_slots: 1,
    enforcement: "observe",
    root_exited: false,
    cancel_requested: false,
    connection: "attached",
    relief: { kind: "NONE" },
    guard: { kind: "NONE" } as const,
    guard_warning: null,
    protected: false,
    ...overrides,
  };
}

function pane(overrides: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId: "leaf-1",
    viewId: "view-1",
    sessionId: "session-1",
    workloadId: "workload-1",
    title: "zsh",
    cwd: null,
    phase: "live",
    error: null,
    usage: null,
    flowBlocked: false,
    ...overrides,
  };
}

function drawerRows(): Array<{ title: string; agent: string | null }> {
  const html = renderToStaticMarkup(
    <ControllerContext.Provider value={{} as SessionController}>
      <QueueDrawer />
    </ControllerContext.Provider>,
  );
  return [...html.matchAll(/class="workload-title"[^>]*>(.*?)<\/span>/g)].map((m) => ({
    title: m[1].replace(/<[^>]*>/g, ""),
    agent: /data-agent="([^"]*)"/.exec(m[1])?.[1] ?? null,
  }));
}

function drawerTitles(): string[] {
  return drawerRows().map((row) => row.title);
}

afterEach(() =>
  useWorkbenchStore.setState({ queueDrawerOpen: false, workloads: [], queue: [], panes: {}, workloadMemory: {} }),
);

it("distinguishes a stranded start from a real queue wait and clears the warning on recovery", () => {
  const pending = workload({
    state: "QUEUED", session_id: null, last_error_code: "STARTING_RECOVERY_PENDING",
  });
  const render = () => renderToStaticMarkup(
    <ControllerContext.Provider value={{} as SessionController}><QueueDrawer /></ControllerContext.Provider>,
  );
  useWorkbenchStore.setState({
    queueDrawerOpen: true, queue: [], panes: {},
    workloads: [pending, workload({ workload_id: "waiting", state: "QUEUED", session_id: null })],
  });
  const html = render();
  expect(html.match(/기록 복구 중/g)).toHaveLength(1);
  expect(html).toContain("작업을 자동으로 실행하지 않습니다");
  useWorkbenchStore.setState({ workloads: [{ ...pending, state: "INTERRUPTED", last_error_code: "STARTING_WRITE_FAILED" }] });
  expect(render()).not.toContain("기록 복구 중");
  useWorkbenchStore.setState({ workloads: [{ ...pending, state: "CANCELLED", cancel_requested: true }] });
  expect(render()).not.toContain("기록 복구 중");
});

it("resolves a long queue without scanning all workloads for each row", () => {
  const queue = Array.from({ length: 32 }, (_, i) => ({
    workload_id: `queued-${i}`, request_id: `req-${i}`, priority: 1, effective_priority: 1, queued_at_ms: 1,
  }));
  let reads = 0;
  const workloads = queue.map(entry => ({
    ...workload({ state: "QUEUED", session_id: null }),
    get workload_id() {
      reads += 1;
      return entry.workload_id;
    },
  }));
  useWorkbenchStore.setState({ queueDrawerOpen: true, queue, workloads, panes: {} });
  const html = renderToStaticMarkup(<ControllerContext.Provider value={{} as SessionController}><QueueDrawer /></ControllerContext.Provider>);
  expect(html.match(/class="queue-title">claude</g)).toHaveLength(queue.length);
  expect(reads).toBeLessThanOrEqual(queue.length * 10);
});

it("shows queue positions per host and omits them when an entry's host is unknown", () => {
  const entry = (id: string) => ({ workload_id: id, request_id: `req-${id}`, priority: 1, effective_priority: 1, queued_at_ms: 1 });
  const local1 = workload({ workload_id: "local-1", state: "QUEUED", session_id: null });
  const local2 = workload({ workload_id: "local-2", state: "QUEUED", session_id: null });
  const remote = { ...workload({ workload_id: "remote-1", state: "QUEUED", session_id: null }), hostId: "remote" };
  const render = () => renderToStaticMarkup(<ControllerContext.Provider value={{} as SessionController}><QueueDrawer /></ControllerContext.Provider>);
  useWorkbenchStore.setState({ queueDrawerOpen: true, panes: {}, queue: [entry("local-1"), entry("local-2"), entry("remote-1")], workloads: [local1, local2, remote] });
  expect([...render().matchAll(/class="queue-order">([^<]*)</g)].map(match => match[1])).toEqual(["#1", "#2", "#1"]);
  useWorkbenchStore.setState({ queue: [entry("unknown"), entry("local-1"), entry("remote-1")] });
  expect(render()).not.toContain('class="queue-order"');
});

describe("QueueDrawer workload names", () => {
  it("shows the attached terminal's latest title instead of the launch title", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [workload()],
      panes: { "leaf-1": pane({ title: "✳ Fix login bug", terminalTitle: "✳ Fix login bug" }) },
    });
    expect(drawerTitles()).toEqual(["✳ Fix login bug"]);
  });

  it("keeps the launch title until the terminal reports one", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [workload()],
      panes: { "leaf-1": pane({ title: "재연결" }) },
    });
    expect(drawerTitles()).toEqual(["claude"]);
  });

  it("uses the last reported title for recently finished workloads", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [workload({ state: "SUCCEEDED", connection: "detached" })],
      panes: { "leaf-1": pane({ phase: "exited", terminalTitle: "✓ Done: login bug" }) },
    });
    expect(drawerTitles()).toEqual(["✓ Done: login bug"]);
  });

  it("keeps a closed terminal's final title instead of the launch title", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [workload({ mode: "shell", title: "zsh", program: "/usr/bin/env", state: "SUCCEEDED", connection: "detached" })],
      panes: {},
      workloadMemory: { "workload-1": { title: "✳ Fix login bug", agent: null } },
    });
    expect(drawerRows()).toEqual([{ title: "✳ Fix login bug", agent: null }]);
  });

  it("marks recently finished terminals whose last program was an agent", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [
        workload({ workload_id: "w-claude", session_id: "s-claude", mode: "shell", title: "zsh", state: "SUCCEEDED", connection: "detached" }),
        workload({ workload_id: "w-codex", session_id: "s-codex", mode: "shell", title: "zsh", state: "CANCELLED", connection: "detached" }),
        // 종료 순간에도 돌고 있던 에이전트는 요약에 남아 있다.
        workload({ workload_id: "w-opencode", session_id: "s-opencode", mode: "shell", title: "zsh", state: "SUCCEEDED", connection: "detached", agent: { agent: "opencode", pid: 7, detected_at_ms: 1 } }),
        workload({ workload_id: "w-shell", session_id: "s-shell", mode: "shell", title: "zsh", state: "SUCCEEDED", connection: "detached" }),
      ],
      panes: {},
      workloadMemory: {
        "w-claude": { title: "✳ Fix login bug", agent: "claude" },
        "w-codex": { title: null, agent: "codex" },
      },
    });
    // 최근 종료는 최신이 위다.
    expect(drawerRows()).toEqual([
      { title: "zsh", agent: null },
      { title: "zsh", agent: "opencode" },
      { title: "zsh", agent: "codex" },
      { title: "✳ Fix login bug", agent: "claude" },
    ]);
  });

  it("drops finished terminals that were recovered into a new workload", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [
        workload({ workload_id: "w-recovered", session_id: "s-recovered", mode: "shell", title: "zsh", state: "SUCCEEDED", connection: "detached" }),
        workload({ workload_id: "w-left", session_id: "s-left", mode: "shell", title: "zsh", state: "SUCCEEDED", connection: "detached" }),
        // 복구한 새 셸 — 관리 작업에 보인다.
        workload({ workload_id: "w-new", session_id: "s-new", mode: "shell", title: "zsh" }),
      ],
      panes: {},
      workloadMemory: {
        "w-recovered": { title: "sh2orc@mac:~/project", agent: null, recoveredBy: "w-new" },
        "w-left": { title: "sh2orc@mac:~/other", agent: null },
      },
    });
    const html = renderToStaticMarkup(
      <ControllerContext.Provider value={{} as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    );
    const finished = html.slice(html.indexOf('class="finished-list"'));
    expect(finished).toContain("sh2orc@mac:~/other");
    expect(finished).not.toContain("sh2orc@mac:~/project");
    expect(drawerTitles()).toEqual(["zsh", "sh2orc@mac:~/other"]);
  });

  it("does not mark running workloads with the remembered agent", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [workload({ mode: "shell", title: "zsh" })],
      panes: {},
      workloadMemory: { "workload-1": { title: "✳ Fix login bug", agent: "claude" } },
    });
    expect(drawerRows()).toEqual([{ title: "✳ Fix login bug", agent: null }]);
  });

  it("offers to connect every live terminal that no window is attached to", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      // 양보 토글은 지원하지 않는 플랫폼이면 disabled로 렌더된다 — 전역
      // disabled 부정 단언을 위해 지원 플랫폼으로 둔다.
      schedulingYield: { support: "supported" },
      workloads: [
        workload({ workload_id: "w-1", session_id: "s-1", connection: "detached" }),
        workload({
          workload_id: "w-2", session_id: "s-2", mode: "shell", title: "zsh", program: "/usr/bin/env",
          connection: "detached",
        }),
      ],
      panes: {},
    });
    const html = renderToStaticMarkup(
      <ControllerContext.Provider value={{} as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    );
    expect(html).toContain("모두 연결(2)");
    // "일시정지 모두 재개"는 이 시나리오에 대상이 없어 비활성으로 뜬다 —
    // 비활성 부정은 모두 연결 버튼의 마크업에만 건다.
    expect(html).toContain(
      '<button type="button" title="다른 창이 붙지 않은 살아 있는 터미널을 한 번에 다시 연결합니다">모두 연결(2)</button>',
    );
  });

  it("disables connect-all when every live terminal already has a window", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [workload()],
      panes: { "leaf-1": pane() },
    });
    const html = renderToStaticMarkup(
      <ControllerContext.Provider value={{} as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    );
    expect(html).toContain("모두 연결(0)");
    expect(html).toContain('disabled=""');
  });

  it("counts only live sessions for connect-all, not queued or finished ones", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [{ workload_id: "w-queued", request_id: "req-1", priority: 1, effective_priority: 1, queued_at_ms: 1 }],
      workloads: [
        // 대기 중(session 없음)과 끝난 작업은 연결 대상이 아니다.
        workload({ workload_id: "w-queued", session_id: null, state: "QUEUED", connection: "detached" }),
        workload({ workload_id: "w-done", session_id: "s-done", state: "SUCCEEDED", connection: "detached" }),
        workload({ workload_id: "w-live", session_id: "s-live", connection: "detached" }),
      ],
      panes: {},
    });
    const html = renderToStaticMarkup(
      <ControllerContext.Provider value={{} as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    );
    expect(html).toContain("모두 연결(1)");
  });

  it("counts only finished terminals that last ran an agent for resume-all", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [
        // 기록으로 남은 에이전트, 종료 순간의 에이전트 → 재개 대상.
        workload({ workload_id: "w-claude", session_id: "s-claude", mode: "shell", title: "zsh", state: "SUCCEEDED", connection: "detached" }),
        workload({ workload_id: "w-opencode", session_id: "s-opencode", mode: "shell", title: "zsh", state: "SUCCEEDED", connection: "detached", agent: { agent: "opencode", pid: 7, detected_at_ms: 1 } }),
        // 에이전트를 실행한 적 없는 일반 셸과 살아 있는 작업은 제외한다.
        workload({ workload_id: "w-shell", session_id: "s-shell", mode: "shell", title: "zsh", state: "SUCCEEDED", connection: "detached" }),
        workload({ workload_id: "w-live", session_id: "s-live", connection: "detached" }),
      ],
      panes: {},
      workloadMemory: { "w-claude": { title: "✳ Fix login bug", agent: "claude" } },
    });
    const html = renderToStaticMarkup(
      <ControllerContext.Provider value={{} as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    );
    expect(html).toContain("모두 재개(2)");
  });

  it("disables resume-all when no finished terminal ran an agent", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [
        workload({ workload_id: "w-shell", session_id: "s-shell", mode: "shell", title: "zsh", state: "SUCCEEDED", connection: "detached" }),
      ],
      panes: {},
    });
    const html = renderToStaticMarkup(
      <ControllerContext.Provider value={{} as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    );
    expect(html).toContain("모두 재개(0)");
    expect(html).toContain('disabled=""');
  });
});

describe("QueueDrawer workload details", () => {
  const measured = <T,>(value: T) => ({ value, source: "sysinfo", quality: "measured" as const, reason: null });
  const missing = (reason: string) => ({ value: null, source: "none", quality: "unavailable" as const, reason });
  function usage(overrides: Partial<NonNullable<WorkloadSummary["usage"]>> = {}): NonNullable<WorkloadSummary["usage"]> {
    return {
      workload_id: "workload-1",
      cpu_cores: measured(0.7),
      resident_bytes: measured("505413632"),
      accounted_bytes: missing("cgroup-style accounting is linux-only"),
      committed_bytes: missing("commit accounting is windows job-only"),
      read_bytes_per_sec: measured(0),
      write_bytes_per_sec: measured(0),
      network_rx_bytes_per_sec: measured(0),
      network_tx_bytes_per_sec: measured(0),
      process_count: measured(3),
      coverage: "observed_tree",
      ...overrides,
    };
  }
  function drawerHtml(): string {
    return renderToStaticMarkup(
      <ControllerContext.Provider value={{} as SessionController}>
        <QueueDrawer />
      </ControllerContext.Provider>,
    );
  }

  it("speaks the user's language instead of daemon field names, and hides metrics this platform never has", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [{ workload_id: "queued-1", request_id: "r-1", priority: 2, effective_priority: 1, queued_at_ms: 0 }],
      workloads: [workload({ usage: usage() }), workload({ workload_id: "queued-1", state: "QUEUED", session_id: null })],
      panes: {},
    });
    const html = drawerHtml();
    for (const raw of ["cpu_slots", ">observe<", "observed_tree", "commit", "priority 2", "sysinfo", "measured"]) {
      expect(html, raw).not.toContain(raw);
    }
    expect(html).toContain("우선순위 보통");
    expect(html).toContain("CPU 슬롯 1개");
    expect(html).toContain('title="상한을 적용하지 않고 자원 사용을 관측합니다.">자원 적용: 관측만</span>');
    expect(html).toContain('title="측정값">CPU 0.7');
    expect(html).toContain('title="요청한 우선순위: 낮음 — 오래 기다리면 한 단계씩 올라갑니다"');
    expect(html).toContain('title="시작한 프로세스와 그 자손을 따라가며 셉니다');
    // macOS: cgroup 계상·커밋 메모리는 늘 비어 있다 — "—" 칸을 내지 않는다.
    expect(html).not.toContain("cgroup 계상");
    expect(html).not.toContain("커밋 메모리");
    expect(html).not.toContain("일부만 집계");
  });

  it("shows platform metrics when they are measured and flags a partial count", () => {
    useWorkbenchStore.setState({
      queueDrawerOpen: true,
      queue: [],
      workloads: [workload({
        enforcement: "require",
        usage: usage({ accounted_bytes: measured("1073741824"), committed_bytes: measured("2147483648"), coverage: "partial" }),
      })],
      panes: {},
    });
    const html = drawerHtml();
    expect(html).toContain("자원 적용: 필수");
    expect(html).toContain("cgroup 계상 1");
    expect(html).toContain("커밋 메모리 2");
    expect(html).toContain('title="일부 프로세스를 관측하지 못했습니다 — 실제 사용량은 더 클 수 있습니다">일부만 집계</span>');
  });
});
