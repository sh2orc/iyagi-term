import type { PairingOffer } from "../daemon/client";

export interface Invitation {
  host_id: string;
  direct_addr: string;
  pairing_code: string;
  expires_at_ms: number;
}

// Older daemons only return the configured listen address (possibly empty or :0).
export function invitationText(offer: PairingOffer, bound: string): string {
  return offer.invite ?? `IYAGI1/${offer.host_id}/${bound}/${offer.code}/${offer.expires_at_ms}`.toUpperCase();
}

// Accept only literal socket addresses. The bridge independently validates the
// address range and verifies the peer's full public key before sending a code.
export function allowedAddress(address: string): boolean {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]):([1-9]\d{0,4})$/.exec(address);
  if (!match || Number(match[2]) > 65535) return false;
  const ip = match[1];
  if (ip.startsWith("[")) {
    try {
      const normalized = new URL(`http://${ip}/`).hostname;
      return normalized === "[::1]" || normalized.startsWith("[fd7a:115c:a1e0:");
    } catch {
      return false;
    }
  }
  const octets = ip.split(".").map(Number);
  return octets.join(".") === ip && octets.every((part) => part <= 255)
    && (octets[0] === 127 || (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127));
}

export function parseInvitation(input: string): Invitation | null {
  if (input.length > 4096) return null;
  const value = input.trim();
  let fields: unknown[];
  if (value.startsWith("{")) {
    // Accept the complete output of iyagi-termd remote pair, including older
    // versions with an explicit address. Never use a supplied display name.
    try {
      const offer = JSON.parse(value);
      fields = [offer.host_id, offer.listen, offer.code, offer.expires_at_ms];
    } catch {
      return null;
    }
  } else {
    const [version, id, address, code, end, ...extra] = value.split("/");
    if (version !== "IYAGI1" || extra.length || !/^\d{13}$/.test(end)) return null;
    fields = [id, address, code, Number(end)];
  }
  const [id, address, code, end] = fields;
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/i.test(id)
    || typeof address !== "string" || !allowedAddress(address.toLowerCase())
    || typeof code !== "string" || !/^[A-Z2-7]{8}$/i.test(code)
    || typeof end !== "number" || !Number.isSafeInteger(end) || end <= 0) return null;
  return { host_id: id.toLowerCase(), direct_addr: address.toLowerCase(), pairing_code: code.toUpperCase(), expires_at_ms: end };
}

export async function readInvitationImage(file: File): Promise<string> {
  // 파일 선택기가 MIME 유형을 비워 두면 실제 이미지 디코딩으로 판별한다.
  if (file.size > 20 * 1024 * 1024 || (file.type && !file.type.startsWith("image/"))) throw new Error("invalid image");
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const { default: jsQR } = await import("jsqr");
    const qr = jsQR(data, width, height, { inversionAttempts: "attemptBoth" });
    if (!qr) throw new Error("missing QR");
    return qr.data;
  } finally {
    bitmap.close();
  }
}

/** Prefer an unexpired text invitation over a QR image, ignoring image captions. */
export async function readInvitationClipboard(): Promise<string> {
  if (typeof navigator.clipboard?.read !== "function") return navigator.clipboard.readText();
  let items: ClipboardItems;
  try {
    items = await navigator.clipboard.read();
  } catch {
    return navigator.clipboard.readText();
  }
  let fallbackText: string | undefined;
  let expiredText: string | undefined;
  for (const item of items) {
    if (!item.types.includes("text/plain")) continue;
    let text: string;
    try {
      text = await (await item.getType("text/plain")).text();
    } catch {
      // 텍스트 형식만 읽지 못해도 다른 항목이나 같은 항목의 QR은 사용할 수 있다.
      continue;
    }
    const invite = parseInvitation(text);
    if (invite && invite.expires_at_ms > Date.now()) return text;
    if (invite) expiredText ??= text;
    else if (text.trim()) fallbackText ??= text;
  }
  const images = items.filter(item => item.types.includes("image/png"));
  if (!images.length && fallbackText && !expiredText) return fallbackText;
  return readInvitationImages(images, expiredText);
}

export async function readInvitationImages(images: readonly (File | ClipboardItem)[], expiredText?: string): Promise<string> {
  // 유효한 QR이 없으면 이미지 판독 오류보다 초대 만료 안내를 우선한다.
  let fallback = expiredText;
  for (const image of images) {
    try {
      const file = "getType" in image
        ? new File([await image.getType("image/png")], "qr.png", { type: "image/png" })
        : image;
      const text = await readInvitationImage(file);
      const invite = parseInvitation(text);
      if (invite && invite.expires_at_ms > Date.now()) return text;
      fallback ??= text;
    } catch {
      // 첫 이미지가 손상됐거나 QR이 없어도 다음 이미지에 초대가 있을 수 있다.
      continue;
    }
  }
  if (fallback !== undefined) return fallback;
  throw new Error("unsupported clipboard item");
}
