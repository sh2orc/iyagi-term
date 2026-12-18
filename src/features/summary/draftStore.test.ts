import { beforeEach, expect, it, vi } from "vitest";
import { createDraftStore, draftSendGuard, draftStorageMessage, useDraftStore } from "./draftStore";
import type { DraftEntry, DraftLoad, DraftPersistence } from "./draftPersistence";

beforeEach(() => useDraftStore.setState({ drafts: {}, origins: {}, storage: "ready", lost: false }));

const fast = { retryMs: { first: 5, max: 20 } };

/** In-memory stand-in for IndexedDB with the same per-terminal, newest-edit-wins rule. */
function memoryDisk() {
  const records = new Map<string, { at: number; entry: DraftEntry | null }>();
  const disk: DraftPersistence & { records: typeof records; fail: boolean } = {
    records,
    fail: false,
    async load(): Promise<DraftLoad> {
      const result: DraftLoad = { drafts: {}, origins: {}, lost: false, latestAt: 0 };
      for (const [key, { at, entry }] of records) {
        result.latestAt = Math.max(result.latestAt, at);
        if (!entry) continue;
        result.drafts[key] = entry.text;
        if (entry.origin) result.origins[key] = entry.origin;
      }
      return result;
    },
    async save(key, entry, at) {
      if (disk.fail) throw new Error("disk full");
      const current = records.get(key);
      if (!current || current.at <= at) records.set(key, { at, entry: structuredClone(entry) });
    },
  };
  return disk;
}

it("preserves edits per host and does not overwrite them with a newer suggestion", () => {
  const store = useDraftStore.getState();
  expect(store.stage("host-a", "session", "first", { sourceSeq: "1", updatedAtMs: 1 })).toBe(true);
  store.set("host-a", "session", "my unsent edit");
  expect(store.stage("host-a", "session", "new suggestion", { sourceSeq: "2", updatedAtMs: 2 })).toBe(false);
  expect(store.stage("host-b", "session", "other host")).toBe(true);
  expect(useDraftStore.getState().drafts).toEqual({ "host-a:session": "my unsent edit", "host-b:session": "other host" });
  store.clearIfUnchanged("host-a", "session", "first");
  expect(useDraftStore.getState().drafts["host-a:session"]).toBe("my unsent edit");
  store.clearIfUnchanged("host-a", "session", "my unsent edit");
  expect(useDraftStore.getState().origins["host-a:session"]).toBeUndefined();
});

it("invalidates an empty draft review after staging and clearing in that terminal only", () => {
  const store = useDraftStore.getState();
  const current = draftSendGuard("a", "s", "", undefined);
  store.set("b", "s", "other");
  store.set("b", "s", "");
  expect(current()).toBe(true);
  expect(store.stage("a", "s", "review", { sourceSeq: "1", updatedAtMs: 1 })).toBe(true);
  store.clearIfUnchanged("a", "s", "review");
  expect(current()).toBe(false);
  expect(draftSendGuard("a", "s", "", undefined)()).toBe(true);
});

it("invalidates a pending send after editing back to the same text only in that terminal", () => {
  const store = useDraftStore.getState();
  const origin = { sourceSeq: "1", updatedAtMs: 1 };
  store.stage("a", "s", "original", origin);
  const current = draftSendGuard("a", "s", "original", origin);
  store.set("b", "s", "other host");
  store.set("a", "other", "other session");
  expect(current()).toBe(true);
  store.set("a", "s", "edited");
  store.set("a", "s", "original");
  expect(current()).toBe(false);
  expect(draftSendGuard("a", "s", "original", origin)()).toBe(true);
});

it("recovers drafts and origins after restart and removes a sent draft", async () => {
  const disk = memoryDisk();
  const first = createDraftStore(disk, fast);
  await vi.waitFor(() => expect(first.getState().storage).toBe("ready"));
  first.getState().stage("h", "s", "unfinished", { sourceSeq: "17", updatedAtMs: 42 });
  await vi.waitFor(() => expect(disk.records.get("h:s")?.entry?.text).toBe("unfinished"));
  const second = createDraftStore(disk, fast);
  await vi.waitFor(() => expect(second.getState().storage).toBe("ready"));
  expect(second.getState().drafts["h:s"]).toBe("unfinished");
  expect(second.getState().origins["h:s"]).toEqual({ sourceSeq: "17", updatedAtMs: 42 });
  second.getState().clearIfUnchanged("h", "s", "unfinished");
  await vi.waitFor(() => expect(disk.records.get("h:s")?.entry).toBeNull());
  const third = createDraftStore(disk, fast);
  await vi.waitFor(() => expect(third.getState().storage).toBe("ready"));
  expect(third.getState().drafts["h:s"]).toBeUndefined();
});

it("preserves edits made during recovery without overwriting other stored drafts", async () => {
  let finish!: (loaded: DraftLoad) => void;
  const load = new Promise<DraftLoad>((resolve) => { finish = resolve; });
  const save = vi.fn(async (_key: string, _entry: DraftEntry | null, _at: number) => {});
  const store = createDraftStore({ load: () => load, save }, fast);
  store.getState().set("h", "s", "new edit");
  finish({ drafts: { "h:s": "older edit", "h:other": "preserved" }, origins: {}, lost: false, latestAt: 0 });
  await vi.waitFor(() => expect(save).toHaveBeenCalled());
  expect(store.getState().drafts).toEqual({ "h:s": "new edit", "h:other": "preserved" });
  // Only the edited terminal is written: another window's draft is never rewritten from memory.
  expect(save.mock.calls.map((call) => call[0])).toEqual(["h:s"]);
});

it("keeps the draft in memory and retries a failed save until it is stored", async () => {
  const disk = memoryDisk();
  const store = createDraftStore(disk, fast);
  await vi.waitFor(() => expect(store.getState().storage).toBe("ready"));
  disk.fail = true;
  store.getState().set("h", "s", "keep me");
  await vi.waitFor(() => expect(store.getState().storage).toBe("error"));
  expect(store.getState().drafts["h:s"]).toBe("keep me");
  store.getState().set("h", "s", "keep me, edited");
  disk.fail = false;
  await vi.waitFor(() => expect(store.getState().storage).toBe("ready"));
  expect(disk.records.get("h:s")?.entry?.text).toBe("keep me, edited");
});

it("waits for restoration and saves edits made during startup before quitting", async () => {
  const disk = memoryDisk();
  await disk.save("h:s", { text: "older edit" }, 1);
  let restore!: (saved: DraftLoad) => void;
  const load = new Promise<DraftLoad>((resolve) => { restore = resolve; });
  const store = createDraftStore({ ...disk, load: () => load });
  store.getState().set("h", "s", "last edit");
  const quitting = store.flush(1_000);
  restore(await disk.load());
  expect(await quitting).toBe(true);
  expect((await disk.load()).drafts["h:s"]).toBe("last edit");
});

it("flushes a pending save before quitting and reports what is still unsaved", async () => {
  const disk = memoryDisk();
  const store = createDraftStore(disk, { retryMs: { first: 60_000, max: 60_000 } });
  await vi.waitFor(() => expect(store.getState().storage).toBe("ready"));
  disk.fail = true;
  store.getState().set("h", "s", "last words");
  await vi.waitFor(() => expect(store.getState().storage).toBe("error"));
  expect(await store.flush(50)).toBe(false);
  disk.fail = false;
  // The minute-long retry wait is skipped: quitting tries again at once.
  expect(await store.flush(50)).toBe(true);
  expect(disk.records.get("h:s")?.entry?.text).toBe("last words");
});

it("saves other sessions and removes sent drafts during retry backoff without a flush", async () => {
  vi.useFakeTimers();
  try {
    const disk = memoryDisk();
    await disk.save("h:sent", { text: "already sent" }, 1);
    let attempts = 0;
    const store = createDraftStore({
      load: disk.load,
      async save(key, entry, at) {
        if (key === "h:large" && ++attempts === 1) throw new Error("quota exceeded");
        await disk.save(key, entry, at);
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    store.getState().set("h", "large", "retry later");
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().storage).toBe("error");

    store.getState().set("other", "large", "new edit");
    store.getState().clearIfUnchanged("h", "sent", "already sent");
    await vi.advanceTimersByTimeAsync(999);
    expect((await disk.load()).drafts).toEqual({ "other:large": "new edit" });
    expect(attempts).toBe(1);
    expect(store.getState().storage).toBe("error");

    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    expect(store.getState().storage).toBe("ready");
    expect((await disk.load()).drafts).toEqual({ "other:large": "new edit", "h:large": "retry later" });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps independent retry deadlines and saves the latest edit when each retry runs", async () => {
  vi.useFakeTimers();
  try {
    const disk = memoryDisk();
    const failed = new Set<string>();
    const store = createDraftStore({
      load: disk.load,
      async save(key, entry, at) {
        if (!failed.has(key)) {
          failed.add(key);
          throw new Error("temporary failure");
        }
        await disk.save(key, entry, at);
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    store.getState().set("h", "a", "first");
    await vi.advanceTimersByTimeAsync(500);
    store.getState().set("h", "b", "second");
    await vi.advanceTimersByTimeAsync(0);
    store.getState().set("h", "b", "revised");
    await vi.advanceTimersByTimeAsync(500);
    expect((await disk.load()).drafts).toEqual({ "h:a": "first" });
    expect(store.getState().storage).toBe("error");
    await vi.advanceTimersByTimeAsync(500);
    expect((await disk.load()).drafts).toEqual({ "h:a": "first", "h:b": "revised" });
    expect(store.getState().storage).toBe("ready");
  } finally {
    vi.useRealTimers();
  }
});

it("a quota failure for one draft does not lose other edits or restore sent drafts", async () => {
  const disk = memoryDisk();
  await disk.save("h:sent", { text: "already sent" }, 1);
  const save = disk.save;
  disk.save = async (key, entry, at) => {
    if (key === "h:large" && entry?.text === "too large") {
      throw new DOMException("Not enough space", "QuotaExceededError");
    }
    await save(key, entry, at);
  };
  const store = createDraftStore(disk, { retryMs: { first: 60_000, max: 60_000 } });
  await vi.waitFor(() => expect(store.getState().storage).toBe("ready"));
  store.getState().set("h", "large", "too large");
  await vi.waitFor(() => expect(store.getState().storage).toBe("error"));
  store.getState().set("h", "other", "keep me");
  store.getState().clearIfUnchanged("h", "sent", "already sent");
  expect(await store.flush(100)).toBe(false);
  expect(store.getState().storage).toBe("error");
  expect(store.getState().drafts["h:large"]).toBe("too large");
  expect((await disk.load()).drafts).toEqual({ "h:other": "keep me" });

  store.getState().set("h", "large", "short");
  expect(await store.flush(100)).toBe(true);
  expect(store.getState().storage).toBe("ready");
  expect((await disk.load()).drafts).toEqual({ "h:other": "keep me", "h:large": "short" });
});

it("never overwrites stored drafts it could not read", async () => {
  const save = vi.fn(async (_key: string, _entry: DraftEntry | null, _at: number) => {});
  let reads = 0;
  const store = createDraftStore({ load: async () => { reads += 1; throw new Error("database busy"); }, save }, fast);
  await vi.waitFor(() => expect(store.getState().storage).toBe("unavailable"));
  // Typing still works in memory; inserting a suggestion is refused only while loading.
  store.getState().set("h", "s", "memory only");
  expect(store.getState().stage("h", "t", "suggestion")).toBe(true);
  expect(await store.flush(20)).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(save).not.toHaveBeenCalled();
  expect(reads).toBe(1);
  expect(draftStorageMessage(store.getState())).toBe("summary.draftStorageUnavailable");
});

it("tells the person when stored drafts were unreadable", async () => {
  const store = createDraftStore({ load: async () => ({ drafts: {}, origins: {}, lost: true, latestAt: 0 }), save: async () => {} }, fast);
  await vi.waitFor(() => expect(store.getState().storage).toBe("ready"));
  expect(draftStorageMessage(store.getState())).toBe("summary.draftStorageLost");
  expect(draftStorageMessage({ storage: "ready", lost: false })).toBe("summary.draftStorageNotice");
  expect(draftStorageMessage({ storage: "error", lost: true })).toBe("summary.draftStorageError");
});

it("lets the newest edit win when two windows share the storage", async () => {
  const disk = memoryDisk();
  const a = createDraftStore(disk, fast);
  const b = createDraftStore(disk, fast);
  await vi.waitFor(() => expect(a.getState().storage).toBe("ready"));
  await vi.waitFor(() => expect(b.getState().storage).toBe("ready"));
  disk.fail = true;
  b.getState().set("h", "s", "stale edit in b");
  await vi.waitFor(() => expect(b.getState().storage).toBe("error"));
  disk.fail = false;
  a.getState().set("h", "s", "sent from a");
  a.getState().clearIfUnchanged("h", "s", "sent from a");
  await vi.waitFor(() => expect(a.getState().storage).toBe("ready"));
  // b's retry carries an older edit time: the sent draft is not resurrected.
  await vi.waitFor(() => expect(b.getState().storage).toBe("ready"));
  expect(disk.records.get("h:s")?.entry).toBeNull();
  // Other terminals in either window are untouched by the other's writes.
  a.getState().set("h", "a-only", "a");
  b.getState().set("h", "b-only", "b");
  await vi.waitFor(() => expect([disk.records.get("h:a-only")?.entry?.text, disk.records.get("h:b-only")?.entry?.text]).toEqual(["a", "b"]));
});

it("keeps a later edit in another window when rapid edits finish saving last", async () => {
  const disk = memoryDisk();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const first = createDraftStore({
    load: disk.load,
    async save(key, entry, at) {
      await pending;
      await disk.save(key, entry, at);
    },
  });
  const second = createDraftStore(disk);
  await vi.waitFor(() => expect([first, second].map(s => s.getState().storage)).toEqual(["ready", "ready"]));
  const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  try {
    for (const text of ["ㅎ", "하", "한"]) first.getState().set("h", "s", text);
    now.mockReturnValue(1_800_000_000_001);
    second.getState().set("h", "s", "한글");
    expect(await second.flush(100)).toBe(true);
    release();
    expect(await first.flush(100)).toBe(true);
    expect((await disk.load()).drafts["h:s"]).toBe("한글");
  } finally {
    now.mockRestore();
    release();
  }
});

it("keeps saving new edits after the system clock went back", async () => {
  const disk = memoryDisk();
  const tomorrow = Date.now() + 86_400_000;
  disk.records.set("h:s", { at: tomorrow, entry: { text: "written before the clock moved back" } });
  disk.records.set("h:early", { at: tomorrow, entry: { text: "older draft" } });
  disk.records.set("h:sent", { at: tomorrow + 5, entry: null });
  const store = createDraftStore(disk, fast);
  // Typed while stored drafts are still being read: stamped after them once they are.
  store.getState().set("h", "early", "typed while restoring");
  await vi.waitFor(() => expect(store.getState().storage).toBe("ready"));
  store.getState().set("h", "s", "edited after");
  store.getState().set("h", "sent", "a new draft where one was sent");
  await vi.waitFor(() => expect([...disk.records].map(([key, { entry }]) => [key, entry?.text])).toEqual([
    ["h:s", "edited after"],
    ["h:early", "typed while restoring"],
    ["h:sent", "a new draft where one was sent"],
  ]));
});
