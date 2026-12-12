import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { MissionSettings } from "./MissionSettings";
import { click, compatibleBinding, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue } from "./testSupport";

it("warns when saved connections do not support their assigned team roles", async () => {
  const previousLanguage = useI18nStore.getState().language;
  resetAllMissionState();
  const client = installMockClient();
  const base = compatibleBinding();
  const readOnly = {
    ...base, label: "Read-only model", model_id: "read-only",
    capabilities: { ...base.capabilities, scoped_write: { supported: false, reason_code: "not_supported" } },
  };
  client.runtimeDetect = vi.fn(async () => ({ runtimes: [] }));
  client.bindingList = vi.fn(async () => ({ bindings: [readOnly] }));
  const save = vi.spyOn(client, "templateSave");
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync();
    const card = ui.container.querySelector<HTMLElement>('[data-setting-id="missionTeams"]')!;
    const name = [...card.querySelectorAll("label")].find((label) => label.firstChild?.textContent === t("missions.settings.teamName"))!.querySelector("input")!;
    const all = card.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.settings.allRoles")}"]`)!;
    setValue(name, "Read-only team");
    setValue(all, readOnly.id);
    const saveButton = [...card.querySelectorAll("button")].find((button) => button.textContent === t("missions.settings.saveTeam"))!;
    click(saveButton);
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].template.role_bindings).toHaveLength(4);
    expect(ui.container.querySelector('[data-testid="mission-settings-notice"]')?.textContent).toBe(
      t("missions.settings.teamSavedUnsupported", { roles: [t("missions.role.builder"), t("missions.role.integrator")].join(", ") }),
    );
  } finally {
    ui.unmount();
    resetAllMissionState();
    useI18nStore.setState({ language: previousLanguage });
  }
});
