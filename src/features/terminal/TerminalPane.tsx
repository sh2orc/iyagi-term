import { AgentIcon } from "./AgentIcon";
/**
 * TerminalPane (04-ui.md §1·§2): 24px header(title/state/CPU/RAM badge),
 * xterm container, STARTING placeholder, retry/close on failure.
 */

import { memo, useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import type { PaneMenuAnchor } from "./TerminalContextMenu";
import { retryablePageImport } from "../../app/pageRoutes";
import { rightClickRouting } from "./paneContextMenu";
import { reliefMenuItems } from "./reliefMenu";
import { useI18n } from "../../i18n";
import { useWorkbenchStore, type PaneMeta, type PaneStartWait } from "../../store/workbenchStore";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { withoutStatusGlyph as stripStatusGlyph } from "./osc";
import { useController } from "../../app/controllerContext";
import { formatCores, formatGiB } from "../monitor/format";
import { exitReasonText, isAbnormalExit, paneConnectionText, panePhaseText } from "../monitor/statusStrings";
import { listLeaves, PANE_HEADER_PX } from "./splitTree";
import { ActionMenu, actionMenuPosition, type ActionMenuItem } from "../../app/ActionMenu";
import { startLayoutDrag } from "../../app/layoutDragSession";
import { TerminalView } from "./TerminalView";
import { toggleMaximizedPane } from "./paneMaximize";
import { refocusActiveTerminal, useSurfaceFocus } from "../../app/focusTerminal";
import { terminalDisplayTitle } from "./shellEnvironment";
import {
  agentActivityLabel,
  agentBadgeTooltip,
  agentDisplayName,
  agentDisplayId,
  agentSessionBadgeLabel,
  paneStatusLabel,
  resolveAgentActivity,
  type AgentActivity,
} from "./agentNames";
import { activitySessionKey, useTerminalActivity, sessionLastOutputAt } from "./activity";
import { useInputHealth } from "./inputHealth";
import { BroadcastHoldBadge } from "./BroadcastHoldBadge";
import { useAgentSlotNotice } from "./LaunchStampBadge";
import { elapsedPhrase, showsLastOutput, staleClass, useNow } from "./lastOutput";
import { agentModelLabel, isAgentModelProvisional } from "./agentModel";
import { panesAwaitingResume, resumeCommand, sessionDisplayLabel, type AgentResumeInfo } from "../agentSessions/types";
import { abbreviateHome } from "./displayPath";
import type { AgentStatus } from "../../generated/AgentStatus";
import { GitBranchBadge } from "./GitBranchBadge";
import { paneUsageLimitResetsAt } from "./agentUsage";
import { handoffSource } from "./handoff";
import { UsageLimitBadge } from "./UsageLimitBadge";
import { missionEntryState } from "../missions/capability";
import { openMissionCreate, paneRepositoryHint } from "../missions/entry";
import { isFinishedWorkload } from "../../store/workloadState";
import { workloadHostId } from "../../store/workloadMemory";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { GuardReason } from "../../generated/GuardReason";
import { AutomationBadge } from "../automation/AutomationBadge";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import "../hosts/hosts.css";
import { useSummaryStore } from "../summary/summaryStore";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";

interface PaneProps {
  leafId: string;
  /** 최대화돼 이 창 하나로 탭을 채우고 있다 — 그 탭의 창 수(paneMaximize.ts). */
  maximizedOf?: number;
}

const NO_HOSTS: HostDescriptor[] = [];
const loadTerminalContextMenu = retryablePageImport(
  () => import("./TerminalContextMenu"),
  /\/(TerminalContextMenu(?:-[\w-]+\.js|\.tsx))(?:\?[^\s]*)?$/,
  "../features/terminal/",
);
const focusPendingMenu = (node: HTMLDivElement | null) => node?.focus({ preventScroll: true });

// 제목 스피너와 흐름 제어는 각 표시가 직접 구독한다. 저장·복원용 스크롤 위치도
// 창 전체의 렌더링에서 제외하고, 보정이 필요할 때만 한 번 복사한다.
function paneForRender(pane: PaneMeta | undefined): PaneMeta | undefined {
  if (!pane) return pane;
  const title = stripStatusGlyph(pane.title);
  const reported = typeof pane.terminalTitle === "string" ? stripStatusGlyph(pane.terminalTitle) : pane.terminalTitle;
  if (title === pane.title && reported === pane.terminalTitle && pane.scrollOffset === undefined && !pane.flowBlocked) return pane;
  const next = { ...pane, title, flowBlocked: false };
  if (reported !== pane.terminalTitle) next.terminalTitle = reported;
  delete next.scrollOffset;
  return next;
}

/** 흐름 제어 배지가 켜지거나 꺼지기까지 그 상태가 이어져야 하는 시간. */
const FLOW_BADGE_SETTLE_MS = 400;

function FlowPausedBadge({ leafId }: { leafId: string }): JSX.Element | null {
  const { t } = useI18n();
  const blocked = useWorkbenchStore(s => s.panes[leafId]?.flowBlocked ?? false);
  const [paused, setPaused] = useState(blocked);
  useEffect(() => {
    if (blocked === paused) return;
    const timer = setTimeout(() => setPaused(blocked), FLOW_BADGE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [blocked, paused]);
  return paused ? <span className="pane-flow">{t("terminal.pane.flowPaused")}</span> : null;
}

export const TerminalPane = memo(function TerminalPane({ leafId, maximizedOf }: PaneProps): JSX.Element {
  const homeDir = useWorkbenchStore((s) => s.homeDir);
  const { t } = useI18n();
  const controller = useController();
  // 에이전트가 작업 중이면 제목 맨 앞 스피너가 초당 ~1회 바뀐다. 그때마다 머리글 전체를 다시
  // 그리지 않는다 — 여기서는 글리프를 뗀 제목으로 구독하고(값이 같으면 같은 객체), 도는 글리프는
  // PaneTitleText가 혼자 다시 그린다. 프레임당 몇 ms가 머리글에 들지 않게 한다.
  const pane = useWorkbenchStore(useShallow((s) => paneForRender(s.panes[leafId])));
  const focused = useWorkbenchStore((s) => s.focusedLeafId === leafId);
  // mcode가 상태 보고로 알린 활동 — 데몬이 모르는 mcode의 작업 중·확인 대기를 마커에 싣는다.
  const mcodeActivity = useWorkbenchStore((s) => s.panes[leafId]?.mcodeActivity ?? null);
  // 동기 입력은 렌더링 중인 pane(= 활성 탭) 전부에 적용된다.
  const broadcasting = useWorkbenchStore((s) => s.broadcastInput);
  const openModal = useWorkbenchStore((s) => s.openModal);
  // 완화 메뉴의 가용성(08 §2) — 되돌릴 수 없는 플랫폼은 항목을 흐리게 두고
  // 데몬이 준 사유를 툴팁에 싣는다. 객체 참조는 snapshot마다 새로 오므로
  // 두 원시값으로만 구독한다(헤더가 초마다 다시 그려지지 않게).
  const yieldSupport = useWorkbenchStore((s) => s.schedulingYield?.support ?? null);
  const yieldReason = useWorkbenchStore((s) => s.schedulingYield?.reason ?? null);
  const schedulingYield = { support: yieldSupport, reason: yieldReason };
  // 에이전트 pane의 "AI 팀에 맡기기" 항목 가용성(숨김·비활성·사유) — 원시값만 구독한다.
  const missionProtocol = useWorkbenchStore((s) => s.missionProtocol);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // 메뉴가 닫혀 있을 때는 제목 등 잦은 상태 변경마다 탭을 훑지 않는다.
  const menuRoot = useWorkbenchStore((s) => {
    if (!menu) return null;
    const tab = s.tabs.find(tab => tab.id === s.activeTabId);
    return tab?.kind === "terminal" ? tab.root : null;
  });
  const aloneInTab = menuRoot?.kind === "leaf";
  const hasOtherTab = useWorkbenchStore((s) => menu !== null && s.tabs.filter((tab) => tab.kind === "terminal").length > 1);
  // ⋯ 메뉴를 키보드로 열었는가 — 연 순간 단추가 초점을 갖고 있었다(마우스로 열면 초점은 터미널에 남는다).
  const menuFromKeyboardRef = useRef(false);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  // 메뉴가 초점을 가져가니 닫을 때 돌려준다 — 초점이 사라진 채로 두면 다음 키 입력이 셸에 닿지 않는다. 키보드로 연
  // 사람은 연 단추로 돌아간다(상단 바 표면과 같은 규칙, useSurfaceFocus): 터미널로 보내면 Tab이 셸로 가서 다음
  // 조작으로 못 간다. 마우스로 연 사람은 보고 있는 터미널로. 대화상자·이름 편집·다른 화면이면 그쪽의 것이다.
  const restoreMenuFocus = () => {
    if (menuFromKeyboardRef.current && menuButtonRef.current?.isConnected) {
      menuButtonRef.current.focus();
      return;
    }
    const state = useWorkbenchStore.getState();
    if (state.page === "terminal" && state.modal === null && state.renamingTabId === null && state.focusedLeafId) {
      controller.focusPaneTerminal(state.focusedLeafId);
    }
  };
  /** 초점이 아무 데도 없나 — 메뉴 항목이 방금 지워져 아직 body로 정리되지 않은 경우도(focusTerminal.ts focusIsLost와 같다). */
  const menuFocusLost = () => {
    const active = document.activeElement;
    return !active || active === document.body || !active.isConnected;
  };
  // 메뉴 바깥을 누르는 순간부터 초점은 누른 곳의 것이다 — 키보드로 연 채로 다른 창을 눌렀으면 연 단추로 돌려보내지 않는다.
  useEffect(() => {
    if (menu === null) return;
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Element && !event.target.closest('[role="menu"]')) menuFromKeyboardRef.current = false;
    };
    window.addEventListener("mousedown", outside, true);
    return () => window.removeEventListener("mousedown", outside, true);
  }, [menu]);
  // 활동 마커의 출력 활동 근거 — 자체 상태를 알리지 않는 에이전트(Codex·opencode)용.
  const outputActive = useTerminalActivity(
    (s) => typeof pane?.sessionId === "string" && s.sessions.has(activitySessionKey(pane.hostId, pane.sessionId)),
  );
  // 오른쪽 클릭 메뉴가 열린 자리(닫혀 있으면 null) — pane 안의 UI 상태라 store에 두지 않는다.
  const [menuAnchor, setMenuAnchor] = useState<PaneMenuAnchor | null>(null);
  const [TerminalContextMenu, setContextMenu] = useState<typeof import("./TerminalContextMenu").TerminalContextMenu>();
  useEffect(() => {
    if (!menuAnchor || TerminalContextMenu) return;
    // 첫 로드 중 메뉴를 닫거나 다른 창으로 옮겼다면 늦은 응답이 초점을 가져가지 않는다.
    const pending = new AbortController();
    const cancel = () => {
      pending.abort();
      setMenuAnchor(null);
    };
    const options = { capture: true, signal: pending.signal };
    for (const event of ["mousedown", "wheel", "resize"]) window.addEventListener(event, cancel, options);
    window.addEventListener("blur", cancel, { signal: pending.signal });
    window.addEventListener("keydown", event => {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
      controller.focusPaneTerminal(leafId);
    }, options);
    void loadTerminalContextMenu().then(module => {
      if (pending.signal.aborted) return;
      pending.abort();
      setContextMenu(() => module.TerminalContextMenu);
    }, () => {
      if (pending.signal.aborted) return;
      cancel();
      controller.toast(t("app.pageLoadFailed"));
      controller.focusPaneTerminal(leafId);
    });
    return () => pending.abort();
  }, [menuAnchor, TerminalContextMenu, controller, leafId, t]);
  const summary = useSummaryStore((state) => pane?.sessionId
    ? state.records[scopedSessionKey(pane.hostId, pane.sessionId)]
    : undefined);
  const openSummary = useSummaryStore((state) => state.open);

  if (!pane) return <section className="terminal-pane pane-empty" />;

  const phaseLabel = paneConnectionText(pane) ?? panePhaseText(pane.phase);
  const onFocus = () => {
    useWorkbenchStore.getState().focusPane(leafId);
    // 사용자가 이 pane을 보고 있다 — 패턴 배지를 끈다(W3-5).
    controller.clearInterventionBadge(leafId);
  };
  const onClose = () => controller.requestClosePanes([leafId]);
  /**
   * pane 메뉴: 분리 → 이동 → 닫기. 할 수 없는 자리는 숨기지 않고 흐리게
   * 남긴다(혼자 있는 창은 이미 탭 하나를 쓰고 있고, 탭이 하나뿐이면 옮길
   * 곳이 없다).
   */
  const hasUsageLimit = () => pane.phase === "live" && paneUsageLimitResetsAt(pane.agent) !== undefined;
  const source = handoffSource(pane);
  const openHandoff = () => { if (source) openModal({ kind: "handoff", source }); };
  const leaves = listLeaves(menuRoot);
  const index = leaves.findIndex(leaf => leaf.id === leafId);
  const swapItem = (offset: -1 | 1): ActionMenuItem => {
    const target = index < 0 ? undefined : leaves[index + offset];
    return {
      label: t(offset < 0 ? "app.paneMenu.swapPrevious" : "app.paneMenu.swapNext"),
      disabled: !target,
      onSelect: () => {
        if (target && controller.applyLayoutDrop({ kind: "swap-panes", leafId, targetLeafId: target.id })) {
          // 창이 다시 붙을 때도 메뉴 단추 대신 옮긴 세션으로 입력을 돌린다.
          menuFromKeyboardRef.current = false;
          controller.focusPaneTerminal(leafId);
        }
      },
    };
  };
  const menuItems: ActionMenuItem[] = [
    ...(source ? [{ label: t("handoff.title"), onSelect: openHandoff }] : []),
    ...(controller.hostManager ? [{ label: t("summary.open"), onSelect: () => openSummary(pane.hostId ?? "local") }] : []),
    ...reliefMenuItems(controller, leafId, pane, schedulingYield, t),
    ...agentMissionMenuItems(pane, missionProtocol, t),
    {
      label: t(maximizedOf ? "app.paneMenu.showAll" : "app.paneMenu.maximize"),
      // 창이 다시 그려지며 입력 칸이 옮겨진다 — 그린 뒤 초점을 돌려준다.
      onSelect: () => { toggleMaximizedPane(leafId); refocusActiveTerminal(controller); },
      disabled: aloneInTab,
    },
    { label: t("app.paneMenu.detach"), onSelect: () => controller.detachPaneToNewTab(leafId), disabled: aloneInTab },
    { label: t("app.paneMenu.moveTo"), onSelect: () => openModal({ kind: "move-pane", leafId }), disabled: !hasOtherTab },
    swapItem(-1),
    swapItem(1),
    { label: t("terminal.pane.close"), onSelect: onClose },
  ];
  const openMenuAt = (x: number, y: number) =>
    setMenu(actionMenuPosition(x, y, menuItems.length, { width: window.innerWidth, height: window.innerHeight }));
  /** 닫는 이 순간 메뉴가 초점을 갖고 있었나 — 항목에 있거나(키보드·Chromium의 항목 누름), 항목을 눌러 비워졌거나(WebKit은 단추를 눌러도 초점을 주지 않는다). 다른 조작이 초점을 갖고 있으면 아니다. */
  const menuOwnsFocus = () => {
    if (menuFocusLost()) return true;
    return document.activeElement instanceof Element && document.activeElement.closest('[role="menu"]') !== null;
  };
  // 닫는 순간 메뉴가 초점을 갖고 있었으면 그 자리에서 바로 돌려준다 — 효과와 다음 프레임까지 기다리면 그 사이에
  // 친 글이 빠진다. 바깥을 눌러 닫았고 누른 곳이 이미 초점을 가졌으면(다른 창의 터미널) 건드리지 않는다.
  const closeMenu = () => {
    setMenu(null);
    if (!menuOwnsFocus()) return;
    restoreMenuFocus();
    // 돌려준 초점이 같은 누름 안에서 다시 비워질 수 있다 — 초점을 받지 않는 자리(창 머리글)를 누르면 브라우저가
    // 누름을 마치며 비우고(초점이 떠나는 사건으로 안다), 항목이 창을 다시 그리면(최대화) 입력 칸이 떨어지며
    // 비워진다(WebKit은 이때 사건을 주지 않는다 — 같은 누름의 커밋이 끝난 뒤 마이크로태스크로 안다). 비워지는
    // 그 순간 다시 돌려준다 — 커밋과 다음 프레임, 타이머를 기다리면 그 사이에 친 글이 빠진다.
    const regain = () => { if (menuFocusLost()) restoreMenuFocus(); };
    queueMicrotask(regain);
    const stopWatching = () => document.removeEventListener("focusout", onLeave, true);
    const onLeave = (event: FocusEvent) => {
      // 초점이 다른 요소로 옮겨가는 중이면 이제 그쪽의 것이다 — 보기를 끝낸다. 옮겨가는 틈에는 activeElement가
      // body라 비워진 것으로 보이는데, 그때 돌려주면 옮겨가던 초점(다른 입력 칸, 대화상자)을 가로챈다.
      if (event.relatedTarget) stopWatching();
      else queueMicrotask(regain);
    };
    document.addEventListener("focusout", onLeave, true);
    setTimeout(stopWatching, 0);
  };
  const onRetry = () => controller.retryPane(leafId);
  const onNewShell = () => controller.retryPane(leafId, { newShell: true });
  const onResume = (resume: AgentResumeInfo) => {
    void controller.resumeAgentSession(resume, { leafId });
  };
  // 시작 줄(P2-5)에서 기다리는 pane을 지금 띄운다 — 압력·간격을 건너뛴다.
  const onStartNow = () => controller.startPendingNow(leafId);
  // 오른쪽 클릭의 주인(rightClickRouting): 기본은 메뉴, 마우스 보고 중인 앱에는 Shift+오른쪽 클릭만.
  const rightClickGoesToApp = (shiftKey: boolean) =>
    rightClickRouting(controller.paneMouseTrackingActive(leafId), shiftKey) === "app";
  // 마우스 보고 중이면 xterm이 오른쪽 누름·뗌을 앱으로 보낸다 — 메뉴가 그 클릭을 가질 때는
  // xterm에 닿기 전(capture)에 멈춰 앱에 짝 없는 오른쪽 클릭이 가지 않게 한다. 보고가 꺼진
  // pane은 건드리지 않는다(xterm의 오른쪽 클릭 단어 선택을 살린다).
  const onRightButtonCapture = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 2 || !controller.paneMouseTrackingActive(leafId) || rightClickGoesToApp(event.shiftKey)) {
      return;
    }
    event.stopPropagation();
    if (event.type === "mousedown") onFocus();
  };
  const onContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    // 웹뷰 기본 메뉴(새로고침·요소 검사)는 터미널 위에 띄우지 않는다.
    event.preventDefault();
    if (rightClickGoesToApp(event.shiftKey)) return;
    onFocus();
    setMenuAnchor({
      x: event.clientX, y: event.clientY, link: controller.paneHoveredLink(leafId),
      cwd: pane.cwd,
      // 메뉴가 열린 사이 같은 pane에서 새 대화가 시작되어도 우클릭한 대화만 넘긴다.
      handoff: source ? { source, atLimit: hasUsageLimit() } : null,
    });
  };

  return (
    <section
      className={`terminal-pane${focused ? " focused" : ""}${broadcasting ? " broadcasting" : ""}`}
      data-leaf-id={leafId}
      data-local-host={normalizeHostId(pane.hostId) === "local" || undefined}
      data-file-drop-disabled={normalizeHostId(pane.hostId) !== "local" || pane.readOnly || undefined}
      onMouseDown={onFocus}
      // 입력 칸이 키보드로 초점을 받으면(Tab 이동 등) 보고 있는 pane도 따라간다 — 초점과
      // focusedLeafId가 어긋나면 Cmd+W·붙여넣기·확대가 다른 pane에 닿는다.
      onFocus={() => useWorkbenchStore.getState().focusPane(leafId)}
      onMouseDownCapture={onRightButtonCapture}
      onMouseUpCapture={onRightButtonCapture}
      onContextMenu={onContextMenu}
      aria-label={t("terminal.pane.aria", { title: terminalDisplayTitle(pane.title) })}
    >
      <header
        className="pane-header"
        style={{ height: PANE_HEADER_PX }}
        // 헤더를 잡고 끌면 창을 옮긴다(04-ui §2-5). 버튼 위에서 누른 것은 끌기가 아니다.
        onPointerDown={(event) => startLayoutDrag(event, { kind: "pane", leafId }, controller)}
      >
        <span className="pane-grip" aria-hidden="true" title={t("app.drag.paneHint")} />
        <PaneHostBadge hostId={pane.hostId ?? "local"} manager={controller.hostManager} />
        {pane.agent && pane.phase === "live" ? (
          // 자리를 고정한다: 마커가 나타났다 사라질 때(작업 중 ↔ idle, 몇 초마다)
          // 제목과 배지가 좌우로 밀리며 헤더가 떨리지 않게.
          <span className="pane-marker-slot">
            <AgentActivityMarker agent={pane.agent} outputActive={outputActive} reported={mcodeActivity} />
          </span>
        ) : null}
        <span className="pane-title" title={pane.cwd ?? undefined}>
          <span className="pane-title-text"><PaneTitleText leafId={leafId} /></span>
          <PaneStatusLabel leafId={leafId} />
          {pane.cwd ? <PaneCwd path={abbreviateHome(pane.cwd, pane.hostId && pane.hostId !== "local" ? pane.homeDir ?? null : homeDir)} /> : null}
        </span>
        <GitBranchBadge leafId={leafId} cwd={pane.cwd} />
        {summary && summary.updated_at_ms > 0 ? (
          <button type="button" className="summary-badge" title={summary.summary} onClick={() => openSummary(pane.hostId ?? "local")}>
            {t(`summary.status.${summary.status}`)}
          </button>
        ) : null}
        {/* 데몬이 그 CLI를 확인하기 전(launch_stamp)에는 AI 배지 대신 "확인 중"만 보인다 — 같은 알림 영역이 차례로 싣는다. */}
        <AgentBadge agent={pane.agent} pane={pane} />
        {/* 사용량 한도 카운트다운(statusLine 관찰값 — 세션별). live에서만:
            끝난 세션의 한도는 더 의미가 없다. */}
        {hasUsageLimit() ? (
          <UsageLimitBadge resetsAtMs={now => paneUsageLimitResetsAt(pane.agent, now)} variant="pane" onHandoff={source ? openHandoff : undefined} />
        ) : null}
        {pane.agent && pane.phase === "live" && typeof pane.sessionId === "string" ? (
          <LastOutputBadge sessionId={pane.sessionId} hostId={pane.hostId} />
        ) : null}
        {/* 자동 입력 규칙이 이 터미널을 보고 있다(대신 입력할 수 있는 것은 늘 보이게). */}
        {pane.phase === "live" && typeof pane.sessionId === "string" ? (
          <AutomationBadge leafId={leafId} sessionId={pane.sessionId} />
        ) : null}
        {broadcasting ? <span className="pane-broadcast">{t("app.broadcast.pane")}</span> : null}
        {/* 정상 상태(live)의 "실행 중"은 정보가 없어 적지 않는다 — 시작·재생·종료·실패·연결 해제만 적는다. */}
        {pane.phase !== "live" ? (
          <span className={`pane-state state-${pane.phase}`}>{phaseLabel}</span>
        ) : null}
        <span className="pane-detached-announcement" role="status" aria-atomic="true">
          {pane.phase === "detached"
            ? `${t("terminal.pane.aria", { title: terminalDisplayTitle(pane.title) })}: ${phaseLabel}`
            : ""}
        </span>
        <FlowPausedBadge leafId={leafId} />
        <ReliefBadges pane={pane} />
        <InputHealthBadges pane={pane} />
        <BroadcastHoldBadge pane={pane} />
        <GuardWarningBadge pane={pane} />
        {pane.replayTrimmedBytes ? (
          <span
            className="pane-replay-trimmed"
            title={t("terminal.pane.replayTrimmedDetail", { size: formatGiB(pane.replayTrimmedBytes) })}
          >
            {t("terminal.pane.replayTrimmed", { size: formatGiB(pane.replayTrimmedBytes) })}
          </span>
        ) : null}
        {pane.interventionBadge ? (
          <span className="pane-intervention-badge" role="status">{t("terminal.pane.interventionBadge")}</span>
        ) : null}
        {maximizedOf ? (
          <button
            type="button"
            className="pane-show-all"
            title={t("app.paneMenu.showAll")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => { toggleMaximizedPane(leafId); refocusActiveTerminal(controller); }}
          >
            {t("app.pane.showAllCount", { n: maximizedOf })}
          </button>
        ) : null}
        {pane.usage ? (
          <span className="pane-usage" title={t("terminal.pane.usageTitle")}>
            CPU {formatCores(pane.usage.cpuCores)} · RAM {formatGiB(pane.usage.residentBytes)}
          </span>
        ) : null}
        {/* 원격 pane에만 호스트 배지를 붙인다 — 로컬에는 중복 정보를 표시하지 않는다. */}
        <button
          ref={menuButtonRef}
          type="button"
          className="pane-menu"
          aria-label={t("app.paneMenu.aria")}
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          // 버튼 자체는 초점을 가져가지 않는다 — 초점은 곧 열릴 메뉴의 것이다.
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            // 메뉴가 가리키는 창을 먼저 초점으로 — 어떤 창의 메뉴인지 눈으로 보이게.
            onFocus();
            // 메뉴 안의 첫 항목이 곧 초점을 가져가니, 연 단추가 초점을 가졌는가는 지금 적어 둔다.
            menuFromKeyboardRef.current = document.activeElement === event.currentTarget;
            const rect = event.currentTarget.getBoundingClientRect();
            openMenuAt(rect.left, rect.bottom);
          }}
        >
          ⋯
        </button>
        {menu ? (
          <ActionMenu
            x={menu.x}
            y={menu.y}
            label={t("app.paneMenu")}
            items={menuItems}
            onClose={closeMenu}
          />
        ) : null}
        <button type="button" className="pane-close"
          aria-label={pane.title.trim() ? t("terminal.pane.closeFor", { title: terminalDisplayTitle(pane.title) }) : t("terminal.pane.close")}
          onClick={onClose}>
          ×
        </button>
      </header>
      {pane.phase !== "exited" && (pane.readOnly || (pane.ownerViewId && pane.ownerViewId !== pane.viewId)) ? (
        <div className="pane-owner" role="status">
          <span>{pane.reconnecting ? t(pane.phase === "failed" ? "hosts.notConnected" : "hosts.reconnecting")
            : pane.ownerViewId && pane.ownerViewId !== pane.viewId ? t("hosts.owner", { name: pane.ownerLabel ?? pane.ownerViewId }) : t("hosts.noOwner")}</span>
          <button type="button" disabled={pane.reconnecting} onClick={() => void controller.takePaneControl(leafId)}>{t("hosts.takeControl")}</button>
        </div>
      ) : null}
      {controller.kimiHandoffRetries && pane.phase === "live" && !pane.readOnly &&
        <KimiHandoffNotice pane={pane} />}
      <div
        className="pane-body"
        data-phase={pane.phase}
        aria-busy={pane.phase === "replaying" ? true : undefined}
      >
        <TerminalView viewId={pane.viewId} />
        <PaneOverlay
          pane={pane}
          focused={focused}
          onRetry={onRetry}
          onNewShell={onNewShell}
          onClose={onClose}
          onResume={onResume}
          onResumeAll={() => controller.resumeAllAwaitingAgents()}
          onStartNow={onStartNow}
        />
      </div>
      {menuAnchor && (TerminalContextMenu ? (
        <TerminalContextMenu leafId={leafId} anchor={menuAnchor} onClose={() => setMenuAnchor(null)} />
      ) : (
        <div ref={focusPendingMenu} tabIndex={-1} className="context-menu" role="status"
          style={{ left: Math.max(0, Math.min(menuAnchor.x, window.innerWidth - 228)),
            top: Math.max(0, Math.min(menuAnchor.y, window.innerHeight - 48)) }}
          onBlur={event => { if (event.relatedTarget) setMenuAnchor(null); }}
        >{t("library.loading")}</div>
      ))}
    </section>
  );
});

function KimiHandoffNotice({ pane }: { pane: PaneMeta }): JSX.Element | null {
  const controller = useController();
  const { t } = useI18n();
  const retry = useStore(controller.kimiHandoffRetries, entries => entries.get(pane.viewId));
  const statusId = useId();
  const [sending, setSending] = useState(false);
  const [notReady, setNotReady] = useState(false);
  useEffect(() => setNotReady(false), [retry]);
  if (!retry || retry.sessionId !== pane.sessionId || retry.workloadId !== pane.workloadId ||
    retry.hostId !== workloadHostId(pane) || (pane.agent && (pane.agent.agent !== "kimi" ||
      (retry.pid !== undefined && retry.pid !== pane.agent.pid)))) {
    return <div><span id={statusId} role="status" aria-atomic="true" /></div>;
  }

  const send = async () => {
    if (sending || !retry.send) return;
    setSending(true);
    try {
      await retry.send();
      const current = controller.kimiHandoffRetries.getState().get(pane.viewId);
      if (current === retry) setNotReady(true);
      if (!current?.send) refocusActiveTerminal(controller);
    } finally {
      setSending(false);
    }
  };
  const message = !retry.send ? "handoff.kimiNotSent" : sending ? "handoff.kimiSending"
    : notReady ? "handoff.kimiNotReady" : "handoff.kimiPaused";
  return (
    <div className="pane-kimi-handoff">
      <span id={statusId} role="status" aria-atomic="true">{t(message)}</span>
      {retry.send && (
        <button type="button" className="primary" aria-describedby={statusId} aria-disabled={sending} onClick={() => void send()}>
          {t("handoff.kimiSend")}
        </button>
      )}
      <button type="button" aria-describedby={statusId} disabled={sending} onClick={() => {
        controller.dismissKimiHandoff(pane.viewId);
        refocusActiveTerminal(controller);
      }}>{t(retry.send ? "handoff.kimiDiscard" : "handoff.close")}</button>
    </div>
  );
}

/**
 * 제목 글자 — 작업 중인 에이전트의 스피너 글리프가 도는 부분이다. 머리글에서 이 글자만
 * 혼자 다시 그린다(TerminalPane은 스피너를 뗀 제목으로 구독한다).
 */
function PaneHostBadge({ hostId, manager }: { hostId: string; manager?: HostClientManager }): JSX.Element | null {
  const { t } = useI18n();
  const hosts = useSyncExternalStore(
    (listener) => manager?.subscribe(listener) ?? (() => undefined),
    () => manager?.hosts() ?? NO_HOSTS,
    () => manager?.hosts() ?? NO_HOSTS,
  );
  const host = hosts.find((candidate) => candidate.host_id === hostId);
  const localLabel = t("hosts.local");
  const sameName = host ? hosts.filter((candidate) => candidate.name === host.name) : [];
  const duplicateName = !!host && (sameName.length > 1 || host.name === localLabel);
  const duplicateAddress = !!host && sameName.some((candidate) => candidate.host_id !== host.host_id && candidate.direct_addr === host.direct_addr);
  const label = hostId === "local" ? localLabel : host
    ? duplicateName ? `${duplicateAddress ? `${host.host_id} · ` : ""}${host.direct_addr} · ${host.name}` : host.name
    : `${hostId.slice(0, 8)}…`;
  return (
    <span className="host-badge" style={{ "--host-color": host?.color ?? "#5b8def", maxWidth: "40%", minWidth: 0 } as CSSProperties} title={host ? `${host.name} · ${host.direct_addr} · ${host.host_id}` : hostId}>
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
    </span>
  );
}

/** 경로 앞쪽부터 줄이고 마지막 폴더 이름은 남긴다 — 좁은 분할 창들이 모두 "/Users/me/wor…"로 같아 보였다. */
function PaneCwd({ path }: { path: string }): JSX.Element {
  // 끝 구분자는 마지막 폴더에 속한다 — 루트나 끝에 /가 있는 경로도 좁은 창에서 사라지지 않게.
  const withoutTrailingSeparators = path.replace(/[\\/]+$/, "");
  const cut = Math.max(withoutTrailingSeparators.lastIndexOf("/"), withoutTrailingSeparators.lastIndexOf("\\")) + 1;
  return (
    <span className="pane-cwd">
      <span className="pane-cwd-dir">{path.slice(0, cut)}</span>
      <span className="pane-cwd-base">{path.slice(cut)}</span>
    </span>
  );
}

function PaneTitleText({ leafId }: PaneProps): JSX.Element {
  const title = useWorkbenchStore((s) => s.panes[leafId]?.title ?? "");
  return <>{terminalDisplayTitle(title)}</>;
}

/**
 * 제목 뒤에 붙는 프로그램·모델·effort — mcode만(화면 상태줄에서 읽은 값이 정본,
 * 없으면 데몬이 mcode 기록에서 읽은 값). 문자열로 구독해 값이 바뀔 때만 다시
 * 그린다(상태줄은 프레임마다 다시 그려진다).
 */
function PaneStatusLabel({ leafId }: PaneProps): JSX.Element | null {
  const label = useWorkbenchStore((s) => {
    const pane = s.panes[leafId];
    return pane ? paneStatusLabel(pane) : null;
  });
  return label ? <span className="pane-status-label" title={label}>{label}</span> : null;
}

/**
 * 완화 배지(08-pressure-relief §2): 양보 중이면 "양보 중", 사용자가 자동
 * 완화에서 빼 두었으면 "보호". 배지는 상태를 알릴 뿐이고 해제는 pane 메뉴에
 * 있다. 툴팁이 자동/수동·경과·부분 적용을 한 줄로 설명한다.
 *
 * 경과는 데몬의 monotonic 시계로만 뜻이 있어(벽시계가 아니다) 마지막 host
 * sample과 비교해 구한다 — 초마다 오는 그 값을 구독하면 pane 헤더 전부가
 * 1초마다 다시 그려지므로, 툴팁용으로 렌더 시점에 한 번만 읽는다.
 */
function ReliefBadges({ pane }: { pane: PaneMeta }): JSX.Element | null {
  const { t } = useI18n();
  const relief = pane.relief ?? { kind: "NONE" as const };
  const isProtected = pane.protected ?? false;
  if (relief.kind !== "YIELDED" && !isProtected) return null;

  let yieldedTitle = "";
  if (relief.kind === "YIELDED") {
    const parts = [t(relief.manual ? "terminal.pane.yieldedManual" : "terminal.pane.yieldedAuto")];
    const nowMs = useWorkbenchStore.getState().host?.monotonic_ms ?? null;
    if (relief.sinceMs !== null && nowMs !== null && nowMs >= relief.sinceMs) {
      const phrase = elapsedPhrase(nowMs - relief.sinceMs);
      parts.push(t("terminal.pane.yieldedSince", { elapsed: t(phrase.key, phrase.params) }));
    }
    if (relief.partial) parts.push(t("terminal.pane.yieldedPartial"));
    yieldedTitle = parts.join(" · ");
  }

  return (
    <>
      {relief.kind === "YIELDED" ? (
        <span className="pane-relief" role="status" title={yieldedTitle}>
          {t("terminal.pane.yielded")}
        </span>
      ) : null}
      {isProtected ? (
        <span className="pane-protected" title={t("terminal.pane.protectedDetail")}>
          {t("terminal.pane.protected")}
        </span>
      ) : null}
    </>
  );
}

/**
 * 입력이 닿지 않는 이유(좀비 pane 진단). 자원 가드 일시정지는 데몬 스냅샷을
 * 거울로 보이고 그 자리에서 재개할 수 있다. 입력 막힘(프로그램이 tty 입력을
 * 읽지 않음)은 데몬이 입력을 거절할 때 켜진다. 예전에는 둘 다 큐 서랍에만
 * 있거나 아예 보이지 않아, pane은 멀쩡한데 키만 사라지는 것처럼 보였다.
 */
function workloadForPane(workloads: readonly WorkloadSummary[], pane: PaneMeta): WorkloadSummary | undefined {
  if (pane.workloadId === null && pane.sessionId === null) return undefined;
  let match: WorkloadSummary | undefined;
  for (const workload of workloads) {
    if (workloadHostId(workload) !== workloadHostId(pane)) continue;
    if (pane.workloadId !== null ? workload.workload_id !== pane.workloadId : workload.session_id !== pane.sessionId) continue;
    if (match) return undefined;
    match = workload;
  }
  return match;
}

function InputHealthBadges({ pane }: { pane: PaneMeta }): JSX.Element | null {
  const { t } = useI18n();
  const controller = useController();
  const sessionId = pane.sessionId;
  // 가드 상태를 문자열 프리미티브로 구독한다. 같은 ID가 다른 호스트에 있을 수
  // 있으므로 pane 호스트까지 대조한다. ""=워크로드가 없음, "r"=정지 아님,
  // "s:<workload_id>:<reason>:<manual>"=일시정지.
  const guardKey = useWorkbenchStore((s) => {
    const workload = workloadForPane(s.workloads, pane);
    if (workload === undefined) return "";
    if (workload.guard?.kind !== "SUSPENDED") return "r";
    return `s:${workload.workload_id}:${workload.guard.reason}:${workload.guard.manual}`;
  });
  const issue = useInputHealth((s) => (typeof sessionId === "string" ? s.issues.get(sessionId) ?? null : null));

  const guard = guardKey.startsWith("s:")
    ? (() => {
        const [, workloadId, reason, manual] = guardKey.split(":");
        return { workloadId, reason, manual: manual === "true" };
      })()
    : null;
  const suspended = guard !== null || issue === "suspended";
  if (!suspended && !issue) return null;

  const suspendedTitle = [
    guard !== null ? t(`queue.guard.reason.${guard.reason}`) : null,
    guard?.manual ? null : t("terminal.pane.suspendedAutoHint"),
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
  return (
    <>
      {suspended ? (
        <span className="pane-guard" role="status" title={suspendedTitle}>
          {t("terminal.pane.suspended")}
          {guard !== null ? (
            <button
              type="button"
              className="pane-guard-resume"
              onClick={() => void controller.resumeWorkload(guard.workloadId)}
            >
              {t("queue.guard.resume")}
            </button>
          ) : null}
        </span>
      ) : null}
      {issue === "unknown" ? (
        <span className="pane-input-stalled" role="alert" title={t("terminal.input.unknown", { title: pane.title })}>
          {t("terminal.pane.inputUnknown")}
        </span>
      ) : null}
      {!suspended && issue === "stalled" ? (
        <span className="pane-input-stalled" role="status" title={t("terminal.pane.inputStalledDetail")}>
          {t("terminal.pane.inputStalled")}
        </span>
      ) : null}
    </>
  );
}

/**
 * 가드 경고(08 §5 `guard_warning`): 보고 있거나 보호한 세션이 한도를 넘었거나
 * 메모리 압력의 주범이라 정지 대신 경고 중이다. 원인 하나를 문자열로 구독한다
 * (스냅샷마다 새 객체가 와도 헤더가 다시 그려지지 않게). 끝난 작업은 보이지 않는다.
 */
function GuardWarningBadge({ pane }: { pane: PaneMeta }): JSX.Element | null {
  const { t } = useI18n();
  const reason = useWorkbenchStore((s): GuardReason | null => {
    const workload = workloadForPane(s.workloads, pane);
    if (!workload || isFinishedWorkload(workload.state)) return null;
    return workload.guard_warning ?? null;
  });
  if (!reason) return null;
  return (
    <span className="pane-guard-warning" role="status" title={t(guardWarningDetailKey(reason))}>
      {t(reason === "cpu_limit" ? "terminal.pane.guardWarning.cpu" : "terminal.pane.guardWarning.memory")}
    </span>
  );
}

/** 가드 경고 원인별 설명 문구 키. */
function guardWarningDetailKey(reason: GuardReason): string {
  switch (reason) {
    case "host_memory_pressure":
      return "terminal.pane.guardWarning.hostMemoryDetail";
    case "memory_limit":
      return "terminal.pane.guardWarning.memoryLimitDetail";
    case "cpu_limit":
      return "terminal.pane.guardWarning.cpuLimitDetail";
    default:
      return "terminal.pane.guardWarning.detail";
  }
}

/**
 * 에이전트가 떠 있는 pane의 ⋯ 메뉴 진입점: 같은 저장소(git 최상위 → cwd)로 새 AI 작업 대화상자를 연다.
 * 지금 대화는 옮겨지지 않는다는 점을 툴팁으로 먼저 알린다. 프로덕션 빌드에서 데몬이 프로토콜을
 * 선언하지 않으면 숨기고, 그 밖에 쓸 수 없으면 사유와 함께 흐리게 둔다.
 */
export function agentMissionMenuItems(
  pane: Pick<PaneMeta, "agent" | "project" | "cwd">,
  missionProtocol: number | null,
  t: (key: string) => string,
): ActionMenuItem[] {
  if (!pane.agent) return [];
  const entry = missionEntryState(missionProtocol);
  if (entry.hidden) return [];
  const repository = paneRepositoryHint(pane);
  return [
    {
      label: t("terminal.pane.missionFromAgent"),
      onSelect: () => openMissionCreate(repository),
      disabled: !entry.enabled,
      title: entry.enabled || !entry.reasonKey ? t("terminal.pane.missionFromAgentHint") : t(entry.reasonKey),
    },
  ];
}

/**
 * 타이틀 앞 활동 마커 — iTerm2에서 CLI가 제목에 스피너를 넣는 그 자리다.
 * 작업 중이면 숨 쉬듯 밝아졌다 흐려지는 초록 점, 확인 대기면 노란 점(정지),
 * idle이면 아무것도 없다.
 */
function AgentActivityMarker({ agent, outputActive, reported }: { agent: AgentStatus; outputActive: boolean; reported: AgentActivity | null }): JSX.Element | null {
  const activity = resolveAgentActivity(agent, outputActive, reported);
  const label = agentActivityLabel(activity, agent.agent);
  if (!label) return null;
  return <span className={`pane-agent-marker ${activity}`} role="img" aria-label={label} title={label} />;
}

/**
 * 감지된 에이전트 배지(04-ui §5): 이름 뒤에 세션 표시(이름 또는 짧은 id)를
 * 붙이고, 툴팁에 전체 세션 id와 그 CLI의 재개 명령을 담는다.
 */
function AgentBadge({ agent, pane }: { agent: AgentStatus | null | undefined; pane: PaneMeta }): JSX.Element {
  // 이 알림 영역은 AI가 확인되기 전부터 같은 요소로 있다(비어 있거나 "확인 중"만 싣는다) — 낭독기는 이미 있는 영역의
  // 변화를 읽고, 글과 함께 새로 생긴 영역은 읽지 않을 수 있다.
  const notice = useAgentSlotNotice(pane);
  if (!agent) return <span className="pane-launch-stamp-live" role="status">{notice}</span>;
  const session = agentSessionBadgeLabel(agent);
  // 현재 모델·effort(/model·/effort 즉시 반영). 잠정값은 흐리게 구분한다.
  // mcode는 pane·탭 제목 라벨(paneStatusLabel)이 모델·effort를 싣는다 — 화면 상태줄이
  // 정본이고 데몬 값은 그 폴백이므로, 배지에서 같은 값을 또 붙이지 않는다(툴팁에는 남는다).
  const model = agent.agent === "mcode" ? null : agentModelLabel(agent);
  return (
    <span
      className={`pane-agent-badge agent-${agentDisplayId(agent.agent, agent.model)}`}
      role="status"
      title={agentBadgeTooltip(agent)}
    >
      <AgentIcon agent={agent.agent} />
      {agentDisplayName(agent.agent, agent.model, agent.provider)}
      {session ? <span className="pane-agent-session">{` \u00b7 ${session}`}</span> : null}
      {model ? (
        <span className={`pane-agent-model${isAgentModelProvisional(agent) ? " provisional" : ""}`}>
          {` \u00b7 ${model}`}
        </span>
      ) : null}
    </span>
  );
}

/**
 * 마지막 출력 경과(에이전트 pane 한정): "마지막 출력 3분" — 여러 에이전트를
 * 돌려 둘 때 방치된 터미널을 골라내는 단서다. 시각 자체가 흘러야 갱신되므로
 * 공유 티커(useNow)로 다시 그리고, 문구는 분 단위 이상에서만 바뀐다. 출력이
 * 한 번도 없었던 세션(배지를 띄울 근거가 없다)은 아무것도 보이지 않는다.
 */
function LastOutputBadge({ sessionId, hostId }: { sessionId: string; hostId?: string | null }): JSX.Element | null {
  const { t, language } = useI18n();
  useNow();
  const at = sessionLastOutputAt(sessionId, hostId);
  if (at === null) return null;
  const elapsed = Math.max(0, Date.now() - at);
  // 10초 이내는 띄우지 않는다 — 방금 출력한 터미널은 활동 점이 알려 준다.
  if (!showsLastOutput(elapsed)) return null;
  const phrase = elapsedPhrase(elapsed);
  return (
    <span
      className={`pane-last-output${staleClass(elapsed)}`}
      title={t("terminal.pane.lastOutput.tooltip", { time: new Date(at).toLocaleTimeString(language) })}
    >
      {t("terminal.pane.lastOutput.label", { elapsed: t(phrase.key, phrase.params) })}
    </span>
  );
}

/** 시작 줄에서 기다리는 이유의 문구. */
const START_WAIT_TEXT: Record<PaneStartWait, string> = {
  memory: "terminal.resume.waitingMemory",
  heavy: "terminal.resume.waitingHeavy",
  turn: "terminal.resume.waitingTurn",
};

function PaneOverlay(props: {
  pane: PaneMeta;
  /** 이 pane이 초점 pane인가 — 이어서 열기 버튼에 초점을 옮길지 정한다. */
  focused: boolean;
  onRetry: () => void;
  onNewShell: () => void;
  onClose: () => void;
  onResume: (resume: AgentResumeInfo) => void;
  /** "이어서 열기"를 기다리는 끝난 대화를 모두 연다. */
  onResumeAll: () => void;
  /** 시작 줄에서 기다리는 pane을 지금 띄운다. */
  onStartNow?: () => void;
}): JSX.Element | null {
  const { t } = useI18n();
  const { pane, focused, onRetry, onNewShell, onClose, onResume, onResumeAll, onStartNow } = props;
  // 끝남·실패 오버레이의 첫 단추(다시 시작·다시 시도) — 다른 오버레이가 떠 있으면 비어 있다.
  const actionRef = useRef<HTMLButtonElement>(null);
  const failureId = useId();
  // 오버레이가 걷히면(다시 시작·이어서 열기) 눌렀던 단추와 함께 초점이 body로 빠진다 — 보던 터미널로 돌려준다.
  useSurfaceFocus(pane.phase === "exited" || pane.phase === "failed", useController(), actionRef);
  useOverlayFocus(focused, actionRef, `${pane.phase}:${pane.pendingStart ?? ""}:${pane.resume ? 1 : 0}`);
  if (pane.pendingStart) {
    // 에이전트 시작 줄(P2-5)에서 차례를 기다린다: 이유와 "지금 시작"을 보인다 —
    // 끝난 자리의 "이어서 열기" 대신(이미 열기로 했다).
    return (
      <div
        className={`pane-overlay pane-overlay-waiting${pane.phase === "exited" ? " pane-overlay-exited" : ""}`}
        role="status"
      >
        {pane.resume ? (
          <p className="pane-resume-title">{t("terminal.resume.title", { agent: agentDisplayName(pane.resume.agent) })}</p>
        ) : null}
        <p>{t(START_WAIT_TEXT[pane.pendingStart])}</p>
        <div className="overlay-actions">
          <button type="button" className="primary" onClick={onStartNow}>
            {t("terminal.resume.startNow")}
          </button>
          <button type="button" onClick={onClose}>
            {t("terminal.overlay.close")}
          </button>
        </div>
      </div>
    );
  }
  if (pane.phase === "starting") {
    return (
      <div className="pane-overlay" role="status">
        {t("terminal.overlay.starting")}
      </div>
    );
  }
  // 연결 복구 중에는 세션 재부착이 시작되기 전부터 입력이 보관될 수 있다.
  if (pane.phase === "replaying" && pane.reconnecting && !pane.heldInput) return null;
  if (pane.phase === "replaying" || (pane.heldInput && (pane.phase === "live" || pane.phase === "detached"))) {
    // 재생 중에는 터미널을 가리지 않고 위에 반투명 배지만 얹는다 — 이전 화면이
    // 비치므로 재생이 살아 보이고(tmux attach), 화면을 숨겼다 드러내는 깜빡임도 없다.
    return (
      <div className="pane-overlay pane-overlay-replay" role="status">
        <span
          className="pane-replay-badge"
          title={pane.heldInput ? t("terminal.overlay.replayingHeldDetail") : undefined}
        >
          {pane.phase === "replaying" && (
            pane.recoveringTransport ? t("terminal.overlay.reconnecting")
              : pane.checkingSession ? t("terminal.overlay.checkingSession") : t("terminal.overlay.replaying")
          )}
          {pane.phase === "replaying" && pane.heldInput ? " · " : ""}
          {pane.heldInput && t("terminal.overlay.replayingHeld")}
        </span>
      </div>
    );
  }
  if (pane.phase === "failed") {
    const uncertain = pane.reservedLaunchUncertain;
    const error = uncertain ? t("terminal.overlay.launchUncertain") : pane.error?.includes("session journal is unavailable")
      ? `${t("terminal.session.attachFailed")}. ${t("terminal.session.journalUnavailable")}`
      : pane.error;
    return (
      <div className="pane-overlay pane-overlay-error" role="alert">
        <p id={failureId} title={error !== pane.error ? pane.error ?? undefined : undefined}>{error ?? t("terminal.overlay.failed")}</p>
        <div className="overlay-actions">
          {!uncertain && <button type="button" ref={actionRef} aria-describedby={failureId}
            onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
            onClick={onRetry}>
            {t("terminal.overlay.retry")}
          </button>}
          {!uncertain && !pane.reconnecting && (pane.resume || pane.sessionId) ? (
            <button type="button" onClick={onNewShell}>
              {t("terminal.resume.newShell")}
            </button>
          ) : null}
          <button type="button" ref={uncertain ? actionRef : undefined} aria-describedby={uncertain ? failureId : undefined} onClick={onClose}>
            {t("terminal.overlay.close")}
          </button>
        </div>
      </div>
    );
  }
  if (pane.phase === "exited" && pane.resume) {
    return (
      <ResumeOverlay
        pane={pane}
        resume={pane.resume}
        focused={focused}
        onNewShell={onNewShell}
        onClose={onClose}
        onResume={onResume}
        onResumeAll={onResumeAll}
      />
    );
  }
  if (pane.phase === "exited") {
    return (
      <div className="pane-overlay pane-overlay-exited" role="status">
        <p>{pane.error ?? t("terminal.overlay.exited")}</p>
        {pane.exit ? <p className="pane-exit-reason">{exitReasonText(pane.exit)}</p> : null}
        <div className="overlay-actions">
          <button type="button" ref={actionRef} onClick={onRetry}>
            {t("terminal.overlay.restart")}
          </button>
          <button type="button" onClick={onClose}>
            {t("terminal.overlay.close")}
          </button>
        </div>
      </div>
    );
  }
  return null;
}

/**
 * 이어서 열 수 있는 종료 pane(04-ui §5-1): 제목 / 세션 · 경로 / 선택지 세 줄.
 * 비정상 종료(코드≠0·시그널·OOM·저널 한도)일 때만 그 사이에 사유 한 줄을
 * 더한다(W1-1) — 정상 종료·사용자 취소는 세 줄 그대로다.
 */
/**
 * 초점 pane의 프로세스가 끝나 오버레이가 떴으면 Enter 한 번으로 이어 갈 수 있게 주 단추에 초점을 준다 —
 * 끝난 터미널의 입력 칸에 남으면 타자는 버려지고 Tab도 터미널이 삼켜 단추에 갈 수 없었다. 다른 pane·
 * 팔레트·모달에 초점이 가 있으면 빼앗지 않는다(초점이 이 pane 안이거나 아무 데도 없을 때만).
 */
function useOverlayFocus(focused: boolean, buttonRef: RefObject<HTMLButtonElement>, overlay?: string): void {
  useEffect(() => {
    if (!focused) return;
    const button = buttonRef.current;
    if (!button) return;
    const active = document.activeElement;
    const section = button.closest(".terminal-pane");
    if (active && active !== document.body && !(section?.contains(active) ?? false)) return;
    button.focus();
  }, [focused, buttonRef, overlay]);
}

function ResumeOverlay(props: {
  pane: PaneMeta;
  resume: AgentResumeInfo;
  focused: boolean;
  onNewShell: () => void;
  onClose: () => void;
  onResume: (resume: AgentResumeInfo) => void;
  onResumeAll: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const { pane, resume, focused, onNewShell, onClose, onResume, onResumeAll } = props;
  const homeDir = useWorkbenchStore((s) => s.homeDir);
  // 데몬 재시작 등으로 여러 대화가 한꺼번에 끝났으면 pane마다 누르지 않게 한 번에 여는 길을 준다.
  const waiting = useWorkbenchStore((s) => panesAwaitingResume(Object.values(s.panes)).length);
  const primaryRef = useRef<HTMLButtonElement>(null);
  useOverlayFocus(focused, primaryRef);

  const command = resumeCommand(resume.agent, resume.agentSessionId);
  const sessionTooltip = [
    t("terminal.agent.sessionId", { id: resume.agentSessionId }),
    ...(command ? [t("terminal.agent.sessionResume", { command })] : []),
  ].join("\n");
  const abnormal = pane.exit && isAbnormalExit(pane.exit) ? pane.exit : null;

  return (
    <div className="pane-overlay pane-overlay-exited pane-overlay-resume" role="status">
      <p className="pane-resume-title">
        {t("terminal.resume.title", { agent: agentDisplayName(resume.agent) })}
      </p>
      {pane.error ? <p className="pane-exit-reason">{pane.error}</p> : null}
      {abnormal ? <p className="pane-exit-reason">{exitReasonText(abnormal)}</p> : null}
      {/* 세션 이름과 작업 경로를 한 줄에 둔다 — 오버레이를 세 줄(제목·위치·선택지)로 유지한다. */}
      <p className="pane-resume-where">
        <span className="pane-resume-session" title={sessionTooltip}>
          {sessionDisplayLabel(resume.title, resume.agentSessionId)}
        </span>
        <span className="pane-resume-sep" aria-hidden="true">
          {" · "}
        </span>
        <span className="pane-resume-cwd" title={`${t("terminal.resume.cwdLabel")}: ${resume.cwd}`}>
          {abbreviateHome(resume.cwd, pane.hostId && pane.hostId !== "local" ? pane.homeDir ?? null : homeDir)}
        </span>
      </p>
      <div className="overlay-actions">
        <button type="button" className="primary" ref={primaryRef} onClick={() => onResume(resume)}>
          {t("terminal.resume.open")}
        </button>
        {waiting > 1 ? (
          <button type="button" title={t("terminal.resume.openAll.title", { n: waiting })} onClick={onResumeAll}>
            {t("terminal.resume.openAll", { n: waiting })}
          </button>
        ) : null}
        <button type="button" onClick={onNewShell}>
          {t("terminal.resume.newShell")}
        </button>
        <button type="button" onClick={onClose}>
          {t("terminal.overlay.close")}
        </button>
      </div>
    </div>
  );
}
