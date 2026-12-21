import { expect, it } from "vitest";
import { findUrls, sanitizeUrl } from "./linkOpener";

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

const PIECES = [
  "https://", "http://", "HTTPS://", "javascript:", "data:", "file:", "ftp://", "//", "\\",
  "example.com", "a.b/c?d=1#e", "user:pass@", "@", ":", "exa mple.com", "localhost:3000", "[::1]:8443",
  " ", "\t", "\n", "\u0000", "\u007f", " ", "..", "%2e", "(x)", "한국어",
];
const INSERTS = ["/", " ", "\t", "\n", "\r", "\u0000", "\u000b", "\u2028", "\\", "@", ":", "j", "s", "%", "[", "]", "<", ">", "\"", "'"];
const SCHEMES = ["http:", "https:"];

function randomString(r: () => number): string {
  let text = "";
  for (let left = r() % 8; left > 0; left--) text += PIECES[r() % PIECES.length];
  return text;
}

/** One to three edits at random offsets: insert, delete, replace, or add any BMP character. */
function mutate(text: string, r: () => number): string {
  for (let left = 1 + r() % 3; left > 0; left--) {
    const at = r() % (text.length + 1);
    const insert = r() % 5 ? INSERTS[r() % INSERTS.length] : String.fromCharCode(r() % 0x3000);
    switch (r() % 3) {
      case 0: text = text.slice(0, at) + insert + text.slice(at); break;
      case 1: text = text.slice(0, at) + text.slice(at + 1); break;
      default: text = text.slice(0, at) + insert + text.slice(at + 1);
    }
  }
  return text;
}

const httpOnly = (url: string) => expect(SCHEMES).toContain(new URL(url).protocol);

it("sanitizeUrl returns only an http or https address, whatever it is given", () => {
  const r = prng(0x1a2b3c4d);
  let returned = 0;
  for (let i = 0; i < 20_000; i++) {
    const safe = sanitizeUrl(i % 2 ? mutate(randomString(r), r) : randomString(r));
    if (safe === null) continue;
    returned++;
    httpOnly(safe);
    // Its own output is a fixed point: showing it again never changes the destination.
    expect(sanitizeUrl(safe)).toBe(safe);
  }
  // The generator reaches the accepting path, so the loop above checked real URLs.
  expect(returned).toBeGreaterThan(500);
});

it("every link findUrls offers is an http or https sanitizeUrl result inside the text", () => {
  const r = prng(0x5eed1234);
  let found = 0;
  for (let i = 0; i < 20_000; i++) {
    const text = i % 2 ? mutate(randomString(r), r) : randomString(r);
    for (const { start, end, url } of findUrls(text)) {
      found++;
      httpOnly(url);
      expect(sanitizeUrl(url)).toBe(url);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeLessThanOrEqual(text.length);
      expect(start).toBeLessThan(end);
    }
  }
  expect(found).toBeGreaterThan(500);
});

it("addresses that only look like links never become clickable", () => {
  for (const text of [
    "javascript:alert(1)", "JAVASCRIPT:alert(1)", " data:text/html,x", "file:///etc/passwd", "ftp://example.com/x",
    "vbscript:x", "https://", "http://exa mple.com", "https://[::1", "java\tscript:alert(1)", " javascript:alert(1)",
    "jav\u0000ascript:alert(1)", "https:\\\\example.com", "//example.com/x",
  ]) {
    expect(sanitizeUrl(text)).toBeNull();
    expect(findUrls(text).map(link => link.url).every(url => SCHEMES.includes(new URL(url).protocol))).toBe(true);
  }
});
