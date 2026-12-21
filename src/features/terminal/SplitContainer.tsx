/**
 * SplitContainer: recursive SplitNode rendering with 4px dividers
 * (04-ui.md §2).
 *
 * Divider contract:
 * - role="separator", aria-orientation, aria-valuenow/min/max(비율 %),
 *   keyboard focusable — arrow keys adjust 2%(Shift 10%).
 * - Pointer capture drag with release/cancel cleanup, resize cursor per
 *   axis, rAF-throttled visual updates.
 * - 더블클릭하거나 Enter를 누르면 그 divider가 속한 축 그룹 비율을 균등으로 되돌린다
 *   (분할 직후와 같은 기준 — splitTree.balanceAxisGroup).
 * - Ratio clamp uses recursive leaf minimums only.
 */

import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useShallow } from "zustand/react/shallow";
import {
  DIVIDER_PX,
  DIVIDER_STEP,
  DIVIDER_STEP_LARGE,
  adjustRatio,
  clampRatio,
  dividerRange,
  findLeaf,
  leafCount,
  listLeaves,
  minSize,
  type SplitNode,
} from "./splitTree";
import { TerminalPane } from "./TerminalPane";
import { useMaximizedPane } from "./paneMaximize";
import { activitySessionKey, setVisibleOutputSessions } from "./activity";
import "./paneMaximize.css";
import "./splitFocus.css";

export const SplitContainer = memo(function SplitContainer(props: { tabId: string }): JSX.Element | null {
  // mission/agent-view 탭에는 root가 없다(05 §2 kind guard) — 렌더 자체가
  // 일어나지 않지만, 저장 파일이나 상태 이행 중 만나도 안전해야 한다.
  const root = useWorkbenchStore((s) => {
    const tab = s.tabs.find((t) => t.id === props.tabId);
    return tab?.kind === "terminal" ? tab.root : null;
  });
  const focusedLeafId = useWorkbenchStore((s) => s.focusedLeafId);
  const maximized = useMaximizedPane((s) => s.leafId);
  // 초점이 다른 창으로 가면 최대화를 푼다(paneMaximize.ts).
  useEffect(() => {
    if (maximized !== null && maximized !== focusedLeafId) useMaximizedPane.setState({ leafId: null });
  }, [maximized, focusedLeafId]);
  const maximizedLeaf = maximized !== null && maximized === focusedLeafId ? findLeaf(root, maximized) : null;
  const onlyLeafId = maximizedLeaf?.id ?? null;
  const visibleSessions = useWorkbenchStore(useShallow((state) => {
    if (!root) return [];
    // 대화상자가 워크벤치를 덮고 있는 동안은 터미널을 보는 사람이 없다 — 통합 관제의 카드가 그 출력을 '새 출력'으로 본다.
    if (state.modal) return [];
    return listLeaves(root)
      .filter(leaf => onlyLeafId === null || leaf.id === onlyLeafId)
      .map(leaf => {
        const pane = state.panes[leaf.id];
        const sessionId = pane?.sessionId ?? (leaf.kind === "leaf" ? leaf.session_id : null);
        return sessionId ? activitySessionKey(pane?.hostId, sessionId) : null;
      })
      .filter((id): id is string => typeof id === "string");
  }));
  useEffect(() => {
    const sync = () => setVisibleOutputSessions(document.hidden ? [] : visibleSessions);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      setVisibleOutputSessions([]);
    };
  }, [visibleSessions]);
  if (!root) return null;
  // 최대화한 창이 이 탭의 초점 창이면 그 창 하나로 채운다 — 나머지는 탭을 바꿀 때처럼 내린다.
  const paneCount = onlyLeafId ? leafCount(root) : 1;
  const minimum = minSize(maximizedLeaf ?? root);
  return (
    <div className="split-root" style={{ minWidth: minimum.width, minHeight: minimum.height }}>
      {paneCount > 1 ? <TerminalPane leafId={maximized!} maximizedOf={paneCount} /> : <NodeView node={root} />}
    </div>
  );
});

const NodeView = memo(function SplitNodeView(props: { node: SplitNode }): JSX.Element {
  const { node } = props;
  const tabId = useWorkbenchStore((s) => s.activeTabId);
  const setRatio = useWorkbenchStore((s) => s.setRatio);
  const balanceRatios = useWorkbenchStore((s) => s.balanceRatios);
  const boxRef = useRef<HTMLDivElement>(null);

  if (node.kind === "leaf") {
    return <TerminalPane leafId={node.id} />;
  }

  const firstMin = minSize(node.first);
  const secondMin = minSize(node.second);
  const firstGrow = Math.max(1, Math.round(node.ratio * 10000));
  const secondGrow = Math.max(1, Math.round((1 - node.ratio) * 10000));

  const measureParent = () => {
    const rect = boxRef.current?.getBoundingClientRect();
    return { width: rect?.width ?? 0, height: rect?.height ?? 0 };
  };

  const commitRatio = (proposed: number) => {
    const size = measureParent();
    const next = clampRatio(node, size, proposed);
    if (tabId && next !== clampRatio(node, size, node.ratio)) setRatio(tabId, node.id, next);
  };

  // 같은 축 그룹 안에서만 경계선을 균등 비율로 되돌린다.
  const resetRatio = () => {
    if (tabId) balanceRatios(tabId, node.id);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      resetRatio();
      return;
    }
    // Alt+좌우는 브라우저 방문 기록 이동에, Cmd·Ctrl+방향키는 창 이동에 맡긴다.
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const horizontalKeys = node.axis === "row"; // 세로 분할선 → 좌우 조작
    const step = event.shiftKey ? DIVIDER_STEP_LARGE : DIVIDER_STEP;
    let delta = 0;
    if (horizontalKeys && event.key === "ArrowLeft") delta = -step;
    else if (horizontalKeys && event.key === "ArrowRight") delta = step;
    else if (!horizontalKeys && event.key === "ArrowUp") delta = -step;
    else if (!horizontalKeys && event.key === "ArrowDown") delta = step;
    else return;
    event.preventDefault();
    event.stopPropagation();
    commitRatio(adjustRatio(node, measureParent(), delta));
  };

  return (
    <div ref={boxRef} className={`split split-${node.axis}`}>
      <div className="pane-slot" style={{ flexGrow: firstGrow, minWidth: firstMin.width, minHeight: firstMin.height }}>
        <NodeView node={node.first} />
      </div>
      <Divider
        key={JSON.stringify([tabId, node.id])}
        axis={node.axis}
        ratio={node.ratio}
        minFirst={node.axis === "row" ? firstMin.width : firstMin.height}
        minSecond={node.axis === "row" ? secondMin.width : secondMin.height}
        onCommit={commitRatio}
        onCancel={(original) => {
          if (tabId) setRatio(tabId, node.id, original);
        }}
        onReset={resetRatio}
        onKeyDown={onKeyDown}
      />
      <div className="pane-slot" style={{ flexGrow: secondGrow, minWidth: secondMin.width, minHeight: secondMin.height }}>
        <NodeView node={node.second} />
      </div>
    </div>
  );
});

interface DividerProps {
  axis: "row" | "column";
  ratio: number;
  minFirst: number;
  minSecond: number;
  onCommit: (proposed: number) => void;
  onCancel: (original: number) => void;
  /** 축 그룹 균등 재조정. */
  onReset: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

function Divider(props: DividerProps): JSX.Element {
  const { axis, ratio, minFirst, minSecond, onCommit, onCancel, onReset, onKeyDown } = props;
  const { t } = useI18n();
  const dividerRef = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  useEffect(() => {
    const parent = dividerRef.current?.parentElement;
    if (!parent || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setAvailable((axis === "row" ? width : height) - DIVIDER_PX);
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, [axis]);

  const { lower, upper, current } = dividerRange(available, minFirst, minSecond, ratio);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startRatio: number;
    originalRatio: number;
    removeEscapeListener: () => void;
  } | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    pendingRef.current = null;
    dragRef.current?.removeEscapeListener();
    dragRef.current = null;
  }, []);

  const scheduleCommit = useCallback(
    (proposed: number) => {
      pendingRef.current = proposed;
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const value = pendingRef.current;
        pendingRef.current = null;
        if (value !== null) onCommit(value);
      });
    },
    [onCommit],
  );

  const pointerRatio = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return null;
    const box = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!box) return null;
    const total = (axis === "row" ? box.width : box.height) - DIVIDER_PX;
    if (total <= 0) return null;
    const deltaPx = axis === "row" ? event.clientX - drag.startX : event.clientY - drag.startY;
    return drag.startRatio + deltaPx / total;
  }, [axis]);

  const finishDrag = useCallback((target: HTMLDivElement, cancelled: boolean, released: number | null) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    drag.removeEscapeListener();
    try {
      if (target.hasPointerCapture(drag.pointerId)) target.releasePointerCapture(drag.pointerId);
    } catch {
      // capture가 이미 풀린 경우 무시.
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const value = released ?? pendingRef.current;
    pendingRef.current = null;
    // 취소하면 최소 크기 제약을 적용하기 전의 저장 비율로 되돌린다.
    if (cancelled) onCancel(drag.originalRatio);
    else if (value !== null) onCommit(value);
  }, [onCancel, onCommit]);

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    // 놓은 지점까지 이동 이벤트가 오지 않을 수 있다. 취소·캡처 해제 좌표는 사용하지 않는다.
    const released = event.type === "pointerup" ? pointerRatio(event) : null;
    finishDrag(event.currentTarget, event.type === "pointercancel", released);
  };

  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    // pointerup에서 drag가 이미 정리되므로 여기서는 재조정만 요청한다.
    onReset();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // 마우스와 펜은 동시에 각각 기본 포인터가 될 수 있다.
    if (dragRef.current || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const box = target.parentElement!.getBoundingClientRect();
    const total = (axis === "row" ? box.width : box.height) - DIVIDER_PX;
    // 드래그 중에도 키보드 초점은 터미널에 남으므로 Esc가 셸에 전달되기 전에 취소한다.
    const onEscape = (key: KeyboardEvent) => {
      if (key.key !== "Escape" || key.isComposing || key.keyCode === 229 ||
          key.altKey || key.ctrlKey || key.metaKey || key.shiftKey || key.defaultPrevented) return;
      key.preventDefault();
      key.stopPropagation();
      finishDrag(target, true, null);
    };
    window.addEventListener("keydown", onEscape, true);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startRatio: dividerRange(total, minFirst, minSecond, ratio).current,
      originalRatio: ratio,
      removeEscapeListener: () => window.removeEventListener("keydown", onEscape, true),
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const next = pointerRatio(event);
    if (next !== null) scheduleCommit(next);
  };

  return (
    <div
      ref={dividerRef}
      role="separator"
      tabIndex={0}
      className={`divider divider-${axis}`}
      aria-orientation={axis === "row" ? "vertical" : "horizontal"}
      aria-label={t(axis === "row" ? "terminal.divider.row" : "terminal.divider.column")}
      aria-valuemin={Math.round(lower * 100)}
      aria-valuemax={Math.round(upper * 100)}
      aria-valuenow={Math.round(current * 100)}
      aria-keyshortcuts="Enter"
      title={t("terminal.divider.reset")}
      data-min-first={minFirst}
      data-min-second={minSecond}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
    />
  );
}
