import { create } from "zustand";
import { scopedSessionKey } from "../bridge/hostKeys";
import { encryptedDraftPersistence, type DraftOrigin, type DraftPersistence } from "./draftPersistence";

interface DraftState {
  drafts: Record<string, string>;
  origins: Record<string, DraftOrigin>;
  /**
   * loading: restoring; error: a save failed and is being retried;
   * unavailable: stored drafts could not be read, so nothing is saved this session.
   */
  storage: "loading" | "ready" | "error" | "unavailable";
  /** Some stored drafts were unreadable (storage cleared or damaged) and dropped. */
  lost: boolean;
  set(hostId: string | undefined, sessionId: string, text: string): void;
  stage(hostId: string | undefined, sessionId: string, text: string, origin?: DraftOrigin): boolean;
  clearIfUnchanged(hostId: string | undefined, sessionId: string, text: string): void;
}

export interface DraftStoreOptions {
  /** First and largest wait before retrying a failed save. */
  retryMs?: { first: number; max: number };
}

export function createDraftStore(persistence: DraftPersistence, { retryMs = { first: 1_000, max: 30_000 } }: DraftStoreOptions = {}) {
  /** Keys edited before the restore finished: the edit wins over what was stored. */
  const touched = new Set<string>();
  /** One mark per edit. Keep its reserved order even when a write is retried. */
  const dirty = new Map<string, { at: number; revision?: Promise<number | null> }>();
  let lastAt = 0;
  let loaded = false;
  let writing: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let saveDelay = retryMs.first;

  const store = create<DraftState>((set) => ({
    drafts: {}, origins: {}, storage: "loading", lost: false,
    set: (hostId, sessionId, text) => {
      const key = scopedSessionKey(hostId, sessionId);
      set((state) => {
        const drafts = { ...state.drafts };
        const origins = { ...state.origins };
        if (text) drafts[key] = text;
        else { delete drafts[key]; delete origins[key]; }
        return { drafts, origins };
      });
      changed(key);
    },
    stage: (hostId, sessionId, text, origin) => {
      const key = scopedSessionKey(hostId, sessionId);
      let accepted = false;
      set((state) => {
        if (state.storage === "loading" || (state.drafts[key] && state.drafts[key] !== text)) return state;
        accepted = true;
        const origins = { ...state.origins };
        if (origin) origins[key] = origin;
        else delete origins[key];
        return { drafts: { ...state.drafts, [key]: text }, origins };
      });
      if (accepted) changed(key);
      return accepted;
    },
    clearIfUnchanged: (hostId, sessionId, text) => {
      const key = scopedSessionKey(hostId, sessionId);
      let cleared = false;
      set((state) => {
        if (state.drafts[key] !== text) return state;
        cleared = true;
        const drafts = { ...state.drafts };
        const origins = { ...state.origins };
        delete drafts[key];
        delete origins[key];
        return { drafts, origins };
      });
      if (cleared) changed(key);
    },
  }));

  function changed(key: string) {
    if (!loaded) touched.add(key);
    lastAt = Math.max(Date.now(), lastAt);
    // 앞선 쓰기를 기다리기 전에 순번을 예약한다. 저장 재시도에도 같은 순번을 쓴다.
    const revision = loaded ? persistence.reserveRevision?.().catch(() => null) : undefined;
    dirty.set(key, { at: lastAt, revision });
    persist();
  }

  /** One writer at a time; a failure keeps every unsaved key and retries with backoff. */
  function persist() {
    if (!loaded || writing || retryTimer !== null || dirty.size === 0) return;
    writing = (async () => {
      let failed = false;
      for (const [key, mark] of dirty) {
        try {
          const { drafts, origins } = store.getState();
          const entry = key in drafts ? { text: drafts[key], ...(origins[key] ? { origin: origins[key] } : {}) } : null;
          mark.revision ??= persistence.reserveRevision?.().catch(() => null);
          const revision = await mark.revision;
          if (revision === null) {
            mark.revision = undefined;
            throw new Error("Draft revision reservation failed");
          }
          await persistence.save(key, entry, mark.at, revision);
          // An edit made during the write stays dirty for the next pass.
          if (dirty.get(key) === mark) dirty.delete(key);
        } catch {
          // 한 초안의 용량 초과가 다른 세션의 저장이나 삭제를 막지 않게 한다.
          failed = true;
        }
      }
      if (!failed) {
        saveDelay = retryMs.first;
        if (store.getState().storage !== "ready") store.setState({ storage: "ready" });
      } else {
        store.setState({ storage: "error" });
        retryTimer = setTimeout(() => {
          retryTimer = null;
          persist();
        }, saveDelay);
        saveDelay = Math.min(saveDelay * 2, retryMs.max);
      }
    })().finally(() => {
      writing = null;
      persist();
    });
  }

  persistence.load().then((saved) => {
    loaded = true;
    lastAt = Math.max(lastAt, saved.latestAt);
    for (const mark of dirty.values()) mark.at = Math.max(mark.at, saved.latestAt);
    store.setState((state) => {
      const drafts = { ...saved.drafts };
      const origins = { ...saved.origins };
      for (const key of touched) {
        if (key in state.drafts) drafts[key] = state.drafts[key]; else delete drafts[key];
        if (key in state.origins) origins[key] = state.origins[key]; else delete origins[key];
      }
      return { drafts, origins, storage: "ready", lost: saved.lost };
    });
    persist();
  }, () => {
    // Typing stays possible in memory, but nothing is saved this session: edits
    // made without seeing the stored drafts must never overwrite them.
    store.setState({ storage: "unavailable" });
  });

  /**
   * Wait (bounded) until every edit is stored — before the app quits. A pending
   * retry is tried at once. False: some text is still unsaved.
   */
  async function flush(timeoutMs: number): Promise<boolean> {
    if (loaded && retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    persist();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = (async () => { while (writing) await writing; })();
    await Promise.race([settled, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
    return dirty.size === 0 && writing === null;
  }

  return Object.assign(store, { flush });
}

/** The storage line both draft editors show (i18n key). */
export function draftStorageMessage({ storage, lost }: Pick<DraftState, "storage" | "lost">): string {
  if (storage === "error") return "summary.draftStorageError";
  if (storage === "unavailable") return "summary.draftStorageUnavailable";
  if (storage === "loading") return "summary.draftStorageLoading";
  return lost ? "summary.draftStorageLost" : "summary.draftStorageNotice";
}

/** Encrypted local recovery shared by desktop and mobile; never writes to a PTY. */
export const useDraftStore = createDraftStore(encryptedDraftPersistence());

/** Editing keeps the origin object, but clearing or staging a new suggestion replaces it. */
export function draftSendGuard(hostId: string | undefined, sessionId: string, text: string, origin: DraftOrigin | undefined) {
  const key = scopedSessionKey(hostId, sessionId);
  return () => {
    const current = useDraftStore.getState();
    return (current.drafts[key] ?? "") === text && current.origins[key] === origin;
  };
}

// A phone may kill a backgrounded app: retry an unsaved draft before that.
if (typeof document !== "undefined") {
  const saveNow = () => void useDraftStore.flush(0);
  document.addEventListener("visibilitychange", () => { if (document.hidden) saveNow(); });
  window.addEventListener("pagehide", saveNow);
}
