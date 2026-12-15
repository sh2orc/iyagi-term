import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { ProfilesPanel } from "./ProfilesPanel";
import * as probeModule from "./probe";
import { createProfilesStore, PROFILES_STORAGE_KEY, seedProfiles, serializeProfiles, useProfilesStore } from "./profileStore";
import type { SystemProbe } from "./probeTypes";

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

async function choose(file: File) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}

function button(label: string) {
  return [...host.querySelectorAll("button")].find((el) => el.textContent === label)!;
}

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
  await act(async () => button(t(mode === "편집" ? "profile.edit" : "profile.new")).click());
  change(field(name), "작업용");
  change(field(program), path);
  vi.stubGlobal("localStorage", undefined);
  save();

  expect(host.querySelector('.profile-form [role="alert"]')?.textContent).toBe(t("profile.error.importSave"));
  expect(host.querySelector('.profile-form [role="status"]')).toBeNull();
  expect(field(name).value).toBe("작업용");
  expect(field(program).value).toBe(path);
  expect(useProfilesStore.getState().profiles).toEqual(original);
  expect(reload().profiles).toEqual(original);

  vi.stubGlobal("localStorage", storage);
  save();
  const profile = reload().profileByLabel("작업용")!;
  expect(profile.descriptor.program).toBe(path);
  expect(useProfilesStore.getState().profileById(profile.id)).toEqual(profile);
  if (mode === "편집") {
    expect(profile.id).toBe(original[0].id);
    expect(host.querySelector('.profile-form [role="status"]')?.textContent).toBe(t("profile.form.saved"));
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

it("같은 경로를 다시 확인하지 못해도 기존 프로필의 마지막 확인 버전을 보존한다", async () => {
  const editor = await openVersionEditor(async () => null);
  editor.editProgram(" /tools//first ");
  await act(async () => editor.query.click());
  expect(editor.status.textContent).toBe(t("profile.version.unavailable"));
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
  act(() => button(t("profile.restoreDefaults")).click());
  expect(useProfilesStore.getState().profiles).toEqual([]);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.importSave"));

  vi.stubGlobal("localStorage", { setItem: vi.fn() });
  act(() => button(t("profile.restoreDefaults")).click());
  expect(useProfilesStore.getState().profiles).toHaveLength(original.length);
  expect(host.querySelector('[role="alert"]')).toBeNull();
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
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.importSave"));
  expect(host.textContent).toContain("backup.json");

  vi.stubGlobal("localStorage", writable);
  act(() => button(t("profile.importReplace")).click());
  expect(useProfilesStore.getState().profiles).toEqual(backup);
  expect(saved.get(PROFILES_STORAGE_KEY)).toBe(incoming);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(button(t("profile.importReplace"))).toBeUndefined();
});

it("잘못된 새 파일을 고르면 앞서 읽기 시작한 백업이 뒤늦게 적용 후보로 나타나지 않는다", async () => {
  const slow = new File([], "slow.json");
  let resolve!: (text: string) => void;
  vi.spyOn(slow, "text").mockReturnValue(new Promise<string>((ok) => { resolve = ok; }));
  await choose(slow);
  await choose(new File([serializeProfiles([original[0], original[0]])], "duplicate.json"));
  await act(async () => resolve(serializeProfiles(original)));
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
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.importSave"));

  const setItem = vi.fn();
  vi.stubGlobal("localStorage", { setItem });
  remove();
  expect(setItem).toHaveBeenCalledWith(PROFILES_STORAGE_KEY, serializeProfiles(original.slice(1)));
  expect(useProfilesStore.getState().profileById(first.id)).toBeNull();
  expect(host.querySelector(".profile-form")).toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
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
