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

it("빠른 시작의 짧은 경고와 전체 설정의 자세한 설명을 항상 표시하고 연결한다", () => {
  const text = t("settings.item.claudeFullAutonomy.description");

  const compact = render(false);
  expect(compact.note?.textContent).toBe(t("settings.item.claudeFullAutonomy.compact"));
  expect(compact.note?.hidden).toBe(false);
  expect(compact.label.hasAttribute("title")).toBe(false);

  const full = render(true);
  expect(full.note?.textContent).toBe(text);
  expect(full.note?.hidden).toBe(false);
  // 설명이 보이면 같은 글을 툴팁으로 겹쳐 띄우지 않는다.
  expect(full.label.hasAttribute("title")).toBe(false);
});
