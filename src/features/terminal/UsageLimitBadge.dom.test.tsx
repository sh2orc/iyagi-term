import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { formatDuration } from "../schedule/scheduleText";
import { UsageLimitBadge } from "./UsageLimitBadge";
import { USAGE_LIMIT_EXPIRY_GRACE_MS } from "./agentUsage";
import { NOW_TICK_MS } from "./lastOutput";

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
  it("탭에 남은 시간의 의미를 제공하고 한도가 풀리면 안내를 제거한다", () => {
    const remaining = 2 * 3_600_000;
    act(() => root.render(<UsageLimitBadge variant="tab" resetsAtMs={Date.now() + remaining} />));
    const badge = host.querySelector(".tab-badge-usage-limit")!;
    expect(badge.getAttribute("role")).toBe("img");
    expect(badge.getAttribute("aria-label")).toBe(`${t("app.usageLimitBadge")} ${formatDuration(remaining, t)}`);
    expect(badge.textContent).toBe(`⏳ ${formatDuration(remaining, t)}`);
    act(() => root.render(<UsageLimitBadge variant="tab" resetsAtMs={undefined} />));
    expect(host.childElementCount).toBe(0);
  });

  it("리셋 시각부터 유예가 끝날 때까지 0초 대신 예정 시각이 지났음을 알린다", () => {
    const reset = Date.now() + NOW_TICK_MS;
    act(() => root.render(<UsageLimitBadge resetsAtMs={reset} variant="pane" onHandoff={() => {}} />));
    expect(host.textContent).toContain(formatDuration(NOW_TICK_MS, t));
    act(() => { vi.advanceTimersByTime(NOW_TICK_MS); });
    const button = host.querySelector("button")!;
    expect(button.textContent).not.toContain(formatDuration(0, t));
    const elapsed = t("app.usageLimitResetPassed");
    expect(button.textContent).toContain(elapsed);
    expect(button.title).toBe(elapsed);
    expect(button.getAttribute("aria-label")).toBe(`${elapsed} · ${t("handoff.title")}`);
    act(() => root.render(<UsageLimitBadge resetsAtMs={reset} variant="tab" />));
    act(() => { vi.advanceTimersByTime(USAGE_LIMIT_EXPIRY_GRACE_MS); });
    expect(host.querySelector(".tab-badge-usage-limit")?.getAttribute("title")).toBe(elapsed);
    act(() => { vi.advanceTimersByTime(NOW_TICK_MS); });
    expect(host.textContent).toBe("");
  });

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

  it("names the limit and remaining time for the handoff button", () => {
    const remaining = 2 * 3_600_000;
    const handoff = vi.fn();
    act(() => root.render(<UsageLimitBadge resetsAtMs={Date.now() + remaining} variant="pane" onHandoff={handoff} />));
    const button = host.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe(
      `${t("app.usageLimitBadge")} ${formatDuration(remaining, t)} · ${t("handoff.title")}`,
    );
    act(() => button.click());
    expect(handoff).toHaveBeenCalledOnce();

    act(() => root.render(<UsageLimitBadge resetsAtMs={null} variant="pane" onHandoff={handoff} />));
    expect(host.querySelector("button")!.getAttribute("aria-label")).toBe(
      `${t("app.usageLimitNoReset")} · ${t("handoff.title")}`,
    );
  });
});
