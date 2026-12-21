import { expect, it } from "vitest";
import { allowedAddress, parseInvitation } from "./invitation";

// xorshift32 with a fixed seed, so a failure replays.
function prng(seed: number): () => number {
  let x = seed >>> 0 || 0x9e3779b9;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x >>> 0;
  };
}

const HEX = "0123456789abcdefABCDEF";
const CODE = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567abcdefghijklmnopqrstuvwxyz";
const EDITS = ["/", " ", "\t", "\n", "\r", "\u0000", "\\", "{", "}", "\"", ":", "@", "[", "]", "%", "g", "G", "0", "-", "+", ".", "é"];

function pick(r: () => number, alphabet: string, length: number): string {
  let text = "";
  while (text.length < length) text += alphabet[r() % alphabet.length];
  return text;
}

/** A valid invitation in both spellings. Loopback or Tailscale addresses only, mixed case. */
function invitation(r: () => number) {
  const hostId = pick(r, HEX, 64);
  const code = pick(r, CODE, 8);
  const port = 1 + r() % 65535;
  const kind = r() % 4;
  const listen = kind === 0 ? `127.0.0.1:${port}`
    : kind === 1 ? `100.${64 + r() % 64}.${r() % 256}.${r() % 256}:${port}`
    : kind === 2 ? `[::1]:${port}`
    : `[fd7a:115c:a1e0::${r() % 10000}]:${port}`;
  const end = String(1_700_000_000_000 + r() % 100_000_000);
  return {
    expected: { host_id: hostId.toLowerCase(), direct_addr: listen.toLowerCase(), pairing_code: code.toUpperCase(), expires_at_ms: Number(end) },
    text: `IYAGI1/${hostId}/${listen}/${code}/${end}`,
    json: JSON.stringify({ host_id: hostId, listen, code, expires_at_ms: Number(end) }),
  };
}

/** One to three edits at random offsets: insert, delete or replace. */
function mutate(text: string, r: () => number): string {
  for (let left = 1 + r() % 3; left > 0; left--) {
    const at = r() % (text.length + 1);
    const edit = EDITS[r() % EDITS.length];
    switch (r() % 3) {
      case 0: text = text.slice(0, at) + edit + text.slice(at); break;
      case 1: text = text.slice(0, at) + text.slice(at + 1); break;
      default: text = text.slice(0, at) + edit + text.slice(at + 1);
    }
  }
  return text;
}

/** Whatever comes back names a real host on a loopback or Tailscale address with a well-formed code. */
function expectWellFormed(parsed: ReturnType<typeof parseInvitation>): void {
  if (parsed === null) return;
  expect(allowedAddress(parsed.direct_addr)).toBe(true);
  expect(parsed.direct_addr).toBe(parsed.direct_addr.toLowerCase());
  expect(/^[A-Z2-7]{8}$/.test(parsed.pairing_code)).toBe(true);
  expect(parsed.host_id).not.toBe("local");
  expect(/^[0-9a-f]{64}$/.test(parsed.host_id)).toBe(true);
  expect(Number.isSafeInteger(parsed.expires_at_ms) && parsed.expires_at_ms > 0).toBe(true);
}

it("a valid invitation parses to the same host, address, code and expiry in both spellings", () => {
  const r = prng(0x2b1d4e6f);
  for (let i = 0; i < 10_000; i++) {
    const { expected, text, json } = invitation(r);
    expect(parseInvitation(text)).toEqual(expected);
    expect(parseInvitation(json)).toEqual(expected);
    expect(parseInvitation(`  ${text}\n`)).toEqual(expected);
  }
});

it("an edited invitation is refused or still well formed", () => {
  const r = prng(0x7c3a9e15);
  let accepted = 0;
  for (let i = 0; i < 20_000; i++) {
    const { text, json } = invitation(r);
    const parsed = parseInvitation(mutate(i % 2 ? text : json, r));
    if (parsed !== null) accepted++;
    expectWellFormed(parsed);
  }
  // Most edits break the id, the address or the shape; the rest (a replaced hex digit,
  // a replaced code letter, surrounding whitespace) are still valid invitations.
  expect(accepted).toBeGreaterThan(200);
});

it("arbitrary text is refused or well formed, and never throws", () => {
  const r = prng(0x51ed3a2b);
  const pieces = ["IYAGI1", "/", "IYAGI2", "local", "{", "}", "\"host_id\":", ":", ",", "127.0.0.1:47391", "100.100.1.2:5", "[::1]:5",
    "ABCDEFGH", "1700000000000", " ", "\t", "\\", "\u0000", "%", "0", "a", "é"];
  for (let i = 0; i < 20_000; i++) {
    let text = "";
    for (let left = r() % 14; left > 0; left--) text += pieces[r() % pieces.length];
    expectWellFormed(parseInvitation(text));
    expectWellFormed(parseInvitation(text + "x".repeat(4096)));
  }
});

it.each([
  "10.0.0.1:47391", "192.168.1.2:47391", "100.63.255.255:1", "100.128.0.1:1", "0.0.0.0:1", "example.com:47391",
  "[2001:4860:4860::8888]:47391", "127.0.0.1:0", "127.0.0.1:65536", "0100.100.1.2:5", "host:47391", "127.0.0.1", "127.0.0.1:+5",
])("an invitation pointing at %s is refused", listen => {
  expect(parseInvitation(`IYAGI1/${"a".repeat(64)}/${listen}/ABCDEFGH/1700000000000`)).toBeNull();
});

it.each(["127.0.0.1:47391", "100.100.1.2:5", "[::1]:65535", "[fd7a:115c:a1e0::1]:5"])("an invitation pointing at %s is accepted", listen => {
  expect(parseInvitation(`IYAGI1/${"a".repeat(64)}/${listen}/ABCDEFGH/1700000000000`)?.direct_addr).toBe(listen.toLowerCase());
});

it("the local host and other versions are refused", () => {
  expect(parseInvitation("IYAGI1/local/127.0.0.1:5/ABCDEFGH/1700000000000")).toBeNull();
  expect(parseInvitation("IYAGI2/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/127.0.0.1:5/ABCDEFGH/1700000000000")).toBeNull();
  expect(parseInvitation("IYAGI1/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/127.0.0.1:5/ABCDEFGH/1700000000000/extra")).toBeNull();
});
