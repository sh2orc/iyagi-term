/**
 * 알림센터 벨 + 패널(W1-5 최소 버전).
 *
 * - 벨은 읽지 않은 개수만 보여 준다(조용한 신호). 패널을 열면 전부
 *   읽음 처리되고, 항목 클릭은 연결된 pane으로 이동한다(AI 작업 알림은 그 작업 탭을 연다).
 * - 자원 가드의 자동 일시정지 알림은 그 자리에서 "재개"·"보호"를 고른다 — 작업이 아직
 *   정지돼 있을 때만 버튼을 보인다.
 * - CLI hooks 등록은 앱이 사용자 설정을 직접 고치지 않는다(§2.1 스펙).
 *   패널 하단에 붙여넣기용 등록 조각을 제공한다.
 */

import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { workloadHostId } from "../../store/workloadMemory";
import { normalizeHostId } from "../bridge/hostKeys";
import { ControllerContext } from "../../app/controllerContext";
import { cyclePanelTab } from "../../app/dialogFocus";
import { useSurfaceFocus } from "../../app/focusTerminal";
import { interventionKindKey, selectUnreadCount, useNotificationStore, type NotificationItem } from "./notificationStore";
import { listLeaves } from "../terminal/splitTree";
import { openMissionTabAndSync } from "../missions/store";
import { useMissionUiStore } from "../missions/uiStore";
import { copyText } from "../missions/ResultImport";
import { missionNotificationKindKey } from "./missionNotifications";
import { currentPlatform } from "../terminal/shortcuts";
import { useController } from "../../app/controllerContext";
import { automationDraftNeedsReview, endTimeText } from "../automation/automationSpec";
import { isAutomationDraftStale } from "../automation/draftFreshness";
import { sessionOutputRevision } from "../terminal/activity";
import { useAutomationStore } from "../automation/automationStore";
import { subscribeNow } from "../terminal/lastOutput";
import { liveTerminals, terminalLabels } from "../automation/automationForm";
import { RpcClientError } from "../daemon/client";

export function NotificationBell(): JSX.Element | null {
  const { t } = useI18n();
  // 열림 상태는 스토어에 있다 — 메뉴 막대의 "알림"(04-ui §3-2)도 같은 패널을 연다.
  const open = useNotificationStore((s) => s.panelOpen);
  const setPanelOpen = useNotificationStore((s) => s.setPanelOpen);
  const items = useNotificationStore((s) => s.items);
  const controller = useController();
  const panelId = useId();
  const bellRef = useRef<HTMLButtonElement>(null);
  const unread = selectUnreadCount(items);
  // 상단의 다른 아이콘 단추처럼 툴팁을 띄우고, aria-label이 가리던 배지 숫자를 이름에 담는다(AutomationBadge의 "이름 · 덧말").
  const label = unread > 0 ? `${t("notifications.bell")} · ${unread}` : t("notifications.bell");
  // 패널이 닫히면(항목을 고르거나 벨을 다시 눌러) 눌렀던 단추가 사라져 초점이 body로 떨어진다 —
  // 표시줄의 패널과 같은 규칙으로 돌려준다(focusTerminal.ts). 패널이 다른 화면으로 가며
  // 닫히거나(자동 입력·AI 작업) 다른 컨트롤이 초점을 갖고 있으면 그대로 둔다.
  useSurfaceFocus(open, controller, bellRef);
  // 바깥(터미널 포함)을 누르면 닫는다 — 구독 사용량 패널과 같은 규칙. 예전에는 벨을 다시 누르거나 항목을
  // 골라야만 닫혀 터미널을 가린 채 남았다. capture: xterm이 mousedown을 삼켜도 먼저 닫는다.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setPanelOpen(false);
    };
    // 패널 안을 누르면 초점이 body로 빠지기도 한다(WebKit은 누른 단추에 초점을 주지 않고, 글자를 누르면 어느 엔진이든
    // 초점이 풀린다) — 그러면 위의 Esc 처리에 닿지 않아 패널이 닫히지 않았다. 아무도 키를 갖지 않을 때의 Esc만 닫는다
    // (터미널의 Esc는 셸의 것, 대화상자가 떠 있으면 그쪽 것).
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.target !== document.body) return;
      if (useWorkbenchStore.getState().modal !== null) return;
      setPanelOpen(false);
    };
    window.addEventListener("mousedown", onPointer, true);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onPointer, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, setPanelOpen]);
  // 여는 순간 다 읽음 처리되므로(setPanelOpen — 배지·Dock 수) 패널이 "새 알림" 표시를 한 번도 보여 주지 못했다 — 열리는
  // 그 변화에서 아직 안 읽었던 항목을 기억해 패널이 열려 있는 동안 표시한다. 스토어 구독이라 메뉴로 열어도 같다.
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => useNotificationStore.subscribe((state, prev) => {
    if (!state.items.length && prev.items.length) setFresh(new Set());
    else if (state.panelOpen && !prev.panelOpen) setFresh(new Set(state.items.filter((item) => !item.acknowledged).map((item) => item.id)));
  }), []);
  if (items.length === 0 && !open) return null;

  return (
    <div
      ref={rootRef}
      className="notif"
      // Esc는 벨·패널에 초점이 있을 때만 닫는다 — 터미널의 Esc는 셸(에이전트 중단 등)의 것이다.
      onKeyDown={(event) => {
        if (!open || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Tab") return cyclePanelTab(event);
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setPanelOpen(false);
          return;
        }
        // 항목 사이는 화살표·Home/End로 — 항목마다 단추가 여럿이라 Tab만으로는 멀다. 벨에서 ↓는 첫 항목, ↑는 끝 항목.
        // 수정 키가 붙은 화살표는 창 분할 초점 이동의 것이라 두고 간다.
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        // 항목 단위로 센다 — 재개·초안 단추도 항목 안에 있어 단추 단위면 같은 항목 안에 머문다.
        const rows = [...(rootRef.current?.querySelectorAll<HTMLElement>(".notif-item") ?? [])];
        if (rows.length === 0) return;
        const row = (event.target as Element).closest<HTMLElement>(".notif-item");
        const index = row ? rows.indexOf(row) : -1;
        const last = rows.length - 1;
        const next = event.key === "Home" ? 0
          : event.key === "End" ? last
          : event.key === "ArrowDown" ? (index < 0 ? 0 : Math.min(last, index + 1))
          : index < 0 ? last : Math.max(0, index - 1);
        event.preventDefault();
        rows[next].querySelector<HTMLButtonElement>(":scope > button")?.focus();
      }}
    >
      <button
        ref={bellRef}
        type="button"
        className="notif-bell icon-button"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        // 열면 전부 읽음 처리하고 데스크톱 알림 권한을 묻는다(setPanelOpen) — 벨 클릭은 명시적 상호작용이다.
        onClick={() => setPanelOpen(!open)}
        // 마우스로 눌러도 초점을 가져가지 않는다(pane 배지와 같은 규칙) — 패널을 열고 닫은 뒤에도
        // 터미널이 입력을 그대로 받는다. 키보드로 여는 길(Tab·Enter)은 그대로다.
        onMouseDown={(event) => event.preventDefault()}
      >
        {/* 벨 아이콘 — 이름은 aria-label이 유지한다(Workbench 상단 바 아이콘 규격과 같다). */}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>
        {/* 배지는 99+까지 — 저장소가 100개에서 잘라 100은 "그 이상"이다. 정확한 수는 이름·툴팁(label)에 있어 배지는 읽지 않는다. */}
        {unread > 0 ? <span className="notif-count" aria-hidden="true">{unread > 99 ? "99+" : unread}</span> : null}
      </button>
      {open ? <NotificationPanel id={panelId} fresh={fresh} onClose={() => setPanelOpen(false)} /> : null}
    </div>
  );
}

/** 데몬이 `reason_code`로 알린 재생성 거절 — 자동 입력 화면(ruleRequestErrorText)처럼 영어 원문 대신 풀어 쓴다. */
const REGENERATE_REJECTIONS = new Set(["automation_draft_changed", "automation_draft_current", "automation_rule_missing", "automation_rule_not_running",
  "automation_paused", "automation_not_ai_writer"]);

function regenerateErrorText(error: unknown, t: ReturnType<typeof useI18n>["t"]): string {
  const reason = error instanceof RpcClientError ? error.details?.reason_code : undefined;
  if (reason && REGENERATE_REJECTIONS.has(reason)) return t(`automation.error.rejected.${reason}`);
  return t("automation.error.request", { message: error instanceof Error ? error.message : String(error) });
}

// 오늘이면 지금처럼 시각만, 아니면 날짜를 붙인다(올해면 "12월 7일 오후 11:59", 다른 해면 연도까지) — 오래 켜 둔 앱에서
// 어제 알림이 한 시간 전 알림과 똑같은 "오전 12:59:00"으로 보였다. missions/errors.ts의 한도 시각과 같은 규칙.
function noticeTime(at: string, language: string, today: string): string {
  const date = new Date(at);
  return date.toDateString() === today
    ? date.toLocaleTimeString(language)
    : endTimeText(date.getTime(), Date.now(), language);
}

// 펼친 상세 내용을 패널 스크롤 안으로 — 아래쪽 항목은 글이 10%쯤만 보였다(복사 실패로 골라 둔 초안도). 모듈 함수라 ref가
// 안정적이어서 펼칠 때 한 번만 부르고, 다시 그릴 때 사람이 옮긴 스크롤을 되돌리지 않는다. jsdom에는 scrollIntoView가 없다.
function revealDetail(el: HTMLElement | null): void {
  // 본문이 패널보다 길어도 초점이 있는 상세 버튼을 함께 보이게 한다.
  el?.closest(".notif-detail")?.scrollIntoView?.({ block: "nearest" });
}

function NotificationPanel(props: { id: string; fresh: ReadonlySet<string>; onClose: () => void }): JSX.Element {
  const { t, language } = useI18n();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [reviewedDraft, setReviewedDraft] = useState<{ id: string; text: string | undefined; stale: boolean; revision: number } | null>(null);
  // 메뉴로 지운 직후 같은 ID가 다시 들어와도 이전 알림의 검토를 이어받지 않는다.
  useEffect(() => useNotificationStore.subscribe((state, prev) => {
    if (state.items.length || !prev.items.length) return;
    setExpandedId(null);
    setReviewedDraft(null);
  }), []);
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const items = useNotificationStore((s) => s.items);
  const today = new Date().toDateString();
  const times = useMemo(() => items.map(item => noticeTime(item.at, language, today)), [items, language, today]);
  // 초점이 있던 항목의 단추가 사라지면(재생성 성공으로 단추가 빠짐, 같은 규칙·터미널의 새 초안이 알림을 새 id로 대신함)
  // 초점이 body로 떨어져 Esc·화살표가 패널에 닿지 않았다 — 같은 항목, 없으면 그 새 초안, 그것도 없으면 같은 자리의
  // 항목으로 옮긴다(동작 단추에 있었으면 마지막 동작 단추 = 복사). 사람이 초점을 옮긴 것(단추가 남아 있음)은 두고 간다.
  const listRef = useRef<HTMLUListElement>(null);
  const focusedRow = useRef<{ el: Element; item: NotificationItem; index: number } | null>(null);
  useEffect(() => {
    const last = focusedRow.current;
    const active = document.activeElement;
    if (!last || last.el.isConnected || (active && active !== document.body && active.isConnected)) return;
    focusedRow.current = null;
    let index = items.findIndex((item) => item.id === last.item.id);
    if (index < 0 && last.item.draftText) {
      index = items.findIndex((item) => item.draftText
        && item.automationRuleId === last.item.automationRuleId && item.sessionId === last.item.sessionId);
    }
    if (index < 0) index = Math.min(last.index, items.length - 1);
    const row = listRef.current?.children[index];
    const actions = row?.querySelectorAll<HTMLElement>(".notif-action") ?? [];
    const onAction = last.el.classList.contains("notif-action") && actions.length > 0;
    (onAction ? actions[actions.length - 1] : row?.querySelector<HTMLElement>(":scope > button"))?.focus();
  });
  const rules = useAutomationStore((s) => s.rules);
  // 터미널 이름이 필요한 알림이 있을 때만 창 변경을 구독한다.
  const hasDraft = items.some(item => item.draftText !== undefined && item.sessionId !== null);
  const tabs = useWorkbenchStore((s) => hasDraft ? s.tabs : null);
  const panes = useWorkbenchStore((s) => hasDraft ? s.panes : null);
  const targetLabels = useMemo(() => tabs && panes ? terminalLabels(liveTerminals(tabs, panes)) : null, [tabs, panes]);
  // 마지막 출력 시각은 고빈도 구독 없이 읽고, 패널이 열린 동안 공유 틱으로 신선도를 다시 계산한다.
  // 초안이 없으면 날짜가 바뀔 때만 시각 표시를 갱신한다.
  const [, refresh] = useState(0);
  useEffect(() => subscribeNow(() => {
    if (hasDraft || new Date().toDateString() !== today) refresh(tick => tick + 1);
  }), [hasDraft, today]);
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const focusPane = useWorkbenchStore((s) => s.focusPane);
  const controller = useController();

  // AI 작업 알림은 그 작업 탭을 연다(이미 열려 있으면 이동, 상한이면 store가 안내한다).
  const openItem = (item: NotificationItem): void => {
    if (item.kind === "mission" && item.missionId) {
      if (openMissionTabAndSync(item.missionId, item.title) === null) return;
      useNotificationStore.getState().acknowledge(item.id);
      // 전달 실패 배지는 대화(Lead)의 그 답변 카드에 있다 — 대화로 가서 카드를 가운데로(없으면 대화만).
      if (item.missionEvent === "deliveryFailed") {
        useMissionUiStore.getState().patchUi(item.missionId, { rightPane: "lead", focusMessageId: item.messageId ?? null });
      }
      props.onClose();
      return;
    }
    // 자동 입력 알림 가운데 갈 터미널이 없는 것(규칙이 끝난·대상 터미널이 닫힌 알림)은
    // 규칙과 기록이 있는 자동 입력 화면으로 간다 — 눌러도 아무 일이 없는 항목이 되지 않게.
    if (item.kind === "automation" && !sessionPane(item.sessionId)) {
      useNotificationStore.getState().acknowledge(item.id);
      useWorkbenchStore.getState().openAutomation();
      props.onClose();
      return;
    }
    focusSession(item);
  };

  const sessionPane = (sessionId: string | null, hostId?: string) =>
    sessionId === null
      ? undefined
      : Object.values(useWorkbenchStore.getState().panes).find(
        (p) => p.sessionId === sessionId && (hostId === undefined || normalizeHostId(p.hostId) === hostId) && p.phase !== "exited" && p.phase !== "failed",
      );

  const focusSession = (item: NotificationItem): void => {
    const state = useWorkbenchStore.getState();
    const pane = sessionPane(item.sessionId, item.kind === "resource" || item.kind === "workload-finished" ? normalizeHostId(item.hostId) : undefined);
    if (!pane) {
      // 세션이 없는 알림은 애초에 갈 터미널이 없다 — 상세 내용은 자리에서 읽는다.
      if (item.sessionId === null) return;
      // 그 터미널은 닫혀 있다 — 예전에는 아무 일도 없이 패널만 열린 채 남았다. 읽음으로 하고 사실을 알린다.
      useNotificationStore.getState().acknowledge(item.id);
      controller.toast(t("notifications.paneClosed"));
      return;
    }
    const tab = state.tabs.find((t) => t.kind === "terminal" && t.root && listLeaves(t.root).some((leaf) => leaf.id === pane.leafId));
    if (tab) {
      if (state.page !== "terminal") state.setPage("terminal");
      setActiveTab(tab.id);
    }
    focusPane(pane.leafId);
    useNotificationStore.getState().acknowledge(item.id);
    props.onClose();
  };

  // 초안은 사람이 보낸다 — 글만 복사해 그 터미널로 데려가면 붙여넣고 보내기만 남는다.
  const draftContext = (item: NotificationItem) => {
    const rule = rules.find((candidate) => candidate.rule_id === item.automationRuleId);
    const target = rule?.targets.find((candidate) => candidate.session_id === item.sessionId);
    return { rule, target };
  };
  const draftStale = (item: NotificationItem): boolean =>
    item.draftText !== undefined && item.sessionId !== null
      && isAutomationDraftStale(item.sessionId, Date.parse(item.at), draftContext(item).target, item.hostId);
  const canRegenerate = (item: NotificationItem): boolean => {
    const { rule, target } = draftContext(item);
    // 데몬이 받아 주는 조건(draft_stale)만 본다 — 이 창의 출력(창 크기를 바꾼 뒤의 다시 그리기 등 데몬이 세지 않는 것)만으로
    // 띄우면 누를 때마다 "the selected draft is still current"로 거절되는 단추가 남았다. 오래됨 안내·검토는 draftStale 그대로.
    return target?.draft_stale === true && rule?.status === "active" && rule.spec.writer != null
      && target?.phase === "paused" && target.reason_code === "cli-draft" && target.in_flight !== true;
  };
  const draftCopyKey = (item: NotificationItem): string => {
    const stale = draftStale(item);
    const reviewed = reviewedDraft?.id === item.id && reviewedDraft.text === item.draftText && reviewedDraft.stale === stale
      && reviewedDraft.revision === (item.sessionId === null ? 0 : sessionOutputRevision(item.sessionId, item.hostId));
    if (stale) return reviewed ? "automation.draft.copyStale" : "automation.draft.reviewStale";
    if (automationDraftNeedsReview(item.draftText)) {
      return reviewed ? "notifications.action.copyReviewedDraft" : "notifications.action.reviewDraft";
    }
    return "notifications.action.copyDraft";
  };
  const draftActionLabel = (action: string, item: NotificationItem): string => {
    const terminal = item.sessionId === null ? null : targetLabels?.get(item.sessionId) ?? item.sessionId;
    return t("automation.draft.actionFor", {
      action,
      target: terminal === null ? item.title : `${item.title} · ${terminal}`,
    });
  };
  const regenerateDraft = async (item: NotificationItem): Promise<void> => {
    if (!item.automationRuleId || !item.sessionId || regeneratingId !== null) return;
    setRegeneratingId(item.id);
    try {
      await controller.regenerateAutomationDraft(item.automationRuleId, item.sessionId);
      controller.toast(t("automation.draft.regenerateRequested"));
    } catch (error) {
      controller.toast(regenerateErrorText(error, t));
    } finally {
      setRegeneratingId(null);
    }
  };

  const copyDraft = async (item: NotificationItem, row: Element | null): Promise<void> => {
    const stale = draftStale(item);
    const revision = item.sessionId === null ? 0 : sessionOutputRevision(item.sessionId, item.hostId);
    const reviewed = reviewedDraft?.id === item.id && reviewedDraft.text === item.draftText && reviewedDraft.stale === stale
      && reviewedDraft.revision === revision;
    if ((stale || automationDraftNeedsReview(item.draftText)) && !reviewed) {
      setReviewedDraft({ id: item.id, text: item.draftText, stale, revision });
      setExpandedId(item.id);
      return;
    }
    if (!(await copyText(item.draftText ?? ""))) {
      // 패널은 열어 두고 그 항목의 상세 내용을 펼친다 — 알림이 "펼쳐 글을 직접 고르세요"라고 하는데 접힌 채였다.
      flushSync(() => setExpandedId(item.id));
      // 펼쳐도 글은 "이유: 글 ⏎ (끝에 Enter)" 사이에 끼어 끌어서 골라야 했다 — 글만 골라 두면 ⌘C로 끝난다.
      // 상세는 글로 끝나거나 Enter 안내가 붙으므로 마지막으로 나온 자리다. 그사이 항목이 바뀌었으면(row 분리) 고르지 않는다.
      const text = row?.isConnected ? row.querySelector(".notif-detail p")?.firstChild : null;
      const start = text?.textContent?.lastIndexOf(item.draftText ?? "") ?? -1;
      if (text && item.draftText && start >= 0) {
        document.getSelection()?.setBaseAndExtent(text, start, text, start + item.draftText.length);
        // 패널은 터미널 밖이라 웹뷰 기본 복사 키가 듣는다 — 터미널 복사 바인딩(Ctrl+Shift+C·사용자 지정)이 아니다.
        controller.toast(t("notifications.draft.copyFailed", { key: currentPlatform() === "darwin" ? "⌘C" : "Ctrl+C" }));
      } else {
        // 기다리는 사이 새 초안이 왔거나 그 터미널에서 보내 항목이 빠졌다 — 골라 둔 글이 없다(재생성 거절과 같은 안내).
        controller.toast(t("automation.error.rejected.automation_draft_changed"));
      }
      return;
    }
    useNotificationStore.getState().acknowledge(item.id);
    const hasTarget = sessionPane(item.sessionId) !== undefined;
    if (hasTarget) focusSession(item);
    controller.toast(t(hasTarget || item.sessionId === null ? "notifications.draft.copied" : "notifications.draft.copiedClosed"));
  };

  return (
    <div id={props.id} className="notif-panel" role="dialog" aria-labelledby={props.id + "-title"} aria-keyshortcuts="Escape">
      <div className="notif-header">
        <strong id={props.id + "-title"}>{t("notifications.panel")}</strong>
        <button
          type="button"
          className="notif-clear"
          onClick={() => useNotificationStore.getState().clear()}
        >
          {t("notifications.clear")}
        </button>
      </div>
      {items.length === 0 ? (
        <p className="muted">{t("notifications.empty")}</p>
      ) : (
        <ul className="notif-list" ref={listRef}>
          {items.map((item, index) => (
            <li
              key={item.id}
              onFocus={(e) => { focusedRow.current = { el: e.target, item, index }; }}
              className={`notif-item${item.acknowledged && !props.fresh.has(item.id) ? "" : " unread"}`}
            >
              <button type="button" onClick={() => openItem(item)} title={item.detail ?? undefined}>
                <span className="notif-kind">
                  {t(notificationKindKey(item))}
                </span>
                {/* 두 줄을 넘는 제목은 잘린다(workbench.css) — 마우스로도 전부 읽게 툴팁. 화면 낭독은 단추 내용으로 이미 전부 읽는다. */}
                <span className="notif-title" title={item.title}>{item.title}</span>
                <span className="notif-at">{times[index]}</span>
              </button>
              {/* quota 재개 포기(stale): pane이 살아 있을 때만 그 터미널로 데려간다 — Enter는 사람이 친다
                  (그새 AI CLI가 끝났으면 셸이 받는다). */}
              {item.notificationType === "quota_auto_resume_stale" && item.sessionId !== null ? (
                <div className="notif-actions">
                  <button
                    type="button"
                    className="notif-action"
                    aria-label={`${t("notifications.action.resume")} · ${item.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      useNotificationStore.getState().acknowledge(item.id);
                      controller.focusAgentToResume(item.sessionId ?? "");
                      props.onClose();
                    }}
                  >
                    {t("notifications.action.resume")}
                  </button>
                </div>
              ) : item.draftText ? (
                <div className="notif-actions">
                  {canRegenerate(item) ? (
                    <button
                      type="button"
                      className="notif-action"
                      aria-label={draftActionLabel(t(regeneratingId === item.id ? "automation.draft.regenerating" : "automation.draft.regenerate"), item)}
                      // disabled면 누른 단추의 초점이 요청 동안 body로 빠진다 — 중복 요청은 regenerateDraft가 막는다.
                      aria-disabled={regeneratingId !== null}
                      onClick={(e) => {
                        e.stopPropagation();
                        void regenerateDraft(item);
                      }}
                    >
                      {t(regeneratingId === item.id ? "automation.draft.regenerating" : "automation.draft.regenerate")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="notif-action"
                    aria-label={draftActionLabel(t(draftCopyKey(item)), item)}
                    onClick={(e) => {
                      e.stopPropagation();
                      // 더블클릭의 두 번째 클릭(detail 2)은 검토로 바뀐 이 단추에 떨어져 위험 안내를 보기 전에 복사했다. 키보드는 detail 0.
                      if (e.detail > 1) return;
                      void copyDraft(item, e.currentTarget.closest("li"));
                    }}
                  >
                    {t(draftCopyKey(item))}
                  </button>
                </div>
              ) : item.kind === "resource" && item.workloadId ? (
                <ResourceActions notificationId={item.id} workloadId={item.workloadId} hostId={item.hostId} />
              ) : null}
              {draftStale(item) ? <p role="status">{t("automation.draft.stale")}</p> : null}
              {reviewedDraft?.id === item.id && reviewedDraft.text === item.draftText
                && reviewedDraft.stale === draftStale(item)
                && reviewedDraft.revision === (item.sessionId === null ? 0 : sessionOutputRevision(item.sessionId, item.hostId))
                && automationDraftNeedsReview(item.draftText) ? (
                <p role="note">{t("notifications.draft.riskWarning")}</p>
              ) : null}
              {item.detail?.trim() ? (
                <div className="notif-detail">
                  <button
                    type="button"
                    aria-expanded={expandedId === item.id}
                    aria-controls={expandedId === item.id ? props.id + "-detail" : undefined}
                    aria-label={t("notifications.detailsFor", { title: item.title })}
                    onClick={() => setExpandedId((id) => id === item.id ? null : item.id)}
                  >
                    {t("notifications.details")}
                  </button>
                  {expandedId === item.id ? <p id={props.id + "-detail"} ref={revealDetail}>{item.detail}</p> : null}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <p className="notif-hint muted">{t("notifications.hooksHint")}</p>
    </div>
  );
}

/** 항목 종류 라벨 키. */
export function notificationKindKey(item: NotificationItem): string {
  switch (item.kind) {
    case "intervention":
      return item.notificationType === "quota_auto_resume_stale"
        ? "notifications.kind.quotaStale"
        : interventionKindKey(item.interventionKind ?? "notification");
    case "mission":
      return missionNotificationKindKey(item.missionEvent ?? "decision");
    case "resource":
      return "notifications.kind.autoSuspended";
    case "schedule":
      return "notifications.kind.schedule";
    case "auto-continue":
      return "notifications.kind.autoContinue";
    case "automation":
      return "notifications.kind.automation";
    case "handoff":
      return "notifications.kind.handoff";
    default:
      return "notifications.kind.finished";
  }
}

/**
 * 자동 일시정지 알림의 동작: "재개"(workload.resume)·"보호"(자동 완화·정지에서
 * 빼고 재개). 작업이 아직 정지돼 있을 때만 보이고, 고르면 그 알림을 읽음으로 한다.
 */
function ResourceActions(props: { notificationId: string; workloadId: string; hostId?: string }): JSX.Element | null {
  const { t } = useI18n();
  const controller = useContext(ControllerContext);
  const suspended = useWorkbenchStore((s) => {
    const hostId = normalizeHostId(props.hostId);
    const matches = s.workloads.filter((workload) => workload.workload_id === props.workloadId);
    return matches.length === 1 && workloadHostId(matches[0]) === hostId && matches[0].guard?.kind === "SUSPENDED" &&
      !Object.values(s.panes).some((pane) => pane.workloadId === props.workloadId && normalizeHostId(pane.hostId) !== hostId);
  });
  if (!controller || !suspended) return null;
  const done = () => useNotificationStore.getState().acknowledge(props.notificationId);
  return (
    <div className="notif-actions">
      <button
        type="button"
        className="notif-action"
        onClick={() => {
          done();
          void controller.resumeWorkload(props.workloadId);
        }}
      >
        {t("notifications.resource.resume")}
      </button>
      <button
        type="button"
        className="notif-action"
        title={t("notifications.resource.protectTitle")}
        onClick={() => {
          done();
          void controller.protectWorkload(props.workloadId);
        }}
      >
        {t("notifications.resource.protect")}
      </button>
    </div>
  );
}
