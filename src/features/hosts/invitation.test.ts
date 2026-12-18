import { expect, it, vi } from "vitest";
import { invitationText, parseInvitation, readInvitationClipboard } from "./invitation";

const host_id = "ab12".repeat(16);
const offer = { host_id, host_name: "server", listen: "", code: "ABCDEF23", expires_at_ms: 1800000000000 };

it.each(["100.64.7.10:47391", "[fd7a:115c:a1e0::1]:4567", "127.0.0.1:12345", "[::1]:4321"])(
  "uses the actual listener %s and accepts the CLI result without trusting a display name",
  (address) => {
    const invite = invitationText(offer, address);
    const expected = { host_id, direct_addr: address, pairing_code: offer.code, expires_at_ms: offer.expires_at_ms };
    expect(parseInvitation(`  ${invite}\n`)).toEqual(expected);
    expect(parseInvitation(JSON.stringify({ ...offer, invite, listen: address }, null, 2))).toEqual(expected);
    expect(parseInvitation(JSON.stringify({ ...offer, listen: address }))).toEqual(expected);
  },
);

it.each(["", "127.0.0.1:0", "100.64.1.1:65536", "100.63.1.1:23", "100.128.1.1:23", "100.70.1.256:23",
  "192.168.0.1:443", "example.com:443", "[fd7a:115c:a1e0:::1]:443", "[2001:db8::1]:443"])(
  "rejects an unusable or disallowed socket %s",
  (address) => expect(parseInvitation(invitationText(offer, address))).toBeNull(),
);

it("prefers a text invitation across clipboard items before trying to decode an image", async () => {
  const imageGetType = vi.fn();
  const text = invitationText({ ...offer, expires_at_ms: Date.now() + 60_000 }, "127.0.0.1:12345");
  const expired = invitationText({ ...offer, expires_at_ms: Date.now() - 1000 }, "127.0.0.1:54321");
  vi.stubGlobal("navigator", { clipboard: { read: async () => [
    { types: ["image/png"], getType: imageGetType },
    { types: ["text/plain"], getType: async () => new Blob([expired], { type: "text/plain" }) },
    { types: ["text/plain"], getType: async () => new Blob([text], { type: "text/plain" }) },
  ] } });
  try {
    await expect(readInvitationClipboard()).resolves.toBe(text);
    expect(imageGetType).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("rejects partial, malformed and unrecognized invitations", () => {
  const invite = invitationText(offer, "100.64.0.2:47391");
  for (const invalid of [
    offer.code, "{}", "{", invite + "/extra", invite.replace("IYAGI1", "IYAGI2"),
    invite.replace(offer.code, "00000000"), invite.replace(host_id.toUpperCase(), "local"),
    invite.replace(String(offer.expires_at_ms), "NaN"), JSON.stringify({ ...offer, listen: 42 }),
  ]) expect(parseInvitation(invalid)).toBeNull();
});
