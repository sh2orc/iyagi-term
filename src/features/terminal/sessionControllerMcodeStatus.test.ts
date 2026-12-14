/**
 * mcode 상태줄 추적: live 출력에서 모델·effort를 읽어 pane에 싣고, 다른
 * 에이전트가 감지된 pane이나 새 세션에서는 값을 남기지 않는다.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { AgentStatus } from "../../generated/AgentStatus";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useNotificationStore } from "../notifications/notificationStore";
import { SessionController, type ControllerDeps } from "./sessionController";
import type { TerminalRegistry } from "./registry";

const ACCENT = "\x1b[38;2;104;192;255m";
const MUTED = "\x1b[38;2;102;102;102m";
const TEXT = "\x1b[38;2;173;173;173m";
const RESET = "\x1b[39m";

const dim = (text: string): string => `${MUTED}${text}${RESET}`;
const accent = (text: string): string => `${ACCENT}${text}${RESET}`;
const head = (): string[] => [`${accent("⎇")} ${TEXT}main${RESET}`, `\x1b[1m${ACCENT}Auto${RESET}\x1b[22m`];
const tail = (): string => `${TEXT}Context 59% left${RESET}`;

/** 실제 pane 저널에서 본 상태줄 한 줄: `⎇ main │ Auto │ ✦ M4 · Effort max │ Context 59% left`. */
function statusLine(model: string, effort: string): string {
  return [...head(), `${accent("✦")} ${accent(model)}${dim(" · ")}${TEXT}Effort ${effort}${RESET}`, tail()].join(dim(" │ "));
}

/** effort가 없는 minimal 상태줄: `⎇ main │ Auto │ ✦ M4 │ Context 59% left`. */
function minimalStatusLine(model: string): string {
  return [...head(), `${accent("✦")} ${accent(model)}`, tail()].join(dim(" │ "));
}

/** 세그먼트가 하나도 없는 상태줄 — 모델 세그먼트가 한 줄 전체다. */
function aloneStatusLine(model: string, effort: string): string {
  return `\x1b[24;1H${accent("✦")} ${accent(model)}${dim(" · ")}${TEXT}Effort ${effort}${RESET}\x1b[K`;
}

function pane(id: string, agent: AgentStatus | null = null): PaneMeta {
  return {
    leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`,
    workloadId: null, title: "shell", cwd: null, phase: "live",
    error: null, usage: null, flowBlocked: false, agent,
  };
}

function agentStatus(agent: string): AgentStatus {
  return { agent, pid: 1, detected_at_ms: 0 } as AgentStatus;
}

/** 저장된 스냅샷 하나만 돌려주는 저장소 대역. */
function snapshotStore(snapshot: unknown): ControllerDeps["replaySnapshots"] {
  return {
    load: async () => snapshot as never,
    save: async () => undefined,
    delete: async () => undefined,
    retain: async () => undefined,
  };
}

const SAVED = { terminalTitle: null, mcodeStatus: { model: "M4", effort: "max" }, historyRebuilder: false };
const STATUS_REPORT = "\x1b]7501;state=idle:app=mcode\x1b\\";

function setup(deps: Partial<ControllerDeps> = {}) {
  const registry = {
    setVisibilityListener: () => undefined,
    themeBackground: () => null,
    setBackgroundOverride: () => undefined,
  } as unknown as TerminalRegistry;
  const controller = new SessionController({
    client: {} as DaemonClient,
    registry,
    platform: "darwin",
    serializeTerminal: () => ({ data: "", cols: 80, rows: 24 }),
    ...deps,
  });
  useWorkbenchStore.setState({ panes: { a: pane("a"), b: pane("b") } });
  return controller as unknown as {
    handleOutputText(leafId: string, sessionId: string, text: string): void;
    trackMcodeStatus(leafId: string, sessionId: string, text: string, live?: boolean): void;
    clearMcodeStatus(leafId: string, sessionId: string | null): void;
    refreshPaneAgents(): void;
    loadReplaySnapshot(leafId: string, sessionId: string, terminal: unknown, finished?: boolean): Promise<unknown>;
    mcodeTails: Map<string, string>;
    mcodeSessions: Set<string>;
    mcodeRestored: Map<string, { model: string | null; effort: string | null }>;
  };
}

afterEach(() => {
  useWorkbenchStore.setState({ panes: {} });
  useNotificationStore.setState({ items: [] });
});

describe("SessionController mcode 상태줄 추적", () => {
  it("상태줄에서 모델·effort를 읽어 pane에 싣는다", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", statusLine("M4", "max"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "max" });
    expect(useWorkbenchStore.getState().panes.b.mcodeStatus).toBeUndefined();
  });

  it("청크로 나뉜 상태줄도 이어 붙여 읽는다", () => {
    const controller = setup();
    const raw = statusLine("M4", "max");
    const at = raw.indexOf("Effort ma") + "Effort ma".length;
    controller.handleOutputText("a", "session-a", raw.slice(0, at));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeUndefined();
    controller.handleOutputText("a", "session-a", raw.slice(at));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "max" });
    // 세션별 꼬리는 상한을 넘기지 않는다.
    controller.handleOutputText("b", "session-b", "x".repeat(9000));
    expect(controller.mcodeTails.get("session-b")).toHaveLength(2048);
  });

  it("개입 배지 설정과 무관하게 읽는다", () => {
    usePreferences.setState({ interventionTextBadge: false });
    const controller = setup();
    controller.handleOutputText("a", "session-a", statusLine("M4", "high"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "high" });
  });

  it("같은 값이면 store 상태를 바꾸지 않는다", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", statusLine("M4", "max"));
    const before = useWorkbenchStore.getState().panes;
    controller.handleOutputText("a", "session-a", statusLine("M4", "max"));
    expect(useWorkbenchStore.getState().panes).toBe(before);
    controller.handleOutputText("a", "session-a", statusLine("M5", "low"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M5", effort: "low" });
  });

  it("다른 에이전트가 감지된 pane은 건드리지 않고, 감지되면 지운다", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", statusLine("M4", "max"));
    useWorkbenchStore.getState().paneAgent("a", agentStatus("mcode"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "max" });
    // mcode가 끝나 감지가 사라지면 값도 지운다.
    useWorkbenchStore.getState().paneAgent("a", null);
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeNull();
    // 다른 에이전트가 잡힌 pane에는 상태줄 값을 싣지 않는다.
    useWorkbenchStore.getState().paneAgent("b", agentStatus("codex"));
    controller.handleOutputText("b", "session-b", statusLine("M4", "max"));
    expect(useWorkbenchStore.getState().panes.b.mcodeStatus).toBeNull();
  });

  it("새 세션이 배정되면 이전 세션의 값을 물려받지 않는다", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", statusLine("M4", "max"));
    useWorkbenchStore.getState().paneSessionAssigned("a", "session-next", "workload-next");
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeNull();
  });

  it("상태줄에 모델이 없으면 이전에 읽은 모델을 지운다", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", statusLine("M4", "max"));
    controller.handleOutputText("a", "session-a", minimalStatusLine("no model"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: null, effort: null });
  });

  it("mcode로 확인된 세션은 세그먼트가 하나도 없는 상태줄도 읽는다", () => {
    const controller = setup();
    // 확인 신호가 없으면 한 줄 전체가 모델 세그먼트여도 읽지 않는다.
    controller.handleOutputText("a", "session-a", aloneStatusLine("M4", "max"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeUndefined();
    // 상태 보고(OSC 7501)가 보이면 그 뒤로는 읽는다.
    controller.handleOutputText("a", "session-a", "\x1b]7501;state=working:app=mcode\x1b\\");
    controller.handleOutputText("a", "session-a", aloneStatusLine("M4", "max"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "max" });
    expect(controller.mcodeSessions.has("session-a")).toBe(true);
  });

  it("mcode가 감지된 pane은 상태 보고 없이도 신뢰한다", () => {
    const controller = setup();
    useWorkbenchStore.getState().paneAgent("a", agentStatus("mcode"));
    controller.handleOutputText("a", "session-a", aloneStatusLine("M4", "high"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "high" });
  });

  it("제목이 비워지면 값과 mcode 확인을 내린다", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", "\x1b]7501;state=idle:app=mcode\x1b\\");
    controller.handleOutputText("a", "session-a", statusLine("M4", "max"));
    controller.handleOutputText("b", "session-b", "\x1b]7501;state=idle:app=mcode\x1b\\");
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "max" });
    controller.clearMcodeStatus("a", "session-a");
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeNull();
    expect(controller.mcodeSessions.has("session-a")).toBe(false);
    // 다른 세션의 확인은 그대로다.
    expect(controller.mcodeSessions.has("session-b")).toBe(true);
    // 확인이 내려간 뒤에는 세그먼트 없는 상태줄을 다시 읽지 않는다.
    controller.handleOutputText("a", "session-a", aloneStatusLine("M4", "max"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeNull();
  });

  it("끝난 pane에는 재생이 마지막 프레임을 싣지 않는다", () => {
    const controller = setup();
    useWorkbenchStore.getState().panePhase("a", "exited");
    controller.handleOutputText("a", "session-a", statusLine("M4", "max"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeUndefined();
  });

  it("스냅샷에서 되살린 값은 mcode가 확인될 때까지 싣지 않는다", async () => {
    const controller = setup({ replaySnapshots: snapshotStore(SAVED) });
    await controller.loadReplaySnapshot("a", "session-a", null);
    // 스냅샷이 뜬 뒤 mcode가 제목 비움 없이 강제 종료됐을 수 있다 — 확인 전에는 보여 주지 않는다.
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeUndefined();
    expect(controller.mcodeRestored.has("session-a")).toBe(true);
    // 상태 보고(OSC 7501)로 mcode가 확인되면 그때 싣는다.
    controller.handleOutputText("a", "session-a", STATUS_REPORT);
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "max" });
    expect(controller.mcodeRestored.has("session-a")).toBe(false);
  });

  it("mcode가 감지된 pane은 스냅샷 값을 바로 싣는다", async () => {
    const controller = setup({ replaySnapshots: snapshotStore(SAVED) });
    useWorkbenchStore.getState().paneAgent("a", agentStatus("mcode"));
    await controller.loadReplaySnapshot("a", "session-a", null);
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "max" });
    expect(controller.mcodeRestored.has("session-a")).toBe(false);
  });

  it("다른 에이전트가 잡힌 pane은 스냅샷 값을 싣지 않고 대기도 버린다", async () => {
    const controller = setup({ replaySnapshots: snapshotStore(SAVED) });
    useWorkbenchStore.getState().paneAgent("a", agentStatus("codex"));
    await controller.loadReplaySnapshot("a", "session-a", null);
    expect(controller.mcodeRestored.has("session-a")).toBe(false);
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeNull();
    // 뒤늦게 mcode 상태 보고가 와도 지난 스냅샷 값이 되살아오지 않는다.
    controller.handleOutputText("a", "session-a", STATUS_REPORT);
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeNull();
  });

  it("mcode 감지가 사라지면 값·신뢰·꼬리를 함께 내린다(제목 비움 없는 강제 종료)", () => {
    const controller = setup();
    const workload = (agent: AgentStatus | null) =>
      ({ workload_id: "workload-a", session_id: "session-a", agent }) as never;
    useWorkbenchStore.setState({
      panes: { a: { ...pane("a"), hostId: "local", workloadId: "workload-a" } },
      workloads: [workload(agentStatus("mcode"))],
    });
    controller.handleOutputText("a", "session-a", STATUS_REPORT);
    controller.handleOutputText("a", "session-a", statusLine("M4", "max"));
    controller.refreshPaneAgents();
    expect(useWorkbenchStore.getState().panes.a.agent?.agent).toBe("mcode");
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toEqual({ model: "M4", effort: "max" });

    // 강제 종료 — 데몬이 더 이상 mcode를 보고하지 않는다(제목은 비워지지 않았다).
    useWorkbenchStore.setState({ workloads: [workload(null)] });
    controller.refreshPaneAgents();
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeNull();
    expect(controller.mcodeSessions.has("session-a")).toBe(false);
    expect(controller.mcodeTails.has("session-a")).toBe(false);
    // 확인이 내려간 뒤에는 세그먼트 없는 상태줄을 다시 읽지 않는다.
    controller.handleOutputText("a", "session-a", aloneStatusLine("M4", "max"));
    expect(useWorkbenchStore.getState().panes.a.mcodeStatus).toBeNull();
  });
});

describe("SessionController mcode 상태 보고(OSC 7501)", () => {
  const ESC = String.fromCharCode(0x1b);
  const programStatus = (payload: string): string => `${ESC}]7501;${payload}${ESC}${String.fromCharCode(0x5c)}`;
  const items = () => useNotificationStore.getState().items;

  it("blocked가 되면 마커가 확인 대기가 되고 알림센터에 종류와 함께 오른다", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", programStatus("state=blocked:kind=permission:app=mcode"));
    expect(useWorkbenchStore.getState().panes.a.mcodeActivity).toBe("waiting");
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({
      kind: "intervention", interventionKind: "permission", sessionId: "session-a",
      awaitingVisit: true, awaitingAnswer: true,
    });
  });

  it("답을 받아 working이 되면 마커가 작업 중으로 바뀌고 대기 알림이 내려간다", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", programStatus("state=blocked:kind=question:app=mcode"));
    controller.handleOutputText("a", "session-a", programStatus("state=working:app=mcode"));
    expect(useWorkbenchStore.getState().panes.a.mcodeActivity).toBe("working");
    expect(items()[0]).toMatchObject({ interventionKind: "question", awaitingVisit: false, awaitingAnswer: false });
  });

  it("재생에서는 마커만 맞추고 알림을 쌓지 않는다", () => {
    const controller = setup();
    controller.trackMcodeStatus("a", "session-a", programStatus("state=blocked:kind=auth:app=mcode"), false);
    expect(useWorkbenchStore.getState().panes.a.mcodeActivity).toBe("waiting");
    expect(items()).toHaveLength(0);
  });

  it("다른 에이전트가 감지된 pane은 상태 보고를 따르지 않는다", () => {
    const controller = setup();
    useWorkbenchStore.getState().paneAgent("b", agentStatus("codex"));
    controller.handleOutputText("b", "session-b", programStatus("state=blocked:kind=permission:app=mcode"));
    expect(useWorkbenchStore.getState().panes.b.mcodeActivity).toBeNull();
    expect(items()).toHaveLength(0);
  });

  it("감지가 한 틱 비어도 확인 대기가 사라지지 않고, 제목이 비워지면 내린다", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", programStatus("state=blocked:kind=permission:app=mcode"));
    useWorkbenchStore.getState().paneAgent("a", agentStatus("mcode"));
    useWorkbenchStore.getState().paneAgent("a", null);
    expect(useWorkbenchStore.getState().panes.a.mcodeActivity).toBe("waiting");
    controller.clearMcodeStatus("a", "session-a");
    expect(useWorkbenchStore.getState().panes.a.mcodeActivity).toBeNull();
  });
});
