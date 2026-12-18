/**
 * 설정 행의 "기본값으로" 단추는 누르는 순간 사라진다(changed가 false가 된다).
 * 예전에는 포커스가 body로 떨어져, 키보드 사용자가 페이지 처음부터 다시 탭해야 했다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useI18nStore } from "../../i18n";
import { SettingRow } from "./controls";
import type { SettingsItemDef } from "./schema";

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  return () => {
    host.remove();
    vi.unstubAllGlobals();
  };
});

const item: SettingsItemDef = {
  id: "demo",
  group: "general",
  labelKey: "settings.resetItem",
  descriptionKey: "settings.resetItem",
};

it("기본값으로 누르면 단추는 사라지고 포커스는 그 행의 컨트롤로 간다", () => {
  function Harness() {
    const [value, setValue] = useState("custom");
    return (
      <SettingRow item={item} changed={value !== "default"} onReset={() => setValue("default")}>
        {(id) => <input id={id} value={value} onChange={(event) => setValue(event.target.value)} />}
      </SettingRow>
    );
  }
  act(() => root.render(<Harness />));
  const reset = host.querySelector<HTMLButtonElement>(".setting-reset")!;
  act(() => reset.focus());
  expect(document.activeElement).toBe(reset);
  act(() => reset.click());
  expect(host.querySelector(".setting-reset")).toBeNull();
  expect(document.activeElement).toBe(host.querySelector("input"));
});

afterEach(() => {
  useI18nStore.setState({ language: null });
});

// 접근 이름(aria-label)이 낭독기가 읽는 문장이다 — 조사 격식 "을(를)"을 글자 그대로 읽지 않게 한다.
it.each([
  ["settings.item.fontSize.label", "를"], // 모음으로 끝나는 이름
  ["settings.item.cursorStyle.label", "을"], // 자음으로 끝나는 이름
] as const)("되돌리기 단추의 접근 이름은 설정 이름(%s)에 맞는 조사로 읽는다", (labelKey, particle) => {
  useI18nStore.setState({ language: "ko" });
  act(() => root.render(
    <SettingRow item={{ ...item, labelKey }} changed onReset={() => undefined}>
      {(id) => <input id={id} />}
    </SettingRow>,
  ));
  const label = host.querySelector("label")!.textContent;
  expect(host.querySelector(".setting-reset")?.getAttribute("aria-label"))
    .toBe(`${label}${particle} 기본값으로 되돌리기`);
});

it("되돌리기 단추의 접근 이름은 영어에서도 설정 이름을 넣어 읽는다", () => {
  useI18nStore.setState({ language: "en" });
  act(() => root.render(
    <SettingRow item={{ ...item, labelKey: "settings.item.fontSize.label" }} changed onReset={() => undefined}>
      {(id) => <input id={id} />}
    </SettingRow>,
  ));
  expect(host.querySelector(".setting-reset")?.getAttribute("aria-label"))
    .toBe("Reset Default font size to its default");
});
