import { expect, it } from "vitest";
import { findUrls } from "./linkOpener";

it("excludes surrounding square brackets and retains links that follow immediately", () => {
  const text = "[https://example.com/docs]https://example.org/next";
  const links = findUrls(text);
  expect(links.map(({ start, end }) => text.slice(start, end))).toEqual([
    "https://example.com/docs",
    "https://example.org/next",
  ]);
  expect(links.map((link) => link.url)).toEqual([
    "https://example.com/docs",
    "https://example.org/next",
  ]);
});

it("preserves paired brackets in IPv6 hosts and paths, and existing parenthesis handling", () => {
  const text = "[http://[::1]:3000/a[b](c)] (https://example.com/x(y))";
  const links = findUrls(text);
  expect(links.map(({ start, end }) => text.slice(start, end))).toEqual([
    "http://[::1]:3000/a[b](c)",
    "https://example.com/x(y)",
  ]);
  expect(links[0].url).toBe("http://[::1]:3000/a[b](c)");
});
