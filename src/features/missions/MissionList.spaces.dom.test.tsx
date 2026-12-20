import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { openMissionFleet } from "./entryPoints";
import { MissionList } from "./MissionList";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState } from "./testSupport";

it("3D 공간은 고른 바로 그 렌더에 방을 그리고 다른 청크를 기다리게 하지 않는다", async () => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [fakeMission({
    role_bindings: [{ role: "lead", primary_binding_id: "cli-1", fallback_binding_ids: [] }],
  })], next_cursor: null });
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={() => undefined} />);
  try {
    await flushAsync();
    const spaces = [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-map header button")]
      .find(button => button.textContent === t("missions.map.spaces"))!;
    // await 없이 확인한다. 예전에는 FleetSpaces 청크가 도착할 때까지 '불러오는 중'만 보였다.
    click(spaces);
    expect(ui.container.querySelectorAll("[data-space-id]")).toHaveLength(1);
    expect(ui.container.querySelector(".fleet-spaces-loading")).toBeNull();
    expect(spaces.getAttribute("aria-pressed")).toBe("true");
  } finally {
    ui.unmount();
    client.dispose();
    resetAllMissionState();
  }
});
