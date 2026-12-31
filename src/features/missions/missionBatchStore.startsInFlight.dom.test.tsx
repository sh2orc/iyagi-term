import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { publishTransportStatus } from "../daemon/transportFeed";
import { setMissionClient } from "./clientAccess";
import { BATCH_KEY } from "./missionBatchJournal";
import { startMissionBatch, useMissionBatch } from "./missionBatchStore";
import { startMissionSync, upsertMissionSummaries } from "./store";
import { fakeMission, flushAsync, installMockClient, resetAllMissionState } from "./testSupport";

/** 데몬은 한 연결의 요청을 차례로 답한다. 병렬 시작이 한꺼번에 나가면 그 연결의 다른 요청이 모두 끝날 때까지 밀린다. */
const IN_FLIGHT = 3;

beforeEach(() => {
  resetAllMissionState();
  useWorkbenchStore.setState({ tabs: [], activeTabId: null, missionProtocol: 1 });
});
afterEach(() => {
  setMissionClient(null);
  localStorage.removeItem(BATCH_KEY);
  useMissionBatch.setState({ batch: null, recovery: null });
});

async function setup(count: number) {
  publishTransportStatus({ connected: true, generation: 1 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const drafts = Array.from({ length: count }, (_, i) => fakeMission({ id: `m${i}`, title: `M${i}`, state: "draft" }));
  vi.spyOn(client, "missionList").mockResolvedValue({ items: drafts, next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockImplementation(async ({ mission_id }) => ({
    mission_id, snapshot_id: mission_id, revision: "5", at_seq: "5", expires_at: drafts[0].created_at, entities: [], next_cursor: null,
  }));
  // 응답을 시험이 직접 돌려준다 — 나가 있는 요청 수를 그대로 센다.
  const open = new Map<string, { resolve(): void; reject(error: unknown): void }>();
  let most = 0;
  const control = vi.spyOn(client, "missionControl").mockImplementation(({ mission_id }) => new Promise((resolve, reject) => {
    const settle = () => open.delete(mission_id);
    open.set(mission_id, {
      resolve: () => { settle(); resolve({ mission_id, revision: "6", event_seq: "6", entity_ids: [] }); },
      reject: error => { settle(); reject(error); },
    });
    most = Math.max(most, open.size);
  }));
  const stop = startMissionSync(client);
  await flushAsync();
  act(() => upsertMissionSummaries(drafts));
  const sent = () => control.mock.calls.map(([params]) => params.mission_id);
  const states = () => useMissionBatch.getState().batch!.entries.map(entry => entry.status);
  const answer = async (id: string, error?: unknown) => {
    await act(async () => {
      if (error) open.get(id)!.reject(error);
      else open.get(id)!.resolve();
    });
    await flushAsync(2);
  };
  return { drafts, control, open, sent, states, answer, most: () => most, dispose() { stop(); client.dispose(); } };
}

const ids = (drafts: Mission[]) => drafts.map(mission => mission.id);

it("병렬 시작은 한 번에 세 건까지만 보내고, 응답이 올 때마다 고른 순서대로 다음 초안을 보낸다", async () => {
  const { drafts, control, open, sent, states, answer, most, dispose } = await setup(8);
  try {
    act(() => startMissionBatch(drafts, "parallel"));
    // 첫 응답을 기다리지 않고 세 건이 곧바로 나가고, 나머지도 보내는 중으로 보인다(대기 행·대기 중지 단추가 생기지 않는다).
    expect(sent()).toEqual(ids(drafts).slice(0, IN_FLIGHT));
    expect(states()).toEqual(drafts.map(() => "sending"));
    await flushAsync(2);
    expect(sent()).toEqual(ids(drafts).slice(0, IN_FLIGHT));

    // 늦는 요청 하나가 나머지를 붙잡지 않는다: m0이 답하지 않아도 뒤의 초안은 차례로 나간다.
    await answer("m1");
    expect(sent()).toEqual(ids(drafts).slice(0, 4));
    // 실패한 시작도 자리를 돌려주고, 그 초안만 오류로 남는다.
    await answer("m2", new Error("offline"));
    expect(sent()).toEqual(ids(drafts).slice(0, 5));
    expect(states().slice(0, 3)).toEqual(["sending", "sent", "error"]);
    // 보낼 초안이 남아 있는 동안에는 늘 세 건이 나가 있다.
    for (const id of ["m3", "m4", "m5"]) {
      expect(open.size).toBe(IN_FLIGHT);
      await answer(id);
    }
    expect(sent()).toEqual(ids(drafts));
    for (const id of ["m6", "m7", "m0"]) await answer(id);

    expect(sent()).toEqual(ids(drafts));
    expect(most()).toBe(IN_FLIGHT);
    expect(states()).toEqual(drafts.map((_, i) => i === 2 ? "error" : "sent"));
    // 초안마다 시작 전에 적어 둔 그 요청 ID로 한 번씩만 보냈다.
    expect(new Set(control.mock.calls.map(([params]) => params.request_id)).size).toBe(8);
    for (const [params] of control.mock.calls) expect(params).toMatchObject({ action: "start", expected_revision: "5" });
  } finally { dispose(); }
});

it("차례를 기다리던 시작은 연결이 끊기면 보내지 않고 미확인으로 남긴다", async () => {
  const { drafts, sent, states, answer, dispose } = await setup(6);
  try {
    act(() => startMissionBatch(drafts, "parallel"));
    expect(sent()).toHaveLength(IN_FLIGHT);
    const saved = localStorage.getItem(BATCH_KEY);
    expect(JSON.parse(saved!).requests).toHaveLength(6);

    act(() => publishTransportStatus({ connected: false, generation: 1 }));
    expect(states()).toEqual(drafts.map(() => "unconfirmed"));
    // 끊기기 전에 나간 요청이 늦게 답해도 남은 초안을 이어서 보내지 않는다 — 다시 연결되면 상태만 확인한다.
    for (const id of ["m0", "m1", "m2"]) await answer(id);
    expect(sent()).toEqual(ids(drafts).slice(0, IN_FLIGHT));
    expect(states()).toEqual(drafts.map(() => "unconfirmed"));
    expect(localStorage.getItem(BATCH_KEY)).toBe(saved);
  } finally { dispose(); }
});
