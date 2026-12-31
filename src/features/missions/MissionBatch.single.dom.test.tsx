import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet } from "./entryPoints";
import { missionStateLabelKey } from "./labels";
import { MissionList } from "./MissionList";
import { BATCH_KEY } from "./missionBatchJournal";
import { restoreMissionBatch, useMissionBatch } from "./missionBatchStore";
import { resetMissionConnectionForTests } from "./missionConnection";
import { startMissionSync, upsertMissionSummaries } from "./store";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue } from "./testSupport";

beforeEach(() => {
  resetAllMissionState();
  resetTransportFeedForTests();
  resetMissionConnectionForTests();
  localStorage.removeItem(BATCH_KEY);
  useMissionBatch.setState({ batch: null, recovery: null });
  useWorkbenchStore.setState({ tabs: [], activeTabId: null, missionProtocol: 1 });
});
afterEach(() => {
  setMissionClient(null);
  localStorage.removeItem(BATCH_KEY);
  useMissionBatch.setState({ batch: null, recovery: null });
});

/** 통합 관제를 열고 초안 묶음 도구를 펼친다. */
async function setup(count: number) {
  publishTransportStatus({ connected: true, generation: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const drafts = Array.from({ length: count }, (_, i) => fakeMission({ id: `d${i}`, title: `초안 ${i}`, state: "draft" }));
  const listApi = vi.spyOn(client, "missionList").mockResolvedValue({ items: drafts, next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockImplementation(async ({ mission_id }) => ({
    mission_id, snapshot_id: mission_id, revision: "5", at_seq: "5", expires_at: drafts[0].created_at, entities: [], next_cursor: null,
  }));
  const control = vi.spyOn(client, "missionControl").mockImplementation(async ({ mission_id }) => ({
    mission_id, revision: "6", event_seq: "6", entity_ids: [],
  }));
  const stop = startMissionSync(client);
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  await flushAsync();
  const panel = () => ui.container.querySelector<HTMLElement>(".mission-batch")!;
  click(panel().querySelector("button"));
  return {
    drafts, control, listApi, ui, panel,
    boxes: () => [...panel().querySelectorAll<HTMLInputElement>("input[type=checkbox]")],
    start: () => panel().querySelector<HTMLButtonElement>("button.primary")!,
    sent: () => control.mock.calls.map(([p]) => [p.action, p.mission_id, p.expected_revision]),
    dispose() { ui.unmount(); stop(); client.dispose(); },
  };
}

it.each([[1, "parallel"], [3, "parallel"], [3, "sequential"]] as const)(
  "초안 %s개 중 하나만 골라 %s로 시작하면 그 초안만 한 번 요청하고 실행 상태를 보여 준다", async (count, mode) => {
    const { drafts, boxes, start, sent, panel, dispose } = await setup(count);
    try {
      const chosen = drafts[count - 1];
      setValue(panel().querySelector("select")!, mode);
      expect(start().disabled).toBe(true);
      click(boxes().find(box => box.closest("label")!.textContent!.includes(chosen.title))!);
      click(panel().querySelector("[data-batch-selected-only]"));
      expect(panel().textContent).toContain(t("missions.batch.singleHint"));
      expect(start().disabled).toBe(false);
      const button = start();
      button.focus();
      click(button);
      click(button); // 응답 전의 둘째 누름은 다시 보내지 않는다.
      expect(sent()).toEqual([["start", chosen.id, "5"]]);
      expect(document.activeElement).toBe(panel().querySelector("[role=status]"));
      await flushAsync();
      act(() => upsertMissionSummaries([{ ...chosen, state: "running", revision: "6" }]));
      expect(panel().querySelectorAll("li")).toHaveLength(1);
      expect(panel().querySelector("li")!.textContent).toContain(t(missionStateLabelKey("running")));
      act(() => upsertMissionSummaries([{ ...chosen, state: "completed", revision: "7" }]));
      expect(localStorage.getItem(BATCH_KEY)).toBeNull();
      expect(sent()).toHaveLength(1);
    } finally { dispose(); }
  });

it("하나만 시작하다 응답을 잃으면 다시 보내지 않고, 저장한 기록으로 시작된 것을 확인한다", async () => {
  const { drafts: [draft], boxes, start, control, listApi, sent, panel, dispose } = await setup(1);
  try {
    control.mockImplementation(() => new Promise(() => {}));
    click(boxes()[0]);
    click(start());
    expect(sent()).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(BATCH_KEY)!).requests).toMatchObject([{ id: draft.id, revision: "5" }]);
    // 앱을 다시 열면 메모리의 묶음은 없고 저장한 기록만 남는다.
    listApi.mockResolvedValue({ items: [{ ...draft, state: "running", revision: "6" }], next_cursor: null });
    act(() => useMissionBatch.setState({ batch: null, recovery: null }));
    await act(async () => { await restoreMissionBatch(); });
    await flushAsync();
    expect(useMissionBatch.getState().recovery).toBeNull();
    expect(panel().querySelector("li")!.textContent).toContain(t(missionStateLabelKey("running")));
    expect(sent()).toHaveLength(1);
  } finally { dispose(); }
});

it("고른 초안이 누르기 직전에 수정되면 보내지 않고 확인을 요청한다", async () => {
  const { drafts: [draft], boxes, start, sent, panel, dispose } = await setup(1);
  try {
    click(boxes()[0]);
    const button = start();
    act(() => {
      upsertMissionSummaries([{ ...draft, title: "바뀐 초안", revision: "6" }]);
      button.click();
    });
    expect(sent()).toEqual([]);
    expect(panel().textContent).toContain(t("missions.batch.selectionChanged"));
    click(start());
    expect(sent()).toEqual([["start", draft.id, "6"]]);
  } finally { dispose(); }
});

it("목록을 다시 읽지 못했으면 하나 남은 초안도 이유를 알리고 시작을 막는다", async () => {
  const { boxes, start, listApi, sent, ui, dispose } = await setup(1);
  try {
    click(boxes()[0]);
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "없는 작업");
    listApi.mockRejectedValue(new Error("offline"));
    click([...ui.container.querySelectorAll(".mission-list-dialog > header button")]
      .find(button => button.textContent === t("missions.result.refresh"))!);
    await flushAsync();
    expect(start().disabled).toBe(true);
    expect(start().getAttribute("aria-describedby")).toContain("mission-list-stale");
    click(start());
    expect(sent()).toEqual([]);
  } finally { dispose(); }
});
