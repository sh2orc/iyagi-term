/**
 * 설정 행의 "기본값으로" 단추는 누르는 순간 사라진다(changed가 false가 된다).
 * 예전에는 포커스가 body로 떨어져, 키보드 사용자가 페이지 처음부터 다시 탭해야 했다.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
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
