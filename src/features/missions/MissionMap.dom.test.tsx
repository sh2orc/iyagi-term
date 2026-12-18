import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import { MissionMap } from "./MissionMap";
import { click, fakeMission, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

it("모든 페이지의 작업을 한 번씩 표시하고 상태와 저장소별로 묶어 팀 관제를 연다", () => {
  const missions = Array.from({ length: 9 }, (_, i) => fakeMission({
    title: `Build ${i}`, repository_path: i < 6 ? "/one/api" : "/two/api",
  }));
  missions[1].open_decision_count = 1;
  missions[2].phase = "awaiting_acceptance";
  missions[3].state = "failed";
  const open = vi.fn();
  const ui = renderUi(<MissionMap missions={missions} cliByBinding={null} onOpen={open} />);
  try {
    const nodes = () => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-map-id]")];
    expect(nodes()).toHaveLength(9);
    expect(nodes().filter(n => n.dataset.lane === "action")).toHaveLength(2);
    expect(nodes().filter(n => n.dataset.lane === "review")).toHaveLength(1);
    click([...ui.container.querySelectorAll("header button")].find(b => b.textContent === t("missions.map.repository"))!);
    expect([...ui.container.querySelectorAll(".mission-map-label strong")].map(el => el.textContent))
      .toEqual(["/one/api", "/two/api"]);
    const first = nodes().find(button => button.tabIndex === 0)!;
    act(() => first.focus());
    pressKey(first, "End");
    expect(document.activeElement).toBe(nodes()[8]);
    click(nodes()[8]);
    expect(open).toHaveBeenCalledWith(missions[8]);
  } finally { ui.unmount(); }
});

it("실시간 상태 이동 후에도 같은 작업의 초점과 바뀐 상태를 유지한다", () => {
  const mission = fakeMission({ title: "Index" });
  const other = fakeMission({ title: "Deploy" });
  const map = (open: number) => <MissionMap missions={[{ ...mission, open_decision_count: open }, other]}
    cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(map(0));
  try {
    const target = () => ui.container.querySelector<HTMLButtonElement>(`[data-map-id="${mission.id}"]`)!;
    act(() => target().focus());
    ui.rerender(map(1));
    expect(target().dataset.lane).toBe("action");
    expect(document.activeElement).toBe(target());
  } finally { ui.unmount(); }
});

it("여러 저장소의 작업을 그룹으로 모아 열고 새 작업을 추가하며 그룹만 삭제할 수 있다", () => {
  const key = "iyagi.missionGroups.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  localStorage.removeItem(key);
  const missions = [fakeMission({ repository_path: "/one/api" }),
    fakeMission({ repository_path: "/two/api", open_decision_count: 1 })];
  const onCreate = vi.fn();
  const onOpen = vi.fn();
  const map = <MissionMap missions={missions} onCreate={onCreate} cliByBinding={null} onOpen={onOpen} />;
  const ui = renderUi(map);
  const clusters = () => ui.container.querySelectorAll(".mission-group-cluster");
  try {
    expect([...clusters()].map(el => el.getAttribute("aria-label"))).toEqual(["/one/api", "/two/api"]);
    click(ui.container.querySelector(".mission-group-tools button"));
    const input = ui.container.querySelector<HTMLInputElement>('.mission-group-editor input[type="text"]')!;
    setValue(input, "결제");
    ui.container.querySelectorAll('.mission-group-choices input').forEach(box => click(box));
    pressKey(input, "Enter");
    const [{ id }] = JSON.parse(localStorage.getItem(key)!);
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-group-add"));
    click(document.activeElement);
    expect(onCreate).toHaveBeenCalledWith(id, undefined);

    ui.rerender(<div />);
    ui.rerender(map);
    expect(clusters()).toHaveLength(1);
    expect(clusters()[0].getAttribute("aria-label")).toBe("결제");
    const nodes = clusters()[0].querySelectorAll<HTMLButtonElement>("[data-group-mission]");
    expect(nodes).toHaveLength(2);
    act(() => nodes[0].focus());
    pressKey(nodes[0], "ArrowDown");
    expect(document.activeElement).toBe(nodes[1]);
    expect(nodes[1].dataset.state).toBe("decision");
    click(nodes[1]);
    expect(onOpen).toHaveBeenCalledWith(missions[1]);

    click(clusters()[0].querySelector(".mission-group-head button"));
    click(ui.container.querySelector(".mission-group-buttons .link"));
    expect(clusters()).toHaveLength(1);
    click(ui.container.querySelector(".mission-group-buttons .link"));
    expect(clusters()).toHaveLength(2);
    expect(ui.container.querySelectorAll("[data-group-mission]")).toHaveLength(2);
    expect(localStorage.getItem(key)).toBe("[]");
  } finally {
    ui.unmount();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it("작업이 없는 상태에서도 빈 그룹을 만들고 그룹에서 작성을 시작한다", () => {
  const key = "iyagi.missionGroups.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  localStorage.removeItem(key);
  const onCreate = vi.fn();
  const ui = renderUi(<MissionMap missions={[]} cliByBinding={null} onCreate={onCreate} onOpen={vi.fn()} />);
  try {
    click(ui.container.querySelector(".mission-group-tools button"));
    setValue(ui.container.querySelector<HTMLInputElement>(".mission-group-editor input")!, "새 프로젝트");
    click(ui.container.querySelector(".mission-group-editor .primary"));
    click(ui.container.querySelector(".mission-group-add"));
    expect(onCreate).toHaveBeenCalledWith(JSON.parse(localStorage.getItem(key)!)[0].id, undefined);
  } finally {
    ui.unmount();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});
