import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

const html = readFileSync("public/update-check.html", "utf8");
const endpoint = "https://api.github.com/repos/sh2orc/iyagi-term/releases/latest";

async function openCheck(version = "0.1.9", language = "ko") {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language } }));
  history.replaceState(null, "", "/update-check.html?version=" + encodeURIComponent(version));
  document.body.innerHTML = html.split("<body>")[1].split("</body>")[0];
  await import("../public/update-check.js");
  const button = document.querySelector("button")!;
  const result = document.querySelector('[role="status"]')!;
  const latest = document.querySelector("#latest")!;
  return { fetch, button, result, latest };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("opens without a request and checks only release metadata once per click while pending", async () => {
  const { fetch, button, result, latest } = await openCheck();
  expect(fetch).not.toHaveBeenCalled();
  expect(document.querySelector("#current")?.textContent).toBe("0.1.9");
  expect(button.textContent).toBe("업데이트 확인");
  fetch.mockResolvedValue(Response.json({ tag_name: "v0.1.10", assets: [{ browser_download_url: "unused" }] }));
  button.click();
  button.click();
  expect(button.disabled).toBe(true);
  expect(result.textContent).toBe("확인 중…");
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(latest.textContent).toBe("0.1.10");
  expect(result.textContent).toBe("새 버전이 있습니다.");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({
    credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
  }));
});

it.each([
  ["1.2.3+build.9", "You’re up to date."],
  ["1.2.3-beta.4", "A newer release is available."],
  ["1.10.0", "Your version is ahead of the latest release."],
])("compares %s with the latest stable release", async (current, message) => {
  const { fetch, button, result } = await openCheck(current, "en");
  fetch.mockResolvedValue(Response.json({ tag_name: "v1.2.3" }));
  button.click();
  await vi.waitFor(() => expect(result.textContent).toBe(message));
});

it("shows failures without losing the current version and allows a retry", async () => {
  const { fetch, button, result, latest } = await openCheck();
  fetch.mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ tag_name: "invalid" }))
    .mockResolvedValueOnce(Response.json({ tag_name: "0.1.9" }));
  for (const message of ["네트워크", "HTTP 403", "읽을 수 없습니다", "최신 버전"]) {
    button.click();
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(result.textContent).toContain(message);
    expect(document.querySelector("#current")?.textContent).toBe("0.1.9");
    expect(latest.textContent).toBe(message === "최신 버전" ? "0.1.9" : "—");
  }
});

it("ends a stalled check and re-enables the button", async () => {
  vi.useFakeTimers();
  const { fetch, button, result } = await openCheck();
  fetch.mockImplementation((_url, { signal }) => new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(new Error("timeout")))));
  button.click();
  await vi.advanceTimersByTimeAsync(10000);
  expect(result.textContent).toContain("네트워크");
  expect(button.disabled).toBe(false);
});
