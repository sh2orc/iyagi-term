import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { ProfilesPanel } from "./ProfilesPanel";
import { seedProfiles, serializeProfiles, useProfilesStore } from "./profileStore";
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
