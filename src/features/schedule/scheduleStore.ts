/**
 * 예약 명령 스토어 + 이벤트 동기화.
 *
 * 진실 원본은 데몬이다 — 여기는 캐시뿐이고 아무것도 영속화하지 않는다.
 * `startScheduleSync`가 `schedule.fired`를 구독해 목록을 다시 가져오고
 * 토스트·알림 센터에 흘린다(창을 닫았다 열어도 데몬이 이미 실행한 결과는
 * 저널/스크롤백에 있다).
 */
import { create } from "zustand";
import { shallow } from "zustand/vanilla/shallow";
import type { DaemonClient, ScheduleListPage } from "../daemon/client";
import { lastTransportStatus, subscribeTransportStatus } from "../daemon/transportFeed";
import type { ScheduledCommand } from "../../generated/ScheduledCommand";
import { flashToast } from "../../store/workbenchStore";
import { useNotificationStore } from "../notifications/notificationStore";
import { maybeDesktopNotify } from "../notifications/notificationStore";
import { t } from "../../i18n";
import { scheduleReasonText } from "./scheduleText";

/** 스토어가 쓰는 클라이언트 계약(시험 주입용 좁힘). */
export interface ScheduleClient extends Pick<DaemonClient, "scheduleList" | "scheduleListPage"> {}

interface ScheduleState {
  items: ScheduledCommand[];
  /** 조회가 끝난 적이 있는가. 실패 시에도 대화상자는 열린다. */
  loaded: boolean;
  /** 마지막 조회 실패. 기존 목록은 남기되 오래되었을 수 있음을 알린다. */
  loadError: boolean;
  failedPage: { cursor: string; previous: string[] } | null;
  paginationSupported: boolean;
  pageCursor: string;
  nextCursor: string | null;
  previousCursors: string[];
  pageLoading: boolean;
  refresh(client: ScheduleClient): Promise<void>;
  retry(client: ScheduleClient): Promise<void>;
  firstPage(client: ScheduleClient): Promise<void>;
  nextPage(client: ScheduleClient): Promise<void>;
  previousPage(client: ScheduleClient): Promise<void>;
}

// 시작, 대화상자 열기, 실행 이벤트가 동시에 조회할 수 있다. 늦게 도착한 예전
// 응답이 최신 예약 목록이나 오류 상태를 덮어쓰지 않도록 요청 순서를 지킨다.
let refreshSequence = 0;

export const useScheduleStore = create<ScheduleState>((set, get) => {
  // 사용자 페이지 이동을 주기·이벤트 조회가 덮지 않도록 이동 뒤 조회를 합친다.
  let navigation: { done: Promise<void>; release: () => void } | null = null;
  let deferredRefresh: Promise<void> | null = null;
  let deferredClient: ScheduleClient | null = null;
  const loadPage = async (client: ScheduleClient, cursor: string, previous: string[]): Promise<void> => {
    const sequence = ++refreshSequence;
    set({ pageLoading: true });
    try {
      let page: ScheduleListPage;
      if (client.scheduleListPage) {
        page = await client.scheduleListPage({ cursor });
        // 목록이 줄어 끝 페이지가 비었으면 방문 기록을 거슬러 올라간다.
        // 중간의 빈 목록은 표시하지 않고 새 요청이 시작되면 추가 조회도 멈춘다.
        while (sequence === refreshSequence && page.paginationSupported && page.items.length === 0 &&
               page.nextCursor === null && cursor !== "" && previous.length > 0) {
          cursor = previous[previous.length - 1];
          previous = previous.slice(0, -1);
          page = await client.scheduleListPage({ cursor });
        }
      } else {
        if (cursor) throw new Error("Schedule pagination is unavailable");
        page = { items: await client.scheduleList(), nextCursor: null, paginationSupported: false };
      }
      if (sequence !== refreshSequence) return;
      if (!Array.isArray(page.items) || page.items.some(item => typeof item?.status !== "string")) {
        throw new Error("Invalid schedule.list items");
      }
      // 자동 입력 화면은 2초마다 이 페이지도 읽는다. 값과 순서가 같으면 목록 구독자를 깨우지 않는다.
      const current = get().items;
      const unchanged = current.length === page.items.length && page.items.every((item, i) => shallow(item, current[i]));
      set({
        items: unchanged ? current : page.items, loaded: true, loadError: false, failedPage: null, pageLoading: false,
        paginationSupported: page.paginationSupported, pageCursor: cursor,
        nextCursor: page.nextCursor, previousCursors: previous,
      });
    } catch {
      // 연결 실패와 구 데몬(schedule.* 없음)을 빈 예약 목록으로 표시하면
      // 실제로 남아 있는 예약을 놓칠 수 있다. 마지막 목록을 보존한다.
      if (sequence === refreshSequence) set({
        loaded: true, loadError: true, failedPage: { cursor, previous }, pageLoading: false,
      });
    }
  };
  const navigate = (client: ScheduleClient, cursor: string, previous: string[]): Promise<void> => {
    // 첫 페이지로 돌아가기 등 새 이동이 앞선 이동을 대체하면, 그 응답을 기다리는
    // 새로고침도 새 이동으로 갈아탄다(이전 요청이 지연돼도 막히지 않게).
    navigation?.release();
    let release!: () => void;
    const token = { done: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
    navigation = token;
    return loadPage(client, cursor, previous).finally(() => {
      if (navigation === token) navigation = null;
      token.release();
    });
  };
  const refresh = (client: ScheduleClient): Promise<void> => {
    if (!navigation) return loadPage(client, get().pageCursor, get().previousCursors);
    deferredClient = client;
    if (!deferredRefresh) {
      deferredRefresh = (async () => {
        while (navigation) await navigation.done;
        const latestClient = deferredClient!;
        deferredClient = null;
        // 이제 이동 대기가 끝났다. 이 조회 중 새 이동과 이벤트가 생기면 그 이동에도
        // 별도의 조회를 예약할 수 있어야 한다.
        deferredRefresh = null;
        await loadPage(latestClient, get().pageCursor, get().previousCursors);
      })();
    }
    return deferredRefresh;
  };
  return {
    items: [], loaded: false, loadError: false, failedPage: null, paginationSupported: false,
    pageCursor: "", nextCursor: null, previousCursors: [], pageLoading: false,
    refresh,
    retry: (client) => {
      const { failedPage, pageLoading } = get();
      if (pageLoading) return Promise.resolve();
      return failedPage ? navigate(client, failedPage.cursor, failedPage.previous) : refresh(client);
    },
    firstPage: (client) => navigate(client, "", []),
    nextPage: (client) => {
      const state = get();
      if (state.pageLoading || !state.paginationSupported || state.nextCursor === null) return Promise.resolve();
      return navigate(client, state.nextCursor, [...state.previousCursors, state.pageCursor]);
    },
    previousPage: (client) => {
      const state = get();
      if (state.pageLoading || state.previousCursors.length === 0) return Promise.resolve();
      return navigate(client, state.previousCursors[state.previousCursors.length - 1], state.previousCursors.slice(0, -1));
    },
  };
});

/**
 * `schedule.fired` 구독(Workbench 효과에서 호출). 토스트는 결과 요약만,
 * 상세는 알림 센터 항목으로 — 클릭하면 대상 세션 pane으로 이동한다.
 * 구 데몬처럼 이벤트가 오지 않으면 아무 일도 하지 않는다.
 */
export function startScheduleSync(client: DaemonClient): () => void {
  void useScheduleStore.getState().refresh(client);
  let previous = lastTransportStatus();
  const stopTransport = subscribeTransportStatus((observation) => {
    const wasConnected = previous?.connected ?? null;
    const generationChanged = observation.connected && previous?.connected === true &&
      previous.generation !== null && observation.generation !== null &&
      previous.generation !== observation.generation;
    previous = observation;
    if (!observation.connected && wasConnected !== false) {
      // 끊기기 전 시작된 조회가 나중에 성공해도 현재 목록인 것처럼 보이지 않게 한다.
      refreshSequence += 1;
      useScheduleStore.setState({ loaded: true, loadError: true, failedPage: null, pageLoading: false });
    } else if (observation.connected && (wasConnected === false || generationChanged)) {
      // 끊김이 두 점검 사이에 끝나면 connected는 그대로지만 generation은 바뀐다.
      // 재연결 뒤에는 예전 정렬 위치를 버리고 첫 페이지부터 다시 확인한다.
      void useScheduleStore.getState().firstPage(client);
    }
  });
  const subscription = client.events.subscribe((event) => {
    if (event.kind !== "schedule.fired") return;
    const payload = event.payload;
    void useScheduleStore.getState().refresh(client);
    const command = payload.command;
    const reason = scheduleReasonText(payload.reason_code, t);
    const title =
      payload.outcome === "fired"
        ? t("schedule.toast.fired", { command })
        : payload.outcome === "failed"
          ? t(payload.reason_code === "delivery-unconfirmed" ? "schedule.toast.unconfirmed" : "schedule.toast.failed", { command })
          : t("schedule.toast.skipped", { command, reason: reason ?? t("schedule.reason.unknown") });
    const added = useNotificationStore.getState().push({
      // 멱등 키: 같은 예약의 같은 결과는 두 번 쌓이지 않는다.
      id: `schedule:${payload.schedule_id}:${payload.outcome}`,
      kind: "schedule",
      title: payload.outcome === "failed" ? title : command,
      detail: reason,
      at: new Date(payload.fired_at_ms).toISOString(),
      sessionId: payload.session_id,
      acknowledged: false,
    });
    if (added) {
      const message = payload.outcome === "failed" && payload.reason_code === "left-unsent"
        ? `${title} — ${reason}`
        : title;
      flashToast(message);
      maybeDesktopNotify(t("schedule.title"), message);
    }
  });
  return () => {
    stopTransport();
    subscription.dispose();
  };
}
