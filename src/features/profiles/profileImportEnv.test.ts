import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { createProfilesStore, parseProfileImport, serializeProfiles } from "./profileStore";

it("값과 보안 저장소 참조가 함께 있는 백업은 거부하고 수정 후 다시 가져온다", () => {
  const storage = { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() };
  const store = createProfilesStore(() => storage);
  const original = store.getState().profiles;
  storage.setItem.mockClear();
  const entry = { key: "TOKEN", value: "unexpected", secretRef: "keychain:token" };
  const backup = serializeProfiles([{ ...original[0], env: [entry] }]);

  expect(() => parseProfileImport(backup)).toThrow(t("profile.error.envValueRequired"));
  expect(store.getState().importJson(backup).ok).toBe(false);
  expect(store.getState().profiles).toBe(original);
  expect(storage.setItem).not.toHaveBeenCalled();

  const corrected = { ...entry, value: null };
  const valid = serializeProfiles([{ ...original[0], env: [corrected] }]);
  expect(store.getState().importJson(valid).ok).toBe(true);
  expect(store.getState().profiles[0].env).toEqual([corrected]);
  expect(store.getState().exportJson()).toBe(valid);
});
