import { create } from "zustand";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { placedTerminal } from "../notifications/terminalNames";
import { isTerminalModeReport, isTerminalReport } from "./broadcast";
import { listLeaves } from "./splitTree";

/**
 * 동시 입력 중 한 창의 입력 요청만 데몬이 거절했을 때: 그 창의 입력을 멈추고 알린다.
 *
 * 거절된 조각과 그 뒤에 줄 서 있던 입력은 버려지는데 창은 live로 남는다. 그대로 두면 다음 입력(Enter 포함)을
 * 다시 받아 그 창만 다른 창과 어긋난 명령줄을 실행한다. 그래서 사람이 그 창의 화면을 보고 "입력 다시 받기"를
 * 누를 때까지 그 창에는 친 글도, 붙여넣기도, 다른 창에서 배분되는 입력도 넣지 않는다. 모으지도 않는다 —
 * 모았다가 한꺼번에 넣으면 같은 일이 된다. 터미널이 프로그램에 돌려주는 자동 응답은 막지 않는다.
 *
 * 멈춤은 그 창의 "입력 다시 받기"로만 끝난다. 동시 입력을 꺼도 남는다 — 끄는 것은 그 창을 확인했다는 뜻이
 * 아니고, 어긋난 명령줄은 그대로 있다. 동시 입력 밖에서 거절된 창은 멈추지 않는다(예전 그대로).
 */

/**
 * 입력을 멈춘 창(viewId) → 그때의 세션. 같은 자리에 다른 세션이 오면 멈춤은 따라가지 않는다.
 * shortcut: 메모리에만 둔다 — 앱(페이지)을 다시 열면 멈춤이 사라지고, 멈춘 채 닫힌 창의 항목(문자열 둘)은 그때까지
 * 남는다. 다시 연 뒤에도 멈춰 있어야 하면 창 배치와 함께 저장하고 창을 닫을 때 지운다.
 */
export const useBroadcastHolds = create<{ held: ReadonlyMap<string, string> }>(() => ({ held: new Map() }));

export function inputHeld(viewId: string, sessionId: string | null | undefined): boolean {
  return sessionId != null && useBroadcastHolds.getState().held.get(viewId) === sessionId;
}

/** 사람이 그 창을 확인했다 — 다시 입력을 받는다. */
export function releaseInputHold(viewId: string): void {
  const held = new Map(useBroadcastHolds.getState().held);
  if (held.delete(viewId)) useBroadcastHolds.setState({ held });
}

/** 멈춘 창과 알림이 부르는 이름 — 명령 팔레트가 창마다 "입력 다시 받기"를 낸다. */
export function heldPanes(held: ReadonlyMap<string, string>): Array<{ viewId: string; sessionId: string; name: string }> {
  if (held.size === 0) return [];
  return Object.values(useWorkbenchStore.getState().panes).flatMap(({ viewId, sessionId, hostId, title }) =>
    sessionId != null && held.get(viewId) === sessionId
      ? [{ viewId, sessionId, name: placedTerminal(hostId, sessionId)?.name ?? title }] : []);
}

// Enter가 눌려 있는가(confirmInputHold) — 실행하는 쪽(팔레트의 run)은 어떤 키로 불렸는지 모른다.
let enterDown = false;
/** Enter를 떼기를 기다리는 확인 — 그동안 그 창에 닿는 반복 입력은 알림 없이 버린다. */
const confirming = new Set<string>();
if (typeof window !== "undefined") {
  window.addEventListener("keydown", (event) => { if (event.key === "Enter") enterDown = true; }, true);
  window.addEventListener("keyup", (event) => { if (event.key === "Enter") enterDown = false; }, true);
  window.addEventListener("blur", () => { enterDown = false; });
}

/**
 * 키보드로 실행되는 곳(명령 팔레트)의 확인: 그 창만 풀고 `then`을 부른다. Enter를 누르고 있으면 뗄 때 푼다 —
 * 누를 때 풀면 초점이 터미널로 돌아간 뒤의 반복 입력(길게 누름)이 방금 푼 셸에 Enter로 들어가 어긋난 명령줄을
 * 실행한다. 창을 벗어나 떼는 것을 못 보게 되면 그때 푼다(반복 입력도 이 창에 오지 않는다).
 */
export function confirmInputHold(viewId: string, then: () => void): void {
  if (confirming.has(viewId)) return;
  const release = () => {
    confirming.delete(viewId);
    releaseInputHold(viewId);
    then();
  };
  if (!enterDown) return release();
  const keyReleased = (event: Event) => {
    if (event.type === "keyup" && (event as KeyboardEvent).key !== "Enter") return;
    window.removeEventListener("keyup", keyReleased, true);
    window.removeEventListener("blur", keyReleased);
    release();
  };
  confirming.add(viewId);
  window.addEventListener("keyup", keyReleased, true);
  window.addEventListener("blur", keyReleased);
}

/**
 * 떠 있는 거절 알림과 거기 적힌 창. 한 번의 입력이 여러 창에서 거절되면 창마다 알림이 나와 서로를 덮고 마지막 창만
 * 남는다 — 알림이 떠 있는 동안 더 거절된 창은 같은 알림에 이어 적는다.
 */
let noticed: { message: string; views: string[] } | null = null;

/** 한 탭의 창들은 제목이 같은 일이 흔해(셸 이름) 알림이 부르는 이름("탭 · 제목 #n")으로 가린다. */
const heldNotice = (hostId: string | undefined, sessionId: string, title: string) =>
  t("terminal.input.broadcastHeld", { title: placedTerminal(hostId, sessionId)?.name ?? title });

/**
 * 데몬이 이 창의 입력 요청을 거절했다. 동시 입력을 함께 받는 창(동시 입력이 켜져 있고, 보이는 탭에 다른 창과
 * 같이 있다)이면 입력을 멈추고 알릴 문구를 돌려준다. 그런 창이 아니거나 이미 멈춘 창이면 null.
 */
export function broadcastDropNotice(viewId: string, sessionId: string): string | null {
  const { broadcastInput, tabs, activeTabId, panes } = useWorkbenchStore.getState();
  const tab = broadcastInput ? tabs.find(tab => tab.id === activeTabId) : undefined;
  if (tab?.kind !== "terminal" || !tab.root) return null;
  const leaves = listLeaves(tab.root);
  const pane = leaves.length > 1 ? leaves.map(leaf => panes[leaf.id]).find(pane => pane?.viewId === viewId) : undefined;
  if (pane?.sessionId !== sessionId || inputHeld(viewId, sessionId)) return null;
  useBroadcastHolds.setState(({ held }) => ({ held: new Map(held).set(viewId, sessionId) }));
  const views = noticed !== null && useWorkbenchStore.getState().toast === noticed.message ? [...noticed.views, viewId] : [viewId];
  // 그사이 확인한 창은 적지 않는다.
  const names = heldPanes(useBroadcastHolds.getState().held).filter(each => views.includes(each.viewId)).map(each => each.name);
  // shortcut: 여러 창도 한 창용 문장에 이름을 쉼표로 이어 적는다(영어는 "that pane" 단수 그대로), 어색하다는 말이 나오면 여러 창용 문구를 따로 둔다.
  const message = t("terminal.input.broadcastHeld", { title: names.join(", ") });
  noticed = { message, views };
  return message;
}

/**
 * 멈춘 창에 들어오려는 입력인가 — true면 보내지 말고 버린다. `data`는 터미널에서 나온 글(친 키·자동 응답)이고,
 * 붙여넣기는 생략한다. 막은 사실을 알리되, 같은 알림이 떠 있는 동안은 키마다 되풀이하지 않는다.
 */
export function withholdInput(
  viewId: string, sessionId: string | null | undefined, toast: (message: string) => void, data?: string,
): boolean {
  if (!inputHeld(viewId, sessionId)) return false;
  if (data !== undefined && (isTerminalReport(data) || isTerminalModeReport(data))) return false;
  if (confirming.has(viewId)) return true;
  const state = useWorkbenchStore.getState();
  const pane = Object.values(state.panes).find(pane => pane.viewId === viewId);
  const notice = heldNotice(pane?.hostId, sessionId as string, pane?.title ?? "");
  if (state.toast !== notice) toast(notice);
  return true;
}
