import { expect, it, vi } from "vitest";
import { createIndexedDbSnapshotStore, type ReplaySnapshot } from "./replaySnapshot";

/** 저장 내용(data)은 연결 사이에 남고, 연결은 엔진이 끊을 수 있는 최소 IndexedDB. */
function fakeIndexedDb(first: "normal" | "blocked" | "stalled" = "normal") {
  const data = new Map<string, unknown>();
  const connections: { closed: boolean; onclose: (() => void) | null }[] = [];
  let releaseBlocked: (() => void) | undefined;
  const later = (fn: () => void) => queueMicrotask(fn);
  const factory = {
    open() {
      const db = {
        closed: false,
        onclose: null as (() => void) | null,
        onversionchange: null,
        close() { db.closed = true; },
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
      const request = { result: db, onsuccess: null as (() => void) | null, onerror: null, onblocked: null as (() => void) | null, onupgradeneeded: null };
      if (first !== "normal" && connections.length === 1) {
        releaseBlocked = () => request.onsuccess?.();
        if (first === "blocked") later(() => request.onblocked?.());
      } else {
        later(() => request.onsuccess?.());
      }
      return request;
    },
  };
  /** 엔진이 연결을 끊는다(저장 프로세스 재시작 등) — close 사건이 온다. */
  const dropConnection = () => {
    const db = connections[connections.length - 1];
    db.closed = true;
    db.onclose?.();
  };
  return { factory: factory as unknown as IDBFactory, connections, dropConnection, releaseBlocked: () => releaseBlocked?.() };
}

const snapshot: ReplaySnapshot = {
  sessionId: "s1", seq: 7, cols: 80, rows: 24, data: "hello", clearMark: 0,
  terminalTitle: null, mcodeStatus: null, historyRebuilder: false, savedAt: 1,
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

it("종료 알림 전에 닫힌 연결을 발견하면 다음 화면 복원은 새 연결로 읽는다", async () => {
  const idb = fakeIndexedDb();
  const store = createIndexedDbSnapshotStore(idb.factory);
  await store.save(snapshot);
  idb.connections[0].closed = true;
  expect(await store.load("s1")).toBeNull();
  expect(await store.load("s1")).toEqual(snapshot);
  idb.connections[0].onclose?.();
  await store.save({ ...snapshot, seq: 8 });
  expect(await store.load("s1")).toEqual({ ...snapshot, seq: 8 });
  expect(idb.connections).toHaveLength(2);
});

it("차단된 열기가 나중에 성공하면 새 연결을 건드리지 않고 늦게 열린 연결을 닫는다", async () => {
  const idb = fakeIndexedDb("blocked");
  const store = createIndexedDbSnapshotStore(idb.factory);
  expect(await store.load("s1")).toBeNull();
  await store.save(snapshot);
  expect(idb.connections).toHaveLength(2);

  idb.releaseBlocked();
  expect(idb.connections[0].closed).toBe(true);
  expect(await store.load("s1")).toEqual(snapshot);
  expect(idb.connections).toHaveLength(2);
});

it("열기 응답이 오지 않아도 시간 초과 뒤 다시 열고 늦게 도착한 연결은 닫는다", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const idb = fakeIndexedDb("stalled");
    const store = createIndexedDbSnapshotStore(idb.factory);
    const firstLoad = store.load("s1");
    await vi.advanceTimersByTimeAsync(1500);
    expect(await firstLoad).toBeNull();
    await store.save(snapshot);
    idb.releaseBlocked();
    expect(idb.connections[0].closed).toBe(true);
    expect(await store.load("s1")).toEqual(snapshot);
    expect(idb.connections).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("이전 연결의 늦은 종료 알림은 이미 다시 연 연결을 무효화하지 않는다", async () => {
  const idb = fakeIndexedDb();
  const store = createIndexedDbSnapshotStore(idb.factory);
  await store.save(snapshot);
  idb.dropConnection();
  await store.save({ ...snapshot, seq: 8 });
  idb.connections[0].onclose?.();
  expect(await store.load("s1")).toEqual({ ...snapshot, seq: 8 });
  expect(idb.connections).toHaveLength(2);
});

it("저장소 열기가 동기적으로 실패해도 다음 복구에서 다시 시도한다", async () => {
  const idb = fakeIndexedDb();
  let attempts = 0;
  const factory = {
    open(name: string, version?: number) {
      if (++attempts === 1) throw new DOMException("Storage unavailable", "SecurityError");
      return idb.factory.open(name, version);
    },
  } as unknown as IDBFactory;
  const store = createIndexedDbSnapshotStore(factory);
  expect(await store.load("s1")).toBeNull();
  await store.save(snapshot);
  expect(await store.load("s1")).toEqual(snapshot);
  expect(attempts).toBe(2);
});

it("does not persist credentials split across ANSI runs or reuse an earlier stale frame", async () => {
  const { createMemorySnapshotStore } = await import("./replaySnapshot");
  const memory = createMemorySnapshotStore();
  await memory.save({ ...snapshot, terminalTitle: "TOKEN=example" });
  expect(memory.entries.get("s1")?.terminalTitle).toBe("[redacted]");
  const sensitive = { ...snapshot, data: "x".repeat(8190) + "api_\x1b[31mkey=example" };
  await memory.save(sensitive);
  expect(memory.entries.size).toBe(0);
  memory.entries.set("s1", sensitive);
  expect(await memory.load("s1")).toBeNull();
});

it("mcode 상태줄 값은 모양이 맞을 때만 되살린다", async () => {
  const { createMemorySnapshotStore } = await import("./replaySnapshot");
  const memory = createMemorySnapshotStore();
  await memory.save({ ...snapshot, mcodeStatus: { model: "M4", effort: "max" } });
  expect((await memory.load("s1"))?.mcodeStatus).toEqual({ model: "M4", effort: "max" });
  // 값 하나가 어긋나면 그 값만 없음으로 되살린다.
  await memory.save({ ...snapshot, mcodeStatus: { model: "M4", effort: 42 } as unknown as ReplaySnapshot["mcodeStatus"] });
  expect((await memory.load("s1"))?.mcodeStatus).toEqual({ model: "M4", effort: null });
  // 표시할 값이 없는 상태줄(`✦ no model`)과 모양이 다른 값은 없음이다.
  await memory.save({ ...snapshot, mcodeStatus: { model: null, effort: null } });
  expect((await memory.load("s1"))?.mcodeStatus).toBeNull();
  await memory.save({ ...snapshot, mcodeStatus: "M4" as unknown as ReplaySnapshot["mcodeStatus"] });
  expect((await memory.load("s1"))?.mcodeStatus).toBeNull();
});
