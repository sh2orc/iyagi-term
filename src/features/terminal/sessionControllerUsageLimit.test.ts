/**
 * quota 자동 재개 포기(stale) 알림의 "터미널로 이동"(focusAgentToResume)과
 * 개입 알림의 대상 터미널 판정 — Enter는 보내지 않고 그 pane으로 데려가 알린다.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { selectUnreadCount, useNotificationStore } from "../notifications/notificationStore";
import type { InterventionNotice } from "../../generated/InterventionNotice";
import type { AgentStatus } from "../../generated/AgentStatus";
import { t } from "../../i18n";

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

describe("focusAgentToResume", () => {
  it("그 pane으로 이동해 Enter를 누르라고 알리고, 아무 pane에도 보내지 않는다", () => {
    const { controller, sent } = setup({
      "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo"),
      "leaf-2": pane("leaf-2", "view-2", claudeAgent("cs-2"), "/repo"),
    });
    expect(controller.focusAgentToResume("pty-leaf-2")).toBe(true);
    expect(sent["view-2"]).toEqual([]);
    expect(sent["view-1"]).toEqual([]);
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-2");
    expect(useWorkbenchStore.getState().toast).toBe(t("notifications.quotaStale.pressEnter"));
  });

  it.each(["exited", "failed"] as const)("%s 상태로 세션 ID만 남으면 초점을 유지하고 Enter를 안내하지 않는다", (phase) => {
    const { controller, sent } = setup({
      "leaf-1": pane("leaf-1", "view-1"),
      "leaf-2": { ...pane("leaf-2", "view-2", claudeAgent("cs-2")), phase },
    });
    expect(controller.focusAgentToResume("pty-leaf-2")).toBe(false);
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-1");
    expect(useWorkbenchStore.getState().toast).toBeNull();
    expect(sent["view-2"]).toEqual([]);
  });

  it("pane이 없으면 false", () => {
    const { controller, sent } = setup({
      "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo"),
    });
    expect(controller.focusAgentToResume("pty-gone")).toBe(false);
    expect(sent["view-1"]).toEqual([]);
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

  it("같은 폴더에서 온 알림은 보고한 PTY나 작업을 찾아 그 터미널로만 데려간다", () => {
    const { controller, sent } = setup({
      "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo"),
      "leaf-2": { ...pane("leaf-2", "view-2", claudeAgent("cs-2"), "/repo"), workloadId: "w2" },
    });
    const session = report(controller, { session_hint: "/repo", pty_session_id: "pty-leaf-2" });
    expect(session).toBe("pty-leaf-2");
    expect(report(controller, { session_hint: "/repo", workload_id: "w2" })).toBe(session);
    expect(sent["view-2"]).toEqual([]);
    expect(controller.focusAgentToResume(session!)).toBe(true);
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-2");
    expect(sent["view-2"]).toEqual([]);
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

// 데몬이 올리는 저널 저장 실패(디스크 가득 참 등): 그동안 앱을 다시 켜면 최근 출력이
// 기록에서 빠진다. 데몬은 영어 제목과 사유 원문만 보내므로 화면이 언어별 문구로
// 바꿔 알림 센터에 놓고, 누르면 그 터미널로 간다.
describe("저널 저장 실패 알림", () => {
  const failure: InterventionNotice = {
    report_id: "journal-flush-failed:pty-leaf-1:1",
    kind: "notification",
    title: "Terminal history is not being saved",
    detail: "disk full while writing journal /Users/me/.local/share/Iyagi/x.mtj",
    source: "iyagi-termd",
    reported_at: "2026-12-07T00:00:00Z",
    notification_type: "journal_flush_failed",
    pty_session_id: "pty-leaf-1",
  };

  it("같은 세션 ID가 로컬에도 있으면 이동 대상에 원격 호스트를 유지한다", () => {
    const { controller } = setup({
      "leaf-1": pane("leaf-1", "view-1"),
      remote: { ...pane("remote", "view-2"), hostId: "remote", sessionId: failure.pty_session_id! },
    });
    controller.handleEvent({ kind: "intervention.reported", payload: failure }, "remote");
    expect(useNotificationStore.getState().items[0]).toMatchObject({
      id: failure.report_id,
      sessionId: failure.pty_session_id,
      hostId: "remote",
    });
  });

  it("이벤트로 오면 언어별 제목·설명(사유 포함)으로 알림 센터에 넣고 그 터미널로 연결한다", () => {
    const { controller } = setup({ "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo") });
    controller.handleEvent({ kind: "intervention.reported", payload: failure });
    const item = useNotificationStore.getState().items[0];
    expect(item.id).toBe(failure.report_id);
    expect(item.title).toBe(t("notifications.journalFlushFailed.title"));
    expect(item.detail).toBe(t("notifications.journalFlushFailed.detail", { reason: failure.detail ?? "" }));
    expect(item.sessionId).toBe("pty-leaf-1");
    expect(item.notificationType).toBe("journal_flush_failed");
    expect(item.acknowledged).toBe(false);
  });

  it("저장된 알림 응답이 지연돼도 시작 복원을 마치고 늦게 온 알림을 반영한다", async () => {
    vi.useFakeTimers();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const { controller } = setup({}, client);
    let finish!: (notices: InterventionNotice[]) => void;
    const history = new Promise<InterventionNotice[]>(resolve => { finish = resolve; });
    const list = vi.spyOn(client, "interventionList").mockReturnValue(history);
    try {
      const ready = vi.fn();
      controller.start();
      void controller.restoreWorkspace().then(ready);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(list).toHaveBeenCalledOnce();
      expect(ready).toHaveBeenCalledOnce();
      expect(useNotificationStore.getState().items).toHaveLength(0);

      finish([failure]);
      await vi.advanceTimersByTimeAsync(0);
      expect(useNotificationStore.getState().items).toMatchObject([
        { id: failure.report_id, acknowledged: true },
      ]);
    } finally {
      controller.dispose();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("저장된 알림 100개가 늦게 도착해도 조회 중 받은 미읽음 알림을 맨 앞에 남긴다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const { controller } = setup({}, client);
    for (let i = 0; i < 100; i++) {
      client.pushIntervention({
        ...failure, report_id: `saved-${i}`, reported_at: new Date(Date.parse(failure.reported_at) + i).toISOString(),
      });
    }
    const list = client.interventionList.bind(client);
    client.interventionList = async () => {
      const history = await list();
      controller.handleEvent({ kind: "intervention.reported", payload: {
        ...failure, report_id: "live", reported_at: "2026-12-07T00:00:01Z",
      } });
      return history;
    };
    try {
      await controller.restoreWorkspace();
      const { items } = useNotificationStore.getState();
      expect(items).toHaveLength(100);
      expect(selectUnreadCount(items)).toBe(1);
      expect(items[0]).toMatchObject({ id: "live", acknowledged: false });
      expect(items[1]).toMatchObject({ id: "saved-99", acknowledged: true });
      expect(items[99].id).toBe("saved-1");
    } finally { controller.dispose(); }
  });

  it("앱을 다시 켠 뒤 저장된 알림 목록에서 읽어도 같은 문구다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.interventionList = async () => [failure];
    const { controller } = setup({}, client);
    controller.start();
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
    const item = useNotificationStore.getState().items[0];
    expect(item.id).toBe(failure.report_id);
    expect(item.title).toBe(t("notifications.journalFlushFailed.title"));
    expect(item.detail).toBe(t("notifications.journalFlushFailed.detail", { reason: failure.detail ?? "" }));
    // 시작 때 읽은 항목은 과거 항목으로 읽음 상태다(기존 규칙 그대로).
    expect(item.acknowledged).toBe(true);
    controller.stop();
  });

  it("감사 원장 쓰기 실패도 같은 경로로 언어별 문구로 들어오고, 세션에는 연결되지 않는다", () => {
    const { controller } = setup({ "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo") });
    const { pty_session_id: _withoutSession, ...ledger } = failure;
    controller.handleEvent({
      kind: "intervention.reported",
      payload: {
        ...ledger,
        report_id: "ledger-write-failed:1700000000000",
        title: "The resource ledger is not being saved",
        notification_type: "ledger_write_failed",
      },
    });
    const item = useNotificationStore.getState().items[0];
    expect(item.title).toBe(t("notifications.ledgerWriteFailed.title"));
    expect(item.detail).toBe(t("notifications.ledgerWriteFailed.detail", { reason: failure.detail ?? "" }));
    expect(item.sessionId).toBeNull();
    expect(item.notificationType).toBe("ledger_write_failed");
  });

  it("디스크 부족 예고는 남은 크기를 넣은 언어별 문구로, 세션 연결 없이 들어온다", () => {
    const { controller } = setup({ "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo") });
    const { pty_session_id: _withoutSession, ...low } = failure;
    controller.handleEvent({
      kind: "intervention.reported",
      payload: { ...low, report_id: "disk-low:1700000000000", title: "Free disk space is low", detail: "1.5 GiB", notification_type: "disk_low" },
    });
    const item = useNotificationStore.getState().items[0];
    expect(item.title).toBe(t("notifications.diskLow.title"));
    expect(item.detail).toBe(t("monitor.strip.diskLowDetail", { floor: "2 GiB", free: "1.5 GiB" }));
    expect(item.detail).toContain("1.5 GiB");
    expect(item.sessionId).toBeNull();
  });

  it("다른 호스트의 알림은 터미널에 이어지지 않을 때만 제목에 호스트 이름을 붙인다", () => {
    const { controller } = setup({ "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo") });
    (controller as unknown as { deps: { hosts: unknown } }).deps.hosts = { has: () => true, hosts: () => [{ host_id: "build-server-1", name: "빌드 서버" }] };
    const { pty_session_id: _withoutSession, ...low } = { ...failure, notification_type: "disk_low", detail: "1.5 GiB" };
    const titleFrom = (payload: InterventionNotice, hostId: string) => {
      controller.handleEvent({ kind: "intervention.reported", payload }, hostId);
      return useNotificationStore.getState().items.find((item) => item.id === payload.report_id)?.title;
    };
    const title = t("notifications.diskLow.title");
    expect(titleFrom({ ...low, report_id: "disk-low:1" }, "build-server-1")).toBe(`빌드 서버 · ${title}`);
    expect(titleFrom({ ...low, report_id: "disk-low:2" }, "unnamed-host-2")).toBe(`unnamed- · ${title}`);
    expect(titleFrom({ ...low, report_id: "disk-low:3" }, "local")).toBe(title);
    expect(titleFrom({ ...failure, report_id: "journal:1" }, "build-server-1")).toBe(t("notifications.journalFlushFailed.title"));
  });

  it("다른 종류의 알림은 데몬이 보낸 문구를 그대로 쓴다", () => {
    const { controller } = setup({ "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo") });
    controller.handleEvent({
      kind: "intervention.reported",
      payload: { ...failure, report_id: "other", title: "재개 대기", notification_type: "quota_auto_resume_stale" },
    });
    const item = useNotificationStore.getState().items[0];
    expect(item.title).toBe("재개 대기");
    expect(item.detail).toBe(failure.detail);
  });
});

// 스웜 알림(데몬 `swarm.rs`): 다른 터미널의 에이전트가 이 터미널이 만지던 파일을 고쳤거나
// 메시지를 보냈다. 데몬은 영어 제목과 "보낸 터미널\n내용"만 보낸다.
describe("스웜 알림", () => {
  const notice = (notification_type: string, detail: string): InterventionNotice => ({
    report_id: `swarm:pty-leaf-1:${notification_type}`,
    kind: "notification",
    title: "English fallback",
    detail,
    source: "iyagi-swarm",
    reported_at: "2026-12-21T00:00:00Z",
    notification_type,
    pty_session_id: "pty-leaf-1",
  });

  it("편집 충돌은 거절된 터미널에 담당자와 파일을 표시한다", () => {
    const { controller } = setup({ "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo") });
    controller.handleEvent({
      kind: "intervention.reported",
      payload: notice("swarm_edit_busy", "codex 12345678\n/repo/app.rs"),
    });
    expect(useNotificationStore.getState().items[0]).toMatchObject({
      sessionId: "pty-leaf-1",
      title: t("notifications.swarmEditBusy.title"),
      detail: t("notifications.swarmEditBusy.detail", { agent: "codex 12345678", path: "/repo/app.rs" }),
    });
  });

  it("같은 파일 수정과 동료 메시지를 언어별 문구로 그 터미널에 붙인다", () => {
    const { controller } = setup({ "leaf-1": pane("leaf-1", "view-1", claudeAgent("cs-1"), "/repo") });
    controller.handleEvent({
      kind: "intervention.reported",
      payload: notice("swarm_file_edited", "claude ab12cd34 (리뷰)\n/repo/src/lib.rs"),
    });
    controller.handleEvent({
      kind: "intervention.reported",
      payload: notice("swarm_message", "kimi 99887766\nFoo 이름을 바꾸는 중"),
    });
    const [message, edited] = useNotificationStore.getState().items;
    expect(edited).toMatchObject({
      sessionId: "pty-leaf-1",
      title: t("notifications.swarmFileEdited.title"),
      detail: t("notifications.swarmFileEdited.detail", { agent: "claude ab12cd34 (리뷰)", path: "/repo/src/lib.rs" }),
    });
    expect(edited.detail).toContain("/repo/src/lib.rs");
    expect(message).toMatchObject({
      sessionId: "pty-leaf-1",
      title: t("notifications.swarmMessage.title"),
      detail: "kimi 99887766: Foo 이름을 바꾸는 중",
    });
  });
});
