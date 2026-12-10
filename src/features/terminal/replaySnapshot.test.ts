import { expect, it } from "vitest";
import { createIndexedDbSnapshotStore, type ReplaySnapshot } from "./replaySnapshot";

/** 저장 내용(data)은 연결 사이에 남고, 연결은 엔진이 끊을 수 있는 최소 IndexedDB. */
function fakeIndexedDb() {
  const data = new Map<string, unknown>();
  const connections: { closed: boolean; onclose: (() => void) | null }[] = [];
  const later = (fn: () => void) => queueMicrotask(fn);
  const factory = {
    open() {
      const db = {
        closed: false,
        onclose: null as (() => void) | null,
        onversionchange: null,
        objectStoreNames: { contains: () => true },
        transaction() {
          if (db.closed) throw new DOMException("The database connection is closing.", "InvalidStateError");
          const tx = { oncomplete: null as (() => void) | null, onabort: null, onerror: null, objectStore: () => store };
          const store = {
            get(key: string) {
              const request = { result: data.get(key), onsuccess: null as (() => void) | null, onerror: null };
              later(() => request.onsuccess?.());
              return request;
            },
            put(value: unknown, key: string) {
              data.set(key, value);
              later(() => tx.oncomplete?.());
            },
          };
          return tx;
        },
      };
      connections.push(db);
      const request = { result: db, onsuccess: null as (() => void) | null, onerror: null, onblocked: null, onupgradeneeded: null };
      later(() => request.onsuccess?.());
      return request;
    },
  };
  /** 엔진이 연결을 끊는다(저장 프로세스 재시작 등) — close 사건이 온다. */
  const dropConnection = () => {
    const db = connections[connections.length - 1];
    db.closed = true;
    db.onclose?.();
  };
  return { factory: factory as unknown as IDBFactory, connections, dropConnection };
}

const snapshot: ReplaySnapshot = {
  sessionId: "s1", seq: 7, cols: 80, rows: 24, data: "hello", clearMark: 0,
  terminalTitle: null, historyRebuilder: false, savedAt: 1,
};

it("엔진이 연결을 끊으면 다음 호출이 다시 열어 스냅샷을 계속 읽고 쓴다", async () => {
  const idb = fakeIndexedDb();
  const store = createIndexedDbSnapshotStore(idb.factory);
  await store.save(snapshot);
  expect(await store.load("s1")).toEqual(snapshot);

  idb.dropConnection();
  await store.save({ ...snapshot, seq: 8 });
  expect(await store.load("s1")).toEqual({ ...snapshot, seq: 8 });
  expect(idb.connections).toHaveLength(2);
});
