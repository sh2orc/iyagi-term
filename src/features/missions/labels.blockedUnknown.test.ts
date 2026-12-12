import { describe, expect, it } from "vitest";
import { t } from "../../i18n";
import { blockedReasonLabel } from "./labels";

describe("unknown orchestration block reasons", () => {
  it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "Some(constructor)"])(
    "uses the normal unknown label for %s", (reason) => {
      expect(blockedReasonLabel(t, reason)).toBe(t("missions.blocked.unknown"));
    },
  );

  it("continues to translate known and normalized reasons", () => {
    expect(blockedReasonLabel(t, "dependency_failed")).toBe(t("missions.blocked.dependencyFailed"));
    expect(blockedReasonLabel(t, "Some(ProviderUnavailable)")).toBe(t("missions.blocked.providerUnavailable"));
    expect(blockedReasonLabel(t, "capability_extra")).toBe(t("missions.blocked.capability"));
  });
});
