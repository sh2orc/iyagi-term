import { expect, it, vi } from "vitest";
import type { MissionMessageParams } from "../../generated/MissionMessageParams";
import { createMessageJournal, messageScope } from "./messageJournal";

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
        transaction() {
          if (db.closed) throw new DOMException("The database connection is closing.", "InvalidStateError");
          let aborted = false;
          const tx = {
            oncomplete: null as (() => void) | null,
            onabort: null as (() => void) | null,
            onerror: null,
            abort() { aborted = true; later(() => tx.onabort?.()); },
            objectStore: () => store,
          };
          const store = {
            get(key: string) {
              const request = { result: data.get(key), onsuccess: null as (() => void) | null };
              later(() => {
                request.onsuccess?.();
                later(() => { if (!aborted) tx.oncomplete?.(); });
              });
              return request;
            },
            put(value: unknown, key: string) { data.set(key, value); },
            delete(key: string) { data.delete(key); },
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

const params: MissionMessageParams = {
  request_id: "req-1", mission_id: "mission-1", expected_revision: "3", target_task_id: null,
  body_ref: { id: "artifact-1", bytes: "5", sha256: "a".repeat(64), media_type: "text/plain; charset=utf-8" },
};
const scope = messageScope("mission-1", null);

it("저장소 열기가 동기 예외로 실패해도 복구 재시도에서 기존 요청을 읽는다", async () => {
  const idb = fakeIndexedDb();
  await createMessageJournal(idb.factory).save(params);
  const open = vi.spyOn(idb.factory, "open").mockImplementationOnce(() => {
    throw new DOMException("Storage unavailable", "SecurityError");
  });
  const journal = createMessageJournal(idb.factory);
  await expect(journal.load(scope)).rejects.toMatchObject({ name: "SecurityError" });
  await expect(journal.load(scope)).resolves.toEqual(params);
  expect(open).toHaveBeenCalledTimes(2);
});

it("엔진이 연결을 끊으면 다음 호출이 다시 열어 보내기 기록을 계속 읽고 지운다", async () => {
  const idb = fakeIndexedDb();
  const journal = createMessageJournal(idb.factory);
  await journal.save(params);
  expect(await journal.load(scope)).toEqual(params);

  idb.dropConnection();
  // 끊긴 연결을 붙잡고 있으면 보내기 전 기록·보낸 뒤 정리가 앱을 다시 켤 때까지 모두 실패한다.
  await journal.forget(params);
  expect(await journal.load(scope)).toBeNull();
  expect(idb.connections).toHaveLength(2);
});
