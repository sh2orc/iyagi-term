import { chromium, expect, test, webkit } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("encrypted drafts survive a webview reload without plaintext in IndexedDB", async ({ page }) => {
  await page.goto("/");
  const phrase = "unfinished private draft 한글";
  const stored = await page.evaluate(async (text) => {
    const modulePath = "/src/features/summary/draftPersistence.ts";
    const { encryptedDraftPersistence } = await import(modulePath);
    const storage = encryptedDraftPersistence();
    await storage.save("host:session", { text, origin: { sourceSeq: "12", updatedAtMs: 7 } }, 5);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("iyagi-draft-v1");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const get = (name: string) => new Promise<unknown>((resolve, reject) => {
      const request = db.transaction("drafts").objectStore("drafts").get(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const envelope = await get("draft:host:session") as { data: ArrayBuffer; at: number };
    const key = await get("key") as CryptoKey;
    db.close();
    return { ciphertext: Array.from(new Uint8Array(envelope.data)), extractable: key.extractable, at: envelope.at };
  }, phrase);
  expect(stored.extractable).toBe(false);
  expect(stored.at).toBe(5);
  expect(Buffer.from(stored.ciphertext).includes(Buffer.from(phrase))).toBe(false);
  await page.reload();
  const recovered = await page.evaluate(async () => {
    const modulePath = "/src/features/summary/draftPersistence.ts";
    const { encryptedDraftPersistence } = await import(modulePath);
    return encryptedDraftPersistence().load();
  });
  expect(recovered).toEqual({ drafts: { "host:session": phrase }, origins: { "host:session": { sourceSeq: "12", updatedAtMs: 7 } }, lost: false, latestAt: 5 });
});

test("a whole-snapshot draft store from an earlier version is migrated, and a damaged record is dropped and reported", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("iyagi-draft-v1", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("drafts");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const run = (work: (store: IDBObjectStore) => IDBRequest) => new Promise<unknown>((resolve, reject) => {
      const request = work(db.transaction("drafts", "readwrite").objectStore("drafts"));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    // The earlier layout: one AES-GCM snapshot of every draft under the stored key.
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const legacy = { drafts: { "host:old": "from 0.1.29", "host:kept": "older copy" }, origins: { "host:old": { sourceSeq: "3", updatedAtMs: 4 } } };
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(legacy)));
    await run((store) => store.put(key, "key"));
    await run((store) => store.put({ iv, data }, "snapshot"));
    await run((store) => store.put({ at: 2, iv: new Uint8Array(12), data: new ArrayBuffer(32) }, "draft:host:damaged"));
    const modulePath = "/src/features/summary/draftPersistence.ts";
    const { encryptedDraftPersistence } = await import(modulePath);
    const storage = encryptedDraftPersistence();
    await storage.save("host:kept", { text: "newer per-terminal copy" }, 9);
    const loaded = await storage.load();
    const left = await run((store) => store.getAllKeys()) as string[];
    const again = await encryptedDraftPersistence().load();
    db.close();
    return { loaded, left: left.sort(), again };
  });
  expect(result.loaded).toEqual({
    drafts: { "host:old": "from 0.1.29", "host:kept": "newer per-terminal copy" },
    origins: { "host:old": { sourceSeq: "3", updatedAtMs: 4 } },
    lost: true,
    latestAt: 9,
  });
  expect(result.left).toEqual(["draft:host:kept", "draft:host:old", "key"]);
  expect(result.again).toEqual({ ...result.loaded, lost: false });
});

test("cleanup during restore keeps what another window wrote in the meantime", async ({ page }) => {
  await page.goto("/");
  const drafts = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("iyagi-draft-v1", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("drafts");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const put = (value: unknown, name: string) => new Promise<void>((resolve, reject) => {
      const request = db.transaction("drafts", "readwrite").objectStore("drafts").put(value, name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const seal = async (value: unknown) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      return { iv, data: await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(value))) };
    };
    await put(key, "key");
    await put(await seal({ drafts: { "host:old": "from 0.1.29" }, origins: {} }), "snapshot");
    await put({ at: 2, iv: new Uint8Array(12), data: new ArrayBuffer(32) }, "draft:host:damaged");
    const rivalOld = { at: 40, ...await seal({ text: "written by another window" }) };
    const rivalDamaged = { at: 50, ...await seal({ text: "rewritten by another window" }) };
    const modulePath = "/src/features/summary/draftPersistence.ts";
    const { encryptedDraftPersistence } = await import(modulePath);
    // The restore reads first; its first read/write transaction comes after that read.
    // A transaction created just before it commits first: another window's writes land in between.
    const original = IDBDatabase.prototype.transaction;
    let armed = true;
    IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
      if (armed && args[1] === "readwrite") {
        armed = false;
        const rival = original.apply(this, args).objectStore("drafts");
        rival.put(rivalOld, "draft:host:old");
        rival.put(rivalDamaged, "draft:host:damaged");
      }
      return original.apply(this, args);
    } as typeof original;
    try {
      await encryptedDraftPersistence().load();
    } finally {
      IDBDatabase.prototype.transaction = original;
    }
    const again = await encryptedDraftPersistence().load();
    db.close();
    return again.drafts;
  });
  expect(drafts).toEqual({ "host:old": "written by another window", "host:damaged": "rewritten by another window" });
});

test("two windows writing the same terminal at once: the newer edit wins and a sent draft stays gone", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const modulePath = "/src/features/summary/draftPersistence.ts";
    const { encryptedDraftPersistence } = await import(modulePath);
    const a = encryptedDraftPersistence();
    const b = encryptedDraftPersistence();
    const raced: string[] = [];
    for (let round = 0; round < 6; round += 1) {
      const key = `host:race-${round}`;
      // Both writes are in flight together; the start order alternates per round.
      await Promise.all(round % 2
        ? [b.save(key, { text: "older edit" }, 10), a.save(key, { text: "newer edit" }, 20)]
        : [a.save(key, { text: "newer edit" }, 20), b.save(key, { text: "older edit" }, 10)]);
      raced.push((await a.load()).drafts[key]);
    }
    await Promise.all([a.save("host:sent", null, 30), b.save("host:sent", { text: "stale retry" }, 25)]);
    return { raced, sent: (await b.load()).drafts["host:sent"] ?? null };
  });
  expect(result.raced).toEqual(Array(6).fill("newer edit"));
  expect(result.sent).toBeNull();
});

test("encrypted drafts recover after the browser process exits", async ({ browserName, baseURL, channel }) => {
  const profile = await mkdtemp(join(tmpdir(), "iyagi-draft-profile-"));
  const browserType = browserName === "webkit" ? webkit : chromium;
  // Same browser build as the configured project (an installed Chrome channel, too).
  let context = await browserType.launchPersistentContext(profile, { headless: true, channel });
  try {
    let page = context.pages()[0] ?? await context.newPage();
    await page.goto(baseURL!);
    await expect.poll(() => page.evaluate(async () => {
      const modulePath = "/src/features/summary/draftStore.ts";
      const { useDraftStore } = await import(modulePath);
      return useDraftStore.getState().storage;
    })).toBe("ready");
    await page.evaluate(async () => {
      const modulePath = "/src/features/summary/draftStore.ts";
      const { useDraftStore } = await import(modulePath);
      useDraftStore.getState().set("host", "session", "persist across process restart");
    });
    await expect.poll(() => page.evaluate(async () => {
      const modulePath = "/src/features/summary/draftPersistence.ts";
      const { encryptedDraftPersistence } = await import(modulePath);
      return (await encryptedDraftPersistence().load()).drafts["host:session"];
    })).toBe("persist across process restart");
    await context.close();
    context = await browserType.launchPersistentContext(profile, { headless: true, channel });
    page = context.pages()[0] ?? await context.newPage();
    await page.goto(baseURL!);
    await expect.poll(() => page.evaluate(async () => {
      const modulePath = "/src/features/summary/draftStore.ts";
      const { useDraftStore } = await import(modulePath);
      return useDraftStore.getState().drafts["host:session"];
    })).toBe("persist across process restart");
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});
