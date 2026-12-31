import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet } from "./entryPoints";
import { missionStateLabelKey } from "./labels";
import { useMissionConnectionStore } from "./missionConnection";
import { dismissArchiveUndoToast } from "./ArchiveUndoToast";
import { MissionList } from "./MissionList";
import { upsertMissionSummaries } from "./store";
import { useMissionUiStore } from "./uiStore";
import { click, dispatch, fakeMission, flushAsync, pressKey, renderUi, resetAllMissionState } from "./testSupport";

const viewKey = "iyagi.fleet.view.v1." + loadedProjectId();
const connection = useMissionConnectionStore.getState();
beforeEach(() => {
  resetAllMissionState();
  localStorage.removeItem(viewKey); // 처음 열면 나오는 3D 공간에서 확인한다.
});
afterEach(() => {
  act(() => {
    setMissionClient(null);
    useMissionConnectionStore.setState(connection);
  });
  localStorage.removeItem(viewKey);
});

const next = { pause: "pausing", resume: "running", cancel: "stopping" } as Record<string, Mission["state"]>;

/** 관제의 3D 공간에서 방을 눌러 작업 상세를 연다. 요청을 받으면 데몬처럼 상태와 버전을 바꾼다. */
async function inspect(state: Mission["state"], phase?: Mission["phase"], others: Mission[] = []) {
  let mission = fakeMission({ state, title: "결제 오류 수정", repository_path: "/repo/pay", ...(phase && { phase }) });
  const control = vi.fn(async ({ mission_id, action }: MissionControlParams) => {
    const revision = String(Number(mission.revision) + 1);
    mission = action === "archive" ? { ...mission, archived_at: mission.updated_at, revision } : { ...mission, state: next[action], revision };
    return { mission_id, revision, event_seq: revision, entity_ids: [] };
  });
  setMissionClient({
    missionList: async ({ archived }: { archived?: boolean }) => ({ items: [mission, ...others].filter(m => !!archived === !!m.archived_at), next_cursor: null }),
    missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    missionProgress: async () => ({ items: [] }),
    missionControl: control,
  } as unknown as DaemonClient);
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  await flushAsync();
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector);
  click(find(`[data-space-id="${mission.id}"]`));
  await flushAsync();
  return {
    ui, find, mission, control,
    /** 데몬이 알려 온 상태 변경. */
    arrive: (state: Mission["state"]) => act(() => {
      mission = { ...mission, state, revision: String(Number(mission.revision) + 1) };
      upsertMissionSummaries([mission]);
    }),
    panel: () => find(".fleet-inspector"),
    button: (action: string) => find(`.fleet-inspector [data-inspector-action=${action}]`) as HTMLButtonElement | null,
    actions: () => [...ui.container.querySelectorAll<HTMLElement>(".fleet-inspector [data-inspector-action]")].map(b => b.dataset.inspectorAction),
    confirm: () => find(".fleet-inspector [data-testid=fleet-end-confirm]"),
    note: () => find(".fleet-inspector .fleet-control-note"),
    sent: () => control.mock.calls.map(([p]) => [p.mission_id, p.action, p.expected_revision]),
  };
}

it.each([
  ["draft", ["cancel"]], ["running", ["pause", "cancel"]], ["pausing", ["resume", "cancel"]], ["paused", ["resume", "cancel"]],
  ["stopping", []], ["completed", ["archive"]], ["failed", ["archive"]], ["cancelled", ["archive"]],
] as const)("%s 작업의 상세에는 그 상태에서 할 수 있는 조작만 보인다", async (state, expected) => {
  const { ui, panel, button, actions } = await inspect(state);
  try {
    expect(panel()!.textContent).toContain("결제 오류 수정");
    expect(actions()).toEqual(expected);
    for (const action of expected) {
      expect(button(action)!.textContent).toBe(t(`missions.control.${action}`));
      expect(button(action)!.disabled).toBe(false);
    }
  } finally { ui.unmount(); }
});

it("일시정지는 바로 보내고, 같은 자리에 나온 계속 실행을 더블클릭의 둘째 누름이 누르지 않는다", async () => {
  const { ui, mission, panel, button, actions, confirm, sent } = await inspect("running");
  const press = (action: string, detail: number) =>
    dispatch(button(action)!, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
  try {
    act(() => button("pause")!.focus());
    press("pause", 1);
    expect(confirm()).toBeNull();
    expect(document.activeElement).toBe(panel());
    await flushAsync();
    expect(actions()).toEqual(["resume", "cancel"]);
    press("resume", 2);
    await flushAsync();
    expect(sent()).toEqual([[mission.id, "pause", "5"]]);
    press("resume", 1);
    await flushAsync();
    expect(sent()).toEqual([[mission.id, "pause", "5"], [mission.id, "resume", "6"]]);
    expect(actions()).toEqual(["pause", "cancel"]);
  } finally { ui.unmount(); }
});

it("중단은 작업 이름으로 확인받은 뒤에만 보내고, Esc는 확인창만 닫는다", async () => {
  const { ui, find, mission, panel, button, actions, confirm, sent } = await inspect("running");
  try {
    click(button("cancel"));
    expect(confirm()!.textContent).toContain(mission.title);
    expect(confirm()!.textContent).toContain(mission.repository_path);
    expect(document.activeElement?.textContent).toBe(t("missions.common.cancel"));
    pressKey(document.activeElement!, "Escape");
    expect(confirm()).toBeNull();
    expect(panel()).not.toBeNull();
    expect(document.activeElement).toBe(button("cancel"));
    expect(sent()).toEqual([]);
    click(button("cancel"));
    click(find(".fleet-inspector [data-end-confirm]"));
    expect(document.activeElement).toBe(panel());
    await flushAsync();
    expect(sent()).toEqual([[mission.id, "cancel", "5"]]);
    expect(confirm()).toBeNull();
    expect(actions()).toEqual([]);
  } finally { ui.unmount(); }
});

it("확인하는 동안 작업이 끝나면 보내지 않고 확인창을 닫으며 초점을 상세에 남긴다", async () => {
  const { ui, mission, panel, button, actions, confirm, sent } = await inspect("running");
  try {
    click(button("cancel"));
    act(() => upsertMissionSummaries([{ ...mission, state: "completed", revision: "6" }]));
    expect(confirm()).toBeNull();
    expect(actions()).toEqual(["archive"]);
    expect(document.activeElement).toBe(panel());
    expect(sent()).toEqual([]);
  } finally { ui.unmount(); }
});

it("연결이 끊기면 조작을 누를 수 없다", async () => {
  const { ui, button, actions, sent } = await inspect("running");
  try {
    act(() => useMissionConnectionStore.setState({ status: "disconnected" }));
    expect(actions()).toEqual(["pause", "cancel"]);
    expect(button("pause")!.disabled).toBe(true);
    expect(button("cancel")!.disabled).toBe(true);
    click(button("pause"));
    expect(sent()).toEqual([]);
  } finally { ui.unmount(); }
});

it("끝난 작업은 이름을 확인받아 보관하고, 상세가 닫힌 뒤 되돌리기를 안내한다", async () => {
  const { ui, find, mission, panel, button, confirm, sent } = await inspect("completed");
  try {
    click(button("archive"));
    expect(confirm()!.textContent).toContain(mission.title);
    expect(sent()).toEqual([]);
    click(find(".fleet-inspector [data-end-confirm]"));
    await flushAsync();
    expect(sent()).toEqual([[mission.id, "archive", "5"]]);
    expect(panel()).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.querySelector("[data-testid=archive-undo-toast]")!.textContent).toContain(mission.title);
  } finally {
    dismissArchiveUndoToast();
    await flushAsync();
    ui.unmount();
  }
});

it.each([
  ["running", "awaiting_acceptance", true], ["paused", "awaiting_acceptance", true], ["completed", "done", true],
  ["running", "implementing", false], ["failed", "implementing", false],
] as const)("%s · %s 작업의 상세에서 결과를 바로 여는 단추: %s", async (state, phase, shown) => {
  const { ui, find, mission, panel } = await inspect(state, phase);
  try {
    const result = find(".fleet-inspector [data-open-result]");
    expect(!!result).toBe(shown);
    // 바로 여는 단추 옆에 다른 길을 안내하지 않는다. 강조하는 단추는 하나뿐이다.
    expect(panel()!.textContent).not.toContain(t("missions.fleet.reviewResult", { result: t("missions.result.title") }));
    expect(panel()!.querySelectorAll(".fleet-inspector-actions .primary")).toHaveLength(1);
    if (!result) return;
    click(result);
    const { rightPane, narrowView } = useMissionUiStore.getState().getUi(mission.id);
    expect([rightPane, narrowView]).toEqual(["result", "result"]);
  } finally { ui.unmount(); }
});

it("일시정지·계속 실행·중단을 거치는 동안 상태가 바뀔 때마다 그 상태의 조작으로 바뀐다", async () => {
  const { ui, find, mission, panel, button, actions, arrive, sent } = await inspect("running");
  const press = async (action: string) => { click(button(action)); await flushAsync(); };
  const shows = (state: Mission["state"], expected: string[]) => {
    expect(panel()!.textContent).toContain(t(missionStateLabelKey(state)));
    expect(actions()).toEqual(expected);
    expect(expected.every(action => !button(action)!.disabled)).toBe(true);
  };
  try {
    shows("running", ["pause", "cancel"]);
    await press("pause");
    shows("pausing", ["resume", "cancel"]);
    arrive("paused");
    shows("paused", ["resume", "cancel"]);
    await press("resume");
    shows("running", ["pause", "cancel"]);
    click(button("cancel"));
    await flushAsync();
    click(find(".fleet-inspector [data-end-confirm]"));
    await flushAsync();
    shows("stopping", []);
    arrive("cancelled");
    shows("cancelled", ["archive"]);
    expect(sent()).toEqual([[mission.id, "pause", "5"], [mission.id, "resume", "7"], [mission.id, "cancel", "8"]]);
  } finally { ui.unmount(); }
});

it.each([["running", "pause"], ["paused", "resume"], ["running", "cancel"]] as const)(
  "%s 작업의 %s 요청이 실패하면 상태와 조작을 그대로 두고, 같은 자리에서 다시 보낸다", async (state, action) => {
    const { ui, find, panel, control, button, actions, note, sent } = await inspect(state);
    const send = async () => {
      click(button(action));
      if (action === "cancel") click(find(".fleet-inspector [data-end-confirm]"));
      await flushAsync();
    };
    const before = actions();
    control.mockRejectedValueOnce(new RpcClientError("INTERNAL", "failed"));
    try {
      await send();
      expect(actions()).toEqual(before);
      expect(button(action)!.disabled).toBe(false);
      expect(find(".fleet-control-error")!.textContent).toContain(t(`missions.control.${action}`));
      expect(document.activeElement).toBe(panel());
      // 목록의 안내는 지도 아래에 있다. 누른 단추 옆에서도 무엇이 왜 실패했는지 보인다.
      expect(note()!.hasAttribute("data-failed")).toBe(true);
      expect(note()!.textContent).toBe(`${t(`missions.control.${action}`)} · ${find(".fleet-control-error [id$=-message]")!.textContent}`);
      await send();
      expect(note()).toBeNull();
      expect(sent().map(([, sentAction]) => sentAction)).toEqual([action, action]);
      expect(find(".fleet-control-error")).toBeNull();
      expect(panel()!.textContent).toContain(t(missionStateLabelKey(next[action])));
    } finally { ui.unmount(); }
  });

it("응답을 기다리는 동안에는 어떤 조작도 겹쳐 보내지 않는다", async () => {
  const { ui, control, button, actions, note, sent } = await inspect("running");
  let fail!: (cause: Error) => void;
  control.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  try {
    click(button("pause"));
    await flushAsync();
    for (const action of actions()) {
      expect(button(action!)!.disabled).toBe(true);
      click(button(action!));
    }
    expect(sent()).toHaveLength(1);
    expect(note()!.textContent).toBe(t("missions.control.pausePending"));
    expect(note()!.hasAttribute("data-failed")).toBe(false);
    fail(new RpcClientError("INTERNAL", "failed"));
    await flushAsync();
    expect(button("pause")!.disabled).toBe(false);
  } finally { ui.unmount(); }
});

it("중단을 확인하는 동안 일시정지되면 확인창을 지키고 최신 버전으로 보내며, 이미 중단 중이면 닫는다", async () => {
  const { ui, find, mission, button, actions, confirm, arrive, sent } = await inspect("running");
  try {
    click(button("cancel"));
    arrive("pausing");
    expect(confirm()!.textContent).toContain(t(missionStateLabelKey("pausing")));
    arrive("stopping");
    expect(confirm()).toBeNull();
    expect(actions()).toEqual([]);
    arrive("running");
    expect(confirm()).toBeNull(); // 거둔 확인창이 상태가 돌아왔다고 다시 열리지 않는다.
    click(button("cancel"));
    arrive("paused");
    click(find(".fleet-inspector [data-end-confirm]"));
    await flushAsync();
    expect(sent()).toEqual([[mission.id, "cancel", "9"]]);
  } finally { ui.unmount(); }
});

it("중단을 확인하다 다른 작업의 상세로 옮기면 그 작업을 대상으로 삼지 않는다", async () => {
  const other = fakeMission({ state: "running", title: "알림 정리", repository_path: "/repo/alarm" });
  const { ui, find, mission, panel, control, button, confirm, note, sent } = await inspect("running", undefined, [other]);
  try {
    click(button("cancel"));
    expect(confirm()!.textContent).toContain("결제 오류 수정");
    click(find(`[data-space-id="${other.id}"]`));
    await flushAsync();
    expect(panel()!.textContent).toContain("알림 정리");
    expect(confirm()).toBeNull();
    expect(sent()).toEqual([]);
    // 실패 안내도 그 작업의 상세에만 남는다.
    control.mockRejectedValueOnce(new RpcClientError("INTERNAL", "failed"));
    click(button("pause"));
    await flushAsync();
    expect(note()).not.toBeNull();
    click(find(`[data-space-id="${mission.id}"]`));
    await flushAsync();
    expect(panel()!.textContent).toContain(mission.title);
    expect(note()).toBeNull();
    expect(confirm()).toBeNull(); // 돌아왔다고 떠날 때 열려 있던 확인창이 다시 뜨지 않는다.
  } finally { ui.unmount(); }
});
