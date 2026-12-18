/**
 * 클립보드 이미지 → 임시 파일 경로 붙여넣기.
 *
 * 터미널은 그림을 받을 수 없지만 여기서 도는 것들(Claude Code·Codex·
 * opencode)은 전부 "경로"는 읽는다. 그래서 클립보드에 그림만 있으면 앱이
 * 임시 파일로 떨구고 그 경로를 붙여넣는다 — 스크린샷을 찍어 바로 Ctrl+Shift+V
 * 하면 에이전트가 읽을 수 있는 상태가 된다.
 *
 * 글과 그림이 함께 있으면(브라우저에서 복사할 때 흔하다) 글이 이긴다.
 * 터미널에 붙여넣기는 원래 글을 넣는 동작이고, 그림은 글이 없을 때의
 * 대안이어야 놀랍지 않다.
 *
 * 상한은 Rust 쪽 `MAX_IMAGE_BYTES`(bridge/paste_image.rs)와 같은 값이다.
 */

/** 임시 파일로 떨굴 수 있는 그림 형식 — 확장자는 Rust의 허용 목록과 같다. */
const IMAGE_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/bmp", "bmp"],
]);

/** 클립보드가 여러 형식을 함께 들고 있을 때의 선호 순서(무손실·널리 읽힘 순). */
const PREFERRED_TYPES: readonly string[] = ["image/png", "image/webp", "image/jpeg", "image/gif", "image/bmp"];

/** 32 MiB — 붙여넣기 한 번이 임시 폴더를 채우지 않게 하는 선. */
export const PASTE_IMAGE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * 붙여넣을 그림 하나 — Blob·File이 그대로 들어맞는 최소 모양이다. 시험이
 * 진짜 Blob 없이도 controller를 돌릴 수 있게 구조로만 요구한다.
 */
export interface PasteImageSource {
  readonly type: string;
  readonly size?: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** MIME → 확장자(모르는 형식이면 null). 매개변수(`image/png;foo`)는 떼어 낸다. */
export function imageExtension(mime: string): string | null {
  const base = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.get(base) ?? null;
}

/** 이 형식 목록에서 쓸 만한 그림 하나(없으면 null). */
export function pickImageType(types: readonly string[]): string | null {
  // 우선순위만 기본 MIME으로 비교하고 getType에는 클립보드가 제공한 이름을 넘긴다.
  const available = types.map((type) => type.split(";", 1)[0]?.trim().toLowerCase() ?? "");
  for (const preferred of PREFERRED_TYPES) {
    const index = available.indexOf(preferred);
    if (index !== -1) return types[index]!;
  }
  return null;
}

/** 붙여넣기 이벤트가 실어 온 글(공백뿐이어도 글은 글이다 — 그림보다 우선). */
export function pastedText(data: DataTransfer | null | undefined): string | DataTransferItem {
  if (!data) return "";
  const plain = data.getData("text/plain");
  if (plain) return plain;
  // getData는 매개변수가 붙은 형식을 text/plain으로 정규화해 원본 항목을 놓칠 수 있다.
  return Array.from(data.items ?? []).find(item =>
    item.kind === "string" && /^text\/plain\s*;/i.test(item.type)) ?? "";
}

/**
 * 붙여넣기·드롭 이벤트에서 그림 파일 하나. `items`가 없는 엔진을 위해
 * `files`로도 한 번 더 찾는다.
 */
export function imageFileOf(data: DataTransfer | null | undefined): File | null {
  if (!data) return null;
  let firstUnsupported: File | null = null;
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file" || imageExtension(item.type) === null) continue;
    let file: File | null;
    try {
      file = item.getAsFile();
    } catch {
      continue;
    }
    if (!file) continue;
    // 실제 저장은 File.type으로 결정된다. 항목 형식과 다르면 다음 후보를 먼저 본다.
    if (imageExtension(file.type) !== null) return file;
    firstUnsupported ??= file;
  }
  for (const file of Array.from(data.files ?? [])) {
    if (imageExtension(file.type) !== null) return file;
  }
  // 다른 후보가 없으면 기존처럼 반환해 호출자의 실패 처리 경로를 유지한다.
  return firstUnsupported;
}

export function bytesToBase64(bytes: Uint8Array): string {
  // 큰 이미지를 중간 문자열로 펼치지 않고 현재 뷰만 직접 인코딩한다.
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === "function") return native.call(bytes);

  // 구형 웹뷰에서는 3바이트의 배수로 나눠 마지막 조각에만 패딩이 붙게 한다.
  const chunkSize = 24 * 1024;
  let encoded = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    encoded += btoa(String.fromCharCode(...chunk));
  }
  return encoded;
}
