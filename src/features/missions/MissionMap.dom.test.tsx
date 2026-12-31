import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import type { DaemonClient } from "../daemon/client";
import { setMissionClient } from "./clientAccess";
import { MissionMap, roomIndex } from "./MissionMap";
import FleetSpaces from "./FleetSpaces";
import { click, dispatch, fakeMission, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

it("조치 목록은 확인된 응답 대기와 결정 요청을 중복 집계하지 않고 화면 밖 실패 방으로 이동한다", async () => {
  const waiting = fakeMission();
  const decision = fakeMission({ open_decision_count: 3 });
  const failures = Array.from({ length: 7 }, () => fakeMission({ state: "failed", phase: "done", repository_path: "/late" }));
  const missions = [waiting, decision, ...Array.from({ length: 22 }, () => fakeMission()), ...failures];
  const groups = new Map<string, string>();
  const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => ({
    items: mission_ids.map(mission_id => ({
      mission_id, revision: "5", running: 1, current_task: null, total: 5, done: 1,
      awaiting_input: [waiting.id, decision.id].includes(mission_id) ? 2 : 0, automatic_wait: 0, running_binding_ids: [],
    })),
  }));
  const open = vi.fn();
  const views = [
    { id: "a", name: "A", rooms: [waiting.id, decision.id], zoom: 100, side: 1 },
    { id: "b", name: "B", rooms: [waiting.id, failures[6].id], zoom: 100, side: 1 },
  ];
  setMissionClient({ missionProgress } as unknown as DaemonClient);
  vi.useFakeTimers();
  const ui = renderUi(<FleetSpaces missions={missions} groupNames={groups} zones={roomIndex(missions, groups)}
    viewScope={{ candidates: missions, count: missions.length, choose: vi.fn(),
      store: { views, snapshot: JSON.stringify(views), write: vi.fn(), membershipCurrent: () => true,
        pinned: new Set<string>(), setPinned: vi.fn(), reorderPins: vi.fn() } }}
    chooseZone={vi.fn()} cliByBinding={null} onOpen={open} />);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(ui.container.querySelector('[data-zone="repo:/repo"] strong')?.textContent).toBe("! 2");
    expect(ui.container.querySelector('[data-view-id="a"] strong')?.textContent).toBe("! 2");
    expect(ui.container.querySelector('[data-view-id="b"] strong')?.textContent).toBe("! 2");
    click(ui.container.querySelector(".fleet-saved-attention"));
    expect(ui.container.querySelectorAll("[data-attention-id]")).toHaveLength(3);
    click(ui.container.querySelector('[data-reason="waiting"]'));
    expect(ui.container.querySelectorAll("[data-attention-id]")).toHaveLength(1);
    expect(ui.container.querySelector("[data-attention-id]")?.getAttribute("data-attention-id")).toBe(waiting.id);
    click(ui.container.querySelector("[data-review-id]"));
    expect(ui.container.querySelector(`[data-room-review-id="${waiting.id}"]`)?.getAttribute("aria-pressed")).toBe("true");
    expect(ui.container.querySelector('[data-view-id="a"] strong')?.textContent).toBe("! 2");
    expect(ui.container.querySelector('[data-view-id="b"] strong')?.textContent).toBe("! 2");
    for (const selector of ['[data-view-id="a"]', '[data-view-id="b"]', '[data-zone="repo:/repo"]']) {
      expect(ui.container.querySelector(selector + " .fleet-unreviewed-count")?.textContent)
        .toBe(t("missions.space.unreviewedCount", { count: 1 }));
    }
    expect(ui.container.querySelector(".fleet-saved-attention")?.textContent)
      .toContain(t("missions.space.unreviewedCount", { count: 2 }));
    expect(ui.container.querySelector('.fleet-attention-search option[value="b"]')?.textContent)
      .toContain(t("missions.space.unreviewedCount", { count: 1 }));
    const toggle = ui.container.querySelector<HTMLButtonElement>(".fleet-attention-toggle")!;
    click(toggle);
    click(ui.container.querySelector('[data-reason="waiting"]'));
    expect(ui.container.querySelector("[data-review-id]")?.getAttribute("aria-pressed")).toBe("true");
    expect(ui.container.querySelectorAll("[data-attention-id]")).toHaveLength(1);
    expect(ui.container.querySelector("[data-attention-id]")?.getAttribute("data-attention-id")).toBe(waiting.id);
    pressKey(ui.container.querySelector("[data-attention-id]")!, "Escape");
    expect(document.activeElement).toBe(toggle);
    click(toggle);
    click(ui.container.querySelector('[data-reason="failed"]'));
    expect(ui.container.querySelectorAll("[data-attention-id]")).toHaveLength(6);
    click(ui.container.querySelector(".fleet-attention-list .fleet-zone-pager button:last-child"));
    expect(ui.container.querySelectorAll("[data-space-id]")).toHaveLength(24);
    expect(missionProgress).toHaveBeenCalledTimes(1);
    click(ui.container.querySelector("[data-attention-id]"));
    expect(document.activeElement?.getAttribute("data-space-id")).toBe(failures[6].id);
    expect(ui.container.querySelector(".fleet-attention-list")).toBeNull();
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); setMissionClient(null); }
});

it("관심 보기 생성 버튼을 누르는 동안 결과 수가 같아도 방이 교체되면 새 선택을 확인한다", () => {
  const write = vi.fn();
  const spaces = (id: string) => {
    const missions = [fakeMission({ id, open_decision_count: 1 })];
    return <FleetSpaces missions={missions} groupNames={new Map()} cliByBinding={null} onOpen={vi.fn()}
      viewScope={{ candidates: missions, count: 1, choose: vi.fn(),
        store: { views: [], snapshot: "[]", write, membershipCurrent: () => true,
          pinned: new Set<string>(), setPinned: vi.fn(), reorderPins: vi.fn() } }} />;
  };
  const ui = renderUi(spaces("before"));
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  try {
    click(find(".fleet-attention-toggle"));
    const create = find(".fleet-view-from-attention");
    dispatch(create, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    ui.rerender(spaces("after"));
    dispatch(create, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(find(".fleet-view-editor")).toBeNull();
    expect(find(".fleet-step-status").textContent).toBe(t("missions.views.attentionChanged"));
    click(create);
    expect(find('.fleet-view-choices label[title$=" · after"] input:checked')).toBeTruthy();
    ui.rerender(spaces("new"));
    expect(find(".fleet-view-choices details input:checked")).toBeTruthy();
    expect(find('.fleet-view-choices label[title$=" · new"]')).toBeNull();
    expect(write).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("다음 미확인 구역은 검색 범위에서 확인한 그룹을 건너뛰고 대상 페이지와 초점을 맞춘다", () => {
  const groups = new Map([["home", "Team 0"]]);
  const items = [fakeMission({ id: "home", open_decision_count: 1 }),
    ...Array.from({ length: 7 }, (_, i) => fakeMission({ id: "r" + i, repository_path: "/Team " + (i + 1),
      open_decision_count: i === 6 ? 1 : 0 }))];
  const choose = vi.fn();
  const open = vi.fn();
  const spaces = (rows: typeof items, zone?: string) => {
    const zones = roomIndex(rows, groups);
    return <FleetSpaces missions={zone ? zones.get(zone)!.items : rows} zones={zones} zone={zone}
      chooseZone={choose} groupNames={groups} cliByBinding={null} onOpen={open} />;
  };
  const ui = renderUi(spaces(items));
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  try {
    expect(find(".fleet-next-zone")).toBeNull();
    click(find(".fleet-attention-toggle"));
    click(find('[data-review-id="home"]'));
    expect(find('[data-zone="group:Team 0"] strong').textContent).toBe("! 1");
    expect(find('[data-zone="group:Team 0"] .fleet-unreviewed-count').textContent)
      .toBe(t("missions.space.unreviewedCount", { count: 0 }));
    const input = ui.container.querySelector<HTMLInputElement>(".fleet-zones input")!;
    setValue(input, "team 0");
    expect(find(".fleet-next-zone")).toBeNull();
    setValue(input, "team");
    expect(find(".fleet-next-zone bdi").textContent).toBe("Team 7");
    click(find(".fleet-next-zone"));
    expect(choose).toHaveBeenCalledWith("repo:/Team 7");
    ui.rerender(spaces(items, "repo:/Team 7"));
    expect(input.value).toBe("team");
    expect(find(".fleet-zones .fleet-zone-pager span").textContent).toBe("2 / 2");
    expect(document.activeElement).toBe(find('[data-zone="repo:/Team 7"]'));
    expect(find(".fleet-next-zone")).toBeNull();
    const updated = items.map(m => m.id === "home" ? { ...m, open_decision_count: 2 } : m);
    ui.rerender(spaces(updated, "repo:/Team 7"));
    expect(find(".fleet-next-zone bdi").textContent).toBe("Team 0");
    const next = find(".fleet-next-zone");
    dispatch(next, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    ui.rerender(spaces(items.map(m => ({ ...m, open_decision_count: ["r2", "r6"].includes(m.id) ? 1 : 0 })), "repo:/Team 7"));
    dispatch(next, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(choose).toHaveBeenCalledTimes(1);
    expect(find(".fleet-zones [role=status]").textContent).toBe(t("missions.space.zoneChanged"));
    click(next);
    expect(choose).toHaveBeenLastCalledWith("repo:/Team 3");
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("조치 목록 복귀는 최신 결과에서 이전 방을 찾고 해결된 방은 다시 표시하지 않는다", () => {
  const failures = Array.from({ length: 8 }, (_, i) => fakeMission({
    id: "failure-" + i, title: "Check " + i, state: "failed", phase: "done",
  }));
  const spaces = (missions: typeof failures) => <FleetSpaces missions={missions} groupNames={new Map()}
    cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(spaces(failures));
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  try {
    const floor = find(".fleet-spaces");
    floor.getBoundingClientRect = () => ({ top: 100, bottom: 400 } as DOMRect);
    find('[data-space-id="failure-0"]').getBoundingClientRect = () =>
      ({ top: 180 - floor.scrollTop, bottom: 320 - floor.scrollTop } as DOMRect);
    floor.scrollTop = 110;
    click(find(".fleet-attention-toggle"));
    click(find('[data-reason="failed"]'));
    setValue(ui.container.querySelector<HTMLInputElement>(".fleet-attention-search input")!, "check");
    click(find(".fleet-attention-list .fleet-zone-pager button:last-child"));
    click(find('[data-attention-id="failure-7"]'));
    floor.scrollTop = 0;
    // A refresh moved the same room onto the first page.
    ui.rerender(spaces([failures[7], ...failures.slice(0, 7)]));
    click(find(".fleet-attention-return button"));
    expect(find(".fleet-attention-list .fleet-zone-pager span").textContent).toBe("1 / 2");
    expect(find('[data-reason="failed"]').getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement?.getAttribute("data-attention-id")).toBe("failure-7");
    expect(floor.scrollTop).toBe(110);
    expect(find(".fleet-attention-return")).toBeNull();
    click(find('[data-attention-id="failure-7"]'));
    ui.rerender(spaces(failures.slice(0, 7)));
    click(find(".fleet-attention-return button"));
    expect(find('[data-attention-id="failure-7"]')).toBeNull();
    expect(document.activeElement?.getAttribute("data-attention-id")).toBe("failure-0");
    click(find('[data-attention-id="failure-0"]'));
    ui.rerender(spaces([]));
    click(find(".fleet-attention-return button"));
    expect(find(".fleet-attention-list [role=status]")).toBeTruthy();
    expect(document.activeElement).toBe(find(".fleet-attention-search input"));
  } finally { ui.unmount(); }
});

it("조치 목록의 검색과 사유를 유지해 페이지를 넘나들고 갱신 중 바뀐 목적지는 다시 확인한다", () => {
  const failures = Array.from({ length: 8 }, (_, i) => fakeMission({
    id: "job-" + i, title: "Check " + i, state: "failed", phase: "done",
  }));
  const decision = fakeMission({ title: "Check decision", open_decision_count: 1 });
  const other = fakeMission({ title: "Deploy", state: "failed", phase: "done" });
  const open = vi.fn();
  const spaces = (rows: typeof failures) => <FleetSpaces missions={[decision, ...rows, other]} groupNames={new Map()}
    cliByBinding={null} onOpen={open} />;
  const ui = renderUi(spaces(failures));
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  const focused = () => document.activeElement?.getAttribute("data-space-id");
  const status = () => find(".fleet-attention-steps [role=status]").textContent;
  try {
    click(find(".fleet-attention-toggle"));
    setValue(ui.container.querySelector<HTMLInputElement>(".fleet-attention-search input")!, "CHECK");
    click(find('[data-reason="failed"]'));
    click(find('[data-attention-id="job-5"]'));
    expect(status()).toBe("6 / 8");
    expect(find(".fleet-locate-attention")).toBeNull();
    pressKey(document.activeElement!, "]", { isComposing: true });
    pressKey(document.activeElement!, "]", { ctrlKey: true });
    dispatch(document.activeElement!, new KeyboardEvent("keydown", { bubbles: true, key: "]", repeat: true }));
    expect(focused()).toBe("job-5");
    pressKey(document.activeElement!, "]");
    expect(focused()).toBe("job-6");
    click(find(".fleet-attention-return button"));
    expect(find(".fleet-attention-list .fleet-zone-pager span").textContent).toBe("2 / 2");
    expect(document.activeElement?.getAttribute("data-attention-id")).toBe("job-6");
    click(find('[data-attention-id="job-7"]'));
    click(find('[data-attention-step="1"]'));
    expect(focused()).toBe("job-0");
    pressKey(document.activeElement!, "[");
    expect(focused()).toBe("job-7");
    const previous = find('[data-attention-step="-1"]');
    dispatch(previous, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    ui.rerender(spaces([...failures.slice(0, 6), failures[7]]));
    dispatch(previous, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(focused()).toBe("job-7");
    expect(find(".fleet-step-status").textContent).toBe(t("missions.space.attentionChanged"));
    click(previous);
    expect(focused()).toBe("job-5");
    // Several rooms, including the one just visited, leave the list in one refresh.
    ui.rerender(spaces([failures[1], failures[7]]));
    click(find('[data-attention-step="1"]'));
    expect(focused()).toBe("job-7");
    ui.rerender(spaces([failures[7]]));
    expect(find('[data-attention-step="1"]').hasAttribute("disabled")).toBe(true);
    ui.rerender(spaces([]));
    expect(find(".fleet-step-status").textContent).toBe(t("missions.space.noMatchesLeft"));
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("미확인만 탐색할 때 표시한 방을 건너뛰고 마지막 표시를 해제할 수 있다", () => {
  const items = ["first", "middle", "last"].map(id => fakeMission({ id, title: id, open_decision_count: 1 }));
  const open = vi.fn();
  const ui = renderUi(<FleetSpaces missions={items} groupNames={new Map()} cliByBinding={null} onOpen={open} />);
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  const mark = (id: string) => find(`[data-review-id="${id}"]`);
  try {
    click(find(".fleet-attention-toggle"));
    click(mark("middle"));
    expect(find(".fleet-review-count").textContent).toBe(t("missions.space.reviewCount", { count: 1, total: 3 }));
    click(find(".fleet-unreviewed-only"));
    expect(ui.container.querySelectorAll("[data-attention-id]")).toHaveLength(2);
    click(find(".fleet-attention-toggle"));
    expect(find(".fleet-locate-attention").textContent).toContain(t("missions.space.nextUnreviewed") + " · 2");
    click(find(".fleet-attention-toggle"));
    click(find('[data-attention-id="first"]'));
    click(mark("first"));
    expect(mark("first").getAttribute("aria-pressed")).toBe("true");
    click(find(".fleet-attention-toggle"));
    click(find(".fleet-unreviewed-only"));
    click(find(".fleet-attention-toggle"));
    expect(find(".fleet-attention-steps [role=status]").textContent).toBe("1 / 3");
    click(find(".fleet-attention-toggle"));
    click(find(".fleet-unreviewed-only"));
    click(find(".fleet-attention-toggle"));
    pressKey(mark("first"), "]");
    expect(document.activeElement?.getAttribute("data-space-id")).toBe("last");
    click(mark("last"));
    expect(find(".fleet-attention-steps").textContent).toContain(t("missions.space.allReviewed"));
    expect(find('[data-attention-step="1"]').hasAttribute("disabled")).toBe(true);
    click(mark("last"));
    expect(mark("last").getAttribute("aria-pressed")).toBe("false");
    click(find(".fleet-attention-return button"));
    expect(find(".fleet-unreviewed-only").getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(find('[data-attention-id="last"]'));
    click(mark("last"));
    expect(document.activeElement).toBe(find(".fleet-unreviewed-only"));
    expect(find(".fleet-attention-list").textContent).toContain(t("missions.space.allReviewed"));
    click(find(".fleet-attention-toggle"));
    expect(find(".fleet-locate-attention")).toBeNull();
    click(find(".fleet-attention-toggle"));
    expect(find(".fleet-unreviewed-only").getAttribute("aria-pressed")).toBe("true");
    click(find(".fleet-unreviewed-only"));
    expect(ui.container.querySelectorAll('[data-review-id][aria-pressed="true"]')).toHaveLength(3);
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("미확인 방 빠른 이동은 확인한 현재 방 다음부터 찾고 누르는 동안 바뀐 대상은 다시 확인한다", () => {
  const items = ["a", "b", "c", "d"].map(id => fakeMission({ id, title: id, open_decision_count: 1 }));
  const open = vi.fn();
  const spaces = (rows: typeof items) => <FleetSpaces missions={rows} groupNames={new Map()} cliByBinding={null} onOpen={open} />;
  const ui = renderUi(spaces(items));
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  try {
    act(() => find('[data-space-id="b"]').focus());
    click(find(".fleet-attention-toggle"));
    click(find('[data-review-id="b"]'));
    click(find(".fleet-unreviewed-only"));
    click(find(".fleet-attention-toggle"));
    const next = find(".fleet-locate-attention");
    expect(next.title).toContain(" · c");
    dispatch(next, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    ui.rerender(spaces(items.filter(item => item.id !== "c")));
    dispatch(next, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(find(".fleet-step-status").textContent).toContain(t("missions.space.attentionChanged"));
    expect(document.activeElement).toBe(find(".fleet-attention-toggle"));
    click(next);
    expect(document.activeElement?.getAttribute("data-space-id")).toBe("d");
    click(next);
    expect(document.activeElement?.getAttribute("data-space-id")).toBe("a");
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("방에서 바로 확인하고 목록을 열지 않아도 이전·다음 확인 버튼으로 이동한다", () => {
  const items = Array.from({ length: 27 }, (_, index) => fakeMission({
    id: "room-" + index, open_decision_count: [0, 2, 26].includes(index) ? 1 : 0,
  }));
  const open = vi.fn();
  const office = vi.fn();
  const ui = renderUi(<FleetSpaces missions={items} groupNames={new Map()} cliByBinding={null}
    onOpen={open} onOffice={office} onCreate={vi.fn()} />);
  const find = (selector: string) => ui.container.querySelector<HTMLButtonElement>(selector)!;
  const review = (index: number) => find(`[data-room-review-id="room-${index}"]`);
  try {
    expect(review(1)).toBeNull();
    expect(review(26)).toBeNull();
    click(review(0));
    expect(review(0).getAttribute("aria-pressed")).toBe("true");
    expect(find(".fleet-zone-sign").textContent).toContain(t("missions.space.shownUnreviewed", { count: 1 }));
    expect(find(".fleet-attention-toggle").textContent).toContain(t("missions.space.unreviewedCount", { count: 2 }));
    expect(find('[data-space-id="room-0"]').getAttribute("data-tone")).toBe("attention");
    expect(find(".fleet-attention-list")).toBeNull();
    pressKey(review(0), "]", { isComposing: true });
    pressKey(review(0), "]", { ctrlKey: true });
    expect(document.activeElement).toBe(review(0));
    pressKey(review(0), "[");
    expect(document.activeElement).toBe(review(26));
    expect(review(26).tabIndex).toBe(0);
    expect(review(0).tabIndex).toBe(-1);
    pressKey(review(26), "]");
    expect(document.activeElement).toBe(review(0));
    click(find(".fleet-attention-toggle"));
    expect(find('[data-review-id="room-0"]').getAttribute("aria-pressed")).toBe("true");
    click(find(".fleet-unreviewed-only"));
    click(find(".fleet-attention-toggle"));
    click(review(2));
    pressKey(review(2), "[");
    expect(document.activeElement).toBe(review(26));
    click(review(26));
    expect(find(".fleet-locate-attention")).toBeNull();
    click(review(26));
    expect(find(".fleet-locate-attention").textContent).toContain(t("missions.space.nextUnreviewed") + " · 1");
    expect(open).not.toHaveBeenCalled();
    expect(office).not.toHaveBeenCalled();
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.space.arrange"))!);
    expect(find("[data-room-review-id]")).toBeNull();
  } finally { ui.unmount(); }
});

it("방 확인 버튼은 누르는 동안 요청이 바뀌면 표시를 막고 재배치와 요청 해소 후 초점을 복원한다", () => {
  const item = fakeMission({ id: "desk", open_decision_count: 1 });
  const spaces = (name: string, count: number) => <FleetSpaces missions={[{ ...item, open_decision_count: count }]}
    groupNames={new Map([[item.id, name]])} cliByBinding={null} onOpen={vi.fn()} onOffice={vi.fn()} />;
  const ui = renderUi(spaces("QA", 1));
  const review = () => ui.container.querySelector<HTMLButtonElement>("[data-room-review-id]")!;
  try {
    act(() => review().focus());
    dispatch(review(), new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    ui.rerender(spaces("QA", 2));
    dispatch(review(), new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(review().getAttribute("aria-pressed")).toBe("false");
    expect(ui.container.querySelector(".fleet-room-review-notice")?.textContent).toBe(t("missions.space.reviewChanged"));
    click(review());
    expect(ui.container.querySelector(".fleet-room-review-notice")).toBeNull();
    ui.rerender(spaces("Ops", 2));
    expect(document.activeElement).toBe(review());
    expect(review().getAttribute("aria-pressed")).toBe("true");
    ui.rerender(spaces("Ops", 0));
    expect(review()).toBeNull();
    expect(document.activeElement?.getAttribute("data-space-id")).toBe(item.id);
  } finally { ui.unmount(); }
});

it("활동 시간만 바뀌면 확인 표시를 유지하고 새 요청이 생기면 다시 미확인으로 표시한다", () => {
  const item = fakeMission({ id: "review", semantic_revision: "5", revision: "5", open_decision_count: 1 });
  const spaces = (mission: typeof item) => <FleetSpaces missions={[mission]} groupNames={new Map()}
    cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(spaces(item));
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  try {
    click(find(".fleet-attention-toggle"));
    click(find("[data-review-id]"));
    ui.rerender(spaces({ ...item, revision: "6", active_time_ms: "7000" }));
    expect(find("[data-review-id]").getAttribute("aria-pressed")).toBe("true");
    click(find(".fleet-unreviewed-only"));
    expect(find("[data-attention-id]")).toBeNull();
    const changed = { ...item, semantic_revision: "7", revision: "7" };
    ui.rerender(spaces(changed));
    const button = find("[data-review-id]");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    dispatch(button, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    ui.rerender(spaces({ ...changed, open_decision_count: 2 }));
    dispatch(button, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(find(".fleet-step-status").textContent).toBe(t("missions.space.reviewChanged"));
    expect(find("[data-review-id]").getAttribute("aria-pressed")).toBe("false");
  } finally { ui.unmount(); }
});

it("3D 진행률을 재시도하면 마지막으로 탐색한 방에 초점을 돌려준다", async () => {
  const missions = [fakeMission(), fakeMission()];
  const missionProgress = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({
    items: missions.map(m => ({
      mission_id: m.id, revision: m.revision, done: 1, total: 2, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    })),
  });
  setMissionClient({ missionProgress } as unknown as DaemonClient);
  vi.useFakeTimers();
  const ui = renderUi(<div className="mission-map-content">
    <FleetSpaces missions={missions} groupNames={new Map()} cliByBinding={null} onOpen={vi.fn()} />
  </div>);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    const rooms = ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    act(() => rooms[0].focus());
    pressKey(rooms[0], "ArrowRight");
    const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button")!;
    act(() => retry.focus());
    click(retry);
    expect(document.activeElement).toBe(rooms[1]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5); });
    expect(missionProgress).toHaveBeenCalledTimes(2);
    expect(rooms[1].querySelector(".fleet-fraction")?.textContent).toBe("1 / 2");
    expect(document.activeElement).toBe(rooms[1]);
  } finally {
    ui.unmount();
    vi.useRealTimers();
    setMissionClient(null);
  }
});

it("3D 공간은 첫 24개와 선택한 작업의 진행률과 실제 실행 CLI를 상세 조회 없이 표시한다", async () => {
  const missions = Array.from({ length: 60 }, (_, i) => fakeMission({ title: "Build " + i }));
  const selected = missions[55];
  const missionSnapshot = vi.fn();
  const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => ({
    items: mission_ids.map(mission_id => ({
      mission_id, revision: "5", running: 1, current_task: "Compile", total: 5, done: 3,
      automatic_wait: 0, running_binding_ids: ["backup"],
    })),
  }));
  setMissionClient({ missionProgress, missionSnapshot } as unknown as DaemonClient);
  vi.useFakeTimers();
  const ui = renderUi(<FleetSpaces missions={missions} groupNames={new Map()} selected={selected.id}
    cliByBinding={new Map([["backup", "Claude Code"]])} onOpen={vi.fn()} />);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(missionProgress).toHaveBeenCalledTimes(1);
    expect(missionProgress.mock.calls[0][0].mission_ids).toHaveLength(25);
    const current = ui.container.querySelector('[data-space-id][aria-expanded="true"]')!;
    expect(current.textContent).toContain("Claude Code");
    expect(current.textContent).toContain("Compile");
    expect(current.querySelector(".fleet-fraction")?.textContent).toBe("3 / 5");
    expect(missionSnapshot).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    vi.useRealTimers();
    setMissionClient(null);
  }
});

it("3D 공간은 선택한 방이 가려진 만큼만 스크롤하고 초점을 옮기지 않는다", () => {
  const missions = [fakeMission(), fakeMission(), fakeMission()];
  const spaces = (selected?: string) => <FleetSpaces missions={missions} groupNames={new Map()}
    selected={selected} cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(spaces());
  try {
    const grid = ui.container.querySelector<HTMLElement>(".fleet-spaces")!;
    const rooms = grid.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    const rotate = ui.container.querySelector<HTMLButtonElement>("[data-room-rotate]")!;
    rotate.focus();
    Object.defineProperties(grid, { clientHeight: { value: 200 }, scrollHeight: { value: 800 } });
    const bounds = (top: number, bottom: number) => () => ({ top, bottom } as DOMRect);
    grid.getBoundingClientRect = bounds(100, 300);
    rooms[2].getBoundingClientRect = bounds(290, 360);
    rooms[1].getBoundingClientRect = bounds(120, 190);
    rooms[0].getBoundingClientRect = bounds(60, 130);
    ui.rerender(spaces(missions[2].id));
    expect(grid.scrollTop).toBe(60);
    ui.rerender(spaces(missions[1].id));
    expect(grid.scrollTop).toBe(60);
    ui.rerender(spaces(missions[0].id));
    expect(grid.scrollTop).toBe(20);
    expect(document.activeElement).toBe(rotate);
  } finally { ui.unmount(); }
});

it("3D 공간에서 큰 방의 상단을 표시하고 같은 방의 그룹 순서가 바뀔 때만 위치를 다시 맞춘다", () => {
  const a = fakeMission({ repository_path: "/a" });
  const b = fakeMission({ repository_path: "/b" });
  const spaces = (missions: typeof a[], selected?: string) => <FleetSpaces missions={missions} groupNames={new Map()}
    selected={selected} cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(spaces([a, b]));
  try {
    const grid = ui.container.querySelector<HTMLElement>(".fleet-spaces")!;
    const room = grid.querySelectorAll<HTMLButtonElement>("[data-space-id]")[1];
    Object.defineProperties(grid, { clientHeight: { value: 150 }, scrollHeight: { value: 900 } });
    grid.getBoundingClientRect = () => ({ top: 100, bottom: 250 } as DOMRect);
    const measure = vi.fn(() => ({ top: 400 - grid.scrollTop, bottom: 680 - grid.scrollTop } as DOMRect));
    room.getBoundingClientRect = measure;
    ui.rerender(spaces([a, b], b.id));
    expect(grid.scrollTop).toBe(300);
    grid.scrollTop = 230;
    ui.rerender(spaces([a, { ...b, revision: "6" }], b.id));
    expect(measure).toHaveBeenCalledTimes(1);
    expect(grid.scrollTop).toBe(230);
    measure.mockImplementation(() => ({ top: 40, bottom: 320 } as DOMRect));
    ui.rerender(spaces([b, a], b.id));
    expect(grid.scrollTop).toBe(170);
  } finally { ui.unmount(); }
});

function renderRoomRanges(rows: ReturnType<typeof fakeMission>[]) {
  const groups = new Map<string, string>();
  const open = vi.fn();
  const spaces = (items: typeof rows, zone?: string) => {
    const zones = roomIndex(items, groups);
    return <FleetSpaces missions={zone ? zones.get(zone)!.items : items} groupNames={groups} zones={zones} zone={zone}
      chooseZone={vi.fn()} cliByBinding={null} onOpen={open} onCreate={vi.fn()} />;
  };
  const ui = renderUi(spaces(rows));
  const room = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-space-id="${id}"]`)!;
  const order = () => [...ui.container.querySelectorAll<HTMLElement>("[data-choice-id]")].map(li => li.dataset.choiceId);
  const extend = (id: string) => dispatch(room(id), new MouseEvent("click", { bubbles: true, shiftKey: true }));
  click([...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.space.arrange"))!);
  return { ui, room, order, extend, open, spaces };
}

it("Shift 클릭은 표시된 구역 순서로 범위를 조정하고 다른 구역과 기존 선택의 순서를 보존한다", () => {
  const rows = ["a", "x", "b", "c", "d", "y", "e"].map(id =>
    fakeMission({ id, repository_path: ["x", "y"].includes(id) ? "/other" : "/main" }));
  const { ui, room, order, extend, open, spaces } = renderRoomRanges(rows);
  try {
    click(room("x"));
    click(room("c"));
    expect(room("c").dataset.rangeStart).toBe("add");
    extend("a");
    expect(order()).toEqual(["x", "a", "b", "c"]);
    extend("e");
    expect(order()).toEqual(["x", "c", "d", "e"]);
    extend("d");
    expect(order()).toEqual(["x", "c", "d"]);
    click(room("d"));
    expect(room("d").dataset.rangeStart).toBe("remove");
    extend("b");
    expect(order()).toEqual(["x"]);
    extend("d");
    expect(order()).toEqual(["x", "c"]);
    extend("y");
    expect(order()).toEqual(["x", "c", "y"]);
    expect(room("d").dataset.rangeStart).toBeUndefined();
    ui.rerender(spaces(rows, "repo:/other"));
    expect(room("y").dataset.rangeStart).toBeUndefined();
    expect(order()).toEqual(["x", "c", "y"]);
    ui.rerender(spaces(rows));
    click(room("a"));
    ui.rerender(spaces(rows.slice().reverse()));
    expect(room("a").dataset.rangeStart).toBeUndefined();
    extend("e");
    expect(order()).toEqual(["x", "c", "y", "a", "e"]);
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("Shift 방향키는 짧은 마지막 줄까지 선택하고 구역 경계와 입력기 조합을 지킨다", () => {
  const rows = ["a", "b", "c", "d", "e", "f"].map(id =>
    fakeMission({ id, repository_path: id === "f" ? "/other" : "/main" }));
  const { ui, room, order, open } = renderRoomRanges(rows);
  try {
    ui.container.querySelector<HTMLElement>(".fleet-rooms")!.style.gridTemplateColumns = "240px 240px 240px";
    act(() => room("c").focus());
    pressKey(room("c"), "ArrowDown", { shiftKey: true, isComposing: true });
    expect(order()).toEqual([]);
    pressKey(room("c"), "ArrowDown", { shiftKey: true });
    expect(order()).toEqual(["c", "d", "e"]);
    expect(document.activeElement).toBe(room("e"));
    pressKey(room("e"), "ArrowRight", { shiftKey: true });
    expect(document.activeElement).toBe(room("e"));
    pressKey(room("e"), "ArrowLeft", { shiftKey: true });
    expect(order()).toEqual(["c", "d"]);
    pressKey(room("d"), "Home", { shiftKey: true });
    expect(order()).toEqual(["a", "b", "c"]);
    pressKey(room("a"), "ArrowRight");
    pressKey(room("b"), " ", { shiftKey: true });
    expect(order()).toEqual(["b", "c"]);
    click(ui.container.querySelector('[data-choice-id="c"] [data-choice-move="0"]'));
    expect(room("c").dataset.rangeStart).toBeUndefined();
    pressKey(room("e"), "Enter", { shiftKey: true });
    expect(order()).toEqual(["c", "b", "e"]);
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("Shift+End는 화면에 나온 방까지만 선택하고 더 보기 이후에 같은 시작점부터 연장한다", () => {
  const rows = Array.from({ length: 27 }, (_, i) => fakeMission({ id: String(i) }));
  const { ui, room, order } = renderRoomRanges(rows);
  try {
    click(room("22"));
    pressKey(room("22"), "End", { shiftKey: true });
    expect(order()).toEqual(["22", "23"]);
    click(ui.container.querySelector(".fleet-spaces > button:last-child"));
    pressKey(room("24"), "End", { shiftKey: true });
    expect(order()).toEqual(["22", "23", "24", "25", "26"]);
    expect(document.activeElement).toBe(room("26"));
  } finally { ui.unmount(); }
});

it("3D 공간에서 방향키로 짧은 마지막 줄과 다음 저장소를 오가며 Tab 진입점은 한 방만 유지한다", () => {
  const missions = ["/a", "/b", "/a", "/a", "/b"].map(repository_path => fakeMission({ repository_path }));
  const open = vi.fn();
  const ui = renderUi(<FleetSpaces missions={missions} groupNames={new Map()} cliByBinding={null} onOpen={open} />);
  try {
    for (const grid of ui.container.querySelectorAll<HTMLElement>(".fleet-rooms")) {
      grid.style.gridTemplateColumns = "240px 240px";
    }
    const rooms = ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    const entry = () => [...rooms].filter(room => room.tabIndex === 0);
    expect(entry()).toEqual([rooms[0]]);
    act(() => rooms[0].focus());
    pressKey(rooms[0], "ArrowRight");
    expect(document.activeElement).toBe(rooms[1]);
    pressKey(rooms[1], "ArrowDown");
    expect(document.activeElement).toBe(rooms[2]);
    pressKey(rooms[2], "ArrowDown");
    expect(document.activeElement).toBe(rooms[3]);
    pressKey(rooms[3], "End");
    expect(document.activeElement).toBe(rooms[4]);
    expect(entry()).toEqual([rooms[4]]);
    pressKey(rooms[4], "ArrowUp", { isComposing: true });
    pressKey(rooms[4], "Home", { ctrlKey: true });
    expect(document.activeElement).toBe(rooms[4]);
    pressKey(rooms[4], "ArrowUp");
    expect(document.activeElement).toBe(rooms[2]);
    pressKey(rooms[2], "Home");
    expect(document.activeElement).toBe(rooms[0]);
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("3D 공간에서 앞 프로젝트의 네 번째 열이 비어 있으면 위쪽 화살표로 세 번째 방에 이동한다", () => {
  const missions = Array.from({ length: 7 }, (_, i) => fakeMission({ repository_path: i < 3 ? "/a" : "/b" }));
  const ui = renderUi(<FleetSpaces missions={missions} groupNames={new Map()} cliByBinding={null} onOpen={vi.fn()} />);
  try {
    const grids = ui.container.querySelectorAll<HTMLElement>(".fleet-rooms");
    expect([...grids].map(grid => grid.childElementCount)).toEqual([3, 4]);
    // auto-fill은 비어 있는 열도 계산한 열 목록에 포함한다.
    for (const grid of grids) grid.style.gridTemplateColumns = "390px 390px 390px 390px";
    const rooms = ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    act(() => rooms[6].focus());
    pressKey(rooms[6], "ArrowUp");
    expect(document.activeElement).toBe(rooms[2]);
    pressKey(rooms[2], "ArrowDown");
    expect(document.activeElement).toBe(rooms[5]);
  } finally { ui.unmount(); }
});

it("3D 연속 탐색은 방 목록을 다시 조회하지 않고 열 수와 그룹 내 정렬 변경을 반영한다", () => {
  const missions = Array.from({ length: 24 }, (_, i) => fakeMission({ repository_path: i < 12 ? "/a" : "/b" }));
  const view = (rows: typeof missions) => <FleetSpaces missions={rows} groupNames={new Map()}
    cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(view(missions));
  const spaces = ui.container.querySelector<HTMLElement>(".fleet-spaces")!;
  const [first, second] = spaces.querySelectorAll<HTMLElement>(".fleet-rooms");
  const rooms = spaces.querySelectorAll<HTMLButtonElement>("[data-space-id]");
  const scans = vi.spyOn(spaces, "querySelectorAll");
  try {
    first.style.gridTemplateColumns = "240px 240px 240px";
    second.style.gridTemplateColumns = "240px 240px";
    act(() => rooms[0].focus());
    for (let i = 0; i < 12; i++) pressKey(document.activeElement!, "ArrowRight");
    expect(document.activeElement).toBe(rooms[12]);
    pressKey(rooms[12], "ArrowLeft");
    expect(document.activeElement).toBe(rooms[11]);
    pressKey(rooms[11], "ArrowDown");
    expect(document.activeElement).toBe(rooms[13]);
    second.style.gridTemplateColumns = "240px 240px 240px 240px";
    pressKey(rooms[13], "ArrowUp");
    expect(document.activeElement).toBe(rooms[10]);
    pressKey(rooms[10], "ArrowRight");
    pressKey(rooms[11], "ArrowDown");
    expect(document.activeElement).toBe(rooms[14]);
    pressKey(rooms[14], "Home");
    expect(document.activeElement).toBe(rooms[0]);

    ui.rerender(view([...missions.slice(0, 12), ...missions.slice(12).reverse()]));
    pressKey(rooms[0], "End");
    expect(document.activeElement).toBe(rooms[12]);
    pressKey(rooms[12], "ArrowLeft");
    expect(document.activeElement).toBe(rooms[13]);
    expect(rooms[13].tabIndex).toBe(0);
    expect(scans).not.toHaveBeenCalledWith("[data-space-id]");
  } finally { scans.mockRestore(); ui.unmount(); }
});

it("3D 공간에서 열 수가 다른 그룹 사이를 이동할 때 도착할 줄의 가장 가까운 방에 초점을 둔다", () => {
  const missions = ["/a", "/a", "/a", "/b", "/b", "/b", "/b"].map(repository_path => fakeMission({ repository_path }));
  const ui = renderUi(<FleetSpaces missions={missions} groupNames={new Map()} cliByBinding={null} onOpen={vi.fn()} />);
  try {
    const [first, second] = ui.container.querySelectorAll<HTMLElement>(".fleet-rooms");
    first.style.gridTemplateColumns = "240px 240px 240px";
    second.style.gridTemplateColumns = "240px 240px";
    const rooms = ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    act(() => rooms[2].focus());
    pressKey(rooms[2], "ArrowDown", { keyCode: 229 });
    expect(document.activeElement).toBe(rooms[2]);
    pressKey(rooms[2], "ArrowDown");
    expect(document.activeElement).toBe(rooms[4]);
    pressKey(rooms[4], "ArrowUp");
    expect(document.activeElement).toBe(rooms[1]);
  } finally { ui.unmount(); }
});

it("3D 공간에서 마지막 줄과 더 보기를 오가고 목록 확장 후 첫 추가 작업에서 탐색을 이어간다", () => {
  const missions = Array.from({ length: 27 }, (_, i) => fakeMission({ repository_path: i % 2 ? "/b" : "/a" }));
  const open = vi.fn();
  const ui = renderUi(<FleetSpaces missions={missions} groupNames={new Map()} cliByBinding={null} onOpen={open} />);
  try {
    const rooms = () => ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    const last = rooms()[23];
    const more = ui.container.querySelector<HTMLButtonElement>(".fleet-spaces > button:last-child")!;
    act(() => last.focus());
    pressKey(last, "ArrowDown");
    expect(document.activeElement).toBe(more);
    pressKey(more, "ArrowUp", { ctrlKey: true });
    expect(document.activeElement).toBe(more);
    pressKey(more, "ArrowUp");
    expect(document.activeElement).toBe(last);
    pressKey(last, "ArrowDown");
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    dispatch(more, repeat);
    expect(repeat.defaultPrevented).toBe(true);
    expect(rooms()).toHaveLength(24);
    click(more);
    expect(rooms()).toHaveLength(27);
    expect(more.isConnected).toBe(false);
    expect(document.activeElement).toBe(rooms()[12]);
    expect(rooms()[12].dataset.spaceId).toBe(missions[24].id);
    expect([...rooms()].filter(room => room.tabIndex === 0)).toEqual([rooms()[12]]);
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it.each(["위 방향키", "더 보기 사라짐"] as const)("3D 마지막 줄에서 더 보기로 이동한 뒤 그룹이 바뀌어도 출발한 방으로 돌아간다 (%s)", mode => {
  const missions = Array.from({ length: 27 }, () => fakeMission());
  const origin = missions[21];
  const open = vi.fn();
  const view = (rows: typeof missions, groups: Map<string, string>) =>
    <FleetSpaces missions={rows} groupNames={groups} cliByBinding={null} onOpen={open} />;
  const ui = renderUi(view(missions, new Map()));
  try {
    const rooms = () => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]")];
    const more = ui.container.querySelector<HTMLButtonElement>(".fleet-spaces > button:last-child")!;
    ui.container.querySelector<HTMLElement>(".fleet-rooms")!.style.gridTemplateColumns = "240px 240px 240px";
    const start = rooms()[21];
    act(() => start.focus());
    pressKey(start, "ArrowDown");
    expect(document.activeElement).toBe(more);

    const groups = new Map([[origin.id, "API"], [missions[22].id, "API"]]);
    ui.rerender(view(mode === "위 방향키" ? missions : missions.slice(0, 24), groups));
    expect(start.isConnected).toBe(false);
    if (mode === "위 방향키") {
      expect(document.activeElement).toBe(more);
      pressKey(more, "ArrowUp");
    } else expect(more.isConnected).toBe(false);
    const restored = rooms().find(room => room.dataset.spaceId === origin.id)!;
    expect(document.activeElement).toBe(restored);
    expect(rooms().filter(room => room.tabIndex === 0)).toEqual([restored]);
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("3D 더 보기로 이동한 뒤 출발한 방이 사라지면 위 방향키로 마지막 방에 돌아간다", () => {
  const missions = Array.from({ length: 27 }, () => fakeMission());
  const view = (rows: typeof missions) =>
    <FleetSpaces missions={rows} groupNames={new Map()} cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(view(missions));
  try {
    const rooms = () => ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    const more = ui.container.querySelector<HTMLButtonElement>(".fleet-spaces > button:last-child")!;
    act(() => rooms()[23].focus());
    pressKey(rooms()[23], "ArrowDown");
    ui.rerender(view(missions.filter(m => m !== missions[23])));
    expect(document.activeElement).toBe(more);
    pressKey(more, "ArrowUp");
    expect(document.activeElement).toBe(rooms()[23]);
    expect(rooms()[23].dataset.spaceId).toBe(missions[24].id);
  } finally { ui.unmount(); }
});

it("3D 공간 갱신으로 더 보기나 방이 사라지면 그룹 표시 순서의 같은 위치에서 이어가고 마지막에는 검색으로 돌아간다", () => {
  const missions = Array.from({ length: 26 }, (_, i) => fakeMission({ repository_path: i % 2 ? "/b" : "/a" }));
  const view = (rows: typeof missions) => <div className="mission-list-dialog">
    <input className="mission-list-search" />
    <FleetSpaces missions={rows} groupNames={new Map()} cliByBinding={null} onOpen={vi.fn()} />
  </div>;
  const ui = renderUi(view(missions));
  try {
    const more = ui.container.querySelector<HTMLButtonElement>(".fleet-spaces > button:last-child")!;
    act(() => more.focus());
    ui.rerender(view(missions.slice(0, 5)));
    const [a1, a2, a3, b1, b2] = ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    expect(document.activeElement).toBe(b2);
    ui.rerender(view([missions[0], missions[1], missions[2], missions[4]]));
    expect(document.activeElement).toBe(b1);
    act(() => a2.focus());
    ui.rerender(view([missions[0], missions[1], missions[4]]));
    expect(document.activeElement).toBe(a3);
    expect(a3.tabIndex).toBe(0);
    expect(a1.tabIndex).toBe(-1);
    ui.rerender(view([]));
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
  } finally { ui.unmount(); }
});

it("3D 공간에서 다른 작업의 상세를 보는 중에도 첫 24개 밖으로 밀린 방의 초점과 더 보기 순서를 유지한다", () => {
  const missions = Array.from({ length: 30 }, () => fakeMission());
  const selected = missions[29];
  const target = missions[23];
  const open = vi.fn();
  const view = (rows: typeof missions) => <FleetSpaces missions={rows} groupNames={new Map()}
    selected={selected.id} cliByBinding={null} onOpen={open} />;
  const ui = renderUi(view(missions));
  try {
    const rooms = () => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]")];
    const origin = rooms()[23];
    act(() => origin.focus());
    ui.rerender(view([...missions.slice(0, 23), ...missions.slice(24), target]));
    expect(rooms()).toHaveLength(26);
    expect(document.activeElement).toBe(origin);
    expect(rooms().filter(room => room.tabIndex === 0)).toEqual([origin]);
    expect(rooms().find(room => room.getAttribute("aria-expanded") === "true")?.dataset.spaceId).toBe(selected.id);
    const more = ui.container.querySelector<HTMLButtonElement>(".fleet-spaces > button:last-child")!;
    expect(more.textContent).toBe(t("missions.fleet.showMore", { count: 4 }));
    click(more);
    expect(rooms()).toHaveLength(30);
    expect(document.activeElement).toBe(rooms().find(room => room.dataset.spaceId === missions[25].id));
    expect(open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("3D 공간에서 그룹이 바뀌면 같은 방의 초점을 복원하고 회전 버튼으로 옮긴 초점은 유지한다", () => {
  const missions = [fakeMission(), fakeMission()];
  const target = missions[1];
  const spaces = (name: string) => <FleetSpaces missions={missions} groupNames={new Map([[target.id, name]])}
    cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(spaces("API"));
  try {
    const room = () => ui.container.querySelector<HTMLButtonElement>(`[data-space-id="${target.id}"]`)!;
    act(() => room().focus());
    ui.rerender(spaces("Backend"));
    expect(document.activeElement).toBe(room());
    const rotate = ui.container.querySelector<HTMLButtonElement>("[data-room-rotate]")!;
    act(() => rotate.focus());
    ui.rerender(spaces("Delivery"));
    expect(document.activeElement).toBe(rotate);
  } finally { ui.unmount(); }
});

it("3D 공간에서 그룹이 바뀌면 사무실 입장 버튼의 초점을 같은 방의 새 사무실 버튼으로 복원한다", () => {
  const missions = [fakeMission(), fakeMission()];
  const target = missions[1];
  const spaces = (name: string) => <FleetSpaces missions={missions} groupNames={new Map([[target.id, name]])}
    cliByBinding={null} onOpen={vi.fn()} onOffice={vi.fn()} />;
  const ui = renderUi(spaces("API"));
  try {
    const office = () => ui.container.querySelector<HTMLButtonElement>(`[data-office-id="${target.id}"]`)!;
    const room = () => ui.container.querySelector<HTMLButtonElement>(`[data-space-id="${target.id}"]`)!;
    act(() => office().focus());
    const old = office();
    ui.rerender(spaces("Backend"));
    expect(old.isConnected).toBe(false);
    expect(document.activeElement).toBe(office());
    // 방 버튼의 초점은 그대로 방 버튼으로 돌아온다.
    act(() => room().focus());
    ui.rerender(spaces("Delivery"));
    expect(document.activeElement).toBe(room());
  } finally { ui.unmount(); }
});

it("3D 방 이동과 회전은 팀 정보를 재사용하고 새 진행률과 역할 변경은 즉시 반영한다", async () => {
  const readTitle = vi.fn(() => "Build");
  const readBinding = vi.fn(() => "lead-cli");
  const first = {
    ...fakeMission({ role_bindings: [
      { role: "lead", get primary_binding_id() { return readBinding(); }, fallback_binding_ids: [] },
    ] }),
    get title() { return readTitle(); },
  };
  const second = fakeMission({ title: "Test" });
  const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => ({
    items: mission_ids.map(mission_id => ({
      mission_id, revision: "5", running: 1, current_task: "Compile", total: 5, done: 3,
      automatic_wait: 0, running_binding_ids: ["backup"],
    })),
  }));
  setMissionClient({ missionProgress } as unknown as DaemonClient);
  vi.useFakeTimers();
  const groups = new Map<string, string>();
  const bindings = new Map([["lead-cli", "Codex"], ["backup", "Claude Code"]]);
  const open = vi.fn();
  const view = (mission: typeof first) => <FleetSpaces missions={[mission, second]} groupNames={groups}
    cliByBinding={bindings} onOpen={open} />;
  const ui = renderUi(view(first));
  try {
    const [room, next] = ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    const floor = () => room.querySelector("polygon")!.getAttribute("points");
    const gear = () => room.querySelector(".office-head use:last-child")!.getAttribute("href");
    const before = floor();
    expect(room.textContent).toContain("Codex");
    expect(gear()).toContain("headset");
    readTitle.mockClear();
    readBinding.mockClear();
    act(() => room.focus());
    pressKey(room, "ArrowRight");
    expect(document.activeElement).toBe(next);
    expect(next.tabIndex).toBe(0);
    click(ui.container.querySelector("[data-room-rotate]"));
    expect(floor()).not.toBe(before);
    expect(readTitle).not.toHaveBeenCalled();
    expect(readBinding).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(missionProgress).toHaveBeenCalledTimes(1);
    expect(room.title).toContain("Compile");
    expect(room.textContent).toContain("Claude Code");
    expect(room.querySelector(".fleet-fraction")?.textContent).toBe("3 / 5");
    expect(readTitle).not.toHaveBeenCalled();
    expect(readBinding).not.toHaveBeenCalled();
    const updated = fakeMission({ id: first.id, revision: "6", title: "Review", role_bindings: [
      { role: "reviewer", primary_binding_id: "backup", fallback_binding_ids: [] },
    ] });
    ui.rerender(view(updated));
    expect(room.textContent).toContain("Review");
    expect(room.textContent).not.toContain("Codex");
    expect(gear()).toContain("glasses");
    expect(room.querySelector(".fleet-fraction")).toBeNull();
    click(room);
    expect(open).toHaveBeenCalledWith(updated);
  } finally {
    ui.unmount();
    vi.useRealTimers();
    setMissionClient(null);
  }
});

it("3D 공간을 회전해도 같은 저장소의 팀과 선택한 작업을 구분한다", () => {
  const missions = ["API", "UI"].map(title => fakeMission({
    title, role_bindings: [
      { role: "lead", primary_binding_id: "a", fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: "b", fallback_binding_ids: [] },
    ],
  }));
  const open = vi.fn();
  const ui = renderUi(<FleetSpaces missions={missions} groupNames={new Map()} selected={missions[1].id}
    cliByBinding={new Map([["a", "Codex"], ["b", "Claude Code"]])} onOpen={open} />);
  try {
    const rooms = ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    expect(rooms).toHaveLength(2);
    expect(rooms[0].textContent).toContain("Codex");
    expect(rooms[1].textContent).toContain("Claude Code");
    const floor = () => rooms[0].querySelector("polygon")?.getAttribute("points");
    const before = floor();
    click(ui.container.querySelector("[data-room-rotate]"));
    expect(floor()).not.toBe(before);
    expect(rooms[1].getAttribute("aria-expanded")).toBe("true");
    click(rooms[0]);
    expect(open).toHaveBeenCalledWith(missions[0]);
  } finally { ui.unmount(); }
});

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

it.each(["status", "repository"] as const)("%s 밀집 보기에서 포인터를 치우거나 목록 끝에 도달해도 초점이 있는 작업명을 보여준다", view => {
  const missions = Array.from({ length: 19 }, (_, i) => fakeMission({ title: "Job " + i }));
  const ui = renderUi(<MissionMap missions={missions} view={view} cliByBinding={null} onOpen={vi.fn()}
    inspectedId={missions[2].id} inspector={<button data-detail>Detail</button>} />);
  const preview = () => ui.container.querySelector(".mission-map-preview strong")?.textContent;
  try {
    const nodes = ui.container.querySelectorAll<HTMLButtonElement>("[data-dense] [data-map-id]");
    expect(nodes).toHaveLength(19);
    expect(nodes[2].tabIndex).toBe(0);
    act(() => nodes[2].focus());
    pressKey(nodes[2], "End");
    expect(preview()).toBe("Job 18");
    dispatch(nodes[1], new MouseEvent("mouseover", { bubbles: true }));
    expect(preview()).toBe("Job 1");
    dispatch(nodes[1], new MouseEvent("mouseout", { bubbles: true }));
    expect(preview()).toBe("Job 18");
    pressKey(nodes[18], "ArrowRight");
    expect(document.activeElement).toBe(nodes[18]);
    expect(preview()).toBe("Job 18");
    act(() => ui.container.querySelector<HTMLButtonElement>("[data-detail]")!.focus());
    expect(preview()).toBe("Job 2");
  } finally { ui.unmount(); }
});

it.each(["status", "repository"] as const)("%s 밀집 지도의 미리보기에서 동명 작업과 저장소를 구분하고 검색 후 불필요한 표시는 줄인다", view => {
  const first = fakeMission({ id: "web-123456", title: "Deploy", repository_path: "/web/api" });
  const second = fakeMission({ id: "app-123456", title: "Deploy", repository_path: "/app/api" });
  const third = fakeMission({ id: "web-789012", title: "Deploy", repository_path: first.repository_path });
  const others = Array.from({ length: 16 }, (_, i) => fakeMission({ title: "Job " + i, repository_path: "/tools" }));
  const map = (missions: typeof first[]) => <MissionMap missions={missions} view={view} cliByBinding={null}
    onOpen={vi.fn()} inspectedId={second.id} />;
  const ui = renderUi(map([first, second, third, ...others]));
  const preview = () => ui.container.querySelector(".mission-map-preview")!.textContent!;
  try {
    expect(preview()).toContain(second.id);
    expect(preview()).toContain(second.repository_path);
    const firstNode = ui.container.querySelector<HTMLButtonElement>(`[data-dense] [data-map-id="${first.id}"]`)!;
    act(() => firstNode.focus());
    expect(preview()).toContain(first.id);
    expect(preview()).toContain(first.repository_path);
    const thirdNode = ui.container.querySelector(`[data-map-id="${third.id}"]`)!;
    dispatch(thirdNode, new MouseEvent("mouseover", { bubbles: true }));
    expect(preview()).toContain("789012");
    expect(preview()).not.toContain(third.id);
    dispatch(thirdNode, new MouseEvent("mouseout", { bubbles: true }));
    expect(preview()).toContain(first.id);
    ui.rerender(map([first, third]));
    expect(preview()).toContain("123456");
    expect(preview()).not.toContain(first.id);
    expect(preview()).not.toContain(first.repository_path);
    ui.rerender(map([first]));
    expect(preview()).toContain("api");
    expect(preview()).not.toContain("123456");
  } finally { ui.unmount(); }
});

it("검색에서 사라진 작업은 다시 표시돼도 이전 포인터 미리보기를 되살리지 않는다", () => {
  const a = fakeMission({ title: "Index" });
  const b = fakeMission({ title: "Deploy" });
  const map = (show: boolean) => <MissionMap missions={show ? [a, b] : [a]} view="repository"
    cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(map(true));
  const preview = () => ui.container.querySelector(".mission-map-preview strong")?.textContent;
  try {
    dispatch(ui.container.querySelectorAll("[data-map-id]")[1], new MouseEvent("mouseover", { bubbles: true }));
    expect(preview()).toBe(b.title);
    ui.rerender(map(false));
    expect(preview()).toBe(a.title);
    ui.rerender(map(true));
    expect(preview()).toBe(a.title);
  } finally { ui.unmount(); }
});

it("포인터 아래 작업이 다른 상태 그룹으로 옮겨지면 상세 패널의 작업명으로 돌아간다", () => {
  const inspected = fakeMission({ title: "Index" });
  const target = fakeMission({ title: "Deploy" });
  const map = (open: number) => <MissionMap missions={[inspected, { ...target, open_decision_count: open }]}
    view="status" inspectedId={inspected.id} cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(map(0));
  const preview = () => ui.container.querySelector(".mission-map-preview strong")?.textContent;
  try {
    const node = ui.container.querySelector(`[data-map-id="${target.id}"]`)!;
    dispatch(node, new MouseEvent("mouseover", { bubbles: true }));
    expect(preview()).toBe(target.title);
    ui.rerender(map(1));
    expect(node.isConnected).toBe(false);
    expect(preview()).toBe(inspected.title);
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

it.each(["groups", "spaces"] as const)("%s에서 기본 제목과 짧은 ID까지 같은 작업을 구별하고 결과가 줄면 표시를 갱신한다", view => {
  const title = t("missions.tabTitle");
  const first = fakeMission({ id: "first-123456", title: "" });
  const second = fakeMission({ id: "second-123456", title });
  const third = fakeMission({ id: "third-789012", title });
  const other = fakeMission({ id: "other-123456", title, repository_path: "/other" });
  const open = vi.fn();
  const map = (missions: typeof first[]) => view === "groups"
    ? <MissionMap missions={missions} cliByBinding={null} onOpen={open} onCreate={vi.fn()} />
    : <FleetSpaces missions={missions} groupNames={new Map()} cliByBinding={null} onOpen={open} />;
  const ui = renderUi(map([first, second, third, other]));
  const task = (id: string) => ui.container.querySelector<HTMLButtonElement>(
    `[data-group-mission="${id}"], [data-space-id="${id}"]`,
  )!;
  try {
    for (const { id } of [first, second]) {
      expect(task(id).textContent).toContain(id);
      expect(task(id).getAttribute(view === "groups" ? "aria-label" : "aria-description")).toContain(id);
    }
    expect(task(third.id).textContent).toContain("789012");
    expect(task(third.id).textContent).not.toContain(third.id);
    expect(task(other.id).textContent).not.toContain("123456");
    click(task(second.id));
    expect(open).toHaveBeenCalledWith(second);
    ui.rerender(map([first, third, other]));
    expect(task(first.id).textContent).toContain("123456");
    expect(task(first.id).textContent).not.toContain(first.id);
    ui.rerender(map([first, other]));
    expect(task(first.id).textContent).toContain(title);
    expect(task(first.id).textContent).not.toContain("123456");
    expect(task(first.id).hasAttribute("aria-description")).toBe(false);
    expect(task(first.id).getAttribute("aria-label") ?? "").not.toContain(first.id);
  } finally { ui.unmount(); }
});

// 상태별·저장소별 칸은 방향키로 옮길 때마다 저장소 전체 경로와 전체 ID까지 읽혔다.
it("상태별 칸은 이름을 제목·상태로 줄이고 제목이 겹칠 때만 경로와 전체 ID를 보조 설명에 넣는다", () => {
  const first = fakeMission({ id: "first-123456", title: "Build", repository_path: "/repo/one" });
  const second = fakeMission({ id: "second-123456", title: "Build", repository_path: "/repo/two" });
  const other = fakeMission({ id: "other-789012", title: "Deploy", repository_path: "/repo/three" });
  const map = (missions: typeof first[]) => <MissionMap missions={missions} cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(map([first, second, other]));
  const cell = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-map-id="${id}"]`)!;
  // 이름과 툴팁(title도 보조 설명이 된다)에는 경로·ID가 없어야 한다.
  const plain = ({ id, title, repository_path }: typeof first) => {
    const label = cell(id).getAttribute("aria-label")!;
    expect(label.startsWith(title + " · ")).toBe(true);
    for (const text of [label, cell(id).title]) {
      expect(text).not.toContain(repository_path);
      expect(text).not.toContain(id);
    }
  };
  try {
    for (const mission of [first, second]) {
      plain(mission);
      expect(cell(mission.id).getAttribute("aria-description")).toBe(`${mission.repository_path} · ${mission.id}`);
    }
    plain(other);
    expect(cell(other.id).hasAttribute("aria-description")).toBe(false);
    ui.rerender(map([first, other]));
    plain(first);
    expect(cell(first.id).hasAttribute("aria-description")).toBe(false);
  } finally { ui.unmount(); }
});

it("그룹 안에서 제목이 겹치는 작업에만 짧은 ID를 표시하고 접근 가능한 이름에 전체 ID를 넣는다", () => {
  const first = fakeMission({ title: "Build", id: "task-a12345" });
  const second = fakeMission({ title: "Build", id: "task-b12345" });
  const other = fakeMission({ title: "Deploy", id: "task-c12345" });
  const map = (both: boolean) => <MissionMap missions={both ? [first, second, other] : [first, other]}
    cliByBinding={null} onOpen={vi.fn()} onCreate={vi.fn()} />;
  const ui = renderUi(map(true));
  const task = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-group-mission="${id}"]`)!;
  try {
    for (const { id } of [first, second]) {
      expect(task(id).textContent).toContain(id.slice(-6));
      expect(task(id).getAttribute("aria-label")).toContain(id);
    }
    expect(task(other.id).textContent).not.toContain(other.id.slice(-6));
    ui.rerender(map(false));
    expect(task(first.id).textContent).not.toContain(first.id.slice(-6));
    expect(task(first.id).getAttribute("aria-label")).not.toContain(first.id);
    expect(task(first.id).title).toContain(first.id);
  } finally { ui.unmount(); }
});

it("그룹 방향키는 빈 그룹과 편집 도구를 건너뛰고 Home과 End는 현재 그룹 안에서 이동한다", () => {
  const key = "iyagi.missionGroups.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  const missions = [fakeMission(), fakeMission(), fakeMission(), fakeMission()];
  localStorage.setItem(key, JSON.stringify([
    { id: "first", name: "First", members: missions.slice(0, 2).map(m => m.id) },
    { id: "empty", name: "Empty", members: [] },
  ]));
  const open = vi.fn();
  const create = vi.fn();
  const ui = renderUi(<MissionMap missions={missions} cliByBinding={null} onOpen={open} onCreate={create} />);
  try {
    const [first, second, third, last] = ui.container.querySelectorAll<HTMLButtonElement>("[data-group-mission]");
    act(() => first.focus());
    pressKey(first, "End");
    expect(document.activeElement).toBe(second);
    pressKey(second, "ArrowDown", { keyCode: 229 });
    pressKey(second, "ArrowDown", { ctrlKey: true });
    expect(document.activeElement).toBe(second);
    pressKey(second, "ArrowDown");
    expect(document.activeElement).toBe(third);
    pressKey(third, "End");
    expect(document.activeElement).toBe(last);
    pressKey(last, "Home");
    expect(document.activeElement).toBe(third);
    pressKey(third, "ArrowUp");
    expect(document.activeElement).toBe(second);
    expect(open).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it("다른 창에서 그룹을 옮기면 같은 작업의 초점만 복구하고 사용자가 옮긴 초점은 유지한다", () => {
  const key = "iyagi.missionGroups.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  const missions = [fakeMission(), fakeMission(), fakeMission()];
  const target = missions[2];
  const move = (members: string[]) => act(() => {
    localStorage.setItem(key, JSON.stringify([{ id: "team", name: "Team", members }]));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
  localStorage.removeItem(key);
  const ui = renderUi(<MissionMap missions={missions} cliByBinding={null} onOpen={vi.fn()} onCreate={vi.fn()} />);
  const task = () => ui.container.querySelector<HTMLButtonElement>(`[data-group-mission="${target.id}"]`)!;
  try {
    const before = task();
    act(() => before.focus());
    move([target.id]);
    expect(before.isConnected).toBe(false);
    expect(task()).toBe(ui.container.querySelector("[data-group-mission]"));
    expect(document.activeElement).toBe(task());
    const add = ui.container.querySelector<HTMLButtonElement>(".mission-group-tools button")!;
    act(() => add.focus());
    move([]);
    expect(document.activeElement).toBe(add);
  } finally {
    ui.unmount();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it.each(["그룹 내 작업", "그룹 전체"])("%s 순서가 바뀌면 상세와 별개로 키보드 초점이 있는 작업을 드러낸다", mode => {
  const key = "iyagi.missionGroups.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  const detail = fakeMission({ title: "Build" });
  const target = fakeMission({ title: "Review" });
  const within = mode === "그룹 내 작업";
  localStorage.setItem(key, JSON.stringify(within
    ? [{ id: "team", name: "Team", members: [detail.id, target.id] }]
    : [{ id: "build", name: "Build", members: [detail.id] }, { id: "review", name: "Review", members: [target.id] }]));
  const map = (missions: typeof target[]) => <MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null}
    onOpen={vi.fn()} inspectedId={detail.id} inspector={<button>Detail</button>} />;
  const ui = renderUi(map([detail, target]));
  try {
    const tasks = () => ui.container.querySelectorAll<HTMLButtonElement>("[data-group-mission]");
    const [inspected, active] = tasks();
    act(() => active.focus());
    const grid = active.closest<HTMLElement>(within ? ".mission-group-tree" : ".mission-group-clusters")!;
    Object.defineProperties(grid, { clientHeight: { value: 120 }, scrollHeight: { value: 600 } });
    grid.scrollTop = 180;
    grid.getBoundingClientRect = () => ({ top: 100, bottom: 220 } as DOMRect);
    const measure = vi.fn(() => ({ top: 100 - grid.scrollTop, bottom: 150 - grid.scrollTop } as DOMRect));
    active.getBoundingClientRect = measure;
    // 한 그룹만 작업을 마치면 진행 중인 그룹이 그 앞으로 이동한다.
    const other = within ? detail : { ...detail, state: "completed" as const, phase: "done" as const };
    ui.rerender(map([target, other]));
    expect(tasks()[0]).toBe(active);
    expect(document.activeElement).toBe(active);
    expect(inspected.getAttribute("aria-current")).toBe("true");
    expect(grid.scrollTop).toBe(0);

    grid.scrollTop = 90;
    ui.rerender(map([{ ...target, revision: "6" }, other]));
    expect(grid.scrollTop).toBe(90);
    const add = ui.container.querySelector<HTMLButtonElement>(".mission-group-tools button")!;
    act(() => add.focus());
    ui.rerender(map([detail, target]));
    expect(document.activeElement).toBe(add);
    expect(grid.scrollTop).toBe(90);
    expect(measure).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it("그룹 상세 이동 시 안쪽 작업 목록과 바깥 그룹 영역을 차례로 스크롤하고 초점은 유지한다", () => {
  const missions = [fakeMission(), fakeMission()];
  const map = (id: string) => <MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null}
    onOpen={vi.fn()} inspectedId={id} inspector={<button data-detail>Detail</button>} />;
  const ui = renderUi(map(missions[0].id));
  try {
    const detail = ui.container.querySelector<HTMLButtonElement>("[data-detail]")!;
    const target = ui.container.querySelector<HTMLElement>(`[data-group-mission="${missions[1].id}"]`)!;
    const tree = target.closest<HTMLElement>(".mission-group-tree")!;
    const clusters = target.closest<HTMLElement>(".mission-group-clusters")!;
    const content = target.closest<HTMLElement>(".mission-map-content")!;
    for (const grid of [tree, clusters, content]) {
      Object.defineProperties(grid, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
    }
    const rect = (top: number, height = 100) => ({ top, bottom: top + height } as DOMRect);
    tree.getBoundingClientRect = () => rect(160);
    clusters.getBoundingClientRect = () => rect(110);
    content.getBoundingClientRect = () => rect(100);
    target.getBoundingClientRect = () => rect(300 - tree.scrollTop - clusters.scrollTop - content.scrollTop, 40);
    detail.focus();
    ui.rerender(map(missions[1].id));
    expect([tree.scrollTop, clusters.scrollTop, content.scrollTop]).toEqual([80, 50, 10]);
    expect(document.activeElement).toBe(detail);
  } finally { ui.unmount(); }
});

it.each(["groups", "status", "repository"] as const)(
  "%s 보기에서 상세 작업의 순서가 바뀌면 따라가되 다른 작업에 둔 초점을 방해하지 않는다", view => {
    const first = fakeMission();
    const target = fakeMission();
    const map = (reversed: boolean) => <MissionMap missions={reversed ? [target, first] : [first, target]}
      view={view} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()}
      inspectedId={target.id} inspector={<button data-detail>Detail</button>} />;
    const ui = renderUi(map(false));
    try {
      const detail = ui.container.querySelector<HTMLButtonElement>("[data-detail]")!;
      const grid = ui.container.querySelector<HTMLElement>(".mission-map-content")!;
      const [other, selected] = grid.querySelectorAll<HTMLButtonElement>("[data-group-mission], [data-map-id]");
      Object.defineProperties(grid, { clientHeight: { value: 120 }, scrollHeight: { value: 600 } });
      grid.scrollTop = 180;
      grid.getBoundingClientRect = () => ({ top: 100, bottom: 220 } as DOMRect);
      const measure = vi.fn(() => ({ top: 20, bottom: 60 } as DOMRect));
      selected.getBoundingClientRect = measure;
      act(() => detail.focus());
      ui.rerender(map(true));
      expect(grid.scrollTop).toBe(100);
      expect(document.activeElement).toBe(detail);
      act(() => other.focus());
      ui.rerender(map(false));
      expect(document.activeElement).toBe(other);
      expect(grid.scrollTop).toBe(100);
      expect(measure).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  },
);

function openGroupEditor() {
  const key = "iyagi.missionGroups.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  const a = fakeMission({ title: "Build" });
  const b = fakeMission({ title: "Deploy" });
  const original = JSON.stringify([{ id: "release", name: "Release", members: [a.id] }]);
  localStorage.setItem(key, original);
  const ui = renderUi(<MissionMap missions={[a, b]} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
  const button = (selector: string) => ui.container.querySelector<HTMLButtonElement>(selector)!;
  const edit = button(".mission-group-head button");
  click(edit);
  return {
    key, original, a, b, edit, container: ui.container, rerender: ui.rerender,
    name: ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!,
    search: ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")!,
    remove: button(".mission-group-buttons .link"),
    cancel: button(".mission-group-buttons button:not(.link):not(.primary)"),
    save: button(".mission-group-buttons .primary"),
    cleanup() {
      ui.unmount();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    },
  };
}

function switchGroupView(container: HTMLElement, view: "groups" | "status" | "repository") {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".mission-map header button")]
    .find(item => item.textContent === t(`missions.map.${view}`))!;
  act(() => button.focus());
  click(button);
  return button;
}

it("지도 보기를 바꿔도 기존 그룹 편집과 새 그룹 초안을 구분하고 삭제 확인은 해제한다", () => {
  const { container, key, original, a, b, edit, cleanup } = openGroupEditor();
  const add = () => container.querySelector(".mission-group-tools button");
  const name = () => container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
  const search = () => container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")!;
  try {
    click(add());
    setValue(name(), "New team");
    click(edit);
    setValue(name(), "Delivery");
    setValue(search(), b.title);
    click(container.querySelector(".mission-group-choices input"));
    click(container.querySelector(".mission-group-buttons .link"));
    expect(container.querySelector(".mission-group-buttons .link")?.textContent).toBe(t("missions.groups.confirmRemove"));
    switchGroupView(container, "status");
    expect(container.querySelector(".mission-group-editor")).toBeNull();
    switchGroupView(container, "repository");
    const groups = switchGroupView(container, "groups");
    expect(document.activeElement).toBe(groups);
    expect(name().value).toBe("Delivery");
    expect(search().value).toBe(b.title);
    expect(container.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(true);
    expect(container.querySelector(".mission-group-buttons .link")?.textContent).toBe(t("missions.groups.remove"));
    expect(add()?.textContent).toBe(t("missions.groups.resumeNew"));
    expect(localStorage.getItem(key)).toBe(original);
    click(container.querySelector(".mission-group-buttons .primary"));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "release", name: "Delivery", members: [a.id, b.id] }]);
    switchGroupView(container, "status");
    switchGroupView(container, "groups");
    expect(container.querySelector(".mission-group-editor")).toBeNull();
    click(add());
    expect(name().value).toBe("New team");
    pressKey(name(), "Escape");
    switchGroupView(container, "repository");
    switchGroupView(container, "groups");
    expect(container.querySelector(".mission-group-editor")).toBeNull();
    expect(add()?.textContent).not.toBe(t("missions.groups.resumeNew"));
  } finally { cleanup(); }
});

it.each(["그대로", "다른 창에서 변경"])("작업 생성 기능이 복구되면 그룹 초안을 다시 열고 원본을 확인한다 (%s)", mode => {
  const { container, key, original, a, b, name, search, remove, rerender, cleanup } = openGroupEditor();
  const map = (enabled: boolean) => <MissionMap missions={[a, b]} onCreate={enabled ? vi.fn() : undefined}
    cliByBinding={null} onOpen={vi.fn()} />;
  try {
    setValue(name, "Delivery");
    setValue(search, b.title);
    click(container.querySelector(".mission-group-choices input"));
    click(remove);
    rerender(map(false));
    expect(container.querySelector(".mission-group-editor")).toBeNull();
    expect(container.querySelector(".mission-map header [aria-pressed=true]")?.textContent).toBe(t("missions.map.status"));
    const stored = mode === "그대로" ? original : JSON.stringify([
      { id: "release", name: "Remote", members: [a.id, "outside"] },
    ]);
    localStorage.setItem(key, stored);
    rerender(map(true));
    const restored = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    expect(restored.value).toBe("Delivery");
    expect(container.querySelector<HTMLInputElement>(".mission-group-search input")?.value).toBe(b.title);
    expect(container.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(true);
    expect(container.querySelector(".mission-group-buttons .link")?.textContent).toBe(t("missions.groups.remove"));
    const save = container.querySelector<HTMLButtonElement>(".mission-group-buttons .primary")!;
    expect(save.disabled).toBe(mode !== "그대로");
    expect(localStorage.getItem(key)).toBe(stored);
    if (mode === "그대로") {
      click(save);
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "release", name: "Delivery", members: [a.id, b.id] }]);
    } else {
      expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent).toBe(t("missions.groups.stale"));
      pressKey(restored, "Enter");
      expect(localStorage.getItem(key)).toBe(stored);
      pressKey(restored, "Escape");
    }
    rerender(map(false));
    rerender(map(true));
    expect(container.querySelector(".mission-group-editor")).toBeNull();
  } finally { cleanup(); }
});

it("이름이나 구성원을 바꾸기 전에도 다른 보기에서 돌아오면 그룹 내 검색을 유지한다", () => {
  const { container, key, original, b, search, cleanup } = openGroupEditor();
  try {
    setValue(search, b.title);
    switchGroupView(container, "repository");
    const groups = switchGroupView(container, "groups");
    expect(document.activeElement).toBe(groups);
    expect(container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")?.value).toBe(b.title);
    expect(container.querySelectorAll(".mission-group-choices input")).toHaveLength(1);
    expect(container.querySelector(".mission-group-changes")).toBeNull();
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it("검색만 한 기존 그룹과 새 그룹을 오가면 검색어를 따로 유지하고 취소한 쪽만 초기화한다", () => {
  const { container, key, original, a, b, search, cleanup } = openGroupEditor();
  const add = () => container.querySelector<HTMLButtonElement>(".mission-group-tools button")!;
  const edit = () => container.querySelector<HTMLButtonElement>("[data-edit-group=release]")!;
  const query = () => container.querySelector<HTMLInputElement>(".mission-group-search input")!;
  try {
    setValue(search, b.title);
    click(add());
    expect(query().value).toBe("");
    expect(edit().textContent).toBe(t("missions.groups.edit"));
    setValue(query(), a.title);
    click(edit());
    expect(query().value).toBe(b.title);
    expect(add().textContent).not.toBe(t("missions.groups.resumeNew"));
    expect(container.querySelectorAll(".mission-group-choices input")).toHaveLength(1);
    click(container.querySelector(".mission-group-buttons button:not(.link):not(.primary)"));
    switchGroupView(container, "status");
    switchGroupView(container, "groups");
    click(add());
    expect(query().value).toBe(a.title);
    click(edit());
    expect(query().value).toBe("");
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it("검색만 하던 그룹은 다른 창의 최신 이름과 구성원으로 다시 열고 삭제되면 복구 초안을 만들지 않는다", () => {
  const { container, key, b, edit, search, cleanup } = openGroupEditor();
  const add = () => click(container.querySelector(".mission-group-tools button"));
  const update = (value: string) => {
    localStorage.setItem(key, value);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
  };
  try {
    setValue(search, b.title);
    add();
    update(JSON.stringify([{ id: "release", name: "Remote", members: [b.id] }]));
    click(edit);
    expect(container.querySelector<HTMLInputElement>(".mission-group-search input")?.value).toBe(b.title);
    expect(container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")?.value).toBe("Remote");
    expect(container.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(true);
    expect(container.querySelector(".mission-group-editor [role=alert], .mission-group-changes")).toBeNull();
    add();
    update("[]");
    expect(container.querySelector("[data-deleted-draft]")).toBeNull();
    expect(localStorage.getItem(key)).toBe("[]");
  } finally { cleanup(); }
});

it("그룹에서 더 보기만 누른 경우에도 펼친 범위는 해당 그룹에서만 복원한다", () => {
  const { container, a, edit, rerender, cleanup } = openGroupEditor();
  const missions = [a, ...Array.from({ length: 49 }, () => fakeMission())];
  const boxes = () => container.querySelectorAll(".mission-group-choices input");
  try {
    rerender(<MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
    click(container.querySelector(".mission-group-choices > button"));
    expect(boxes()).toHaveLength(50);
    click(container.querySelector(".mission-group-tools button"));
    expect(boxes()).toHaveLength(48);
    click(edit);
    expect(boxes()).toHaveLength(50);
    expect(container.querySelector(".mission-group-changes")).toBeNull();
  } finally { cleanup(); }
});

it("그룹 검색 조건이 같으면 펼친 범위를 유지하고 검토 항목이 바뀔 때만 검토 목록을 처음부터 표시한다", () => {
  const missions = Array.from({ length: 100 }, (_, i) => fakeMission({
    title: (i < 50 ? "배포 Build " : "배포 Test ") + i,
  }));
  const ui = renderUi(<MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
  try {
    click(ui.container.querySelector(".mission-group-tools button"));
    const search = ui.container.querySelector<HTMLInputElement>(".mission-group-search input")!;
    const choices = ui.container.querySelector<HTMLElement>(".mission-group-choices")!;
    click(choices.querySelector("button"));
    click(choices.querySelector("button"));
    click(ui.container.querySelector("[data-select-shown]"));
    setValue(search, "배포 Build");
    click(choices.querySelector("button"));
    click(ui.container.querySelector(".mission-group-hidden > button"));
    const review = ui.container.querySelector<HTMLUListElement>(".mission-group-hidden ul")!;
    const firstHidden = () => review.querySelector<HTMLElement>("[data-member-id]")?.dataset.memberId;
    expect(firstHidden()).toBe(missions[50].id);
    act(() => search.focus());
    choices.scrollTop = 80;
    review.scrollTop = 120;
    const equivalent = "  배포   bUiLd ".normalize("NFD");
    setValue(search, equivalent);
    expect(search.value).toBe(equivalent);
    expect(choices.querySelectorAll("input:checked")).toHaveLength(50);
    expect([choices.scrollTop, review.scrollTop]).toEqual([80, 120]);

    setValue(search, "배포 Test");
    expect(choices.querySelectorAll("input:checked")).toHaveLength(48);
    expect(firstHidden()).toBe(missions[0].id);
    expect([choices.scrollTop, review.scrollTop]).toEqual([0, 0]);
    review.scrollTop = 90;
    setValue(search, "Test");
    expect(review.scrollTop).toBe(90);
    pressKey(search, "Escape");
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);
    expect(firstHidden()).toBe(missions[48].id);
    expect(review.scrollTop).toBe(0);
    expect(document.getElementById(search.getAttribute("aria-describedby")!)?.textContent)
      .toContain(t("missions.fleet.chosen", { count: 100 }));
  } finally { ui.unmount(); }
});

it.each(["그룹 전환", "지도 전환"])("%s 후 그룹별로 목록 밖 선택의 펼친 범위와 두 목록의 위치를 한 번만 복원한다", mode => {
  const { container, a, b, key, original, name, search, rerender, cleanup } = openGroupEditor();
  const missions = [a, b, ...Array.from({ length: 94 }, (_, i) => fakeMission({ title: (i < 36 ? "Queue " : "Task ") + i }))];
  const choices = () => container.querySelector<HTMLElement>(".mission-group-choices")!;
  const review = () => container.querySelector<HTMLUListElement>(".mission-group-hidden ul")!;
  const toggle = () => container.querySelector<HTMLButtonElement>(".mission-group-hidden > button")!;
  try {
    rerender(<MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
    setValue(name, "Delivery");
    click(choices().querySelector("button"));
    click(container.querySelector("[data-select-shown]"));
    setValue(search, "Queue");
    click(toggle());
    expect(review().querySelectorAll("[data-unselect-hidden]")).toHaveLength(48);
    click(review().querySelector("li:last-child button"));
    choices().scrollTop = 90;
    review().scrollTop = 180;
    if (mode === "그룹 전환") {
      click(container.querySelector(".mission-group-tools button"));
      expect(choices().scrollTop).toBe(0);
      expect(toggle()).toBeNull();
      click(container.querySelector("[data-edit-group=release]"));
    } else {
      switchGroupView(container, "status");
      const groups = switchGroupView(container, "groups");
      expect(document.activeElement).toBe(groups);
    }
    const title = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    expect(title.value).toBe("Delivery");
    expect(container.querySelector<HTMLInputElement>(".mission-group-search input")?.value).toBe("Queue");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(review().querySelectorAll("[data-unselect-hidden]")).toHaveLength(60);
    expect(choices().querySelectorAll("input:checked")).toHaveLength(36);
    expect([choices().scrollTop, review().scrollTop]).toEqual([90, 180]);
    review().scrollTop = 36;
    setValue(title, "Updated");
    expect(review().scrollTop).toBe(36);
    click(toggle());
    switchGroupView(container, "repository");
    switchGroupView(container, "groups");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(review().childElementCount).toBe(0);
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it("목록 밖 선택만 검토한 그룹은 편집 초안으로 표시하지 않고 검토 대상이 없어지면 펼침을 해제한다", () => {
  const { container, a, b, key, original, rerender, cleanup } = openGroupEditor();
  const map = (missions: typeof a[]) => <MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  const toggle = () => container.querySelector<HTMLButtonElement>(".mission-group-hidden > button")!;
  try {
    rerender(map([b]));
    click(toggle());
    click(container.querySelector(".mission-group-tools button"));
    const edit = container.querySelector("[data-edit-group=release]")!;
    expect(edit.textContent).toBe(t("missions.groups.edit"));
    click(edit);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("[data-unselect-hidden]")?.getAttribute("data-unselect-hidden")).toBe(a.id);
    rerender(map([a, b]));
    expect(toggle()).toBeNull();
    rerender(map([b]));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it("스크롤만 한 그룹의 위치는 다른 그룹과 분리하고 편집을 취소하면 버린다", () => {
  const { container, a, b, key, original, rerender, cleanup } = openGroupEditor();
  const missions = [a, b, ...Array.from({ length: 30 }, () => fakeMission())];
  const choices = () => container.querySelector<HTMLElement>(".mission-group-choices")!;
  const edit = () => container.querySelector<HTMLButtonElement>("[data-edit-group=release]")!;
  try {
    rerender(<MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
    choices().scrollTop = 125;
    click(container.querySelector(".mission-group-tools button"));
    expect(choices().scrollTop).toBe(0);
    expect(edit().textContent).toBe(t("missions.groups.edit"));
    click(edit());
    expect(choices().scrollTop).toBe(125);
    click(container.querySelector(".mission-group-buttons button:not(.link):not(.primary)"));
    click(edit());
    expect(choices().scrollTop).toBe(0);
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it.each(["표시 순서", "목록 밖 구성원"])("다른 보기에 있는 동안 %s 변경 시 해당 목록의 이전 스크롤만 버린다", change => {
  const { container, a, b, key, search, rerender, cleanup } = openGroupEditor();
  const tasks = Array.from({ length: 20 }, (_, i) => fakeMission({ title: "Queue " + i }));
  const map = () => <MissionMap missions={[a, b, ...tasks]} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  const choices = () => container.querySelector<HTMLElement>(".mission-group-choices")!;
  const review = () => container.querySelector<HTMLUListElement>(".mission-group-hidden ul")!;
  const update = (first: string) => {
    const members = [first, ...tasks.map(m => "outside-" + m.id)];
    localStorage.setItem(key, JSON.stringify([{ id: "release", name: "Release", members }]));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
  };
  try {
    rerender(map());
    update(a.id);
    setValue(search, "Queue");
    click(container.querySelector(".mission-group-hidden > button"));
    choices().scrollTop = 72;
    review().scrollTop = 120;
    switchGroupView(container, "status");
    if (change === "표시 순서") {
      tasks.reverse();
      rerender(map());
    } else update(b.id);
    const groups = switchGroupView(container, "groups");
    expect(document.activeElement).toBe(groups);
    expect(choices().scrollTop).toBe(change === "표시 순서" ? 0 : 72);
    expect(review().scrollTop).toBe(change === "목록 밖 구성원" ? 0 : 120);
    expect(review().querySelector("[data-unselect-hidden]")?.getAttribute("data-unselect-hidden"))
      .toBe(change === "목록 밖 구성원" ? b.id : a.id);
    expect(container.querySelector(".mission-group-changes")).toBeNull();
  } finally { cleanup(); }
});

it.each(["검색만", "선택 되돌림"] as const)("그룹 보기 복귀 시 편집 내역이 없으면 검색어와 다른 창의 최신 구성원을 함께 유지한다 (%s)", mode => {
  const { container, key, b, search, cleanup } = openGroupEditor();
  try {
    setValue(search, b.title);
    if (mode === "선택 되돌림") {
      click(container.querySelector(".mission-group-choices input"));
      click(container.querySelector(".mission-group-changes button"));
    }
    switchGroupView(container, "repository");
    const latest = { id: "release", name: "Remote", members: [b.id, "outside"] };
    const changed = JSON.stringify([latest]);
    localStorage.setItem(key, changed);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const groups = switchGroupView(container, "groups");
    expect(document.activeElement).toBe(groups);
    const name = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    expect(name.value).toBe(latest.name);
    expect(container.querySelector<HTMLInputElement>(".mission-group-search input")?.value).toBe(b.title);
    expect(container.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(true);
    expect(container.querySelector(".mission-group-editor [role=status]")?.textContent)
      .toContain(t("missions.groups.hiddenSelected", { count: 1 }));
    expect(container.querySelector(".mission-group-editor [role=alert], .mission-group-changes")).toBeNull();
    expect(localStorage.getItem(key)).toBe(changed);
    setValue(name, "Delivery");
    click(container.querySelector(".mission-group-buttons .primary"));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ ...latest, name: "Delivery" }]);
  } finally { cleanup(); }
});

it.each(["검색만", "구성원 추가"] as const)("다른 보기에서 그룹이 삭제되면 실제로 수정한 초안만 복구한다 (%s)", mode => {
  const { container, key, b, search, cleanup } = openGroupEditor();
  try {
    setValue(search, b.title);
    if (mode === "구성원 추가") click(container.querySelector(".mission-group-choices input"));
    switchGroupView(container, "status");
    localStorage.setItem(key, "[]");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const groups = switchGroupView(container, "groups");
    expect(document.activeElement).toBe(groups);
    if (mode === "검색만") {
      expect(container.querySelector(".mission-group-editor, [data-deleted-draft]")).toBeNull();
    } else {
      expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent).toBe(t("missions.groups.deleted"));
      expect(container.querySelector("[data-recover-group]")).not.toBeNull();
      expect(container.querySelector<HTMLInputElement>(".mission-group-search input")?.value).toBe(b.title);
      expect(container.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(true);
    }
    expect(localStorage.getItem(key)).toBe("[]");
  } finally { cleanup(); }
});

it("다른 보기를 확인하는 사이 원본 그룹이 바뀌면 복원한 초안으로 저장하거나 삭제할 수 없다", () => {
  const { container, key, a, b, name, cleanup } = openGroupEditor();
  try {
    setValue(name, "My draft");
    switchGroupView(container, "status");
    const changed = JSON.stringify([{ id: "release", name: "Remote", members: [a.id, b.id] }]);
    localStorage.setItem(key, changed);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    switchGroupView(container, "groups");
    const restored = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    expect(restored.value).toBe("My draft");
    expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent).toBe(t("missions.groups.stale"));
    expect(container.querySelector<HTMLButtonElement>(".mission-group-buttons .primary")?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".mission-group-buttons .link")?.disabled).toBe(true);
    pressKey(restored, "Enter");
    expect(localStorage.getItem(key)).toBe(changed);
  } finally { cleanup(); }
});

it("기존 그룹과 새 그룹을 오가도 두 초안을 구분하고 삭제 확인은 복원하지 않는다", () => {
  const editor = openGroupEditor();
  const { container, key, original, b, edit } = editor;
  const add = container.querySelector<HTMLButtonElement>(".mission-group-tools button")!;
  const name = () => container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
  const search = () => container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")!;
  const cancel = () => click(container.querySelector(".mission-group-buttons button:not(.link):not(.primary)"));
  try {
    setValue(name(), "Delivery");
    setValue(search(), b.title);
    click(container.querySelector(".mission-group-choices input"));
    click(editor.remove);
    click(add);
    expect(name().value).toBe("");
    expect(search().value).toBe("");
    expect(edit.getAttribute("aria-label")).toBe(t("missions.groups.resumeNamed", { name: "Release" }));
    setValue(name(), "New team");
    click(edit);
    expect(add.textContent).toBe(t("missions.groups.resumeNew"));
    expect(name().value).toBe("Delivery");
    expect(search().value).toBe(b.title);
    expect(container.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(true);
    expect(container.querySelector(".mission-group-buttons .link")?.textContent).toBe(t("missions.groups.remove"));
    cancel();
    click(add);
    expect(name().value).toBe("New team");
    cancel();
    click(edit);
    expect(name().value).toBe("Release");
    expect(search().value).toBe("");
    click(add);
    expect(name().value).toBe("");
    expect(localStorage.getItem(key)).toBe(original);
  } finally { editor.cleanup(); }
});

it("필터로 그룹 작업이 모두 숨겨져도 초안을 다시 열고 검색과 선택을 유지한 채 저장한다", () => {
  const { container, key, a, b, edit, name, search, rerender, cleanup } = openGroupEditor();
  const add = container.querySelector<HTMLButtonElement>(".mission-group-tools button")!;
  const filtered = (visible: boolean) => <MissionMap missions={visible ? [b] : []} filtered
    onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  try {
    setValue(name, "Delivery");
    setValue(search, b.title);
    click(container.querySelector(".mission-group-choices input"));
    click(add);
    act(() => edit.focus());
    rerender(filtered(true));
    expect(document.activeElement).toBe(edit);
    expect(edit.textContent).toBe(t("missions.groups.resume"));
    expect(edit.closest(".mission-group-head")?.textContent).toContain(t("missions.list.noMatch"));
    expect(container.querySelectorAll("[data-group-mission]")).toHaveLength(1);
    expect(container.querySelector<HTMLButtonElement>("[data-group-mission]")?.dataset.groupMission).toBe(b.id);
    rerender(filtered(false));
    expect(container.querySelector("[data-group-mission]")).toBeNull();
    click(edit);
    const resumed = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    expect(document.activeElement).toBe(resumed);
    expect(resumed.value).toBe("Delivery");
    expect(container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")?.value).toBe(b.title);
    expect(container.querySelector("[data-edit-group=release]")).toBe(edit);
    expect(edit.textContent).toBe(t("missions.groups.edit"));
    pressKey(resumed, "Enter");
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { id: "release", name: "Delivery", members: [a.id, b.id] },
    ]);
    expect(document.activeElement).toBe(container.querySelector("[data-add-group=release]"));
  } finally { cleanup(); }
});

it("작업이 필터에서 빠진 그룹은 편집 취소 후 다시 숨기고 새 그룹 버튼으로 초점을 돌린다", () => {
  const { container, key, original, a, edit, name, rerender, cleanup } = openGroupEditor();
  const map = (visible: boolean) => <MissionMap missions={visible ? [a] : []} filtered
    onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  try {
    setValue(name, "Delivery");
    rerender(map(false));
    expect(edit.isConnected).toBe(true);
    rerender(map(true));
    expect(edit.closest(".mission-group-head")?.textContent).not.toContain(t("missions.list.noMatch"));
    expect(container.querySelectorAll("[data-group-mission]")).toHaveLength(1);
    rerender(map(false));
    pressKey(name, "Escape");
    expect(container.querySelector(".mission-group-cluster")).toBeNull();
    expect(document.activeElement).toBe(container.querySelector(".mission-group-tools button"));
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it.each(["data-edit-group", "data-add-group"])("필터로 %s 버튼이 사라질 때만 그룹 도구로 초점을 돌린다", action => {
  const { container, a, b, name, rerender, cleanup } = openGroupEditor();
  const map = (visible: boolean) => <MissionMap missions={visible ? [a, b] : [b]} filtered
    onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  const focusAction = () => act(() => container.querySelector<HTMLButtonElement>(`[${action}=release]`)!.focus());
  try {
    pressKey(name, "Escape");
    focusAction();
    rerender(map(false));
    expect(document.activeElement).toBe(container.querySelector(".mission-group-tools button"));
    rerender(map(true));
    focusAction();
    const task = container.querySelector<HTMLButtonElement>(`[data-group-mission="${b.id}"]`)!;
    act(() => task.focus());
    rerender(map(false));
    expect(document.activeElement).toBe(task);
  } finally { cleanup(); }
});

it("다른 그룹을 만들어도 소속이 바뀌지 않은 작업 선택 초안을 이어서 저장한다", () => {
  const { container, key, a, b, edit, cleanup } = openGroupEditor();
  const save = () => container.querySelector<HTMLButtonElement>(".mission-group-editor .primary")!;
  try {
    click(container.querySelector("[data-select-shown]"));
    click(container.querySelector(".mission-group-tools button"));
    setValue(container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!, "Other");
    click(save());
    click(edit);
    expect(container.querySelectorAll(".mission-group-choices input:checked")).toHaveLength(2);
    expect(container.querySelector(".mission-group-changes [role=status]")?.textContent)
      .toBe(t("missions.groups.changes", { added: 1, removed: 0 }));
    expect(save().disabled).toBe(false);
    click(save());
    const groups = JSON.parse(localStorage.getItem(key)!);
    expect(groups[0].members).toEqual([a.id, b.id]);
    expect(groups[1].name).toBe("Other");
    expect(edit.textContent).toBe(t("missions.groups.edit"));
  } finally { cleanup(); }
});

it("그룹 검색 중 다른 창의 변경을 즉시 반영하고 이후 편집은 갱신된 구성원을 기준으로 저장한다", () => {
  const { container, key, a, b, name, search, save, remove, cleanup } = openGroupEditor();
  const update = (title: string, members: string[]) => {
    const value = JSON.stringify([{ id: "release", name: title, members }]);
    localStorage.setItem(key, value);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    return value;
  };
  try {
    act(() => search.focus());
    setValue(search, b.title);
    const box = container.querySelector<HTMLInputElement>(".mission-group-choices input")!;
    expect(box.checked).toBe(false);
    update("Remote", [b.id]);
    expect(name.value).toBe("Remote");
    expect(box.checked).toBe(true);
    const latest = update("Delivery", [a.id, "outside"]);
    expect(name.value).toBe("Delivery");
    expect(box.checked).toBe(false);
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe(b.title);
    expect(container.querySelector(".mission-group-editor [role=status]")?.textContent)
      .toContain(t("missions.groups.hiddenSelected", { count: 2 }));
    expect(container.querySelector(".mission-group-editor [role=alert], .mission-group-changes")).toBeNull();
    expect(save.disabled).toBe(false);
    expect(remove.disabled).toBe(false);
    expect(localStorage.getItem(key)).toBe(latest);
    click(box);
    expect(container.querySelector(".mission-group-changes [role=status]")?.textContent)
      .toBe(t("missions.groups.changes", { added: 1, removed: 0 }));
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { id: "release", name: "Delivery", members: [a.id, "outside", b.id] },
    ]);
  } finally { cleanup(); }
});

it.each(["이름 수정", "구성원 추가", "삭제 확인"] as const)(
  "그룹 검색 뒤 %s 중에는 다른 창의 변경을 자동으로 적용하지 않는다", action => {
    const { container, key, a, b, name, search, save, remove, cleanup } = openGroupEditor();
    try {
      setValue(search, b.title);
      const box = container.querySelector<HTMLInputElement>(".mission-group-choices input")!;
      if (action === "이름 수정") setValue(name, "My draft");
      else if (action === "구성원 추가") click(box);
      else click(remove);
      const changed = JSON.stringify([{ id: "release", name: "Remote", members: [a.id, "outside"] }]);
      localStorage.setItem(key, changed);
      act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      expect(name.value).toBe(action === "이름 수정" ? "My draft" : "Release");
      expect(box.checked).toBe(action === "구성원 추가");
      expect(search.value).toBe(b.title);
      expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent).toBe(t("missions.groups.stale"));
      expect(save.disabled).toBe(true);
      expect(remove.disabled).toBe(true);
      expect(remove.textContent).toBe(t("missions.groups.remove"));
      pressKey(name, "Enter");
      expect(localStorage.getItem(key)).toBe(changed);
    } finally { cleanup(); }
  },
);

it("다른 창이 별도 그룹을 저장하면 삭제 확인을 해제하고 최신 소속을 기준으로 편집을 이어간다", () => {
  const { container, key, a, b, name, search, save, remove, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    setValue(search, b.title);
    click(remove);
    expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
    const changed = JSON.stringify([
      { id: "release", name: "Release", members: [a.id] },
      { id: "other", name: "Other", members: [b.id, "outside"] },
    ]);
    localStorage.setItem(key, changed);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(remove.textContent).toBe(t("missions.groups.remove"));
    expect(name.value).toBe("Delivery");
    expect(search.value).toBe(b.title);
    expect(save.disabled).toBe(false);
    click(remove);
    expect(localStorage.getItem(key)).toBe(changed);
    click(container.querySelector(".mission-group-choices input"));
    expect(container.querySelector(".mission-group-changes")?.textContent)
      .toContain(t("missions.groups.fromOther", { count: 1 }));
    expect(save.disabled).toBe(false);
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { id: "release", name: "Delivery", members: [a.id, b.id] },
      { id: "other", name: "Other", members: ["outside"] },
    ]);
  } finally { cleanup(); }
});

it.each(["이름", "구성원", "삭제", "선택한 작업의 소속"] as const)(
  "그룹 편집 중 다른 창에서 %s 변경이 발생하면 저장과 삭제를 차단한다", field => {
    const { container, key, a, b, name, save, remove, cleanup } = openGroupEditor();
    try {
      setValue(name, "Delivery");
      click(container.querySelector("[data-select-shown]"));
      const changed = JSON.stringify(field === "삭제" ? [] : [
        { id: "release", name: field === "이름" ? "Remote" : "Release",
          members: field === "구성원" ? [a.id, "outside"] : [a.id] },
        { id: "other", name: "Other", members: field === "선택한 작업의 소속" ? [b.id] : [] },
      ]);
      localStorage.setItem(key, changed);
      act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent)
        .toBe(t(field === "삭제" ? "missions.groups.deleted" : "missions.groups.stale"));
      expect(save.disabled).toBe(true);
      expect(remove.disabled).toBe(true);
      expect(!!container.querySelector("[data-recover-group]")).toBe(field === "삭제");
      pressKey(name, "Enter");
      expect(localStorage.getItem(key)).toBe(changed);
    } finally { cleanup(); }
  },
);

it.each(["latest", "draft"] as const)("그룹 이름 충돌에서 %s 이름을 고르고 최신 구성원에 직접 바꾼 선택만 반영한다", choice => {
  const { container, key, a, b, name, search, save, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    container.querySelectorAll(".mission-group-choices input").forEach(box => click(box));
    setValue(search, b.title);
    const changed = JSON.stringify([{ id: "release", name: "Remote", members: ["outside", a.id] }]);
    localStorage.setItem(key, changed);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(save.disabled).toBe(true);
    const button = container.querySelector<HTMLButtonElement>(`[data-merge-group=${choice}]`)!;
    expect(container.querySelector("[data-merge-group=latest]")?.textContent).toContain("Remote");
    act(() => button.focus());
    click(button);
    const expectedName = choice === "latest" ? "Remote" : "Delivery";
    expect(document.activeElement).toBe(name);
    expect(name.value).toBe(expectedName);
    expect(search.value).toBe(b.title);
    expect(container.querySelector(".mission-group-changes [role=status]")?.textContent)
      .toBe(t("missions.groups.changes", { added: 1, removed: 1 }));
    expect(container.querySelector("[data-merge-group]")).toBeNull();
    expect(localStorage.getItem(key)).toBe(changed);
    expect(save.disabled).toBe(false);
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { id: "release", name: expectedName, members: ["outside", b.id] },
    ]);
  } finally { cleanup(); }
});

it.each(["latest", "draft"] as const)("그룹 변경 반영 중 %s 선택에 적용될 이름이나 숨은 구성원이 바뀌면 초안을 유지한다", choice => {
  const { container, key, a, b, name, search, save, cleanup } = openGroupEditor();
  const update = (title: string, hidden: string) => {
    const value = JSON.stringify([{ id: "release", name: title, members: [a.id, hidden] }]);
    localStorage.setItem(key, value);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    return value;
  };
  try {
    setValue(name, "Delivery");
    setValue(search, b.title);
    click(container.querySelector(".mission-group-choices input"));
    update("Remote", "outside");
    const button = container.querySelector<HTMLButtonElement>(`[data-merge-group=${choice}]`)!;
    act(() => button.focus());
    pressKey(button, " ");
    const latest = choice === "latest";
    const hidden = latest ? "outside" : "replacement";
    const changed = update(latest ? "Updated" : "Remote", hidden);
    dispatch(button, new KeyboardEvent("keyup", { bubbles: true, key: " " }));
    click(button);
    expect(document.activeElement).toBe(button);
    expect(name.value).toBe("Delivery");
    expect(search.value).toBe(b.title);
    expect(save.disabled).toBe(true);
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.groups.reviewUpdated"));
    expect(localStorage.getItem(key)).toBe(changed);
    click(button);
    expect(document.activeElement).toBe(name);
    expect(container.textContent).not.toContain(t("missions.groups.reviewUpdated"));
    expect(name.value).toBe(latest ? "Updated" : "Delivery");
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { id: "release", name: latest ? "Updated" : "Delivery", members: [a.id, hidden, b.id] },
    ]);
  } finally { cleanup(); }
});

it("다른 그룹만 바뀌면 누르고 있던 최신 변경 반영을 계속한다", () => {
  const { container, key, a, name, save, cleanup } = openGroupEditor();
  const remote = { id: "release", name: "Remote", members: [a.id] };
  const other = { id: "other", name: "Other", members: ["outside"] };
  try {
    setValue(name, "Delivery");
    localStorage.setItem(key, JSON.stringify([remote]));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const button = container.querySelector<HTMLButtonElement>("[data-merge-group=draft]")!;
    act(() => button.focus());
    pressKey(button, " ");
    localStorage.setItem(key, JSON.stringify([remote, other]));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    dispatch(button, new KeyboardEvent("keyup", { bubbles: true, key: " " }));
    click(button);
    expect(document.activeElement).toBe(name);
    expect(save.disabled).toBe(false);
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ ...remote, name: "Delivery" }, other]);
  } finally { cleanup(); }
});

it("다른 창이 옮긴 작업은 되가져오지 않고 내 이름과 새로 추가된 숨은 작업을 유지한다", () => {
  const { container, key, a, b, name, search, save, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    click(container.querySelector("[data-select-shown]"));
    setValue(search, "missing");
    const changed = [
      { id: "release", name: "Release", members: ["outside"] },
      { id: "other", name: "Other", members: [a.id, b.id] },
    ];
    localStorage.setItem(key, JSON.stringify(changed));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(container.querySelector(".mission-group-editor")?.textContent)
      .toContain(t("missions.groups.keepAssignments", { count: 1 }));
    expect(container.querySelector("[data-merge-group=draft]")).toBeNull();
    click(container.querySelector("[data-merge-group=latest]"));
    expect(name.value).toBe("Delivery");
    expect(search.value).toBe("missing");
    expect(container.querySelector(".mission-group-changes")).toBeNull();
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ ...changed[0], name: "Delivery" }, changed[1]]);
  } finally { cleanup(); }
});

it("새 그룹 초안은 다른 창에서 소속을 바꾼 작업만 제외하고 직접 선택한 나머지 이동을 다시 보여준다", () => {
  const { container, key, a, b, cleanup } = openGroupEditor();
  try {
    click(container.querySelector(".mission-group-tools button"));
    const name = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    setValue(name, "Delivery");
    click(container.querySelector("[data-select-shown]"));
    const other = { id: "other", name: "Other", members: [b.id] };
    const changed = JSON.stringify([{ id: "release", name: "Release", members: [a.id] }, other]);
    localStorage.setItem(key, changed);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    click(container.querySelector("[data-merge-group=latest]"));
    expect(name.value).toBe("Delivery");
    expect(container.querySelector(".mission-group-changes [role=status]")?.textContent)
      .toContain(t("missions.groups.fromOther", { count: 1 }));
    expect(localStorage.getItem(key)).toBe(changed);
    click(container.querySelector(".mission-group-buttons .primary"));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { id: "release", name: "Release", members: [] }, other,
      { id: expect.any(String), name: "Delivery", members: [a.id] },
    ]);
  } finally { cleanup(); }
});

it("최신 변경을 반영한 뒤 보기를 바꾸고 선택을 되돌려도 새 기준을 유지하고 다음 충돌에서 저장을 막는다", () => {
  const { container, key, a, b, search, cleanup } = openGroupEditor();
  const update = (members: string[]) => {
    const value = JSON.stringify([{ id: "release", name: "Remote", members }]);
    localStorage.setItem(key, value);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    return value;
  };
  try {
    setValue(search, b.title);
    click(container.querySelector(".mission-group-choices input"));
    update([a.id, "outside"]);
    expect(container.querySelector("[data-merge-group=draft]")).toBeNull();
    click(container.querySelector("[data-merge-group=latest]"));
    switchGroupView(container, "status");
    switchGroupView(container, "groups");
    const input = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    const save = container.querySelector<HTMLButtonElement>(".mission-group-buttons .primary")!;
    expect(input.value).toBe("Remote");
    click(container.querySelector(".mission-group-changes button"));
    expect(container.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(false);
    expect(container.querySelector(".mission-group-editor [role=status]")?.textContent)
      .toContain(t("missions.groups.hiddenSelected", { count: 2 }));
    expect(save.disabled).toBe(false);
    const changed = update([a.id, "outside", "another"]);
    expect(save.disabled).toBe(true);
    pressKey(input, "Enter");
    expect(localStorage.getItem(key)).toBe(changed);
  } finally { cleanup(); }
});

it("삭제된 그룹의 초안을 별도로 열고 다른 그룹에 배정된 작업을 제외한 뒤 새 그룹으로 저장한다", () => {
  const { container, key, a, b, name, search, edit, cleanup } = openGroupEditor();
  const add = () => container.querySelector<HTMLButtonElement>(".mission-group-tools .primary")!;
  const title = () => container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
  try {
    setValue(name, "Delivery");
    setValue(search, b.title);
    click(container.querySelector(".mission-group-choices input"));
    click(add());
    setValue(title(), "New team");
    act(() => edit.focus());
    const other = { id: "other", name: "Other", members: [a.id] };
    const changed = JSON.stringify([other]);
    localStorage.setItem(key, changed);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const review = container.querySelector<HTMLButtonElement>("[data-deleted-draft=release]")!;
    expect(document.activeElement).toBe(review);
    expect(review.textContent).toBe(t("missions.groups.reviewDeleted", { name: "Release" }));
    click(review);
    expect(title().value).toBe("Delivery");
    expect(container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")?.value).toBe(b.title);
    expect(container.querySelectorAll(".mission-group-choices input:checked")).toHaveLength(1);
    expect(add().textContent).toBe(t("missions.groups.resumeNew"));
    const recover = container.querySelector<HTMLButtonElement>("[data-recover-group]")!;
    expect(recover.disabled).toBe(true);
    expect(recover.textContent).toBe(t("missions.groups.saveAsNew", { count: 1 }));
    const unselect = container.querySelector<HTMLButtonElement>("[data-unselect-assigned]")!;
    expect(unselect.textContent).toBe(t("missions.groups.unselectAssigned", { count: 1 }));
    expect(recover.getAttribute("aria-describedby")?.split(" ")).toContain(unselect.id);
    const atFocus = vi.fn();
    title().addEventListener("focus", () => atFocus(title().getAttribute("aria-describedby"), recover.disabled), { once: true });
    click(unselect);
    expect(document.activeElement).toBe(title());
    expect(atFocus).toHaveBeenCalledWith(container.querySelector(".mission-group-editor [role=alert]")!.id, false);
    expect(recover.disabled).toBe(false);
    expect(recover.textContent).toBe(t("missions.groups.saveAsNew", { count: 1 }));
    setValue(title(), "Other");
    expect(recover.disabled).toBe(true);
    setValue(title(), "Delivery");
    pressKey(title(), "Enter");
    expect(localStorage.getItem(key)).toBe(changed);
    click(recover);
    const saved = JSON.parse(localStorage.getItem(key)!);
    expect(saved).toEqual([other, { id: expect.any(String), name: "Delivery", members: [b.id] }]);
    expect(saved[1].id).not.toBe("release");
    expect(document.activeElement).toBe(container.querySelector(`[data-add-group="${saved[1].id}"]`));
    click(add());
    expect(title().value).toBe("New team");
    expect(container.querySelector("[data-deleted-draft]")).toBeNull();
  } finally { cleanup(); }
});

it("그룹 복구 중 다른 그룹에 속한 작업이 같은 수의 다른 작업으로 바뀌면 선택 해제를 보류한다", () => {
  const { container, key, a, b, name, search, cleanup } = openGroupEditor();
  const assign = (id: string) => {
    const other = { id: "other", name: "Other", members: [id] };
    localStorage.setItem(key, JSON.stringify([other]));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    return other;
  };
  try {
    setValue(name, "Delivery");
    click(container.querySelector("[data-select-shown]"));
    setValue(search, "missing");
    assign(a.id);
    const unselect = container.querySelector<HTMLButtonElement>("[data-unselect-assigned]")!;
    const recover = container.querySelector<HTMLButtonElement>("[data-recover-group]")!;
    act(() => unselect.focus());
    dispatch(unselect, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    const other = assign(b.id);
    dispatch(unselect, new PointerEvent("pointerup", { bubbles: true, button: 0 }));
    dispatch(unselect, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(document.activeElement).toBe(unselect);
    expect(recover.disabled).toBe(true);
    expect(document.getElementById(unselect.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.groups.reviewUpdated"));
    expect(container.textContent).toContain(t("missions.groups.hiddenSelected", { count: 2 }));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([other]);
    click(unselect);
    expect(document.activeElement).toBe(name);
    expect(recover.disabled).toBe(false);
    expect(search.value).toBe("missing");
    click(recover);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([other, { id: expect.any(String), name: "Delivery", members: [a.id] }]);
  } finally { cleanup(); }
});

it("새 그룹으로 복구하는 버튼을 누른 사이 선택이 바뀌면 재확인 전까지 저장하지 않는다", () => {
  const { container, key, a, b, name, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    localStorage.setItem(key, "[]");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const recover = container.querySelector<HTMLButtonElement>("[data-recover-group]")!;
    dispatch(recover, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    click(container.querySelector("[data-select-shown]"));
    dispatch(recover, new PointerEvent("pointerup", { bubbles: true, button: 0 }));
    dispatch(recover, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(localStorage.getItem(key)).toBe("[]");
    expect(recover.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent))
      .toEqual([t("missions.groups.deleted"), t("missions.groups.reviewUpdated")]);
    click(recover);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: expect.any(String), name: "Delivery", members: [a.id, b.id] }]);
  } finally { cleanup(); }
});

it("삭제된 그룹을 복구하기 직전 다른 그룹이 추가되면 저장 중단을 알리고 재시도 시 두 그룹을 보존한다", () => {
  const { container, key, a, b, name, search, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    setValue(search, a.title);
    localStorage.setItem(key, "[]");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const recover = container.querySelector<HTMLButtonElement>("[data-recover-group]")!;
    act(() => recover.focus());
    const other = { id: "other", name: "Other", members: [b.id] };
    localStorage.setItem(key, JSON.stringify([other]));
    click(recover);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([other]);
    expect(name.value).toBe("Delivery");
    expect(search.value).toBe(a.title);
    expect(recover.disabled).toBe(false);
    expect(document.activeElement).toBe(recover);
    const alerts = [...container.querySelectorAll(".mission-group-editor [role=alert]")];
    expect(alerts.map(alert => alert.textContent)).toEqual([t("missions.groups.deleted"), t("missions.groups.saveChanged")]);
    expect(recover.getAttribute("aria-describedby")?.split(" ")).toEqual(alerts.map(alert => alert.id));
    click(recover);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      other, { id: expect.any(String), name: "Delivery", members: [a.id] },
    ]);
    expect(container.querySelector(".mission-group-editor")).toBeNull();
  } finally { cleanup(); }
});

it("새 그룹 저장 직전 다른 창에서 작업을 가져가면 기존 소속을 유지하고 재검토를 요구한다", () => {
  const { container, key, a, name, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    localStorage.setItem(key, "[]");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const recover = container.querySelector<HTMLButtonElement>("[data-recover-group]")!;
    expect(recover.disabled).toBe(false);
    act(() => recover.focus());
    const changed = JSON.stringify([{ id: "other", name: "Other", members: [a.id] }]);
    localStorage.setItem(key, changed);
    // 저장소 알림이 도착하기 전에 저장을 시도해도 다른 창의 결과를 덮어쓰지 않는다.
    click(recover);
    expect(localStorage.getItem(key)).toBe(changed);
    expect(name.value).toBe("Delivery");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(recover.disabled).toBe(true);
    expect(document.activeElement).toBe(name);
    expect(recover.textContent).toBe(t("missions.groups.saveAsNew", { count: 0 }));
    expect(name.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent)).toEqual([
      t("missions.groups.deleted"), t("missions.groups.saveChanged"), t("missions.groups.unselectAssigned", { count: 1 }),
    ]);
    expect(container.querySelector(".mission-group-editor")?.textContent).not.toContain(t("missions.groups.failed"));
    expect(container.querySelector("[data-unselect-assigned]")?.textContent).toBe(t("missions.groups.unselectAssigned", { count: 1 }));
  } finally { cleanup(); }
});

it("다른 보기에서 삭제된 그룹이 복원되면 검토 버튼의 초점과 초안을 원래 그룹으로 돌린다", () => {
  const { container, key, name, original, cleanup } = openGroupEditor();
  const update = (value: string) => {
    localStorage.setItem(key, value);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
  };
  try {
    setValue(name, "Delivery");
    click(container.querySelector(".mission-group-tools button"));
    switchGroupView(container, "status");
    update("[]");
    switchGroupView(container, "groups");
    const review = container.querySelector<HTMLButtonElement>("[data-deleted-draft=release]")!;
    act(() => review.focus());
    update(original);
    expect(review.isConnected).toBe(false);
    const resume = container.querySelector<HTMLButtonElement>("[data-edit-group=release]")!;
    expect(document.activeElement).toBe(resume);
    expect(resume.textContent).toBe(t("missions.groups.resume"));
    click(resume);
    expect(container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")?.value).toBe("Delivery");
    expect(container.querySelector("[data-recover-group]")).toBeNull();
    expect(container.querySelector<HTMLButtonElement>(".mission-group-buttons .primary")?.disabled).toBe(false);
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it.each(["저장", "삭제 확인", "그룹 검색"] as const)("다른 창의 변경으로 %s 중 저장과 삭제가 막히면 비활성 버튼에서만 초점을 옮긴다", action => {
  const { key, a, name, search, save, remove, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    if (action === "삭제 확인") click(remove);
    else act(() => (action === "저장" ? save : search).focus());
    const changed = JSON.stringify([{ id: "release", name: "Remote", members: [a.id] }]);
    localStorage.setItem(key, changed);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(save.disabled).toBe(true);
    expect(remove.disabled).toBe(true);
    expect(document.activeElement).toBe(action === "그룹 검색" ? search : name);
    expect(name.value).toBe("Delivery");
    expect(document.getElementById(name.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.groups.stale"));
    expect(localStorage.getItem(key)).toBe(changed);
  } finally { cleanup(); }
});

it("다른 창이 같은 이름을 먼저 저장하면 그룹 이름으로 돌아가 중복 안내를 읽고 수정할 수 있다", () => {
  const { key, a, name, save, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    act(() => save.focus());
    const other = { id: "other", name: "Delivery", members: [] };
    localStorage.setItem(key, JSON.stringify([{ id: "release", name: "Release", members: [a.id] }, other]));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(save.disabled).toBe(true);
    expect(document.activeElement).toBe(name);
    expect(document.getElementById(name.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.groups.duplicate"));
    setValue(name, "Delivery 2");
    expect(name.hasAttribute("aria-describedby")).toBe(false);
    expect(save.disabled).toBe(false);
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "release", name: "Delivery 2", members: [a.id] }, other]);
  } finally { cleanup(); }
});

it("초안을 다시 연 뒤 다른 창이 변경을 취소하면 초안의 원래 구성원으로 선택을 되돌린다", () => {
  const { container, key, original, a, edit, name, cleanup } = openGroupEditor();
  const update = (value: string) => {
    localStorage.setItem(key, value);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
  };
  try {
    setValue(name, "Delivery");
    click(container.querySelector("[data-select-shown]"));
    click(container.querySelector(".mission-group-tools button"));
    update(JSON.stringify([{ id: "release", name: "Release", members: [a.id, "outside"] }]));
    click(edit);
    const save = container.querySelector<HTMLButtonElement>(".mission-group-buttons .primary")!;
    expect(save.disabled).toBe(true);
    update(original);
    expect(save.disabled).toBe(false);
    expect(container.querySelector(".mission-group-changes [role=status]")?.textContent)
      .toBe(t("missions.groups.changes", { added: 1, removed: 0 }));
    click(container.querySelector(".mission-group-changes button"));
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "release", name: "Delivery", members: [a.id] }]);
  } finally { cleanup(); }
});

it.each(["이름", "소속"] as const)("그룹 초안을 다시 열 때 다른 창의 %s 변경과 충돌하면 덮어쓰지 않는다", field => {
  const { container, key, a, b, edit, name, cleanup } = openGroupEditor();
  try {
    setValue(name, "My draft");
    click(container.querySelector("[data-select-shown]"));
    click(container.querySelector(".mission-group-tools button"));
    const changed = JSON.stringify([
      { id: "release", name: field === "이름" ? "Renamed" : "Release", members: [a.id] },
      { id: "other", name: "Other", members: field === "소속" ? [b.id] : [] },
    ]);
    localStorage.setItem(key, changed);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    click(edit);
    const input = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    expect(input.value).toBe("My draft");
    expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent).toBe(t("missions.groups.stale"));
    expect(container.querySelector(".mission-group-changes")).toBeNull();
    expect(container.querySelector<HTMLButtonElement>(".mission-group-buttons .primary")?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".mission-group-buttons .link")?.disabled).toBe(true);
    pressKey(input, "Enter");
    expect(localStorage.getItem(key)).toBe(changed);
  } finally { cleanup(); }
});

it.each(["Escape", "취소"] as const)("그룹 삭제 확인에서 %s로 돌아오면 편집한 이름과 검색·선택을 유지한다", action => {
  const editor = openGroupEditor();
  const { key, original, a, b, name, search, remove, cancel, container } = editor;
  try {
    setValue(name, "Delivery");
    setValue(search, b.title);
    const box = container.querySelector<HTMLInputElement>(".mission-group-choices input")!;
    click(box);
    click(remove);
    expect(document.activeElement).toBe(remove);
    const hint = document.getElementById(remove.getAttribute("aria-describedby")!);
    expect(hint?.textContent).toContain("Release");
    expect(hint?.textContent).toContain(t("missions.groups.keep"));
    if (action === "Escape") pressKey(remove, "Escape");
    else {
      act(() => cancel.focus());
      const atFocus = vi.fn();
      remove.addEventListener("focus", () => atFocus(remove.textContent,
        remove.getAttribute("aria-describedby"), remove.getAttribute("aria-keyshortcuts")), { once: true });
      click(cancel);
      expect(atFocus).toHaveBeenCalledWith(t("missions.groups.remove"), null, null);
    }
    expect(document.activeElement).toBe(remove);
    expect(remove.textContent).toBe(t("missions.groups.remove"));
    expect(remove.hasAttribute("aria-describedby")).toBe(false);
    expect(name.value).toBe("Delivery");
    expect(search.value).toBe(b.title);
    expect(box.checked).toBe(true);
    expect(localStorage.getItem(key)).toBe(original);
    click(editor.save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { id: "release", name: "Delivery", members: [a.id, b.id] },
    ]);
  } finally { editor.cleanup(); }
});

it.each(["창 전환", "탭 숨김", "편집기 밖 클릭"] as const)("%s 후에는 그룹 편집을 유지하고 삭제를 다시 확인한다", mode => {
  const { key, original, b, name, search, remove, cancel, container, cleanup } = openGroupEditor();
  const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
  const setHidden = (value: boolean) => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  };
  try {
    setValue(name, "Delivery");
    setValue(search, b.title);
    const box = container.querySelector<HTMLInputElement>(".mission-group-choices input")!;
    click(box);
    click(remove);
    dispatch(cancel, new PointerEvent("pointerdown", { bubbles: true }));
    act(() => cancel.focus());
    expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
    if (mode === "창 전환") {
      act(() => { window.dispatchEvent(new Event("blur")); });
    } else if (mode === "탭 숨김") {
      setHidden(false);
      expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
      setHidden(true);
    } else {
      dispatch(container.querySelector(".mission-group-tools span")!, new PointerEvent("pointerdown", { bubbles: true }));
    }
    expect(remove.textContent).toBe(t("missions.groups.remove"));
    expect(remove.hasAttribute("aria-describedby")).toBe(false);
    expect(remove.hasAttribute("aria-keyshortcuts")).toBe(false);
    if (mode === "탭 숨김") setHidden(false);
    if (mode === "창 전환") act(() => { window.dispatchEvent(new Event("focus")); });
    expect(document.activeElement).toBe(cancel);
    expect(name.value).toBe("Delivery");
    expect(search.value).toBe(b.title);
    expect(box.checked).toBe(true);
    click(remove);
    expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
    expect(localStorage.getItem(key)).toBe(original);
    click(remove);
    expect(localStorage.getItem(key)).toBe("[]");
  } finally {
    if (hidden) Object.defineProperty(document, "hidden", hidden);
    else Reflect.deleteProperty(document, "hidden");
    cleanup();
  }
});

it("그룹 삭제를 더블클릭하거나 Enter를 길게 눌러도 삭제가 확정되지 않는다", () => {
  const editor = openGroupEditor();
  const { key, original, remove } = editor;
  try {
    dispatch(remove, new MouseEvent("click", { bubbles: true, detail: 1 }));
    dispatch(remove, new MouseEvent("click", { bubbles: true, detail: 2 }));
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    dispatch(remove, repeat);
    expect(repeat.defaultPrevented).toBe(true);
    expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
    expect(localStorage.getItem(key)).toBe(original);
    click(remove);
    expect(localStorage.getItem(key)).toBe("[]");
    expect(document.activeElement).toBe(editor.container.querySelector(".mission-group-tools button"));
  } finally { editor.cleanup(); }
});

it("그룹 편집 저장 직전에 다른 그룹이 생기면 저장되지 않았음을 알리고 재시도 시 두 그룹을 보존한다", () => {
  const { container, key, a, b, name, save, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    const other = { id: "other", name: "Other", members: [b.id] };
    const updated = JSON.stringify([{ id: "release", name: "Release", members: [a.id] }, other]);
    localStorage.setItem(key, updated);
    click(save);
    expect(localStorage.getItem(key)).toBe(updated);
    expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent).toBe(t("missions.groups.saveChanged"));
    expect(name.value).toBe("Delivery");
    expect(save.disabled).toBe(false);
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "release", name: "Delivery", members: [a.id] }, other]);
  } finally { cleanup(); }
});

it("그룹 삭제 확인 직전에 목록이 바뀌면 삭제를 중단하고 최신 목록에서 다시 확인한다", () => {
  const { container, key, a, b, remove, cleanup } = openGroupEditor();
  try {
    click(remove);
    const other = { id: "other", name: "Other", members: [b.id] };
    const updated = JSON.stringify([{ id: "release", name: "Release", members: [a.id] }, other]);
    localStorage.setItem(key, updated);
    click(remove);
    expect(localStorage.getItem(key)).toBe(updated);
    expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent).toBe(t("missions.groups.removeChanged"));
    expect(remove.textContent).toBe(t("missions.groups.remove"));
    click(remove);
    expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
    expect(localStorage.getItem(key)).toBe(updated);
    click(remove);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([other]);
  } finally { cleanup(); }
});

it.each(["그룹 전환", "보기 전환"])("%s 후 미저장 안내와 구성원 변경 내역을 함께 복원하고 다시 저장한다", mode => {
  const { key, original, a, b, name, search, save, container, cleanup } = openGroupEditor();
  const write = vi.spyOn(localStorage, "setItem");
  try {
    setValue(name, "Delivery");
    setValue(search, b.title);
    click(container.querySelector(".mission-group-choices input"));
    write.mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
    click(save);
    if (mode === "그룹 전환") {
      click(container.querySelector(".mission-group-tools button"));
      expect(container.querySelector(".mission-group-editor [role=alert]")).toBeNull();
      click(container.querySelector("[data-edit-group=release]"));
    } else {
      switchGroupView(container, "status");
      const groups = switchGroupView(container, "groups");
      expect(document.activeElement).toBe(groups);
    }
    const retry = container.querySelector<HTMLButtonElement>(".mission-group-buttons .primary")!;
    expect(container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")?.value).toBe("Delivery");
    expect(container.querySelector<HTMLInputElement>(".mission-group-search input")?.value).toBe(b.title);
    expect(retry.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent))
      .toEqual([t("missions.groups.failed"), t("missions.groups.changes", { added: 1, removed: 0 })]);
    expect(localStorage.getItem(key)).toBe(original);
    click(retry);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "release", name: "Delivery", members: [a.id, b.id] }]);
    click(container.querySelector("[data-edit-group=release]"));
    expect(container.querySelector(".mission-group-editor [role=alert]")).toBeNull();
  } finally { write.mockRestore(); cleanup(); }
});

it("저장 실패 후 다른 보기에서 원본이 바뀌면 이전 오류 대신 최신 충돌을 안내한다", () => {
  const { key, a, name, save, container, cleanup } = openGroupEditor();
  const write = vi.spyOn(localStorage, "setItem");
  try {
    setValue(name, "Delivery");
    write.mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
    click(save);
    expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent).toBe(t("missions.groups.failed"));
    switchGroupView(container, "repository");
    const remote = JSON.stringify([{ id: "release", name: "Remote", members: [a.id] }]);
    localStorage.setItem(key, remote);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    switchGroupView(container, "groups");
    expect([...container.querySelectorAll(".mission-group-editor [role=alert]")].map(el => el.textContent))
      .toEqual([t("missions.groups.stale")]);
    expect(container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")?.value).toBe("Delivery");
    expect(container.querySelector<HTMLButtonElement>(".mission-group-buttons .primary")?.disabled).toBe(true);
    expect(localStorage.getItem(key)).toBe(remote);
  } finally { write.mockRestore(); cleanup(); }
});

it("삭제가 중단된 그룹에 돌아오면 안내만 복원하고 다시 삭제하기 전에 확인을 받는다", () => {
  const { key, a, b, remove, container, cleanup } = openGroupEditor();
  try {
    click(remove);
    const latest = JSON.stringify([{ id: "release", name: "Release", members: [a.id] },
      { id: "other", name: "Other", members: [b.id] }]);
    localStorage.setItem(key, latest);
    click(remove);
    switchGroupView(container, "status");
    switchGroupView(container, "groups");
    const retry = container.querySelector<HTMLButtonElement>(".mission-group-buttons .link")!;
    expect(retry.textContent).toBe(t("missions.groups.remove"));
    expect(document.getElementById(retry.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.groups.removeChanged"));
    click(retry);
    expect(retry.textContent).toBe(t("missions.groups.confirmRemove"));
    expect(container.querySelector(".mission-group-editor [role=alert]")).toBeNull();
    expect(localStorage.getItem(key)).toBe(latest);
  } finally { cleanup(); }
});

it("그룹 삭제 저장이 실패하면 원본과 편집 내용을 보존하고 다음 클릭에서 다시 확인한다", () => {
  const editor = openGroupEditor();
  const { key, original, remove, name, container } = editor;
  const write = vi.spyOn(localStorage, "setItem");
  try {
    setValue(name, "Delivery");
    click(remove);
    write.mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
    click(remove);
    expect(container.querySelector(".mission-group-editor [role=alert]")?.textContent).toBe(t("missions.groups.failed"));
    expect(remove.textContent).toBe(t("missions.groups.remove"));
    expect(name.value).toBe("Delivery");
    click(remove);
    expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
    expect(write.mock.calls.filter(([storageKey]) => storageKey === key)).toHaveLength(1);
    expect(localStorage.getItem(key)).toBe(original);
  } finally { write.mockRestore(); editor.cleanup(); }
});

it("그룹 이름이나 구성원을 수정하면 삭제 확인을 해제하고 편집 취소 시 원래 버튼으로 돌아간다", () => {
  const editor = openGroupEditor();
  const { key, original, remove, name, container } = editor;
  try {
    click(remove);
    setValue(name, "Delivery");
    expect(remove.textContent).toBe(t("missions.groups.remove"));
    click(remove);
    click(container.querySelector("[data-select-shown]"));
    expect(remove.textContent).toBe(t("missions.groups.remove"));
    pressKey(name, "Escape");
    expect(container.querySelector(".mission-group-editor")).toBeNull();
    expect(document.activeElement).toBe(editor.edit);
    expect(localStorage.getItem(key)).toBe(original);
  } finally { editor.cleanup(); }
});

it("검색 밖의 추가·제외와 다른 그룹에서의 이동을 미리 보고 이름과 검색어를 유지하며 선택만 되돌린다", () => {
  const key = "iyagi.missionGroups.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  const build = fakeMission({ title: "Build" });
  const deploy = fakeMission({ title: "Deploy" });
  const audit = fakeMission({ title: "Audit" });
  const groups = [
    { id: "release", name: "Release", members: ["outside", build.id] },
    { id: "ops", name: "Ops", members: [deploy.id] },
  ];
  localStorage.setItem(key, JSON.stringify(groups));
  const ui = renderUi(<MissionMap missions={[build, deploy, audit]} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
  try {
    const { container } = ui;
    click(container.querySelector("[data-edit-group=release]"));
    const name = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    const search = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")!;
    const save = container.querySelector<HTMLButtonElement>(".mission-group-buttons .primary")!;
    setValue(name, "Delivery");
    expect(save.hasAttribute("aria-describedby")).toBe(false);
    container.querySelectorAll(".mission-group-choices input").forEach(box => click(box));
    setValue(search, "missing");
    const summary = document.getElementById(save.getAttribute("aria-describedby")!)!;
    expect(summary.textContent).toContain(t("missions.groups.changes", { added: 2, removed: 1 }));
    expect(summary.textContent).toContain(t("missions.groups.fromOther", { count: 1 }));
    const reset = container.querySelector<HTMLButtonElement>(".mission-group-changes button")!;
    expect(reset.getAttribute("aria-describedby")).toBe(summary.id);
    click(container.querySelector(".mission-group-buttons .link"));
    click(reset);
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("missing");
    expect(name.value).toBe("Delivery");
    expect(container.querySelector(".mission-group-buttons .link")?.textContent).toBe(t("missions.groups.remove"));
    expect(container.querySelector(".mission-group-changes")).toBeNull();
    expect(save.hasAttribute("aria-describedby")).toBe(false);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(groups);
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ ...groups[0], name: "Delivery" }, groups[1]]);
  } finally {
    ui.unmount();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it("새 그룹에서 선택한 작업이 갱신으로 모두 사라진 뒤 선택을 되돌리면 이름으로 돌아간다", () => {
  const task = fakeMission();
  const map = (visible: boolean) => <MissionMap missions={visible ? [task] : []}
    onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(map(true));
  try {
    const { container } = ui;
    click(container.querySelector(".mission-group-tools button"));
    const name = container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    setValue(name, "Delivery");
    click(container.querySelector("[data-select-shown]"));
    ui.rerender(map(false));
    expect(container.querySelector(".mission-group-changes")?.textContent)
      .toContain(t("missions.groups.changes", { added: 1, removed: 0 }));
    click(container.querySelector(".mission-group-changes button"));
    expect(document.activeElement).toBe(name);
    expect(name.value).toBe("Delivery");
    ui.rerender(map(true));
    expect(container.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(false);
  } finally { ui.unmount(); }
});

it("그룹 편집에서 같은 제목의 작업을 경로와 ID로 구분하고 검색 밖의 선택을 보존한다", () => {
  const key = "iyagi.missionGroups.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  const first = fakeMission({ title: "배포", repository_path: "/고객/api".normalize("NFD") });
  const other = fakeMission({ title: "배포", repository_path: "/admin/api" });
  localStorage.setItem(key, JSON.stringify([
    { id: "one", name: "Release", members: ["outside", first.id] },
    { id: "two", name: "Backend", members: [other.id] },
  ]));
  const ui = renderUi(<MissionMap missions={[first, other]} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
  try {
    click(ui.container.querySelector(".mission-group-head button"));
    const search = ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")!;
    const labels = () => [...ui.container.querySelectorAll(".mission-group-choices label")];
    const status = () => ui.container.querySelector(".mission-group-editor [role=status]")?.textContent;
    expect(labels()[0].textContent).toContain(first.repository_path);
    expect(labels()[1].textContent).toContain(other.id);
    setValue(search, "고객");
    expect(labels()).toHaveLength(1);
    click(ui.container.querySelector("[data-select-shown]"));
    setValue(search, "BACKEND");
    expect(labels()).toHaveLength(1);
    click(ui.container.querySelector("[data-select-shown]"));
    setValue(search, "missing");
    expect(status()).toContain(t("missions.list.noMatch"));
    expect(status()).toContain(t("missions.groups.hiddenSelected", { count: 2 }));
    expect(ui.container.querySelector("[data-select-shown]")).toBeNull();
    setValue(search, other.id);
    expect(labels()).toHaveLength(1);
    expect(labels()[0].querySelector("input")?.checked).toBe(true);
    pressKey(search, "Escape", { isComposing: true });
    expect(search.value).toBe(other.id);
    pressKey(search, "Escape");
    expect(search.value).toBe("");
    expect(labels()).toHaveLength(2);
    click(ui.container.querySelector(".mission-group-editor .primary"));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { id: "one", name: "Release", members: ["outside", other.id] },
      { id: "two", name: "Backend", members: [] },
    ]);
  } finally {
    ui.unmount();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it("그룹 검색 밖에서 선택한 작업을 검토하고 하나만 해제한 뒤 이름과 남은 선택을 저장한다", () => {
  const { container, name, search, a, b, key, original, save, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    setValue(search, "Deploy");
    click(container.querySelector(".mission-group-choices input"));
    setValue(search, "missing");
    const toggle = container.querySelector<HTMLButtonElement>(".mission-group-hidden > button")!;
    const list = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(toggle.getAttribute("aria-describedby")).toBe(search.getAttribute("aria-describedby"));
    expect(list.hidden).toBe(true);
    expect(list.childElementCount).toBe(0);
    click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(list.hidden).toBe(false);
    const [first, second] = list.querySelectorAll<HTMLButtonElement>("[data-unselect-hidden]");
    expect(first.getAttribute("aria-label")).toContain([a.title, a.repository_path, a.id].join(" · "));
    expect(second.dataset.unselectHidden).toBe(b.id);
    act(() => first.focus());
    pressKey(first, "Escape", { isComposing: true });
    expect(list.hidden).toBe(false);
    pressKey(first, "Escape");
    expect(list.hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);
    click(toggle);
    click(list.querySelector("[data-unselect-hidden]"));
    expect(document.activeElement).toBe(toggle);
    dispatch(list.querySelector("button")!, new MouseEvent("click", { bubbles: true, detail: 2 }));
    expect(list.querySelectorAll("[data-unselect-hidden]")).toHaveLength(1);
    expect(list.querySelector<HTMLButtonElement>("button")?.dataset.unselectHidden).toBe(b.id);
    expect(search.value).toBe("missing");
    expect(name.value).toBe("Delivery");
    expect(document.getElementById(save.getAttribute("aria-describedby")!)?.textContent)
      .toContain(t("missions.groups.changes", { added: 1, removed: 1 }));
    expect(localStorage.getItem(key)).toBe(original);
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "release", name: "Delivery", members: [b.id] }]);
  } finally { cleanup(); }
});

it("그룹 검토에서 Esc로 목록을 접은 뒤 다시 누르면 초안을 닫지 않고 검색만 지운다", () => {
  const { container, name, search, key, original, a, b, save, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    click(container.querySelector("[data-select-shown]"));
    setValue(search, "missing");
    const toggle = container.querySelector<HTMLButtonElement>(".mission-group-hidden > button")!;
    click(toggle);
    const item = container.querySelector<HTMLButtonElement>("[data-unselect-hidden]")!;
    act(() => item.focus());
    const atFocus = vi.fn();
    toggle.addEventListener("focus", () => atFocus(toggle.getAttribute("aria-expanded")), { once: true });
    pressKey(item, "Escape");
    expect(document.activeElement).toBe(toggle);
    expect(atFocus).toHaveBeenCalledWith("false");
    dispatch(toggle, new KeyboardEvent("keydown", { bubbles: true, key: "Escape", repeat: true }));
    pressKey(toggle, "Escape", { isComposing: true });
    pressKey(toggle, "Escape", { keyCode: 229 });
    expect(search.value).toBe("missing");
    expect(document.activeElement).toBe(toggle);
    pressKey(toggle, "Escape");
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("");
    expect(name.value).toBe("Delivery");
    expect(container.querySelectorAll(".mission-group-choices input:checked")).toHaveLength(2);
    expect(localStorage.getItem(key)).toBe(original);
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "release", name: "Delivery", members: [a.id, b.id] }]);
  } finally { cleanup(); }
});

it("검색 밖의 선택을 해제하면 초점 복귀 시 최신 선택 수를 읽고 마지막에는 검색창으로 바로 이동한다", () => {
  const { container, search, key, original, cleanup } = openGroupEditor();
  try {
    click(container.querySelector("[data-select-shown]"));
    setValue(search, "missing");
    const status = document.getElementById(search.getAttribute("aria-describedby")!)!;
    const toggle = container.querySelector<HTMLButtonElement>(".mission-group-hidden > button")!;
    click(toggle);
    const [first, last] = container.querySelectorAll<HTMLButtonElement>("[data-unselect-hidden]");
    const atFocus = vi.fn();
    toggle.addEventListener("focus", () => atFocus("toggle", status.textContent));
    search.addEventListener("focus", () => atFocus("search", status.textContent));
    act(() => first.focus());
    click(first);
    expect(document.activeElement).toBe(toggle);
    expect(atFocus).toHaveBeenCalledWith("toggle", expect.stringContaining(t("missions.groups.hiddenSelected", { count: 1 })));
    act(() => last.focus());
    click(last);
    expect(document.activeElement).toBe(search);
    expect(atFocus).toHaveBeenCalledTimes(2);
    expect(atFocus).toHaveBeenLastCalledWith("search", expect.stringContaining(t("missions.fleet.chosen", { count: 0 })));
    expect(search.value).toBe("missing");
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it("갱신으로 사라진 선택은 ID로 확인하고 마지막 항목을 해제하면 검색창에서 이어간다", () => {
  const { container, a, b, key, original, name, search, rerender, cleanup } = openGroupEditor();
  const map = (missions: typeof a[]) => <MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  try {
    setValue(name, "Delivery");
    rerender(map([b]));
    click(container.querySelector(".mission-group-hidden > button"));
    const item = container.querySelector<HTMLButtonElement>("[data-unselect-hidden]")!;
    expect(item.dataset.unselectHidden).toBe(a.id);
    expect(item.getAttribute("aria-label")).toContain(t("missions.groups.notListed"));
    act(() => item.focus());
    click(item);
    expect(container.querySelector(".mission-group-hidden")).toBeNull();
    expect(document.activeElement).toBe(search);
    rerender(map([a, b]));
    expect(container.querySelector(".mission-group-choices input:checked")).toBeNull();
    expect(name.value).toBe("Delivery");
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it.each(["검토 목록", "검색창"])("실시간 갱신으로 검토 중인 작업이 검색 결과에 돌아오면 초점을 유지한다 (%s)", focus => {
  const { container, a, b, key, original, search, rerender, cleanup } = openGroupEditor();
  const map = (both: boolean) => <MissionMap missions={[
    { ...a, title: "Review A", revision: "6" }, both ? { ...b, title: "Review B", revision: "6" } : b,
  ]} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  try {
    click(container.querySelector("[data-select-shown]"));
    setValue(search, "Review");
    const toggle = container.querySelector<HTMLButtonElement>(".mission-group-hidden > button")!;
    click(toggle);
    const [first, second] = container.querySelectorAll<HTMLButtonElement>("[data-unselect-hidden]");
    act(() => first.focus());
    if (focus === "검색창") act(() => search.focus());
    rerender(map(false));
    expect(first.isConnected).toBe(false);
    expect(document.activeElement).toBe(focus === "검색창" ? search : toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(second.dataset.unselectHidden).toBe(b.id);
    if (focus === "검토 목록") {
      pressKey(toggle, "ArrowDown");
      expect(document.activeElement).toBe(second);
    }
    rerender(map(true));
    expect(container.querySelector(".mission-group-hidden")).toBeNull();
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("Review");
    expect(container.querySelectorAll(".mission-group-choices input:checked")).toHaveLength(2);
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it("목록 밖 선택은 펼친 범위만 표시하고 더 보기로 이동해도 기존 검색과 선택을 유지한다", () => {
  const missions = Array.from({ length: 51 }, (_, i) => fakeMission({ title: "Build " + i }));
  const ui = renderUi(<MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
  try {
    click(ui.container.querySelector(".mission-group-tools button"));
    click(ui.container.querySelector(".mission-group-choices > button"));
    click(ui.container.querySelector("[data-select-shown]"));
    const search = ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")!;
    setValue(search, "Build 50");
    const toggle = ui.container.querySelector<HTMLButtonElement>(".mission-group-hidden > button")!;
    click(toggle);
    const rows = () => ui.container.querySelectorAll<HTMLButtonElement>("[data-unselect-hidden]");
    expect(rows()).toHaveLength(48);
    const more = ui.container.querySelector<HTMLButtonElement>(".mission-group-hidden li:last-child button")!;
    act(() => toggle.focus());
    pressKey(toggle, "ArrowDown");
    expect(document.activeElement).toBe(rows()[0]);
    pressKey(rows()[0], "ArrowUp");
    expect(document.activeElement).toBe(toggle);
    pressKey(toggle, "End", { ctrlKey: true });
    pressKey(toggle, "ArrowDown", { isComposing: true });
    pressKey(toggle, "Home", { keyCode: 229 });
    expect(document.activeElement).toBe(toggle);
    pressKey(toggle, "End");
    expect(document.activeElement).toBe(rows()[47]);
    pressKey(rows()[47], "ArrowDown");
    expect(document.activeElement).toBe(more);
    pressKey(more, "ArrowUp");
    expect(document.activeElement).toBe(rows()[47]);
    pressKey(rows()[47], "ArrowDown");
    click(more);
    expect(rows()).toHaveLength(50);
    expect(document.activeElement).toBe(rows()[48]);
    expect(rows()[48].dataset.unselectHidden).toBe(missions[48].id);
    pressKey(rows()[48], "Home");
    expect(document.activeElement).toBe(rows()[0]);
    pressKey(rows()[0], "End");
    expect(document.activeElement).toBe(rows()[49]);
    expect(search.value).toBe("Build 50");
    expect(ui.container.querySelectorAll(".mission-group-choices input:checked")).toHaveLength(1);
    setValue(search, "");
    expect(rows()).toHaveLength(3);
    click(ui.container.querySelector(".mission-group-choices > button"));
    expect(ui.container.querySelector(".mission-group-hidden")).toBeNull();
    expect(ui.container.querySelectorAll(".mission-group-choices input:checked")).toHaveLength(51);
  } finally { ui.unmount(); }
});

it.each(["검색 지우기", "Escape"])("그룹 편집에서 %s로 검색을 지우면 초점 복귀 시점에 전체 결과와 선택이 반영된다", action => {
  const { container, name, search, key, original, cleanup } = openGroupEditor();
  try {
    setValue(name, "Delivery");
    act(() => search.focus());
    setValue(search, "Deploy");
    const status = document.getElementById(search.getAttribute("aria-describedby")!)!;
    const item = container.querySelector<HTMLInputElement>(".mission-group-choices input")!;
    click(item);
    expect(item.checked).toBe(true);
    if (action === "검색 지우기") {
      setValue(search, "missing");
      expect(status.textContent).toContain(t("missions.groups.clearSearchHint"));
      expect(status.textContent).toContain(t("missions.groups.hiddenSelected", { count: 2 }));
      const clear = container.querySelector<HTMLButtonElement>(".mission-group-search button")!;
      expect(clear.textContent).toBe(t("missions.groups.clearSearch"));
      pressKey(search, "ArrowDown", { isComposing: true });
      pressKey(search, "ArrowDown", { ctrlKey: true });
      expect(document.activeElement).toBe(search);
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(clear);
      pressKey(clear, "ArrowUp");
      expect(document.activeElement).toBe(search);
      pressKey(search, "ArrowDown");
    } else {
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(item);
    }
    const atFocus = vi.fn();
    search.addEventListener("focus", () => atFocus(search.value, status.textContent), { once: true });
    if (action === "검색 지우기") click(document.activeElement);
    else pressKey(item, "Escape");
    expect(document.activeElement).toBe(search);
    expect(atFocus).toHaveBeenCalledWith("", [
      t("missions.list.resultCount", { count: 2 }), t("missions.fleet.chosen", { count: 2 }),
    ].join(" · "));
    expect(name.value).toBe("Delivery");
    expect(container.querySelectorAll(".mission-group-choices input:checked")).toHaveLength(2);
    expect(localStorage.getItem(key)).toBe(original);
  } finally { cleanup(); }
});

it("그룹 작업 검색에서 방향키로 짧은 마지막 줄까지 이동하고 Esc로 검색만 지운다", () => {
  const missions = Array.from({ length: 5 }, (_, i) => fakeMission({ title: "Build " + i }));
  const ui = renderUi(<MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
  try {
    click(ui.container.querySelector(".mission-group-tools button"));
    const name = ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    const search = ui.container.querySelector<HTMLInputElement>(".mission-group-search input")!;
    const grid = ui.container.querySelector<HTMLElement>(".mission-group-choices")!;
    grid.style.gridTemplateColumns = "260px 260px 260px";
    setValue(name, "Delivery");
    act(() => search.focus());
    setValue(search, "Build");
    const boxes = grid.querySelectorAll<HTMLInputElement>("input");
    pressKey(search, "ArrowDown", { isComposing: true });
    pressKey(search, "ArrowDown", { ctrlKey: true });
    expect(document.activeElement).toBe(search);
    pressKey(search, "ArrowDown");
    expect(document.activeElement).toBe(boxes[0]);
    pressKey(boxes[0], "ArrowRight");
    pressKey(boxes[1], "ArrowRight");
    expect(document.activeElement).toBe(boxes[2]);
    pressKey(boxes[2], "ArrowDown");
    expect(document.activeElement).toBe(boxes[4]);
    click(boxes[4]);
    pressKey(boxes[4], "ArrowUp");
    expect(document.activeElement).toBe(boxes[1]);
    pressKey(boxes[1], "ArrowUp");
    expect(document.activeElement).toBe(search);
    pressKey(search, "ArrowDown");
    pressKey(boxes[0], "End");
    expect(document.activeElement).toBe(boxes[4]);
    pressKey(boxes[4], "Escape", { keyCode: 229 });
    expect(search.value).toBe("Build");
    pressKey(boxes[4], "Escape");
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("");
    expect(name.value).toBe("Delivery");
    expect(grid.querySelectorAll("input:checked")).toHaveLength(1);
    expect(boxes[4].checked).toBe(true);
  } finally { ui.unmount(); }
});

it("그룹 편집 중 실시간 검색 결과가 사라지면 같은 위치와 검색창으로 이어가며 선택은 보존한다", () => {
  const tasks = ["A", "B", "C"].map(title => fakeMission({ title: "Build " + title }));
  const map = (...matching: number[]) => <MissionMap missions={tasks.map((m, i) =>
    matching.includes(i) ? m : { ...m, title: "Deploy", revision: "6" })}
    onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(map(0, 1, 2));
  try {
    click(ui.container.querySelector(".mission-group-tools button"));
    const search = ui.container.querySelector<HTMLInputElement>(".mission-group-search input")!;
    setValue(search, "Build");
    const boxes = () => ui.container.querySelectorAll<HTMLInputElement>(".mission-group-choices input");
    const [first, second, third] = boxes();
    act(() => second.focus());
    click(second);
    ui.rerender(map(0, 2));
    expect(document.activeElement).toBe(third);
    expect(ui.container.querySelector(".mission-group-editor [role=status]")?.textContent)
      .toContain(t("missions.groups.hiddenSelected", { count: 1 }));
    ui.rerender(map(0));
    expect(document.activeElement).toBe(first);
    ui.rerender(map());
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("Build");
    ui.rerender(map(0, 1, 2));
    expect(document.activeElement).toBe(search);
    expect(boxes()[1].checked).toBe(true);
    const name = ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    act(() => boxes()[1].focus());
    act(() => name.focus());
    ui.rerender(map());
    expect(document.activeElement).toBe(name);
  } finally { ui.unmount(); }
});

it.each(["위 방향키", "결과 감소", "검색창 이동", "목록 확장"] as const)(
  "그룹 작업 검색에서 마지막 줄 첫 열과 더 보기를 오갈 때 선택과 초점을 유지한다 (%s)", mode => {
    const missions = Array.from({ length: 49 }, (_, i) => fakeMission({ title: "Build " + i }));
    const map = (rows: typeof missions) =>
      <MissionMap missions={rows} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
    const ui = renderUi(map(missions));
    try {
      click(ui.container.querySelector(".mission-group-tools button"));
      const search = ui.container.querySelector<HTMLInputElement>(".mission-group-search input")!;
      setValue(search, "Build");
      const grid = ui.container.querySelector<HTMLElement>(".mission-group-choices")!;
      grid.style.gridTemplateColumns = "260px 260px 260px";
      const boxes = () => grid.querySelectorAll<HTMLInputElement>("input");
      const origin = boxes()[45];
      const more = grid.querySelector<HTMLButtonElement>("button")!;
      act(() => origin.focus());
      click(origin);
      pressKey(origin, "ArrowDown");
      expect(document.activeElement).toBe(more);
      if (mode === "위 방향키") {
        pressKey(more, "ArrowUp", { keyCode: 229 });
        pressKey(more, "ArrowUp", { ctrlKey: true });
        expect(document.activeElement).toBe(more);
        pressKey(more, "ArrowUp");
        expect(document.activeElement).toBe(origin);
      } else if (mode === "목록 확장") {
        click(more);
        expect(document.activeElement).toBe(boxes()[48]);
      } else {
        if (mode === "검색창 이동") act(() => search.focus());
        ui.rerender(map([{ ...missions[0], title: "Deploy", revision: "6" }, ...missions.slice(1)]));
        expect(more.isConnected).toBe(false);
        expect(boxes()[44]).toBe(origin);
        expect(document.activeElement).toBe(mode === "검색창 이동" ? search : origin);
      }
      expect(search.value).toBe("Build");
      expect([...boxes()].filter(box => box.checked)).toEqual([origin]);
    } finally { ui.unmount(); }
  },
);

it.each(["더 보기", "목록 복귀", "검색창 이동"] as const)(
  "그룹 편집 중 작업이 다음 페이지로 밀리면 다른 작업으로 초점이 옮겨가지 않는다 (%s)", mode => {
    const missions = Array.from({ length: 48 }, (_, i) => fakeMission({ title: "Build " + i }));
    const inserted = [fakeMission({ title: "Build A" }), fakeMission({ title: "Build B" })];
    const map = (rows: typeof missions) =>
      <MissionMap missions={rows} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
    const ui = renderUi(map(missions));
    try {
      click(ui.container.querySelector(".mission-group-tools button"));
      const search = ui.container.querySelector<HTMLInputElement>(".mission-group-search input")!;
      setValue(search, "Build");
      const grid = ui.container.querySelector<HTMLElement>(".mission-group-choices")!;
      const boxes = () => grid.querySelectorAll<HTMLInputElement>("input");
      const last = boxes()[47];
      act(() => last.focus());
      click(last);
      ui.rerender(map([...inserted, ...missions]));
      const more = grid.querySelector("button")!;
      expect(document.activeElement).toBe(more);
      expect(grid.querySelector("input:checked")).toBeNull();
      expect(ui.container.querySelector(".mission-group-editor [role=status]")?.textContent)
        .toContain(t("missions.groups.hiddenSelected", { count: 1 }));

      if (mode === "더 보기") {
        click(more);
        expect(boxes()).toHaveLength(50);
      } else {
        if (mode === "검색창 이동") act(() => search.focus());
        ui.rerender(map(missions));
      }
      const selected = grid.querySelector<HTMLInputElement>("input:checked")!;
      expect(selected.closest("label")?.textContent).toContain("Build 47");
      expect(document.activeElement).toBe(mode === "검색창 이동" ? search : selected);
      expect(search.value).toBe("Build");
    } finally { ui.unmount(); }
  },
);

it("그룹 작업 목록 갱신으로 더 보기가 사라지면 마지막 항목으로, 목록 전체가 사라지면 이름으로 돌아간다", () => {
  const missions = Array.from({ length: 49 }, () => fakeMission());
  const map = (count: number) => <MissionMap missions={missions.slice(0, count)}
    onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  const ui = renderUi(map(49));
  try {
    click(ui.container.querySelector(".mission-group-tools button"));
    const name = ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
    const more = ui.container.querySelector<HTMLButtonElement>(".mission-group-choices > button")!;
    const boxes = ui.container.querySelectorAll<HTMLInputElement>(".mission-group-choices input");
    act(() => boxes[47].focus());
    pressKey(boxes[47], "ArrowDown");
    expect(document.activeElement).toBe(more);
    pressKey(more, "ArrowUp");
    expect(document.activeElement).toBe(boxes[47]);
    pressKey(boxes[47], "ArrowDown");
    ui.rerender(map(47));
    expect(document.activeElement).toBe(boxes[46]);
    ui.rerender(map(0));
    expect(document.activeElement).toBe(name);
  } finally { ui.unmount(); }
});

it.each(["선택 해제로 전환", "추가 대상 교체"])(
  "그룹 일괄 선택 중 다른 창이 구성원을 바꾸면 최신 선택과 검색 밖의 작업을 유지한다 (%s)", mode => {
    const { container, key, a, b, search, save, cleanup } = openGroupEditor();
    try {
      const clear = mode === "선택 해제로 전환";
      if (clear) setValue(search, b.title);
      const toggle = container.querySelector<HTMLButtonElement>("[data-select-shown]")!;
      const status = () => document.getElementById(toggle.getAttribute("aria-describedby")!)?.textContent;
      const boxes = () => [...container.querySelectorAll<HTMLInputElement>(".mission-group-choices input:checked")]
        .map(box => box.dataset.memberId);
      act(() => toggle.focus());
      expect(toggle.textContent).toBe(t("missions.fleet.selectVisible", { count: clear ? 1 : 2 }));
      pressKey(toggle, " ");
      const members = clear ? [a.id, b.id, "outside"] : [b.id, "outside"];
      const remote = JSON.stringify([{ id: "release", name: "Release", members }]);
      localStorage.setItem(key, remote);
      act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      expect(toggle.textContent).toBe(clear ? t("missions.groups.unselectShown", { count: 1 })
        : t("missions.fleet.selectVisible", { count: 2 }));
      dispatch(toggle, new KeyboardEvent("keyup", { bubbles: true, key: " " }));
      click(toggle);
      expect(document.activeElement).toBe(toggle);
      expect(boxes()).toEqual([b.id]);
      expect(status()).toContain(t("missions.fleet.visibleChanged"));
      expect(status()).toContain(t("missions.groups.hiddenSelected", { count: clear ? 2 : 1 }));
      expect(localStorage.getItem(key)).toBe(remote);
      click(toggle);
      expect(status()).not.toContain(t("missions.fleet.visibleChanged"));
      click(save);
      expect(JSON.parse(localStorage.getItem(key)!)[0].members).toEqual(clear ? [a.id, "outside"] : [b.id, "outside", a.id]);
    } finally { cleanup(); }
  },
);

it("그룹 일괄 선택을 누른 사이 검색 결과가 교체되면 보류하고 같은 작업의 제목만 바뀌면 선택한다", () => {
  const { container, key, a, b, search, save, rerender, cleanup } = openGroupEditor();
  const current = fakeMission({ title: "Deploy API" });
  const map = (title: string) => <MissionMap missions={[a, { ...current, title }]}
    onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />;
  try {
    setValue(search, b.title);
    const toggle = container.querySelector<HTMLButtonElement>("[data-select-shown]")!;
    const press = () => dispatch(toggle, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    const release = () => {
      dispatch(toggle, new PointerEvent("pointerup", { bubbles: true, button: 0 }));
      dispatch(toggle, new MouseEvent("click", { bubbles: true, detail: 1 }));
    };
    act(() => toggle.focus());
    press();
    rerender(map(current.title));
    release();
    expect(document.activeElement).toBe(toggle);
    expect(container.querySelector(".mission-group-choices input:checked")).toBeNull();
    expect(container.querySelector(".mission-group-editor [role=status]")?.textContent).toContain(t("missions.fleet.visibleChanged"));
    press();
    rerender(map("Deploy UI"));
    release();
    expect(search.value).toBe(b.title);
    expect(container.querySelector<HTMLInputElement>(".mission-group-choices input:checked")?.dataset.memberId).toBe(current.id);
    expect(container.querySelector(".mission-group-editor [role=status]")?.textContent).not.toContain(t("missions.fleet.visibleChanged"));
    click(save);
    expect(JSON.parse(localStorage.getItem(key)!)[0].members).toEqual([a.id, current.id]);
  } finally { cleanup(); }
});

it("그룹 일괄 선택은 표시된 작업만 포함하며 더 보기 후 첫 추가 항목에 초점을 맞춘다", () => {
  const missions = Array.from({ length: 51 }, (_, i) => fakeMission({ title: "Build " + i }));
  const ui = renderUi(<MissionMap missions={missions} onCreate={vi.fn()} cliByBinding={null} onOpen={vi.fn()} />);
  try {
    click(ui.container.querySelector(".mission-group-tools button"));
    const boxes = () => [...ui.container.querySelectorAll<HTMLInputElement>(".mission-group-choices input")];
    expect(boxes()).toHaveLength(48);
    click(ui.container.querySelector("[data-select-shown]"));
    click(ui.container.querySelector(".mission-group-choices > button"));
    expect(boxes()).toHaveLength(51);
    expect(document.activeElement).toBe(boxes()[48]);
    expect(boxes().filter(box => box.checked)).toHaveLength(48);
    expect(boxes()[48].checked).toBe(false);
    const search = ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")!;
    setValue(search, "Build 50");
    expect(boxes()).toHaveLength(1);
    click(ui.container.querySelector(".mission-group-search button"));
    expect(document.activeElement).toBe(search);
    expect(boxes()).toHaveLength(48);
    expect(boxes().every(box => box.checked)).toBe(true);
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
