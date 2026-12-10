/**
 * 창 최대화(Cmd+Shift+Enter / Ctrl+Shift+Enter, 창 ⋯ 메뉴): 분할한 탭을 초점 창 하나로 채운다 — iTerm2의
 * "Maximize Active Pane", tmux의 zoom. 예전에는 여러 창으로 나눈 탭에서 한 창을 잠시 크게 볼 방법이 없어
 * 분할선을 끌어 넓혔다가 다시 맞춰야 했다.
 *
 * 다른 창은 탭을 바꿀 때처럼 화면에서만 빠진다(세션은 그대로 돌고, 그 PTY 크기도 바뀌지 않는다). 초점이
 * 다른 창으로 가면(분할·창 이동·탭 전환·닫기) 풀린다(SplitContainer) — 다시 돌아와도 저절로 커지지 않게.
 * 저장하지 않는다.
 */

import { create } from "zustand";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { findLeaf, leafCount } from "./splitTree";

export const useMaximizedPane = create<{ leafId: string | null }>(() => ({ leafId: null }));

/** 최대화돼 있으면 풀고, 아니면 그 창을 최대화한다 — 보고 있는 탭의 창이고 그 탭에 창이 둘 이상일 때만. */
export function toggleMaximizedPane(leafId: string | null): void {
  if (useMaximizedPane.getState().leafId !== null) {
    useMaximizedPane.setState({ leafId: null });
    return;
  }
  const state = useWorkbenchStore.getState();
  const tab = state.tabs.find((candidate) => candidate.id === state.activeTabId);
  if (!leafId || tab?.kind !== "terminal" || !tab.root || leafCount(tab.root) < 2 || !findLeaf(tab.root, leafId)) return;
  if (state.focusedLeafId !== leafId) state.focusPane(leafId);
  useMaximizedPane.setState({ leafId });
}
