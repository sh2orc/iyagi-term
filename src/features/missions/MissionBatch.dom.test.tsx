import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import { selectActiveTab, useWorkbenchStore } from "../../store/workbenchStore";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { setMissionClient } from "./clientAccess";
import { newBinding } from "./configuration";
import { openMissionFleet, restoreMissionList } from "./entryPoints";
import { MissionList } from "./MissionList";
import { BATCH_KEY, newBatch } from "./missionBatchJournal";
import { restoreMissionBatch, startMissionBatch, useMissionBatch } from "./missionBatchStore";
import { resetMissionConnectionForTests } from "./missionConnection";
import { listAllMissions, startMissionSync, SUMMARY_REFRESH_DELAY_MS, upsertMissionSummaries, useMissionStore } from "./store";
import { click, dispatch, fakeMission, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";

beforeEach(() => {
  resetAllMissionState();
  useWorkbenchStore.setState({ tabs: [], activeTabId: null, missionProtocol: 1 });
});
afterEach(() => {
  setMissionClient(null);
  localStorage.removeItem(BATCH_KEY);
  useMissionBatch.setState({ recovery: null });
  useWorkbenchStore.setState({ modal: null });
});

async function setup(withThirdDraft = false) {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const a = fakeMission({ id: "a", title: "Alpha", state: "draft" });
  const b = fakeMission({ id: "b", title: "Beta", state: "draft" });
  const c = fakeMission({ id: "c", title: "Gamma", state: "draft" });
  const items = [a, b, fakeMission({ state: "running" }), fakeMission({ state: "draft", archived_at: a.created_at })];
  if (withThirdDraft) items.push(c);
  const listApi = vi.spyOn(client, "missionList").mockResolvedValue({ items, next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockImplementation(async ({ mission_id }) => ({
    mission_id, snapshot_id: mission_id, revision: "5", at_seq: "5", expires_at: a.created_at, entities: [], next_cursor: null,
  }));
  const control = vi.spyOn(client, "missionControl").mockImplementation(async ({ mission_id }) => ({
    mission_id, revision: "6", event_seq: "6", entity_ids: [],
  }));
  const subscribe = vi.spyOn(client.events, "subscribe");
  const stop = startMissionSync(client);
  openMissionFleet();
  const list = <MissionList onClose={vi.fn()} />;
  const ui = renderUi(list);
  await flushAsync();
  const panel = () => ui.container.querySelector<HTMLElement>(".mission-batch")!;
  click(panel().querySelector("button"));
  // Queue scenarios intentionally use the opt-in sequential mode.
  setValue(panel().querySelector("select")!, "sequential");
  const boxes = panel().querySelectorAll<HTMLInputElement>("input");
  expect(boxes).toHaveLength(withThirdDraft ? 3 : 2);
  const start = panel().querySelector<HTMLButtonElement>("button.primary")!;
  expect(start.disabled).toBe(true);
  click(boxes[1]);
  click(boxes[0]);
  if (withThirdDraft) click(boxes[2]);
  return { a, b, c, start, panel, ui, list, control, listApi, client, notify: subscribe.mock.calls[0][0],
    dispose() { ui.unmount(); stop(); client.dispose(); } };
}

it("제목과 저장소가 같은 초안을 기본 CLI로 구분하고 선택한 순서대로 미션 ID를 전달한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const codex = newBinding("codex");
  const gemini = newBinding("gemini");
  const draft = fakeMission({ title: "로그인 수정", repository_path: "/work/app", state: "draft" });
  const items = [codex, gemini].map((primary, index) => ({
    ...draft, id: index === 0 ? "alpha" : "beta",
    role_bindings: [
      { role: "lead" as const, primary_binding_id: primary.id, fallback_binding_ids: [] },
      { role: "builder" as const, primary_binding_id: primary.id, fallback_binding_ids: [index === 0 ? gemini.id : codex.id] },
    ],
  }));
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [gemini, codex] });
  vi.spyOn(client, "missionList").mockResolvedValue({ items, next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockImplementation(async ({ mission_id }) => ({
    mission_id, snapshot_id: mission_id, revision: "5", at_seq: "5", expires_at: draft.created_at, entities: [], next_cursor: null,
  }));
  const control = vi.spyOn(client, "missionControl").mockImplementation(async ({ mission_id }) => ({
    mission_id, revision: "6", event_seq: "6", entity_ids: [],
  }));
  const stop = startMissionSync(client);
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  try {
    await flushAsync();
    const panel = ui.container.querySelector<HTMLElement>(".mission-batch")!;
    click(panel.querySelector("button"));
    const labels = [...panel.querySelectorAll("label")];
    expect(labels).toHaveLength(2);
    for (const names of ["Gemini CLI", "Codex"]) {
      const label = labels.find(item => item.textContent?.includes(names));
      expect(label?.textContent?.trim()).toBe(`${draft.title} · ${draft.repository_path} · ${t("missions.list.primaryCli", { names })}`);
      click(label!.querySelector("input"));
    }
    expect(panel.querySelector("select")!.value).toBe("parallel");
    click(panel.querySelector("button.primary"));
    expect(control.mock.calls.map(([p]) => [p.action, p.mission_id])).toEqual([["start", "beta"], ["start", "alpha"]]);
    await flushAsync();
  } finally { ui.unmount(); stop(); client.dispose(); }
});

it.each(["sequential", "parallel"])("%s 묶음 시작 후 진행 상황에 초점을 두고 응답이 와도 사용자가 옮긴 초점을 유지한다", async mode => {
  const { start, panel, dispose } = await setup();
  try {
    setValue(panel().querySelector("select")!, mode);
    start.focus();
    click(start);
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    const manage = panel().querySelector<HTMLButtonElement>("li button")!;
    manage.focus();
    await flushAsync();
    expect(document.activeElement).toBe(manage);
  } finally { dispose(); }
});

it("관제 검색을 바꿔도 전체 초안의 선택 순서를 유지하고 동명 미션의 병렬 실행 결과를 저장소로 구분한다", async () => {
  const { a, b, start, panel, ui, control, listApi, dispose } = await setup();
  try {
    const first = { ...b, title: "배포", repository_path: "/work/web", revision: "6" };
    const second = { ...a, title: "배포", repository_path: "/work/api", revision: "6" };
    act(() => upsertMissionSummaries([first, second]));
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "web");
    const cards = ui.container.querySelectorAll<HTMLElement>(".mission-fleet-grid .mission-list-open");
    expect([...cards].map(card => card.dataset.missionId)).toEqual([b.id]);
    const selected = [...panel().querySelectorAll("input:checked")].map(box => box.closest("label")?.textContent);
    expect(selected).toHaveLength(2);
    expect(selected).toContainEqual(expect.stringContaining("1. 배포 · /work/web"));
    expect(selected).toContainEqual(expect.stringContaining("2. 배포 · /work/api"));
    listApi.mockResolvedValue({ items: [first, { ...second, state: "running", revision: "7" }], next_cursor: null });
    control.mockRejectedValueOnce(new Error("offline"));
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id, a.id]);
    const [failed, running] = panel().querySelectorAll("li");
    expect(failed.querySelector("[role=alert]")).not.toBeNull();
    expect(running.textContent).toContain(t("missions.missionState.running"));
    expect(failed.querySelector("button")?.textContent).toContain(first.repository_path);
    expect(running.querySelector("button")?.textContent).toContain(second.repository_path);
  } finally { dispose(); }
});

it("관제 검색 밖의 초안만 선택 해제하면 검색을 지워도 남은 선택 순서로만 시작한다", async () => {
  const { a, b, c, panel, ui, start, control, dispose } = await setup(true);
  try {
    const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
    const [alpha, beta, gamma] = panel().querySelectorAll<HTMLInputElement>("input");
    act(() => upsertMissionSummaries([a, b].map(m => ({ ...m, title: "Deploy", revision: "6" }))));
    expect(alpha.closest("label")?.textContent).toBe(`2. Deploy · ${a.repository_path} · ${a.id}`);
    expect(beta.closest("label")?.textContent).toBe(`1. Deploy · ${b.repository_path} · ${b.id}`);
    setValue(search, "Deploy");
    const remove = panel().querySelector<HTMLButtonElement>("[data-deselect-outside]")!;
    const notice = panel().querySelector("[role=status]")!;
    expect(notice.textContent).toBe(t("missions.batch.outsideResults", { count: 1 }));
    expect(remove.getAttribute("aria-describedby")).toBe(notice.id);
    expect(start.getAttribute("aria-describedby")).toBe(notice.id);
    expect(start.textContent).toBe(t("missions.batch.start", { count: 3 }));
    expect(gamma.closest("label")?.textContent).toContain(t("missions.batch.outsideLabel"));
    expect(panel().querySelectorAll("label strong")).toHaveLength(1);
    act(() => remove.focus());
    click(remove);
    expect(document.activeElement).toBe(alpha);
    expect(gamma.checked).toBe(false);
    expect(start.hasAttribute("aria-describedby")).toBe(false);
    expect(panel().querySelector("[data-deselect-outside]")).toBeNull();
    setValue(search, "");
    expect(gamma.checked).toBe(false);
    expect(start.textContent).toBe(t("missions.batch.start", { count: 2 }));
    act(() => upsertMissionSummaries([{ ...a, revision: "7" }]));
    expect(beta.closest("label")?.textContent).toBe(`1. Deploy · ${b.repository_path}`);
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id, a.id]);
    expect(panel().textContent).not.toContain(c.title);
    await flushAsync();
  } finally { dispose(); }
});

it("선택한 초안만 실행 순서로 검토하고 동명 초안과 검색 밖 선택을 구분한다", async () => {
  const { a, b, c, panel, ui, control, dispose } = await setup(true);
  try {
    act(() => upsertMissionSummaries([a, b].map(m => ({ ...m, title: "Deploy", revision: "6" }))));
    const review = panel().querySelector<HTMLButtonElement>("[data-batch-selected-only]")!;
    const boxes = () => [...panel().querySelectorAll<HTMLInputElement>("input")];
    const rows = () => [...panel().querySelectorAll("label")].map(label => label.textContent);
    click(review);
    expect(review.getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toEqual([
      `1. Deploy · ${b.repository_path} · ${b.id}`,
      `2. Deploy · ${a.repository_path} · ${a.id}`,
      expect.stringContaining("3. Gamma"),
    ]);
    const second = boxes()[1];
    act(() => second.focus());
    click(second);
    expect(document.activeElement).toBe(boxes()[1]);
    expect(rows()).toEqual([`1. Deploy · ${b.repository_path} · ${b.id}`, expect.stringContaining("2. Gamma")]);
    setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "Gamma");
    expect(rows()[0]).toContain(t("missions.batch.outsideLabel"));
    expect(panel().querySelector("[role=status]")?.textContent).toBe(t("missions.batch.outsideResults", { count: 1 }));
    click(review);
    expect(boxes().map(box => box.checked)).toEqual([false, true, true]);
    click(review);
    const toggle = panel().querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    click(toggle);
    expect(toggle.textContent).toContain(t("missions.batch.selectedCount", { count: 2 }));
    click(toggle);
    expect(boxes()).toHaveLength(2);
    expect(control).not.toHaveBeenCalled();
    setValue(panel().querySelector("select")!, "parallel");
    click(panel().querySelector("button.primary"));
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id, c.id]);
    await flushAsync();
  } finally { dispose(); }
});

it("검색 결과 밖 초안을 맨 앞으로 옮기면 목록 복귀 후에도 바꾼 순서대로 저장하고 순차 실행한다", async () => {
  const { a, b, c, panel, ui, control, dispose } = await setup(true);
  try {
    const labels = () => [...panel().querySelectorAll("label")].map(row => row.textContent);
    const order = ["1. Alpha", "2. Beta", "3. Gamma"].map(name => expect.stringContaining(name));
    expect(panel().querySelector("[data-batch-move]")).toBeNull();
    click(panel().querySelector("[data-batch-selected-only]"));
    setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "Beta");
    const up = panel().querySelectorAll<HTMLButtonElement>("[data-batch-move=up]")[1];
    const title = `${a.title} · ${a.repository_path}`;
    expect(up.getAttribute("aria-label")).toBe(t("missions.batch.moveUp", { title }));
    act(() => up.focus());
    click(up);
    expect(labels()).toEqual(order);
    expect(labels()[0]).toContain(t("missions.batch.outsideLabel"));
    expect(panel().querySelector("[aria-live=polite]")?.textContent)
      .toBe(t("missions.batch.moved", { title, position: 1, total: 3 }));
    expect(document.activeElement).toBe(up);
    expect(up.getAttribute("aria-disabled")).toBe("true");
    click(up);
    expect(labels()).toEqual(order);
    setValue(panel().querySelector("select")!, "parallel");
    expect(panel().querySelector("[data-batch-move]")).toBeNull();
    setValue(panel().querySelector("select")!, "sequential");
    const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
    toggle();
    toggle();
    await flushAsync();
    expect(labels()).toEqual(order);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(3);
    expect(control).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    click(panel().querySelector("button.primary"));
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!).requests).toMatchObject(
      [a, b, c].map(({ id, revision }) => ({ id, revision })),
    );
    expect(panel().querySelector("[data-batch-move]")).toBeNull();
    await flushAsync();
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([a.id]);
    act(() => upsertMissionSummaries([{ ...a, state: "completed", revision: "8" }]));
    await flushAsync();
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([a.id, b.id]);
  } finally { dispose(); }
});

it("Alt와 방향키로 같은 초안을 이동하고 조합 입력과 키 반복, 목록 경계에서는 순서를 유지한다", async () => {
  const { panel, control, dispose } = await setup(true);
  try {
    click(panel().querySelector("[data-batch-selected-only]"));
    const beta = panel().querySelector<HTMLInputElement>("input")!;
    const position = () => [...panel().querySelectorAll("input")].indexOf(beta);
    const sendKey = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, altKey: true, ...options });
      dispatch(beta, event);
      return event.defaultPrevented;
    };
    act(() => beta.focus());
    expect(sendKey("ArrowDown", { isComposing: true })).toBe(false);
    expect(sendKey("ArrowDown", { ctrlKey: true })).toBe(false);
    expect(sendKey("ArrowDown", { repeat: true })).toBe(true);
    expect(position()).toBe(0);
    expect(sendKey("ArrowDown")).toBe(true);
    expect(position()).toBe(1);
    expect(document.activeElement).toBe(beta);
    sendKey("ArrowDown");
    sendKey("ArrowDown");
    expect(position()).toBe(2);
    expect(beta.closest("li")?.querySelector("[data-batch-move=down]")?.getAttribute("aria-disabled")).toBe("true");
    sendKey("ArrowUp");
    expect(position()).toBe(1);
    expect(document.activeElement).toBe(beta);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(3);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("순서 변경 직전에 초안이 갱신되면 이전 순서를 유지하고 사라진 버튼의 초점을 가까운 초안에 돌린다", async () => {
  const { a, panel, control, dispose } = await setup(true);
  try {
    click(panel().querySelector("[data-batch-selected-only]"));
    const up = panel().querySelectorAll<HTMLButtonElement>("[data-batch-move=up]")[1];
    const edited = { ...a, title: "Updated Alpha", revision: "7" };
    act(() => up.focus());
    act(() => { upsertMissionSummaries([edited]); up.click(); });
    expect(panel().querySelectorAll("label")[1].textContent).toContain("2. Updated Alpha");
    const notice = panel().querySelector("[role=status]")!;
    expect(notice.textContent).toBe(t("missions.batch.selectionChanged"));
    expect(up.getAttribute("aria-describedby")).toBe(notice.id);
    act(() => upsertMissionSummaries([{ ...edited, state: "running", revision: "8" }]));
    expect(up.isConnected).toBe(false);
    expect(document.activeElement).toBe(panel().querySelectorAll("input")[1]);
    expect(panel().querySelectorAll("label")[1].textContent).toContain("2. Gamma");
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("순서 이동을 누른 사이 바로 위 초안이 빠지면 다른 초안과 순서를 바꾸지 않는다", async () => {
  const { a, panel, control, dispose } = await setup(true);
  try {
    click(panel().querySelector("[data-batch-selected-only]"));
    const up = panel().querySelectorAll<HTMLButtonElement>("[data-batch-move=up]")[2];
    const labels = () => [...panel().querySelectorAll("label")].map(label => label.textContent);
    act(() => up.focus());
    pressKey(up, " ");
    act(() => upsertMissionSummaries([{ ...a, state: "running", revision: "6" }]));
    dispatch(up, new KeyboardEvent("keyup", { bubbles: true, key: " " }));
    click(up);
    expect(document.activeElement).toBe(up);
    expect(labels()).toEqual([expect.stringContaining("1. Beta"), expect.stringContaining("2. Gamma")]);
    expect(document.getElementById(up.getAttribute("aria-describedby")!)?.textContent)
      .toBe(t("missions.batch.selectionChanged"));
    click(up);
    expect(labels()).toEqual([expect.stringContaining("1. Gamma"), expect.stringContaining("2. Beta")]);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("선택만 보는 중 초안이 하나만 남아도 시작할 수 있고 마지막 해제 시 자동으로 전체 목록으로 돌아간다", async () => {
  const { a, panel, start, control, dispose } = await setup(true);
  try {
    click(panel().querySelectorAll("input")[2]);
    const review = panel().querySelector<HTMLButtonElement>("[data-batch-selected-only]")!;
    click(review);
    act(() => start.focus());
    act(() => upsertMissionSummaries([{ ...a, revision: "6", state: "running" }]));
    expect(start.disabled).toBe(false);
    expect(document.activeElement).toBe(start);
    expect(panel().querySelectorAll("input")).toHaveLength(1);
    expect(panel().querySelector("[data-batch-move]")).toBeNull();
    expect(panel().textContent).toContain(t("missions.batch.singleHint"));
    const last = panel().querySelector<HTMLInputElement>("input")!;
    act(() => last.focus());
    click(last);
    expect(review.getAttribute("aria-pressed")).toBe("false");
    expect(review.disabled).toBe(true);
    expect(panel().querySelectorAll("input")).toHaveLength(2);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(0);
    expect(document.activeElement).toBe(panel().querySelector("input"));
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("CLI 조회가 끝나기 전에는 결과 밖 초안을 일괄 해제하지 않고 늦게 일치한 초안을 유지한다", async () => {
  const { a, client, panel, ui, start, dispose } = await setup();
  try {
    const primary = newBinding("codex");
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(client, "bindingList").mockImplementation(async () => {
      await pending;
      return { bindings: [primary] };
    });
    act(() => upsertMissionSummaries([{ ...a, revision: "6",
      role_bindings: [{ role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] }],
    }]));
    setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "Codex");
    const remove = panel().querySelector<HTMLButtonElement>("[data-deselect-outside]")!;
    expect(remove.disabled).toBe(true);
    expect(remove.getAttribute("aria-describedby")).toContain("mission-list-status");
    click(remove);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(2);
    finish();
    await flushAsync();
    expect(remove.disabled).toBe(false);
    expect(panel().querySelector("[role=status]")?.textContent).toBe(t("missions.batch.outsideResults", { count: 1 }));
    click(remove);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(1);
    expect(panel().querySelector("input:checked")?.closest("label")?.textContent).toContain(a.title);
    expect(start.disabled).toBe(false);
  } finally { dispose(); }
});

it("상태 필터 밖의 선택과 실제로 사라진 초안을 따로 안내하고 모두 해제하면 실행을 막는다", async () => {
  const { a, panel, ui, start, control, dispose } = await setup(true);
  try {
    click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
    expect(panel().querySelectorAll("input:checked")).toHaveLength(3);
    act(() => upsertMissionSummaries([{ ...a, revision: "6", state: "running" }]));
    const notices = [...panel().querySelectorAll("[role=status]")];
    expect(notices.map(node => node.textContent)).toEqual([
      t("missions.batch.selectionReduced", { count: 2 }),
      t("missions.batch.outsideResults", { count: 2 }),
    ]);
    expect(start.getAttribute("aria-describedby")).toBe(notices.map(node => node.id).join(" "));
    const remove = panel().querySelector<HTMLButtonElement>("[data-deselect-outside]")!;
    act(() => remove.focus());
    click(remove);
    expect(document.activeElement).toBe(panel().querySelector("input"));
    click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
    expect(panel().querySelectorAll("input:checked")).toHaveLength(0);
    expect(panel().querySelector("[role=status]")).toBeNull();
    expect(start.disabled).toBe(true);
    click(start);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["변경 없음", "초안 수정", "목록 이탈 후 복귀", "연결 교체"] as const)("작업 목록에서 복귀하면 유효한 묶음 선택만 복원하고 실행을 기다린다 (%s)", async change => {
  const { a, b, c, ui, client, panel, control, listApi, dispose } = await setup(true);
  const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
  try {
    setValue(panel().querySelector("select")!, "parallel");
    toggle();
    expect(panel()).toBeNull();
    if (change === "초안 수정") act(() => { upsertMissionSummaries([{ ...a, revision: "6" }]); });
    if (change === "목록 이탈 후 복귀") {
      for (const items of [[c, b], [a, b, c]]) {
        listApi.mockResolvedValueOnce({ items, next_cursor: null });
        const latest = await listAllMissions(client, false);
        act(() => upsertMissionSummaries(latest));
      }
    }
    if (change === "연결 교체") act(() => {
      setMissionClient(null);
      setMissionClient(client);
    });
    await flushAsync();
    toggle();
    await flushAsync();
    expect(control).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    if (change === "연결 교체") {
      expect(panel().querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
      click(panel().querySelector("button"));
      expect(panel().querySelectorAll("input:checked")).toHaveLength(0);
      return;
    }
    const ids = change === "변경 없음" ? [b.id, a.id, c.id] : [b.id, c.id];
    expect(panel().querySelector("select")?.value).toBe("parallel");
    expect(panel().querySelectorAll("input:checked")).toHaveLength(ids.length);
    if (change !== "변경 없음") {
      expect(panel().textContent).toContain(t("missions.batch.selectionReduced", { count: ids.length }));
    }
    click(panel().querySelector("button.primary"));
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual(ids);
    await flushAsync();
  } finally { dispose(); }
});

it.each(["뒤로 가기", "관제 버튼", "AI 오피스", "복귀 중 목록 전환"] as const)("%s 경로로 복귀하면 최신 목록에서 선택 순서와 실행 방식을 복원하고 시작을 기다린다", async route => {
  const { a, b, c, ui, list, listApi, panel, control, dispose } = await setup(true);
  const position = vi.spyOn(window.history, "state", "get").mockReturnValue({ iyagiPosition: 9 });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  try {
    setValue(panel().querySelector("select")!, "parallel");
    setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "Beta");
    if (route === "복귀 중 목록 전환") click(panel().querySelector("[data-batch-selected-only]"));
    if (route === "AI 오피스") {
      click(ui.container.querySelector('[data-space-id="b"]'));
      click(ui.container.querySelector(".fleet-inspector-actions button:nth-of-type(2)"));
      expect(selectActiveTab(useWorkbenchStore.getState())).toMatchObject({ kind: "ai-office", missionId: b.id });
    } else click(ui.container.querySelector('.mission-fleet-grid [data-mission-id="b"]'));
    const detail = useWorkbenchStore.getState();
    ui.rerender(<section />);
    await flushAsync();
    if (route !== "AI 오피스") useWorkbenchStore.setState({ modal: null });
    if (route === "뒤로 가기") {
      useWorkbenchStore.setState({ activeTabId: detail.tabs.find(tab => tab.kind === "fleet")!.id });
      restoreMissionList(detail, 9);
    } else openMissionFleet();
    listApi.mockImplementationOnce(async () => {
      await pending;
      return { items: [c, a, b], next_cursor: null };
    });
    ui.rerender(list);
    expect(ui.container.querySelector(".mission-batch button.primary")).toBeNull();
    if (route === "복귀 중 목록 전환") {
      const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      toggle();
      toggle();
      expect(panel()).toBeNull();
      expect(control).not.toHaveBeenCalled();
    }
    await act(async () => finish());
    await flushAsync();
    if (route === "복귀 중 목록 전환") {
      expect(panel().querySelector("[data-batch-selected-only]")?.getAttribute("aria-pressed")).toBe("true");
      expect([...panel().querySelectorAll("label")].map(row => row.textContent))
        .toEqual(["1. Beta", "2. Alpha", "3. Gamma"].map(title => expect.stringContaining(title)));
    }
    expect(panel().querySelector("select")?.value).toBe("parallel");
    expect(panel().querySelectorAll("input:checked")).toHaveLength(3);
    expect(panel().querySelector("[role=status]")?.textContent).toBe(t("missions.batch.outsideResults", { count: 2 }));
    expect(control).not.toHaveBeenCalled();
    click(panel().querySelector("button.primary"));
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id, a.id, c.id]);
    await flushAsync();
  } finally { finish(); position.mockRestore(); dispose(); }
});

it.each(["수정", "실행", "보관", "연결 교체"] as const)("상세를 보는 동안 %s된 초안은 다시 선택하지 않고 복귀 기록을 재사용하지 않는다", async change => {
  const { a, b, c, ui, list, listApi, client, panel, control, dispose } = await setup(true);
  try {
    click(ui.container.querySelector('.mission-fleet-grid [data-mission-id="a"]'));
    ui.rerender(<section />);
    await flushAsync();
    if (change === "연결 교체") {
      setMissionClient(null);
      setMissionClient(client);
    } else {
      const updated = { ...a, revision: "6", state: change === "실행" ? "running" as const : "draft" as const,
        archived_at: change === "보관" ? a.created_at : null };
      listApi.mockResolvedValue({ items: [updated, b, c], next_cursor: null });
    }
    const reopen = async () => {
      useWorkbenchStore.setState({ modal: null });
      openMissionFleet();
      ui.rerender(list);
      await flushAsync();
    };
    await reopen();
    if (change === "연결 교체") {
      expect(panel().querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
      click(panel().querySelector("button"));
      expect(panel().querySelectorAll("input:checked")).toHaveLength(0);
    } else {
      const selected = [...panel().querySelectorAll("input:checked")].map(box => box.closest("label")?.textContent);
      expect(selected).toEqual([expect.stringContaining("1. Beta"), expect.stringContaining("2. Gamma")]);
      expect(panel().querySelector("[role=status]")?.textContent).toBe(t("missions.batch.selectionReduced", { count: 2 }));
    }
    ui.rerender(<section />);
    await reopen();
    expect(panel().querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
    click(panel().querySelector("button"));
    expect(panel().querySelectorAll("input:checked")).toHaveLength(0);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["Beta", "no-matching-drafts"])("관제 갱신 중과 실패 후에는 이전 초안으로 시작하거나 일괄 해제하지 않는다 · %s", async query => {
  const { a, b, ui, listApi, start, panel, control, dispose } = await setup(true);
  let fail!: () => void;
  let finish!: () => void;
  const loading = new Promise<void>(resolve => { fail = resolve; });
  const retrying = new Promise<void>(resolve => { finish = resolve; });
  try {
    setValue(panel().querySelector("select")!, "parallel");
    setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, query);
    const remove = panel().querySelector<HTMLButtonElement>("[data-deselect-outside]")!;
    const refresh = [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-list-dialog > header button")]
      .find(button => button.textContent === t("missions.result.refresh"))!;
    listApi.mockImplementationOnce(async () => { await loading; throw new Error("offline"); })
      .mockImplementationOnce(async () => {
        await retrying;
        return { items: [{ ...a, revision: "7" }, b], next_cursor: null };
      });
    const expectBlocked = (id: string, message: string) => {
      expect(document.getElementById(id)?.textContent).toContain(message);
      for (const button of [remove, start]) {
        expect(button.disabled).toBe(true);
        expect(button.getAttribute("aria-describedby")?.split(" ")).toContain(id);
        click(button);
      }
      expect(panel().querySelectorAll("input:checked")).toHaveLength(3);
      expect(panel().querySelector("select")?.value).toBe("parallel");
      expect(localStorage.getItem(BATCH_KEY)).toBeNull();
      expect(control).not.toHaveBeenCalled();
    };
    // 목록 요청을 시작하고 버튼의 disabled가 반영되기 전까지도 기존 선택을 보호한다.
    act(() => { refresh.click(); remove.click(); start.click(); });
    expectBlocked("mission-list-status", t("missions.list.loading"));
    await act(async () => fail());
    await flushAsync();
    expectBlocked("mission-list-stale", t("missions.fleet.staleList"));
    click(ui.container.querySelector('[data-testid="mission-error"] [data-action="retry"]'));
    expectBlocked("mission-list-status", t("missions.list.loading"));
    await act(async () => finish());
    await flushAsync();
    expect(remove.disabled).toBe(false);
    expect(start.disabled).toBe(false);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(2);
    const notices = [...panel().querySelectorAll("[role=status]")];
    expect(notices.map(node => node.textContent)).toEqual([
      t("missions.batch.selectionReduced", { count: 2 }),
      t("missions.batch.outsideResults", { count: query === "Beta" ? 1 : 2 }),
    ]);
    expect(start.getAttribute("aria-describedby")).toBe(notices.map(node => node.id).join(" "));
    expect(control).not.toHaveBeenCalled();
    click(start);
    expect(control.mock.calls.map(([p]) => [p.mission_id, p.expected_revision])).toEqual([[b.id, b.revision], [a.id, "7"]]);
    await flushAsync();
  } finally { fail(); finish(); dispose(); }
});

it.each(["sequential", "parallel"])("%s 시작 직전 두 번째 초안이 바뀌면 첫 작업도 보내지 않고 최신 순서와 버전으로 다시 시작할 수 있다", async mode => {
  const { a, b, c, start, panel, control, listApi, dispose } = await setup(true);
  try {
    setValue(panel().querySelector("select")!, mode);
    const edited = { ...a, title: "Edited Alpha", revision: "7" };
    listApi.mockClear().mockResolvedValue({ items: [edited, b, c], next_cursor: null });
    start.focus();
    // 스토어 갱신 후 React가 화면을 다시 그리기 전에 이전 버튼의 클릭이 도착한다.
    act(() => { upsertMissionSummaries([edited]); start.click(); });
    expect(control).not.toHaveBeenCalled();
    expect(listApi).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    expect(useMissionBatch.getState().batch).toBeNull();
    expect(document.activeElement).toBe(start);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(3);
    expect(panel().textContent).toContain("2. Edited Alpha");
    const notice = panel().querySelector("[role=status]")!;
    expect(notice.textContent).toBe(t("missions.batch.selectionChanged"));
    expect(start.getAttribute("aria-describedby")).toBe(notice.id);
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    dispatch(start, repeat);
    expect(repeat.defaultPrevented).toBe(true);

    click(start);
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!).requests).toMatchObject(
      [b, edited, c].map(({ id, revision }) => ({ id, revision })),
    );
    await flushAsync();
    if (mode === "sequential") {
      act(() => upsertMissionSummaries([{ ...b, state: "completed", revision: "8" }]));
      await flushAsync();
    }
    expect(control.mock.calls.map(([p]) => [p.mission_id, p.expected_revision])).toEqual(
      (mode === "parallel" ? [b, edited, c] : [b, edited]).map(m => [m.id, m.revision]),
    );
  } finally { dispose(); }
});

it("전체 목록에서 빠진 초안이 요약 캐시에 남아도 이전 선택으로 묶음을 시작하지 않는다", async () => {
  const { a, b, c, client, listApi, start, panel, control, dispose } = await setup(true);
  try {
    setValue(panel().querySelector("select")!, "parallel");
    listApi.mockResolvedValue({ items: [b, c], next_cursor: null });
    const items = await listAllMissions(client, false);
    listApi.mockClear();
    act(() => { upsertMissionSummaries(items); start.click(); });
    expect(useMissionStore.getState().missions[a.id]).toBeDefined();
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    expect(control).not.toHaveBeenCalled();
    expect(listApi).not.toHaveBeenCalled();
    expect(panel().querySelectorAll("input:checked")).toHaveLength(2);
    expect(panel().textContent).toContain(t("missions.batch.selectionChanged"));
    expect(panel().textContent).toContain(t("missions.batch.selectionReduced", { count: 2 }));
    click(panel().querySelector("button.primary"));
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id, c.id]);
    await flushAsync();
  } finally { dispose(); }
});

it.each(["묶음 시작", "순서 변경", "목록 전환"])("한 번의 렌더 전에 사라졌다 돌아온 초안은 %s 때 다시 선택하지 않는다", async action => {
  const { a, b, c, client, listApi, start, panel, ui, control, dispose } = await setup(true);
  try {
    click(panel().querySelector("[data-batch-selected-only]"));
    const up = panel().querySelectorAll<HTMLButtonElement>("[data-batch-move=up]")[2];
    const toggle = ui.container.querySelector<HTMLButtonElement>("[data-testid=toggle-fleet]")!;
    listApi.mockResolvedValueOnce({ items: [c, b], next_cursor: null })
      .mockResolvedValueOnce({ items: [a, b, c], next_cursor: null });
    const missing = await listAllMissions(client, false);
    const restored = await listAllMissions(client, false);
    listApi.mockClear();
    act(() => {
      upsertMissionSummaries(missing);
      upsertMissionSummaries(restored);
      if (action === "목록 전환") toggle.click();
      else if (action === "순서 변경") up.click();
      else start.click();
    });
    if (action === "목록 전환") {
      expect(panel()).toBeNull();
      click(toggle);
    } else {
      expect(panel().textContent).toContain(t("missions.batch.selectionChanged"));
    }
    expect(control).not.toHaveBeenCalled();
    expect(listApi).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    expect(panel().textContent).toContain(t("missions.batch.selectionReduced", { count: 2 }));
    expect([...panel().querySelectorAll("label")].map(row => row.textContent)).toEqual([
      expect.stringContaining("1. Beta"), expect.stringContaining("2. Gamma"),
    ]);
    setValue(panel().querySelector("select")!, "parallel");
    click(panel().querySelector("button.primary"));
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id, c.id]);
    await flushAsync();
  } finally { dispose(); }
});

it("상세 복귀 중 여러 전체 목록에서 번갈아 빠진 초안은 늦은 최초 응답으로 복원하지 않는다", async () => {
  const { a, b, c, client, listApi, list, panel, ui, control, dispose } = await setup(true);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  try {
    click(panel().querySelector("[data-batch-selected-only]"));
    click(ui.container.querySelector('.mission-fleet-grid [data-mission-id="a"]'));
    ui.rerender(<section />);
    await flushAsync();
    useWorkbenchStore.setState({ modal: null });
    openMissionFleet();
    listApi.mockImplementationOnce(async () => {
      await pending;
      return { items: [a, b, c], next_cursor: null };
    });
    ui.rerender(list);
    expect(panel()).toBeNull();
    const updates: Mission[][] = [];
    for (const items of [[b, c], [a, b], [a, b, c]]) {
      listApi.mockResolvedValueOnce({ items, next_cursor: null });
      updates.push(await listAllMissions(client, false));
    }
    act(() => { for (const items of updates) upsertMissionSummaries(items); });
    await act(async () => finish());
    await flushAsync();
    expect(panel().querySelectorAll("label")).toHaveLength(1);
    expect(panel().querySelector("label")?.textContent).toContain("1. Beta");
    expect(panel().textContent).toContain(t("missions.batch.selectionReduced", { count: 1 }));
    expect(panel().querySelector<HTMLButtonElement>("button.primary")?.disabled).toBe(false);
    expect(control).not.toHaveBeenCalled();
  } finally { finish(); dispose(); }
});

it("선택하지 않은 초안만 갱신되면 다시 누르지 않아도 선택한 순서대로 시작한다", async () => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    click(panel().querySelectorAll<HTMLInputElement>("input")[2]);
    setValue(panel().querySelector("select")!, "parallel");
    act(() => { upsertMissionSummaries([{ ...c, revision: "7" }]); start.click(); });
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id, a.id]);
    await flushAsync();
  } finally { dispose(); }
});

it("결과 밖 선택 해제 직전에 같은 버전의 새 제목이 검색에 일치하면 다시 누를 때 최신 결과 밖의 초안만 해제한다", async () => {
  const { a, ui, panel, start, control, dispose } = await setup(true);
  try {
    setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "Beta");
    const remove = panel().querySelector<HTMLButtonElement>("[data-deselect-outside]")!;
    remove.focus();
    act(() => {
      upsertMissionSummaries([{ ...a, title: "Beta Alpha" }]);
      remove.click();
    });
    expect(panel().querySelectorAll("input:checked")).toHaveLength(3);
    expect(document.activeElement).toBe(remove);
    const [changed, outside] = panel().querySelectorAll("[role=status]");
    expect(changed.textContent).toBe(t("missions.batch.selectionChanged"));
    expect(outside.textContent).toBe(t("missions.batch.outsideResults", { count: 1 }));
    expect(remove.getAttribute("aria-describedby")?.split(" ")).toContain(changed.id);
    expect(start.getAttribute("aria-describedby")?.split(" ")).toContain(changed.id);
    click(remove);
    const labels = [...panel().querySelectorAll("input:checked")].map(box => box.closest("label")?.textContent);
    expect(labels).toHaveLength(2);
    expect(labels).toContainEqual(expect.stringContaining("2. Beta Alpha"));
    expect(labels).toContainEqual(expect.stringContaining("1. Beta"));
    expect(panel().querySelector("[role=status]")).toBeNull();
    expect(start.hasAttribute("aria-describedby")).toBe(false);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("재등록 후 목록을 다시 받기까지 시작을 막고 선택 순서와 최신 초안 버전을 사용한다", async () => {
  const { a, b, start, panel, client, control, listApi, dispose } = await setup();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  try {
    setValue(panel().querySelector("select")!, "parallel");
    listApi.mockImplementationOnce(async () => {
      await pending;
      return { items: [a, { ...b, revision: "7" }], next_cursor: null };
    });
    act(() => { setMissionClient(null); setMissionClient(client); });
    expect(start.disabled).toBe(true);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(2);
    click(start);
    expect(control).not.toHaveBeenCalled();
    await act(async () => finish());
    await flushAsync();
    expect(start.disabled).toBe(false);
    click(start);
    await flushAsync();
    expect(control.mock.calls.map(([request]) => [request.mission_id, request.expected_revision]))
      .toEqual([[b.id, "7"], [a.id, a.revision]]);
  } finally { finish(); dispose(); }
});

it.each(["포인터", "Space"])("묶음 시작을 %s로 누른 사이 다른 창에서 고정을 해제하면 남은 선택을 확인한 뒤에만 실행한다", async input => {
  const { a, b, c, start, panel, ui, control, dispose } = await setup(true);
  const key = "iyagi.fleet.pins.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  const pins = (ids: string[]) => {
    localStorage.setItem(key, JSON.stringify(ids));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
  };
  try {
    pins([a.id, b.id, c.id]);
    click(ui.container.querySelector("[data-testid=fleet-pinned-only]"));
    setValue(panel().querySelector("select")!, "parallel");
    act(() => start.focus());
    if (input === "Space") pressKey(start, " ");
    else dispatch(start, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    pins([b.id, c.id]);
    expect(start.textContent).toBe(t("missions.batch.start", { count: 2 }));
    if (input === "Space") {
      dispatch(start, new KeyboardEvent("keyup", { bubbles: true, key: " " }));
      click(start);
    } else {
      dispatch(start, new PointerEvent("pointerup", { bubbles: true, button: 0 }));
      dispatch(start, new MouseEvent("click", { bubbles: true, detail: 1 }));
      dispatch(start, new MouseEvent("click", { bubbles: true, detail: 2 }));
    }
    expect(control).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    expect(document.activeElement).toBe(start);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(2);
    const notices = [...panel().querySelectorAll("[role=status]")];
    expect(notices.map(n => n.textContent)).toEqual([
      t("missions.batch.selectionChanged"), t("missions.batch.selectionReduced", { count: 2 }),
    ]);
    expect(start.getAttribute("aria-describedby")).toBe(notices.map(n => n.id).join(" "));
    click(start);
    await flushAsync();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id, c.id]);
  } finally {
    dispose();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it.each(["선택한 초안", "선택 밖 초안", "실행 순서", "실행 방식"])("묶음 시작을 누른 사이 %s 변경 시 실행 대상과 순서를 대조한다", async change => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    click(panel().querySelectorAll("input")[2]);
    click(panel().querySelector("[data-batch-selected-only]"));
    dispatch(start, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    if (change === "실행 순서") click(panel().querySelectorAll("[data-batch-move=up]")[1]);
    else if (change === "실행 방식") setValue(panel().querySelector("select")!, "parallel");
    else {
      const edited = change === "선택한 초안" ? a : c;
      act(() => upsertMissionSummaries([{ ...edited, title: "Updated" }]));
    }
    dispatch(start, new PointerEvent("pointerup", { bubbles: true, button: 0 }));
    dispatch(start, new MouseEvent("click", { bubbles: true, detail: 1 }));
    if (change !== "선택 밖 초안") {
      expect(control).not.toHaveBeenCalled();
      expect(localStorage.getItem(BATCH_KEY)).toBeNull();
      expect(panel().textContent).toContain(t("missions.batch.selectionChanged"));
      click(start);
    }
    const order = change === "실행 순서" ? [a.id, b.id] : [b.id, a.id];
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!).requests).toMatchObject(order.map(id => ({ id })));
    await flushAsync();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual(change === "실행 방식" ? order : order.slice(0, 1));
  } finally { dispose(); }
});

it("검색 결과 밖 초안 수가 같아도 다른 창에서 그룹 구성이 바뀌면 새 대상을 확인하기 전까지 선택을 유지한다", async () => {
  const { a, b, c, panel, ui, control, dispose } = await setup(true);
  const key = "iyagi.missionGroups.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  const group = (members: string[]) => {
    localStorage.setItem(key, JSON.stringify([{ id: "release", name: "Release", members }]));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
  };
  try {
    group([a.id, b.id]);
    setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "Release");
    const remove = panel().querySelector<HTMLButtonElement>("[data-deselect-outside]")!;
    act(() => remove.focus());
    pressKey(remove, " ");
    group([b.id, c.id]);
    dispatch(remove, new KeyboardEvent("keyup", { bubbles: true, key: " " }));
    click(remove);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(3);
    expect(document.activeElement).toBe(remove);
    expect(panel().textContent).toContain(t("missions.batch.selectionChanged"));
    click(remove);
    expect([...panel().querySelectorAll("input:checked")].map(box => box.closest("label")?.textContent))
      .toEqual([expect.stringContaining("1. Beta"), expect.stringContaining("2. Gamma")]);
    expect(control).not.toHaveBeenCalled();
  } finally {
    dispose();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it("고정 필터를 해제해도 제외된 초안을 다시 선택하지 않고 남은 순서대로만 시작한다", async () => {
  const { b, c, start, panel, ui, control, dispose } = await setup(true);
  const key = "iyagi.fleet.pins.v1." + loadedProjectId();
  const previous = localStorage.getItem(key);
  try {
    localStorage.setItem(key, JSON.stringify([c.id, b.id]));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pinned-only]")!;
    filter.focus();
    click(filter);
    expect(document.activeElement).toBe(filter);
    expect(panel().querySelectorAll("input")).toHaveLength(2);
    click(filter);
    expect(panel().querySelectorAll("input")).toHaveLength(3);
    const chosen = [...panel().querySelectorAll("input:checked")].map(box => box.closest("label")?.textContent);
    expect(chosen).toHaveLength(2);
    expect(chosen).toContainEqual(expect.stringContaining("1. Beta"));
    expect(chosen).toContainEqual(expect.stringContaining("2. Gamma"));
    const notice = panel().querySelector("[role=status]")!;
    expect(notice.textContent).toBe(t("missions.batch.selectionReduced", { count: 2 }));
    expect(start.getAttribute("aria-describedby")).toBe(notice.id);
    expect(start.textContent).toBe(t("missions.batch.start", { count: 2 }));
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id, c.id]);
  } finally {
    dispose();
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});

it("선택한 초안이 보관되면 같은 위치로 초점을 옮기고 복원된 초안은 직접 고른 시점에 마지막 순서로 추가한다", async () => {
  const { a, b, c, panel, start, control, dispose } = await setup(true);
  try {
    const [alpha, beta] = panel().querySelectorAll<HTMLInputElement>("input");
    alpha.focus();
    act(() => upsertMissionSummaries([{ ...a, revision: "6", archived_at: a.created_at }]));
    expect(document.activeElement).toBe(beta);
    act(() => upsertMissionSummaries([{ ...a, revision: "7" }]));
    expect(document.activeElement).toBe(beta);
    const restored = panel().querySelector<HTMLInputElement>("input")!;
    expect(restored.checked).toBe(false);
    click(restored);
    expect(restored.closest("label")?.textContent).toContain("3. Alpha");
    expect(start.hasAttribute("aria-describedby")).toBe(false);
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    expect(control.mock.calls.map(([request]) => [request.mission_id, request.expected_revision]))
      .toEqual([[b.id, b.revision], [c.id, c.revision], [a.id, "7"]]);
  } finally { dispose(); }
});

it("실시간 갱신으로 시작 버튼이 비활성화되면 선택할 수 있는 초안으로 초점을 옮긴다", async () => {
  const { a, start, panel, control, dispose } = await setup(true);
  try {
    const [, beta, gamma] = panel().querySelectorAll<HTMLInputElement>("input");
    click(beta);
    click(gamma);
    start.focus();
    act(() => upsertMissionSummaries([{ ...a, revision: "6", state: "running" }]));
    expect(start.disabled).toBe(true);
    expect(document.activeElement).toBe(beta);
    expect(panel().querySelector("[role=status]")?.textContent).toBe(t("missions.batch.selectionReduced", { count: 0 }));
    click(beta);
    expect(start.disabled).toBe(false);
    expect(panel().querySelector("[role=status]")).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("초안이 모두 빠져 묶음 도구가 사라지면 검색창으로 돌아가고 시작 요청을 보내지 않는다", async () => {
  const { a, b, start, panel, ui, control, dispose } = await setup();
  try {
    start.focus();
    act(() => upsertMissionSummaries([a, b].map(m => ({ ...m, revision: "6", state: "running" as const }))));
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("관제 병렬 실행은 첫 응답을 기다리지 않고 초안별로 요청하고 일부 실패를 구분한다", async () => {
  const { start, panel, control, b, dispose } = await setup();
  try {
    let release!: () => void;
    control.mockImplementationOnce(async params => {
      await new Promise<void>(resolve => { release = resolve; });
      return { mission_id: params.mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    }).mockRejectedValueOnce(new Error("offline"));
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    expect(panel().querySelector("[data-remove-queued]")).toBeNull();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual(["b", "a"]);
    expect(new Set(control.mock.calls.map(([p]) => p.request_id)).size).toBe(2);
    for (const [params] of control.mock.calls) expect(params).toMatchObject({ action: "start", expected_revision: "5" });
    await flushAsync();
    expect(panel().textContent).toContain(t("missions.batch.sending"));
    expect(panel().querySelector("[role=alert]")).not.toBeNull();
    await act(async () => release());
    act(() => upsertMissionSummaries([{ ...b, revision: "6", state: "running" }]));
    expect(panel().querySelector("li")?.textContent).toContain(t("missions.missionState.running"));
    click(panel().querySelector("li button"));
    expect(selectActiveTab(useWorkbenchStore.getState())).toMatchObject({ missionId: "b" });
  } finally { dispose(); }
});

it.each(["묶음에서 열기", "카드에서 열기", "검색 결과 없음", "복구 결과", "대기 제외", "다른 대기 제외", "관제 버튼"] as const)(
  "상세에서 관제로 돌아오면 출발한 위치에 맞춰 초점과 스크롤을 한 번만 복원한다 · %s", async mode => {
    const { a, b, c, start, panel, ui, control, dispose } = await setup(true);
    const position = vi.spyOn(window.history, "state", "get").mockReturnValue({ iyagiPosition: 8 });
    const list = <div role="dialog"><MissionList onClose={useWorkbenchStore.getState().closeModal} /></div>;
    const dialog = () => ui.container.querySelector<HTMLElement>('[role="dialog"]')!;
    const search = () => dialog().querySelector<HTMLInputElement>(".mission-list-search")!;
    const origin = () => panel().querySelector<HTMLButtonElement>('[data-batch-mission="a"]');
    const card = () => dialog().querySelector<HTMLButtonElement>('.mission-fleet-grid [data-mission-id="a"]');
    const queue = () => panel().querySelector("ol")!;
    try {
      if (mode === "복구 결과") {
        localStorage.setItem(BATCH_KEY, JSON.stringify(newBatch([b, a], "parallel")));
        await act(async () => { await restoreMissionBatch(); });
      } else {
        click(start);
        await flushAsync();
      }
      ui.rerender(list);
      await flushAsync();
      if (mode === "검색 결과 없음") setValue(search(), "no-matching-missions");
      if (mode === "카드에서 열기") origin()!.focus();
      const opener = mode === "카드에서 열기" ? card() : origin();
      opener!.focus();
      queue().scrollTop = 96;
      dialog().scrollTop = 230;
      click(opener);
      const detail = useWorkbenchStore.getState();
      expect(detail.tabs.find(tab => tab.id === detail.activeTabId)).toMatchObject({ missionId: a.id });
      ui.rerender(<section />);
      if (mode === "대기 제외") useMissionBatch.getState().batch!.removeWaiting(a.id);
      if (mode === "다른 대기 제외") useMissionBatch.getState().batch!.removeWaiting(c.id);
      if (mode === "관제 버튼") openMissionFleet();
      else {
        useWorkbenchStore.setState({ activeTabId: detail.tabs.find(tab => tab.kind === "fleet")!.id });
        restoreMissionList(detail, 8);
      }
      expect(selectActiveTab(useWorkbenchStore.getState())?.kind).toBe("fleet");
      ui.rerender(list);
      await flushAsync();
      if (mode === "검색 결과 없음") expect(search().value).toBe("no-matching-missions");
      if (mode === "대기 제외") {
        expect(origin()).toBeNull();
        expect(card()).not.toBeNull();
        expect(document.activeElement).toBe(search());
        expect(queue().scrollTop).toBe(0);
      } else if (mode === "카드에서 열기") {
        expect(origin()).not.toBeNull();
        expect(document.activeElement).toBe(card());
        expect(queue().scrollTop).toBe(96);
        expect(dialog().scrollTop).toBe(230);
      } else {
        expect(document.activeElement).toBe(mode === "관제 버튼" ? search() : origin());
        expect(queue().scrollTop).toBe(mode === "다른 대기 제외" ? 0 : 96);
        expect(dialog().scrollTop).toBe(230);
      }
      if (mode === "카드에서 열기" || mode === "관제 버튼") {
        click(panel().querySelector("button[data-batch-state=waiting]"));
        expect(document.activeElement).toBe(panel().querySelector('[data-batch-mission="c"]'));
      }
      search().focus();
      queue().scrollTop = 12;
      act(() => upsertMissionSummaries([{ ...b, state: "running", revision: "7" }]));
      expect(document.activeElement).toBe(search());
      expect(queue().scrollTop).toBe(12);
      expect(control).toHaveBeenCalledTimes(mode === "복구 결과" ? 0 : 1);
    } finally { position.mockRestore(); dispose(); }
  },
);

it.each(["순차 복구", "기록 교체", "연결 교체", "행 누락"] as const)(
  "복구 상세에서 돌아올 때 같은 연결과 기록에 남아 있는 작업만 초점과 두 스크롤을 복원한다 · %s", async mode => {
    const { a, b, c, panel, ui, listApi, client, control, dispose } = await setup(true);
    const position = vi.spyOn(window.history, "state", "get").mockReturnValue({ iyagiPosition: 8 });
    const list = <div role="dialog"><MissionList onClose={useWorkbenchStore.getState().closeModal} /></div>;
    const dialog = () => ui.container.querySelector<HTMLElement>('[role="dialog"]')!;
    const origin = () => panel().querySelector<HTMLButtonElement>('[data-batch-mission="a"]');
    const queue = () => panel().querySelector("ol")!;
    try {
      const sequential = mode === "순차 복구";
      const record = () => JSON.stringify(sequential
        ? { ...newBatch([b, a, c], "sequential"), through: 0 } : newBatch([b, a, c], "parallel"));
      localStorage.setItem(BATCH_KEY, record());
      if (sequential) listApi.mockResolvedValue({ items: [
        { ...b, state: "completed", revision: "7" }, { ...a, revision: "6" }, c,
      ], next_cursor: null });
      await act(async () => { await restoreMissionBatch(); });
      ui.rerender(list);
      await flushAsync();
      origin()!.focus();
      queue().scrollTop = 96;
      dialog().scrollTop = 230;
      click(origin());
      const detail = useWorkbenchStore.getState();
      expect(detail.tabs.find(tab => tab.id === detail.activeTabId)).toMatchObject({ missionId: a.id });
      ui.rerender(<section />);
      if (mode === "기록 교체") {
        localStorage.setItem(BATCH_KEY, record());
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key: BATCH_KEY })); });
        expect(useMissionBatch.getState().recovery?.reason).toBe("replaced");
        await act(async () => { await restoreMissionBatch(useMissionBatch.getState().recovery!); });
      } else if (mode === "연결 교체") {
        act(() => { setMissionClient(null); setMissionClient(client); });
        await act(async () => { await restoreMissionBatch(); });
      } else if (mode === "행 누락") {
        listApi.mockResolvedValue({ items: [b, c], next_cursor: null });
        await act(async () => { await useMissionStore.getState().refreshSummaries(); });
      }
      useWorkbenchStore.setState({ activeTabId: detail.tabs.find(tab => tab.kind === "fleet")!.id });
      restoreMissionList(detail, 8);
      expect(selectActiveTab(useWorkbenchStore.getState())?.kind).toBe("fleet");
      ui.rerender(list);
      await flushAsync();
      if (mode === "행 누락") expect(origin()).toBeNull();
      else expect(origin()).not.toBeNull();
      expect(document.activeElement).toBe(sequential ? origin() : dialog().querySelector(".mission-list-search"));
      expect(queue().scrollTop).toBe(sequential ? 96 : 0);
      expect(dialog().scrollTop).toBe(sequential ? 230 : 0);
      expect(control).not.toHaveBeenCalled();
    } finally { position.mockRestore(); dispose(); }
  },
);

it.each(["병렬 결과", "교체 기록"])("작업 목록을 거쳐 돌아오면 %s 스크롤을 한 번만 복원한다", async mode => {
  const { a, b, c, start, panel, ui, control, dispose } = await setup(true);
  const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
  const queue = () => panel().querySelector("ol")!;
  try {
    localStorage.setItem(BATCH_KEY, JSON.stringify(newBatch([b, a, c], "parallel")));
    if (mode === "교체 기록") click(start);
    else await act(async () => { await restoreMissionBatch(); });
    expect(useMissionBatch.getState().recovery?.reason).toBe(mode === "교체 기록" ? "replaced" : "parallelUnknown");
    queue().scrollTop = 96;
    toggle();
    expect(panel()).toBeNull();
    toggle();
    expect(queue().scrollTop).toBe(96);
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
    queue().scrollTop = 12;
    act(() => upsertMissionSummaries([{ ...a, revision: "6" }]));
    expect(queue().scrollTop).toBe(12);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("AI 오피스에서 복귀하면 열어 둔 상세와 별개로 묶음에서 살펴보던 행부터 조치 탐색을 이어간다", async () => {
  const { a, b, c, start, panel, ui, list, control, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    act(() => upsertMissionSummaries([{ ...a, revision: "6" }, { ...c, revision: "6" }]));
    click(panel().querySelector("[data-batch-next-attention]"));
    expect(document.activeElement).toBe(panel().querySelector('[data-batch-mission="a"]'));
    panel().querySelector("ol")!.scrollTop = 96;
    click(ui.container.querySelector('[data-space-id="b"]'));
    click(ui.container.querySelector(".fleet-inspector-actions button:nth-of-type(2)"));
    expect(selectActiveTab(useWorkbenchStore.getState())).toMatchObject({ kind: "ai-office", missionId: b.id });
    ui.rerender(<section />);
    openMissionFleet();
    ui.rerender(list);
    await flushAsync();
    expect(ui.container.querySelector('[data-space-id="b"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(panel().querySelector("ol")!.scrollTop).toBe(96);
    expect(document.activeElement).not.toBe(panel().querySelector('[data-batch-mission="a"]'));
    click(panel().querySelector("[data-batch-next-attention]"));
    expect(document.activeElement).toBe(panel().querySelector('[data-batch-mission="c"]'));
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id]);
  } finally { dispose(); }
});

it.each(["상태", "조치"])("작업 목록에서 시작 응답이 도착해도 묶음 스크롤과 %s 탐색 위치를 한 번만 복원한다", async mode => {
  const { a, b, c, start, panel, ui, control, dispose } = await setup(true);
  const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
  const queue = () => panel().querySelector("ol")!;
  const waiting = () => panel().querySelector("button[data-batch-state=waiting]");
  try {
    click(start);
    click(waiting());
    expect(document.activeElement).toBe(panel().querySelector('[data-batch-mission="a"]'));
    queue().scrollTop = 96;
    toggle();
    expect(panel()).toBeNull();
    await flushAsync();
    if (mode === "조치") act(() => upsertMissionSummaries([{ ...a, revision: "6" }, { ...c, revision: "6" }]));
    const saved = localStorage.getItem(BATCH_KEY);
    toggle();
    const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
    expect(document.activeElement).toBe(search);
    expect(queue().scrollTop).toBe(96);
    queue().scrollTop = 12;
    act(() => upsertMissionSummaries([{ ...b, state: "running", revision: "7" }]));
    expect(document.activeElement).toBe(search);
    expect(queue().scrollTop).toBe(12);
    click(mode === "조치" ? panel().querySelector("[data-batch-next-attention]") : waiting());
    expect(document.activeElement).toBe(panel().querySelector('[data-batch-mission="c"]'));
    expect(localStorage.getItem(BATCH_KEY)).toBe(saved);
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id]);
  } finally { dispose(); }
});

it("목록을 보는 동안 대기 작업을 제외하면 줄어든 묶음에 이전 스크롤을 적용하지 않는다", async () => {
  const { a, b, start, panel, ui, control, dispose } = await setup(true);
  const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
  try {
    click(start);
    await flushAsync();
    act(() => panel().querySelector<HTMLButtonElement>('[data-remove-queued="a"]')!.focus());
    panel().querySelector("ol")!.scrollTop = 96;
    toggle();
    act(() => useMissionBatch.getState().batch!.removeWaiting(a.id));
    toggle();
    expect(panel().querySelector('[data-batch-mission="a"]')).toBeNull();
    expect(panel().querySelector("ol")!.scrollTop).toBe(0);
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
    click(panel().querySelector("button[data-batch-state=waiting]"));
    expect(document.activeElement).toBe(panel().querySelector('[data-batch-mission="c"]'));
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id]);
  } finally { dispose(); }
});

it.each(["작업 목록", "작업 상세"])("%s에서 같은 초안으로 새 묶음을 시작해도 이전 스크롤과 조치 탐색 위치를 넘기지 않는다", async route => {
  const { a, b, c, start, panel, ui, control, dispose } = await setup(true);
  const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
  const list = <div role="dialog"><MissionList onClose={useWorkbenchStore.getState().closeModal} /></div>;
  try {
    control.mockRejectedValue(new Error("timeout"));
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    if (route === "작업 상세") {
      ui.rerender(list);
      await flushAsync();
    }
    act(() => panel().querySelector<HTMLButtonElement>('[data-batch-mission="a"]')!.focus());
    panel().querySelector("ol")!.scrollTop = 96;
    if (route === "작업 상세") {
      ui.container.querySelector<HTMLElement>('[role="dialog"]')!.scrollTop = 230;
      click(panel().querySelector('[data-batch-mission="a"]'));
      ui.rerender(<section />);
    } else toggle();
    act(() => {
      useMissionBatch.getState().batch!.dismiss();
      startMissionBatch([b, a, c], "parallel");
    });
    await flushAsync();
    if (route === "작업 상세") {
      openMissionFleet();
      ui.rerender(list);
      await flushAsync();
      expect(ui.container.querySelector('[role="dialog"]')?.scrollTop).toBe(0);
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
    } else toggle();
    expect(panel().querySelector("ol")!.scrollTop).toBe(0);
    click(panel().querySelector("[data-batch-next-attention]"));
    expect(document.activeElement).toBe(panel().querySelector('[data-batch-mission="b"]'));
    expect(control).toHaveBeenCalledTimes(6);
  } finally { dispose(); }
});

it("묶음 상태 막대는 작업을 한 번씩만 세고 개수 버튼은 같은 상태의 작업만 순환한다", async () => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    act(() => upsertMissionSummaries([
      { ...b, state: "running", revision: "7", open_decision_count: 1 },
      { ...a, state: "completed", revision: "7" },
      { ...c, state: "running", revision: "7" },
    ]));
    const distribution = () => [...panel().querySelectorAll<HTMLElement>(".mission-batch-distribution span")]
      .map(segment => [segment.dataset.batchState, Number(segment.style.flexGrow)]);
    const jump = (state: string) => panel().querySelector<HTMLButtonElement>(`button[data-batch-state="${state}"]`)!;
    const [first, second, last] = panel().querySelectorAll("[data-batch-mission]");
    const summary = panel().querySelector("[role=status]")!;
    expect(distribution()).toEqual([["completed", 1], ["running", 2]]);
    expect(summary.textContent).toContain(t("missions.batch.attentionCount", { count: 1 }));
    const running = jump("running");
    const label = t("missions.batch.stateCount", { state: t("missions.missionState.running"), count: 2 });
    expect(running.textContent).toBe(label);
    expect(running.getAttribute("aria-label")).toBe(t("missions.batch.jumpState", { label }));
    expect(running.getAttribute("aria-controls")).toBe(panel().querySelector("ol")?.id);
    click(running);
    expect(document.activeElement).toBe(first);
    click(running);
    expect(document.activeElement).toBe(last);
    click(running);
    expect(document.activeElement).toBe(first);
    act(() => upsertMissionSummaries([{ ...b, state: "failed", revision: "8" }]));
    expect(distribution()).toEqual([["completed", 1], ["running", 1], ["failed", 1]]);
    click(running);
    expect(document.activeElement).toBe(last);
    click(jump("completed"));
    expect(document.activeElement).toBe(second);
    click(jump("failed"));
    expect(document.activeElement).toBe(first);
    expect(panel().querySelectorAll("[data-batch-mission]")).toHaveLength(3);
    expect(useWorkbenchStore.getState().tabs.filter(tab => tab.kind === "mission")).toHaveLength(0);
    expect(control).toHaveBeenCalledTimes(3);
  } finally { dispose(); }
});

it.each(["상태 버튼", "검색창"])("실시간 완료로 상태 버튼이 사라지면 사라진 초점만 진행 요약으로 돌린다 · %s", async focus => {
  const { a, b, start, panel, ui, control, dispose } = await setup();
  try {
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    act(() => upsertMissionSummaries([
      { ...b, state: "running", revision: "7" }, { ...a, state: "completed", revision: "7" },
    ]));
    const running = panel().querySelector<HTMLButtonElement>("button[data-batch-state=running]")!;
    const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
    act(() => running.focus());
    if (focus === "검색창") act(() => search.focus());
    act(() => upsertMissionSummaries([{ ...b, state: "completed", revision: "8" }]));
    expect(running.isConnected).toBe(false);
    expect(document.activeElement).toBe(focus === "검색창" ? search : panel().querySelector("[role=status]"));
    expect(panel().querySelectorAll("button[data-batch-state]")).toHaveLength(1);
    expect(panel().querySelector("button[data-batch-state=completed]")?.textContent)
      .toBe(t("missions.batch.stateCount", { state: t("missions.missionState.completed"), count: 2 }));
    expect(control).toHaveBeenCalledTimes(2);
  } finally { dispose(); }
});

it("묶음에서 종료된 작업의 이전 단계와 결정을 숨기고 조치가 필요한 행만 순환한다", async () => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    act(() => upsertMissionSummaries([
      { ...b, state: "completed", revision: "7", phase: "awaiting_acceptance", open_decision_count: 3 },
      { ...a, state: "running", revision: "7", open_decision_count: 2 },
      { ...c, state: "running", revision: "7", phase: "awaiting_acceptance" },
    ]));
    const [done, decision, review] = panel().querySelectorAll<HTMLButtonElement>("[data-batch-mission]");
    const next = panel().querySelector<HTMLButtonElement>("[data-batch-next-attention]")!;
    const previous = panel().querySelector<HTMLButtonElement>("[data-batch-prev-attention]")!;
    const count = () => panel().querySelector(".mission-batch-attention-nav strong")?.textContent;
    expect(count()).toBe(t("missions.batch.attentionCount", { count: 2 }));
    expect(next.getAttribute("aria-label")).toBe(t("missions.batch.nextAttention", { count: 2 }));
    expect(previous.getAttribute("aria-label")).toBe(t("missions.batch.previousAttention", { count: 2 }));
    expect(previous.getAttribute("aria-controls")).toBe(panel().querySelector("ol")?.id);
    expect(next.getAttribute("aria-controls")).toBe(panel().querySelector("ol")?.id);
    expect(done.closest("li")?.textContent).not.toContain(t("missions.phase.awaitingAcceptance"));
    expect(done.closest("li")?.textContent).not.toContain(t("missions.team.decisionCount", { count: 3 }));
    expect(decision.closest("li")?.textContent).toContain(t("missions.team.decisionCount", { count: 2 }));
    expect(review.closest("li")?.textContent).toContain(t("missions.phase.awaitingAcceptance"));
    click(next);
    expect(document.activeElement).toBe(decision);
    click(next);
    expect(document.activeElement).toBe(review);
    click(next);
    expect(document.activeElement).toBe(decision);
    act(() => upsertMissionSummaries([{ ...a, state: "running", revision: "8" }]));
    expect(document.activeElement).toBe(decision);
    expect(previous.isConnected).toBe(false);
    expect(count()).toBe(t("missions.batch.attentionCount", { count: 1 }));
    expect(next.getAttribute("aria-label")).toBe(t("missions.batch.nextAttention", { count: 1 }));
    click(next);
    expect(document.activeElement).toBe(review);
    act(() => next.focus());
    act(() => upsertMissionSummaries([{ ...c, state: "completed", revision: "8" }]));
    expect(panel().querySelector("[data-batch-next-attention]")).toBeNull();
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    expect(review.getAttribute("aria-keyshortcuts")).toBe("ArrowUp ArrowDown Home End");
    expect(useWorkbenchStore.getState().tabs.filter(tab => tab.kind === "mission")).toHaveLength(0);
    expect(control).toHaveBeenCalledTimes(3);
  } finally { dispose(); }
});

it("묶음 오류 안내를 읽은 행부터 조치 항목을 앞뒤로 순환하고 실행이 확인된 오류 설명은 분리한다", async () => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    control.mockRejectedValueOnce({ code: "AUTH_REQUIRED", message: "login expired" });
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    act(() => upsertMissionSummaries([
      { ...a, state: "running", revision: "7", open_decision_count: 1 },
      { ...c, state: "failed", revision: "7", failure_code: "MODEL_UNAVAILABLE" },
    ]));
    const [error, decision, failed] = panel().querySelectorAll<HTMLButtonElement>("[data-batch-mission]");
    const previous = panel().querySelector<HTMLButtonElement>("[data-batch-prev-attention]")!;
    const next = panel().querySelector<HTMLButtonElement>("[data-batch-next-attention]")!;
    const row = error.closest("li")!;
    const message = row.querySelector("[data-testid=mission-error-message]")!;
    const errorId = message.id;
    expect(errorId).not.toBe("");
    expect(message.textContent).toBe(t("missions.error.code.authRequired"));
    expect(error.getAttribute("aria-describedby")?.split(" ")).toContain(errorId);
    click(previous);
    expect(document.activeElement).toBe(failed);
    act(() => row.querySelector<HTMLButtonElement>("[data-action=login]")!.focus());
    click(next);
    expect(document.activeElement).toBe(decision);
    act(() => row.querySelector<HTMLElement>("summary")!.focus());
    click(previous);
    expect(document.activeElement).toBe(failed);
    click(next);
    expect(document.activeElement).toBe(error);
    act(() => upsertMissionSummaries([{ ...b, revision: "7", state: "running" }]));
    expect(document.getElementById(errorId)).toBeNull();
    expect(error.getAttribute("aria-describedby")?.split(" ")).not.toContain(errorId);
    expect(row.textContent).toContain(t("missions.batch.confirmedAfterError"));
    click(previous);
    expect(document.activeElement).toBe(failed);
    act(() => upsertMissionSummaries([{ ...c, state: "failed", revision: "8", failure_code: "INTERNAL" }]));
    expect(failed.closest("li")?.textContent).toContain(t("missions.detail.internalFailure"));
    expect(failed.closest("li")?.textContent).not.toContain(t("missions.error.code.internal"));
    expect(control).toHaveBeenCalledTimes(3);
    expect(useWorkbenchStore.getState().tabs.filter(tab => tab.kind === "mission")).toHaveLength(0);
  } finally { dispose(); }
});

it("대기 제외 버튼에서 Alt와 방향키로 변경된 초안만 순환하고 실행 순서와 대기열을 유지한다", async () => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    const saved = localStorage.getItem(BATCH_KEY);
    act(() => upsertMissionSummaries([{ ...a, revision: "6" }, { ...c, revision: "6" }]));
    const [first, second, last] = panel().querySelectorAll<HTMLButtonElement>("[data-batch-mission]");
    const remove = panel().querySelector<HTMLButtonElement>('[data-remove-queued="a"]')!;
    const sendKey = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, altKey: true, ...options });
      dispatch(document.activeElement!, event);
      return event.defaultPrevented;
    };
    act(() => first.focus());
    act(() => remove.focus());
    expect(sendKey("ArrowDown", { isComposing: true })).toBe(false);
    expect(sendKey("ArrowDown", { shiftKey: true })).toBe(false);
    expect(sendKey("ArrowDown", { repeat: true })).toBe(true);
    expect(document.activeElement).toBe(remove);
    expect(sendKey("ArrowDown")).toBe(true);
    expect(document.activeElement).toBe(last);
    expect(last.getAttribute("aria-keyshortcuts")).toContain("Alt+ArrowUp Alt+ArrowDown");
    sendKey("ArrowDown");
    expect(document.activeElement).toBe(second);
    sendKey("ArrowUp");
    expect(document.activeElement).toBe(last);
    expect(localStorage.getItem(BATCH_KEY)).toBe(saved);
    expect(panel().querySelectorAll("[data-remove-queued]")).toHaveLength(2);
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id]);
    expect(useWorkbenchStore.getState().tabs.filter(tab => tab.kind === "mission")).toHaveLength(0);
  } finally { dispose(); }
});

it("순차 대기 변경 경고로 이동하고 방향키로 작업만 탐색해도 대기열은 유지된다", async () => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    act(() => upsertMissionSummaries([{ ...a, revision: "6" }]));
    const [first, changed, last] = panel().querySelectorAll<HTMLButtonElement>("[data-batch-mission]");
    click(panel().querySelector("[data-batch-next-attention]"));
    expect(document.activeElement).toBe(changed);
    expect(changed.getAttribute("aria-describedby")?.split(" ")).toContain(changed.closest("li")!.querySelector("[role=alert]")!.id);
    pressKey(changed, "ArrowDown", { isComposing: true });
    pressKey(changed, "Home", { ctrlKey: true });
    expect(document.activeElement).toBe(changed);
    pressKey(changed, "ArrowDown");
    expect(document.activeElement).toBe(last);
    pressKey(last, "Home");
    expect(document.activeElement).toBe(first);
    pressKey(first, "End");
    expect(document.activeElement).toBe(last);
    pressKey(last, "ArrowUp");
    expect(document.activeElement).toBe(changed);
    expect([...panel().querySelectorAll<HTMLButtonElement>("[data-remove-queued]")].map(el => el.dataset.removeQueued)).toEqual([a.id, c.id]);
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id]);
  } finally { dispose(); }
});

it.each([
  { change: "삭제", before: null, after: null, reason: null },
  { change: "순차 기록으로 교체", before: "sequential", after: "sequential", reason: "replaced" },
  { change: "교체 후 삭제", before: "sequential", after: null, reason: null },
  { change: "결과 확인 중 교체", before: "original", after: "parallel", reason: "replaced" },
  { change: "손상된 기록으로 교체", before: "invalid", after: "invalid", reason: "invalid" },
] as const)(
  "다른 창이 기록을 변경해도 병렬 결과와 늦은 응답을 유지하고 닫을 때 최신 기록만 검토한다 · $change",
  async ({ before, after, reason }) => {
    const { a, b, start, panel, control, listApi, dispose } = await setup();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    try {
      control.mockImplementationOnce(async () => {
        await pending;
        throw new Error("start timeout");
      });
      setValue(panel().querySelector("select")!, "parallel");
      click(start);
      await flushAsync();
      listApi.mockClear();
      const summary = panel().querySelector("[role=status]")!;
      const first = panel().querySelector<HTMLButtonElement>('[data-batch-mission="b"]')!;
      act(() => first.focus());
      const records = {
        sequential: JSON.stringify({ ...newBatch([a, b], "sequential"), through: 0 }),
        parallel: JSON.stringify(newBatch([a, b], "parallel")),
        invalid: "{",
      };
      const changeRecord = (key: keyof typeof records | null) => {
        if (key === null) localStorage.removeItem(BATCH_KEY);
        else localStorage.setItem(BATCH_KEY, records[key]);
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key: BATCH_KEY })); });
      };
      if (before !== "original") changeRecord(before);

      act(() => upsertMissionSummaries([
        { ...b, state: "completed", revision: "7" },
        { ...a, state: "failed", revision: "7", failure_code: "MODEL_UNAVAILABLE" },
      ]));
      expect(useMissionBatch.getState().recovery).toBeNull();
      expect(panel().querySelector("[role=status]")).toBe(summary);
      expect(summary.textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
      expect(document.activeElement).toBe(first);
      expect(localStorage.getItem(BATCH_KEY)).toBe(before === null || before === "original" ? null : records[before]);
      await act(async () => release());
      await flushAsync();
      expect(panel().querySelector("li details pre")?.textContent).toBe("start timeout");

      if (before !== after) changeRecord(after);
      click([...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.dismiss"))!);
      const { batch, recovery } = useMissionBatch.getState();
      expect(batch).toBeNull();
      expect(localStorage.getItem(BATCH_KEY)).toBe(after === null ? null : records[after]);
      if (after === null) expect(recovery).toBeNull();
      else expect(recovery).toMatchObject({ reason, raw: records[after], parallel: after === "parallel" });
      expect(control).toHaveBeenCalledTimes(2);
      expect(listApi).not.toHaveBeenCalled();
    } finally { release(); dispose(); }
  },
);

it("병렬 완료 기록을 삭제하지 못하고 같은 기록이 남으면 저장 오류를 알린다", async () => {
  const { a, b, start, panel, control, dispose } = await setup();
  const remove = vi.spyOn(localStorage, "removeItem");
  try {
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    const raw = localStorage.getItem(BATCH_KEY);
    expect(raw).not.toBeNull();
    remove.mockImplementationOnce(() => { throw new Error("storage unavailable"); });
    act(() => upsertMissionSummaries([
      { ...b, state: "completed", revision: "7" },
      { ...a, state: "completed", revision: "7" },
    ]));
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.restore.storage"));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(control).toHaveBeenCalledTimes(2);
  } finally { remove.mockRestore(); dispose(); }
});

it("병렬 시작 응답이 늦게 실패해도 확인된 완료 건수와 다른 작업의 실패 원인을 유지한다", async () => {
  const { a, b, start, panel, control, dispose } = await setup();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    control.mockImplementationOnce(async () => {
      await pending;
      throw new Error("start timeout");
    });
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    const dismiss = () => [...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.dismiss"))!;
    expect(dismiss().disabled).toBe(true);
    act(() => upsertMissionSummaries([
      { ...b, state: "completed", revision: "7" },
      { ...a, state: "failed", revision: "7", failure_code: "MODEL_UNAVAILABLE" },
    ]));
    expect(dismiss().disabled).toBe(false);
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    const summary = panel().querySelector("[role=status]")!;
    expect(summary.textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
    expect(summary.textContent).toContain(t("missions.batch.stateCount", { state: t("missions.missionState.failed"), count: 1 }));
    const before = summary.textContent;
    await act(async () => release());
    await flushAsync();
    expect(panel().querySelector("[role=status]")?.textContent).toBe(before);
    const [completed, failed] = panel().querySelectorAll("li");
    click(panel().querySelector("[data-batch-next-attention]"));
    expect(document.activeElement).toBe(failed.querySelector("button"));
    expect(completed.textContent).toContain(t("missions.missionState.completed"));
    expect(completed.querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.confirmedAfterError"));
    expect(completed.querySelector("details pre")?.textContent).toBe("start timeout");
    expect(completed.textContent).not.toContain(t("missions.error.code.connection"));
    const stateId = failed.querySelector("button")!.getAttribute("aria-describedby")!;
    expect(document.getElementById(stateId)?.textContent).toContain(t("missions.error.code.modelUnavailable"));
    expect(control).toHaveBeenCalledTimes(2);
  } finally { release(); dispose(); }
});

it("순차 시작 오류 후 최신 상태만 반영하고 건너뛴 작업은 완료로 집계하거나 재전송하지 않는다", async () => {
  const { a, b, start, panel, control, dispose } = await setup();
  try {
    control.mockRejectedValueOnce({ code: "AUTH_REQUIRED", message: "login expired" });
    click(start);
    await flushAsync();
    const summary = panel().querySelector("[role=status]")!;
    const count = (key: string) => t("missions.batch.stateCount", { state: t(key), count: 1 });
    expect(summary.textContent).toContain(count("missions.batch.error"));
    expect(panel().querySelector("[data-batch-attention]")?.textContent).toBe(b.title);
    expect(summary.textContent).toContain(count("missions.batch.skipped"));
    const login = panel().querySelector("[data-action=login]")!;
    expect(login.getAttribute("aria-label")).toContain(b.title);
    click(login);
    expect(panel().textContent).toContain(t("missions.error.loginHelp"));
    act(() => upsertMissionSummaries([
      { ...b, state: "running", revision: "6" },
      { ...a, state: "completed", revision: "7" },
    ]));
    expect(summary.textContent).toContain(t("missions.batch.progress", { done: 0, total: 2 }));
    expect(summary.textContent).toContain(count("missions.missionState.running"));
    expect(panel().querySelector("[data-batch-next-attention]")).toBeNull();
    expect(summary.textContent).toContain(count("missions.batch.skipped"));
    expect(panel().querySelector("[data-action=login]")).toBeNull();
    expect(panel().textContent).not.toContain(t("missions.error.loginHelp"));
    act(() => upsertMissionSummaries([{ ...b, state: "completed", revision: "7" }]));
    expect(summary.textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
    expect(control).toHaveBeenCalledTimes(1);
  } finally { dispose(); }
});

it("다른 곳에서 완료된 순차 대기 초안은 제출 전후 모두 묶음 완료 건수에서 제외한다", async () => {
  const { a, b, start, panel, control, dispose } = await setup();
  try {
    click(start);
    await flushAsync();
    act(() => upsertMissionSummaries([{ ...a, state: "completed", revision: "6" }]));
    const summary = panel().querySelector("[role=status]")!;
    expect(summary.textContent).toContain(t("missions.batch.progress", { done: 0, total: 2 }));
    expect(summary.textContent).toContain(t("missions.batch.stateCount", { state: t("missions.batch.waiting"), count: 1 }));
    expect(panel().querySelector("button[data-batch-state=completed]")).toBeNull();
    click(panel().querySelector("button[data-batch-state=waiting]"));
    expect(document.activeElement).toBe(panel().querySelector('[data-batch-mission="a"]'));
    expect(panel().querySelector("[data-remove-queued]")).not.toBeNull();
    act(() => upsertMissionSummaries([{ ...b, state: "completed", revision: "7" }]));
    await flushAsync();
    expect(summary.textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.error.stale"));
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual([b.id]);
  } finally { dispose(); }
});

it("관제 병렬 실행은 응답 순서와 무관하게 두 미션의 상태를 묶음과 카드에 함께 표시한다", async () => {
  const { a, b, start, panel, control, listApi, notify, ui, dispose } = await setup();
  try {
    let release!: () => void;
    control.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { mission_id: b.id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const check = ({ id, title }: typeof a, state: "running" | "completed" | "failed") => {
      const label = t(`missions.missionState.${state}`);
      expect(ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`)?.textContent).toContain(label);
      const row = [...panel().querySelectorAll("li")].find(li => li.querySelector("button")?.textContent === title);
      expect(row?.textContent).toContain(label);
    };
    listApi.mockResolvedValue({ items: [a, b].map(m => ({ ...m, state: "running" as const, revision: "6" })), next_cursor: null });
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    expect(control.mock.calls.map(([params]) => params.mission_id)).toEqual([b.id, a.id]);
    await flushAsync();
    check(a, "running");
    check(b, "running");
    listApi.mockResolvedValue({ items: [
      { ...a, state: "failed", revision: "7" }, { ...b, state: "completed", revision: "7" },
    ], next_cursor: null });
    vi.useFakeTimers();
    try {
      act(() => notify({ kind: "mission.changed", payload: { mission_id: b.id, latest_seq: "7" } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
    } finally { vi.useRealTimers(); }
    check(b, "completed");
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
    await act(async () => release());
    await flushAsync();
    check(a, "failed");
    check(b, "completed");
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
    expect(control).toHaveBeenCalledTimes(2);
  } finally { dispose(); }
});

it.each(["일부 미확인", "모두 완료", "세대 변경"])("병렬 시작 응답 대기 중 재접속하면 요청을 반복하지 않고 상태만 확인한다 · %s", async mode => {
  publishTransportStatus({ connected: true, generation: 1 });
  const { a, b, start, panel, ui, list, listApi, control, dispose } = await setup();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  try {
    control.mockImplementationOnce(async () => {
      await pending;
      if (mode === "일부 미확인") throw new Error("old timeout");
      return { mission_id: b.id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    const raw = localStorage.getItem(BATCH_KEY);
    expect(raw).not.toBeNull();
    const dismiss = () => [...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.dismiss"))!;
    if (mode !== "세대 변경") {
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      await act(async () => { finish(); await pending; });
      await flushAsync();
      if (mode === "모두 완료") {
        act(() => upsertMissionSummaries([a, b].map(m => ({ ...m, state: "completed" as const, revision: "7" }))));
        expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
      }
      expect(panel().querySelector("[role=status]")?.textContent).toContain(t("missions.batch.recheckParallel"));
      expect(panel().querySelector("li")?.textContent).toContain(t("missions.batch.restore.unconfirmed"));
      expect(panel().querySelector("button[data-batch-state=unconfirmed]")).not.toBeNull();
      expect(panel().querySelector("li [data-batch-mission]")?.getAttribute("data-batch-row-state")).toBe("unconfirmed");
      expect(panel().querySelector("[role=alert]")).toBeNull();
      expect(dismiss().disabled).toBe(true);
    }
    ui.rerender(<div />);
    listApi.mockClear().mockResolvedValue({ items: [
      { ...a, state: mode === "모두 완료" ? "completed" : "running", revision: "7" },
      mode === "일부 미확인" ? b : { ...b, state: "completed", revision: "7" },
    ], next_cursor: null });
    act(() => publishTransportStatus({ connected: true, generation: mode === "세대 변경" ? 2 : 1 }));
    await flushAsync();
    await act(async () => { finish(); await pending; });
    await flushAsync();
    expect(listApi).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(BATCH_KEY)).toBe(mode === "모두 완료" ? null : raw);
    ui.rerender(list);
    await flushAsync();
    if (mode === "일부 미확인") {
      expect(panel().textContent).toContain(t("missions.batch.restore.counts", { confirmed: 1, unconfirmed: 1 }));
      expect(panel().textContent).toContain(t("missions.batch.restore.parallelCheck"));
    } else {
      expect(panel().textContent).toContain(t("missions.batch.progress", { done: mode === "모두 완료" ? 2 : 1, total: 2 }));
      expect(dismiss().disabled).toBe(false);
    }
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id, a.id]);
  } finally {
    finish();
    dispose();
    resetTransportFeedForTests();
    resetMissionConnectionForTests();
  }
});

it("병렬 제출 중 재시작하면 확인된 상태와 미확인 항목을 구분하고 재조회만 한다", async () => {
  const { a, b, start, panel, control, dispose } = await setup();
  let release!: () => void;
  let saved: string | null = null;
  control.mockImplementationOnce(async params => {
    saved = localStorage.getItem(BATCH_KEY);
    await new Promise<void>(resolve => { release = resolve; });
    return { mission_id: params.mission_id, revision: "6", event_seq: "6", entity_ids: [] };
  });
  try {
    setValue(panel().querySelector("select")!, "parallel");
    click(start);
    await flushAsync();
    expect(saved).toBeTruthy();
    expect(saved).not.toContain(b.title);
    expect(saved).not.toContain(b.repository_path);
    expect(JSON.parse(saved!)).toEqual({
      mode: "parallel",
      requests: control.mock.calls.map(([p]) => ({ id: p.mission_id, revision: p.expected_revision, requestId: p.request_id })),
    });
  } finally { dispose(); }
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const running = { ...a, revision: "6", state: "running" as const };
  const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [running, b], next_cursor: null });
  const restarted = vi.spyOn(client, "missionControl");
  await restoreMissionBatch();
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  try {
    await act(async () => release());
    const batch = () => ui.container.querySelector<HTMLElement>(".mission-batch")!;
    expect(batch().querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.restore.parallelUnknown"));
    const rows = batch().querySelectorAll("li");
    expect(rows[0].textContent).toContain(b.title);
    expect(rows[0].textContent).toContain(t("missions.batch.restore.unconfirmed"));
    expect(rows[1].textContent).toContain(t("missions.missionState.running"));
    expect(localStorage.getItem(BATCH_KEY)).toBe(saved);
    const completed = { ...b, revision: "7", state: "completed" as const };
    list.mockResolvedValue({ items: [running, completed], next_cursor: null });
    click([...batch().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.restore.parallelCheck"))!);
    await flushAsync();
    expect(batch().querySelector("[role=alert]")).toBeNull();
    expect(batch().textContent).toContain(t("missions.batch.parallel"));
    expect(batch().textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
    expect(localStorage.getItem(BATCH_KEY)).toBe(saved);
    act(() => upsertMissionSummaries([{ ...a, state: "completed", revision: "7" }]));
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    expect(restarted).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("병렬 시작이 뒤늦게 확인되면 백그라운드와 관제의 전체 목록으로 건수와 초점을 갱신한다", async () => {
  const { a, b, c, panel, ui, listApi, control, dispose } = await setup(true);
  try {
    const raw = JSON.stringify(newBatch([b, a, c], "parallel"));
    localStorage.setItem(BATCH_KEY, raw);
    const running = { ...b, state: "running" as const, revision: "6" };
    const done = { ...a, state: "completed" as const, revision: "7" };
    listApi.mockResolvedValueOnce({ items: [a, running, c], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    expect(panel().textContent).toContain(t("missions.batch.restore.counts", { confirmed: 1, unconfirmed: 2 }));

    listApi.mockClear().mockResolvedValueOnce({ items: [done, running], next_cursor: "more" })
      .mockResolvedValueOnce({ items: [c], next_cursor: null });
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(listApi).toHaveBeenCalledTimes(2);
    expect(panel().textContent).toContain(t("missions.batch.restore.counts", { confirmed: 2, unconfirmed: 1 }));
    const rows = panel().querySelectorAll("li");
    expect(rows[1].textContent).toContain(t("missions.missionState.completed"));
    expect(rows[2].textContent).toContain(t("missions.batch.restore.unconfirmed"));

    const refresh = [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-list-dialog > header button")]
      .find(btn => btn.textContent === t("missions.result.refresh"))!;
    const check = [...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.restore.parallelCheck"))!;
    listApi.mockResolvedValueOnce({ items: [done, { ...c, state: "running", revision: "6" }, running], next_cursor: null });
    click(refresh);
    check.focus();
    await flushAsync();
    expect(listApi).toHaveBeenCalledTimes(3);
    expect(panel().textContent).not.toContain(t("missions.batch.restore.unconfirmed"));
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 1, total: 3 }));
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    click([...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.dismiss"))!);
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(useMissionBatch.getState()).toMatchObject({ batch: null, recovery: null });
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("부분 요약이나 보관 목록, 더 늦게 도착한 이전 목록으로 병렬 복구 기록을 지우지 않는다", async () => {
  const { a, b, client, panel, listApi, control, dispose } = await setup();
  try {
    const raw = JSON.stringify(newBatch([b, a], "parallel"));
    localStorage.setItem(BATCH_KEY, raw);
    const done = [a, b].map(m => ({ ...m, state: "completed" as const, revision: "7" }));
    listApi.mockResolvedValueOnce({ items: [a, b], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    listApi.mockClear().mockResolvedValue({ items: done, next_cursor: null });
    act(() => upsertMissionSummaries(done));
    const archived = await listAllMissions(client, true);
    act(() => upsertMissionSummaries(archived));
    const older = await listAllMissions(client, false);
    listApi.mockResolvedValueOnce({ items: [done[0], b], next_cursor: null });
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    act(() => upsertMissionSummaries(older));
    expect(panel().textContent).toContain(t("missions.batch.restore.counts", { confirmed: 1, unconfirmed: 1 }));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);

    const replacement = JSON.stringify({ ...newBatch([b, a], "sequential"), through: 0 });
    localStorage.setItem(BATCH_KEY, replacement);
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(panel().textContent).toContain(t("missions.batch.restore.replaced"));
    expect(localStorage.getItem(BATCH_KEY)).toBe(replacement);
    expect(listApi).toHaveBeenCalledTimes(4);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("병렬 재조회 중과 실패 후에는 직전 조회 결과를 구분해 유지하고 성공하면 새 결과로 교체한다", async () => {
  const { a, b, panel, control, listApi, dispose } = await setup();
  try {
    const raw = JSON.stringify(newBatch([b, a], "parallel"));
    localStorage.setItem(BATCH_KEY, raw);
    const running = { ...b, state: "running" as const, revision: "6" };
    listApi.mockResolvedValueOnce({ items: [a, running], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const retry = [...panel().querySelectorAll("button")].find(node => node.textContent === t("missions.batch.restore.parallelCheck"))!;
    const previous = t("missions.batch.restore.previous");
    const counts = t("missions.batch.restore.counts", { confirmed: 1, unconfirmed: 1 });
    const rows = panel().querySelectorAll("li");
    const completed = { ...running, revision: "7", state: "completed" as const };
    act(() => upsertMissionSummaries([completed]));
    expect(rows[0].textContent).toContain(t("missions.missionState.completed"));
    listApi.mockRejectedValueOnce(new Error("offline"));
    retry.focus();
    click(retry);
    expect(panel().querySelector("[role=status]")?.textContent).toContain(previous);
    expect(panel().querySelector("ol")?.getAttribute("aria-label")).toBe(previous);
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    await flushAsync();
    const alert = panel().querySelector("[role=alert]")!;
    expect(alert.textContent).toContain(t("missions.batch.restore.unavailable"));
    expect(alert.textContent).toContain(previous);
    expect(alert.textContent).toContain(counts);
    expect(panel().querySelector("li")).toBe(rows[0]);
    expect(rows[0].textContent).toContain(t("missions.missionState.completed"));
    expect(rows[1].textContent).toContain(t("missions.batch.restore.lastState", { state: t("missions.missionState.draft") }));
    expect(rows[1].textContent).toContain(t("missions.batch.restore.unconfirmed"));
    expect(document.activeElement).toBe(retry);
    expect(retry.getAttribute("aria-disabled")).toBe("false");
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    listApi.mockResolvedValueOnce({ items: [completed, { ...a, state: "running", revision: "6" }], next_cursor: null });
    click(retry);
    await flushAsync();
    expect(panel().textContent).not.toContain(previous);
    expect(panel().querySelector("[role=alert]")).toBeNull();
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["최초 확인", "재확인"])("병렬 %s 실패 뒤 같은 내용의 전체 목록을 받으면 오류를 해제하고 이후 진행을 반영한다", async mode => {
  const { a, b, panel, control, listApi, dispose } = await setup();
  try {
    const raw = JSON.stringify(newBatch([b, a], "parallel"));
    localStorage.setItem(BATCH_KEY, raw);
    const running = { ...b, state: "running" as const, revision: "6" };
    const partial = { items: [a, running], next_cursor: null };
    if (mode === "재확인") {
      listApi.mockResolvedValueOnce(partial);
      await act(async () => { await restoreMissionBatch(); });
    }
    listApi.mockClear().mockRejectedValueOnce(new Error("timeout"));
    if (mode === "재확인") {
      click([...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.restore.parallelCheck"))!);
      await flushAsync();
      expect(panel().textContent).toContain(t("missions.batch.restore.previous"));
    } else await act(async () => { await restoreMissionBatch(); });
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.restore.nextList"));
    expect(listApi).toHaveBeenCalledTimes(1);
    listApi.mockResolvedValueOnce(partial);
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(panel().textContent).not.toContain(t("missions.batch.restore.previous"));
    expect(panel().textContent).not.toContain(t("missions.batch.restore.unavailable"));
    expect(panel().textContent).toContain(t("missions.batch.restore.counts", { confirmed: 1, unconfirmed: 1 }));
    listApi.mockResolvedValueOnce({ items: [running, { ...a, state: "completed", revision: "7" }], next_cursor: null });
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(listApi).toHaveBeenCalledTimes(3);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each([
  ["sequential", "삭제"], ["parallel", "전체 삭제"], ["sequential", "교체"], ["parallel", "관제 닫고 교체"],
] as const)("지연된 %s 복구 중 다른 창에서 기록을 %s하면 응답을 기다리지 않고 이전 확인을 종료한다", async (mode, change) => {
  const { a, b, ui, panel, listApi, control, dispose } = await setup();
  const saved = newBatch([b, a], mode);
  const raw = JSON.stringify(mode === "parallel" ? saved : { ...saved, through: 0 });
  const replacement = JSON.stringify({ ...newBatch([a, b], "sequential"), through: 0 });
  localStorage.setItem(BATCH_KEY, raw);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  listApi.mockClear().mockImplementationOnce(async () => {
    await pending;
    return { items: [{ ...b, state: "completed", revision: "7" }, a], next_cursor: "old" };
  });
  const settled = vi.fn<() => void>();
  let old!: Promise<void>;
  act(() => { old = restoreMissionBatch().then(settled); });
  const notify = (key: string | null) => {
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key, oldValue: raw })); });
  };
  try {
    const check = panel().querySelector<HTMLButtonElement>("button[aria-disabled=true]")!;
    act(() => check.focus());
    // 지연된 삭제 알림이 와도 현재 저장된 기록이 같으면 확인을 계속한다.
    notify(BATCH_KEY);
    expect(useMissionBatch.getState().recovery?.reason).toBe("checking");
    if (change === "관제 닫고 교체") ui.rerender(<div />);
    const replaced = change.includes("교체");
    if (replaced) localStorage.setItem(BATCH_KEY, replacement);
    else localStorage.removeItem(BATCH_KEY);
    notify("unrelated");
    expect(useMissionBatch.getState().recovery?.reason).toBe("checking");
    notify(change === "전체 삭제" ? null : BATCH_KEY);
    await flushAsync(1);
    expect(settled).toHaveBeenCalledTimes(1);
    const { recovery } = useMissionBatch.getState();
    if (replaced) {
      expect(recovery).toMatchObject({ reason: "replaced", raw: replacement, reviewQueue: { through: 0 } });
      if (change === "교체") {
        expect(panel().textContent).toContain(t("missions.batch.restore.replaced"));
        expect(check.isConnected).toBe(false);
        expect(document.activeElement).toBe(panel().querySelector("[role=alert]"));
        click(check);
      }
    } else {
      expect(recovery).toBeNull();
      expect(document.activeElement).toBe(panel().querySelector("button[aria-expanded]"));
    }
    await act(async () => { finish(); await old; });
    await flushAsync(1);
    expect(useMissionBatch.getState().recovery).toBe(recovery);
    expect(localStorage.getItem(BATCH_KEY)).toBe(replaced ? replacement : null);
    expect(listApi).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally { finish(); await old; dispose(); }
});

it.each(["검색", "삭제"])("병렬 복구 대기 중 다른 창이 기록을 교체하면 이전 삭제 버튼을 분리한다 · %s 초점", async focus => {
  const { a, b, panel, ui, listApi, control, dispose } = await setup();
  try {
    localStorage.setItem(BATCH_KEY, JSON.stringify(newBatch([b, a], "parallel")));
    listApi.mockClear().mockRejectedValueOnce(new Error("timeout"));
    await act(async () => { await restoreMissionBatch(); });
    expect(panel().textContent).toContain(t("missions.batch.restore.nextList"));
    const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
    const discard = [...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.restore.discard"))!;
    act(() => (focus === "검색" ? search : discard).focus());
    const notify = () => act(() => { window.dispatchEvent(new StorageEvent("storage", { key: BATCH_KEY })); });
    const replacement = JSON.stringify({ ...newBatch([a, b], "sequential"), through: 0 });
    localStorage.setItem(BATCH_KEY, replacement);
    notify();
    expect(panel().textContent).toContain(t("missions.batch.restore.replaced"));
    expect(document.activeElement).toBe(focus === "검색" ? search : panel().querySelector("[role=alert]"));
    expect(discard.isConnected).toBe(false);
    click(discard);
    expect(localStorage.getItem(BATCH_KEY)).toBe(replacement);
    localStorage.removeItem(BATCH_KEY);
    notify();
    expect(useMissionBatch.getState().recovery).toBeNull();
    const toggle = panel().querySelector("button[aria-expanded]");
    expect(toggle).not.toBeNull();
    expect(document.activeElement).toBe(focus === "검색" ? search : toggle);
    expect(listApi).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["늦은 실패", "늦은 성공", "남은 페이지"])("병렬 복구 중 먼저 도착한 새 전체 목록을 유지한다 · %s", async mode => {
  const { a, b, panel, control, listApi, dispose } = await setup();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const raw = JSON.stringify(newBatch([b, a], "parallel"));
  localStorage.setItem(BATCH_KEY, raw);
  listApi.mockClear().mockImplementationOnce(async () => {
    await pending;
    if (mode === "늦은 실패") throw new Error("timeout");
    return { items: [a, b], next_cursor: mode === "남은 페이지" ? "old" : null };
  });
  const settled = vi.fn<() => void>();
  let old!: Promise<void>;
  act(() => { old = restoreMissionBatch().then(settled); });
  try {
    expect(useMissionBatch.getState().recovery?.reason).toBe("checking");
    listApi.mockResolvedValueOnce({ items: [
      { ...b, state: "completed", revision: "7" }, { ...a, state: "running", revision: "6" },
    ], next_cursor: null });
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    const progress = t("missions.batch.progress", { done: 1, total: 2 });
    expect(panel().textContent).toContain(progress);
    expect(settled).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); await old; });
    await flushAsync(1);
    expect(panel().textContent).toContain(progress);
    expect(panel().querySelector("[role=alert]")).toBeNull();
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(listApi).toHaveBeenCalledTimes(2);
    expect(control).not.toHaveBeenCalled();
  } finally {
    finish();
    await old;
    dispose();
  }
});

it.each(["기록 삭제", "순차 묶음으로 교체"])("병렬 확인 실패 후 %s 시 다음 목록으로 이전 묶음을 복원하지 않는다", async mode => {
  const { a, b, panel, listApi, control, dispose } = await setup();
  try {
    localStorage.setItem(BATCH_KEY, JSON.stringify(newBatch([b, a], "parallel")));
    listApi.mockClear().mockRejectedValueOnce(new Error("timeout"));
    await act(async () => { await restoreMissionBatch(); });
    expect(panel().textContent).toContain(t("missions.batch.restore.nextList"));
    const replacement = JSON.stringify({ ...newBatch([b, a], "sequential"), through: 0 });
    if (mode === "기록 삭제") {
      click([...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.restore.discard"))!);
    } else localStorage.setItem(BATCH_KEY, replacement);
    listApi.mockResolvedValueOnce({ items: [
      { ...b, state: "completed", revision: "7" }, { ...a, state: "running", revision: "6" },
    ], next_cursor: null });
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(useMissionBatch.getState().batch).toBeNull();
    expect(useMissionBatch.getState().recovery?.reason).toBe(mode === "기록 삭제" ? undefined : "replaced");
    expect(localStorage.getItem(BATCH_KEY)).toBe(mode === "기록 삭제" ? null : replacement);
    expect(listApi).toHaveBeenCalledTimes(2);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["초안 누락", "완료 확인", "기록 교체"])(
  "순차 복구보다 새 전체 목록이 먼저 도착하면 늦은 응답으로 실행을 반복하지 않는다 · %s", async mode => {
    const { a, b, listApi, control, dispose } = await setup();
    const saved = { ...newBatch([b, a], "sequential"), through: 0 };
    const raw = JSON.stringify(saved);
    localStorage.setItem(BATCH_KEY, raw);
    const done = { ...b, state: "completed" as const, revision: "7" };
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    listApi.mockClear().mockImplementationOnce(async () => {
      await delayed;
      return { items: [done, a], next_cursor: "old" };
    });
    const settled = vi.fn<() => void>();
    let old!: Promise<void>;
    act(() => { old = restoreMissionBatch().then(settled); });
    try {
      const replacement = JSON.stringify({ ...newBatch([a, b], "sequential"), through: 0 });
      if (mode === "기록 교체") localStorage.setItem(BATCH_KEY, replacement);
      listApi.mockResolvedValueOnce({ items: mode === "초안 누락" ? [done] : [done, a], next_cursor: null });
      await act(async () => { await useMissionStore.getState().refreshSummaries(); });
      await flushAsync();
      if (mode === "완료 확인") {
        expect(control).toHaveBeenCalledWith({
          action: "start", mission_id: a.id, expected_revision: a.revision, request_id: saved.requests[1].requestId,
        });
        expect(localStorage.getItem(BATCH_KEY)).toBeNull();
      } else {
        expect(useMissionBatch.getState().recovery?.reason).toBe(mode === "초안 누락" ? "changed" : "replaced");
        expect(localStorage.getItem(BATCH_KEY)).toBe(mode === "초안 누락" ? raw : replacement);
      }
      expect(settled).toHaveBeenCalledTimes(1);
      await act(async () => { finish(); await old; });
      await flushAsync(1);
      expect(control).toHaveBeenCalledTimes(mode === "완료 확인" ? 1 : 0);
      expect(listApi).toHaveBeenCalledTimes(mode === "완료 확인" ? 3 : 2);
    } finally { finish(); await old; dispose(); }
  },
);

it.each(["복구 전", "복구 중"])("%s에 시작한 목록 조회가 복구 후 도착하면 복구 요청보다 새 목록만 대기열에 반영한다", async timing => {
  const { a, b, client, listApi, control, panel, dispose } = await setup();
  const running = { ...b, state: "running" as const, revision: "6" };
  const raw = JSON.stringify({ ...newBatch([b, a], "sequential"), through: 0 });
  localStorage.setItem(BATCH_KEY, raw);
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  const background = () => {
    listApi.mockImplementationOnce(async () => { await delayed; return { items: [running], next_cursor: null }; });
    return listAllMissions(client, false);
  };
  listApi.mockClear();
  const earlier = timing === "복구 전" ? background() : null;
  listApi.mockResolvedValueOnce({ items: [running, a], next_cursor: null });
  let recovery!: Promise<void>;
  act(() => { recovery = restoreMissionBatch(); });
  const pending = earlier ?? background();
  try {
    await act(async () => { await recovery; });
    expect(useMissionBatch.getState().batch?.entries[1].status).toBe("waiting");
    await act(async () => { finish(); upsertMissionSummaries(await pending); });
    const warning = panel().querySelector("[role=alert]");
    if (earlier) expect(warning).toBeNull();
    else expect(warning?.textContent).toBe(t("missions.batch.queueChanged", { title: a.title }));
    expect(listApi).toHaveBeenCalledTimes(2);
    expect(control).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
  } finally { finish(); dispose(); }
});

it.each(["변경", "누락"] as const)("순차 복구 중 %s된 대기 초안만 제외하고 직접 재확인하면 남은 요청 ID로 이어 간다", async mode => {
  const { a, b, c, panel, listApi, control, dispose } = await setup(true);
  try {
    const saved = { ...newBatch([b, a, c], "sequential"), through: 0 };
    localStorage.setItem(BATCH_KEY, JSON.stringify(saved));
    const completed = { ...b, state: "completed" as const, revision: "7" };
    const changed = { ...a, title: "수정된 초안", revision: "6" };
    const remaining = { ...c, title: "서버에서 확인한 이름" };
    listApi.mockResolvedValue({ items: mode === "변경" ? [remaining, changed, completed] : [remaining, completed], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const queue = panel().querySelector("ol")!;
    expect(queue.getAttribute("aria-label")).toBe(t("missions.board.queue", { count: 2 }));
    const rows = [...queue.querySelectorAll("li")];
    expect(rows.map(row => row.value)).toEqual([2, 3]);
    expect(rows[1].textContent).toContain(remaining.title);
    expect(rows[1].querySelector("button")).toBeNull();
    const button = (label: string) => [...panel().querySelectorAll("button")].find(node => node.textContent === label)!;
    expect(button(t("missions.batch.restore.discard")).getAttribute("aria-details")).toBe(queue.id);
    const remove = rows[0].querySelector("button")!;
    expect(remove.getAttribute("aria-label")).toBe(t("missions.board.removeQueuedMission", {
      position: 2, title: mode === "변경" ? changed.title : a.id,
    }));
    remove.focus();
    click(remove);
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    expect(panel().textContent).toContain(t("missions.batch.restore.removed"));
    expect(panel().querySelector("ol li")?.textContent).toContain(t("missions.batch.restore.lastState", {
      state: t("missions.missionState.completed"),
    }));
    expect(panel().textContent).toContain(remaining.title);
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!)).toEqual({
      ...saved, requests: [saved.requests[0], saved.requests[2]],
    });
    listApi.mockClear();
    await act(async () => { await restoreMissionBatch(); });
    expect(listApi).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    click(button(t("missions.batch.restore.check")));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      mission_id: c.id, action: "start", request_id: saved.requests[2].requestId,
    }));
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
  } finally { dispose(); }
});

it("복구 중 누락된 초안이 새 전체 목록에 돌아오면 제외를 해제하고 직접 재확인할 때까지 실행하지 않는다", async () => {
  const { a, b, c, panel, client, listApi, control, dispose } = await setup(true);
  try {
    const saved = { ...newBatch([b, a, c], "sequential"), through: 0 };
    const raw = JSON.stringify(saved);
    localStorage.setItem(BATCH_KEY, raw);
    const completed = { ...b, state: "completed" as const, revision: "7" };
    listApi.mockResolvedValue({ items: [completed, a, c], next_cursor: null });
    const older = await listAllMissions(client, false);
    listApi.mockResolvedValueOnce({ items: [completed, c], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const remove = panel().querySelector<HTMLButtonElement>('[data-remove-recovery="a"]')!;
    remove.focus();
    const archived = await listAllMissions(client, true);
    act(() => {
      upsertMissionSummaries([a]);
      upsertMissionSummaries(archived);
      upsertMissionSummaries(older);
    });
    expect(document.activeElement).toBe(remove);
    expect(remove.isConnected).toBe(true);
    listApi.mockClear();
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(listApi).toHaveBeenCalledTimes(1);
    expect(panel().querySelector("[data-remove-recovery]")).toBeNull();
    const notice = panel().querySelector("[role=status]")!;
    expect(notice.textContent).toContain(t("missions.batch.restore.ready"));
    expect(document.activeElement).toBe(notice);
    click(remove);
    const ready = useMissionBatch.getState().recovery;
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(useMissionBatch.getState().recovery).toBe(ready);
    expect(control).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    click([...panel().querySelectorAll("button")].find(node => node.textContent === t("missions.batch.restore.check"))!);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: a.id, request_id: saved.requests[1].requestId }));
  } finally { dispose(); }
});

it("같은 개수의 제외 대상이 바뀌면 이전 일괄 버튼을 분리하고 제외 후에도 새 목록으로 남은 대기를 확인한다", async () => {
  const { a, b, c, panel, listApi, control, dispose } = await setup(true);
  try {
    const d = fakeMission({ id: "d", state: "draft" });
    const saved = { ...newBatch([b, a, c, d], "sequential"), through: 0 };
    const raw = JSON.stringify(saved);
    localStorage.setItem(BATCH_KEY, raw);
    const completed = { ...b, state: "completed" as const, revision: "7" };
    listApi.mockResolvedValueOnce({ items: [completed, d], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const bulk = () => panel().querySelector<HTMLButtonElement>("[data-remove-changed-recovery]")!;
    const previous = bulk();
    previous.focus();
    listApi.mockResolvedValueOnce({ items: [completed, a], next_cursor: null });
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(previous.isConnected).toBe(false);
    expect(document.activeElement).toBe(panel().querySelector("[role=alert]"));
    click(previous);
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    click(bulk());
    const reduced = JSON.stringify({ ...saved, requests: [saved.requests[0], saved.requests[1]] });
    expect(localStorage.getItem(BATCH_KEY)).toBe(reduced);
    listApi.mockResolvedValueOnce({ items: [completed, c, d], next_cursor: null });
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(panel().textContent).toContain(t("missions.batch.restore.missingDraft"));
    expect(panel().textContent).not.toContain(t("missions.batch.restore.removed"));
    expect(panel().querySelectorAll("ol li")).toHaveLength(2);
    expect(localStorage.getItem(BATCH_KEY)).toBe(reduced);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["기록 삭제", "기록 교체", "연결 교체"] as const)("관제가 닫힌 뒤 %s 시 늦은 전체 목록이 이전 순차 복구를 되살리지 않는다", async mode => {
  const { a, b, c, ui, client, listApi, control, dispose } = await setup(true);
  try {
    const raw = JSON.stringify({ ...newBatch([b, a, c], "sequential"), through: 0 });
    localStorage.setItem(BATCH_KEY, raw);
    const completed = { ...b, state: "completed" as const, revision: "7" };
    listApi.mockResolvedValueOnce({ items: [completed, c], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const blocked = useMissionBatch.getState().recovery;
    expect(blocked?.reason).toBe("changed");
    ui.rerender(<div />);
    listApi.mockResolvedValue({ items: [completed, a, c], next_cursor: null });
    const delayed = await listAllMissions(client, false);
    const replacement = JSON.stringify({ ...newBatch([b, c], "sequential"), through: 0 });
    if (mode === "기록 삭제") localStorage.removeItem(BATCH_KEY);
    else if (mode === "기록 교체") localStorage.setItem(BATCH_KEY, replacement);
    else act(() => { setMissionClient(null); setMissionClient(client); });
    act(() => upsertMissionSummaries(delayed));
    const after = useMissionBatch.getState().recovery;
    if (mode === "기록 삭제") expect(after).toBeNull();
    else if (mode === "기록 교체") expect(after).toMatchObject({ reason: "replaced", raw: replacement });
    else expect(after).toBe(blocked);
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(useMissionBatch.getState().recovery).toBe(after);
    expect(useMissionBatch.getState().batch).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["함께", "개별"] as const)("복구를 막는 초안을 한 번에 확인하고 %s 제외한 뒤 남은 순서대로 재개한다", async mode => {
  const { a, b, c, panel, listApi, control, dispose } = await setup(true);
  try {
    const missing = fakeMission({ id: "missing", state: "draft" });
    const last = fakeMission({ id: "last", state: "draft", title: "마지막 초안" });
    const saved = { ...newBatch([b, a, c, missing, last], "sequential"), through: 0 };
    localStorage.setItem(BATCH_KEY, JSON.stringify(saved));
    const completed = { ...b, state: "completed" as const, revision: "7" };
    listApi.mockClear().mockResolvedValue({ items: [last, c, completed, { ...a, revision: "6" }], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const buttons = () => [...panel().querySelectorAll<HTMLButtonElement>("[data-remove-recovery]")];
    const bulk = () => panel().querySelector<HTMLButtonElement>("[data-remove-changed-recovery]");
    expect(buttons().map(button => button.dataset.removeRecovery)).toEqual([a.id, missing.id]);
    expect(buttons().map(button => document.getElementById(button.getAttribute("aria-describedby")!)?.textContent))
      .toEqual([t("missions.batch.restore.editedDraft"), t("missions.batch.restore.missingDraft")]);
    expect(bulk()?.textContent).toBe(t("missions.batch.restore.removeChanged", { count: 2 }));
    expect(bulk()?.getAttribute("aria-controls")).toBe(panel().querySelector("ol")?.id);
    if (mode === "함께") {
      bulk()!.focus();
      click(bulk());
    } else {
      click(buttons()[0]);
      expect(bulk()).toBeNull();
      expect(buttons()).toHaveLength(1);
      expect(buttons()[0].getAttribute("aria-label")).toBe(t("missions.board.removeQueuedMission", {
        position: 3, title: missing.id,
      }));
      buttons()[0].focus();
      click(buttons()[0]);
    }
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!)).toEqual({
      ...saved, requests: [saved.requests[0], saved.requests[2], saved.requests[4]],
    });
    expect(listApi).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
    click([...panel().querySelectorAll("button")].find(node => node.textContent === t("missions.batch.restore.check"))!);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    act(() => upsertMissionSummaries([{ ...c, state: "completed", revision: "7" }]));
    await flushAsync();
    expect(control.mock.calls.map(([p]) => [p.mission_id, p.request_id])).toEqual([
      [c.id, saved.requests[2].requestId], [last.id, saved.requests[4].requestId],
    ]);
  } finally { dispose(); }
});

it("모든 대기 초안의 상태가 달라졌으면 원인을 각각 알리고 일괄 제외로 대기열을 비우지 않는다", async () => {
  const { a, b, c, panel, listApi, control, dispose } = await setup(true);
  try {
    const raw = JSON.stringify({ ...newBatch([b, a, c], "sequential"), through: 0 });
    localStorage.setItem(BATCH_KEY, raw);
    listApi.mockResolvedValueOnce({ items: [
      { ...b, state: "completed", revision: "7" }, { ...a, archived_at: a.created_at }, { ...c, state: "running", revision: "6" },
    ], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const rows = panel().querySelectorAll("ol li");
    expect(rows[0].textContent).toContain(t("missions.list.group.archived"));
    expect(rows[1].textContent).toContain(t("missions.missionState.running"));
    expect(panel().querySelector("[data-remove-changed-recovery]")).toBeNull();
    click(panel().querySelector('[data-remove-recovery="c"]'));
    expect(panel().querySelector("[data-remove-recovery]")).toBeNull();
    expect(panel().textContent).not.toContain(t("missions.batch.restore.removed"));
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!).requests).toHaveLength(2);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["시작 미확인", "목록 누락"] as const)("제출한 작업이 %s이면 남은 순서만 보여 주고 개별 제외는 허용하지 않는다", async mode => {
  const { a, b, c, panel, listApi, control, dispose } = await setup(true);
  try {
    const raw = JSON.stringify({ ...newBatch([b, c, a], "sequential"), through: 0 });
    localStorage.setItem(BATCH_KEY, raw);
    const edited = { ...a, revision: "6" };
    listApi.mockResolvedValueOnce({ items: mode === "시작 미확인" ? [edited, b, c] : [edited, c], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const rows = panel().querySelectorAll("ol li");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain(c.title);
    expect(rows[1].textContent).toContain(a.title);
    expect(rows[1].textContent).toContain(t("missions.batch.restore.editedDraft"));
    expect(panel().querySelector("[data-remove-recovery]")).toBeNull();
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each([
  ["개별", "저장 실패"], ["개별", "다른 창의 교체"],
  ["일괄", "저장 실패"], ["일괄", "다른 창의 교체"],
] as const)("복구 중 %s 제외가 %s로 중단되면 실제 기록을 유지한다", async (action, mode) => {
  const { a, b, c, panel, listApi, control, dispose } = await setup(true);
  const write = vi.spyOn(localStorage, "setItem");
  try {
    const drafts = action === "개별" ? [b, a, c] : [b, a, c, fakeMission({ state: "draft" })];
    const raw = JSON.stringify({ ...newBatch(drafts, "sequential"), through: 0 });
    localStorage.setItem(BATCH_KEY, raw);
    listApi.mockResolvedValueOnce({ items: [{ ...b, state: "completed", revision: "7" }, c], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const replacement = JSON.stringify({ ...newBatch([b, c], "sequential"), through: 0 });
    if (mode === "저장 실패") write.mockImplementationOnce(() => { throw new Error("quota"); });
    else localStorage.setItem(BATCH_KEY, replacement);
    write.mockClear();
    click(panel().querySelector(action === "개별" ? '[data-remove-recovery="a"]' : "[data-remove-changed-recovery]"));
    const failed = mode === "저장 실패";
    expect(write.mock.calls.filter(([key]) => key === BATCH_KEY)).toHaveLength(failed ? 1 : 0);
    expect(localStorage.getItem(BATCH_KEY)).toBe(failed ? raw : replacement);
    expect(useMissionBatch.getState().recovery?.reason).toBe(failed ? "storage" : "replaced");
    expect(panel().querySelectorAll("ol li")).toHaveLength(failed ? drafts.length : 2);
    expect(panel().querySelector("[data-remove-recovery]")).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { write.mockRestore(); dispose(); }
});

it("순차 대기 초안이 변경되면 서버에서 확인한 작업을 표시하고 재조회에 실패해도 상세 진입점을 유지한다", async () => {
  const { a, b, panel, listApi, control, dispose } = await setup();
  try {
    const raw = JSON.stringify({ ...newBatch([b, a], "sequential"), through: 0 });
    localStorage.setItem(BATCH_KEY, raw);
    const changed = { ...a, title: "수정된 초안", repository_path: "/new/repo", revision: "6" };
    listApi.mockResolvedValueOnce({ items: [{ ...b, state: "completed", revision: "7" }, changed], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const link = panel().querySelector("[role=alert] button")!;
    expect(link.textContent).toBe([changed.title, changed.repository_path, a.id].join(" · "));
    expect(panel().querySelector("[data-remove-recovery]")).toBeNull();
    listApi.mockRejectedValueOnce(new Error("offline"));
    click([...panel().querySelectorAll("button")].find(node => node.textContent === t("missions.batch.restore.check"))!);
    expect(panel().querySelector("[role=status] button")).toBe(link);
    await flushAsync();
    expect(panel().querySelector("[role=alert] button")).toBe(link);
    expect(panel().textContent).toContain(t("missions.batch.restore.lastState", { state: t("missions.missionState.draft") }));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    click(link);
    expect(selectActiveTab(useWorkbenchStore.getState())).toMatchObject({ missionId: a.id });
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["연결 끊김", "세대 변경"])("관제 창을 열기 전 순차 복구 중 %s 시 이전 응답으로 다음 초안을 시작하지 않는다", async mode => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const first = fakeMission({ state: "draft" });
  const next = fakeMission({ state: "draft" });
  const completed = { ...first, state: "completed" as const, revision: "7" };
  const saved = { ...newBatch([first, next], "sequential"), through: 0 };
  const raw = JSON.stringify(saved);
  localStorage.setItem(BATCH_KEY, raw);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const list = vi.spyOn(client, "missionList").mockImplementationOnce(async () => {
    await pending;
    return { items: [completed, next], next_cursor: mode === "연결 끊김" ? "old" : null };
  }).mockResolvedValue({ items: [first, next], next_cursor: null });
  const control = vi.spyOn(client, "missionControl").mockResolvedValue({
    mission_id: next.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  publishTransportStatus({ connected: true, generation: 1 });
  const old = restoreMissionBatch();
  try {
    expect(useMissionBatch.getState().recovery?.reason).toBe("checking");
    if (mode === "연결 끊김") {
      publishTransportStatus({ connected: false, generation: 1 });
      expect(useMissionBatch.getState().recovery?.reason).toBe("unavailable");
      await restoreMissionBatch();
      expect(list).toHaveBeenCalledTimes(1);
      publishTransportStatus({ connected: true, generation: 1 });
    } else {
      publishTransportStatus({ connected: true, generation: 2 });
      expect(useMissionBatch.getState().recovery?.reason).toBe("unavailable");
      finish();
      await old;
    }
    // 이전 응답을 기다리지 않고 새 연결에서 확인할 수 있다.
    await restoreMissionBatch();
    finish();
    await old;
    expect(list).toHaveBeenCalledTimes(2);
    expect(useMissionBatch.getState().recovery?.reason).toBe("unknown");
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(control).not.toHaveBeenCalled();

    list.mockResolvedValue({ items: [completed, next], next_cursor: null });
    await restoreMissionBatch();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith({
      action: "start", mission_id: next.id, expected_revision: next.revision, request_id: saved.requests[1].requestId,
    });
  } finally {
    finish();
    await old;
    client.dispose();
    resetTransportFeedForTests();
    resetMissionConnectionForTests();
  }
});

it.each(["이전 응답 먼저", "새 응답 먼저", "연속 끊김", "세대 변경", "기록 삭제", "다른 창에서 교체", "클라이언트 교체"])(
  "병렬 복구 조회가 중단되면 같은 기록만 재접속마다 한 번 확인한다 · %s", async mode => {
    publishTransportStatus({ connected: true, generation: 1 });
    const { a, b, panel, ui, listApi, control, dispose } = await setup();
    const raw = JSON.stringify(newBatch([b, a], "parallel"));
    localStorage.setItem(BATCH_KEY, raw);
    const completed = { ...b, state: "completed" as const, revision: "7" };
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    listApi.mockClear().mockImplementationOnce(async () => {
      await pending;
      return { items: [completed, { ...a, state: "completed", revision: "7" }], next_cursor: "old" };
    }).mockResolvedValue({ items: [completed, a], next_cursor: null });
    let old!: Promise<void>;
    act(() => { old = restoreMissionBatch(); });
    try {
      expect(listApi).toHaveBeenCalledTimes(1);
      if (mode !== "세대 변경") {
        act(() => publishTransportStatus({ connected: false, generation: 1 }));
        expect(panel().querySelector("[role=status]")?.textContent).toContain(t("missions.batch.recheckParallel"));
        const button = (key: string) => [...panel().querySelectorAll("button")].find(btn => btn.textContent === t(key))!;
        const check = button("missions.batch.restore.parallelCheck");
        expect(check.getAttribute("aria-disabled")).toBe("true");
        click(check);
        expect(listApi).toHaveBeenCalledTimes(1);
        if (mode === "기록 삭제") click(button("missions.batch.restore.discard"));
      }
      ui.rerender(<div />);
      if (mode === "이전 응답 먼저") {
        finish();
        await old;
      }
      const replacement = JSON.stringify({ ...newBatch([b, a], "sequential"), through: 0 });
      if (mode === "다른 창에서 교체") localStorage.setItem(BATCH_KEY, replacement);
      if (mode === "클라이언트 교체") setMissionClient(null);
      const connected = { connected: true, generation: mode === "세대 변경" ? 2 : 1 };
      if (mode === "연속 끊김") {
        listApi.mockImplementationOnce(async () => {
          await pending;
          throw new Error("old connection");
        });
        publishTransportStatus(connected);
        expect(useMissionBatch.getState().recovery?.reason).toBe("checking");
        publishTransportStatus({ connected: false, generation: 1 });
        expect(useMissionBatch.getState().recovery?.reason).toBe("reconnecting");
      }
      publishTransportStatus(connected);
      publishTransportStatus(connected);
      await flushAsync();
      finish();
      await old;
      const { recovery, batch } = useMissionBatch.getState();
      expect(batch).toBeNull();
      if (mode === "기록 삭제" || mode === "클라이언트 교체" || mode === "다른 창에서 교체") {
        expect(listApi).toHaveBeenCalledTimes(1);
        expect(recovery?.reason).toBe(mode === "다른 창에서 교체" ? "replaced" : undefined);
        expect(localStorage.getItem(BATCH_KEY)).toBe(mode === "기록 삭제" ? null : mode === "다른 창에서 교체" ? replacement : raw);
      } else {
        expect(listApi).toHaveBeenCalledTimes(mode === "연속 끊김" ? 3 : 2);
        for (const [request] of listApi.mock.calls) expect(request.cursor).toBeNull();
        expect(recovery?.reason).toBe("parallelUnknown");
        expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
      }
      expect(control).not.toHaveBeenCalled();
    } finally {
      finish();
      await old;
      dispose();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  },
);

it("이전 완료 정보가 새 병렬 조회와 다르면 서버 상태를 보여 주고 완료가 확인될 때까지 기록을 유지한다", async () => {
  const { a, b, panel, listApi, control, dispose } = await setup();
  try {
    const raw = JSON.stringify(newBatch([b, a], "parallel"));
    localStorage.setItem(BATCH_KEY, raw);
    const completed = { ...b, state: "completed" as const, revision: "8" };
    const other = { ...a, state: "completed" as const, revision: "7" };
    act(() => upsertMissionSummaries([completed]));
    listApi.mockResolvedValueOnce({ items: [other, { ...b, state: "running", revision: "6" }], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.restore.parallelMismatch"));
    expect(panel().querySelector("li")?.textContent).toContain(t("missions.missionState.running"));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    const check = [...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.restore.parallelCheck"))!;
    listApi.mockRejectedValueOnce(new Error("timeout"));
    click(check);
    await flushAsync();
    expect(panel().textContent).toContain(t("missions.batch.restore.previous"));
    expect(panel().querySelector("li")?.textContent).toContain(t("missions.missionState.running"));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    listApi.mockResolvedValueOnce({ items: [completed, other], next_cursor: null });
    click(check);
    await flushAsync();
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 2, total: 2 }));
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it("병렬 복구 버튼은 연결 중단 중 초점을 유지하고 재접속 시 이전 연결의 확인 건수를 지운다", async () => {
  publishTransportStatus({ connected: true, generation: 1 });
  const { a, b, panel, control, listApi, dispose } = await setup();
  try {
    const raw = JSON.stringify(newBatch([b, a], "parallel"));
    localStorage.setItem(BATCH_KEY, raw);
    listApi.mockResolvedValueOnce({ items: [a, { ...b, state: "running", revision: "6" }], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const check = [...panel().querySelectorAll("button")].find(b => b.textContent === t("missions.batch.restore.parallelCheck"))!;
    const counts = t("missions.batch.restore.counts", { confirmed: 1, unconfirmed: 1 });
    expect(panel().textContent).toContain(counts);
    act(() => check.focus());
    act(() => publishTransportStatus({ connected: false, generation: 1 }));
    expect(check.getAttribute("aria-disabled")).toBe("true");
    expect(check.getAttribute("aria-describedby")?.split(" ")).toContain("mission-list-disconnected");
    listApi.mockClear();
    click(check);
    expect(document.activeElement).toBe(check);
    expect(listApi).not.toHaveBeenCalled();
    const link = panel().querySelector<HTMLButtonElement>(`[data-batch-mission="${b.id}"]`)!;
    act(() => link.focus());
    expect(document.activeElement).toBe(link);
    // 재접속 직후 관제 자체의 목록도 실패하면 이전 결과를 다시 표시하지 않는다.
    listApi.mockRejectedValueOnce(new Error("list offline"));
    act(() => publishTransportStatus({ connected: true, generation: 1 }));
    await flushAsync();
    expect(listApi).toHaveBeenCalledTimes(1);
    expect(panel().querySelector("[role=status]")?.textContent).toContain(t("missions.batch.restore.nextList"));
    expect(check.getAttribute("aria-disabled")).toBe("false");
    expect(document.activeElement).toBe(check);
    expect(panel().textContent).not.toContain(counts);
    expect(panel().querySelector("ol")).toBeNull();
    listApi.mockRejectedValueOnce(new Error("offline"));
    click(check);
    await flushAsync();
    expect(panel().textContent).toContain(t("missions.batch.restore.unavailable"));
    expect(panel().textContent).not.toContain(counts);
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(control).not.toHaveBeenCalled();
  } finally {
    dispose();
    resetTransportFeedForTests();
    resetMissionConnectionForTests();
  }
});

it.each(["부분 확인", "조회 실패", "세대 변경"])("병렬 복구 대기 중 재접속하면 관제의 새 목록만으로 진행을 복원한다 · %s", async mode => {
  publishTransportStatus({ connected: true, generation: 1 });
  const { a, b, panel, listApi, control, dispose } = await setup();
  try {
    const raw = JSON.stringify(newBatch([b, a], "parallel"));
    localStorage.setItem(BATCH_KEY, raw);
    if (mode === "조회 실패") listApi.mockRejectedValueOnce(new Error("timeout"));
    else listApi.mockResolvedValueOnce({ items: [a, { ...b, state: "running", revision: "6" }], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    const check = [...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.restore.parallelCheck"))!;
    act(() => check.focus());
    listApi.mockClear().mockResolvedValue({ items: [
      { ...a, state: "running", revision: "6" }, { ...b, state: "completed", revision: "7" },
    ], next_cursor: null });
    if (mode !== "세대 변경") act(() => publishTransportStatus({ connected: false, generation: 1 }));
    const connected = { connected: true, generation: mode === "세대 변경" ? 2 : 1 };
    act(() => publishTransportStatus(connected));
    expect(panel().querySelector("ol")).toBeNull();
    expect(panel().querySelector("[role=status]")?.textContent).toContain(t("missions.batch.restore.nextList"));
    await flushAsync();
    act(() => publishTransportStatus(connected));
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    expect(listApi).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
  } finally {
    dispose();
    resetTransportFeedForTests();
    resetMissionConnectionForTests();
  }
});

it.each(["마지막 페이지", "남은 페이지"])("관제를 닫아도 이전 연결의 요약 응답이 새 복구 조회를 막거나 덮어쓰지 않는다 · %s", async mode => {
  publishTransportStatus({ connected: true, generation: 1 });
  const { a, b, ui, listApi, control, dispose } = await setup();
  let finish!: () => void;
  let confirm!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const fresh = new Promise<void>(resolve => { confirm = resolve; });
  try {
    const raw = JSON.stringify(newBatch([b, a], "parallel"));
    localStorage.setItem(BATCH_KEY, raw);
    await act(async () => { await restoreMissionBatch(); });
    ui.rerender(<div />);
    const updated = { items: [
      { ...a, state: "running" as const, revision: "6" }, { ...b, state: "completed" as const, revision: "7" },
    ], next_cursor: null };
    listApi.mockClear().mockImplementationOnce(async () => {
      await pending;
      return { items: [a, b].map(m => ({ ...m, state: "completed" as const, revision: "9" })),
        next_cursor: mode === "남은 페이지" ? "old" : null };
    }).mockImplementationOnce(async () => { await fresh; return updated; }).mockResolvedValue(updated);
    const refresh = useMissionStore.getState().refreshSummaries;
    const old = refresh();
    publishTransportStatus({ connected: false, generation: 1 });
    publishTransportStatus({ connected: true, generation: 2 });
    expect(listApi).toHaveBeenCalledTimes(1);
    const current = refresh();
    expect(current).not.toBe(old);
    expect(listApi).toHaveBeenCalledTimes(2);
    finish();
    await expect(old).resolves.toBe(false);
    expect(useMissionStore.getState().missions[a.id].state).toBe("draft");
    expect(useMissionBatch.getState().recovery?.reason).toBe("nextList");
    expect(refresh()).toBe(current);
    confirm();
    await expect(current).resolves.toBe(true);
    expect(listApi).toHaveBeenCalledTimes(3);
    for (const [request] of listApi.mock.calls) expect(request.cursor).toBeNull();
    expect(useMissionBatch.getState().batch?.mode).toBe("parallel");
    expect(useMissionStore.getState().missions[a.id].state).toBe("running");
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(control).not.toHaveBeenCalled();
  } finally {
    finish();
    confirm();
    dispose();
    resetTransportFeedForTests();
    resetMissionConnectionForTests();
  }
});

it("같은 클라이언트를 다시 등록한 후 조회가 실패해도 이전 연결의 시작 확인 건수를 재사용하지 않는다", async () => {
  const { a, b, panel, client, control, listApi, dispose } = await setup();
  try {
    localStorage.setItem(BATCH_KEY, JSON.stringify(newBatch([b, a], "parallel")));
    listApi.mockResolvedValueOnce({ items: [a, { ...b, state: "running", revision: "6" }], next_cursor: null });
    await act(async () => { await restoreMissionBatch(); });
    expect(panel().querySelectorAll("li")).toHaveLength(2);
    act(() => { setMissionClient(null); setMissionClient(client); });
    expect(panel().querySelector("ol")).toBeNull();
    listApi.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await restoreMissionBatch(); });
    expect(panel().textContent).toContain(t("missions.batch.restore.unavailable"));
    expect(panel().textContent).not.toContain(t("missions.batch.restore.previous"));
    expect(panel().querySelector("ol")).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it.each(["상태만 다시 확인", "기록 삭제", "조회 도중 교체"] as const)(
  "병렬 복구에서 %s 시 다른 창의 순차 묶음을 시작하거나 삭제하지 않는다", async action => {
    const { a, b, c, panel, control, listApi, dispose } = await setup(true);
    try {
      const completed = { ...b, title: a.title, state: "completed" as const, revision: "7" };
      listApi.mockResolvedValue({ items: [a, completed, c], next_cursor: null });
      localStorage.setItem(BATCH_KEY, JSON.stringify(newBatch([b, a], "parallel")));
      await act(async () => { await restoreMissionBatch(); });
      const alert = () => panel().querySelector("[role=alert]")!;
      expect(alert().textContent).toContain(t("missions.batch.restore.counts", { confirmed: 1, unconfirmed: 1 }));
      const rows = panel().querySelectorAll("li");
      expect(rows[0].querySelector("button")?.textContent).toBe([a.title, b.repository_path, b.id].join(" · "));
      expect(rows[1].querySelector("button")?.textContent).toBe([a.title, a.repository_path, a.id].join(" · "));
      expect(rows[1].textContent).toContain(t("missions.batch.restore.unconfirmed"));

      const replacement = { ...newBatch([b, c], "sequential"), through: 0 };
      const raw = JSON.stringify(replacement);
      const button = (label: string) => [...panel().querySelectorAll("button")].find(node => node.textContent === label)!;
      const actionButton = button(t(action === "기록 삭제" ? "missions.batch.restore.discard" : "missions.batch.restore.parallelCheck"));
      listApi.mockClear();
      actionButton.focus();
      if (action !== "조회 도중 교체") localStorage.setItem(BATCH_KEY, raw);
      click(actionButton);
      if (action === "조회 도중 교체") localStorage.setItem(BATCH_KEY, raw);
      await flushAsync();
      expect(listApi).toHaveBeenCalledTimes(action === "조회 도중 교체" ? 1 : 0);
      expect(alert().textContent).toContain(t("missions.batch.restore.replaced"));
      expect(alert().textContent).toContain(t("missions.batch.sequential"));
      const queue = panel().querySelector("ol")!;
      expect([...queue.querySelectorAll("li")].map(row => row.textContent)).toEqual([
        [completed.title, b.repository_path, b.id, t("missions.batch.restore.unconfirmed")].join(" · "),
        [c.title, c.repository_path, c.id, t("missions.batch.waiting")].join(" · "),
      ]);
      const resume = button(t("missions.batch.restore.check"));
      expect(resume.getAttribute("aria-describedby")).toBe([alert().id, queue.id].join(" "));
      await act(async () => { await restoreMissionBatch(); });
      const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
      dispatch(resume, repeat);
      expect(repeat.defaultPrevented).toBe(true);
      expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
      expect(control).not.toHaveBeenCalled();
      click(resume);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({
        mission_id: c.id, action: "start", request_id: replacement.requests[1].requestId,
      }));
    } finally { dispose(); }
  },
);

it("순차 복구 기록을 삭제하지 못하면 재연결 후에도 다음 작업을 시작하지 않고 다시 삭제할 수 있다", async () => {
  const { a, b, panel, control, listApi, client, dispose } = await setup();
  const remove = vi.spyOn(localStorage, "removeItem");
  try {
    const raw = JSON.stringify({ ...newBatch([b, a], "sequential"), through: 0 });
    localStorage.setItem(BATCH_KEY, raw);
    await act(async () => { await restoreMissionBatch(); });
    listApi.mockClear().mockResolvedValue({ items: [{ ...b, revision: "6", state: "completed" }, a], next_cursor: null });
    remove.mockImplementationOnce(() => { throw new Error("storage unavailable"); });
    const discard = () => [...panel().querySelectorAll("button")].find(node => node.textContent === t("missions.batch.restore.discard"))!;
    click(discard());
    await flushAsync();
    expect(listApi).not.toHaveBeenCalled();
    act(() => { setMissionClient(null); setMissionClient(client); });
    // 재등록 시 관제 목록 자체는 갱신하되 대기열 복구용 조회는 추가하지 않는다.
    expect(listApi).toHaveBeenCalledTimes(1);
    listApi.mockClear();
    await act(async () => { await restoreMissionBatch(); });
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.restore.storage"));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(listApi).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    click(discard());
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { remove.mockRestore(); dispose(); }
});

it.each(["finished", "missing", "offline", "invalid"] as const)(
  "병렬 복원 중 %s 상태는 시작 요청을 추가하지 않는다", async reason => {
    const { a, b, start, panel, listApi, client, control, dispose } = await setup();
    try {
      setValue(panel().querySelector("select")!, "parallel");
      click(start);
      await flushAsync();
      act(() => { setMissionClient(null); setMissionClient(client); });
      const completed = { ...b, state: "completed" as const, revision: "7" };
      listApi.mockResolvedValue({ items: reason === "missing" ? [completed] :
        [completed, { ...a, state: "failed", revision: "7" }], next_cursor: null });
      if (reason === "offline") listApi.mockRejectedValueOnce(new Error("offline"));
      if (reason === "invalid") {
        const saved = JSON.parse(localStorage.getItem(BATCH_KEY)!);
        localStorage.setItem(BATCH_KEY, JSON.stringify({ ...saved, through: 0 }));
      }
      await act(async () => { await restoreMissionBatch(); });
      if (reason === "finished") {
        expect(useMissionBatch.getState()).toMatchObject({ batch: null, recovery: null });
      } else {
        const key = reason === "missing" ? "parallelUnknown" : reason === "offline" ? "unavailable" : "invalid";
        expect(panel().querySelector("[role=alert]")?.textContent).toContain(t(`missions.batch.restore.${key}`));
        expect(localStorage.getItem(BATCH_KEY)).not.toBeNull();
        click([...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.restore.discard"))!);
      }
      expect(localStorage.getItem(BATCH_KEY)).toBeNull();
      expect(control).toHaveBeenCalledTimes(2);
    } finally { dispose(); }
  },
);

it("관제 순차 실행은 창을 닫아도 앞 작업의 완료를 기다리고 다음 초안을 한 번만 시작한다", async () => {
  const { a, b, start, panel, control, list, listApi, notify, ui, dispose } = await setup();
  try {
    click(start);
    await flushAsync();
    expect(panel().textContent).toContain(t("missions.batch.waiting"));
    ui.rerender(<div />);
    for (const state of ["running", "paused"] as const) {
      act(() => upsertMissionSummaries([{ ...b, state, revision: state === "running" ? "6" : "7" }]));
      expect(control).toHaveBeenCalledTimes(1);
    }
    listApi.mockResolvedValue({ items: [a, { ...b, revision: "8", state: "completed" }], next_cursor: null });
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 2; i++) {
        notify({ kind: "mission.changed", payload: { mission_id: b.id, latest_seq: "8" } });
        await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      }
    } finally { vi.useRealTimers(); }
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual(["b", "a"]);
    ui.rerender(list);
    await flushAsync();
    act(() => upsertMissionSummaries([{ ...a, revision: "6", state: "completed" }]));
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 2, total: 2 }));
  } finally { dispose(); }
});

it.each(["한 건 제외", "모두 취소"])("연결이 끊긴 동안 순차 대기열에서 %s한 결과를 관제 창을 닫아도 유지한다", async mode => {
  publishTransportStatus({ connected: true, generation: 1 });
  const { a, b, c, start, panel, ui, listApi, control, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    const raw = localStorage.getItem(BATCH_KEY)!;
    const original = JSON.parse(raw);
    const completed = { ...b, state: "completed" as const, revision: "7" };
    act(() => publishTransportStatus({ connected: false, generation: 1 }));
    act(() => upsertMissionSummaries([completed]));
    expect(control).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(panel().querySelector("[role=status]")?.textContent).toContain(t("missions.batch.waitingForConnection"));
    if (mode === "한 건 제외") {
      click(panel().querySelector(`[data-remove-queued="${a.id}"]`));
      expect(JSON.parse(localStorage.getItem(BATCH_KEY)!).requests).toEqual([original.requests[0], original.requests[2]]);
    } else {
      click([...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.stopWaiting"))!);
      expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    }
    ui.rerender(<div />);
    listApi.mockClear().mockResolvedValue({ items: [a, completed, c], next_cursor: null });
    act(() => publishTransportStatus({ connected: true, generation: 1 }));
    await flushAsync();
    if (mode === "한 건 제외") {
      expect(control.mock.calls.map(([p]) => [p.mission_id, p.request_id])).toEqual([
        [b.id, original.requests[0].requestId], [c.id, original.requests[2].requestId],
      ]);
    } else {
      expect(listApi).not.toHaveBeenCalled();
      expect(control).toHaveBeenCalledTimes(1);
    }
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
  } finally {
    dispose();
    resetTransportFeedForTests();
    resetMissionConnectionForTests();
  }
});

it.each(["늦은 성공", "늦은 실패", "세대 교체"])("순차 시작 응답 대기 중 연결 변경 시 서버 확인 후 다음 초안만 시작한다 · %s", async mode => {
  publishTransportStatus({ connected: true, generation: 1 });
  const { a, b, start, panel, ui, listApi, control, dispose } = await setup();
  let finish!: () => void;
  const old = new Promise<void>(resolve => { finish = resolve; });
  let confirm!: () => void;
  const fresh = new Promise<void>(resolve => { confirm = resolve; });
  try {
    control.mockImplementationOnce(async () => {
      await old;
      if (mode === "늦은 실패") throw new Error("offline");
      return { mission_id: b.id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    click(start);
    const raw = localStorage.getItem(BATCH_KEY)!;
    if (mode !== "세대 교체") {
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      await act(async () => { finish(); await old; });
      expect(panel().textContent).toContain(t("missions.batch.restore.unconfirmed"));
      expect(panel().textContent).not.toContain(t("missions.batch.skipped"));
    }
    ui.rerender(<div />);
    listApi.mockClear().mockImplementationOnce(async () => {
      await fresh;
      return { items: [a, { ...b, state: "completed", revision: "7" }], next_cursor: null };
    });
    act(() => publishTransportStatus({ connected: true, generation: 2 }));
    expect(listApi).toHaveBeenCalledTimes(1);
    expect(useMissionBatch.getState().recovery?.reason).toBe("checking");
    expect(control).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    await act(async () => { confirm(); await fresh; });
    await act(async () => { finish(); await old; });
    await flushAsync();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id, a.id]);
    expect(control.mock.calls[1][0].request_id).toBe(JSON.parse(raw).requests[1].requestId);
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
  } finally {
    finish();
    confirm();
    dispose();
    resetTransportFeedForTests();
    resetMissionConnectionForTests();
  }
});

it.each([
  ["시작 미확인", "unknown"],
  ["완료 상태 불일치", "unavailable"],
  ["대기 초안 변경", "changed"],
  ["다른 창의 기록 교체", "replaced"],
] as const)("재접속 후 %s 시 대기열을 보존하고 시작 요청을 보내지 않는다", async (mode, reason) => {
  publishTransportStatus({ connected: true, generation: 1 });
  const { a, b, start, ui, listApi, control, dispose } = await setup();
  try {
    click(start);
    await flushAsync();
    ui.rerender(<div />);
    act(() => publishTransportStatus({ connected: false, generation: 1 }));
    if (mode === "완료 상태 불일치") {
      act(() => upsertMissionSummaries([{ ...b, state: "completed", revision: "7" }]));
    }
    if (mode === "다른 창의 기록 교체") {
      localStorage.setItem(BATCH_KEY, JSON.stringify({ ...newBatch([a, b], "sequential"), through: 0 }));
    }
    const raw = localStorage.getItem(BATCH_KEY);
    expect(raw).not.toBeNull();
    const previous = mode === "시작 미확인" ? b : { ...b, revision: "6",
      state: mode === "완료 상태 불일치" ? "running" as const : "completed" as const };
    const draft = mode === "대기 초안 변경" ? { ...a, revision: "6" } : a;
    listApi.mockClear().mockResolvedValue({ items: [previous, draft], next_cursor: null });
    act(() => publishTransportStatus({ connected: true, generation: 2 }));
    await flushAsync();
    expect(listApi).toHaveBeenCalledTimes(mode === "다른 창의 기록 교체" ? 0 : 1);
    expect(useMissionBatch.getState().recovery?.reason).toBe(reason);
    expect(control).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
  } finally {
    dispose();
    resetTransportFeedForTests();
    resetMissionConnectionForTests();
  }
});

it.each(["수정", "활성 목록 누락"] as const)("실패 후 다음 초안이 %s 상태면 대기를 보존하고 확인 위치로 이동한다", async change => {
  const { a, b, c, start, panel, listApi, control, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    const failed = { ...b, state: "failed" as const, revision: "7" };
    act(() => upsertMissionSummaries([failed]));
    const raw = localStorage.getItem(BATCH_KEY)!;
    const resume = useMissionBatch.getState().batch!.failure!.resume;
    const button = (text: string) => [...panel().querySelectorAll("button")].find(node => node.textContent === text);
    const skip = () => button(t("missions.batch.skipFailed"));
    skip()!.focus();
    if (change === "수정") {
      act(() => upsertMissionSummaries([{ ...a, revision: "6" }]));
    } else {
      listApi.mockResolvedValueOnce({ items: [failed, c], next_cursor: null });
      await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    }
    expect(skip()).toBeUndefined();
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    const review = button(t("missions.batch.reviewNext"))!;
    const message = document.getElementById(review.getAttribute("aria-describedby")!)!;
    expect(message.textContent).toContain(t("missions.batch.failedBlocked", { title: b.title }));
    expect(message.textContent).toContain(t("missions.batch.nextDraft", { title: a.title }));
    click(review);
    expect(document.activeElement).toBe(panel().querySelector('[data-batch-mission="a"]'));
    act(() => resume(a.id));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    expect(panel().querySelectorAll("[data-remove-queued]")).toHaveLength(2);
    if (change === "수정") {
      click(panel().querySelector('[data-remove-queued="a"]'));
      act(() => resume(a.id));
    } else {
      listApi.mockResolvedValueOnce({ items: [failed, a, c], next_cursor: null });
      await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    }
    const next = change === "수정" ? c : a;
    expect(control).toHaveBeenCalledTimes(1);
    expect(panel().textContent).toContain(t("missions.batch.nextDraft", { title: next.title }));
    click(skip()!);
    await flushAsync();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id, next.id]);
  } finally { dispose(); }
});

it("실패 후 뒤쪽 초안만 변경되면 바로 다음 초안은 계속 시작할 수 있다", async () => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    act(() => upsertMissionSummaries([{ ...b, state: "failed", revision: "7" }, { ...c, revision: "6" }]));
    expect(panel().querySelector('[data-remove-queued="c"]')?.hasAttribute("aria-describedby")).toBe(true);
    click([...panel().querySelectorAll("button")].find(node => node.textContent === t("missions.batch.skipFailed"))!);
    await flushAsync();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id, a.id]);
    expect(panel().querySelector('[data-remove-queued="c"]')).not.toBeNull();
  } finally { dispose(); }
});

it.each(["completed", "failed"] as const)("순차 대기 중 한 건만 제외하고 앞 작업의 %s 이후 원래 요청 ID로 다음 작업을 시작한다", async state => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    const original = JSON.parse(localStorage.getItem(BATCH_KEY)!);
    if (state === "failed") act(() => upsertMissionSummaries([{ ...b, state, revision: "7" }]));
    const queued = () => [...panel().querySelectorAll<HTMLButtonElement>("[data-remove-queued]")];
    expect(queued().map(button => button.dataset.removeQueued)).toEqual([a.id, c.id]);
    const remove = queued()[0];
    expect(remove.getAttribute("aria-label")).toBe(t("missions.board.removeQueuedMission", { title: a.title, position: 2 }));
    remove.focus();
    click(remove);
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    expect(queued().map(button => button.dataset.removeQueued)).toEqual([c.id]);
    expect(queued()[0].getAttribute("aria-label")).toBe(t("missions.board.removeQueuedMission", { title: c.title, position: 2 }));
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!)).toEqual({
      ...original, requests: [original.requests[0], original.requests[2]],
    });
    expect(control).toHaveBeenCalledTimes(1);
    if (state === "failed") {
      const skip = [...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.skipFailed"))!;
      skip.focus();
      click(skip);
    } else {
      queued()[0].focus();
      act(() => upsertMissionSummaries([{ ...b, state, revision: "7" }]));
    }
    await flushAsync();
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    expect(queued()).toHaveLength(0);
    expect(control.mock.calls.map(([p]) => [p.action, p.mission_id, p.request_id])).toEqual([
      ["start", b.id, original.requests[0].requestId], ["start", c.id, original.requests[2].requestId],
    ]);
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
  } finally { dispose(); }
});

it.each(["관제 열림", "관제 닫힘", "최신 목록 반영 후"])(
  "묶음 시작 직전에 요청한 전체 목록이 늦게 도착하면 마지막으로 반영한 목록과 비교한다 · %s", async mode => {
    const { a, b, start, ui, panel, control, client, listApi, dispose } = await setup();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    listApi.mockClear().mockImplementationOnce(async () => {
      await pending;
      return { items: [b], next_cursor: null };
    });
    const background = useMissionStore.getState().refreshSummaries();
    try {
      const newer = mode === "최신 목록 반영 후";
      if (newer) {
        const current = await listAllMissions(client, false);
        act(() => upsertMissionSummaries(current));
      }
      click(start);
      await flushAsync();
      if (mode === "관제 닫힘") ui.rerender(<div />);
      // 시작 응답이 예약한 후속 조회가 실패해도 직전에 확인한 전체 목록을 유지한다.
      listApi.mockRejectedValueOnce(new Error("offline"));
      await act(async () => { finish(); await background; });
      expect(listApi).toHaveBeenCalledTimes(newer ? 3 : 2);
      expect(control).toHaveBeenCalledTimes(1);
      expect(!!useMissionBatch.getState().batch?.entries[1].missing).toBe(!newer);
      if (mode === "관제 열림") {
        expect(panel().querySelector("[role=alert]")?.textContent).toBe(t("missions.batch.queueChanged", { title: a.title }));
      }
      act(() => upsertMissionSummaries([{ ...b, state: "completed", revision: "7" }]));
      await flushAsync();
      expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual(newer ? [b.id, a.id] : [b.id]);
    } finally { finish(); await background; dispose(); }
  },
);

it.each(["관제 열림", "관제 닫힘"])("앞 작업 완료와 대기 초안 누락을 한 목록에서 확인하면 시작 요청을 보내지 않는다 · %s", async mode => {
  const { a, b, c, start, ui, panel, control, listApi, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    if (mode === "관제 닫힘") ui.rerender(<div />);
    listApi.mockClear().mockResolvedValue({ items: [{ ...b, state: "completed", revision: "7" }, c], next_cursor: null });
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    await flushAsync();
    // 개별 요약에는 이전 초안이 남아 있어도 전체 목록의 누락을 우선한다.
    expect(useMissionStore.getState().missions[a.id].state).toBe("draft");
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id]);
    expect(useMissionBatch.getState().batch?.entries.map(entry => entry.status)).toEqual(["sent", "error", "skipped"]);
    if (mode === "관제 열림") expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.error.stale"));
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    expect(listApi).toHaveBeenCalledTimes(1);
  } finally { dispose(); }
});

it("앞 작업 완료가 반영된 직후 대기를 취소하면 예약된 다음 시작도 취소한다", async () => {
  const { b, start, control, dispose } = await setup();
  try {
    click(start);
    await flushAsync();
    act(() => {
      upsertMissionSummaries([{ ...b, state: "completed", revision: "7" }]);
      useMissionBatch.getState().batch!.stopWaiting();
    });
    await flushAsync();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id]);
    expect(useMissionBatch.getState().batch?.entries[1].status).toBe("skipped");
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
  } finally { dispose(); }
});

it.each(["직접 제외", "원본 복귀"])("전체 목록에서 빠진 순차 초안만 경고하고 %s 후 원래 순서로 이어 간다", async mode => {
  const { a, b, c, start, panel, control, client, listApi, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    const running = { ...b, state: "running" as const, revision: "6" };
    const alert = () => panel().querySelector('[data-remove-queued="a"]')?.closest("li")?.querySelector("[role=alert]");
    listApi.mockResolvedValueOnce({ items: [running, c], next_cursor: null });
    const archived = await listAllMissions(client, true);
    act(() => upsertMissionSummaries(archived));
    expect(alert()).toBeNull();
    const older = await listAllMissions(client, false);
    listApi.mockResolvedValueOnce({ items: [running, c], next_cursor: null });
    await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    expect(alert()?.textContent).toBe(t("missions.batch.queueChanged", { title: a.title }));
    const remove = panel().querySelector<HTMLButtonElement>('[data-remove-queued="a"]')!;
    expect(remove.getAttribute("aria-describedby")).toBe(alert()?.id);
    expect(panel().querySelector('[data-remove-queued="c"]')?.hasAttribute("aria-describedby")).toBe(false);
    act(() => {
      upsertMissionSummaries([a]);
      upsertMissionSummaries(older);
    });
    expect(alert()?.textContent).toBe(t("missions.batch.queueChanged", { title: a.title }));
    if (mode === "직접 제외") click(remove);
    else {
      listApi.mockResolvedValueOnce({ items: [running, c], next_cursor: "last" })
        .mockResolvedValueOnce({ items: [a], next_cursor: null });
      await act(async () => { await useMissionStore.getState().refreshSummaries(); });
    }
    expect(panel().querySelector("[role=alert]")).toBeNull();
    expect(control).toHaveBeenCalledTimes(1);
    act(() => upsertMissionSummaries([{ ...b, state: "completed", revision: "7" }]));
    await flushAsync();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id, mode === "직접 제외" ? c.id : a.id]);
  } finally { dispose(); }
});

it.each(["edited", "running", "archived"] as const)("대기 중 %s 상태가 된 동명 작업을 미리 구별하고 제외하면 다음 초안이 정상 시작된다", async change => {
  const { a, b, c, start, panel, control, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    act(() => upsertMissionSummaries([{
      ...a, title: c.title, revision: "6", state: change === "running" ? "running" : "draft",
      archived_at: change === "archived" ? a.created_at : null,
    }]));
    const remove = panel().querySelector<HTMLButtonElement>('[data-remove-queued="a"]')!;
    const label = [c.title, a.repository_path, a.id].join(" · ");
    expect(remove.getAttribute("aria-label")).toContain(label);
    const alert = remove.closest("li")!.querySelector("[role=alert]")!;
    expect(remove.getAttribute("aria-describedby")).toBe(alert.id);
    expect(alert.textContent).toBe(t("missions.batch.queueChanged", { title: label }));
    if (change === "running") expect(remove.closest("li")!.textContent).toContain(t("missions.missionState.running"));
    expect(panel().querySelector('[data-remove-queued="c"]')?.hasAttribute("aria-describedby")).toBe(false);
    expect(control).toHaveBeenCalledTimes(1);
    click(remove);
    expect(panel().querySelector("[role=alert]")).toBeNull();
    act(() => upsertMissionSummaries([{ ...b, state: "completed", revision: "7" }]));
    await flushAsync();
    expect(control.mock.calls.map(([p]) => [p.action, p.mission_id])).toEqual([["start", b.id], ["start", c.id]]);
  } finally { dispose(); }
});

it("시작 응답 전에 마지막 대기를 제외하면 실행 중인 요청만 남기고 검색 초점을 유지한다", async () => {
  const { b, start, panel, ui, control, dispose } = await setup();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    control.mockImplementationOnce(async () => {
      await pending;
      return { mission_id: b.id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    click(start);
    const remove = panel().querySelector<HTMLButtonElement>("[data-remove-queued]")!;
    remove.focus();
    click(remove);
    expect(panel().querySelectorAll("li")).toHaveLength(1);
    expect(panel().textContent).toContain(t("missions.batch.sending"));
    expect(panel().textContent).not.toContain(t("missions.batch.stopWaiting"));
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
    search.focus();
    await act(async () => release());
    act(() => upsertMissionSummaries([{ ...b, revision: "7", state: "completed" }]));
    expect(control.mock.calls.map(([p]) => [p.action, p.mission_id])).toEqual([["start", b.id]]);
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 1, total: 1 }));
    expect(document.activeElement).toBe(search);
  } finally { release(); dispose(); }
});

it.each(["시작 응답 전", "실패 후", "완료 직후", "알림 지연", "관제 닫힘"])(
  "다른 창에서 순차 대기를 취소하면 전송한 작업만 유지한다 · %s", async timing => {
    const { a, b, start, panel, ui, control, dispose } = await setup(true);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    try {
      if (timing === "시작 응답 전") control.mockImplementationOnce(async () => {
        await pending;
        return { mission_id: b.id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      click(start);
      await flushAsync();
      if (timing === "실패 후") act(() => upsertMissionSummaries([{ ...b, state: "failed", revision: "7" }]));
      const batch = useMissionBatch.getState().batch!;
      const raw = localStorage.getItem(BATCH_KEY)!;
      const clear = timing === "관제 닫힘";
      if (clear) ui.rerender(<div />);
      else act(() => panel().querySelector<HTMLButtonElement>("[data-remove-queued]")!.focus());
      // 지연된 삭제 알림과 다른 키의 알림은 현재 대기열을 변경하지 않는다.
      const notify = (key: string | null) => window.dispatchEvent(new StorageEvent("storage", { key, oldValue: raw }));
      act(() => { notify(BATCH_KEY); });
      expect(useMissionBatch.getState().batch).toBe(batch);
      localStorage.removeItem(BATCH_KEY);
      act(() => { notify("unrelated"); });
      expect(useMissionBatch.getState().batch).toBe(batch);
      const completed = { ...b, state: "completed" as const, revision: "8" };
      if (timing === "알림 지연") {
        act(() => upsertMissionSummaries([completed]));
        await flushAsync();
      } else {
        act(() => {
          if (timing === "완료 직후") upsertMissionSummaries([completed]);
          notify(clear ? null : BATCH_KEY);
        });
      }
      const stopped = useMissionBatch.getState().batch!;
      expect(stopped.entries.map(entry => entry.status)).toEqual([
        timing === "시작 응답 전" ? "sending" : "sent", "skipped", "skipped",
      ]);
      expect(stopped.failure).toBeUndefined();
      act(() => { notify(BATCH_KEY); });
      expect(useMissionBatch.getState().batch).toBe(stopped);
      if (!clear) {
        expect(panel().querySelector("[data-remove-queued]")).toBeNull();
        expect(panel().textContent).not.toContain(t("missions.batch.stopWaiting"));
        expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
      }
      await act(async () => { batch.failure?.resume(a.id); finish(); });
      await flushAsync();
      act(() => upsertMissionSummaries([completed]));
      await flushAsync();
      expect(useMissionBatch.getState().batch?.entries[0].status).toBe("sent");
      expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([b.id]);
      expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    } finally { finish(); dispose(); }
  },
);

it.each(["대기 취소", "모두 완료"])("순차 실행 결과를 닫을 때 다른 창의 새 기록을 검토 대상으로 표시한다 · %s", async end => {
  const { a, b, start, panel, control, listApi, dispose } = await setup();
  try {
    click(start);
    await flushAsync();
    if (end === "대기 취소") {
      click([...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.stopWaiting"))!);
    } else {
      for (const mission of [b, a]) {
        act(() => upsertMissionSummaries([{ ...mission, state: "completed", revision: "7" }]));
        await flushAsync();
      }
    }
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    listApi.mockClear();
    const raw = JSON.stringify(newBatch([a, b], "parallel"));
    const dismiss = [...panel().querySelectorAll("button")].find(btn => btn.textContent === t("missions.batch.dismiss"))!;
    dismiss.focus();
    localStorage.setItem(BATCH_KEY, raw);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: BATCH_KEY })); });
    expect(document.activeElement).toBe(dismiss);
    click(dismiss);
    expect(useMissionBatch.getState()).toMatchObject({ batch: null, recovery: { reason: "replaced", raw, parallel: true } });
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.restore.replaced"));
    expect(document.activeElement).toBe(panel().querySelector("button[aria-describedby]"));
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual(end === "대기 취소" ? [b.id] : [b.id, a.id]);
    expect(listApi).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
  } finally { dispose(); }
});

it.each(["순차", "병렬", "손상"])("다른 창에서 실행 중인 순차 대기열을 교체하면 새 기록을 덮어쓰거나 실행하지 않는다 · %s", async mode => {
  const { a, b, c, start, panel, control, listApi, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    const previous = useMissionBatch.getState().batch!;
    const replacement = mode === "손상" ? "{" : JSON.stringify(mode === "병렬"
      ? newBatch([a, c], "parallel") : { ...newBatch([b, c], "sequential"), through: 0 });
    listApi.mockClear();
    localStorage.setItem(BATCH_KEY, replacement);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: BATCH_KEY })); });
    const reason = mode === "손상" ? "invalid" : "replaced";
    expect(useMissionBatch.getState()).toMatchObject({ batch: null, recovery: { raw: replacement, reason } });
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t(`missions.batch.restore.${reason}`));
    act(() => {
      previous.stopWaiting();
      previous.removeWaiting(a.id);
      upsertMissionSummaries([{ ...b, state: "completed", revision: "7" }]);
    });
    await flushAsync();
    expect(listApi).not.toHaveBeenCalled();
    expect(control).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(BATCH_KEY)).toBe(replacement);
  } finally { dispose(); }
});

it("다른 창에서 대기열 기록을 바꾼 경우 개별 제외로 덮어쓰지 않고 복구 버튼에 초점을 둔다", async () => {
  const { start, panel, control, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    const saved = JSON.parse(localStorage.getItem(BATCH_KEY)!);
    const remote = JSON.stringify({ ...saved, requests: saved.requests.slice(0, 2) });
    localStorage.setItem(BATCH_KEY, remote);
    const remove = panel().querySelector<HTMLButtonElement>("[data-remove-queued]")!;
    remove.focus();
    click(remove);
    expect(localStorage.getItem(BATCH_KEY)).toBe(remote);
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.restore.replaced"));
    expect(panel().querySelectorAll("li")).toHaveLength(2);
    expect(document.activeElement).toBe(panel().querySelector("button[aria-describedby]"));
    expect(control).toHaveBeenCalledTimes(1);
  } finally { dispose(); }
});

it.each(["개별 제외", "전체 대기 취소"] as const)(
  "%s 저장 실패 시 원래 대기열을 보여 주고 재연결만으로는 이어서 실행하지 않는다", async action => {
    const { a, b, c, start, panel, control, listApi, client, dispose } = await setup(true);
    const write = vi.spyOn(localStorage, "setItem");
    const remove = vi.spyOn(localStorage, "removeItem");
    try {
      click(start);
      await flushAsync();
      const raw = localStorage.getItem(BATCH_KEY)!;
      const button = (label: string) => [...panel().querySelectorAll("button")].find(node => node.textContent === label)!;
      const fail = () => { throw new Error("storage unavailable"); };
      if (action === "개별 제외") {
        write.mockImplementationOnce(fail);
        click(panel().querySelector('[data-remove-queued="a"]'));
      } else {
        remove.mockImplementationOnce(fail);
        click(button(t("missions.batch.stopWaiting")));
      }
      const alert = panel().querySelector("[role=alert]")!;
      expect(alert.textContent).toContain(t("missions.batch.restore.reviewSaved"));
      const queue = panel().querySelector("ol")!;
      expect([...queue.querySelectorAll("li")].map(row => row.textContent)).toEqual(
        [b, a, c].map((m, i) => [m.title, m.repository_path, m.id,
          t(i ? "missions.batch.waiting" : "missions.batch.restore.unconfirmed")].join(" · ")),
      );
      const resume = button(t("missions.batch.restore.check"));
      expect(resume.getAttribute("aria-describedby")).toBe([alert.id, queue.id].join(" "));
      listApi.mockResolvedValue({ items: [{ ...b, state: "completed", revision: "7" }, a, c], next_cursor: null });
      const reconnect = async () => {
        act(() => { setMissionClient(null); setMissionClient(client); });
        await act(async () => { await restoreMissionBatch(); });
        expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
        expect(control).toHaveBeenCalledTimes(1);
      };
      await reconnect();
      click(resume);
      expect(panel().querySelector("[role=status]")?.textContent).toContain(t("missions.batch.restore.checking"));
      await reconnect();
      click(button(t("missions.batch.restore.check")));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(2);
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
        mission_id: a.id, action: "start", request_id: JSON.parse(raw).requests[1].requestId,
      }));
    } finally { write.mockRestore(); remove.mockRestore(); dispose(); }
  },
);

it.each([
  ["취소 저장 실패", "unknown"],
  ["취소 저장 실패", "changed"],
  ["다른 창의 기록 교체", "changed"],
] as const)("%s 후 대조 결과가 %s이면 재연결해도 검토 중인 순차 대기열을 자동으로 실행하지 않는다", async (source, reason) => {
  const { a, b, c, start, panel, control, listApi, client, dispose } = await setup(true);
  const remove = vi.spyOn(localStorage, "removeItem");
  const button = (label: string) => [...panel().querySelectorAll("button")].find(node => node.textContent === label)!;
  const resume = () => button(t("missions.batch.restore.check"));
  try {
    click(start);
    await flushAsync();
    if (source === "취소 저장 실패") {
      remove.mockImplementationOnce(() => { throw new Error("storage unavailable"); });
      click(button(t("missions.batch.stopWaiting")));
    } else {
      localStorage.setItem(BATCH_KEY, JSON.stringify({ ...newBatch([b, c, a], "sequential"), through: 0 }));
      act(() => { window.dispatchEvent(new StorageEvent("storage", { key: BATCH_KEY })); });
    }
    const raw = localStorage.getItem(BATCH_KEY)!;
    const saved = JSON.parse(raw);
    const completed = { ...b, state: "completed" as const, revision: "7" };
    expect(panel().textContent).toContain(t("missions.batch.restore.reviewSaved"));
    listApi.mockResolvedValueOnce({ items: reason === "unknown" ? [b, a, c] : [completed, a], next_cursor: null });
    click(resume());
    await flushAsync();
    const alert = panel().querySelector("[role=alert]")!;
    expect(alert.textContent).toContain(t(`missions.batch.restore.${reason}`));
    expect(alert.textContent).toContain(t("missions.batch.restore.reviewSaved"));
    const queue = panel().querySelector("ol")!;
    expect(queue.children).toHaveLength(3);
    expect(resume().getAttribute("aria-describedby")).toBe(`${alert.id} ${queue.id}`);

    listApi.mockResolvedValue({ items: [completed, a, c], next_cursor: null });
    act(() => { setMissionClient(null); setMissionClient(client); });
    await flushAsync();
    listApi.mockClear();
    await act(async () => { await restoreMissionBatch(); });
    expect(listApi).not.toHaveBeenCalled();
    expect(control).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    const rows = panel().querySelectorAll("ol li");
    const order = source === "취소 저장 실패" ? [b, a, c] : [b, c, a];
    order.forEach((mission, index) => expect(rows[index].textContent).toContain(mission.title));
    click(resume());
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(2);
    expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
      mission_id: saved.requests[1].id, request_id: saved.requests[1].requestId, action: "start",
    }));
  } finally { remove.mockRestore(); dispose(); }
});

it("관제 순차 실행은 시작 응답 전에 대기를 취소해도 진행 중인 작업을 중단하거나 다음 작업을 시작하지 않는다", async () => {
  const { b, start, panel, control, dispose } = await setup();
  try {
    let release!: () => void;
    control.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { mission_id: b.id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    click(start);
    click([...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.stopWaiting"))!);
    expect(panel().textContent).toContain(t("missions.batch.skipped"));
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    await act(async () => release());
    act(() => upsertMissionSummaries([{ ...b, revision: "7", state: "completed" }]));
    expect(control.mock.calls.map(([p]) => [p.mission_id, p.action])).toEqual([["b", "start"]]);
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 1, total: 2 }));
  } finally { dispose(); }
});

it.each(["failed", "cancelled", "stop", "edited", "rejected", "disconnect"] as const)(
  "관제 순차 실행은 %s 이후 다음 작업을 제출하지 않는다", async reason => {
    const { a, b, start, panel, control, dispose } = await setup();
    try {
      if (reason === "rejected") control.mockRejectedValueOnce(new Error("offline"));
      click(start);
      await flushAsync();
      if (reason === "stop") click([...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.stopWaiting"))!);
      if (reason === "disconnect") act(() => setMissionClient(null));
      if (reason === "edited") act(() => upsertMissionSummaries([{ ...a, revision: "6" }]));
      const state = reason === "failed" || reason === "cancelled" ? reason : "completed";
      act(() => upsertMissionSummaries([{ ...b, revision: "7", state }]));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      if (reason === "edited" || reason === "rejected") expect(panel().querySelector("[role=alert]")).not.toBeNull();
      if (reason === "failed") {
        expect(panel().querySelector("[role=alert]")?.textContent).toContain(b.title);
        expect(panel().textContent).toContain(t("missions.batch.waiting"));
        click([...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.stopWaiting"))!);
        expect(localStorage.getItem(BATCH_KEY)).toBeNull();
        expect(control).toHaveBeenCalledTimes(1);
      }
      if (reason === "disconnect") expect(useMissionBatch.getState().batch).toBeNull();
      else expect(panel().textContent).not.toContain(t("missions.batch.skipFailed"));
      if (reason !== "edited" && reason !== "disconnect") expect(panel().textContent).toContain(t("missions.batch.skipped"));
    } finally { dispose(); }
  },
);

it("순차 실패 후 복원해도 선택을 기다리고 건너뛰면 다음 초안부터 한 번씩 이어 간다", async () => {
  const { a, b, c, start, panel, control, listApi, client, dispose } = await setup(true);
  try {
    click(start);
    await flushAsync();
    const failed = { ...b, state: "failed" as const, revision: "7" };
    act(() => upsertMissionSummaries([failed]));
    const restart = async () => {
      act(() => { setMissionClient(null); setMissionClient(client); });
      await act(async () => { await restoreMissionBatch(); });
    };
    listApi.mockResolvedValue({ items: [failed, a, c], next_cursor: null });
    await restart();
    expect(control).toHaveBeenCalledTimes(1);
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(b.title);
    const skip = [...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.skipFailed"))!;
    const running = { ...a, state: "running" as const, revision: "6" };
    listApi.mockResolvedValue({ items: [failed, running, c], next_cursor: null });
    click(skip);
    await flushAsync();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual(["b", "a"]);
    await restart();
    expect(panel().textContent).toContain(t("missions.batch.waiting"));
    expect(panel().textContent).not.toContain(t("missions.batch.skipFailed"));
    act(() => upsertMissionSummaries([{ ...a, state: "completed", revision: "7" }]));
    await flushAsync();
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual(["b", "a", "c"]);
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
  } finally { dispose(); }
});

it("앱 재시작 시 서버가 앞 작업 완료를 확인하면 저장한 요청 ID로 다음 초안만 한 번 시작한다", async () => {
  const { a, b, start, dispose } = await setup();
  click(start);
  await flushAsync();
  const raw = localStorage.getItem(BATCH_KEY)!;
  expect(raw).not.toContain(b.title);
  expect(raw).not.toContain(b.repository_path);
  const saved = JSON.parse(raw);
  expect(saved.through).toBe(0);
  dispose();
  resetAllMissionState();
  const { Workbench } = await import("../../app/Workbench");
  const client = installMockClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [a, { ...b, state: "completed", revision: "7" }], next_cursor: null });
  const control = vi.spyOn(client, "missionControl").mockImplementation(async () => {
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!).through).toBe(1);
    return { mission_id: a.id, revision: "6", event_seq: "6", entity_ids: [] };
  });
  useWorkbenchStore.setState({ modal: null, missionProtocol: null });
  const app = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  try {
    expect(control).not.toHaveBeenCalled();
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    await flushAsync(4);
    expect(control).toHaveBeenCalledWith({
      action: "start", mission_id: a.id, expected_revision: a.revision, request_id: saved.requests[1].requestId,
    });
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
    await restoreMissionBatch();
    expect(control).toHaveBeenCalledTimes(1);
  } finally { app.unmount(); client.dispose(); }
});

it("완료된 순차 대기열은 앱 재시작 후 관제에 다시 나타나거나 재제출되지 않는다", async () => {
  const { a, b, start, control, panel, dispose } = await setup();
  const completed = [b, a].map(m => ({ ...m, state: "completed" as const, revision: "7" }));
  try {
    click(start);
    await flushAsync();
    expect(localStorage.getItem(BATCH_KEY)).not.toBeNull();
    for (const mission of completed) {
      act(() => upsertMissionSummaries([mission]));
      await flushAsync();
    }
    expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual(["b", "a"]);
    expect(panel().textContent).toContain(t("missions.batch.progress", { done: 2, total: 2 }));
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
  } finally { dispose(); }

  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: completed, next_cursor: null });
  const restartedControl = vi.spyOn(client, "missionControl");
  expect(useMissionBatch.getState().batch).toBeNull();
  await restoreMissionBatch();
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  try {
    await flushAsync();
    expect(ui.container.textContent).toContain(a.title);
    expect(ui.container.querySelector(".mission-batch")).toBeNull();
    expect(useMissionBatch.getState()).toMatchObject({ batch: null, recovery: null });
    expect(restartedControl).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("순차 복원은 진행 중인 작업을 재제출하지 않고 완료 알림이 반복돼도 한 번만 이어 간다", async () => {
  const { a, b, start, client, control, listApi, dispose } = await setup();
  try {
    click(start);
    await flushAsync();
    act(() => { setMissionClient(null); setMissionClient(client); });
    listApi.mockResolvedValue({ items: [a, { ...b, state: "running", revision: "6" }], next_cursor: null });
    await act(async () => { await Promise.all([restoreMissionBatch(), restoreMissionBatch()]); });
    expect(control).toHaveBeenCalledTimes(1);
    expect(useMissionBatch.getState().batch?.entries.map(entry => entry.status)).toEqual(["sent", "waiting"]);
    for (const revision of ["7", "8"]) {
      act(() => upsertMissionSummaries([{ ...b, state: "completed", revision }]));
    }
    await flushAsync();
    expect(control.mock.calls.map(([params]) => params.mission_id)).toEqual(["b", "a"]);
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
  } finally { dispose(); }
});

it("제출 중 재시작하면 마지막 조회 상태와 상세 진입점을 표시하고 재확인 후 다음 초안만 제출한다", async () => {
  const { a, b, start, control, dispose } = await setup();
  let release!: () => void;
  control.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return { mission_id: b.id, revision: "6", event_seq: "6", entity_ids: [] };
  });
  click(start);
  const raw = localStorage.getItem(BATCH_KEY)!;
  expect(JSON.parse(raw).through).toBe(0);
  dispose();
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [b, a], next_cursor: null });
  const resumed = vi.spyOn(client, "missionControl").mockResolvedValue({
    mission_id: a.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  await restoreMissionBatch();
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  try {
    await flushAsync();
    const panel = () => ui.container.querySelector<HTMLElement>(".mission-batch")!;
    const alert = panel().querySelector("[role=alert]")!;
    expect(alert.textContent).toContain(t("missions.missionState.draft"));
    expect(alert.textContent).toContain(b.title);
    expect(alert.textContent).toContain(b.repository_path);
    click(alert.querySelector("button"));
    expect(selectActiveTab(useWorkbenchStore.getState())).toMatchObject({ missionId: b.id });
    await act(async () => release());
    const check = async () => {
      const button = [...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.restore.check"))!;
      button.focus();
      click(button);
      const status = panel().querySelector("[role=status]")!;
      expect(status.textContent).toContain(t("missions.batch.restore.checking"));
      expect(status.textContent).not.toContain(t("missions.batch.restore.discardHint"));
      expect(button.getAttribute("aria-describedby")).toBe(status.id);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(button);
      await flushAsync();
      return button;
    };
    const retry = await check();
    expect(document.activeElement).toBe(retry);
    expect(retry.getAttribute("aria-disabled")).toBe("false");
    expect(retry.getAttribute("aria-describedby")).toBe(panel().querySelector("[role=alert]")!.id);
    expect(resumed).not.toHaveBeenCalled();
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    list.mockResolvedValue({ items: [{ ...b, state: "completed", revision: "7" }, a], next_cursor: null });
    await check();
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(resumed).toHaveBeenCalledWith({
      action: "start", mission_id: a.id, expected_revision: a.revision, request_id: JSON.parse(raw).requests[1].requestId,
    });
    expect(panel().querySelector("[role=alert]")).toBeNull();
    expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
    expect(localStorage.getItem(BATCH_KEY)).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["unknown", "badRevision", "changed", "missing", "invalid", "unavailable"] as const)(
  "순차 복원 중 %s 상태는 이유를 표시하고 자동 제출하지 않는다", async reason => {
    const { a, b, start, panel, control, listApi, client, dispose } = await setup();
    try {
      let release!: () => void;
      control.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; });
        return { mission_id: b.id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      click(start);
      expect(localStorage.getItem(BATCH_KEY)).not.toBeNull();
      act(() => { setMissionClient(null); setMissionClient(client); });
      const first = reason === "unknown" ? b : {
        ...b, state: "completed" as const, revision: reason === "badRevision" ? "?" : "7",
      };
      listApi.mockResolvedValue({ items: reason === "missing" ? [first] :
        [first, reason === "changed" ? { ...a, revision: "6" } : a], next_cursor: null });
      if (reason === "invalid") localStorage.setItem(BATCH_KEY, "{");
      if (reason === "unavailable") listApi.mockRejectedValueOnce(new Error("offline"));
      await act(async () => { await restoreMissionBatch(); release(); });
      const message = reason === "missing" ? "changed" : reason === "badRevision" ? "unknown" : reason;
      expect(panel().querySelector("[role=alert]")?.textContent).toContain(t(`missions.batch.restore.${message}`));
      expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.restore.discardHint"));
      const actions = [...panel().querySelectorAll("button")].map(button => button.textContent);
      expect(actions).toContain(t(reason === "invalid" ? "missions.batch.restore.reread" : "missions.batch.restore.check"));
      if (reason === "invalid") expect(actions).not.toContain(t("missions.batch.restore.check"));
      expect(control).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem(BATCH_KEY)).not.toBeNull();
      const discard = [...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.restore.discard"))!;
      expect(discard.getAttribute("aria-describedby")).toBe(panel().querySelector("[role=alert]")!.id);
      discard.focus();
      click(discard);
      expect(document.activeElement).toBe(panel().querySelector("button[aria-expanded]"));
      expect(localStorage.getItem(BATCH_KEY)).toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
    } finally { dispose(); }
  },
);

it("복구 기록 삭제 후 묶음 버튼이 없으면 관제 검색으로 포커스를 돌린다", async () => {
  const { a, b, panel, ui, dispose } = await setup();
  try {
    localStorage.setItem(BATCH_KEY, "{");
    await act(async () => { await restoreMissionBatch(); });
    act(() => upsertMissionSummaries([a, b].map(m => ({ ...m, state: "completed" as const, revision: "7" }))));
    const discard = [...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.restore.discard"))!;
    discard.focus();
    click(discard);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector("input[type=search]"));
  } finally { dispose(); }
});

it.each([
  ["sequential", "parallel"], ["parallel", "sequential"], ["parallel", "invalid"],
] as const)("%s 시작 직전에 다른 창의 %s 기록을 발견하면 검토 후 변경 없는 초안만 원래 순서로 복원한다", async (mode, remote) => {
  const { a, b, c, start, panel, control, listApi, dispose } = await setup(true);
  try {
    setValue(panel().querySelector("select")!, mode);
    listApi.mockClear();
    const raw = remote === "invalid" ? "{" : JSON.stringify(remote === "parallel"
      ? newBatch([a, c], "parallel") : { ...newBatch([a, c], "sequential"), through: 0 });
    localStorage.setItem(BATCH_KEY, raw);
    start.focus();
    click(start);
    const reason = remote === "invalid" ? "invalid" : "replaced";
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t(`missions.batch.restore.${reason}`));
    expect(panel().querySelectorAll("li")).toHaveLength(remote === "invalid" ? 0 : 2);
    expect(document.activeElement).toBe(panel().querySelector("button[aria-describedby]"));
    expect(localStorage.getItem(BATCH_KEY)).toBe(raw);
    act(() => upsertMissionSummaries([{ ...a, revision: "6" }]));
    localStorage.removeItem(BATCH_KEY);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: BATCH_KEY })); });
    expect(panel().querySelector("select")?.value).toBe(mode);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(2);
    expect(panel().querySelector("[role=status]")?.textContent).toBe(t("missions.batch.selectionReduced", { count: 2 }));
    expect(control).not.toHaveBeenCalled();
    expect(listApi).not.toHaveBeenCalled();
    click(panel().querySelector("button.primary"));
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!).requests.map((row: { id: string }) => row.id)).toEqual([b.id, c.id]);
    expect(control.mock.calls.map(([request]) => request.mission_id)).toEqual(mode === "parallel" ? [b.id, c.id] : [b.id]);
    await flushAsync();
  } finally { dispose(); }
});

it.each(["sequential", "parallel"])("%s 실행 기록 저장이 거부되면 시작 요청을 보내지 않고 복구 안내를 표시한다", async mode => {
  const { start, control, panel, dispose } = await setup();
  setValue(panel().querySelector("select")!, mode);
  const write = vi.fn(() => { throw new Error("quota"); });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: write });
  try {
    start.focus();
    click(start);
    await flushAsync();
    expect(write).toHaveBeenCalledWith(BATCH_KEY, expect.any(String));
    expect(control).not.toHaveBeenCalled();
    expect(panel().querySelector("[role=alert]")?.textContent).toContain(t("missions.batch.restore.storage"));
    expect(document.activeElement).toBe(panel().querySelector("button[aria-describedby]"));
    expect(panel().textContent).not.toContain(t("missions.batch.restore.discardHint"));
    expect(panel().textContent).not.toContain(t("missions.batch.restore.discard"));
    write.mockClear();
    click(panel().querySelector("button[aria-describedby]"));
    await flushAsync();
    expect(panel().querySelector("select")?.value).toBe(mode);
    expect(panel().querySelectorAll("input:checked")).toHaveLength(2);
    expect(write).not.toHaveBeenCalledWith(BATCH_KEY, expect.any(String));
    expect(control).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); dispose(); }
});
