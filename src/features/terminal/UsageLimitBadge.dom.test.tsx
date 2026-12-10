import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { formatDuration } from "../schedule/scheduleText";
import { UsageLimitBadge } from "./UsageLimitBadge";

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2026-12-10T00:00:00Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** What a screen reader reads from the element's content: text outside aria-hidden subtrees. */
function spokenText(node: Node): string {
  if (node instanceof Element && node.getAttribute("aria-hidden") === "true") return "";
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  return Array.from(node.childNodes, spokenText).join("");
}

describe("UsageLimitBadge", () => {
  // The hourglass is decoration: sighted users still see it, a screen reader
  // hears the time and the action instead of "hourglass not done" first.
  it("keeps the hourglass visible but out of the spoken name", () => {
    const twoHours = 2 * 3_600_000;
    act(() => root.render(<UsageLimitBadge resetsAtMs={Date.now() + twoHours} variant="pane" onHandoff={() => {}} />));
    const button = host.querySelector("button")!;
    const label = formatDuration(twoHours, t);
    expect(button.textContent).toBe(`⏳ ${label} · ${t("handoff.title")}`);
    expect(spokenText(button).trim()).toBe(`${label} · ${t("handoff.title")}`);
    expect(button.title).toBe(t("app.usageLimitBadge"));

    act(() => root.render(<UsageLimitBadge resetsAtMs={null} variant="tab" />));
    const badge = host.querySelector(".tab-badge-usage-limit")!;
    expect(badge.textContent).toBe(`⏳ ${t("app.usageLimitNoReset")}`);
    expect(spokenText(badge).trim()).toBe(t("app.usageLimitNoReset"));
  });
});
