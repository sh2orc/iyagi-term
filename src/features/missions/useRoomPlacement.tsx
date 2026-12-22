import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { useFleetWindow } from "./useFleetProgress";
import { useMissionGroups, type MissionGroup } from "./groupStorage";
import { FleetBatchButton } from "./FleetBatchButton";
import { RoomSelectionOrder, type OrderDraft, type OrderReader } from "./RoomSelectionOrder";
import { refineRooms, retainRefinements, type SelectionAction, type SelectionHistory } from "./roomSelectionHistory";
import { foldMissionSearch } from "./viewUtils";
import type { ZoneIndex } from "./RoomZones";
import { currentLayout, historyTarget, recordMove, type RoomHistory, type RoomMove, type RoomRosterOrder, type RoomSearch } from "./roomPlacementHistory";
import { handleHistoryKey } from "./moveHistory";
import { moveLabel, RoomHistoryPanel, type RoomHistoryDraft } from "./RoomHistoryPanel";
import type { FindPlacementRoom, PlacementRoom, ReturnToPreview } from "./RoomLayoutChanges";
import { RoomPlacementPreview, type PlacementPreviewDraft } from "./RoomPlacementPreview";
import { planRoomPlacement, type PlacementPlan } from "./roomPlacementPlan";

export type PlacementSource = "selection" | "selectionHistory" | "preview" | "history";
type Choice = { ids: Set<string>; snapshot: string | null; list?: OrderDraft; refinements?: SelectionHistory };
type PlacementPanel =
  | { kind: "preview"; groupId: string; initial?: PlacementPreviewDraft;
      fromRoom?: { opener: HTMLButtonElement; version: number } }
  | { kind: "history"; initial?: RoomHistoryDraft };
const roomDragType = "application/x-iyagi-room";
// Held by the open dashboard only. No room objects, drag state or DOM nodes cross views.
export type RoomPlacementDraft = {
  editing: boolean;
  name: string;
  choice?: Choice;
  query?: string;
  preview?: PlacementPreviewDraft;
  history?: RoomHistory;
  comparison?: RoomHistoryDraft;
  invalid?: boolean;
};

function placementIndex(missions: Mission[], zones?: ZoneIndex) {
  const index = new Map<string, PlacementRoom>();
  if (zones) {
    for (const [key, { items, label }] of zones) {
      items.forEach((mission, i) => index.set(mission.id, { mission, key, label, position: i + 1 }));
    }
  } else {
    for (const mission of missions) {
      index.set(mission.id, { mission, key: "repo:" + mission.repository_path, label: mission.repository_path });
    }
  }
  return index;
}

export function useRoomPlacement(missions: Mission[], { enabled, limit, cursor, selected, zones, zone, pins, roomSearch, roomRosterOrder, initial, find, locate }: {
  enabled: boolean;
  limit: number;
  cursor?: string;
  selected?: string;
  zones?: ZoneIndex;
  pins?: ReadonlySet<string>;
  roomSearch?: RoomSearch;
  roomRosterOrder?: RoomRosterOrder;
  zone?: string;
  initial?: RoomPlacementDraft;
  find: (source: PlacementSource) => FindPlacementRoom;
  locate: (id: string, group?: string) => void;
}) {
  const { t } = useI18n();
  const store = useMissionGroups();
  const [editing, setEditing] = useState(initial?.editing ?? false);
  const [choice, setChoice] = useState(initial?.choice);
  const readOrder = useRef<OrderReader>(null);
  const dragging = useRef<Choice | undefined>(undefined);
  const dropTarget = useRef<HTMLElement | null>(null);
  const [history, setHistory] = useState(initial?.history);
  const readComparison = useRef<() => RoomHistoryDraft>(null);
  const historyId = useId();
  const historyButton = useRef<HTMLButtonElement>(null);
  const toggleButton = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState(initial?.name ?? "");
  const [query, setQuery] = useState(initial?.query ?? "");
  const [openPanel, setOpenPanel] = useState<PlacementPanel | undefined>(() => {
    if (initial?.comparison && initial.history && currentLayout(initial.history) === store.snapshot) {
      return { kind: "history", initial: initial.comparison };
    }
    if (initial?.preview) return { kind: "preview", groupId: initial.preview.groupId, initial: initial.preview };
  });
  const panel = openPanel?.kind === "preview" ? openPanel : undefined;
  const historyPanel = openPanel?.kind === "history" ? openPanel : undefined;
  const showHistory = !!historyPanel;
  const readPreview = useRef<() => PlacementPreviewDraft>(null);
  const focusPreviewRoom = useRef<ReturnToPreview>(null);
  const previewOpener = useRef<HTMLButtonElement | null>(null);
  const previewPanel = useId();
  const destinationSearch = useRef<HTMLInputElement>(null);
  const destinationList = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState(() => initial?.invalid ? t("missions.fleet.selectionNotSaved") : "");
  const active = editing && enabled;
  // A zone is a viewport. Global filters and group edits still invalidate stale selections.
  const fallback = zones ? undefined : missions;
  const indexNeeded = active || showHistory;
  const byId = useMemo(() => indexNeeded ? placementIndex(fallback ?? [], zones) : undefined, [indexNeeded, fallback, zones]);
  const recoverable = useMemo(() => {
    if (!history || !roomSearch) return [];
    const ids = history.restoredIds ?? history.moves[history.recent].ids;
    return ids.filter(id => !byId?.has(id) && roomSearch.canReveal(id));
  }, [history, roomSearch, byId]);
  const valid = (source: Choice) => source.snapshot === store.snapshot && [...source.ids].every(id => byId?.has(id));
  const stale = !!choice && !valid(choice);
  const picked = active && !stale ? choice?.ids : undefined;
  const refinements = useMemo(() => retainRefinements(choice?.refinements, id => !!byId?.has(id)),
    [choice?.refinements, byId]);
  const { order, counts, entries } = useMemo(() => {
    const order = new Map<string, number>();
    const counts = new Map<string, number>();
    const entries: PlacementRoom[] = [];
    if (picked && byId) {
      for (const id of picked) {
        const item = byId.get(id)!;
        order.set(id, order.size + 1);
        counts.set(item.key, (counts.get(item.key) ?? 0) + 1);
        entries.push(item);
      }
    }
    return { order, counts, entries };
  }, [picked, byId]);
  // Changing the viewport should not rebuild the selection order or its search index.
  const local = useMemo(() => {
    if (!zone && picked) return picked;
    const ids = new Set<string>();
    for (const entry of entries) if (entry.key === zone) ids.add(entry.mission.id);
    return ids;
  }, [entries, zone, picked]);
  // Keep selected rooms beyond the current page without polling rooms in other zones.
  const { visible, next } = useFleetWindow(missions, limit, cursor, picked ? local : undefined, selected);
  const orderedDrafts = useMemo(() => entries.map(entry => entry.mission), [entries]);
  const placementGuard = {
    orderedDrafts,
    onTargetsChanged: () => setNotice(t("missions.space.reviewChoice")),
  };
  function clearDrag() {
    if (dropTarget.current) delete dropTarget.current.dataset.drop;
    dropTarget.current = null;
    dragging.current = undefined;
  }
  useLayoutEffect(() => clearDrag, [zone, active, choice]);
  useLayoutEffect(() => {
    if (stale) {
      clearDrag();
      setChoice(undefined);
    } else if (choice && choice.refinements !== refinements) setChoice({ ...choice, refinements });
    if (history && store.snapshot !== null && currentLayout(history) !== store.snapshot) {
      if (historyButton.current?.parentElement?.contains(document.activeElement)) toggleButton.current?.focus();
      setHistory(undefined);
      if (showHistory) setOpenPanel(undefined);
      setNotice(t("missions.space.undoChanged"));
    } else if (stale) setNotice(t("missions.fleet.selectionNotSaved"));
  }, [history, store.snapshot, choice, stale, refinements, showHistory, t]);
  const duplicate = !!name.trim() && store.groups.some(g => g.name.toLowerCase() === name.trim().toLowerCase());
  const searchable = store.groups.length > 6;
  const needle = searchable ? foldMissionSearch(query.trim()) : "";
  const destinations = useMemo(() => needle ? store.groups.filter(g => foldMissionSearch(g.name).includes(needle))
    : store.groups, [store.groups, needle]);
  // A room card can open a preview outside the destination search results.
  const preview = picked && panel ? store.groups.find(g => g.id === panel.groupId) : undefined;
  useLayoutEffect(() => {
    if (!panel) return;
    if (!preview) setOpenPanel(undefined);
    else if (panel.initial?.anchorId && !byId?.has(panel.initial.anchorId)) {
      // The view editor can temporarily unmount the preview while the floor is filtered.
      setOpenPanel({ ...panel, initial: { ...panel.initial, anchorId: null, onlyBlock: false } });
    }
  }, [panel, preview, byId]);

  function pausePanel() {
    if (choice && readOrder.current) setChoice({ ...choice, list: readOrder.current.draft() });
    const current = readPreview.current?.();
    const comparison = readComparison.current?.();
    if (current) setOpenPanel({ kind: "preview", groupId: current.groupId, initial: current });
    else if (comparison) setOpenPanel({ kind: "history", initial: comparison });
  }

  const draft = useCallback((): RoomPlacementDraft | undefined => editing || history ? {
    editing, name, choice: choice && { ...choice, list: readOrder.current?.draft() ?? choice.list },
    history, query: searchable ? query : undefined,
    preview: preview ? readPreview.current?.() ?? panel?.initial : undefined,
    comparison: historyPanel ? readComparison.current?.() ?? historyPanel.initial : undefined,
  } : undefined, [editing, name, choice, history, searchable, query, preview, panel, historyPanel]);

  function closePreview() {
    setOpenPanel(undefined);
    const roomButton = panel?.fromRoom?.opener;
    if (roomButton?.isConnected) roomButton.focus();
    else (previewOpener.current ?? destinationSearch.current ?? toggleButton.current)?.focus();
  }

  function previewAtRoom(group: MissionGroup, anchorId: string, opener: HTMLButtonElement) {
    if (!picked || picked.has(anchorId) || !byId?.has(anchorId)) return;
    const mode = preview === group && readPreview.current?.().mode === "after" ? "after" : "before";
    setOpenPanel({
      kind: "preview", groupId: group.id,
      initial: { groupId: group.id, mode, anchorId, anchorQuery: "", onlyBlock: false },
      // A repeated request for the same room also clears any old search and restores focus.
      fromRoom: { opener, version: (panel?.fromRoom?.version ?? 0) + 1 },
    });
  }

  function focusDestination(event: KeyboardEvent, fromSearch = false) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const key = event.key;
    if (fromSearch ? key !== "ArrowDown" && key !== "Enter" : !["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
    event.preventDefault();
    if (key === "Enter" && event.repeat) return;
    const focusPreview = fromSearch ? !!picked
      : event.target instanceof HTMLButtonElement && event.target.hasAttribute("data-preview-group");
    const selector = focusPreview ? "[data-preview-group]" : "[data-destination-quick]";
    const buttons = destinationList.current?.querySelectorAll<HTMLButtonElement>(selector);
    if (!buttons?.length) return;
    const index = fromSearch ? -1 : Array.from(buttons).findIndex(button => button === event.target);
    const next = key === "Home" ? 0 : key === "End" ? buttons.length - 1 : index + (key === "ArrowUp" ? -1 : 1);
    if (next < 0) destinationSearch.current?.focus();
    else buttons[next]?.focus();
  }

  function rosterFor(group: MissionGroup) {
    return zones?.get("group:" + group.name)?.items ?? missions;
  }

  function updateSelection(ids: Set<string>) {
    setNotice("");
    setChoice(ids.size ? { ids, snapshot: store.snapshot } : undefined);
  }

  function reviewRefinement() {
    setNotice(t("missions.space.reviewRefinement"));
  }
  // Filters and order changes stay in the draft. Picking or dropping rooms starts a new selection.
  function refineSelection(action: SelectionAction) {
    const list = readOrder.current?.draft();
    if (!choice || !picked || !list || !store.unchanged()) {
      reviewRefinement();
      return;
    }
    const next = refineRooms(picked, refinements, {
      query: list.query, active: list.active, zone: list.zone, outside: list.outside,
    }, action);
    if (!next) return;
    setChoice({ ...next, snapshot: choice.snapshot });
    setNotice("");
    return next.list;
  }

  // Stop at membership changes. Comparing neighbours must never add rooms
  // back to the selection, drop rooms, or fall through to saved layout undo.
  const previousOrder = refinements?.moves[refinements.applied - 1];
  const nextOrder = refinements?.moves[refinements.applied];
  const undo = previousOrder && "kind" in previousOrder ? previousOrder : undefined;
  const redo = nextOrder && "kind" in nextOrder ? nextOrder : undefined;
  const orderHistory = {
    undo, redo, changed: reviewRefinement,
    restore(forward: boolean) {
      const target = forward ? redo?.after : undo?.before;
      if (!refinements || !target) return false;
      return !!refineSelection({ position: refinements.applied + (forward ? 1 : -1), target });
    },
  };

  function selectShown(items: Mission[]) {
    const all = !!picked && items.every(m => picked.has(m.id));
    return <FleetBatchButton className="fleet-pick-shown" orderedDrafts={items} actionKey={all ? "clear" : "select"}
      onTargetsChanged={() => setNotice(t("missions.fleet.visibleChanged"))}
      onClick={() => {
        const ids = new Set(picked);
        for (const m of items) {
          if (all) ids.delete(m.id);
          else ids.add(m.id);
        }
        updateSelection(ids);
      }}>
      {t(all ? "missions.groups.unselectShown" : "missions.fleet.selectVisible", { count: items.length })}
    </FleetBatchButton>;
  }

  function move(source: Choice, group?: MissionGroup, { before, create, proposed }: {
    before?: string; create?: boolean; proposed?: PlacementPlan;
  } = {}) {
    if (!store.available || store.snapshot === null) {
      setNotice(t("missions.groups.failed"));
      return;
    }
    if (!active || !valid(source)) {
      setChoice(undefined);
      setNotice(t("missions.fleet.selectionNotSaved"));
      return;
    }
    if (before && source.ids.has(before)) return;
    let ids = [...source.ids];
    let action: RoomMove["action"];
    let result;
    if (create) {
      if (!name.trim() || duplicate) return;
      action = "create";
      result = store.save(null, name, ids, true);
    } else if (group) {
      const plan = proposed ?? planRoomPlacement(group, source.ids, rosterFor(group), before ? "before" : "end", before);
      if (!plan) return;
      ids = plan.ids;
      action = plan.incoming ? "move" : "order";
      result = store.save(group.id, group.name, plan.members, true);
    } else {
      const assigned = new Set(store.groups.flatMap(g => g.members));
      ids = ids.filter(id => assigned.has(id));
      if (!ids.length) {
        setNotice(t("missions.space.alreadyHome"));
        return;
      }
      action = "detach";
      result = store.detach(source.ids);
    }
    if ("error" in result) {
      setNotice(t(result.error === "changed" ? "missions.groups.saveChanged" : "missions.groups.failed"));
      return;
    }
    if (result.snapshot === store.snapshot) {
      setNotice(t("missions.space.unchanged"));
      return;
    }
    setChoice(undefined);
    setQuery("");
    if (create) setName("");
    const destination = create ? name.trim() : group?.name;
    setHistory(recordMove(history, { before: store.snapshot, after: result.snapshot, ids, action, destination }));
    setNotice("");
    const first = roomSearch ? ids.find(id => roomSearch.matches(id, destination ?? "")) : ids[0];
    if (first) locate(first, destination);
    else toggleButton.current?.focus();
  }

  function restoreAt(position: number, fromHistory?: { ids: string[]; focusId?: string }) {
    if (!history) return;
    const step = historyTarget(history, position);
    if (!step) return;
    if (!store.available) {
      setNotice(t("missions.groups.failed"));
      return;
    }
    const result = store.restore(step.snapshot, step.expected);
    if ("error" in result) {
      if (result.error === "changed") {
        clearDrag();
        setChoice(undefined);
        setHistory(undefined);
        setOpenPanel(undefined);
        if (fromHistory) toggleButton.current?.focus();
      }
      setNotice(t(result.error === "changed" ? "missions.space.undoChanged" : "missions.groups.failed"));
      return;
    }
    clearDrag();
    setHistory(fromHistory ? { ...step.next, restoredIds: fromHistory.ids } : step.next);
    const message = fromHistory ? t("missions.space.historyRestored", { position })
      : t(position > history.applied ? "missions.space.redone" : "missions.space.undone");
    // A restored group name can remove or reintroduce a room even though the query hasn't changed.
    const destinations = new Map<string, string>();
    const candidates = new Set(fromHistory ? [] : step.move.ids);
    if (fromHistory?.focusId) candidates.add(fromHistory.focusId);
    if (roomSearch && picked) for (const id of picked) candidates.add(id);
    for (const group of result.groups) {
      if (!candidates.size) break;
      for (const id of group.members) if (candidates.delete(id)) destinations.set(id, group.name);
    }
    const matches = (id: string) => !roomSearch || roomSearch.matches(id, destinations.get(id) ?? "");
    const clearsChoice = picked && roomSearch && [...picked].some(id => !matches(id));
    setNotice(clearsChoice ? message + " " + t("missions.space.historyChoiceCleared") : message);
    if (picked) setChoice(clearsChoice ? undefined : { ids: picked, snapshot: step.snapshot });
    if (fromHistory) closeHistory();
    const index = byId ?? placementIndex(missions, zones);
    const first = fromHistory ? fromHistory.focusId
      : step.move.ids.find(id => index.has(id) && matches(id)) ??
        step.move.ids.find(id => roomSearch?.canReveal(id) && matches(id));
    if (first) locate(first, destinations.get(first));
    else historyButton.current?.focus();
  }

  function restore(redo: boolean) {
    if (history) restoreAt(history.applied + (redo ? 1 : -1));
  }

  function historyKey(event: KeyboardEvent) {
    if (active && history) handleHistoryKey(event, restore);
  }

  function drop(group?: MissionGroup, before?: string) {
    return {
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!dragging.current || !event.dataTransfer.types.includes(roomDragType)) return;
        event.stopPropagation();
        if (before && dragging.current.ids.has(before)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (dropTarget.current === event.currentTarget) return;
        if (dropTarget.current) delete dropTarget.current.dataset.drop;
        dropTarget.current = event.currentTarget;
        event.currentTarget.dataset.drop = before ? "before" : "append";
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (dropTarget.current !== event.currentTarget || (event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget))) return;
        delete event.currentTarget.dataset.drop;
        dropTarget.current = null;
      },
      onDrop(event: DragEvent) {
        const source = dragging.current;
        if (!source || !event.dataTransfer.types.includes(roomDragType)) return;
        event.preventDefault();
        event.stopPropagation();
        clearDrag();
        move(source, group, { before });
      },
    };
  }

  function closeHistory() {
    setOpenPanel(undefined);
    historyButton.current?.focus();
  }

  function cancelStep() {
    // The selection comparison can stay open alongside a destination or move preview.
    const focusedPanel = document.activeElement?.closest(".fleet-room-history")?.id;
    const inPlacement = (preview && focusedPanel === previewPanel) || (showHistory && focusedPanel === historyId);
    if (!inPlacement && readOrder.current?.closeComparison()) return true;
    if (preview) {
      closePreview();
      return true;
    }
    if (showHistory && enabled) {
      closeHistory();
      return true;
    }
    if (!active) return false;
    clearDrag();
    if (picked) setChoice(undefined);
    else {
      setQuery("");
      setEditing(false);
    }
    toggleButton.current?.focus();
    return true;
  }

  const toggle = enabled && <button ref={toggleButton} type="button" onKeyDown={historyKey} aria-pressed={active} onClick={() => {
    setEditing(!active);
    setChoice(undefined);
    setQuery("");
    setNotice("");
    clearDrag();
  }}>{t(active ? "missions.space.finish" : "missions.space.arrange")}</button>;

  const previous = history && history.moves[history.applied - 1];
  const following = history && history.moves[history.applied];
  const feedback = enabled && (history || !!notice) && <div className="fleet-placement-feedback" onKeyDown={historyKey}>
    <span role="status">{notice || (previous ? moveLabel(t, previous) : t("missions.space.undone"))}</span>
    {history && <>
      {roomSearch && recoverable.length > 0 && <FleetBatchButton className="fleet-reveal-moved"
        targets={recoverable} actionKey={JSON.stringify([roomSearch.query, recoverable[0]])}
        onTargetsChanged={() => setNotice(t("missions.space.historyReview"))}
        onClick={() => {
          const id = recoverable[0];
          roomSearch.clear();
          locate(id, store.groups.find(group => group.members.includes(id))?.name);
        }}>
        {t("missions.space.revealMoved", { count: recoverable.length })}
      </FleetBatchButton>}
      <button type="button" ref={historyButton} aria-expanded={showHistory} aria-controls={showHistory ? historyId : undefined}
        onClick={() => setOpenPanel(showHistory ? undefined : { kind: "history" })}>
        {t("missions.space.historyTitle")} · {history.moves.length}
      </button>
      <button type="button" disabled={!previous} title={previous && moveLabel(t, previous)}
        aria-keyshortcuts={active ? "Control+Z Meta+Z" : undefined} onClick={() => restore(false)}>
        {t("missions.space.undo")}
      </button>
      <button type="button" disabled={!following} title={following && moveLabel(t, following)}
        aria-keyshortcuts={active ? "Control+Shift+Z Meta+Shift+Z Control+Y" : undefined} onClick={() => restore(true)}>
        {t("missions.space.redo")}
      </button>
      {historyPanel && byId && <RoomHistoryPanel id={historyId} history={history}
        initial={historyPanel.initial} readDraft={readComparison} groups={store.available ? store.groups : undefined}
        rooms={byId} roomSearch={roomSearch} pins={pins} rosterOrder={roomRosterOrder} picked={picked} find={find("history")}
        restore={(position, ids, focusId) => restoreAt(position, { ids, focusId })} close={closeHistory}
        changed={() => setNotice(t("missions.space.historyReview"))} />}
    </>}
  </div>;

  const tools = active && <div className="fleet-arrange" onKeyDown={historyKey}>
    <span>{t(picked && picked.size > 1 ? "missions.space.choiceHint" : "missions.space.moveHint")}</span>
    {picked && byId && <RoomSelectionOrder rooms={byId} findComparison={find("selectionHistory")}
      previewId={preview?.id} returnToPreview={(id, origin) => focusPreviewRoom.current?.(id, origin)}
      floorZone={zone} clearChanged={placementGuard.onTargetsChanged}
      entries={entries} picked={picked} local={local} counts={counts} find={find("selection")}
      order={order} initial={choice?.list} readDraft={readOrder}
      history={refinements} refine={refineSelection}
      orderedDrafts={orderedDrafts} changed={reviewRefinement}
      update={ids => {
        if (!ids.size) toggleButton.current?.focus();
        updateSelection(ids);
      }} />}
    {searchable && <div className="fleet-destination-search">
      <input type="search" ref={destinationSearch} value={query} onChange={event => {
        const value = event.target.value;
        setQuery(value);
        if (preview && !foldMissionSearch(preview.name).includes(foldMissionSearch(value.trim()))) setOpenPanel(undefined);
      }}
        placeholder={t("missions.space.searchDestinations")} aria-label={t("missions.space.searchDestinations")}
        onKeyDown={event => {
          focusDestination(event, true);
          if (event.key !== "Escape" || !query || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          setQuery("");
        }} />
      {query && <button type="button" onClick={() => setQuery("")}>{t("missions.groups.clearSearch")}</button>}
    </div>}
    {store.groups.length > 0 && <div className="fleet-destinations" ref={destinationList} onKeyDown={event => focusDestination(event)}>
      {!destinations.length && <span role="status">{t("missions.space.noDestination")}</span>}
      {destinations.map(g => {
        const existing = counts.get("group:" + g.name) ?? 0;
        const expanded = preview === g;
        const quick = t("missions.space.quickPlacement", { name: g.name });
        const summary = picked && existing > 0
          ? t("missions.space.destinationCounts", { incoming: picked.size - existing, existing }) : undefined;
        return <div className="fleet-destination" key={g.id}>
          <FleetBatchButton data-destination-quick={g.id} {...placementGuard} {...drop(g)} aria-disabled={!picked}
            title={quick} aria-label={quick} aria-description={summary}
            onClick={() => { if (picked && choice) move(choice, g); }}>
            <bdi>{g.name}</bdi>
            {summary && <small>{summary}</small>}
          </FleetBatchButton>
          {picked && <button type="button" data-preview-group={g.id} aria-expanded={expanded}
            aria-controls={expanded ? previewPanel : undefined} aria-label={t("missions.space.previewGroup", { name: g.name })}
            ref={expanded ? previewOpener : undefined}
            onClick={() => {
              if (expanded) return closePreview();
              setOpenPanel({ kind: "preview", groupId: g.id });
            }}>{t("missions.space.preview")}</button>}
        </div>;
      })}
    </div>}
    {preview && picked && choice && byId && <RoomPlacementPreview
      key={JSON.stringify([preview.id, panel?.fromRoom?.version])} id={previewPanel}
      focusOnOpen={!panel?.initial || !!panel?.fromRoom}
      initial={panel?.initial} readDraft={readPreview} pins={pins} rosterOrder={roomRosterOrder} matchesInGroup={roomSearch?.matches}
      orderEditor={readOrder} focusSelection={focusPreviewRoom} orderHistory={orderHistory}
      group={preview} groups={store.groups} picked={picked} selectionOrder={order} orderedDrafts={orderedDrafts} roster={rosterFor(preview)}
      rooms={byId} find={find("preview")} close={closePreview} changed={placementGuard.onTargetsChanged}
      apply={proposed => move(choice, preview, { proposed })} />}
    <div className="fleet-arrange-actions">
      <FleetBatchButton {...placementGuard} {...drop()} aria-disabled={!picked} onClick={() => { if (picked && choice) move(choice); }}>
        {t("missions.space.home")}
      </FleetBatchButton>
      <input type="text" maxLength={48} value={name} onChange={event => setName(event.target.value)}
        placeholder={t("missions.groups.name")} aria-label={t("missions.groups.name")} />
      <FleetBatchButton {...placementGuard} actionKey={name.trim()} disabled={!picked || duplicate || !name.trim()}
        onClick={() => { if (choice) move(choice, undefined, { create: true }); }}>{t("missions.groups.create")}</FleetBatchButton>
    </div>
    {duplicate && <span role="status">{t("missions.groups.duplicate")}</span>}
  </div>;

  function roomProps(m: Mission, group?: MissionGroup) {
    if (!active) return {};
    return {
      draggable: !picked || picked.has(m.id),
      "data-picked": picked?.has(m.id) || undefined,
      "data-pick-order": order.get(m.id),
      onDragStart(event: DragEvent) {
        if (picked && !picked.has(m.id)) { event.preventDefault(); return; }
        const source = picked?.has(m.id) && choice ? choice : { ids: new Set([m.id]), snapshot: store.snapshot };
        dragging.current = source;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(roomDragType, "room");
        setNotice("");
      },
      onDragEnd: clearDrag,
      ...(group ? drop(group, m.id) : {}),
    };
  }

  function placeButton(group: MissionGroup, before?: string, name?: string) {
    const position = before && byId?.get(before)?.position;
    const reference = before ? [group.name, position && t("missions.space.floorNumber", { position }), name || before]
      .filter(Boolean).join(" · ") : undefined;
    const quick = <FleetBatchButton {...placementGuard} actionKey={JSON.stringify([group.id, before])} disabled={!picked}
      data-place-before={before} aria-description={reference}
      onClick={() => { if (picked && choice) move(choice, group, { before }); }}>
      {t(before ? "missions.space.before" : "missions.space.place")}
    </FleetBatchButton>;
    if (!before) return quick;
    return <div className="fleet-room-placement">
      <button type="button" data-preview-room={before} aria-label={t("missions.space.previewRelative") + " · " + reference}
        onClick={event => previewAtRoom(group, before, event.currentTarget)}>
        {t("missions.space.previewRelative")}
      </button>
      {quick}
    </div>;
  }
  return { visible, next, active, toggle, tools, feedback, cancelStep, historyKey, roomProps, updateSelection, selectShown,
    drop, store, picked, counts, placeButton, draft, pausePanel, position: (id: string) => byId?.get(id)?.position };
}
