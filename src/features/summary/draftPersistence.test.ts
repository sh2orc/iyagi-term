/**
 * 보내지 않은 초안의 저장소(IndexedDB + WebCrypto, draftPersistence.ts). 앱을 다시 만들면 저장소 객체는 새로
 * 생기고 데이터베이스만 남는다: 그 상태에서 초안이 돌아오는지, 데이터베이스에 평문이 남지 않는지 본다.
 * IndexedDB는 메모리 구현이고 키는 Node의 WebCrypto가 만든다. 실제 앱도 키체인도 쓰지 않는다.
 */

import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { encryptedDraftPersistence } from "./draftPersistence";

const ORIGIN = { sourceSeq: "12", updatedAtMs: 1_700_000_000_000 };

/** 저장소 객체를 거치지 않고 데이터베이스에 있는 그대로 읽고 고친다. */
async function rawStore<T>(use: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("iyagi-draft-v1", 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const tx = db.transaction("drafts", "readwrite");
  const request = use(tx.objectStore("drafts"));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  return request ? request.result : undefined;
}

// 시험마다 빈 데이터베이스.
beforeEach(() => vi.stubGlobal("indexedDB", new IDBFactory()));
afterEach(() => vi.unstubAllGlobals());

it("앱을 다시 만들어도 저장한 초안과 그 출처가 터미널별로 돌아온다", async () => {
  const first = encryptedDraftPersistence();
  await first.save("session-a", { text: "git push --force", origin: ORIGIN }, 100, await first.reserveRevision());
  await first.save("remote-1:session-a", { text: "다른 호스트의 같은 세션" }, 101, await first.reserveRevision());

  // 새 실행: 메모리에 쥔 키와 연결 없이 데이터베이스만 읽는다.
  const again = encryptedDraftPersistence();
  expect(await again.load()).toEqual({
    drafts: { "session-a": "git push --force", "remote-1:session-a": "다른 호스트의 같은 세션" },
    origins: { "session-a": ORIGIN },
    lost: false,
    latestAt: 101,
  });
});

it("데이터베이스에는 암호문만 남고, 키는 꺼낼 수 없다", async () => {
  const text = "export API_TOKEN=do-not-store-me";
  const persistence = encryptedDraftPersistence();
  await persistence.save("session-a", { text }, 100, await persistence.reserveRevision());

  const record = await rawStore((store) => store.get("draft:session-a")) as { data: ArrayBuffer };
  const stored = new TextDecoder("utf-8", { fatal: false }).decode(record.data);
  expect(stored).not.toContain("API_TOKEN");
  expect(stored).not.toContain("do-not-store-me");

  const key = await rawStore((store) => store.get("key")) as CryptoKey;
  expect(key.extractable).toBe(false);
  await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
});

it("보낸 초안은 앱을 다시 만들어도 되살아나지 않는다", async () => {
  const first = encryptedDraftPersistence();
  await first.save("session-a", { text: "ls -la" }, 100, await first.reserveRevision());
  await first.save("session-b", { text: "남는 초안" }, 101, await first.reserveRevision());
  // 보냈다: 그 터미널의 초안을 지운다.
  await first.save("session-a", null, 102, await first.reserveRevision());

  const restored = await encryptedDraftPersistence().load();
  expect(restored.drafts).toEqual({ "session-b": "남는 초안" });
  expect(restored.lost).toBe(false);
});

it("다시 만든 앱에서 고친 초안이 그다음 실행에 남는다", async () => {
  const first = encryptedDraftPersistence();
  await first.save("session-a", { text: "첫 실행" }, 100, await first.reserveRevision());

  const second = encryptedDraftPersistence();
  await second.load();
  await second.save("session-a", { text: "둘째 실행에서 고침" }, 200, await second.reserveRevision());

  expect((await encryptedDraftPersistence().load()).drafts).toEqual({ "session-a": "둘째 실행에서 고침" });
});

it("키가 사라진 데이터베이스는 초안을 되살리지 않고 잃었다고 알린다. 그 뒤의 초안은 다시 저장된다", async () => {
  const first = encryptedDraftPersistence();
  await first.save("session-a", { text: "읽을 수 없게 될 초안" }, 100, await first.reserveRevision());
  await rawStore((store) => void store.delete("key"));

  const second = encryptedDraftPersistence();
  expect(await second.load()).toMatchObject({ drafts: {}, lost: true });
  await second.save("session-a", { text: "새 초안" }, 200, await second.reserveRevision());

  expect(await encryptedDraftPersistence().load()).toMatchObject({ drafts: { "session-a": "새 초안" }, lost: false });
});
