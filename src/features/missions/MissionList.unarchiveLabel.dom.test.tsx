import { act } from "react";
import { expect, it } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { setMissionClient } from "./clientAccess";
import { MissionList } from "./MissionList";
import { click, fakeMission, flushAsync, renderUi, resetAllMissionState } from "./testSupport";

it("identifies which archived mission each unarchive button affects", async () => {
  const previousLanguage = useI18nStore.getState().language;
  const previousProtocol = useWorkbenchStore.getState().missionProtocol;
  resetAllMissionState();
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const first = fakeMission({ title: "인증", repository_path: "/work/alpha", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z" });
  const second = fakeMission({ title: "배포", repository_path: "/work/beta", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z" });
  setMissionClient({ missionList: async ({ archived }: { archived: boolean }) => ({ items: archived ? [first, second] : [], next_cursor: null }) } as unknown as DaemonClient);
  const ui = renderUi(<MissionList onClose={() => {}} />);
  try {
    await flushAsync();
    click(ui.container.querySelector('[data-testid="mission-list-filter-archived"]')!);
    await flushAsync();
    const label = (id: string) => ui.container.querySelector(`[data-mission-id="${id}"] [data-testid="mission-list-unarchive"]`)?.getAttribute("aria-label");
    expect(label(first.id)).toBe("인증 · alpha 보관 해제");
    expect(label(second.id)).toBe("배포 · beta 보관 해제");
    act(() => useI18nStore.setState({ language: "en" }));
    expect(label(first.id)).toBe("Unarchive 인증 · alpha");
    expect(label(second.id)).toBe("Unarchive 배포 · beta");
  } finally {
    ui.unmount();
    resetAllMissionState();
    useI18nStore.setState({ language: previousLanguage });
    useWorkbenchStore.setState({ missionProtocol: previousProtocol });
  }
});
