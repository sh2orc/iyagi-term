import { memo, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { useI18n } from "../../i18n";
import { missionTitleIds } from "./labels";
import type { RoomView } from "./roomViewStorage";
import type { RoomViewAttention } from "./useRoomViewAttention";
import { FleetBatchButton } from "./FleetBatchButton";
import { attentionDirectory, attentionLabels as labels, attentionSteps, attentionVersion, countReviewed, isReviewed,
  type AttentionMarks, type AttentionPosition, type AttentionRoom, type Reason } from "./attentionDirectory";

export type StepAttention = (direction: -1 | 1, focusReview?: boolean) => boolean;
type LocateRoom = (id: string, focusReview?: boolean) => void;
type MarkRoom = (id: string, version?: string) => void;
const reasons = Object.keys(labels) as Reason[];
const pageSize = 6;

export function navigateAttention(event: KeyboardEvent<HTMLElement>, step: StepAttention | null) {
  if (!step || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  if (event.key !== "[" && event.key !== "]") return;
  const review = event.target instanceof HTMLButtonElement && event.target.dataset.roomReviewId !== undefined;
  if (event.repeat || step(event.key === "]" ? 1 : -1, review)) event.preventDefault();
}

function QuickAttention({ items, cursor, marks, unreviewedOnly, count, locate, step }: {
  items: AttentionRoom[];
  cursor?: string;
  marks?: AttentionMarks;
  unreviewedOnly: boolean;
  count: number;
  locate: LocateRoom;
  step: Ref<StepAttention>;
}) {
  const { t } = useI18n();
  const [changed, setChanged] = useState(false);
  // Keep the original order even when the current room was just marked and filtered out.
  const adjacent = useMemo(() => {
    const current = cursor ? items.findIndex(item => item.mission.id === cursor) : -1;
    return (direction: -1 | 1) => {
      const start = current < 0 && direction === -1 ? 0 : current;
      for (let offset = 1; offset <= items.length; offset++) {
        const item = items[(start + direction * offset + items.length) % items.length];
        if (!unreviewedOnly || !isReviewed(item, marks)) return item.mission;
      }
    };
  }, [cursor, items, unreviewedOnly, marks]);
  const next = useMemo(() => adjacent(1), [adjacent]);
  function move(direction: -1 | 1, focusReview = false) {
    const target = direction === 1 ? next : adjacent(-1);
    if (!target) return false;
    setChanged(false);
    locate(target.id, focusReview);
    return true;
  }
  useImperativeHandle(step, () => move);
  if (!next) return null;
  const label = t(unreviewedOnly ? "missions.space.nextUnreviewed" : "missions.fleet.nextAttention");
  return <>
    <FleetBatchButton className="fleet-locate-attention" targets={[next]}
      title={[label, next.title, next.id].filter(Boolean).join(" · ")}
      onTargetsChanged={() => setChanged(true)} onClick={() => move(1)}>
      {label} · {count} →
    </FleetBatchButton>
    {changed && <span className="fleet-step-status" role="status">
      {t("missions.space.attentionChanged")} <bdi>{next.title || next.id}</bdi>
    </span>}
  </>;
}

function ReviewButton({ item, marked, markRoom, changed, compact, roomTabIndex }: {
  item: AttentionRoom;
  marked: boolean;
  markRoom: MarkRoom;
  changed: () => void;
  compact?: boolean;
  roomTabIndex?: number;
}) {
  const { t } = useI18n();
  const { mission } = item;
  const version = attentionVersion(item);
  const action = t(marked ? "missions.space.unmarkReviewed" : "missions.space.markReviewed");
  const hint = [action, mission.title, mission.id].filter(Boolean).join(" · ");
  const room = roomTabIndex !== undefined;
  const symbol = marked ? "✓" : "○";
  return <FleetBatchButton className="fleet-attention-mark" tabIndex={roomTabIndex}
    data-review-id={room ? undefined : mission.id} data-room-review-id={room ? mission.id : undefined}
    aria-pressed={marked} title={hint} aria-label={hint} targets={[mission]} actionKey={String(marked) + version}
    onTargetsChanged={changed} onClick={event => {
      if (room) event.currentTarget.focus({ preventScroll: true });
      markRoom(mission.id, marked ? undefined : version);
    }}>
    {room ? <>{symbol}<span>{marked ? t("missions.space.reviewed") : action}</span></> : compact ? symbol : action}
  </FleetBatchButton>;
}

export const RoomReview = memo(function RoomReview({ item, marked, tabIndex, markRoom }: {
  item: AttentionRoom;
  marked: boolean;
  tabIndex: number;
  markRoom: MarkRoom;
}) {
  const { t } = useI18n();
  const [changed, setChanged] = useState(false);
  return <>
    <ReviewButton item={item} marked={marked} roomTabIndex={tabIndex} changed={() => setChanged(true)}
      markRoom={(id, version) => { setChanged(false); markRoom(id, version); }} />
    {changed && <span className="fleet-room-review-notice" role="status">{t("missions.space.reviewChanged")}</span>}
  </>;
});

export function RoomAttention({ items, groups, cursor, locate, saved, currentView, jump, initial, remember, createView,
  trail, step, marks, markRoom, unreviewedOnly, setUnreviewedOnly }: {
  items: AttentionRoom[];
  groups: ReadonlyMap<string, string>;
  cursor?: string;
  locate: LocateRoom;
  saved?: RoomViewAttention;
  currentView?: string;
  jump: (view: RoomView, id: string, focusReview?: boolean) => void;
  initial?: AttentionPosition;
  remember?: (position: AttentionPosition, continuing: boolean) => void;
  createView?: (ids: string[], position: AttentionPosition) => void;
  trail?: AttentionPosition;
  step: Ref<StepAttention>;
  marks?: AttentionMarks;
  markRoom: MarkRoom;
  unreviewedOnly: boolean;
  setUnreviewedOnly: (value: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const savedToggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(initial?.source);
  const [filter, setFilter] = useState(initial?.filter);
  const [query, setQuery] = useState(initial?.query ?? "");
  const [viewId, setViewId] = useState(initial?.viewId ?? "");
  const [markChanged, setMarkChanged] = useState(false);
  const [viewChanged, setViewChanged] = useState(false);
  const focusAfterMark = useRef<number | undefined>(undefined);
  const reviewToggle = useRef<HTMLButtonElement>(null);
  const [page, setPage] = useState(initial ? Math.floor(initial.index / pageSize) : 0);
  const panel = useRef<HTMLElement>(null);
  const fallback = t("missions.tabTitle");
  const across = open === "saved" ? saved : undefined;
  const title = t(open === "saved" ? "missions.views.attention" : "missions.space.attentionList");
  // Reuse the search results and room index across steps.
  const source = open ?? trail?.source;
  const reason = open ? filter : trail?.filter;
  const search = open ? query : trail?.query ?? "";
  const owner = open ? viewId : trail?.viewId ?? "";
  const savedSource = source === "saved" ? saved : undefined;
  const results = useMemo(() => {
    if (!source) return;
    return attentionDirectory(items, groups, { source, filter: reason, query: search, viewId: owner, unreviewedOnly },
      savedSource, marks);
  }, [source, reason, search, owner, unreviewedOnly, items, groups, savedSource, marks]);
  const directory = open ? results : undefined;
  // The list buttons describe their entire scope, even during a search within the panel.
  const remaining = useMemo(() => items.length - countReviewed(items, marks), [items, marks]);
  // 결정 없이 응답 대기만 남은 방은 이미 답해 전달 중이다. 상단 조치 필요 필터처럼 다음 조치 대상에서 뺀다.
  const quick = useMemo(() => unreviewedOnly ? items : items.filter(item => item.reason !== "waiting"), [items, unreviewedOnly]);
  const quickCount = unreviewedOnly ? remaining : quick.length;
  function reviewLabel(count: number) {
    return unreviewedOnly || marks?.size ? " · " + t("missions.space.unreviewedCount", { count }) : "";
  }
  const removed = directory?.removed;
  const matches = useMemo(() => directory?.matches.map(item => item.mission), [directory]);
  const ids = useMemo(() => matches && missionTitleIds(matches, fallback), [matches, fallback]);
  function show(next?: "floor" | "saved") {
    setOpen(next);
    setQuery("");
    setViewId("");
    setMarkChanged(false);
    setViewChanged(false);
    setFilter(undefined);
    setPage(0);
  }
  function close() { show(); }
  function visit(offset: number, focusReview?: boolean) {
    if (!results) return;
    const position = results.positionAt(offset);
    const destination = results.destination(position.roomId, currentView);
    remember?.(position, !open);
    if (open) close();
    if (destination) jump(destination, position.roomId, focusReview);
    else locate(position.roomId, focusReview);
  }
  const last = directory ? Math.max(0, Math.ceil(directory.matches.length / pageSize) - 1) : 0;
  // Only follow the room once. Subsequent live updates must not move a user between pages.
  const returning = useRef(initial);
  const match = initial && directory ? directory.positions.get(initial.roomId)
    ?? attentionSteps(directory.positions, initial).next ?? -1 : -1;
  const index = match >= 0 ? Math.floor(match / pageSize) : Math.min(page, last);
  useLayoutEffect(() => {
    const offset = focusAfterMark.current;
    if (offset === undefined || !panel.current) return;
    focusAfterMark.current = undefined;
    const buttons = panel.current.querySelectorAll<HTMLButtonElement>("[data-review-id]");
    (buttons[Math.min(offset, buttons.length - 1)] ?? reviewToggle.current)?.focus();
    setPage(index);
  }, [directory, index]);
  useLayoutEffect(() => {
    const origin = returning.current;
    if (!origin || !panel.current) return;
    returning.current = undefined;
    setPage(index);
    const rooms = panel.current.querySelectorAll<HTMLButtonElement>("[data-attention-id]");
    const target = match >= 0 ? rooms[match % pageSize] : rooms[0];
    const empty = directory?.reviewed.size ? reviewToggle.current : panel.current.querySelector("input");
    (target ?? empty)?.focus();
  }, [index, match, directory]);
  return <>
    {!open && trail && results && <AttentionSteps position={trail} results={results} currentView={currentView}
      visit={visit} step={step} markRoom={markRoom} cursor={cursor} />}
    {!source && quickCount > 0 && <QuickAttention items={quick} cursor={cursor} marks={marks}
      unreviewedOnly={unreviewedOnly} count={quickCount} locate={locate} step={step} />}
    {(items.length > 0 || open === "floor") && <button type="button" className="fleet-attention-toggle" aria-expanded={open === "floor"} ref={toggle}
      aria-controls={open === "floor" ? id : undefined} onClick={event => {
        // WebKit은 마우스로 누른 버튼에 초점을 주지 않아 Esc를 받지 못한다. 목록 안의 버튼은 목록 상자가 초점을 받는다.
        event.currentTarget.focus({ preventScroll: true });
        show(open === "floor" ? undefined : "floor");
      }}
      onKeyDown={event => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        close();
      }}>{t("missions.space.attentionList")}{reviewLabel(remaining)} {open === "floor" ? "▴" : "▾"}</button>}
    {(!!saved?.items.length || open === "saved") && <button type="button" ref={savedToggle}
      className="fleet-attention-toggle fleet-saved-attention" aria-expanded={open === "saved"}
      aria-controls={open === "saved" ? id : undefined} onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        show(open === "saved" ? undefined : "saved");
      }}
      onKeyDown={event => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        close();
      }}>{t("missions.views.attention")} · {saved?.items.length ?? 0}
      {saved && reviewLabel(saved.items.length - saved.reviewed)} {open === "saved" ? "▴" : "▾"}</button>}
    {directory && <section ref={panel} className="fleet-attention-list" id={id} aria-label={title} tabIndex={-1}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter" && event.repeat) {
          event.preventDefault();
          return;
        }
        if (event.key === "Enter" && event.target instanceof HTMLInputElement && directory.matches.length === 1) {
          event.preventDefault();
          visit(0);
          return;
        }
        if (event.key !== "Escape") return;
        if (event.target instanceof HTMLSelectElement && globalThis.CSS?.supports?.("selector(:open)") && event.target.matches(":open")) return;
        event.preventDefault();
        if (event.repeat) return;
        if (event.target instanceof HTMLInputElement && query) {
          setQuery("");
          setPage(0);
          return;
        }
        const trigger = open === "saved" ? savedToggle.current : toggle.current;
        const remains = open === "saved" ? saved?.items.length : items.length;
        const fallback = trigger?.closest(".fleet-camera")?.querySelector<HTMLButtonElement>(
          ".fleet-attention-return button:enabled, [data-room-rotate]")
          ?? trigger?.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search");
        close();
        (remains ? trigger : fallback)?.focus();
      }}>
      <div className="fleet-attention-search">
        {across && <select value={viewId} aria-label={t("missions.views.title")}
          onChange={event => { setViewId(event.target.value); setPage(0); }}>
          <option value="">{t("missions.views.allSaved")} · {across.items.length}{reviewLabel(across.items.length - across.reviewed)}</option>
          {removed && <option value={viewId} disabled>{t("missions.views.removed")}</option>}
          {across.views.map(view => {
            const { attention, reviewed } = across.counts.get(view.id)!;
            return <option key={view.id} value={view.id}>{across.pinned?.has(view.id) && "★ "}{view.name} · {attention}{reviewLabel(attention - reviewed)}</option>;
          })}
        </select>}
        <input type="search" placeholder={t("missions.groups.search")} aria-label={t("missions.groups.search")}
          value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} />
        <button type="button" className="fleet-unreviewed-only" ref={reviewToggle} aria-pressed={unreviewedOnly}
          onClick={() => { setUnreviewedOnly(!unreviewedOnly); setPage(0); }}>
          {t("missions.space.unreviewedOnly")}
        </button>
        <span className="fleet-review-count" aria-live="polite" title={t("missions.space.reviewHint")}>
          {t("missions.space.reviewCount", { count: directory.reviewed.size, total: directory.reviewTotal })}
        </span>
        {createView && matches && matches.length > 0 && <FleetBatchButton className="fleet-view-from-attention"
          targets={matches} onTargetsChanged={() => setViewChanged(true)}
          onClick={() => createView([...directory.positions.keys()], directory.positionAt(index * pageSize))}>
          {t("missions.views.fromAttention", { count: matches.length })}
        </FleetBatchButton>}
      </div>
      {viewChanged && <span className="fleet-step-status" role="status">{t("missions.views.attentionChanged")}</span>}
      {markChanged && <span className="fleet-step-status" role="status">{t("missions.space.reviewChanged")}</span>}
      <p className="fleet-attention-hint">
        {t("missions.space.reviewHint")} {across && t("missions.views.attentionHint")}
      </p>
      <div className="fleet-attention-filters">
        <button type="button" aria-pressed={!filter} onClick={() => { setFilter(undefined); setPage(0); }}>
          {t("missions.list.filter.all")} · {directory.total}
        </button>
        {reasons.map(reason => (directory.counts[reason] > 0 || filter === reason) && <button type="button" key={reason}
          data-reason={reason} aria-pressed={filter === reason}
          onClick={() => { setFilter(reason); setPage(0); }}>
          {t(labels[reason])} · {directory.counts[reason]}
        </button>)}
        {last > 0 && <div className="fleet-zone-pager">
          <button type="button" disabled={!index} aria-label={t("missions.fleet.previous")}
            onClick={() => setPage(index - 1)}>‹</button>
          <span>{index + 1} / {last + 1}</span>
          <button type="button" disabled={index === last} aria-label={t("missions.fleet.next")}
            onClick={() => setPage(index + 1)}>›</button>
        </div>}
      </div>
      {!directory.matches.length && <span role="status">
        {t(removed ? "missions.views.removed" : directory.reviewed.size ? "missions.space.allReviewed"
          : query.trim() ? "missions.views.none" : "missions.space.noAttention")}
      </span>}
      <div className="fleet-attention-rooms">
        {directory.matches.slice(index * pageSize, (index + 1) * pageSize).map(({ mission, reason }, row) => {
          const group = groups.get(mission.id);
          const suffix = ids?.get(mission.id);
          const destination = directory.destination(mission.id, currentView);
          const offset = index * pageSize + row;
          return <div className="fleet-attention-entry" key={JSON.stringify([mission.id, destination?.id])}>
            <button type="button" data-attention-id={mission.id} data-destination-view={destination?.id}
              title={[mission.title, group, mission.repository_path, mission.id, destination?.name].filter(Boolean).join("\n")}
              onClick={() => visit(offset)}>
              <b>{reason === "decision" ? t("missions.team.decisionCount", { count: mission.open_decision_count }) : t(labels[reason])}</b>
              <bdi>{mission.title || fallback}{suffix && " · " + suffix}</bdi>
              <small>{group && <bdi>{group} · </bdi>}<bdi>{mission.repository_path}</bdi></small>
              {destination && <small className="fleet-attention-view">→ <bdi>{destination.name}</bdi></small>}
            </button>
            <ReviewButton compact item={directory.matches[offset]} marked={directory.reviewed.has(mission.id)}
              changed={() => setMarkChanged(true)} markRoom={(id, version) => {
                setMarkChanged(false);
                if (unreviewedOnly) focusAfterMark.current = row;
                markRoom(id, version);
              }} />
          </div>;
        })}
      </div>
    </section>}
  </>;
}

function AttentionSteps({ position, results, currentView, visit, step, cursor, markRoom }: {
  position: AttentionPosition;
  results: ReturnType<typeof attentionDirectory>;
  currentView?: string;
  visit: (offset: number, focusReview?: boolean) => void;
  step: Ref<StepAttention>;
  cursor?: string;
  markRoom: MarkRoom;
}) {
  const { t } = useI18n();
  const [changed, setChanged] = useState(false);
  const [markChanged, setMarkChanged] = useState(false);
  const { current, previous, next, size } = attentionSteps(results.positions, position);
  const reviewed = results.reviewed.get(position.roomId);
  const active = cursor === position.roomId ? reviewed ?? results.matches[current] : undefined;
  const scope = [
    position.source === "saved" && (results.chosen?.name ?? t("missions.views.allSaved")),
    position.filter && t(labels[position.filter]), position.query.trim(),
    results.unreviewedOnly && t("missions.space.unreviewedOnly"),
  ].filter(Boolean).join(" · ") || t("missions.space.attentionList");

  function move(direction: -1 | 1, focusReview?: boolean) {
    const target = direction === 1 ? next : previous;
    if (target === undefined) return false;
    setChanged(false);
    setMarkChanged(false);
    visit(target, focusReview);
    return true;
  }
  useImperativeHandle(step, () => move);
  function control(direction: -1 | 1) {
    const rank = direction === 1 ? next : previous;
    const mission = rank === undefined ? undefined : results.matches[rank].mission;
    const view = mission && results.destination(mission.id, currentView);
    const key = direction === 1 ? "]" : "[";
    const label = t(direction === 1 ? "missions.space.nextInList" : "missions.space.previousInList");
    const hint = [label, view?.name, mission?.title, mission?.id].filter(Boolean).join(" · ");
    return <FleetBatchButton data-attention-step={direction} disabled={!mission}
      targets={mission ? [mission] : []} actionKey={view?.id}
      aria-label={hint} aria-keyshortcuts={key} title={hint + " (" + key + ")"}
      onTargetsChanged={() => setChanged(true)} onClick={() => move(direction)}>
      {direction === 1 ? "›" : "‹"}
    </FleetBatchButton>;
  }
  if (results.removed || !results.reviewTotal) return <span className="fleet-step-status" role="status">
    {t(results.removed ? "missions.views.removed" : "missions.space.noMatchesLeft")}
  </span>;
  return <div className="fleet-attention-steps" role="group" aria-label={scope}
    onKeyDown={event => navigateAttention(event, move)}>
    <bdi title={scope}>{scope}</bdi>
    {control(-1)}
    <span role="status" aria-atomic="true">{!size ? t("missions.space.allReviewed") : current >= 0 ? (current + 1) + " / " + size
      : t("missions.space.remainingInList", { count: size })}</span>
    {control(1)}
    {active && <ReviewButton item={active} marked={!!reviewed} changed={() => setMarkChanged(true)}
      markRoom={(id, version) => { setMarkChanged(false); markRoom(id, version); }} />}
    {changed && <span className="fleet-step-status" role="status">{t("missions.space.attentionChanged")}</span>}
    {markChanged && <span className="fleet-step-status" role="status">{t("missions.space.reviewChanged")}</span>}
  </div>;
}
