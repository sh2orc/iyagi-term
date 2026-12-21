import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { usePreferences } from "../../store/preferences";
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

it("빠른 시작에서 저장 실패를 알리고 다시 저장하면 선택한 권한을 유지하고 안내를 지운다", () => {
  const { input } = render(false);
  const initial = input.checked;
  const storage = localStorage;
  const write = vi.fn(storage.setItem.bind(storage)).mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  vi.stubGlobal("localStorage", { setItem: write });
  try {
    act(() => input.click());
    expect(input.checked).toBe(!initial);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(t("settings.saveQuota"));
    const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button')!;
    expect(retry.textContent).toBe(t("settings.retrySave"));
    act(() => retry.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(input.checked).toBe(!initial);
    const saved = JSON.parse(storage.getItem("iyagi.terminal-preferences.v1")!);
    expect(saved.state.claudeFullAutonomy).toBe(!initial);
  } finally {
    act(() => usePreferences.getState().setCliAutonomy("claude", initial));
  }
});

it("빠른 시작의 짧은 경고와 전체 설정의 자세한 설명을 항상 표시하고 연결한다", () => {
  const text = t("settings.item.claudeFullAutonomy.description");
  // 샌드박스가 꺼져 있을 때의 짧은 경고다 — 켜져 있으면 문구가 샌드박스를 말한다(아래 시험).
  const initialSandbox = usePreferences.getState().claudeSandbox;
  act(() => usePreferences.getState().setCliSandbox("claudeSandbox", false));
  try {
    const compact = render(false);
    expect(compact.note?.textContent).toBe(t("settings.item.claudeFullAutonomy.compact"));
    expect(compact.note?.hidden).toBe(false);
    expect(compact.label.hasAttribute("title")).toBe(false);
  } finally {
    act(() => usePreferences.getState().setCliSandbox("claudeSandbox", initialSandbox));
  }

  const full = render(true);
  expect(full.note?.textContent).toBe(text);
  expect(full.note?.hidden).toBe(false);
  // 설명이 보이면 같은 글을 툴팁으로 겹쳐 띄우지 않는다.
  expect(full.label.hasAttribute("title")).toBe(false);
});

it("전체 설정에서 샌드박스와 Codex 네트워크를 고르고, 짧은 경고는 에이전트가 도는 곳을 말한다", () => {
  const start = usePreferences.getState();
  const initial = { claudeSandbox: start.claudeSandbox, codexSandbox: start.codexSandbox, network: start.codexSandboxNetwork, codex: start.codexFullAutonomy };
  const set = (key: "claudeSandbox" | "codexSandbox" | "codexSandboxNetwork", value: boolean) =>
    act(() => usePreferences.getState().setCliSandbox(key, value));
  const inputs = () => [...host.querySelectorAll<HTMLInputElement>("input")];
  try {
    // 짧은 경고: 샌드박스 안인지, 아무 제한 없는지.
    set("claudeSandbox", true);
    act(() => root.render(<AutonomyToggle kind="claude" />));
    const compactNote = document.getElementById(inputs()[0].getAttribute("aria-describedby") ?? "")!;
    expect(compactNote.textContent).toBe(t("settings.item.claudeSandbox.compact"));
    set("claudeSandbox", false);
    expect(compactNote.textContent).toBe(t("settings.item.claudeFullAutonomy.compact"));

    // 전체 설정: 샌드박스 한 줄이 켜져 있고, 끄고 나서도 다시 켤 수 있게 남는다.
    set("claudeSandbox", true);
    act(() => root.render(<AutonomyToggle kind="claude" description />));
    expect(inputs()).toHaveLength(2);
    expect(inputs()[1].checked).toBe(true);
    expect(host.querySelector('[data-setting-id="claudeSandbox"]')).not.toBeNull();
    act(() => inputs()[1].click());
    expect(usePreferences.getState().claudeSandbox).toBe(false);
    expect(inputs()).toHaveLength(2);
    expect(inputs()[1].checked).toBe(false);

    // Codex: 네트워크는 샌드박스가 켜져 있을 때만 고른다.
    set("codexSandbox", true);
    act(() => root.render(<AutonomyToggle kind="codex" description />));
    expect(inputs()).toHaveLength(3);
    const network = host.querySelector<HTMLInputElement>('[data-setting-id="codexSandboxNetwork"] input')!;
    act(() => network.click());
    expect(usePreferences.getState().codexSandboxNetwork).toBe(!initial.network);
    set("codexSandbox", false);
    expect(inputs()).toHaveLength(2);
    expect(host.querySelector('[data-setting-id="codexSandboxNetwork"]')).toBeNull();
    // 자율 권한이 꺼지면 샌드박스 줄도 필요 없다.
    act(() => usePreferences.getState().setCliAutonomy("codex", false));
    expect(inputs()).toHaveLength(1);
  } finally {
    act(() => usePreferences.getState().setCliAutonomy("codex", initial.codex));
    act(() => usePreferences.getState().setCliSandbox("claudeSandbox", initial.claudeSandbox));
    act(() => usePreferences.getState().setCliSandbox("codexSandbox", initial.codexSandbox));
    act(() => usePreferences.getState().setCliSandbox("codexSandboxNetwork", initial.network));
  }
});
