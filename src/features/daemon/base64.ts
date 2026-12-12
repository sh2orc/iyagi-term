/**
 * Base64 helpers that work in both the browser bundle and node (vitest).
 * Never used for anything security-relevant — transport encoding only.
 */

// 엔진 내장 코덱(WebKit·Chromium) — 터미널 출력이 청크마다 base64ToBytes를 지나므로 바이트 루프보다
// 10배 넘게 빠른 쪽을 먼저 쓴다(재측정: 64 KiB 0.12 → 0.008 ms). 없는 엔진(node 24 등)은 아래 루프로 간다.
type NativeDecoder = { fromBase64?: (text: string) => Uint8Array };
type NativeEncoder = Uint8Array & { toBase64?: () => string };

export function bytesToBase64(bytes: Uint8Array): string {
  const native = (bytes as NativeEncoder).toBase64;
  if (typeof native === "function") return native.call(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  if (typeof btoa === "function") return btoa(binary);
  const Buf = (globalThis as { Buffer?: { from(data: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (Buf) return Buf.from(bytes).toString("base64");
  throw new Error("no base64 encoder available");
}

export function base64ToBytes(text: string): Uint8Array {
  const native = (Uint8Array as NativeDecoder).fromBase64;
  if (typeof native === "function") return native.call(Uint8Array, text);
  if (typeof atob === "function") {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }
  const Buf = (globalThis as { Buffer?: { from(data: string, enc: string): Uint8Array } }).Buffer;
  if (Buf) {
    // Buffer silently accepts malformed input, unlike the browser decoders.
    // Reject it before terminal output can be silently truncated or changed.
    const normalized = text.replace(/[\t\n\f\r ]/g, "");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/.test(normalized)) {
      throw new Error("Invalid base64 input");
    }
    return new Uint8Array(Buf.from(normalized, "base64"));
  }
  throw new Error("no base64 decoder available");
}
