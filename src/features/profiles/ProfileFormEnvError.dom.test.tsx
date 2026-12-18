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
import { seedProfiles, useProfilesStore } from "./profileStore";
import { MAX_ARGV_COUNT, MAX_ARGV_TOTAL_BYTES } from "./validation";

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

it("이름을 비우고 다시 제출하면 이전 경로 오류 대신 이름 오류를 안내한다", async () => {
  const name = byLabel(t("profile.form.nameAria"));
  const program = byLabel(t("profile.form.programAria"));
  expect(program.getAttribute("aria-required")).toBe("true");
  const save = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const alert = () => host.querySelector('[role="alert"]');
  await type(name, "작업용");
  await act(async () => save.click());
  expect(alert()?.textContent).toBe(t("profile.error.programRequired"));

  await type(name, "");
  await act(async () => save.click());
  expect(alert()?.textContent).toBe(t("profile.error.labelRequired"));
  expect(document.activeElement).toBe(name);
  expect(name.getAttribute("aria-describedby")).toBe(alert()?.id);
  expect(program.hasAttribute("aria-invalid")).toBe(false);

  await type(name, "작업용");
  await act(async () => save.click());
  expect(document.activeElement).toBe(program);
  expect(alert()?.textContent).toBe(t("profile.error.programRequired"));
});

it("새 프로필의 필수값과 고정 인수 오류는 입력을 유지하고 수정 후에만 저장한다", async () => {
  const previous = useProfilesStore.getState().addProfile;
  const addProfile = vi.fn<typeof previous>().mockReturnValue({ ok: true });
  act(() => useProfilesStore.setState({ addProfile }));
  try {
    const name = byLabel(t("profile.form.nameAria"));
    const program = byLabel(t("profile.form.programAria"));
    const args = host.querySelector<HTMLTextAreaElement>("textarea")!;
    const enterArgs = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(args, value);
      args.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = () => act(() => host.querySelector("form")!.requestSubmit());
    const blocked = (field: HTMLElement, message: string) => {
      submit();
      expect(addProfile).not.toHaveBeenCalled();
      expect(document.activeElement === field).toBe(true);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      const alert = document.getElementById(field.getAttribute("aria-describedby")!)!;
      expect(alert.getAttribute("role")).toBe("alert");
      expect(alert.textContent).toBe(message);
    };
    const limit = Array(MAX_ARGV_COUNT).fill("--flag");
    const overflow = [...limit, "--extra"].join("\n");
    enterArgs(overflow);
    await type(program, "bin/tool");
    blocked(name, t("profile.error.labelRequired"));
    await type(name, "인수 검사");
    blocked(program, t("profile.error.programAbsolute"));
    await type(program, "/bin/tool");
    blocked(args, t("profile.error.argvCount", { count: MAX_ARGV_COUNT + 1, maxCount: MAX_ARGV_COUNT }));
    expect(args.value).toBe(overflow);
    enterArgs("a".repeat(MAX_ARGV_TOTAL_BYTES + 1));
    blocked(args, t("profile.error.argvBytes", { bytes: MAX_ARGV_TOTAL_BYTES + 1, maxBytes: MAX_ARGV_TOTAL_BYTES }));
    expect(name.value).toBe("인수 검사");
    expect(program.value).toBe("/bin/tool");
    enterArgs(limit.join("\n"));
    submit();
    expect(addProfile).toHaveBeenCalledTimes(1);
    expect(addProfile.mock.calls[0][0].descriptor.argv_prefix).toEqual(limit);
  } finally {
    act(() => useProfilesStore.setState({ addProfile: previous }));
  }
});

it("중복 이름 제출 후 공백만 바꾸면 오류를 유지하고 새 이름으로 고치면 기존 경로로 저장한다", async () => {
  const previous = useProfilesStore.getState();
  const profiles = seedProfiles();
  const addProfile = vi.fn<typeof previous.addProfile>().mockReturnValue({ ok: true });
  act(() => useProfilesStore.setState({ profiles, addProfile }));
  try {
    const name = byLabel(t("profile.form.nameAria"));
    const program = byLabel(t("profile.form.programAria"));
    const submit = () => act(() => host.querySelector("form")!.requestSubmit());
    await type(program, "/bin/tool");
    await type(name, profiles[0].label);
    submit();
    const message = t("profile.error.duplicate", { label: profiles[0].label });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(document.activeElement).toBe(name);
    await type(name, profiles[0].label + " ");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(name.getAttribute("aria-describedby")!)?.textContent).toBe(message);
    await type(name, "  ");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.labelRequired"));
    expect(addProfile).not.toHaveBeenCalled();
    expect(program.value).toBe("/bin/tool");
    await type(name, "개인 작업용");
    expect(name.hasAttribute("aria-invalid")).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    submit();
    expect(addProfile).toHaveBeenCalledTimes(1);
    expect(addProfile.mock.calls[0][0]).toMatchObject({ label: "개인 작업용", descriptor: { program: "/bin/tool" } });
  } finally {
    act(() => useProfilesStore.setState(previous));
  }
});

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

it("환경 변수를 추가할 때마다 새 이름 칸으로 초점을 옮기고 값 편집 중에는 유지한다", async () => {
  const add = [...host.querySelectorAll("button")].find(button => button.textContent === t("profile.form.addEnv"))!;
  for (const index of [1, 2]) {
    add.focus();
    await act(async () => add.click());
    const name = byLabel(t("profile.form.envNameAria", { index }));
    expect(document.activeElement).toBe(name);
    await type(name, `KEY_${index}`);
    const value = byLabel(t("profile.form.envValueAria", { index }));
    value.focus();
    await type(value, `value_${index}`);
    expect(document.activeElement).toBe(value);
  }
  expect(byLabel(t("profile.form.envNameAria", { index: 1 })).value).toBe("KEY_1");
  expect(byLabel(t("profile.form.envValueAria", { index: 1 })).value).toBe("value_1");
});

it("마지막 환경 변수 행을 삭제하면 남은 입력을 보존하고 추가 버튼으로 초점을 옮긴다", async () => {
  const add = [...host.querySelectorAll("button")].find(button => button.textContent === t("profile.form.addEnv"))!;
  await act(async () => add.click());
  const name = byLabel(t("profile.form.envNameAria", { index: 1 }));
  const value = byLabel(t("profile.form.envValueAria", { index: 1 }));
  await type(name, "REGION");
  await type(value, "seoul");
  await act(async () => add.click());

  for (const index of [2, 1]) {
    const remove = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("profile.form.envRemoveAria", { index })}"]`)!;
    remove.focus();
    expect(document.activeElement).toBe(remove);
    await act(async () => remove.click());
    expect(host.querySelectorAll(".env-row")).toHaveLength(index - 1);
    expect(document.activeElement === add).toBe(true);
    if (index === 2) {
      expect(byLabel(t("profile.form.envNameAria", { index: 1 })).value).toBe("REGION");
      expect(byLabel(t("profile.form.envValueAria", { index: 1 })).value).toBe("seoul");
    }
  }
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
