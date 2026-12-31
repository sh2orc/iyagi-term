/**
 * 알림이 터미널을 부르는 이름.
 *
 * 이름은 탭에 놓인 자리로 센다("탭 · 제목 #n", automationForm.ts) — 화면에서 그 터미널을 찾는 이름이라, 같은 제목의
 * 터미널을 탭에서 빼면 남은 터미널의 번호가 당겨진다. 알림 제목은 온 때의 글로 굳으므로:
 * - 알림은 제목에 든 터미널을 따로 기억하고(`NotificationItem.terminal`), 알림 센터는 그 터미널의 지금 이름으로 고쳐
 *   보인다(`noticeTitle`) — 먼저 쌓인 알림의 "#n"이 다른 터미널을 가리키지 않는다.
 * - 탭에서 빠진 터미널은 빠지기 직전의 이름을 기억했다가 닫힘 표시를 붙여 부른다(`closedTerminalName`) — 먼저 쌓인
 *   알림도, 뒤늦게 온 알림(대상 종료 등)도 같은 이름이다. 자동 입력 화면의 규칙 카드와 기록도 뺀 대상을 이 이름으로 부른다.
 * - 제목이 남의 글인 알림(CLI 훅)은 이어진 터미널만 싣고(`linkedTerminal`), 알림 센터가 그 이름을 제목 앞에 붙인다.
 */
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta, type TabState } from "../../store/workbenchStore";
import { namedTerminals, terminalLabels } from "../automation/automationForm";
import { scopedSessionKey } from "../bridge/hostKeys";
import { listLeaves } from "../terminal/splitTree";
import type { NotificationItem } from "./notificationStore";

type Panes = Readonly<Record<string, PaneMeta>>;
/** 알림에 실어 두는, 제목에 든 터미널. */
export type NoticeTerminal = NonNullable<NotificationItem["terminal"]>;

/** 탭에 놓인 터미널 — 다른 호스트의 같은 세션 id와 섞이지 않게 호스트를 가린 세션 키(scopedSessionKey)로. */
const placed = (tabs: readonly TabState[], panes: Panes) => namedTerminals(tabs, panes).map((terminal) => ({
  ...terminal, sessionId: scopedSessionKey(panes[terminal.leafId]?.hostId, terminal.sessionId),
}));

/** 탭에 놓인 터미널의 이름 — 호스트를 가린 세션 키로 찾는다. */
export function terminalNames(tabs: readonly TabState[], panes: Panes): Map<string, string> {
  return terminalLabels(placed(tabs, panes));
}

// shortcut: 탭에서 빠진 터미널의 이름은 이 창이 떠 있는 동안 최근 200개만 기억한다, 알림을 앱을 다시 켠 뒤에도 남기게 되면 함께 저장한다.
const CLOSED_MAX = 200;
const closed = new Map<string, string>();

/**
 * 세션이 놓였던 pane이 사라졌거나 다른 세션을 받았는가. 제목·사용량 갱신마다 불리므로 바뀐 pane만 들여다보고
 * 이름은 만들지 않는다.
 */
function lostSession(before: Panes, after: Panes): boolean {
  for (const leafId in before) {
    const was = before[leafId], now = after[leafId];
    if (was === now) continue;
    const sessionId = was.sessionId;
    if (sessionId != null && now?.sessionId !== sessionId) return true;
  }
  return false;
}

/** 배치에서 빠진 자리가 있는가 — 바뀐 탭의 자리만 센다(분할 비율·탭 이름이 바뀔 때마다 불린다). */
function lostLeaf(before: readonly TabState[], after: readonly TabState[]): boolean {
  const kept = new Set<string>();
  for (const tab of after) {
    if (tab.kind === "terminal" && tab.root && !before.includes(tab)) for (const leaf of listLeaves(tab.root)) kept.add(leaf.id);
  }
  return before.some((tab) => tab.kind === "terminal" && tab.root !== null && !after.includes(tab)
    && listLeaves(tab.root).some((leaf) => !kept.has(leaf.id)));
}

// 탭에서 빠지는 순간(닫기·탭 닫기·그 자리에서 다른 세션으로 이어 열기)의 이름을 남긴다. 닫는 길이 여럿이라 한곳에서 본다.
// 빠진 것이 없으면 터미널 목록을 읽지 않는다 — 작업 공간이 바뀔 때마다 불린다.
useWorkbenchStore.subscribe((state, prev) => {
  const lost = (state.tabs !== prev.tabs && lostLeaf(prev.tabs, state.tabs))
    || (state.panes !== prev.panes && lostSession(prev.panes, state.panes));
  if (!lost) return;
  const now = new Set(placed(state.tabs, state.panes).map((terminal) => terminal.sessionId));
  for (const [key, name] of terminalLabels(placed(prev.tabs, prev.panes))) {
    if (now.has(key)) continue;
    closed.delete(key);
    closed.set(key, name);
    if (closed.size > CLOSED_MAX) closed.delete(closed.keys().next().value!);
  }
});

/** 탭에서 빠진 터미널의 이름 — 빠지기 직전의 이름에 닫힘 표시. 놓인 적이 없으면 null. */
// shortcut: 같은 자리에서 차례로 닫힌 두 터미널은 마지막 이름이 같다, 닫힌 터미널끼리도 가려야 하면 닫힌 시각을 붙인다.
export function closedTerminalName(key: string): string | null {
  const name = closed.get(key);
  return name === undefined ? null : t("terminal.closedName", { name });
}

/**
 * 제목이 남(CLI·데몬)의 글이라 터미널 이름이 들어 있지 않은 알림이 실어 둘 것 — 알림 센터가 이름을 제목 앞에 붙인다.
 * 이름을 지금 정하지 않는 까닭: 다시 켠 뒤 되살린 알림은 터미널이 탭에 놓이기 전에 온다.
 */
export function linkedTerminal(hostId: string | null | undefined, sessionId: string | null): NoticeTerminal | undefined {
  return sessionId === null ? undefined : { key: scopedSessionKey(hostId, sessionId), name: null };
}

/** 탭에 놓인 터미널의 지금 이름과 알림에 실어 둘 것. 놓여 있지 않으면 null. */
export function placedTerminal(hostId: string | null | undefined, sessionId: string): { name: string; terminal: NoticeTerminal } | null {
  const { tabs, panes } = useWorkbenchStore.getState();
  const key = scopedSessionKey(hostId, sessionId);
  const name = terminalNames(tabs, panes).get(key);
  return name === undefined ? null : { name, terminal: { key, name } };
}

/**
 * 알림 제목에 적을 터미널 이름. 놓여 있으면 지금 이름(알림 센터가 나중 이름으로 고치도록 `terminal`도 준다), 탭에서
 * 빠졌으면 닫힘 표시가 붙은 마지막 이름(더 바뀌지 않으므로 `terminal`은 없다), 놓인 적이 없으면 null.
 */
export function noticeTerminal(hostId: string | null | undefined, sessionId: string): { name: string; terminal?: NoticeTerminal } | null {
  const name = closedTerminalName(scopedSessionKey(hostId, sessionId));
  return placedTerminal(hostId, sessionId) ?? (name === null ? null : { name });
}

/**
 * 알림 제목을 그 터미널의 지금 이름으로 고친다 — 놓여 있으면 지금 이름, 탭에서 빠졌으면 닫힘 표시가 붙은 마지막 이름.
 * 제목에 이름이 없는 알림(`linkedTerminal`)은 이름을 앞에 붙인다. 터미널을 기억하지 않는 알림과, 지금 이름을 알 수
 * 없는(놓인 적이 없거나 기억에서 밀려난) 알림은 온 때의 제목 그대로다.
 */
export function noticeTitle(item: Pick<NotificationItem, "title" | "terminal">, names: ReadonlyMap<string, string>): string {
  const { title, terminal } = item;
  if (!terminal) return title;
  const name = names.get(terminal.key) ?? closedTerminalName(terminal.key);
  if (name == null) return title;
  if (terminal.name === null) return `${name} · ${title}`;
  const at = title.lastIndexOf(terminal.name);
  return name === terminal.name || at < 0 ? title : title.slice(0, at) + name + title.slice(at + terminal.name.length);
}

/** 테스트 사이에 기억을 비운다. */
export function resetTerminalNamesForTests(): void {
  closed.clear();
}
