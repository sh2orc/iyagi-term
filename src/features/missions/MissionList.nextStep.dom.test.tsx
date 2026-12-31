/** 통합 관제의 카드와 3D 방은 결정 개수만이 아니라 어디서 무엇을 해야 하는지도 알린다. */
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import type { SnapshotPage } from "../../generated/SnapshotPage";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import type { DaemonClient, MissionProgress } from "../daemon/client";
import { publishTransportStatus } from "../daemon/transportFeed";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet, openMissionList } from "./entryPoints";
import { MissionList } from "./MissionList";
import { startMissionSync, upsertMissionSummaries, useMissionStore } from "./store";
import { click, fakeDecision, fakeMission, fakeRun, fakeTask, flushAsync, renderUi, resetAllMissionState } from "./testSupport";

const viewKey = "iyagi.fleet.view.v1." + loadedProjectId();
beforeEach(resetAllMissionState);
afterEach(() => localStorage.removeItem(viewKey));

const missionSnapshot = vi.fn(async () => ({ entities: [], next_cursor: null }));

async function show(missions: Mission[], open: () => void, requests: Record<string, MissionProgress["awaiting_request"]> = {}) {
  missionSnapshot.mockClear();
  setMissionClient({
    missionList: async ({ archived }: { archived?: boolean }) => ({ items: archived ? [] : missions, next_cursor: null }),
    missionSnapshot,
    missionProgress: async () => ({ items: missions.map(m => ({
      mission_id: m.id, revision: m.revision, total: 2, done: 0, running: m.open_decision_count ? 0 : 1,
      awaiting_input: m.open_decision_count, automatic_wait: 0, current_task: null, running_binding_ids: [],
      awaiting_request: requests[m.id],
    })) }),
    bindingList: async () => ({ bindings: [] }),
  } as unknown as DaemonClient);
  act(() => publishTransportStatus({ connected: true, generation: 1 }));
  open();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  await flushAsync();
  return ui;
}

it.each([["cards", "data-card-id"], ["spaces", "data-space-id"]])(
  "%s: 결정을 기다리는 작업에만 다음 행동을 알리고, 안내한 작업 상세가 열린다", async (view, attribute) => {
    localStorage.setItem(viewKey, view);
    const mission = (title: string, change: Partial<Mission>) => fakeMission({ title, revision: "5", ...change });
    const decision = mission("decision", { open_decision_count: 1 });
    const paused = mission("paused", { state: "paused", open_decision_count: 2 });
    const others = [mission("running", {}), mission("stopping", { state: "stopping", open_decision_count: 1 }),
      mission("acceptance", { phase: "awaiting_acceptance" }), mission("completed", { state: "completed", open_decision_count: 1 })];
    const ui = await show([decision, paused, ...others], openMissionFleet);
    const item = ({ id }: Mission) => ui.container.querySelector<HTMLButtonElement>(`[${attribute}="${id}"]`)!;
    const next = t("missions.fleet.answerInDetail");
    try {
      expect(next).toContain(t("missions.fleet.inspect"));
      for (const m of [decision, paused]) {
        expect(item(m).textContent).toContain(t("missions.team.decisionCount", { count: m.open_decision_count }));
        expect(item(m).textContent).toContain(next);
        expect(item(m).title).toContain(next);
      }
      for (const m of others) {
        expect(item(m), m.title).not.toBeNull();
        expect(item(m).textContent, m.title).not.toContain(next);
      }

      click(item(decision));
      await flushAsync();
      expect(ui.container.querySelector(".fleet-inspector h3")?.textContent).toBe("decision");

      act(() => upsertMissionSummaries([{ ...decision, open_decision_count: 0, revision: "6" }]));
      await flushAsync();
      expect(item(decision).textContent).not.toContain(next);
      expect(item(paused).textContent).toContain(next);

      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(item(paused).textContent).not.toContain(next);
    } finally { ui.unmount(); }
  });

it("☰ 목록의 행은 작업 탭을 열므로 작업 상세 안내를 붙이지 않는다", async () => {
  const decision = fakeMission({ open_decision_count: 1, revision: "5" });
  const ui = await show([decision], openMissionList);
  try {
    const row = ui.container.querySelector(`[data-mission-id="${decision.id}"]`)!;
    expect(row.textContent).toContain(t("missions.list.decisions", { count: 1 }));
    expect(row.textContent).not.toContain(t("missions.fleet.answerInDetail"));
  } finally { ui.unmount(); }
});

it.each([["cards", "data-card-id"], ["spaces", "data-space-id"]])(
  "%s: 이미 읽은 작업은 요청 종류와 할 일을 함께 알리고, 읽지 않았거나 지난 내용이면 안내만 남긴다", async (view, attribute) => {
    localStorage.setItem(viewKey, view);
    const known = fakeMission({ title: "known", revision: "5", open_decision_count: 2 });
    const unread = fakeMission({ title: "unread", revision: "5", open_decision_count: 1 });
    const api = fakeTask(known.id, "awaiting_input", { title: "세션 만료 처리 수정" });
    const docs = fakeTask(known.id, "awaiting_input", { title: "문서 정리" });
    const apiRun = fakeRun(known.id, api, "awaiting_input"), docsRun = fakeRun(known.id, docs, "awaiting_input");
    const later = fakeDecision(known.id, { requesting_run_id: docsRun.id, affected_task_ids: [docs.id] });
    const first = fakeDecision(known.id, { requesting_run_id: apiRun.id, affected_task_ids: [api.id],
      blocking: true, created_at: "2026-09-13T02:00:00.000Z" });
    const snapshot = (mission: Mission, ...decisions: typeof first[]) => vi.fn(async () => ({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: mission.revision,
      expires_at: mission.created_at, next_cursor: null, entities: [
        { kind: "mission", value: mission }, { kind: "task", value: api }, { kind: "task", value: docs },
        { kind: "run", value: apiRun }, { kind: "run", value: docsRun },
        ...decisions.map(value => ({ kind: "decision", value })),
      ] as SnapshotPage["entities"],
    }));
    let read = snapshot(known, later, first);
    const stop = startMissionSync({ missionSnapshot: () => read(), missionList: async () => ({ items: [], next_cursor: null }),
      events: { subscribe: () => ({ dispose: () => {} }) } } as unknown as DaemonClient);
    // 작업을 시작하거나 탭으로 열 때와 같은 동기화다.
    await useMissionStore.getState().syncMission(known.id);
    const ui = await show([known, unread], openMissionFleet);
    const item = ({ id }: Mission) => ui.container.querySelector<HTMLButtonElement>(`[${attribute}="${id}"]`)!;
    const question = t("missions.banner.kind.product"), next = t("missions.fleet.answerInDetail");
    try {
      // 차단 요청이 먼저다. 작업 상세도 같은 순서로 연다.
      for (const text of [item(known).textContent, item(known).title]) {
        expect(text).toContain(question);
        expect(text).toContain("세션 만료 처리 수정");
        expect(text).toContain(next);
        expect(text).not.toContain("문서 정리");
      }
      expect(item(unread).textContent).toContain(next);
      expect(item(unread).textContent).not.toContain(question);

      // 활동 시각만 바뀐 새 버전은 결정 내용이 그대로다.
      act(() => upsertMissionSummaries([{ ...known, revision: "6", semantic_revision: "5" }]));
      await flushAsync();
      expect(item(known).textContent).toContain("세션 만료 처리 수정");
      // 결정이 바뀐 새 버전을 아직 읽지 못했으면 지난 요청을 보이지 않는다.
      const changed = { ...known, revision: "7", semantic_revision: "7", open_decision_count: 1 };
      act(() => upsertMissionSummaries([changed]));
      await flushAsync();
      expect(item(known).textContent).not.toContain("세션 만료 처리 수정");
      expect(item(known).textContent).toContain(next);

      read = snapshot(changed, { ...later, kind: "approval" });
      await act(async () => { await useMissionStore.getState().syncMission(known.id); });
      await flushAsync();
      expect(item(known).textContent).toContain(t("missions.banner.kind.approval"));
      expect(item(known).textContent).toContain("문서 정리");
      // 카드는 이미 읽은 내용만 쓴다. 표시하려고 작업 전체를 조회하지 않는다.
      expect(read).toHaveBeenCalledOnce();
      expect(missionSnapshot).not.toHaveBeenCalled();
    } finally { ui.unmount(); stop(); }
  });

it.each([["cards", "data-card-id"], ["spaces", "data-space-id"]])(
  "%s: 앱을 켠 뒤 아직 열지 않은 작업도 데몬이 보낸 요청 종류와 할 일을 알린다", async (view, attribute) => {
    localStorage.setItem(viewKey, view);
    const question = fakeMission({ title: "question", revision: "5", open_decision_count: 1 });
    const paused = fakeMission({ title: "paused", state: "paused", revision: "5", open_decision_count: 1 });
    const whole = fakeMission({ title: "whole", revision: "5", open_decision_count: 1 });
    const older = fakeMission({ title: "older daemon", revision: "5", open_decision_count: 1 });
    const ui = await show([question, paused, whole, older], openMissionFleet, {
      [question.id]: { kind: "product", task: "세션 만료 처리 수정" },
      [paused.id]: { kind: "recovery", task: "문서 정리" },
      [whole.id]: { kind: "plan", task: null },
    });
    const item = ({ id }: Mission) => ui.container.querySelector<HTMLButtonElement>(`[${attribute}="${id}"]`)!;
    const next = t("missions.fleet.answerInDetail");
    try {
      expect(useMissionStore.getState().sync).toEqual({});
      await vi.waitFor(async () => {
        await flushAsync();
        expect(item(question).textContent).toContain("세션 만료 처리 수정");
      });
      expect(item(question).textContent).toContain(t("missions.banner.kind.product"));
      expect(item(question).title).toContain(t("missions.banner.kind.product") + " · 세션 만료 처리 수정 · " + next);
      expect(item(paused).title).toContain(t("missions.banner.kind.recovery") + " · 문서 정리 · " + next);
      expect(item(whole).title).toContain(t("missions.banner.kind.plan") + " · " + next);
      expect(item(older).textContent).toContain(next);
      expect(item(older).textContent).not.toContain(t("missions.banner.kind.product"));
      expect(missionSnapshot).not.toHaveBeenCalled();

      act(() => upsertMissionSummaries([{ ...question, open_decision_count: 0, revision: "6", semantic_revision: "6" }]));
      await flushAsync();
      expect(item(question).textContent).not.toContain("세션 만료 처리 수정");
    } finally { ui.unmount(); }
  });
