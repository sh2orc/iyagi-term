import { useCallback, useLayoutEffect, useMemo, useState } from "react";

const changed = "iyagi-fleet-pins";
type PinNotice = { key: string; source: symbol };

function readPins(key: string): Set<string> | null {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(ids) && ids.every(id => typeof id === "string")) return new Set(ids);
  } catch { /* 읽을 수 없는 저장값은 덮어쓰지 않는다. */ }
  return null;
}

function applyChanges(pins: Set<string>, changes: ReadonlyMap<string, boolean>) {
  for (const [id, pinned] of changes) {
    if (pinned) pins.add(id);
    else pins.delete(id);
  }
  return pins;
}

export function useFleetPins(projectId: string, fleet: boolean) {
  const key = "iyagi.fleet.pins.v1." + projectId;
  const queue = useMemo(() => ({ pending: new Map<string, boolean>(), source: Symbol(key), waiting: false }), [key]);
  const { pending, source } = queue;
  const [pins, setPins] = useState(() => new Set<string>());
  const [readFailed, setReadFailed] = useState(false);
  const [temporary, setTemporary] = useState(false);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback((mode: "read" | "commit" = "read") => {
    const stored = readPins(key);
    setReadFailed(!stored);
    if (!stored) return;
    // 실패한 변경을 다른 창에서 저장했다면 이후 재시도로 그 창의 새 조작을 되돌리지 않는다.
    // 잠금을 기다리는 조작은 잠금을 얻은 시점의 값으로 판단한다.
    if ((mode === "commit" || !queue.waiting) && pending.size) {
      for (const [id, pinned] of pending) {
        if (stored.has(id) === pinned) pending.delete(id);
      }
      if (!pending.size) setTemporary(false);
    }
    const next = applyChanges(stored, pending);
    // 저장 전 표시한 고정과 같으면 카드 정렬과 필터 집계를 다시 하지 않는다.
    setPins(previous => {
      if (previous.size !== next.size) return next;
      for (const id of next) if (!previous.has(id)) return next;
      return previous;
    });
    return next;
  }, [key, pending, queue]);

  useLayoutEffect(() => {
    if (!fleet) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key == null || event.key === key) refresh();
    };
    const onLocalChange = (event: Event) => {
      const notice = (event as CustomEvent<PinNotice>).detail;
      if (notice?.key === key && notice.source !== source) refresh();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(changed, onLocalChange);
    refresh();
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(changed, onLocalChange);
    };
  }, [fleet, key, refresh, source]);

  const retryPins = useCallback(() => {
    if (queue.waiting) return;
    // 읽기만 실패했다면 마지막으로 표시한 고정을 저장소에 다시 쓰지 않는다.
    if (!pending.size) {
      refresh();
      return;
    }
    const finish = () => {
      queue.waiting = false;
      setSaving(false);
      setTemporary(pending.size > 0);
    };
    const lockFailed = () => {
      finish();
      refresh();
    };
    // 잠금을 얻은 뒤 최신 값에 대기 중인 변경만 합친다. 읽기부터 쓰기까지 중간에 양보하지 않는다.
    const commit = () => {
      const next = refresh("commit");
      if (!next || !pending.size) return finish();
      try {
        localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        return finish();
      }
      pending.clear();
      finish();
      window.dispatchEvent(new CustomEvent<PinNotice>(changed, { detail: { key, source } }));
    };
    try {
      const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
      if (!locks?.request) return commit();
      queue.waiting = true;
      setSaving(true);
      void locks.request(key, commit).catch(lockFailed);
    } catch {
      // 잠금 요청이 거절되면 잠금 없이 덮어쓰지 않고 재시도를 기다린다.
      lockFailed();
    }
  }, [key, pending, queue, refresh, source]);
  const savePins = useCallback((ids: string[], pinned: boolean) => {
    for (const id of ids) pending.set(id, pinned);
    // 대기 중에도 카드와 필터가 바로 바뀌며 같은 ID를 다시 누르면 마지막 조작이 남는다.
    const edits = new Map(pending);
    setPins(previous => applyChanges(new Set(previous), edits));
    retryPins();
  }, [pending, retryPins]);
  return { pins, savePins, readFailed, temporary, saving, retryPins };
}
