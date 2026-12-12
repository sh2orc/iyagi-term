import { act } from "react";
import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { TeamList } from "./TeamList";
import { click, fakeMission, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

it("names the task status filters separately from the task list", () => {
  const previousLanguage = useI18nStore.getState().language;
  resetAllMissionState();
  const mission = fakeMission();
  seedStore({ missions: [mission], tasks: [fakeTask(mission.id, "planned")] });
  const onFilterChange = vi.fn();
  const ui = renderUi(<TeamList missionId={mission.id} selectedTaskId={null} filter="all" search=""
    onSelectTask={() => {}} onFilterChange={onFilterChange} onSearchChange={() => {}} />);
  try {
    const section = ui.container.querySelector<HTMLElement>("section.mission-team")!;
    const group = section.querySelector<HTMLElement>('.mission-team-filters[role="group"]')!;
    for (const language of ["ko", "en"] as const) {
      act(() => useI18nStore.setState({ language }));
      expect(section.getAttribute("aria-label")).toBe(t("missions.team.listAria"));
      expect(group.getAttribute("aria-label")).toBe(t("missions.list.filterAria"));
      expect(group.getAttribute("aria-label")).not.toBe(section.getAttribute("aria-label"));
    }
    const done = group.querySelector<HTMLButtonElement>('[data-testid="filter-done"]')!;
    click(done);
    expect(onFilterChange).toHaveBeenCalledWith("done");
  } finally {
    ui.unmount();
    resetAllMissionState();
    useI18nStore.setState({ language: previousLanguage });
  }
});
