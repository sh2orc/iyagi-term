/**
 * 화면 스냅샷 저장소를 실제 IndexedDB 엔진(메모리 구현)에서 본다. replaySnapshot.test.ts의 손으로 만든 가짜는
 * get/put만 있어, 정리(retain)·삭제와 "앱을 다시 만든 뒤 읽기"는 어느 시험도 지나지 않았다.
 */

import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import { createIndexedDbSnapshotStore, REPLAY_SNAPSHOT_DB, type ReplaySnapshot } from "./replaySnapshot";

const snapshot = (sessionId: string, over: Partial<ReplaySnapshot> = {}): ReplaySnapshot => ({
  sessionId,
  seq: 7,
  cols: 120,
  rows: 40,
  data: `screen of ${sessionId}\r\n`,
  clearMark: 3,
  terminalTitle: "vim",
  mcodeStatus: { model: "M4", effort: "max" },
  historyRebuilder: true,
  savedAt: 1_700_000_000_000,
  ...over,
});

/** 저장소를 거치지 않고 데이터베이스의 표를 직접 다룬다. */
async function table<T>(disk: IDBFactory, use: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = disk.open(REPLAY_SNAPSHOT_DB, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const tx = db.transaction("snapshots", "readwrite");
  const request = use(tx.objectStore("snapshots"));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  return request.result;
}

it("앱을 다시 만든 뒤에도 세션별 스냅샷을 그대로 읽고, 나중에 저장한 것이 앞의 것을 바꾼다", async () => {
  const disk = new IDBFactory();
  const first = createIndexedDbSnapshotStore(disk);
  await first.save(snapshot("session-a"));
  // 다른 호스트의 같은 세션 id는 다른 열쇠다.
  await first.save(snapshot("remote-1:session-a", { seq: "9007199254740993", data: "remote screen" }));

  const second = createIndexedDbSnapshotStore(disk);
  expect(await second.load("session-a")).toEqual(snapshot("session-a"));
  expect(await second.load("remote-1:session-a")).toMatchObject({ seq: "9007199254740993", data: "remote screen" });
  expect(await second.load("session-b")).toBeNull();

  await second.save(snapshot("session-a", { seq: 12, data: "later screen" }));
  expect(await createIndexedDbSnapshotStore(disk).load("session-a")).toMatchObject({ seq: 12, data: "later screen" });
});

it("정리는 열린 세션의 스냅샷만 남기고, 삭제는 그 세션의 것만 지운다. 없는 것을 지워도 조용하다", async () => {
  const disk = new IDBFactory();
  const store = createIndexedDbSnapshotStore(disk);
  for (const id of ["session-a", "session-b", "session-c"]) await store.save(snapshot(id));
  // 이 저장소가 쓰지 않는 열쇠(문자열이 아닌 것)도 정리 대상이다.
  await table(disk, (snapshots) => snapshots.put({ stray: true }, 5));

  await store.retain(new Set(["session-a", "session-c", "session-never-saved"]));
  expect(await table(disk, (snapshots) => snapshots.getAllKeys())).toEqual(["session-a", "session-c"]);

  await store.delete("session-a");
  await store.delete("session-never-saved");
  expect(await table(disk, (snapshots) => snapshots.getAllKeys())).toEqual(["session-c"]);
  expect(await createIndexedDbSnapshotStore(disk).load("session-c")).toEqual(snapshot("session-c"));
});
