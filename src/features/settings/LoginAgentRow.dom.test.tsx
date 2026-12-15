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

it("창 복귀 시 조회에 실패하면 초점이 다시 확인 단추로 옮겨지고 재시도로 복구할 수 있다", async () => {
  const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
    .mockResolvedValueOnce("needs_approval")
    .mockRejectedValueOnce("Permission denied")
    .mockResolvedValueOnce("registered");
  await render(loginAgent);
  host.querySelector("button")!.focus();

  await act(async () => { window.dispatchEvent(new Event("focus")); });
  const retry = host.querySelector("button")!;
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Permission denied");
  expect(retry.textContent).toBe(t("settings.item.loginAgent.retry"));
  expect(document.activeElement).toBe(retry);

  await act(async () => { retry.click(); });
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(host.textContent).toContain(t("settings.item.loginAgent.registered"));
  expect(document.activeElement).toBe(host.querySelector("button"));
  expect(loginAgent).toHaveBeenCalledTimes(3);
  expect(loginAgent.mock.calls.every(([enabled]) => enabled === undefined)).toBe(true);
});

it("오류 뒤 창으로 돌아와 확인에 성공하면 오류 안내를 지우고 주 단추에 초점을 유지한다", async () => {
  const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
    .mockRejectedValueOnce("Permission denied")
    .mockResolvedValueOnce("registered");
  await render(loginAgent);
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Permission denied");
  host.querySelector("button")!.focus();

  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(host.textContent).toContain(t("settings.item.loginAgent.registered"));
  expect(document.activeElement).toBe(host.querySelector("button"));
});

it("창 복귀 시 복구용 보조 단추가 사라지면 남은 주 단추로 초점을 옮긴다", async () => {
  const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
    .mockResolvedValueOnce("needs_repair")
    .mockResolvedValueOnce("disabled");
  await render(loginAgent);
  host.querySelectorAll("button")[1].focus();

  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(host.querySelectorAll("button")).toHaveLength(1);
  expect(host.querySelector("button")?.textContent).toBe(t("settings.item.loginAgent.enable"));
  expect(document.activeElement).toBe(host.querySelector("button"));
});

it("창 복귀 후 응답을 기다리는 동안 사용자가 행을 벗어났다면 초점을 가져오지 않는다", async () => {
  let answer!: (status: LoginAgentStatus) => void;
  const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
    .mockRejectedValueOnce("Permission denied")
    .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await render(loginAgent);
  const retry = host.querySelector("button")!;
  retry.focus();
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  retry.blur();

  await act(async () => { answer("registered"); });
  expect(host.textContent).toContain(t("settings.item.loginAgent.registered"));
  expect(document.activeElement).toBe(document.body);
});
