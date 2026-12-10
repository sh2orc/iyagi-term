/**
 * 환경 변수 행 두 개의 이름을 비워 두고 저장하면 "이름이 비어 있습니다" 뒤에 "환경 변수 ''가
 * 중복됩니다"가 붙었다. 빈 이름은 이미 제 문구가 있고, 이름이 같은 것도 아니다.
 */

import { expect, it } from "vitest";
import { t } from "../../i18n";
import { validateEnvEntries } from "./validation";

it("이름이 빈 행끼리는 중복으로 알리지 않는다", () => {
  const result = validateEnvEntries([
    { key: "", value: "a", secretRef: null },
    { key: "", value: "b", secretRef: null },
  ]);
  expect(result.issues.map((issue) => issue.message)).toEqual([
    t("profile.error.envKeyEmpty"),
    t("profile.error.envKeyEmpty"),
  ]);
});

it("이름이 같은 행은 계속 중복으로 알린다", () => {
  const result = validateEnvEntries([
    { key: "FOO", value: "a", secretRef: null },
    { key: "FOO", value: "b", secretRef: null },
  ]);
  expect(result.issues.map((issue) => issue.message)).toEqual([t("profile.error.envDuplicate", { key: "FOO", index: 1 })]);
});
