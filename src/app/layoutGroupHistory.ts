import { useLayoutEffect, useMemo, useRef, type KeyboardEvent } from "react";
import type { SessionController } from "../features/terminal/sessionController";
import { listLeaves } from "../features/terminal/splitTree";
import { useWorkbenchStore, type PaneMeta, type TabState } from "../store/workbenchStore";

type Group = Extract<TabState, { kind: "terminal" }>;
type Name = Pick<Group, "title" | "titleEdited">;
type Deletion = { kind: "delete"; tab: Group; index: number; panes: PaneMeta[]; active: boolean; focus: string | null };
type Change =
  | { kind: "name"; id: string; before: Name; after: Name }
  | { kind: "order"; before: string[]; after: string[] }
  | Deletion;

const nameOf = ({ title, titleEdited }: Group): Name => ({ title, titleEdited });

// 편집기를 닫으면 이력도 버린다. 전체 워크벤치를 되감으면 그동안 바뀐 세션 상태까지 잃는다.
export function useLayoutGroupHistory(controller: SessionController, setMoveNotice: (notice: string) => void) {
  const restoreFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const target = restoreFocus.current;
    restoreFocus.current = null;
    if (!target?.isConnected || (document.activeElement !== document.body && document.activeElement !== target)) return;
    // 순서를 되돌려 반대쪽 끝에 닿으면 지금 쓸 수 있는 버튼에서 탐색을 이어간다.
    const next = target.matches(":disabled")
      ? target.closest(".layout-group-order")?.querySelector<HTMLElement>("button:enabled") : target;
    next?.focus();
    next?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  });
  const history = useMemo(() => {
    const undo: Change[] = [];
    const redo: Change[] = [];
    const deleting = new Map<string, { change: Deletion; redoOf?: Deletion }>();
    let replaying = false;
    let project = controller.projects?.id;

    function record(change: Change) {
      undo.push(change);
      if (undo.length > 50) undo.shift();
      redo.length = 0;
    }

    // 버튼과 드래그가 공유하는 store 변경을 한 번만 기록한다.
    const subscribe = () => useWorkbenchStore.subscribe((state, prev) => {
      if (project !== controller.projects?.id) {
        project = controller.projects?.id;
        undo.length = redo.length = 0;
        deleting.clear();
        return;
      }
      if (replaying || state.tabs === prev.tabs || state.page !== "layout") return;
      const { tabs } = state;
      if (tabs.length !== prev.tabs.length) {
        for (const [id, { change, redoOf }] of deleting) {
          if (prev.tabs.some(t => t.id === id) && !tabs.some(t => t.id === id)) {
            if (redoOf && redo.at(-1) === redoOf) {
              redo.pop();
              undo.push(change);
            } else record(change);
            deleting.delete(id);
            return;
          }
        }
        redo.length = 0;
        return;
      }
      if (tabs.some((tab, i) => tab.id !== prev.tabs[i].id)) {
        const old = new Set(prev.tabs);
        if (tabs.every(tab => old.has(tab))) {
          // 포인터로 끌면 그룹 버튼에 초점이 없을 수 있다.
          const active = document.activeElement;
          if (active === document.body || active?.id === "layout-editor-title") {
            document.querySelector<HTMLElement>(".layout-editor-page .layout-board")?.focus({ preventScroll: true });
          }
          record({ kind: "order", before: prev.tabs.map(t => t.id), after: tabs.map(t => t.id) });
        } else {
          undo.length = redo.length = 0;
        }
        return;
      }
      tabs.forEach((tab, i) => {
        const old = prev.tabs[i];
        if (tab.kind !== "terminal" || old.kind !== "terminal" || tab === old) return;
        // renameTab은 탭만 바꾼다. 초기 복원은 panes도 교체하며 저장된 titleEdited를 가져온다.
        if (state.panes === prev.panes && tab.titleEdited && tab.title !== old.title) {
          record({ kind: "name", id: tab.id, before: nameOf(old), after: nameOf(tab) });
        }
        if (redo.length && !deleting.has(tab.id) && old.root !== tab.root &&
            listLeaves(old.root).map(l => l.id).join() !== listLeaves(tab.root).map(l => l.id).join()) {
          redo.length = 0;
        }
      });
    });

    async function remove(id: string, redoOf?: Deletion) {
      const state = useWorkbenchStore.getState();
      const index = state.tabs.findIndex(tab => tab.id === id);
      const tab = state.tabs[index];
      if (tab?.kind !== "terminal" || deleting.has(id) || replaying) return;
      // ungroupTab은 창을 하나씩 분리한다. 마지막 탭 제거가 성공해야 이력을 남긴다.
      const change: Deletion = {
        kind: "delete", tab, index, panes: listLeaves(tab.root).map(leaf => state.panes[leaf.id]),
        active: state.activeTabId === id, focus: state.focusedLeafId,
      };
      deleting.set(id, { change, redoOf });
      try {
        await controller.ungroupTab(id);
      } finally {
        if (deleting.get(id)?.change === change) deleting.delete(id);
      }
    }

    function replay(forward: boolean, target: HTMLElement) {
      const from = forward ? redo : undo;
      const change = from.at(-1);
      if (!change || replaying || deleting.size) return;
      if (forward && change.kind === "delete") {
        void remove(change.tab.id, change);
        return;
      }
      const { tabs } = useWorkbenchStore.getState();
      replaying = true;
      try {
        if (change.kind === "name") {
          const name = forward ? change.after : change.before;
          useWorkbenchStore.setState({ tabs: tabs.map(tab =>
            tab.id === change.id && tab.kind === "terminal" ? { ...tab, ...name } : tab) });
        } else if (change.kind === "order") {
          restoreFocus.current = target;
          const byId = new Map(tabs.map(tab => [tab.id, tab]));
          const order = (forward ? change.after : change.before).filter(id => byId.has(id));
          const ids = new Set(order);
          let i = 0;
          useWorkbenchStore.setState({ tabs: tabs.map(tab => ids.has(tab.id) ? byId.get(order[i++])! : tab) });
        } else if (!controller.restoreLayoutGroup(change)) return;
        setMoveNotice("");
        from.pop();
        (forward ? undo : redo).push(change);
      } finally {
        replaying = false;
      }
    }

    function onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey ||
          !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "z") return;
      const target = event.target as HTMLElement;
      if (target.isContentEditable || target.closest("input, textarea, select, [role=textbox]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) replay(event.shiftKey, target);
    }
    return { subscribe, remove, onKeyDown };
  }, [controller, setMoveNotice]);
  useLayoutEffect(history.subscribe, [history]);
  return history;
}
