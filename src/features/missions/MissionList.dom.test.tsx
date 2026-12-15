/**
 * AI 작업 목록(modal kind "mission-list"): 그룹·검색·탭 열기(이미 열린 탭은 이동)·
 * 탭 상한 안내(대화상자 안)·빈 상태·보관 해제·작업 공간 사용량과 정리(계약 D).
 */

import { act } from "react";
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
import { MAX_MISSION_TABS, useWorkbenchStore, type TabState, type WorkbenchState } from "../../store/workbenchStore";
import { setMissionClient } from "./clientAccess";
import { formatMissionUpdatedAt, MissionList, missionMatchesQuery } from "./MissionList";
import { click, fakeMission, flushAsync, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";
import { upsertMissionSummaries, useMissionStore } from "./store";
import * as viewUtils from "./viewUtils";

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
      setValue(search, "결제");
      expect(status()?.textContent).toBe("검색 결과 2개");
      click(ui.container.querySelector("[data-testid=mission-list-filter-decision]")!);
      expect(status()?.textContent).toBe("검색 결과 1개");
      setValue(search, "없는 작업");
      expect(status()?.textContent).toBe(t("missions.list.noMatch"));
      expect(status()).toBe(region);
      setValue(search, "");
      expect(status()?.textContent).toBe("검색 결과 1개");
      expect(status()).toBe(region);
    } finally {
      ui.unmount();
    }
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
  it("행을 누르면 작업 탭을 열고 대화상자를 닫는다", async () => {
    const mission = fakeMission({ title: "검색 개선" });
    installListClient([mission]);
    let closed = 0;
    const ui = renderUi(<MissionList onClose={() => { closed += 1; }} />);
    await flushAsync();
    click(ui.container.querySelector(`[data-mission-id="${mission.id}"] .mission-list-open`)!);
    const state = useWorkbenchStore.getState();
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]).toMatchObject({ kind: "mission", missionId: mission.id });
    expect(state.activeTabId).toBe(state.tabs[0].id);
    expect(closed).toBe(1);
    ui.unmount();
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
  it("첫 조회 중이거나 실패했을 때는 필터에 0건을 표시하지 않고 빈 응답을 받은 뒤에만 표시한다", async () => {
    let fail!: (reason: Error) => void;
    const pending = new Promise<never>((_, reject) => { fail = reject; });
    const missionList = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ items: [], next_cursor: null });
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const counts = () => [...ui.container.querySelectorAll(".mission-list-filter .mission-list-count")].map(el => el.textContent);
    const empty = () => ui.container.querySelector("[data-testid=mission-list-empty]");
    try {
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.list.loading"));
      expect(empty()).toBeNull();
      expect.soft(counts()).toEqual([]);
      fail(new RpcClientError("STORAGE_UNAVAILABLE", "list failed"));
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.error.code.storageUnavailable"));
      expect(empty()).toBeNull();
      expect.soft(counts()).toEqual([]);
      click(ui.container.querySelector("[data-testid=mission-error-action]")!);
      await flushAsync();
      expect(empty()).not.toBeNull();
      expect(counts()).toEqual(["0", "0", "0", "0", "0"]);
    } finally { ui.unmount(); }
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

  it("작업이 하나도 없으면 빈 상태 문구와 새 AI 작업 버튼을 보인다", async () => {
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    const empty = ui.container.querySelector("[data-testid=mission-list-empty]");
    expect(empty?.textContent).toContain(t("missions.list.empty"));
    const button = empty?.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]");
    expect(button?.disabled).toBe(false);
    click(button!);
    expect(useWorkbenchStore.getState().missionCreate).toMatchObject({ kind: "mission-create" });
    ui.unmount();
  });

  it("데몬이 프로토콜을 선언하지 않으면(개발 빌드) 새 AI 작업 버튼은 사유와 함께 비활성", async () => {
    resetWorkbench({ missionProtocol: null });
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]");
    expect(button?.disabled).toBe(true);
    expect(button?.title).toBe(t("missions.newMission.unavailable"));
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
      expect(ui.container.querySelector(".group-active h3")).toBeNull();
      expect(active.every(row => row.isConnected)).toBe(true);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
      expect(rows(ui.container)).toHaveLength(151);
      expect(ui.container.querySelector(".group-active h3")).not.toBeNull();
      expect(active.every(row => row.isConnected)).toBe(true);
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
    const archived = fakeMission({ title: "지난 작업", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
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
    trigger.focus();
    click(trigger);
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
