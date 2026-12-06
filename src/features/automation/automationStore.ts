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
import { flashToast } from "../../store/workbenchStore";
import { maybeDesktopNotify, useNotificationStore } from "../notifications/notificationStore";
import { t } from "../../i18n";
import { automationReasonText, holdNeedsAttention, isLiveRule } from "./automationSpec";
import type { AutomationFormState } from "./automationForm";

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
}

/** 구 데몬의 "모르는 메서드" 응답인가(dispatch의 `unknown method "automation.list"`). */
export function isUnknownMethod(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unknown method/i.test(message) || /not allowed/i.test(message);
}

/** 겹친 조회의 늦은 응답이 새 응답을 덮지 않게 한다. */
let refreshSeq = 0;

export const useAutomationStore = create<AutomationState>((set) => ({
  rules: [],
  history: [],
  loaded: false,
  unsupported: false,
  error: null,
  draft: null,
  refresh: async (client) => {
    const seq = ++refreshSeq;
    try {
      const result = await client.automationList();
      if (seq !== refreshSeq) return;
      set({ rules: result.rules, history: result.history, loaded: true, unsupported: false, error: null });
    } catch (err) {
      if (seq !== refreshSeq) return;
      if (isUnknownMethod(err)) {
        set({ rules: [], history: [], loaded: true, unsupported: true, error: null });
        return;
      }
      set({ loaded: true, error: err instanceof Error ? err.message : String(err) });
    }
  },
}));

/** 이벤트에 실린 이름 또는 목록의 규칙으로 사람이 읽을 이름을 만든다. */
function ruleLabel(payload: AutomationChangedPayload): string {
  if (payload.name) return payload.name;
  if (payload.text) return payload.text;
  return t("automation.title");
}

/** 토스트·알림으로 흘릴 변화인가, 흘린다면 그 문구 키. */
function noticeKey(payload: AutomationChangedPayload): string | null {
  switch (payload.change) {
    case "held":
      return holdNeedsAttention(payload.reason_code) ? "automation.toast.held" : null;
    case "paused":
      return "automation.toast.paused";
    case "failed":
      return "automation.toast.failed";
    case "target_done":
      // 진행이 없어 멈춘 터미널은 사람이 봐야 한다(다른 끝남은 조용히 — 규칙 끝에서 알린다).
      return payload.reason_code === "no-progress" ? "automation.toast.stalled" : null;
    case "ended":
      // 진행 없음으로 끝난 규칙은 터미널마다 이미 알렸다.
      return payload.reason_code === "no-progress" ? null : "automation.toast.ended";
    default:
      return null;
  }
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
    const key = noticeKey(payload);
    if (key === null) return;
    // AI가 멈춘 이유·부르지 못한 원인처럼 풀어 쓴 한 줄이 있으면 함께 보인다.
    const reasonText = automationReasonText(payload.reason_code, t) ?? "";
    const detail = payload.detail ?? "";
    const reason = detail === "" ? reasonText : reasonText === "" ? detail : `${reasonText}: ${detail}`;
    const title = t(key, { rule: ruleLabel(payload), reason });
    flashToast(title);
    useNotificationStore.getState().push({
      // 멱등 키: 같은 규칙·터미널·변화·시각은 한 번만 쌓인다.
      id: `automation:${payload.rule_id}:${payload.session_id ?? "-"}:${payload.change}:${payload.at_ms}`,
      kind: "automation",
      title: ruleLabel(payload),
      detail: reason === "" ? null : reason,
      at: new Date(payload.at_ms).toISOString(),
      sessionId: payload.session_id ?? null,
      acknowledged: false,
    });
    // 사람이 봐야 하는 변화는 창 밖에서도 알린다 — AI가 사람을 불러 멈춘 것도.
    if (
      payload.change === "held"
      || payload.change === "failed"
      || (payload.change === "paused" && payload.reason_code === "ai-hold")
    ) {
      maybeDesktopNotify(t("automation.title"), title);
    }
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
    stopTransport();
    subscription.dispose();
    clearInterval(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  };
}
