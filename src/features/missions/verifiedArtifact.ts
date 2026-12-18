import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { DaemonClient } from "../daemon/client";
import { sha256HexAuto } from "../daemon/sha256";
import defaults from "../../../docs/orchestration/defaults.json";

/** Only expose complete, authenticated UTF-8 text. An excerpt cannot stand in for an instruction. */
export async function readVerifiedText(
  client: Pick<DaemonClient, "artifactRead">,
  ref: ArtifactRef,
  limit: number,
  signal?: AbortSignal,
): Promise<string> {
  const length = Number(ref.bytes);
  if (!Number.isSafeInteger(length) || length < 0 || length > limit || String(length) !== ref.bytes) {
    throw new Error("Invalid artifact length");
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const max = Math.min(defaults.artifact_chunk_bytes, Math.max(1, length - offset));
    const page = await client.artifactRead({ artifact_id: ref.id, offset: String(offset), max_bytes: max });
    signal?.throwIfAborted();
    if (page.data_b64.length > Math.ceil(max / 3) * 4) throw new Error("Oversized artifact page");
    const chunk = Uint8Array.from(atob(page.data_b64), c => c.charCodeAt(0));
    const next = offset + chunk.length;
    if (chunk.length > max || page.next_offset !== String(next) || next > length ||
      page.complete !== (next === length) || (!chunk.length && !page.complete)) {
      throw new Error("Invalid artifact cursor");
    }
    bytes.set(chunk, offset);
    if (page.complete) break;
    offset = next;
  }
  if (await sha256HexAuto(bytes) !== ref.sha256) throw new Error("Artifact hash mismatch");
  // 데몬의 String::from_utf8처럼 해시에 포함된 첫 U+FEFF도 본문으로 보존한다.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
