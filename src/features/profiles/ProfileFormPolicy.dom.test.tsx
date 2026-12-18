import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { t } from "../../i18n";
import { ProfileForm } from "./ProfileForm";
import { createProfilesStore, seedProfiles, useProfilesStore } from "./profileStore";

it.each([
  ["cpu_slots", ".policy-editor input[min='1']", 1024],
  ["cpu_max_cores", ".caps-editor input[min='0.1']", 1024],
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
