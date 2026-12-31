import { createRef, memo, useCallback, useContext, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { fleetCrew, fleetShell } from "./fleetShell";
import { roomLayout, selectionZoneLabel } from "./roomLayout";
import type { RoomRosterOrder, RoomSearch } from "./roomPlacementHistory";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { missionTitleIds, roleLabel } from "./labels";
import { FleetMeter, navigateProgress, progressKeys, ProgressNotice, useFleetStatus } from "./FleetProgress";
import { GroupEditContext, groupRooms, roomZoneKey } from "./MissionMap";
import { revealMapSelection, useMapSelection } from "./useMapSelection";
import { useRoomPlacement, type PlacementSource, type RoomPlacementDraft } from "./useRoomPlacement";
import { placementOpener, placementSteps, visitPlacementIndex, visitPlacementZone, type PlacementPoint } from "./usePlacementList";
import { rangeKeys, rangeTarget, useRoomRange } from "./useRoomRange";
import { RoomInstructions, type InstructionDrafts } from "./RoomInstructions";
import { createInstructionLog, RoomInstructionReport, type InstructionLog } from "./RoomInstructionReport";
import { navigateAttention, RoomAttention, RoomReview, type StepAttention } from "./RoomAttention";
import { isReviewed, type AttentionMarks, type AttentionPosition, type AttentionRoom } from "./attentionDirectory";
import { RoomZones, type ZoneDirectory, type ZoneIndex } from "./RoomZones";
import { RoomViews, type RoomViewDraft, type RoomViewEditor, type RoomViewScope, type ViewOrigin } from "./RoomViews";
import { useRoomViewAttention } from "./useRoomViewAttention";
import { usePinHistory, type PinHistory } from "./useViewPinOrder";
import type { RoomView } from "./roomViewStorage";
import { fleetAttention, isRunningMissionState } from "./missionStatus";
import { messageTargetAcceptsInput } from "./messageSubmission";

// Instanced desk symbols on a projected floor. Only the layout changes with the camera.
// A shared SVG definition keeps the room count independent of the WebGL context limit.
const RoomSymbols = memo(DeskSymbols);

function roomsNeedingAttention(items: Mission[]) {
  const list: AttentionRoom[] = [];
  for (const mission of items) {
    const reason = fleetAttention(mission);
    if (reason) list.push({ mission, reason });
  }
  return list;
}

const Room = memo(function Room({ bindings, prefix, side, running }: {
  bindings: Mission["role_bindings"]; prefix: string; side: number; running?: string[];
}) {
  // 회전할 때는 좌표와 그리기 순서만 바뀐다. 좌석별 색상과 그림은 그대로 사용한다.
  const desks = useMemo(() => fleetCrew(bindings).map(binding => {
    const id = binding.primary_binding_id;
    // The summary identifies bindings, not roles. Don't animate ambiguous desks.
    const unique = !bindings.some(other => other !== binding &&
      (other.primary_binding_id === id || other.fallback_binding_ids.includes(id)));
    return { role: binding.role, id, unique, style: fleetShell(id),
      figure: <DeskFigure prefix={prefix} role={binding.role} /> };
  }), [bindings, prefix]);
  const count = desks.length;
  const { floor, seats, drawOrder, rearWall, sideWall, panes, tiles } = roomLayout(count, side);
  const size = count < 2 ? 174 : 122;
  return <svg className="fleet-room" viewBox="0 0 320 200" aria-hidden="true">
    <polygon points={floor} fill="#10192e" transform="translate(0,9)" />
    <polygon points={rearWall} fill="#586d95" stroke="#96afd4" strokeWidth="2" />
    <polygon points={sideWall} fill="#42557a" stroke="#96afd4" strokeWidth="2" />
    <path d={panes} fill="currentColor" fillOpacity=".75" stroke="#26375c" strokeWidth="2" />
    <polygon points={floor} fill="#334764" stroke="currentColor" strokeWidth="2" />
    <path d={tiles} stroke="#a2bfff" strokeOpacity=".2" />
    {desks[0]?.role === "lead" && seats.slice(1).map(p => <line key={p.i}
      x1={seats[0].x} y1={seats[0].y} x2={p.x} y2={p.y} stroke="currentColor" strokeWidth="2" strokeDasharray="4 3" />)}
    {drawOrder.map(({ x, y, i }) => {
      const desk = desks[i];
      const typing = desk.unique && running?.includes(desk.id);
      return <g key={desk.role} transform={`translate(${x} ${y})`} style={desk.style} data-typing={typing || undefined}>
        <ellipse rx={size * .32} ry="10" fill="#101933" opacity=".45" />
        <svg x={-size / 2} y={-size * .53} width={size} height={size * .625}>
          {desk.figure}
        </svg>
      </g>;
    })}
  </svg>;
});

function roomColumns(grid: HTMLElement) {
  return (getComputedStyle(grid).gridTemplateColumns || "").trim().split(/\s+/).length;
}

function roomMissionId(button: HTMLButtonElement) {
  return button.dataset.spaceId ?? button.dataset.officeId ?? button.dataset.roomReviewId ?? button.dataset.returnRoom
    ?? button.dataset.visitRoom ?? button.dataset.previewRoom ?? button.dataset.placeBefore;
}

type RoomFocus = { id: string; focusReview?: boolean };
function focusRoom(room?: HTMLButtonElement, focusReview?: boolean) {
  const review = focusReview && room?.parentElement?.querySelector<HTMLButtonElement>("[data-room-review-id]");
  (review || room)?.focus();
}

// 그룹별 표시 순서를 재사용하고 열 수와 실제 버튼은 이동 시점의 격자에서 읽는다.
function indexRooms(groups: ReturnType<typeof groupRooms>) {
  const byId = new Map<string, number>();
  const grids = groups.map(() => createRef<HTMLDivElement>());
  const positions = groups.flatMap(([, { items }], group) => {
    const position = { grid: grids[group], start: byId.size };
    return items.map((mission, index) => {
      byId.set(mission.id, position.start + index);
      return position;
    });
  });
  function indexOf(id?: string) {
    return id === undefined ? undefined : byId.get(id);
  }
  function buttonAt(index: number) {
    const position = positions[index];
    const button = position?.grid.current?.children[index - position.start]?.firstElementChild;
    return button instanceof HTMLButtonElement ? button : undefined;
  }
  return { indexOf, grids, positions, buttonAt };
}

type FloorLocation = {
  side: number;
  limit: number;
  cursor?: string;
  zoom?: number;
  zone?: string;
  roomViewId?: string;
};

type AttentionReturn = FloorLocation & {
  list: AttentionPosition;
  returnOnly?: boolean;
  groupId?: string;
  directory?: ZoneDirectory;
  anchor?: { id: string; offset: number };
};

// A visit only lives while the source row and the destination card are both mounted.
type PlacementVisit = PlacementPoint & {
  source: PlacementSource;
  snapshot: string | null;
  roomViewId?: string;
  zone?: string;
  cursor?: string;
  anchor?: AttentionReturn["anchor"];
};

export type SpacesPosition = FloorLocation & {
  attentionReturn?: AttentionReturn;
  attentionMarks?: AttentionMarks;
  unreviewedOnly?: boolean;
};

// Keep one visible room as a scroll anchor, without retaining a copy of the entire roster.
function roomAnchor(grid: HTMLElement | null) {
  if (!grid || !grid.scrollTop) return;
  const { top, bottom } = grid.getBoundingClientRect();
  for (const room of grid.querySelectorAll<HTMLButtonElement>("[data-space-id]")) {
    const rect = room.getBoundingClientRect();
    if (rect.bottom > top && rect.top < bottom && room.dataset.spaceId) {
      return { id: room.dataset.spaceId, offset: rect.top - top };
    }
  }
}

export type SpacesDraft = SpacesPosition & {
  viewEditor?: RoomViewDraft;
  viewSearch?: RoomViewEditor["search"];
  pinHistory?: PinHistory;
  directory?: ZoneDirectory;
  placement?: RoomPlacementDraft;
  scroll?: { top: number; groups: { key: string; ids: string[] }[] };
};

export type SpacesReader = SpacesPosition & { draft(): SpacesDraft };

export default function FleetSpaces({ missions, pins, groupNames, roomSearch, roomRosterOrder, roomOrder, cliByBinding, selected, onOpen, onOffice, detailId,
  zones, zone, chooseZone, viewScope, instructionDrafts, instructionLog, cancelStep, onCreate, targetsCurrent, disabled, refreshKey = "", draft, readDraft }: {
  missions: Mission[];
  pins?: ReadonlySet<string>;
  groupNames: ReadonlyMap<string, string>;
  roomSearch?: RoomSearch;
  roomRosterOrder?: RoomRosterOrder;
  roomOrder?: ReadonlyMap<string, number>;
  zones?: ZoneIndex;
  zone?: string;
  chooseZone?: (key?: string) => void;
  viewScope?: RoomViewScope;
  instructionDrafts?: InstructionDrafts;
  instructionLog?: InstructionLog;
  cancelStep?: Ref<() => boolean>;
  cliByBinding: ReadonlyMap<string, string> | null;
  selected?: string;
  refreshKey?: string;
  draft?: SpacesDraft;
  readDraft?: Ref<SpacesReader>;
  onOpen: (mission: Mission) => void;
  onOffice?: (mission: Mission) => void;
  onCreate?: (group?: string, repository?: string) => void;
  targetsCurrent?: (targets: readonly Mission[]) => boolean;
  disabled?: boolean;
  detailId?: string;
}) {
  const { t } = useI18n();
  const prefix = useId() + "-room-";
  const [side, setSide] = useState(draft?.side ?? 1);
  const [zoom, setZoom] = useState(draft?.zoom ?? 100);
  const [editingView, setEditingView] = useState(!!viewScope && !!draft?.viewEditor);
  const viewEditor = useRef<RoomViewEditor>(null);
  const [pausedFinder, setPausedFinder] = useState<RoomViewEditor["search"]>();
  const pinHistory = usePinHistory(viewScope?.store.pinned, draft?.pinHistory);
  const [resumeList, setResumeList] = useState<AttentionPosition>();
  const roomViewId = viewScope?.active?.id;
  const [log] = useState(() => instructionLog ?? createInstructionLog());
  const sending = useSyncExternalStore(log.subscribe, log.busy, log.busy);
  const [brief, setBrief] = useState<{
    key: string; zoneKey: string; label: string; rooms: Mission[]; roster?: Mission[];
    snapshot: string | null; view?: RoomView; opener: HTMLButtonElement;
  }>();
  useLayoutEffect(() => {
    if (!brief && pausedFinder) setPausedFinder(undefined);
  }, [brief, pausedFinder]);
  const [limit, setLimit] = useState(draft?.limit ?? 24);
  const [cursor, setCursor] = useState(selected ?? draft?.cursor);
  const root = useRef<HTMLDivElement>(null);
  const selectionRef = useMapSelection(selected, cursor);
  const focused = useRef<HTMLButtonElement | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const moreOrigin = useRef<string | undefined>(undefined);
  const focusMore = useRef<RoomFocus | null>(null);
  const directory = useRef<ZoneDirectory>(null);
  const [attentionReturn, setAttentionReturn] = useState(draft?.attentionReturn);
  const [attentionMarks, setAttentionMarks] = useState(draft?.attentionMarks);
  const [unreviewedOnly, setUnreviewedOnly] = useState(!!draft?.unreviewedOnly);
  const stepAttention = useRef<StepAttention>(null);
  const [returning, setReturning] = useState<AttentionReturn>();
  const [visit, setVisit] = useState(0);
  const [roomVisit, setRoomVisit] = useState<PlacementVisit>();
  const returningToPlacement = useRef<{ opener: HTMLButtonElement; anchor?: AttentionReturn["anchor"] } | null>(null);
  const placement = useRoomPlacement(missions, {
    enabled: !!onCreate && !brief, limit, cursor, selected, zones, zone, pins, roomSearch, roomRosterOrder, initial: draft?.placement,
    find: source => point => showPlacementRoom({
      ...point, source, snapshot: store.snapshot, roomViewId, zone, cursor, anchor: roomAnchor(root.current),
    }),
    locate(id, destination) {
      if (zone && (!destination || zone !== "group:" + destination)) chooseZone?.();
      setCursor(id);
      focusMore.current = { id };
    },
  });
  const { store, visible, next } = placement;
  function closeBrief() {
    setBrief(undefined);
    brief?.opener.focus();
  }
  useImperativeHandle(cancelStep, () => () => {
    if (editingView) {
      viewEditor.current?.cancel();
      return true;
    }
    if (viewEditor.current?.closeFinder()) return true;
    if (!brief) return placement.cancelStep();
    if (!log.busy()) closeBrief();
    return true;
  });
  const byName = useMemo(() => new Map(store.groups.map(group => [group.name, group])), [store.groups]);
  const editGroup = useContext(GroupEditContext);
  const { failed, retrying, recovered, retry, status, disconnected } = useFleetStatus(t, visible, refreshKey, cliByBinding);
  const groups = useMemo(() => {
    const rows = groupRooms(visible, groupNames);
    // 범위 밖에서 초점과 상세 선택을 모두 유지하면 그룹의 첫 작업이 숨겨져 두 방의 순서가 뒤집힐 수 있다.
    if (roomOrder && visible.length > limit + 1) {
      rows.sort(([a], [b]) => (roomOrder.get(a) ?? roomOrder.size) - (roomOrder.get(b) ?? roomOrder.size));
    }
    return rows;
  }, [visible, groupNames, roomOrder, limit]);
  const { indexOf, grids, positions, buttonAt } = useMemo(() => indexRooms(groups), [groups]);
  const activeVisit = roomVisit && !brief && !editingView && roomVisit.roomViewId === roomViewId &&
    roomVisit.snapshot === store.snapshot && (roomVisit.zone ? roomVisit.key : undefined) === zone && indexOf(roomVisit.id) !== undefined &&
    (!roomVisit.zone || zones?.has(roomVisit.zone)) ? roomVisit : undefined;
  useLayoutEffect(() => {
    if (roomVisit && (!activeVisit || !placementOpener(roomVisit))) setRoomVisit(undefined);
  });
  const visitZones = activeVisit && activeVisit.zones.size > 1 ? activeVisit.zones : undefined;
  const visitOptions = useMemo(() => visitZones && Array.from(visitZones, ([key, positions]) =>
    <option key={key} value={key}>{positions.length} · {selectionZoneLabel(key)}</option>), [visitZones]);
  const visitSteps = useMemo(() => activeVisit && activeVisit.total > 1 ? placementSteps(activeVisit) : undefined, [activeVisit]);
  function showPlacementRoom(visit: PlacementVisit) {
    setRoomVisit(visit);
    if (zone && zone !== visit.key) chooseZone?.(visit.key);
    // Focus after both the list page and the destination card have committed.
    focused.current = null;
    setCursor(visit.id);
    focusMore.current = { id: visit.id };
  }
  function stepVisit(direction: -1 | 1) {
    if (!activeVisit || !visitSteps) return;
    const point = visitPlacementIndex(activeVisit, direction < 0 ? visitSteps.previous : visitSteps.next);
    if (point) showPlacementRoom({ ...activeVisit, ...point });
  }
  function jumpVisitZone(key: string) {
    if (!activeVisit) return;
    const point = visitPlacementZone(activeVisit, key);
    if (point) showPlacementRoom({ ...activeVisit, ...point });
  }
  function returnToPlacement() {
    setRoomVisit(undefined);
    if (!activeVisit) return;
    const opener = placementOpener(activeVisit);
    if (!opener) return;
    returningToPlacement.current = { opener, anchor: activeVisit.anchor };
    focusMore.current = null;
    focused.current = null;
    if (activeVisit.zone !== zone) chooseZone?.(activeVisit.zone);
    setCursor(activeVisit.cursor);
  }
  const range = useRoomRange(groups, {
    active: placement.active && !editingView, picked: placement.picked, update: placement.updateSelection,
    snapshot: store.snapshot, zone, view: roomViewId,
  });
  const last = positions.length - 1;
  useLayoutEffect(() => {
    if (!focusMore.current) return;
    const { id, focusReview } = focusMore.current;
    const index = indexOf(id);
    focusMore.current = null;
    if (index !== undefined) focusRoom(buttonAt(index), focusReview);
  }, [indexOf, buttonAt, cursor, roomViewId, zone, store.snapshot, activeVisit]);
  const fallbackTitle = t("missions.tabTitle");
  // 진행률만 도착한 경우에도 그룹별 동명 작업과 역할 배정을 다시 계산하지 않는다.
  const teams = useMemo(() => groups.map(([key, { label, items }]) => {
    const titleIds = missionTitleIds(items, fallbackTitle);
    const members = items.map(m => {
      const bindings = m.role_bindings;
      const roles = bindings.map(b =>
        [roleLabel(t, b.role), cliByBinding?.get(b.primary_binding_id)].filter(Boolean).join(" · "));
      const assignments = roles.length ? t("missions.fleet.roleAssignments", { roles: roles.join(" / ") })
        : t("missions.team.unassigned");
      return { m, bindings, assignments, name: m.title || fallbackTitle, titleId: titleIds.get(m.id) };
    });
    const roster = zones?.get(key)?.items ?? items;
    const acceptsInput = roster.some(m => messageTargetAcceptsInput(m, null));
    return { key, label, members, items, roster, acceptsInput };
  }), [groups, fallbackTitle, cliByBinding, t, zones]);
  // 방향키 이동과 회전은 방의 설명이나 진행률을 바꾸지 않는다.
  const displayGroups = useMemo(() => teams.map(({ key, label, members, items, roster, acceptsInput }) => ({
    key, label, items, roster, acceptsInput,
    rooms: members.map(({ m, bindings, assignments, name, titleId }) => {
      const pinned = pins?.has(m.id) && t("missions.fleet.pinned");
      const { attention, state, phase, row, liveRow, awaitingOnly, savingOnly, check, note, nextStep, auto, fraction, cli, activity, path, repoLabel } = status(m);
      const progress = phase && attention ? `${state} · ${phase}` : phase ?? state;
      const needsInput = m.state === "running" && (liveRow?.awaiting_input ?? 0) > 0;
      const review: AttentionRoom | undefined = disconnected ? undefined
        : attention ? { mission: m, reason: attention }
        : needsInput ? { mission: m, reason: "waiting", waitingCount: liveRow?.awaiting_input } : undefined;
      // title은 설명으로도 읽힌다. 전체 ID는 제목이 겹칠 때만 둔다(작업별 칸·상세와 같다).
      const title = [pinned, path, progress, cli, activity?.label, nextStep?.label, fraction, note, assignments, titleId && m.id].filter(Boolean).join("\n");
      const description = titleId ? `${path} · ${m.id}` : undefined;
      const content = <>
        <span className="fleet-room-summary">
          {pinned && <span className="mission-list-result-count">{pinned}</span>}
          <strong dir="auto" title={name}>{pinned && <span aria-hidden="true">★ </span>}{name}</strong>
          {titleId && <small dir="ltr">{titleId}</small>}
          <span className="fleet-room-status"><b>{progress}</b> {cli || <bdi>{repoLabel}</bdi>}</span>
          {cli && groupNames.has(m.id) && <small dir="auto">{repoLabel}</small>}
          {activity?.content}
          {nextStep?.content}
          {note && <span className="fleet-note" data-auto={auto || undefined}>{note}</span>}
          {fraction && <span className="mission-list-result-count">{fraction}</span>}
          <FleetMeter row={row} />
        </span>
        <small className="fleet-room-roles">{assignments}</small>
      </>;
      const running = isRunningMissionState(m.state) && liveRow?.running ? liveRow.running_binding_ids : undefined;
      return { m, bindings, name, title, description, content, check, running, review,
        active: !disconnected && isRunningMissionState(m.state) && !awaitingOnly && !savingOnly,
        tone: disconnected ? "offline" : review ? "attention" : m.state };
    }),
  })), [teams, pins, t, status, groupNames, disconnected]);
  const current = indexOf(cursor) !== undefined ? cursor : selected ?? visible[0]?.id;
  // The tabs and floor share one summary pass. Live progress only adds visible waits below.
  const summaryByZone = useMemo(() => {
    const index = new Map<string, AttentionRoom[]>();
    if (zones) for (const [key, row] of zones) index.set(key, roomsNeedingAttention(row.items));
    return index;
  }, [zones]);
  const summaryAttention = useMemo(() => {
    if (!zones) return roomsNeedingAttention(missions);
    if (zone) return summaryByZone.get(zone) ?? roomsNeedingAttention(missions);
    return [...summaryByZone.values()].flat();
  }, [missions, zone, zones, summaryByZone]);
  const { attentionRooms, waitingByZone, waiting } = useMemo(() => {
    const waitingByZone = new Map<string, AttentionRoom[]>();
    const waiting: AttentionRoom[] = [];
    if (disconnected) return { attentionRooms: [], waitingByZone, waiting };
    for (const group of displayGroups) {
      const before = waiting.length;
      for (const room of group.rooms) {
        if (room.review?.reason === "waiting") waiting.push(room.review);
      }
      if (waiting.length > before) waitingByZone.set(group.key, waiting.slice(before));
    }
    return { attentionRooms: waiting.length ? summaryAttention.concat(waiting) : summaryAttention, waitingByZone, waiting };
  }, [summaryAttention, displayGroups, disconnected]);
  const saved = useRoomViewAttention(viewScope?.store.views, viewScope?.candidates, waiting, disconnected, attentionMarks,
    viewScope?.store.pinned);
  const showReview = !disconnected && !placement.active && (unreviewedOnly || !!attentionMarks?.size);
  const reviewedOnFloor = useMemo(() => {
    const ids = new Set<string>();
    if (attentionMarks?.size) {
      for (const group of displayGroups) {
        for (const { review } of group.rooms) {
          if (review && isReviewed(review, attentionMarks)) ids.add(review.mission.id);
        }
      }
    }
    return ids;
  }, [displayGroups, attentionMarks]);
  const locate = useCallback((id: string, focusReview?: boolean) => {
    const index = indexOf(id);
    if (index !== undefined) focusRoom(buttonAt(index), focusReview);
    else {
      focusMore.current = { id, focusReview };
      setCursor(id);
    }
  }, [indexOf, buttonAt]);
  const locateFromReport = useCallback((id: string) => {
    setBrief(undefined);
    locate(id);
  }, [locate]);
  const previousZone = useRef(zone);
  useLayoutEffect(() => {
    if (previousZone.current === zone) return;
    previousZone.current = zone;
    const grid = root.current;
    if (grid && !selected && !grid.contains(document.activeElement)) grid.scrollTop = 0;
  }, [zone, selected]);
  const previousZoom = useRef(zoom);
  useLayoutEffect(() => {
    if (zoom === previousZoom.current) return;
    previousZoom.current = zoom;
    if (returning) return;
    // A jump may restore a saved zoom while a different room is still open in the inspector.
    const target = root.current?.contains(document.activeElement) ? current : selected ?? current;
    const button = buttonAt(indexOf(target) ?? 0);
    if (button) revealMapSelection(button);
  }, [zoom, selected, current, buttonAt, indexOf, returning]);
  useImperativeHandle(readDraft, () => ({
    side, limit, cursor, zoom: zoom === 100 ? undefined : zoom, zone, roomViewId, attentionReturn, attentionMarks,
    unreviewedOnly: unreviewedOnly || undefined,
    draft() {
      const top = root.current?.scrollTop ?? 0;
      return {
        side, limit, cursor, zoom, zone, roomViewId, attentionReturn, attentionMarks, unreviewedOnly,
        viewEditor: viewEditor.current?.draft(), viewSearch: viewEditor.current?.search ?? pausedFinder, pinHistory: pinHistory.current,
        directory: directory.current ?? undefined, placement: placement.draft(),
        scroll: top > 0 ? { top, groups: groups.map(([key, { items }]) => ({ key, ids: items.map(m => m.id) })) } : undefined,
      };
    },
  }), [side, limit, cursor, groups, zoom, zone, roomViewId, attentionReturn, attentionMarks, unreviewedOnly,
    placement.draft, pinHistory.current, pausedFinder]);
  const restoreScroll = useRef(draft?.scroll);
  useLayoutEffect(() => {
    // 복귀 시 한 번만 적용한다. 상세 선택이나 방 재배치 뒤에는 이전 위치로 이동하지 않는다.
    const scroll = restoreScroll.current;
    restoreScroll.current = undefined;
    if (!scroll || selected || !root.current || scroll.groups.length !== groups.length) return;
    const unchanged = groups.every(([key, { items }], index) => {
      const saved = scroll.groups[index];
      return key === saved.key && items.length === saved.ids.length && items.every((m, i) => m.id === saved.ids[i]);
    });
    if (unchanged) root.current.scrollTop = scroll.top;
  }, [groups, selected]);
  const previousOrder = useRef(indexOf);
  useLayoutEffect(() => {
    const before = previousOrder.current;
    previousOrder.current = indexOf;
    const button = focused.current;
    if (!button || button.isConnected) return;
    focused.current = null;
    const grid = root.current;
    if (!grid || document.activeElement !== document.body) return;
    // Regrouping can remount the same room. If it disappeared, keep its place in display order.
    const id = roomMissionId(button);
    const moved = indexOf(id ?? moreOrigin.current);
    const room = buttonAt(moved ?? Math.min(before(id) ?? last, last));
    // Keep the same action after regrouping. A resolved request loses its mark button.
    const action = button.dataset.previewRoom !== undefined ? "[data-preview-room]"
      : button.dataset.placeBefore !== undefined ? "[data-place-before]"
      : button.dataset.officeId !== undefined ? "[data-office-id]"
      : button.dataset.roomReviewId !== undefined ? "[data-room-review-id]" : undefined;
    const target = moved !== undefined && action ? room?.parentElement?.querySelector<HTMLButtonElement>(action) : null;
    (target ?? room
      ?? grid.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search"))?.focus();
  }, [indexOf, buttonAt, last, next, displayGroups, placement.active, brief, editingView, activeVisit]);
  // Keep the current placement selection intact. Cross-view jumps become available after arranging.
  const savedQueue = placement.active ? undefined : saved;
  const hasAttention = attentionRooms.length > 0 || !!savedQueue?.items.length;
  const views = viewScope?.store.views;
  const candidates = viewScope?.candidates;
  const originalView = attentionReturn?.roomViewId;
  const originalGroup = attentionReturn?.groupId;
  const originalZone = attentionReturn?.zone;
  const listSource = attentionReturn?.list.source;
  const origin = useMemo(() => {
    if (!listSource) return;
    const view = views?.find(v => v.id === originalView);
    if ((originalView && !view) || (listSource === "saved" && !views?.length)) return;
    // A group can be renamed or a different group can take its old name.
    const group = originalGroup && store.groups.find(g => g.id === originalGroup);
    if (originalGroup && !group) return;
    const key = group ? "group:" + group.name : originalZone;
    if (key && candidates) {
      const members = view && new Set(view.rooms);
      if (!candidates.some(m => (!members || members.has(m.id)) && roomZoneKey(m, groupNames) === key)) return;
    }
    return { view, key };
  }, [originalView, originalGroup, originalZone, listSource, views, store.groups, candidates, groupNames]);
  // A floor list only applies inside its original scope. Saved lists can span views and zones.
  const trail = origin && attentionReturn && !attentionReturn.returnOnly && (attentionReturn.list.source === "saved" ||
    (attentionReturn.roomViewId === roomViewId && origin.key === zone)) ? attentionReturn.list : undefined;
  const markRoom = useCallback((id: string, version?: string) => {
    setAttentionMarks(previous => {
      const next = new Map(previous);
      if (version === undefined) next.delete(id);
      else next.set(id, version);
      return next.size ? next : undefined;
    });
  }, []);
  function listLocation(list: AttentionPosition): AttentionReturn {
    return {
      list, side, zoom, limit, cursor, zone, roomViewId, directory: directory.current ?? undefined,
      groupId: zone?.startsWith("group:") ? byName.get(zone.slice(6))?.id : undefined,
      anchor: roomAnchor(root.current),
    };
  }
  function rememberList(list: AttentionPosition, continuing: boolean) {
    setAttentionReturn(continuing && attentionReturn ? { ...attentionReturn, list } : listLocation(list));
  }
  function returnToList() {
    if (!attentionReturn || !origin || disconnected) return;
    if (viewScope) viewScope.choose(origin.view, origin.key);
    else chooseZone?.(origin.key);
    focusMore.current = null;
    setLimit(attentionReturn.limit);
    setCursor(attentionReturn.cursor);
    setSide(attentionReturn.side);
    setZoom(attentionReturn.zoom ?? 100);
    setVisit(value => value + 1);
    setReturning(attentionReturn);
    setAttentionReturn(undefined);
  }
  function dismissReturn(button: HTMLButtonElement) {
    const container = button.closest(".fleet-camera");
    const next = container?.querySelector<HTMLButtonElement>(".fleet-attention-toggle, [data-room-rotate]")
      ?? button.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search");
    setAttentionReturn(undefined);
    next?.focus();
  }
  function onEditorChange(action: "open" | "cancel" | "saved", resume?: ViewOrigin) {
    // A deleted view or zone must not turn a scoped list into an all-rooms list.
    if (resume && !disconnected && resume.roomViewId === roomViewId && resume.zone === zone) {
      if (action === "cancel") setResumeList(resume.list);
      // Saving opens the destination view without starting a walk through the source list.
      if (action === "saved") setAttentionReturn({ ...listLocation(resume.list), returnOnly: true });
    }
    if (action === "open") placement.pausePanel();
    setEditingView(action === "open");
  }
  useLayoutEffect(() => {
    if (!resumeList) return;
    setResumeList(undefined);
    const target = document.activeElement;
    if (target instanceof HTMLElement && target.closest(".fleet-attention-list")) revealMapSelection(target);
  }, [resumeList]);
  useLayoutEffect(() => {
    const placementOrigin = returningToPlacement.current;
    if (!returning && !placementOrigin) return;
    returningToPlacement.current = null;
    if (returning) setReturning(undefined);
    const grid = root.current;
    if (!grid) return;
    const anchor = (placementOrigin ?? returning)?.anchor;
    const button = anchor && buttonAt(indexOf(anchor.id) ?? -1);
    if (anchor && button) {
      grid.scrollTop += button.getBoundingClientRect().top - grid.getBoundingClientRect().top - anchor.offset;
    } else grid.scrollTop = 0;
    if (placementOrigin) {
      placementOrigin.opener.focus({ preventScroll: true });
      placementOrigin.opener.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      return;
    }
    const target = document.activeElement;
    if (target instanceof HTMLElement && target.closest(".fleet-attention-list")) revealMapSelection(target);
  }, [returning, roomVisit, indexOf, buttonAt]);
  useLayoutEffect(() => {
    if (!activeVisit) return;
    // Keep the list navigation controls in view along with the focused room.
    const card = document.activeElement?.closest<HTMLElement>(".fleet-room-card");
    if (card && root.current?.contains(card)) revealMapSelection(card);
  }, [activeVisit]);
  const camera = <div className="fleet-camera">
    {!brief && !editingView && !placement.active && attentionReturn && <div className="fleet-attention-return">
      <button type="button" disabled={!origin || disconnected} onClick={returnToList}>
        ↩ {t("missions.space.backToAttention")}
        {origin?.view && <> · <bdi>{origin.view.name}</bdi></>}
      </button>
      <button type="button" aria-label={t("missions.space.dismissReturn")}
        onClick={event => dismissReturn(event.currentTarget)}>×</button>
      {!origin && <span role="status">{t("missions.space.returnUnavailable")}</span>}
    </div>}
    {!brief && !editingView && !disconnected && <RoomAttention key={JSON.stringify([roomViewId, zone, placement.active, visit])}
      trail={placement.active ? undefined : trail} step={placement.active ? null : stepAttention}
      marks={attentionMarks} markRoom={markRoom} unreviewedOnly={unreviewedOnly} setUnreviewedOnly={setUnreviewedOnly}
      initial={returning?.list ?? resumeList} remember={placement.active ? undefined : rememberList}
      createView={!placement.active && viewScope?.store.views ? (ids, list) =>
        viewEditor.current?.fromAttention(ids, { list, roomViewId, zone }) : undefined}
      items={attentionRooms} groups={groupNames}
      cursor={cursor} locate={locate} saved={savedQueue} currentView={roomViewId}
      jump={jumpToViewRoom} />}
    {(visible.length > 0 || placement.active || hasAttention) && <>
      {!editingView && selected && <button type="button" onClick={() => locate(selected)}>{t("missions.space.locate")}</button>}
      <button type="button" aria-label={t("missions.office.out")} disabled={zoom <= 60} onClick={() => setZoom(zoom - 20)}>−</button>
      <button type="button" aria-label={t("missions.office.resetAt", { zoom })} onClick={() => setZoom(100)}>{zoom}%</button>
      <button type="button" aria-label={t("missions.office.in")} disabled={zoom >= 160} onClick={() => setZoom(zoom + 20)}>+</button>
      <button type="button" data-room-rotate onClick={() => setSide(value => -value)}>↻ {t("missions.fleet.rotate")}</button>
      {!editingView && placement.toggle}
    </>}
  </div>;
  // Freeze the roster when the panel opens. Check membership against the latest filtered
  // zone before each send, independently of the rooms currently rendered on the floor.
  const latestRoster = brief && (zones ? zones.get(brief.zoneKey)?.items : visible);
  const recipients = useMemo(() => latestRoster && new Map(latestRoster.map(m => [m.id, m])), [latestRoster]);
  const instructions = brief && <RoomInstructions label={brief.label} rooms={brief.rooms} roster={brief.roster} disabled={!!disabled}
    log={log} drafts={instructionDrafts} draftKey={brief.key}
    missions={missions} locate={locateFromReport}
    scopeCurrent={() => (!zone || zone === brief.zoneKey) && store.snapshot === brief.snapshot && store.unchanged() &&
      (!brief.view || (roomViewId === brief.view.id && !!viewScope && viewScope.store.membershipCurrent(brief.view)))}
    current={m => {
      const latest = recipients?.get(m.id);
      return !!latest && latest.title === m.title && latest.repository_id === m.repository_id &&
        latest.repository_path === m.repository_path && messageTargetAcceptsInput(latest, null) &&
        (latest.semantic_revision ?? latest.revision) === (m.semantic_revision ?? m.revision) &&
        !!targetsCurrent?.([latest]);
    }}
    close={closeBrief} />;
  const spaces = <div className="fleet-spaces" ref={root} data-arranging={placement.active || undefined}
    data-compact={zoom < 100 || undefined}
    style={{ "--room-scale": zoom / 100 } as React.CSSProperties}
    onFocusCapture={event => {
      const button: EventTarget = event.target;
      if (!(button instanceof HTMLButtonElement)) {
        focused.current = null;
        return;
      }
      const id = roomMissionId(button);
      if (id !== undefined) {
        focused.current = button;
        setCursor(id);
      } else if (button === more.current) {
        focused.current = more.current;
        // 더 보기에 머무는 동안 그룹이 바뀌어 방이 다시 생성될 수 있다.
        const from = event.relatedTarget;
        moreOrigin.current = from instanceof HTMLButtonElement && event.currentTarget.contains(from)
          ? roomMissionId(from) : undefined;
      } else focused.current = null;
  }} onBlurCapture={event => {
    const to = event.relatedTarget;
    if (to) focused.current = null;
    if (!roomVisit || !(to instanceof Node) || event.target.closest(".fleet-room-card")?.contains(to)) return;
    // A list step commits the next visit before moving focus off the old card.
    if (to instanceof HTMLButtonElement && roomMissionId(to) === roomVisit.id) return;
    setRoomVisit(current => current === roomVisit ? undefined : current);
  }} onKeyDown={event => {
    placement.historyKey(event);
    if (event.defaultPrevented) return;
    const room = event.target;
    const picker = room instanceof HTMLSelectElement ? room : undefined;
    const roomId = room instanceof HTMLButtonElement ? roomMissionId(room) : picker?.dataset.visitRoom;
    if (room !== more.current && roomId === undefined) return;
    // Escape dismisses an open native menu before it returns to the list.
    if (picker && globalThis.CSS?.supports?.("selector(:open)") && picker.matches(":open")) return;
    if (activeVisit && roomId === activeVisit.id && !event.ctrlKey && !event.altKey && !event.metaKey &&
        !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
      if (event.key === "Escape" && !event.shiftKey) {
        event.preventDefault();
        if (!event.repeat) returnToPlacement();
        return;
      }
      if ((event.key === "PageUp" || event.key === "PageDown") &&
          (event.shiftKey ? activeVisit.zones.size > 1 : !picker && activeVisit.total > 1)) {
        event.preventDefault();
        if (event.repeat) return;
        const direction = event.key === "PageUp" ? -1 : 1;
        if (event.shiftKey) {
          const keys = [...activeVisit.zones.keys()];
          const target = keys[keys.indexOf(activeVisit.key) + direction];
          if (target !== undefined) jumpVisitZone(target);
        } else stepVisit(direction);
        return;
      }
    }
    if (!(room instanceof HTMLButtonElement)) return;
    if (failed && room.dataset.spaceId) navigateProgress(event, room.dataset.spaceId);
    if (roomId) navigateAttention(event, stepAttention.current);
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter" && event.repeat) event.preventDefault();
    if (room === more.current && event.key !== "ArrowUp") return;
    if (!["Home", "End", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    if (room === more.current) {
      buttonAt(indexOf(moreOrigin.current) ?? last)?.focus();
      return;
    }
    const index = indexOf(roomId);
    if (index === undefined) return;
    if (event.key === "Home") return buttonAt(0)?.focus();
    if (event.key === "End") return buttonAt(last)?.focus();
    if (event.key === "ArrowLeft") return buttonAt(index - 1)?.focus();
    if (event.key === "ArrowRight") return buttonAt(index + 1)?.focus();
    // 그룹마다 마지막 줄의 방 수가 다르다. 위아래로 이동할 때는 가능한 한 같은 열을 유지한다.
    const grid = positions[index].grid.current!;
    const columns = roomColumns(grid);
    const { start } = positions[index];
    const end = start + grid.childElementCount;
    const column = (index - start) % columns;
    const row = index - column;
    if (event.key === "ArrowDown") {
      if (row + columns < end) buttonAt(Math.min(index + columns, end - 1))?.focus();
      else if (end <= last) {
        const nextGrid = positions[end].grid.current!;
        buttonAt(end + Math.min(column, roomColumns(nextGrid) - 1, nextGrid.childElementCount - 1))?.focus();
      } else more.current?.focus();
    } else if (row > start) buttonAt(index - columns)?.focus();
    else if (start > 0) {
      const previousGrid = positions[start - 1].grid.current!;
      const lastRow = (previousGrid.childElementCount - 1) % roomColumns(previousGrid) + 1;
      buttonAt(start - lastRow + Math.min(column, lastRow - 1))?.focus();
    } else event.currentTarget.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search")?.focus();
  }}>
    <RoomSymbols prefix={prefix} />
    <ProgressNotice failed={failed} retrying={retrying} recovered={recovered} retry={retry} cursor={cursor} />
    {displayGroups.map(({ key, label, rooms, items, roster, acceptsInput }, groupIndex) => {
      const group = key.startsWith("group:") ? byName.get(label) : undefined;
      const canExtend = placement.active && !editingView && items.length > 1;
      const shortcuts = [failed && progressKeys, canExtend && rangeKeys].filter(Boolean).join(" ") || undefined;
      let attention = 0, runningCount = 0, remaining = 0;
      for (const room of rooms) {
        if (room.active) runningCount++;
        if (room.review) {
          attention++;
          if (!reviewedOnFloor.has(room.m.id)) remaining++;
        }
      }
      const path = rooms[0].m.repository_path;
      return <section className="fleet-zone" key={key} {...(!editingView && placement.active && group ? placement.drop(group) : {})}>
        <div className="fleet-zone-sign">
          <h4 dir="auto">{label}</h4>
          <span data-attention={!!attention || undefined}>{disconnected ? t("missions.office.offline")
            : t("missions.space.counts", { total: rooms.length, running: runningCount, attention })}
            {showReview && attention > 0 && " · " + t(rooms.length < roster.length || (!zones && next)
              ? "missions.space.shownUnreviewed" : "missions.space.unreviewedCount", { count: remaining })}</span>
          {!editingView && (placement.active ? <>
            {items.length > 1 && placement.selectShown(items)}
            {group && placement.placeButton(group)}
          </> : <>
            {onCreate && <button type="button" aria-label={t("missions.groups.addNamed", { name: label })}
              onClick={() => {
                const samePath = group && viewScope?.active
                  ? viewScope.candidates.every(m => groupNames.get(m.id) !== label || m.repository_path === path)
                  : roster.every(m => m.repository_path === path);
                onCreate(group?.id, samePath ? path : undefined);
              }}>
              + {t("missions.newMission")}
            </button>}
            {targetsCurrent && store.available && acceptsInput &&
              <button type="button" aria-disabled={!!brief || sending || !!disabled} onClick={event => {
                if (brief || log.busy() || disabled) return;
                const draftKey = group ? "group:" + group.id : key;
                const view = viewScope?.active;
                placement.pausePanel();
                setPausedFinder(viewEditor.current?.search);
                setBrief({ key: view ? JSON.stringify([view.id, draftKey]) : draftKey, zoneKey: key,
                  label: view ? view.name + " · " + label : label, rooms: items, roster, snapshot: store.snapshot,
                  view, opener: event.currentTarget });
              }}>{t("missions.space.instruct")}</button>}
            {/* 보고 있는 그룹의 이름 변경·구성원 변경·삭제를 여기서 바로 연다. */}
            {group && editGroup && <button type="button" data-zone-edit={group.id}
              aria-label={t("missions.groups.editNamed", { name: label })} onClick={() => editGroup(group)}>
              {t("missions.groups.edit")}
            </button>}
          </>)}
        </div>
        <div className="fleet-rooms" ref={grids[groupIndex]}>
          {rooms.map(({ m, bindings, name, title, description, content, check, tone, running, review }, index) => {
            const action = !editingView && !brief && !placement.active ? review : undefined;
            const marked = reviewedOnFloor.has(m.id);
            const reviewState = action && t(marked ? "missions.space.reviewed" : "missions.space.unreviewed");
            const anchor = canExtend && range.anchor === m.id;
            const position = placement.active && group && placement.position(m.id);
            const visiting = activeVisit?.id === m.id ? activeVisit : undefined;
            const source = visiting?.source;
            const steps = visiting && visitSteps;
            const zoneOnly = visiting?.zoneOnly;
            const listPosition = steps && visiting && t("missions.space.visitPosition", { position: visiting.index + 1, total: visiting.total });
            const zonePosition = steps && zoneOnly && t("missions.space.visitZonePosition", { position: steps.index + 1, total: steps.total });
            const previousLabel = steps && t(zoneOnly ? "missions.space.visitZonePrevious" : "missions.space.visitPrevious");
            const nextLabel = steps && t(zoneOnly ? "missions.space.visitZoneNext" : "missions.space.visitNext");
            return <div className="fleet-room-card" key={m.id} {...(!editingView && placement.roomProps(m, group))}>
              <button type="button" data-space-id={m.id} data-tone={tone} disabled={editingView}
                data-progress-unavailable={check === "unavailable" || undefined}
                data-range-start={anchor ? range.adding ? "add" : "remove" : undefined}
                aria-keyshortcuts={source ? [shortcuts, "Escape", steps && "PageUp PageDown",
                  visitZones && "Shift+PageUp Shift+PageDown"].filter(Boolean).join(" ") : shortcuts}
                ref={selectionRef(m.id, index, groupIndex)}
                tabIndex={current === m.id ? 0 : -1}
                onClick={event => placement.active ? range.select(key, items, index, canExtend && event.shiftKey) : onOpen(m)}
                onKeyDown={canExtend ? event => {
                  if (!event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented ||
                      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                  const to = rangeTarget(event.key, index, items.length, () => roomColumns(grids[groupIndex].current!));
                  if (to === undefined) return;
                  event.preventDefault();
                  if (to === index && (event.repeat || event.key.startsWith("Arrow"))) return;
                  range.select(key, items, index, true, to);
                  const nextIndex = indexOf(items[to].id);
                  if (nextIndex !== undefined) buttonAt(nextIndex)?.focus();
                } : undefined}
                aria-pressed={placement.active ? !!placement.picked?.has(m.id) : undefined}
                aria-expanded={placement.active ? undefined : selected === m.id}
                aria-controls={!placement.active && selected === m.id ? detailId : undefined}
                aria-description={reviewState || listPosition
                  ? [description, reviewState, zonePosition, listPosition].filter(Boolean).join(" · ") : description} title={title}>
                <Room bindings={bindings} prefix={prefix} side={side} running={running} />
                {content}
                <span className="fleet-room-detail">
                  {position && <span className="fleet-room-position" data-floor-position={position}>
                    {t("missions.space.floorPosition", { position, total: roster.length })}
                  </span>}
                  {anchor && <span className="fleet-range-start">{t(range.adding ? "missions.space.rangeAdd" : "missions.space.rangeRemove")}</span>}
                  {t(placement.active ? placement.picked?.has(m.id) ? "missions.space.unpick" : "missions.space.pick"
                    : selected === m.id ? "missions.fleet.hideDetail" : "missions.fleet.inspect")}
                </span>
              </button>
              {source && <button type="button" data-return-room={m.id} aria-keyshortcuts="Escape"
                onClick={returnToPlacement}>
                <span aria-hidden="true">↩</span>
                {t(source === "selection" ? "missions.space.backToOrder"
                  : source === "selectionHistory" ? "missions.space.backToChoiceHistory"
                  : source === "preview" ? "missions.space.backToPreview" : "missions.space.backToHistory")}
                <kbd aria-hidden="true">Esc</kbd>
              </button>}
              {steps && visiting && <div className="fleet-visit-steps">
                <button type="button" data-visit-room={m.id} data-visit-step="-1" disabled={steps.previous === undefined}
                  aria-label={previousLabel} aria-keyshortcuts="PageUp"
                  title={previousLabel + " · Page Up"} onClick={() => stepVisit(-1)}>←</button>
                <span aria-hidden="true" title={listPosition}>{zonePosition || (steps.index + 1) + " / " + steps.total}</span>
                <button type="button" data-visit-room={m.id} data-visit-step="1" disabled={steps.next === undefined}
                  aria-label={nextLabel} aria-keyshortcuts="PageDown"
                  title={nextLabel + " · Page Down"} onClick={() => stepVisit(1)}>→</button>
                {visitZones && <div className="fleet-visit-tools">
                  <select className="fleet-visit-zone" value={visiting.key} data-visit-room={m.id}
                    aria-label={t("missions.space.visitZone")} title={t("missions.space.visitZoneHint")}
                    aria-keyshortcuts="Escape Shift+PageUp Shift+PageDown"
                    onChange={event => jumpVisitZone(event.target.value)}>
                    {visitOptions}
                  </select>
                  {visiting.total > visitZones.size && <button type="button" data-visit-room={m.id}
                    className="fleet-visit-zone-only" aria-pressed={visiting.zoneOnly}
                    aria-description={zonePosition || listPosition} title={t("missions.space.visitZoneOnlyHint")}
                    onClick={() => setRoomVisit({ ...visiting, zoneOnly: !visiting.zoneOnly })}>
                    {t("missions.space.visitZoneOnly")}
                  </button>}
                </div>}
              </div>}
              {!editingView && placement.active && group && placement.picked && !placement.picked.has(m.id) &&
                placement.placeButton(group, m.id, name)}
              {!editingView && !placement.active && onOffice && <button type="button" data-office-id={m.id}
                tabIndex={current === m.id ? 0 : -1}
                aria-label={`${t("missions.fleet.enterOffice")} · ${name}`} aria-description={description ?? m.repository_path}
                onClick={() => onOffice(m)}>
                {t("missions.fleet.enterOffice")} <span aria-hidden="true">→</span>
              </button>}
              {action && <RoomReview item={action} marked={marked} tabIndex={current === m.id ? 0 : -1} markRoom={markRoom} />}
            </div>;
          })}
        </div>
      </section>;
    })}
    {!editingView && next && <button type="button" ref={more} onClick={() => {
      focusMore.current = { id: next.id };
      setLimit(missions.indexOf(next, limit) + 24);
    }}>
      {t("missions.fleet.showMore", { count: missions.length - visible.length })}
    </button>}
  </div>;
  function jumpToViewRoom(view: RoomView, id: string, focusReview?: boolean) {
    if (view.id !== roomViewId) return chooseView(view, { id, focusReview });
    if (zone && !missions.some(m => m.id === id)) chooseZone?.();
    locate(id, focusReview);
  }
  function chooseView(view?: RoomView, target?: RoomFocus) {
    viewScope?.choose(view);
    if (view) { setZoom(view.zoom); setSide(view.side); }
    setLimit(24);
    focusMore.current = target ?? null;
    setCursor(target?.id);
    if (root.current) root.current.scrollTop = 0;
  }
  return <>
    <div className="fleet-space-tools">
      {viewScope && !brief && <RoomViews initial={editingView ? draft?.viewEditor : undefined} read={viewEditor}
        initialSearch={pausedFinder ?? draft?.viewSearch} pinHistory={pinHistory} jump={jumpToViewRoom} disconnected={disconnected}
        scope={{ ...viewScope, choose: view => chooseView(view) }} saved={saved} showReview={showReview} zoom={zoom} side={side}
        open={editingView} onEditorChange={onEditorChange} arranging={placement.active}
        picked={placement.picked} zoneRooms={zone ? missions : undefined} groupNames={groupNames} />}
      {zones && chooseZone && <RoomZones key={JSON.stringify([roomViewId, visit])} zones={zones} zone={zone} choose={chooseZone} disconnected={disconnected}
        summaryByZone={summaryByZone} waitingByZone={waitingByZone} marks={attentionMarks} showReview={showReview}
        pickedByZone={placement.counts} hidden={!!brief || editingView}
        initial={returning?.directory ?? (roomViewId === draft?.roomViewId ? draft?.directory : undefined)} read={directory} />}
      {camera}
    </div>
    {!editingView && placement.tools}{!editingView && placement.feedback}
    {brief ? instructions : !editingView && !placement.active && <RoomInstructionReport log={log} missions={missions} locate={locate} />}
    {spaces}
  </>;
}
