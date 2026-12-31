import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { MissionState } from "../../generated/MissionState";
import { t } from "../../i18n";
import { MissionPage } from "./MissionPage";
import { startMissionSync } from "./store";
import { dispatch, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

/** WebKit의 두드림처럼 이어 두드려도 누름 횟수 1로 온다. `wait`는 앞선 두드림부터의 시간(ms)이다. */
let touchedAt = 0;
function tap(target: Element, wait: number, clientY = 0) {
  const down = new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientY });
  Object.defineProperty(down, "timeStamp", { value: touchedAt += wait });
  dispatch(target, down);
  dispatch(target, new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  return flushAsync();
}

/** 데몬처럼 요청마다 상태를 바로 바꾼다. 빠른 응답은 더블클릭의 둘째 누름보다 먼저 온다. */
async function open(state: MissionState) {
  const client = installMockClient({ resourceIntervalMs: 0 });
  let mission = fakeMission({ state, revision: "5" });
  vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
    mission_id: mission.id, snapshot_id: mission.revision, at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "mission" as const, value: mission }],
  }));
  const control = vi.spyOn(client, "missionControl").mockImplementation(async ({ action }) => {
    const revision = String(Number(mission.revision) + 1);
    mission = action === "pin" ? { ...mission, revision, content_pinned_at: mission.updated_at }
      : { ...mission, revision, state: action === "pause" ? "paused" : "running" };
    return { mission_id: mission.id, revision, event_seq: revision, entity_ids: [] };
  });
  seedStore({ missions: [mission] });
  const stop = startMissionSync(client);
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  await flushAsync(3);
  const find = (id: string) => ui.container.querySelector<HTMLElement>(`[data-testid=${id}]`);
  return {
    find,
    sent: () => control.mock.calls.map(([params]) => params.action),
    /** 이어 누른 횟수가 `detail`인 마우스 클릭. */
    async press(id: string, detail: number) {
      dispatch(find(id)!, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      await flushAsync();
    },
    /** 브라우저처럼 막지 않은 Enter는 반복될 때마다 초점이 있는 단추를 누른다. */
    async holdEnter(id: string) {
      act(() => find(id)!.focus());
      for (let i = 0; i < 6; i++) {
        const target = document.activeElement as HTMLElement;
        const key = new KeyboardEvent("keydown", { key: "Enter", repeat: i > 0, bubbles: true, cancelable: true });
        dispatch(target, key);
        if (!key.defaultPrevented && target instanceof HTMLButtonElement) act(() => target.click());
        await flushAsync();
      }
    },
    close() { ui.unmount(); stop(); client.dispose(); },
  };
}

it.each([["running", "pause", "resume"], ["paused", "resume", "pause"]] as const)(
  "%s 작업의 단추를 더블클릭하면 %s만 보내고, 새로 누르면 %s를 보낸다", async (state, first, next) => {
    const page = await open(state);
    try {
      await page.press("mission-quick-toggle", 1);
      await page.press("mission-quick-toggle", 2);
      expect(page.sent()).toEqual([first]);
      await page.press("mission-quick-toggle", 1);
      expect(page.sent()).toEqual([first, next]);
    } finally { page.close(); }
  });

it.each([["running", "pause", "resume"], ["paused", "resume", "pause"]] as const)(
  "%s 작업의 단추를 빠르게 여러 번 두드려도 %s만 보내고, 0.5초 뒤에 두드리면 %s를 보낸다", async (state, first, next) => {
    const page = await open(state);
    const toggle = () => page.find("mission-quick-toggle")!;
    try {
      await tap(toggle(), 1000);
      expect(toggle().textContent).toBe(t(`missions.control.${next}`)); // 같은 단추가 둘째 두드림보다 먼저 반대 조작으로 바뀌었다.
      await tap(toggle(), 200);
      await tap(toggle(), 200);
      expect(page.sent()).toEqual([first]);
      await tap(toggle(), 500);
      expect(page.sent()).toEqual([first, next]);
    } finally { page.close(); }
  });

it("시작을 더블클릭한 둘째 누름이 그 자리에 나온 일시정지나 중단을 누르지 않는다", async () => {
  const page = await open("draft");
  try {
    await page.press("mission-start", 1);
    await page.press("mission-quick-toggle", 2);
    await page.press("mission-quick-stop", 2);
    expect(page.sent()).toEqual(["start"]);
    expect(page.find("mission-cancel-confirm")).toBeNull();
    await page.press("mission-quick-stop", 1);
    expect(page.find("mission-cancel-confirm")).not.toBeNull();
  } finally { page.close(); }
});

it("본문 고정을 더블클릭해도 고정 해제를 묻지 않는다", async () => {
  const page = await open("completed");
  try {
    await page.press("mission-pin", 1);
    await page.press("mission-pin", 2);
    expect(page.sent()).toEqual(["pin"]);
    expect(page.find("mission-unpin-confirm")).toBeNull();
    await page.press("mission-pin", 1);
    expect(page.find("mission-unpin-confirm")).not.toBeNull();
  } finally { page.close(); }
});

it.each([
  ["running", "mission-quick-toggle", ["pause"]], ["paused", "mission-quick-toggle", ["resume"]],
  ["draft", "mission-start", ["start"]], ["running", "mission-control", []],
] as const)("%s 작업에서 %s에 Enter를 길게 눌러도 한 번 누른 것과 같다", async (state, id, expected) => {
  const page = await open(state);
  try {
    await page.holdEnter(id);
    expect(page.sent()).toEqual(expected);
    // 메뉴를 연 Enter는 메뉴를 열어 두기만 한다.
    expect(!!page.find("mission-control-menu")).toBe(id === "mission-control");
  } finally { page.close(); }
});

it("중단을 길게 눌러 연 확인창은 그대로 남고 아무것도 보내지 않는다", async () => {
  const page = await open("running");
  try {
    await page.holdEnter("mission-quick-stop");
    expect(page.find("mission-cancel-confirm")).not.toBeNull();
    expect(page.sent()).toEqual([]);
  } finally { page.close(); }
});
