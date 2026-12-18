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

it("로그인 항목 첫 조회와 오류 후 재시도의 진행 상태를 알리고 설정 변경 없이 복구한다", async () => {
  let fail!: () => void;
  let finish!: () => void;
  const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("offline")); }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve("registered"); }));
  await render(loginAgent);
  const status = host.querySelector('[aria-live="polite"], [role="status"]');
  const checkLoading = () => {
    expect(status?.textContent).toBe(t("settings.item.loginAgent.loading"));
    expect(status?.closest('[aria-busy="true"]')).toBeNull();
    expect(status?.isConnected).toBe(true);
    expect(host.querySelector("button")!.disabled).toBe(true);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  };
  checkLoading();
  await act(async () => fail());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("offline");
  const retry = host.querySelector("button")!;
  expect(retry.textContent).toBe(t("settings.item.loginAgent.retry"));
  await act(async () => retry.click());
  checkLoading();
  await act(async () => finish());
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("settings.item.loginAgent.registered"));
  expect(host.querySelector("button")!.disabled).toBe(false);
  expect(loginAgent.mock.calls).toEqual([[undefined], [undefined]]);
});

it.each(["성공", "실패"])("로그인 항목을 켜는 동안 이전 상태 대신 진행 상황을 표시하고 %s 응답을 반영한다", async outcome => {
  let finish!: () => void;
  const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
    .mockResolvedValueOnce("disabled")
    .mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "성공" ? resolve("registered") : reject(new Error("Permission denied"));
    }))
    .mockResolvedValueOnce("disabled");
  await render(loginAgent);
  const status = () => host.querySelector('[role="status"]')?.textContent;
  expect(status()).toBe(t("settings.item.loginAgent.disabled"));
  await act(async () => { host.querySelector("button")!.click(); });
  expect(loginAgent).toHaveBeenLastCalledWith(true);
  expect(status()).toBe(t("settings.item.loginAgent.updating"));
  expect(host.querySelector('[role="status"]')!.closest('[aria-busy="true"]')).toBeNull();
  expect(host.querySelector("button")!.closest('[aria-busy="true"]')).not.toBeNull();
  expect(host.querySelector("button")!.disabled).toBe(true);

  await act(async () => { finish(); });
  expect(host.querySelector("button")!.disabled).toBe(false);
  if (outcome === "성공") {
    expect(status()).toBe(t("settings.item.loginAgent.registered"));
  } else {
    expect(status()).toBeUndefined();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Permission denied");
    expect(host.querySelector("button")!.textContent).toBe(t("settings.item.loginAgent.retry"));
    await act(async () => host.querySelector("button")!.click());
    expect(loginAgent.mock.calls).toEqual([[undefined], [true], [undefined]]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(status()).toBe(t("settings.item.loginAgent.disabled"));
    expect(host.querySelector("button")!.disabled).toBe(false);
  }
});

it("저장 직후 창이 다시 활성화돼도 실패 안내를 덮지 않고 상태 확인 후 다시 저장한다", async () => {
  let fail!: () => void;
  const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
    .mockResolvedValueOnce("disabled")
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject("Permission denied"); }))
    .mockResolvedValueOnce("disabled")
    .mockResolvedValueOnce("registered");
  await render(loginAgent);
  const button = () => host.querySelector("button")!;
  const status = () => host.querySelector('[role="status"]')?.textContent;
  await act(async () => {
    button().click();
    window.dispatchEvent(new Event("focus"));
  });
  expect(status()).toBe(t("settings.item.loginAgent.updating"));
  expect(button().disabled).toBe(true);
  await act(async () => fail());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Permission denied");
  expect(button().textContent).toBe(t("settings.item.loginAgent.retry"));
  await act(async () => button().click());
  expect(status()).toBe(t("settings.item.loginAgent.disabled"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => button().click());
  expect(status()).toBe(t("settings.item.loginAgent.registered"));
  expect(loginAgent.mock.calls).toEqual([[undefined], [true], [undefined], [true]]);
});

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
  expect(host.querySelector(".daemon-restart-actions")?.getAttribute("aria-busy")).toBe("false");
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
