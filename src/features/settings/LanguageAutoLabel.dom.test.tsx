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
import { createI18nStore, resolveLanguage, t, translate, useI18nStore } from "../../i18n";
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
  it("기본값으로 되돌리면 선택란에 초점이 돌아오는 순간 이미 자동 언어가 선택되어 있다", async () => {
    systemLanguages(["en-US"]);
    useI18nStore.setState({ language: "ko" });
    await autoLabel();
    const row = container!.querySelector('[data-setting-id="language"]')!;
    const select = row.querySelector("select")!;
    const reset = row.querySelector<HTMLButtonElement>(".setting-reset")!;
    reset.focus();
    const valuesAtFocus: string[] = [];
    select.addEventListener("focus", () => valuesAtFocus.push(select.value));
    act(() => reset.click());
    expect(document.activeElement).toBe(select);
    expect(select.value).toBe("auto");
    expect(valuesAtFocus).toEqual(["auto"]);
  });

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

  it("자동 모드에서 시스템 언어가 바뀌면 열린 설정과 새 메시지가 새로고침 없이 같은 언어로 바뀐다", async () => {
    systemLanguages(["ko-KR"]);
    useI18nStore.getState().setLanguage(null);
    expect(await autoLabel()).toBe("자동 (한국어)");
    const row = container!.querySelector('[data-setting-id="language"]')!;
    const select = row.querySelector("select")!;
    systemLanguages(["fr-FR", "en-US"]);
    act(() => { window.dispatchEvent(new Event("languagechange")); });

    expect(t("settings.item.language.label")).toBe("Language");
    expect(row.querySelector("label")?.textContent).toBe(t("settings.item.language.label"));
    expect(select.value).toBe("auto");
    expect(select.querySelector('[value="auto"]')?.textContent).toBe("Automatic (English)");
    expect(createI18nStore(localStorage).getState().language).toBeNull();
  });

  it("직접 고른 언어는 시스템 언어 변경과 저장소 재로드 뒤에도 유지하고 자동 선택지만 갱신한다", async () => {
    systemLanguages(["ko-KR"]);
    useI18nStore.getState().setLanguage(null);
    await autoLabel();
    const row = container!.querySelector('[data-setting-id="language"]')!;
    const select = row.querySelector("select")!;
    const choose = (value: string) => act(() => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    choose("en");
    expect(row.querySelector("label")?.textContent).toBe("Language");
    expect(select.querySelector('[value="auto"]')?.textContent).toBe("Automatic (한국어)");
    systemLanguages(["en-GB"]);
    act(() => { window.dispatchEvent(new Event("languagechange")); });
    expect(select.querySelector('[value="auto"]')?.textContent).toBe("Automatic (English)");
    systemLanguages(["ko-KR"]);
    act(() => { window.dispatchEvent(new Event("languagechange")); });
    expect(select.value).toBe("en");
    expect(row.querySelector("label")?.textContent).toBe("Language");
    const restored = createI18nStore(localStorage).getState().language;
    expect(restored).toBe("en");
    expect(translate(resolveLanguage(restored), "settings.item.language.label")).toBe(row.querySelector("label")?.textContent);

    choose("auto");
    expect(row.querySelector("label")?.textContent).toBe("언어");
    expect(createI18nStore(localStorage).getState().language).toBeNull();
  });
});
