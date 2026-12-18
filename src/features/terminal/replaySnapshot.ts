/**
 * 화면 스냅샷 저장소(앱 재시작 재생 단축).
 *
 * 저널 전체 재생은 수십~수백 MiB를 다시 파싱하지만 남는 것은 화면과 스크롤백
 * 몇천 줄뿐이다. pane 화면을 직렬화(SerializeAddon)해 반영된 마지막 저널 seq와
 * 함께 두면, 다음 attach는 스냅샷을 먼저 쓰고 그 뒤 레코드만 재생한다
 * (`AttachParams.resume_from_seq`, 02-runner §5).
 *
 * 스냅샷은 캐시다: 읽기·쓰기 실패, 모양이 어긋난 기록, 늦은 응답은 모두 "없음"으로
 * 다뤄 전체 재생으로 물러난다. 세션 id로만 찾으며 출력 원문 외의 비밀은 넣지 않는다.
 */

import { auditText, metadataText } from "../../store/metadata";
import type { McodeStatus } from "./mcodeStatus";
import { parseSequence, sequenceValue, type SequenceValue } from "./sequence";

export interface ReplaySnapshot {
  sessionId: string;
  /** 스냅샷 화면에 반영된 마지막 저널 seq. 재생은 seq + 1부터 잇는다. */
  seq: SequenceValue;
  /** 직렬화할 때의 격자. 쓰기 전에 xterm을 이 크기로 맞춘다. */
  cols: number;
  rows: number;
  /** 화면·스크롤백·대체 화면·모드를 되살리는 제어 시퀀스 문자열. */
  data: string;
  /** 뜰 때 이미 반영된 화면 지우기 지점(clearMarks.ts, 0이면 없음). */
  clearMark: SequenceValue;
  /** OSC 0/2 제목 — 직렬화 결과에는 제목 시퀀스가 없어 따로 둔다. */
  terminalTitle: string | null;
  /**
   * 화면 상태줄에서 읽은 mcode 모델·effort — 스냅샷 뒤에 다시 그릴 프레임이
   * 없으면 이것이 마지막으로 본 값이다.
   */
  mcodeStatus: McodeStatus | null;
  /** CLI가 기록을 지우고 동기 출력으로 다시 그리는가(zoomPreview 판단). */
  historyRebuilder: boolean;
  savedAt: number;
}

export interface ReplaySnapshotStore {
  load(sessionId: string): Promise<ReplaySnapshot | null>;
  save(snapshot: ReplaySnapshot): Promise<void>;
  /** 한 세션의 스냅샷을 지운다(pane을 닫을 때). 없으면 아무 일도 없다. */
  delete(sessionId: string): Promise<void>;
  /** `sessionIds`에 없는 세션의 스냅샷을 지운다(닫힌 pane의 잔여물 정리). */
  retain(sessionIds: ReadonlySet<string>): Promise<void>;
}

export const REPLAY_SNAPSHOT_DB = "iyagi.replay-snapshots.v1";
const TABLE = "snapshots";
/** 이보다 큰 직렬화 결과는 저장하지 않는다(스크롤백을 크게 늘린 경우). */
export const REPLAY_SNAPSHOT_MAX_CHARS = 16 * 1024 * 1024;
/** 저장소가 막히거나 느리면 attach를 붙잡지 않고 전체 재생으로 간다. */
const LOAD_TIMEOUT_MS = 1500;
const MAX_GRID = 4096;

function positiveInt(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
}

// A partial redaction would change cursor positions and invalidate delta
// replay. Discard the entire optional cache entry instead. Check across ANSI
// styling boundaries and keep regex work bounded on very long lines.
function cacheable(data: string) {
  // eslint-disable-next-line no-control-regex -- Strip terminal SGR sequences from replay text.
  const plain = data.replace(/\x1b\[[0-9;:?]*[a-zA-Z]/g, "");
  for (let at = 0; at < plain.length; at += 8192) {
    if (auditText(plain.slice(at, at + 8448)) === "[redacted]") return false;
  }
  return true;
}

/** 스냅샷에 실린 mcode 상태줄 값 — 모양이 어긋나면 없음으로 되살린다(캐시). */
function decodeMcodeStatus(raw: unknown): McodeStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const part = (value: unknown): string | null => {
    if (typeof value !== "string" || value.length === 0 || value.length > 64) return null;
    const text = metadataText(value);
    return text === "[redacted]" ? null : text;
  };
  const model = part(r.model);
  const effort = part(r.effort);
  return model === null && effort === null ? null : { model, effort };
}

/** 저장된 값을 믿지 않고 필요한 필드만 검사해 되살린다. */
export function decodeReplaySnapshot(raw: unknown, sessionId: string): ReplaySnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.sessionId !== sessionId) return null;
  const seq = parseSequence(r.seq);
  if (seq === null || seq === 0n || !positiveInt(r.cols, MAX_GRID) || !positiveInt(r.rows, MAX_GRID)) {
    return null;
  }
  if (typeof r.data !== "string" || r.data.length > REPLAY_SNAPSHOT_MAX_CHARS || !cacheable(r.data)) return null;
  if (r.terminalTitle !== null && typeof r.terminalTitle !== "string") return null;
  return {
    sessionId,
    seq: sequenceValue(seq),
    cols: r.cols,
    rows: r.rows,
    data: r.data,
    clearMark: sequenceValue(parseSequence(r.clearMark) ?? 0n),
    terminalTitle: r.terminalTitle && metadataText(r.terminalTitle),
    mcodeStatus: decodeMcodeStatus(r.mcodeStatus),
    historyRebuilder: r.historyRebuilder === true,
    savedAt: typeof r.savedAt === "number" && Number.isFinite(r.savedAt) ? r.savedAt : 0,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

function requestDone<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("snapshot storage request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("snapshot storage transaction aborted"));
    tx.onerror = () => undefined; // onabort가 뒤따른다.
  });
}

export function createIndexedDbSnapshotStore(factory: IDBFactory = indexedDB): ReplaySnapshotStore {
  type BeginTransaction = (mode: "readonly" | "readwrite") => IDBTransaction;
  let opening: Promise<BeginTransaction> | undefined;
  const open = (): Promise<BeginTransaction> => {
    if (opening) return opening;
    let abandoned = false;
    const attempt = new Promise<BeginTransaction>((resolve, reject) => {
      const request = factory.open(REPLAY_SNAPSHOT_DB, 1);
      const timer = setTimeout(() => {
        abandoned = true;
        reject(new Error("snapshot storage open timed out"));
      }, LOAD_TIMEOUT_MS);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(TABLE)) request.result.createObjectStore(TABLE);
      };
      request.onerror = () => { clearTimeout(timer); abandoned = true; reject(request.error ?? new Error("snapshot storage could not be opened")); };
      request.onblocked = () => { clearTimeout(timer); abandoned = true; reject(new Error("snapshot storage is blocked")); };
      request.onsuccess = () => {
        clearTimeout(timer);
        const db = request.result;
        // A blocked request can still succeed after a newer attempt has opened.
        if (abandoned) { db.close(); return; }
        const clear = () => { if (opening === attempt) opening = undefined; };
        // An old connection closing must not invalidate a newer one.
        db.onclose = clear;
        db.onversionchange = () => { db.close(); clear(); };
        resolve((mode) => {
          try {
            return db.transaction(TABLE, mode);
          } catch (error) {
            // 종료 이벤트보다 먼저 닫힌 연결을 발견해도 다음 복원에서 다시 연다.
            if (error instanceof DOMException && error.name === "InvalidStateError") clear();
            throw error;
          }
        });
      };
    });
    opening = attempt;
    // Also forget synchronous open errors (e.g. disabled storage), so later calls can retry.
    void attempt.catch(() => { if (opening === attempt) opening = undefined; });
    return attempt;
  };

  const load = async (sessionId: string): Promise<ReplaySnapshot | null> => {
    const begin = await open();
    const tx = begin("readonly");
    const raw = await requestDone(tx.objectStore(TABLE).get(sessionId));
    return decodeReplaySnapshot(raw, sessionId);
  };

  return {
    load: (sessionId) => withTimeout(load(sessionId), LOAD_TIMEOUT_MS, null),
    save: async (snapshot) => {
      const checked = decodeReplaySnapshot(snapshot, snapshot.sessionId);
      try {
        const begin = await open();
        const tx = begin("readwrite");
        if (checked) tx.objectStore(TABLE).put(checked, snapshot.sessionId);
        else tx.objectStore(TABLE).delete(snapshot.sessionId);
        await transactionDone(tx);
      } catch {
        // 캐시 저장 실패는 다음 시작의 전체 재생으로 충분하다.
      }
    },
    delete: async (sessionId) => {
      try {
        const begin = await open();
        const tx = begin("readwrite");
        tx.objectStore(TABLE).delete(sessionId);
        await transactionDone(tx);
      } catch {
        // 지우지 못한 것은 주기 정리(retain)가 치운다.
      }
    },
    retain: async (sessionIds) => {
      try {
        const begin = await open();
        const tx = begin("readwrite");
        const done = transactionDone(tx);
        const store = tx.objectStore(TABLE);
        const keys = store.getAllKeys();
        // 삭제는 같은 트랜잭션이 살아 있는 요청 콜백 안에서 건다(await 뒤면 이미 닫혔을 수 있다).
        keys.onsuccess = () => {
          for (const key of keys.result) {
            if (typeof key !== "string" || !sessionIds.has(key)) store.delete(key);
          }
        };
        await done;
      } catch {
        // 정리 실패는 다음 시작에 다시 시도한다.
      }
    },
  };
}

/** 시험·브라우저 미리보기용 메모리 저장소. */
export function createMemorySnapshotStore(): ReplaySnapshotStore & { readonly entries: Map<string, ReplaySnapshot> } {
  const entries = new Map<string, ReplaySnapshot>();
  return {
    entries,
    load: async (sessionId) => decodeReplaySnapshot(entries.get(sessionId) ?? null, sessionId),
    save: async (snapshot) => {
      const checked = decodeReplaySnapshot(snapshot, snapshot.sessionId);
      if (checked) entries.set(snapshot.sessionId, checked);
      else entries.delete(snapshot.sessionId);
    },
    delete: async (sessionId) => {
      entries.delete(sessionId);
    },
    retain: async (sessionIds) => {
      for (const key of entries.keys()) if (!sessionIds.has(key)) entries.delete(key);
    },
  };
}
