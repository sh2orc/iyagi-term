import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { revealListRow } from "./useMapSelection";

export const historyPageSize = 24;
export const historyPage = (position: number) => Math.max(0, Math.floor(position / historyPageSize));

function skipNavigation(event: KeyboardEvent) {
  return event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
    event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
}

// The owner keeps its own search scope and bookmarks. Only explicit navigation moves focus.
export function useHistoryList({ count, page, move, scope, revision, query, search, searchable, label, summary, jump, resume, expand, filter,
  switchBasis, selectionBasis }: {
  count: number;
  page: number;
  move: (position: number) => void;
  scope?: string;
  revision?: unknown;
  query: string;
  search: (value: string) => void;
  searchable: boolean;
  label: string;
  summary?: string;
  switchBasis?: { label: string; toggle: () => void };
  selectionBasis?: { pressed: boolean; toggle: () => void };
  jump?: { position: number; label: string };
  resume?: { label: string; restore: () => void };
  expand?: { label: string; show: () => void };
  filter?: { control: ReactNode; clear?: () => void };
}) {
  const { t } = useI18n();
  const statusId = useId();
  const [searchFocused, setSearchFocused] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const pendingFocus = useRef<number | null>(null);
  const last = historyPage(count - 1);
  const start = page * historyPageSize;
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
    if (pendingFocus.current === null) {
      revealListRow(list.current, "[data-last-pin], [data-last-room]");
    } else {
      const offset = pendingFocus.current;
      pendingFocus.current = null;
      focusRow(offset);
    }
  }, [page, query, scope, revision]);

  function focusRow(offset: number) {
    list.current?.children[offset]?.querySelector<HTMLButtonElement>("button")?.focus();
  }
  function goTo(position: number) {
    if (position < 0) return input.current?.focus();
    if (position >= count) return;
    if (page === historyPage(position)) return focusRow(position - start);
    pendingFocus.current = position % historyPageSize;
    move(position);
  }

  function restoreSearch() {
    resume?.restore();
    input.current?.focus();
  }
  function resumeKey(event: KeyboardEvent) {
    if (!resume || event.key !== "Escape" || skipNavigation(event)) return;
    event.preventDefault();
    if (!event.repeat) restoreSearch();
  }

  function searchKey(event: KeyboardEvent) {
    if (event.key !== "Escape" || skipNavigation(event)) return;
    // The dashboard closes an open native menu first. The input clears its own text first.
    if (event.target instanceof HTMLSelectElement && globalThis.CSS?.supports?.("selector(:open)") &&
        event.target.matches(":open")) return;
    if (resume) return resumeKey(event);
    if ((switchBasis || selectionBasis || expand) && event.target instanceof HTMLButtonElement && query) {
      event.preventDefault();
      if (!event.repeat) { search(""); input.current?.focus(); }
      return;
    }
    if (!filter || (!filter.clear && !query)) return;
    event.preventDefault();
    if (event.repeat) return;
    if (filter.clear) filter.clear();
    else search("");
  }

  function navigate(event: KeyboardEvent, position: number) {
    resumeKey(event);
    if (skipNavigation(event)) return;
    if (event.key === "Enter" && event.repeat) event.preventDefault();
    const target = event.key === "Home" ? 0 : event.key === "End" ? count - 1
      : event.key === "ArrowUp" ? position - 1 : event.key === "ArrowDown" ? position + 1 : undefined;
    if (target === undefined) return;
    event.preventDefault();
    goTo(target);
  }

  const controls = <>
    {(searchable || query || searchFocused) && <div className="fleet-view-find-tools fleet-layout-search" onKeyDown={searchKey}>
      {filter?.control}
      <input ref={input} type="search" value={query} aria-label={label} placeholder={label}
        aria-describedby={resume && summary ? statusId : undefined}
        onFocus={() => setSearchFocused(true)} onBlur={() => setSearchFocused(false)}
        onChange={event => search(event.target.value)}
        onKeyDown={event => {
          if (skipNavigation(event)) return;
          if (event.key === "Escape" && resume) return resumeKey(event);
          if (event.key === "Escape" && query) {
            event.preventDefault();
            if (!event.repeat) search("");
          } else if (event.key === "Enter" || event.key === "ArrowDown") {
            event.preventDefault();
            if (!event.repeat) goTo(start);
          }
        }} />
      {query && <button type="button" aria-label={t("missions.groups.clearSearch")}
        onClick={() => { search(""); input.current?.focus(); }}>×</button>}
      {switchBasis && <button type="button" className="fleet-switch-basis"
        onClick={() => { switchBasis.toggle(); input.current?.focus(); }}>{switchBasis.label}</button>}
      {selectionBasis && <button type="button" className="fleet-selection-basis" aria-pressed={selectionBasis.pressed}
        onClick={() => { selectionBasis.toggle(); input.current?.focus(); }}>{t("missions.space.selectionNumberBasis")}</button>}
      {expand && <button type="button" className="fleet-expand-route"
        onClick={() => { expand.show(); input.current?.focus(); }}>{expand.label}</button>}
      {resume && <button type="button" className="fleet-resume-search" title={resume.label}
        aria-keyshortcuts="Escape" onClick={restoreSearch}>{resume.label}</button>}
      {summary && <span role="status" id={statusId}>{summary}</span>}
    </div>}
    {last > 0 && <div className="fleet-view-find-tools fleet-layout-pager" onKeyDown={resumeKey}>
      {jump && <button type="button" className="fleet-jump-moving"
        onClick={() => goTo(jump.position)}>{jump.label}</button>}
      <button type="button" disabled={!page} aria-label={t("missions.fleet.previous")}
        onClick={() => goTo(start - historyPageSize)}>‹</button>
      <span>{page + 1} / {last + 1}</span>
      <button type="button" disabled={page === last} aria-label={t("missions.fleet.next")}
        onClick={() => goTo(start + historyPageSize)}>›</button>
    </div>}
  </>;
  return { start, list, controls, navigate, goTo };
}
