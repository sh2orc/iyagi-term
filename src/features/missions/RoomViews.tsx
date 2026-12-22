import { useCallback, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { FleetBatchButton } from "./FleetBatchButton";
import type { AttentionPosition } from "./attentionDirectory";
import { roomViewNameTaken, type RoomView, type RoomViewStore } from "./roomViewStorage";
import { emptySearch, RoomViewFinder, ViewPinButton, type ViewSearch } from "./RoomViewFinder";
import type { PinComparison } from "./PinHistoryPanel";
import type { RoomViewAttention } from "./useRoomViewAttention";
import type { usePinHistory } from "./useViewPinOrder";
import { foldMissionSearch } from "./viewUtils";
import { revealPressedTab } from "./useMapSelection";

export type RoomViewScope = {
  store: RoomViewStore;
  active?: RoomView;
  candidates: Mission[];
  count: number;
  choose: (view?: RoomView, zone?: string) => void;
};

export type ViewOrigin = { list: AttentionPosition; roomViewId?: string; zone?: string };
type Edit = {
  snapshot: string;
  original?: RoomView;
  appendTo?: RoomView;
  name: string;
  rooms: Set<string>;
  origin?: ViewOrigin;
};
export type RoomViewDraft = { edit: Edit; query: string; onlySelected: boolean; limit: number };
export type RoomViewEditor = {
  draft: () => RoomViewDraft | undefined;
  search?: ViewSearch;
  closeFinder: () => boolean;
  fromAttention: (ids: string[], origin: ViewOrigin) => void;
  cancel: () => void;
};
const pageSize = 24;

// Keep the draft tied to the version the user saw until they review the change.
function viewRecovery(edit: Edit, views: RoomView[]) {
  const { original } = edit;
  const before = original ?? edit.appendTo;
  const latest = before && views.find(view => view.id === before.id);
  const removed: string[] = [];
  if (original && (!latest || latest.name !== original.name || latest.zoom !== original.zoom ||
      latest.side !== original.side || latest.rooms.length !== original.rooms.length ||
      latest.rooms.some((id, index) => id !== original.rooms[index]))) {
    return { action: "copyDraft", latest, removed };
  }
  if (edit.appendTo) {
    if (!latest) return { action: "chooseAgain", latest, removed };
    // A former duplicate was never a pending addition. Don't undo a removal from another window.
    const current = new Set(latest.rooms);
    for (const id of edit.appendTo.rooms) if (edit.rooms.has(id) && !current.has(id)) removed.push(id);
  }
  return { action: "refresh", latest, removed };
}

function RoomDetails({ ids, candidates, summary }: { ids: string[]; candidates: Mission[]; summary: string }) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(pageSize);
  const [expanded, setExpanded] = useState(false);
  const titles = useMemo(() => {
    if (!expanded) return;
    const wanted = new Set(ids.slice(0, limit));
    const names = new Map<string, string>();
    for (const mission of candidates) {
      if (wanted.has(mission.id)) names.set(mission.id, mission.title);
      if (names.size === wanted.size) break;
    }
    return names;
  }, [expanded, candidates, ids, limit]);
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{summary}</summary>
    {expanded && <ul>
      {ids.slice(0, limit).map(id => {
        const title = titles?.get(id);
        return <li key={id}>{title && <><bdi>{title}</bdi> · </>}<bdi>{id}</bdi></li>;
      })}
    </ul>}
    {expanded && ids.length > limit && <button type="button" onClick={() => setLimit(limit + pageSize)}>
      {t("missions.fleet.showMore", { count: ids.length - limit })}
    </button>}
  </details>;
}

export function RoomViews({ scope, saved, showReview, zoom, side, open, onEditorChange, arranging, picked, zoneRooms,
  groupNames, initial, initialSearch, pinHistory, disconnected, jump, read }: {
  saved?: RoomViewAttention;
  pinHistory: ReturnType<typeof usePinHistory>;
  initialSearch?: ViewSearch;
  disconnected: boolean;
  jump: (view: RoomView, roomId: string) => void;
  showReview: boolean;
  initial?: RoomViewDraft;
  read: Ref<RoomViewEditor>;
  scope: RoomViewScope;
  zoom: number;
  side: number;
  open: boolean;
  onEditorChange: (action: "open" | "cancel" | "saved", origin?: ViewOrigin) => void;
  arranging: boolean;
  picked?: ReadonlySet<string>;
  zoneRooms?: Mission[];
  groupNames: ReadonlyMap<string, string>;
}) {
  const { t } = useI18n();
  const { store, active, candidates, count, choose } = scope;
  const views = saved?.views ?? store.views;
  const { pinned } = store;
  const [pinError, setPinError] = useState<"pinChanged" | "pinFailed" | "pinHistoryCleared">();
  const hadHistory = useRef(!!pinHistory.current || !!initialSearch?.comparison);
  useLayoutEffect(() => {
    if (hadHistory.current && !pinHistory.current && pinned) {
      setPinError(message => message ?? "pinHistoryCleared");
    }
    hadHistory.current = !!pinHistory.current;
  }, [pinHistory.current, pinned]);
  const [search, setSearch] = useState(initialSearch ?? emptySearch);
  const readComparison = useRef<PinComparison>(null);
  const finderId = useId();
  const finderToggle = useRef<HTMLButtonElement>(null);
  const finding = search.open && !open && !arranging && !!saved;
  const [edit, setEdit] = useState(initial?.edit);
  const [query, setQuery] = useState(initial?.query ?? "");
  const [onlySelected, setOnlySelected] = useState(initial?.onlySelected ?? false);
  const [limit, setLimit] = useState(initial?.limit ?? pageSize);
  const [missingLimit, setMissingLimit] = useState(pageSize);
  useImperativeHandle(read, (): RoomViewEditor => ({
    draft: () => open && edit ? { edit, query, onlySelected, limit } : undefined,
    get search() {
      if (search === emptySearch) return undefined;
      return finding ? { ...search, comparison: readComparison.current ?? undefined } : search;
    },
    closeFinder,
    fromAttention: (ids, origin) => start(null, undefined, { ids, origin }),
    cancel,
  }));
  const [remove, setRemove] = useState(false);
  const [notice, setNotice] = useState("");
  const opener = useRef<HTMLButtonElement | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const choices = useRef<HTMLDivElement>(null);
  const onlyToggle = useRef<HTMLButtonElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const destination = useRef<HTMLSelectElement>(null);
  const duplicateHint = useId();
  const focusAfterRecovery = useRef<"name" | "destination" | null>(null);
  const removedChoice = useRef<number | undefined>(undefined);
  const needle = foldMissionSearch(query.trim());
  const stale = !!(open && edit && edit.snapshot !== store.snapshot);
  const recovery = useMemo(() => stale && edit && store.views ? viewRecovery(edit, store.views) : undefined,
    [stale, edit, store.views]);
  // Keep the original selection intact when switching destinations. Only new rooms are editable in add mode.
  const target = edit?.appendTo;
  const duplicate = useMemo(() => !!(open && !stale && !remove && !target && store.views && edit?.name.trim() &&
    roomViewNameTaken(store.views, edit.original?.id, edit.name)),
  [open, stale, remove, target, store.views, edit?.original?.id, edit?.name]);
  const existing = useMemo(() => target && new Set(target.rooms), [target]);
  const requested = edit?.rooms;
  const { selected, overlap } = useMemo(() => {
    const overlap: string[] = [];
    if (!existing || !requested) return { selected: requested, overlap };
    const selected = new Set<string>();
    for (const id of requested) {
      if (existing.has(id)) overlap.push(id);
      else selected.add(id);
    }
    return { selected, overlap };
  }, [existing, requested]);
  const additionCount = selected?.size ?? 0;
  const zoneChoices = useMemo(() => open && zoneRooms
    ? zoneRooms.filter(m => !existing?.has(m.id) && !requested?.has(m.id)) : [],
  [open, existing, requested, zoneRooms]);
  const filter = onlySelected ? selected : undefined;
  const matches = useMemo(() => {
    if (!open) return [];
    if (!existing && !needle && !filter) return candidates;
    return candidates.filter(m => !existing?.has(m.id) && (!filter || filter.has(m.id)) && (!needle ||
      [m.title, m.id, m.repository_path, groupNames.get(m.id) ?? ""].some(value => foldMissionSearch(value).includes(needle))));
  }, [open, candidates, needle, groupNames, filter, existing]);
  const shown = matches.slice(0, limit);
  const all = shown.length > 0 && shown.every(m => selected?.has(m.id));
  const missing = useMemo(() => {
    if (!open || !selected) return [];
    const ids = new Set(selected);
    for (const m of candidates) ids.delete(m.id);
    return [...ids];
  }, [open, selected, candidates]);
  useLayoutEffect(() => {
    if (open || (!opener.current && !edit)) return;
    setEdit(undefined);
    const button = opener.current;
    opener.current = null;
    if (button?.isConnected) button.focus();
    else bar.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"], .fleet-new-view')?.focus();
  }, [open, edit]);
  useLayoutEffect(() => {
    revealPressedTab(tabs.current);
  }, [active?.id, arranging, views]);
  useLayoutEffect(() => {
    if (choices.current) choices.current.scrollTop = 0;
  }, [needle, onlySelected, target?.id]);
  useLayoutEffect(() => {
    if (stale) setRemove(false);
    if (!focusAfterRecovery.current) return;
    const field = focusAfterRecovery.current === "destination" ? destination.current : nameField.current;
    focusAfterRecovery.current = null;
    (field ?? nameField.current)?.focus();
    if (duplicate) nameField.current?.select();
  }, [stale, edit?.snapshot, duplicate]);
  useLayoutEffect(() => {
    const row = removedChoice.current;
    if (row === undefined) return;
    removedChoice.current = undefined;
    const boxes = choices.current?.querySelectorAll<HTMLInputElement>(":scope > label > input");
    if (boxes?.length) boxes[Math.min(row, boxes.length - 1)].focus();
    else onlyToggle.current?.focus();
  }, [selected]);
  useLayoutEffect(() => { setNotice(""); }, [arranging]);
  useLayoutEffect(() => {
    if (search.open && !finding) setSearch({ ...search, open: false });
    // The finder owns its live comparison. Consume the saved position once on mount.
    else if (search.comparison && (finding || search.comparison.history !== pinHistory.current)) {
      setSearch({ ...search, comparison: undefined });
    }
  }, [finding, search, pinHistory.current]);
  function closeFinder() {
    if (!finding) return false;
    setPinError(undefined);
    setSearch(emptySearch);
    finderToggle.current?.focus();
    return true;
  }
  function selectFound(view: RoomView, roomId?: string, comparison?: PinComparison) {
    setPinError(undefined);
    setSearch({ ...search, open: false, comparison });
    if (roomId) return jump(view, roomId);
    const button = Array.from(tabs.current?.querySelectorAll<HTMLButtonElement>("[data-view-id]") ?? [])
      .find(tab => tab.dataset.viewId === view.id);
    button?.focus();
    choose(view);
  }
  function start(button: HTMLButtonElement | null, view?: RoomView, results?: { ids: string[]; origin: ViewOrigin }) {
    if (store.snapshot === null || !store.views) return;
    setPinError(undefined);
    if (finding) setSearch({ ...search, open: false, comparison: readComparison.current ?? undefined });
    opener.current = button;
    setEdit({ snapshot: store.snapshot, original: view, name: view?.name ?? "",
      rooms: new Set(results?.ids ?? view?.rooms ?? picked), origin: results?.origin });
    setOnlySelected(!!results);
    setQuery("");
    setLimit(pageSize);
    setMissingLimit(pageSize);
    setRemove(false);
    setNotice("");
    onEditorChange("open");
  }
  function cancel() {
    onEditorChange("cancel", edit?.origin);
    setNotice("");
  }
  function change(ids: string[], checked: boolean) {
    if (!edit) return;
    const rooms = new Set(edit.rooms);
    for (const id of ids) {
      if (checked) rooms.add(id);
      else rooms.delete(id);
    }
    setEdit({ ...edit, rooms });
    setNotice("");
  }
  const canChooseTarget = !edit?.original && (!!store.views?.length || !!target);
  function recover() {
    if (!edit || !recovery || store.snapshot === null) return;
    focusAfterRecovery.current = target ? "destination" : "name";
    const rooms = new Set(edit.rooms);
    for (const id of recovery.removed) rooms.delete(id);
    setEdit({ ...edit, snapshot: store.snapshot, rooms,
      original: recovery.action === "copyDraft" ? undefined : edit.original,
      appendTo: target && recovery.latest });
    setNotice(t("missions.views.reviewDraft"));
  }
  function save() {
    if (!edit || stale || duplicate || (remove && !edit.original)) return;
    if (target && !selected?.size) return;
    const savedName = target?.name ?? edit.name.trim();
    const result = target && selected
      ? store.write(edit.snapshot, target.id, {
          name: target.name, rooms: [...target.rooms, ...selected], zoom: target.zoom, side: target.side,
        })
      : store.write(edit.snapshot, edit.original?.id, remove ? undefined : {
          name: edit.name, rooms: [...edit.rooms], zoom, side,
        });
    if ("error" in result) {
      setNotice(t(`missions.views.${result.error}`));
      return;
    }
    onEditorChange("saved", edit.origin);
    setNotice(arranging ? t("missions.views.saved", { name: savedName }) : "");
    if (!arranging) choose(result.saved);
  }
  const chooseTab = useCallback((view?: RoomView) => {
    setPinError(undefined);
    setSearch(current => current.open ? { ...current, open: false } : current);
    choose(view);
  }, [choose]);
  function pinView(view: RoomView, changed: boolean) {
    const error = changed ? "pinChanged" : store.setPinned(view.id, !pinned?.has(view.id));
    setPinError(error);
    return !error;
  }
  // Typing in the finder or editor should not rebuild every saved-view tab.
  const activeId = active?.id;
  const counts = saved?.counts;
  const viewTabs = useMemo(() => !arranging && !!views?.length && (
    <div ref={tabs} className="fleet-view-tabs" role="group" aria-label={t("missions.views.title")}>
      <button type="button" disabled={open} aria-pressed={!activeId} onClick={() => chooseTab()}>
        {t("missions.views.all")}
      </button>
      {views.map(view => {
        const row = counts?.get(view.id);
        const visible = row?.visible ?? view.rooms.length;
        const attention = row?.attention ?? 0;
        const summary = t("missions.views.visible", { count: visible, total: view.rooms.length });
        const alert = attention ? t("missions.space.attentionCount", { count: attention }) : "";
        const remaining = attention - (row?.reviewed ?? 0);
        const review = showReview && attention ? t("missions.space.unreviewedCount", { count: remaining }) : "";
        const isPinned = pinned?.has(view.id);
        const label = [view.name, isPinned && t("missions.fleet.pinned"), summary, alert, review].filter(Boolean).join(" · ");
        return <button type="button" key={view.id} data-view-id={view.id} title={label} aria-label={label}
          disabled={open} aria-pressed={view.id === activeId} onClick={() => chooseTab(view)}>
          {isPinned && <span className="fleet-view-star" aria-hidden="true">★</span>}
          <bdi>{view.name}</bdi>
          <b>{visible < view.rooms.length || view.id === activeId ? visible + "/" : ""}{view.rooms.length}</b>
          {attention > 0 && <strong>! {attention}</strong>}
          {review && <span className="fleet-unreviewed-count" data-empty={!remaining}>{review}</span>}
        </button>;
      })}
    </div>
  ), [arranging, views, pinned, activeId, counts, showReview, open, chooseTab, t]);
  if (!store.views && !open) return <span role="status">{t("missions.views.failed")}</span>;
  if (arranging && !picked && !active && !open && !notice) return null;
  return <div className="fleet-saved-views" onKeyDown={event => {
    if (!open || event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.target instanceof HTMLSelectElement && globalThis.CSS?.supports?.("selector(:open)") && event.target.matches(":open")) return;
    event.preventDefault();
    if (event.repeat) return;
    if (remove) setRemove(false);
    else if (query && event.target instanceof HTMLInputElement && event.target.type === "search") setQuery("");
    else cancel();
  }}>
    <div className="fleet-view-bar" ref={bar}>
      {!arranging && !!store.views?.length && <>
        {viewTabs}
        {saved && <button type="button" ref={finderToggle} className="fleet-find-view" disabled={open}
          aria-expanded={finding} aria-controls={finding ? finderId : undefined}
          onClick={() => finding ? closeFinder() : setSearch({ ...search, open: true })}>{t("missions.views.find")}</button>}
        {active && pinned && <ViewPinButton view={active} pinned={pinned.has(active.id)} disabled={open} onPin={pinView} />}
        {active && <button type="button" disabled={open} className="fleet-edit-view"
          onClick={event => start(event.currentTarget, active)}>{t("missions.views.edit")}</button>}
      </>}
      {arranging && active && <span><bdi>{active.name}</bdi> · {count}/{active.rooms.length}</span>}
      {(!arranging || picked || open) && <button type="button" className="fleet-new-view" disabled={open}
        onClick={event => start(event.currentTarget)}>
        {t(arranging ? "missions.views.fromSelection" : store.views?.length ? "missions.views.saveRooms" : "missions.views.create")}
      </button>}
    </div>
    {!arranging && !open && !!views?.length && (!pinned || pinError) &&
      <span role="status">{t(!pinned || pinError === "pinFailed" ? "missions.views.pinFailed"
        : pinError === "pinHistoryCleared" ? "missions.views.pinHistoryCleared" : "missions.views.pinChanged")}</span>}
    {finding && saved && <RoomViewFinder id={finderId} search={search} update={setSearch} close={closeFinder} onPin={pinView}
      autoFocus={initialSearch !== search}
      history={pinHistory.current} readComparison={readComparison} onOrder={(move, restored) => {
        const error = move ? store.reorderPins(move.before, move.after) : "pinChanged";
        setPinError(error);
        if (move && !error) pinHistory.commit(move, restored);
        return !error;
      }}
      saved={saved} active={active?.id} candidates={candidates} groupNames={groupNames} disconnected={disconnected} select={selectFound} />}
    {active && count < active.rooms.length && !open && <span role="status">
      {t("missions.views.missing", { count: active.rooms.length - count })}
    </span>}
    {open && edit && <div className="fleet-view-editor" role="group" aria-label={t("missions.views.title")}>
      {stale && <div className="fleet-view-recovery">
        <strong role="status">{!recovery ? t("missions.views.failed") : <>
          {t("missions.views.changed")}{" "}
          {recovery.latest ? t("missions.views.latest", {
            name: recovery.latest.name, count: recovery.latest.rooms.length, zoom: recovery.latest.zoom,
          }) : (edit.original || target) && t("missions.views.deletedTarget")}
          {recovery.action === "copyDraft" && <> {t("missions.views.copyHint")}</>}
        </>}</strong>
        {recovery && recovery.removed.length > 0 && <RoomDetails ids={recovery.removed} candidates={candidates}
          summary={t("missions.views.skipRemoved", { count: recovery.removed.length })} />}
        {recovery && <button type="button" key={store.snapshot} onClick={recover}>
          {t(`missions.views.${recovery.action}`)}
        </button>}
      </div>}
      {remove ? <strong>{t("missions.views.confirm", { name: edit.original?.name ?? edit.name })}</strong> : <>
        <div>
          {canChooseTarget && <label className="fleet-view-destination">
            {t("missions.views.destination")}
            <select ref={destination} autoFocus disabled={stale} value={target?.id ?? ""} onChange={event => {
              setEdit({ ...edit, appendTo: store.views?.find(view => view.id === event.target.value) });
              setLimit(pageSize);
              setMissingLimit(pageSize);
              setNotice("");
            }}>
              <option value="">{t("missions.views.new")}</option>
              {(stale && target ? [target] : views)?.map(view => <option key={view.id} value={view.id}>
                {pinned?.has(view.id) && "★ "}{t("missions.views.appendTo", { name: view.name })}
              </option>)}
            </select>
          </label>}
          {!target && <>
            <input ref={nameField} autoFocus={!canChooseTarget} type="text" maxLength={48} aria-label={t("missions.views.name")}
              aria-invalid={duplicate || undefined} aria-describedby={duplicate ? duplicateHint : undefined}
              placeholder={t("missions.views.name")} value={edit.name}
              onChange={event => { setEdit({ ...edit, name: event.target.value }); setNotice(""); }} />
            {duplicate && <strong className="fleet-view-duplicate" id={duplicateHint} role="status">{t("missions.views.duplicate")}</strong>}
            <span>{t("missions.views.camera", { zoom })}</span>
          </>}
          {target && <span>{t("missions.views.keepCamera", { zoom: target.zoom })}</span>}
        </div>
        {target && <div className="fleet-view-add-summary">
          <strong role="status" aria-atomic="true">{t("missions.views.addSummary", {
            before: target.rooms.length, count: additionCount, total: target.rooms.length + additionCount,
          })}</strong>
          {overlap.length > 0 && <RoomDetails key={target.id} ids={overlap} candidates={candidates}
            summary={t("missions.views.overlap", { count: overlap.length })} />}
        </div>}
        {edit.origin && !target && <span>{t("missions.views.fromAttentionHint")}</span>}
        <div>
          <input type="search" placeholder={t("missions.groups.search")} aria-label={t("missions.groups.search")}
            value={query} onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} />
          <button type="button" ref={onlyToggle} aria-pressed={onlySelected} onClick={() => {
            setOnlySelected(!onlySelected);
            setLimit(pageSize);
          }}>{t("missions.views.only")}</button>
          <FleetBatchButton orderedDrafts={shown} actionKey={all ? "clear" : "select"} disabled={!shown.length}
            onTargetsChanged={() => setNotice(t("missions.fleet.visibleChanged"))}
            onClick={() => {
              if (onlySelected && all) removedChoice.current = 0;
              change(shown.map(m => m.id), !all);
            }}>
            {t(all ? "missions.groups.unselectShown" : "missions.fleet.selectVisible", { count: shown.length })}
          </FleetBatchButton>
          {!!zoneRooms?.length && <FleetBatchButton className="fleet-view-add-zone" targets={zoneChoices}
            aria-disabled={!zoneChoices.length}
            onTargetsChanged={() => setNotice(t("missions.fleet.visibleChanged"))}
            onClick={() => { if (zoneChoices.length) change(zoneChoices.map(m => m.id), true); }}>
            {zoneChoices.length ? t("missions.views.zone", { count: zoneChoices.length }) : t("missions.views.zoneIncluded")}
          </FleetBatchButton>}
        </div>
        <div className="fleet-view-choices" ref={choices}>
          {missing.length > 0 && <details>
            <summary>{t("missions.views.missing", { count: missing.length })}</summary>
            {missing.slice(0, missingLimit).map(id => <label key={id}>
              <input type="checkbox" checked onChange={() => change([id], false)} /><bdi>{id}</bdi>
            </label>)}
            {missing.length > missingLimit && <button type="button" onClick={() => setMissingLimit(missingLimit + pageSize)}>
              {t("missions.fleet.showMore", { count: missing.length - missingLimit })}
            </button>}
          </details>}
          {shown.map((m, row) => <label key={m.id} title={m.repository_path + " · " + m.id}>
            <input type="checkbox" checked={edit.rooms.has(m.id)} onChange={e => {
              if (onlySelected && !e.target.checked) removedChoice.current = row;
              change([m.id], e.target.checked);
            }} />
            <bdi>{m.title || t("missions.tabTitle")}</bdi>
            <small><bdi>{groupNames.get(m.id) ?? m.repository_path}</bdi> · {m.id}</small>
          </label>)}
          {!shown.length && <span>{t(target && onlySelected && !additionCount
            ? "missions.views.noAdditions" : "missions.views.none")}</span>}
          {matches.length > limit && <button type="button" onClick={() => setLimit(limit + pageSize)}>
            {t("missions.fleet.showMore", { count: matches.length - limit })}
          </button>}
        </div>
      </>}
      <div>
        {!remove && !target && <strong role="status">{t("missions.space.picked", { count: edit.rooms.size })}</strong>}
        <button type="button" className="primary" key={"save-" + (target?.id ?? "")}
          disabled={stale || duplicate || (!remove && (!additionCount || (!target && !edit.name.trim())))}
          onClick={save}>{target ? t("missions.views.addRooms", { count: additionCount })
            : t(remove ? "missions.views.remove" : "missions.groups.save")}</button>
        <button key={remove ? "keep" : "cancel"} autoFocus={remove} type="button"
          onClick={() => remove ? setRemove(false) : cancel()}>{t("missions.common.cancel")}</button>
        {edit.original && !remove && <button type="button" className="fleet-remove-view" disabled={stale}
          onClick={() => { setNotice(""); setRemove(true); }}>
          {t("missions.views.remove")}
        </button>}
      </div>
    </div>}
    {!stale && notice && <span role="status">{notice}</span>}
  </div>;
}
