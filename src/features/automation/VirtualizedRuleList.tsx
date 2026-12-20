import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { AutomationRule } from "../../generated/AutomationRule";

const GAP = 6;
// 접힌 카드가 기준이다. 펼친 높이는 각 규칙을 실제로 측정해 덮어쓴다.
const ESTIMATED_HEIGHT = 56;
const INITIAL_COUNT = 12;
const OVERSCAN = 360;

type Range = { start: number; end: number };

export function VirtualizedRuleList({ id, rules, renderRule, focusRule, revealRuleId, label, hint, hintId }: {
  id?: string;
  rules: readonly AutomationRule[];
  renderRule: (rule: AutomationRule, index: number) => ReactNode;
  focusRule: (ruleId: string) => void;
  /** Mount a card for a jump whose focus is handled by the card itself. */
  revealRuleId?: string;
  label: string;
  hint: string;
  hintId: string;
}): JSX.Element {
  const listRef = useRef<HTMLUListElement>(null);
  const viewportRef = useRef<HTMLElement | null>(null);
  const resumeAfterScroll = useRef(false);
  const heights = useRef(new Map<string, number>());
  const [measureVersion, setMeasureVersion] = useState(0);
  const [range, setRange] = useState<Range>({ start: 0, end: Math.min(INITIAL_COUNT, rules.length) });
  // INITIAL_COUNT 이하면 가상화하지 않는다 — 모두 그려도 부담이 없고, 화면 밖 카드를 함께 여는
  // 흐름(줄별 검토를 여러 개 동시에 여는 경우)이 깨지지 않는다.
  const virtualize = rules.length > INITIAL_COUNT;
  const [pendingFocus, setPendingFocus] = useState<number | null>(null);
  const offsets = useMemo(() => {
    const values = [0];
    rules.forEach((rule, index) => {
      values.push(values[index] + (heights.current.get(rule.rule_id) ?? ESTIMATED_HEIGHT) + GAP);
    });
    return values;
  }, [rules, measureVersion]);

  const updateRange = useCallback(() => {
    const list = listRef.current;
    const viewport = viewportRef.current;
    if (!list || !viewport || !virtualize || !viewport.clientHeight) return;
    const viewportHeight = viewport.clientHeight;
    const visibleTop = viewport.getBoundingClientRect().top - list.getBoundingClientRect().top;
    let start = 0;
    while (start < rules.length - 1 && offsets[start + 1] < visibleTop - OVERSCAN) start += 1;
    let end = start + 1;
    const visibleBottom = visibleTop + viewportHeight + OVERSCAN;
    while (end < rules.length && offsets[end] < visibleBottom) end += 1;
    // 초점이 있는 행이 사라져도 현재 스크롤 위치에서 목록 탐색을 이어갈 수 있게 한다.
    const focused = document.activeElement?.closest(".automation-rule[aria-posinset]");
    if (focused && focused.parentElement === list) {
      const index = Number(focused.getAttribute("aria-posinset")) - 1;
      if (index < start || index >= end) {
        list.focus({ preventScroll: true });
        resumeAfterScroll.current = true;
      }
    }
    setRange(previous => previous.start === start && previous.end === end ? previous : { start, end });
  }, [offsets, rules.length, virtualize]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const column = list.closest<HTMLElement>(".automation-side");
    const body = list.closest<HTMLElement>(".automation-body");
    if (!column) return;
    // 한 열로 바뀌면 스크롤을 받는 요소도 열에서 본문으로 바뀐다.
    const onResize = () => {
      viewportRef.current = body && getComputedStyle(column).overflowY === "visible" ? body : column;
      updateRange();
    };
    column.addEventListener("scroll", updateRange, { passive: true });
    body?.addEventListener("scroll", updateRange, { passive: true });
    window.addEventListener("resize", onResize);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
    observer?.observe(column);
    if (body) observer?.observe(body);
    onResize();
    return () => {
      column.removeEventListener("scroll", updateRange);
      body?.removeEventListener("scroll", updateRange);
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
      viewportRef.current = null;
    };
  }, [updateRange]);

  const start = virtualize ? Math.min(range.start, Math.max(0, rules.length - 1)) : 0;
  const end = virtualize ? Math.min(rules.length, Math.max(start + 1, range.end)) : rules.length;

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const nodes = Array.from(list.querySelectorAll<HTMLElement>(".automation-rule"));
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(entries => {
      let changed = false;
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        const id = node.id.slice("automation-rule-".length);
        const height = node.getBoundingClientRect().height;
        if (height > 0 && heights.current.get(id) !== height) {
          heights.current.set(id, height);
          changed = true;
        }
      }
      if (changed) setMeasureVersion(value => value + 1);
    });
    let measured = false;
    for (const node of nodes) {
      const id = node.id.slice("automation-rule-".length);
      const height = node.getBoundingClientRect().height;
      if (height > 0 && heights.current.get(id) !== height) {
        heights.current.set(id, height);
        measured = true;
      }
      observer?.observe(node);
    }
    if (measured) setMeasureVersion(value => value + 1);
    return () => observer?.disconnect();
  }, [rules, start, end]);

  useLayoutEffect(() => {
    if (pendingFocus === null) return;
    if (pendingFocus >= rules.length) {
      setPendingFocus(null);
      return;
    }
    const rule = rules[pendingFocus];
    const status = listRef.current?.querySelector(`[data-rule-status="${rule.rule_id}"]`);
    if (status) {
      focusRule(rule.rule_id);
      setPendingFocus(null);
      return;
    }
    if (pendingFocus < start || pendingFocus >= end) {
      setRange({ start: Math.max(0, pendingFocus - 2), end: Math.min(rules.length, pendingFocus + 3) });
    }
  }, [pendingFocus, rules, start, end, focusRule]);

  const reveal = useCallback((bounded: number) => {
    if (bounded >= start && bounded < end) return;
    setRange({ start: Math.max(0, bounded - 2), end: Math.min(rules.length, bounded + 3) });
    const list = listRef.current;
    const viewport = viewportRef.current;
    if (list && viewport) {
      const listTop = list.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
      viewport.scrollTop = listTop + Math.max(0, offsets[bounded] - (viewport.clientHeight || 800) / 2);
    }
  }, [start, end, rules.length, offsets]);

  useLayoutEffect(() => {
    if (!revealRuleId) return;
    const index = rules.findIndex(rule => rule.rule_id === revealRuleId);
    if (index >= 0) reveal(index);
  }, [revealRuleId, rules, reveal]);

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key) || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (target !== event.currentTarget && !target.matches("[data-rule-status]")) return;
    event.preventDefault();
    event.stopPropagation();
    if (target === event.currentTarget && resumeAfterScroll.current && viewportRef.current &&
        (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const frame = viewportRef.current.getBoundingClientRect();
      const statuses = Array.from(target.querySelectorAll<HTMLElement>("[data-rule-status]"));
      if (event.key === "ArrowUp") statuses.reverse();
      const visible = statuses.find(status => {
        const rect = status.getBoundingClientRect();
        return rect.height > 0 && rect.top >= frame.top && rect.bottom <= frame.bottom;
      });
      if (visible?.dataset.ruleStatus) {
        focusRule(visible.dataset.ruleStatus);
        return;
      }
    }
    const current = rules.findIndex(rule => rule.rule_id === (document.activeElement as HTMLElement)?.dataset.ruleStatus);
    const next = event.key === "Home" ? 0
      : event.key === "End" ? rules.length - 1
        : event.key === "ArrowDown" ? Math.min(current + 1, rules.length - 1)
          : current < 0 ? rules.length - 1 : Math.max(0, current - 1);
    setPendingFocus(next);
    reveal(next);
  };

  const topHeight = start > 0 ? Math.max(0, offsets[start] - GAP) : 0;
  const bottomHeight = end < rules.length ? Math.max(0, offsets[rules.length] - offsets[end] - GAP) : 0;
  return (
    <>
      <span id={hintId} hidden>{hint}</span>
      <ul id={id} ref={listRef} className="automation-rules" tabIndex={0} aria-label={label}
        onBlur={() => { resumeAfterScroll.current = false; }}
        aria-describedby={hintId} aria-keyshortcuts="ArrowUp ArrowDown Home End" onKeyDown={onKeyDown}>
        {topHeight > 0 && <li className="automation-virtual-spacer" aria-hidden="true" style={{ height: topHeight }} />}
        {rules.slice(start, end).map((rule, offset) => {
          const index = start + offset;
          return <Fragment key={rule.rule_id}>{renderRule(rule, index)}</Fragment>;
        })}
        {bottomHeight > 0 && <li className="automation-virtual-spacer" aria-hidden="true" style={{ height: bottomHeight }} />}
      </ul>
    </>
  );
}
