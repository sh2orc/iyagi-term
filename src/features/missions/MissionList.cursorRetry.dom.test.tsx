import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { MissionList } from "./MissionList";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue } from "./testSupport";

it("보관함 조회 중 커서가 반복되면 검색어와 필터를 유지하고 첫 페이지부터 다시 시도한다", async () => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const archived = { archived_at: "2026-09-13T02:00:00.000Z", state: "completed", phase: "done" } as const;
  const match = fakeMission({ ...archived, title: "결제 수정" });
  const other = fakeMission({ ...archived, title: "로그인" });
  const list = vi.spyOn(client, "missionList")
    .mockResolvedValueOnce({ items: [], next_cursor: null })
    .mockResolvedValueOnce({ items: [other], next_cursor: "a" })
    .mockResolvedValueOnce({ items: [], next_cursor: "a" })
    .mockResolvedValueOnce({ items: [other, match], next_cursor: null });
  const ui = renderUi(<MissionList onClose={() => undefined} />);
  const root = ui.container;
  try {
    await flushAsync();
    const search = root.querySelector<HTMLInputElement>("input[type=search]")!;
    const filter = root.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-archived]")!;
    setValue(search, "결제");
    click(filter);
    await flushAsync();
    expect(root.querySelector("[data-testid=mission-error]")?.textContent).toContain("Mission list cursor repeated");
    expect(root.querySelector("#mission-list-status")?.textContent).toBe("");
    const retry = root.querySelector<HTMLButtonElement>('[data-action="retry"]');
    expect(retry?.textContent).toBe(t("missions.error.action.retry"));
    click(retry!);
    await flushAsync();
    expect(list.mock.calls.map(([p]) => [p.archived, p.cursor])).toEqual([
      [false, null], [true, null], [true, "a"], [true, null],
    ]);
    expect(root.querySelector("[data-testid=mission-error]")).toBeNull();
    expect(filter.getAttribute("aria-pressed")).toBe("true");
    expect(search.value).toBe("결제");
    expect([...root.querySelectorAll<HTMLElement>("[data-testid=mission-list-row]")].map(row => row.dataset.missionId)).toEqual([match.id]);
  } finally {
    ui.unmount();
    list.mockRestore();
    client.dispose();
    resetAllMissionState();
  }
});
