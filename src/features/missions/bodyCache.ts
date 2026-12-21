/**
 * artifact 본문 읽기 캐시(05-ui §4 · O16).
 *
 * Lead 대화·질문 문구처럼 Message/Decision의 body_ref를 화면이 다시 읽을
 * 때 artifact.read를 매 렌더마다 부르지 않게 한다. 단순 Map LRU + 바이트
 * 계정으로 8 MiB 상한을 지킨다 — 대화 원문은 store에 두지 않는 계약
 * (05 §2)을 깨지 않는, 화면 수명과 같은 캐시다.
 */

import type { DaemonClient } from "../daemon/client";
import { base64ToBytes } from "../daemon/base64";

/** 캐시 상한(바이트). 본문 문자열 길이를 근사 바이트로 계산한다. */
export const BODY_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** 빈 본문도 키와 Map 항목을 차지하므로 본문 크기와 별도로 개수를 제한한다. */
export const BODY_CACHE_MAX_ENTRIES = 1024;

interface CacheEntry {
  text: string;
  /** 문자열의 코드 단위별로 계산한 캐시 점유량 추정치. */
  bytes: number;
}

const BYTE_SIZE_LATIN1_MAX = 1;
const BYTE_SIZE_OTHER = 3;

function approximateBytes(text: string): number {
  let total = 0;
  for (let i = 0; i < text.length; i++) {
    total += text.charCodeAt(i) <= 0xff ? BYTE_SIZE_LATIN1_MAX : BYTE_SIZE_OTHER;
  }
  return total;
}

const cache = new Map<string, CacheEntry>();
let totalBytes = 0;

type ArtifactReader = Pick<DaemonClient, "artifactRead">;
const clientIds = new WeakMap<ArtifactReader, number>();
let nextClientId = 0;
let pending = new WeakMap<ArtifactReader, Map<string, Promise<string>>>();

/** 같은 클라이언트로 재연결해도 이전 전송의 미완료 페이지는 공유하지 않는다. */
export function invalidatePendingArtifactReads(client: ArtifactReader): void {
  pending.delete(client);
}

function cacheKey(client: ArtifactReader, artifactId: string): string {
  let clientId = clientIds.get(client);
  if (clientId === undefined) {
    clientId = ++nextClientId;
    clientIds.set(client, clientId);
  }
  return `${clientId}:${artifactId}`;
}

/** 전송은 성공했지만 해석할 수 없던 본문만 재시도 전에 비운다. */
export function discardArtifactText(client: ArtifactReader | null, artifactId: string, text: string): void {
  if (!client) return;
  const key = cacheKey(client, artifactId);
  const entry = cache.get(key);
  if (entry?.text !== text) return;
  cache.delete(key);
  totalBytes -= entry.bytes;
}

function evictIfNeeded(): void {
  // Map은 삽입 순서대로 순회되므로 첫 원소가 가장 오래된 것이다(LRU).
  while (totalBytes > BODY_CACHE_MAX_BYTES || cache.size > BODY_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value as string;
    const entry = cache.get(oldest);
    cache.delete(oldest);
    if (entry) totalBytes -= entry.bytes;
  }
}

function store(key: string, text: string): void {
  // 한 항목만으로 예산을 넘기면 기존 대화 본문을 밀어내지 않고 읽은 값만 반환한다.
  if (text.length > BODY_CACHE_MAX_BYTES) return;
  const bytes = approximateBytes(text);
  if (bytes > BODY_CACHE_MAX_BYTES) return;
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    totalBytes -= existing.bytes;
  }
  cache.set(key, { text, bytes });
  totalBytes += bytes;
  evictIfNeeded();
}

/** 시험 전용: 캐시를 비우고 계정을 되돌린다. */
export function resetBodyCacheForTests(): { entries: number; bytes: number } {
  const stats = { entries: cache.size, bytes: totalBytes };
  cache.clear();
  totalBytes = 0;
  pending = new WeakMap();
  return stats;
}

/** 시험 전용: 현재 계정 상태. */
export function bodyCacheStats(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes: totalBytes };
}

export function cachedArtifactText(client: ArtifactReader, artifactId: string, mode: "peek" | "touch"): string | undefined {
  if (!clientIds.has(client)) return undefined;
  const key = cacheKey(client, artifactId);
  const hit = cache.get(key);
  if (hit && mode === "touch") {
    // 접근 순서 갱신(LRU).
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit?.text;
}

/**
 * artifact 본문 전문을 읽는다(페이지네이션 합침). 캐시 히트면 read를
 * 생략한다. 읽기 실패는 호출부가 영역 오류로 표시할 수 있게 그대로
 * 던진다 — 캐시에 오류를 저장하지 않는다(다음 시도에서 다시 읽는다).
 */
export async function readArtifactText(
  client: ArtifactReader,
  artifactId: string,
  byteLength: number,
): Promise<string> {
  const hit = cachedArtifactText(client, artifactId, "touch");
  if (hit !== undefined) return hit;
  const key = cacheKey(client, artifactId);
  // 결정 배너와 패널이 같은 본문을 열면 마지막 페이지까지 한 번만 읽는다.
  let reads = pending.get(client);
  if (!reads) {
    reads = new Map();
    pending.set(client, reads);
  }
  const existing = reads.get(key);
  if (existing) return existing;
  const current = () => pending.get(client) === reads;
  const request = readPages(client, artifactId, byteLength, current);
  reads.set(key, request);
  try {
    const text = await request;
    if (current()) store(key, text);
    return text;
  } finally {
    reads.delete(key);
  }
}

async function readPages(client: ArtifactReader, artifactId: string, byteLength: number, current: () => boolean): Promise<string> {
  let offset = 0;
  let text = "";
  const decoder = new TextDecoder();
  for (;;) {
    const page = await client.artifactRead({ artifact_id: artifactId, offset: String(offset), max_bytes: 4096 });
    if (!current()) throw new Error("Connection changed while reading artifact");
    const nextOffset = Number(page.next_offset);
    const bytes = base64ToBytes(page.data_b64);
    if (!Number.isSafeInteger(nextOffset) || nextOffset !== offset + bytes.byteLength || (!page.complete && nextOffset === offset)) {
      throw new Error("Artifact cursor does not match the received bytes");
    }
    if (byteLength > 0 && (nextOffset > byteLength || (page.complete && nextOffset < byteLength))) {
      throw new Error("Artifact length does not match its metadata");
    }
    text += decoder.decode(bytes, { stream: true });
    offset = nextOffset;
    if (page.complete || (byteLength > 0 && offset >= byteLength)) break;
  }
  return text + decoder.decode();
}
