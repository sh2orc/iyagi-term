import { type KeyboardEvent, type Ref, memo, useCallback, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { missionStateLabelKey, missionTitleIds, phaseLabelKey, primaryCliNames, withHeldState } from "./labels";
import { ambiguousRepositoryNames, fleetAttention, isFinishedMissionState, isRunningMissionState, repositoryName } from "./missionStatus";
import { type GroupSaveError, type MissionGroup, useMissionGroups } from "./groupStorage";
import { openMissionFleet } from "./entryPoints";
import { useMissionStore } from "./store";
import { foldMissionSearch } from "./viewUtils";
import { revealMapSelection, useMapSelection } from "./useMapSelection";
import { FleetBatchButton } from "./FleetBatchButton";
import "./missionGroups.css";

type Groups = ReturnType<typeof useMissionGroups>;

function tone(mission: Mission) {
  const attention = fleetAttention(mission);
  if (attention) return attention;
  if (isFinishedMissionState(mission.state)) return "ended";
  return mission.state === "running" ? "running" : "waiting";
}

const memberPageSize = 48;
type MemberFilter = { query: string; limit: number; reviewLimit?: number };
type MemberScroll = { top: number; ids: string[] };

function readMemberScroll(editor: HTMLElement | null, selector: string): MemberScroll | undefined {
  const list = editor?.querySelector<HTMLElement>(selector);
  if (!list || list.scrollTop <= 0) return;
  const ids = Array.from(list.querySelectorAll<HTMLElement>("[data-member-id]"), row => row.dataset.memberId!);
  return { top: list.scrollTop, ids };
}

function restoreMemberScroll(editor: HTMLElement | null, selector: string, saved?: MemberScroll) {
  if (!saved) return;
  const list = editor?.querySelector<HTMLElement>(selector);
  if (!list) return;
  const rows = list.querySelectorAll<HTMLElement>("[data-member-id]");
  if (rows.length === saved.ids.length && saved.ids.every((id, index) => rows[index].dataset.memberId === id)) {
    list.scrollTop = saved.top;
  }
}

function HiddenSelections({ missions, shown, selected, count, status, change, limit, setLimit, needle, onMemberKey }: {
  missions: Mission[];
  shown: Mission[];
  needle: string;
  selected: ReadonlySet<string>;
  count: number;
  status: string;
  change: (ids: Set<string>) => void;
  limit: number;
  setLimit: (limit: number) => void;
  onMemberKey: (event: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const { t } = useI18n();
  const toggle = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const nextFocus = useRef<number | "toggle" | null>(null);
  const listId = useId();
  // 검토 목록을 열었을 때만 펼친 범위의 ID를 요약과 대조한다.
  const rows = useMemo(() => {
    if (!limit) return [];
    const visible = new Set(shown.map(m => m.id));
    const hidden = new Map<string, Mission | undefined>();
    for (const id of selected) {
      if (!visible.has(id)) hidden.set(id, undefined);
      if (hidden.size === limit) break;
    }
    let remaining = hidden.size;
    for (const mission of missions) {
      if (!hidden.has(mission.id)) continue;
      hidden.set(mission.id, mission);
      if (--remaining === 0) break;
    }
    return [...hidden];
  }, [limit, shown, selected, missions]);
  const previous = useRef({ needle, rows });
  useLayoutEffect(() => {
    // 검색으로 검토 항목이 바뀐 경우만 위로 이동한다. 더 보기와 그룹 복귀 시에는 위치를 유지한다.
    const before = previous.current;
    previous.current = { needle, rows };
    if (before.needle !== needle && list.current &&
      (before.rows.length !== rows.length || rows.some(([id], index) => id !== before.rows[index][0]))) {
      list.current.scrollTop = 0;
    }
    // 접힘 상태와 남은 선택 수가 반영된 뒤에 검토 버튼을 읽도록 한다.
    const target = nextFocus.current;
    if (target === null) return;
    nextFocus.current = null;
    const next = target === "toggle" ? toggle.current : list.current?.getElementsByTagName("button")[target];
    (next ?? toggle.current)?.focus();
  }, [needle, rows]);
  return <div className="mission-group-hidden" onKeyDown={!limit ? onMemberKey : event => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      if (!event.repeat) {
        nextFocus.current = "toggle";
        setLimit(0);
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !list.current) return;
    const node = event.target;
    if (!(node instanceof HTMLButtonElement) || !["Home", "End", "ArrowDown", "ArrowUp"].includes(event.key)) return;
    if (node === toggle.current && event.key === "ArrowUp") return;
    event.preventDefault();
    const index = node === toggle.current ? -1 : Number(node.dataset.reviewIndex);
    const buttons = list.current.getElementsByTagName("button");
    // End는 마지막 작업으로, 그 아래에서는 더 보기로 이동한다.
    const target = event.key === "Home" ? buttons[0]
      : event.key === "End" ? buttons[rows.length - 1]
      : event.key === "ArrowDown" ? buttons[index + 1]
      : index === 0 ? toggle.current : buttons[index - 1];
    target?.focus();
  }}>
    <button ref={toggle} type="button" aria-expanded={!!limit} aria-controls={listId} aria-describedby={status}
      onClick={() => setLimit(limit ? 0 : memberPageSize)}>{t("missions.groups.reviewHidden")}</button>
    <ul ref={list} id={listId} hidden={!limit} aria-label={t("missions.groups.reviewHidden")}>
      {rows.map(([id, mission], index) => {
        const label = mission ? [mission.title || t("missions.tabTitle"), mission.repository_path, id].join(" · ")
          : [t("missions.groups.notListed"), id].join(" · ");
        return <li key={id} data-member-id={id}>
          <bdi>{label}</bdi>
          <button type="button" data-unselect-hidden={id} data-review-index={index}
            aria-label={t("missions.groups.unselectHidden") + " · " + label}
            onClick={event => {
              // 연속 입력으로 다른 작업까지 해제하지 않도록 검토 버튼으로 돌아간다.
              if (event.detail > 1) return;
              nextFocus.current = "toggle";
              const next = new Set(selected);
              next.delete(id);
              change(next);
            }}>{t("missions.groups.unselectHidden")}</button>
        </li>;
      })}
      {limit > 0 && count > rows.length && <li><button type="button" data-review-index={rows.length} onClick={() => {
        nextFocus.current = rows.length;
        setLimit(limit + memberPageSize);
      }}>{t("missions.fleet.showMore", { count: count - rows.length })}</button></li>}
    </ul>
  </div>;
}

const GroupMembers = memo(function GroupMembers({ missions, owners, selected, change, filter, setFilter, deleted }: {
  missions: Mission[];
  deleted: boolean;
  owners: ReadonlyMap<string, string>;
  selected: ReadonlySet<string>;
  change: (ids: Set<string>) => void;
  filter: MemberFilter;
  setFilter: (filter: MemberFilter) => void;
}) {
  const { t } = useI18n();
  const { query, limit, reviewLimit = 0 } = filter;
  const search = useRef<HTMLInputElement>(null);
  const clearButton = useRef<HTMLButtonElement>(null);
  const restoreSearch = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const focusNext = useRef<number | null>(null);
  const memberOrigin = useRef<HTMLInputElement | null>(null);
  const focusedMore = useRef(false);
  const status = useId();
  const needle = foldMissionSearch(query.trim());
  const fallback = t("missions.tabTitle");
  const titles = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of missions) {
      const title = m.title || fallback;
      counts.set(title, (counts.get(title) ?? 0) + 1);
    }
    return counts;
  }, [missions, fallback]);
  // 검색을 시작한 뒤에만 문자열을 준비하고, 같은 작업의 필드는 다음 입력에도 재사용한다.
  const fields = useMemo(() => new WeakMap<Mission, string[]>(), [owners, fallback]);
  const matches = useMemo(() => !needle ? missions : missions.filter(m => {
    let values = fields.get(m);
    if (!values) {
      values = [m.title || fallback, m.repository_path, owners.get(m.id) ?? "", m.id].map(foldMissionSearch);
      fields.set(m, values);
    }
    return values.some(value => value.includes(needle));
  }), [missions, needle, fields, owners, fallback]);
  const shown = useMemo(() => matches.length > limit ? matches.slice(0, limit) : matches, [matches, limit]);
  const hasMore = matches.length > shown.length;
  // 이미 선택한 항목은 추가 대상에서 뺀다. 다른 창이 선택을 바꾸면 표시 건수가 같아도 대상은 달라진다.
  const unchecked = useMemo(() => shown.filter(m => !selected.has(m.id)), [shown, selected]);
  const all = unchecked.length === 0;
  const targets = all ? shown : unchecked;
  const hiddenCount = selected.size - (shown.length - unchecked.length);
  const [selectionBlocked, setSelectionBlocked] = useState(false);
  useLayoutEffect(() => {
    setSelectionBlocked(false);
  }, [selected, needle, limit]);
  useLayoutEffect(() => {
    // 검토할 항목이 모두 사라지면 이후 다른 검색에서 이전 목록을 자동으로 펼치지 않는다.
    if (reviewLimit && !hiddenCount) setFilter({ query, limit });
  }, [reviewLimit, hiddenCount, query, limit, setFilter]);
  const updateSearch = (value: string) => {
    // 대소문자·공백·한글 조합만 달라지면 입력값과 펼쳐 둔 범위를 함께 보존한다.
    if (foldMissionSearch(value.trim()) === needle) {
      setFilter({ ...filter, query: value });
      return;
    }
    setFilter({ ...filter, query: value, limit: memberPageSize });
    if (list.current) list.current.scrollTop = 0;
  };
  const clearSearch = () => {
    restoreSearch.current = true;
    updateSearch("");
  };
  useLayoutEffect(() => {
    // 검색을 지우거나 마지막 숨은 선택을 해제한 뒤 최신 결과 수를 읽는다.
    if (!restoreSearch.current) return;
    restoreSearch.current = false;
    search.current?.focus();
  }, [query, hiddenCount]);
  const onMemberKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) clearSearch();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !list.current) return;
    const node = event.target;
    if (node === search.current) {
      if (event.key !== "ArrowDown") return;
      const target = list.current.querySelector<HTMLInputElement>("input") ?? clearButton.current;
      if (!target) return;
      event.preventDefault();
      target.focus();
      return;
    }
    if (node === clearButton.current && event.key === "ArrowUp") {
      event.preventDefault();
      search.current?.focus();
      return;
    }
    if (node instanceof HTMLButtonElement && node.hasAttribute("data-member-index") && event.key === "ArrowUp") {
      event.preventDefault();
      const origin = memberOrigin.current;
      (origin?.isConnected ? origin : list.current.querySelector<HTMLInputElement>("label:last-of-type input"))?.focus();
      return;
    }
    if (!(node instanceof HTMLInputElement) || node.type !== "checkbox" ||
      !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const boxes = list.current.getElementsByTagName("input");
    const index = Number(node.dataset.memberIndex);
    if (event.key === "Home") return boxes[0]?.focus();
    if (event.key === "End") return boxes[boxes.length - 1]?.focus();
    if (event.key === "ArrowLeft") return boxes[index - 1]?.focus();
    if (event.key === "ArrowRight") return boxes[index + 1]?.focus();
    const columns = (getComputedStyle(list.current).gridTemplateColumns || "").trim().split(/\s+/).length;
    if (event.key === "ArrowUp") {
      (boxes[index - columns] ?? search.current)?.focus();
    } else if (index - index % columns + columns < boxes.length) {
      boxes[Math.min(index + columns, boxes.length - 1)].focus();
    } else list.current.querySelector<HTMLButtonElement>("button")?.focus();
  };
  useLayoutEffect(() => {
    const origin = memberOrigin.current;
    // 새 작업이 앞에 들어와 초점이 있던 작업이 다음 페이지로 밀리면
    // 같은 자리에 들어온 다른 작업을 Space로 선택하지 않도록 더 보기에서 이어간다.
    if (origin && !origin.isConnected) {
      const more = list.current?.querySelector("button");
      if (document.activeElement === document.body || document.activeElement === more) {
        const id = origin.dataset.memberId;
        const index = matches.findIndex(m => m.id === id);
        if (index >= 0 && index < shown.length) {
          focusNext.current = index;
        } else if (index >= shown.length && more) {
          more.focus();
          focusNext.current = null;
          return;
        }
      }
      memberOrigin.current = null;
    }
    if (focusNext.current !== null) {
      const next = list.current?.querySelectorAll<HTMLInputElement>("input")[focusNext.current];
      focusNext.current = null;
      (next ?? search.current)?.focus();
    } else if (focusedMore.current && !hasMore && origin?.isConnected && document.activeElement === document.body) {
      // 실시간 갱신으로 더 보기가 사라지면 출발한 작업에서 이어간다.
      origin.focus();
    }
  }, [matches, shown, hasMore]);
  return <>
    <p>{t(deleted ? "missions.groups.recoveryMembers" : "missions.groups.move")}</p>
    <div className="mission-group-search" onKeyDown={onMemberKey}>
      <input ref={search} type="search" value={query} aria-label={t("missions.groups.search")}
        placeholder={t("missions.groups.search")} aria-describedby={status}
        onChange={event => updateSearch(event.currentTarget.value)} />
      {query && <button type="button" ref={clearButton} onClick={clearSearch}>{t("missions.groups.clearSearch")}</button>}
      {shown.length > 0 && <FleetBatchButton data-select-shown targets={targets} actionKey={all ? "clear" : "select"}
        aria-describedby={status} onTargetsChanged={() => setSelectionBlocked(true)} onClick={() => {
          const next = new Set(selected);
          for (const { id } of targets) {
            if (all) next.delete(id);
            else next.add(id);
          }
          change(next);
        }}>{t(all ? "missions.groups.unselectShown" : "missions.fleet.selectVisible", { count: shown.length })}</FleetBatchButton>}
    </div>
    <span id={status} role="status" aria-atomic="true" className="muted">
      {selectionBlocked && shown.length > 0 && <>{t("missions.fleet.visibleChanged")} · </>}
      {matches.length ? t("missions.list.resultCount", { count: matches.length }) : t("missions.list.noMatch")}
      {" · "}{t("missions.fleet.chosen", { count: selected.size })}
      {hiddenCount > 0 && " · " + t("missions.groups.hiddenSelected", { count: hiddenCount })}
      {query && !matches.length && " · " + t("missions.groups.clearSearchHint")}
    </span>
    {hiddenCount > 0 && <HiddenSelections missions={missions} shown={shown} selected={selected} needle={needle}
      count={hiddenCount} status={status} onMemberKey={onMemberKey} limit={reviewLimit}
      change={next => {
        if (hiddenCount === 1) restoreSearch.current = true;
        change(next);
      }}
      setLimit={reviewLimit => setFilter({ ...filter, reviewLimit })} />}
    <div ref={list} className="mission-group-choices" onKeyDown={onMemberKey}
      onFocus={event => {
        focusedMore.current = event.target instanceof HTMLButtonElement;
        if (event.target instanceof HTMLInputElement) memberOrigin.current = event.target;
      }}
      onBlur={event => {
        const next = event.relatedTarget;
        if (next instanceof Node && !event.currentTarget.contains(next)) memberOrigin.current = null;
      }}>
      {shown.map(({ id, title, repository_path: path }, index) => {
        const owner = owners.get(id);
        const duplicate = (titles.get(title || fallback) ?? 0) > 1;
        return <label key={id} title={[path, id].join(" · ")}>
          <input type="checkbox" data-member-index={index} data-member-id={id} checked={selected.has(id)} onChange={event => {
            const next = new Set(selected);
            if (event.currentTarget.checked) next.add(id);
            else next.delete(id);
            change(next);
          }} />
          <span dir="auto">{title || fallback}
            {duplicate && <small dir="auto">{path} · {id}</small>}
          </span>
          {(!duplicate || owner) && <small dir="auto">{owner ?? repositoryName(path)}</small>}
        </label>;
      })}
      {hasMore && <button type="button" data-member-index={shown.length}
        onClick={() => {
          focusNext.current = shown.length;
          setFilter({ ...filter, limit: limit + memberPageSize });
        }}>{t("missions.fleet.showMore", { count: matches.length - shown.length })}</button>}
    </div>
  </>;
});

function nameTaken(groups: MissionGroup[], name: string, except?: string) {
  const candidate = name.trim().toLowerCase();
  return groups.some(group => group.id !== except && group.name.toLowerCase() === candidate);
}

function selectedOwners(groups: MissionGroup[], selected: ReadonlySet<string>) {
  const owners = new Map<string, string>();
  for (const group of groups) {
    for (const id of group.members) if (selected.has(id)) owners.set(id, group.id);
  }
  return owners;
}

// Saving replaces the destination's membership and removes selected missions from their old groups.
function canContinueEdit(before: MissionGroup[], current: MissionGroup[], targetId: string | undefined,
  selected: ReadonlySet<string>) {
  if (targetId) {
    const previous = before.find(row => row.id === targetId);
    const target = current.find(row => row.id === targetId);
    if (!previous || !target || previous.name !== target.name || previous.members.length !== target.members.length ||
      previous.members.some((id, i) => id !== target.members[i])) return false;
  }
  if (!selected.size) return true;
  const oldOwners = selectedOwners(before, selected);
  const newOwners = selectedOwners(current, selected);
  return oldOwners.size === newOwners.size && [...oldOwners].every(([id, owner]) => newOwners.get(id) === owner);
}

function useGroupEditBase(store: Groups, targetId: string | undefined, selected: ReadonlySet<string>,
  initial = store.groups) {
  const [original, setOriginal] = useState(initial);
  // Adopt unrelated changes before the user can select another mission or destination.
  const stale = useMemo(() => !store.available || (original !== store.groups &&
    !canContinueEdit(original, store.groups, targetId, selected)),
    [original, store.groups, store.available, targetId, selected]);
  if (!stale && original !== store.groups) setOriginal(store.groups);
  return { original, stale, refresh: () => setOriginal(store.groups) };
}

export type GroupSelectionDraft = {
  name: string;
  // 빈 문자열은 새 그룹, null은 대상 삭제 후 사용자가 다시 선택하기 전이다.
  targetId: string | null;
  original: MissionGroup[];
  failure: GroupSaveError | null;
};

export function GroupSelection({ id, canGroup, chosen, hasCards, selectionNoticeId, previousSaveBlocked,
  checkSave, onSaveBlocked, onCancel, onSaved, draft, readDraft }: {
  id: string;
  canGroup: boolean;
  chosen: Mission[];
  hasCards: boolean;
  selectionNoticeId?: string;
  previousSaveBlocked?: boolean;
  checkSave: (targets: readonly Mission[]) => boolean;
  onSaveBlocked: () => void;
  onCancel: () => void;
  onSaved: (name: string, count: number) => void;
  draft?: GroupSelectionDraft;
  readDraft?: Ref<() => GroupSelectionDraft>;
}) {
  const { t } = useI18n();
  const store = useMissionGroups();
  const [startedWithGroups] = useState(store.groups.length > 0 || (!!draft && draft.targetId !== ""));
  const [targetId, setTargetId] = useState<string | null>(draft ? draft.targetId : "");
  const selected = useMemo(() => new Set(chosen.map(m => m.id)), [chosen]);
  // 다른 보기에서 대상 그룹이 바뀌었으면 복원한 초안으로 덮어쓰지 않는다.
  const { original, stale, refresh } = useGroupEditBase(store, targetId ?? undefined, selected, draft?.original);
  const [name, setName] = useState(draft?.name ?? "");
  const [failure, setFailure] = useState(draft?.failure ?? null);
  useImperativeHandle(readDraft, () => () => ({ name, targetId, original, failure }), [name, targetId, original, failure]);
  const target = original.find(group => group.id === targetId);
  const creating = targetId === "";
  const missingTarget = !creating && !target;
  const showDestination = startedWithGroups || original.length > 0 || missingTarget;
  const showRefresh = canGroup && store.available && stale;
  const duplicate = creating && nameTaken(original, name);
  const owners = useMemo(() => new Map(original.flatMap(group =>
    group.members.map(id => [id, group.id] as const))), [original]);
  // 검색·실시간 갱신으로 선택에서 빠진 작업은 저장 시점에 다시 포함하지 않는다.
  const additions = chosen.filter(m => owners.get(m.id) !== targetId);
  const moving = additions.filter(m => owners.has(m.id)).length;
  const label = target?.name ?? name.trim();
  const blocked = !canGroup || !store.available || stale || missingTarget || duplicate || !label || !additions.length;
  const hintId = !chosen.length && store.available && !stale ? `${id}-selection` : undefined;
  const issue = !canGroup ? t("missions.groups.assignmentUnavailable")
    : !store.available ? t("missions.groups.failed")
    : stale ? t("missions.groups.assignmentChanged")
    : missingTarget ? t("missions.groups.chooseAgain")
    : duplicate ? t("missions.groups.duplicate")
    : failure === "changed" ? t("missions.groups.saveChanged")
    : failure ? t("missions.groups.failed") : undefined;
  const issueId = issue ? `${id}-issue` : undefined;
  // 저장 실패 후에도 재시도할 작업의 이동 범위를 알린다. 소속이 바뀐 경우에는 다시 확인한 뒤 표시한다.
  const membership = stale || missingTarget || duplicate || !chosen.length ? undefined
    : moving > 0 ? t("missions.groups.moving", { count: moving })
    : !additions.length ? t("missions.groups.alreadyMembers") : undefined;
  const membershipId = membership ? `${id}-membership` : undefined;
  // 선택이 비면 복구 방법을 안내하되 직전 저장이 중단된 이유도 함께 읽는다.
  const selectionId = hintId && !previousSaveBlocked ? undefined : selectionNoticeId;
  const description = [issueId, selectionId, hintId, membershipId].filter(Boolean).join(" ") || undefined;
  const destination = useRef<HTMLSelectElement>(null);
  const newName = useRef<HTMLInputElement>(null);
  const reviewing = useRef(false);
  const focusedControl = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    // 다른 창의 변경으로 새로고침 버튼이나 대상 목록이 사라져도 그룹 입력을 이어간다.
    const previous = focusedControl.current;
    if (!reviewing.current && (!previous || previous.isConnected || document.activeElement !== document.body)) return;
    reviewing.current = false;
    focusedControl.current = null;
    (creating ? newName.current : destination.current)?.focus();
  }, [creating, showDestination, showRefresh]);
  const save = () => {
    if (blocked || !checkSave(additions)) return;
    const members = [...(target?.members ?? []), ...additions.map(m => m.id)];
    const result = store.save(target?.id ?? null, label, members);
    if ("error" in result) setFailure(result.error);
    else onSaved(label, additions.length);
  };
  return <div id={id} className="mission-group-editor mission-group-assignment" role="group"
    aria-label={t("missions.groups.assign")}
    onFocusCapture={event => { focusedControl.current = event.target; }}
    onBlurCapture={event => { if (event.relatedTarget) focusedControl.current = null; }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        if (event.target instanceof HTMLSelectElement && globalThis.CSS?.supports?.("selector(:open)") && event.target.matches(":open")) return;
        event.preventDefault();
        if (!event.repeat) onCancel();
      } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) save();
      }
    }}>
    <div className="mission-group-search">
      {showDestination && <select ref={destination} autoFocus={!draft && startedWithGroups}
        aria-label={t("missions.groups.title")} value={targetId ?? `${id}-deleted`} aria-describedby={description}
        onChange={event => { setTargetId(event.currentTarget.value); setFailure(null); }}>
        {missingTarget && <option value={`${id}-deleted`} disabled>{t("missions.groups.title")}</option>}
        <option value="">{t("missions.groups.new")}</option>
        {original.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
      </select>}
      {creating && <input ref={newName} type="text" autoFocus={!draft && !original.length} maxLength={48} value={name} aria-describedby={description}
        aria-label={t("missions.groups.name")} placeholder={t("missions.groups.placeholder")}
        onChange={event => { setName(event.currentTarget.value); setFailure(null); }} />}
      <button type="button" aria-keyshortcuts={!canGroup ? "Escape" : undefined} onClick={onCancel}>
        {t("missions.groups.cancel")}
      </button>
      <FleetBatchButton className="primary" disabled={blocked} aria-describedby={description} onClick={save}
        targets={additions} actionKey={creating ? `new:${label}` : `group:${targetId}`} onTargetsChanged={onSaveBlocked}>
        {target ? t("missions.groups.addCount", { count: additions.length })
          : t(creating ? "missions.groups.create" : "missions.groups.assign")}
      </FleetBatchButton>
    </div>
    {hintId && <span id={hintId} role="status">
      {t(hasCards ? "missions.groups.selectCards" : "missions.groups.noVisibleCards")}
    </span>}
    {issue && <div className="mission-group-changes">
      <span id={issueId} role="alert">{issue}</span>
      {showRefresh && <button type="button" data-refresh-groups aria-describedby={issueId} onClick={() => {
        reviewing.current = true;
        if (targetId && !store.groups.some(group => group.id === targetId)) setTargetId(null);
        setFailure(null);
        refresh();
      }}>{t("missions.groups.refresh")}</button>}
    </div>}
    {membership && <span id={membershipId} role="status">{membership}</span>}
  </div>;
}

type GroupDraft = {
  name: string;
  selected: Set<string>;
  original: MissionGroup[];
};

type GroupEditorFailure = { action: "save" | "remove"; error: GroupSaveError; snapshot: string | null };
type GroupEditorState = {
  filter: MemberFilter;
  draft?: GroupDraft;
  choices?: MemberScroll;
  review?: MemberScroll;
  failure?: GroupEditorFailure;
};
type ReadGroupEditor = () => GroupEditorState | undefined;

// 최신 목록의 순서와 숨은 구성원을 보존하고, 사용자가 직접 바꾼 선택만 다시 반영한다.
function mergeMemberEdits(original: MissionGroup[], current: MissionGroup[], latest: MissionGroup | undefined,
  initial: ReadonlySet<string>, selected: ReadonlySet<string>) {
  const members = new Set(latest?.members);
  for (const id of initial) if (!selected.has(id)) members.delete(id);
  const additions = new Set<string>();
  for (const id of selected) if (!initial.has(id) && !members.has(id)) additions.add(id);
  if (!additions.size) return { members, skipped: 0 };
  const before = selectedOwners(original, additions);
  const after = selectedOwners(current, additions);
  let skipped = 0;
  for (const id of additions) {
    if (before.get(id) === after.get(id)) members.add(id);
    else skipped++;
  }
  return { members, skipped };
}

function GroupEditor({ store, group, missions, onDone, state, readEditor, autoFocus = true }: {
  store: Groups;
  group?: MissionGroup;
  missions?: Mission[];
  onDone: (id?: string) => void;
  state?: GroupEditorState;
  readEditor?: Ref<ReadGroupEditor>;
  autoFocus?: boolean;
}) {
  const { t } = useI18n();
  const draft = state?.draft;
  const [editStarted, setEditStarted] = useState(!!draft);
  const [name, setName] = useState(draft?.name ?? group?.name ?? "");
  const [selected, setSelected] = useState(() => draft?.selected ?? new Set(group?.members));
  const { original, stale, refresh } = useGroupEditBase(store, group?.id, selected, draft?.original);
  // 보기 전환 후에도 마지막으로 검토한 그룹을 기준으로 선택을 되돌린다.
  const baseline = useMemo(() => group && (original.find(row => row.id === group.id) ?? group), [group, original]);
  const initialMembers = useMemo(() => new Set(baseline?.members), [baseline]);
  const [filter, setFilter] = useState<MemberFilter>(state?.filter ?? { query: "", limit: memberPageSize });
  const owners = useMemo(() => new Map(store.groups.flatMap(item =>
    item.members.map(id => [id, item.name] as const))), [store.groups]);
  const latest = group && stale ? store.groups.find(row => row.id === group.id) : undefined;
  // 검색·더 보기만 사용 중이면 초점을 유지한 채 새 구성원을 반영한다.
  // 편집을 시작한 뒤에는 선택을 되돌려도 사용자가 검토한 버전을 보호한다.
  if (latest && !editStarted) {
    setName(latest.name);
    setSelected(new Set(latest.members));
    refresh();
  }
  const deleted = !!group && stale && store.available && !latest;
  const merge = useMemo(() => editStarted && stale && store.available && !deleted
    ? mergeMemberEdits(original, store.groups, latest, initialMembers, selected) : null,
    [editStarted, stale, store.available, deleted, original, store.groups, latest, initialMembers, selected]);
  const latestName = latest && latest.name !== baseline?.name && latest.name !== name.trim() ? latest.name : undefined;
  const nameConflict = latestName && name.trim() !== baseline?.name;
  // 복구 시 다른 그룹에 배정된 작업은 목록 밖에 있어도 명시적으로 선택을 해제해야 한다.
  const { assigned, unassigned } = useMemo(() => {
    const assigned: string[] = [], unassigned: string[] = [];
    if (deleted) {
      for (const id of selected) (owners.has(id) ? assigned : unassigned).push(id);
    }
    return { assigned, unassigned };
  }, [deleted, selected, owners]);
  const assignedCount = assigned.length;
  const [blockedGroups, setBlockedGroups] = useState<MissionGroup[] | null>(null);
  const reviewNoticeId = useId();
  const reviewNotice = blockedGroups === store.groups && (merge || deleted) ? reviewNoticeId : undefined;
  const onReviewChanged = () => setBlockedGroups(store.groups);
  // Saving applies the whole draft, including rows hidden by search, paging or live updates.
  const changes = useMemo(() => {
    if (selected === initialMembers) return null;
    let added = 0;
    let moving = 0;
    for (const id of selected) {
      if (initialMembers.has(id)) continue;
      added++;
      if (owners.has(id)) moving++;
    }
    const removed = initialMembers.size - (selected.size - added);
    return added || removed ? { added, removed, moving } : null;
  }, [initialMembers, selected, owners]);
  const changesId = useId();
  const preview = stale ? null : changes;
  const editor = useRef<HTMLDivElement>(null);
  const restore = useRef(state);
  useLayoutEffect(() => {
    const saved = restore.current;
    restore.current = undefined;
    if (!saved) return;
    // 전환 후 한 번만 적용한다. 두 목록 중 작업 순서가 바뀐 쪽은 처음부터 보여 준다.
    restoreMemberScroll(editor.current, ".mission-group-choices", saved.choices);
    restoreMemberScroll(editor.current, ".mission-group-hidden ul", saved.review);
  }, []);
  // 보기 전환으로 그룹 배열이 다시 만들어져도 저장된 내용이 같을 때만 실패 안내를 복원한다.
  const [failure, setFailure] = useState<GroupEditorFailure | null>(() => {
    const saved = state?.failure;
    return saved && saved.snapshot === store.snapshot ? saved : null;
  });
  const [removing, setRemoving] = useState<MissionGroup[] | null>(null);
  const confirm = removing === store.groups && !stale;
  useLayoutEffect(() => {
    if (!confirm) return;
    // 다른 창이나 초점을 받지 않는 영역으로 이동하면 blur의 relatedTarget이 비어 있을 수 있다.
    const dismiss = () => setRemoving(null);
    const onVisibility = () => { if (document.hidden) dismiss(); };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !editor.current?.contains(event.target)) dismiss();
    };
    window.addEventListener("blur", dismiss);
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("blur", dismiss);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [confirm]);
  const changeMembers = useCallback((ids: Set<string>) => {
    setEditStarted(true);
    setBlockedGroups(null);
    setFailure(null);
    setRemoving(null);
    setSelected(ids);
  }, []);
  const changeFilter = useCallback((next: MemberFilter) => {
    setRemoving(null);
    setFilter(next);
  }, []);
  const focusedControl = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const previous = focusedControl.current;
    if (!previous) return;
    const disabled = previous instanceof HTMLButtonElement && previous.disabled;
    if (previous.isConnected && !disabled) return;
    focusedControl.current = null;
    if (!editor.current || (document.activeElement !== document.body && document.activeElement !== previous)) return;
    // 다른 창의 변경으로 저장·삭제가 막히면 초안과 충돌 안내를 함께 확인할 수 있게 한다.
    if (disabled || previous.matches("[data-recover-group], [data-unselect-assigned], [data-merge-group]")) {
      editor.current.querySelector<HTMLInputElement>('input[type="text"]')?.focus();
      return;
    }
    // 검토 중인 항목이 검색 결과로 돌아오면 다른 작업의 해제 버튼에 초점을 넘기지 않는다.
    let next: HTMLElement | null = null;
    if (previous.hasAttribute("data-review-index")) {
      next = editor.current.querySelector(".mission-group-hidden > button");
    } else if (previous.dataset.memberIndex !== undefined) {
      const boxes = editor.current.querySelectorAll<HTMLInputElement>(".mission-group-choices input");
      if (boxes.length) next = boxes[Math.min(Number(previous.dataset.memberIndex), boxes.length - 1)];
    }
    (next ?? editor.current.querySelector<HTMLInputElement>('input[type="search"]')
      ?? editor.current.querySelector<HTMLInputElement>('input[type="text"]'))?.focus();
  });
  const removeButton = useRef<HTMLButtonElement>(null);
  const removeHint = useId();
  const restoreRemoveFocus = useRef(false);
  useLayoutEffect(() => {
    // 직접 취소했을 때만 확인 문구와 설명이 사라진 뒤 초점을 돌린다.
    if (confirm || !restoreRemoveFocus.current) return;
    restoreRemoveFocus.current = false;
    removeButton.current?.focus({ preventScroll: true });
  }, [confirm]);
  const cancel = () => {
    if (!confirm) return onDone();
    restoreRemoveFocus.current = true;
    setRemoving(null);
  };
  const duplicate = nameTaken(store.groups, name, group?.id);
  const staleId = useId();
  const skippedId = useId();
  const duplicateId = useId();
  const failureId = useId();
  const unselectId = useId();
  // 삭제된 그룹은 복구 중에도 stale이다. 새 그룹 저장이 중단됐다는 안내는 별도로 유지한다.
  const failureMessage = failure?.error === "failed"
    ? (failure.snapshot === store.snapshot ? t("missions.groups.failed") : undefined)
    : failure?.action === "save" && (deleted || (!stale && !duplicate)) ? t("missions.groups.saveChanged")
    : failure?.action === "remove" && !stale ? t("missions.groups.removeChanged") : undefined;
  useImperativeHandle(readEditor, () => () => {
    const choices = readMemberScroll(editor.current, ".mission-group-choices");
    const review = filter.reviewLimit ? readMemberScroll(editor.current, ".mission-group-hidden ul") : undefined;
    const edited = name !== (baseline?.name ?? "") || !!changes;
    // 저장 직전 충돌은 최신 목록을 읽은 뒤 표시된다. 그 목록과 함께 안내만 보관하고 삭제 확인은 버린다.
    const issue = failure && failureMessage ? { ...failure, snapshot: store.snapshot } : undefined;
    if (edited || issue || filter.query || filter.limit > memberPageSize || filter.reviewLimit || choices) {
      return { filter, choices, review, draft: edited ? { name, selected, original } : undefined, failure: issue };
    }
  }, [name, baseline, changes, selected, filter, original, failure, failureMessage, store.snapshot]);
  const description = [stale && staleId, reviewNotice, failureMessage && failureId, duplicate && duplicateId, assignedCount > 0 && unselectId]
    .filter(Boolean).join(" ") || undefined;
  const saveDescription = [failureMessage && failure?.action === "save" && failureId, preview && changesId]
    .filter(Boolean).join(" ") || undefined;
  const removeDescription = failureMessage && failure?.action === "remove" ? failureId : undefined;
  const validName = !!name.trim() && !duplicate;
  const canSave = validName && !stale;
  const canRecover = validName && deleted && assignedCount === 0;
  const reviewChanges = (button: HTMLButtonElement, nextName: string) => {
    if (!merge) return;
    // 반영 버튼이 사라진 뒤에 새 이름과 설명을 읽도록 위의 초점 복원 경로를 사용한다.
    button.focus({ preventScroll: true });
    changeMembers(merge.members);
    setName(nextName);
    refresh();
  };
  const save = (asNew = false) => {
    if (asNew ? !canRecover : !canSave) return;
    setRemoving(null);
    const result = store.save(asNew ? null : group?.id ?? null, name, [...selected]);
    if ("error" in result) setFailure({ action: "save", error: result.error, snapshot: store.snapshot });
    else onDone(result.id);
  };
  return <div ref={editor} className="mission-group-editor" role="group" aria-label={t("missions.groups.name")}
    onFocusCapture={event => { focusedControl.current = event.target; }}
    onBlurCapture={event => {
      if (!event.relatedTarget) return;
      focusedControl.current = null;
      // 편집기 안에서 취소 버튼으로 이동한 경우에는 삭제 확인만 취소할 수 있어야 한다.
      if (confirm && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
        setRemoving(null);
      }
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Enter" && event.repeat && event.target instanceof HTMLButtonElement) {
        event.preventDefault();
        return;
      }
      if (event.key === "Escape" || (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.type === "text")) {
        event.stopPropagation();
        event.preventDefault();
        if (!event.repeat) event.key === "Escape" ? cancel() : save();
      }
    }}>
    <input type="text" autoFocus={autoFocus} maxLength={48} value={name} aria-label={t("missions.groups.name")}
      aria-describedby={description}
      placeholder={t("missions.groups.placeholder")} onChange={e => {
        setEditStarted(true);
        setBlockedGroups(null);
        setFailure(null);
        setRemoving(null);
        setName(e.target.value);
      }} />
    {missions && (missions.length > 0 || selected.size > 0 || !!filter.query || !!filter.reviewLimit) &&
      <GroupMembers missions={missions} owners={owners} filter={filter} setFilter={changeFilter} deleted={deleted}
        selected={selected} change={changeMembers} />}
    {preview && <div className="mission-group-changes">
      <span role="status" aria-atomic="true" id={changesId}>
        {t("missions.groups.changes", { added: preview.added, removed: preview.removed })}
        {preview.moving > 0 && " · " + t("missions.groups.fromOther", { count: preview.moving })}
      </span>
      <button type="button" aria-describedby={changesId} onClick={event => {
        // Restore focus after the reset, which may also remove the search field.
        event.currentTarget.focus({ preventScroll: true });
        changeMembers(initialMembers);
      }}>{t("missions.groups.resetMembers")}</button>
    </div>}
    {stale && <span id={staleId} role="alert">{t(!store.available ? "missions.groups.failed"
      : deleted ? "missions.groups.deleted" : "missions.groups.stale")}</span>}
    {reviewNotice && <span id={reviewNotice} role="status">{t("missions.groups.reviewUpdated")}</span>}
    {merge && <>
      {merge.skipped > 0 && <span id={skippedId} role="status">
        {t("missions.groups.keepAssignments", { count: merge.skipped })}
      </span>}
      <div className="mission-group-search" role="group" aria-label={t("missions.groups.reviewChanges")}
        aria-describedby={merge.skipped ? `${staleId} ${skippedId}` : staleId}>
        <FleetBatchButton data-merge-group="latest" targets={merge.members} actionKey={latestName ?? name}
          aria-describedby={reviewNotice} onTargetsChanged={onReviewChanged}
          onClick={event => reviewChanges(event.currentTarget, latestName ?? name)}>
          {latestName ? t("missions.groups.useLatestName", { name: latestName }) : t("missions.groups.reviewChanges")}
        </FleetBatchButton>
        {nameConflict && <FleetBatchButton data-merge-group="draft" targets={merge.members} actionKey={name}
          aria-describedby={reviewNotice} onTargetsChanged={onReviewChanged}
          onClick={event => reviewChanges(event.currentTarget, name)}>
          {t("missions.groups.keepDraftName")}
        </FleetBatchButton>}
      </div>
    </>}
    {duplicate && <span id={duplicateId} role="alert">{t("missions.groups.duplicate")}</span>}
    {failureMessage && <span id={failureId} role="alert">{failureMessage}</span>}
    {confirm && group && <span id={removeHint} role="status">
      <strong dir="auto">{baseline?.name}</strong> · {t("missions.groups.keep")}
    </span>}
    {deleted && <div className="mission-group-changes">
      {assignedCount > 0 && <FleetBatchButton id={unselectId} data-unselect-assigned targets={assigned}
        aria-describedby={reviewNotice} onTargetsChanged={onReviewChanged} onClick={event => {
          // 선택과 설명이 갱신된 뒤 편집기의 초점 복원 경로에서 이름으로 돌아간다.
          event.currentTarget.focus({ preventScroll: true });
          changeMembers(new Set(unassigned));
        }}>{t("missions.groups.unselectAssigned", { count: assignedCount })}</FleetBatchButton>}
      <FleetBatchButton className="primary" data-recover-group disabled={!canRecover}
        targets={unassigned} actionKey={name.trim()} onTargetsChanged={onReviewChanged}
        aria-describedby={description} onClick={event => { if (event.detail <= 1) save(true); }}>
        {t("missions.groups.saveAsNew", { count: unassigned.length })}
      </FleetBatchButton>
    </div>}
    <div className="mission-group-buttons">
      {group && <button type="button" ref={removeButton} disabled={stale} hidden={deleted} className="link"
        aria-describedby={confirm ? removeHint : removeDescription}
        aria-keyshortcuts={confirm ? "Escape" : undefined}
        onClick={event => {
          if (event.detail > 1) return;
          if (!confirm) {
            event.currentTarget.focus({ preventScroll: true });
            setEditStarted(true);
            setFailure(null);
            setRemoving(store.groups);
            return;
          }
          setRemoving(null);
          const result = store.remove(group.id);
          if ("error" in result) setFailure({ action: "remove", error: result.error, snapshot: store.snapshot });
          else onDone();
        }}>{t(confirm ? "missions.groups.confirmRemove" : "missions.groups.remove")}</button>}
      <button type="button" onClick={event => { if (event.detail <= 1) cancel(); }}>{t("missions.groups.cancel")}</button>
      <button type="button" className="primary" hidden={deleted} disabled={!canSave}
        aria-describedby={saveDescription} onClick={() => save()}>
        {t(group ? "missions.groups.save" : "missions.groups.create")}
      </button>
    </div>
  </div>;
}

export function MissionGroupPicker({ store, value, fallbackId, change, disabled, onOpen }: {
  onOpen: (mission: Mission) => void;
  fallbackId?: string;
  store: Groups; value: string; change: (id: string) => void; disabled: boolean;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const select = useRef<HTMLSelectElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    // 새 그룹의 옵션과 선택값이 모두 반영된 뒤 초점을 돌린다.
    if (editing || !restoreFocus.current) return;
    restoreFocus.current = false;
    select.current?.focus();
  }, [editing]);
  return <fieldset className="mission-group-picker" disabled={disabled}>
    <label>{t("missions.groups.title")}
      <select ref={select} data-testid="create-group" value={value} aria-describedby={fallbackId} onChange={e => change(e.target.value)}>
        {fallbackId && <option value={value} disabled>{t("missions.groups.unavailable")}</option>}
        <option value="">{t("missions.groups.default")}</option>
        {store.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
      </select>
    </label>
    <button type="button" onClick={openMissionFleet}>{t("missions.groups.browse")}</button>
    {!editing && <button type="button" disabled={!store.available} onClick={() => setEditing(true)}>＋ {t("missions.groups.new")}</button>}
    {fallbackId && <span id={fallbackId} role="status">{t("missions.groups.fallback")}</span>}
    {!editing && <LiveGroups groups={store.groups} onOpen={onOpen} />}
    {editing && <GroupEditor store={store} onDone={id => {
      if (id) change(id);
      restoreFocus.current = true;
      setEditing(false);
    }} />}
  </fieldset>;
}

export type GroupBoardDraft = {
  editing: { group?: MissionGroup; state?: GroupEditorState } | null;
  editors: Map<string | undefined, GroupEditorState>;
};

export function MissionGroupBoard({ missions, pins, cliByBinding, onOpen, onCreate, filtered, inspectedId, groupClusters,
  boardDraft, readBoard, onLeaveBoard }: {
  boardDraft: GroupBoardDraft | null;
  readBoard: Ref<() => GroupBoardDraft | null>;
  onLeaveBoard: (draft: GroupBoardDraft | null) => void;
  groupClusters?: ReturnType<typeof groupMissions>;
  pins?: ReadonlySet<string>;
  missions: Mission[];
  cliByBinding: ReadonlyMap<string, string> | null;
  onOpen: (mission: Mission) => void;
  onCreate: (group?: string, repository?: string) => void;
  filtered: boolean;
  inspectedId?: string;
}) {
  const { t } = useI18n();
  const store = useMissionGroups();
  const [editing, edit] = useState<GroupBoardDraft["editing"]>(() => {
    const previous = boardDraft?.editing;
    const id = previous?.group?.id;
    if (!id || previous?.state?.draft || !store.available) return previous ?? null;
    // 검색만 하던 그룹은 최신 이름과 구성원으로 열고, 삭제됐다면 편집기를 닫는다.
    const group = store.groups.find(row => row.id === id);
    return group ? { group, state: previous?.state } : null;
  });
  const [editors, setEditors] = useState(() => boardDraft?.editors ?? new Map<string | undefined, GroupEditorState>());
  // 검색과 펼친 범위만 기억한 그룹은 미저장 편집이나 삭제 복구 대상으로 표시하지 않는다.
  const drafts = useMemo(() => {
    const edits = new Map<string | undefined, GroupDraft>();
    for (const [id, state] of editors) {
      if (state.draft) edits.set(id, state.draft);
    }
    return edits;
  }, [editors]);
  const readEditor = useRef<ReadGroupEditor>(null);
  // 보기 전환은 검색만 하던 편집기도 복원한다. 삭제 확인은 편집기와 함께 종료한다.
  const readDraft = useCallback(() => {
    if (!editing && !editors.size) return null;
    return {
      editing: editing && { group: editing.group, state: readEditor.current?.() },
      editors,
    };
  }, [editing, editors]);
  useImperativeHandle(readBoard, () => readDraft, [readDraft]);
  // 생성 기능이 중단돼 자동 전환될 때도 하위 편집기가 해제되기 전에 마지막 입력을 읽는다.
  const latestDraftReader = useRef(readDraft);
  useLayoutEffect(() => { latestDraftReader.current = readDraft; }, [readDraft]);
  useLayoutEffect(() => () => onLeaveBoard(latestDraftReader.current()), [onLeaveBoard]);
  const [recent, setRecent] = useState<string>();
  const add = useRef<HTMLButtonElement>(null);
  const rows = useMemo(() => groupClusters ?? groupMissions(missions, store.groups),
    [missions, store.groups, groupClusters]);
  const editingId = editing?.group?.id;
  const deletedDrafts = useMemo(() => {
    if (!store.available || !drafts.size) return [];
    const ids = new Set(store.groups.map(group => group.id));
    const missing: MissionGroup[] = [];
    for (const [id, draft] of drafts) {
      if (!id || ids.has(id)) continue;
      const original = draft.original.find(group => group.id === id);
      if (original) missing.push(original);
    }
    return missing;
  }, [store.available, store.groups, drafts]);
  // Keep the editor's entry point when its last matching mission leaves the results.
  const clusters = useMemo(() => !filtered ? rows : rows.filter(row =>
    row.items.length || row.key === recent || row.key === editingId || drafts.has(row.key)),
    [rows, filtered, recent, editingId, drafts]);
  const board = useRef<HTMLDivElement>(null);
  const openEditor = (group?: MissionGroup) => {
    if (editing && editing.group?.id === group?.id) {
      board.current?.querySelector<HTMLInputElement>('.mission-group-editor input[type="text"]')?.focus();
      return;
    }
    // Only a switch parks a draft. Saving or cancelling closes it for good.
    const current = readEditor.current?.();
    const state = editors.get(group?.id);
    if (current || state) {
      const next = new Map(editors);
      if (current) next.set(editing?.group?.id, current);
      next.delete(group?.id);
      setEditors(next);
    }
    // A conflicting change may be reverted while the draft is open. Reset to its own baseline.
    const baseline = group && state?.draft?.original.find(row => row.id === group.id);
    edit({ group: baseline ?? group, state });
  };
  const focusedClusterButton = useRef<{ button: HTMLButtonElement; position?: string } | null>(null);
  const previousClusters = useRef(clusters);
  useLayoutEffect(() => {
    const previous = previousClusters.current;
    previousClusters.current = clusters;
    const focused = focusedClusterButton.current;
    if (!focused) return;
    const { button } = focused;
    if (button.isConnected) {
      // 같은 버튼이 이동하면 초점 이벤트가 다시 오지 않는다. 상세 작업은 useMapSelection이 처리한다.
      const position = button.dataset.groupPosition;
      if (position !== focused.position) {
        focused.position = position;
        if (button === document.activeElement && button.dataset.groupMission !== inspectedId) revealMapSelection(button);
      }
      return;
    }
    focusedClusterButton.current = null;
    if (document.activeElement !== document.body || !board.current) return;
    const id = button.dataset.groupMission;
    const search = () => board.current?.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search");
    if (id === undefined) {
      const groupId = button.dataset.editGroup ?? button.dataset.deletedDraft;
      const replacement = groupId && Array.from(board.current.querySelectorAll<HTMLButtonElement>("[data-edit-group], [data-deleted-draft]"))
        .find(node => (node.dataset.editGroup ?? node.dataset.deletedDraft) === groupId);
      return (replacement || (add.current && !add.current.disabled ? add.current : search()))?.focus();
    }
    // A membership edit can remount a mission in another group. Only fall
    // back to its old display position if it left the filtered results.
    const buttons = Array.from(board.current.querySelectorAll<HTMLButtonElement>("[data-group-mission]"));
    const moved = buttons.find(node => node.dataset.groupMission === id);
    if (moved) return moved.focus();
    const index = previous.flatMap(row => row.items).findIndex(item => item.mission.id === id);
    const next = buttons[Math.min(index, buttons.length - 1)];
    (next ?? search() ?? add.current)?.focus();
  }, [clusters, deletedDrafts, inspectedId]);
  const focusGroup = useRef<{ id: string; saved: boolean } | null>(null);
  useLayoutEffect(() => {
    if (editing || !focusGroup.current) return;
    const { id, saved } = focusGroup.current;
    const selector = saved ? "[data-add-group]" : "[data-edit-group]";
    const target = Array.from(board.current?.querySelectorAll<HTMLButtonElement>(selector) ?? [])
      .find(button => (saved ? button.dataset.addGroup : button.dataset.editGroup) === id);
    (target ?? add.current)?.focus();
    focusGroup.current = null;
  }, [editing]);
  return <div ref={board} onFocusCapture={event => {
    const node = event.target;
    focusedClusterButton.current = node instanceof HTMLButtonElement && node.closest(".mission-group-cluster, [data-deleted-draft]")
      ? { button: node, position: node.dataset.groupPosition } : null;
  }} onBlurCapture={event => {
    if (event.relatedTarget) focusedClusterButton.current = null;
  }}>
    <div className="mission-group-tools">
      <span>{t(editing || drafts.size ? "missions.groups.draftsHint" : "missions.groups.intro")}</span>
      <button type="button" className="primary" ref={add} disabled={!store.available} onClick={() => openEditor()}>
        {drafts.has(undefined) ? t("missions.groups.resumeNew") : "＋ " + t("missions.groups.new")}
      </button>
      {deletedDrafts.map(group => <button key={group.id} type="button" data-deleted-draft={group.id}
        onClick={() => openEditor(group)}>{t("missions.groups.reviewDeleted", { name: group.name })}</button>)}
    </div>
    {!store.available && <p role="alert">{t("missions.groups.failed")}</p>}
    {editing && <GroupEditor key={editing.group ? "group:" + editing.group.id : "new"} store={store}
      group={editing.group} state={editing.state} readEditor={readEditor} missions={missions} autoFocus={!boardDraft}
      onDone={id => {
        if (id) setRecent(id);
        focusGroup.current = id ? { id, saved: true } : editing.group ? { id: editing.group.id, saved: false } : null;
        edit(null);
        if (!focusGroup.current) add.current?.focus();
      }} />}
    <MissionClusters clusters={clusters} pins={pins} cliByBinding={cliByBinding} onOpen={onOpen} inspectedId={inspectedId}
      edit={openEditor} drafts={drafts} filtered={filtered} onCreate={onCreate} />
  </div>;
}

// The store replaces changed summaries. Reuse the derived values across pages and filters.
function groupItem(mission: Mission) {
  const path = mission.repository_path;
  const state = tone(mission);
  const attention = state === "failed" || state === "decision" || state === "acceptance";
  return { mission, path, repository: repositoryName(path), state, attention };
}
type GroupItem = ReturnType<typeof groupItem>;
const itemsByMission = new WeakMap<Mission, GroupItem>();

export function groupMissions(missions: Mission[], groups: MissionGroup[]) {
  const members = new Map<string, GroupItem[]>();
  const byId = new Map<string, GroupItem[]>();
  const repos = new Map<string, GroupItem[]>();
  for (const group of groups) {
    const bucket: GroupItem[] = [];
    members.set(group.id, bucket);
    for (const id of group.members) byId.set(id, bucket);
  }
  for (const mission of missions) {
    let item = itemsByMission.get(mission);
    if (!item) {
      item = groupItem(mission);
      itemsByMission.set(mission, item);
    }
    const bucket = byId.get(mission.id);
    if (bucket) bucket.push(item);
    else {
      if (!repos.has(item.path)) repos.set(item.path, []);
      repos.get(item.path)!.push(item);
    }
  }
  const custom = groups.map(group => ({
    key: group.id, name: group.name, group, items: members.get(group.id)!,
  }));
  const names = new Set(groups.map(group => group.name));
  const duplicates = new Set<string>();
  for (const path of repos.keys()) {
    const name = repositoryName(path);
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const automatic = [...repos].map(([path, items]) => ({
    key: "repo:" + path, name: duplicates.has(repositoryName(path)) ? path : repositoryName(path), group: undefined, items,
  }));
  // Keep active groups before history-only repositories, preserving the list order within a group.
  const clusters = [...custom, ...automatic];
  const live = clusters.filter(cluster => !cluster.items.length ||
    cluster.items.some(item => item.state !== "ended"));
  const priority = new Set(live);
  return [...live, ...clusters.filter(cluster => !priority.has(cluster))];
}

// The composer uses the existing summaries without starting more log subscriptions.
function LiveGroups({ groups, onOpen }: { groups: MissionGroup[]; onOpen: (mission: Mission) => void }) {
  const missions = useMissionStore(state => state.missions);
  const clusters = useMemo(() => {
    const active = Object.values(missions).filter(m =>
      !m.archived_at && !isFinishedMissionState(m.state) && m.state !== "draft");
    return groupMissions(active, groups).filter(row => row.items.length).slice(0, 3);
  }, [groups, missions]);
  if (!clusters.length) return null;
  return <MissionClusters clusters={clusters} cliByBinding={null} onOpen={onOpen} />;
}

function adjacentGroupMission(node: HTMLButtonElement, up: boolean) {
  let group = node.closest(".mission-group-cluster");
  while (group) {
    group = up ? group.previousElementSibling : group.nextElementSibling;
    const target = group?.querySelector<HTMLButtonElement>(up ? "[data-group-mission]:last-child" : "[data-group-mission]");
    if (target) return target;
  }
  if (up) return node.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search");
}

function MissionClusters({ clusters, pins, cliByBinding, onOpen, edit, drafts, filtered, onCreate, inspectedId }: {
  clusters: ReturnType<typeof groupMissions>;
  pins?: ReadonlySet<string>;
  filtered?: boolean;
  inspectedId?: string;
  cliByBinding: ReadonlyMap<string, string> | null;
  onOpen: (mission: Mission) => void;
  edit?: (group: MissionGroup) => void;
  drafts?: ReadonlyMap<string | undefined, GroupDraft>;
  onCreate?: (group?: string, repository?: string) => void;
}) {
  const { t } = useI18n();
  const fallback = t("missions.tabTitle");
  const selectionRef = useMapSelection(inspectedId);
  return (
    <div className="mission-group-clusters">
      {clusters.map(({ key, name, group, items }, groupIndex) => {
        const resume = group && drafts?.has(group.id);
        let path: string | undefined = items[0]?.path;
        let active = 0;
        let attention = 0;
        for (const item of items) {
          if (item.path !== path) path = undefined;
          if (!item.attention && isRunningMissionState(item.mission.state)) active++;
          if (item.attention) attention++;
        }
        const shown = onCreate ? items : items.slice(0, 2);
        const ambiguous = group && path === undefined ? ambiguousRepositoryNames(shown) : null;
        const titleIds = shown.length > 1 ? missionTitleIds(shown.map(item => item.mission), fallback) : null;
        return <section key={key} className="mission-group-cluster" aria-label={name} data-attention={attention > 0 || undefined}>
          <div className="mission-group-head">
            <span className="mission-group-ring" aria-hidden="true" style={{
              background: `conic-gradient(var(--warn) ${attention / (items.length || 1)}turn, var(--accent) 0 ${(attention + active) / (items.length || 1)}turn, var(--border) 0)`,
            }}><b>{items.length}</b></span>
            <div><strong title={path || name}>{name}</strong>
              <small>{filtered && !items.length ? t("missions.list.noMatch")
                : t("missions.groups.counts", { active, attention })}</small></div>
            {group && edit && <button type="button" data-edit-group={group.id} onClick={() => edit(group)}
              aria-label={t(resume ? "missions.groups.resumeNamed" : "missions.groups.editNamed", { name })}>
              {t(resume ? "missions.groups.resume" : "missions.groups.edit")}
            </button>}
          </div>
          <div className="mission-group-tree">
            {shown.map(({ mission: m, state, path, repository }, index) => {
              const summary = state === "decision" ? withHeldState(t, t("missions.team.decisionCount", { count: m.open_decision_count }), m)
                : state === "running" || state === "acceptance" ? withHeldState(t, t(phaseLabelKey(m.phase)), m) : t(missionStateLabelKey(m.state));
              const cli = primaryCliNames(m, cliByBinding);
              const title = m.title || fallback;
              const titleId = titleIds?.get(m.id);
              const showPath = ambiguous?.has(repository);
              const showFullId = titleId === m.id && m.id.length > 6;
              const pinned = pins?.has(m.id);
              const hint = [pinned && t("missions.fleet.pinned"), title, path, cli, summary].filter(Boolean).join(" · ");
              const fullHint = hint + " · " + m.id;
              return <button key={m.id} type="button" data-group-mission={m.id} data-state={state}
                data-group-position={onCreate ? `${groupIndex}:${index}` : undefined}
                ref={selectionRef(m.id, index, groupIndex)}
                aria-current={m.id === inspectedId || undefined}
                title={fullHint} aria-label={titleId ? fullHint : hint}
                onKeyDown={event => {
                  if (event.key === "Enter" && event.repeat) event.preventDefault();
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
                    event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                  const node = event.currentTarget;
                  const next = event.key === "Home" ? node.parentElement?.firstElementChild
                    : event.key === "End" ? node.parentElement?.lastElementChild
                    : event.key === "ArrowUp" ? node.previousElementSibling ?? (onCreate && adjacentGroupMission(node, true))
                    : event.key === "ArrowDown" ? node.nextElementSibling ?? (onCreate && adjacentGroupMission(node, false)) : null;
                  if (next instanceof HTMLElement) {
                    event.preventDefault();
                    next.focus();
                  }
                }}
                onClick={() => onOpen(m)}>
                <span><strong dir="auto">{pinned && "★ "}{title}</strong>
                  {showFullId && <small className="mission-group-full-id" dir="ltr">{titleId}</small>}
                  <small className={showPath ? "mission-group-path" : undefined}>
                    {[!showFullId && titleId, group && (showPath ? path : repository), cli].filter(Boolean).join(" · ")}
                  </small></span>
                <b>{summary}</b><span aria-hidden="true">›</span>
              </button>;
            })}
          </div>
          {onCreate && <button type="button" data-add-group={group?.id} className="mission-group-add" onClick={() => onCreate(group?.id, group ? undefined : path)}
            aria-label={t("missions.groups.addNamed", { name })}>＋ {t("missions.newMission")}</button>}
        </section>;
      })}
    </div>
  );
}
