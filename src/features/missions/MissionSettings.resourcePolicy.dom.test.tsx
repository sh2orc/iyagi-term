/**
 * 잘못된 자원 정책만 저장 전에 복구를 안내하고 기본값으로 되돌린다.
 */
import { beforeEach, expect, it, vi } from "vitest";
import type { RuntimeDetectResult } from "../../generated/RuntimeDetectResult";
import type { MockDaemonClient } from "../daemon/mockClient";
import { MissionSettings } from "./MissionSettings";
import { defaultResourcePolicy, newBinding } from "./configuration";
import { t, useI18nStore } from "../../i18n";
import { click, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

/** Quick setup detects on mount; keep this independent of the host's installed CLIs. */
function fixture(): MockDaemonClient {
  const client = installMockClient();
  client.runtimeDetect = vi.fn(async (): Promise<RuntimeDetectResult> => ({ runtimes: [] }));
  return client;
}

/** Pick the stored connection in "Saved models" and press "Save model"; returns what was sent. */
async function resave(client: MockDaemonClient, id: string, expectRepair: boolean) {
  const handle = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const field = (key: string) =>
      [...handle.container.querySelectorAll("label")].find((label) => label.firstChild?.textContent === t(key))!
        .querySelector("input,select") as HTMLInputElement | HTMLSelectElement;
    const select = field("missions.settings.savedModels");
    setValue(select, id);
    await flushAsync();
    const save = vi.spyOn(client, "bindingSave");
    const action = t("missions.settings.saveModel");
    const button = [...handle.container.querySelectorAll("button")].find(item => item.textContent === action)!;
    const hint = t("missions.settings.resourceRepairHint", { action });
    expect(handle.container.textContent?.includes(hint)).toBe(expectRepair);
    if (expectRepair) {
      const description = button.getAttribute("aria-describedby")!;
      expect(document.getElementById(description)?.textContent).toBe(hint);
      expect(select.getAttribute("aria-describedby")).toBe(description);
    }
    click(button);
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(handle.container.textContent).not.toContain(hint);
    expect(button.hasAttribute("aria-describedby")).toBe(false);
    expect(select.hasAttribute("aria-describedby")).toBe(false);
    expect(handle.container.querySelector("[data-testid=mission-settings-notice]")?.textContent).toBe(t("missions.settings.saved"));
    return save.mock.calls[0][0];
  } finally {
    handle.unmount();
  }
}

it.each(["ko", "en"] as const)("%s 잘못된 자원 정책으로 저장된 연결은 다시 저장하면 기본 정책으로 바로잡힌다", async (language) => {
  useI18nStore.setState({ language });
  const client = fixture();
  const legacy = (await client.bindingSave({
    request_id: crypto.randomUUID(),
    expected_revision: "0",
    binding: { ...newBinding(), label: "Legacy", program: "/fixture/cli", model_id: "model", resource_policy: { ...defaultResourcePolicy(), cpu_slots: 0 } },
  })).binding;
  expect(legacy.resource_policy.cpu_slots).toBe(0);
  const sent = await resave(client, legacy.id, true);
  expect(sent.binding.resource_policy).toEqual(defaultResourcePolicy());
  expect(sent).toMatchObject({ expected_revision: legacy.revision, binding: { id: legacy.id, label: "Legacy", model_id: "model" } });
});

it("올바른 자원 정책은 다시 저장해도 그대로 보낸다", async () => {
  const client = fixture();
  const custom = { ...defaultResourcePolicy(), cpu_slots: 2, reservation_bytes: "4294967296", enforcement: "prefer" as const };
  const stored = (await client.bindingSave({
    request_id: crypto.randomUUID(),
    expected_revision: "0",
    binding: { ...newBinding(), label: "Custom", program: "/fixture/cli", model_id: "model", resource_policy: custom },
  })).binding;
  const sent = await resave(client, stored.id, false);
  expect(sent.binding.resource_policy).toEqual(custom);
});
