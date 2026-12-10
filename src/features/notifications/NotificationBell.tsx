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

import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { ControllerContext } from "../../app/controllerContext";
import { useSurfaceFocus } from "../../app/focusTerminal";
import { interventionKindKey, selectUnreadCount, useNotificationStore, type NotificationItem } from "./notificationStore";
import { listLeaves } from "../terminal/splitTree";
import { openMissionTabAndSync } from "../missions/store";
import { copyText } from "../missions/ResultImport";
import { missionNotificationKindKey } from "./missionNotifications";
import { useController } from "../../app/controllerContext";
import { automationDraftNeedsReview } from "../automation/automationSpec";
import { isAutomationDraftStale } from "../automation/draftFreshness";
import { sessionOutputRevision } from "../terminal/activity";
import { useAutomationStore } from "../automation/automationStore";
import { useNow } from "../terminal/lastOutput";
import { liveTerminals, terminalLabels } from "../automation/automationForm";

export function NotificationBell(): JSX.Element | null {
  const { t } = useI18n();
  // 열림 상태는 스토어에 있다 — 메뉴 막대의 "알림"(04-ui §3-2)도 같은 패널을 연다.
  const open = useNotificationStore((s) => s.panelOpen);
  const setPanelOpen = useNotificationStore((s) => s.setPanelOpen);
  const items = useNotificationStore((s) => s.items);
  const controller = useController();
  const bellRef = useRef<HTMLButtonElement>(null);
  const unread = selectUnreadCount(items);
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
    window.addEventListener("mousedown", onPointer, true);
    return () => window.removeEventListener("mousedown", onPointer, true);
  }, [open, setPanelOpen]);
  if (items.length === 0 && !open) return null;

  return (
    <div
      ref={rootRef}
      className="notif"
      // Esc는 벨·패널에 초점이 있을 때만 닫는다 — 터미널의 Esc는 셸(에이전트 중단 등)의 것이다.
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape") return;
        event.stopPropagation();
        setPanelOpen(false);
      }}
    >
      <button
        ref={bellRef}
        type="button"
        className="notif-bell icon-button"
        aria-label={t("notifications.bell")}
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
        {unread > 0 ? <span className="notif-count">{unread}</span> : null}
      </button>
      {open ? <NotificationPanel onClose={() => setPanelOpen(false)} /> : null}
    </div>
  );
}

function NotificationPanel(props: { onClose: () => void }): JSX.Element {
  const { t, language } = useI18n();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [reviewedDraft, setReviewedDraft] = useState<{ id: string; text: string | undefined; stale: boolean; revision: number } | null>(null);
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const items = useNotificationStore((s) => s.items);
  const rules = useAutomationStore((s) => s.rules);
  const tabs = useWorkbenchStore((s) => s.tabs);
  const panes = useWorkbenchStore((s) => s.panes);
  const targetLabels = useMemo(() => terminalLabels(liveTerminals(tabs, panes)), [tabs, panes]);
  // 마지막 출력 시각은 고빈도 구독 없이 읽고, 패널이 열린 동안 공유 틱으로 신선도를 다시 계산한다.
  useNow();
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const focusPane = useWorkbenchStore((s) => s.focusPane);
  const controller = useController();

  // AI 작업 알림은 그 작업 탭을 연다(이미 열려 있으면 이동, 상한이면 store가 안내한다).
  const openItem = (item: NotificationItem): void => {
    if (item.kind === "mission" && item.missionId) {
      useNotificationStore.getState().acknowledge(item.id);
      openMissionTabAndSync(item.missionId, item.title);
      props.onClose();
      return;
    }
    // 자동 입력 알림 가운데 갈 터미널이 없는 것(규칙이 끝난·대상 터미널이 닫힌 알림)은
    // 규칙과 기록이 있는 자동 입력 화면으로 간다 — 눌러도 아무 일이 없는 항목이 되지 않게.
    if (item.kind === "automation" && !sessionPane(item.sessionId)) {
      useWorkbenchStore.getState().openAutomation();
      props.onClose();
      return;
    }
    focusSession(item);
  };

  const sessionPane = (sessionId: string | null) =>
    sessionId === null
      ? undefined
      : Object.values(useWorkbenchStore.getState().panes).find(
        (p) => p.sessionId === sessionId && p.phase !== "exited" && p.phase !== "failed",
      );

  const focusSession = (item: NotificationItem): void => {
    const state = useWorkbenchStore.getState();
    const pane = sessionPane(item.sessionId);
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
      && isAutomationDraftStale(item.sessionId, Date.parse(item.at), draftContext(item).target);
  const canRegenerate = (item: NotificationItem): boolean => {
    const { rule, target } = draftContext(item);
    return draftStale(item) && rule?.status === "active" && rule.spec.writer != null
      && target?.phase === "paused" && target.reason_code === "cli-draft" && target.in_flight !== true;
  };
  const draftCopyKey = (item: NotificationItem): string => {
    const stale = draftStale(item);
    const reviewed = reviewedDraft?.id === item.id && reviewedDraft.text === item.draftText && reviewedDraft.stale === stale
      && reviewedDraft.revision === (item.sessionId === null ? 0 : sessionOutputRevision(item.sessionId));
    if (stale) return reviewed ? "automation.draft.copyStale" : "automation.draft.reviewStale";
    if (automationDraftNeedsReview(item.draftText)) {
      return reviewed ? "notifications.action.copyReviewedDraft" : "notifications.action.reviewDraft";
    }
    return "notifications.action.copyDraft";
  };
  const draftActionLabel = (action: string, item: NotificationItem): string => {
    const terminal = item.sessionId === null ? null : targetLabels.get(item.sessionId) ?? item.sessionId;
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
      controller.toast(error instanceof Error ? error.message : String(error));
    } finally {
      setRegeneratingId(null);
    }
  };

  const copyDraft = async (item: NotificationItem): Promise<void> => {
    const stale = draftStale(item);
    const revision = item.sessionId === null ? 0 : sessionOutputRevision(item.sessionId);
    const reviewed = reviewedDraft?.id === item.id && reviewedDraft.text === item.draftText && reviewedDraft.stale === stale
      && reviewedDraft.revision === revision;
    if ((stale || automationDraftNeedsReview(item.draftText)) && !reviewed) {
      setReviewedDraft({ id: item.id, text: item.draftText, stale, revision });
      setExpandedId(item.id);
      return;
    }
    if (!(await copyText(item.draftText ?? ""))) {
      // 패널은 열어 둔다 — 상세 내용을 펼쳐 글을 직접 고를 수 있다.
      controller.toast(t("notifications.draft.copyFailed"));
      return;
    }
    useNotificationStore.getState().acknowledge(item.id);
    if (sessionPane(item.sessionId)) focusSession(item);
    controller.toast(t("notifications.draft.copied"));
  };

  return (
    <div className="notif-panel" role="dialog" aria-label={t("notifications.panel")}>
      <div className="notif-header">
        <strong>{t("notifications.panel")}</strong>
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
        <ul className="notif-list">
          {items.map((item) => (
            <li
              key={item.id}
              className={`notif-item${item.acknowledged ? "" : " unread"}${
                (item.notificationType === "quota_auto_resume_stale" && item.sessionId !== null) || item.draftText
                  ? " has-action"
                  : ""
              }`}
            >
              <button type="button" onClick={() => openItem(item)} title={item.detail ?? undefined}>
                <span className="notif-kind">
                  {t(notificationKindKey(item))}
                </span>
                <span className="notif-title">{item.title}</span>
                <span className="notif-at">{new Date(item.at).toLocaleTimeString(language)}</span>
              </button>
              {/* quota 재개 포기(stale): pane이 살아 있을 때만 그 터미널로 데려간다 — Enter는 사람이 친다
                  (그새 AI CLI가 끝났으면 셸이 받는다). */}
              {item.notificationType === "quota_auto_resume_stale" && item.sessionId !== null ? (
                <button
                  type="button"
                  className="notif-action"
                  onClick={(e) => {
                    e.stopPropagation();
                    useNotificationStore.getState().acknowledge(item.id);
                    controller.focusAgentToResume(item.sessionId ?? "");
                    props.onClose();
                  }}
                >
                  {t("notifications.action.resume")}
                </button>
              ) : item.draftText ? (
                <>
                  {canRegenerate(item) ? (
                    <button
                      type="button"
                      className="notif-action"
                      aria-label={draftActionLabel(t(regeneratingId === item.id ? "automation.draft.regenerating" : "automation.draft.regenerate"), item)}
                      disabled={regeneratingId !== null}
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
                      void copyDraft(item);
                    }}
                  >
                    {t(draftCopyKey(item))}
                  </button>
                </>
              ) : item.kind === "resource" && item.workloadId ? (
                <ResourceActions notificationId={item.id} workloadId={item.workloadId} />
              ) : null}
              {draftStale(item) ? <p role="status">{t("automation.draft.stale")}</p> : null}
              {reviewedDraft?.id === item.id && reviewedDraft.text === item.draftText
                && reviewedDraft.stale === draftStale(item)
                && reviewedDraft.revision === (item.sessionId === null ? 0 : sessionOutputRevision(item.sessionId))
                && automationDraftNeedsReview(item.draftText) ? (
                <p role="note">{t("notifications.draft.riskWarning")}</p>
              ) : null}
              {item.detail?.trim() ? (
                <div className="notif-detail">
                  <button
                    type="button"
                    aria-expanded={expandedId === item.id}
                    aria-label={t("notifications.detailsFor", { title: item.title })}
                    onClick={() => setExpandedId((id) => id === item.id ? null : item.id)}
                  >
                    {t("notifications.details")}
                  </button>
                  {expandedId === item.id ? <p>{item.detail}</p> : null}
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
function ResourceActions(props: { notificationId: string; workloadId: string }): JSX.Element | null {
  const { t } = useI18n();
  const controller = useContext(ControllerContext);
  const suspended = useWorkbenchStore((s) => s.workloadById.get(props.workloadId)?.guard?.kind === "SUSPENDED");
  if (!controller || !suspended) return null;
  const done = () => useNotificationStore.getState().acknowledge(props.notificationId);
  return (
    <div className="notif-actions">
      <button
        type="button"
        onClick={() => {
          done();
          void controller.resumeWorkload(props.workloadId);
        }}
      >
        {t("notifications.resource.resume")}
      </button>
      <button
        type="button"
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
