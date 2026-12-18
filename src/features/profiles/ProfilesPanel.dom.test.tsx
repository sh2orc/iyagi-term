import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { ProfilesPanel } from "./ProfilesPanel";
import * as probeModule from "./probe";
import { createProfilesStore, PROFILES_STORAGE_KEY, seedProfiles, serializeProfiles, useProfilesStore } from "./profileStore";
import type { SystemProbe } from "./probeTypes";
import { effectiveCommand } from "./types";
import { MAX_ARGV_COUNT, MAX_ARGV_TOTAL_BYTES } from "./validation";

const original = seedProfiles();
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useProfilesStore.setState({ profiles: original });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<ProfilesPanel showCompatibility={false} />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("프로그램 탐지 불가, 전체 후보 없음, 선택한 CLI 종류만 없음을 구분한다", async () => {
  await act(async () => button(t("profile.new")).click());
  const box = host.querySelector(".discovery-box")!;
  expect.soft(box.textContent).toContain(t("profile.form.noProbe"));
  expect.soft(box.textContent).not.toContain(t("profile.form.noCandidates"));
  expect(box.querySelector("button")).toBeNull();

  const probe: SystemProbe = { listClis: async () => [], queryVersion: async () => null };
  await act(async () => root.render(<ProfilesPanel probe={probe} showCompatibility={false} />));
  expect.soft(box.textContent).toContain(t("profile.form.noneDiscovered"));
  expect.soft(box.textContent).not.toContain(t("profile.form.noCandidates"));

  const withCodex: SystemProbe = { ...probe, listClis: async () => [
    { kind: "codex", program: "/tools/codex", resolvedTarget: null, installForm: null },
  ] };
  await act(async () => root.render(<ProfilesPanel probe={withCodex} showCompatibility={false} />));
  expect(box.textContent).toContain(t("profile.form.noCandidates"));
  expect(box.textContent).not.toContain(t("profile.form.noneDiscovered"));
  const kind = host.querySelector<HTMLSelectElement>(".profile-form select")!;
  act(() => {
    kind.value = "codex";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(box.textContent).not.toContain(t("profile.form.noCandidates"));
  expect(box.querySelector<HTMLInputElement>(".cli-candidate input")?.value).toBe("/tools/codex");
});

it.each(["조회 실패", "후보 없음", "다른 CLI만 발견"])("CLI 후보 재탐지 중 입력을 유지하고 새 경로를 선택한다 (%s)", async scenario => {
  let finish!: () => void;
  const listClis = vi.fn<SystemProbe["listClis"]>()
    .mockImplementationOnce(async () => {
      if (scenario === "조회 실패") throw new Error("offline");
      return scenario === "후보 없음" ? [] : [
        { kind: "gemini", program: "/tools/gemini", resolvedTarget: null, installForm: null },
      ];
    })
    .mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve([{ kind: "codex", program: "/tools/codex", resolvedTarget: null, installForm: null }]);
    }));
  const probe: SystemProbe = { listClis, queryVersion: async () => null };
  await act(async () => root.render(<ProfilesPanel probe={probe} showCompatibility={false} />));
  await act(async () => button(t("profile.new")).click());
  const box = host.querySelector(".discovery-box")!;
  if (scenario === "조회 실패") {
    expect(box.textContent).not.toContain(t("profile.form.noneDiscovered"));
    expect(box.querySelector('[role="alert"]')?.textContent).toContain("offline");
  }
  const kind = host.querySelector<HTMLSelectElement>(".profile-form select")!;
  const program = host.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.programAria")}"]`)!;
  act(() => {
    kind.value = "codex";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(program, "/manual/path");
    program.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const retry = box.querySelector("button");
  expect(retry?.textContent).toBe(t("profile.form.retryDiscovery"));
  act(() => retry!.click());
  expect(listClis).toHaveBeenCalledTimes(2);
  expect(box.querySelector('[role="status"]')?.textContent).toBe(t("profile.form.discovering"));
  await act(async () => finish());
  expect(box.querySelector('[role="alert"]')).toBeNull();
  const candidate = box.querySelector<HTMLInputElement>(".cli-candidate input")!;
  expect(candidate.value).toBe("/tools/codex");
  expect(program.value).toBe("/manual/path");
  act(() => candidate.click());
  expect(program.value).toBe("/tools/codex");
});

async function choose(file: File) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}

function button(label: string) {
  return [...host.querySelectorAll("button")].find((el) => el.textContent === label)!;
}

it.each(["편집→편집", "편집→신규", "신규→편집"])("%s 전환 전에 미저장 입력을 보호하고 취소 후 전환한다", async mode => {
  const edit = (index: number) => host.querySelectorAll<HTMLButtonElement>(".profile-list-item button:first-of-type")[index];
  const create = () => button(t("profile.new"));
  const target = () => mode.endsWith("신규") ? create() : edit(1);
  const name = () => host.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.nameAria")}"]`)!;
  const opener = mode.startsWith("신규") ? create() : edit(0);
  opener.focus();
  await act(async () => opener.click());
  const field = name();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "작성 중");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => target().click());
  expect(name().value).toBe("작성 중");
  expect(document.activeElement?.textContent).toBe(t("profile.switchUnsaved"));
  expect(useProfilesStore.getState().profiles).toEqual(original);
  const cancel = button(t("profile.form.cancel"));
  cancel.focus();
  act(() => cancel.click());
  expect(document.activeElement === opener).toBe(true);
  await act(async () => target().click());
  expect(name().value).toBe(mode.endsWith("신규") ? "" : original[1].label);
});

it.each(["ko", "en"] as const)("%s 프로필 백업 오류 위치와 복구 방법을 안내하고 수정본을 다시 받는다", async language => {
  const previous = useI18nStore.getState().language;
  vi.stubGlobal("localStorage", { setItem: vi.fn() });
  const select = (data: unknown) => choose(new File([JSON.stringify(data)], "profiles.json"));
  const alert = () => host.querySelector('[role="alert"]')?.textContent;
  try {
    act(() => useI18nStore.setState({ language }));
    await select({ profiles: [] });
    expect.soft(alert()).toBe(t("profile.error.missingVersion", { expected: 1 }));
    await select({ version: "1", profiles: [] });
    expect.soft(alert()).toBe(t("profile.error.invalidVersion", { expected: 1 }));
    await select({ version: 99, profiles: [] });
    expect.soft(alert()).toContain(language === "ko" ? "다른 백업" : "another backup");
    expect(alert()).toContain("99");
    await select([]);
    expect(alert()).toBe(t("profile.error.notObject"));
    await select({ version: 1, profiles: {} });
    expect(alert()).toBe(t("profile.error.noProfilesArray"));
    await select({ version: 1, profiles: [original[0], { label: "broken" }] });
    expect.soft(alert()).toContain(language === "ko" ? "2번째" : "#2");
    expect(button(t("profile.importReplace"))).toBeUndefined();
    expect(useProfilesStore.getState().profiles).toEqual(original);

    const profiles = original.slice(0, 2);
    await select({ version: 1, profiles });
    expect(alert()).toBeUndefined();
    expect(useProfilesStore.getState().profiles).toEqual(original);
    act(() => button(t("profile.importReplace")).click());
    expect(useProfilesStore.getState().profiles).toEqual(profiles);
  } finally {
    act(() => useI18nStore.setState({ language: previous }));
  }
});

it("JSON 다운로드 시작 실패를 알리고 같은 목록으로 다시 내보낼 수 있다", () => {
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementationOnce(() => { throw new DOMException("blocked", "NotAllowedError"); })
    .mockImplementation(() => {});
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  try {
    const exportButton = button(t("profile.exportJson"));
    act(() => exportButton.click());
    expect(download).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.exportFailed"));
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(useProfilesStore.getState().profiles).toEqual(original);
    act(() => exportButton.click());
    expect(download).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    download.mockRestore();
    revoke.mockRestore();
  }
});

it("내보내기 실패 후 재시도해도 미저장 편집은 유지하고 저장된 목록만 내보낸다고 안내한다", async () => {
  await act(async () => button(t("profile.edit")).click());
  const name = host.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.nameAria")}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "수정 중");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementationOnce(() => { throw new Error("blocked"); })
    .mockImplementation(() => {});
  const files = vi.spyOn(URL, "createObjectURL");
  try {
    const trigger = button(t("profile.exportJson"));
    act(() => trigger.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.exportFailed"));
    expect(name.value).toBe("수정 중");
    act(() => trigger.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(await (files.mock.calls[1][0] as Blob).text()).toBe(serializeProfiles(original));
    expect(name.value).toBe("수정 중");
    expect(useProfilesStore.getState().profiles).toEqual(original);
    const hint = document.getElementById(trigger.getAttribute("aria-describedby")!);
    expect(hint?.textContent).toBe(t("profile.exportUnsaved"));
    act(() => button(t("profile.form.cancel")).click());
    expect(trigger.hasAttribute("aria-describedby")).toBe(false);
  } finally {
    files.mockRestore();
    download.mockRestore();
  }
});

it("프로필 300개에서 신규 입력창만 여닫을 때 기존 목록을 다시 순회하지 않는다", () => {
  let reads = 0;
  const profiles = Array.from({ length: 300 }, (_, i) => ({
    ...original[0], label: "CLI " + i,
    get id() { reads++; return String(i); },
  }));
  act(() => useProfilesStore.setState({ profiles }));
  expect(host.querySelectorAll(".profile-list-item")).toHaveLength(300);
  expect(reads).toBeGreaterThanOrEqual(profiles.length);
  reads = 0;
  const create = button(t("profile.new"));
  for (let i = 0; i < 3; i++) {
    act(() => create.click());
    expect(host.querySelector(".profile-form")).not.toBeNull();
    act(() => button(t("profile.form.cancel")).click());
    expect(host.querySelector(".profile-form")).toBeNull();
  }
  expect(reads).toBe(0);

  act(() => useProfilesStore.setState({ profiles: profiles.slice(1) }));
  expect(host.querySelectorAll(".profile-list-item")).toHaveLength(299);
  expect(host.querySelector(".profile-list-item .workload-title")?.textContent).toBe("CLI 1");
});

it("프로필 300개에서 삭제 확인을 옮길 때 변경된 행만 다시 렌더링한다", () => {
  const profiles = Array.from({ length: 300 }, (_, i) => ({ ...original[0], id: String(i), label: "CLI " + i }));
  const version = vi.spyOn(probeModule, "versionProbeText");
  try {
    act(() => useProfilesStore.setState({ profiles }));
    expect(version).toHaveBeenCalledTimes(profiles.length);
    const buttons = host.querySelectorAll<HTMLButtonElement>(".profile-list-item button:last-child");
    expect(buttons).toHaveLength(profiles.length);
    version.mockClear();
    for (let i = 0; i < 6; i++) act(() => buttons[i].click());
    expect(buttons[4].textContent).toBe(t("profile.delete"));
    expect(buttons[5].textContent).toBe(t("profile.deleteConfirm"));
    // 첫 선택은 한 행, 이후에는 이전·현재 행만 갱신한다.
    expect(version).toHaveBeenCalledTimes(1 + 5 * 2);
  } finally {
    version.mockRestore();
  }
});

it.each(["편집", "신규"])("프로필 %s 중 저장소에 접근할 수 없으면 입력을 유지하고 재시도한 값만 새로고침 후 남긴다", async (mode) => {
  const saved = new Map([[PROFILES_STORAGE_KEY, serializeProfiles(original)]]);
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  };
  const reload = () => createProfilesStore(() => storage).getState();
  const field = (label: string) => host.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!;
  const change = (input: HTMLInputElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = () => act(() => button(t("profile.form.save")).click());
  const name = t("profile.form.nameAria");
  const program = t("profile.form.programAria");
  const path = "C:\\Tools\\agent.exe";
  const enteredPath = "  C:/Tools/agent.exe  ";
  await act(async () => button(t(mode === "편집" ? "profile.edit" : "profile.new")).click());
  change(field(name), "  작업용  ");
  change(field(program), enteredPath);
  vi.stubGlobal("localStorage", undefined);
  save();

  const alert = host.querySelector('.profile-form [role="alert"]')!;
  expect(alert.textContent).toBe(t("profile.error.importSave"));
  const retry = button(t("profile.form.save"));
  expect(retry.disabled).toBe(false);
  retry.focus();
  const updates = new MutationObserver(() => {});
  updates.observe(alert, { childList: true, subtree: true, characterData: true });
  save();
  const changes = updates.takeRecords();
  updates.disconnect();
  expect(changes.length).toBeGreaterThan(0);
  expect(alert.isConnected).toBe(true);
  expect(alert.textContent).toBe(t("profile.error.importSave"));
  expect(document.activeElement).toBe(retry);
  expect(retry.disabled).toBe(false);
  expect(host.querySelector('.profile-form [role="status"]')).toBeNull();
  expect(field(name).value).toBe("  작업용  ");
  expect(field(program).value).toBe(enteredPath);
  expect(useProfilesStore.getState().profiles).toEqual(original);
  expect(reload().profiles).toEqual(original);

  vi.stubGlobal("localStorage", storage);
  save();
  expect(host.querySelector('.profile-form [role="alert"]')).toBeNull();
  const profile = reload().profileByLabel("작업용")!;
  expect(profile.descriptor.program).toBe(path);
  expect(useProfilesStore.getState().profileById(profile.id)).toEqual(profile);
  if (mode === "편집") {
    expect(profile.id).toBe(original[0].id);
    expect(host.querySelector('.profile-form [role="status"]')?.textContent).toBe(t("profile.form.saved"));
    expect(field(name).value).toBe(profile.label);
    expect(field(program).value).toBe(profile.descriptor.program);
    expect(host.textContent).not.toContain(t("profile.exportUnsaved"));
    change(field(name), "취소할 이름");
    act(() => button(t("profile.form.cancel")).click());
    expect(useProfilesStore.getState().profileById(profile.id)).toEqual(profile);
    expect(reload().profileById(profile.id)).toEqual(profile);
  } else {
    expect(host.querySelector(".profile-form")).toBeNull();
    expect(reload().profiles).toHaveLength(original.length + 1);
  }
});

async function openVersionEditor(queryVersion: SystemProbe["queryVersion"]) {
  const base = original[0];
  const profile = { ...base, descriptor: { ...base.descriptor, program: "/tools/first", detected_version: "1.0" } };
  const probe: SystemProbe = {
    queryVersion,
    listClis: async () => [{ kind: base.descriptor.kind, program: "/tools/second", resolvedTarget: null, installForm: null }],
  };
  await act(async () => {
    useProfilesStore.setState({ profiles: [profile] });
    root.render(<ProfilesPanel probe={probe} platform="other" showCompatibility={false} />);
  });
  await act(async () => button(t("profile.edit")).click());
  const input = host.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.programAria")}"]`)!;
  return {
    query: button(t("profile.form.versionQuery")),
    save: host.querySelector<HTMLButtonElement>(".profile-form button[type=submit]")!,
    status: host.querySelector<HTMLElement>(".version-row [aria-live]")!,
    stored: () => useProfilesStore.getState().profileById(profile.id)!.descriptor,
    editProgram(path: string) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, path);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
  };
}

it("편집 저장을 연속 제출해도 한 번만 기록하고 새 버전 조회나 수정 후 다시 저장할 수 있다", async () => {
  const editor = await openVersionEditor(async () => "2.0");
  const setItem = vi.fn();
  vi.stubGlobal("localStorage", { setItem });
  const form = editor.save.form!;
  const notice = () => form.querySelector('[role="status"]')?.textContent;
  editor.editProgram("/tools/second");
  act(() => {
    editor.save.click();
    form.requestSubmit();
  });
  expect(setItem).toHaveBeenCalledOnce();
  expect(editor.save.disabled).toBe(true);
  expect(notice()).toBe(t("profile.form.saved"));
  act(() => form.requestSubmit());
  expect(setItem).toHaveBeenCalledOnce();
  await act(async () => editor.query.click());
  expect(editor.save.disabled).toBe(false);
  expect(notice()).toBeUndefined();
  act(() => editor.save.click());
  expect(setItem).toHaveBeenCalledTimes(2);
  expect(editor.stored().detected_version).toBe("2.0");
  editor.editProgram("/tools/third");
  expect(editor.save.disabled).toBe(false);
  expect(notice()).toBeUndefined();
});

it("다른 실행 후보를 고르면 이전 경로에서 조회하거나 저장한 버전을 새 프로필 경로에 쓰지 않는다", async () => {
  const queryVersion = vi.fn().mockResolvedValue("1.1");
  const editor = await openVersionEditor(queryVersion);
  expect(editor.status.textContent).toBe(t("profile.version.detected", { value: "1.0" }));
  await act(async () => editor.query.click());
  expect(editor.status.textContent).toBe(t("profile.version.detected", { value: "1.1" }));
  act(() => host.querySelector<HTMLInputElement>('.cli-candidate input[value="/tools/second"]')!.click());
  expect(editor.status.textContent).toBe(t("profile.version.idle"));
  act(() => editor.save.click());
  expect(editor.stored()).toMatchObject({ program: "/tools/second", detected_version: null });
  expect(queryVersion.mock.calls).toEqual([["/tools/first"]]);
});

it("먼저 시작한 조회가 늦게 끝나도 현재 실행 파일의 표시와 저장 버전을 유지한다", async () => {
  let finishFirst!: (version: string) => void;
  const queryVersion = vi.fn<SystemProbe["queryVersion"]>()
    .mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }))
    .mockResolvedValueOnce("2.0");
  const editor = await openVersionEditor(queryVersion);
  act(() => editor.query.click());
  expect(editor.save.disabled).toBe(true);
  editor.editProgram(" /tools//second ");
  expect(editor.status.textContent).toBe(t("profile.version.idle"));
  expect(editor.query.disabled).toBe(false);
  expect(editor.save.disabled).toBe(false);
  await act(async () => editor.query.click());
  await act(async () => finishFirst("1.1"));
  expect(queryVersion.mock.calls).toEqual([["/tools/first"], ["/tools/second"]]);
  expect(editor.status.textContent).toBe(t("profile.version.detected", { value: "2.0" }));
  act(() => editor.save.click());
  expect(editor.stored()).toMatchObject({ program: "/tools/second", detected_version: "2.0" });
});

it("버전 조회 실패 후 경로 수정과 재조회를 안내하고 성공하면 새 버전을 저장한다", async () => {
  const queryVersion = vi.fn<SystemProbe["queryVersion"]>()
    .mockRejectedValueOnce(new Error("probe failed"))
    .mockResolvedValueOnce("2.0");
  const editor = await openVersionEditor(queryVersion);
  await act(async () => editor.query.click());
  expect(editor.status.textContent).toContain(t("profile.version.recovery"));
  expect(editor.save.disabled).toBe(false);
  expect(editor.query.disabled).toBe(false);
  editor.editProgram("/tools/second");
  expect(editor.status.textContent).toBe(t("profile.version.idle"));
  await act(async () => editor.query.click());
  expect(queryVersion.mock.calls).toEqual([["/tools/first"], ["/tools/second"]]);
  expect(editor.status.textContent).toBe(t("profile.version.detected", { value: "2.0" }));
  act(() => editor.save.click());
  expect(editor.stored()).toMatchObject({ program: "/tools/second", detected_version: "2.0" });
});

it("같은 경로를 다시 확인하지 못해도 기존 프로필의 마지막 확인 버전을 보존한다", async () => {
  const editor = await openVersionEditor(async () => null);
  editor.editProgram(" /tools//first ");
  await act(async () => editor.query.click());
  expect(editor.status.textContent).toBe(t("profile.version.recovery"));
  act(() => editor.save.click());
  expect(editor.stored()).toMatchObject({ program: "/tools/first", detected_version: "1.0" });
});

it.each([
  { language: "ko" as const, retry: "다시 선택" },
  { language: "en" as const, retry: "select it again" },
])("$language 잘린 JSON은 재시도를 안내하고 같은 이름의 수정본은 확인 후에만 적용한다", async ({ language, retry }) => {
  const previousLanguage = useI18nStore.getState().language;
  const save = vi.fn();
  vi.stubGlobal("localStorage", { setItem: save });
  const chooseBackup = (text: string) => choose(new File([text], "backup.json"));
  try {
    act(() => useI18nStore.setState({ language }));
    await chooseBackup('{"version":1,"profiles":[');
    const error = host.querySelector('[role="alert"]')?.textContent;
    expect(error).toBe(t("profile.error.invalidJson"));
    expect(error).toContain(retry);
    expect(button(t("profile.importReplace"))).toBeUndefined();
    expect(useProfilesStore.getState().profiles).toEqual(original);

    const backup = [{ ...original[0], label: "Recovered" }];
    await chooseBackup(serializeProfiles(backup));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(useProfilesStore.getState().profiles).toEqual(original);
    expect(save).not.toHaveBeenCalledWith(PROFILES_STORAGE_KEY, expect.anything());
    act(() => button(t("profile.importReplace")).click());
    expect(useProfilesStore.getState().profiles).toEqual(backup);
    expect(save).toHaveBeenCalledWith(PROFILES_STORAGE_KEY, serializeProfiles(backup));
  } finally {
    act(() => useI18nStore.setState({ language: previousLanguage }));
  }
});

const imported = {
  ...original[0],
  descriptor: { ...original[0].descriptor, program: "C:\\Tools\\cli.cmd",
    argv_prefix: ["--label", "", "--prompt", "첫 줄\n둘째 줄", "  끝  "] },
  interpreter: { executable: "C:\\Tools\\node.exe", scriptArgvPrefix: ["C:\\Tools\\cli.js", " ", "a\r\nb"] },
};

async function editImportedProfile(profile = imported) {
  await choose(new File([serializeProfiles([profile])], "backup.json"));
  act(() => button(t("profile.importReplace")).click());
  await act(async () => button(t("profile.edit")).click());
}

it("백업 미리보기 후 수정한 프로필은 저장하기 전까지 목록 교체로 잃지 않는다", async () => {
  await editImportedProfile();
  await choose(new File([serializeProfiles(original)], "other.json"));
  const replace = button(t("profile.importReplace"));
  expect(replace.disabled).toBe(false);
  const name = host.querySelector<HTMLInputElement>('input[aria-label="' + t("profile.form.nameAria") + '"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "작성 중");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => replace.click());
  expect(host.contains(name)).toBe(true);
  expect(name.value).toBe("작성 중");
  expect(useProfilesStore.getState().profiles).toEqual([imported]);
  expect(replace.disabled).toBe(true);
  expect(host.textContent).toContain(t("profile.importUnsaved"));
  act(() => button(t("profile.form.save")).click());
  expect(useProfilesStore.getState().profiles[0].label).toBe("작성 중");
  expect(host.textContent).not.toContain(t("profile.importUnsaved"));
  expect(replace.disabled).toBe(false);
  act(() => replace.click());
  expect(useProfilesStore.getState().profiles).toEqual(original);
});

it("프로필 이름 변경을 취소하면 원래 값이 보이고 저장 후 다시 열어도 CLI 기능 정보가 유지된다", async () => {
  const capabilities = { turn_events: true, resume: true, concurrency_control: false };
  await editImportedProfile({ ...imported, descriptor: { ...imported.descriptor, capabilities } });
  const name = () => host.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.nameAria")}"]`)!;
  const rename = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name(), value);
    name().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const before = localStorage.getItem(PROFILES_STORAGE_KEY);
  rename("취소할 이름");
  act(() => button(t("profile.form.cancel")).click());
  expect(localStorage.getItem(PROFILES_STORAGE_KEY)).toBe(before);
  await act(async () => button(t("profile.edit")).click());
  expect(name().value).toBe(imported.label);
  rename("저장한 이름");
  act(() => button(t("profile.form.save")).click());
  act(() => root.render(null));
  const restored = createProfilesStore(() => localStorage).getState().profiles;
  useProfilesStore.setState({ profiles: restored });
  act(() => root.render(<ProfilesPanel showCompatibility={false} />));
  await act(async () => button(t("profile.edit")).click());
  expect(name().value).toBe("저장한 이름");
  expect(restored[0].descriptor.capabilities).toEqual(capabilities);
});

it("가져온 프로필의 이름만 고쳐도 빈 인수와 공백, 여러 줄 인수를 실행 순서 그대로 보존한다", async () => {
  await editImportedProfile();
  const name = host.querySelector<HTMLInputElement>('input[aria-label="' + t("profile.form.nameAria") + '"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "이름 변경");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => button(t("profile.form.save")).click());
  const restored = createProfilesStore(() => localStorage).getState().profileByLabel("이름 변경")!;
  expect(effectiveCommand(restored, ["next"])).toEqual(effectiveCommand(imported, ["next"]));
});

it.each(["fixed", "script"])("잘못된 인수 배열은 저장하지 않고 해당 칸에서 고칠 수 있다 (%s)", async kind => {
  await editImportedProfile();
  const field = host.querySelector<HTMLTextAreaElement>(kind === "fixed"
    ? 'textarea[aria-label="' + t("profile.form.argvJson") + '"]' : ".interpreter-box textarea")!;
  const save = () => act(() => button(t("profile.form.save")).click());
  const change = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const before = localStorage.getItem(PROFILES_STORAGE_KEY);
  change(kind === "fixed" ? '["bad", 1]' : "[");
  save();
  expect(document.activeElement).toBe(field);
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(host.querySelector('.profile-form [role="alert"]')?.textContent).toBe(t("profile.error.argvJson"));
  expect(localStorage.getItem(PROFILES_STORAGE_KEY)).toBe(before);
  const updated = [kind === "fixed" ? "--label" : "C:\\Tools\\cli.js", "", "a\nb"];
  change(JSON.stringify(updated));
  save();
  expect(field.hasAttribute("aria-invalid")).toBe(false);
  const restored = createProfilesStore(() => localStorage).getState().profileById(imported.id)!;
  expect(kind === "fixed" ? restored.descriptor.argv_prefix : restored.interpreter?.scriptArgvPrefix).toEqual(updated);
});

it("일반 인수는 JSON처럼 보여도 한 줄을 그대로 한 인수로 저장한다", async () => {
  const argv_prefix = ["--data", '["one", "two"]'];
  await editImportedProfile({ ...imported, descriptor: { ...imported.descriptor, argv_prefix } });
  const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="' + t("profile.form.argvPrefixAria") + '"]')!;
  expect(field.value).toBe(argv_prefix.join("\n"));
  act(() => button(t("profile.form.save")).click());
  expect(useProfilesStore.getState().profileById(imported.id)?.descriptor.argv_prefix).toEqual(argv_prefix);
});

it("파일명과 개수가 같은 백업을 교체 전에 프로필 이름으로 구분하고 환경 변수 값은 표시하지 않는다", async () => {
  const backup = (label: string) => new File([serializeProfiles([
    { ...original[0], label, env: [{ key: "REGION", value: "private-region", secretRef: null }] },
    { ...original[1], label: "공통 도구" },
  ])], "iyagi.profiles.v1.json");
  const preview = () => host.querySelector(`[role="group"][aria-label="${t("profile.importJson")}"]`)!;
  const names = () => [...preview().querySelectorAll("li")].map(item => item.textContent);
  await choose(backup("  개발용  "));
  expect(names()).toEqual(["개발용", "공통 도구"]);
  await choose(backup("운영용"));
  expect(names()).toEqual(["운영용", "공통 도구"]);
  expect(preview().textContent).not.toContain("private-region");
  act(() => button(t("profile.form.cancel")).click());
  expect(preview()).toBeNull();
  expect(useProfilesStore.getState().profiles).toEqual(original);
});

it("동일한 백업 적용 후 파일명과 개수로 완료를 알린다", async () => {
  const file = new File([serializeProfiles(original)], "same.json");
  await choose(file);
  act(() => button(t("profile.importReplace")).click());
  expect(useProfilesStore.getState().profiles).toEqual(original);
  expect(host.querySelector('[data-testid="profile-import-applied"]')?.textContent)
    .toBe(t("profile.importApplied", { file: file.name, count: original.length }));
});

it("백업으로 목록을 교체하면 같은 ID로 복원된 프로필을 삭제하기 전에 다시 확인한다", async () => {
  const restored = { ...original[0], label: "복원한 프로필", cwd: "/backup" };
  const backup = serializeProfiles([restored]);
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { setItem: (key: string, value: string) => saved.set(key, value) });
  await choose(new File([backup], "backup.json"));
  act(() => button(t("profile.delete")).click());
  expect(button(t("profile.deleteConfirm"))).toBeDefined();
  act(() => button(t("profile.importReplace")).click());

  const remove = button(t("profile.delete"));
  expect(remove.getAttribute("aria-label")).toBe(t("profile.deleteAria", { label: restored.label }));
  act(() => remove.click());
  expect(useProfilesStore.getState().profiles).toEqual([restored]);
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(backup);
  expect(remove.getAttribute("aria-label")).toBe(t("profile.deleteConfirmAria", { label: restored.label }));
  act(() => remove.click());
  expect(useProfilesStore.getState().profiles).toEqual([]);
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(serializeProfiles([]));
});

it.each(["turn_events", "resume", "concurrency_control"] as const)(
  "백업의 문자열 %s를 false로 바꾸지 않고 거부하며 수정본은 확인 후 내보낸다", async field => {
    const saved = vi.fn();
    vi.stubGlobal("localStorage", { setItem: saved });
    const backup = original.slice(0, 2);
    const corrected = serializeProfiles(backup.map((profile, index) => index === 0 ? profile : {
      ...profile,
      descriptor: { ...profile.descriptor, capabilities: { ...profile.descriptor.capabilities, [field]: true } },
    }));
    const invalid = JSON.parse(corrected);
    invalid.profiles[1].descriptor.capabilities[field] = "true";
    await choose(new File([JSON.stringify(invalid)], "backup.json"));
    expect(button(t("profile.importReplace"))).toBeUndefined();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(t("profile.error.invalidEntry", { position: 2 }));
    expect(useProfilesStore.getState().profiles).toEqual(original);
    expect(saved).not.toHaveBeenCalled();

    await choose(new File([corrected], "backup.json"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(saved).not.toHaveBeenCalled();
    act(() => button(t("profile.importReplace")).click());
    expect(useProfilesStore.getState().exportJson()).toBe(corrected);
  },
);

it.each(["개수", "바이트"])("백업의 스크립트와 실행 인수 합계가 %s 한도를 넘으면 교체를 막고 한도까지는 복원한다", async kind => {
  const saved = vi.fn();
  vi.stubGlobal("localStorage", { setItem: saved });
  const script = "main.js";
  const limit = kind === "개수" ? Array(MAX_ARGV_COUNT - 1).fill("x")
    : ["가".repeat((MAX_ARGV_TOTAL_BYTES - script.length) / 3)];
  const backup = (argv: string[]) => serializeProfiles([original[0], {
    ...original[1],
    descriptor: { ...original[1].descriptor, program: "/tools/main.js", argv_prefix: argv },
    interpreter: { executable: "/usr/bin/node", scriptArgvPrefix: [script] },
  }]);
  const invalid = backup([...limit, "x"]);
  await choose(new File([invalid], "backup.json"));
  expect(button(t("profile.importReplace"))).toBeUndefined();
  const alert = host.querySelector('[role="alert"]')?.textContent;
  expect(alert).toContain(t("profile.error.invalidEntry", { position: 2 }));
  expect(alert).toContain(kind === "개수"
    ? t("profile.error.argvCount", { count: MAX_ARGV_COUNT + 1, maxCount: MAX_ARGV_COUNT })
    : t("profile.error.argvBytes", { bytes: MAX_ARGV_TOTAL_BYTES + 1, maxBytes: MAX_ARGV_TOTAL_BYTES }));
  expect(useProfilesStore.getState().importJson(invalid).ok).toBe(false);
  expect(useProfilesStore.getState().profiles).toEqual(original);
  expect(saved).not.toHaveBeenCalled();

  const corrected = backup(limit);
  await choose(new File([corrected], "backup.json"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  act(() => button(t("profile.importReplace")).click());
  expect(useProfilesStore.getState().exportJson()).toBe(corrected);
});

it("환경 변수 키가 중복된 백업은 교체 전에 거부하고 수정본은 다시 내보낼 수 있다", async () => {
  const saved = new Map([[PROFILES_STORAGE_KEY, serializeProfiles(original)]]);
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  };
  vi.stubGlobal("localStorage", storage);
  const backup = (key: string) => serializeProfiles([original[0], { ...original[1], env: [
    { key: "REGION", value: "west", secretRef: null },
    { key, value: "east", secretRef: null },
  ] }]);
  const invalid = backup("REGION");
  await choose(new File([invalid], "backup.json"));
  expect.soft(button(t("profile.importReplace"))).toBeUndefined();
  const error = host.querySelector('[role="alert"]')?.textContent;
  expect.soft(error).toContain(t("profile.error.invalidEntry", { position: 2 }));
  expect.soft(error).toContain(t("profile.error.envDuplicate", { key: "REGION", index: 1 }));
  const store = createProfilesStore(() => storage);
  expect(store.getState().importJson(invalid).ok).toBe(false);
  expect(store.getState().profiles).toEqual(original);
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(serializeProfiles(original));

  const corrected = backup("BACKUP_REGION");
  await choose(new File([corrected], "backup.json"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  act(() => button(t("profile.importReplace")).click());
  expect(createProfilesStore(() => storage).getState().exportJson()).toBe(corrected);
});

it.each([
  ["reservation_bytes", null],
  ["reservation_bytes", "3 GiB"],
  ["memory_max_bytes", "0"],
  ["memory_max_bytes", "9223372036854775808"],
  ["pids_max", 0],
  ["pids_max", 1.5],
  ["pids_max", 4294967296],
  ["cpu_slots", null],
  ["cpu_slots", 0],
  ["cpu_slots", 1025],
  ["cpu_max_cores", 0],
  ["cpu_max_cores", 1024.5],
] as const)("백업의 잘못된 %s 값 %s를 거부하고 수정본은 그대로 복원한다", async (field, value) => {
  const saved = new Map([[PROFILES_STORAGE_KEY, serializeProfiles(original)]]);
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, text: string) => saved.set(key, text),
    removeItem: (key: string) => saved.delete(key),
  };
  vi.stubGlobal("localStorage", storage);
  const backup = (limit: string | number | null) => serializeProfiles([original[0], {
    ...original[1], policy: { ...original[1].policy, [field]: limit },
  }]);
  const invalid = backup(value);
  await choose(new File([invalid], "profiles.json"));
  expect.soft(button(t("profile.importReplace"))).toBeUndefined();
  expect.soft(host.querySelector('[role="alert"]')?.textContent).toContain(t("profile.error.invalidEntry", { position: 2 }));
  const store = createProfilesStore(() => storage);
  expect(store.getState().importJson(invalid).ok).toBe(false);
  expect(store.getState().profiles).toEqual(original);
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(serializeProfiles(original));

  const corrected = backup({
    cpu_max_cores: 0.5, cpu_slots: 1024, pids_max: 256,
    reservation_bytes: "3221225472", memory_max_bytes: "3221225472",
  }[field]);
  await choose(new File([corrected], "profiles.json"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  act(() => button(t("profile.importReplace")).click());
  expect(createProfilesStore(() => storage).getState().exportJson()).toBe(corrected);
});

it("백업 이름의 앞뒤 공백을 제거한 뒤 빈 이름과 중복을 거부하고 수정한 이름으로 복원한다", async () => {
  const saved = new Map([[PROFILES_STORAGE_KEY, serializeProfiles(original)]]);
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  };
  vi.stubGlobal("localStorage", storage);
  const selectBackup = (label: string) => choose(new File([
    serializeProfiles([{ ...original[0], label }, ...original.slice(1)]),
  ], "backup.json"));
  await selectBackup("   ");
  expect(button(t("profile.importReplace"))).toBeUndefined();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.labelRequired"));
  await selectBackup(`  ${original[1].label}  `);
  expect(button(t("profile.importReplace"))).toBeUndefined();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.importDuplicate", { label: original[1].label }));
  expect(useProfilesStore.getState().profiles).toEqual(original);
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(serializeProfiles(original));

  await selectBackup("  개발 환경  ");
  act(() => button(t("profile.importReplace")).click());
  expect(useProfilesStore.getState().profiles[0].label).toBe("개발 환경");
  const restored = createProfilesStore(() => storage).getState();
  expect(restored.profileByLabel("개발 환경")?.id).toBe(original[0].id);
  expect(restored.exportJson()).toBe(saved.get(PROFILES_STORAGE_KEY));
});

it.each(["profile.form.cancel", "profile.importReplace"] as const)(
  "백업 미리보기를 닫으면 JSON 가져오기 버튼으로 초점이 돌아간다 (%s)", async action => {
    const opener = button(t("profile.importJson"));
    opener.focus();
    await choose(new File([serializeProfiles([])], "empty.json"));
    const choice = button(t(action));
    choice.focus();
    expect(document.activeElement).toBe(choice);
    act(() => choice.click());
    expect(choice.isConnected).toBe(false);
    expect(document.activeElement === opener).toBe(true);
  },
);

it("손상된 UTF-8을 대체 문자로 가져오지 않고 같은 이름의 수정본만 확인 후 저장한다", async () => {
  const save = vi.fn();
  vi.stubGlobal("localStorage", { setItem: save });
  const backup = [{ ...original[0], label: "복구용 프로필" }];
  const text = serializeProfiles(backup);
  const bytes = new TextEncoder().encode(text);
  bytes[new TextEncoder().encode(text.slice(0, text.indexOf(backup[0].label))).length] = 0xff;
  await choose(new File([bytes], "backup.json"));
  expect(button(t("profile.importReplace"))).toBeUndefined();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("UTF-8");
  expect(useProfilesStore.getState().profiles).toEqual(original);
  expect(save).not.toHaveBeenCalled();

  await choose(new File([text], "backup.json"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(save).not.toHaveBeenCalled();
  act(() => button(t("profile.importReplace")).click());
  expect(useProfilesStore.getState().profiles).toEqual(backup);
  expect(save).toHaveBeenCalledWith(PROFILES_STORAGE_KEY, text);
});

it("파일 읽기 오류에 메시지가 없어도 실패를 알리고 같은 백업을 다시 읽어 취소할 수 있다", async () => {
  const file = new File([serializeProfiles([])], "backup.json");
  vi.spyOn(file, "arrayBuffer").mockRejectedValueOnce(new DOMException("", "NotReadableError"));
  await choose(file);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.importFailed"));
  expect(button(t("profile.importReplace"))).toBeUndefined();
  expect(useProfilesStore.getState().profiles).toEqual(original);

  await choose(file);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain(t("profile.importPreview", { file: file.name, current: original.length, incoming: 0 }));
  act(() => button(t("profile.form.cancel")).click());
  expect(button(t("profile.importReplace"))).toBeUndefined();
  expect(useProfilesStore.getState().profiles).toEqual(original);
});

it("빈 백업도 교체 전 개수를 보여주고, 취소 후 같은 파일을 다시 골라야 적용할 수 있다", async () => {
  const file = new File([serializeProfiles([])], "empty.json");
  await choose(file);
  expect(host.textContent).toContain(t("profile.importPreview", { file: file.name, current: original.length, incoming: 0 }));
  expect(useProfilesStore.getState().profiles).toEqual(original);
  act(() => button(t("profile.form.cancel")).click());
  expect(button(t("profile.importReplace"))).toBeUndefined();
  expect(useProfilesStore.getState().profiles).toEqual(original);

  await choose(file);
  act(() => button(t("profile.importReplace")).click());
  expect(useProfilesStore.getState().profiles).toEqual([]);
  expect(host.textContent).toContain(t("profile.empty"));
});

it("빈 백업 적용 후 직접 선택해야 기본 실행 프로필을 복원하고 저장한다", async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { setItem: (key: string, value: string) => saved.set(key, value) });
  const restore = t("profile.restoreDefaults");
  expect(button(restore)).toBeUndefined();
  await choose(new File([serializeProfiles([])], "empty.json"));
  act(() => button(t("profile.importReplace")).click());
  expect(useProfilesStore.getState().profiles).toEqual([]);

  act(() => button(restore).click());
  const profiles = useProfilesStore.getState().profiles;
  expect(profiles.map(p => p.descriptor.kind)).toEqual(original.map(p => p.descriptor.kind));
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(serializeProfiles(profiles));
  expect(button(restore)).toBeUndefined();
  expect(host.querySelector('[data-testid="profile-import-applied"]')).toBeNull();
});

it("기본 실행 프로필 저장 실패 시 빈 목록을 유지하고 복원을 다시 시도할 수 있다", () => {
  act(() => useProfilesStore.setState({ profiles: [] }));
  vi.stubGlobal("localStorage", undefined);
  const restore = button(t("profile.restoreDefaults"));
  restore.focus();
  act(() => restore.click());
  expect(useProfilesStore.getState().profiles).toEqual([]);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.importSave"));
  expect(document.activeElement === restore).toBe(true);

  vi.stubGlobal("localStorage", { setItem: vi.fn() });
  act(() => restore.click());
  expect(useProfilesStore.getState().profiles).toHaveLength(original.length);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(document.activeElement === button(t("profile.new"))).toBe(true);
});

it.each(["용량 초과", "접근 불가"])("저장소 %s 때 프로필을 유지하고, 같은 백업으로 다시 시도한다", async (failure) => {
  const backup = [{ ...original[0], label: "가져온 프로필" }];
  const previous = serializeProfiles(original);
  const incoming = serializeProfiles(backup);
  const saved = new Map([[PROFILES_STORAGE_KEY, previous]]);
  const writable = { setItem: (key: string, value: string) => saved.set(key, value) };
  vi.stubGlobal("localStorage", failure === "접근 불가" ? undefined : {
    setItem() { throw new DOMException("Storage full", "QuotaExceededError"); },
  });

  await choose(new File([incoming], "backup.json"));
  act(() => button(t("profile.importReplace")).click());
  expect(useProfilesStore.getState().profiles).toEqual(original);
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(previous);
  const alert = host.querySelector('[role="alert"]')!;
  expect(alert.textContent).toBe(t("profile.error.importSave"));
  expect(host.textContent).toContain("backup.json");

  const retry = button(t("profile.importReplace"));
  retry.focus();
  const updates = new MutationObserver(() => {});
  updates.observe(alert, { childList: true, subtree: true, characterData: true });
  act(() => retry.click());
  const changes = updates.takeRecords();
  updates.disconnect();
  expect(changes.length).toBeGreaterThan(0);
  expect(alert.isConnected).toBe(true);
  expect(alert.textContent).toBe(t("profile.error.importSave"));
  expect(document.activeElement).toBe(retry);
  expect(useProfilesStore.getState().profiles).toEqual(original);
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(previous);

  vi.stubGlobal("localStorage", writable);
  act(() => button(t("profile.importReplace")).click());
  expect(useProfilesStore.getState().profiles).toEqual(backup);
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(incoming);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(button(t("profile.importReplace"))).toBeUndefined();
});

it("잘못된 새 파일을 고르면 앞서 읽기 시작한 백업이 뒤늦게 적용 후보로 나타나지 않는다", async () => {
  const slow = new File([], "slow.json");
  let resolve!: (bytes: ArrayBuffer) => void;
  vi.spyOn(slow, "arrayBuffer").mockReturnValue(new Promise<ArrayBuffer>((ok) => { resolve = ok; }));
  await choose(slow);
  await choose(new File([serializeProfiles([original[0], original[0]])], "duplicate.json"));
  await act(async () => resolve(new TextEncoder().encode(serializeProfiles(original)).buffer));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.importDuplicate", { label: original[0].label }));
  expect(button(t("profile.importReplace"))).toBeUndefined();
  expect(useProfilesStore.getState().profiles).toEqual(original);
});

it("삭제 저장에 실패하면 프로필과 편집기를 유지하고 재시도 성공 후에만 닫는다", async () => {
  const first = original[0];
  const remove = () => {
    act(() => button(t("profile.delete")).click());
    act(() => button(t("profile.deleteConfirm")).click());
  };
  await act(async () => button(t("profile.edit")).click());
  vi.stubGlobal("localStorage", {
    setItem() { throw new DOMException("Storage full", "QuotaExceededError"); },
  });
  remove();
  expect(useProfilesStore.getState().profileById(first.id)).toBe(first);
  expect(host.querySelector(".profile-form")).not.toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.deleteFailed", { label: first.label }));

  const setItem = vi.fn();
  vi.stubGlobal("localStorage", { setItem });
  remove();
  expect(setItem).toHaveBeenCalledWith(PROFILES_STORAGE_KEY, serializeProfiles(original.slice(1)));
  expect(useProfilesStore.getState().profileById(first.id)).toBeNull();
  expect(host.querySelector(".profile-form")).toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("삭제 확인 중 같은 프로필을 수정해 저장하면 새 내용은 다시 확인해야 삭제된다", async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { setItem: (key: string, value: string) => saved.set(key, value) });
  await act(async () => button(t("profile.edit")).click());
  const change = (label: string, value: string) => act(() => {
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  change(t("profile.form.nameAria"), "수정한 프로필");
  change(t("profile.form.programAria"), "C:\\Tools\\agent.exe");
  const remove = button(t("profile.delete"));
  act(() => remove.click());
  expect(remove.textContent).toBe(t("profile.deleteConfirm"));
  act(() => button(t("profile.form.save")).click());
  const stored = saved.get(PROFILES_STORAGE_KEY);
  expect(stored).toContain("수정한 프로필");

  act(() => remove.click());
  expect(useProfilesStore.getState().profileById(original[0].id)?.label).toBe("수정한 프로필");
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(stored);
  expect(remove.textContent).toBe(t("profile.deleteConfirm"));
  act(() => remove.click());
  expect(useProfilesStore.getState().profileById(original[0].id)).toBeNull();
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(serializeProfiles(original.slice(1)));
});

it("프로필 삭제를 더블클릭해도 확인 단계에 머물고 별도 클릭으로만 삭제한다", () => {
  const remove = button(t("profile.delete"));
  const click = (detail: number) => act(() => {
    remove.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  });
  click(1);
  click(2);
  expect(useProfilesStore.getState().profileById(original[0].id)).toBe(original[0]);
  expect(remove.textContent).toBe(t("profile.deleteConfirm"));
  click(1);
  expect(useProfilesStore.getState().profileById(original[0].id)).toBeNull();
});

it("삭제 확인 직전 프로필이 교체되면 화면에 남은 이전 버튼으로 새 프로필을 삭제하지 않는다", () => {
  const remove = button(t("profile.delete"));
  act(() => remove.click());
  const replacement = { ...original[0], cwd: "/new-project" };
  act(() => {
    useProfilesStore.setState({ profiles: [replacement] });
    remove.click();
  });
  expect(useProfilesStore.getState().profileById(replacement.id)).toBe(replacement);
  expect(remove.textContent).toBe(t("profile.delete"));
});

it("행의 삭제는 한 번 더 눌러야 지우고, 잠시 두면 원래대로 돌아간다", () => {
  // 예전에는 "편집" 바로 옆 "삭제"를 한 번 누르면 경로·환경 변수·정책이 확인도 되돌리기도 없이 사라졌다.
  vi.useFakeTimers();
  try {
    const rows = () => [...host.querySelectorAll<HTMLLIElement>(".profile-list-item")];
    const deleteIn = (row: HTMLLIElement) => [...row.querySelectorAll("button")].at(-1)!;
    const [first] = original;
    const firstRow = () => rows().find((row) => row.querySelector(".workload-title")?.textContent === first.label)!;

    act(() => deleteIn(firstRow()).click());
    expect(useProfilesStore.getState().profiles).toHaveLength(original.length);
    expect(deleteIn(firstRow()).textContent).toBe(t("profile.deleteConfirm"));

    act(() => { vi.advanceTimersByTime(4_000); });
    expect(deleteIn(firstRow()).textContent).toBe(t("profile.delete"));

    act(() => deleteIn(firstRow()).click());
    act(() => deleteIn(rows()[1]).click());
    expect(deleteIn(firstRow()).textContent).toBe(t("profile.delete"));
    expect(useProfilesStore.getState().profiles).toHaveLength(original.length);

    act(() => deleteIn(rows()[1]).click());
    expect(useProfilesStore.getState().profiles.map((p) => p.id)).toEqual(original.filter((_, i) => i !== 1).map((p) => p.id));
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { language: "ko" as const, edit: "편집", remove: "삭제", confirm: "한 번 더 누르면 삭제" },
  { language: "en" as const, edit: "Edit", remove: "Delete", confirm: "Click again to delete" },
])("$language 프로필별 편집·삭제 버튼과 삭제 확인 단계를 접근 가능한 이름으로 구분한다", async ({ language, edit, remove, confirm }) => {
  const previousLanguage = useI18nStore.getState().language;
  act(() => useI18nStore.setState({ language }));
  try {
    const [first, second] = original;
    const byName = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".profile-list button")]
      .find((item) => item.getAttribute("aria-label") === name)!;

    expect(byName(`${edit}: ${first.label}`)).toBeDefined();
    expect(byName(`${edit}: ${second.label}`)).toBeDefined();
    await act(async () => byName(`${edit}: ${second.label}`).click());
    expect(host.querySelector(".profile-form h3")?.textContent).toBe(t("profile.form.editTitle", { label: second.label }));

    act(() => byName(`${remove}: ${first.label}`).click());
    expect(byName(`${confirm}: ${first.label}`)).toBeDefined();
    expect(byName(`${remove}: ${second.label}`)).toBeDefined();
    expect(useProfilesStore.getState().profiles).toHaveLength(original.length);
    act(() => byName(`${confirm}: ${first.label}`).click());
    expect(useProfilesStore.getState().profiles.map((profile) => profile.id))
      .toEqual(original.filter((profile) => profile.id !== first.id).map((profile) => profile.id));
  } finally {
    act(() => useI18nStore.setState({ language: previousLanguage }));
  }
});
