import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { t } from "../i18n";
import { AboutDialog } from "./AboutDialog";

function openAbout(writeText?: (value: string) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", writeText ? { clipboard: { writeText } } : {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const close = vi.fn();
  act(() => root.render(<AboutDialog version="1.2.3-beta.4" onClose={close} />));
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  return { host, close, copy: host.querySelector<HTMLButtonElement>("button.about-version")! };
}

it("앱 이름과 표시된 버전을 한 번에 복사하고 완료될 때까지 중복 요청을 막는다", async () => {
  let finish!: () => void;
  const writeText = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const { host, close, copy } = openAbout(writeText);
  act(() => copy.click());
  act(() => copy.click());
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledWith(`${t("app.name")} v1.2.3-beta.4`);
  expect(host.querySelector('[role="status"]')).toBeNull();
  await act(async () => finish());
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("terminal.contextMenu.copied"));
  expect(close).not.toHaveBeenCalled();
});

it.each([false, true])("버전 복사 실패 시 복사 버튼에 머문 경우에만 수동 복사란을 선택한다 (초점 이동 %s)", async moved => {
  let reject!: (error: Error) => void;
  const { host, copy } = openAbout(() => new Promise<void>((_, fail) => { reject = fail; }));
  const close = host.querySelector<HTMLButtonElement>("footer button")!;
  copy.focus();
  act(() => copy.click());
  if (moved) close.focus();
  await act(async () => reject(new Error("denied")));
  const input = host.querySelector("input")!;
  expect(document.activeElement).toBe(moved ? close : input);
  if (!moved) expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
});

it("클립보드 API가 없으면 버전 복사를 다시 눌러도 수동 복사란 전체를 선택한다", async () => {
  const { host, copy } = openAbout();
  await act(async () => copy.click());
  const input = host.querySelector("input")!;
  expect(document.activeElement).toBe(input);
  input.setSelectionRange(0, 0);

  await act(async () => copy.click());
  const retry = host.querySelector("input")!;
  expect(document.activeElement === retry).toBe(true);
  expect([retry.selectionStart, retry.selectionEnd]).toEqual([0, retry.value.length]);
});

it("클립보드가 거절되면 같은 내용을 직접 복사할 수 있고 재시도 성공 시 안내를 지운다", async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(undefined);
  const { host, copy } = openAbout(writeText);
  await act(async () => copy.click());
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  const input = host.querySelector("input")!;
  expect(input.readOnly).toBe(true);
  expect(input.value).toBe(writeText.mock.calls[0][0]);
  input.focus();
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  await act(async () => copy.click());
  expect(host.querySelector('input, [role="alert"]')).toBeNull();
  expect(host.querySelector('[role="status"]')).not.toBeNull();
});
