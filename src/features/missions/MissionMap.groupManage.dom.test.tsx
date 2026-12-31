import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { openMissionFleet } from "./entryPoints";
import { MissionList } from "./MissionList";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue } from "./testSupport";

// 그룹 이름 변경·삭제는 '다른 보기 → 그룹별 → 편집'에만 있어, 처음 열리는 3D 공간과 작업별에서는 찾을 수 없었다.
const keys = ["iyagi.missionGroups.v1.", "iyagi.fleet.view.v1."].map(k => k + loadedProjectId());
const [groupsKey, viewKey] = keys;
let previous: ReturnType<typeof useWorkbenchStore.getState>;
let client: ReturnType<typeof installMockClient>;

beforeEach(() => {
  resetAllMissionState();
  previous = useWorkbenchStore.getState();
  keys.forEach(k => localStorage.removeItem(k));
  localStorage.setItem(groupsKey, JSON.stringify([
    { id: "launch", name: "Launch", members: ["one", "two"] },
    { id: "search", name: "Search", members: ["three"] },
  ]));
  client = installMockClient({ resourceIntervalMs: 0 });
  const items = ["one", "two", "three", "four"].map(id => fakeMission({ id, title: "Task-" + id, repository_path: "/work/" + id }));
  vi.spyOn(client, "missionList").mockResolvedValue({ items, next_cursor: null });
});

afterEach(() => {
  client.dispose();
  keys.forEach(k => localStorage.removeItem(k));
  useWorkbenchStore.setState(previous);
  resetAllMissionState();
});

async function openFleet(missionProtocol: number | null = 1) {
  useWorkbenchStore.setState({ missionProtocol, activeTabId: null, tabs: [] });
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  await flushAsync();
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => ui.container.querySelector<T>(selector);
  return {
    ui, find,
    name: () => find<HTMLInputElement>('.mission-group-editor input[type="text"]'),
    view: (key: string) => click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t(key))!),
    groups: () => (JSON.parse(localStorage.getItem(groupsKey)!) as { name: string }[]).map(group => group.name),
  };
}

it("3D 공간의 그룹 구역 '편집'은 그 그룹의 편집기를 이름 입력에 초점을 둔 채 열고, 거기서 그룹만 지운다", async () => {
  const { ui, find, name, view, groups } = await openFleet();
  try {
    expect(ui.container.querySelectorAll("[data-space-id]")).toHaveLength(4);
    // 저장소 구역에는 지울 그룹이 없다.
    expect([...ui.container.querySelectorAll("[data-zone-edit]")].map(b => b.getAttribute("data-zone-edit")).sort()).toEqual(["launch", "search"]);
    const edit = find("[data-zone-edit=launch]")!;
    expect(edit.textContent).toBe(t("missions.groups.edit"));
    expect(edit.getAttribute("aria-label")).toBe(t("missions.groups.editNamed", { name: "Launch" }));
    edit.focus();
    click(edit);
    expect(name()?.value).toBe("Launch");
    expect(document.activeElement).toBe(name());
    expect(find("[data-manage-groups]")?.getAttribute("aria-pressed")).toBe("true");

    const remove = find(".mission-group-buttons .link")!;
    click(remove);
    expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
    expect(groups()).toEqual(["Launch", "Search"]);
    click(remove);
    expect(groups()).toEqual(["Search"]);

    // 그룹만 사라지고 방은 저장소 구역으로 돌아온다.
    view("missions.map.spaces");
    expect(ui.container.querySelectorAll("[data-space-id]")).toHaveLength(4);
    expect([...ui.container.querySelectorAll("[data-zone-edit]")].map(b => b.getAttribute("data-zone-edit"))).toEqual(["search"]);
  } finally {
    ui.unmount();
  }
});

it.each(["missions.map.spaces", "missions.map.cards"])("%s 머리줄의 '그룹 관리'는 그룹 화면을 열고, 구역 '편집'은 다른 그룹에 남긴 초안을 지우지 않는다", async start => {
  const { ui, find, name, view } = await openFleet();
  try {
    view(start);
    const manage = find("[data-manage-groups]")!;
    expect(manage.textContent).toBe(t("missions.groups.manage"));
    expect(manage.getAttribute("aria-pressed")).toBe("false");
    click(manage);
    expect(manage.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem(viewKey)).toBe("groups");
    expect(find(".mission-group-tools")).not.toBeNull();
    // 작업이 없는 그룹도 여기서는 보이므로 지울 수 있다.
    expect(ui.container.querySelectorAll("[data-edit-group]")).toHaveLength(2);

    click(find("[data-edit-group=launch]"));
    setValue(name()!, "Launch draft");
    view("missions.map.spaces");
    click(find("[data-zone-edit=search]"));
    expect(name()?.value).toBe("Search");
    expect(document.activeElement).toBe(name());
    const resume = find("[data-edit-group=launch]")!;
    expect(resume.textContent).toBe(t("missions.groups.resume"));
    click(resume);
    expect(name()?.value).toBe("Launch draft");

    // 같은 그룹으로 돌아오면 그 초안을 이어 연다.
    view("missions.map.spaces");
    click(find("[data-zone-edit=launch]"));
    expect(name()?.value).toBe("Launch draft");
  } finally {
    ui.unmount();
  }
});

it("새 AI 작업을 쓸 수 없어 그룹 화면이 없으면 두 버튼도 내지 않는다", async () => {
  const { ui, find } = await openFleet(null);
  try {
    expect(ui.container.querySelectorAll("[data-space-id]")).toHaveLength(4);
    expect(find("[data-manage-groups]")).toBeNull();
    expect(find("[data-zone-edit]")).toBeNull();
  } finally {
    ui.unmount();
  }
});
