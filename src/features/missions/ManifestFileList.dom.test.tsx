import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANIFEST_VISIBLE_LIMIT, type ManifestEntry } from "./manifest";
import { ManifestFileList } from "./ManifestFileList";

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("ManifestFileList", () => {
  // Each "show more" lands on the first newly shown file, so the last batch
  // (which removes the button) does not drop keyboard focus to the page.
  it("moves focus to the first newly shown file on every reveal", () => {
    const total = MANIFEST_VISIBLE_LIMIT * 2 + 5;
    const entries: ManifestEntry[] = Array.from({ length: total }, (_, i) => ({ path: `f${i}.ts`, change: "modified", bytes: null }));
    act(() => root.render(<ManifestFileList entries={entries}>{(entry) => <li key={entry.path}>{entry.path}</li>}</ManifestFileList>));
    const items = () => [...host.querySelectorAll("li")];
    expect(items()).toHaveLength(MANIFEST_VISIBLE_LIMIT);
    expect(document.activeElement).toBe(document.body);

    act(() => host.querySelector("button")!.click());
    expect(items()).toHaveLength(MANIFEST_VISIBLE_LIMIT * 2);
    expect(document.activeElement).toBe(items()[MANIFEST_VISIBLE_LIMIT]);

    act(() => host.querySelector("button")!.click());
    expect(items()).toHaveLength(total);
    expect(host.querySelector("button")).toBeNull();
    expect(document.activeElement?.textContent).toBe(`f${MANIFEST_VISIBLE_LIMIT * 2}.ts`);
  });
});
