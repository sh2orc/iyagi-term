import { useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type Ref } from "react";
import { useI18n } from "../../i18n";
import type { Mission } from "../../generated/Mission";
import { FleetBatchButton } from "./FleetBatchButton";
import { OrderPositionInput, type OrderReference } from "./OrderPositionInput";
import { ChoiceHistoryPanel, selectionMatchLabel, selectionStepLabel, type ChoiceComparison } from "./ChoiceHistoryPanel";
import { selectionZoneLabel } from "./roomLayout";
import { missionTitleIds } from "./labels";
import type { ComparisonOrigin, PlacementRoom, ReturnToPreview, SelectionEditor } from "./RoomLayoutChanges";
import { usePlacementList, type FindPlacementRoom } from "./usePlacementList";
import { revealListRow } from "./useMapSelection";
import { fleetSearchFilter, foldMissionSearch } from "./viewUtils";
import { handleHistoryKey } from "./moveHistory";
import { moveSelectionZone, selectionZones, type SelectionAction, type SelectionHistory, type SelectionOrderDraft } from "./roomSelectionHistory";

// Dragging a numbered choice edits only the pending order, never the floor layout.
const dragType = "application/x-iyagi-room-choice";

type PreviewEdit = { id: string; previewId: string; previous: SelectionOrderDraft; origin?: ComparisonOrigin };
export type OrderDraft = SelectionOrderDraft & { comparison?: ChoiceComparison; edit?: PreviewEdit };
export type OrderReader = SelectionEditor & { draft: () => OrderDraft; closeComparison: () => boolean };

export function RoomSelectionOrder({ entries, picked, order, local, counts, floorZone, clearChanged, update, find, initial, readDraft,
  history, refine, orderedDrafts, changed, rooms, findComparison, previewId, returnToPreview }: {
  entries: PlacementRoom[];
  picked: ReadonlySet<string>;
  order: ReadonlyMap<string, number>;
  local: ReadonlySet<string>;
  floorZone?: string;
  clearChanged: () => void;
  counts: ReadonlyMap<string, number>;
  update: (ids: Set<string>) => void;
  find: FindPlacementRoom;
  initial?: OrderDraft;
  readDraft: Ref<OrderReader>;
  rooms: ReadonlyMap<string, PlacementRoom>;
  findComparison: FindPlacementRoom;
  previewId?: string;
  returnToPreview: ReturnToPreview;
  history?: SelectionHistory;
  refine: (action: SelectionAction) => SelectionOrderDraft | undefined;
  orderedDrafts: Mission[];
  changed: () => void;
}) {
  const { t } = useI18n();
  const fallback = t("missions.tabTitle");
  const suffixes = useMemo(() => missionTitleIds(orderedDrafts, fallback), [orderedDrafts, fallback]);
  function choiceName(mission: Mission) {
    const suffix = suffixes.get(mission.id);
    return (mission.title || fallback) + (suffix ? " · " + suffix : "");
  }
  const guard = { orderedDrafts, onTargetsChanged: changed };
  const previous = history?.moves[history.applied - 1];
  const next = history?.moves[history.applied];
  const panelId = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const readComparison = useRef<() => ChoiceComparison>(null);
  const [inspection, setInspection] = useState<{ history: SelectionHistory; initial?: ChoiceComparison } | undefined>(() =>
    history && initial?.comparison && initial.comparison.total === history.moves.length
      ? { history, initial: initial.comparison } : undefined);
  const comparing = !!history && inspection?.history === history;
  useLayoutEffect(() => {
    if (inspection && !comparing) setInspection(undefined);
  }, [inspection, comparing]);
  function closeComparison() {
    if (!comparing) return false;
    setInspection(undefined);
    opener.current?.focus();
    return true;
  }
  const list = useRef<HTMLOListElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const zonePicker = useRef<HTMLSelectElement>(null);
  const focusAfter = useRef<number | "search" | "current" | "position" | null>(null);
  const [query, setQuery] = useState(initial?.query ?? "");
  // Keep the chosen zone independent of the viewport while visiting rooms on the floor.
  const [scope, setScope] = useState(() => ({ zone: initial?.zone, outside: !!initial?.outside }));
  const filterZone = scope.zone;
  const zone = filterZone && counts.size > 1 && counts.has(filterZone) ? filterZone : undefined;
  const outside = !!zone && scope.outside;
  const otherCount = picked.size - local.size;
  const mixedZone = local.size > 0 && otherCount > 0 ? floorZone : undefined;
  const outsideOption = outside ? zone : mixedZone;
  const outsideSize = outsideOption ? picked.size - counts.get(outsideOption)! : 0;
  function setFilterZone(key?: string, exclude = false) {
    setScope({ zone: key, outside: exclude });
  }
  // Removing the last room of a zone must not silently re-enable its filter on the next pick.
  useLayoutEffect(() => {
    if (filterZone && !zone) setFilterZone(undefined);
  }, [filterZone, zone]);
  const [searchFocused, setSearchFocused] = useState(false);
  const [activeId, setActiveId] = useState(initial?.active);
  const [edit, setEdit] = useState(initial?.edit);
  const needle = foldMissionSearch(query.trim());
  const hasQuery = !!needle;
  const searching = hasQuery || !!zone;
  const { grouped, blocks } = useMemo(() => !searching && counts.size > 1 && counts.size < entries.length
    ? selectionZones(entries) : { grouped: undefined, blocks: undefined }, [searching, counts, entries]);
  const searchIndex = useMemo(() => hasQuery ? entries.map(({ mission, label }, i) => ({
    slot: String(i + 1),
    searchText: foldMissionSearch([mission.title || fallback, mission.id, mission.repository_path, label].join(" ")),
  })) : undefined, [entries, fallback, hasQuery]);
  const { found, hits } = useMemo(() => {
    if (!searchIndex) return { found: entries, hits: counts };
    const match = fleetSearchFilter(needle);
    const hits = new Map<string, number>();
    // Count all search matches at their original slots before applying the zone filter.
    const found = entries.filter((entry, i) => {
      if (!match(searchIndex[i])) return false;
      hits.set(entry.key, (hits.get(entry.key) ?? 0) + 1);
      return true;
    });
    return { found, hits };
  }, [entries, searchIndex, needle, counts]);
  const rows = useMemo(() => zone ? found.filter(entry => outside ? entry.key !== zone : entry.key === zone) : found,
    [found, zone, outside]);
  const visibleIds = useMemo(() => rows.length === picked.size ? picked
    : new Set(rows.map(row => row.mission.id)), [rows, picked]);
  const matches = visibleIds.size > 0 && visibleIds.size < picked.size ? visibleIds : undefined;
  const filterKey = matches && JSON.stringify([zone, outside, needle]);
  // Typing a query can hide the last visited choice. Keep its place until another row is visited.
  const bookmark = activeId && picked.has(activeId) ? activeId : undefined;
  const active = bookmark && visibleIds.has(bookmark) ? bookmark : undefined;
  const current = active ?? rows[0]?.mission.id;
  const currentZone = current && rooms.get(current)?.key;
  const blockIndex = blocks?.findIndex(block => block.key === currentZone) ?? -1;
  const block = blocks?.[blockIndex];
  const [positionEdit, setPositionEdit] = useState<{
    kind: "room" | "zone"; id: string; selection: ReadonlySet<string>; reference?: OrderReference; version?: number;
  }>();
  // Never retarget an unfinished move when the list changes or another room gets focus.
  const positionKind = positionEdit && !searching && positionEdit.selection === picked &&
    positionEdit.id === current ? positionEdit.kind : undefined;
  useLayoutEffect(() => {
    if (positionEdit && !positionKind) setPositionEdit(undefined);
  }, [positionEdit, positionKind]);
  function openPosition(kind: "room" | "zone", id: string) {
    setActiveId(id);
    setPositionEdit({ kind, id, selection: picked });
  }
  const editing = edit && edit.previewId === previewId && picked.has(edit.id) && !searching ? edit : undefined;
  const editLabel = editing && t("missions.space.editingSelection", {
    position: order.get(editing.id)!, name: choiceName(rooms.get(editing.id)!.mission),
  });
  function restoreFilters(previous: SelectionOrderDraft) {
    if (!previous.query && !previous.zone) return;
    setQuery(previous.query);
    setFilterZone(previous.zone, previous.outside);
    setActiveId(previous.active);
  }
  useLayoutEffect(() => {
    if (!edit || editing) return;
    // A new search supersedes the suspended filters. A different preview ends this visit.
    if (!searching) restoreFilters(edit.previous);
    if (positionEdit?.reference) setPositionEdit(undefined);
    setEdit(undefined);
  }, [edit, editing, searching, positionEdit]);
  function finishEdit() {
    if (!editing) return;
    setPositionEdit(undefined);
    setEdit(undefined);
    restoreFilters(editing.previous);
    returnToPreview(editing.id, editing.origin);
  }
  useImperativeHandle(readDraft, () => ({
    draft: () => ({ query, zone, outside, active: bookmark, comparison: readComparison.current?.(), edit: editing }),
    clearReference(eligible?: ReadonlySet<string>) {
      if (positionEdit?.reference && !eligible?.has(positionEdit.id)) setPositionEdit(undefined);
    },
    edit(id: string, referenceId?: string, sourceOrder?: ComparisonOrigin["order"]) {
      if (!previewId || !picked.has(id)) return;
      if (referenceId) {
        if (picked.size < 3 || !picked.has(referenceId) || referenceId === id) return;
        // Start on the other side of the reference, so adjacent rooms can be swapped.
        const side = order.get(id)! < order.get(referenceId)! ? "after" : "before";
        setPositionEdit({ kind: "room", id, selection: picked, reference: { id: referenceId, side },
          version: (positionEdit?.version ?? 0) + 1 });
      } else setPositionEdit(undefined);
      const origin = sourceOrder && referenceId ? { order: sourceOrder, referenceId } : undefined;
      setEdit({ id, previewId, origin, previous: editing?.previous ?? { query, zone, outside, active: bookmark } });
      setActiveId(id);
      setFilterZone();
      setQuery("");
      focusAfter.current = referenceId ? "position" : "current";
    },
    closeComparison,
  }));
  const source = useRef<number | null>(null);
  const over = useRef<HTMLLIElement | null>(null);
  const last = rows.length - 1;

  function clearTarget() {
    if (over.current) delete over.current.dataset.choiceDrop;
    over.current = null;
  }
  function clearDrag() {
    clearTarget();
    source.current = null;
  }
  useLayoutEffect(() => clearDrag, [picked, searching]);

  function choiceButton(index: number) {
    return list.current?.children[index]?.querySelector<HTMLButtonElement>(".fleet-choice-find");
  }
  const visit = usePlacementList(find, rows, {
    activate: (_, id) => setActiveId(id),
    button: choiceButton,
  });

  function focus(index: number) {
    const button = choiceButton(index);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [needle, zone, outside]);
  useLayoutEffect(() => {
    const pending = focusAfter.current;
    focusAfter.current = null;
    if (pending === "position") {
      const picker = list.current?.querySelector<HTMLSelectElement>(".fleet-position-mode");
      picker?.focus();
      picker?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      return;
    }
    const target = pending === "current" ? rows.findIndex(row => row.mission.id === current) : pending;
    if (typeof target === "number") {
      if (target < 0 || last < 0) input.current?.focus();
      else focus(Math.min(target, last));
      return;
    }
    if (target === "search") input.current?.focus();
    if (active) revealListRow(list.current, "[data-last-choice]");
  }, [rows, needle, last, active, current, editing]);

  function changeSelection(action: SelectionAction, focus: "current" | "search" | null = "current") {
    const result = refine(action);
    if (!result) return;
    setPositionEdit(undefined);
    focusAfter.current = focus;
    setQuery(result.query);
    setFilterZone(result.zone, result.outside);
    setActiveId(result.active);
  }

  function selectionKey(event: KeyboardEvent) {
    if (editing && event.key === "Escape" && !event.defaultPrevented && !event.altKey && !event.ctrlKey &&
        !event.metaKey && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 &&
        event.target instanceof HTMLElement && !event.target.closest(".fleet-choice-comparison")) {
      if (event.target instanceof HTMLSelectElement && globalThis.CSS?.supports?.("selector(:open)") &&
          event.target.matches(":open")) return;
      event.preventDefault();
      if (!event.repeat) finishEdit();
      return;
    }
    // Consume even the ends of this history so an extra keypress cannot move saved rooms.
    handleHistoryKey(event, redo => {
      if (redo ? next : previous) changeSelection(redo ? "redo" : "undo");
    });
  }

  function showInOrder(position: number) {
    focusAfter.current = position - 1;
    setFilterZone(undefined);
    setQuery("");
  }

  function clearSearch() {
    input.current?.focus();
    setQuery("");
  }

  function searchKey(event: KeyboardEvent<HTMLElement>) {
    selectionKey(event);
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape" && (query || zone)) {
      // Let the dashboard close the open native menu without changing its filter.
      const target = event.target;
      const fromZone = target instanceof HTMLSelectElement;
      if (fromZone && globalThis.CSS?.supports?.("selector(:open)") && target.matches(":open")) return;
      event.preventDefault();
      if (event.repeat) return;
      if (query && !(fromZone && zone)) clearSearch();
      else setFilterZone(undefined);
    } else if (event.target === input.current && (event.key === "Enter" || event.key === "ArrowDown")) {
      event.preventDefault();
      if (!event.repeat && rows.length) focus(0);
    }
  }

  function move(from: number, to: number) {
    if (searching || from === to || to < 0 || to > last) return;
    const ids = [...picked];
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id);
    changeSelection({ kind: "move", order: ids, active: id });
  }
  function moveZone(to: number, keepButton = false) {
    if (!blocks) return;
    const action = moveSelectionZone(blocks, blockIndex, to, current);
    if (action) changeSelection(action, keepButton && to > 0 && to < blocks.length - 1 ? null : "current");
  }
  function zoneButton(direction: string, to: number, message: string, text: string) {
    if (!blocks || !block) return;
    const name = t("missions.space.zoneRooms", { zone: selectionZoneLabel(block.key), count: block.ids.length });
    const title = t(message, { name });
    return <FleetBatchButton {...guard} data-choice-zone-move={direction}
      actionKey={JSON.stringify([block.key, blockIndex, to])} disabled={to === blockIndex || !blocks[to]}
      title={title} aria-label={title} onClick={() => moveZone(to, true)}>{text}</FleetBatchButton>;
  }
  function positionButton(kind: "room" | "zone", id: string, label: string, tabIndex = 0) {
    const open = positionKind === kind && current === id;
    return <button type="button" data-position-picker={kind} tabIndex={tabIndex} title={label}
      aria-label={label} aria-expanded={open} aria-keyshortcuts="F2"
      onClick={() => open ? setPositionEdit(undefined) : openPosition(kind, id)}>#</button>;
  }
  function zoneKey(event: KeyboardEvent) {
    selectionKey(event);
    if (!current || !blocks || blocks.length < 3 || event.key !== "F2" || event.defaultPrevented ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) openPosition("zone", current);
  }
  function remove(index: number) {
    const ids = new Set(picked);
    const id = rows[index].mission.id;
    ids.delete(id);
    const zoneSize = zone ? counts.get(zone)! : 0;
    if (zone && (outside ? picked.size - zoneSize : zoneSize) === 1) showInOrder(order.get(id)!);
    else focusAfter.current = index;
    update(ids);
  }
  function navigate(event: KeyboardEvent<HTMLLIElement>, index: number) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter" && event.repeat) event.preventDefault();
    if (!event.altKey && event.key === "F2" && !searching && rows.length > 2) {
      event.preventDefault();
      if (!event.repeat) openPosition("room", rows[index].mission.id);
      return;
    }
    if (!event.altKey && event.key === "Escape" && searching) {
      event.preventDefault();
      if (!event.repeat) showInOrder(order.get(rows[index].mission.id)!);
      return;
    }
    if (!event.altKey && event.key === "Delete") {
      event.preventDefault();
      if (!event.repeat) remove(index);
      return;
    }
    const to = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key === "ArrowUp" ? index - 1 : event.key === "ArrowDown" ? index + 1 : undefined;
    if (to === undefined) return;
    event.preventDefault();
    if (!event.altKey && to < 0) return input.current?.focus();
    if (!event.altKey) focus(to);
    else if (!event.repeat) move(index, to);
  }
  function accepts(event: DragEvent, index: number) {
    return !searching && source.current !== null && source.current !== index && event.dataTransfer.types.includes(dragType);
  }

  const choices = rows.map(({ mission, label, key }, index) => {
    const { id } = mission;
    const position = order.get(id)!;
    // Tab reaches the current row's actions, then continues to the destinations.
    const tabIndex = id === current ? 0 : -1;
    const name = choiceName(mission);
    const positionLabel = !searching && rows.length > 2 ? t("missions.space.roomPositionInput", { name }) : undefined;
    function action(to: number, message: string, text: string) {
      const title = t(message, { name });
      return <button type="button" tabIndex={tabIndex} data-choice-move={to} disabled={to === index || to < 0 || to > last}
        title={title} aria-label={title} onClick={() => move(index, to)}>{text}</button>;
    }
    return <li key={id} data-choice-id={id} data-other-zone={!local.has(id) || undefined}
      data-choice-block={block?.key === key || undefined}
      data-last-choice={active === id || undefined}
      onFocusCapture={() => setActiveId(id)} onKeyDown={event => navigate(event, index)}
      onDragOver={event => {
        if (!accepts(event, index)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (over.current === event.currentTarget) return;
        clearTarget();
        over.current = event.currentTarget;
        over.current.dataset.choiceDrop = "true";
      }}
      onDragLeave={event => {
        if (over.current !== event.currentTarget || (event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget))) return;
        clearTarget();
      }}
      onDrop={event => {
        const from = source.current;
        if (from === null || !accepts(event, index)) return;
        event.preventDefault();
        clearDrag();
        move(from, index);
      }}>
      <button type="button" className="fleet-choice-find" title={label + " · " + mission.repository_path + " · " + id}
        aria-label={t("missions.space.findChoice", { index: position, name, zone: label })}
        aria-keyshortcuts={searching ? "ArrowUp ArrowDown Home End Delete Escape"
          : "ArrowUp ArrowDown Home End Alt+ArrowUp Alt+ArrowDown Alt+Home Alt+End Delete" +
            (positionLabel ? " F2" : "") + (editing ? " Escape" : "")}
        tabIndex={tabIndex} onClick={() => visit(index)}
        draggable={!searching && last > 0} onDragEnd={clearDrag}
        onDragStart={event => {
          if (searching) return event.preventDefault();
          source.current = index;
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData(dragType, "choice");
        }}>
        <b>{position}</b>
        <bdi>{name}</bdi>
        <small dir="auto">{label}</small>
      </button>
      <div className="fleet-choice-controls">
        {searching ? <button type="button" className="fleet-choice-reveal" tabIndex={tabIndex}
          aria-label={t("missions.space.showInOrder") + " · " + name}
          aria-keyshortcuts="Escape" onClick={() => showInOrder(position)}>{t("missions.space.showInOrder")}</button>
          : last > 0 && <>
            {action(0, "missions.space.firstChoice", "⇤")}
            {action(index - 1, "missions.space.earlier", "↑")}
            {action(index + 1, "missions.space.later", "↓")}
            {action(last, "missions.space.lastChoice", "⇥")}
            {positionLabel && positionButton("room", id, positionLabel, tabIndex)}
          </>}
        <button type="button" tabIndex={tabIndex} aria-label={t("missions.space.removeChoice", { name })}
          onClick={() => remove(index)}>×</button>
      </div>
      {positionLabel && positionKind === "room" && id === current && <OrderPositionInput {...guard}
        key={positionEdit?.version} initialReference={positionEdit?.reference}
        label={positionLabel} kind="room" index={index} total={rows.length} itemAt={to => {
          const { mission, key } = rows[to];
          const detail = selectionZoneLabel(key) + (key.startsWith("group:") ? " · " + mission.repository_path : "");
          return { id: mission.id, name: choiceName(mission), detail };
        }}
        move={to => move(index, to)} cancel={() => { setPositionEdit(undefined); focus(index); }} />}
    </li>;
  });
  const zonePositionLabel = block && blocks && blocks.length > 2
    ? t("missions.space.zonePositionInput", { name: selectionZoneLabel(block.key) }) : undefined;
  const showSearch = entries.length > 6 || counts.size > 1 || history || query || searchFocused;
  const countLabel = (count: number, total: number) => hasQuery ? count + " / " + total : String(total);
  const countHint = hasQuery ? t("missions.space.zoneSearchCounts") : undefined;
  return <>
    <div className="fleet-selection-summary" onKeyDown={selectionKey}>
      <strong role="status">{t("missions.space.picked", { count: picked.size })}</strong>
      {outsideOption && <button type="button" className="fleet-choice-outside" aria-pressed={outside} onKeyDown={searchKey}
        title={t("missions.space.outsideZone", { zone: selectionZoneLabel(outsideOption) })}
        onClick={() => {
          if (outside) setFilterZone();
          else setFilterZone(outsideOption, true);
          input.current?.focus();
        }}>
        {outside && outsideOption !== floorZone
          ? t("missions.space.outsideZone", { zone: selectionZoneLabel(outsideOption) }) + " · " + outsideSize
          : t("missions.space.showOutside", { count: outsideSize })}
      </button>}
      {otherCount > 0 && outsideOption !== floorZone &&
        <span>{t("missions.space.otherZones", { count: otherCount })}</span>}
      {grouped && <FleetBatchButton {...guard} data-choice-group title={t("missions.space.groupChoicesHint")}
        aria-description={t("missions.space.groupChoicesHint")} onClick={() => changeSelection({ kind: "group", order: grouped })}>
        {t("missions.space.groupChoices")}
      </FleetBatchButton>}
      <FleetBatchButton orderedDrafts={orderedDrafts} onTargetsChanged={clearChanged}
        onClick={() => update(new Set())}>{t("missions.space.clear")}</FleetBatchButton>
    </div>
    {showSearch && <div className="fleet-view-find-tools fleet-choice-search" onKeyDown={searchKey}>
      {counts.size > 1 && <label className="fleet-order-zones">
        {t("missions.space.orderZones")}
        <select value={outside ? "outside" : zone ?? ""} title={countHint} aria-description={countHint} onChange={event => {
          if (event.target.value === "outside") setFilterZone(outsideOption, true);
          else setFilterZone(event.target.value || undefined);
        }}>
          <option value="">{countLabel(found.length, picked.size)} · {t("missions.space.allZones")}</option>
          {outsideOption && <option value="outside">
            {countLabel(found.length - (hits.get(outsideOption) ?? 0), outsideSize)}
            {" · "}{t("missions.space.outsideZone", { zone: selectionZoneLabel(outsideOption) })}
          </option>}
          {[...counts].map(([key, count]) => <option key={key} value={key}>
            {countLabel(hits.get(key) ?? 0, count)} · {selectionZoneLabel(key)}
          </option>)}
        </select>
      </label>}
      <input ref={input} type="search" value={query} aria-label={t("missions.space.searchChoices")}
        placeholder={t("missions.space.searchChoices")}
        onFocus={() => setSearchFocused(true)} onBlur={() => setSearchFocused(false)}
        onChange={event => setQuery(event.target.value)} />
      {query && <button type="button" aria-label={t("missions.groups.clearSearch")}
        onClick={clearSearch}>×</button>}
      {searching && <span role="status">{zone && outside
        ? t("missions.space.outsideMatches", { zone: selectionZoneLabel(zone), count: rows.length, total: picked.size })
        : t(zone ? "missions.space.zoneMatches" : "missions.space.choiceMatches", { count: rows.length, total: picked.size })}</span>}
      {zone && !rows.length && found.length > 0 && <button type="button" data-choice-all-matches
        onClick={() => { setFilterZone(); input.current?.focus(); }}>
        {t("missions.space.showAllChoiceMatches", { count: found.length })}
      </button>}
      {matches && <>
        <FleetBatchButton {...guard} targets={matches} actionKey={filterKey} data-choice-keep
          onClick={() => changeSelection({ matches, keep: true })}>
          {selectionMatchLabel(t, true, matches.size, !hasQuery, outside)}
        </FleetBatchButton>
        <FleetBatchButton {...guard} targets={matches} actionKey={filterKey} data-choice-exclude
          onClick={() => changeSelection({ matches, keep: false })}>
          {selectionMatchLabel(t, false, matches.size, !hasQuery, outside)}
        </FleetBatchButton>
      </>}
    </div>}
    {history && <div className="fleet-choice-history" onKeyDown={selectionKey}>
      <span role="status">{t("missions.space.choiceStep", {
        position: history.applied, total: history.moves.length, count: picked.size,
      })}{previous && "kind" in previous && " · " + selectionStepLabel(t, previous)}</span>
      <button type="button" ref={opener} aria-expanded={comparing} aria-controls={comparing ? panelId : undefined}
        onClick={() => comparing ? closeComparison() : setInspection({ history })}>
        {t("missions.space.choiceHistory")}
      </button>
      <FleetBatchButton {...guard} targets={previous?.before} actionKey={previous?.before} disabled={!previous} data-choice-undo
        title={previous && selectionStepLabel(t, previous)}
        aria-keyshortcuts="Control+Z Meta+Z" onClick={() => changeSelection("undo", previous && "keep" in previous ? "search" : "current")}>
        {previous && "kind" in previous ? t("missions.space.undoChoiceOrder")
          : t("missions.space.restoreChoice") + (previous ? " → " + previous.before.size : "")}
      </FleetBatchButton>
      <FleetBatchButton {...guard} targets={next?.after} actionKey={next?.after} disabled={!next} data-choice-redo
        title={next && selectionStepLabel(t, next)}
        aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" onClick={() => changeSelection("redo")}>
        {next && "kind" in next ? t("missions.space.redoChoiceOrder")
          : t("missions.space.redoChoice") + (next ? " → " + next.after.size : "")}
      </FleetBatchButton>
    </div>}
    {history && comparing && <ChoiceHistoryPanel id={panelId} history={history} rooms={rooms}
      initial={inspection?.initial} readDraft={readComparison} find={findComparison} changed={changed}
      apply={(position, target) => changeSelection({ position, target })} close={closeComparison}
      onKeyDown={selectionKey} />}
    {editing && <div className="fleet-choice-return" onKeyDown={selectionKey}>
      <span role="status" title={editLabel}>{editLabel}</span>
      <button type="button" data-return-preview aria-keyshortcuts="Escape" onClick={finishEdit}>
        {t("missions.space.returnToPreview")} · Esc
      </button>
    </div>}
    {blocks && block && <div className="fleet-choice-zone-order" onKeyDown={zoneKey}>
      <label className="fleet-zone-picker">
        {t("missions.space.zoneOrder")}
        <select ref={zonePicker} value={block.key} title={t("missions.space.zoneOrderHint")} aria-description={t("missions.space.zoneOrderHint")}
          aria-keyshortcuts={zonePositionLabel ? "F2" : undefined}
          onChange={event => setActiveId(blocks[event.target.selectedIndex]?.ids[0])}>
          {blocks.map(({ key, ids }, index) => {
            const first = order.get(ids[0])!;
            return <option key={key} value={key}>
              {index + 1} · #{first}{ids.length > 1 && "–#" + (first + ids.length - 1)} · {selectionZoneLabel(key)}
            </option>;
          })}
        </select>
      </label>
      <div className="fleet-choice-controls">
        {zoneButton("first", 0, "missions.space.firstChoice", "⇤")}
        {zoneButton("earlier", blockIndex - 1, "missions.space.earlier", "↑")}
        {zoneButton("later", blockIndex + 1, "missions.space.later", "↓")}
        {zoneButton("last", blocks.length - 1, "missions.space.lastChoice", "⇥")}
        {zonePositionLabel && current && positionButton("zone", current, zonePositionLabel)}
      </div>
      {zonePositionLabel && positionKind === "zone" && <OrderPositionInput key={block.key} {...guard}
        label={zonePositionLabel} kind="zone" index={blockIndex} total={blocks.length}
        itemAt={to => ({ id: blocks[to].key, name: selectionZoneLabel(blocks[to].key) })}
        move={moveZone} cancel={() => { setPositionEdit(undefined); zonePicker.current?.focus(); }} />}
    </div>}
    <ol ref={list} className="fleet-selection-order" aria-label={t("missions.space.order")} onKeyDown={selectionKey}>
      {choices}
    </ol>
  </>;
}
