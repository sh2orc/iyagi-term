/**
 * 설정 → 일반 → 언어의 "자동" 선택지 — happy-dom(*.dom.test.tsx).
 *
 * 자동은 시스템 언어를 따르므로, 선택지에는 지금 고른 언어가 아니라 자동을 고르면
 * 쓰일 시스템 언어를 보인다(예전에는 한국어로 고정한 영어 시스템에서 "자동 (한국어)"를
 * 골라도 영어로 바뀌었다).
 */

import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useI18nStore } from "../../i18n";
import { GeneralPanel } from "./GeneralPanel";

let root: Root | null = null;
let container: HTMLElement | null = null;

function systemLanguages(languages: string[]): void {
  Object.defineProperty(window.navigator, "languages", { configurable: true, get: () => languages });
}

async function autoLabel(): Promise<string | null | undefined> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<GeneralPanel />);
  });
  return container.querySelector('[data-setting-id="language"] option[value="auto"]')?.textContent;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  delete (window.navigator as { languages?: unknown }).languages;
  useI18nStore.setState({ language: null });
});

describe("언어 자동 선택지", () => {
  it("고른 언어가 아니라 시스템 언어를 보인다", async () => {
    systemLanguages(["en-US"]);
    useI18nStore.setState({ language: "ko" });
    expect(await autoLabel()).toBe("자동 (English)");
  });

  it("자동일 때는 시스템 언어로 보인다", async () => {
    systemLanguages(["ko-KR"]);
    useI18nStore.setState({ language: null });
    expect(await autoLabel()).toBe("자동 (한국어)");
  });
});
