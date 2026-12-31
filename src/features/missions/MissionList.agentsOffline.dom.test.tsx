/** 통합 관제의 '터미널 에이전트' 화면도 연결 끊김과 목록 읽기 실패를 구분해 알리고, 확인하지 못한 '조치 필요' 수를 최신값처럼 보이지 않는다.
 *  늦어지는 목록 읽기의 안내는 ☰ 목록까지 함께 본다. */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError, type DaemonClient, type DaemonEvent } from "../daemon/client";
import { publishTransportStatus } from "../daemon/transportFeed";
import { makeLeaf } from "../terminal/splitTree";
import { setMissionClient } from "./clientAccess";
import { type FleetTab, openMissionFleet } from "./entryPoints";
import { MissionFleetPage, MissionList } from "./MissionList";
import { startMissionSync, upsertMissionSummaries } from "./store";
import { click, fakeMission, flushAsync, renderUi, resetAllMissionState } from "./testSupport";

const original = useWorkbenchStore.getState();
const decision = (id: string) => fakeMission({ id, title: id, state: "running",
  open_decision_count: 1, created_at: "2026-09-13T01:00:00.000Z" });
let missions: Mission[];
const missionList = vi.fn();
let client: DaemonClient;
let notify: (event: DaemonEvent) => void;

beforeEach(() => {
  resetAllMissionState();
  missions = [decision("first")];
  missionList.mockReset().mockImplementation(async ({ archived }: { archived: boolean }) =>
    ({ items: archived ? [] : missions, next_cursor: null }));
  client = {
    events: { subscribe: (listener: typeof notify) => { notify = listener; return { dispose() {} }; } },
    missionList,
    missionProgress: async () => ({ items: [] }),
    bindingList: async () => ({ bindings: [] }),
  } as unknown as DaemonClient;
  setMissionClient(client);
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "local", title: "Project", root: makeLeaf("a", "view-a") }],
    activeTabId: "local", focusedLeafId: "a", page: "terminal", modal: null, missionCreate: null, missionProtocol: 1,
    panes: { a: {
      leafId: "a", viewId: "view-a", title: "API", phase: "live", sessionId: "session", workloadId: null,
      cwd: "/project/api", error: null, usage: null, flowBlocked: false,
      agent: { agent: "codex", model: "gpt-test", pid: 10, detected_at_ms: 1 },
    } },
  });
});
afterEach(() => {
  vi.useRealTimers();
  useWorkbenchStore.setState(original, true);
  resetAllMissionState();
});

const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const flush = () => vi.isFakeTimers() ? tick() : flushAsync();

const observe = async (connected: boolean, generation: number) => {
  act(() => publishTransportStatus({ connected, generation }));
  await flush();
};

/** 다음 목록 읽기를 붙잡아 두고, 시험이 정한 때에 성공이나 실패로 끝낸다. */
function holdRead() {
  let settle!: (ok: boolean) => void;
  missionList.mockImplementationOnce(() => new Promise((resolve, reject) => {
    const items = missions;
    settle = ok => ok ? resolve({ items, next_cursor: null })
      : reject(new RpcClientError("INTERNAL", "database is locked"));
  }));
  return async (ok: boolean) => {
    await act(async () => settle(ok));
    await flush();
  };
}

async function openAgents() {
  openMissionFleet();
  const tab = useWorkbenchStore.getState().tabs.find((item): item is FleetTab => item.kind === "fleet")!;
  const { container, unmount } = renderUi(<MissionFleetPage tab={tab} />);
  await flush();
  expect(container.querySelector("[data-agent=a]")).not.toBeNull();
  return {
    container, unmount,
    alerts: () => [...container.querySelectorAll("[role=alert]")].map(item => item.textContent),
    missionsButton: () => container.querySelector<HTMLButtonElement>("[data-testid=fleet-show-missions]")!,
    loading: () => container.querySelector(".fleet-list-loading")?.textContent ?? "",
  };
}
const loadingText = "AI 작업 목록을 불러오는 중…";

it.each([["보는 중에 끊기면", true], ["끊긴 채로 열면", false]] as const)("%s 알리고, 다시 연결되면 안내를 지우고 수를 새로 읽는다", async (_, connected) => {
  await observe(connected, 1);
  const { container, unmount, alerts, missionsButton } = await openAgents();
  try {
    if (connected) {
      expect(alerts()).toEqual([]);
      expect(missionsButton().textContent).toBe("팀 작업 보기조치 필요 1 →");
      await observe(false, 1);
      expect(missionsButton().textContent).toContain("마지막 상태 · 조치 필요 1");
    }
    expect(alerts()).toEqual([expect.stringContaining("데몬 연결이 끊겨")]);
    // 터미널은 그대로 남으므로 에이전트 목록과 대화는 숨기지 않는다.
    expect(container.querySelector("[data-agent=a]")).not.toBeNull();

    missions = [decision("first"), decision("second")];
    await observe(true, 2);
    expect(alerts()).toEqual([]);
    expect(missionsButton().textContent).toBe("팀 작업 보기조치 필요 2 →");
  } finally { unmount(); }
});

it("연결된 채 목록만 읽지 못하면 끊김과 다른 오류를 보이고, 다시 읽을 때까지 이전 수를 마지막 상태로 표시한다", async () => {
  await observe(true, 1);
  const { container, unmount, alerts, missionsButton } = await openAgents();
  try {
    missionList.mockRejectedValue(new RpcClientError("INTERNAL", "database is locked"));
    await observe(true, 2);
    expect(alerts()).toEqual([expect.stringContaining("목록을 갱신하지 못했습니다")]);
    expect(alerts()[0]).not.toContain("데몬 연결이 끊겨");
    expect(missionsButton().textContent).toContain("마지막 상태 · 조치 필요 1");
    expect(container.querySelector("[data-agent=a]")).not.toBeNull();

    // 연결까지 끊기면 다시 시도할 수 없는 읽기 오류 대신 끊김만 알린다.
    await observe(false, 2);
    expect(alerts()).toEqual([expect.stringContaining("데몬 연결이 끊겨")]);
    await observe(true, 3);

    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    missions = [decision("first"), decision("second")];
    missionList.mockImplementation(async () => { await pending; return { items: missions, next_cursor: null }; });
    const retry = container.querySelector<HTMLButtonElement>('[role=alert] [data-action="retry"]')!;
    retry.focus();
    click(retry);
    expect(alerts()).toEqual([]);
    expect(missionsButton().textContent).toContain("마지막 상태 · 조치 필요 1");
    expect(document.activeElement).toBe(missionsButton());
    await act(async () => { finish(); await pending; });
    await flushAsync();
    expect(missionsButton().textContent).toBe("팀 작업 보기조치 필요 2 →");
  } finally { unmount(); }
});

it("새 작업 때문에 목록을 다시 읽는 동안에는 최신 수를 그대로 보이고, 실패한 뒤에만 성공할 때까지 마지막 상태로 표시한다", async () => {
  await observe(true, 1);
  const { container, unmount, alerts, missionsButton } = await openAgents();
  const label = () => missionsButton().textContent;
  // 목록에 없던 작업의 알림이 오면 같은 연결에서 목록을 다시 읽는다. 응답은 시험이 정한 때에 끝난다.
  const refresh = (id: string) => {
    const settle = holdRead();
    missions = [...missions, decision(id)];
    const reads = missionList.mock.calls.length;
    act(() => id === "retry" ? container.querySelector<HTMLButtonElement>('[role=alert] [data-action="retry"]')!.click()
      : upsertMissionSummaries(missions));
    expect(missionList).toHaveBeenCalledTimes(reads + 1);
    return settle;
  };
  try {
    expect(label()).toBe("팀 작업 보기조치 필요 1 →");

    let settle = refresh("second");
    expect(label()).toBe("팀 작업 보기조치 필요 1 →");
    await settle(true);
    expect(label()).toBe("팀 작업 보기조치 필요 2 →");

    settle = refresh("third");
    expect(label()).toBe("팀 작업 보기조치 필요 2 →");
    await settle(false);
    expect(alerts()).toHaveLength(1);
    expect(label()).toBe("팀 작업 보기마지막 상태 · 조치 필요 2 →");

    // 실패한 뒤에는 버튼이든 새 작업이든 다시 읽기 시작한 것만으로 최신값이 되지 않는다.
    settle = refresh("retry");
    expect(alerts()).toEqual([]);
    expect(label()).toBe("팀 작업 보기마지막 상태 · 조치 필요 2 →");
    await settle(false);
    settle = refresh("fourth");
    expect(label()).toBe("팀 작업 보기마지막 상태 · 조치 필요 2 →");
    await settle(true);
    expect(alerts()).toEqual([]);
    expect(label()).toBe("팀 작업 보기조치 필요 5 →");

    // 복구된 다음의 갱신은 다시 최신값에서 시작한다.
    settle = refresh("fifth");
    expect(label()).toBe("팀 작업 보기조치 필요 5 →");
    await settle(true);
    expect(label()).toBe("팀 작업 보기조치 필요 6 →");
  } finally { unmount(); }
});

it("목록 읽기가 바로 끝나지 않으면 불러오는 중임을 알리고, 오류나 끊김이 나오면 그 안내만 남긴다", async () => {
  vi.useFakeTimers();
  await observe(true, 1);
  let settle = holdRead();
  const { container, unmount, alerts, missionsButton, loading } = await openAgents();
  const label = () => missionsButton().textContent;
  try {
    // 처음 열 때: 수가 아직 없는 이유
    await tick(399);
    expect(loading()).toBe("");
    await tick(1);
    expect(loading()).toBe(loadingText);
    expect(label()).toBe("팀 작업 보기 →");
    await settle(true);
    expect(label()).toBe("팀 작업 보기조치 필요 1 →");
    await tick(2000);
    expect(loading()).toBe("");

    // 이 앱에서 시작한 작업: 화면이 직접 다시 읽는다.
    settle = holdRead();
    missions = [...missions, decision("second")];
    act(() => upsertMissionSummaries(missions));
    await tick(400);
    expect(loading()).toBe(loadingText);
    expect(label()).toBe("팀 작업 보기조치 필요 1 →");
    await settle(false);
    expect(loading()).toBe("");
    expect(alerts()).toHaveLength(1);

    // 다시 시도: 오류 안내가 사라진 뒤에도 아직 읽는 중
    settle = holdRead();
    click(container.querySelector('[role=alert] [data-action="retry"]'));
    await tick(400);
    expect(alerts()).toEqual([]);
    expect(loading()).toBe(loadingText);
    await settle(true);
    expect(label()).toBe("팀 작업 보기조치 필요 2 →");

    // 읽는 중에 끊기면 끊김만 알린다.
    settle = holdRead();
    await observe(true, 2);
    await tick(400);
    expect(loading()).toBe(loadingText);
    await observe(false, 2);
    expect(loading()).toBe("");
    expect(alerts()).toEqual([expect.stringContaining("데몬 연결이 끊겨")]);
    await settle(true);
  } finally { unmount(); }
});

describe("데몬이 알린 새 작업", () => {
  async function openWithNotices() {
    vi.useFakeTimers();
    await observe(true, 1);
    const stop = startMissionSync(client);
    const agents = await openAgents();
    await tick(3000);
    return {
      ...agents,
      label: () => agents.missionsButton().textContent,
      close: () => { agents.unmount(); stop(); },
      /** 데몬에 새 작업이 생겼다는 알림. 목록은 1초 모은 뒤 배경에서 다시 읽는다. */
      create: (id: string) => {
        missions = [...missions, decision(id)];
        act(() => notify({ kind: "mission.changed", payload: { mission_id: id, latest_seq: "1" } } as DaemonEvent));
      },
      /** 시간이 흐르는 동안 안내가 어떻게 바뀌었는지. 바뀌지 않으면 하나만 남는다. */
      watch: async (ms: number) => {
        const seen: string[] = [];
        for (let at = 0; at < ms; at += 50) {
          await tick(50);
          if (seen.at(-1) !== agents.loading()) seen.push(agents.loading());
        }
        return seen;
      },
    };
  }

  it("읽기가 끝나기 전에는 수에 넣지 않고, 400ms를 넘길 때만 알리며, 알림이 연달아 와도 안내가 끊기지 않는다", async () => {
    const { create, watch, label, close } = await openWithNotices();
    try {
      // 바로 끝나는 읽기는 몇 번 이어져도 알리지 않는다.
      create("fast-1");
      expect(await watch(950)).toEqual([""]);
      expect(label()).toBe("팀 작업 보기조치 필요 1 →");
      expect(await watch(50)).toEqual([""]);
      expect(label()).toBe("팀 작업 보기조치 필요 2 →");
      create("fast-2");
      expect(await watch(3000)).toEqual([""]);
      expect(label()).toBe("팀 작업 보기조치 필요 3 →");

      // 모으는 1초는 읽기가 아니다. 읽기 시작부터 400ms가 지나야 알린다.
      let settle = holdRead();
      create("slow-1");
      expect(await watch(1350)).toEqual([""]);
      expect(await watch(50)).toEqual([loadingText]);
      expect(label()).toBe("팀 작업 보기조치 필요 3 →");

      // 읽는 동안 온 알림은 다음 읽기에서 반영한다. 앞의 읽기가 끝나도 안내는 이어진다.
      for (let i = 2; i <= 4; i++) {
        create(`slow-${i}`);
        await settle(true);
        expect(label()).toBe(`팀 작업 보기조치 필요 ${i + 2} →`);
        settle = holdRead();
        expect(await watch(1600)).toEqual([loadingText]);
        expect(label()).toBe(`팀 작업 보기조치 필요 ${i + 2} →`);
      }
      await settle(true);
      expect(label()).toBe("팀 작업 보기조치 필요 7 →");

      // 읽기가 끝난 직후에 온 알림에도 꺼졌다 켜지지 않는다.
      expect(await watch(500)).toEqual([loadingText]);
      settle = holdRead();
      create("slow-5");
      expect(await watch(1600)).toEqual([loadingText]);
      await settle(true);
      expect(label()).toBe("팀 작업 보기조치 필요 8 →");

      // 다시 빨라지면 알림이 계속 와도 안내를 붙잡아 두지 않는다.
      create("fast-3");
      expect(await watch(2000)).toEqual([loadingText, ""]);
      expect(label()).toBe("팀 작업 보기조치 필요 9 →");
      create("fast-4");
      expect(await watch(3000)).toEqual([""]);
    } finally { close(); }
  });

  it("팀 작업 보기에서도 읽는 중임을 알리고, 끝나면 새 작업을 건수에 넣는다", async () => {
    const { container, create, watch, missionsButton, close } = await openWithNotices();
    const count = () => container.querySelector("[data-testid=mission-list-filter-attention]")!.textContent;
    try {
      click(missionsButton());
      await tick(3000);
      expect(count()).toBe("조치 필요1");
      const settle = holdRead();
      create("second");
      expect(await watch(1350)).toEqual([""]);
      expect(await watch(50)).toEqual([loadingText]);
      expect(count()).toBe("조치 필요1");
      await settle(true);
      expect(count()).toBe("조치 필요2");
      expect(await watch(2000)).toEqual([loadingText, ""]);
    } finally { close(); }
  });

  it("☰ 목록은 400ms 안에 끝난 읽기는 알리지 않고, 400ms가 되면 알린 뒤 끝나면 새 작업을 넣는다", async () => {
    vi.useFakeTimers();
    await observe(true, 1);
    const stop = startMissionSync(client);
    const { container, unmount } = renderUi(<MissionList inDialog onClose={() => undefined} />);
    const loading = () => container.querySelector(".fleet-list-loading")?.textContent ?? "";
    const titles = () => [...container.querySelectorAll(".mission-list-row .mission-list-open")].map(row => row.textContent);
    const count = () => container.querySelector("[data-testid=mission-list-filter-all]")!.textContent;
    const create = (id: string) => {
      const settle = holdRead();
      missions = [...missions, decision(id)];
      act(() => notify({ kind: "mission.changed", payload: { mission_id: id, latest_seq: "1" } } as DaemonEvent));
      return settle;
    };
    try {
      await tick(3000);
      expect(container.querySelector("[data-fleet]")).toBeNull();
      expect(count()).toBe("전체1");

      // 알림을 모으는 1초 뒤에 읽기를 시작해 399ms 만에 끝난다.
      let settle = create("second");
      await tick(1399);
      expect(loading()).toBe("");
      expect(count()).toBe("전체1");
      await settle(true);
      expect(count()).toBe("전체2");
      await tick(3000);
      expect(loading()).toBe("");

      settle = create("third");
      await tick(1399);
      expect(loading()).toBe("");
      await tick(1);
      expect(loading()).toBe(loadingText);
      expect(count()).toBe("전체2");
      expect(titles().some(title => title!.includes("third"))).toBe(false);

      await settle(true);
      expect(count()).toBe("전체3");
      expect(titles().some(title => title!.includes("third"))).toBe(true);
      await tick(2000);
      expect(loading()).toBe("");
    } finally { unmount(); stop(); }
  });

  it("끊긴 연결에서 끝나지 않은 읽기는 다시 연결된 뒤 안내로 남지 않는다", async () => {
    const { create, watch, alerts, label, close } = await openWithNotices();
    try {
      holdRead();
      create("second");
      await watch(1400);
      await observe(false, 1);
      expect(alerts()).toEqual([expect.stringContaining("데몬 연결이 끊겨")]);
      expect(await watch(500)).toEqual([""]);
      await observe(true, 2);
      expect(await watch(3000)).toEqual([""]);
      expect(label()).toBe("팀 작업 보기조치 필요 2 →");
    } finally { close(); }
  });
});

it("처음부터 목록을 읽지 못하면 수가 없는 이유를 알린다", async () => {
  missionList.mockRejectedValue(new RpcClientError("INTERNAL", "database is locked"));
  await observe(true, 1);
  const { unmount, alerts, missionsButton } = await openAgents();
  try {
    expect(alerts()).toEqual([expect.stringContaining("AI 작업 상태를 가져오지 못했습니다")]);
    expect(missionsButton().textContent).toBe("팀 작업 보기 →");
  } finally { unmount(); }
});

it("AI 작업 기능이 꺼진 데몬에서는 에이전트 화면에 읽기 오류를 띄우지 않는다", async () => {
  useWorkbenchStore.setState({ missionProtocol: null });
  missionList.mockRejectedValue(new RpcClientError("CAPABILITY_UNSUPPORTED", "mission orchestration is disabled on this daemon"));
  await observe(true, 1);
  const { unmount, alerts } = await openAgents();
  try {
    expect(alerts()).toEqual([]);
  } finally { unmount(); }
});
