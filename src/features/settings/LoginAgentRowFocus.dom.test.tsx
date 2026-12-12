/**
 * 설정 → 일반의 "로그인 시 실행" 행 — 키보드 초점(happy-dom).
 *
 * 누른 단추는 동작 중 비활성이 되거나("복구 필요"의 끄기처럼) 사라진다. 예전에는 그때 초점이
 * 문서 맨 앞으로 빠져, 끝난 뒤 키보드 사용자가 설정 위치를 잃었다.
 */

import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import type { DaemonClient, LoginAgentStatus } from "../daemon/client";
import { GeneralPanel } from "./GeneralPanel";

let root: Root | null = null;
let container: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });
}

async function renderRow(start: LoginAgentStatus): Promise<HTMLElement> {
  useI18nStore.setState({ language: "ko" });
  let state = start;
  const client = {
    loginAgent: async (enabled?: boolean): Promise<LoginAgentStatus> => {
      if (enabled !== undefined) state = enabled ? "registered" : "disabled";
      return state;
    },
  } as unknown as DaemonClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<GeneralPanel client={client} platform="darwin" />);
  });
  await flush();
  return container.querySelector<HTMLElement>("[data-setting-id='loginAgent']")!;
}

const button = (row: HTMLElement, key: string) =>
  [...row.querySelectorAll("button")].find((b) => b.textContent === t(key)) ?? null;

describe("LoginAgentRow 키보드 초점", () => {
  it.each([
    ["켜기", "disabled", "settings.item.loginAgent.enable", "settings.item.loginAgent.disable"],
    ["복구 필요에서 끄기", "needs_repair", "settings.item.loginAgent.disable", "settings.item.loginAgent.enable"],
  ] as const)("%s 뒤에 초점이 행의 주 단추에 남는다", async (_name, start, pressKey, afterKey) => {
    const row = await renderRow(start);
    const pressed = button(row, pressKey)!;
    pressed.focus();
    await act(async () => {
      pressed.click();
    });
    await flush();
    expect(document.activeElement).toBe(button(row, afterKey));
  });
});
