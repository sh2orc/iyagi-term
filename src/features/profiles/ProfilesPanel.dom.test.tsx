import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { ProfilesPanel } from "./ProfilesPanel";
import { seedProfiles, serializeProfiles, useProfilesStore } from "./profileStore";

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
