import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { RpcClientError } from "../features/daemon/client";
import { upsertMissionSummaries, useMissionStore } from "../features/missions/store";
import { missionPolicy } from "../features/missions/configuration";
import { click, compatibleBinding, fakeMission, fakeRun, fakeTask, flushAsync, pressKey, renderUi, resetAllMissionState, setValue, uploadMockText } from "../features/missions/testSupport";
import { getManagedRunDeps, setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { getLastQuickstart, rememberQuickstart } from "../features/workloads/quickstartMemory";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it.each(["settings", "empty", "settings-retry", "settings-active"] as const)("%s 안내에서 빠른 설정으로 만든 팀으로 미션을 실행하고 통합 관제에서 같은 미션의 보드를 연다", async scenario => {
  const location = scenario === "empty" ? "empty" : "settings";
  const previous = useWorkbenchStore.getState();
  resetAllMissionState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  if (scenario === "settings-active") {
    await client.missionCreate({
      request_id: crypto.randomUUID(), title: "기존 작업", repository_path: "/other",
      expected_base_oid: "0".repeat(40), goal_ref: await uploadMockText(client, "기존 작업"),
      requirements: [], policy: missionPolicy([]), role_bindings: [],
    });
    const existing = client.missions[0];
    client.seedMissionEntities(existing.id, [{ kind: "mission", value: { ...existing, state: "running" } }]);
    upsertMissionSummaries(client.missions);
  }
  const existingId = client.missions[0]?.id;
  const binding = { ...compatibleBinding(), enabled: location === "settings", label: "Older model", program: "/fixture", model_id: "older" };
  await client.bindingSave({ request_id: crypto.randomUUID(), expected_revision: "0", binding });
  await client.templateSave({ request_id: crypto.randomUUID(), expected_revision: "0", template: {
    id: crypto.randomUUID(), label: "Older team", revision: "0", repository_id: null, policy: missionPolicy([binding.id]),
    role_bindings: (["lead", "builder"] as const).map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
  } });
  previous.addTab("empty", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
  const button = (selector: string, key: string) =>
    [...find(selector).querySelectorAll("button")].find(item => item.textContent === t(key))!;
  const settle = async () => {
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushAsync();
  };
  try {
    await settle();
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    await settle();
    if (location === "empty") {
      // 저장된 팀이 없어도 작성 화면이 로그인된 CLI로 시작한다. 빠른 설정은 고를 수만 있다.
      expect(find('.empty-mission-card [aria-current="step"]').textContent).toContain(t("missions.start.create"));
    }
    click(button(".empty-mission-card", "missions.start.openSetup"));
    await settle();
    const nextStep = () => find('.mission-settings .mission-start [aria-current="step"]').textContent;
    if (existingId) expect(nextStep()).toContain(t("missions.start.manage"));
    click(button('[data-testid="mission-quick-setup"] [data-runtime="codex"]', "missions.quickSetup.create"));
    await settle();
    const { templates } = await client.templateList({ repository_id: null });
    expect(templates).toHaveLength(2);
    const team = templates[1];
    expect(find(".mission-settings .mission-start").textContent).toContain(team.label);
    expect(nextStep()).toContain(t("missions.start.create"));
    if (location === "empty") {
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const list = client.templateList.bind(client);
      vi.spyOn(client, "templateList").mockImplementationOnce(async params => {
        await pending;
        return list(params);
      });
      act(() => useWorkbenchStore.getState().setPage("terminal"));
      await settle();
      expect(ui.container.querySelector('.empty-mission-card [aria-current="step"]')).toBeNull();
      expect(find('.empty-mission-card [role="status"]').textContent).toBe(t("missions.create.submitReason.checking"));
      expect(button(".empty-mission-card", "app.empty.missionNew").disabled).toBe(true);
      release();
      await settle();
      expect(find('.empty-mission-card [aria-current="step"]').textContent).toContain(t("missions.start.create"));
      expect(find(".empty-mission-card").textContent).toContain(team.label);
    }
    const createButton = button(location === "empty" ? ".empty-mission-card" : ".mission-settings .mission-start", "app.empty.missionNew");
    const guide = document.getElementById(createButton.getAttribute("aria-describedby")!)!.textContent;
    click(createButton);
    await settle();
    expect((find('[data-testid="create-team"]') as HTMLSelectElement).value).toBe(team.id);
    // 목표와 폴더를 채우기 전에는 기본 단추가 빠진 입력을 가리킨다.
    setValue(find('[data-testid="create-repo"]') as HTMLInputElement, "/fixture");
    setValue(find('[data-testid="create-goal"]') as HTMLTextAreaElement, "Check the build");
    if (scenario === "empty") {
      const full = find('[data-testid="create-plan-full"]') as HTMLInputElement;
      const review = find('[data-testid="create-plan-confirm"]');
      const submit = find('[data-testid="create-submit"]');
      expect(full.checked).toBe(true);
      expect(guide).toContain(submit.textContent);
      expect(guide).toContain(review.closest("label")!.textContent);
      click(review);
      expect(submit.textContent).toBe(t("missions.create.requestPlan"));
      expect(guide).toContain(submit.textContent);
      click(full);
    }
    if (scenario === "settings-retry") {
      const connections = await client.bindingList();
      const create = vi.spyOn(client, "missionCreate").mockRejectedValueOnce(
        new RpcClientError("STORAGE_UNAVAILABLE", "storage unavailable", true),
      );
      const submit = find('[data-testid="create-submit"]');
      const action = submit.textContent;
      click(submit);
      await flushAsync(30);
      expect(client.missions).toHaveLength(0);
      expect(find('[data-testid="create-error"] [role="alert"]').textContent).toContain(t("missions.error.code.storageUnavailable"));
      expect((find('[data-testid="create-team"]') as HTMLSelectElement).value).toBe(team.id);
      expect(submit.textContent).toBe(`${action} · ${t("missions.error.action.retry")}`);
      click(submit);
      await flushAsync(30);
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
      expect(await client.bindingList()).toEqual(connections);
    } else {
      click(find('[data-testid="create-submit"]'));
      await flushAsync(30);
    }
    await settle();
    expect(client.missions).toHaveLength(existingId ? 2 : 1);
    const mission = client.missions.find(item => item.id !== existingId)!;
    expect(mission.role_bindings).toEqual(team.role_bindings);
    expect(mission.state).toBe("running");
    const leadId = mission.role_bindings.find(entry => entry.role === "lead")!.primary_binding_id;
    const lead = (await client.bindingList()).bindings.find(item => item.id === leadId)!;
    expect(lead.runtime).toBe("codex");
    expect(lead.id).not.toBe(binding.id);
    expect(mission.policy.allowed_binding_ids).toContain(lead.id);
    // 모의 데몬은 CLI를 실행하지 않으므로 저장한 연결로 첫 실행의 스냅샷을 구성한다.
    const task = fakeTask(mission.id, "running", { kind: "plan", role: "lead", binding_id: lead.id });
    const run = fakeRun(mission.id, task, "running", {
      binding_snapshot: lead, requested_model: lead.model_id, observed_model: null,
    });
    const dispatch = () => client.seedMissionEntities(mission.id, [{ kind: "task", value: task }, { kind: "run", value: run }]);
    const management = t("missions.start.manage");
    expect(find(".orchestration-board")).not.toBeNull();
    click(find('[data-testid="toggle-detail"]'));
    await settle();
    expect(find(".mission-workspace-content").textContent).toContain(management);
    if (location === "settings") {
      const fleet = button(".mission-workspace-content", "missions.fleet.title");
      act(() => { dispatch(); fleet.click(); });
    } else {
      const board = find('[data-testid="toggle-board"]');
      const overview = button(".mission-workspace-content", "missions.fleet.title");
      expect(management).toContain(board.textContent);
      // 안내 순서: 통합 관제에서 작업을 고른 뒤 팀 관제를 연다.
      expect(management.indexOf(board.textContent!)).toBeGreaterThan(management.indexOf(overview.textContent!));
      click(board);
      await settle();
      expect(find(".orchestration-board")).not.toBeNull();
      const { modal, tabs, activeTabId } = useWorkbenchStore.getState();
      expect(modal).toBeNull();
      expect(tabs.find(tab => tab.id === activeTabId)).toMatchObject({ missionId: mission.id });
      click(find('[data-testid="toggle-detail"]'));
      const fleet = find('[data-testid="mission-fleet-button"]');
      expect(fleet.getAttribute("aria-label")).toContain(t("missions.fleet.title"));
      expect(find('[data-testid="mission-list-button"]')).not.toBeNull();
      act(() => { dispatch(); fleet.click(); });
    }
    await act(async () => { await import("../features/missions/MissionList"); });
    await settle();
    const card = find(`.mission-fleet-grid [data-mission-id="${mission.id}"]`);
    expect(card.textContent).toContain(mission.title);
    expect(card.textContent).toContain(t("missions.missionState.running"));
    expect(card.textContent).toContain("CLI · Codex");
    expect(card.textContent).toContain(`${task.title} · ${t("missions.office.requestedModel")} · ${lead.model_id}`);
    expect(card.querySelector(".mission-fleet-lanes")).not.toBeNull();
    click(card);
    await settle();
    expect(find(".orchestration-board")).not.toBeNull();
    const state = useWorkbenchStore.getState();
    expect(state.tabs.filter(tab => tab.kind === "mission")).toMatchObject([{ id: state.activeTabId, missionId: mission.id }]);
  } finally {
    ui.unmount();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["Lead 대화", "통합 관제", "통합 관제 저장 실패 후 재시도"])("[%s] 실패 미션의 같은 목표로 새 작업을 제출하면 원본을 유지하고 새 미션만 한 번 시작한다", async route => {
  const previous = useWorkbenchStore.getState();
  resetAllMissionState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const goal = "빌드 확인\n실패한 테스트를 조사하세요.";
  await client.missionCreate({
    request_id: crypto.randomUUID(), title: "빌드 확인", repository_path: "/fixture",
    expected_base_oid: "0".repeat(40), goal_ref: await uploadMockText(client, goal),
    requirements: [], policy: missionPolicy([]), role_bindings: [],
  });
  const source = client.missions[0];
  client.seedMissionEntities(source.id, [{ kind: "mission", value: { ...source, state: "failed", phase: "done" } }]);
  const original = { ...client.missions[0] };
  const create = vi.spyOn(client, "missionCreate");
  const control = vi.spyOn(client, "missionControl");
  previous.openMissionTab(source.id, source.title);
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  const find = (id: string) => ui.container.querySelector(`[data-testid="${id}"]`);
  const settle = async () => {
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushAsync();
  };
  try {
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    await settle();
    if (route !== "Lead 대화") {
      click(find("mission-list-button"));
      await act(async () => { await import("../features/missions/MissionList"); });
      await settle();
      click(find("toggle-fleet"));
      await settle();
      const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${source.id}"]`)!;
      expect(card.textContent).toContain(t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") }));
      click(card);
      await settle();
      const action = [...ui.container.querySelectorAll(".orchestration-board button")]
        .find(button => button.textContent === t("missions.outcome.sameGoal"));
      expect(action).toBeDefined();
      click(action!);
    } else {
      click(find("toggle-lead"));
      await settle();
      click(find("outcome-same-goal"));
    }
    await flushAsync();
    expect(useWorkbenchStore.getState().missionCreate).toMatchObject({ sameGoalOf: source.id, goal });
    await settle();
    expect((find("create-goal") as HTMLTextAreaElement).value).toBe(goal);
    expect((find("create-repo") as HTMLInputElement).value).toBe(source.repository_path);
    click([...find("create-quick-setup")!.querySelectorAll('[data-runtime="codex"] button')]
      .find(button => button.textContent === t("missions.quickSetup.create"))!);
    await settle();
    expect(create).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    const retry = route === "통합 관제 저장 실패 후 재시도";
    if (retry) {
      create.mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "storage unavailable", true));
      click(find("create-submit"));
      await flushAsync(30);
      expect(find("create-error")?.textContent).toContain(t("missions.error.code.storageUnavailable"));
      expect(find("create-submit")?.textContent).toContain(t("missions.error.action.retry"));
      expect((find("create-goal") as HTMLTextAreaElement).value).toBe(goal);
      expect((find("create-repo") as HTMLInputElement).value).toBe(source.repository_path);
      expect(client.missions).toEqual([original]);
      expect(control).not.toHaveBeenCalled();
    }
    click(find("create-submit"));
    await flushAsync(30);
    await settle();
    expect(create).toHaveBeenCalledTimes(retry ? 2 : 1);
    if (retry) expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
    expect(client.missions).toHaveLength(2);
    expect(client.missions.find(m => m.id === source.id)).toEqual(original);
    const next = client.missions.find(m => m.id !== source.id)!;
    expect(next).toMatchObject({ state: "running", repository_path: source.repository_path, follow_up_of: null });
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: next.id, action: "start" }));
  } finally {
    ui.unmount();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("첫 작업 작성 중 빠른 설정으로 팀을 만든 뒤 닫으면 첫 화면에서 같은 팀으로 작성을 이어간다", async () => {
  const previous = useWorkbenchStore.getState();
  resetAllMissionState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  previous.addTab("empty", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  const settle = async () => {
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushAsync();
  };
  const next = () => ui.container.querySelector('.empty-mission-card [aria-current="step"]')!;
  const create = () => click([...ui.container.querySelectorAll(".empty-mission-card button")]
    .find(button => button.textContent === t("app.empty.missionNew"))!);
  try {
    await settle();
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    await settle();
    expect(next().textContent).toContain(t("missions.start.create"));
    create();
    await settle();
    click([...ui.container.querySelectorAll('[data-testid="create-quick-setup"] [data-runtime="codex"] button')]
      .find(button => button.textContent === t("missions.quickSetup.create"))!);
    await settle();
    const [team] = (await client.templateList({ repository_id: null })).templates;
    expect(team).toBeDefined();
    click(ui.container.querySelector(".mission-create-heading button"));
    await settle();
    expect(next().textContent).toContain(t("missions.start.create"));
    expect(ui.container.querySelector(".empty-mission-card")?.textContent).toContain(team.label);
    create();
    expect(useWorkbenchStore.getState().missionCreate?.templateId).toBe(team.id);
    await settle();
    expect(ui.container.querySelector<HTMLSelectElement>('[data-testid="create-team"]')?.value).toBe(team.id);
    setValue(ui.container.querySelector<HTMLInputElement>('[data-testid="create-repo"]')!, "/fixture");
    setValue(ui.container.querySelector<HTMLTextAreaElement>('[data-testid="create-goal"]')!, "첫 작업");
    click(ui.container.querySelector('[data-testid="create-submit"]'));
    await flushAsync(30);
    await settle();
    expect(client.missions).toMatchObject([{ state: "running", role_bindings: team.role_bindings }]);
  } finally {
    ui.unmount();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["요청 거부", "팀 목록 누락", "연결 목록 누락", "잘못된 팀 항목"])("빈 화면에서 팀 조회 실패 시 새 AI 작업에서 다시 확인하도록 안내한다 (%s)", async failure => {
  const previous = useWorkbenchStore.getState();
  resetAllMissionState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  previous.addTab("empty", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  try {
    await flushAsync();
    act(() => useWorkbenchStore.setState({ missionProtocol: 99 }));
    const list = vi.spyOn(client, "templateList");
    const bindings = vi.spyOn(client, "bindingList");
    if (failure === "요청 거부") list.mockRejectedValueOnce(new Error("offline"));
    if (failure === "팀 목록 누락") list.mockResolvedValueOnce({ templates: null! });
    if (failure === "연결 목록 누락") {
      // 작성 화면은 선택할 팀이 있을 때만 연결 목록을 다시 조회한다.
      list.mockResolvedValue({ templates: [{
        id: crypto.randomUUID(), label: "기존 팀", revision: "0", repository_id: null,
        policy: missionPolicy([]), role_bindings: [],
      }] });
      bindings.mockResolvedValueOnce({ bindings: null! });
    }
    if (failure === "잘못된 팀 항목") list.mockResolvedValueOnce({ templates: [null!] });
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    await flushAsync();
    const card = ui.container.querySelector(".empty-mission-card")!;
    expect(list).toHaveBeenCalledTimes(1);
    expect(card.textContent).not.toContain(t("missions.start.setup"));
    const alert = card.querySelector('[role="alert"]')!;
    expect(alert).not.toBeNull();
    expect(alert.textContent).toContain(t("app.empty.missionNew"));
    const create = card.querySelector<HTMLButtonElement>('[aria-current="step"] button')!;
    expect(create.textContent).toBe(t("app.empty.missionNew"));
    expect(create.getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
    create.focus();
    expect(document.activeElement).toBe(create);
    click(create);
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushAsync();
    expect(ui.container.querySelector('[data-testid="create-goal"]')).not.toBeNull();
    expect(list.mock.calls.length).toBeGreaterThan(1);
    if (failure === "연결 목록 누락") expect(bindings.mock.calls.length).toBeGreaterThan(1);
  } finally {
    ui.unmount();
    client.dispose();
    resetAllMissionState();
    useWorkbenchStore.setState(previous);
  }
});

it("빈 프로젝트의 AI 작업 시작 안내의 모든 버튼에 업데이트가 필요한 이유를 연결하고 사용 가능해지면 해제한다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousState = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    useWorkbenchStore.getState().addTab("empty", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    act(() => useWorkbenchStore.setState({ missionProtocol: 99 }));
    const card = host.querySelector(".empty-mission-card")!;
    const buttons = card.querySelectorAll("button");
    expect(buttons).toHaveLength(4);
    expect(card.textContent).toContain(t("missions.newMission.updateApp"));
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
      const reason = document.getElementById(button.getAttribute("aria-describedby") ?? "");
      expect(reason?.textContent).toBe(t("missions.newMission.updateApp"));
    }
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    const create = Array.from(buttons).find(button => button.textContent === t("app.empty.missionNew"))!;
    expect(create.disabled).toBe(true);
    const checking = card.querySelector('[role="status"]')!;
    expect(checking.textContent).toBe(t("missions.create.submitReason.checking"));
    expect(create.getAttribute("aria-describedby")?.split(" ")).toContain(checking.parentElement!.id);
    await flushAsync();
    for (const button of buttons) {
      expect(button.disabled).toBe(false);
      const description = document.getElementById(button.getAttribute("aria-describedby")!);
      if (button.textContent === t("app.empty.missionList")) {
        expect(description?.textContent).toBe(t("missions.list.search"));
      } else {
        expect(description).toBe(button.closest("li")?.querySelector("p"));
      }
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previousState);
  }
});

it("상단 관제 배지는 조치 건수를 우선 표시하고 마지막 실행이 실패해도 사라지지 않는다", async () => {
  const previous = useWorkbenchStore.getState();
  const previousMissions = useMissionStore.getState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const running = fakeMission({ state: "running", open_decision_count: 0 });
  const decision = fakeMission({ state: "paused", open_decision_count: 2 });
  const archived = fakeMission({ state: "failed", archived_at: running.created_at });
  previous.addTab("empty", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  try {
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    await flushAsync();
    const button = ui.container.querySelector('[data-testid="mission-fleet-button"]')!;
    const badge = () => button.querySelector(".mission-toolbar-count");
    act(() => useMissionStore.setState({ missions: {
      [running.id]: running, [decision.id]: decision, [archived.id]: archived,
    } }));
    expect(badge()?.textContent).toBe("!1");
    expect(button.getAttribute("aria-label")).toBe(t("missions.fleet.liveSummary", { running: 1, paused: 1, attention: 1 }));
    act(() => upsertMissionSummaries([{ ...decision, revision: "6", state: "completed", open_decision_count: 0 }]));
    expect(badge()?.textContent).toBe("1");
    act(() => upsertMissionSummaries([{ ...running, revision: "6", state: "failed" }]));
    expect(badge()?.textContent).toBe("!1");
    expect(button.getAttribute("aria-label")).toBe(t("missions.fleet.liveSummary", { running: 0, paused: 0, attention: 1 }));
    act(() => upsertMissionSummaries([{ ...running, revision: "7", state: "failed", archived_at: running.created_at }]));
    expect(badge()).toBeNull();
    // 일시정지·중단을 눌러도 CLI가 끝날 때까지 실행 중이다.
    for (const state of ["pausing", "stopping"] as const) {
      act(() => useMissionStore.setState({ missions: { [running.id]: { ...running, state } } }));
      expect([badge()?.textContent, button.getAttribute("aria-label")])
        .toEqual(["1", t("missions.fleet.liveSummary", { running: 1, paused: 0, attention: 0 })]);
    }
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
    useMissionStore.setState(previousMissions);
  }
});

it.each(["empty", "settings", "palette", "복구 안내"] as const)("%s에서 통합 관제를 열면 바로 미션별 실행 현황이 열린다", async location => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const previousMissions = useMissionStore.getState();
  const recovery = location === "복구 안내";
  const mission = fakeMission({ title: "빌드 확인", state: recovery ? "failed" : "running" });
  const items = recovery
    ? [fakeMission({ title: "이전 작업", state: "completed", updated_at: "2026-09-12T01:00:00.000Z" }), mission]
    : [mission];
  vi.spyOn(client, "missionList").mockResolvedValue({ items, next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, snapshot_id: "overview", revision: mission.revision, at_seq: "1",
    entities: [{ kind: "mission", value: mission }], next_cursor: null, expires_at: "2099-01-01T00:00:00Z",
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    previous.addTab("empty", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    // 미션 목록은 비동기로 온다. 기다리지 않으면 느린 실행에서 안내가 아직 비어 있다.
    await flushAsync();
    if (location === "settings") {
      act(() => useWorkbenchStore.getState().openSettings("missions"));
      await act(async () => { await vi.dynamicImportSettled(); });
    }
    if (location === "palette") {
      click(host.querySelector('[data-testid="command-palette-button"]'));
      await act(async () => { await import("./Modals"); });
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      setValue(input, t("missions.fleet.title"));
      expect(host.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain(t("missions.fleet.title"));
      setValue(input, "실행 현황");
      pressKey(input, "Enter");
    } else {
      const guide = host.querySelector(location === "settings" ? ".mission-settings .mission-start" : ".empty-mission-card")!;
      if (recovery) expect(guide.querySelector('[aria-current="step"]')?.textContent).toContain(t("missions.start.recover"));
      const fleet = [...guide.querySelectorAll("button")].find(button => button.textContent === t("missions.fleet.title"))!;
      act(() => fleet.click());
    }
    await act(async () => { await import("../features/missions/MissionList"); });
    await act(async () => { await vi.dynamicImportSettled(); });
    const fleetPage = host.querySelector('[role="tabpanel"] .mission-fleet-page')!;
    expect(host.querySelector('[role="dialog"][data-kind="mission-list"]')).toBeNull();
    expect(fleetPage.querySelector("#mission-fleet-title")?.textContent).toBe(t("missions.fleet.title"));
    const header = fleetPage.querySelector(".mission-list-header")!;
    expect(fleetPage.querySelectorAll(".mission-list-search")).toHaveLength(1);
    expect(header.querySelector(".mission-list-search")).not.toBeNull();
    expect(header.querySelector(".fleet-metrics")).not.toBeNull();
    const id = useWorkbenchStore.getState().activeTabId;
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="mission-fleet-button"]')!.click());
    expect(useWorkbenchStore.getState().tabs.filter(tab => tab.kind === "fleet")).toMatchObject([{ id }]);
    expect(useWorkbenchStore.getState().activeTabId).toBe(id);
    if (recovery) {
      expect(fleetPage.querySelector('[data-testid="mission-list-filter-failed"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(fleetPage.querySelectorAll(".mission-fleet-grid [data-mission-id]")).toHaveLength(1);
    }
    const card = fleetPage.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
    expect(card.textContent).toContain(mission.title);
    expect(card.textContent).toContain(t(recovery ? "missions.missionState.failed" : "missions.missionState.running"));
    expect(card.querySelector(".mission-fleet-lanes")).not.toBeNull();
    if (location === "palette") {
      setValue(fleetPage.querySelector<HTMLInputElement>(".mission-list-search")!, "빌드");
      const office = host.querySelector<HTMLButtonElement>(`.top-actions button[aria-label="${t("missions.office.title")}"]`)!;
      click(office);
      // TerminalOverview를 불러온 뒤에야 AiOffice를 불러오므로 두 단계를 모두 기다린다.
      await act(async () => { await import("./office/AiOffice"); });
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(host.querySelector('[role="tabpanel"] .ai-office')).not.toBeNull();
      click(office);
      expect(useWorkbenchStore.getState().tabs.filter(tab => tab.kind === "ai-office")).toHaveLength(1);
      click(host.querySelector('[data-testid="mission-fleet-button"]'));
      expect(useWorkbenchStore.getState().activeTabId).toBe(id);
      expect(host.querySelector<HTMLInputElement>(".mission-fleet-page .mission-list-search")?.value).toBe("빌드");
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
    useMissionStore.setState(previousMissions);
  }
});

it("빈 상태의 빠른 실행 카드를 관리 실행으로 구분해 낭독한다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    setManagedRunDeps({ client, probe: {
      listClis: async () => [{ kind: "codex", program: "/tools/codex", resolvedTarget: null, installForm: "native" }],
      queryVersion: async () => null,
    } });
    useWorkbenchStore.getState().addTab("empty", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const card = host.querySelector<HTMLButtonElement>(".empty-cli-card")!;
    expect(card.getAttribute("aria-label")).toBe(t("app.empty.cliRun", { name: "codex" }));
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    const steps = host.querySelectorAll(".empty-mission-card li");
    expect(steps).toHaveLength(3);
    expect(steps[0].textContent).toContain(t("missions.start.setup"));
    expect(steps[0].textContent).toContain(t("missions.start.optional"));
    expect(steps[1].getAttribute("aria-current")).toBe("step");
    await act(async () => {
      steps[0].querySelector("button")!.click();
      await vi.dynamicImportSettled();
    });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "missions" });
    expect(host.querySelector('[data-setting-id="missionQuickSetup"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
  }
});

it.each([
  { reason: "launch unavailable", scenario: "server message" },
  { reason: "  \n ", scenario: "blank message" },
])("submits a quick start once while pending and allows another launch after failure ($scenario)", async ({ reason }) => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => { fail = reject; });
  const launch = vi.spyOn(client, "workloadLaunch").mockReturnValue(pending);
  const previousQuickstart = getLastQuickstart();
  try {
    rememberQuickstart("/tools/opencode");
    setManagedRunDeps({ client, probe: {
      listClis: async () => [
        { kind: "codex", program: "/tools/codex", resolvedTarget: null, installForm: "native" },
        { kind: "opencode", program: "/tools/opencode", resolvedTarget: null, installForm: "native" },
      ],
      queryVersion: async () => null,
    } });
    useWorkbenchStore.getState().addTab("empty", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const codex = host.querySelector<HTMLButtonElement>('button[title="/tools/codex"]')!;
    const opencode = host.querySelector<HTMLButtonElement>('button[title="/tools/opencode"]')!;
    const entry = codex.closest(".empty-cli-entry")!;
    const autonomy = entry.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const note = document.getElementById(autonomy.getAttribute("aria-describedby") ?? "");
    // 샌드박스는 확인한 OS(macOS)에서만 기본이므로 짧은 경고는 둘 중 하나다.
    expect([t("settings.item.codexFullAutonomy.compact"), t("settings.item.codexSandbox.compact")]).toContain(note?.textContent);
    expect(note?.hidden).toBe(false);
    const descriptions = (card: HTMLButtonElement) =>
      card.getAttribute("aria-describedby")?.split(/\s+/).map(id => document.getElementById(id)?.textContent);
    expect(codex.title).toBe("/tools/codex");
    expect(autonomy.disabled).toBe(false);
    const launchStatus = entry.querySelector('[role="status"]');
    act(() => { codex.click(); codex.click(); });
    expect(launch.mock.calls.map(([request]) => request.program)).toEqual(["/tools/codex"]);
    expect(codex.getAttribute("aria-disabled")).toBe("true");
    expect(codex.textContent).toContain(t("app.empty.cliPending"));
    expect(launchStatus?.textContent).toBe(`codex: ${t("app.empty.cliPending")}`);
    expect(autonomy.disabled).toBe(true);
    expect(opencode.disabled).toBe(false);
    expect(opencode.hasAttribute("aria-disabled")).toBe(false);

    expect(codex.title).toBe(t("app.empty.cliPending"));
    expect(descriptions(codex)).toEqual([t("app.empty.cliPending"), note?.textContent]);
    expect(descriptions(opencode)).toEqual(["/tools/opencode"]);
    await act(async () => fail(new Error(reason)));
    expect(launchStatus?.textContent).toBe("");
    expect(host.querySelector('.toast[role="status"]')?.textContent).toContain(
      reason.trim() || t("terminal.workload.managedFailed"),
    );
    expect(getLastQuickstart()).toBe("/tools/opencode");
    expect(autonomy.disabled).toBe(false);
    expect(codex.disabled).toBe(false);
    expect(codex.hasAttribute("aria-disabled")).toBe(false);
    expect(codex.title).toBe("/tools/codex");
    expect(descriptions(codex)).toEqual(["/tools/codex", note?.textContent]);
    expect(codex.textContent).toContain("/tools/codex");

    launch.mockImplementation(async request => ({
      workload_id: "retry", session_id: null, state: "QUEUED",
      effective_policy: request.policy, missing_capabilities: [],
    }));
    await act(async () => codex.click());
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(launch).toHaveBeenCalledTimes(2);
    expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(true);
    expect(host.querySelector(".queue-drawer")).not.toBeNull();
    expect(getLastQuickstart()).toBe("/tools/codex");
    expect(autonomy.disabled).toBe(false);
    expect(codex.disabled).toBe(false);
    expect(codex.hasAttribute("aria-disabled")).toBe(false);
  } finally {
    if (previousQuickstart) rememberQuickstart(previousQuickstart);
    else localStorage.removeItem("iyagi.quickstart.v1");
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
  }
});
