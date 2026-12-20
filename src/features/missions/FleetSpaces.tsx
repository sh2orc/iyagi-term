import { createRef, memo, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Ref } from "react";
import { OrthographicCamera, Vector3 } from "three";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { missionTitleIds, roleLabel } from "./labels";
import { FleetMeter, navigateProgress, progressKeys, ProgressNotice, useFleetStatus } from "./FleetProgress";
import { useFleetWindow } from "./useFleetProgress";
import { groupRooms } from "./MissionMap";
import { useMapSelection } from "./useMapSelection";

// Instanced desk symbols on a projected floor. Only the layout changes with the camera.
// A shared SVG definition keeps the room count independent of the WebGL context limit.
function projectRoom(count: number, side: number) {
  const camera = new OrthographicCamera(-8, 8, 4.6, -4.6, .1, 80);
  camera.position.set(side * 5, 12, 17);
  camera.lookAt(0, 1.6, 0);
  camera.updateMatrixWorld();
  const project = (x: number, z: number) => {
    const p = new Vector3(x, 0, z).project(camera);
    return { x: 160 * (1 + p.x), y: 92 * (1 - p.y) };
  };
  const corners = [project(-6, -4.8), project(6, -4.8), project(6, 4.8), project(-6, 4.8)];
  const seats = Array.from({ length: count }, (_, i) => {
    const x = count === 1 || (count === 3 && i === 0) ? 0 : (i + (count === 3 ? 1 : 0)) % 2 ? 3.1 : -3.1;
    const z = count < 3 ? 0 : i < count - 2 ? -2.55 : 2.55;
    return { ...project(x, z), i };
  });
  return {
    floor: corners.map(p => p.x + "," + p.y).join(" "),
    seats, drawOrder: [...seats].sort((a, b) => a.y - b.y),
  };
}

// 좌석 수(0~4)와 방향(좌·우)만 같으면 모든 방의 좌표와 그리기 순서가 같다.
const layouts = new Map<string, ReturnType<typeof projectRoom>>();
function roomLayout(count: number, side: number) {
  const key = `${count}:${side}`;
  let layout = layouts.get(key);
  if (!layout) {
    layout = projectRoom(count, side);
    layouts.set(key, layout);
  }
  return layout;
}

const RoomSymbols = memo(DeskSymbols);
const palette = ["#7dd3fc", "#a7f3d0", "#c4b5fd", "#ffc590", "#ffa5ca"];

const Room = memo(function Room({ bindings, prefix, side }: {
  bindings: Mission["role_bindings"]; prefix: string; side: number;
}) {
  // 회전할 때는 좌표와 그리기 순서만 바뀐다. 좌석별 색상과 그림은 그대로 사용한다.
  const desks = useMemo(() => [...bindings]
    .sort((a, b) => Number(b.role === "lead") - Number(a.role === "lead"))
    .slice(0, 4).map(binding => {
      let hash = 0;
      for (const char of binding.primary_binding_id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
      return {
        role: binding.role,
        style: { "--shell": palette[hash % palette.length] } as CSSProperties,
        figure: <DeskFigure prefix={prefix} role={binding.role} />,
      };
    }), [bindings, prefix]);
  const count = desks.length;
  const { floor, seats, drawOrder } = roomLayout(count, side);
  const size = count < 2 ? 174 : 122;
  return <svg className="fleet-room" viewBox="0 0 320 184" aria-hidden="true">
    <polygon points={floor} fill="#1b2941" transform="translate(0,6)" />
    <polygon points={floor} fill="#334764" stroke="currentColor" strokeWidth="2" />
    {desks[0]?.role === "lead" && seats.slice(1).map(p => <line key={p.i}
      x1={seats[0].x} y1={seats[0].y} x2={p.x} y2={p.y} stroke="currentColor" strokeWidth="2" strokeDasharray="4 3" />)}
    {drawOrder.map(({ x, y, i }) => {
      const desk = desks[i];
      return <g key={desk.role} transform={`translate(${x} ${y})`} style={desk.style}>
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
  return button.dataset.spaceId ?? button.dataset.officeId;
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

export type SpacesPosition = {
  side: number;
  limit: number;
  cursor?: string;
};

export type SpacesDraft = SpacesPosition & {
  scroll?: { top: number; groups: { key: string; ids: string[] }[] };
};

export type SpacesReader = SpacesPosition & { draft(): SpacesDraft };

export default function FleetSpaces({ missions, pins, groupNames, roomOrder, cliByBinding, selected, onOpen, onOffice, detailId, refreshKey = "", draft, readDraft }: {
  missions: Mission[];
  pins?: ReadonlySet<string>;
  groupNames: ReadonlyMap<string, string>;
  roomOrder?: ReadonlyMap<string, number>;
  cliByBinding: ReadonlyMap<string, string> | null;
  selected?: string;
  refreshKey?: string;
  draft?: SpacesDraft;
  readDraft?: Ref<SpacesReader>;
  onOpen: (mission: Mission) => void;
  onOffice?: (mission: Mission) => void;
  detailId?: string;
}) {
  const { t } = useI18n();
  const prefix = useId() + "-room-";
  const [side, setSide] = useState(draft?.side ?? 1);
  const [limit, setLimit] = useState(draft?.limit ?? 24);
  const [cursor, setCursor] = useState(selected ?? draft?.cursor);
  const root = useRef<HTMLDivElement>(null);
  const selectionRef = useMapSelection(selected, cursor);
  const focused = useRef<HTMLButtonElement | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const moreOrigin = useRef<string | undefined>(undefined);
  const focusMore = useRef<string | null>(null);
  const { visible, next } = useFleetWindow(missions, limit, cursor, undefined, selected);
  const { failed, retrying, recovered, retry, status } = useFleetStatus(t, visible, refreshKey, cliByBinding);
  const groups = useMemo(() => {
    const rows = groupRooms(visible, groupNames);
    // 범위 밖에서 초점과 상세 선택을 모두 유지하면 그룹의 첫 작업이 숨겨져 두 방의 순서가 뒤집힐 수 있다.
    if (roomOrder && visible.length > limit + 1) {
      rows.sort(([a], [b]) => (roomOrder.get(a) ?? roomOrder.size) - (roomOrder.get(b) ?? roomOrder.size));
    }
    return rows;
  }, [visible, groupNames, roomOrder, limit]);
  const { indexOf, grids, positions, buttonAt } = useMemo(() => indexRooms(groups), [groups]);
  const last = positions.length - 1;
  useLayoutEffect(() => {
    if (!focusMore.current) return;
    const index = indexOf(focusMore.current);
    focusMore.current = null;
    if (index !== undefined) buttonAt(index)?.focus();
  }, [indexOf, buttonAt]);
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
    return { key, label, members };
  }), [groups, fallbackTitle, cliByBinding, t]);
  // 방향키 이동과 회전은 방의 설명이나 진행률을 바꾸지 않는다.
  const displayGroups = useMemo(() => teams.map(({ key, label, members }) => ({
    key, label,
    rooms: members.map(({ m, bindings, assignments, name, titleId }) => {
      const pinned = pins?.has(m.id) && t("missions.fleet.pinned");
      const { attention, state, phase, row, check, note, auto, fraction, cli, activity, path, repoLabel } = status(m);
      const progress = phase && attention ? `${state} · ${phase}` : phase ?? state;
      const title = [pinned, path, progress, cli, activity?.label, fraction, note, assignments, m.id].filter(Boolean).join("\n");
      const description = titleId ? `${path} · ${m.id}` : undefined;
      const content = <>
        {pinned && <span className="mission-list-result-count">{pinned}</span>}
        <strong dir="auto">{pinned && <span aria-hidden="true">★ </span>}{name}</strong>
        {titleId && <small dir="ltr">{titleId}</small>}
        <span>{progress} · {cli || <bdi>{repoLabel}</bdi>}</span>
        {cli && groupNames.has(m.id) && <small dir="auto">{repoLabel}</small>}
        {activity?.content}
        {note && <span className="fleet-note" data-auto={auto || undefined}>{note}</span>}
        {fraction && <span className="mission-list-result-count">{fraction}</span>}
        <FleetMeter row={row} />
        <small>{assignments}</small>
      </>;
      return { m, bindings, name, title, description, content, check, tone: attention ? "attention" : m.state };
    }),
  })), [teams, pins, t, status, groupNames]);
  const current = indexOf(cursor) !== undefined ? cursor : selected ?? visible[0]?.id;
  useImperativeHandle(readDraft, () => ({
    side, limit, cursor,
    draft() {
      const top = root.current?.scrollTop ?? 0;
      return {
        side, limit, cursor,
        scroll: top > 0 ? { top, groups: groups.map(([key, { items }]) => ({ key, ids: items.map(m => m.id) })) } : undefined,
      };
    },
  }), [side, limit, cursor, groups]);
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
    (buttonAt(moved ?? Math.min(before(id) ?? last, last))
      ?? grid.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search"))?.focus();
  }, [indexOf, buttonAt, last, next]);
  return <div className="fleet-spaces" ref={root} onFocusCapture={event => {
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
    if (event.relatedTarget) focused.current = null;
  }} onKeyDown={event => {
    const room = event.target;
    if (!(room instanceof HTMLButtonElement)) return;
    const roomId = roomMissionId(room);
    if (room !== more.current && roomId === undefined) return;
    if (failed && room.dataset.spaceId) navigateProgress(event, room.dataset.spaceId);
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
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
    <button type="button" onClick={() => setSide(value => -value)}>↻ {t("missions.fleet.rotate")}</button>
    <ProgressNotice failed={failed} retrying={retrying} recovered={recovered} retry={retry} cursor={cursor} />
    {displayGroups.map(({ key, label, rooms }, groupIndex) => <section key={key}>
      <h4 dir="auto">{label}</h4>
      <div className="fleet-rooms" ref={grids[groupIndex]}>
        {rooms.map(({ m, bindings, name, title, description, content, check, tone }, index) =>
          <div className="fleet-room-card" key={m.id}>
            <button type="button" data-space-id={m.id} data-tone={tone}
              data-progress-unavailable={check === "unavailable" || undefined}
              aria-keyshortcuts={failed ? progressKeys : undefined}
              ref={selectionRef(m.id, index, groupIndex)}
              tabIndex={current === m.id ? 0 : -1}
              onClick={() => onOpen(m)} aria-expanded={selected === m.id}
              aria-controls={selected === m.id ? detailId : undefined}
              aria-description={description} title={title}>
              <Room bindings={bindings} prefix={prefix} side={side} />
              {content}
              <span className="fleet-room-detail">{t(selected === m.id ? "missions.fleet.hideDetail" : "missions.fleet.inspect")}</span>
            </button>
            {onOffice && <button type="button" data-office-id={m.id}
              tabIndex={current === m.id ? 0 : -1}
              aria-label={`${t("missions.fleet.enterOffice")} · ${name}`} aria-description={description ?? m.repository_path}
              onClick={() => onOffice(m)}>
              {t("missions.fleet.enterOffice")} <span aria-hidden="true">→</span>
            </button>}
          </div>)}
      </div>
    </section>)}
    {next && <button type="button" ref={more} onClick={() => {
      focusMore.current = next.id;
      setLimit(missions.indexOf(next, limit) + 24);
    }}>
      {t("missions.fleet.showMore", { count: missions.length - visible.length })}
    </button>}
  </div>;
}
