import { expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { openMissionList } from "./entryPoints";
import { MissionList } from "./MissionList";
import { repositoryName } from "./missionStatus";
import { fakeMission, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";

it("검색 결과에서 같은 제목의 작업을 POSIX 저장소 이름으로 구분하고 해당 행으로 이동한다", async () => {
  const previous = useWorkbenchStore.getState();
  resetAllMissionState();
  const items = ["/work/team\\api", "/work/api", "/work/web"].map(repository_path =>
    fakeMission({ title: "리뷰", repository_path }));
  vi.spyOn(installMockClient(), "missionList").mockResolvedValue({ items, next_cursor: null });
  openMissionList();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  try {
    await flushAsync();
    const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
    setValue(search, "api");
    const names = () => [...ui.container.querySelectorAll(".mission-list-repo")].map(el => el.textContent);
    expect(names().sort()).toEqual(["api", "team\\api"]);
    setValue(search, "team");
    expect(names()).toEqual(["team\\api"]);
    pressKey(search, "ArrowDown");
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-open"));
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    resetAllMissionState();
  }
});

it("경로 끝의 구분자와 POSIX 이름 끝의 역슬래시를 구별한다", () => {
  expect(repositoryName("/work/api\\/")).toBe("api\\");
  expect(repositoryName("C:\\work\\api\\")).toBe("api");
  expect(repositoryName("\\\\server\\share\\api")).toBe("api");
  expect(repositoryName("/")).toBe("/");
});
