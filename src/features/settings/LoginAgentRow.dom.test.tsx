import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import type { DaemonClient, LoginAgentStatus } from "../daemon/client";
import { LoginAgentRow } from "./LoginAgentRow";
import { SETTINGS_ITEMS } from "./schema";

const item = SETTINGS_ITEMS.find(entry => entry.id === "loginAgent")!;
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(loginAgent: NonNullable<DaemonClient["loginAgent"]>): Promise<void> {
  await act(async () => {
    root.render(<LoginAgentRow item={item} client={{ loginAgent } as unknown as DaemonClient} />);
  });
}

it("창으로 돌아와 다시 확인하는 동안 버튼을 잠그지 않아 키보드 포커스가 남는다", async () => {
  let answer!: (status: LoginAgentStatus) => void;
  const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
    .mockResolvedValueOnce("needs_approval")
    .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await render(loginAgent);
  const button = host.querySelector("button")!;
  button.focus();

  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(loginAgent).toHaveBeenCalledTimes(2);
  expect(button.disabled).toBe(false);
  expect(host.querySelector(".daemon-restart")?.getAttribute("aria-busy")).toBe("false");
  expect(document.activeElement).toBe(button);

  await act(async () => { answer("registered"); });
  expect(host.textContent).toContain(t("settings.item.loginAgent.registered"));
  expect(document.activeElement).toBe(button);
});

it("오류 뒤 창으로 돌아와 확인에 성공하면 오류 안내를 지운다", async () => {
  const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
    .mockRejectedValueOnce("Permission denied")
    .mockResolvedValueOnce("registered");
  await render(loginAgent);
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Permission denied");

  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(host.textContent).toContain(t("settings.item.loginAgent.registered"));
});
