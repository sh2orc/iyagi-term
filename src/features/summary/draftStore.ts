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
  // 빈 초안도 검토를 시작할 때 표식을 만든다. 다음 편집이나 삭제가 기존 검토를 무효화한다.
  const edits = new Map<string, symbol>();
  function captureEdit(key: string) {
    const token = edits.get(key) ?? Symbol();
    edits.set(key, token);
    return () => edits.get(key) === token;
  }
  /** One mark per edit. Keep its reserved order even when a write is retried. */
  const dirty = new Map<string, { at: number; revision?: Promise<number | null>; retryDelay: number }>();
  let lastAt = 0;
  let loaded = false;
  let writing: Promise<void> | null = null;
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const store = create<DraftState>((set) => ({
    drafts: {}, origins: {}, storage: "loading", lost: false,
    set: (hostId, sessionId, text) => {
      const key = scopedSessionKey(hostId, sessionId);
      set((state) => {
        const drafts = { ...state.drafts };
        const origins = { ...state.origins };
        edits.delete(key);
        if (text) {
          drafts[key] = text;
        } else {
          delete drafts[key];
          delete origins[key];
        }
        return { drafts, origins };
      });
      changed(key);
    },
    stage: (hostId, sessionId, text, origin) => {
      const key = scopedSessionKey(hostId, sessionId);
      let accepted = false;
      set((state) => {
        const current = state.drafts[key];
        if (state.storage === "loading" || (current?.trim() && current !== text)) return state;
        accepted = true;
        edits.delete(key);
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
        edits.delete(key);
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
    dirty.set(key, { at: lastAt, revision, retryDelay: dirty.get(key)?.retryDelay ?? retryMs.first });
    persist();
  }

  /** One writer at a time; a failure keeps every unsaved key and retries with backoff. */
  function persist() {
    // 대기 중인 키는 항상 dirty에 남는다. 다른 세션의 저장과 삭제는 바로 진행한다.
    if (!loaded || writing || dirty.size === retryTimers.size) return;
    writing = (async () => {
      for (const [key, mark] of dirty) {
        if (retryTimers.has(key)) continue;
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
          // 쓰는 도중 교체된 초안에는 이전 내용의 실패로 대기를 걸지 않는다.
          if (dirty.get(key) !== mark) continue;
          retryTimers.set(key, setTimeout(() => {
            retryTimers.delete(key);
            persist();
          }, mark.retryDelay));
          mark.retryDelay = Math.min(mark.retryDelay * 2, retryMs.max);
        }
      }
      const storage = retryTimers.size > 0 ? "error" : dirty.size === 0 ? "ready" : null;
      if (storage && store.getState().storage !== storage) store.setState({ storage });
    })().finally(() => {
      writing = null;
      persist();
    });
  }

  const restoration = persistence.load().then((saved) => {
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
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    persist();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = (async () => {
      // Edits made during startup cannot start writing until restoration finishes.
      if (!loaded && dirty.size > 0) await restoration;
      while (writing) await writing;
    })();
    await Promise.race([settled, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
    return dirty.size === 0 && writing === null;
  }

  // IME composition begins an edit before there is a new value to persist.
  function beginComposition(hostId: string | undefined, sessionId: string) {
    edits.delete(scopedSessionKey(hostId, sessionId));
  }
  return Object.assign(store, { flush, captureEdit, beginComposition });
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

/** A pending send belongs to one edit, even when a later edit has identical text and origin. */
export function draftSendGuard(hostId: string | undefined, sessionId: string, text: string, origin: DraftOrigin | undefined) {
  const key = scopedSessionKey(hostId, sessionId);
  const sameEdit = useDraftStore.captureEdit(key);
  return () => {
    const current = useDraftStore.getState();
    return sameEdit() && (current.drafts[key] ?? "") === text && current.origins[key] === origin;
  };
}

// A phone may kill a backgrounded app: retry an unsaved draft before that.
if (typeof document !== "undefined") {
  const saveNow = () => void useDraftStore.flush(0);
  document.addEventListener("visibilitychange", () => { if (document.hidden) saveNow(); });
  window.addEventListener("pagehide", saveNow);
}
