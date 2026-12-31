import { useMemo, useRef } from "react";
import { registerCatalog } from "../../i18n/core";

// 통합 관제의 갱신 버튼만 쓰는 문구라 이 모듈과 함께 등록한다.
registerCatalog("fleetOrder", {
  keys: ["missions.fleet.keptOrder"],
  ko: ["실시간 순서가 바뀌었습니다. 보는 동안은 자리를 지키고, 갱신하면 다시 정렬합니다."],
  en: ["The live order has changed. Tasks keep their place while you watch; Refresh sorts them again."],
});

type Row = { mission: { id: string }; group: string };
export type KeptPlaces = { sort: string; place: Map<string, number>; front: number };

// 탭을 떠났다 돌아와도 같은 자리를 쓴다. 연결 객체가 사라지면 함께 버려진다.
const kept = new WeakMap<object, KeptPlaces>();

/**
 * 처음 보는 작업만 실시간 순서(상태 묶음 → 정렬)대로 맨 앞에 세우고, 자리를 읽는 함수를 돌려준다.
 * 이미 자리가 있는 작업은 갱신 시각이나 상태가 바뀌어도 옮기지 않는다.
 */
export function keepPlaces(places: KeptPlaces, rows: readonly Row[], blocks: readonly string[]) {
  // shortcut: 새 작업은 어떤 정렬에서도 맨 앞에 선다. 최근 갱신순이 기본이 아니게 되면 정렬 위치에 끼운다.
  for (let block = blocks.length - 1; block >= 0; block--) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const { mission: { id }, group } = rows[i];
      if (group === blocks[block] && !places.place.has(id)) places.place.set(id, --places.front);
    }
  }
  // 묶음 밖(보관됨)이라 자리가 없는 작업은 실시간 순서 그대로 앞에 둔다.
  return (id: string) => places.place.get(id) ?? places.front - 1;
}

/** 자리 순서로 세운다. 이미 그 순서면 받은 배열을 그대로 돌려줘 화면을 다시 만들지 않는다. */
export function inPlace<T>(list: T[], at: (item: T) => number): T[] {
  for (let i = 1; i < list.length; i++) {
    if (at(list[i]) < at(list[i - 1])) return [...list].sort((a, b) => at(a) - at(b));
  }
  return list;
}

type FleetPlaces = { missions<T extends { id: string }>(list: T[]): T[]; ids(list: string[]): string[] };
const live: FleetPlaces = { missions: list => list, ids: list => list };

/**
 * 통합 관제의 방과 카드가 보는 동안 자리를 지키게 한다. 실시간 정렬은 작업이 갱신될 때마다
 * 그 방을 맨 앞으로 옮겨, 보던 방이 밀려나고 선택한 방을 따라 목록이 스크롤됐다.
 * 정렬을 바꾸거나 갱신(`refresh`)하면 그때의 실시간 순서로 다시 세운다.
 */
export function useFleetPlaces(rows: readonly Row[] | null, blocks: readonly string[], source: object | null,
  sort: string, refresh: number) {
  const refreshed = useRef(refresh);
  return useMemo((): FleetPlaces => {
    if (!rows || !source) return live;
    let places = kept.get(source);
    if (!places || places.sort !== sort || refreshed.current !== refresh) {
      places = { sort, place: new Map(), front: 0 };
      kept.set(source, places);
    }
    refreshed.current = refresh;
    const at = keepPlaces(places, rows, blocks);
    return { missions: list => inPlace(list, item => at(item.id)), ids: list => inPlace(list, at) };
  }, [rows, blocks, source, sort, refresh]);
}
