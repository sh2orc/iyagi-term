import { AgentIcon } from "../features/terminal/AgentIcon";
import { TabLaunchStamp } from "../features/terminal/LaunchStampBadge";
/**
 * 탭 하나(04-ui.md §1 상단 바): 평소에는 제목 + 닫기 버튼, 이름 편집
 * 중에는 입력만 보여 준다.
 *
 * 편집 상태를 props로 받는 순수 컴포넌트다. 편집을 시작하는 경로가 셋
 * (더블클릭·F2·명령 팔레트)이라 상태 자체는 store가 쥐고, 여기서는
 * "편집 중인가"만 알면 된다.
 */

import { useCallback, useEffect, useContext, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { useI18n } from "../i18n";
import { ActionMenu, actionMenuPosition, type ActionMenuItem } from "./ActionMenu";
import { ControllerContext } from "./controllerContext";
import { refocusActiveTerminal } from "./focusTerminal";
import { useCompositionKeys } from "./useCompositionKeys";
import { flashToast, paneWorkload, useWorkbenchStore, type TabState } from "../store/workbenchStore";
import type { SplitNode } from "../features/terminal/splitTree";
import { listLeaves } from "../features/terminal/splitTree";
import { isFinishedWorkload } from "../store/workloadState";
import { activitySessionKey, useTerminalActivity } from "../features/terminal/activity";
import { useNotificationStore } from "../features/notifications/notificationStore";
import { terminalDisplayTitle } from "../features/terminal/shellEnvironment";
import { agentActivityLabel, paneStatusLabel, resolveAgentActivity, type AgentActivity } from "../features/terminal/agentNames";
import { tabUsageLimitResetsAt, type TabUsageLimitResetsAt } from "../features/terminal/agentUsage";
import { UsageLimitBadge } from "../features/terminal/UsageLimitBadge";
import { formatCores, formatGiB } from "../features/monitor/format";
import { useMissionStore } from "../features/missions/store";
import { selectMissionTitle } from "../features/missions/selectors";
import {
  decodeMissionTabBadge,
  encodeMissionTabBadge,
  selectMissionTabBadge,
  type MissionTabBadge,
} from "../features/missions/missionStatus";
import "../features/missions/missionShell.css";

export interface TabItemProps {
  tab: TabState;
  index: number;
  /** 전체 탭 수 — 메뉴의 "왼쪽/오른쪽으로 이동·합치기"를 끌 자리를 판단한다. */
  tabCount: number;
  /**
   * terminal 탭 수 — 합치기·다시 묶기는 pane 트리를 가진 terminal 탭끼리의
   * 일이다(05 §2). 생략하면 tabCount와 같다고 본다.
   */
  terminalTabCount?: number;
  active: boolean;
  running?: boolean;
  /** 활동 점이 꺼진 뒤에도 아직 열어 보지 않은 출력이 있는 탭. */
  unreadOutput?: boolean;
  /** 끝난/실패 pane이 있어 아직 사용자가 안 본 탭(W1-3 조용한 배지). */
  finished?: boolean;
  /** 대기 중(QUEUED) 작업이 있는 탭. */
  queued?: boolean;
  /** 미확인 개입 신호가 있는 탭(W1-5). */
  intervention?: boolean;
  /**
   * 자동 개입 표식: 자원 가드가 스스로 일시정지했거나("suspended") CPU 압력으로 자동
   * 양보 중인("yielded") 창이 있는 탭. 정지가 먼저다. 없으면 null.
   */
  relief?: TabAutoRelief | null;
  /** 살아 있는 pane의 자원 요약(W2: 상태 스트립의 최소 증명). */
  usage?: { cpuCores: number | null; residentBytes: number | null } | null;
  /** 자동 감지된 에이전트의 활동 상태(타이틀 앞 마커). 에이전트가 없으면 null. */
  agentActivity?: AgentActivity | null;
  /** 그 에이전트 id(마커 문구용). */
  agentId?: string | null;
  /**
   * 제목 뒤에 붙는 상태줄 기반 표시(mcode의 프로그램·모델·effort). 없으면 null.
   * 이름 편집 값에는 넣지 않는다 — 탭 이름은 사용자가 지은 그대로다.
   */
  agentLabel?: string | null;
  /**
   * 사용량 한도 배지 값(terminal 탭): 막힌 pane의 가장 이른 리셋 ms.
   * null=막혔는데 리셋 시각 모름(정적 배지), undefined=막힌 pane 없음.
   */
  usageLimitResetsAt?: TabUsageLimitResetsAt | ((nowMs: number) => TabUsageLimitResetsAt);
  /**
   * mission 탭 배지(상태 우선): 결정 필요 N > 확정 대기 > 실패 > 실행 중 N > 완료.
   * terminal 탭에는 없고, 보일 상태가 없으면 null.
   */
  missionBadge?: MissionTabBadge | null;
  /** 표시 제목 override(mission 탭 — missionStore 제목을 우선한다). */
  titleText?: string | null;
  /** 중복을 구분하는 번호는 표시할 때만 쓰고 편집값에는 넣지 않는다. */
  displayTitle?: string;
  renaming: boolean;
  onSelect: () => void;
  onClose: (keyboard?: boolean) => void;
  onCloseAll: () => void;
  onRenameStart: () => void;
  onRenameCommit: (title: string) => void;
  onRenameCancel: () => void;
  /**
   * 탭 재배치(04-ui §2-5). 기본값은 no-op이라 이 기능을 쓰지 않는 호출자
   * (미리보기·시험)는 그대로 둘 수 있다.
   */
  onMoveLeft?: () => void;
  onMoveRight?: () => void;
  onMergeInto?: () => void;
  /** 프로젝트별로 다시 묶기(모든 탭 대상) — 미리보기를 연다. */
  onRegroup?: () => void;
  /**
   * 끌어 놓기 시작(04-ui §2-5) — 탭을 누른 pointerdown을 넘긴다. 순서 바꾸기·다른 탭에
   * 합치기는 끌기 세션이 정한다. 생략하면 끌 수 없다(미리보기·시험).
   */
  onLayoutDragStart?: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

// 복원된 ID의 공백은 ARIA 참조를 나눈다. 원래의 % 표기와도 겹치지 않게 한다.
export function tabDomId(part: "tab" | "tabpanel" | "tablabel", id: string): string {
  return `${part}-${id.replace(/[%\s]/g, encodeURIComponent)}`;
}

type WorkbenchSnapshot = ReturnType<typeof useWorkbenchStore.getState>;
type TerminalTab = TabState & { kind: "terminal" };

/** 탭의 자동 개입 표식 종류. */
export type TabAutoRelief = "suspended" | "yielded";

/**
 * 이 탭의 창 중 자원 가드가 스스로(manual=false) 일시정지했거나 자동 양보 중인 것이
 * 있는가 — 정지가 먼저다. 사용자가 직접 한 정지·양보는 표시하지 않는다(본인이 안다).
 */
export function tabAutoRelief(
  s: Pick<WorkbenchSnapshot, "panes" | "workloads">,
  root: SplitNode | null,
): TabAutoRelief | null {
  return reliefForLeaves(s, listLeaves(root));
}

function reliefForLeaves(
  s: Pick<WorkbenchSnapshot, "panes" | "workloads">,
  leaves: readonly SplitNode[],
): TabAutoRelief | null {
  let yielded = false;
  for (const leaf of leaves) {
    const pane = s.panes[leaf.id];
    if (!pane?.workloadId) continue;
    const workload = paneWorkload(s.workloads, pane);
    if (workload && !isFinishedWorkload(workload.state) && workload.guard?.kind === "SUSPENDED" && !workload.guard.manual) {
      return "suspended";
    }
    if (pane.relief?.kind === "YIELDED" && !pane.relief.manual) yielded = true;
  }
  return yielded ? "yielded" : null;
}

/** 이 탭의 살아 있는 pane 중 최대 CPU·RAM(없으면 null). */
function maxPaneUsage(
  panes: WorkbenchSnapshot["panes"],
  leaves: readonly SplitNode[],
): { cpu: number | null; ram: number | null } {
  let cpu: number | null = null;
  let ram: number | null = null;
  for (const leaf of leaves) {
    const pane = panes[leaf.id];
    if (!pane?.usage || pane.phase !== "live") continue;
    if (pane.usage.cpuCores !== null && (cpu === null || pane.usage.cpuCores > cpu)) {
      cpu = pane.usage.cpuCores;
    }
    if (pane.usage.residentBytes !== null && (ram === null || pane.usage.residentBytes > ram)) {
      ram = pane.usage.residentBytes;
    }
  }
  return { cpu, ram };
}

/**
 * 이 탭의 살아 있는 에이전트 pane 중 마커에 실을 활동 상태와 그 에이전트.
 * 자체 보고(Claude 레지스트리)가 있으면 그것을, 없으면 출력 활동을 근거로
 * 삼고, pane이 여럿이면 확인 대기 > 작업 중 > idle — 사용자의 손이 필요한
 * 쪽이 먼저다.
 */
function tabAgentActivity(
  panes: WorkbenchSnapshot["panes"],
  leaves: readonly SplitNode[],
  activeSessions: ReadonlySet<string>,
): { activity: AgentActivity; agent: string } | null {
  let best: { activity: AgentActivity; agent: string } | null = null;
  for (const leaf of leaves) {
    const pane = panes[leaf.id];
    const agent = pane?.agent;
    if (!agent || pane.phase !== "live") continue;
    const activity = resolveAgentActivity(
      agent,
      typeof pane.sessionId === "string" && activeSessions.has(activitySessionKey(pane.hostId, pane.sessionId)),
      pane.mcodeActivity ?? null,
    );
    const candidate = { activity, agent: agent.agent };
    if (activity === "waiting") return candidate;
    if (activity === "working" && best?.activity !== "working") best = candidate;
    else if (best === null) best = candidate;
  }
  return best;
}

/**
 * Subscribe only to the resulting boolean, not every resource sample.
 * kind별로 갈라진다(05 §2): terminal 배지는 pane 상태에서, mission 배지는
 * missionStore 개수 selector에서 나온다 — 어느 쪽이든 원시값만 구독한다.
 */
export function LiveTabItem(props: TabItemProps): JSX.Element {
  if (props.tab.kind === "terminal") return <TerminalTabItem {...props} tab={props.tab} />;
  if (props.tab.kind === "mission") return <MissionTabItem {...props} />;
  return <TabItem {...props} />;
}

function TerminalTabItem(props: Omit<TabItemProps, "tab"> & { tab: TerminalTab }): JSX.Element {
  const root = props.tab.root;
  const leaves = useMemo(() => listLeaves(root), [root]);
  const sessionIds = useWorkbenchStore(useShallow(s => leaves.map(leaf => s.panes[leaf.id]?.sessionId)));
  const activityKeys = useWorkbenchStore(useShallow(s => leaves.map(leaf => {
    const pane = s.panes[leaf.id];
    return pane?.sessionId ? activitySessionKey(pane.hostId, pane.sessionId) : null;
  })));
  // 이 탭에서 출력 중인 세션이 바뀔 때만 활동 표시를 갱신한다.
  const activeSessions = useTerminalActivity(useShallow(s => {
    const active = new Set<string>();
    for (const id of activityKeys) {
      if (id && s.sessions.has(id)) active.add(id);
    }
    return active;
  }));
  const unreadOutput = useTerminalActivity(s => activityKeys.some(id => id !== null && s.unread.has(id)));
  const running = useWorkbenchStore(s => leaves.some(leaf => {
    const pane = s.panes[leaf.id];
    if (!pane?.sessionId || pane.phase === "exited") return false;
    const workload = paneWorkload(s.workloads, pane);
    if (workload && (isFinishedWorkload(workload.state) || workload.state === "QUEUED")) return false;
    if (pane.phase !== "live") return false;
    return activeSessions.has(activitySessionKey(pane.hostId, pane.sessionId));
  }));
  const finished = useWorkbenchStore(s => leaves.some(leaf => {
    const pane = s.panes[leaf.id];
    // 데몬이나 원격 호스트와의 연결이 끊겨 실패로 보이는 터미널은 끝난 것이 아니다(연결이 돌아오면 다시 붙는다).
    return pane?.phase === "exited" || (pane?.phase === "failed" && !pane.recoveringTransport && !pane.reconnecting);
  }));
  // 아직 와 보지 않은 개입 요청이 이 탭의 세션에 붙어 있으면 배지(W1-5). 벨을 열어 목록만 본 것으로는
  // 꺼지지 않는다 — 다른 탭의 요청을 잃지 않게. 이 탭에 오면(알림 항목을 눌러 와도) 꺼진다.
  const intervention = useNotificationStore(s => s.items.some(item => {
    const sessionId = item.sessionId;
    if (item.kind !== "intervention" || !item.awaitingVisit || sessionId === null) return false;
    return leaves.some((leaf) => s2SessionMatch(leaf.id, sessionId));
  }));
  useEffect(() => {
    if (props.active && intervention) useNotificationStore.getState().visitSessions(sessionIds);
  }, [props.active, intervention, sessionIds]);
  const queued = useWorkbenchStore(s => leaves.some(leaf => {
    const pane = s.panes[leaf.id];
    if (!pane?.workloadId) return false;
    return paneWorkload(s.workloads, pane)?.state === "QUEUED";
  }));
  // 자동 개입 표식(정지·양보) — 원시 문자열로 구독해 바뀔 때만 다시 그린다.
  const relief = useWorkbenchStore((s) => reliefForLeaves(s, leaves));
  // 자원 배지(W2): 이 탭의 살아 있는 pane 중 최대 CPU·RAM — 자원 관리가
  // "살아 있는 에이전트"에 상시 보이는 최소 증명이다.
  // usage·활동 요약도 결과가 같으면 다시 그리지 않게 얕게 비교한다.
  const { cpu: usageCpu, ram: usageRam, activity, activityAgent } = useWorkbenchStore(useShallow((s) => {
    const activitySummary = tabAgentActivity(s.panes, leaves, activeSessions);
    return {
      ...maxPaneUsage(s.panes, leaves),
      activity: activitySummary?.activity ?? null,
      activityAgent: activitySummary?.agent ?? null,
    };
  }));
  const usage = usageCpu === null && usageRam === null ? null : { cpuCores: usageCpu, residentBytes: usageRam };
  // 사용량 한도 리셋(막힌 pane 중 최소 — undefined=없음, null=시각 모름).
  // 카운트다운 갱신은 배지 컴포넌트의 공유 티커가 담당한다(탭 전체 재렌더 없음).
  const usageLimitResetsAt = useWorkbenchStore((s) => tabUsageLimitResetsAt(s.panes, root));
  // 이 탭의 mcode 표시(프로그램·모델·effort) — 초점 pane이 우선, 없으면 표시가 있는
  // 첫 pane. 화면 상태줄에서 읽은 값이 정본이고, 좁아서 상태줄에 값이 없으면 데몬이
  // mcode 기록에서 읽은 값으로 대신한다. 문자열로 구독해 값이 바뀔 때만 다시 그린다.
  // 다른 창의 갱신에는 같은 pane 객체가 유지된다. 언어가 바뀌면 번역된 표시도 다시 만든다.
  const { language } = useI18n();
  const statusFor = useMemo(() => {
    const labels = new WeakMap<WorkbenchSnapshot["panes"][string], string | null>();
    return (pane: WorkbenchSnapshot["panes"][string]) => {
      const cached = labels.get(pane);
      if (cached !== undefined) return cached;
      const label = paneStatusLabel(pane);
      labels.set(pane, label);
      return label;
    };
  }, [language]);
  const statusLabel = useWorkbenchStore((s) => {
    const focused = s.focusedLeafId ? s.panes[s.focusedLeafId] : null;
    const focusedInTab = focused && leaves.some((leaf) => leaf.id === focused.leafId) ? focused : null;
    const focusedLabel = focusedInTab ? statusFor(focusedInTab) : null;
    if (focusedLabel) return focusedLabel;
    for (const leaf of leaves) {
      // 초점 pane은 이미 평가했다 — 같은 pane를 두 번 읽지 않는다.
      if (focusedInTab && leaf.id === focusedInTab.leafId) continue;
      const candidate = s.panes[leaf.id];
      const label = candidate ? statusFor(candidate) : null;
      if (label) return label;
    }
    return null;
  });
  return (
    <TabItem
      {...props}
      running={running}
      unreadOutput={unreadOutput}
      finished={finished}
      queued={queued}
      intervention={intervention}
      relief={relief}
      usage={usage}
      agentActivity={activity}
      agentId={activityAgent}
      agentLabel={statusLabel}
      usageLimitResetsAt={usageLimitResetsAt === undefined ? undefined : now => tabUsageLimitResetsAt(useWorkbenchStore.getState().panes, root, now)}
    />
  );
}

/**
 * mission 탭: 제목은 missionStore가 정본(저장된 탭 제목은 폴백), 배지는 상태 우선 한 개
 * (missionStatus.missionTabBadge). snapshot을 뽑지 않은 백그라운드 탭은 `mission.list`
 * 요약으로 채워진다. selector가 원시 문자열을 반환하므로 탭은 배지가 바뀔 때만 다시
 * 그려진다 — missionStore의 다른 갱신이 터미널 렌더를 반복시키지 않는다(U15).
 *
 * 스크린리더: 배지 자체는 낭독 영역이 아니다(탭마다 role="status"면 갱신마다 읽힌다).
 * 결정 필요로 "바뀔 때만" 앱의 polite 알림 영역(토스트, role="status")으로 한 번 알린다.
 */
function MissionTabItem(props: TabItemProps): JSX.Element {
  const tab = props.tab;
  if (tab.kind !== "mission") throw new Error("mission tab required");
  const { t } = useI18n();
  const badgeCode = useMissionStore((s) => encodeMissionTabBadge(selectMissionTabBadge(s, tab.missionId)));
  const known = useMissionStore((s) => s.missions[tab.missionId] !== undefined);
  const missionTitle = useMissionStore((s) => selectMissionTitle(s, tab.missionId));
  // 정본은 missionStore 제목 → 저장된 탭 제목 → 기본 문구 순서의 폴백이다.
  const title = missionTitle || tab.title || t("missions.tabTitle");
  const badge = decodeMissionTabBadge(badgeCode);
  const previousKind = useRef<string | null>(null);
  const active = props.active;
  useEffect(() => {
    // 작업 요약이 오기 전(모름)은 기준이 아니다 — 앱을 켜고 처음 채워지는 배지는 알리지 않는다.
    if (!known) return;
    const kind = badge?.kind ?? "none";
    const before = previousKind.current;
    previousKind.current = kind;
    if (before === null || before === "decision" || kind !== "decision") return;
    // 보고 있는 탭은 화면의 결정 배너가 스스로 낭독한다.
    if (active) return;
    flashToast(t("missions.tabBadge.announce", { title }));
    // 배지 종류가 바뀔 때만 판단한다(제목·언어 변경으로 다시 알리지 않는다).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [badgeCode, known]);
  return (
    <TabItem
      {...props}
      titleText={title}
      missionBadge={badge}
    />
  );
}

/** 탭 배지 문구(상태 우선 한 개). */
export function missionTabBadgeText(
  t: (key: string, params?: Record<string, string | number>) => string,
  badge: MissionTabBadge,
): string {
  switch (badge.kind) {
    case "decision":
      return t("missions.tabBadge.decision", { count: badge.count });
    case "acceptance":
      return t("missions.tabBadge.acceptance");
    case "failed":
      return t("missions.tabBadge.failed");
    case "running":
      return badge.count === null ? t("missions.tabBadge.running") : t("missions.tabBadge.runningCount", { count: badge.count });
    case "done":
      return t("missions.tabBadge.done");
  }
}

function s2SessionMatch(leafId: string, sessionId: string): boolean {
  const pane = useWorkbenchStore.getState().panes[leafId];
  return pane?.sessionId === sessionId;
}

export function TabItem({
  tab,
  index,
  tabCount,
  active,
  running = false,
  unreadOutput = false,
  finished = false,
  queued = false,
  intervention = false,
  relief = null,
  usage = null,
  agentActivity = null,
  agentId = null,
  agentLabel = null,
  usageLimitResetsAt = undefined,
  missionBadge = null,
  titleText = null,
  displayTitle,
  renaming,
  onSelect,
  onClose,
  onCloseAll,
  onRenameStart,
  onRenameCommit,
  onRenameCancel,
  onMoveLeft = () => undefined,
  onMoveRight = () => undefined,
  onMergeInto = () => undefined,
  onRegroup = () => undefined,
  onLayoutDragStart,
  terminalTabCount = tabCount,
}: TabItemProps): JSX.Element {
  const { t } = useI18n();
  // 단독으로 시험할 때는 없다 — 메뉴를 닫은 뒤 터미널로 초점을 돌려줄 때만 쓴다.
  const controller = useContext(ControllerContext);
  // mission 탭은 missionStore 제목(호출자가 titleText로 전달)을, terminal
  // 탭은 저장된 이름을 쓴다. 이름 편집은 terminal 전용(05 §2).
  const canRename = tab.kind === "terminal";
  const closeButton = useRef<HTMLButtonElement>(null);
  const editTitle =
    titleText ?? terminalDisplayTitle(tab.title ?? t("app.tabTitle", { index: index + 1 }));
  const title = displayTitle ?? editTitle;
  // 포인터가 머무는 동안 표시명이 바뀌어도 잘린 이름에만 최신 툴팁을 붙인다.
  const syncTitleTooltip = useCallback((name: HTMLSpanElement | null) => {
    if (!name) return;
    if (name.matches(":hover") && name.scrollWidth > name.clientWidth) name.title = title;
    else name.removeAttribute("title");
  }, [title]);
  // 에이전트가 있는 탭은 타이틀 앞 활동 마커가 출력 활동 점을 대신한다 — 둘 다
  // 보이면 무엇이 "작업 중"인지 헷갈리고, 입력 상자 다시 그리기만으로 점이
  // 깜빡인다. 마커 문구는 pane 헤더와 같은 키를 쓴다.
  const activityLabel = agentId && agentActivity ? agentActivityLabel(agentActivity, agentId) : null;
  const showRunningDot = running && agentActivity === null;
  const tabTooltip = !active && unreadOutput
    ? t("app.tabUnreadOutput")
    : activityLabel ?? (showRunningDot ? t("app.tabRunning") : undefined);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; keyboardOpener?: HTMLElement } | null>(null);
  const openFromTab = (open: () => void) => {
    // 모달이 호출 위치를 기록하기 전에 곧 사라질 메뉴 항목에서 원래 탭으로 돌아간다.
    contextMenu?.keyboardOpener?.focus({ preventScroll: true });
    open();
  };
  /**
   * 탭 메뉴(04-ui §2-5): 이름 → 자리 옮기기 → 합치기 → 닫기 순서다. 지금
   * 할 수 없는 자리(맨 왼쪽에서 더 왼쪽으로, 탭이 하나뿐인데 합치기)는
   * 숨기지 않고 흐리게 남긴다 — 항목 자리가 상황마다 바뀌면 손이 기억한
   * 위치를 못 믿게 된다. 이름 편집은 terminal 전용이라(05 §2) mission 계열
   * 탭에는 그 항목이 없고, pane 트리가 없는 탭은 다른 탭에 합칠 것도 없다.
   */
  const menuItems: ActionMenuItem[] = [
    ...(canRename ? [{ label: t("app.tabMenu.rename"), onSelect: onRenameStart }] : []),
    { label: t("app.tabMenu.moveLeft"), onSelect: onMoveLeft, disabled: index <= 0 },
    { label: t("app.tabMenu.moveRight"), onSelect: onMoveRight, disabled: index >= tabCount - 1 },
    {
      label: t("app.tabMenu.mergeInto"),
      disabled: tab.kind !== "terminal" || terminalTabCount <= 1,
      onSelect: () => openFromTab(onMergeInto),
    },
    { label: t("app.tabMenu.regroup"), onSelect: () => openFromTab(onRegroup), disabled: terminalTabCount <= 1 },
    { label: t("app.tabMenu.close"), onSelect: onClose },
    { label: t("app.tabMenu.closeAll"), onSelect: onCloseAll, danger: true },
  ];

  function openTabMenu(x: number, y: number, keyboardOpener?: HTMLElement) {
    onSelect();
    const position = actionMenuPosition(x, y, menuItems.length, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    setContextMenu({ ...position, keyboardOpener });
  }

  return (
    <>
      <div
        className={`tab${active ? " active" : ""}${running ? " running" : ""}${renaming ? " renaming" : ""}`}
        role="tab"
        id={tabDomId("tab", tab.id)}
        data-tab-id={tab.id}
        // 패널에서 탭을 참조할 때는 aria-labelledby를 연쇄로 따라가지 않아 제목을 직접 제공한다.
        aria-label={title}
        aria-labelledby={renaming ? undefined : tabDomId("tablabel", tab.id)}
        aria-controls={tabDomId("tabpanel", tab.id)}
        aria-selected={active}
        aria-haspopup={renaming ? undefined : "menu"}
        title={tabTooltip}
        // 로빙 tabIndex: 탭 막대의 Tab 정지점은 활성 탭 하나다(좌우 화살표·Home/End는 Workbench의 tablist가 옮긴다).
        tabIndex={renaming || !active ? -1 : 0}
        // 화살표로 탐색한 탭에서만 Tab으로 닫기에 진입한다. 다른 탭의 닫기 단추는 건너뛴다.
        onFocus={() => {
          if (closeButton.current) closeButton.current.tabIndex = 0;
        }}
        onBlur={event => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          if (closeButton.current) closeButton.current.tabIndex = -1;
        }}
        onClick={renaming ? undefined : onSelect}
        // 누른 채 움직이면 끌기(순서 바꾸기·합치기) — 임계값 전에 떼면 위의 클릭 그대로다.
        onPointerDown={renaming ? undefined : onLayoutDragStart}
        onDoubleClick={renaming || !canRename ? undefined : onRenameStart}
        // 가운데 버튼 = ×(브라우저·VS Code·iTerm2와 같다). 누를 때 막아야 Windows 자동 스크롤·Linux 붙여넣기가 시작되지 않는다.
        onMouseDown={renaming ? undefined : (event) => { if (event.button === 1) event.preventDefault(); }}
        onAuxClick={renaming ? undefined : (event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          onClose();
        }}
        onContextMenu={renaming ? undefined : (event) => {
          event.preventDefault();
          openTabMenu(event.clientX, event.clientY);
        }}
        onKeyDown={
          renaming
            ? undefined
            : (e) => {
              // 비활성 탭은 tabIndex가 -1이라 닫기에서 역방향으로 이동하면 건너뛴다. macOS WebKit에서 단추까지 도는 Option+Tab도 같다.
              if (!active && e.target === closeButton.current && e.key === "Tab" && e.shiftKey &&
                  !e.defaultPrevented && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                e.currentTarget.focus();
                return;
              }
              if (e.target !== e.currentTarget) return;
              if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing &&
                  (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
                e.preventDefault();
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                openTabMenu(rect.left, rect.bottom, e.currentTarget);
              } else if (e.key === "Enter" || e.key === " ") {
                // 창 최대화 등 앱 단축키로 탐색 중인 탭까지 선택하지 않는다.
                if (e.metaKey || e.ctrlKey || e.altKey) return;
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                e.preventDefault();
                if (!e.repeat) onSelect();
              } else if (e.key === "F2" && canRename && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                e.preventDefault();
                onRenameStart();
              }
            }
        }
      >
        {renaming ? (
          <TabTitleEditor
            value={editTitle}
            label={t("app.renameTab")}
            onCommit={onRenameCommit}
            onCancel={onRenameCancel}
          />
        ) : (
          // 탭 이름에는 제목과 상태만 포함하고 닫기 단추는 별도로 읽는다.
          <span id={tabDomId("tablabel", tab.id)} style={{ display: "contents" }}>
            {/* 마커 자리를 고정한다(작업 중 ↔ idle로 점이 나타났다 사라져도 탭이 좌우로 떨리지 않게). */}
            {running || agentId ? (
              <span className="tab-marker-slot">
                {activityLabel && agentActivity ? (
                  <span className={`tab-agent-marker ${agentActivity}`} role="img" aria-label={activityLabel} />
                ) : showRunningDot ? (
                  <span className="tab-running-dot" role="img" aria-label={t("app.tabRunning")} />
                ) : null}
              </span>
            ) : null}
            <span
              className={`tab-title${agentId ? ` agent-${agentId}` : ""}`}
              ref={syncTitleTooltip}
              onMouseEnter={(event) => syncTitleTooltip(event.currentTarget)}
            >
              {agentId ? <AgentIcon agent={agentId} /> : null}
              {title}
            </span>
            {agentLabel ? (
              <span className="tab-status-label" title={agentLabel}>{agentLabel}</span>
            ) : null}
            {!active && unreadOutput ? (
              <span
                className="tab-unread-output"
                role="img"
                aria-label={t("app.tabUnreadOutput")}
                title={t("app.tabUnreadOutput")}
              />
            ) : null}
            {/* mission 탭 배지: 상태 우선 한 개. 낭독 영역이 아니다(결정 필요 전환만 MissionTabItem이 알린다). */}
            {missionBadge ? (
              <span
                className={`tab-badge tab-badge-mission tab-badge-mission-${missionBadge.kind}`}
                data-badge={missionBadge.kind}
                // 좁은 배지에서 잘린 문구(영문 "Awaiting confirmation" 등)를 툴팁으로 끝까지 읽는다.
                title={missionTabBadgeText(t, missionBadge)}
              >
                {missionTabBadgeText(t, missionBadge)}
              </span>
            ) : null}
            {usage ? (
              <span
                className="tab-usage"
                title={t("app.tabUsage")}
              >
                {formatCores(usage.cpuCores)} · {formatGiB(usage.residentBytes)}
              </span>
            ) : null}
            {/* 조용한 배지(W1-3): 사용자가 보고 있는(active) 탭에서는 내비둔다. */}
            {!active && intervention ? (
              <span className="tab-badge tab-badge-intervention" role="status">{t("app.tabIntervention")}</span>
            ) : null}
            {/* 사용량 한도 카운트다운 — 보고 있는 탭에도 둔다(pane 헤더와 같은 정보). */}
            {usageLimitResetsAt !== undefined ? (
              <UsageLimitBadge resetsAtMs={usageLimitResetsAt} variant="tab" />
            ) : null}
            {!active && queued ? (
              <span className="tab-badge tab-badge-queued" role="status">{t("app.tabQueued")}</span>
            ) : null}
            {/* 데몬이 그 CLI를 확인하기 전(launch_stamp)의 "확인 중" — 보고 있는 탭은 창 머리글이 알린다. */}
            {!active && tab.kind === "terminal" ? <TabLaunchStamp root={tab.root} /> : null}
            {!active && relief ? (
              <span
                className={`tab-badge tab-badge-relief tab-badge-relief-${relief}`}
                role="status"
                title={t(relief === "suspended" ? "app.tabRelief.suspendedTitle" : "app.tabRelief.yieldedTitle")}
              >
                {t(relief === "suspended" ? "app.tabRelief.suspended" : "app.tabRelief.yielded")}
              </span>
            ) : null}
            {!active && finished ? (
              <span className="tab-badge tab-badge-finished" role="status">{t("app.tabFinished")}</span>
            ) : null}
          </span>
        )}
        {!renaming && (
          <button
            type="button"
            className="tab-close"
            ref={closeButton}
            tabIndex={-1}
            aria-label={t("app.closeTab", { title })}
            onClick={(e) => {
              e.stopPropagation();
              // 빈 터미널과 미션 계열 탭은 비활성 상태에서 확인창이나 탭 전환 없이 닫힌다.
              if (e.detail === 0 && !active && (tab.kind !== "terminal" || !tab.root) && document.activeElement === e.currentTarget) {
                e.currentTarget.closest('[role="tablist"]')?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
              }
              onClose(e.detail === 0 && document.activeElement === e.currentTarget);
            }}
          >
            ×
          </button>
        )}
      </div>
      {contextMenu ? (
        <ActionMenu
          x={contextMenu.x}
          y={contextMenu.y}
          label={t("app.tabMenu")}
          items={menuItems}
          onClose={reason => {
            setContextMenu(null);
            if (reason === "escape" && contextMenu.keyboardOpener?.isConnected) {
              contextMenu.keyboardOpener.focus({ preventScroll: true });
              return;
            }
            // 메뉴가 초점을 가져갔으니 닫을 때 터미널에 돌려준다 — 초점이 사라진 항목 자리(body)에
            // 남으면 다음 키 입력이 셸에 닿지 않는다. 항목이 이름 편집·대화상자를 열었으면
            // 그쪽 입력 칸이 이미 초점을 갖고 있어 건드리지 않는다.
            if (controller) refocusActiveTerminal(controller);
          }}
        />
      ) : null}
    </>
  );
}

interface TabTitleEditorProps {
  value: string;
  label: string;
  onCommit: (next: string) => void;
  onCancel: () => void;
}

function TabTitleEditor({ value, label, onCommit, onCancel }: TabTitleEditorProps): JSX.Element {
  const { t } = useI18n();
  const initialName = useRef(value);
  const [draft, setDraft] = useState(value);
  const [invalid, setInvalid] = useState(false);
  const commit = () => {
    // 축약된 표시명을 그대로 닫으면 원본 자동 제목을 덮어쓰지 않는다.
    if (!draft.trim() || draft.trim() === initialName.current.trim()) onCancel();
    else onCommit(draft);
  };
  const compositionKeys = useCompositionKeys();
  const inputRef = useRef<HTMLInputElement>(null);
  // 편집을 시작하면 기존 이름을 통째로 선택해 바로 덮어쓸 수 있게 한다.
  useEffect(() => inputRef.current?.select(), []);
  return (
    <input
      {...compositionKeys}
      ref={inputRef}
      className="tab-title-input"
      autoFocus
      value={draft}
      aria-label={label}
      aria-invalid={invalid || undefined}
      size={Math.max(draft.length, 8)}
      onChange={(e) => {
        setDraft(e.target.value);
        if (invalid && e.target.value.trim()) {
          e.target.setCustomValidity("");
          setInvalid(false);
        }
      }}
      onClick={(e) => e.stopPropagation()}
      onBlur={commit}
      onKeyDown={(e) => {
        // 탭 활성화 핸들러와 window 단축키 양쪽으로 새지 않게 막는다.
        e.stopPropagation();
        // 한글 조합을 확정하는 Enter는 이름 확정이 아니다(04 §3 IME 규칙). WebKit은 후보를 고르는
        // Enter를 compositionend 뒤에 keyCode 229로 보내므로 그것도 조합으로 본다.
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          if (!draft.trim()) {
            setInvalid(true);
            e.currentTarget.setCustomValidity(t("app.tabNameRequired"));
            e.currentTarget.reportValidity();
            return;
          }
          commit();
        } else if (e.key === "Escape") onCancel();
      }}
    />
  );
}
