import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { AutonomyToggle } from "./AutonomyToggle";

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(description: boolean) {
  act(() => root.render(<AutonomyToggle kind="claude" description={description} />));
  const input = host.querySelector("input")!;
  const note = document.getElementById(input.getAttribute("aria-describedby") ?? "");
  return { input, note, label: host.querySelector("label")! };
}

it("설명을 펼치지 않는 빠른 시작 카드에서도 무엇을 건너뛰는지 툴팁과 접근성 설명으로 알린다", () => {
  const text = t("settings.item.claudeFullAutonomy.description");

  const compact = render(false);
  expect(compact.note?.textContent).toBe(text);
  expect(compact.note?.hidden).toBe(true);
  expect(compact.label.title).toBe(text);

  const full = render(true);
  expect(full.note?.textContent).toBe(text);
  expect(full.note?.hidden).toBe(false);
  // 설명이 보이면 같은 글을 툴팁으로 겹쳐 띄우지 않는다.
  expect(full.label.hasAttribute("title")).toBe(false);
});
