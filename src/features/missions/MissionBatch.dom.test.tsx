import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { setMissionClient } from "./clientAccess";
import { newBinding } from "./configuration";
import { openMissionFleet } from "./entryPoints";
import { MissionList } from "./MissionList";
import { BATCH_KEY } from "./missionBatchJournal";
import { restoreMissionBatch, useMissionBatch } from "./missionBatchStore";
import { startMissionSync, SUMMARY_REFRESH_DELAY_MS, upsertMissionSummaries } from "./store";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue } from "./testSupport";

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
  const boxes = panel().querySelectorAll<HTMLInputElement>("input");
  expect(boxes).toHaveLength(withThirdDraft ? 3 : 2);
  click(boxes[1]);
  const start = panel().querySelector<HTMLButtonElement>("button.primary")!;
  expect(start.disabled).toBe(true);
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
    setValue(panel.querySelector("select")!, "parallel");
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
    expect(useWorkbenchStore.getState().tabs[0]).toMatchObject({ missionId: "b" });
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
      if (reason === "stop") click(panel().querySelector("button:last-child:not(.link)"));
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
      if (reason === "disconnect") expect(panel()).toBeNull();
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
    expect(useWorkbenchStore.getState().tabs[0]).toMatchObject({ missionId: b.id });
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
  const { b, panel, ui, dispose } = await setup();
  try {
    localStorage.setItem(BATCH_KEY, "{");
    await act(async () => { await restoreMissionBatch(); });
    act(() => upsertMissionSummaries([{ ...b, state: "completed", revision: "7" }]));
    const discard = [...panel().querySelectorAll("button")].find(button => button.textContent === t("missions.batch.restore.discard"))!;
    discard.focus();
    click(discard);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector("input[type=search]"));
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
  } finally { vi.unstubAllGlobals(); dispose(); }
});
