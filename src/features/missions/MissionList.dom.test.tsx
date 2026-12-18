/**
 * AI 작업 목록(modal kind "mission-list"): 그룹·검색·탭 열기(이미 열린 탭은 이동)·
 * 탭 상한 안내(대화상자 안)·빈 상태·보관 해제·작업 공간 사용량과 정리(계약 D).
 */

import { act, Profiler, StrictMode } from "react";
import * as jsxRuntime from "react/jsx-dev-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import type { WorkspaceCleanupParams } from "../../generated/WorkspaceCleanupParams";
import type { WorkspaceCleanupResult } from "../../generated/WorkspaceCleanupResult";
import type { WorkspaceUsageParams } from "../../generated/WorkspaceUsageParams";
import type { WorkspaceUsageResult } from "../../generated/WorkspaceUsageResult";
import type { Mission } from "../../generated/Mission";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import type { MissionListParams } from "../../generated/MissionListParams";
import type { MutationResult } from "../../generated/MutationResult";
import { t, useI18nStore } from "../../i18n";
import { keepTabInModal } from "../../app/dialogFocus";
import { MAX_MISSION_TABS, useWorkbenchStore, type TabState, type WorkbenchState } from "../../store/workbenchStore";
import { missionListReturn, openMissionFleet, openMissionList, restoreMissionList } from "./entryPoints";
import { OrchestrationBoard } from "./OrchestrationBoard";
import { dismissArchiveUndoToast } from "./ArchiveUndoToast";
import { useMissionUiStore } from "./uiStore";
import { getMissionClient, setMissionClient } from "./clientAccess";
import { newBinding } from "./configuration";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { resetMissionConnectionForTests } from "./missionConnection";
import { formatMissionUpdatedAt, MissionList, missionMatchesQuery } from "./MissionList";
import { click, fakeDecision, fakeRun, fakeTask, fakeMission, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue, uploadMockText } from "./testSupport";
import { startMissionSync, SUMMARY_REFRESH_DELAY_MS, upsertMissionSummaries, useMissionStore } from "./store";
import * as missionStatus from "./missionStatus";
import * as viewUtils from "./viewUtils";

vi.mock("react/jsx-dev-runtime", async importOriginal => ({ ...await importOriginal<typeof jsxRuntime>() }));

interface FakeListClient {
  lists: { active: Mission[]; archived: Mission[] };
  listCalls: MissionListParams[];
  controlCalls: MissionControlParams[];
}

function installListClient(active: Mission[], archived: Mission[] = [], extra: Record<string, unknown> = {}): FakeListClient {
  const fake: FakeListClient = { lists: { active, archived }, listCalls: [], controlCalls: [] };
  const client = {
    missionList: async (params: MissionListParams) => {
      fake.listCalls.push(params);
      return { items: params.archived ? fake.lists.archived : fake.lists.active, next_cursor: null };
    },
    missionControl: async (params: MissionControlParams): Promise<MutationResult> => {
      fake.controlCalls.push(params);
      const target = fake.lists.archived.find((mission) => mission.id === params.mission_id);
      const revision = String(Number(target?.revision ?? "0") + 1);
      if (target) {
        fake.lists.archived = fake.lists.archived.filter((mission) => mission.id !== target.id);
        fake.lists.active = [...fake.lists.active, { ...target, archived_at: null, revision }];
      }
      return { mission_id: params.mission_id, revision, event_seq: "9", entity_ids: [params.mission_id] };
    },
    ...extra,
  };
  setMissionClient(client as unknown as DaemonClient);
  return fake;
}

function resetWorkbench(patch: Partial<WorkbenchState> = {}): void {
  useWorkbenchStore.setState({
    tabs: [],
    activeTabId: null,
    focusedLeafId: null,
    panes: {},
    modal: { kind: "mission-list" },
    toast: null,
    hiddenMissions: new Set<string>(),
    missionProtocol: 1,
    ...patch,
  } satisfies Partial<WorkbenchState>);
}

function rows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>("[data-testid=mission-list-row]")];
}

beforeEach(() => {
  resetAllMissionState();
  resetWorkbench();
});

afterEach(() => {
  resetWorkbench({ modal: null });
});

describe("MissionList 그룹과 행", () => {
  it("재접속하면 열린 보관함과 일반 목록을 다시 읽고 같은 연결에서는 반복하지 않는다", async () => {
    const archived = fakeMission({ title: "새 보관", state: "failed", archived_at: "2026-09-13T03:00:00Z" });
    const fake = installListClient([fakeMission({ title: "이전 작업" })]);
    publishTransportStatus({ connected: true, generation: 1 });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(rows(ui.container)[0].textContent).toContain("이전 작업");
      expect(fake.listCalls.map(call => call.archived)).toEqual([false]);
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      fake.lists.active = [fakeMission({ title: "새 작업" })];
      fake.lists.archived = [archived];
      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([fake.lists.active[0].id]);
      expect(fake.listCalls.map(call => call.archived)).toEqual([false, true, false, true]);
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("진행 중과 보관됨을 오갈 때 제목 탐색과 목록 이름이 같은 그룹과 검색 건수를 전달한다", async () => {
    const tasks = ["배포", "검토"].map(title => fakeMission({ title }));
    installListClient(tasks, tasks.map(task => fakeMission({
      title: task.title, state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const check = (group: "active" | "archived", count: number) => {
      const section = ui.container.querySelector(`[data-testid=mission-list-group-${group}]`)!;
      const heading = section.querySelector("h3");
      expect(heading).not.toBeNull();
      expect(heading!.closest("[hidden], [aria-hidden=true]")).toBeNull();
      expect(heading!.textContent).toBe(t(`missions.list.group.${group}`) + " " + count);
      const list = section.querySelector('[role="list"]')!;
      expect(document.getElementById(list.getAttribute("aria-labelledby")!)).toBe(heading);
    };
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-active]"));
      check("active", 2);
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      check("archived", 2);
      setValue(ui.container.querySelector<HTMLInputElement>("[type=search]")!, "배포");
      check("archived", 1);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      check("active", 1);
    } finally { ui.unmount(); }
  });

  it.each(["active", "archived"] as const)("%s 그룹에서 동명 작업을 키보드로 탐색할 때 버튼 설명으로 저장소를 구별한다", async group => {
    const archived = group === "archived";
    const missions = ["alpha", "beta"].map(id => fakeMission({
      id, title: "배포", repository_path: `/work/${id}/demo`,
      state: archived ? "completed" : "running", archived_at: archived ? "2026-09-13T02:00:00Z" : null,
    }));
    installListClient(archived ? [] : missions, archived ? missions : []);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(`[data-testid=mission-list-filter-${group}]`));
      await flushAsync();
      const list = ui.container.querySelector(`[data-testid=mission-list-group-${group}] [role="list"]`)!;
      expect(document.getElementById(list.getAttribute("aria-labelledby")!)?.textContent).toBe(t(`missions.list.group.${group}`) + " 2");
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      search.focus();
      const items = list.querySelectorAll<HTMLElement>(".mission-list-row");
      expect(items).toHaveLength(2);
      for (const row of items) {
        pressKey(document.activeElement!, "ArrowDown");
        const open = row.querySelector(".mission-list-open")!;
        expect(document.activeElement).toBe(open);
        const path = `/work/${row.dataset.missionId}/demo`;
        expect(open.getAttribute("aria-description")).toBe(path);
        const action = row.querySelector(archived ? ".mission-list-unarchive" : ".mission-list-toggle")!;
        expect(action.getAttribute("aria-description")).toBe(path);
      }
    } finally { ui.unmount(); }
  });

  it("동명 작업의 저장소 이름까지 같으면 진행 공지에서 전체 경로로 구별한다", async () => {
    const missions = ["alpha", "beta"].map(id => fakeMission({
      id, title: "배포", repository_path: `/work/${id}/demo`, state: "running",
    }));
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const live = ui.container.querySelector('[aria-live="polite"]')!;
      for (const row of rows(ui.container)) {
        const button = row.querySelector<HTMLButtonElement>(".mission-list-toggle")!;
        const path = `/work/${row.dataset.missionId}/demo`;
        expect(button.getAttribute("aria-description")).toBe(path);
        click(button);
        expect(live.textContent).toContain(`배포 · ${path} · ${t("missions.control.pausePending")}`);
      }
      expect(live.children).toHaveLength(2);
      await flushAsync();
      expect(live.textContent).toBe("");
    } finally { ui.unmount(); }
  });

  it("동명 작업의 상태 변경이 모두 실패해도 재시도 버튼 이름으로 저장소 경로를 구별한다", async () => {
    const missions = ["alpha", "beta"].map(id => fakeMission({
      id, title: "배포", repository_path: `/work/${id}/demo`, state: "running",
    }));
    installListClient(missions, [], {
      missionControl: vi.fn().mockRejectedValue(new RpcClientError("STORAGE_UNAVAILABLE", "retry")),
    });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const items = rows(ui.container);
      expect(items).toHaveLength(2);
      for (const item of items) {
        click(item.querySelector(".mission-list-toggle"));
        await flushAsync();
      }
      for (const item of items) {
        const retry = item.querySelector<HTMLButtonElement>('button[data-action="retry"]')!;
        expect(retry.getAttribute("aria-label")).toBe(`${retry.textContent} · 배포 · /work/${item.dataset.missionId}/demo`);
      }
    } finally { ui.unmount(); }
  });

  it.each(["running", "paused"] as const)("제목 없는 %s 작업의 상태 전환 버튼도 행에 표시된 기본 제목으로 읽힌다", async state => {
    installListClient([fakeMission({ state, title: "", repository_path: "/work/demo" })]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const toggle = ui.container.querySelector<HTMLButtonElement>(".mission-list-toggle")!;
      expect(ui.container.querySelector(".mission-list-title")?.textContent).toBe(t("missions.tabTitle"));
      expect(toggle.getAttribute("aria-label")).toBe(`${toggle.textContent} · ${t("missions.tabTitle")} · demo`);
    } finally { ui.unmount(); }
  });

  it.each([
    ["running", true], ["paused", true], ["running", false], ["paused", false],
  ] as const)("%s 작업의 재시도 버튼이 사라지면 같은 행에서 탐색을 이어간다 (버튼 포커스: %s)", async (state, focused) => {
    const mission = fakeMission({ state });
    const control = vi.fn().mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "retry"))
      .mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
    installListClient([fakeMission(), mission], [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const row = ui.container.querySelector(`[data-mission-id="${mission.id}"]`)!;
      click(row.querySelector(".mission-list-toggle"));
      await flushAsync();
      const retry = row.querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      if (focused) retry.focus();
      else row.querySelector<HTMLButtonElement>(".mission-list-open")!.blur();
      click(retry);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(2);
      expect(retry.isConnected).toBe(false);
      expect(document.activeElement === row.querySelector(".mission-list-open")).toBe(true);
    } finally { ui.unmount(); }
  });

  it.each(["running", "paused"] as const)("%s 작업의 재시도 성공으로 정렬 묶음이 바뀌어도 같은 작업에 초점을 복구한다", async state => {
    const mission = fakeMission({ state, updated_at: "2026-09-12T00:00:00.000Z" });
    const others = Array.from({ length: 100 }, () => fakeMission({ state: "running" }));
    const next = state === "running" ? "paused" : "running";
    const control = vi.fn().mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "retry"))
      .mockImplementationOnce(async () => {
        fake.lists.active = [...others, { ...mission, state: next, revision: "6", updated_at: "2026-09-14T00:00:00.000Z" }];
        return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
      });
    const fake = installListClient([...others, mission], [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const row = () => ui.container.querySelector<HTMLElement>(`[data-mission-id="${mission.id}"]`)!;
      expect(rows(ui.container).at(-1) === row()).toBe(true);
      click(row().querySelector(".mission-list-toggle"));
      await flushAsync();
      const retry = row().querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      retry.focus();
      click(retry);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(2);
      expect(rows(ui.container)[0] === row()).toBe(true);
      expect(row().querySelector(".mission-list-toggle")?.textContent).toBe(t(next === "paused" ? "missions.control.resume" : "missions.control.pause"));
      expect(document.activeElement === row().querySelector(".mission-list-open")).toBe(true);
    } finally { ui.unmount(); }
  });

  it.each(["running", "paused"] as const)("%s 작업의 상태 변경 재시도 중 검색창으로 옮긴 초점은 행이 재정렬돼도 유지된다", async state => {
    const mission = fakeMission({ state, updated_at: "2026-09-12T00:00:00.000Z" });
    const others = Array.from({ length: 100 }, () => fakeMission({ state: "running" }));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const control = vi.fn().mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "retry"))
      .mockImplementationOnce(async () => {
        await pending;
        return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
      });
    const fake = installListClient([...others, mission], [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const row = rows(ui.container).at(-1)!;
      expect(row.dataset.missionId).toBe(mission.id);
      click(row.querySelector(".mission-list-toggle"));
      await flushAsync();
      const retry = row.querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      retry.focus();
      click(retry);
      expect(control).toHaveBeenCalledTimes(2);
      expect(document.activeElement === row.querySelector(".mission-list-open")).toBe(true);
      const search = ui.container.querySelector<HTMLInputElement>('[data-testid="mission-list-search"]')!;
      search.focus();
      expect(document.activeElement === search).toBe(true);
      fake.lists.active = [...others, {
        ...mission, state: state === "running" ? "paused" : "running", revision: "6", updated_at: "2026-09-14T00:00:00.000Z",
      }];
      await act(async () => finish());
      await flushAsync();
      expect(row.isConnected).toBe(false);
      expect(rows(ui.container)[0].dataset.missionId).toBe(mission.id);
      expect(document.activeElement === search).toBe(true);
    } finally { ui.unmount(); }
  });

  it.each(["running", "paused"] as const)("%s 작업의 상태가 갱신되면 이전 전환 오류와 재시도를 지운다", async state => {
    const mission = fakeMission({ state, revision: "5" });
    const control = vi.fn().mockRejectedValue(new RpcClientError("STORAGE_UNAVAILABLE", "offline"));
    installListClient([mission], [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const toggle = () => ui.container.querySelector<HTMLButtonElement>(".mission-list-toggle")!;
    const retry = () => ui.container.querySelector('[data-action="retry"]');
    try {
      await flushAsync();
      click(toggle());
      expect(toggle().disabled).toBe(true);
      await flushAsync();
      expect(toggle().disabled).toBe(false);
      expect(retry()).not.toBeNull();
      const next = state === "running" ? "paused" : "running";
      act(() => upsertMissionSummaries([{ ...mission, state: next, revision: "6" }]));
      expect(toggle().textContent).toBe(t(next === "paused" ? "missions.control.resume" : "missions.control.pause"));
      expect(retry()).toBeNull();
      expect(ui.container.textContent).not.toContain(t("missions.error.code.storageUnavailable"));
      act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
      expect(retry()).toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it.each([
    ["running", "pause", "missions.control.pausePending"],
    ["paused", "resume", "missions.control.resumePending"],
    ["completed", "unarchive", "missions.control.unarchivePending"],
  ] as const)("%s 작업의 %s 요청 중 버튼 이름을 유지하고 대상과 진행 상태를 공지한다", async (state, action, pendingKey) => {
    const archived = action === "unarchive";
    const mission = fakeMission({ state, title: "검색 개선", repository_path: "/work/demo",
      archived_at: archived ? "2026-09-13T02:00:00Z" : null });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const control = vi.fn(async () => {
      await pending;
      return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    installListClient(archived ? [] : [mission], archived ? [mission] : [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      if (archived) {
        click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
        await flushAsync();
      }
      const button = ui.container.querySelector<HTMLButtonElement>(archived ? ".mission-list-unarchive" : ".mission-list-toggle")!;
      const name = archived ? t("missions.list.unarchiveFor", { title: mission.title, repository: "demo" })
        : `${t(action === "pause" ? "missions.control.pause" : "missions.control.resume")} · 검색 개선 · demo`;
      expect(button.getAttribute("aria-label")).toBe(name);
      const live = ui.container.querySelector('[aria-live="polite"]');
      click(button);
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("aria-label")).toBe(name);
      expect(live?.textContent).toContain(`검색 개선 · demo · ${t(pendingKey)}`);
      await act(async () => finish());
      await flushAsync();
      expect(live?.textContent).toBe("");
      expect(button.disabled).toBe(false);
    } finally { ui.unmount(); }
  });

  it("탭을 열지 않고 선택한 작업만 일시정지하거나 재개한다", async () => {
    const running = fakeMission({ state: "running" });
    const paused = fakeMission({ state: "paused" });
    const done = fakeMission({ state: "completed", phase: "done" });
    const fake = installListClient([running, paused, done]);
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    await flushAsync();
    const toggle = (mission: Mission) => ui.container.querySelector<HTMLButtonElement>(
      `[data-mission-id="${mission.id}"] [data-testid="mission-list-toggle"]`,
    );
    expect(toggle(done)).toBeNull();
    click(toggle(running));
    await flushAsync();
    click(toggle(paused));
    await flushAsync();
    expect(fake.controlCalls).toMatchObject([
      { mission_id: running.id, expected_revision: running.revision, action: "pause" },
      { mission_id: paused.id, expected_revision: paused.revision, action: "resume" },
    ]);
    expect(close).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
    ui.unmount();
  });

  it("결정 필요 → 확정 대기 → 진행 중 → 끝남 순으로 묶고 행에 제목·저장소·상태·결정 수를 보인다", async () => {
    const decision = fakeMission({ title: "결제 연동", repository_path: "/work/shop", open_decision_count: 2, updated_at: "2026-09-13T03:00:00.000Z" });
    const acceptance = fakeMission({ title: "로그인", phase: "awaiting_acceptance", repository_path: "/work/auth" });
    const running = fakeMission({ title: "검색 개선", repository_path: "/work/search/" });
    const failed = fakeMission({ title: "배포 스크립트", state: "failed", phase: "done", open_decision_count: 1 });
    installListClient([running, failed, acceptance, decision]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();

    const groups = [...ui.container.querySelectorAll<HTMLElement>(".mission-list-section")].map((section) => section.dataset.testid);
    expect(groups).toEqual([
      "mission-list-group-decision",
      "mission-list-group-acceptance",
      "mission-list-group-active",
      "mission-list-group-finished",
    ]);
    const decisionRow = ui.container.querySelector<HTMLElement>(`[data-mission-id="${decision.id}"]`)!;
    const text = decisionRow.textContent ?? "";
    expect(text).toContain("결제 연동");
    expect(text).toContain("shop");
    expect(text).toContain(t("missions.missionState.running"));
    expect(text).toContain(t("missions.phase.implementing"));
    expect(text).toContain(t("missions.list.decisions", { count: 2 }));
    // 끝난 작업은 남은 결정 수를 "결정 필요"로 부르지 않는다.
    const failedRow = ui.container.querySelector<HTMLElement>(`[data-mission-id="${failed.id}"]`)!;
    expect(failedRow.textContent).not.toContain(t("missions.list.decisions", { count: 1 }));
    // 저장소 끝의 구분자를 떼고 이름만.
    expect(ui.container.querySelector(`[data-mission-id="${running.id}"] .mission-list-repo`)?.textContent).toBe("search");
    // 한 줄에서 잘리는 제목도 마우스를 올리면 전체가 보인다.
    expect(decisionRow.querySelector(".mission-list-title")?.getAttribute("title")).toBe("결제 연동");
    // 목록 요약은 store에도 들어가 열린 탭 제목·배지를 채운다.
    expect(useMissionStore.getState().missions[decision.id]?.title).toBe("결제 연동");
    ui.unmount();
  });

  it("검색 결과 수와 무결과를 같은 상태 영역에서 알리고 필터별로 갱신한다", async () => {
    installListClient([
      fakeMission({ title: "결제 연동", open_decision_count: 1 }),
      fakeMission({ title: "결제 검토" }),
      fakeMission({ title: "로그인" }),
    ]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const status = () => ui.container.querySelector('[role="status"]');
      const region = status();
      setValue(search, "연동");
      expect(status()?.textContent).toBe("연동 · 검색 결과 1개");
      setValue(search, "검토");
      expect(status()).toBe(region);
      expect(status()?.textContent).toBe("검토 · 검색 결과 1개");
      setValue(search, "결제");
      expect(status()?.textContent).toBe("결제 · 검색 결과 2개");
      click(ui.container.querySelector("[data-testid=mission-list-filter-decision]")!);
      expect(status()?.textContent).toBe("결정 필요 · 결제 · 검색 결과 1개");
      setValue(search, "없는 작업");
      expect(status()?.textContent).toBe(`결정 필요 · 없는 작업 · ${t("missions.list.noMatch")}`);
      expect(status()).toBe(region);
      setValue(search, "");
      expect(status()?.textContent).toBe("결정 필요 · 검색 결과 1개");
      expect(status()).toBe(region);
    } finally {
      ui.unmount();
    }
  });

  it("첫 결과에서 검색창으로 돌아오면 선택한 필터와 결과 수, 키보드 안내를 함께 설명한다", async () => {
    installListClient([fakeMission({ open_decision_count: 1 }), fakeMission()]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-decision]")!;
      click(filter);
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-open"));
      pressKey(document.activeElement!, "ArrowUp");
      expect(document.activeElement).toBe(search);
      const descriptions = search.getAttribute("aria-describedby")?.split(" ")
        .map(id => document.getElementById(id)?.textContent);
      expect(descriptions).toEqual(["결정 필요 · 검색 결과 1개", t("missions.list.keyboardHint")]);
    } finally { ui.unmount(); }
  });

  it("결과 수가 같거나 연속으로 비어도 같은 상태 영역에서 필터 변경을 알린다", async () => {
    installListClient([fakeMission({ open_decision_count: 1 }), fakeMission()]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      expect(status.getAttribute("aria-atomic")).toBe("true");
      for (const [filter, message] of [
        ["decision", "결정 필요 · 검색 결과 1개"],
        ["active", "진행 중 · 검색 결과 1개"],
        ["acceptance", `확정 대기 · ${t("missions.list.noMatch")}`],
        ["finished", `끝남 · ${t("missions.list.noMatch")}`],
      ]) {
        click(ui.container.querySelector(`[data-testid=mission-list-filter-${filter}]`));
        expect(ui.container.querySelector("#mission-list-status")).toBe(status);
        expect(status.textContent).toBe(message);
      }
    } finally { ui.unmount(); }
  });

  it("필터는 그 묶음만 보이고, 검색은 제목·저장소로 거른다", async () => {
    const decision = fakeMission({ title: "결제 연동", repository_path: "/work/shop", open_decision_count: 1 });
    const running = fakeMission({ title: "검색 개선", repository_path: "/work/search" });
    installListClient([decision, running]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();

    click(ui.container.querySelector("[data-testid=mission-list-filter-decision]")!);
    expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([decision.id]);

    click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "SEARCH");
    expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([running.id]);
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "shop");
    expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([decision.id]);
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "없는 작업");
    expect(rows(ui.container)).toHaveLength(0);
    expect(ui.container.textContent).toContain(t("missions.list.noMatch"));
    ui.unmount();
  });

  it.each([
    [new Error("Bad gateway"), "missions.error.generic"],
    [new RpcClientError("NOT_FOUND", "list failed"), "missions.error.code.notFound"],
    [new RpcClientError("MODEL_UNAVAILABLE", "list failed"), "missions.error.code.modelUnavailable"],
    [new RpcClientError("STORAGE_UNAVAILABLE", "list failed"), "missions.error.code.storageUnavailable"],
  ] as const)("목록 실패를 알리고 연속 재시도를 한 번만 처리한다 (%s)", async (failure, message) => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn(async () => {
      await pending;
      return { items: [fakeMission({ title: "배포 확인" })], next_cursor: null };
    }).mockRejectedValueOnce(failure);
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const alert = () => ui.container.querySelector('[role="alert"]');
      expect(alert()?.textContent).toContain(t(message));
      const retry = ui.container.querySelector<HTMLButtonElement>('[data-action="retry"]');
      expect(retry?.textContent).toBe(t("missions.error.action.retry"));
      const search = ui.container.querySelector<HTMLInputElement>('[data-testid="mission-list-search"]')!;
      setValue(search, "배포");
      retry!.focus();
      expect(document.activeElement).toBe(retry);
      act(() => { retry!.click(); retry!.click(); });
      expect(document.activeElement).toBe(search);
      expect(missionList).toHaveBeenCalledTimes(2);
      expect(alert()).toBeNull();
      expect(ui.container.querySelectorAll('[data-action="retry"]')).toHaveLength(0);
      expect(ui.container.querySelector('#mission-list-status[role="status"]')?.textContent).toBe(t("missions.list.loading"));
      expect(ui.container.querySelector("[data-testid=mission-list-empty]")).toBeNull();
      await act(async () => finish());
      expect(rows(ui.container)[0]?.textContent).toContain("배포 확인");
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("배포");
      expect(ui.container.querySelector("#mission-list-status")?.textContent).not.toContain(t("missions.list.loading"));
    } finally { ui.unmount(); }
  });

  it("재접속 조회 실패 시 기존 검색 결과가 오래됐음을 알리고 재시도 중에도 필터와 행을 유지한다", async () => {
    const original = fakeMission({ title: "결제 API", state: "running" });
    const others = [fakeMission({ title: "결제 기록", state: "failed" }), fakeMission({ title: "정산", state: "running" })];
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockResolvedValueOnce({ items: [original, ...others], next_cursor: null })
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        await pending;
        return { items: [{ ...original, title: "결제 API 복구", revision: "99" }, ...others], next_cursor: null };
      });
    installListClient([], [], { missionList });
    publishTransportStatus({ connected: true, generation: 1 });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
    const filter = ui.container.querySelector("[data-testid=mission-list-filter-active]")!;
    const checkResults = (title: string) => {
      expect(search.value).toBe("결제");
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container)).toHaveLength(1);
      expect(rows(ui.container)[0].textContent).toContain(title);
    };
    try {
      await flushAsync();
      setValue(search, "결제");
      click(filter);
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      await flushAsync();
      checkResults(original.title);
      const alert = ui.container.querySelector("[data-testid=mission-error]")!;
      expect(alert.textContent).toContain(t("missions.error.generic"));
      expect(alert.textContent).toContain(t("missions.fleet.staleList"));
      const descriptions = () => search.getAttribute("aria-describedby")?.split(" ")
        .map(id => document.getElementById(id)?.textContent);
      expect(descriptions()).toEqual([
        t("missions.fleet.staleList"),
        ui.container.querySelector("#mission-list-status")?.textContent,
        t("missions.list.keyboardHint"),
      ]);
      click(alert.querySelector('[data-action="retry"]'));
      checkResults(original.title);
      expect(descriptions()).toEqual([ui.container.querySelector("#mission-list-status")?.textContent]);
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.list.loading"));
      await act(async () => finish());
      expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
      checkResults("결제 API 복구");
      expect(descriptions()).toEqual([
        ui.container.querySelector("#mission-list-status")?.textContent,
        t("missions.list.keyboardHint"),
      ]);
    } finally {
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("이전 재시도가 대기 중이어도 재접속 조회가 실패하면 다시 시도할 수 있다", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        await pending;
        return { items: [], next_cursor: null };
      })
      .mockRejectedValueOnce(new Error("reconnect failed"))
      .mockResolvedValueOnce({ items: [fakeMission({ title: "결제 복구" })], next_cursor: null });
    installListClient([], [], { missionList });
    publishTransportStatus({ connected: true, generation: 1 });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const retry = () => ui.container.querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      click(retry());
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toBe(t("missions.list.loading"));
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(3);
      click(retry());
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(4);
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(rows(ui.container)[0]?.textContent).toContain("결제 복구");
      await act(async () => finish());
      expect(rows(ui.container)[0]?.textContent).toContain("결제 복구");
    } finally {
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it.each(["직접 재시도", "자동 연결", "다른 컨트롤"])("연결 준비 전에는 재시도 버튼에 초점을 유지하고 연결 후 같은 검색과 필터로 복구한다 (%s)", async mode => {
    setMissionClient(null);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      setValue(search, "결제");
      click(filter);
      const retry = ui.container.querySelector<HTMLButtonElement>('[role="alert"] [data-action="retry"]')!;
      retry.focus();
      click(retry);
      await flushAsync();
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.sync.noClient"));
      expect(document.activeElement).toBe(retry);
      if (mode === "다른 컨트롤") filter.focus();
      let connected!: FakeListClient;
      act(() => {
        connected = installListClient([fakeMission({ title: "결제 API" }), fakeMission({ title: "로그인" })]);
        if (mode === "직접 재시도") retry.click();
      });
      await flushAsync();
      expect(connected.listCalls).toHaveLength(1);
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement).toBe(mode === "다른 컨트롤" ? filter : search);
      expect(ui.container.querySelector('#mission-list-status[role="status"]')?.textContent)
        .toContain(t("missions.list.resultCount", { count: 1 }));
      expect(search.value).toBe("결제");
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container)).toHaveLength(1);
      expect(rows(ui.container)[0].textContent).toContain("결제 API");
    } finally { ui.unmount(); }
  });

  it("목록 조회 실패 후 언어를 바꾸면 재조회 없이 오류와 재시도 안내를 함께 번역한다", async () => {
    const missionList = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "list failed"))
      .mockResolvedValueOnce({ items: [], next_cursor: null });
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const message = () => ui.container.querySelector(".mission-error-message")?.textContent;
    try {
      await flushAsync();
      expect(message()).toBe(t("missions.error.code.storageUnavailable"));
      act(() => useI18nStore.setState({ language: "en" }));
      const retry = ui.container.querySelector("[data-action=retry]")!;
      expect(retry.textContent).toBe(t("missions.error.action.retry"));
      expect(message()).toBe(t("missions.error.code.storageUnavailable"));
      expect(missionList).toHaveBeenCalledTimes(1);
      click(retry);
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(2);
      expect(message()).toBeUndefined();
      expect(ui.container.querySelector(".mission-list-empty")).not.toBeNull();
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });

  it("목록 인증 오류에서 로그인 안내를 열어도 재조회하지 않고 직접 다시 시도하면 복구한다", async () => {
    const missionList = vi.fn(async () => ({ items: [fakeMission({ title: "배포 확인" })], next_cursor: null }))
      .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-action=login]")!);
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(1);
      expect(ui.container.querySelector("[data-testid=mission-error-login]")?.textContent).toBe(t("missions.error.loginHelp"));
      const retry = ui.container.querySelector("[data-action=retry]")!;
      expect(retry.textContent).toBe(t("missions.error.action.retry"));
      click(retry);
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(2);
      expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
      expect(rows(ui.container)[0]?.textContent).toContain("배포 확인");
    } finally {
      ui.unmount();
    }
  });

  it("일반 목록과 보관됨 조회가 모두 실패해도 필터별로 다시 시도하고 검색 결과를 최신순으로 복구한다", async () => {
    const older = fakeMission({ title: "결제 화면", updated_at: "2026-09-13T01:00:00.000Z" });
    const newer = fakeMission({ title: "결제 API", updated_at: "2026-09-13T02:00:00.000Z" });
    const unrelated = fakeMission({ title: "로그인" });
    const decision = fakeMission({ title: "결제 정책", open_decision_count: 1 });
    const archived = fakeMission({ title: "결제 기록", archived_at: "2026-09-12T01:00:00.000Z" });
    const missionList = vi.fn(async (params: MissionListParams) => ({
      items: params.archived ? [archived] : [older, unrelated, decision, newer],
      next_cursor: null,
    }))
      .mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "active list failed"))
      .mockRejectedValueOnce(new RpcClientError("INTERNAL", "archive list failed"));
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const error = () => ui.container.querySelector("[data-testid=mission-error-message]")?.textContent;
    const retry = () => click(ui.container.querySelector("[data-testid=mission-error-action]")!);
    try {
      await flushAsync();
      expect(error()).toBe(t("missions.error.code.storageUnavailable"));
      setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "결제");
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      expect(error()).toBe(t("missions.error.code.internal"));

      click(ui.container.querySelector("[data-testid=mission-list-filter-active]")!);
      expect(error()).toBe(t("missions.error.code.storageUnavailable"));
      retry();
      await flushAsync();
      expect(error()).toBeUndefined();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([newer.id, older.id]);

      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      expect(error()).toBe(t("missions.error.code.internal"));
      retry();
      await flushAsync();
      expect(error()).toBeUndefined();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      expect(missionList.mock.calls.map(([params]) => params.archived)).toEqual([false, true, false, true]);
    } finally { ui.unmount(); }
  });
});

describe("MissionList 키보드 탐색", () => {
  it("선택한 상태 필터에 초점이 있을 때 작업 수가 바뀌어도 버튼 이름은 유지하고 건수 설명만 갱신한다", async () => {
    const mission = fakeMission({ state: "running", revision: "1" });
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      filter.focus();
      click(filter);
      const name = () => filter.getAttribute("aria-label") ?? filter.textContent;
      const before = name();
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      const description = filter.getAttribute("aria-description");
      act(() => upsertMissionSummaries([{ ...mission, state: "completed", phase: "done", revision: "2" }]));
      expect(document.activeElement).toBe(filter);
      expect(name()).toBe(before);
      expect(name()).toBe(t("missions.list.group.active"));
      expect(description).toBe(t("missions.list.resultCount", { count: 1 }));
      expect(filter.getAttribute("aria-description")).toBe(t("missions.list.resultCount", { count: 0 }));
      expect([...ui.container.querySelectorAll('.mission-list-filter[aria-pressed="true"]')]).toEqual([filter]);
    } finally { ui.unmount(); }
  });

  it("필터 버튼의 방향키는 선택과 초점을 유지하고 나머지 결과를 동기 렌더링하지 않는다", async () => {
    installListClient(Array.from({ length: 500 }, () => fakeMission()));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      const shown = rows(ui.container).length;
      expect(shown).toBeGreaterThan(0);
      expect(shown).toBeLessThan(500);
      filter.focus();
      for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
        pressKey(filter, key);
        expect(document.activeElement).toBe(filter);
        expect(filter.getAttribute("aria-pressed")).toBe("false");
        expect(rows(ui.container).length).toBe(shown);
      }
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("일시정지 버튼에 초점을 둔 작업이 실시간으로 완료되면 같은 작업에서 키보드 탐색을 이어간다", async () => {
    const mission = fakeMission({ state: "running", revision: "1" });
    installListClient([mission, fakeMission({ state: "running" })]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const row = () => rows(ui.container).find(item => item.dataset.missionId === mission.id)!;
      row().querySelector<HTMLButtonElement>(".mission-list-toggle")!.focus();
      act(() => upsertMissionSummaries([{ ...mission, state: "completed", phase: "done", revision: "2" }]));
      expect(document.activeElement === row().querySelector(".mission-list-open")).toBe(true);
      pressKey(document.activeElement!, "Home");
      expect(document.activeElement === rows(ui.container)[0].querySelector(".mission-list-open")).toBe(true);
    } finally { ui.unmount(); }
  });

  it("일시정지 후 Enter를 계속 눌러도 작업을 열지 않고 새로 누르면 연다", async () => {
    const mission = fakeMission({ state: "running" });
    const client = installListClient([mission]);
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    const enter = (repeat: boolean) => {
      const button = document.activeElement as HTMLButtonElement;
      const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
      // 합성 키 이벤트에는 브라우저의 기본 버튼 활성화가 없다.
      act(() => { if (button.dispatchEvent(event)) button.click(); });
    };
    try {
      await flushAsync();
      const dialog = ui.container.querySelector<HTMLElement>(".mission-list-dialog")!;
      pressKey(dialog.querySelector("input[type=search]")!, "ArrowDown");
      const open = dialog.querySelector(".mission-list-open");
      expect(document.activeElement).toBe(open);
      keepTabInModal(new KeyboardEvent("keydown", { key: "Tab" }), dialog, null, true);
      expect(document.activeElement).toBe(dialog.querySelector(".mission-list-toggle"));
      enter(false);
      await flushAsync();
      expect(client.controlCalls).toMatchObject([{ mission_id: mission.id, action: "pause" }]);
      expect(document.activeElement).toBe(open);
      enter(true);
      expect(close).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
      enter(false);
      expect(close).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().tabs).toMatchObject([{ missionId: mission.id }]);
    } finally { ui.unmount(); }
  });

  it("300개 작업 사이를 연속 이동할 때 전체 목록을 다시 조회하지 않고 검색 후에는 이동 대상을 갱신한다", async () => {
    installListClient(Array.from({ length: 300 }, (_, i) => fakeMission({ title: `작업 ${i}` })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const dialog = ui.container.querySelector<HTMLElement>(".mission-list-dialog")!;
      const search = dialog.querySelector<HTMLInputElement>("input[type=search]")!;
      const buttons = dialog.querySelectorAll<HTMLButtonElement>(".mission-list-open");
      const scans = vi.spyOn(dialog, "querySelectorAll");
      buttons[0].focus();
      for (let i = 0; i < 30; i++) pressKey(document.activeElement!, "ArrowDown");
      expect(document.activeElement).toBe(buttons[30]);
      expect(scans.mock.calls.length).toBeLessThanOrEqual(1);
      search.focus();
      setValue(search, "작업 299");
      pressKey(search, "ArrowDown");
      expect(document.activeElement?.textContent).toContain("작업 299");
      pressKey(document.activeElement!, "ArrowUp");
      expect(document.activeElement).toBe(search);
    } finally { ui.unmount(); }
  });

  it("검색에 맞는 작업만 화면 순서대로 오가고 첫 행 위에서 검색창으로 돌아온다", async () => {
    const active = fakeMission({ title: "인증 서버" });
    const decision = fakeMission({ title: "인증 정책", open_decision_count: 1 });
    installListClient([active, fakeMission({ title: "배포", phase: "awaiting_acceptance" }), decision]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
    const first = ui.container.querySelector(`[data-mission-id="${decision.id}"] .mission-list-open`)!;
    const last = ui.container.querySelector(`[data-mission-id="${active.id}"] .mission-list-open`)!;
    setValue(search, "인증");
    pressKey(search, "ArrowDown");
    expect(document.activeElement).toBe(first);
    pressKey(first, "ArrowDown");
    expect(document.activeElement).toBe(last);
    pressKey(last, "ArrowDown");
    expect(document.activeElement).toBe(last);
    pressKey(last, "ArrowUp");
    expect(document.activeElement).toBe(first);
    pressKey(first, "ArrowUp");
    expect(document.activeElement).toBe(search);
    const descriptions = search.getAttribute("aria-describedby")?.split(" ")
      .map(id => document.getElementById(id)?.textContent);
    expect(descriptions).toEqual(["인증 · 검색 결과 2개", t("missions.list.keyboardHint")]);
    setValue(search, "일치하지 않는 검색");
    pressKey(search, "ArrowDown");
    expect(document.activeElement).toBe(search);
    ui.unmount();
  });

  it("조합 중인 키와 보조키는 검색에 두고 보관 해제 버튼의 키를 가로채지 않는다", async () => {
    const close = vi.fn();
    installListClient([fakeMission()], [fakeMission({ archived_at: "2026-09-13T03:00:00Z" })]);
    const ui = renderUi(<MissionList onClose={close} />);
    await flushAsync();
    const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { shiftKey: true }]) {
      pressKey(search, "ArrowDown", options);
      expect(document.activeElement).toBe(search);
    }
    pressKey(search, "Escape", { isComposing: true });
    expect(close).not.toHaveBeenCalled();

    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();
    const unarchive = ui.container.querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
    unarchive.focus();
    pressKey(unarchive, "ArrowUp");
    expect(document.activeElement).toBe(unarchive);
    pressKey(unarchive, "Escape");
    expect(close).toHaveBeenCalledTimes(1);
    ui.unmount();
  });
});

describe("MissionList 탭 열기", () => {
  it.each([".mission-list-row", ".mission-list-row-main", ".mission-list-open", ".mission-list-title"])(
    "행을 누르면 작업 탭을 열고 대화상자를 한 번만 닫는다 (%s)", async selector => {
    const mission = fakeMission({ title: "검색 개선" });
    installListClient([mission]);
    let closed = 0;
    const ui = renderUi(<MissionList onClose={() => { closed += 1; }} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(selector));
      const state = useWorkbenchStore.getState();
      expect(state.tabs).toHaveLength(1);
      expect(state.tabs[0]).toMatchObject({ kind: "mission", missionId: mission.id });
      expect(state.activeTabId).toBe(state.tabs[0].id);
      expect(closed).toBe(1);
    } finally { ui.unmount(); }
  });

  it.each(["목록 버튼", "뒤로 가기", "통합 관제 뒤로 가기"])("상세에서 돌아오면 검색·필터·정렬과 스크롤 위치를 한 번 복원한다 (%s)", async method => {
    const fleet = method === "통합 관제 뒤로 가기";
    if (fleet) openMissionFleet();
    const missions = Array.from({ length: 40 }, (_, i) => fakeMission({ id: String(i), title: "배포 " + i }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    const historyState = vi.spyOn(window.history, "state", "get").mockReturnValue({ iyagiPosition: 3 });
    const list = <div role="dialog"><MissionList onClose={useWorkbenchStore.getState().closeModal} /></div>;
    const ui = renderUi(list);
    const dialog = () => ui.container.querySelector<HTMLElement>('[role="dialog"]')!;
    const search = () => dialog().querySelector<HTMLInputElement>("[type=search]")!;
    const filter = () => dialog().querySelector('[data-testid="mission-list-filter-active"]')!;
    const sort = () => dialog().querySelector<HTMLSelectElement>(".mission-list-sort select")!;
    try {
      await flushAsync();
      setValue(search(), "배포");
      click(filter());
      setValue(sort(), "title");
      if (fleet) click(dialog().querySelector(".mission-fleet-pages button:last-child"));
      const card = fleet ? dialog().querySelector<HTMLElement>(".mission-fleet-grid button:last-child") : null;
      const missionId = fleet ? card!.dataset.missionId : "17";
      dialog().scrollTop = 850;
      click(card ?? dialog().querySelector('[data-mission-id="17"] .mission-list-open'));
      const detail = useWorkbenchStore.getState();
      expect(detail.tabs.find(tab => tab.id === detail.activeTabId)).toMatchObject({ kind: "mission", missionId });
      expect(detail.modal).toBeNull();
      ui.rerender(<section />);
      if (method !== "목록 버튼") {
        useWorkbenchStore.setState({ activeTabId: null });
        restoreMissionList(detail, 3);
      } else openMissionList();
      expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
      ui.rerender(list);
      await flushAsync();
      expect(search().value).toBe("배포");
      expect(filter().getAttribute("aria-pressed")).toBe("true");
      expect.soft(sort().value).toBe("title");
      if (fleet) expect(dialog().querySelector<HTMLElement>(".mission-fleet-grid button:last-child")?.dataset.missionId).toBe(missionId);
      expect(dialog().scrollTop).toBe(850);
      dialog().scrollTop = 250;
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "99", state: "paused" }]));
      expect(dialog().scrollTop).toBe(250);
    } finally {
      historyState.mockRestore();
      ui.unmount();
    }
  });

  it("이미 열린 탭이면 새 탭 없이 그 탭으로 이동하고 '열린 탭' 표시가 있다", async () => {
    const mission = fakeMission({ title: "검색 개선" });
    const existing: TabState = { kind: "mission", id: "tab-existing", title: "", missionId: mission.id };
    resetWorkbench({ tabs: [{ kind: "terminal", id: "tab-term", title: "zsh", root: null }, existing], activeTabId: "tab-term" });
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    expect(ui.container.querySelector(`[data-mission-id="${mission.id}"]`)?.textContent).toContain(t("missions.list.tabOpen"));
    click(ui.container.querySelector(`[data-mission-id="${mission.id}"] .mission-list-open`)!);
    expect(useWorkbenchStore.getState().tabs).toHaveLength(2);
    expect(useWorkbenchStore.getState().activeTabId).toBe("tab-existing");
    ui.unmount();
  });

  it("탭 상한이면 대화상자 안에 안내하고 닫지 않는다(토스트로 덮지 않는다)", async () => {
    const tabs: TabState[] = Array.from({ length: MAX_MISSION_TABS }, (_, index) => ({
      kind: "mission",
      id: `tab-${index}`,
      title: "",
      missionId: `other-${index}`,
    }));
    resetWorkbench({ tabs, activeTabId: "tab-0" });
    const mission = fakeMission({ title: "새로 열 작업" });
    installListClient([mission]);
    let closed = 0;
    const ui = renderUi(<MissionList onClose={() => { closed += 1; }} />);
    await flushAsync();
    click(ui.container.querySelector(`[data-mission-id="${mission.id}"] .mission-list-open`)!);
    expect(closed).toBe(0);
    expect(useWorkbenchStore.getState().tabs).toHaveLength(MAX_MISSION_TABS);
    expect(ui.container.querySelector("[data-testid=mission-list-tab-limit]")?.textContent).toBe(
      t("missions.list.tabLimit", { count: MAX_MISSION_TABS }),
    );
    expect(useWorkbenchStore.getState().toast).toBeNull();
    ui.unmount();
  });
});

describe("MissionList 빈 상태·보관", () => {
  it("제목과 저장소 이름에서 화면에 한 칸으로 보이는 공백을 검색하고 원문은 유지한다", async () => {
    const match = fakeMission({ title: "배포   준비", repository_path: "/work/Team  App" });
    installListClient([match, fakeMission({ title: "배포준비", repository_path: "/work/TeamApp" })]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      for (const term of ["배포 준비", "team app", "Team    App"]) {
        setValue(search, term);
        expect(rows(ui.container).map(row => row.dataset.missionId), term).toEqual([match.id]);
      }
      expect(ui.container.querySelector(".mission-list-title")?.textContent).toBe(match.title);
      expect(ui.container.querySelector(".mission-list-repo")?.getAttribute("title")).toBe(match.repository_path);
    } finally { ui.unmount(); }
  });

  it("그리스어 제목을 입력할 때 중간 시그마에서 결과가 사라지지 않고 초기화 후 전체가 복원된다", async () => {
    const match = fakeMission({ title: "ΚΟΣΜΟΣ" });
    installListClient([match, fakeMission({ title: "배포" })]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      for (const term of ["ΚΟ", "ΚΟΣ", "κοσμ", "κοσμος"]) {
        setValue(search, term);
        expect(rows(ui.container).map(row => row.dataset.missionId), term).toEqual([match.id]);
      }
      setValue(search, "없는 작업");
      click(ui.container.querySelector(".mission-list-reset")!);
      expect(search.value).toBe("");
      expect(rows(ui.container)).toHaveLength(2);
    } finally { ui.unmount(); }
  });

  it.each([true, false])("첫 조회 중 검색해도 전체 목록이 빈 경우와 검색 결과만 없는 경우를 구분한다 (빈 목록: %s)", async empty => {
    const client = installListClient(empty ? [] : [fakeMission({ title: "로그인" })]);
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      search.focus();
      setValue(search, "없는 작업");
      expect(status.textContent).toBe(t("missions.list.loading"));
      await flushAsync();
      expect(status.textContent).toBe(`없는 작업 · ${t(empty ? "missions.list.empty" : "missions.list.noMatch")}`);
      expect(search.getAttribute("aria-describedby")).toBe(status.id);
      expect(ui.container.querySelector(".mission-list-reset")?.textContent).toBe(t("missions.list.resetFilters"));
      pressKey(search, "Escape");
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(close).not.toHaveBeenCalled();
      expect(ui.container.querySelector(".mission-list-reset")).toBeNull();
      expect(!!ui.container.querySelector("[data-testid=mission-list-empty]")).toBe(empty);
      expect(rows(ui.container)).toHaveLength(empty ? 0 : 1);
      expect(client.listCalls).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it.each([true, false])("마지막 진행 중 작업이 완료되면 사라진 행에 초점이 있을 때만 검색창에서 무결과를 안내한다 (%s)", async focused => {
    const mission = fakeMission({ title: "결제", state: "running", revision: "1" });
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      click(filter);
      setValue(search, "결제");
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(rows(ui.container)[0].querySelector(".mission-list-open"));
      if (!focused) filter.focus();
      act(() => upsertMissionSummaries([{ ...mission, state: "completed", phase: "done", revision: "2" }]));
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      expect(status.textContent).toBe(`진행 중 · 결제 · ${t("missions.list.noMatch")}`);
      expect(search.getAttribute("aria-describedby")).toBe(status.id);
      expect(document.activeElement === (focused ? search : filter)).toBe(true);
    } finally { ui.unmount(); }
  });

  it.each([true, false])("실시간 검색 결과 복구 시 사라진 초기화 버튼에 초점이 있을 때만 검색창으로 돌아간다 (%s)", async focused => {
    const mission = fakeMission({ title: "로그인", revision: "1" });
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      click(filter);
      setValue(search, "결제");
      const reset = ui.container.querySelector<HTMLButtonElement>(".mission-list-reset")!;
      reset.focus();
      if (!focused) filter.focus();
      act(() => upsertMissionSummaries([{ ...mission, title: "결제", revision: "2" }]));
      expect(reset.isConnected).toBe(false);
      expect(search.value).toBe("결제");
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([mission.id]);
      expect(document.activeElement).toBe(focused ? search : filter);
    } finally { ui.unmount(); }
  });

  it("새 작업의 완료 요약이 먼저 도착해도 검색과 종료 필터를 유지하고 빈 결과를 갱신한다", async () => {
    const client = installListClient([fakeMission({ title: "기존 작업" })]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-finished]")!;
      click(filter);
      setValue(search, "결제");
      const reset = ui.container.querySelector<HTMLButtonElement>(".mission-list-reset")!;
      reset.focus();
      const done = fakeMission({ title: "결제 검증", state: "completed", phase: "done", revision: "3" });
      client.lists.active = [...client.lists.active, done];
      act(() => upsertMissionSummaries([done]));
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([done.id]);
      expect(search.value).toBe("결제");
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain("결제 · 검색 결과 1개");
      expect(reset.isConnected).toBe(false);
      expect(document.activeElement).toBe(search);
      expect(client.listCalls).toHaveLength(2);
    } finally { ui.unmount(); }
  });

  it("결과가 없으면 검색과 상태 필터를 함께 초기화하고 검색창에서 다시 작업으로 이동한다", async () => {
    const mission = fakeMission({ title: "로그인" });
    const client = installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const all = ui.container.querySelector("[data-testid=mission-list-filter-all]")!;
      const reset = () => Array.from(ui.container.querySelectorAll("button"))
        .find(button => button.textContent === t("missions.list.resetFilters"));
      setValue(search, "없는 작업");
      click(ui.container.querySelector("[data-testid=mission-list-filter-decision]")!);
      expect(rows(ui.container)).toHaveLength(0);
      const button = reset();
      expect(button).toBeDefined();
      expect(ui.container.textContent).not.toContain(t("missions.list.keyboardHint"));
      expect(document.getElementById(search.getAttribute("aria-describedby")!)?.textContent).toBe(`결정 필요 · 없는 작업 · ${t("missions.list.noMatch")}`);
      button!.focus();
      const onFocus = vi.fn(() => ({
        query: search.value,
        all: all.getAttribute("aria-pressed"),
        status: ui.container.querySelector("#mission-list-status")?.textContent,
        description: document.getElementById(search.getAttribute("aria-describedby")!)?.textContent,
      }));
      search.addEventListener("focus", onFocus, { once: true });
      click(button!);
      expect(onFocus).toHaveReturnedWith({
        query: "", all: "true", status: "검색 결과 1개", description: t("missions.list.keyboardHint"),
      });
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(all.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([mission.id]);
      expect(reset()).toBeUndefined();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-open"));
      expect(client.listCalls).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it("재시도 중 새 AI 작업 버튼으로 옮긴 초점은 빈 목록이 도착해도 유지된다", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn(async () => {
      await pending;
      return { items: [], next_cursor: null };
    }).mockRejectedValueOnce(new Error("offline"));
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-error-action]")!);
      const create = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]")!;
      create().focus();
      expect(document.activeElement).toBe(create());
      await act(async () => finish());
      expect(create().closest(".mission-list-empty")).not.toBeNull();
      expect(document.activeElement === create()).toBe(true);
    } finally { ui.unmount(); }
  });

  it("첫 조회가 5초 이상 걸리면 같은 상태 영역에서 닫기 방법을 안내하고 응답 후 안내를 지운다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn(async () => {
      await pending;
      return { items: [], next_cursor: null };
    });
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      const search = ui.container.querySelector("[type=search]")!;
      act(() => { vi.advanceTimersByTime(4999); });
      expect(status.textContent).toBe(t("missions.list.loading"));
      act(() => { vi.advanceTimersByTime(1); });
      expect(status.textContent).toBe(t("missions.list.loadingSlow"));
      expect(status.textContent).toContain(t("missions.common.close"));
      expect(search.getAttribute("aria-describedby")).toBe(status.id);
      expect(ui.container.querySelector(".mission-list-empty")).toBeNull();
      expect(missionList).toHaveBeenCalledTimes(1);
      await act(async () => finish());
      expect(status.textContent).toBe(`${t("missions.list.empty")} · ${t("missions.list.emptyKeyboardHint")}`);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("첫 조회 중이거나 실패했을 때는 필터에 0건을 표시하지 않고 빈 응답을 받은 뒤에만 표시한다", async () => {
    let fail!: (reason: Error) => void;
    const pending = new Promise<never>((_, reject) => { fail = reject; });
    const missionList = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ items: [], next_cursor: null });
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const counts = () => [...ui.container.querySelectorAll(".mission-list-filter .mission-list-count")].map(el => el.textContent);
    const empty = () => ui.container.querySelector("[data-testid=mission-list-empty]");
    const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
    const description = () => document.getElementById(search.getAttribute("aria-describedby") ?? "")?.textContent;
    try {
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.list.loading"));
      expect(description()).toBe(t("missions.list.loading"));
      expect(empty()).toBeNull();
      expect.soft(counts()).toEqual([]);
      fail(new RpcClientError("STORAGE_UNAVAILABLE", "list failed"));
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.error.code.storageUnavailable"));
      expect(search.hasAttribute("aria-describedby")).toBe(false);
      expect(ui.container.textContent).not.toContain(t("missions.list.keyboardHint"));
      expect(empty()).toBeNull();
      expect.soft(counts()).toEqual([]);
      click(ui.container.querySelector("[data-testid=mission-error-action]")!);
      await flushAsync();
      expect(empty()).not.toBeNull();
      expect(description()).toBe(t("missions.list.emptyKeyboardHint"));
      expect(document.activeElement).toBe(search);
      expect(counts()).toEqual(["0", "0", "0", "0", "0"]);
    } finally { ui.unmount(); }
  });

  it.each([
    ["ko", "", "보관됨 · 보관된 AI 작업이 없습니다.", "전체 목록으로 돌아가기"],
    ["ko", "검색어", "보관됨 · 검색어 · 보관된 AI 작업이 없습니다.", "전체 목록으로 돌아가기"],
    ["en", "query", "Archived · query · No archived AI missions.", "Back to all missions"],
  ] as const)("빈 보관함을 열면 보관된 작업이 없음을 알리고 전체 목록으로 돌아간다 (%s, %s)", async (language, term, message, action) => {
    const originalLanguage = useI18nStore.getState().language;
    useI18nStore.setState({ language });
    const active = fakeMission({ title: "배포 검토" });
    const client = installListClient([active], []);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      if (term) setValue(search, term);
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      expect(status.textContent).toBe(message);
      const back = ui.container.querySelector<HTMLButtonElement>(".mission-list-body > button")!;
      expect(back.textContent).toBe(action);
      back.focus();
      click(back);
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(ui.container.querySelector("[data-testid=mission-list-filter-all]")?.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([active.id]);
      expect(client.listCalls).toHaveLength(2);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: originalLanguage });
    }
  });

  it("보관됨 검색 결과가 없으면 검색어만 지워 보관된 작업을 다시 표시한다", async () => {
    const archived = fakeMission({ state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const client = installListClient([], [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector("[data-testid=mission-list-filter-archived]")!;
      click(filter);
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "없는 작업");
      const restore = ui.container.querySelector<HTMLButtonElement>(".mission-list-body > button")!;
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toBe(`보관됨 · 없는 작업 · ${t("missions.list.noArchivedMatch")}`);
      expect(restore.textContent).toBe(t("missions.list.showArchived"));
      restore.focus();
      click(restore);
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      expect(client.listCalls.map(call => call.archived)).toEqual([false, true]);
    } finally {
      ui.unmount();
    }
  });

  it("보관된 작업만 있을 때 전체의 빈 안내는 필터 방문 순서와 무관하고 상태 필터는 결과 없음을 보인다", async () => {
    const archived = fakeMission({ state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const fake = installListClient([], [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const select = (filter: string) => click(ui.container.querySelector(`[data-testid=mission-list-filter-${filter}]`));
    const empty = () => ui.container.querySelector("[data-testid=mission-list-empty]");
    try {
      await flushAsync();
      expect(empty()?.textContent).toContain(t("missions.list.empty"));
      expect(fake.listCalls.map(call => call.archived)).toEqual([false]);
      select("archived");
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      select("all");
      expect(ui.container.querySelector('#mission-list-status[role="status"]')?.textContent).toBe(
        `${t("missions.list.empty")} · ${t("missions.list.emptyKeyboardHint")}`,
      );
      expect(empty()?.textContent).toContain(t("missions.list.empty"));
      expect(empty()?.querySelector("[data-testid=mission-list-new]")).not.toBeNull();
      select("finished");
      expect(empty()).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.list.noMatch"));
      expect(fake.listCalls.map(call => call.archived)).toEqual([false, true]);
    } finally {
      ui.unmount();
    }
  });

  it("빈 통합 관제에서 첫 작업 생성 조건과 카드 관리 방법을 안내하고 생성 화면을 연다", async () => {
    installListClient([]);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-empty] [data-testid=mission-list-new]")!;
      const hint = document.getElementById(button.getAttribute("aria-describedby")!)!;
      expect(hint.textContent).toContain(t("missions.start.create"));
      expect(hint.textContent).toContain(t("missions.start.manage"));
      click(button);
      expect(useWorkbenchStore.getState().missionCreate).toMatchObject({ kind: "mission-create" });
    } finally { ui.unmount(); }
  });

  it("첫 조회가 비어 있으면 상태 영역에서 새 AI 작업으로 이동하는 키를 안내한다", async () => {
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
    const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
    try {
      await flushAsync();
      const empty = ui.container.querySelector("[data-testid=mission-list-empty]");
      expect(empty?.textContent).toContain(t("missions.list.empty"));
      const button = empty?.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]");
      expect(button?.disabled).toBe(false);
      expect(document.activeElement).toBe(search);
      expect(status.textContent).toContain(t("missions.list.emptyKeyboardHint"));
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(button);
      click(button!);
      expect(useWorkbenchStore.getState().missionCreate).toMatchObject({ kind: "mission-create" });
    } finally { ui.unmount(); }
  });

  it("빈 목록에서 앱 업데이트가 필요하면 작성 방법 대신 사유를 표시하고 지원이 복구되면 작성 방법을 보인다", async () => {
    resetWorkbench({ missionProtocol: 999 });
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const empty = ui.container.querySelector("[data-testid=mission-list-empty]")!;
      const button = empty.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]")!;
      expect(button.disabled).toBe(true);
      const status = ui.container.querySelector("#mission-list-status")!;
      expect(status.textContent).toContain(t("missions.newMission.updateApp"));
      expect(status.textContent).not.toContain(t("missions.list.emptyKeyboardHint"));
      expect(empty.textContent).toContain(t("missions.newMission.updateApp"));
      expect(empty.textContent).not.toContain(t("missions.newMission.hint"));
      expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.newMission.updateApp"));
      act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
      expect(button.disabled).toBe(false);
      expect(empty.textContent).toContain(t("missions.newMission.hint"));
      expect(empty.textContent).not.toContain(t("missions.newMission.updateApp"));
    } finally { ui.unmount(); }
  });

  it("빈 목록에서 검색을 초기화하면 검색창에 작업을 만들 수 없는 이유를 연결한다", async () => {
    resetWorkbench({ missionProtocol: 999 });
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "검색어");
      const reset = ui.container.querySelector<HTMLButtonElement>(".mission-list-reset")!;
      reset.focus();
      click(reset);
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("");
      const status = document.getElementById(search.getAttribute("aria-describedby") ?? "");
      expect(status?.getAttribute("role")).toBe("status");
      expect(status?.textContent).toBe(`${t("missions.list.empty")} · ${t("missions.newMission.updateApp")}`);
    } finally { ui.unmount(); }
  });

  it.each([null, 999])("목록 기능 미지원 시 모델 변경 대신 프로토콜(%s)에 맞는 복구 방법을 안내한다", async protocol => {
    resetWorkbench({ missionProtocol: protocol });
    const missionList = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("CAPABILITY_UNSUPPORTED", "mission orchestration is disabled on this daemon"))
      .mockResolvedValueOnce({ items: [], next_cursor: null });
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const message = ui.container.querySelector(".mission-error-message")?.textContent;
      expect(message).not.toContain(t("missions.error.code.capabilityUnsupported"));
      if (protocol === null) {
        expect(message).toContain("IYAGI_MISSION_PROTOCOL=0");
        expect(message).toContain("설정");
      } else {
        expect(message).toBe(t("missions.newMission.updateApp"));
      }
      act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
      expect(ui.container.querySelector(".mission-error-message")?.textContent).toBe(t("missions.sync.failed"));
      click(ui.container.querySelector('[data-action="retry"]')!);
      await flushAsync();
      expect(ui.container.querySelector(".mission-error-message")).toBeNull();
      expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]")?.disabled).toBe(false);
    } finally { ui.unmount(); }
  });

  it("데몬이 프로토콜을 선언하지 않으면(개발 빌드) 새 AI 작업 버튼은 사유와 함께 비활성", async () => {
    resetWorkbench({ missionProtocol: null });
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]");
    expect(button?.disabled).toBe(true);
    expect(button?.title).toBe(t("missions.list.daemonUnavailable"));
    expect(ui.container.querySelector(".mission-list-empty")?.textContent).toContain(t("missions.list.daemonUnavailable"));
    const description = ui.container.querySelector("[type=search]")?.getAttribute("aria-describedby");
    expect(document.getElementById(description ?? "")?.textContent).toBe(
      `${t("missions.list.empty")} · ${t("missions.list.daemonUnavailable")}`,
    );
    ui.unmount();
  });

  it("보관됨은 고를 때 archived:true로 읽고, 보관 해제는 최신 revision으로 unarchive를 보낸 뒤 다시 읽는다", async () => {
    const archived = fakeMission({ title: "지난 작업", state: "completed", phase: "done", revision: "4", archived_at: "2026-09-13T02:00:00.000Z" });
    const fake = installListClient([], [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    expect(fake.listCalls.map((call) => call.archived)).toEqual([false]);

    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();
    expect(fake.listCalls.map((call) => call.archived)).toEqual([false, true]);
    expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([archived.id]);

    click(ui.container.querySelector("[data-testid=mission-list-unarchive]")!);
    await flushAsync();
    expect(fake.controlCalls).toHaveLength(1);
    expect(fake.controlCalls[0]).toMatchObject({ mission_id: archived.id, expected_revision: "4", action: "unarchive" });
    // 다시 읽은 목록에서 보관됨에는 없고, 전체에는 끝남으로 보인다.
    expect(rows(ui.container)).toHaveLength(0);
    click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
    expect(ui.container.querySelector(`[data-testid=mission-list-group-finished] [data-mission-id="${archived.id}"]`)).not.toBeNull();
    ui.unmount();
  });

  it.each([[3, 1, 2], [3, 2, 1], [1, 0, null]] as const)(
    "보관 해제 포커스는 %i건 중 %i번 행이 사라지면 인접 작업이나 검색창으로 이동한다",
    async (count, index, next) => {
      const archived = Array.from({ length: count }, (_, i) =>
        fakeMission({ id: String(i), archived_at: "2026-09-13T02:00:00Z" }));
      installListClient([], archived);
      const ui = renderUi(<MissionList onClose={() => undefined} />);
      try {
        click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
        await flushAsync();
        const button = rows(ui.container)[index].querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
        button.focus();
        click(button);
        await flushAsync();
        expect(button.isConnected).toBe(false);
        const target = next === null ? ".mission-list-search" : `[data-mission-id="${next}"] .mission-list-open`;
        expect(document.activeElement).toBe(ui.container.querySelector(target));
      } finally { ui.unmount(); }
    },
  );

  it("보관 해제 포커스는 응답 전에 사용자가 선택한 검색창을 벗어나지 않는다", async () => {
    const archived = ["a", "b"].map(id => fakeMission({ id, archived_at: "2026-09-13T02:00:00Z" }));
    installListClient([], archived);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const button = ui.container.querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      button.focus();
      click(button);
      search.focus();
      await flushAsync();
      expect(button.isConnected).toBe(false);
      expect(document.activeElement).toBe(search);
    } finally { ui.unmount(); }
  });

  it("보관 해제 포커스는 실패 후 같은 버튼에 유지된다", async () => {
    const mission = fakeMission({ archived_at: "2026-09-13T02:00:00Z" });
    installListClient([], [mission], { missionControl: async () => { throw new RpcClientError("INTERNAL", "failed"); } });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const button = ui.container.querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
      button.focus();
      click(button);
      await flushAsync();
      expect(ui.container.querySelector("[data-action=retry]")).not.toBeNull();
      expect(button.disabled).toBe(false);
      expect(document.activeElement).toBe(button);
    } finally { ui.unmount(); }
  });

  it("보관 해제 실패 후 다른 화면에서 복구되면 전체 목록에 이전 오류와 재시도를 남기지 않는다", async () => {
    const archived = fakeMission({ state: "completed", phase: "done", revision: "4", archived_at: "2026-09-13T02:00:00Z" });
    const control = vi.fn().mockRejectedValue(new RpcClientError("INTERNAL", "unarchive failed"));
    installListClient([], [archived], { missionControl: control });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const button = ui.container.querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
      click(button);
      await flushAsync();
      expect(button.disabled).toBe(false);
      expect(rows(ui.container)[0].querySelector('[role="alert"]')?.textContent).toBeTruthy();
      expect(rows(ui.container)[0].querySelector("[data-action=retry]")).not.toBeNull();

      act(() => upsertMissionSummaries([{ ...archived, archived_at: null, revision: "5" }]));
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      const [restored] = rows(ui.container);
      expect(restored.dataset.missionId).toBe(archived.id);
      expect(restored.querySelector('[role="alert"]')).toBeNull();
      expect(restored.querySelector("[data-action=retry]")).toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("보관 해제 후 전체 목록을 다시 읽는 동안 기존 행을 유지하고 갱신 중임을 알린다", async () => {
    const active = fakeMission({ id: "active", title: "배포 검토" });
    const archived = fakeMission({ id: "archived", archived_at: "2026-09-13T02:00:00Z" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockResolvedValueOnce({ items: [active], next_cursor: null })
      .mockResolvedValueOnce({ items: [archived], next_cursor: null })
      .mockImplementationOnce(async () => {
        await pending;
        return { items: [active, { ...archived, archived_at: null, revision: "10" }], next_cursor: null };
      })
      .mockResolvedValueOnce({ items: [], next_cursor: null });
    installListClient([active], [archived], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const region = ui.container.querySelector('#mission-list-status[role="status"]');
    try {
      expect(region?.textContent).toBe(t("missions.list.loading"));
      await flushAsync();
      expect(region?.textContent).not.toContain(t("missions.list.loading"));
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-unarchive]"));
      await flushAsync();
      expect(region?.textContent).not.toContain(t("missions.list.loading"));
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([active.id]);
      expect(region?.textContent).toBe(`${t("missions.list.loading")} · 전체 · 검색 결과 1개`);
      const activeList = () => ui.container.querySelector('[data-testid=mission-list-group-active] [role="list"]');
      expect(activeList()?.getAttribute("aria-busy")).toBe("true");
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "배포");
      expect(region?.textContent).toContain(t("missions.list.loading"));
      expect(region?.textContent).toContain("배포 · 검색 결과 1개");
      click(ui.container.querySelector("[data-testid=mission-list-filter-active]"));
      expect(region?.textContent).toContain("진행 중 · 배포 · 검색 결과 1개");
      setValue(search, "검토");
      expect(region?.textContent).toContain("진행 중 · 검토 · 검색 결과 1개");
      setValue(search, "");
      expect(region?.textContent).toBe(`${t("missions.list.loading")} · 진행 중 · 검색 결과 1개`);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      expect(region?.textContent).toBe(`${t("missions.list.loading")} · 전체 · 검색 결과 1개`);
      click(ui.container.querySelector("[data-testid=mission-list-filter-active]"));
      expect(region?.textContent).toBe(`${t("missions.list.loading")} · 진행 중 · 검색 결과 1개`);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      await act(async () => { finish(); });
      expect(region?.textContent).not.toContain(t("missions.list.loading"));
      expect(activeList()?.getAttribute("aria-busy")).toBe("false");
      expect(region?.textContent).toBe("검색 결과 2개");
      expect(rows(ui.container).map(row => row.dataset.missionId).sort()).toEqual([active.id, archived.id]);
    } finally {
      finish();
      ui.unmount();
    }
  });

  it("보관 해제 후 전체 목록 갱신 중이거나 실패하면 이전 빈 결과를 확정해 표시하지 않는다", async () => {
    const archived = fakeMission({ state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z" });
    let fail!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => { fail = reject; });
    const empty = { items: [], next_cursor: null };
    const missionList = vi.fn()
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ items: [archived], next_cursor: null })
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ items: [{ ...archived, archived_at: null, revision: "10" }], next_cursor: null });
    installListClient([], [archived], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const all = ui.container.querySelector("[data-testid=mission-list-filter-all]")!;
    const expectNoEmptyResult = () => {
      expect(ui.container.querySelector("[data-testid=mission-list-empty]")).toBeNull();
      expect(ui.container.textContent).not.toContain(t("missions.list.noMatch"));
      expect(all.querySelector(".mission-list-count")).toBeNull();
    };
    try {
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=mission-list-empty]")).not.toBeNull();
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-unarchive]")!);
      await flushAsync();
      click(all);
      expect(ui.container.textContent).toContain(t("missions.list.loading"));
      expectNoEmptyResult();
      fail(new RpcClientError("STORAGE_UNAVAILABLE", "list failed"));
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.error.code.storageUnavailable"));
      expectNoEmptyResult();
      click(ui.container.querySelector("[data-testid=mission-error-action]")!);
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      expect(all.querySelector(".mission-list-count")?.textContent).toBe("1");
    } finally { ui.unmount(); }
  });

  it("두 작업을 함께 보관 해제할 때 진행 상태와 실패 후 재시도를 행별로 유지한다", async () => {
    const archived = () => fakeMission({ state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const first = archived();
    const second = archived();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const control = vi.fn(async (params: MissionControlParams): Promise<MutationResult> => {
      if (params.mission_id === first.id) await pending;
      throw new RpcClientError("INTERNAL", "unarchive failed");
    });
    const fake = installListClient([], [first, second], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const row = (id: string) => rows(ui.container).find(item => item.dataset.missionId === id)!;
    const button = (id: string) => row(id).querySelector<HTMLButtonElement>("[data-testid=mission-list-unarchive]")!;
    const retry = (id: string) => row(id).querySelector("[data-action=retry]");
    try {
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      click(button(first.id));
      click(button(second.id));
      await flushAsync();
      expect(button(first.id).disabled).toBe(true);
      expect(retry(second.id)).not.toBeNull();
      release();
      await flushAsync();
      expect(retry(first.id)).not.toBeNull();
      expect(retry(second.id)).not.toBeNull();
      control.mockImplementationOnce(async () => {
        fake.lists.archived = [second];
        fake.lists.active = [{ ...first, archived_at: null, revision: "6" }];
        return { mission_id: first.id, revision: "6", event_seq: "6", entity_ids: [first.id] };
      });
      click(retry(first.id));
      await flushAsync();
      expect(control.mock.calls.map(([params]) => params.mission_id)).toEqual([first.id, second.id, first.id]);
      expect(rows(ui.container).map(item => item.dataset.missionId)).toEqual([second.id]);
      expect(retry(second.id)).not.toBeNull();
    } finally {
      release();
      ui.unmount();
    }
  });

  it("보관 해제 후 첫 조회가 늦게 끝나도 최신 목록을 덮지 않는다", async () => {
    const archived = fakeMission({ title: "지난 작업", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const unarchived = { ...archived, archived_at: null, revision: "5" };
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((accept) => { resolve = accept; });
      return { promise, resolve };
    };
    const initial = deferred<Mission[]>();
    const refreshed = deferred<Mission[]>();
    let activeCalls = 0;
    let archivedCalls = 0;
    setMissionClient({
      missionList: (params: MissionListParams) => {
        if (!params.archived) {
          activeCalls += 1;
          const request = activeCalls === 1 ? initial.promise : refreshed.promise;
          return request.then(items => ({ items, next_cursor: null }));
        }
        archivedCalls += 1;
        return Promise.resolve({ items: archivedCalls === 1 ? [archived] : [], next_cursor: null });
      },
      missionControl: async (params: MissionControlParams): Promise<MutationResult> => ({
        mission_id: params.mission_id, revision: "5", event_seq: "9", entity_ids: [params.mission_id],
      }),
    } as unknown as DaemonClient);

    const ui = renderUi(<MissionList onClose={() => undefined} />);
    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();
    click(ui.container.querySelector("[data-testid=mission-list-unarchive]")!);
    await flushAsync();
    expect(activeCalls).toBe(2);

    await act(async () => { refreshed.resolve([unarchived]); await refreshed.promise; });
    await flushAsync();
    click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
    expect(ui.container.querySelector(`[data-mission-id="${archived.id}"]`)).not.toBeNull();

    await act(async () => { initial.resolve([]); await initial.promise; });
    await flushAsync();
    expect(ui.container.querySelector(`[data-mission-id="${archived.id}"]`)).not.toBeNull();
    ui.unmount();
  });
});

describe("MissionList 다시 그리기", () => {
  it("3,000건 제목순 목록에서 목록 밖 요약은 재정렬하지 않고 목록 안 제목 변경은 반영한다", async () => {
    let reads = 0;
    const missions = Array.from({ length: 3000 }, (_, i) => ({
      ...fakeMission({ id: `m-${i}` }),
      get title() {
        reads++;
        return `작업 ${i * 719 % 3000}`;
      },
    }));
    installListClient(missions);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!, "title");
      expect(rows(ui.container)[0].dataset.missionId).toBe("m-0");
      const outside = fakeMission({ id: "outside" });
      reads = 0;
      for (const revision of ["10", "11", "12"]) {
        act(() => upsertMissionSummaries([{ ...outside, revision }]));
      }
      expect(reads).toBe(0);
      act(() => upsertMissionSummaries([{ ...missions[1], title: "작업 0", revision: "99" }]));
      expect(rows(ui.container)[1].dataset.missionId).toBe("m-1");
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("500건을 새 객체로 다시 받으면 실제로 달라진 요약만 다시 그린다", async () => {
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: String(i), title: `배포 ${i}` }));
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const rendered = vi.spyOn(missionStatus, "isFinishedMissionState");
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(500);
      rendered.mockClear();
      const response = JSON.stringify(missions);
      // IPC 응답의 필드 순서만 달라져도 같은 요약은 기존 행을 재사용한다.
      const reordered = JSON.stringify(missions.map(({ title, ...rest }) => ({ ...rest, title })));
      for (let i = 0; i < 5; i++) {
        const incoming = JSON.parse(i % 2 ? response : reordered) as Mission[];
        incoming[0].revision = String(10 + i);
        incoming[0].state = i % 2 ? "running" : "paused";
        act(() => upsertMissionSummaries(incoming));
        expect(rendered).toHaveBeenCalledTimes(i + 1);
      }
      expect(ui.container.querySelector('[data-mission-id="0"] .mission-list-toggle')?.textContent)
        .toBe(t("missions.control.resume"));
      act(() => upsertMissionSummaries([{ ...missions[1], title: "같은 버전의 새 제목" }]));
      expect(ui.container.querySelector('[data-mission-id="1"] .mission-list-title')?.textContent)
        .toBe("같은 버전의 새 제목");
    } finally {
      rendered.mockRestore();
      ui.unmount();
    }
  });

  it("500건에서 탭 하나를 열고 닫을 때 열린 탭 표시가 바뀐 행만 다시 만든다", async () => {
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: String(i) }));
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(500);
      const tab: TabState = { kind: "mission", id: "tab-42", missionId: "42", title: "" };
      for (const open of [true, false]) {
        jsx.mockClear();
        act(() => useWorkbenchStore.setState({ tabs: open ? [tab] : [] }));
        const badge = ui.container.querySelector('[data-mission-id="42"] .mission-list-tab-open');
        expect(!!badge).toBe(open);
        expect(jsx.mock.calls.filter(([type]) => type === "li").length).toBe(1);
      }
    } finally {
      jsx.mockRestore();
      ui.unmount();
    }
  });

  it("500건에서 상태 한 건을 변경하면 해당 목록 행 요소만 다시 만든다", async () => {
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: String(i), state: "running" }));
    installListClient(missions);
    const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(500);
      jsx.mockClear();
      act(() => upsertMissionSummaries([{ ...missions[0], state: "paused", revision: "99" }]));
      expect(ui.container.querySelector('[data-mission-id="0"] .mission-list-toggle')?.textContent)
        .toBe(t("missions.control.resume"));
      expect(jsx.mock.calls.filter(([type]) => type === "li")).toHaveLength(1);
    } finally {
      jsx.mockRestore();
      ui.unmount();
    }
  });

  it.each([[900, 4], [1800, 15]])("높이 %ipx의 첫 묶음은 그룹 순서와 그룹별 전체 건수를 유지한다", async (height, activeCount) => {
    const viewport = vi.spyOn(window, "innerHeight", "get").mockReturnValue(height);
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"),
      open_decision_count: i >= 490 ? 1 : 0,
    }));
    installListClient(missions);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const expected = [...missions.slice(490), ...missions.slice(0, activeCount)];
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(expected.map(item => item.id));
      expect(ui.container.querySelector(".group-active h3 .mission-list-count")?.textContent).toBe("490");
      setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "로그인");
      expect(rows(ui.container)).toHaveLength(500);
    } finally {
      ui.unmount();
      frame.mockRestore();
      viewport.mockRestore();
    }
  });

  it("목록이 오기 전 요약 갱신은 로딩 화면을 다시 그리지 않고 첫 행에 반영한다", async () => {
    const mission = fakeMission();
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    installListClient([], [], { missionList: async () => {
      await pending;
      return { items: [mission], next_cursor: null };
    } });
    const commit = vi.fn();
    const ui = renderUi(<Profiler id="list" onRender={commit}><MissionList onClose={() => undefined} /></Profiler>);
    try {
      await flushAsync();
      commit.mockClear();
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", title: "최신 제목" }]));
      expect(commit).not.toHaveBeenCalled();
      resolve();
      await flushAsync();
      expect(ui.container.querySelector(".mission-list-title")?.textContent).toBe("최신 제목");
      act(() => upsertMissionSummaries([{ ...mission, revision: "7", title: "후속 갱신" }]));
      expect(ui.container.querySelector(".mission-list-title")?.textContent).toBe("후속 갱신");
    } finally { ui.unmount(); }
  });

  it.each([
    ["다음 프레임", 900, 14], ["즉시 End 키", 900, 14],
    ["다음 프레임", 1800, 25], ["즉시 End 키", 1800, 25],
  ] as const)("500건의 첫 화면 이후 %s에서 전체 목록을 순서대로 표시한다 (%ipx)", async (trigger, height, count) => {
    const viewport = vi.spyOn(window, "innerHeight", "get").mockReturnValue(height);
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: String(i).padStart(3, "0") }));
    const lastPath = vi.fn(() => "/work/last");
    missions[499] = { ...missions[499], get repository_path() { return lastPath(); } };
    installListClient(missions);
    const frames: FrameRequestCallback[] = [];
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => frames.push(callback));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(count);
      // 검색어가 없으면 첫 화면 밖의 작업은 검색용 경로도 읽지 않는다.
      expect(lastPath).not.toHaveBeenCalled();
      expect(ui.container.querySelector("[data-testid=mission-list-filter-all] .mission-list-count")?.textContent).toBe("500");
      const first = ui.container.querySelector<HTMLButtonElement>(".mission-list-open")!;
      first.focus();
      if (trigger === "다음 프레임") {
        await act(async () => { frames.splice(0).forEach(callback => callback(16)); });
        expect(rows(ui.container)).toHaveLength(500);
        expect(document.activeElement).toBe(first);
      }
      pressKey(first, "End");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(missions.map(item => item.id));
      expect(document.activeElement?.closest("li")?.dataset.missionId).toBe("499");
    } finally {
      ui.unmount();
      frame.mockRestore();
      viewport.mockRestore();
    }
  });

  it("3,000건 첫 묶음 끝에서 아래 방향키는 다음 묶음만 붙이고 다음 행에 초점을 둔다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({ id: String(i).padStart(4, "0") })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const first = rows(ui.container);
      const last = first[first.length - 1].querySelector<HTMLButtonElement>(".mission-list-open")!;
      last.focus();
      pressKey(last, "ArrowDown");
      const expanded = rows(ui.container);
      expect(expanded).toHaveLength(250);
      expect(document.activeElement).toBe(expanded[first.length].querySelector(".mission-list-open"));
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("500건의 첫 화면에서 한 건을 검색하면 나머지 행을 숨기기 위해 DOM에 붙이지 않는다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i), title: i === 499 ? "결제 확인" : "배송 확인",
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const initial = rows(ui.container).length;
      expect(initial).toBeLessThanOrEqual(25);
      setValue(search, "결제");
      expect(rows(ui.container)).toHaveLength(1);
      expect(rows(ui.container)[0].dataset.missionId).toBe("499");
      setValue(search, "일치하지 않음");
      expect(rows(ui.container)).toHaveLength(0);
      setValue(search, "");
      expect(rows(ui.container)).toHaveLength(initial);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건 검색 중 한 건의 경로가 바뀌면 그 행만 다시 검사한다", async () => {
    const missions = Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `배포 검토 ${i}`, repository_path: `/work/services/project-${i}`,
    }));
    installListClient(missions);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLInputElement>("[type=search]")!, "project-2999");
      const ids = () => rows(ui.container).map(row => row.dataset.missionId);
      expect(ids()).toEqual(["2999"]);
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        act(() => upsertMissionSummaries([{ ...missions[0], revision: "200", repository_path: "/work/project-2999" }]));
        expect(includes.mock.calls.filter(([text]) => text === "project-2999")).toHaveLength(2);
      } finally {
        includes.mockRestore();
      }
      expect(ids().sort()).toEqual(["0", "2999"]);
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "201" }]));
      expect(ids()).toEqual(["2999"]);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건에서 일치하는 결과가 없으면 제목과 전체 경로만 한 번씩 검사한다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `배포 검토 ${i}`, repository_path: `/work/services/project-${i}`,
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "project-missing");
        expect(includes.mock.calls.filter(([text]) => text === "project-missing")).toHaveLength(6000);
      } finally {
        includes.mockRestore();
      }
      expect(rows(ui.container)).toHaveLength(0);
      setValue(search, "PROJECT-2999");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(["2999"]);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건 경로 검색에서 오타를 지우고 직전 검색어로 돌아가면 전체 목록을 다시 검사하지 않는다", async () => {
    const items = Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `작업 ${i}`, repository_path: `/work/services/project-${i}`, revision: "1",
    }));
    installListClient(items);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const count = () => ui.container.querySelector("[data-testid=mission-list-filter-all] .mission-list-count")?.textContent;
      setValue(search, "/work/services");
      expect(count()).toBe("3000");
      setValue(search, "/work/servicesx");
      expect(count()).toBe("0");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "/work/services");
        expect(includes.mock.calls.filter(([text]) => text === "/work/services").length).toBeLessThanOrEqual(1);
      } finally {
        includes.mockRestore();
      }
      expect(count()).toBe("3000");
      setValue(search, "/work/servicesx");
      act(() => upsertMissionSummaries([{ ...items[0], repository_path: "/other", revision: "2" }]));
      setValue(search, "/work/services");
      expect(count()).toBe("2999");
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건 모두에 일치한 경로 검색어를 줄이면 제목과 경로를 다시 검사하지 않는다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `배포 검토 ${i}`, repository_path: `/work/services/project-${i}`,
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "/work/services");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "/work/service");
        expect(includes.mock.calls.filter(([text]) => text === "/work/service").length).toBeLessThanOrEqual(1);
      } finally {
        includes.mockRestore();
      }
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain("/work/service · ");
      expect(ui.container.querySelector("[data-testid=mission-list-filter-all] .mission-list-count")?.textContent).toBe("3000");
      setValue(search, "project-2999");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(["2999"]);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건 중 2,990건에 일치한 경로 검색어를 줄이면 이전에 제외된 10건만 검사한다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `작업 ${i}`,
      repository_path: i % 300 ? "/work/services" : i % 600 ? "/work/service" : "/other",
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const count = () => ui.container.querySelector("[data-testid=mission-list-filter-all] .mission-list-count")?.textContent;
      setValue(search, "/work/services");
      expect(count()).toBe("2990");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "/work/service");
        expect(includes.mock.calls.filter(([text]) => text === "/work/service").length).toBeLessThanOrEqual(21);
      } finally {
        includes.mockRestore();
      }
      expect(count()).toBe("2995");
      setValue(search, "/work/services");
      expect(count()).toBe("2990");
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건에서 검색어 앞에 문구를 추가하면 직전 결과 10건만 검사한다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: i < 5 ? "배포 검토" : i < 10 ? "설계 검토" : "구현",
      repository_path: `/work/project-${i}`,
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "검토");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "배포 검토");
        expect(includes.mock.calls.filter(([text]) => text === "배포 검토").length).toBeLessThanOrEqual(20);
      } finally {
        includes.mockRestore();
      }
      expect(rows(ui.container).map(row => row.dataset.missionId).sort()).toEqual(["0", "1", "2", "3", "4"]);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건에서 검색 결과를 10건에서 1건으로 좁힐 때 숨긴 행을 다시 순회하지 않는다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: (i < 10 ? "결제" : "배송") + i,
    })));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      for (let i = 0; i < 3; i++) await act(async () => { vi.advanceTimersByTime(16); });
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const block = ui.container.querySelector<HTMLElement>(".mission-list-rows")!;
      expect(block.children.length).toBe(3000);
      setValue(search, "결제");
      const visible = () => block.querySelectorAll<HTMLElement>(".mission-list-row:not([hidden])");
      expect(visible()).toHaveLength(10);
      const reads = vi.spyOn(Element.prototype, "children", "get");
      try {
        setValue(search, "결제1");
        expect(reads.mock.contexts.filter(element => element === block)).toHaveLength(0);
      } finally { reads.mockRestore(); }
      expect([...visible()].map(row => row.dataset.missionId)).toEqual(["1"]);
      // 처음 찾은 10건 안에서 대상을 바꾸거나 검색어를 줄여도 전체 DOM을 읽지 않는다.
      const revisit = vi.spyOn(Element.prototype, "children", "get");
      try {
        const includes = vi.spyOn(String.prototype, "includes");
        try {
          setValue(search, "결제2");
          const comparisons = includes.mock.calls.filter(([text]) => text === "결제2").length;
          // 기존 10건의 제목과 저장소 경로만 비교한다.
          expect(comparisons).toBeLessThanOrEqual(20);
        } finally { includes.mockRestore(); }
        expect([...visible()].map(row => row.dataset.missionId)).toEqual(["2"]);
        setValue(search, "결제");
        expect(revisit.mock.contexts.filter(element => element === block).length).toBe(0);
      } finally { revisit.mockRestore(); }
      expect(visible()).toHaveLength(10);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("3,000건을 표시한 뒤 검색한 10건을 정렬할 때 숨긴 행을 다시 만들지 않는다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i).padStart(4, "0"), title: `${i % 300 ? "배송" : "결제"} 작업 ${i * 719 % 3000}`,
      updated_at: new Date(1700000000000 + i * 1000).toISOString(),
    })));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const frame = () => act(async () => { vi.advanceTimersByTime(16); });
    try {
      await flushAsync();
      await frame();
      expect(rows(ui.container)).toHaveLength(250);
      await frame();
      // 나머지 2,750행을 한 번에 DOM에 붙이지 않는다.
      expect(rows(ui.container).length).toBeGreaterThan(250);
      expect(rows(ui.container).length).toBeLessThan(3000);
      await frame();
      expect(rows(ui.container).length).toBe(3000);
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      // 한 묶음의 부분 검색은 표시 여부를 정할 때 각 미션을 한 번만 검사한다.
      const originalHas = Set.prototype.has;
      let checks = 0;
      Set.prototype.has = function (value) {
        if (this.size === 10 && typeof value?.title === "string") checks++;
        return originalHas.call(this, value);
      };
      try {
        setValue(search, "결제");
      } finally {
        Set.prototype.has = originalHas;
      }
      expect(checks).toBeLessThanOrEqual(3000);
      const original = new Set(rows(ui.container));
      expect([...original].filter(row => !row.closest("[hidden]"))).toHaveLength(10);
      const hiddenReads = vi.spyOn(HTMLElement.prototype, "hidden", "get");
      const rendered = vi.spyOn(missionStatus, "isFinishedMissionState");
      try {
        setValue(sort, "title");
        await frame();
        expect(rendered.mock.calls.length).toBe(0);
        expect(rows(ui.container).filter(row => !original.has(row)).length).toBeLessThanOrEqual(10);
        expect(hiddenReads.mock.contexts.filter(el => original.has(el as HTMLElement)).length).toBe(0);
      } finally {
        rendered.mockRestore();
        hiddenReads.mockRestore();
      }
      const titles = rows(ui.container).filter(row => !row.closest("[hidden]"))
        .map(row => row.querySelector(".mission-list-title")?.textContent);
      expect(titles).toEqual(Array.from({ length: 10 }, (_, i) => `결제 작업 ${i * 300}`));
      const sorted = rows(ui.container);
      setValue(search, "");
      await frame();
      await frame();
      expect(rows(ui.container).every((row, index) => row === sorted[index])).toBe(true);
      expect(rows(ui.container).length).toBe(3000);
      expect(rows(ui.container).every(row => !row.closest("[hidden]"))).toBe(true);
      const ordered = rows(ui.container).map(row => row.querySelector(".mission-list-title")!.textContent);
      expect(ordered).toEqual([...ordered].sort(new Intl.Collator("ko", { numeric: true }).compare));
      // 정렬 후에도 같은 행에 실시간 변경이 반영되고 다시 정렬하면 초점이 그 행을 따라간다.
      const first = sorted[0];
      const open = first.querySelector<HTMLButtonElement>(".mission-list-open")!;
      open.focus();
      const id = first.dataset.missionId!;
      act(() => upsertMissionSummaries([fakeMission({
        id, revision: "99", title: "첫 작업", updated_at: new Date(1700000000000).toISOString(),
      })]));
      expect(first.querySelector(".mission-list-title")?.textContent).toBe("첫 작업");
      setValue(sort, "updated");
      expect(rows(ui.container).at(-1)).toBe(first);
      expect(document.activeElement).toBe(open);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("3,000건을 준비하는 동안 검색과 필터 변경은 최신 결과의 첫 묶음만 만든다", async () => {
    const missions = Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i).padStart(4, "0"), title: (i % 2 ? "검토 " : "배포 ") + i, open_decision_count: i % 4 === 3 ? 1 : 0,
    }));
    installListClient(missions);
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      const status = ui.container.querySelector("#mission-list-status")!;
      setValue(search, "배포");
      expect(rows(ui.container).length).toBeLessThanOrEqual(25);
      expect(status.textContent).toContain("1500개 중");
      setValue(search, "검토");
      click(ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!);
      const shown = rows(ui.container);
      expect(shown.length).toBeLessThanOrEqual(25);
      expect(shown.map(row => row.dataset.missionId)).toEqual(missions.filter((_, i) => i % 4 === 1).slice(0, shown.length).map(m => m.id));
      expect(status.textContent).toContain("750개 중");
      setValue(search, "없는 작업");
      expect(rows(ui.container)).toHaveLength(0);
      expect(status.textContent).toContain(t("missions.list.noMatch"));
      setValue(search, "검토 2997");
      pressKey(search, "ArrowDown");
      const first = ui.container.querySelector<HTMLButtonElement>(".mission-list-open")!;
      expect(document.activeElement).toBe(first);
      await act(async () => { vi.advanceTimersByTime(32); });
      expect(status.textContent).toContain("검색 결과 1개");
      expect(document.activeElement).toBe(first);
      expect(rows(ui.container).length).toBe(1);
      setValue(search, "");
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(rows(ui.container)).toHaveLength(250);
      expect(status.textContent).toContain("2250개 중");
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(rows(ui.container)).toHaveLength(1500);
      setValue(search, "검토 2997");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(["2997"]);
      pressKey(search, "Escape");
      // 중간 묶음을 이미 지웠다면 검색 초기화 한 번에 1,500행을 다시 붙이지 않는다.
      expect(rows(ui.container).length).toBeLessThanOrEqual(250);
      expect(status.textContent).toContain("2250개 중");
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(rows(ui.container)).toHaveLength(1500);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("500건 검색 중에는 상태를 재분류하지 않고 갱신된 작업만 다시 분류한다", async () => {
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: `m-${i}`, title: `deploy ${i}` }));
    installListClient(missions);
    const classify = vi.spyOn(missionStatus, "missionListGroup");
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(500);
      expect(classify).toHaveBeenCalled();
      classify.mockClear();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      for (const query of ["d", "de", "dep", "depl", "deplo", "deploy"]) setValue(search, query);
      expect(classify).toHaveBeenCalledTimes(0);
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "99", open_decision_count: 1 }]));
      expect(classify).toHaveBeenCalledTimes(1);
      const decision = ui.container.querySelector<HTMLElement>(".group-decision")!;
      expect(rows(decision).map(row => row.dataset.missionId)).toEqual(["m-0"]);
      expect(rows(ui.container.querySelector<HTMLElement>(".group-active")!)).toHaveLength(499);
    } finally {
      classify.mockRestore();
      ui.unmount();
    }
  });

  it("작업 한 건이 갱신돼도 나머지 299건의 저장소 경로를 다시 정규화하지 않는다", async () => {
    let reads = 0;
    const missions = Array.from({ length: 300 }, (_, i) => ({
      ...fakeMission({ id: `m-${i}` }),
      get repository_path() {
        if (i !== 0) reads++;
        return `/work/배포-${i}`;
      },
    }));
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(300);
      expect(reads).toBeGreaterThan(0);
      reads = 0;
      for (let i = 0; i < 10; i++) {
        act(() => upsertMissionSummaries([{ ...missions[0], revision: String(i + 10), repository_path: `/new/${i}` }]));
      }
      expect(reads).toBe(0);
      setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "/new/9");
      expect(rows(ui.container).filter(row => !row.closest("[hidden]")).map(row => row.dataset.missionId)).toEqual(["m-0"]);
    } finally {
      ui.unmount();
    }
  });

  it("500건을 필터로 숨기면 키보드 탐색에서 제외하고 전체로 돌아오면 기존 행을 재사용한다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({ title: `작업 ${i}` })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const before = rows(ui.container);
      expect(before).toHaveLength(500);
      click(ui.container.querySelector("[data-testid=mission-list-filter-finished]")!);
      expect(rows(ui.container).filter(row => !row.closest("[hidden]"))).toHaveLength(0);
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(search);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
      expect(before.every(row => row.isConnected && !row.closest("[hidden]"))).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it("보관함을 처음 열고 전체로 돌아와도 500개 행을 다시 만들지 않는다", async () => {
    const archived = fakeMission({ archived_at: "2026-09-13T02:00:00Z" });
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({ title: `작업 ${i}` })), [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const before = rows(ui.container);
      expect(before).toHaveLength(500);
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const visible = rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(visible.map(row => row.dataset.missionId)).toEqual([archived.id]);
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(visible[0].querySelector(".mission-list-open"));
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      expect(before.every(row => row.isConnected && !row.closest("[hidden]"))).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it("전체에서는 보관된 작업을 탐색하지 않고 보관함 재진입 시 800개 행을 재사용한다", async () => {
    const active = Array.from({ length: 200 }, () => fakeMission());
    const archived = Array.from({ length: 800 }, () => fakeMission({
      state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z",
    }));
    const client = installListClient(active, archived);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector("[data-testid=mission-list-filter-archived]");
      click(filter);
      await flushAsync();
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      const before = visible();
      expect(before).toHaveLength(800);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      const current = visible();
      expect(current).toHaveLength(200);
      const first = current[0].querySelector<HTMLButtonElement>(".mission-list-open")!;
      first.focus();
      pressKey(first, "End");
      expect(document.activeElement).toBe(current[199].querySelector(".mission-list-open"));
      click(filter);
      expect(before.every(row => row.isConnected && !row.closest("[hidden]"))).toBe(true);
      expect(client.listCalls.map(call => call.archived)).toEqual([false, true]);
    } finally {
      ui.unmount();
    }
  });

  it("검색을 좁힐 때 이전 일치 행만 검사하고 보관함 개수와 갱신된 작업을 반영한다", async () => {
    const missions = Array.from({ length: 1000 }, (_, i) => fakeMission({
      title: i % 10 ? "배포" : i % 20 ? "검토-기타" : "검토-대상",
      archived_at: i < 200 ? null : "2026-09-13T02:00:00Z",
    }));
    installListClient(missions.slice(0, 200), missions.slice(200));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const archive = ui.container.querySelector("[data-testid=mission-list-filter-archived]")!;
      click(archive);
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const count = () => archive.querySelector(".mission-list-count")!.textContent;
      setValue(search, "검토");
      expect(count()).toBe("80");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "검토-대상");
        // 직전 결과 100개에 대해 제목과 경로만 확인한다.
        expect(includes.mock.calls.filter(([text]) => text === "검토-대상").length).toBeLessThanOrEqual(200);
      } finally {
        includes.mockRestore();
      }
      expect(count()).toBe("40");
      act(() => upsertMissionSummaries([{ ...missions[201], revision: "99", title: "검토-대상" }]));
      expect(count()).toBe("41");
      setValue(search, "검토");
      expect(count()).toBe("81");
      click(archive);
      const results = rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(results).toHaveLength(81);
      search.focus();
      pressKey(search, "ArrowDown");
      const first = results[0].querySelector<HTMLButtonElement>(".mission-list-open")!;
      expect(document.activeElement).toBe(first);
      pressKey(first, "End");
      expect(document.activeElement).toBe(results[80].querySelector(".mission-list-open"));
      setValue(search, "");
      expect(count()).toBe("800");
      expect(rows(ui.container).filter(row => !row.closest("[hidden]"))).toHaveLength(800);
    } finally {
      ui.unmount();
    }
  });

  it("전체와 진행 중 필터를 오갈 때 계속 표시되는 작업 행을 재사용한다", async () => {
    installListClient([
      fakeMission({ title: "결정 대기", open_decision_count: 1 }),
      ...Array.from({ length: 150 }, (_, i) => fakeMission({ title: `작업 ${i}` })),
    ]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const active = rows(ui.container.querySelector<HTMLElement>(".group-active")!);
      expect(active).toHaveLength(150);
      click(ui.container.querySelector("[data-testid=mission-list-filter-active]")!);
      expect(rows(ui.container)).toHaveLength(150);
      expect(ui.container.querySelector(".group-active h3.mission-list-result-count")).not.toBeNull();
      expect(active.every(row => row.isConnected)).toBe(true);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
      expect(rows(ui.container)).toHaveLength(151);
      expect(ui.container.querySelector(".group-active h3:not(.mission-list-result-count)")).not.toBeNull();
      expect(active.every(row => row.isConnected)).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it("검색 중 상태 필터만 바꾸면 행별 숨김을 유지하고 다시 표시할 때 최신 검색어를 반영한다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"), title: i % 5 ? "인증" : "배포",
      state: i % 2 ? "completed" : "running",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const observer = new MutationObserver(() => {});
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      const filter = (name: string) => click(ui.container.querySelector(`[data-testid=mission-list-filter-${name}]`)!);
      setValue(search, "배포");
      expect(visible()).toHaveLength(100);
      observer.observe(ui.container, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
      filter("finished");
      expect(visible()).toHaveLength(50);
      filter("active");
      expect(visible()).toHaveLength(50);
      const writes = observer.takeRecords().filter(record => record.target instanceof HTMLLIElement);
      expect(writes.length).toBe(0);
      setValue(search, "인증");
      filter("all");
      expect(visible()).toHaveLength(400);
      expect(visible().every(row => row.querySelector(".mission-list-title")?.textContent === "인증")).toBe(true);
    } finally {
      observer.disconnect();
      ui.unmount();
    }
  });

  it("2,000건 중 완료 그룹만 검색 결과가 달라지면 진행 중인 행을 다시 순회하지 않는다", async () => {
    installListClient(Array.from({ length: 2000 }, (_, i) => fakeMission({
      id: String(i), state: i < 1600 ? "running" : "completed",
      title: (i % 2 ? "인증" : i >= 1600 && i % 4 ? "배포 문서" : "배포 검토") + " " + i,
      repository_path: "/work/services/project-" + i,
    })));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      for (let i = 0; i < 2; i++) await act(async () => { vi.advanceTimersByTime(16); });
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const visible = (group: string) => ui.container.querySelectorAll(
        `.mission-list-section.group-${group} .mission-list-row:not([hidden])`,
      ).length;
      setValue(search, "배포");
      expect(visible("active")).toBe(800);
      expect(visible("finished")).toBe(200);
      const active = ui.container.querySelector<HTMLElement>(".group-active .mission-list-rows")!;
      const reads = vi.spyOn(Element.prototype, "children", "get");
      try {
        setValue(search, "배포 검");
        expect(reads.mock.contexts.filter(element => element === active).length).toBe(0);
      } finally { reads.mockRestore(); }
      expect(visible("active")).toBe(800);
      expect(visible("finished")).toBe(100);
      setValue(search, "인증");
      expect(active.querySelector(".mission-list-row:not([hidden])")?.textContent).toContain("인증");
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("검색어를 줄여도 일치 항목이 같으면 500개 행의 숨김 상태를 다시 읽지 않는다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"), title: i % 5 ? "인증 개선" : "배포 검토",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "배포 검토");
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(visible()).toHaveLength(100);
      const reads = vi.spyOn(HTMLElement.prototype, "hidden", "get");
      try {
        setValue(search, "배포 검");
        expect(reads.mock.contexts.filter(el => el instanceof HTMLLIElement)).toHaveLength(0);
      } finally {
        reads.mockRestore();
      }
      expect(visible()).toHaveLength(100);
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain("배포 검 · 검색 결과 100개");
      setValue(search, "인증");
      expect(visible()).toHaveLength(400);
    } finally { ui.unmount(); }
  });

  it("500건 검색을 좁힐 때 새로 제외된 25개 행만 숨긴다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"), title: i % 10 ? "배포" : i % 20 ? "검토 보류" : "검토 완료",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const observer = new MutationObserver(() => {});
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      setValue(search, "검토");
      expect(visible()).toHaveLength(50);
      observer.observe(ui.container, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
      const reads = vi.spyOn(HTMLElement.prototype, "hidden", "get");
      try {
        setValue(search, "검토 완료");
        expect(reads.mock.contexts.filter(el => el instanceof HTMLLIElement).length).toBeLessThanOrEqual(25);
      } finally {
        reads.mockRestore();
      }
      expect(visible()).toHaveLength(25);
      const writes = observer.takeRecords().filter(record => (record.target as Element).matches(".mission-list-row"));
      expect(writes.length).toBe(25);
      setValue(search, "검토");
      expect(visible()).toHaveLength(50);
      setValue(search, "");
      expect(visible()).toHaveLength(500);
    } finally {
      observer.disconnect();
      ui.unmount();
    }
  });

  it("500건 중 여러 묶음에 흩어진 검색 결과만 탐색하고 초기화할 때 모든 행을 재사용한다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"), title: i % 10 === 5 ? "검토" : "배포",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const before = rows(ui.container);
      expect(before).toHaveLength(500);
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "검토");
      const visible = rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(visible).toHaveLength(50);
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(visible[0].querySelector(".mission-list-open"));
      setValue(search, "");
      expect(before.every(row => row.isConnected && !row.closest("[hidden]"))).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it("긴 목록에서 단일 결과와 무결과를 오갈 때 다시 만드는 행을 제한하고 숨긴 행도 새 언어로 복원한다", async () => {
    installListClient(Array.from({ length: 200 }, (_, i) => fakeMission({ title: `작업 ${i}` })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      const before = new Set(rows(ui.container));
      const status = visible()[0].querySelector(".mission-list-status")!.textContent;
      setValue(search, "작업 199");
      expect(visible()).toHaveLength(1);
      setValue(search, "없는 작업");
      expect(visible()).toHaveLength(0);
      expect(rows(ui.container).filter(row => !before.has(row)).length).toBeLessThan(25);
      act(() => useI18nStore.setState({ language: "en" }));
      setValue(search, "작업 199");
      expect(visible()[0].querySelector(".mission-list-title")!.textContent).toBe("작업 199");
      setValue(search, "");
      expect(visible()).toHaveLength(200);
      expect(visible().every(row => row.querySelector(".mission-list-status")!.textContent !== status)).toBe(true);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });

  it("검색 초기화로 복원한 행은 언어를 따로 구독하지 않고 목록의 언어 변경을 반영한다", async () => {
    installListClient(Array.from({ length: 40 }, (_, i) => fakeMission({ title: `작업 ${i}` })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const subscribe = vi.spyOn(useI18nStore, "subscribe");
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "작업 39");
      expect(rows(ui.container)).toHaveLength(1);
      subscribe.mockClear();
      setValue(search, "");
      expect(rows(ui.container)).toHaveLength(40);
      expect(subscribe).not.toHaveBeenCalled();
      const statuses = () => rows(ui.container).map(row => row.querySelector(".mission-list-status")!.textContent);
      const korean = statuses();
      act(() => useI18nStore.setState({ language: "en" }));
      expect(statuses().every((status, i) => status !== korean[i])).toBe(true);
    } finally {
      subscribe.mockRestore();
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });

  it("연속 검색은 저장소 경로를 다시 읽지 않고 작업이 갱신되면 새 경로를 검색한다", async () => {
    let reads = 0;
    const mission = {
      ...fakeMission({ title: "보고서" }),
      get repository_path() {
        reads++;
        return "/work/배포".normalize("NFD");
      },
    };
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "WORK");
      reads = 0;
      setValue(search, "work/배");
      setValue(search, "work/배포");
      expect(rows(ui.container)).toHaveLength(1);
      expect(reads).toBe(0);
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", repository_path: "/work/new" }]));
      expect(rows(ui.container)).toHaveLength(0);
      setValue(search, "NEW");
      expect(rows(ui.container)).toHaveLength(1);
    } finally {
      ui.unmount();
    }
  });

  it.each(["검색", "정렬"])("제목 없는 작업은 화면에 표시된 기본 제목으로 %s한다", async mode => {
    installListClient([
      fakeMission({ id: "untitled", title: "", repository_path: "/work/demo" }),
      fakeMission({ id: "named", title: "A", repository_path: "/work/other" }),
    ]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const ids = () => rows(ui.container).map(row => row.dataset.missionId);
      if (mode === "정렬") {
        setValue(ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!, "title");
        expect(ids()).toEqual(["named", "untitled"]);
      } else {
        const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
        setValue(search, t("missions.tabTitle"));
        expect(ids()).toEqual(["untitled"]);
        act(() => useI18nStore.setState({ language: "en" }));
        expect(ids()).toEqual([]);
        setValue(search, "AI mission");
        expect(ids()).toEqual(["untitled"]);
        setValue(search, "");
        expect(ids()).toHaveLength(2);
      }
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });

  it.each([["ko", "제목 오름차순"], ["en", "Title (ascending)"]] as const)(
    "검색창에서 Shift+Tab으로 이동한 정렬 선택란의 제목 방향이 실제 행 순서와 일치한다 (%s)", async (language, label) => {
      const previous = useI18nStore.getState().language;
      useI18nStore.setState({ language });
      installListClient([fakeMission({ id: "a", title: "Task 10" }), fakeMission({ id: "b", title: "Task 2" })]);
      const ui = renderUi(<MissionList onClose={() => undefined} />);
      try {
        await flushAsync();
        const dialog = ui.container.querySelector<HTMLElement>(".mission-list-dialog")!;
        const select = dialog.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
        dialog.querySelector<HTMLInputElement>("[type=search]")!.focus();
        keepTabInModal(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }), dialog, null, true);
        expect(document.activeElement).toBe(select);
        expect(select.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }))).toBe(true);
        // happy-dom은 네이티브 선택란의 End 기본 동작을 수행하지 않는다.
        setValue(select, "title");
        expect(rows(dialog).map(row => row.dataset.missionId)).toEqual(["b", "a"]);
        expect(select.selectedOptions[0].textContent).toBe(label);
      } finally {
        ui.unmount();
        useI18nStore.setState({ language: previous });
      }
    },
  );

  it("시간순 정렬에서 시각이 없는 작업은 뒤에 두고 동점은 갱신 후에도 ID순으로 표시한다", async () => {
    const early = "2026-09-01T00:00:00.000Z";
    const late = "2026-09-02T00:00:00.000Z";
    const item = (id: string, time: string) => fakeMission({ id, created_at: time, updated_at: time });
    const missing = item("a", "");
    installListClient([item("d", early), missing, item("c", early), item("b", late)]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const select = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      const ids = () => rows(ui.container).map(row => row.dataset.missionId);
      expect(ids()).toEqual(["b", "c", "d", "a"]);
      setValue(select, "newest");
      expect(ids()).toEqual(["b", "c", "d", "a"]);
      setValue(select, "oldest");
      expect(ids()).toEqual(["c", "d", "b", "a"]);
      act(() => upsertMissionSummaries([{ ...missing, revision: "6", created_at: early }]));
      expect(ids()).toEqual(["a", "c", "d", "b"]);
    } finally { ui.unmount(); }
  });

  it("상태 그룹 안에서 정렬하고 검색·필터 전환과 요약 갱신에도 선택을 유지한다", async () => {
    const day = (n: number) => `2026-09-0${n}T00:00:00.000Z`;
    const a = fakeMission({ id: "a", title: "작업 10", created_at: day(1), updated_at: day(4) });
    const b = fakeMission({ id: "b", title: "작업 2", created_at: day(3), updated_at: day(4) });
    const c = fakeMission({ id: "c", title: "작업 1", created_at: day(2), updated_at: day(3) });
    const decision = fakeMission({ id: "d", title: "결정", open_decision_count: 1, updated_at: day(1) });
    const client = installListClient([c, b, decision, a]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const select = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const ids = () => rows(ui.container).map(row => row.dataset.missionId);
      expect(select.value).toBe("updated");
      expect(ids()).toEqual(["d", "a", "b", "c"]);
      for (const [sort, order] of [
        ["newest", ["b", "c", "a"]], ["oldest", ["a", "c", "b"]],
        ["title", ["c", "b", "a"]], ["updated", ["a", "b", "c"]],
      ] as const) {
        setValue(select, sort);
        expect(ids()).toEqual(["d", ...order]);
        setValue(search, "작업");
        expect(ids()).toEqual(order);
        click(ui.container.querySelector("[data-testid=mission-list-filter-active]")!);
        setValue(search, "작업 1");
        expect(ids()).toEqual(order.filter(id => id !== "b"));
        setValue(search, "");
        expect(ids()).toEqual(order);
        click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
        expect(select.value).toBe(sort);
        expect(ids()).toEqual(["d", ...order]);
      }
      setValue(select, "title");
      act(() => upsertMissionSummaries([{ ...a, revision: "6", title: "작업 0" }]));
      expect(ids()).toEqual(["d", "a", "c", "b"]);
      expect(client.listCalls).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it("3,000건을 제목순으로 검색할 때 상태만 바뀌면 나머지 제목을 다시 비교하지 않는다", async () => {
    let reads = 0;
    const missions = Array.from({ length: 3000 }, (_, i) => {
      const title = `${i < 2 ? "결제" : "배송"} 작업 ${i * 719 % 3000}`;
      return {
        ...fakeMission({ id: `m-${i}`, state: "running" }),
        get title() {
          if (i >= 2) reads++;
          return title;
        },
      };
    });
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLInputElement>("[type=search]")!, "결제");
      setValue(ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!, "title");
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(visible().map(row => row.dataset.missionId)).toEqual(["m-0", "m-1"]);
      reads = 0;
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "6", state: "paused" }]));
      expect(visible()[0].textContent).toContain(t("missions.missionState.paused"));
      expect(reads).toBe(0);
      act(() => upsertMissionSummaries([{ ...missions[1], revision: "7", title: "결제 1" }]));
      expect(visible().map(row => row.dataset.missionId)).toEqual(["m-1", "m-0"]);
      // 한 건의 제목 변경은 숨겨진 2,998건까지 다시 정렬하지 않는다.
      expect(reads).toBeLessThan(30);
    } finally { ui.unmount(); }
  });

  it("검색어만 바뀌면 다시 정렬하지 않고 목록 갱신은 검색 결과 순서에 반영한다", async () => {
    let timestampReads = 0;
    const missions = Array.from({ length: 64 }, (_, i) => {
      const updated = new Date(Date.UTC(2026, 8, 13, 0, 0, i % 32)).toISOString();
      return {
        ...fakeMission({ id: `m-${i}`, repository_path: i === 0 || i === 31 || i === 63 ? "/work/App" : "/work/api" }),
        get updated_at() {
          timestampReads += 1;
          return updated;
        },
      };
    });
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      // 빈 그룹을 선택해 행의 시각 표시와 정렬을 위한 조회를 구분한다.
      click(ui.container.querySelector("[data-testid=mission-list-filter-finished]")!);
      expect(rows(ui.container)).toHaveLength(0);
      timestampReads = 0;
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      for (const query of ["work", "work/a", "work/ap", "work/app"]) setValue(search, query);
      expect(ui.container.querySelector("[data-testid=mission-list-filter-active] .mission-list-count")?.textContent).toBe("3");
      expect(timestampReads).toBe(0);

      click(ui.container.querySelector("[data-testid=mission-list-filter-active]")!);
      const ids = () => rows(ui.container).map((row) => row.dataset.missionId);
      expect(ids()).toEqual(["m-31", "m-63", "m-0"]);
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "6", updated_at: "2026-09-14T00:00:00.000Z" }]));
      expect(ids()).toEqual(["m-0", "m-31", "m-63"]);
    } finally {
      ui.unmount();
    }
  });

  it("검색 결과에 남은 행의 시각은 다시 계산하지 않고 갱신된 작업만 반영한다", async () => {
    const missions = Array.from({ length: 40 }, (_, i) =>
      fakeMission({ title: `작업 ${i}`, repository_path: i % 2 ? "/work/front" : "/work/back" }),
    );
    installListClient(missions);
    const clock = vi.spyOn(viewUtils, "formatClock");
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(40);
      clock.mockClear();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "work");
      setValue(search, "work/front");
      expect(rows(ui.container)).toHaveLength(20);
      expect(clock.mock.calls.length).toBe(0);

      const changed = { ...missions[1], revision: "6", title: "수정된 작업", updated_at: "2026-10-01T02:00:00.000Z" };
      act(() => upsertMissionSummaries([changed]));
      expect(clock).toHaveBeenCalledTimes(1);
      expect(clock).toHaveBeenCalledWith(changed.updated_at);
      expect(rows(ui.container)[0].querySelector(".mission-list-title")?.textContent).toBe(changed.title);
      setValue(search, "");
      expect(rows(ui.container)).toHaveLength(40);
    } finally {
      clock.mockRestore();
      ui.unmount();
    }
  });

  it("날짜가 바뀐 뒤 검색하면 남아 있는 행도 갱신 시각에 날짜를 보인다", async () => {
    const updated = new Date(2026, 8, 13, 23, 50);
    installListClient([fakeMission({ title: "배포 작업", updated_at: updated.toISOString() })]);
    vi.useFakeTimers({ toFake: ["Date"], now: updated });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const label = () => ui.container.querySelector(".mission-list-updated")?.textContent;
      expect(label()).toBe(t("missions.list.updated", { time: "23:50" }));
      vi.setSystemTime(new Date(2026, 8, 14, 0, 1));
      setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "배포");
      expect(label()).toBe(t("missions.list.updated", { time: "09-13 23:50" }));
    } finally {
      vi.useRealTimers();
      ui.unmount();
    }
  });

  it("검색 입력·언어 전환으로 다시 그려도 목록을 다시 읽지 않는다(불러오기 함수가 렌더마다 바뀌지 않는다)", async () => {
    const archived = fakeMission({ title: "지난 작업", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const fake = installListClient([fakeMission({ title: "진행 작업" })], [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      expect(fake.listCalls.map((call) => call.archived)).toEqual([false, true]);
      for (const text of ["지", "지난", ""]) {
        setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, text);
        await flushAsync(1);
      }
      act(() => useI18nStore.setState({ language: "en" }));
      await flushAsync(2);
      expect(fake.listCalls.map((call) => call.archived)).toEqual([false, true]);
      expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([archived.id]);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });
});

describe("MissionList 작업 공간 정리(계약 D)", () => {
  const MB = 1024 * 1024;

  function row(container: HTMLElement, missionId: string): HTMLElement {
    return container.querySelector<HTMLElement>(`[data-mission-id="${missionId}"]`)!;
  }

  it("2,000건 표시 후 사용량이 도착하면 정리 정보가 바뀐 행만 다시 만든다", async () => {
    const finished = fakeMission({ id: "finished", state: "completed", phase: "done" });
    const missions = Array.from({ length: 1999 }, (_, i) => fakeMission({ id: String(i) }));
    let resolve!: (usage: WorkspaceUsageResult) => void;
    const pending = new Promise<WorkspaceUsageResult>(done => { resolve = done; });
    installListClient([...missions, finished], [], { workspaceUsage: () => pending });
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      await act(async () => { vi.advanceTimersByTime(16); });
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(rows(ui.container)).toHaveLength(2000);
      const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
      try {
        await act(async () => {
          resolve({
            missions: [{ mission_id: finished.id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null }],
            total_bytes: String(MB),
          });
        });
        const created = jsx.mock.calls.filter(([, props]) =>
          (props as Record<string, unknown>)?.["data-testid"] === "mission-list-row");
        expect(created.length).toBe(1);
      } finally {
        jsx.mockRestore();
      }
      expect(row(ui.container, finished.id).querySelector("[data-testid=workspace-cleanup-button]")?.textContent)
        .toBe(t("missions.workspaceCleanup.action", { size: "1 MB" }));
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("사용량 목록은 한 번만 순회하고 검색 중에는 다시 훑지 않는다", async () => {
    const missions = Array.from({ length: 32 }, (_, i) =>
      fakeMission({ state: "completed", phase: "done", title: `작업 ${i}` }),
    );
    let reads = 0;
    const usage: WorkspaceUsageResult = {
      missions: missions.map((mission) => ({
        get mission_id() {
          reads += 1;
          return mission.id;
        },
        workspaces: 1, bytes: String(MB), cleanable: mission === missions[31], blocked_reason: null,
      })),
      total_bytes: String(missions.length * MB),
    };
    installListClient(missions, [], { workspaceUsage: async () => usage });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(missions.length);
      expect(reads).toBe(missions.length);
      reads = 0;
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "작업");
      setValue(search, "작업 31");
      expect(reads).toBe(0);
      expect(rows(ui.container)).toHaveLength(1);
      expect(row(ui.container, missions[31].id).querySelector("[data-testid=workspace-cleanup-button]")?.textContent)
        .toBe(t("missions.workspaceCleanup.action", { size: "1 MB" }));
    } finally {
      ui.unmount();
    }
  });

  it("열 때 전체 사용량을 보이고, 끝남 행은 정리 가능하면 버튼·막히면 짧은 이유를 보인다(진행 중 행에는 없음)", async () => {
    const running = fakeMission({ title: "검색 개선" });
    const cleanable = fakeMission({ title: "배포 스크립트", state: "failed", phase: "done" });
    const blocked = fakeMission({ title: "로그 정리", state: "cancelled", phase: "done" });
    const usage: WorkspaceUsageResult = {
      missions: [
        { mission_id: running.id, workspaces: 1, bytes: String(MB), cleanable: false, blocked_reason: "mission_active" },
        { mission_id: cleanable.id, workspaces: 2, bytes: String(3 * MB), cleanable: true, blocked_reason: null },
        { mission_id: blocked.id, workspaces: 1, bytes: String(MB), cleanable: false, blocked_reason: "run_unreconciled" },
      ],
      total_bytes: String(5 * MB),
    };
    const workspaceUsage = vi.fn(async (_params: WorkspaceUsageParams) => usage);
    installListClient([running, cleanable, blocked], [], { workspaceUsage });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();

    expect(workspaceUsage).toHaveBeenCalledTimes(1);
    expect(workspaceUsage.mock.calls[0][0]).toEqual({ mission_id: null });
    expect(ui.container.querySelector("[data-testid=mission-list-workspace-total]")?.textContent)
      .toBe(t("missions.workspaceCleanup.total", { size: "5 MB" }));

    expect(row(ui.container, cleanable.id).querySelector("[data-testid=workspace-cleanup-button]")?.textContent)
      .toBe(t("missions.workspaceCleanup.action", { size: "3 MB" }));
    const blockedRow = row(ui.container, blocked.id);
    expect(blockedRow.querySelector("[data-testid=workspace-cleanup-button]")).toBeNull();
    expect(blockedRow.querySelector("[data-testid=workspace-cleanup-blocked]")?.textContent)
      .toContain(t("missions.workspaceCleanup.blocked.runUnreconciled"));
    expect(blockedRow.textContent).not.toContain("run_unreconciled");
    expect(row(ui.container, running.id).querySelector("[data-testid=workspace-cleanup]")).toBeNull();
    ui.unmount();
  });

  it("정리 확인창은 열리면 취소에 초점을 두고, 취소하면 정리 단추로 돌려준다 — 작업 취소 확인창(RunDetail)과 같다", async () => {
    // 예전에는 확인창(alertdialog)이 열려도 초점이 밖에 남았고, 취소를 누르면 초점이 문서 맨 앞으로 빠졌다.
    const archived = fakeMission({ title: "지난 작업", repository_path: "/repo/project", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const usage: WorkspaceUsageResult = {
      missions: [{ mission_id: archived.id, workspaces: 1, bytes: String(4 * MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(4 * MB),
    };
    installListClient([], [archived], { workspaceUsage: vi.fn(async () => usage), workspaceCleanup: vi.fn() });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();

    const target = row(ui.container, archived.id);
    const trigger = target.querySelector<HTMLButtonElement>("[data-testid=workspace-cleanup-button]")!;
    const context = " · 지난 작업 · project";
    expect(trigger.getAttribute("aria-label")).toBe(t("missions.workspaceCleanup.action", { size: "4 MB" }) + context);
    trigger.focus();
    click(trigger);
    const dialog = target.querySelector('[role="alertdialog"]')!;
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent)
      .toBe(t("missions.workspaceCleanup.confirmTitle") + context);
    expect(dialog.querySelector("[data-testid=workspace-cleanup-ok]")?.getAttribute("aria-label"))
      .toBe(t("missions.workspaceCleanup.confirmOk") + context);
    expect(document.activeElement).toBe(target.querySelector("[data-testid=workspace-cleanup-cancel]"));
    click(target.querySelector("[data-testid=workspace-cleanup-cancel]")!);
    expect(target.querySelector("[data-testid=workspace-cleanup-confirm]")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    ui.unmount();
  });

  it("정리 확인창에서 Escape를 길게 눌러도 목록은 유지되고 정리 단추로 초점이 돌아온다", async () => {
    const mission = fakeMission({ state: "completed", phase: "done" });
    const usage: WorkspaceUsageResult = {
      missions: [{ mission_id: mission.id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(MB),
    };
    const workspaceCleanup = vi.fn();
    const close = vi.fn();
    installListClient([mission], [], { workspaceUsage: async () => usage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      const target = row(ui.container, mission.id);
      const trigger = target.querySelector<HTMLButtonElement>("[data-testid=workspace-cleanup-button]")!;
      trigger.focus();
      for (const action of ["cancel", "ok"]) {
        click(trigger);
        const dialog = target.querySelector<HTMLElement>('[role="alertdialog"]')!;
        expect(dialog.querySelector("[data-testid=workspace-cleanup-cancel]")?.getAttribute("aria-keyshortcuts")).toBe("Escape");
        const button = dialog.querySelector<HTMLButtonElement>(`[data-testid=workspace-cleanup-${action}]`)!;
        button.focus();
        pressKey(button, "Escape", { isComposing: true });
        pressKey(button, "Escape", { keyCode: 229 });
        expect(document.activeElement).toBe(button);

        pressKey(button, "Escape");
        expect(close).not.toHaveBeenCalled();
        expect(dialog.isConnected).toBe(false);
        expect(document.activeElement).toBe(trigger);
        act(() => {
          trigger.dispatchEvent(new KeyboardEvent("keydown", {
            key: "Escape", bubbles: true, cancelable: true, repeat: true,
          }));
        });
        expect(close).not.toHaveBeenCalled();
      }
      expect(workspaceCleanup).not.toHaveBeenCalled();
      pressKey(trigger, "Escape");
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
    }
  });

  it("정리는 확인창을 거쳐 보내고, 제거 수·확보 용량·남긴 항목과 이유를 보인 뒤 사용량을 다시 읽는다", async () => {
    const archived = fakeMission({ title: "지난 작업", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const usage: WorkspaceUsageResult = {
      missions: [{ mission_id: archived.id, workspaces: 2, bytes: String(4 * MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(4 * MB),
    };
    const workspaceUsage = vi.fn(async (_params: WorkspaceUsageParams) => usage);
    const workspaceCleanup = vi.fn(async (_params: WorkspaceCleanupParams): Promise<WorkspaceCleanupResult> => ({
      removed: 1,
      freed_bytes: String(2 * MB),
      kept: [{ path: "/tmp/iyagi/worktrees/w-2", reason: "dirty" }],
    }));
    installListClient([], [archived], { workspaceUsage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();

    const target = row(ui.container, archived.id);
    click(target.querySelector("[data-testid=workspace-cleanup-button]")!);
    const confirm = target.querySelector("[data-testid=workspace-cleanup-confirm]")!;
    expect(confirm.getAttribute("role")).toBe("alertdialog");
    expect(confirm.textContent).toContain(t("missions.workspaceCleanup.confirmBody"));
    expect(workspaceCleanup).not.toHaveBeenCalled();
    click(target.querySelector("[data-testid=workspace-cleanup-cancel]")!);
    expect(target.querySelector("[data-testid=workspace-cleanup-confirm]")).toBeNull();
    expect(workspaceCleanup).not.toHaveBeenCalled();

    click(target.querySelector("[data-testid=workspace-cleanup-button]")!);
    click(target.querySelector("[data-testid=workspace-cleanup-ok]")!);
    await flushAsync();
    expect(workspaceCleanup).toHaveBeenCalledTimes(1);
    expect(workspaceCleanup.mock.calls[0][0]).toEqual({ request_id: expect.any(String), mission_id: archived.id });

    const result = row(ui.container, archived.id).querySelector("[data-testid=workspace-cleanup-result]")!;
    expect(result.textContent).toContain(t("missions.workspaceCleanup.done", { removed: 1, size: "2 MB" }));
    expect(result.textContent).toContain(t("missions.workspaceCleanup.keptTitle", { count: 1 }));
    const kept = result.querySelector("[data-testid=workspace-kept-item]")!;
    expect(kept.textContent).toContain("/tmp/iyagi/worktrees/w-2");
    expect(kept.textContent).toContain(t("missions.workspaceCleanup.kept.dirty"));
    expect(kept.textContent).not.toContain("· dirty");
    expect(workspaceUsage).toHaveBeenCalledTimes(2);
    ui.unmount();
  });

  it("다른 작업의 정리로 사용량이 갱신되어 정리 차단이 풀려도 이전 확인창을 다시 열지 않는다", async () => {
    const tasks = ["first", "second", "third"].map(id => fakeMission({ id, title: id, state: "completed", phase: "done" }));
    let blocked = false;
    const workspaceUsage = async (): Promise<WorkspaceUsageResult> => ({
      missions: tasks.map(({ id }) => ({
        mission_id: id, workspaces: 1, bytes: String(MB), cleanable: id !== "first" || !blocked,
        blocked_reason: id === "first" && blocked ? "run_unreconciled" : null,
      })),
      total_bytes: String(3 * MB),
    });
    const workspaceCleanup = vi.fn<DaemonClient["workspaceCleanup"]>().mockResolvedValue({
      removed: 1, freed_bytes: String(MB), kept: [],
    });
    installListClient(tasks, [], { workspaceUsage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const control = (id: string, name: string) =>
      row(ui.container, id).querySelector<HTMLElement>(`[data-testid="workspace-cleanup-${name}"]`)!;
    try {
      await flushAsync();
      click(control("first", "button"));
      expect(control("first", "confirm")).not.toBeNull();
      for (const id of ["second", "third"]) {
        blocked = id === "second";
        click(control(id, "button"));
        click(control(id, "ok"));
        await flushAsync();
        expect(control("first", blocked ? "blocked" : "button")).not.toBeNull();
        expect(control("first", "confirm")).toBeNull();
      }
      click(control("first", "button"));
      expect(control("first", "confirm")).not.toBeNull();
      expect(workspaceCleanup.mock.calls.map(([request]) => request.mission_id)).toEqual(["second", "third"]);
    } finally {
      ui.unmount();
    }
  });

  it("부분 정리 후 남긴 경로를 보면서 다시 확인할 수 있고, 모두 정리되면 재시도를 끝낸다", async () => {
    const finished = fakeMission({ state: "completed", phase: "done" });
    const workspaceUsage = async (): Promise<WorkspaceUsageResult> => ({
      missions: [{ mission_id: finished.id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(MB),
    });
    const workspaceCleanup = vi.fn<DaemonClient["workspaceCleanup"]>()
      .mockResolvedValueOnce({ removed: 1, freed_bytes: "512", kept: [{ path: "/work/remaining", reason: "dirty" }] })
      .mockRejectedValueOnce(new RpcClientError("WORKSPACE_BUSY", "worktree locked"))
      .mockResolvedValueOnce({ removed: 1, freed_bytes: String(MB), kept: [] });
    installListClient([finished], [], { workspaceUsage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    const target = row(ui.container, finished.id);
    const button = (id: string) => target.querySelector<HTMLButtonElement>(`[data-testid="workspace-cleanup-${id}"]`)!;
    click(button("button"));
    click(button("ok"));
    await flushAsync();

    expect(button("button").textContent).toBe(t("missions.workspaceCleanup.retryRemaining"));
    click(button("button"));
    click(button("cancel"));
    expect(workspaceCleanup).toHaveBeenCalledTimes(1);
    expect(target.textContent).toContain("/work/remaining");
    click(button("button"));
    click(button("ok"));
    await flushAsync();
    expect(target.querySelector('[role="alert"]')).not.toBeNull();
    expect(target.textContent).toContain("/work/remaining");
    click(target.querySelector("[data-testid=mission-error-action]")!);
    expect(workspaceCleanup).toHaveBeenCalledTimes(2);
    click(button("ok"));
    await flushAsync();
    expect(workspaceCleanup).toHaveBeenCalledTimes(3);
    expect(workspaceCleanup.mock.calls.map(([params]) => params.mission_id)).toEqual(Array(3).fill(finished.id));
    expect(target.textContent).toContain(t("missions.workspaceCleanup.done", { removed: 1, size: "1 MB" }));
    expect(target.textContent).not.toContain("/work/remaining");
    expect(button("button")).toBeNull();
    ui.unmount();
  });

  it("두 미션의 정리 실패 후 목록을 유지하고 재시도 이름과 확인 대상을 구분한다", async () => {
    const missions = ["first", "second"].map(id => fakeMission({
      id, title: "배포", repository_path: `/work/${id}`, state: "completed", phase: "done",
    }));
    const workspaceUsage = async (): Promise<WorkspaceUsageResult> => ({
      missions: missions.map(({ id }) => ({
        mission_id: id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null,
      })),
      total_bytes: String(2 * MB),
    });
    const workspaceCleanup = vi.fn<DaemonClient["workspaceCleanup"]>()
      .mockRejectedValue(new RpcClientError("WORKSPACE_BUSY", "worktree locked"));
    installListClient(missions, [], { workspaceUsage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "배포");
      const finished = ui.container.querySelector("[data-testid=mission-list-filter-finished]")!;
      click(finished);
      for (const { id } of missions) {
        const target = row(ui.container, id);
        click(target.querySelector("[data-testid=workspace-cleanup-button]")!);
        click(target.querySelector("[data-testid=workspace-cleanup-ok]")!);
        await flushAsync();
      }
      expect(search.value).toBe("배포");
      expect(finished.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container)).toHaveLength(2);
      for (const { id } of missions) {
        const target = row(ui.container, id);
        const retry = target.querySelector('[role=alert] [data-action=retry]')!;
        expect(retry.getAttribute("aria-label")).toBe(`${t("missions.error.action.retry")} · 배포 · ${id}`);
        click(retry);
        expect(target.querySelector("[role=alertdialog]")?.textContent).toContain(`배포 · ${id}`);
        click(target.querySelector("[data-testid=workspace-cleanup-cancel]")!);
        expect(target.querySelector("[role=alertdialog]")).toBeNull();
      }
      expect(workspaceCleanup.mock.calls.map(([request]) => request.mission_id)).toEqual(["first", "second"]);
    } finally {
      ui.unmount();
    }
  });

  it("사용량 조회 실패는 조용히 숨기고, 정리 실패는 원인 문장 알림으로 보인다", async () => {
    const finished = fakeMission({ title: "배포 스크립트", state: "failed", phase: "done" });
    const failingUsage = vi.fn(async (_params: WorkspaceUsageParams): Promise<WorkspaceUsageResult> => {
      throw new RpcClientError("INTERNAL", "usage failed");
    });
    installListClient([finished], [], { workspaceUsage: failingUsage });
    let ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    expect(failingUsage).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector("[data-testid=mission-list-workspace-total]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=workspace-cleanup]")).toBeNull();
    expect(ui.container.querySelector("[role=alert]")).toBeNull();
    ui.unmount();

    const workspaceUsage = vi.fn(async (_params: WorkspaceUsageParams): Promise<WorkspaceUsageResult> => ({
      missions: [{ mission_id: finished.id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(MB),
    }));
    const workspaceCleanup = vi.fn(async (_params: WorkspaceCleanupParams): Promise<WorkspaceCleanupResult> => {
      throw new RpcClientError("WORKSPACE_BUSY", "worktree locked");
    });
    installListClient([finished], [], { workspaceUsage, workspaceCleanup });
    ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    click(ui.container.querySelector("[data-testid=workspace-cleanup-button]")!);
    click(ui.container.querySelector("[data-testid=workspace-cleanup-ok]")!);
    await flushAsync();
    const alerts = ui.container.querySelectorAll("[role=alert]");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.code.workspaceBusy"));
    expect(ui.container.querySelector("[data-testid=workspace-cleanup-result]")).toBeNull();
    // 다시 시도는 확인창부터 다시 받는다.
    click(alerts[0].querySelector("[data-testid=mission-error-action]")!);
    expect(ui.container.querySelector("[data-testid=workspace-cleanup-confirm]")).not.toBeNull();
    expect(workspaceCleanup).toHaveBeenCalledTimes(1);
    ui.unmount();
  });
});

describe("MissionList 순수 도우미", () => {
  it("검색어는 제목·저장소 경로·저장소 이름에 대소문자 없이 맞춘다", () => {
    const mission = { title: "Login Flow", repository_path: "/Users/me/Shop" };
    expect(missionMatchesQuery(mission, "  login ")).toBe(true);
    expect(missionMatchesQuery(mission, "shop")).toBe(true);
    expect(missionMatchesQuery(mission, "cart")).toBe(false);
    expect(missionMatchesQuery(mission, "")).toBe(true);
  });

  it("마지막 갱신은 오늘이면 시각만, 올해면 월-일까지, 그 밖은 연도까지", () => {
    const now = new Date(2026, 8, 17, 12, 0);
    expect(formatMissionUpdatedAt(new Date(2026, 8, 17, 9, 5).toISOString(), now)).toBe("09:05");
    expect(formatMissionUpdatedAt(new Date(2026, 0, 2, 9, 5).toISOString(), now)).toBe("01-02 09:05");
    expect(formatMissionUpdatedAt(new Date(2025, 11, 31, 23, 59).toISOString(), now)).toBe("2025-12-31 23:59");
    expect(formatMissionUpdatedAt("not a date", now)).toBe("");
  });
});

describe("미션 통합 관제", () => {
  it.each(["completed", "failed"] as const)("초기 목록보다 새 스냅샷의 %s 상태와 실행 건수를 새로고침 후에도 함께 표시한다", async state => {
    const mission = fakeMission({ state: "running", revision: "9" });
    const ended = { ...mission, state, phase: "done", revision: "10" };
    const task = fakeTask(mission.id, state === "completed" ? "succeeded" : "failed");
    const missionSnapshot = vi.fn().mockResolvedValue({
      mission_id: mission.id, revision: ended.revision, at_seq: "10", snapshot_id: "ended",
      next_cursor: null, entities: [{ kind: "mission", value: ended }, { kind: "task", value: task }],
    });
    installListClient([mission], [], { missionSnapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      for (const count of [1, 2]) {
        if (count === 2) click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
        await flushAsync();
        const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
        expect(card.textContent).toContain(t("missions.team.liveCount", { count: 0 }));
        expect(card.textContent).toContain(t(`missions.missionState.${state}`));
        expect(useMissionStore.getState().missions[mission.id]).toMatchObject({ state, revision: "10" });
        expect(missionSnapshot).toHaveBeenCalledTimes(count);
      }
    } finally { ui.unmount(); }
  });

  it.each(["background", "fleet"])("같은 버전의 관제 목록과 요약이 겹치면 늦은 이전 응답을 무시한다 (%s 먼저 요청)", async first => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const latest = fakeMission({ title: "최신 제목", revision: "5", state: "running" });
    const old = { ...latest, title: "이전 제목" };
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const list = vi.spyOn(client, "missionList")
      .mockImplementationOnce(async () => { await pending; return { items: [old], next_cursor: null }; })
      .mockResolvedValue({ items: [latest], next_cursor: null });
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    const refresh = () => useMissionStore.getState().refreshSummaries();
    const background = first === "background" ? refresh() : null;
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { if (!background) await refresh(); });
      expect(list).toHaveBeenCalledTimes(2);
      expect(useMissionStore.getState().missions[latest.id].title).toBe(latest.title);
      await act(async () => { finish(); await background; });
      expect(ui.container.querySelector(".mission-fleet-grid .mission-list-title")?.textContent).toBe(latest.title);
      expect(useMissionStore.getState().missions[latest.id].title).toBe(latest.title);
    } finally {
      ui.unmount();
      stop();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it.each(["교체", "닫기"])("클라이언트 %s 후 이전 목록 응답이 현재 요약을 덮지 않는다", async mode => {
    const latest = fakeMission({ title: "새 목록", revision: "2" });
    const old = { ...latest, title: "이전 목록", revision: "9" };
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    installListClient([], [], { missionList: async () => {
      await pending;
      return { items: [old], next_cursor: null };
    } });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      if (mode === "닫기") ui.unmount();
      act(() => {
        installListClient([latest]);
        upsertMissionSummaries([latest]);
      });
      await flushAsync();
      await act(async () => finish());
      expect(useMissionStore.getState().missions[latest.id].title).toBe(latest.title);
      if (mode === "교체") expect(rows(ui.container)[0]?.textContent).toContain(latest.title);
    } finally {
      if (mode === "교체") ui.unmount();
    }
  });

  it("연결 해제 후 같은 클라이언트를 다시 등록해도 이전 관제 상세 응답을 재사용하지 않는다", async () => {
    const mission = fakeMission({ state: "running" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionSnapshot = vi.fn().mockImplementationOnce(async () => {
      await pending;
      throw new Error("old snapshot");
    }).mockResolvedValue({ entities: [], next_cursor: null });
    installListClient([mission], [], { missionSnapshot });
    const client = getMissionClient();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(missionSnapshot).toHaveBeenCalledOnce();
      act(() => setMissionClient(null));
      act(() => setMissionClient(client));
      await flushAsync();
      await act(async () => finish());
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      expect(card.textContent).not.toContain(t("missions.fleet.error"));
      expect(card.textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      expect(missionSnapshot).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); }
  });

  it("StrictMode에서도 같은 관제 화면의 목록·상세·출력을 한 번씩만 요청하고 수동 갱신은 다시 조회한다", async () => {
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const missionList = vi.fn(async () => ({ items: [mission], next_cursor: null }));
    const missionSnapshot = vi.fn(async () => ({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "fleet",
      next_cursor: null, entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    }));
    const missionActivity = vi.fn(async () => ({ body_ref: null, next_offset: "0", complete: true }));
    installListClient([], [], { missionList, missionSnapshot, missionActivity });
    openMissionFleet();
    const ui = renderUi(<StrictMode><MissionList onClose={vi.fn()} /></StrictMode>);
    const calls = () => [missionList, missionSnapshot, missionActivity].map(request => request.mock.calls.length);
    try {
      await flushAsync();
      expect(calls()).toEqual([1, 1, 1]);
      click([...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.result.refresh"))!);
      await flushAsync();
      expect(calls()).toEqual([2, 2, 2]);
    } finally { ui.unmount(); }
  });

  it("실패 카드에서 보드의 실행 기록을 열면 마지막 실패 시도의 원인과 로그를 표시한다", async () => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "failed", failure_code: null });
    const task = fakeTask(mission.id, "failed", { attempt_count: 2 });
    const first = fakeRun(mission.id, task, "failed", { attempt: 1, failure_code: "AUTH_REQUIRED" });
    const latest = fakeRun(mission.id, task, "failed", { attempt: 2, failure_code: "MODEL_UNAVAILABLE" });
    task.active_run_id = null;
    const log = await uploadMockText(client, "attempt 2: model_not_found");
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "history",
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission", value: mission }, { kind: "task", value: task },
        { kind: "run", value: latest }, { kind: "run", value: first },
      ],
    });
    const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({
      body_ref: log, next_offset: log.bytes, complete: true,
    });
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    try {
      await flushAsync();
      const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
      const description = document.getElementById(card.getAttribute("aria-describedby")!)!;
      expect(description.textContent).toContain(task.title);
      expect(description.textContent).toContain(t("missions.error.code.modelUnavailable"));
      expect(description.textContent).toContain(t("missions.fleet.changeModel", {
        action: t("missions.outcome.sameGoal"), team: t("missions.create.team"),
      }));
      expect(card.textContent).not.toContain(t("missions.error.code.authRequired"));
      expect(card.textContent).not.toContain(t("missions.outcome.failedNoCode"));
      click(card);
      const store = useWorkbenchStore.getState();
      const tab = store.tabs.find(item => item.id === store.activeTabId);
      if (tab?.kind !== "mission") throw new Error("mission tab missing");
      expect(tab.missionId).toBe(mission.id);
      ui.rerender(<MissionPage missionId={tab.missionId} />);
      await flushAsync();
      const row = ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
      expect(row.textContent).toContain(t("missions.error.code.modelUnavailable"));
      click([...row.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.tab.activity"))!);
      await flushAsync();
      expect(activity).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, run_id: latest.id }));
      expect(activity).not.toHaveBeenCalledWith(expect.objectContaining({ run_id: first.id }));
      expect(ui.container.querySelector("[data-testid=run-failure-line]")?.textContent).toBe(t("missions.error.code.modelUnavailable"));
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("attempt 2: model_not_found");
    } finally {
      ui.unmount();
      stop();
      client.dispose();
    }
  });

  it("관제 카드에서 단계가 바뀌면 취소·대체된 할 일을 제외한 완료 건수도 갱신한다", async () => {
    const mission = fakeMission({ state: "running", phase: "implementing", revision: "5" });
    const active = fakeTask(mission.id, "running");
    const tasks = [active, fakeTask(mission.id, "succeeded"), fakeTask(mission.id, "cancelled"),
      fakeTask(mission.id, "superseded"), fakeTask(mission.id, "failed")];
    installListClient([mission], [], {
      missionSnapshot: async () => ({ entities: tasks.map(value => ({ kind: "task", value })), next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
    try {
      await flushAsync();
      expect(card().textContent).toContain(t("missions.phase.implementing"));
      expect(card().textContent).toContain(t("missions.board.finished") + " 3");
      expect(card().textContent).toContain(t("missions.team.doneCount", { count: 1 }));
      tasks[0] = { ...active, state: "succeeded" };
      act(() => upsertMissionSummaries([{ ...mission, phase: "reviewing", revision: "6" }]));
      await flushAsync();
      expect(card().textContent).toContain(t("missions.phase.reviewing"));
      expect(card().textContent).toContain(t("missions.board.finished") + " 4");
      expect(card().textContent).toContain(t("missions.team.doneCount", { count: 2 }));
    } finally { ui.unmount(); }
  });

  it("관제 카드는 종료 상태를 단독으로 표시하고 진행 중인 미션에만 현재 단계를 붙인다", async () => {
    const completed = fakeMission({ state: "completed", phase: "done" });
    const cancelled = fakeMission({ state: "cancelled", phase: "implementing" });
    const failed = fakeMission({ state: "failed", phase: "reviewing" });
    const running = fakeMission({ state: "running", phase: "implementing" });
    installListClient([completed, cancelled, failed, running], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = (mission: Mission) => ui.container.querySelector(
        `.mission-fleet-grid [data-mission-id="${mission.id}"]`,
      )!;
      for (const mission of [cancelled, completed, failed]) {
        const label = t(`missions.missionState.${mission.state}`);
        expect(card(mission).textContent).toContain(label);
        expect(card(mission).textContent).not.toContain(`${label} · `);
      }
      expect(card(running).textContent).toContain(`${t("missions.missionState.running")} · ${t("missions.phase.implementing")}`);
    } finally { ui.unmount(); }
  });

  it.each([
    [newBinding("codex"), "AUTH_REQUIRED", "codex login"],
    [{ ...newBinding("opencode"), credential_ref: "private-credential" }, null, "API 키"],
    [null, "AUTH_REQUIRED", "인증 방식"],
  ] as const)("실패 카드에 인증 방식에 맞는 복구 안내를 표시한다 (%#)", async (binding, failure_code, expected) => {
    const mission = fakeMission({ state: "failed", failure_code });
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: binding });
    installListClient([mission], [], {
      missionSnapshot: async () => ({
        entities: [{ kind: "task", value: task }, { kind: "run", value: run }], next_cursor: null,
      }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const text = document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
      expect(text).toContain(t("missions.error.code.authRequired"));
      expect(text).toContain(expected);
      expect(text).toContain(t("missions.outcome.sameGoal"));
      expect(text).not.toContain("private-credential");
      if (binding?.runtime !== "codex") expect(text).not.toMatch(/codex login|\/login/);
    } finally { ui.unmount(); }
  });

  it("실패 카드에 원인 또는 실행 기록과 함께 같은 목표로 새 작업을 여는 방법을 안내한다", async () => {
    const failed = fakeMission({ state: "failed", failure_code: "PROVIDER_UNAVAILABLE" });
    const task = fakeTask(failed.id, "failed");
    const run = fakeRun(failed.id, task, "failed", { failure_code: "AUTH_REQUIRED" });
    const unknown = fakeMission({ state: "failed", failure_code: null });
    const running = fakeMission({ state: "running" });
    installListClient([failed, unknown, running], [], {
      missionSnapshot: async ({ mission_id }: { mission_id: string }) => ({
        entities: mission_id === failed.id ? [{ kind: "task", value: task }, { kind: "run", value: run }] : [],
        next_cursor: null,
      }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = (id: string) => ui.container.querySelector<HTMLButtonElement>(
      `.mission-fleet-grid [data-mission-id="${id}"]`,
    )!;
    try {
      await flushAsync();
      const reason = t("missions.error.code.providerUnavailable");
      const history = t("missions.outcome.failedNoCode");
      expect(card(failed.id).textContent).toContain(reason);
      expect(card(failed.id).textContent).not.toContain(t("missions.error.code.authRequired"));
      expect(card(failed.id).textContent).not.toContain("인증 방식");
      expect(card(failed.id).textContent).not.toContain(history);
      expect(card(unknown.id).textContent).toContain(history);
      expect(card(running.id).textContent).not.toContain(history);
      const action = t("missions.outcome.sameGoal");
      for (const mission of [failed, unknown]) {
        const description = document.getElementById(card(mission.id).getAttribute("aria-describedby")!);
        expect(description?.textContent).toContain(action);
      }
      expect(card(running.id).textContent).not.toContain(action);
      click(card(unknown.id));
      expect(useMissionUiStore.getState().perMission[unknown.id]?.rightPane).toBe("board");
    } finally { ui.unmount(); }
  });

  it("갱신 중에도 갱신 버튼을 탭 순서에 유지하고 정렬·검색·상태 필터로 탐색한다", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn().mockResolvedValueOnce({ items: [], next_cursor: null })
      .mockImplementationOnce(async () => { await pending; return { items: [], next_cursor: null }; });
    installListClient([], [], { missionList });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const dialog = ui.container.querySelector<HTMLElement>(".mission-list-dialog")!;
      const tab = (shiftKey = false) =>
        keepTabInModal(new KeyboardEvent("keydown", { key: "Tab", shiftKey }), dialog, null, true);
      const enter = () => {
        const button = document.activeElement as HTMLButtonElement;
        const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
        // 합성 키 이벤트에는 브라우저의 기본 버튼 활성화가 없다.
        if (button.dispatchEvent(event)) click(button);
      };
      const refresh = [...dialog.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!;
      refresh.focus();
      enter();
      expect(document.activeElement).toBe(refresh);
      tab();
      expect(document.activeElement).toBe(dialog.querySelector(".mission-list-sort select"));
      expect(document.activeElement?.closest("label")?.textContent).toContain(t("missions.list.sort.label"));
      tab(true);
      expect(document.activeElement).toBe(refresh);
      expect(refresh.getAttribute("aria-disabled")).toBe("true");
      enter();
      expect(missionList).toHaveBeenCalledTimes(2);
      tab();
      tab();
      expect(document.activeElement?.getAttribute("aria-label")).toBe(t("missions.list.search"));
      tab();
      expect(document.activeElement?.closest('[role="group"]')?.getAttribute("aria-label")).toBe(t("missions.list.filterAria"));
      tab();
      expect(document.activeElement).toBe(dialog.querySelector("[data-testid=mission-list-filter-attention]"));
      tab();
      const running = dialog.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-running]")!;
      expect(document.activeElement).toBe(running);
      expect(running.textContent).toContain(t("missions.missionState.running"));
      enter();
      await act(async () => finish());
      expect(running.getAttribute("aria-pressed")).toBe("true");
      expect(document.activeElement).toBe(running);
      expect(refresh.getAttribute("aria-disabled")).not.toBe("true");
    } finally { ui.unmount(); }
  });

  it.each(["빈 목록", "같은 버전의 카드"])("관제 목록 갱신 실패 시 남은 카드의 상태를 경고하고 재시도 성공 후 갱신한다 (%s)", async result => {
    const mission = fakeMission({ state: "running" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockResolvedValueOnce({ items: [mission], next_cursor: null })
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => { await pending; return { items: result === "빈 목록" ? [] : [mission], next_cursor: null }; });
    const missionSnapshot = vi.fn().mockResolvedValueOnce({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision,
      snapshot_id: "fleet", next_cursor: null, entities: [],
    }).mockRejectedValue(new Error("offline"));
    installListClient([], [], { missionList, missionSnapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`);
    const empty = () => ui.container.querySelector("[data-testid=mission-list-empty]");
    try {
      await flushAsync();
      const lanes = card()?.querySelector(".mission-fleet-lanes");
      expect(lanes).toBeTruthy();
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
      await flushAsync();
      const alert = ui.container.querySelector("[data-testid=mission-error]")!;
      expect(alert.textContent).toContain(t("missions.error.generic"));
      expect(alert.textContent).toContain(t("missions.fleet.staleList"));
      expect(card()?.querySelector(".mission-fleet-lanes")).toBe(lanes);
      expect(missionSnapshot).toHaveBeenCalledTimes(1);
      expect(card()?.textContent).toContain(t("missions.team.doneCount", { count: 0 }));
      expect(empty()).toBeNull();
      click(alert.querySelector('[data-action="retry"]'));
      expect(card()?.querySelector(".mission-fleet-lanes")).toBe(lanes);
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.list.loading"));
      expect(empty()).toBeNull();
      missionSnapshot.mockResolvedValueOnce({
        mission_id: mission.id, revision: mission.revision, at_seq: mission.revision,
        snapshot_id: "refreshed", next_cursor: null, entities: [{ kind: "task", value: fakeTask(mission.id, "succeeded") }],
      });
      await act(async () => finish());
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
      if (result === "빈 목록") {
        expect(card()).toBeNull();
        expect(empty()).not.toBeNull();
      } else {
        expect(missionSnapshot).toHaveBeenCalledTimes(2);
        expect(card()?.textContent).toContain(t("missions.team.doneCount", { count: 1 }));
        expect(empty()).toBeNull();
      }
    } finally { ui.unmount(); }
  });

  it("제목과 저장소 경로가 같은 관제 카드는 미션 ID로 구분해 해당 미션을 연다", async () => {
    const missions = [1, 2].map(() => fakeMission({ id: crypto.randomUUID(), title: "배포 확인", repository_path: "/team/api", state: "running" }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const cards = [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid .mission-list-open")];
      const targets = missions.map(mission => {
        const card = cards.find(button => button.textContent?.includes(mission.id));
        expect(card?.getAttribute("aria-label")).toContain(mission.id);
        return card!;
      });
      expect(targets[0]).not.toBe(targets[1]);
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      const ids = () => [...ui.container.querySelectorAll<HTMLElement>(".mission-fleet-grid [data-mission-id]")]
        .map(card => card.dataset.missionId);
      setValue(sort, "title");
      const original = ids();
      const id = missions[1].id;
      setValue(search, id.slice(0, -1));
      setValue(search, ` ${id.toUpperCase()} `);
      expect(ids()).toEqual([id]);
      expect(ui.container.querySelector("[data-testid=mission-list-filter-running] .mission-list-count")?.textContent).toBe("1");
      setValue(search, id.slice(0, -1));
      expect(ids()).toEqual([]);
      setValue(search, "");
      expect(ids()).toEqual(original);
      expect(sort.value).toBe("title");
      setValue(search, id);
      click(ui.container.querySelector(".mission-fleet-grid .mission-list-open"));
      const { tabs, activeTabId } = useWorkbenchStore.getState();
      expect(tabs.find(tab => tab.id === activeTabId)).toMatchObject({ kind: "mission", missionId: missions[1].id });
    } finally {
      ui.unmount();
    }
  });

  it("같은 제목과 저장소 이름이 겹치는 카드에서 경로를 구분하고 선택한 미션을 연다", async () => {
    const [first, second, other] = ["/team-a/api", "/team-b/api", "/team-a/web"].map(repository_path =>
      fakeMission({ title: "배포 확인", repository_path }));
    installListClient([first, second, other], [], {
      missionSnapshot: async ({ mission_id }: { mission_id: string }) => ({
        mission_id, revision: "5", at_seq: "5", snapshot_id: mission_id, next_cursor: null, entities: [],
      }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const cards = [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid button")];
      expect(cards).toHaveLength(3);
      expect(cards.some(card => card.textContent?.includes(first.repository_path))).toBe(true);
      const target = cards.find(card => card.textContent?.includes(second.repository_path));
      expect(target).toBeDefined();
      expect(ui.container.querySelector(`[data-mission-id="${other.id}"] .mission-list-repo`)?.textContent).toBe("web");
      click(target!);
      const { tabs, activeTabId } = useWorkbenchStore.getState();
      expect(tabs.find(tab => tab.id === activeTabId)).toMatchObject({ kind: "mission", missionId: second.id });
    } finally {
      ui.unmount();
    }
  });

  it("관제 카드에서 현재 Claude Code와 이전 시도의 OpenCode 실행 이력을 별도 라벨로 표시한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running", { attempt_count: 2 });
    const past = fakeRun(mission.id, task, "failed", { attempt: 1, binding_snapshot: newBinding("opencode") });
    const current = fakeRun(mission.id, task, "running", { attempt: 2, binding_snapshot: newBinding("claude") });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "mixed",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "mission", value: mission }, { kind: "task", value: task },
        { kind: "run", value: past }, { kind: "run", value: current }],
    });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
      const labels = [...card.querySelectorAll("span")].map(span => span.textContent);
      expect(labels).toContain("CLI · Claude Code");
      expect(labels).toContain(t("missions.list.cliHistory", { names: "OpenCode" }));
    } finally { ui.unmount(); client.dispose(); }
  });

  it("관제에서 변경 확인 중인 할 일과 상세 진입 방법을 안내하고 검토 완료 후 지운다", async () => {
    const mission = fakeMission({ state: "running", phase: "reviewing", revision: "5" });
    const task = fakeTask(mission.id, "awaiting_review", { title: "로그인 화면 수정" });
    const snapshot = vi.fn().mockResolvedValue({ entities: [{ kind: "task", value: task }], next_cursor: null });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const hint = t("missions.fleet.reviewTask", { task: task.title, status: t("missions.taskStatus.awaitingReview") });
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      expect(card().textContent).not.toContain(t("missions.board.decide"));
      snapshot.mockResolvedValue({ entities: [{ kind: "task", value: { ...task, state: "succeeded" } }], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(card().textContent).toContain(t("missions.team.doneCount", { count: 1 }));
      expect(card().textContent).not.toContain(hint);
    } finally { ui.unmount(); }
  });

  it("관제에서 복구된 실행은 종료 확인이 필요하며 확인 후에는 그 안내를 지운다", async () => {
    const mission = fakeMission({ state: "running", revision: "5", open_decision_count: 1 });
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
    const run = fakeRun(mission.id, task, "unknown", { failure_code: "OUTCOME_UNKNOWN" });
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id] });
    const snapshot = vi.fn().mockResolvedValue({ entities: [
      { kind: "task", value: task }, { kind: "run", value: run }, { kind: "decision", value: decision },
    ], next_cursor: null });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const description = () => {
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      return document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
    };
    try {
      await flushAsync();
      expect(description()).toContain(t("missions.runState.unknown"));
      expect(description()).toContain(t("missions.board.decide"));
      expect(description()).toContain(t("missions.team.liveCount", { count: 0 }));
      snapshot.mockResolvedValue({ entities: [
        { kind: "task", value: { ...task, blocked_code: "outcome_unknown_ended" } },
        { kind: "run", value: { ...run, reconciliation_ref: run.context_ref } },
        { kind: "decision", value: decision },
      ], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(description()).not.toContain(t("missions.runState.unknown"));
      expect(description()).toContain(t("missions.board.decide"));
    } finally { ui.unmount(); }
  });

  it("관제에서 진행 불가 할 일의 결정 여부에 맞춰 상세 보기와 결정 열기를 안내한다", async () => {
    const mission = fakeMission({ state: "running", revision: "5" });
    const blocked = fakeTask(mission.id, "blocked", { title: "배포 준비", blocked_code: "dependency_failed" });
    const task = { kind: "task", value: blocked };
    const snapshot = vi.fn().mockResolvedValue({ entities: [task], next_cursor: null });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      const description = () => {
        const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
        return document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
      };
      await flushAsync();
      expect(description()).toContain(blocked.title);
      expect(description()).toContain(t("missions.board.blockedDetails"));
      const decision = fakeDecision(mission.id, { affected_task_ids: [blocked.id] });
      snapshot.mockResolvedValue({ entities: [task, { kind: "decision", value: decision }], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", open_decision_count: 1 }]));
      await flushAsync();
      expect(description()).toContain(blocked.title);
      expect(description()).toContain(t("missions.board.decide"));
      expect(description()).not.toContain(t("missions.board.blockedDetails"));
    } finally { ui.unmount(); }
  });

  it("관제에서 응답 대기 할 일에 연결된 결정이 열려 있을 때만 답변 경로를 안내한다", async () => {
    const mission = fakeMission({ state: "running", revision: "5", open_decision_count: 1 });
    const waiting = fakeTask(mission.id, "awaiting_input", { title: "배포 범위 선택" });
    const task = { kind: "task", value: waiting };
    const decision = fakeDecision(mission.id, { affected_task_ids: [waiting.id] });
    const snapshot = vi.fn().mockResolvedValue({ entities: [task, { kind: "decision", value: decision }], next_cursor: null });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const hint = t("missions.fleet.awaitingInput", { task: waiting.title, action: t("missions.board.decide") });
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      snapshot.mockResolvedValue({ entities: [task, { kind: "decision", value: { ...decision, state: "answered" } }], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", open_decision_count: 0 }]));
      await flushAsync();
      expect(card().textContent).toContain(t("missions.board.attention") + " 1");
      expect(card().textContent).not.toContain(hint);
    } finally { ui.unmount(); }
  });

  it("관제에서 실행 중인 선행 작업을 기다리는 planned 할 일을 구분하고 ready 전환 후 안내를 지운다", async () => {
    const mission = fakeMission({ state: "running", revision: "5" });
    const parent = fakeTask(mission.id, "running", { title: "API 구현" });
    const child = fakeTask(mission.id, "planned", { title: "통합 검사", depends_on: [parent.id] });
    const run = fakeRun(mission.id, parent, "running");
    const snapshot = vi.fn().mockResolvedValue({ entities: [
      { kind: "task", value: child }, { kind: "task", value: parent }, { kind: "run", value: run },
    ], next_cursor: null });
    installListClient([mission], [], {
      missionSnapshot: snapshot,
      missionActivity: async () => ({ body_ref: null, next_offset: "0", complete: false }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const hint = t("missions.fleet.waitingDependency", {
        task: child.title, parent: parent.title, section: t("missions.board.requires"),
      });
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      expect(card().textContent).not.toContain(t("missions.fleet.plannedTask", {
        task: child.title, section: t("missions.board.waiting"),
      }));
      expect(card().textContent).not.toContain(t("missions.fleet.waitingTasks"));
      snapshot.mockResolvedValue({ entities: [
        { kind: "task", value: { ...child, state: "ready" } },
        { kind: "task", value: { ...parent, state: "succeeded" } },
      ], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(card().textContent).not.toContain(hint);
      expect(card().textContent).toContain(t("missions.fleet.waitingTasks"));
    } finally { ui.unmount(); }
  });

  it("실행 중 미션 중 일반 대기 건수를 구분하고 필터와 결정 요청에 맞춰 페이지 요약을 갱신한다", async () => {
    const running = fakeMission({ title: "구현 중" });
    const waiting = fakeMission({ title: "배포 준비", revision: "5" });
    const failed = fakeMission({ title: "검증 실패", state: "failed" });
    const active = fakeTask(running.id, "running");
    const ready = fakeTask(waiting.id, "ready");
    installListClient([running, waiting, failed], [], {
      missionSnapshot: async ({ mission_id }: { mission_id: string }) => ({
        entities: mission_id === running.id ? [
          { kind: "task", value: active }, { kind: "run", value: fakeRun(running.id, active, "running") },
        ] : mission_id === waiting.id ? [{ kind: "task", value: ready }] : [],
        next_cursor: null,
      }),
      missionActivity: async () => ({ body_ref: null, next_offset: "0", complete: false }),
    });
    openMissionFleet();
    const ui = renderUi(<StrictMode><MissionList onClose={vi.fn()} /></StrictMode>);
    const summary = () => ui.container.querySelector('[data-testid="fleet-page-summary"][role="status"]');
    const card = (id: string) => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`)!.textContent;
    try {
      await flushAsync();
      expect(summary()?.textContent).toBe(t("missions.fleet.pageSummary", { running: 2, waiting: 1, failed: 1 }));
      expect(card(running.id)).toContain(t("missions.team.liveCount", { count: 1 }));
      expect(card(running.id)).not.toContain(t("missions.fleet.waitingTasks"));
      expect(card(waiting.id)).toContain(t("missions.fleet.waitingTasks"));
      expect(card(failed.id)).toContain(t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") }));
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      expect(summary()?.textContent).toBe(t("missions.fleet.pageSummary", { running: 2, waiting: 1, failed: 0 }));
      act(() => upsertMissionSummaries([{ ...waiting, revision: "6", open_decision_count: 1 }]));
      await flushAsync();
      expect(summary()).toBeNull();
      expect(card(waiting.id)).toContain(t("missions.fleet.openDecision", { action: t("missions.banner.open") }));
    } finally { ui.unmount(); }
  });

  it.each(["ready", "planned"] as const)("관제에서 활성 실행 유무에 따라 %s인 할 일의 확인 경로를 구분한다", async state => {
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, state, { title: "배포 파일 검사" });
    const snapshot = vi.fn().mockResolvedValue({ entities: [{ kind: "task", value: task }], next_cursor: null });
    installListClient([mission], [], {
      missionSnapshot: snapshot,
      missionActivity: async () => ({ body_ref: null, next_offset: "0", complete: false }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const hint = t("missions.fleet.waitingTasks");
      expect(card().textContent).toContain(t("missions.board.waiting") + " 1");
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", open_decision_count: 1 }]));
      await flushAsync();
      expect(card().textContent).not.toContain(hint);
      const active = fakeTask(mission.id, "running");
      snapshot.mockResolvedValue({ entities: [
        { kind: "task", value: task }, { kind: "task", value: active },
        { kind: "run", value: fakeRun(mission.id, active, "running") },
      ], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
      await flushAsync();
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 1 }));
      expect(card().textContent).not.toContain(hint);
      const readyHint = t("missions.fleet.readyTask", { task: task.title, section: t("missions.board.waiting") });
      const plannedHint = t("missions.fleet.plannedTask", { task: task.title, section: t("missions.board.waiting") });
      const description = document.getElementById(card().getAttribute("aria-describedby")!)?.textContent;
      expect(description).toContain(state === "ready" ? readyHint : plannedHint);
      expect(description).not.toContain(state === "ready" ? plannedHint : readyHint);
    } finally { ui.unmount(); }
  });

  it("관제에서 첫 계획의 할 일이 없을 때만 Lead 대화를 안내한다", async () => {
    const mission = fakeMission({ state: "running", phase: "planning", plan_revision: 0, revision: "5" });
    const page = { mission_id: mission.id, snapshot_id: "first", revision: "5", at_seq: "5",
      expires_at: mission.created_at, next_cursor: null };
    const snapshot = vi.fn().mockResolvedValue({ ...page, entities: [] });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const lead = t("missions.workspace.lead");
      const hint = t("missions.fleet.firstPlan", { lead });
      await flushAsync();
      expect(hint).toContain(lead);
      expect(card().textContent).not.toContain(t("missions.detail.noTasks", { lead }));
      expect(card().textContent).toContain(t("missions.missionState.running"));
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      const task = fakeTask(mission.id, "ready", { kind: "plan", role: "lead" });
      snapshot.mockResolvedValue({ ...page, revision: "6", at_seq: "6", entities: [{ kind: "task", value: task }] });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(card().textContent).not.toContain(hint);
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
    } finally { ui.unmount(); }
  });

  it("같은 관제 카드의 상태가 갱신되면 첫 계획 대기와 실패 안내가 서로 남지 않는다", async () => {
    const mission = fakeMission({ state: "running", phase: "planning", plan_revision: 0, revision: "5" });
    installListClient([mission], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const description = () => {
      const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
      return document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
    };
    const waiting = t("missions.fleet.firstPlan", { lead: t("missions.workspace.lead") });
    const failure = t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") });
    try {
      await flushAsync();
      expect(description()).toContain(waiting);
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", state: "failed", failure_code: null }]));
      await flushAsync();
      expect(description()).not.toContain(waiting);
      expect(description()).toContain(failure);
      expect(description()).toContain(t("missions.outcome.failedNoCode"));

      // 실패한 작업을 재실행하지 않고 더 높은 버전으로 상태가 정정된 경우를 모의한다.
      act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
      await flushAsync();
      expect(description()).toContain(waiting);
      expect(description()).not.toContain(failure);
      expect(description()).not.toContain(t("missions.outcome.failedNoCode"));
    } finally { ui.unmount(); }
  });

  it.each(["completed", "cancelled"] as const)("관제 카드가 %s로 갱신되면 이전 대기·실패 안내를 지운다", async state => {
    const waiting = fakeMission({ state: "running", phase: "planning", plan_revision: 0, revision: "5" });
    const failed = fakeMission({ state: "failed", phase: "done", failure_code: null, revision: "5" });
    installListClient([waiting, failed], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const description = (id: string) => {
      const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`)!;
      return document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
    };
    const plan = t("missions.fleet.firstPlan", { lead: t("missions.workspace.lead") });
    const retry = t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") });
    const history = t("missions.outcome.failedNoCode");
    try {
      await flushAsync();
      expect(description(waiting.id)).toContain(plan);
      expect(description(failed.id)).toContain(retry);
      expect(description(failed.id)).toContain(history);
      // 실패 카드에는 서버에서 종료 상태가 정정된 경우를 반영한다.
      act(() => upsertMissionSummaries([waiting, failed].map(mission => ({
        ...mission, state, phase: "done", revision: "6",
      }))));
      await flushAsync();
      for (const { id } of [waiting, failed]) {
        const current = description(id);
        expect(current).toContain(t(`missions.missionState.${state}`));
        expect(current).not.toContain(plan);
        expect(current).not.toContain(retry);
        expect(current).not.toContain(history);
      }
    } finally { ui.unmount(); }
  });

  it("관제의 단일 초안에 기본 CLI를 표시하고 실행이 시작되면 실제 CLI로 바꾼다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const primary = newBinding("codex");
    const fallback = newBinding("claude");
    const draft = fakeMission({ state: "draft", phase: "planning", revision: "5", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [fallback.id] },
      { role: "builder", primary_binding_id: primary.id, fallback_binding_ids: [fallback.id] },
    ] });
    const bindings = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [primary, fallback] });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [draft], next_cursor: null });
    const page = { mission_id: draft.id, revision: "5", at_seq: "5", snapshot_id: "draft",
      expires_at: draft.created_at, next_cursor: null };
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({ ...page, entities: [] });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${draft.id}"]`)!;
    try {
      await flushAsync();
      expect(card().textContent).toContain(t("missions.list.primaryCli", { names: "Codex" }));
      expect(card().textContent?.match(/Codex/g)).toHaveLength(1);
      expect(card().textContent).not.toContain("Claude Code");
      const startHint = t("missions.fleet.startDraft", { start: t("missions.draft.start") });
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(startHint);
      expect(card().textContent).not.toContain(t("missions.phase.planning"));
      const task = fakeTask(draft.id, "running");
      const run = fakeRun(draft.id, task, "running", { binding_snapshot: fallback });
      snapshot.mockResolvedValue({ ...page, revision: "6", at_seq: "6", snapshot_id: "live",
        entities: [{ kind: "task", value: task }, { kind: "run", value: run }] });
      act(() => upsertMissionSummaries([{ ...draft, state: "running", revision: "6" }]));
      await flushAsync();
      expect(card().textContent).toContain("CLI · Claude Code");
      expect(card().textContent).not.toContain("Codex");
      expect(card().textContent).not.toContain(startHint);
      expect(card().textContent).toContain(t("missions.phase.planning"));
      expect(bindings).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["running", "failed"] as const)("%s 목록의 기본 CLI와 관제·상세의 실제 실행 CLI를 구분하고 상세에 저장소를 표시한다", async state => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const primary = newBinding("codex");
    const fallback = newBinding(state === "running" ? "claude" : "opencode");
    const cli = state === "running" ? "Claude Code" : "OpenCode";
    const label = state === "running" ? "CLI · " + cli : t("missions.list.cliHistory", { names: cli });
    const mission = fakeMission({ state, repository_path: "/work/checkout", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: primary.id, fallback_binding_ids: [fallback.id] },
    ] });
    const task = fakeTask(mission.id, state);
    const run = fakeRun(mission.id, task, state, { binding_snapshot: fallback });
    const bindings = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [primary, fallback] });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "live",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "mission", value: mission }, { kind: "task", value: task }, { kind: "run", value: run }],
    });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    const stop = startMissionSync(client);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const row = () => ui.container.querySelector(".mission-list-open")!;
      expect(row().textContent?.match(/Codex/g)).toHaveLength(1);
      expect(row().textContent).not.toContain(cli);
      expect(bindings).toHaveBeenCalledTimes(1);
      expect(snapshot).not.toHaveBeenCalled();
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      await flushAsync();
      expect(row().textContent).toContain(label);
      expect(row().textContent).not.toContain("Codex");
      click(row());
      ui.rerender(<MissionPage missionId={mission.id} />);
      await flushAsync(4);
      const header = ui.container.querySelector(".mission-header-title")!;
      expect(header.textContent).toContain("checkout");
      expect(header.querySelector('[title="/work/checkout"]')).not.toBeNull();
      expect(header.textContent).toContain(label);
      click(ui.container.querySelector(`[data-board-task="${task.id}"] .orchestration-title`));
      expect(ui.container.querySelector(".mission-detail-meta")?.textContent).toContain(cli);
    } finally {
      ui.unmount();
      stop();
      client.dispose();
    }
  });

  it.each(["failed", "completed", "cancelled"] as const)("새 미션의 시작과 %s 알림이 한 번에 처리돼도 빈 관제에 종료 카드를 표시한다", async state => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state, revision: "3", phase: "done" });
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: "3", at_seq: "3", snapshot_id: "ended",
      expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "mission", value: mission }],
    });
    const subscribe = vi.spyOn(client.events, "subscribe");
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`);
      expect(card()).toBeNull();
      list.mockResolvedValue({ items: [mission], next_cursor: null });
      for (const latest_seq of ["2", "3"]) {
        act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq } }));
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      expect(useMissionStore.getState().missions[mission.id]?.state).toBe(state);
      expect(card()).not.toBeNull();
      expect(card()?.textContent).toContain(t(`missions.missionState.${state}`));
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("빈 관제를 연 뒤 새 미션 시작에 성공하면 변경 알림 없이 실행 카드와 건수를 표시한다", async () => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const draft = fakeMission({ state: "draft", revision: "1", goal_ref: await uploadMockText(client, "목표") });
    const running = { ...draft, state: "running" as const, revision: "2" };
    const task = fakeTask(draft.id, "running");
    let started = false;
    vi.spyOn(client.events, "subscribe").mockReturnValue({ dispose: () => {} });
    vi.spyOn(client, "missionList").mockImplementation(async () => ({
      items: started ? [running] : [], next_cursor: null,
    }));
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: draft.id, revision: started ? "2" : "1", at_seq: started ? "2" : "1",
      snapshot_id: "board", expires_at: draft.created_at, next_cursor: null,
      entities: started ? [{ kind: "mission" as const, value: running }, { kind: "task" as const, value: task }]
        : [{ kind: "mission" as const, value: draft }],
    }));
    const control = vi.spyOn(client, "missionControl").mockImplementation(async () => {
      started = true;
      return { mission_id: draft.id, revision: "2", event_seq: "2", entity_ids: [] };
    });
    const stop = startMissionSync(client);
    openMissionFleet();
    const fleet = renderUi(<MissionList onClose={vi.fn()} />);
    let detail: ReturnType<typeof renderUi> | undefined;
    try {
      await flushAsync();
      expect(fleet.container.querySelector(".mission-fleet-lanes")).toBeNull();
      useMissionUiStore.getState().patchUi(draft.id, { startRequested: true });
      detail = renderUi(<MissionPage missionId={draft.id} />);
      await flushAsync(60);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "start", mission_id: draft.id }));
      expect(useMissionStore.getState().missions[draft.id].state).toBe("running");
      expect(fleet.container.querySelector(`[data-mission-id="${draft.id}"] .mission-fleet-lanes`)?.textContent)
        .toContain(t("missions.board.running") + " 1");
      expect(fleet.container.querySelector("[data-testid=mission-list-filter-running] .mission-list-count")?.textContent).toBe("1");
    } finally {
      detail?.unmount();
      fleet.unmount();
      stop();
      client.dispose();
    }
  });

  it("이전 상세 조회가 실패해도 그 사이 도착한 실행 시작 알림을 관제 카드와 실행 상세에 반영한다", async () => {
    const { MissionAgentView } = await import("./MissionAgentView");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5", goal_ref: await uploadMockText(client, "목표") });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "starting");
    const page = (revision: string, state: typeof run.state) => ({
      mission_id: mission.id, revision, at_seq: revision, snapshot_id: revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission" as const, value: { ...mission, revision } },
        { kind: "task" as const, value: task },
        { kind: "run" as const, value: { ...run, state } },
      ],
    });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue(page("5", "starting"));
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    const subscribe = vi.spyOn(client.events, "subscribe");
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<>
      <MissionAgentView missionId={mission.id} taskId={task.id} />
      <MissionList onClose={vi.fn()} />
    </>);
    try {
      await flushAsync(4);
      const detail = () => ui.container.querySelector("[data-testid=detail-run-state]")?.textContent;
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")?.textContent;
      expect(detail()).toBe(t("missions.runState.starting"));
      expect(card()).toContain(t("missions.runState.starting"));
      let fail!: (error: Error) => void;
      snapshot.mockClear().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
        .mockResolvedValue(page("7", "running"));
      for (const latest_seq of ["6", "7", "7"]) {
        act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq } }));
      }
      expect(snapshot).toHaveBeenCalledTimes(1);
      act(() => fail(new Error("timeout")));
      await flushAsync(4);
      expect(detail()).toBe(t("missions.runState.running"));
      expect(card()).not.toContain(t("missions.runState.starting"));
      expect(card()).toContain(t("missions.runState.running") + " · " + task.title);
      expect(snapshot).toHaveBeenCalledTimes(3); // 실패한 조회, 상세 갱신, 카드 갱신
    } finally {
      ui.unmount();
      stop();
      client.dispose();
    }
  });

  it.each([
    ["completed", ["6", "7"]],
    ["failed", ["6", "7"]],
    ["completed", ["7"]],
  ] as const)("요약 조회가 실패해도 %s 전환을 관제에 반영한다 (알림 %j)", async (state, hints) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: "5", at_seq: "5", snapshot_id: "live",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    const subscribe = vi.spyOn(client.events, "subscribe");
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 1 }));
      let rejectRead!: (error: Error) => void;
      list.mockClear().mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject; }))
        .mockResolvedValue({ items: [{ ...mission, revision: "7", state, phase: "done" }], next_cursor: null });
      const terminal = state === "completed" ? "succeeded" : "failed";
      snapshot.mockResolvedValue({
        mission_id: mission.id, revision: "7", at_seq: "7", snapshot_id: "terminal",
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "task", value: { ...task, state: terminal } }, { kind: "run", value: { ...run, state: terminal } }],
      });
      for (const latest_seq of hints) {
        act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq } }));
        await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      }
      expect(list).toHaveBeenCalledTimes(1);
      await act(async () => { rejectRead(new Error("timeout")); });
      if (hints.length === 1) {
        expect(list).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      }
      expect(list).toHaveBeenCalledTimes(2);
      expect(card().textContent).toContain(t(`missions.missionState.${state}`));
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      expect(card().textContent).toContain(t(state === "completed" ? "missions.board.finished" : "missions.board.attention") + " 1");
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("새로고침과 재접속 때 여러 페이지의 실행 로그를 다음 폴링 전에 복원한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    // 보존 한도(1MiB) 가까이 쌓이고 한글 문자가 64KiB 경계에 걸리면 17번째 페이지에 최신 출력이 온다.
    const first = await uploadMockText(client, "x".repeat(65534) + "\n");
    const full = await uploadMockText(client, "한" + "x".repeat(65531) + "\n");
    const latest = await uploadMockText(client, "최신 출력\n");
    const pages = [first, ...Array.from({ length: 15 }, () => full), latest];
    const offsets = pages.map((_, i) => String(i * Number(first.bytes)));
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "snapshot",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    const activity = vi.spyOn(client, "missionActivity").mockImplementation(async ({ after_offset }) => {
      const body = pages[offsets.indexOf(after_offset)] ?? null;
      return { body_ref: body, next_offset: String(Number(after_offset) + Number(body?.bytes ?? 0)), complete: false };
    });
    vi.useFakeTimers();
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      const checkOutput = async () => {
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
        expect(card.textContent).toContain(t("missions.missionState.running"));
        expect(card.textContent).toContain(t("missions.team.liveCount", { count: 1 }));
        expect(card.querySelector(".mission-fleet-output")?.textContent).toBe("최신 출력");
        expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(offsets);
        activity.mockClear();
      };
      await checkOutput();
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
      await checkOutput();
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      await checkOutput();
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
  ] as const)("개별 요청 중인 미션을 일괄 %s 건수와 대상 안내, 요청에서 제외한다", async (action, state, other) => {
    const busy = fakeMission({ title: "처리 중", state });
    const ready = fakeMission({ title: "배포 확인", state });
    const opposite = fakeMission({ title: "다른 상태", state: other });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      await pending;
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    installListClient([busy, ready, opposite, fakeMission({ state: "pausing" })], [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(`[data-mission-id="${busy.id}"] .mission-list-toggle`));
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      const button = ui.container.querySelector<HTMLButtonElement>(`[data-testid="fleet-${action}"]`)!;
      expect(button.disabled).toBe(false);
      expect(button.textContent).toBe(t("missions.fleet.pageControl", { action: t(`missions.control.${action}`), count: 1 }));
      expect(button.getAttribute("aria-description")).toContain(ready.title);
      expect(button.getAttribute("aria-description")).not.toContain(busy.title);
      const name = button.textContent;
      click(button);
      expect(button.disabled).toBe(true);
      expect(button.textContent).toBe(name);
      expect(button.getAttribute("aria-description")).toContain(ready.title);
      expect(button.getAttribute("aria-description")).not.toContain(busy.title);
      expect(control.mock.calls.map(([p]) => [p.mission_id, p.action])).toEqual([[busy.id, action], [ready.id, action]]);
    } finally {
      await act(async () => finish());
      ui.unmount();
    }
  });

  it.each([
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
  ] as const)("관제 현재 페이지에서만 일괄 %s하고 일부 실패와 변경된 상태를 표시한다", async (action, state, next) => {
    const missions = Array.from({ length: 8 }, (_, i) => fakeMission({
      title: `작업 ${i}`, state: i === 0 ? next : state,
    }));
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (mission_id === missions[1].id && failOnce) {
        failOnce = false;
        throw new RpcClientError("INTERNAL", "failed");
      }
      fake.lists.active = fake.lists.active.map(m => m.id === mission_id ? { ...m, state: next, revision: "6" } : m);
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    let failOnce = true;
    const fake = installListClient(missions, [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector("select")!, "title");
      const button = ui.container.querySelector<HTMLButtonElement>(`[data-testid="fleet-${action}"]`)!;
      expect(button.textContent).toContain("5");
      const summary = () => ui.container.querySelector('[data-testid="fleet-control-result"][role="status"]')?.textContent;
      const label = t(`missions.control.${action}`);
      click(button);
      expect(button.disabled).toBe(true);
      expect(summary()).toBe(t("missions.fleet.controlPending", { action: label, count: 5 }));
      await flushAsync(4);
      expect(control.mock.calls.map(([p]) => p)).toMatchObject(missions.slice(1, 6).map(m => ({
        mission_id: m.id, expected_revision: m.revision, action,
      })));
      expect(fake.listCalls).toHaveLength(2);
      const card = (i: number) => ui.container.querySelector(`[data-mission-id="${missions[i].id}"]`)?.textContent;
      expect(card(1)).toContain(t(`missions.missionState.${state}`));
      expect(card(2)).toContain(t(`missions.missionState.${next}`));
      const alert = ui.container.querySelector('[role="alert"]')?.textContent;
      expect(alert).toContain(missions[1].title);
      expect(alert).toContain(t("missions.error.code.internal"));
      expect(summary()).toBe(t("missions.fleet.controlResult", { action: label, succeeded: 4, failed: 1 }));
      click(button);
      expect(summary()).toBe(t("missions.fleet.controlPending", { action: label, count: 1 }));
      await flushAsync(4);
      expect(control).toHaveBeenCalledTimes(6);
      expect(control.mock.calls[5][0].mission_id).toBe(missions[1].id);
      expect(card(1)).toContain(t(`missions.missionState.${next}`));
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(summary()).toBe(t("missions.fleet.controlResult", { action: label, succeeded: 1, failed: 0 }));
    } finally {
      ui.unmount();
    }
  });

  it.each([
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
  ] as const)("관제 일괄 %s 실패 후 같은 제목의 미션 중 선택한 한 건만 재시도한다", async (action, state, next) => {
    const missions = [fakeMission({ title: "배포", state }), fakeMission({ title: "배포", state })];
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (fail) throw new RpcClientError("INTERNAL", "failed");
      fake.lists.active = fake.lists.active.map(m => m.id === mission_id ? { ...m, state: next, revision: "6" } : m);
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    let fail = true;
    const fake = installListClient(missions, [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector<HTMLButtonElement>(`[data-testid="fleet-${action}"]`)!);
      await flushAsync(4);
      const retry = (id: string) => Array.from(ui.container.querySelectorAll<HTMLButtonElement>('[role="alert"] button'))
        .find(button => button.getAttribute("aria-label") === `${t("missions.error.action.retry")} · 배포 · ${id} · ${t(`missions.control.${action}`)}`);
      expect(retry(missions[0].id)).toBeDefined();
      fail = false;
      control.mockClear();
      const target = missions[1];
      click(retry(target.id)!);
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(target.id);
      await flushAsync(4);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0]).toMatchObject({ mission_id: target.id, action, expected_revision: target.revision });
      expect(retry(target.id)).toBeUndefined();
      expect(retry(missions[0].id)).toBeDefined();
      expect(ui.container.querySelector(`[data-mission-id="${target.id}"]`)?.textContent).toContain(t(`missions.missionState.${next}`));
    } finally {
      ui.unmount();
    }
  });

  it("관제에서 연결 끊김을 알리고 재접속하면 안내를 지우고 카드 상태를 자동 갱신한다", async () => {
    const mission = fakeMission({ state: "running" });
    const fake = installListClient([mission], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")?.textContent;
      await flushAsync();
      expect(card()).toContain(t("missions.missionState.running"));
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.fleet.disconnected"));
      expect(card()).toContain(t("missions.missionState.running"));
      fake.lists.active = [{ ...mission, state: "paused", revision: String(Number(mission.revision) + 1) }];
      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(t("missions.fleet.disconnected"));
      expect(card()).toContain(t("missions.missionState.paused"));
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("재접속 후 같은 버전의 카드도 초기 조회 실패에서 복구하고 보관함은 읽지 않는다", async () => {
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running");
    const snapshot = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "fresh",
      expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "task", value: task }],
    });
    const fake = installListClient([mission], [], { missionSnapshot: snapshot });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.fleet.error"));
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(t("missions.fleet.error"));
      expect(ui.container.querySelector(".mission-fleet-lanes")?.textContent).toContain(t("missions.board.running") + " 1");
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(fake.listCalls.map(call => call.archived)).toEqual([false, false]);
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it.each([
    ["pause", "running", "running"],
    ["pause", "running", "pausing"],
    ["pause", "running", "paused"],
    ["resume", "paused", "paused"],
    ["resume", "paused", "running"],
  ] as const)("%s 응답 실패 후 알림 없이 관제와 상세를 서버 상태로 맞춘다 (%s → %s)", async (action, initial, next) => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: initial, revision: "5" });
    let current = mission;
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, revision: current.revision, at_seq: current.revision, snapshot_id: current.revision,
      expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "mission" as const, value: current }],
    }));
    const control = vi.spyOn(client, "missionControl").mockImplementation(async () => {
      if (next !== initial) current = { ...mission, state: next, revision: "6" };
      throw new RpcClientError("INTERNAL", "control failed");
    });
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<><MissionPage missionId={mission.id} /><MissionList onClose={vi.fn()} /></>);
    const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`);
    try {
      await flushAsync();
      expect(card()?.textContent).toContain(`${t(`missions.missionState.${initial}`)} · `);
      click(ui.container.querySelector('[data-testid="mission-quick-toggle"]'));
      await flushAsync(4);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, action, expected_revision: "5" }));
      const label = t(`missions.missionState.${next}`);
      expect(card()?.textContent).toContain(`${label} · `);
      expect(ui.container.querySelector(".mission-header .mission-state")?.textContent).toBe(label);
      const alert = ui.container.querySelector('.mission-control-error [role="alert"]');
      if (initial === next) {
        expect(alert?.textContent).toContain(t(`missions.control.${action}`));
        expect(alert?.textContent).toContain(t("missions.error.code.internal"));
        expect(alert?.querySelector<HTMLButtonElement>('[data-action="retry"]')?.disabled).toBe(false);
      } else {
        expect(alert).toBeNull();
      }
    } finally {
      ui.unmount();
      stop();
      client.dispose();
    }
  });

  it.each([
    ["성공", "stopping"],
    ["성공", "cancelled"],
    ["실패", "running"],
    ["실패", "stopping"],
    ["실패", "cancelled"],
  ] as const)("중단 응답 %s 시 변경 알림 없이도 서버의 %s 상태를 관제와 상세에 반영한다", async (response, state) => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const other = fakeMission({ title: mission.title, repository_path: mission.repository_path, repository_id: mission.repository_id });
    let current = mission;
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [other, mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockImplementation(async ({ mission_id }) => {
      const value = mission_id === other.id ? other : current;
      return {
        mission_id, revision: value.revision, at_seq: value.revision, snapshot_id: value.revision,
        expires_at: value.created_at, next_cursor: null, entities: [{ kind: "mission" as const, value }],
      };
    });
    const control = vi.spyOn(client, "missionControl").mockImplementation(async () => {
      if (state !== "running") current = { ...mission, state, revision: "6" };
      if (response === "실패") throw new RpcClientError("INTERNAL", "cancel reply lost");
      return { mission_id: mission.id, revision: current.revision, event_seq: current.revision, entity_ids: [] };
    });
    const stop = startMissionSync(client);
    const page = renderUi(<></>);
    openMissionFleet();
    const fleet = renderUi(<MissionList onClose={vi.fn()} />);
    const card = (id = mission.id) => fleet.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`);
    const find = (id: string) => page.container.querySelector(`[data-testid="${id}"]`);
    try {
      await flushAsync();
      expect(card()?.textContent).toContain(t("missions.missionState.running"));
      expect(card()?.textContent).toContain(mission.id);
      click(card());
      const store = useWorkbenchStore.getState();
      const tab = store.tabs.find(item => item.id === store.activeTabId);
      if (tab?.kind !== "mission") throw new Error("mission tab missing");
      expect(tab.missionId).toBe(mission.id);
      page.rerender(<MissionPage missionId={tab.missionId} />);
      await flushAsync();
      click(find("mission-quick-stop"));
      expect(find("mission-cancel-confirm")?.textContent).toContain(mission.id);
      expect(control).not.toHaveBeenCalled();
      click(find("mission-cancel-ok"));
      const header = page.container.querySelector(".mission-header-title")!;
      expect(header.textContent).toContain(t("missions.control.cancelPending"));
      expect(header.textContent).toContain(mission.id);
      await flushAsync(4);
      expect(header.textContent).not.toContain(t("missions.control.cancelPending"));
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, action: "cancel" }));
      const label = t(`missions.missionState.${state}`);
      expect(card()?.textContent).toContain(label);
      expect(page.container.querySelector(".mission-state")?.textContent).toBe(label);
      expect(Boolean(find("mission-control-error"))).toBe(state === "running");
      expect(Boolean(find("mission-quick-stop"))).toBe(state === "running");
      if (state === "running") {
        const alert = find("mission-control-error")!.querySelector('[role="alert"]')!;
        expect(alert.textContent).toContain(t("missions.control.cancelFailed"));
        expect(alert.textContent).toContain(mission.id);
        expect(alert.textContent).toContain(t("missions.error.code.internal"));
        click(alert.querySelector('[data-action="retry"]'));
        expect(find("mission-cancel-confirm")?.textContent).toContain(mission.id);
        expect(control).toHaveBeenCalledTimes(1);
        control.mockImplementationOnce(async () => {
          current = { ...mission, state: "cancelled", revision: "6" };
          return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
        });
        click(find("mission-cancel-ok"));
        await flushAsync(4);
        expect(control).toHaveBeenCalledTimes(2);
        expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
          mission_id: mission.id, action: "cancel", expected_revision: mission.revision,
        }));
        expect(card()?.textContent).toContain(t("missions.missionState.cancelled"));
        expect(page.container.querySelector(".mission-state")?.textContent).toBe(t("missions.missionState.cancelled"));
        expect(find("mission-control-error")).toBeNull();
        expect(find("mission-quick-stop")).toBeNull();
      }
      expect(card(other.id)?.textContent).toContain(t("missions.missionState.running"));
    } finally {
      fleet.unmount();
      page.unmount();
      stop();
      client.dispose();
    }
  });

  it.each(["running", "failed"] as const)("%s 카드에서 보드와 상세를 열고 미션 상태에 맞는 제어만 보낸다", async state => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state, revision: "5", repository_path: "/work/project/repo" });
    let task = fakeTask(mission.id, "failed", { active_run_id: null });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    let current = mission;
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, revision: current.revision, at_seq: current.revision, snapshot_id: "snapshot",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "mission" as const, value: current }, { kind: "task" as const, value: task }],
    }));
    const control = vi.spyOn(client, "missionControl").mockImplementation(async ({ action }) => {
      const revision = String(Number(current.revision) + 1);
      current = action === "cancel" ? { ...current, revision, state: "cancelled" }
        : { ...current, revision, archived_at: mission.updated_at };
      return { mission_id: mission.id, revision, event_seq: revision, entity_ids: [] };
    });
    const taskControl = vi.spyOn(client, "missionTaskControl").mockImplementation(async ({ action }) => {
      const revision = String(Number(current.revision) + 1);
      task = { ...task, state: action === "retry" ? "ready" : "cancelled" };
      current = { ...current, revision };
      return { mission_id: mission.id, revision, event_seq: revision, entity_ids: [] };
    });
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    let fleet: ReturnType<typeof renderUi> | undefined;
    const find = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    try {
      await flushAsync();
      click(find(`mission-list-filter-${state}`));
      click(ui.container.querySelector(".mission-fleet-grid button"));
      const store = useWorkbenchStore.getState();
      const tab = store.tabs.find(item => item.id === store.activeTabId);
      if (tab?.kind !== "mission") throw new Error("mission tab missing");
      expect(tab.missionId).toBe(mission.id);
      ui.rerender(<MissionPage missionId={tab.missionId} />);
      await flushAsync();
      click(ui.container.querySelector(`[data-board-task="${task.id}"] .orchestration-title`));
      expect(find("task-retry")?.disabled).toBe(state === "failed");
      // 변경 알림 없이 응답만으로 이미 열린 관제 카드와 상세가 함께 갱신돼야 한다.
      act(() => openMissionFleet());
      fleet = renderUi(<MissionList onClose={vi.fn()} />);
      await flushAsync();
      const card = () => fleet?.container.querySelector(`[data-mission-id="${mission.id}"] .mission-fleet-lanes`);
      expect(card()?.querySelector(".mission-list-decisions b")?.textContent).toBe("1");
      const taskStatus = () => ui.container.querySelector('.mission-task-actions [role="status"]')?.textContent;
      if (state === "running") {
        click(find("task-retry"));
        expect(taskStatus()).toBe(t("missions.detail.retryPending"));
        expect(find("task-retry")?.disabled).toBe(true);
        await flushAsync();
        expect(taskStatus()).toBeFalsy();
        expect(taskControl).toHaveBeenCalledWith(expect.objectContaining({
          mission_id: mission.id, task_id: task.id, action: "retry", expected_revision: "5",
        }));
        expect(find("task-retry")).toBeNull();
        expect(card()).not.toBeNull();
        expect(card()?.querySelector(".mission-list-decisions")).toBeNull();
        expect(card()?.textContent).toContain(t("missions.board.waiting") + " 1");
        click(find("task-cancel"));
        click(find("task-cancel-confirm")?.querySelector("button.danger") ?? null);
        expect(taskStatus()).toBe(t("missions.detail.cancelPending"));
        await flushAsync();
        expect(taskStatus()).toBeFalsy();
        expect(taskControl).toHaveBeenLastCalledWith(expect.objectContaining({
          mission_id: mission.id, task_id: task.id, action: "cancel", expected_revision: "6",
        }));
        expect(find("task-cancel")).toBeNull();
        expect(card()?.textContent).toContain(t("missions.board.finished") + " 1");
        click(find("mission-quick-stop"));
        const dialog = find("mission-cancel-confirm")!;
        const description = dialog.querySelector(`[id="${dialog.getAttribute("aria-describedby")}"]`);
        expect(description?.textContent).toContain(mission.title);
        expect(description?.textContent).toContain(mission.repository_path);
        expect(description?.textContent).toContain(t("missions.control.cancelBody", { runs: 0 }));
      } else {
        expect(find("task-cancel")).toBeNull();
        expect(find("mission-quick-stop")).toBeNull();
        expect(taskControl).not.toHaveBeenCalled();
        click(find("mission-archive"));
      }
      expect(control).not.toHaveBeenCalled();
      const action = state === "running" ? "cancel" : "archive";
      click(find(`mission-${action}-ok`));
      const pending = t(`missions.control.${action}Pending`);
      expect(find(`mission-${action}-confirm`)).toBeNull();
      expect(ui.container.querySelector(".mission-header-title")?.textContent).toContain(pending);
      if (action === "cancel") expect(document.activeElement).toBe(ui.container.querySelector(".mission-state"));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(pending);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({
        mission_id: mission.id, action, expected_revision: state === "running" ? "7" : "5",
      }));
      if (state === "running") {
        expect(ui.container.querySelector(".mission-state.state-cancelled")).not.toBeNull();
        expect(find("mission-quick-stop")).toBeNull();
      } else {
        expect(useWorkbenchStore.getState().tabs.some(item => item.id === tab.id)).toBe(false);
      }
      expect(card()).toBeNull();
    } finally {
      fleet?.unmount();
      ui.unmount();
      dismissArchiveUndoToast();
      await flushAsync(1);
      stop();
      client.dispose();
    }
  });

  it("보관함에서 관제로 전환하면 검색창에 초점이 돌아오는 순간 전체 필터의 검색 결과를 설명한다", async () => {
    installListClient([fakeMission({ title: "결제 연동" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "결제");
      const toggle = ui.container.querySelector<HTMLButtonElement>("[data-testid=toggle-fleet]")!;
      toggle.focus();
      const onFocus = vi.fn(() => search.getAttribute("aria-describedby")?.split(" ")
        .map(id => document.getElementById(id)?.textContent));
      search.addEventListener("focus", onFocus, { once: true });
      click(toggle);
      expect(document.activeElement).toBe(search);
      expect(onFocus).toHaveReturnedWith(["결제 · 검색 결과 1개", t("missions.list.keyboardHint")]);
    } finally { ui.unmount(); }
  });

  it("보관함을 본 뒤에도 보관된 실패는 제외하고 관리 화면에서 돌아오면 실패 필터를 복원한다", async () => {
    const failed = fakeMission({ state: "failed" });
    const archived = fakeMission({ state: "failed", archived_at: "2026-09-13T03:00:00Z" });
    installListClient([failed, fakeMission({ state: "completed" })], [archived], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    const list = <MissionList onClose={useWorkbenchStore.getState().closeModal} />;
    const ui = renderUi(list);
    const failedFilter = () => ui.container.querySelector('[data-testid="mission-list-filter-failed"]')!;
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(failedFilter().querySelector(".mission-list-count")?.textContent).toBe("1");
      click(failedFilter());
      click(ui.container.querySelector(".mission-fleet-grid button"));
      expect(useMissionUiStore.getState().perMission[failed.id]?.rightPane).toBe("board");
      ui.rerender(<div />);
      openMissionFleet();
      ui.rerender(list);
      await flushAsync();
      expect(failedFilter().getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelectorAll(".mission-fleet-grid button")).toHaveLength(1);
      expect(ui.container.querySelector(".mission-fleet-grid button")?.getAttribute("data-mission-id")).toBe(failed.id);
    } finally { ui.unmount(); }
  });

  it("관제에서 선택한 필터를 다시 활성화하면 초점과 페이지를 유지하고 다른 필터만 첫 페이지로 이동한다", async () => {
    const missions = Array.from({ length: 7 }, () => fakeMission({ state: "running" }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const filter = (key: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid=mission-list-filter-${key}]`)!;
    const selected = () => [...ui.container.querySelectorAll('.mission-list-filter[aria-pressed="true"]')];
    const page = () => ui.container.querySelector(".mission-fleet-pages [role=status]")?.textContent;
    try {
      await flushAsync();
      click(filter("running"));
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      expect(page()).toBe("2 / 2");
      const running = filter("running");
      running.focus();
      click(running);
      expect(document.activeElement).toBe(running);
      expect(selected()).toEqual([running]);
      expect(page()).toBe("2 / 2");
      filter("all").focus();
      click(filter("all"));
      expect(selected()).toEqual([filter("all")]);
      expect(page()).toBe("1 / 2");
    } finally { ui.unmount(); }
  });

  it("관제 검색어 앞부분을 지워도 결과가 같으면 500건의 상태를 다시 집계하지 않는다", async () => {
    let reads = 0;
    let pathReads = 0;
    const missions = Array.from({ length: 500 }, (_, i) => ({
      ...fakeMission({ id: `deploy-${i}`, title: "배포 검토" }),
      get repository_path() { pathReads++; return `/work/repo-${i}`; },
      get state() {
        reads++;
        return "running" as const;
      },
    }));
    installListClient([...missions, fakeMission({ title: "설계 검증", state: "running" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const count = () => ui.container.querySelector("[data-testid=mission-list-filter-running] .mission-list-count")?.textContent;
      setValue(search, "배포 검토");
      expect(count()).toBe("500");
      pathReads = 0;
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      expect(ui.container.querySelector(".mission-fleet-pages [role=status]")?.textContent).toMatch(/^2 /);
      // 페이지의 6건만 카드 이름·저장소 표시·일괄 조작 설명에서 각각 한 번 읽는다.
      const pageReads = 6 * 3;
      expect(pathReads).toBe(pageReads);
      pathReads = 0;
      reads = 0;
      setValue(search, "검토");
      expect(pathReads).toBe(pageReads);
      expect(reads).toBeLessThan(500);
      expect(count()).toBe("500");
      setValue(search, "검");
      expect(count()).toBe("501");
    } finally { ui.unmount(); }
  });

  it("관제 상태 필터를 다시 선택하면 500건의 저장소 이름을 다시 비교하지 않는다", async () => {
    let reads = 0;
    const missions = Array.from({ length: 500 }, (_, i) => ({
      ...fakeMission({ id: String(i), title: "배포", state: i % 2 ? "running" : "failed" }),
      get repository_path() { reads++; return `/work/repo-${i}`; },
    }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const select = (filter: string) => click(ui.container.querySelector(`[data-testid=mission-list-filter-${filter}]`)!);
    try {
      await flushAsync();
      select("running");
      select("failed");
      reads = 0;
      select("all");
      select("running");
      select("failed");
      // 각 전환에서 현재 페이지 6건의 이름·저장소·일괄 조작 설명만 읽는다.
      expect(reads).toBeLessThanOrEqual(3 * 6 * 3);
      const cards = ui.container.querySelectorAll(".mission-fleet-grid .mission-list-open");
      expect(cards).toHaveLength(6);
      for (const card of cards) expect(Number(card.getAttribute("data-mission-id")) % 2).toBe(0);
      const first = missions[Number(cards[0].getAttribute("data-mission-id"))];
      const second = missions[Number(cards[1].getAttribute("data-mission-id"))];
      expect(cards[0].textContent).not.toContain("ID · ");
      act(() => upsertMissionSummaries([{ ...second, repository_path: first.repository_path, revision: "6" }]));
      expect(cards[0].textContent).toContain(`ID · ${first.id}`);
    } finally { ui.unmount(); }
  });

  it("결정·확정 대기를 포함한 일시정지 미션을 모아 보고 현재 페이지의 미션만 재개한다", async () => {
    const paused = Array.from({ length: 7 }, (_, i) => fakeMission({
      title: `작업 ${i}`, state: "paused", revision: "5",
      open_decision_count: i === 0 ? 1 : 0, phase: i === 1 ? "awaiting_acceptance" : "planning",
    }));
    const running = fakeMission({ state: "running" });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      fake.lists.active = fake.lists.active.map(m => m.id === mission_id ? { ...m, state: "running", revision: "6" } : m);
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const fake = installListClient([running, ...paused], [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const filter = (state: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid=mission-list-filter-${state}]`)!;
    const cards = () => [...ui.container.querySelectorAll(".mission-fleet-grid button")].map(card => card.getAttribute("data-mission-id"));
    try {
      await flushAsync();
      setValue(ui.container.querySelector("select")!, "title");
      expect(filter("paused")?.textContent).toBe(t("missions.missionState.paused") + "7");
      click(filter("paused"));
      expect(cards()).toEqual(paused.slice(0, 6).map(m => m.id));
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      expect(cards()).toEqual([paused[6].id]);
      click(ui.container.querySelector("[data-testid=fleet-resume]"));
      await flushAsync(4);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: paused[6].id, action: "resume" }));
      expect(filter("paused").querySelector(".mission-list-count")?.textContent).toBe("6");
      expect(filter("running").querySelector(".mission-list-count")?.textContent).toBe("2");
      expect(cards()).toEqual(paused.slice(0, 6).map(m => m.id));
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(filter("paused")).toBeNull();
      expect(filter("all").getAttribute("aria-pressed")).toBe("true");
    } finally { ui.unmount(); }
  });

  it("관제 조치 필요는 결정·확정·실패를 한 번씩 모으고 해결되면 카드와 건수를 갱신한다", async () => {
    const decision = fakeMission({ state: "running", phase: "awaiting_acceptance", open_decision_count: 2, revision: "5" });
    const acceptance = fakeMission({ state: "running", phase: "awaiting_acceptance", open_decision_count: 0 });
    const failed = fakeMission({ state: "failed", open_decision_count: 1 });
    const others = Array.from({ length: 7 }, () => fakeMission({ state: "running", phase: "planning", open_decision_count: 0 }));
    installListClient([...others, decision, acceptance, failed, fakeMission({ state: "completed" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector('[data-testid="mission-list-filter-attention"]')!;
      expect(filter.textContent).toBe(t("missions.fleet.attention") + "3");
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      click(filter);
      const cards = () => ui.container.querySelectorAll(".mission-fleet-grid button");
      const reason = (id: string) => ui.container.querySelector(`[data-mission-id="${id}"] [data-attention]`);
      expect(cards()).toHaveLength(3);
      expect(reason(decision.id)?.textContent).toContain(t("missions.list.group.decision"));
      expect(reason(acceptance.id)?.getAttribute("data-attention")).toBe("acceptance");
      expect(reason(failed.id)?.textContent).toContain(t("missions.missionState.failed"));
      act(() => upsertMissionSummaries([{ ...decision, revision: "6", open_decision_count: 0 }]));
      expect(reason(decision.id)?.getAttribute("data-attention")).toBe("acceptance");
      act(() => upsertMissionSummaries([{ ...decision, revision: "7", state: "completed", open_decision_count: 0 }]));
      expect(cards()).toHaveLength(2);
      expect(filter.querySelector(".mission-list-count")?.textContent).toBe("2");
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(ui.container.querySelector('[data-testid="mission-list-filter-attention"]')).toBeNull();
      expect(ui.container.querySelector('[data-testid="mission-list-filter-all"]')?.getAttribute("aria-pressed")).toBe("true");
    } finally { ui.unmount(); }
  });

  it("실행 중·확정 대기·실패 건수를 전체 페이지에서 집계하고 검색과 상태 변경을 반영한다", async () => {
    const active = fakeMission({ title: "API 작업", state: "running" });
    const decision = fakeMission({ title: "API 결정", state: "running", phase: "planning", plan_revision: 0, open_decision_count: 1 });
    const failed = fakeMission({ title: "API 실패", state: "failed" });
    const others = (["draft", "paused", "pausing", "stopping", "completed", "cancelled"] as const)
      .map(state => fakeMission({ title: `API ${state}`, state }));
    installListClient([active, decision, failed, ...others, fakeMission({ title: "다른 실패", state: "failed" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const filter = (state: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid=mission-list-filter-${state}]`)!;
    const cards = () => [...ui.container.querySelectorAll(".mission-fleet-grid button")].map(card => card.getAttribute("data-mission-id"));
    try {
      await flushAsync();
      expect(filter("running")?.textContent).toBe(t("missions.missionState.running") + "2");
      expect(filter("failed")?.textContent).toBe(t("missions.missionState.failed") + "2");
      const pending = { ...active, phase: "awaiting_acceptance" as const, revision: "6" };
      act(() => upsertMissionSummaries([pending]));
      expect(filter("acceptance").classList.contains("attention")).toBe(true);
      expect(filter("acceptance").textContent).toBe(t("missions.list.group.acceptance") + "1");
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      click(filter("running"));
      expect(filter("running").getAttribute("aria-pressed")).toBe("true");
      expect(cards().sort()).toEqual([active.id, decision.id].sort());
      const hint = t("missions.fleet.reviewResult", { result: t("missions.result.title") });
      expect(ui.container.querySelector(`[data-mission-id="${active.id}"]`)?.textContent).toContain(hint);
      expect(ui.container.querySelector(`[data-mission-id="${decision.id}"]`)?.textContent).not.toContain(hint);
      expect(filter("decision").textContent).toBe(t("missions.list.group.decision") + "1");
      click(filter("decision"));
      expect(cards()).toEqual([decision.id]);
      await flushAsync();
      const openDecision = t("missions.fleet.openDecision", { action: t("missions.banner.open") });
      const waiting = t("missions.fleet.firstPlan", { lead: t("missions.workspace.lead") });
      expect(ui.container.textContent).toContain(openDecision);
      expect(ui.container.textContent).not.toContain(waiting);
      act(() => upsertMissionSummaries([{ ...decision, open_decision_count: 0, revision: "6" }]));
      expect(cards()).toEqual([]);
      click(filter("running"));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(openDecision);
      expect(ui.container.textContent).toContain(waiting);
      setValue(ui.container.querySelector("input")!, "API");
      click(filter("failed"));
      expect(cards()).toEqual([failed.id]);
      expect(filter("failed").querySelector(".mission-list-count")?.textContent).toBe("1");
      act(() => upsertMissionSummaries([{ ...pending, state: "failed", revision: "7" }]));
      expect(cards().sort()).toEqual([active.id, failed.id].sort());
      expect(filter("acceptance").classList.contains("attention")).toBe(false);
      expect(ui.container.textContent).not.toContain(hint);
      expect(filter("running").querySelector(".mission-list-count")?.textContent).toBe("1");
      expect(filter("failed").querySelector(".mission-list-count")?.textContent).toBe("2");
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(filter("failed")).toBeNull();
      expect(filter("running")).toBeNull();
      expect(filter("all").getAttribute("aria-pressed")).toBe("true");
    } finally { ui.unmount(); }
  });

  it("실행 중 카드가 필터에서 빠지면 인접 카드에서 관리를 이어가고 마지막에는 필터로 돌아간다", async () => {
    const missions = Array.from({ length: 3 }, (_, i) => fakeMission({ state: "running", title: `작업 ${i}` }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const running = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-running]")!;
      click(running);
      const cards = () => [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid button")];
      const [first, middle, last] = cards();
      const finish = (card: HTMLButtonElement) => {
        const mission = missions.find(item => item.id === card.dataset.missionId)!;
        act(() => upsertMissionSummaries([{ ...mission, revision: "6", state: "failed" }]));
      };
      middle.focus();
      finish(middle);
      expect(document.activeElement).toBe(last);
      expect(running.querySelector(".mission-list-count")?.textContent).toBe("2");
      finish(last);
      expect(document.activeElement).toBe(first);
      finish(first);
      expect(cards()).toHaveLength(0);
      expect(document.activeElement).toBe(running);
      click(ui.container.querySelector("[data-testid=mission-list-filter-failed]"));
      expect(cards()).toHaveLength(3);
      const target = cards()[0];
      click(target);
      expect(useMissionUiStore.getState().perMission[target.dataset.missionId!]?.rightPane).toBe("board");
    } finally { ui.unmount(); }
  });

  it.each([7, 13])("실행 중 미션 %i개에서 완료로 다음 페이지 버튼이 사라지거나 비활성화되면 첫 카드로 초점을 옮긴다", async size => {
    const missions = Array.from({ length: size }, () => fakeMission({ state: "running" }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      const next = ui.container.querySelector<HTMLButtonElement>(".mission-fleet-pages button:last-child")!;
      next.focus();
      if (size === 13) click(next);
      expect(document.activeElement).toBe(next);
      act(() => upsertMissionSummaries([{ ...missions[size - 1], revision: "6", state: "completed" }]));
      expect(next.isConnected && !next.disabled).toBe(false);
      const cards = ui.container.querySelectorAll(".mission-fleet-grid button");
      expect(document.activeElement).toBe(cards[0]);
      pressKey(cards[0], "ArrowDown");
      expect(document.activeElement).toBe(cards[1]);
    } finally { ui.unmount(); }
  });

  it("관제 카드에서 검색창으로 옮긴 초점은 해당 미션이 완료돼도 유지한다", async () => {
    const mission = fakeMission({ state: "running" });
    installListClient([mission], [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
      pressKey(search, "ArrowDown");
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(mission.id);
      search.focus();
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", state: "completed" }]));
      expect(ui.container.querySelector(".mission-fleet-grid")).toBeNull();
      expect(document.activeElement).toBe(search);
    } finally { ui.unmount(); }
  });

  it.each(["Escape", "결과 없음 초기화"])("%s로 관제 검색을 지우면 정렬을 유지하고 첫 페이지부터 탐색한다", async mode => {
    const matches = Array.from({ length: 7 }, (_, i) => fakeMission({ title: `Demo ${i + 1}` }));
    const first = fakeMission({ title: "Alpha" });
    installListClient([...matches, first], [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
      const sort = ui.container.querySelector<HTMLSelectElement>("select")!;
      const filter = (key: string) => ui.container.querySelector(`[data-testid=mission-list-filter-${key}]`)!;
      const page = () => ui.container.querySelector(".mission-fleet-pages [role=status]")?.textContent;
      click(filter("running"));
      setValue(sort, "title");
      setValue(search, "Demo");
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      expect(page()).toBe("2 / 2");
      if (mode === "Escape") {
        search.focus();
        pressKey(search, "Escape");
        expect(filter("running").getAttribute("aria-pressed")).toBe("true");
      } else {
        act(() => upsertMissionSummaries(matches.map(mission => ({ ...mission, revision: "6", state: "completed" }))));
        const reset = [...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.list.resetFilters"))!;
        search.focus();
        pressKey(search, "ArrowDown");
        expect(document.activeElement).toBe(reset);
        const status = document.getElementById(search.getAttribute("aria-describedby")!)!;
        expect(status.textContent).toContain(t("missions.list.noMatch"));
        expect(status.textContent).toContain(t("missions.fleet.resetHint"));
        pressKey(reset, "ArrowUp");
        expect(document.activeElement).toBe(search);
        pressKey(search, "ArrowDown");
        click(reset);
        expect(filter("all").getAttribute("aria-pressed")).toBe("true");
      }
      expect(close).not.toHaveBeenCalled();
      expect(search.value).toBe("");
      expect(sort.value).toBe("title");
      expect(page()).toBe("1 / 2");
      expect(document.activeElement).toBe(search);
      pressKey(search, "ArrowDown");
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(first.id);
    } finally { ui.unmount(); }
  });

  it.each([7, 13])("%i건 중 마지막 페이지가 사라지면 이전 페이지에 머물고 결과가 늘어도 건너뛰지 않는다", async size => {
    const missions = Array.from({ length: size }, (_, i) => fakeMission({ title: "Demo " + (i + 1) }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector("select")!, "title");
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      const cards = () => [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid button")];
      const last = missions[size - 1];
      const next = ui.container.querySelector(".mission-fleet-pages button:last-child");
      click(next);
      if (size === 13) click(next);
      expect(cards().map(card => card.dataset.missionId)).toEqual([last.id]);
      act(() => upsertMissionSummaries([{ ...last, state: "paused", revision: "6" }]));
      const previous = missions.slice(-7, -1).map(m => m.id);
      expect(cards().map(card => card.dataset.missionId)).toEqual(previous);
      act(() => upsertMissionSummaries([{ ...last, state: "running", revision: "7" }]));
      expect(cards().map(card => card.dataset.missionId)).toEqual(previous);
      click(cards()[0]);
      expect(missionListReturn(useWorkbenchStore.getState())?.fleetPage).toBe(size === 7 ? 0 : 1);
    } finally { ui.unmount(); }
  });

  it.each(["ko", "en"] as const)("%s 관제 페이지 버튼은 목적지를 알리고 비활성화될 때 첫 카드로 초점을 넘긴다", async language => {
    const original = useI18nStore.getState().language;
    useI18nStore.setState({ language });
    const missions = Array.from({ length: 13 }, (_, i) => fakeMission({ title: `Demo ${i + 1}` }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector("select")!, "title");
      const nav = ui.container.querySelector("nav.mission-fleet-pages")!;
      expect(nav.getAttribute("aria-label")).toBe(t("missions.fleet.title"));
      const [previous, next] = nav.querySelectorAll<HTMLButtonElement>("button");
      expect(previous.disabled).toBe(true);
      expect(previous.hasAttribute("aria-label")).toBe(false);
      expect(previous.textContent).toBe(t("missions.fleet.previous"));
      next.focus();
      click(next);
      expect(document.activeElement).toBe(next);
      const lastPageName = next.getAttribute("aria-label");
      const firstPageName = previous.getAttribute("aria-label");
      click(next);
      expect(next.disabled).toBe(true);
      expect(next.hasAttribute("aria-label")).toBe(false);
      expect(next.textContent).toBe(t("missions.fleet.next"));
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(missions[12].id);
      const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(repeat);
      expect(repeat.defaultPrevented).toBe(true);
      expect(lastPageName).toBe(language === "ko" ? "다음 페이지 · 3페이지" : "Next page · Page 3");
      expect(firstPageName).toBe(language === "ko" ? "이전 페이지 · 1페이지" : "Previous page · Page 1");
      previous.focus();
      click(previous);
      expect(document.activeElement).toBe(previous);
      click(previous);
      expect(previous.disabled).toBe(true);
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(missions[0].id);
      pressKey(document.activeElement!, "ArrowDown");
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(missions[1].id);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: original });
    }
  });

  it("검색 결과의 페이지 경계를 방향키로 넘고 Home·End로 처음과 끝의 미션 관리 화면에 접근한다", async () => {
    const missions = Array.from({ length: 14 }, (_, i) => fakeMission({ title: `Demo ${i + 1}` }));
    installListClient([...missions, fakeMission({ title: "Other" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
      setValue(search, "Demo");
      setValue(ui.container.querySelector("select")!, "title");
      const focusedId = () => document.activeElement?.getAttribute("data-mission-id");
      const move = (key: string) => pressKey(document.activeElement!, key);
      pressKey(search, "ArrowDown");
      expect(focusedId()).toBe(missions[0].id);
      for (let n = 0; n < 5; n++) move("ArrowDown");
      expect(focusedId()).toBe(missions[5].id);
      pressKey(document.activeElement!, "ArrowDown", { shiftKey: true });
      expect(focusedId()).toBe(missions[5].id);
      move("ArrowDown");
      expect(focusedId()).toBe(missions[6].id);
      move("ArrowUp");
      expect(focusedId()).toBe(missions[5].id);
      move("End");
      expect(focusedId()).toBe(missions[13].id);
      move("ArrowDown");
      expect(focusedId()).toBe(missions[13].id);
      move("Home");
      expect(focusedId()).toBe(missions[0].id);
      move("ArrowUp");
      expect(document.activeElement).toBe(search);
      move("ArrowDown");
      move("End");
      click(document.activeElement);
      expect(useMissionUiStore.getState().perMission[missions[13].id]?.rightPane).toBe("board");
      expect(missionListReturn(useWorkbenchStore.getState())?.fleetPage).toBe(2);
    } finally { ui.unmount(); }
  });

  it("병렬 작업의 첫 활동 알림으로 최근 출력을 바꾸고 해당 작업만 요청 모델에서 관측 모델로 전환한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const a = fakeTask(mission.id, "running", { title: "API" });
    const b = fakeTask(mission.id, "running", { title: "UI" });
    const first = fakeRun(mission.id, a, "running", { last_activity_at: "2026-09-13T01:00:01Z", requested_model: "api-request" });
    const second = fakeRun(mission.id, b, "starting", {
      started_at: "2026-09-13T01:00:02Z", last_activity_at: null, requested_model: "ui-request", observed_model: "  ",
    });
    const old = await uploadMockText(client, "API 검사 중");
    const next = await uploadMockText(client, "UI 빌드 중");
    let revision = "5";
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "task" as const, value: a }, { kind: "run" as const, value: first },
        { kind: "task" as const, value: b }, { kind: "run" as const, value: { ...second } },
      ],
    }));
    vi.spyOn(client, "missionActivity").mockImplementation(async ({ run_id, after_offset }) => {
      const body = run_id === first.id ? old : second.last_activity_at ? next : null;
      return { body_ref: after_offset === "0" ? body : null, next_offset: body?.bytes ?? after_offset, complete: false };
    });
    const subscribe = vi.spyOn(client.events, "subscribe");
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const apiRow = `${t("missions.runState.running")} · API · ${t("missions.office.requestedModel")} · api-request`;
      expect(card().textContent).toContain(apiRow);
      expect(card().textContent).toContain(`${t("missions.runState.starting")} · UI · ${t("missions.office.requestedModel")} · ui-request`);
      expect(card().querySelector(".mission-fleet-output")?.textContent).toBe("API 검사 중");
      revision = "6";
      second.state = "running";
      second.observed_model = " ui-observed ";
      second.last_activity_at = "2026-09-13T01:00:03Z";
      list.mockResolvedValue({ items: [{ ...mission, revision }], next_cursor: null });
      act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq: revision } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(card().textContent).toContain(apiRow);
      expect(card().textContent).toContain(`${t("missions.runState.running")} · UI · ${t("missions.detail.model")} · ui-observed`);
      expect(card().textContent).not.toContain("ui-request");
      expect(card().querySelector(".mission-fleet-output")?.textContent).toBe("UI 빌드 중");
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("병렬 실행 중 각 작업의 상태와 제목을 표시하고 최근 활동 대상이 바뀌면 이전 실행의 늦은 출력은 표시하지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const a = fakeTask(mission.id, "running", { title: "Alpha" });
    const b = fakeTask(mission.id, "running", { title: "Beta" });
    const first = fakeRun(mission.id, a, "running", { last_activity_at: "2026-09-13T01:00:02Z" });
    const second = fakeRun(mission.id, b, "starting", { last_activity_at: "2026-09-13T01:00:01Z" });
    const old = await uploadMockText(client, "이전 출력");
    const latest = await uploadMockText(client, "최근 출력");
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: "snapshot", at_seq: "6", revision: "6",
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "task" as const, value: a }, { kind: "run" as const, value: first },
        { kind: "task" as const, value: b }, { kind: "run" as const, value: second },
      ],
    }));
    let finish!: () => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ body_ref: old, next_offset: old.bytes, complete: false });
      }))
      .mockResolvedValue({ body_ref: latest, next_offset: latest.bytes, complete: false });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid button")!;
      expect(card().textContent).toContain(`${t("missions.runState.running")} · Alpha`);
      expect(card().textContent).toContain(`${t("missions.runState.starting")} · Beta`);
      second.state = "running";
      second.last_activity_at = "2026-09-13T01:00:03Z";
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[first.id, "0"], [second.id, "0"]]);
      expect(card().textContent).toContain(`${t("missions.runState.running")} · Alpha`);
      expect(card().textContent).toContain(`${t("missions.runState.running")} · Beta`);
      expect(card().textContent).not.toContain(`${t("missions.runState.starting")} · Beta`);
      expect(card().textContent).toContain("최근 출력");
      await act(async () => finish());
      expect(card().textContent).not.toContain("이전 출력");
      expect(card().textContent).toContain("최근 출력");
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("중단 반영 뒤 실행 현황 조회 중에는 이전 실행을 숨기고 조회 실패와 갱신 성공을 구분한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const output = await uploadMockText(client, "처리 중");
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, snapshot_id: "5", revision: "5", at_seq: "5",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: output, next_offset: output.bytes, complete: false });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = () => ui.container.querySelector<HTMLButtonElement>(".mission-fleet-grid button")!;
    try {
      await flushAsync();
      expect(card().textContent).toContain("처리 중");
      const live = () => card().querySelector('[aria-live="polite"]');
      expect(live()).toBeNull();
      act(() => card().focus());
      const status = live();
      expect(status?.textContent).toContain(t("missions.team.liveCount", { count: 1 }));
      expect(status?.textContent).not.toContain("처리 중");
      let fail!: (e: Error) => void;
      snapshot.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
      const cancelled = { ...mission, state: "cancelled" as const, revision: "6" };
      act(() => upsertMissionSummaries([cancelled]));
      expect(card().textContent).toContain(t("missions.missionState.cancelled"));
      expect(card().textContent).not.toContain("처리 중");
      expect(card().textContent).not.toContain(t("missions.team.liveCount", { count: 1 }));
      expect(card().textContent).toContain(t("missions.fleet.loading"));
      expect(live()).toBe(status);
      expect(status?.textContent).toBe(t("missions.fleet.loading"));
      expect(card().disabled).toBe(false);
      await act(async () => fail(new Error("timeout")));
      expect(card().textContent).not.toContain(t("missions.fleet.loading"));
      expect(card().textContent).toContain(t("missions.fleet.error"));
      expect(card().textContent).toContain(t("missions.missionState.cancelled"));
      expect(live()).toBe(status);
      expect(status?.textContent).toBe(t("missions.fleet.error"));
      expect(document.activeElement).toBe(card());
      act(() => ui.container.querySelector<HTMLInputElement>("[type=search]")!.focus());
      expect(live()).toBeNull();
      list.mockResolvedValue({ items: [cancelled], next_cursor: null });
      snapshot.mockResolvedValue({
        mission_id: mission.id, snapshot_id: "6", revision: "6", at_seq: "6",
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "run", value: { ...run, state: "cancelled" } }],
      });
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
      await flushAsync();
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      expect(card().textContent).not.toContain(t("missions.fleet.error"));
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("관제 출력 조회 실패 시 이전 진행 문구 대신 자동 재시도를 알리고 마지막 위치부터 복구한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const first = await uploadMockText(client, "분석 중\n");
    const next = await uploadMockText(client, "검증 중\n");
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, snapshot_id: "1", revision: mission.revision, at_seq: "1",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: false });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      expect(card.textContent).toContain("분석 중");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(card.textContent).not.toContain("분석 중");
      expect(card.textContent).toContain(t("missions.fleet.activityRetry"));
      expect(card.textContent).toContain(t("missions.missionState.running"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes]);
      expect(card.textContent).toContain("검증 중");
      expect(card.textContent).not.toContain(t("missions.fleet.activityRetry"));
    } finally {
      ui.unmount();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it.each(["completed", "failed"] as const)("변경 알림을 놓쳐도 출력 폴링이 끝나면 서버의 %s 상태로 관제 카드를 갱신한다", async state => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const page = {
      mission_id: mission.id, revision: "5", at_seq: "5", snapshot_id: "live",
      expires_at: mission.created_at, next_cursor: null,
    };
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      ...page, entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: null, next_offset: "0", complete: false })
      .mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 1 }));
      list.mockClear().mockResolvedValue({ items: [{ ...mission, revision: "6", state, phase: "done" }], next_cursor: null });
      const terminal = state === "completed" ? "succeeded" : "failed";
      snapshot.mockResolvedValue({
        ...page, revision: "6", at_seq: "6", snapshot_id: "ended",
        entities: [{ kind: "task", value: { ...task, state: terminal } }, { kind: "run", value: { ...run, state: terminal } }],
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(card().textContent).toContain(t(`missions.missionState.${state}`));
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(activity).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("변경 알림으로 실행 상태를 갱신하고 같은 실행의 출력은 중복 없이 이어 읽는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const first = await uploadMockText(client, "분석 중\n");
    const next = await uploadMockText(client, "수정 중\n");
    const end = String(Number(first.bytes) + Number(next.bytes));
    let revision = "5";
    vi.spyOn(client, "missionList").mockImplementation(async () => ({
      items: [{ ...mission, revision }], next_cursor: null,
    }));
    const snapshot = vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "task" as const, value: task },
        { kind: "run" as const, value: {
          ...run, state: revision === "7" ? "awaiting_input" as const : "running" as const,
          observed_model: revision === "5" ? null : "observed-model",
        } },
      ],
    }));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: end, complete: false })
      .mockResolvedValue({ body_ref: null, next_offset: end, complete: false });
    const subscribe = vi.spyOn(client.events, "subscribe");
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
      const name = [mission.title, mission.repository_path, t("missions.workspace.board"), t("missions.board.manage")].join(" · ");
      expect(card().querySelector(".mission-fleet-link")?.textContent).toContain(t("missions.workspace.board"));
      const description = () => document.getElementById(card().getAttribute("aria-describedby")!)?.textContent;
      expect(card().getAttribute("aria-label")).toBe(name);
      expect(description()).toContain(t("missions.missionState.running"));
      expect(description()).toContain("분석 중");
      expect(card().textContent).toContain("분석 중");
      expect(activity).toHaveBeenCalledWith(expect.objectContaining({
        mission_id: mission.id, run_id: run.id, after_offset: "0",
      }));
      // 출력만 추가되어 미션 변경 알림이 오지 않아도 다음 위치부터 읽는다.
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(card().textContent).toContain("수정 중");
      expect(card().textContent).not.toContain("분석 중");
      expect(card().getAttribute("aria-label")).toBe(name);
      expect(description()).toContain("수정 중");
      expect(description()).not.toContain("분석 중");
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(description()).toContain(`${task.title} · ${t("missions.office.requestedModel")} · ${run.requested_model}`);
      expect(description()).not.toContain(`${task.title} · ${t("missions.detail.model")} · `);
      // 실행 상태는 그대로이고 실제 모델만 보고된 경우에도 해당 작업 행을 갱신한다.
      revision = "6";
      act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq: revision } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      expect(description()).toContain(`${t("missions.runState.running")} · ${task.title} · ${t("missions.detail.model")} · observed-model`);
      expect(description()).not.toContain(run.requested_model!);
      expect(description()).not.toContain(t("missions.office.requestedModel"));
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, end]);
      revision = "7";
      act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq: revision } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      expect(card().textContent).toContain(t("missions.runState.awaitingInput"));
      expect(card().getAttribute("aria-label")).toBe(name);
      expect(description()).toContain(t("missions.runState.awaitingInput"));
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, end, end]);
      expect(card().textContent).toContain("수정 중");
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(activity).toHaveBeenCalledTimes(4);
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("스냅샷의 모든 페이지에서 미션별 실행과 결정 대상을 집계하고 해당 탭의 보드를 연다", async () => {
    const a = fakeMission({ title: "Alpha", open_decision_count: 1 });
    const b = fakeMission({ title: "Beta", phase: "awaiting_acceptance" });
    const task = fakeTask(a.id, "running");
    const decision = fakeDecision(a.id, { affected_task_ids: [task.id] });
    resetWorkbench({ tabs: [{ kind: "mission", id: "existing", title: b.title, missionId: b.id }] });
    installListClient([a, b], [], {
      missionSnapshot: async ({ mission_id, cursor }: { mission_id: string; cursor: string | null }) => {
        if (mission_id === b.id) return { entities: [{ kind: "task", value: fakeTask(b.id, "ready") }], next_cursor: null };
        if (cursor) return { entities: [{ kind: "decision", value: decision }], next_cursor: null };
        return { snapshot_id: "first", next_cursor: "second", entities: [
          { kind: "task", value: task }, { kind: "run", value: fakeRun(a.id, task, "running") },
        ] };
      },
    });
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      await flushAsync();
      const card = (id: string) => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`)!;
      expect(card(a.id).textContent).toContain("실행 1");
      expect(card(a.id).textContent).toContain("확인 필요 1");
      expect(card(a.id).textContent).toContain("실행 중 0");
      expect(card(b.id).textContent).toContain("대기 중 1");
      expect(card(b.id).textContent).toContain("확인 필요 0");
      click(card(b.id));
      const store = useWorkbenchStore.getState();
      expect(store.tabs).toHaveLength(1);
      expect(store.activeTabId).toBe("existing");
      expect(missionListReturn(store)?.fleetPage).toBe(0);
      expect(useMissionUiStore.getState().perMission[b.id]).toMatchObject({
        rightPane: "board", observedPhase: b.phase, sheetOpen: false,
      });
      expect(close).toHaveBeenCalledOnce();
    } finally { ui.unmount(); }
  });

  it("현재 페이지만 조회하고 한 미션의 조회 실패를 갱신으로 복구한다", async () => {
    const missions = Array.from({ length: 7 }, (_, i) => fakeMission({ title: String(i) }));
    let fail = true;
    const snapshot = vi.fn(async () => {
      if (fail) { fail = false; throw new Error("offline"); }
      return { entities: [], next_cursor: null };
    });
    installListClient(missions, [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(snapshot).toHaveBeenCalledTimes(6);
      expect(ui.container.textContent).toContain(t("missions.fleet.error"));
      expect(ui.container.querySelectorAll(".mission-fleet-lanes")).toHaveLength(5);
      const button = (key: string) => [...ui.container.querySelectorAll("button")].find(b => b.textContent === t(key))!;
      click(button("missions.result.refresh"));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(t("missions.fleet.error"));
      expect(ui.container.querySelectorAll(".mission-fleet-lanes")).toHaveLength(6);
      click(button("missions.fleet.next"));
      await flushAsync();
      expect(ui.container.querySelectorAll(".mission-fleet-lanes")).toHaveLength(1);
      setValue(ui.container.querySelector("input")!, "2");
      await flushAsync();
      expect(ui.container.querySelector(".mission-fleet-grid .mission-list-title")?.textContent).toBe("2");
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(rows(ui.container)).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it("새 미션 탭에서 통합 관제로 돌아오면 검색어와 정렬, 페이지를 복원한다", async () => {
    const missions = Array.from({ length: 7 }, (_, i) => fakeMission({ title: `Demo ${6 - i}` }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const list = <MissionList onClose={useWorkbenchStore.getState().closeModal} />;
    const ui = renderUi(list);
    try {
      await flushAsync();
      setValue(ui.container.querySelector("input")!, "Demo");
      setValue(ui.container.querySelector("select")!, "title");
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      click(ui.container.querySelector(".mission-fleet-grid button"));
      expect(useWorkbenchStore.getState().tabs[0]).toMatchObject({ kind: "mission", missionId: missions[0].id });
      expect(useWorkbenchStore.getState().modal).toBeNull();
      ui.rerender(<OrchestrationBoard mission={missions[0]} decisions={[]} disconnected={false}
        open={vi.fn()} openTab={vi.fn()} openDecision={vi.fn()} openLead={vi.fn()} />);
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.fleet.title"))!);
      expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
      ui.rerender(list);
      await flushAsync();
      expect(ui.container.querySelector("input")?.value).toBe("Demo");
      expect(ui.container.querySelector("select")?.value).toBe("title");
      expect(ui.container.querySelector(".mission-fleet-grid .mission-list-title")?.textContent).toBe("Demo 6");
    } finally { ui.unmount(); }
  });

  it("탭 상한에서 열리지 않은 미션의 화면 선택을 변경하지 않는다", async () => {
    const tabs: TabState[] = Array.from({ length: MAX_MISSION_TABS }, (_, i) => ({
      kind: "mission", id: String(i), missionId: String(i), title: "",
    }));
    resetWorkbench({ tabs, activeTabId: "0" });
    const mission = fakeMission();
    installListClient([mission], [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".mission-fleet-grid button"));
      expect(ui.container.querySelector("[data-testid=mission-list-tab-limit]")).not.toBeNull();
      expect(useMissionUiStore.getState().perMission[mission.id]).toBeUndefined();
      expect(close).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });
});
