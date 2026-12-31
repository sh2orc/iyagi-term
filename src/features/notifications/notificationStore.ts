/**
 * 알림센터 스토어(SOTA_GAP_REVIEW W1-5, 최소 버전).
 *
 * - 항목은 유계(100개)이고 id로 멱등 dedup된다 — hook 재시도·이벤트
 *   재전송이 같은 알림을 두 번 쌓지 않는다.
 * - 조용한 신호 우선(§2.1): 여기 쌓이는 것 자체는 방해하지 않는다.
 *   소리는 없고, 데스크톱 알림은 "창이 숨겨져 있을 때 + 개입 요청"만.
 * - 터미널 출력·환경 변수는 절대 들어오지 않는다(제목·근거 문자열만).
 */

import { create } from "zustand";
import type { AutomationChange } from "../../generated/AutomationChange";

/**
 * 알림 종류. "resource"는 자원 가드가 스스로 작업을 일시정지했다는 알림이다(08 §5) —
 * 알림 패널이 그 자리에서 "재개"·"보호"를 고르게 한다. "schedule"/"auto-continue"는
 * 예약 명령·네트워크 회복 자동 continue의 결과 알림이고, "automation"은 자동 입력
 * 규칙이 보류·멈춤·실패·끝난 알림이다.
 */
export type NotificationKind =
  | "intervention"
  | "workload-finished"
  | "mission"
  | "schedule"
  | "auto-continue"
  | "handoff"
  | "automation"
  | "resource";

export interface NotificationItem {
  /** 멱등 키(개입: report_id / 완료: workload id + 종료 상태). */
  id: string;
  kind: NotificationKind;
  title: string;
  detail: string | null;
  /** ISO 문자열(데몬 reported_at 또는 로컬 생성 시각). */
  at: string;
  /** 연결할 수 있는 세션(있으면). 클릭 시 해당 pane으로 이동한다. */
  sessionId: string | null;
  /**
   * 제목에 든 터미널 — `key`는 호스트를 가린 세션 키, `name`은 알림이 온 때의 이름(제목 안의 그 글자). 이름의 순번은
   * 탭에 놓인 자리로 세어 같은 제목의 터미널을 닫으면 바뀐다 — 알림 센터가 그 터미널의 지금 이름으로 고쳐 보이고,
   * 탭에서 빠졌으면 닫힘 표시를 붙인다(terminalNames.ts). 갈 곳을 정하는 sessionId와는 따로다.
   * CLI·데몬이 쓴 제목(훅 알림)에는 터미널 이름이 없다 — `name`이 null이고, 알림 센터가 이름을 제목 앞에 붙인다.
   */
  terminal?: { key: string; name: string | null };
  /** 개입 종류(permission/question/stop/notification) — 라벨용. */
  interventionKind?: string;
  /** CLI가 분류한 알림 종류 원문(예: Claude의 quota_auto_resume_stale) — 액션 노출 판정용. */
  notificationType?: string | null;
  /** AI 작업 알림(kind "mission")의 작업 id — 클릭하면 그 작업 탭을 연다. */
  missionId?: string;
  /** AI 작업 알림의 사건 종류(결정 필요·확정 대기·실패·결정 답변 전달 실패) — 라벨·이동용. */
  missionEvent?: "decision" | "acceptance" | "failed" | "deliveryFailed";
  /** 전달 실패 알림이 가리키는 결정 답변 메시지 — 누르면 대화의 그 카드로 간다. */
  messageId?: string;
  /** 자원 알림(kind "resource")의 작업 id — "재개"·"보호"가 이 작업에 간다. */
  workloadId?: string;
  /** 자원·작업 종료 알림이 발생한 호스트. 예전 로컬 알림은 생략한다. */
  hostId?: string;
  /** 자동 입력 초안이 그 터미널에 보낼 글 그대로 — "초안 복사"가 이 글만 복사한다. */
  /** 자동 입력 초안의 규칙 — 신선도 확인과 대상별 재생성에 쓴다. */
  automationRuleId?: string;
  draftText?: string;
  /** 자동 입력 알림의 사건 종류(실패·멈춤·끝 등) — 토스트가 사라진 뒤에도 행에서 구분한다. */
  automationChange?: AutomationChange | "not_run";
  /** 사용자가 확인했는지(패널 열람·항목 클릭). */
  acknowledged: boolean;
  /** 이력에서 복원한 알림은 미읽음이어도 새 도착으로 공지하지 않는다. */
  restored?: boolean;
  /**
   * 개입 요청이 그 터미널의 탭에 "확인 필요" 배지를 띄우는가 — 그 탭에 가면(항목을 눌러 가도) 꺼진다.
   * 벨을 열어 목록만 본 것(acknowledged)으로는 꺼지지 않는다.
   */
  awaitingVisit?: boolean;
  /**
   * 에이전트가 답을 기다린다고 스스로 알린 상태(waiting)로 올린 항목 — 답을 받으면 false가 된다. 참인 동안에는
   * 같은 기다림을 훅이나 자동 입력 보류가 또 알리지 않는다(isAwaitingAnswer).
   */
  awaitingAnswer?: boolean;
}

const MAX_ITEMS = 100;
const UNREAD_KEY = "iyagi.notifications.unread.v1";

// 데몬이 다시 제공하는 로컬 보고만 대상으로 한다. 기록이 없는 과거 항목은 종전처럼 읽음이다.
function unreadReportIds(): Set<string> {
  const raw = localStorage.getItem(UNREAD_KEY);
  if (!raw) return new Set();
  try {
    const ids: unknown = JSON.parse(raw);
    return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === "string").slice(-MAX_ITEMS) : []);
  } catch { return new Set(); }
}

export function restoredUnreadReports(): Set<string> {
  let ids: Set<string>;
  try { ids = unreadReportIds(); } catch { ids = new Set(); }
  for (const [id, unread] of useNotificationStore.getState().pendingRead ?? []) {
    if (unread) ids.add(id);
    else ids.delete(id);
  }
  return ids;
}

function saveUnread(pending: Map<string, boolean> | null, items: NotificationItem[], unread: boolean) {
  const changes = new Map(pending);
  for (const item of items) {
    if (item.kind === "intervention" && item.hostId === "local" && !item.acknowledged) {
      changes.set(item.id, unread);
    }
  }
  if (!changes.size) return null;
  try {
    const ids = unreadReportIds();
    for (const [id, value] of changes) {
      if (value) ids.add(id);
      else ids.delete(id);
    }
    localStorage.setItem(UNREAD_KEY, JSON.stringify([...ids].slice(-MAX_ITEMS)));
    return null;
  } catch {
    return new Map([...changes].slice(-MAX_ITEMS));
  }
}

function needsResponse(item: NotificationItem): boolean {
  if (item.kind !== "intervention" || item.sessionId === null) return false;
  return item.awaitingAnswer === true || (item.awaitingVisit === true &&
    (item.interventionKind === "permission" || item.interventionKind === "question" || item.interventionKind === "auth"));
}

interface NotificationState {
  pendingRead: Map<string, boolean> | null;
  retryReadSave(): void;
  items: NotificationItem[];
  history: { owner: symbol; status: "loading" | "failed" } | null;
  /** 상단 바 벨의 패널이 열려 있는가 — 벨과 메뉴 막대의 "알림"(04-ui §3-2)이 같은 패널을 연다. */
  panelOpen: boolean;
  /** 같은 id면 무시(멱등). 최신이 앞. */
  push(item: NotificationItem): boolean;
  finishHistory(owner: symbol, newestFirst: NotificationItem[]): void;
  acknowledge(id: string): void;
  acknowledgeAll(): void;
  /** 이 세션들의 탭에 왔다 — 그 개입 요청의 탭 배지를 끈다. */
  visitSessions(sessionIds: readonly (string | null | undefined)[]): void;
  /** 이 세션의 에이전트가 답을 받았다 — 탭에 오지 않고 답했어도(휴대폰 등) 그 기다림의 탭 배지를 끈다. */
  answered(sessionId: string): void;
  remove(id: string): void;
  clear(): void;
  /**
   * 패널 열기/닫기. 열면 전부 읽음 처리하고 데스크톱 알림 권한을 묻는다 — 벨·메뉴 클릭은 명시적
   * 상호작용이다(§2.1: 조용한 신호 우선, 요청 없이 알림을 시도하지 않는다).
   */
  setPanelOpen(open: boolean): void;
}

export const useNotificationStore = create<NotificationState>((set, get) => ({
  pendingRead: null,
  retryReadSave: () => set({ pendingRead: saveUnread(get().pendingRead, [], false) }),
  items: [],
  history: null,
  panelOpen: false,
  setPanelOpen: (open) => {
    if (open === get().panelOpen) return;
    set({ panelOpen: open });
    if (open) {
      get().acknowledgeAll();
      requestDesktopPermission();
    }
  },
  finishHistory: (owner, newestFirst) => {
    const { history, items } = get();
    if (history?.owner !== owner) return;
    // 조회 중 도착한 실시간 항목을 앞에 두고 이력과 로딩 완료를 한 번에 알린다.
    const ids = new Set(items.map(item => item.id));
    const added: NotificationItem[] = [];
    for (const item of newestFirst) {
      if (items.length + added.length >= MAX_ITEMS) break;
      if (ids.has(item.id)) continue;
      ids.add(item.id);
      added.push(item);
    }
    set({ history: null, items: added.length ? [...items, ...added] : items });
  },
  push: (item) => {
    const { items } = get();
    if (items.some((existing) => existing.id === item.id)) return false;
    // 복원되는 개입 알림은 최신순으로 들어온다. 조회 중 받은 실시간 알림 뒤에만 채운다.
    if (item.kind === "intervention" && (item.restored || item.acknowledged)) {
      if (items.length >= MAX_ITEMS) return false;
      set({ items: [...items, item] });
      return true;
    }
    const next = [item, ...items];
    if (next.length > MAX_ITEMS) {
      // 가장 오래된 일반 알림부터 비운다. 기존 항목이 모두 요청이면 종전처럼 가장 오래된 것을 비운다.
      let index = next.length - 1;
      while (index > 0 && needsResponse(next[index])) index--;
      next.splice(index || next.length - 1, 1);
    }
    set({ items: next, pendingRead: saveUnread(get().pendingRead, [item], true) });
    return true;
  },
  acknowledge: (id) =>
    set((s) => ({
      pendingRead: saveUnread(s.pendingRead, s.items.filter(item => item.id === id), false),
      items: s.items.map((item) => (item.id === id ? { ...item, acknowledged: true } : item)),
    })),
  acknowledgeAll: () =>
    set((s) => ({
      pendingRead: saveUnread(s.pendingRead, s.items, false),
      items: s.items.map((item) => ({ ...item, acknowledged: true })),
    })),
  visitSessions: (sessionIds) => {
    const ids = new Set(sessionIds);
    const visited = (item: NotificationItem) => item.awaitingVisit === true && ids.has(item.sessionId);
    if (!get().items.some(visited)) return;
    set((s) => ({ items: s.items.map((item) => (visited(item) ? { ...item, awaitingVisit: false } : item)) }));
  },
  answered: (sessionId) => {
    if (!isAwaitingAnswer(sessionId)) return;
    set((s) => ({
      items: s.items.map((item) =>
        item.sessionId === sessionId && item.awaitingAnswer ? { ...item, awaitingAnswer: false, awaitingVisit: false } : item),
    }));
  },
  remove: (id) => set(state => ({
    pendingRead: saveUnread(state.pendingRead, state.items.filter(item => item.id === id), false),
    items: state.items.filter(item => item.id !== id),
  })),
  clear: () => set({ items: [], pendingRead: saveUnread(get().pendingRead, get().items, false) }),
}));

/** 이 세션의 에이전트가 답을 기다린다고 이미 알렸고 아직 답을 받지 못했는가. */
export function isAwaitingAnswer(sessionId: string | null | undefined): boolean {
  return sessionId != null && useNotificationStore.getState().items.some((item) => item.sessionId === sessionId && item.awaitingAnswer === true);
}

export function selectUnreadCount(items: NotificationItem[]): number {
  return items.filter((item) => !item.acknowledged).length;
}

/**
 * 아직 와 보지 않은 확인 요청(탭 배지와 같은 기준) 가운데 가장 오래 기다린 것의 세션 — 그 터미널이
 * 열려 있는 것만(`hasPane`). 없으면 null. 항목은 최신이 앞이다.
 */
export function oldestAwaitingSession(
  items: readonly NotificationItem[],
  hasPane: (sessionId: string) => boolean,
): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const { kind, awaitingVisit, sessionId } = items[index];
    if (kind === "intervention" && awaitingVisit && sessionId !== null && hasPane(sessionId)) return sessionId;
  }
  return null;
}

/** 개입 요청(kind별 문구용 라벨 — i18n 키를 반환한다). */
export function interventionKindKey(kind: string): string {
  switch (kind) {
    case "permission":
      return "notifications.kind.permission";
    case "question":
      return "notifications.kind.question";
    case "auth":
      return "notifications.kind.auth";
    case "stop":
      return "notifications.kind.stop";
    default:
      return "notifications.kind.notification";
  }
}

/**
 * 데스크톱 알림 게이트(§2.1: 비포커스 + 개입 요청 조건부, 소리 없음).
 * 권한이 없거나 webview가 지원하지 않으면 조용히 건너뛴다.
 */
/** 벨 클릭 등 명시적 상호작용에서만 부른다 — 권한 프롬프트의 주체가
 * 사용자 행동이어야 하기 때문이다. 미지원 환경은 조용히 건너뛴다. */
export function requestDesktopPermission(): void {
  try {
    const ctor = (globalThis as { Notification?: typeof Notification }).Notification;
    if (!ctor || ctor.permission !== "default") return;
    void ctor.requestPermission().catch(() => undefined);
  } catch {
    // 권한 채널 실패는 알림센터 항목으로 충분하다.
  }
}

// 한 데몬의 방송을 탭마다 받는다. 각 탭의 알림 센터는 유지하고 OS 알림만 공유한다.
const DESKTOP_CLAIMS = "iyagi.desktop-notices.v1";
// 공유 저장소에 쓰지 못한 경우에도 이 창에서 성공한 알림은 반복하지 않는다.
let unsavedClaims: string[] = [];

function previousClaims(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(DESKTOP_CLAIMS) ?? "[]");
    if (Array.isArray(saved)) return saved.filter(entry => typeof entry === "string");
  } catch {
    // 저장소가 차단된 창에서는 브라우저의 알림 tag로 대체한다.
  }
  return [];
}

// WebKit에서는 잠금을 넘겨받은 탭이 아직 이전 localStorage 값을 볼 수 있다.
// 같은 읽기/쓰기 트랜잭션에서 중복을 확인하고 표시한 ID만 기록한다.
async function notifyOnce(id: string, show: () => boolean): Promise<void> {
  let db: IDBDatabase | undefined;
  let displayed: string[] | undefined;
  function claim(recent: string[]) {
    if (recent.includes(id) || unsavedClaims.includes(id) || !show()) return;
    displayed = [...recent.slice(-999), id];
  }
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(DESKTOP_CLAIMS, 1);
      open.onupgradeneeded = () => open.result.createObjectStore("claims");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction("claims", "readwrite");
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const store = tx.objectStore("claims");
      const read = store.get("recent");
      read.onsuccess = () => {
        claim(Array.isArray(read.result) ? read.result : previousClaims());
        if (displayed) store.put(displayed, "recent");
      };
    });
    return;
  } catch {
    // 저장 실패 후 같은 요청에서 OS 알림을 두 번 띄우지 않는다.
    if (!displayed) claim(previousClaims());
  } finally {
    db?.close();
  }
  try {
    if (displayed) localStorage.setItem(DESKTOP_CLAIMS, JSON.stringify(displayed));
  } catch {
    unsavedClaims = [...unsavedClaims.slice(-999), id];
  }
}

async function notifyWithLock(id: string, show: () => boolean): Promise<void> {
  let started = false;
  try {
    await navigator.locks.request(DESKTOP_CLAIMS, () => {
      started = true;
      return notifyOnce(id, show);
    });
  } catch {
    // 잠금 자체가 거절되면 IndexedDB 트랜잭션으로 중복을 확인한다.
    // 이미 표시를 시도한 콜백의 실패로 같은 요청을 반복하지 않는다.
    if (!started) await notifyOnce(id, show);
  }
}

export function maybeDesktopNotify(title: string, body: string, eventId?: string): void {
  try {
    const ctor = (globalThis as { Notification?: typeof Notification }).Notification;
    const eligible = () => (typeof document === "undefined" || document.hidden !== false) && ctor?.permission === "granted";
    if (!ctor || !eligible()) return;
    const show = () => {
      // 잠금을 기다리는 동안 창이 보이게 되면 다른 숨은 탭이 알릴 수 있게 한다.
      if (!eligible()) return false;
      try {
        new ctor(title, { body, silent: true, ...(eventId && { tag: eventId }) });
        return true;
      } catch {
        return false;
      }
    };
    if (eventId && typeof navigator !== "undefined" && "locks" in navigator) {
      // 조회·표시·기록을 같은 배타 잠금 안에서 끝낸다. 표시 실패는 다음 탭을 막지 않는다.
      void notifyWithLock(eventId, show).catch(() => undefined);
    } else {
      show();
    }
  } catch {
    // 알림 채널 실패는 알림센터 항목으로 충분하다.
  }
}
