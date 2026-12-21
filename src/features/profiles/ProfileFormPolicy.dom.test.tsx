import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { t } from "../../i18n";
import { ProfileForm } from "./ProfileForm";
import { defaultPolicyDraft, draftToProfilePolicy, fromProfilePolicy } from "./policyDraft";
import { createProfilesStore, seedProfiles, useProfilesStore } from "./profileStore";

/** 상한 세 칸(메모리·CPU·프로세스 수) — 특성 값이 바뀌어도 가리키는 칸이 바뀌지 않게 자리로 고른다. */
const MEMORY_CAP = ".caps-editor label:nth-of-type(1) input";
const CPU_CAP = ".caps-editor label:nth-of-type(2) input";
const PIDS_CAP = ".caps-editor label:nth-of-type(3) input";

it.each([
  ["cpu_slots", ".policy-editor input[min='1']", 1024],
  ["cpu_max_cores", CPU_CAP, 1024],
  ["pids_max", ".caps-editor input[min='1']", 0xffff_ffff],
] as const)("%s 상한을 초과하면 입력을 유지하고 상한값으로 고치면 제출할 수 있다", async (_, selector, max) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(<ProfileForm profile={seedProfiles()[0]} platform="other" />));
  const field = host.querySelector<HTMLInputElement>(selector)!;
  const input = (value: number) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, String(value));
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  input(max + 1);
  expect(field.form!.checkValidity()).toBe(false);
  expect(field.validity.rangeOverflow).toBe(true);
  expect(field.value).toBe(String(max + 1));
  input(max);
  expect(field.form!.checkValidity()).toBe(true);
});

/** 저장 폼 하나와 값 입력 도우미. 두 상한 검사가 같은 준비를 쓴다. */
async function mountForm() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(<ProfileForm profile={seedProfiles()[0]} platform="other" />));
  return (selector: string, value: number | string) => act(() => {
    const field = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, String(value));
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// 데몬은 셋 다 0을 거절한다(launch.rs `LaunchPolicy::validate`: 메모리·프로세스 수는 양수, CPU은 (0, 1024], 메모리는 u64 안).
// 바닥 바로 아래 값은 데몬이 받아도 뜻대로 적용되지 않는다: CPU 0.005는 Linux cgroup 최소 할당량(100 ms 주기에 1 ms)에
// 못 미치고, 메모리 0.009 GiB는 이 칸이 소수 둘째 자리까지 보여 0으로 되돌아온다. 두 폼(프로필 저장·관리 실행)은
// 브라우저 폼 검증으로 저장·실행 전에 막는다.
it.each([
  ["메모리", 0, "rangeUnderflow", MEMORY_CAP],
  ["메모리", -1, "rangeUnderflow", MEMORY_CAP],
  ["메모리", 0.009, "rangeUnderflow", MEMORY_CAP],
  ["메모리", 2 ** 34, "rangeOverflow", MEMORY_CAP],
  ["CPU", 0, "rangeUnderflow", CPU_CAP],
  ["CPU", -1, "rangeUnderflow", CPU_CAP],
  ["CPU", 0.005, "rangeUnderflow", CPU_CAP],
  ["CPU", 1024.5, "rangeOverflow", CPU_CAP],
  ["프로세스 수", 0, "rangeUnderflow", PIDS_CAP],
  ["프로세스 수", -1, "rangeUnderflow", PIDS_CAP],
  ["프로세스 수", 1.5, "stepMismatch", PIDS_CAP],
] as const)("%s 상한에 %s를 넣으면 제출할 수 없다(%s)", async (_, value, reason, selector) => {
  const input = await mountForm();
  input(selector, value);
  const field = document.querySelector<HTMLInputElement>(selector)!;
  expect(field.form!.checkValidity()).toBe(false);
  expect(field.validity[reason]).toBe(true);
  expect(field.value).toBe(String(value));
});

// 경계값과 데몬이 받는 값은 막지 않는다 — 바닥(0.01), 0.25 눈금에 없던 값(0.3·1.2 GiB), 눈금이 아예 없어 소수 셋째 자리 값(0.125 GiB = 128 MiB),
// 끝값(1024코어, u32·u64 끝).
it.each([
  ["메모리", 0.01, MEMORY_CAP],
  ["메모리", 0.07, MEMORY_CAP],
  ["메모리", 0.125, MEMORY_CAP],
  ["메모리", 0.3, MEMORY_CAP],
  ["메모리", 1.2, MEMORY_CAP],
  ["메모리", 1.75, MEMORY_CAP],
  ["메모리", 2 ** 34 - 1, MEMORY_CAP],
  ["CPU", 0.01, CPU_CAP],
  ["CPU", 0.5, CPU_CAP],
  ["CPU", 1024, CPU_CAP],
  ["프로세스 수", 1, PIDS_CAP],
  ["프로세스 수", 4294967295, PIDS_CAP],
] as const)("%s 상한 %s는 제출할 수 있다", async (_, value, selector) => {
  const input = await mountForm();
  input(selector, value);
  const field = document.querySelector<HTMLInputElement>(selector)!;
  expect(field.form!.checkValidity()).toBe(true);
  expect(field.validity.valid).toBe(true);
});

it("메모리 바닥 값은 저장한 뒤 폼을 다시 열어도 같게 보인다 — 바닥이 0.01인 까닭", () => {
  const reopened = (memoryMaxGiB: number) =>
    fromProfilePolicy(draftToProfilePolicy({ ...defaultPolicyDraft(), memoryMaxGiB })).memoryMaxGiB;
  expect(reopened(0.01)).toBe(0.01);
  expect(reopened(0.004)).toBe(0);
});

it("세 상한을 비워 두면(미설정) 제출할 수 있다", async () => {
  const input = await mountForm();
  for (const selector of [MEMORY_CAP, CPU_CAP, PIDS_CAP]) input(selector, "");
  const form = document.querySelector<HTMLFormElement>("form")!;
  expect(form.checkValidity()).toBe(true);
});

it("이름 변경 저장을 재시도해도 편집하지 않은 예약량과 메모리 상한의 바이트를 보존한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProfilesStore.getState().profiles;
  const base = seedProfiles()[0];
  const policy = { ...base.policy, reservation_bytes: "1074790400", memory_max_bytes: "2148532224" };
  const profile = { ...base, descriptor: { ...base.descriptor, program: "/tools/agent" }, policy };
  useProfilesStore.setState({ profiles: [profile] });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    useProfilesStore.setState({ profiles: previous });
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(<ProfileForm profile={profile} platform="other" />));
  const name = host.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.nameAria")}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Renamed");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = () => act(() => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  vi.stubGlobal("localStorage", undefined);
  save();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("profile.error.importSave"));
  expect(name.value).toBe("Renamed");

  const storage = new Map<string, string>();
  const local = { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) };
  vi.stubGlobal("localStorage", local);
  const reload = () => createProfilesStore(() => local).getState().profileByLabel("Renamed")?.policy;
  save();
  expect(reload()).toEqual(policy);

  act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="${t("policy.reservation.increase")}"]`)!.click());
  save();
  expect(reload()).toEqual({ ...policy, reservation_bytes: "1342177280" });
});
