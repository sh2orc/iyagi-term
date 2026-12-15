/**
 * 실행 프로필 폼: 환경 변수 오류는 폼 아래에 모아 보이고 행 번호는 화면에 없다.
 * 예전에는 "값 또는 보안 저장소 참조 중 하나를 지정해야 합니다."만 나와 여러 행 중 어느 변수인지 알 수 없었다.
 * 이름이 있는 행은 그 이름을 앞에 붙인다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { ProfileForm } from "./ProfileForm";
import { seedProfiles } from "./profileStore";

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<ProfileForm profile={null} platform="other" />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function type(field: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const byLabel = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

it("프로필 이름을 입력할 때 환경 변수 100행의 값을 다시 읽지 않는다", async () => {
  const env = Array.from({ length: 100 }, (_, i) => ({ key: `KEY_${i}`, value: "old", secretRef: null }));
  const profile = { ...seedProfiles()[0], env };
  await act(async () => root.render(<ProfileForm key="large" profile={profile} platform="other" />));
  const fields = [...host.querySelectorAll<HTMLInputElement>(".env-row input:not([type=checkbox])")];
  expect(fields).toHaveLength(200);
  const name = byLabel(t("profile.form.nameAria"));
  const reads = fields.map(field => vi.spyOn(field, "value", "get"));
  try {
    for (const char of "abcdefghij") await type(name, name.value + char);
    expect(reads.reduce((sum, spy) => sum + spy.mock.calls.length, 0)).toBe(0);
  } finally {
    reads.forEach(spy => spy.mockRestore());
  }
  await type(fields[1], "new");
  expect(fields[1].value).toBe("new");
  expect(name.value).toBe(profile.label + "abcdefghij");
});

it("환경 변수 오류 앞에 그 변수 이름을 붙이고, 이름이 빈 행은 문구만 보인다", async () => {
  await type(byLabel(t("profile.form.nameAria")), "테스트");
  await type(host.querySelector<HTMLInputElement>('input[placeholder="/usr/local/bin/program"]')!, "/usr/local/bin/tool");
  const addEnv = [...host.querySelectorAll("button")].find((b) => b.textContent === t("profile.form.addEnv"))!;
  for (const [index, [key, value]] of [["API_BASE", "https://x"], ["API_TOKEN", ""], ["", "1"]].entries()) {
    await act(async () => addEnv.click());
    if (key) await type(byLabel(t("profile.form.envNameAria", { index: index + 1 })), key);
    await type(byLabel(t("profile.form.envValueAria", { index: index + 1 })), value);
  }
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(host.querySelector('[role="alert"] pre')?.textContent).toBe(
    [`API_TOKEN: ${t("profile.error.envValueRequired")}`, t("profile.error.envKeyEmpty")].join("\n"),
  );
});

it("저장한 뒤 다시 고치면 \"저장했습니다\"를 지운다 — 고친 내용이 저장되지 않았는데도, 저장이 실패해도 남아 있었다", async () => {
  const savedShown = () => [...host.querySelectorAll('[role="status"]')].some((el) => el.textContent === t("profile.form.saved"));
  const program = host.querySelector<HTMLInputElement>('input[placeholder="/usr/local/bin/program"]')!;
  await type(byLabel(t("profile.form.nameAria")), "저장 안내 시험");
  await type(program, "/usr/local/bin/tool");
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(savedShown()).toBe(true);

  await type(byLabel(t("profile.form.nameAria")), "저장 안내 시험 2");
  expect(savedShown()).toBe(false);

  await type(program, "");
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(savedShown()).toBe(false);
});
