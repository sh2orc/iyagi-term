/**
 * quota 자동 재개 포기(stale) 알림의 "재개" 경로(resumeAgentInPane)와
 * 개입 알림의 대상 터미널 판정 — Enter는 오직 이 클릭 경로로만
 * 나가고, live가 아니면 보내지 않는다.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useNotificationStore } from "../notifications/notificationStore";
import type { InterventionNotice } from "../../generated/InterventionNotice";
import type { AgentStatus } from "../../generated/AgentStatus";

function fakeTerminal(): TerminalLike {
  return {
    open: () => undefined,
    write: () => undefined,
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
    modes: { bracketedPasteMode: false },
  };
}

function claudeAgent(sessionId: string | null): AgentStatus {
  return {
    agent: "claude",
    pid: 7,
    detected_at_ms: 1,
    session_id: sessionId,
  } as AgentStatus;
}

function pane(leafId: string, viewId: string, agent?: AgentStatus, cwd: string | null = null): PaneMeta {
  return {
    leafId,
    viewId,
    sessionId: `pty-${leafId}`,
    workloadId: null,
    title: "zsh",
    cwd,
    phase: "live",
    error: null,
    usage: null,
    flowBlocked: false,
    agent: agent ?? null,
  };
}

/** 같은 cwd의 Claude pane 두 개(서로 다른 CLI 세션)와 pane별 전송 기록. */
function setup(panes: Record<string, PaneMeta>, client = {} as DaemonClient) {
  const registry = new TerminalRegistry({
    createTerminal: () => fakeTerminal(),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
  });
  for (const meta of Object.values(panes)) registry.acquire(meta.viewId);
  useWorkbenchStore.setState({
    panes,
    focusedLeafId: Object.keys(panes)[0],
    modal: null,
    broadcastInput: false,
    toast: null,
  });
  const controller = new SessionController({
    client,
    registry,
    platform: "darwin",
  });
  const sent: Record<string, string[]> = {};
  const pipelines = (controller as unknown as { pipelines: Map<string, unknown> }).pipelines;
  for (const meta of Object.values(panes)) {
    sent[meta.viewId] = [];
    pipelines.set(meta.viewId, {
      sendInput: (data: string) => {
        sent[meta.viewId].push(data);
        return true;
      },
    });
  }
  return { controller, sent };
}

afterEach(() => {
  useNotificationStore.getState().clear();
  useWorkbenchStore.setState({ panes: {}, focusedLeafId: null, modal: null, toast: null });
});

describe("resumeAgentInPane", () => {
  it("pane으로 이동하고 Enter(\\r)를 그 pane의 파이프라인으로만 보낸다", () => {
    const { controller, sent } = setup({
      "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo"),
      "leaf-2": pane("leaf-2", "view-2", claudeAgent("cs-2"), "/repo"),
    });
    expect(controller.resumeAgentInPane("pty-leaf-2")).toBe(true);
    expect(sent["view-2"]).toEqual(["\r"]);
    expect(sent["view-1"]).toEqual([]);
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-2");
  });

  it("pane이 없으면 보내지 않고 false", () => {
    const { controller, sent } = setup({
      "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo"),
    });
    expect(controller.resumeAgentInPane("pty-gone")).toBe(false);
    expect(sent["view-1"]).toEqual([]);
  });

  it("전송이 막히면(live 아님) 토스트로 알리고 false", () => {
    const panes = { "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo") };
    const { controller } = setup(panes);
    const pipelines = (controller as unknown as { pipelines: Map<string, unknown> }).pipelines;
    pipelines.set("view-1", {
      sendInput: () => false,
    });
    expect(controller.resumeAgentInPane("pty-leaf-1")).toBe(false);
    expect(useWorkbenchStore.getState().toast).toBeTruthy();
  });
});

describe("개입 알림의 대상 터미널", () => {
  const quotaNotice: InterventionNotice = {
    report_id: "quota", kind: "notification", title: "재개 대기", source: "claude-code-hook",
    reported_at: "2026-10-14T00:00:00Z", notification_type: "quota_auto_resume_stale",
  };

  function report(controller: SessionController, fields: Partial<InterventionNotice>) {
    const notice: InterventionNotice = {
      ...quotaNotice, report_id: `report-${useNotificationStore.getState().items.length}`, ...fields,
    };
    controller.handleEvent({ kind: "intervention.reported", payload: notice });
    const item = useNotificationStore.getState().items[0];
    expect(item.id).toBe(notice.report_id);
    return item.sessionId;
  }

  it("같은 폴더에서 온 알림은 보고한 PTY나 작업을 찾아 그 터미널에만 재개 입력을 보낸다", () => {
    const { controller, sent } = setup({
      "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo"),
      "leaf-2": { ...pane("leaf-2", "view-2", claudeAgent("cs-2"), "/repo"), workloadId: "w2" },
    });
    const session = report(controller, { session_hint: "/repo", pty_session_id: "pty-leaf-2" });
    expect(session).toBe("pty-leaf-2");
    expect(report(controller, { session_hint: "/repo", workload_id: "w2" })).toBe(session);
    expect(sent["view-2"]).toEqual([]);
    expect(controller.resumeAgentInPane(session!)).toBe(true);
    expect(sent["view-2"]).toEqual(["\r"]);
    expect(sent["view-1"]).toEqual([]);
  });

  it("폴더가 겹치거나 명시된 출처가 사라지면 다른 터미널로 연결하지 않는다", () => {
    const { controller } = setup({
      "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo"),
      "leaf-2": pane("leaf-2", "view-2", claudeAgent("cs-2"), "/repo"),
    });
    expect(report(controller, { session_hint: "/repo" })).toBeNull();
    expect(report(controller, { pty_session_id: "gone", session_hint: "cs-1" })).toBeNull();
    expect(report(controller, { workload_id: "gone", session_hint: "cs-1" })).toBeNull();
    expect(report(controller, { session_hint: "cs-2" })).toBe("pty-leaf-2");
  });

  it("예전 알림도 PTY, CLI 세션 ID 또는 유일한 작업 폴더로 연결한다", () => {
    const { controller } = setup({
      "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo"),
    });
    for (const hint of ["pty-leaf-1", "cs-1", "/repo"]) {
      expect(report(controller, { session_hint: hint })).toBe("pty-leaf-1");
    }
    expect(report(controller, { session_hint: "/elsewhere" })).toBeNull();
    expect(report(controller, {})).toBeNull();
  });

  it("앱을 다시 열어도 저장된 알림이 보고한 PTY에 연결된다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    try {
      client.pushIntervention({ ...quotaNotice, session_hint: "/repo", pty_session_id: "pty-leaf-2" });
      const { controller } = setup({
        "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo"),
        "leaf-2": pane("leaf-2", "view-2", claudeAgent("cs-2"), "/repo"),
      }, client);
      await controller.restoreWorkspace();
      expect(useNotificationStore.getState().items).toMatchObject([
        { id: "quota", sessionId: "pty-leaf-2", acknowledged: true },
      ]);
    } finally {
      client.dispose();
    }
  });
});
