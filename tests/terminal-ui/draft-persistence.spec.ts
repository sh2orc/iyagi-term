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

test("restoring drafts reports invalid source metadata once and preserves valid edits", async ({ page }) => {
  await page.goto("/");
  const { first, next } = await page.evaluate(async () => {
    const modulePath = "/src/features/summary/draftPersistence.ts";
    const { encryptedDraftPersistence } = await import(modulePath);
    const storage = encryptedDraftPersistence();
    const valid = { sourceSeq: "9223372036854775807", updatedAtMs: 8640000000000000 };
    await storage.save("host:valid", { text: "reviewed", origin: valid }, 1);
    await storage.save("host:manual", { text: "manual" }, 2);
    const invalid = [
      { ...valid, sourceSeq: "9223372036854775808" },
      { ...valid, sourceSeq: "-1" },
      { ...valid, updatedAtMs: -1 },
      { ...valid, updatedAtMs: 0.5 },
      { ...valid, updatedAtMs: 8640000000000001 },
    ];
    for (const [index, origin] of invalid.entries()) {
      await storage.save("host:bad" + index, { text: "damaged", origin }, 3);
    }
    return { first: await storage.load(), next: await encryptedDraftPersistence().load() };
  });
  expect(first.lost).toBe(true);
  expect(first.drafts).toEqual({ "host:valid": "reviewed", "host:manual": "manual" });
  expect(first.origins).toEqual({ "host:valid": { sourceSeq: "9223372036854775807", updatedAtMs: 8640000000000000 } });
  expect(next).toEqual({ ...first, lost: false, latestAt: 2 });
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
    const legacy = {
      drafts: {
        "host:old": "from 0.1.29", "host:kept": "older copy",
        "host:manual": "typed by hand", "host:broken": "AI suggestion",
        "host:overflow": "invalid AI source",
      },
      origins: {
        "host:old": { sourceSeq: "3", updatedAtMs: 4 },
        "host:broken": { updatedAtMs: 4 },
        "host:overflow": { sourceSeq: "9223372036854775808", updatedAtMs: 4 },
      },
    };
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(legacy)));
    await run((store) => store.put(key, "key"));
    await run((store) => store.put({ iv, data }, "snapshot"));
    await run((store) => store.put({ at: 2, iv: new Uint8Array(12), data: new ArrayBuffer(32) }, "draft:host:damaged"));
    await run((store) => store.put("invalid record", "draft:host:malformed"));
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
    drafts: { "host:old": "from 0.1.29", "host:kept": "newer per-terminal copy", "host:manual": "typed by hand" },
    origins: { "host:old": { sourceSeq: "3", updatedAtMs: 4 } },
    lost: true,
    latestAt: 9,
  });
  expect(result.left).toEqual(["draft:host:kept", "draft:host:manual", "draft:host:old", "key"]);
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

test("an aborted IndexedDB write preserves other draft edits and deletions until retry", async ({ page }) => {
  await page.goto("/");
  const handle = await page.evaluateHandle(async () => {
    const persistencePath = "/src/features/summary/draftPersistence.ts";
    const storePath = "/src/features/summary/draftStore.ts";
    const disk = (await import(persistencePath)).encryptedDraftPersistence();
    await disk.save("h:edit", { text: "original" }, 1);
    await disk.save("h:sent", { text: "sent" }, 2);
    const store = (await import(storePath)).createDraftStore(disk, { retryMs: { first: 60_000, max: 60_000 } });
    return { disk, store };
  });
  await expect.poll(() => handle.evaluate(({ store }) => store.getState().storage)).toBe("ready");
  const failed = await handle.evaluate(async ({ disk, store }) => {
    const put = IDBObjectStore.prototype.put;
    let aborted = false;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value, key) {
      const request = put.call(this, value, key);
      if (key === "draft:h:edit") {
        this.transaction.abort();
        aborted = true;
      }
      return request;
    };
    try {
      store.getState().set("h", "edit", "revised");
      store.getState().set("h", "other", "keep");
      store.getState().clearIfUnchanged("h", "sent", "sent");
      const flushed = await store.flush(3000);
      return { aborted, flushed, storage: store.getState().storage, drafts: (await disk.load()).drafts };
    } finally {
      IDBObjectStore.prototype.put = put;
    }
  });
  expect(failed).toEqual({
    aborted: true, flushed: false, storage: "error", drafts: { "h:edit": "original", "h:other": "keep" },
  });
  expect(await handle.evaluate(async ({ disk, store }) => {
    const flushed = await store.flush(3000);
    return { flushed, storage: store.getState().storage, drafts: (await disk.load()).drafts };
  })).toEqual({ flushed: true, storage: "ready", drafts: { "h:edit": "revised", "h:other": "keep" } });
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

test("two windows with identical edit timestamps keep the later edit and deletion", async ({ page, context }) => {
  await page.goto("/");
  const other = await context.newPage();
  await other.goto("/");
  // After a clock rollback, both windows stamp edits with the same future time.
  await page.evaluate(async () => {
    const path = "/src/features/summary/draftPersistence.ts";
    const disk = (await import(path)).encryptedDraftPersistence();
    await disk.save("host:sent", { text: "send me" }, Date.now() + 86_400_000);
  });
  const open = async (win: typeof page, delay: boolean) => win.evaluateHandle(async hold => {
    const persistencePath = "/src/features/summary/draftPersistence.ts";
    const storePath = "/src/features/summary/draftStore.ts";
    const disk = (await import(persistencePath)).encryptedDraftPersistence();
    const { createDraftStore } = await import(storePath);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const save = disk.save.bind(disk);
    if (hold) disk.save = async (...args: unknown[]) => {
      await gate;
      if (hold) {
        hold = false;
        throw new Error("transient write failure");
      }
      return save(...args);
    };
    const store = createDraftStore(disk, { retryMs: { first: 60_000, max: 60_000 } });
    // Both windows see exactly the same wall and high-resolution clocks during each edit.
    const edit = (action: () => void) => {
      const original = Date.now;
      Date.now = () => 1_700_000_000_000;
      Object.defineProperty(performance, "timeOrigin", { configurable: true, value: Date.now() });
      Object.defineProperty(performance, "now", { configurable: true, value: () => 0 });
      try { action(); } finally {
        Date.now = original;
        Reflect.deleteProperty(performance, "now");
        Reflect.deleteProperty(performance, "timeOrigin");
      }
    };
    return { store, release, edit };
  }, delay);
  const first = await open(page, true);
  const second = await open(other, false);
  for (const handle of [first, second]) {
    await expect.poll(() => handle.evaluate(({ store }) => store.getState().storage)).toBe("ready");
  }
  await first.evaluate(({ store, edit }) => edit(() => {
    store.getState().set("host", "edit", "older");
    store.getState().set("host", "sent", "stale retry");
  }));
  await other.bringToFront();
  expect(await second.evaluate(({ store, edit }) => {
    edit(() => {
      store.getState().set("host", "edit", "latest");
      store.getState().clearIfUnchanged("host", "sent", "send me");
    });
    return store.flush(2000);
  })).toBe(true);
  await first.evaluate(({ release }) => release());
  await expect.poll(() => first.evaluate(({ store }) => store.getState().storage)).toBe("error");
  // Retry the failed write and drain the queued edit with their original order.
  expect(await first.evaluate(({ store }) => store.flush(2000))).toBe(true);
  // Reopening one window must not give it permanent priority over an older window.
  await page.reload();
  const reopened = await open(page, false);
  await expect.poll(() => reopened.evaluate(({ store }) => store.getState().storage)).toBe("ready");
  expect(await reopened.evaluate(({ store }) => store.getState().drafts)).toEqual({ "host:edit": "latest" });
  expect(await reopened.evaluate(({ store }) => {
    store.getState().set("host", "edit", "after reload");
    return store.flush(2000);
  })).toBe(true);
  expect(await second.evaluate(({ store }) => {
    store.getState().set("host", "edit", "final");
    return store.flush(2000);
  })).toBe(true);
  const restored = await other.evaluate(async () => {
    const path = "/src/features/summary/draftPersistence.ts";
    return (await (await import(path)).encryptedDraftPersistence().load()).drafts;
  });
  expect(restored).toEqual({ "host:edit": "final" });
});

test("모바일에서 초안 삭제를 저장하지 못했을 때 오류를 알리고 재시도 후 새 입력을 저장한다", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto("/");
  await page.locator(".mobile-host-card").first().locator("button.primary").press("Enter");
  const editor = page.locator(".mobile-input textarea");
  const status = page.locator(".mobile-input small[role=status]");
  await expect(editor).toBeEnabled();
  const disk = await page.evaluateHandle(async () => {
    const path = "/src/features/summary/draftPersistence.ts";
    const { encryptedDraftPersistence } = await import(path);
    const storage = encryptedDraftPersistence();
    const put = IDBObjectStore.prototype.put;
    let failing = false;
    let aborted = 0;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value, key) {
      const request = put.call(this, value, key);
      if (failing && this.name === "drafts" && value.deleted) {
        this.transaction.abort();
        aborted++;
      }
      return request;
    };
    return {
      fail: (value: boolean) => { failing = value; },
      aborted: () => aborted,
      read: async () => Object.values((await storage.load()).drafts),
    };
  });
  await editor.focus();
  await page.keyboard.type("private draft");
  await expect.poll(() => disk.evaluate(d => d.read())).toEqual(["private draft"]);
  await disk.evaluate(d => d.fail(true));
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect.poll(() => disk.evaluate(d => d.aborted())).toBeGreaterThan(0);
  await expect(editor).toHaveValue("");
  await expect(editor).toBeFocused();
  expect(await disk.evaluate(d => d.read())).toEqual(["private draft"]);
  await expect(status).toBeInViewport();
  await expect(status).toContainText(/이전 초안|older draft/i);
  await expect(editor).toHaveAccessibleDescription(/다시 시도|retr/i);
  await disk.evaluate(d => d.fail(false));
  await expect.poll(() => disk.evaluate(d => d.read())).toEqual([]);
  await expect(status).toHaveCount(0);
  await page.keyboard.type("new draft");
  await expect.poll(() => disk.evaluate(d => d.read())).toEqual(["new draft"]);
  await expect(editor).toHaveValue("new draft");
  await expect(editor).toBeFocused();
});
