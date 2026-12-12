/**
 * 자동 입력 규칙 스토어 + 이벤트 동기화.
 *
 * 진실 원본은 데몬이다 — 여기는 캐시뿐이고 아무것도 영속화하지 않는다.
 * `startAutomationSync`가 `automation.changed`를 구독해 목록을 다시 가져오고,
 * 사람이 봐야 하는 변화(보류·멈춤·실패·끝)만 토스트·알림 센터로 흘린다 —
 * 보낸 것(fired)은 반복마다 오므로 목록·기록에만 남긴다.
 */
import { create } from "zustand";
import type { DaemonClient } from "../daemon/client";
import { lastTransportStatus, subscribeTransportStatus } from "../daemon/transportFeed";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationRule } from "../../generated/AutomationRule";
import { flashToast, useWorkbenchStore } from "../../store/workbenchStore";
import { isAwaitingAnswer, maybeDesktopNotify, useNotificationStore, type NotificationItem } from "../notifications/notificationStore";
import { t } from "../../i18n";
import { automationReasonText, holdNeedsAttention, isLiveRule } from "./automationSpec";
import { liveTerminals, terminalLabels, type AutomationFormState } from "./automationForm";

/** 스토어가 쓰는 클라이언트 계약(시험 주입용 좁힘). */
export type AutomationListClient = Pick<DaemonClient, "automationList">;

/** 살아 있는 규칙이 있을 때 목록을 다시 읽는 주기 — pane 배지·보류 상태가 따라온다. */
export const BACKGROUND_REFRESH_MS = 5_000;

interface AutomationState {
  rules: AutomationRule[];
  /** 최근 변화(최신 먼저, 데몬 메모리). */
  history: AutomationChangedPayload[];
  /** 첫 조회를 마쳤는가(성공·실패 무관). */
  loaded: boolean;
  /** 실행 중인 데몬이 automation.*를 모른다(이전 버전) — 화면이 재시작을 안내한다. */
  unsupported: boolean;
  /** 마지막 조회 실패(있으면). 목록은 직전 값을 유지한다. */
  error: string | null;
  /**
   * 자동 입력 화면의 규칙 폼 — 화면은 나갈 때마다 사라지므로 쓰다 만 것을 여기 두었다가
   * 돌아오면 그대로 이어 쓴다(메모리뿐: 앱을 끄면 사라진다).
   */
  draft: AutomationFormState | null;
  refresh(client: AutomationListClient): Promise<void>;
  refreshAfterDelete(client: AutomationListClient, confirmedId?: string): Promise<boolean>;
}

/** 구 데몬의 "모르는 메서드" 응답인가(dispatch의 `unknown method "automation.list"`). */
export function isUnknownMethod(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unknown method/i.test(message) || /not allowed/i.test(message);
}

let refreshSeq = 0;
let appliedRefreshSeq = 0;
let refreshClient: AutomationListClient | undefined;

export const useAutomationStore = create<AutomationState>((set) => ({
  rules: [],
  history: [],
  loaded: false,
  unsupported: false,
  error: null,
  draft: null,
  refreshAfterDelete: async (client, confirmedId) => {
    // 이전 연결의 삭제 응답으로 새 데몬의 같은 ID를 지우거나 조회 연결을 되돌리지 않는다.
    if (client !== refreshClient) return false;
    if (confirmedId !== undefined) {
      // deleted=false도 이미 없는 규칙이다. 삭제 전 조회가 카드를 되살리지 않게 하고
      // 다음 조회가 늦거나 실패해도 실행 표시와 조작을 즉시 제거한다.
      appliedRefreshSeq = refreshSeq;
      set(state => {
        const rules = state.rules.filter(rule => rule.rule_id !== confirmedId);
        if ("pauseFailures" in state && state.pauseFailures instanceof Map && state.pauseFailures.has(confirmedId)) {
          const pauseFailures = new Map(state.pauseFailures);
          pauseFailures.delete(confirmedId);
          return { rules, pauseFailures };
        }
        return { rules };
      });
    }
    await useAutomationStore.getState().refresh(client);
    return client === refreshClient;
  },
  refresh: async (client) => {
    const seq = ++refreshSeq;
    if (client !== refreshClient) {
      refreshClient = client;
      // 클라이언트 교체 전에 시작된 조회는 새 목록을 기다리는 동안에도 반영하지 않는다.
      appliedRefreshSeq = seq - 1;
      // 이전 데몬의 대상과 재시도 상태를 새 데몬에 대한 결과처럼 표시하지 않는다.
      // 사용자가 작성 중인 폼 초안은 연결 전환과 별개로 보존한다.
      set({ rules: [], history: [], loaded: false, unsupported: false, error: null });
    }
    let update: Partial<AutomationState>;
    try {
      const result = await client.automationList();
      update = { rules: result.rules, history: result.history, unsupported: false, error: null };
    } catch (err) {
      update = isUnknownMethod(err)
        ? { rules: [], history: [], unsupported: true, error: null }
        : { error: err instanceof Error ? err.message : String(err) };
    }
    // 다음 폴링이 시작됐어도 이 응답을 표시한다. 더 최근 결과를 이미 표시했으면 건너뛴다.
    if (seq <= appliedRefreshSeq) return;
    appliedRefreshSeq = seq;
    set({ ...update, loaded: true });
  },
}));

/** 이벤트에 실린 이름 또는 목록의 규칙으로 사람이 읽을 이름을 만든다. */
function ruleLabel(payload: AutomationChangedPayload): string {
  if (payload.name) return payload.name;
  if (payload.text) return payload.text;
  return t("automation.title");
}

/**
 * 알림·토스트의 이름: 터미널의 변화면 자동 입력 화면과 같은 터미널 이름을 붙인다 — 모든 터미널 규칙이 여러
 * 터미널에 낸 초안·보류가 규칙 이름만으로 쌓여, 눌러 봐야 어느 터미널인지 알 수 있었다.
 */
function noticeLabel(payload: AutomationChangedPayload): string {
  const rule = ruleLabel(payload);
  if (payload.session_id == null) return rule;
  const { tabs, panes } = useWorkbenchStore.getState();
  const terminal = terminalLabels(liveTerminals(tabs, panes)).get(payload.session_id);
  return terminal ? `${rule} · ${terminal}` : rule;
}

/**
 * 규칙·터미널마다 마지막으로 알린 실패 이유. 데몬은 AI·쓰기 실패를 30분 간격까지 끝없이
 * 다시 하고 매번 `failed`를 보낸다 — 밤새 연결이 끊기면 같은 알림이 수십 번 쌓였다.
 */
const notifiedFailures = new Map<string, { reason: string; detail: string }>();

/** 같은 실패도 다시 알리게 한다 — "지금 보내기"처럼 사람이 직접 다시 시도할 때. */
export function forgetFailureNotices(ruleId: string, sessionId?: string): void {
  if (sessionId !== undefined) {
    notifiedFailures.delete(`${ruleId}\n${sessionId}`);
    return;
  }
  for (const key of notifiedFailures.keys()) {
    if (key.startsWith(`${ruleId}\n`)) notifiedFailures.delete(key);
  }
}

/** 같은 원인·상세의 실패만 되풀이로 본다. 다른 변화는 해당 기억을 지운다. */
function repeatsFailure(payload: AutomationChangedPayload): boolean {
  const key = `${payload.rule_id}\n${payload.session_id ?? ""}`;
  if (payload.change !== "failed") {
    if (payload.session_id == null) forgetFailureNotices(payload.rule_id);
    else notifiedFailures.delete(key);
    return false;
  }
  const reason = payload.reason_code ?? "";
  const detail = payload.detail ?? "";
  const previous = notifiedFailures.get(key);
  if (previous?.reason === reason && previous.detail === detail) return true;
  notifiedFailures.set(key, { reason, detail });
  return false;
}

/**
 * 새 초안이 대신하는 앞 초안을 알림 센터에서 뺀다.
 * - 데몬이 다시 뜨면 터미널이 끝나고, 대화를 이어 간 새 터미널에 같은 규칙이 같은 초안을 다시 알린다(데몬은 끝난
 *   터미널과 새 터미널을 잇지 못한다). 어느 pane에도 없는 터미널을 가리키는 같은 규칙·같은 글의 초안은 새것이
 *   대신한다. 열린 터미널의 초안(모든 터미널 규칙이 여러 pane에 낸 것)은 두고, 글이 다르면(AI가 새로 쓴 지시) 둔다.
 * - 같은 규칙이 같은 터미널에 낸 앞 초안 — 데몬은 사람이 그 터미널에서 보낸 뒤에야 다음 초안을 쓰므로 이미 끝난
 *   일이다. 예전에는 연속 작성 규칙의 초안(사흘에 80개)이 같은 이름·"초안 복사"로 쌓여 낡은 지시를 복사할 수 있었고,
 *   다른 알림이 100개 상한 밖으로 밀려났다.
 */
function dropReplacedDrafts(payload: AutomationChangedPayload, detail: string): void {
  const panes = Object.values(useWorkbenchStore.getState().panes);
  const draft = t("automation.reason.cli-draft");
  const stale = (item: NotificationItem) =>
    item.id.startsWith(`automation:${payload.rule_id}:`) && item.id.includes(":paused:") && (
      (item.detail === detail && item.sessionId !== payload.session_id && !panes.some((pane) => pane.sessionId === item.sessionId))
      || (payload.session_id != null && item.sessionId === payload.session_id && item.detail?.startsWith(draft) === true
        && Date.parse(item.at) <= payload.at_ms));
  const { items } = useNotificationStore.getState();
  if (items.some(stale)) useNotificationStore.setState({ items: items.filter((item) => !stale(item)) });
}

/** 초안에 실을 글 — 규칙이 Enter까지 보내라고 하면 그렇다고 덧붙인다(빈 글이면 Enter만). 규칙을 모르면 글만. */
function draftText(payload: AutomationChangedPayload): string | null {
  const text = payload.text ?? null;
  const rule = useAutomationStore.getState().rules.find((r) => r.rule_id === payload.rule_id);
  if (text === null || rule?.spec.submit !== true) return text;
  return text === "" ? t("automation.draft.enterOnly") : t("automation.draft.enter", { text });
}

// 문서를 다시 열면 구독의 seenChanges도 사라진다. 이미 알린 완료만 이 탭에
// 남긴다. 다른 탭의 첫 안내와 데몬 목록·실행 기록 갱신은 막지 않는다.
const ANNOUNCED_COMPLETIONS = "iyagi.automation.announced-completions.v1";

function claimCompletion(payload: AutomationChangedPayload & { event_id?: string | null }): boolean {
  // 이벤트 ID가 없는 데몬은 실시간 방송과 기록에 공통인 알림 ID를 쓴다.
  const id = payload.event_id || changeId(payload);
  let recent: string[] = [];
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(ANNOUNCED_COMPLETIONS) ?? "[]");
    if (Array.isArray(saved)) recent = saved.filter(entry => typeof entry === "string");
  } catch {
    // 손상된 목록은 다음 완료부터 다시 만든다.
  }
  if (recent.includes(id)) return false;
  try {
    // 데몬 기록 상한만큼의 ID만 보관한다. 알림 문구와 AI 응답은 저장하지 않는다.
    sessionStorage.setItem(ANNOUNCED_COMPLETIONS, JSON.stringify([...recent.slice(-999), id]));
  } catch {
    // 저장소가 막혀도 현재 구독의 메모리 중복 방지와 첫 안내는 유지한다.
  }
  return true;
}

/** 토스트·알림으로 흘릴 변화인가, 흘린다면 그 문구 키. */
function claimNoticeKey(payload: AutomationChangedPayload): string | null {
  switch (payload.change) {
    case "held":
      return holdNeedsAttention(payload.reason_code) ? "automation.toast.held" : null;
    case "paused":
      return payload.reason_code === "cli-draft" ? "automation.toast.draft" : "automation.toast.paused";
    case "failed":
      return "automation.toast.failed";
    case "target_done":
      if (payload.reason_code === "ai-session-ended") return "automation.toast.targetStopped";
      // 진행이 없어 멈춘 터미널은 사람이 봐야 한다(다른 끝남은 조용히 — 규칙 끝에서 알린다).
      return payload.reason_code === "no-progress" ? "automation.toast.stalled" : null;
    case "ended":
      // 대상별로 이미 알린 중단은 규칙이 끝날 때 되풀이하지 않는다.
      if (payload.reason_code === "no-progress" || payload.reason_code === "ai-session-ended") return null;
      return claimCompletion(payload) ? "automation.toast.ended" : null;
    default:
      return null;
  }
}

/** 에이전트가 답을 기다려 보류했는데 그 기다림은 이미 알렸다("질문 대기") — 알림 센터에 겹쳐 쌓지 않는다. */
function waitAlreadyNoticed(payload: AutomationChangedPayload): boolean {
  return payload.change === "held" &&
    (payload.reason_code === "agent-waiting" || payload.reason_code === "approval-pending") &&
    isAwaitingAnswer(payload.session_id);
}

/** 알림 항목의 멱등 키와 조회 기록의 전체 식별자. */
function changeId(payload: AutomationChangedPayload): string {
  return `automation:${payload.rule_id}:${payload.session_id ?? "-"}:${payload.change}:${payload.at_ms}`;
}

function changeFingerprint(payload: AutomationChangedPayload): string {
  return JSON.stringify([
    payload.rule_id, payload.change, payload.session_id, payload.at_ms,
    payload.name, payload.text, payload.reason_code, payload.detail,
  ]);
}

/**
 * `automation.changed` 구독(Workbench 효과에서 호출). 구 데몬처럼 이벤트가 오지
 * 않으면 첫 조회만 하고 조용하다.
 */
export function startAutomationSync(client: DaemonClient): () => void {
  // 조회는 한 번에 하나만 — 모든 터미널 규칙이 한 틱에 여러 터미널로 보내 이벤트가
  // 몰려도 겹친 조회(규칙 전체 + 기록)를 쌓지 않는다. 도는 중에 온 변화는 끝난 뒤 한
  // 번 더 읽는 것으로 모은다.
  let inFlight = false;
  let stale = false;
  let stopped = false;
  let historyReady = false;
  const seenChanges = new Set<string>();
  const rememberChange = (payload: AutomationChangedPayload): boolean => {
    const id = changeFingerprint(payload);
    if (seenChanges.has(id)) return false;
    seenChanges.add(id);
    // 데몬 기록 1,000개와 아직 조회에 반영되지 않은 실시간 이벤트를 함께 기억한다.
    if (seenChanges.size > 2_000) {
      const oldest = seenChanges.values().next().value;
      if (oldest !== undefined) seenChanges.delete(oldest);
    }
    return true;
  };
  const presentChange = (payload: AutomationChangedPayload): void => {
    if (stopped || !rememberChange(payload)) return;
    const key = repeatsFailure(payload) ? null : claimNoticeKey(payload);
    if (key === null || waitAlreadyNoticed(payload)) return;
    const reasonText = automationReasonText(payload.reason_code, t) ?? "";
    const detail = payload.detail ?? (payload.reason_code === "cli-draft" ? draftText(payload) : null) ?? "";
    const reason = detail === "" ? reasonText : reasonText === "" ? detail : `${reasonText}: ${detail}`;
    const label = noticeLabel(payload);
    const title = t(key, { rule: label, reason });
    if (payload.reason_code === "cli-draft") dropReplacedDrafts(payload, reason);
    const added = useNotificationStore.getState().push({
      id: changeId(payload),
      kind: "automation",
      title: label,
      detail: reason === "" ? null : reason,
      at: new Date(payload.at_ms).toISOString(),
      sessionId: payload.reason_code === "ai-session-ended" ? null : payload.session_id ?? null,
      automationRuleId: payload.rule_id,
      draftText: payload.reason_code === "cli-draft" && payload.text ? payload.text : undefined,
      acknowledged: false,
    });
    if (!added) return;
    flashToast(title);
    maybeDesktopNotify(t("automation.title"), title, changeId(payload));
  };
  const refresh = (): void => {
    if (stopped) return;
    if (inFlight) {
      stale = true;
      return;
    }
    inFlight = true;
    void useAutomationStore
      .getState()
      .refresh(client)
      .then(() => {
        if (stopped) return;
        const { history, error, unsupported } = useAutomationStore.getState();
        if (error !== null || unsupported) return;
        if (!historyReady) {
          historyReady = true;
          // 앱을 연 뒤 처음 읽은 과거 기록을 새 알림으로 쏟지 않는다.
          for (let i = history.length - 1; i >= 0; i -= 1) rememberChange(history[i]);
          return;
        }
        // 구독이 끊긴 동안의 변화는 이벤트로 오지 않으므로 새 기록을 같은 알림 경로로 복구한다.
        const missed = history.filter((entry) => !seenChanges.has(changeFingerprint(entry)));
        for (let i = missed.length - 1; i >= 0; i -= 1) presentChange(missed[i]);
      })
      .finally(() => {
        inFlight = false;
        if (stale) {
          stale = false;
          refresh();
        }
      });
  };
  refresh();
  // 연결이 끊긴 사이 실패한 조회("daemon connection closed")는 이벤트가 없으면 그대로
  // 남는다 — 다시 붙으면(세대가 바뀌어도) 한 번 더 읽는다(scheduleStore와 같은 판정).
  let previous = lastTransportStatus();
  const stopTransport = subscribeTransportStatus((observation) => {
    const reconnected = observation.connected && (previous?.connected === false ||
      (previous?.generation != null && observation.generation != null && previous.generation !== observation.generation));
    previous = observation;
    if (reconnected) refresh();
  });
  const subscription = client.events.subscribe((event) => {
    if (event.kind !== "automation.changed") return;
    const payload = event.payload;
    refresh();
    if (stopped || !rememberChange(payload)) return;
    const key = repeatsFailure(payload) ? null : claimNoticeKey(payload);
    if (key === null) return;
    // AI가 멈춘 이유·부르지 못한 원인처럼 풀어 쓴 한 줄이 있으면 함께 보인다.
    const reasonText = automationReasonText(payload.reason_code, t) ?? "";
    // 보낼 글(초안)은 사람이 보낸다 — 알림에 그 글을 싣는다.
    const detail = payload.detail ?? (payload.reason_code === "cli-draft" ? draftText(payload) : null) ?? "";
    const reason = detail === "" ? reasonText : reasonText === "" ? detail : `${reasonText}: ${detail}`;
    const label = noticeLabel(payload);
    const title = t(key, { rule: label, reason });
    flashToast(title);
    // 토스트는 그대로 보인다 — "지금 보내기"를 누른 사람에게는 그것이 답이다.
    if (waitAlreadyNoticed(payload)) return;
    if (payload.reason_code === "cli-draft") dropReplacedDrafts(payload, reason);
    useNotificationStore.getState().push({
      // 멱등 키: 같은 규칙·터미널·변화·시각은 한 번만 쌓인다.
      id: changeId(payload),
      kind: "automation",
      title: label,
      detail: reason === "" ? null : reason,
      at: new Date(payload.at_ms).toISOString(),
      sessionId: payload.reason_code === "ai-session-ended" ? null : payload.session_id ?? null,
      automationRuleId: payload.rule_id,
      // 이유·Enter 안내를 뺀 글 — 상세 내용에서 이것만 골라 복사하기는 번거롭다.
      draftText: payload.reason_code === "cli-draft" && payload.text ? payload.text : undefined,
      acknowledged: false,
    });
    // 알림 센터에 남는 변화는 창이 숨어 있으면 데스크톱으로도 알린다. 규칙이 사람 없이 멈춰
    // 있거나(키·요청 거절) 끝난 채로 밤이 지나가면, 돌아와서 토스트는 사라지고 창만 멈춰
    // 있는 상태였다 — 일시적 실패(failed)는 알리면서 멈춤·끝은 알리지 않았던 것과 반대다.
    maybeDesktopNotify(t("automation.title"), title, changeId(payload));
  });
  // 모든 터미널 규칙은 새 터미널을 틱에서 붙이고, 보류·감시 전환은 이벤트가 없다 —
  // 살아 있는 규칙이 있을 때만 가끔 다시 읽어 배지를 맞춘다. 창이 숨어 있으면 배지를 볼
  // 사람이 없으니 쉬고(이벤트로 오는 변화는 그대로 읽는다), 다시 보이면 바로 맞춘다.
  const hidden = () => typeof document !== "undefined" && document.hidden;
  const refreshLive = (): void => {
    const state = useAutomationStore.getState();
    if (state.unsupported || !state.rules.some(isLiveRule)) return;
    refresh();
  };
  const timer = setInterval(() => {
    if (!hidden()) refreshLive();
  }, BACKGROUND_REFRESH_MS);
  const onVisibility = (): void => {
    if (!hidden()) refreshLive();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  return () => {
    stopped = true;
    notifiedFailures.clear();
    stopTransport();
    subscription.dispose();
    clearInterval(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  };
}
