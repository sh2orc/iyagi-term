import { parseSequence } from "../terminal/sequence";

export interface DraftOrigin {
  sourceSeq: string;
  updatedAtMs: number;
}

export interface DraftEntry {
  text: string;
  origin?: DraftOrigin;
  /** Optional assignment captured with a mission instruction, inside the encrypted entry. */
  recipient?: string;
}

export interface DraftLoad {
  drafts: Record<string, string>;
  origins: Record<string, DraftOrigin>;
  /** Stored drafts that could no longer be decrypted or parsed were dropped. */
  lost: boolean;
  /** Lower bound for new edits, including recovery after clock rollback. */
  latestAt: number;
}

export interface DraftPersistence {
  load(): Promise<DraftLoad>;
  /** Allocate an edit order across windows before waiting for any earlier save. */
  reserveRevision?(): Promise<number>;
  /**
   * Store one terminal's draft (null: it was sent or emptied) edited at `at`,
   * unless storage already holds a later edit of it from another window.
   */
  save(key: string, entry: DraftEntry | null, at: number, revision?: number): Promise<void>;
}

/** Stored drafts are unreadable for good: dropped and reported, never retried. */
export class DraftStorageUnreadable extends Error {}

const DB_NAME = "iyagi-draft-v1";
const STORE = "drafts";
const PREFIX = "draft:";
/** Before per-terminal records, every draft lived in this one ciphertext. */
const LEGACY_SNAPSHOT = "snapshot";
/** A deletion is remembered this long so a stale window cannot resurrect a sent draft. */
const TOMBSTONE_MS = 30 * 24 * 60 * 60 * 1000;

interface Envelope { iv: Uint8Array; data: ArrayBuffer }
type DraftRecord = { at: number; revision?: number } & ({ deleted: true } | Envelope);

function openDatabase(name: string): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined" || typeof crypto?.subtle === "undefined") {
    return Promise.reject(new Error("draft storage is unavailable here"));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("draft storage blocked"));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function readAll(db: IDBDatabase): Promise<Map<string, unknown>> {
  const tx = db.transaction(STORE, "readonly");
  const keys = tx.objectStore(STORE).getAllKeys();
  const values = tx.objectStore(STORE).getAll();
  await done(tx);
  return new Map(keys.result.map((key, index) => [String(key), values.result[index]]));
}

function isOrigin(value: unknown): value is DraftOrigin {
  const origin = value as DraftOrigin | null;
  return !!origin && typeof origin.sourceSeq === "string" && parseSequence(origin.sourceSeq) !== null &&
    Number.isSafeInteger(origin.updatedAtMs) && origin.updatedAtMs >= 0 &&
    Number.isFinite(new Date(origin.updatedAtMs).getTime());
}

/** The non-extractable key and AES-GCM ciphertext remain in this webview's private database. */
export function encryptedDraftPersistence(name = DB_NAME): DraftPersistence & {
  reserveRevision(): Promise<number>;
  loadOne(key: string): Promise<{ text: string; revision: number; recipient?: string } | null>;
} {
  let database: Promise<IDBDatabase> | undefined;
  let keyPromise: Promise<CryptoKey> | undefined;
  const db = () => database ??= openDatabase(name).catch((error) => {
    database = undefined;
    throw error;
  });
  const key = () => keyPromise ??= (async () => {
    const database = await db();
    const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    // A read/write transaction serializes key creation across webviews.
    const tx = database.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const request = store.get("key");
    let selected = candidate;
    request.onsuccess = () => {
      if (request.result) selected = request.result as CryptoKey;
      else store.put(candidate, "key");
    };
    await done(tx);
    return selected;
  })().catch((error) => {
    keyPromise = undefined;
    throw error;
  });
  const encrypt = async (value: unknown): Promise<Envelope> => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(), new TextEncoder().encode(JSON.stringify(value)));
    return { iv, data };
  };
  /** Wrong key or damaged bytes fail for good; anything else (I/O) propagates. */
  const decrypt = async (envelope: Envelope): Promise<unknown> => {
    // Tag checks, not instanceof: structured clones may come from another realm.
    const tag = (value: unknown) => Object.prototype.toString.call(value);
    if (tag(envelope?.data) !== "[object ArrayBuffer]" || tag(envelope.iv) !== "[object Uint8Array]") {
      throw new DraftStorageUnreadable("draft record is malformed");
    }
    const cryptoKey = await key();
    let plain: ArrayBuffer;
    try {
      plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(envelope.iv) }, cryptoKey, envelope.data);
    } catch (error) {
      // Only an authentication failure proves the bytes are unusable.
      if (error instanceof DOMException && error.name === "OperationError") throw new DraftStorageUnreadable("draft cannot be decrypted");
      throw error;
    }
    try {
      return JSON.parse(new TextDecoder().decode(plain));
    } catch {
      throw new DraftStorageUnreadable("draft record is malformed");
    }
  };
  return {
    async loadOne(draftKey) {
      const tx = (await db()).transaction(STORE, "readonly");
      const request = tx.objectStore(STORE).get(PREFIX + draftKey);
      await done(tx);
      const record = request.result as DraftRecord | undefined;
      if (!record || "deleted" in record || record.revision === undefined || !Number.isSafeInteger(record.revision)) return null;
      const entry = await decrypt(record) as DraftEntry | null;
      return typeof entry?.text === "string" ? { text: entry.text, revision: record.revision,
        ...(typeof entry.recipient === "string" && { recipient: entry.recipient }) } : null;
    },
    async load() {
      const database = await db();
      const stored = await readAll(database);
      const result: DraftLoad = { drafts: {}, origins: {}, lost: false, latestAt: 0 };
      const records = [...stored].filter(([name]) => name.startsWith(PREFIX) || name === LEGACY_SNAPSHOT);
      for (const [, value] of records) {
        const { at } = (value ?? {}) as Partial<DraftRecord>;
        if (typeof at !== "number" || !Number.isFinite(at)) continue;
        result.latestAt = Math.max(result.latestAt, at);
      }
      const keyMissing = records.length > 0 && !stored.get("key");
      const drop: string[] = [];
      const migrate = new Map<string, DraftEntry>();
      for (const [name, value] of records) {
        if (name === LEGACY_SNAPSHOT) continue;
        const record = value as DraftRecord;
        if (record && typeof record === "object" && "deleted" in record) {
          if (Date.now() - record.at > TOMBSTONE_MS) drop.push(name);
          continue;
        }
        try {
          if (keyMissing || !record || typeof record.at !== "number") throw new DraftStorageUnreadable("draft record is malformed");
          const entry = await decrypt(record) as DraftEntry | null;
          if (!entry || typeof entry.text !== "string" || (entry.origin !== undefined && !isOrigin(entry.origin))) {
            throw new DraftStorageUnreadable("draft record is malformed");
          }
          const draftKey = name.slice(PREFIX.length);
          result.drafts[draftKey] = entry.text;
          if (entry.origin) result.origins[draftKey] = entry.origin;
        } catch (error) {
          if (!(error instanceof DraftStorageUnreadable)) throw error;
          result.lost = true;
          drop.push(name);
        }
      }
      if (stored.has(LEGACY_SNAPSHOT)) {
        try {
          if (keyMissing) throw new DraftStorageUnreadable("draft encryption key unavailable");
          const value = await decrypt(stored.get(LEGACY_SNAPSHOT) as Envelope) as { drafts?: unknown; origins?: unknown } | null;
          const drafts = value?.drafts as Record<string, unknown> | undefined;
          const origins = value?.origins === undefined ? {} : value.origins;
          if (!drafts || typeof drafts !== "object" || !origins || typeof origins !== "object" || Array.isArray(origins)) {
            throw new DraftStorageUnreadable("invalid draft storage");
          }
          for (const [draftKey, text] of Object.entries(drafts)) {
            // A per-terminal record is newer than the snapshot it replaced.
            if (typeof text !== "string" || stored.has(PREFIX + draftKey)) continue;
            const origin = Object.prototype.hasOwnProperty.call(origins, draftKey)
              ? (origins as Record<string, unknown>)[draftKey] : undefined;
            // Never turn a damaged AI draft into ordinary terminal input on restore.
            if (origin !== undefined && !isOrigin(origin)) {
              result.lost = true;
              continue;
            }
            migrate.set(draftKey, { text, ...(origin ? { origin } : {}) });
            result.drafts[draftKey] = text;
            if (origin) result.origins[draftKey] = origin;
          }
        } catch (error) {
          if (!(error instanceof DraftStorageUnreadable)) throw error;
          result.lost = true;
        }
        drop.push(LEGACY_SNAPSHOT);
      }
      if (keyMissing) drop.push(...records.map(([name]) => name).filter((name) => !drop.includes(name)));
      if (drop.length > 0 || migrate.size > 0) {
        // Encrypt first: a transaction cannot stay open across WebCrypto calls.
        const sealed = await Promise.all([...migrate].map(async ([draftKey, entry]) => [draftKey, await encrypt(entry)] as const));
        const tx = database.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        // Another window may have written these keys since they were read: keep its records.
        for (const [draftKey, envelope] of sealed) {
          const request = store.get(PREFIX + draftKey);
          request.onsuccess = () => { if (request.result === undefined) store.put({ at: 1, ...envelope }, PREFIX + draftKey); };
        }
        for (const name of drop) {
          const seen = stored.get(name) as DraftRecord | null;
          const request = store.get(name);
          request.onsuccess = () => {
            const current = request.result as DraftRecord | undefined;
            if (current?.at === seen?.at && current?.revision === seen?.revision) store.delete(name);
          };
        }
        await done(tx);
        if (sealed.length > 0) result.latestAt = Math.max(result.latestAt, 1);
      }
      return result;
    },
    async reserveRevision() {
      // 같은 저장소의 readwrite 트랜잭션은 창 사이에서도 직렬화된다.
      const tx = (await db()).transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const request = store.get("revision");
      let revision = 0;
      request.onsuccess = () => {
        revision = (request.result ?? 0) + 1;
        store.put(revision, "revision");
      };
      await done(tx);
      return revision;
    },
    async save(draftKey, entry, at, revision) {
      const record: DraftRecord = entry ? { at, revision, ...await encrypt(entry) } : { at, revision, deleted: true };
      const tx = (await db()).transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const request = store.get(PREFIX + draftKey);
      request.onsuccess = () => {
        const current = request.result as DraftRecord | undefined;
        // 순번이 없던 기존 기록과 직접 저장 호출은 종전 시각 비교를 유지한다.
        // A send may retire its own revision, never a newer edit.
        if (current && (current.revision !== undefined && revision !== undefined
          ? current.revision > revision || (current.revision === revision && entry !== null) : current.at > at)) return;
        store.put(record, PREFIX + draftKey);
      };
      await done(tx);
    },
  };
}
