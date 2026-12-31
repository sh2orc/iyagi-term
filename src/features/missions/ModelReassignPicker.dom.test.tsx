import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { ModelReassignPicker, type ReassignAction } from "./ModelReassignPicker";
import { bindingLabel, roleLabel } from "./labels";
import { RunDetail } from "./RunDetail";
import { DecisionPanel } from "./DecisionPanel";
import { getMissionClientVersion, setMissionClient } from "./clientAccess";
import { applyConnection, useMissionConnectionStore } from "./missionConnection";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { selectTaskActionGuard } from "./selectors";
import { notifyBindingAvailability, notifyBindingEdited } from "./usePendingBinding";
import {
  click, compatibleBinding, fakeDecision, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient,
  pressKey, renderUi, resetAllMissionState, seedStore, setValue, uploadMockText,
} from "./testSupport";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});
afterEach(() => vi.unstubAllGlobals());

function openPicker(action: ReassignAction, office = false, onOpenSettings?: () => void) {
  const client = installMockClient();
  const first = { ...compatibleBinding(), label: "First" };
  const second = { ...compatibleBinding(), label: "Second" };
  const disabled = { ...compatibleBinding(), label: "Disabled", enabled: false };
  client.bindingList = vi.fn(async () => ({ bindings: [first, second, disabled] }));
  const mission = fakeMission({ revision: "5" });
  mission.policy.allowed_binding_ids = [first.id];
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  const onClose = vi.fn();
  function Picker() {
    const current = useMissionStore((state) => state.missions[mission.id]);
    return <ModelReassignPicker office={office} mission={current} task={task} action={action} onClose={onClose} onOpenSettings={onOpenSettings} />;
  }
  const ui = renderUi(<Picker />);
  function updatePolicy() {
    seedStore({ missions: [{
      ...mission, revision: "6",
      policy: { ...mission.policy, allowed_binding_ids: [second.id, disabled.id] },
    }] });
  }
  return { client, first, second, mission, task, ui, onClose, updatePolicy };
}

it.each(["ko", "en"] as const)("%s 재시도 확인에서 직전 Claude 실행과 Codex 후보를 구분하고 허용과 실행을 분리한다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const previous = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic", model_id: "alias" };
  const next = { ...compatibleBinding(), revision: "3", model_id: "codex-model", effort: "high" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [previous.id];
  const task = fakeTask(mission.id, "failed", { binding_id: previous.id });
  const failure = fakeRun(mission.id, task, "failed", {
    binding_snapshot: previous, observed_model: "observed-claude", requested_model: "requested-alias",
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [failure] });
  useMissionUiStore.getState().openTaskDetail(mission.id, task.id, undefined, {
    id: next.id, revision: next.revision, openPicker: true, guard: selectTaskActionGuard(useMissionStore.getState(), task),
  });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [previous, next] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [],
  });
  const close = vi.fn();
  const ui = renderUi(<ModelReassignPicker reviewingRetry mission={mission} task={task} action="retry" onClose={close} />);
  try {
    await flushAsync();
    const comparison = ui.container.querySelector("[data-testid=retry-comparison]")!;
    const [before, after] = comparison.querySelectorAll("div");
    expect(before.textContent).toContain(t("missions.detail.reviewPrevious"));
    expect(before.textContent).toContain("observed-claude");
    expect(before.textContent).toContain("Effort " + t("missions.settings.effortDefault"));
    expect(before.textContent).not.toContain("requested-alias");
    expect(after.textContent).toContain("Codex");
    expect(after.textContent).toContain("codex-model");
    expect(after.textContent).toContain("Effort high");
    const action = () => ui.container.querySelector<HTMLButtonElement>("[data-from-settings]")!;
    expect(action().textContent).toBe(t("missions.detail.allowBinding"));
    expect(action().getAttribute("aria-describedby")).toBe(comparison.id);
    expect(update).not.toHaveBeenCalled();
    click(action());
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
    const allowed = { ...mission, revision: "6", policy: { ...mission.policy, allowed_binding_ids: [previous.id, next.id] } };
    act(() => seedStore({ missions: [allowed] }));
    ui.rerender(<ModelReassignPicker reviewingRetry mission={allowed} task={task} action="retry" onClose={close} />);
    await flushAsync();
    expect(control).not.toHaveBeenCalled();
    expect(action().textContent).toBe(t("missions.detail.retryWithSelected"));
    act(() => { action().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })); });
    await flushAsync();
    expect(control).not.toHaveBeenCalled();
    click(action());
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      task_id: task.id, action: "retry", binding_id: next.id, expected_binding_revision: next.revision,
    }));
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["실패", "강도 변경", "기본 모델", "작업 배정"] as const)(
  "오피스에서 실행 기록과 배정 기준을 구분하고 확인한 모델로만 요청한다 · %s", async mode => {
    const client = installMockClient();
    const mission = fakeMission({ state: "paused" });
    const retry = mode === "실패" || mode === "강도 변경";
    const previous = mode === "강도 변경"
      ? { ...compatibleBinding(), model_id: "shared", effort: "low" }
      : { ...compatibleBinding(), runtime: "claude" as const, model_id: "old-model", provider_id: "anthropic", effort: null };
    const next = { ...(mode === "강도 변경" ? previous : compatibleBinding()), revision: "7",
      model_id: mode === "강도 변경" ? "shared" : "codex-new", effort: "high" };
    const bindings = previous.id === next.id ? [next] : [previous, next];
    mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
    mission.role_bindings = [{ role: "builder", primary_binding_id: previous.id, fallback_binding_ids: [] }];
    const task = fakeTask(mission.id, retry ? "failed" : "ready", {
      binding_id: mode === "기본 모델" ? null : previous.id, attempt_count: retry ? 1 : 0,
    });
    const runs = retry ? [fakeRun(mission.id, { ...task }, "failed", {
      binding_snapshot: previous, requested_model: previous.model_id,
      observed_model: mode === "실패" ? "actual-claude" : null,
    })] : [];
    seedStore({ missions: [mission], tasks: [task], runs });
    const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
    const policy = vi.spyOn(client, "missionPolicyUpdate");
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
      mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
    });
    const action = retry ? "retry" : "reassign";
    const ui = renderUi(<ModelReassignPicker office mission={mission} task={task} action={action} onClose={vi.fn()} />);
    try {
      await flushAsync();
      const option = ui.container.querySelector(`[data-model-option="${next.id}"]`)!;
      click(option);
      const compare = ui.container.querySelector("[data-testid=retry-comparison]")!;
      expect(option.getAttribute("aria-controls")).toBe(compare.id);
      const [before, after] = compare.querySelectorAll("div");
      expect(before.textContent).toContain(t(retry ? "missions.detail.reviewPrevious"
        : mode === "기본 모델" ? "missions.crew.default" : "missions.detail.reviewAssigned"));
      expect(before.textContent).toContain(mode === "실패" ? "actual-claude" : previous.model_id);
      expect(before.textContent).toContain("Effort " + (previous.effort ?? t("missions.settings.effortDefault")));
      expect(after.textContent).toContain(t(retry ? "missions.detail.reviewNext" : "missions.detail.reviewAssignment"));
      expect(after.textContent).toContain(next.model_id);
      expect(after.textContent).toContain("Effort high");
      expect(after.textContent).not.toContain("anthropic");
      const confirm = ui.container.querySelector("button.primary")!;
      expect(confirm.getAttribute("aria-describedby")).toBe(compare.id);
      act(() => { confirm.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })); });
      expect(list).toHaveBeenCalledTimes(1);
      expect(control).not.toHaveBeenCalled();
      click(confirm);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({
        task_id: task.id, action, binding_id: next.id, expected_binding_revision: next.revision,
      }));
      expect(policy).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  });

it.each([false, true])("복구 대기 중 같은 연결이 바뀌면 교체된 작업의 실행과 비교한 뒤 배정한다 (오피스 %s)", async office => {
  const client = installMockClient();
  const mission = fakeMission();
  const previous = { ...compatibleBinding(), model_id: "builder-model", effort: "high" };
  const edited = { ...previous, revision: "8", effort: "low" };
  mission.policy.allowed_binding_ids = [edited.id];
  const old = fakeTask(mission.id, "superseded", { binding_id: previous.id });
  const peer = fakeTask(mission.id, "superseded", { binding_id: previous.id });
  const task = fakeTask(mission.id, "blocked", { binding_id: edited.id, replacement_of: old.id,
    attempt_count: 0, blocked_code: "binding_changed" });
  const failure = fakeRun(mission.id, { ...old }, "failed", { binding_snapshot: previous,
    requested_model: previous.model_id, ended_at: old.updated_at });
  const unrelated = fakeRun(mission.id, { ...peer }, "failed", { binding_snapshot: previous,
    observed_model: "parallel-builder", ended_at: peer.updated_at });
  seedStore({ missions: [mission], tasks: [old, peer, task], runs: [failure, unrelated] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [edited] });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const ui = renderUi(<ModelReassignPicker office={office} mission={mission} task={task} action="reassign" onClose={vi.fn()} />);
  try {
    await flushAsync();
    expect(ui.container.textContent).toContain(t("missions.detail.reviewRepair"));
    expect(ui.container.textContent).not.toContain(t("missions.detail.assignOnPick"));
    click(ui.container.querySelector("[data-model-option]"));
    await flushAsync();
    expect(control).not.toHaveBeenCalled();
    const compare = ui.container.querySelector("[data-testid=retry-comparison]")!;
    expect(compare.firstElementChild?.textContent).toContain(t("missions.detail.replacedAttempt"));
    expect(compare.firstElementChild?.textContent).toContain("Effort high");
    expect(compare.lastElementChild?.textContent).toContain("Effort low");
    expect(compare.textContent).not.toContain("parallel-builder");
    click(ui.container.querySelector("[data-testid=confirm-model-assignment]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      task_id: task.id, action: "reassign", binding_id: edited.id, expected_binding_revision: edited.revision,
    }));
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["unsent", "may_have_sent", "acknowledged"] as const)(
  "오피스 재시도에서 미전송이 확인된 직전 시도에만 표시한다 · %s", async dispatch => {
    const client = installMockClient();
    const mission = fakeMission();
    const previous = { ...compatibleBinding(), model_id: "previous" };
    const next = { ...compatibleBinding(), model_id: "alternative" };
    mission.policy.allowed_binding_ids = [previous.id, next.id];
    const task = fakeTask(mission.id, "failed", { binding_id: previous.id });
    const run = fakeRun(mission.id, task, "failed", {
      binding_snapshot: previous, requested_model: previous.model_id, failure_code: "INTERNAL", dispatch_state: dispatch,
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [previous, next] });
    const control = vi.spyOn(client, "missionTaskControl");
    const ui = renderUi(<ModelReassignPicker office mission={mission} task={task} action="retry" onClose={vi.fn()} />);
    try {
      await flushAsync();
      const marker = t("missions.notice.cliNotSent");
      const option = (id: string) => ui.container.querySelector(`[data-model-option="${id}"]`)!;
      expect(option(previous.id).textContent?.includes(marker)).toBe(dispatch === "unsent");
      expect(option(next.id).textContent).not.toContain(marker);
      click(option(previous.id));
      expect(ui.container.querySelector("[data-testid=confirm-model-retry]")!.textContent?.includes(marker))
        .toBe(dispatch === "unsent");
      click(option(next.id));
      const comparison = ui.container.querySelector("[data-testid=retry-comparison]")!;
      expect(comparison.firstElementChild!.textContent?.includes(marker)).toBe(dispatch === "unsent");
      expect(comparison.lastElementChild!.textContent).not.toContain(marker);
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each([false, true])("재시도 확정 버튼의 설명에 직전 실패와 같은 설정임을 표시한다 (설정 복귀 %s)", async reviewingRetry => {
  const client = installMockClient();
  const mission = fakeMission();
  const previous = { ...compatibleBinding(), model_id: "same-model" };
  const copy = { ...previous, id: crypto.randomUUID(), label: "Copy" };
  const alternative = { ...previous, id: crypto.randomUUID(), model_id: "another-model" };
  const bindings = [previous, copy, alternative];
  mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
  const task = fakeTask(mission.id, "failed", { binding_id: previous.id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: previous });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  if (reviewingRetry) useMissionUiStore.getState().openTaskDetail(mission.id, task.id, undefined, {
    id: copy.id, revision: copy.revision, openPicker: true, guard: selectTaskActionGuard(useMissionStore.getState(), task),
  });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    reviewingRetry={reviewingRetry} onClose={vi.fn()} />);
  const description = () => {
    const confirm = ui.container.querySelector("[data-testid=confirm-model-retry]")!;
    return document.getElementById(confirm.getAttribute("aria-describedby")!)!.textContent;
  };
  try {
    await flushAsync();
    if (!reviewingRetry) click(ui.container.querySelector(`[data-model-option="${copy.id}"]`));
    expect(description()).toContain(t("missions.detail.sameFailedSettings"));
    expect(description()).not.toContain(t("missions.detail.lastFailedBinding"));
    if (!reviewingRetry) {
      click(ui.container.querySelector(`[data-model-option="${previous.id}"]`));
      expect(description()).toContain(t("missions.detail.lastFailedBinding"));
      expect(description()).not.toContain(t("missions.detail.sameFailedSettings"));
      click(ui.container.querySelector(`[data-model-option="${alternative.id}"]`));
      expect(description()).not.toContain(t("missions.detail.lastFailedBinding"));
      expect(description()).not.toContain(t("missions.detail.sameFailedSettings"));
    }
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("같은 이름과 모델의 연결을 재시도 비교에서도 구분한다 (설정 복귀 %s)", async reviewingRetry => {
  const client = installMockClient();
  const mission = fakeMission();
  const [previous, next] = ["111111", "222222"].map(suffix => ({
    ...compatibleBinding(), id: "11111111-1111-4111-8111-111111" + suffix, revision: "2",
    label: "Team", model_id: "shared-model", provider_id: "shared-provider",
    credential_ref: "keyring:" + crypto.randomUUID(), endpoint_ref: crypto.randomUUID(),
  }));
  mission.policy.allowed_binding_ids = [previous.id, next.id];
  const task = fakeTask(mission.id, "failed", { binding_id: previous.id });
  const failure = fakeRun(mission.id, { ...task }, "failed", {
    binding_snapshot: previous, requested_model: previous.model_id,
  });
  seedStore({ missions: [mission], tasks: [task], runs: [failure] });
  if (reviewingRetry) useMissionUiStore.getState().openTaskDetail(mission.id, task.id, undefined, {
    id: next.id, revision: next.revision, openPicker: true, guard: selectTaskActionGuard(useMissionStore.getState(), task),
  });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [previous, next] });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    reviewingRetry={reviewingRetry} onClose={vi.fn()} />);
  try {
    await flushAsync();
    if (!reviewingRetry) click(ui.container.querySelector(`[data-model-option="${next.id}"]`));
    const comparison = ui.container.querySelector("[data-testid=retry-comparison]")!;
    const [before, after] = comparison.querySelectorAll("div");
    expect(before.textContent).toContain(previous.id.slice(-6));
    expect(after.textContent).toContain(next.id.slice(-6));
    for (const binding of [previous, next]) {
      expect(ui.container.innerHTML).not.toContain(binding.credential_ref);
      expect(ui.container.innerHTML).not.toContain(binding.endpoint_ref);
    }
    expect(control).not.toHaveBeenCalled();
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "retry", binding_id: next.id }));
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("재시도 확정 전에 현재 미션의 비용 대기 사유를 선택과 사용량에 맞춰 갱신한다 (오피스 %s)", async office => {
  const client = installMockClient();
  const mission = fakeMission();
  const unknown = { ...compatibleBinding(), model_id: "unpriced" };
  const exact = { ...compatibleBinding(), model_id: "exact", estimated_run_cost_usd_micros: "1000" };
  const over = { ...compatibleBinding(), model_id: "over", estimated_run_cost_usd_micros: "1001" };
  const bindings = [unknown, exact, over];
  mission.policy.allowed_binding_ids = bindings.map(b => b.id);
  mission.policy.max_cost_usd_micros = "2500";
  mission.policy.unknown_cost = "block";
  const task = fakeTask(mission.id, "failed", { binding_id: unknown.id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: unknown });
  run.usage.cost_usd_micros = "1500";
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<ModelReassignPicker office={office} mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  const choose = (id: string) => click(ui.container.querySelector(`[data-model-option="${id}"]`));
  const hint = () => ui.container.querySelector("[data-testid=retry-cost-hint]");
  try {
    await flushAsync();
    choose(unknown.id);
    expect(hint()?.textContent).toBe(t("missions.detail.retryMissingEstimate"));
    const confirm = ui.container.querySelector("[data-testid=confirm-model-retry]")!;
    expect(document.getElementById(confirm.getAttribute("aria-describedby")!)?.contains(hint())).toBe(true);
    choose(over.id);
    expect(hint()?.textContent).toBe(t("missions.detail.retryOverBudget", { estimate: "0.001001", remaining: "0.001000" }));
    choose(exact.id);
    expect(hint()).toBeNull();
    const cost = (value: string | null) => act(() => seedStore({ runs: [
      { ...run, usage: { ...run.usage, cost_usd_micros: value } },
    ] }));
    cost("2500");
    expect(hint()?.textContent).toBe(t("missions.detail.retryCapReached"));
    cost(null);
    expect(hint()?.textContent).toBe(t("missions.detail.retryUnpricedHistory"));
    act(() => seedStore({ runs: [{
      ...run, dispatch_state: "unsent", usage: { ...run.usage, cost_usd_micros: null },
    }] }));
    expect(hint()).toBeNull();
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["비용 변경", "비용 삭제", "자원 변경"] as const)(
  "오피스에서 같은 모델 연결의 비용·자원 변경을 재시도 확정 전에 알린다 · %s", async mode => {
    const client = installMockClient();
    const mission = fakeMission();
    const previous = { ...compatibleBinding(), model_id: "shared", estimated_run_cost_usd_micros: "1250000" };
    const current = { ...previous, revision: "2",
      estimated_run_cost_usd_micros: mode === "비용 삭제" ? null : mode === "비용 변경" ? "1250001" : "1250000",
      resource_policy: { ...previous.resource_policy, cpu_slots: mode === "자원 변경" ? 2 : 1 },
    };
    const other = { ...previous, id: crypto.randomUUID(), model_id: "other" };
    mission.policy.allowed_binding_ids = [current.id, other.id];
    const task = fakeTask(mission.id, "failed", { binding_id: previous.id });
    const run = fakeRun(mission.id, task, "failed", { binding_snapshot: previous, requested_model: previous.model_id });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [current, other] });
    const control = vi.spyOn(client, "missionTaskControl");
    const ui = renderUi(<ModelReassignPicker office mission={mission} task={task} action="retry" onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(`[data-model-option="${current.id}"]`));
      const compare = () => ui.container.querySelector("[data-testid=retry-comparison]")!;
      const confirm = ui.container.querySelector("[data-testid=confirm-model-retry]")!;
      expect(confirm.getAttribute("aria-describedby")).toBe(compare().id);
      const notice = mode === "자원 변경" ? t("missions.detail.resourcesChanged")
        : t("missions.detail.estimateChanged", { before: "$1.250000",
          after: mode === "비용 삭제" ? t("missions.detail.noEstimate") : "$1.250001" });
      expect(compare().textContent).toContain(notice);
      if (mode === "자원 변경") expect(compare().textContent).toContain(t("hosts.resourceCpu") + " 1 → 2");
      click(ui.container.querySelector(`[data-model-option="${other.id}"]`));
      expect(compare().textContent).not.toContain(notice);
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each(["allowed", "other-account", "different-cost", "different-version", "not-allowed", "ambiguous"] as const)(
  "강도 오류의 기본값 비교는 이미 허용한 동일 실행 조건에만 제공한다 · %s", async mode => {
    const client = installMockClient();
    const selected = { ...compatibleBinding(), model_id: "alpha", effort: "high" };
    const fallback = { ...selected, id: crypto.randomUUID(), effort: null, revision: "8",
      ...(mode === "other-account" && { credential_ref: "other" }),
      ...(mode === "different-version" && { runtime_version: "different" }),
      ...(mode === "different-cost" && { estimated_run_cost_usd_micros: "901" }) };
    const bindings = [selected, fallback, ...["one", "two", "three"].map(model_id =>
      ({ ...compatibleBinding(), model_id, effort: "medium" }))];
    if (mode === "ambiguous") bindings.push({ ...fallback, id: crypto.randomUUID() });
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = bindings.filter(item => mode !== "not-allowed" || item !== fallback).map(item => item.id);
    const task = fakeTask(mission.id, "failed", { binding_id: selected.id });
    seedStore({ missions: [mission], tasks: [task] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
    const probe = vi.spyOn(client, "bindingProbe").mockRejectedValueOnce(
      new RpcClientError("MODEL_UNAVAILABLE", "rejected", false, { reason_code: "codex_effort" }));
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
      mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
    });
    const update = vi.spyOn(client, "missionPolicyUpdate");
    const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.detail.filterEffort")}"]`)!;
      setValue(filter, "high");
      click(ui.container.querySelector(`[data-model-option="${selected.id}"]`));
      const confirm = () => click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
      confirm();
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.codexSession.effort"));
      const compare = ui.container.querySelector("[data-testid=compare-default-effort]");
      if (mode === "allowed") {
        click(compare);
        expect(ui.container.querySelector<HTMLSelectElement>(".mission-retry-effort select")?.value).toBe(fallback.id);
        expect(probe).toHaveBeenCalledTimes(1);
        expect(control).not.toHaveBeenCalled();
        confirm();
        await flushAsync();
        expect(control).toHaveBeenCalledWith(expect.objectContaining({ binding_id: fallback.id, expected_binding_revision: "8" }));
      } else {
        expect(compare).toBeNull();
        expect(ui.container.querySelector("[data-testid=compare-saved-effort]")).toBeNull();
        expect(ui.container.querySelector("[data-testid=show-retry-efforts]")).toBeNull();
        expect(control).not.toHaveBeenCalled();
      }
      expect(update).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each(["one", "several", "model", "changed", "duplicate-default"] as const)(
  "Codex 강도 거절 후 필터에 가려진 저장 강도를 비교하고 확인한 연결만 재시도한다 · %s", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const high = { ...compatibleBinding(), model_id: "alpha", effort: "high" };
    const low = { ...high, id: crypto.randomUUID(), effort: "low", revision: "7" };
    const medium = { ...high, id: crypto.randomUUID(), effort: "medium" };
    const other = { ...high, id: crypto.randomUUID(), effort: null, credential_ref: "other" };
    const expensive = { ...high, id: crypto.randomUUID(), effort: "max", estimated_run_cost_usd_micros: "901" };
    const bindings = [high, low, medium, other, expensive,
      ...(mode === "duplicate-default" ? [1, 2].map(() => ({ ...high, id: crypto.randomUUID(), effort: null })) : [])];
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = bindings.filter(item => item !== medium || mode === "several").map(item => item.id);
    const task = fakeTask(mission.id, "failed", { binding_id: high.id, active_run_id: null });
    seedStore({ missions: [mission], tasks: [task] });
    const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
    const probe = vi.spyOn(client, "bindingProbe").mockRejectedValueOnce(
      new RpcClientError("MODEL_UNAVAILABLE", "rejected", false, { reason_code: mode === "model" ? "codex_model" : "codex_effort" }));
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
      mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
    });
    const update = vi.spyOn(client, "missionPolicyUpdate");
    const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-model-search input")!;
      setValue(search, "Alpha Effort high");
      const option = () => ui.container.querySelector(`[data-model-option="${high.id}"]`);
      click(option());
      const confirm = () => click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
      confirm();
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=compare-default-effort]")).toBeNull();
      const compare = ui.container.querySelector<HTMLSelectElement | HTMLButtonElement>("[data-testid=compare-saved-effort]");
      if (mode === "model") {
        expect(option()?.textContent).toContain(t("missions.detail.modelRejected"));
        expect(compare).toBeNull();
        expect(ui.container.querySelector("[data-testid=show-retry-efforts]")).toBeNull();
        setValue(search, "Alpha");
        const sibling = ui.container.querySelector(`[data-model-option="${low.id}"]`);
        expect(sibling?.textContent).not.toContain(t("missions.detail.modelRejected"));
        click(sibling);
        expect(ui.container.querySelector(".mission-retry-effort")).toBeNull();
        expect(control).not.toHaveBeenCalled();
        return;
      }
      expect(option()?.textContent).toContain(t("missions.detail.effortRejected"));
      if (mode === "several") {
        const select = compare as HTMLSelectElement;
        expect([...select.options].map(item => item.value)).toEqual(["", low.id, medium.id]);
        setValue(select, low.id);
      } else {
        expect(compare?.textContent).toBe(t("missions.detail.compareSavedEffort", { effort: "low" }));
        click(compare);
      }
      expect(search.value).toBe("Alpha");
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-retry-effort select"));
      expect(ui.container.querySelector("[data-testid=retry-comparison]")?.lastElementChild?.textContent).toContain("Effort low");
      expect(probe).toHaveBeenCalledTimes(1);
      expect(control).not.toHaveBeenCalled();
      if (mode === "changed") list.mockResolvedValue({ bindings: bindings.map(item =>
        item === low ? { ...low, effort: "medium", revision: "8" } : item) });
      confirm();
      await flushAsync();
      if (mode === "changed") {
        expect(probe).toHaveBeenCalledTimes(1);
        expect(control).not.toHaveBeenCalled();
        expect(ui.container.textContent).toContain(t("missions.detail.bindingChanged"));
      } else {
        expect(control).toHaveBeenCalledTimes(1);
        expect(control).toHaveBeenCalledWith(expect.objectContaining({ binding_id: low.id, expected_binding_revision: "7" }));
      }
      expect(update).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each([true, false])("이름 검색으로 같은 강도의 연결 하나만 남아도 다른 강도를 안전하게 비교한다 · office %s", async office => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const high = { ...compatibleBinding(), label: "Alpha", model_id: "shared", effort: "high" };
  const copy = { ...high, id: crypto.randomUUID(), label: "Beta", revision: "8" };
  const low = { ...high, id: crypto.randomUUID(), effort: "low", revision: "4" };
  const bindings = [high, copy, low, ...["one", "two"].map(model_id => ({ ...compatibleBinding(), model_id }))];
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = bindings.map(item => item.id);
  const task = fakeTask(mission.id, "failed", { binding_id: high.id });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const probe = vi.spyOn(client, "bindingProbe");
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const ui = renderUi(<ModelReassignPicker office={office} mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  const option = (id: string) => ui.container.querySelector(`[data-model-option="${id}"]`);
  const effort = () => ui.container.querySelector<HTMLSelectElement>(".mission-retry-effort select");
  try {
    await flushAsync();
    const search = ui.container.querySelector<HTMLInputElement>(".mission-model-search input")!;
    setValue(search, "Alpha");
    expect(option(copy.id)).toBeNull();
    click(option(low.id));
    expect(effort()).toBeNull();
    expect(ui.container.querySelector("[data-testid=show-retry-efforts]")).toBeNull();
    setValue(search, "shared");
    click(option(copy.id));
    expect(effort()?.value).toBe(copy.id);
    expect(effort()?.selectedOptions[0].textContent).toBe("high · Beta");
    expect([...effort()!.options].map(item => item.value)).toEqual([copy.id, low.id]);
    setValue(effort()!, low.id);
    expect(document.activeElement).toBe(effort());
    expect(effort()?.selectedOptions[0].textContent).toBe("low · Alpha");
    expect(option(low.id)?.getAttribute("aria-pressed")).toBe("true");
    expect([...effort()!.options].map(item => item.value)).toEqual([copy.id, low.id]);
    setValue(effort()!, copy.id);
    expect(option(copy.id)?.getAttribute("aria-pressed")).toBe("true");
    expect(ui.container.querySelector("[data-testid=retry-comparison]")?.lastElementChild?.textContent).toContain("Beta");
    if (!office) {
      click(option(low.id));
      expect(effort()).toBeNull();
    }
    expect(probe).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    const confirmed = office ? copy : low;
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ binding_id: confirmed.id, expected_binding_revision: confirmed.revision }));
  } finally { ui.unmount(); client.dispose(); }
});

it.each([true,false])("같은 모델의 강도 선택은 보이는 허용 연결만 비교하고 확정 전에는 재시도하지 않는다 · office %s", async office => {
  const client = installMockClient();
  const low = { ...compatibleBinding(), model_id: "shared", effort: "low", revision: "2" };
  const high = { ...low, id: crypto.randomUUID(), effort: "high", revision: "3" };
  const other = { ...low, id: crypto.randomUUID(), effort: "medium", credential_ref: "other-account" };
  const costly = { ...low, id: crypto.randomUUID(), effort: "max", estimated_run_cost_usd_micros: "100" };
  const extra = { ...low, id: crypto.randomUUID(), effort: null };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [low.id, high.id, other.id, costly.id];
  const task = fakeTask(mission.id, "failed", { binding_id: low.id });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [low, high, other, costly, extra] });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const ui = renderUi(<ModelReassignPicker office={office} mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  const effort = () => ui.container.querySelector<HTMLSelectElement>(".mission-retry-effort select")!;
  try {
    await flushAsync();
    const scope = ui.container.querySelector("[data-testid=reassign-picker]")!.getAttribute("aria-describedby")!;
    expect(document.getElementById(scope)?.textContent).toContain("#" + (task.ordinal + 1) + " · " + roleLabel(t, task.role));
    click(ui.container.querySelector(`[data-model-option="${low.id}"]`));
    expect([...effort().options].map(item => item.value)).toEqual([low.id,high.id]);
    setValue(effort(),high.id);
    expect(document.activeElement).toBe(effort());
    expect(effort().value).toBe(high.id);
    expect(ui.container.querySelector("[data-testid=retry-comparison]")?.lastElementChild?.textContent).toContain("Effort high");
    expect(control).not.toHaveBeenCalled();
    const filter = ui.container.querySelector<HTMLSelectElement>(`select[aria-label="${t("missions.detail.filterEffort")}"]`)!;
    const search = ui.container.querySelector<HTMLInputElement>(".mission-model-search input")!;
    setValue(search, office ? "Shared Effort high" : "shared");
    setValue(filter,"high");
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    click(ui.container.querySelector(`[data-model-option="${high.id}"]`));
    expect(effort()).toBeNull();
    const show = ui.container.querySelector("[data-testid=show-retry-efforts]");
    expect(show?.textContent).toBe(t("missions.detail.showHiddenEfforts", { count: 1 }));
    click(show);
    expect(filter.value).toBe("*");
    expect(search.value).toBe(office ? "Shared" : "shared");
    expect(document.activeElement).toBe(effort());
    expect(effort().value).toBe(high.id);
    expect([...effort().options].map(item => item.value)).toEqual([low.id, high.id]);
    expect(ui.container.querySelector("[data-testid=show-retry-efforts]")).toBeNull();
    expect(control).not.toHaveBeenCalled();
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({binding_id:high.id, expected_binding_revision:"3"}));
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["AUTH_REQUIRED", "MODEL_UNAVAILABLE"] as const)("설정 복귀 후 전체 목록에서 다시 고른 연결에만 %s 오류를 복원한다", async code => {
  const client = installMockClient();
  const mission = fakeMission();
  const failed = { ...compatibleBinding(), model_id: "target" };
  const other = { ...compatibleBinding(), model_id: "other", credential_ref: "other-login" };
  mission.policy.allowed_binding_ids = [failed.id, other.id];
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  useMissionUiStore.getState().openTaskDetail(mission.id, task.id, undefined, {
    id: failed.id, revision: failed.revision, openPicker: true, guard: selectTaskActionGuard(useMissionStore.getState(), task),
  });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [failed, other] });
  const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(new RpcClientError(code, "rejected"));
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker reviewingRetry mission={mission} task={task} action="retry"
    onClose={vi.fn()} onOpenSettings={vi.fn()} />);
  try {
    await flushAsync();
    const confirm = () => ui.container.querySelector('[data-testid="confirm-model-retry"]')!;
    const choose = (id: string) => {
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.showAllBindings"))!);
      click(ui.container.querySelector(`[data-model-option="${id}"]`));
      expect(confirm().getAttribute("data-model-option")).toBe(id);
    };
    click(confirm());
    await flushAsync();
    const notice = () => ui.container.querySelector('[data-testid="mission-error-message"]');
    const settings = t("missions.detail.openAuthBinding", { model: "Codex · target" });
    const message = notice()!.textContent;
    choose(other.id);
    expect(notice()).toBeNull();
    expect(ui.container.textContent).not.toContain(settings);
    choose(failed.id);
    const expectRecovery = () => {
      expect(notice()!.textContent).toBe(message);
      expect(confirm().getAttribute("aria-describedby")?.split(" ")).toContain(notice()!.id);
      expect(ui.container.textContent?.includes(settings)).toBe(code === "AUTH_REQUIRED");
    };
    expectRecovery();
    vi.mocked(client.bindingList).mockResolvedValue({ bindings: [{ ...failed }, { ...other, revision: "2" }] });
    act(() => notifyBindingEdited(client, other.id));
    await flushAsync();
    expectRecovery();
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!);
    await flushAsync();
    expect(notice()).toBeNull();
    expect(ui.container.textContent).not.toContain(settings);
    expect(confirm().getAttribute("data-model-option")).toBe(failed.id);
    expect(control).toHaveBeenCalledOnce();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["목록", "오피스", "설정 복귀"])("다른 인증 후보가 없으면 재시도 전에 선택한 연결의 설정을 연다 · %s", async view => {
  const reviewingRetry = view === "설정 복귀";
  const client = installMockClient();
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission();
  const failed = { ...compatibleBinding(), model_id: "old", credential_ref: "private-login" };
  const shared = { ...failed, id: crypto.randomUUID(), model_id: "next" };
  mission.policy.allowed_binding_ids = [failed.id, shared.id];
  const task = fakeTask(mission.id, "failed", { binding_id: failed.id });
  const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: failed });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  if (reviewingRetry) useMissionUiStore.getState().openTaskDetail(mission.id, task.id, undefined, {
    id: shared.id, revision: shared.revision, openPicker: true, guard: selectTaskActionGuard(useMissionStore.getState(), task),
  });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [failed, shared] });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const onClose = vi.fn();
  const ui = renderUi(<ModelReassignPicker office={view === "오피스"} reviewingRetry={reviewingRetry} mission={mission} task={task} action="retry"
    onClose={onClose} onOpenSettings={vi.fn()} />);
  try {
    await flushAsync();
    if (!reviewingRetry) click(ui.container.querySelector(`[data-model-option="${shared.id}"]`));
    expect(ui.container.querySelector("[data-testid=retry-shared-auth]")).not.toBeNull();
    expect(ui.container.querySelector("[data-testid=retry-other-auth]")).toBeNull();
    expect(ui.container.innerHTML).not.toContain("private-login");
    const label = t("missions.detail.openAuthBinding", { model: "Codex · next" });
    const buttons = ui.container.querySelectorAll(reviewingRetry ? "[data-retry-review] button" : ".mission-retry-selection button");
    const settings = [...buttons].filter(b => b.textContent === label);
    expect(settings).toHaveLength(1);
    click(settings[0]!);
    expect(useWorkbenchStore.getState()).toMatchObject({
      page: "settings", settingsGroup: "missions", settingsBindingId: shared.id,
      settingsBindingOrigin: { missionId: mission.id, taskId: task.id,
        retryGuard: { taskId: task.id, attemptCount: task.attempt_count, failedRunId: run.id } },
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); useWorkbenchStore.setState(previous); client.dispose(); }
});

it.each([false, true])("인증 실패 후 강도만 바꾼 연결을 구분하고 다른 인증 후보로 이동만 한다 · 오피스 %s", async office => {
  const client = installMockClient();
  const before = { ...compatibleBinding(), model_id: "same", effort: "low", credential_ref: "private-before" };
  const high = { ...before, id: crypto.randomUUID(), effort: "high" };
  const other = { ...before, id: crypto.randomUUID(), model_id: "other", effort: null, credential_ref: "private-other" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [before.id, high.id, other.id];
  const task = fakeTask(mission.id, "failed", { binding_id: before.id });
  const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: before });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [before, high, other] });
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker office={office} mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const options = ui.container.querySelectorAll<HTMLButtonElement>("[data-model-option]");
    expect([...options].map(button => button.dataset.modelOption)).toEqual([other.id, high.id, before.id]);
    const shared = t("missions.detail.sharedAuthOption");
    expect(options[0].textContent).not.toContain(shared);
    expect(options[1].textContent).toContain(shared);
    expect(options[1].textContent).not.toContain(t("missions.blocked.authRequired"));
    expect(options[0].textContent).toContain("Effort " + t("missions.settings.effortDefault"));
    click(options[1]);
    expect(ui.container.querySelector("[data-testid=retry-shared-auth]")?.textContent)
      .toBe(t("missions.error.sharedAuthSettings", { runtime: "Codex" }));
    expect(ui.container.innerHTML).not.toMatch(/private-before|private-other/);
    click(ui.container.querySelector("[data-testid=retry-other-auth]"));
    expect(document.activeElement).toBe(options[0]);
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    click(options[0]);
    expect(ui.container.querySelector("[data-testid=retry-shared-auth]")).toBeNull();
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([
  ["MODEL_UNAVAILABLE", "missions.blocked.modelUnavailable", true],
  ["AUTH_REQUIRED", "missions.blocked.authRequired", false],
  ["INTERNAL", null, true],
] as const)("강도 메뉴에서 거절된 연결에만 사유를 표시한다 · %s", async (code, reason, office) => {
  const client = installMockClient();
  const low = { ...compatibleBinding(), model_id: "shared", effort: "low" };
  const high = { ...low, id: crypto.randomUUID(), effort: "high" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [low.id, high.id];
  const task = fakeTask(mission.id, "failed", { binding_id: low.id, active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [low, high] });
  const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(new RpcClientError(code, "failed"));
  const ui = renderUi(<ModelReassignPicker office={office} mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  const effort = () => ui.container.querySelector<HTMLSelectElement>(".mission-retry-effort select")!;
  try {
    await flushAsync();
    click(ui.container.querySelector(`[data-model-option="${low.id}"]`));
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    const expected = reason ? "low · " + t(reason) : "low";
    expect(effort().selectedOptions[0].textContent).toBe(expected);
    setValue(effort(), high.id);
    expect(effort().value).toBe(high.id);
    const highLabel = code === "AUTH_REQUIRED" ? "high · " + t("missions.detail.sharedAuthOption") : "high";
    expect([...effort().options].map(option => option.textContent)).toEqual([expected, highLabel]);
    expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
    expect(!!ui.container.querySelector("[data-testid=retry-shared-auth]")).toBe(code === "AUTH_REQUIRED");
    expect(control).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["확정", "연결 변경", "취소"] as const)("일반 재시도에서 마지막으로 비교한 모델만 확정한다 · %s", async mode => {
  const client = installMockClient();
  const low = { ...compatibleBinding(), revision: "2", model_id: "same-model", effort: "low" };
  const high = { ...low, id: crypto.randomUUID(), revision: "3", effort: "high" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [low.id, high.id];
  const task = fakeTask(mission.id, "failed", { binding_id: low.id });
  seedStore({ missions: [mission], tasks: [task] });
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [low, high] });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const close = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={close} />);
  try {
    await flushAsync();
    const picker = ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]")!;
    const buttons = picker.querySelectorAll<HTMLButtonElement>("[data-model-option]");
    const confirm = () => picker.querySelector<HTMLButtonElement>("[data-testid=confirm-model-retry]");
    expect(confirm()).toBeNull();
    click(buttons[0]);
    const previous = confirm()!;
    click(buttons[1]);
    expect(previous.isConnected).toBe(false);
    expect(document.activeElement).toBe(buttons[1]);
    expect(buttons[0].getAttribute("aria-pressed")).toBe("false");
    const comparison = picker.querySelector("[data-testid=retry-comparison]")!;
    expect(comparison.lastElementChild?.textContent).toContain("Effort high");
    expect(confirm()?.getAttribute("aria-describedby")).toBe(comparison.id);
    act(() => { confirm()!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })); });
    await flushAsync();
    expect(list).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
    if (mode === "취소") {
      pressKey(picker, "Escape");
      expect(close).toHaveBeenCalledOnce();
    } else {
      if (mode === "연결 변경") list.mockResolvedValue({ bindings: [low, { ...high, revision: "4", effort: "medium" }] });
      click(confirm());
      await flushAsync();
      if (mode === "연결 변경") {
        expect(confirm()).toBeNull();
        expect(picker.textContent).toContain(t("missions.detail.bindingChanged"));
      } else {
        expect(control).toHaveBeenCalledWith(expect.objectContaining({
          action: "retry", binding_id: high.id, expected_binding_revision: high.revision,
        }));
      }
    }
    expect(control).toHaveBeenCalledTimes(mode === "확정" ? 1 : 0);
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("모델 선택지에서 Escape로 재배정을 취소하면 선택기를 연 버튼으로 초점이 돌아간다", async () => {
  const opener = document.body.appendChild(document.createElement("button"));
  opener.focus();
  const { ui, client, onClose } = openPicker("reassign");
  const control = vi.spyOn(client, "missionTaskControl");
  try {
    await flushAsync();
    const choice = ui.container.querySelector("button")!;
    choice.focus();
    const escape = (isComposing: boolean) => new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true, isComposing,
    });
    act(() => { choice.dispatchEvent(escape(true)); });
    expect(onClose).not.toHaveBeenCalled();
    const event = escape(false);
    act(() => { choice.dispatchEvent(event); });
    expect(onClose).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(opener);
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    opener.remove();
  }
});

it.each(["ko", "en"] as const)("%s 재연결 후 목록을 다시 읽고 허용된 모델이 없는 경우를 안내한다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  setMissionClient(null);
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  seedStore({ missions: [mission], tasks: [task] });
  const onClose = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={onClose} />);
  try {
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.detail.reassignLoadFailed"));
    expect(ui.container.textContent).not.toContain(t("missions.detail.retryNotStarted"));
    expect(ui.container.textContent).toContain(t("missions.sync.noClient"));
    expect(ui.container.textContent).not.toContain(t("missions.detail.reassignEmpty"));

    const list = vi.spyOn(client, "bindingList").mockRejectedValueOnce(new Error("offline"));
    let finish!: (result: Awaited<ReturnType<typeof client.bindingList>>) => void;
    list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const control = vi.spyOn(client, "missionTaskControl");
    act(() => setMissionClient(client));
    await flushAsync();
    expect(list).toHaveBeenCalledTimes(1);
    click(ui.container.querySelector('[data-action="retry"]')!);
    expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.detail.reassignLoading"));
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    const cancel = ui.container.querySelector("button")!;
    cancel.focus();
    await act(async () => { finish({ bindings: [compatibleBinding()] }); });
    expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.detail.reassignEmpty"));
    expect(document.activeElement).toBe(cancel);
    expect(list).toHaveBeenCalledTimes(2);
    expect(control).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
  }
});

it.each(["허용 완료", "연결 변경", "조회 실패"] as const)("추가 모델 허용 중 다른 입력란으로 이동한 초점을 유지한다 · %s", async outcome => {
  const { ui, client, mission, first, second, updatePolicy } = openPicker("retry");
  const outside = document.body.appendChild(document.createElement("input"));
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  try {
    await flushAsync();
    let finish!: () => void;
    vi.mocked(client.bindingList).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "조회 실패") reject(new Error("offline"));
        else resolve({ bindings: [first, outcome === "연결 변경" ? { ...second, model_id: "changed" } : second] });
      };
    }));
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    click(picker.querySelector("button[aria-expanded=false]"));
    const allow = [...picker.querySelectorAll("button")].find(button => button.textContent?.includes(second.label))!;
    allow.focus();
    click(allow);
    expect(document.activeElement).toBe(picker);
    await flushAsync();
    outside.focus();
    await act(async () => finish());
    await flushAsync();
    if (outcome === "허용 완료") {
      expect(update).toHaveBeenCalledTimes(1);
      act(updatePolicy);
      expect(picker.textContent).toContain(t("missions.detail.newlyAllowed"));
    } else {
      expect(update).not.toHaveBeenCalled();
      expect(picker.querySelector('[role="alert"]')).not.toBeNull();
      expect(picker.textContent).not.toContain(t("missions.detail.retryNotStarted"));
      expect(picker.textContent?.includes(t("missions.detail.allowInterrupted"))).toBe(outcome === "조회 실패");
    }
    expect(document.activeElement).toBe(outside);
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    outside.remove();
  }
});

it.each(["허용 응답 전", "정책 동기화 전"] as const)("추가 허용 중 변경된 모델은 동기화 뒤 다시 읽고 이전 모델을 권하지 않는다 · %s", async mode => {
  const { ui, client, mission, second, updatePolicy } = openPicker("retry");
  const control = vi.spyOn(client, "missionTaskControl");
  let finish!: () => void;
  const update = vi.spyOn(client, "missionPolicyUpdate").mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
  }));
  try {
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    click(picker.querySelector("button[aria-expanded=false]"));
    click([...picker.querySelectorAll("button")].find(b => b.textContent?.includes(second.label))!);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    const edited = { ...second, label: "Updated", model_id: "changed-model", revision: "2" };
    const list = vi.mocked(client.bindingList).mockClear().mockResolvedValue({ bindings: [edited] });
    if (mode === "허용 응답 전") act(() => notifyBindingEdited(client, second.id));
    await act(async () => finish());
    await flushAsync();
    if (mode === "정책 동기화 전") act(() => notifyBindingEdited(client, second.id));
    expect(picker.querySelector("[data-testid=reassign-sync]")).not.toBeNull();
    expect(list).not.toHaveBeenCalled();
    act(updatePolicy);
    await flushAsync();
    expect(list).toHaveBeenCalledTimes(1);
    expect(picker.textContent).toContain(edited.model_id);
    expect(picker.textContent).not.toContain(second.label);
    expect(picker.textContent).not.toContain(t("missions.detail.newlyAllowed"));
    expect(control).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["비활성", "비활성 후 다른 연결 추가", "목록 누락"])("재시도 확정 직전에 사라진 선택은 실행하지 않고 복구 경로를 표시한다 · %s", async mode => {
  const previous = useWorkbenchStore.getState();
  const onOpenSettings = vi.fn();
  const { ui, client, mission, task, first, second, onClose } = openPicker("retry", true, onOpenSettings);
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const option = () => ui.container.querySelector(`[data-model-option="${first.id}"]`);
  const button = (label: string) => [...ui.container.querySelectorAll("button")].find(b => b.textContent === label);
  try {
    await flushAsync();
    click(option());
    vi.mocked(client.bindingList).mockResolvedValueOnce({
      bindings: mode !== "목록 누락" ? [{ ...first, enabled: false }, second] : [second],
    });
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(option()).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.detail.bindingChanged"));
    const refresh = button(t("missions.detail.refreshBindings"));
    expect(refresh).toBeDefined();
    if (mode !== "목록 누락") {
      expect(ui.container.textContent).toContain(t("missions.detail.disabledGrant", { model: "Codex · First" }));
      const repair = button(t("missions.detail.openDisabledBinding"));
      const manage = button(t("missions.detail.manageBindings"));
      expect(repair?.disabled).toBe(false);
      expect(manage?.disabled).toBe(false);
      if (mode === "비활성") {
        click(repair!);
        expect(onOpenSettings).not.toHaveBeenCalled();
        expect(useWorkbenchStore.getState()).toMatchObject({
          settingsBindingId: first.id, settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
        });
      } else {
        click(manage!);
        expect(onOpenSettings).toHaveBeenCalledOnce();
        expect(useWorkbenchStore.getState().settingsBindingId).not.toBe(first.id);
      }
      expect(onClose).toHaveBeenCalledOnce();
    } else {
      expect(ui.container.textContent).toContain(t("missions.settings.bindingGone"));
      click(refresh!);
      await flushAsync();
      expect(ui.container.textContent).not.toContain(t("missions.settings.bindingGone"));
      expect(option()?.getAttribute("aria-pressed")).toBe("false");
    }
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each(["비활성", "목록 누락"])("허용 중 사용할 수 없게 된 연결은 실행 없이 복구를 안내한다 · %s", async mode => {
  const previous = useWorkbenchStore.getState();
  const { ui, client, mission, task, first, second, updatePolicy } = openPicker("retry", false, vi.fn());
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  try {
    await flushAsync();
    click(ui.container.querySelector("button[aria-expanded=false]"));
    const option = () => ui.container.querySelector(`[data-model-option="${second.id}"]`);
    click(option());
    await flushAsync();
    vi.mocked(client.bindingList).mockResolvedValue({
      bindings: mode === "비활성" ? [first, { ...second, enabled: false }] : [first],
    });
    act(() => notifyBindingEdited(client, second.id));
    act(updatePolicy);
    await flushAsync();
    expect(option()).toBeNull();
    expect(ui.container.textContent).not.toContain(t("missions.detail.newlyAllowed"));
    const recovery = [...ui.container.querySelectorAll("button")]
      .find(button => button.textContent === t("missions.detail.openDisabledBinding"));
    if (mode === "비활성") {
      expect(ui.container.textContent).toContain(t("missions.detail.disabledGrant", { model: "Codex · Second" }));
      click(recovery!);
      expect(useWorkbenchStore.getState()).toMatchObject({
        settingsBindingId: second.id, settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
      });
    } else {
      expect(recovery).toBeUndefined();
      expect(ui.container.textContent).toContain(t("missions.settings.bindingGone"));
      vi.mocked(client.bindingList).mockResolvedValue({ bindings: [first, second] });
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!);
      await flushAsync();
      expect(ui.container.textContent).not.toContain(t("missions.settings.bindingGone"));
      expect(option()?.getAttribute("aria-pressed")).toBe("false");
    }
    expect(update).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each(["settings", "confirm"] as const)("선택한 모델의 Effort 변경으로 검색에서 빠지면 변경된 행으로만 이동한다 · %s", async source => {
  const client = installMockClient();
  const mission = fakeMission();
  const bindings = ["other", "selected", "third", "fourth", "fifth"].map(model_id => ({
    ...compatibleBinding(), model_id, effort: "low",
  }));
  const original = bindings[1];
  const changed = { ...original, effort: "high", revision: "2" };
  mission.policy.allowed_binding_ids = bindings.map(item => item.id);
  const task = fakeTask(mission.id, "failed", { binding_id: bindings[0].id });
  seedStore({ missions: [mission], tasks: [task] });
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker office mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(input, "Effort low");
    const option = () => ui.container.querySelector(`[data-model-option="${original.id}"]`);
    click(option());
    expect(ui.container.querySelector("[data-testid=retry-comparison]")).not.toBeNull();
    list.mockResolvedValue({ bindings: bindings.map(item => item === original ? changed : item) });
    if (source === "settings") act(() => notifyBindingEdited(client, original.id));
    else click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(input.value).toBe("Effort low");
    expect(option()).toBeNull();
    expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(4);
    expect(ui.container.querySelector(".mission-model-search [role=status]")?.textContent).toContain("Effort high");
    click(ui.container.querySelector(".mission-model-search button"));
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(option());
    expect(option()?.textContent).toContain("Effort high");
    expect(option()?.textContent).toContain(t("missions.detail.newlyAvailable"));
    expect(ui.container.querySelector("button.primary, [aria-pressed=true], [data-testid=retry-comparison]")).toBeNull();
    click(option());
    expect(ui.container.querySelector("[data-testid=retry-comparison]")?.lastElementChild?.textContent).toContain("Effort high");
    expect(ui.container.textContent).not.toContain(t("missions.detail.bindingChanged"));
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("허용 중 변경된 연결이 검색에서 빠지면 다른 결과가 있어도 검색을 지워 다시 확인할 수 있다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const allowed = ["alpha-one", "beta", "gamma", "delta"].map(model_id => ({ ...compatibleBinding(), model_id }));
  const target = { ...compatibleBinding(), model_id: "alpha-two", label: "Team" };
  mission.policy.allowed_binding_ids = allowed.map(b => b.id);
  seedStore({ missions: [mission], tasks: [task] });
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [...allowed, target] });
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const picker = (current: typeof mission) =>
    <ModelReassignPicker mission={current} task={task} action="retry" onClose={vi.fn()} />;
  const ui = renderUi(picker(mission));
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(input, "alpha");
    const option = () => ui.container.querySelector(`[data-model-option="${target.id}"]`);
    click(option());
    await flushAsync();
    const edited = { ...target, revision: "2", model_id: "replacement" };
    list.mockResolvedValue({ bindings: [...allowed, edited] });
    act(() => notifyBindingEdited(client, target.id));
    const current = { ...mission, revision: "6", policy: { ...mission.policy,
      allowed_binding_ids: [...mission.policy.allowed_binding_ids, target.id] } };
    act(() => seedStore({ missions: [current] }));
    ui.rerender(picker(current));
    await flushAsync();
    const search = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(search.value).toBe("alpha");
    expect(option()).toBeNull();
    expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(1);
    const status = document.getElementById(search.getAttribute("aria-describedby")!);
    expect(status?.textContent).toContain(edited.model_id);
    const reveal = ui.container.querySelector(".mission-model-search button");
    expect(reveal?.textContent).toBe(t("missions.detail.revealUpdated"));
    click(reveal);
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(option());
    expect(option()?.textContent).toContain(edited.model_id);
    expect(option()?.textContent).not.toContain(t("missions.detail.newlyAllowed"));
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["허용 응답 전", "정책 동기화 전"])("다른 연결의 변경을 기억하고 허용한 모델을 유지한 채 새로고침을 안내한다 · %s", async mode => {
  const { ui, client, mission, second, updatePolicy } = openPicker("retry", true);
  const control = vi.spyOn(client, "missionTaskControl");
  let finish!: () => void;
  const update = vi.spyOn(client, "missionPolicyUpdate").mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
  }));
  try {
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    click(picker.querySelector("button[aria-expanded=false]"));
    click(picker.querySelector(`[data-model-option="${second.id}"]`));
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    const extra = { ...compatibleBinding(), model_id: "new-alternative" };
    const list = vi.mocked(client.bindingList).mockClear().mockResolvedValue({ bindings: [second, extra] });
    if (mode === "허용 응답 전") act(() => notifyBindingAvailability(client, extra.id));
    await act(async () => finish());
    await flushAsync();
    if (mode === "정책 동기화 전") act(() => notifyBindingEdited(client, extra.id));
    expect(picker.querySelector("[data-testid=reassign-sync]")).not.toBeNull();
    act(updatePolicy);
    await flushAsync();
    expect(list).not.toHaveBeenCalled();
    expect(picker.querySelector(`[data-model-option="${second.id}"]`)?.textContent).toContain(t("missions.detail.newlyAllowed"));
    const refresh = [...picker.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!;
    expect(document.getElementById(refresh.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.detail.catalogChanged"));
    click(refresh);
    await flushAsync();
    expect(list).toHaveBeenCalledTimes(1);
    expect(picker.textContent).not.toContain(t("missions.detail.catalogChanged"));
    expect(picker.querySelector(`[data-model-option="${extra.id}"]`)?.textContent).toContain(t("missions.detail.allowBinding"));
    expect(update).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["유지", "모델 변경", "Effort 변경", "비활성화"])("목록 갱신 후 같은 설정의 허용 모델만 맨 앞에 표시한다 · %s", async mode => {
  const { ui, client, mission, first, second } = openPicker("retry", true);
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  try {
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    click(picker.querySelector("button[aria-expanded=false]"));
    click(picker.querySelector(`[data-model-option="${second.id}"]`));
    await flushAsync();
    act(() => seedStore({ missions: [{ ...mission, revision: "6",
      policy: { ...mission.policy, allowed_binding_ids: [first.id, second.id] },
    }] }));
    const top = () => picker.querySelector("[data-model-option]")!;
    expect(top().getAttribute("data-model-option")).toBe(second.id);
    const refreshed = { ...second };
    if (mode === "모델 변경") refreshed.model_id = "changed-model";
    if (mode === "Effort 변경") refreshed.effort = "high";
    if (mode === "비활성화") refreshed.enabled = false;
    // 이름과 모델이 같아도 다른 연결에 허용 표시를 옮기지 않는다.
    vi.mocked(client.bindingList).mockResolvedValue({ bindings: [{ ...first, label: second.label }, refreshed] });
    click([...picker.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!);
    await flushAsync();
    expect(top().getAttribute("data-model-option")).toBe(mode === "유지" ? second.id : first.id);
    expect(picker.textContent?.includes(t("missions.detail.newlyAllowed"))).toBe(mode === "유지");
    expect(picker.querySelector("button[aria-pressed=true], button.primary")).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([true, false])("동기화 후 허용한 모델을 한 번만 화면에 표시한다 (선택기 포커스 유지 %s)", async stayed => {
  const { ui, client, mission, second, updatePolicy } = openPicker("retry", true);
  const outside = document.body.appendChild(document.createElement("input"));
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const original = Element.prototype.scrollIntoView;
  const revealed: Element[] = [];
  try {
    await flushAsync();
    const picker = ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]")!;
    Element.prototype.scrollIntoView = function (this: Element) {
      if (picker.contains(this)) revealed.push(this);
    };
    click(picker.querySelector("button[aria-expanded=false]"));
    const allow = [...picker.querySelectorAll("button")].find(button => button.textContent?.includes(second.label))!;
    allow.focus();
    click(allow);
    await flushAsync();
    expect(revealed).toHaveLength(0);
    expect(picker.querySelector("[data-testid=reassign-sync]")).not.toBeNull();
    if (!stayed) outside.focus();
    act(updatePolicy);
    const added = picker.querySelector("button[aria-pressed=false]")!;
    expect(added.textContent).toContain(t("missions.detail.newlyAllowed"));
    expect(revealed).toHaveLength(stayed ? 1 : 0);
    if (stayed) expect(revealed[0]).toBe(added);
    expect(document.activeElement).toBe(stayed ? picker : outside);
    act(() => seedStore({ missions: [{ ...useMissionStore.getState().missions[mission.id], revision: "7" }] }));
    expect(revealed).toHaveLength(stayed ? 1 : 0);
    expect(picker.querySelector("button.primary, button[aria-pressed=true]")).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally {
    Element.prototype.scrollIntoView = original;
    ui.unmount();
    outside.remove();
    client.dispose();
  }
});

it.each(["재허용", "다른 모델 선택"])("허용 직후 최신 정책에서 빠진 모델을 알리고 자동으로 다시 허용하지 않는다 · %s", async mode => {
  const { ui, client, mission, first, second } = openPicker("retry", true);
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const control = vi.spyOn(client, "missionTaskControl");
  const notice = t("missions.detail.bindingPermissionRemoved", { model: "Codex · Second" });
  try {
    await flushAsync();
    click(ui.container.querySelector("button[aria-expanded=false]"));
    click(ui.container.querySelector(`[data-model-option="${second.id}"]`));
    await flushAsync();
    expect(ui.container.textContent).toContain(t("missions.detail.bindingSyncPending"));
    expect(ui.container.textContent).not.toContain(notice);
    act(() => seedStore({ missions: [{ ...mission, revision: "7" }] }));
    expect(ui.container.textContent).toContain(notice);
    expect(ui.container.textContent).not.toContain(t("missions.detail.newlyAllowed"));
    expect(ui.container.querySelector("[data-testid=reassign-sync], button.primary")).toBeNull();
    if (mode === "재허용") {
      act(() => seedStore({ missions: [{ ...mission, revision: "8",
        policy: { ...mission.policy, allowed_binding_ids: [first.id, second.id] } }] }));
      expect(ui.container.querySelector(`[data-model-option="${second.id}"]`)?.getAttribute("aria-pressed")).toBe("false");
      expect(ui.container.textContent).not.toContain(t("missions.detail.newlyAllowed"));
    } else {
      click(ui.container.querySelector(`[data-model-option="${first.id}"]`));
    }
    expect(ui.container.textContent).not.toContain(notice);
    expect(update).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("방금 허용한 모델이 거절되면 재선택 안내를 숨기고 목록 갱신만으로 재시도하지 않는다", async () => {
  const { ui, client, mission, first, second, updatePolicy } = openPicker("retry");
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "model unavailable"));
  try {
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    click(picker.querySelector("button[aria-expanded=false]"));
    click([...picker.querySelectorAll("button")].find(button => button.textContent?.includes(second.label))!);
    await flushAsync();
    act(updatePolicy);
    const hint = t("missions.detail.bindingAllowed", { model: "Codex · Second" });
    expect(picker.textContent).toContain(hint);
    expect(picker.textContent).not.toContain(t("missions.detail.allowBindingHint"));
    expect(control).not.toHaveBeenCalled();
    click([...picker.querySelectorAll("button")].find(button => button.textContent?.includes(t("missions.detail.newlyAllowed")))!);
    click(picker.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(picker.textContent).not.toContain(hint);
    expect(picker.querySelector('[role="alert"]')?.textContent).toContain(t("missions.error.code.modelUnavailable"));
    expect([...picker.querySelectorAll("button")].find(button => button.textContent?.includes(second.label))?.textContent)
      .toContain(t("missions.blocked.modelUnavailable"));
    expect(picker.textContent).toContain(t("missions.detail.allowBindingHint"));
    expect(picker.textContent).toContain(first.label);
    click([...picker.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.refreshBindings"))!);
    await flushAsync();
    expect(picker.querySelector('[role="alert"]')).toBeNull();
    expect(picker.textContent).not.toContain(hint);
    expect(picker.textContent).not.toContain(t("missions.detail.allowBindingHint"));
    expect(update).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "retry", binding_id: second.id }));
  } finally {
    ui.unmount();
  }
});

it.each(["추가", "수정"] as const)("오피스에서 다른 연결 %s 알림은 선택을 유지하고 직접 갱신할 때만 해제한다", async mode => {
  const { ui, client, first, second } = openPicker("retry", true);
  const other = { ...(mode === "추가" ? compatibleBinding() : second), model_id: "new-alternative" };
  const list = vi.mocked(client.bindingList);
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  try {
    await flushAsync();
    const picker = ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]")!;
    click(picker.querySelector("button[aria-pressed=false]"));
    const confirm = picker.querySelector<HTMLButtonElement>("button.primary")!;
    confirm.focus();
    list.mockResolvedValue({ bindings: [first, other] });
    act(() => {
      if (mode === "추가") notifyBindingAvailability(client, other.id);
      else notifyBindingEdited(client, other.id);
    });
    await flushAsync();
    expect(list).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(confirm);
    expect(picker.querySelector("button[aria-pressed=true]")?.textContent).toContain(first.label);
    const refresh = [...picker.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!;
    const hint = document.getElementById(refresh.getAttribute("aria-describedby")!);
    expect(hint?.textContent).toBe(t("missions.detail.otherBindingChanged"));
    expect(picker.textContent).not.toContain(t("missions.detail.selectionCleared"));
    click(refresh);
    await flushAsync();
    expect(list).toHaveBeenCalledTimes(2);
    expect(picker.textContent).toContain(other.model_id);
    expect(picker.textContent).not.toContain(t("missions.detail.otherBindingChanged"));
    expect(picker.querySelector("button.primary, button[aria-pressed=true]")).toBeNull();
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["선택 중", "재시도 확인 중", "추가 허용 확인 중"] as const)(
  "설정 저장 알림이 오면 이전 선택과 늦은 목록 응답을 폐기한다 · %s", async mode => {
    const { ui, client, first, second, onClose } = openPicker("retry", true);
    const control = vi.spyOn(client, "missionTaskControl");
    const update = vi.spyOn(client, "missionPolicyUpdate");
    const list = vi.mocked(client.bindingList);
    const target = mode === "추가 허용 확인 중" ? second : first;
    const edited = { ...target, model_id: "edited-model", revision: "2" };
    let finish: (() => void) | undefined;
    try {
      await flushAsync();
      if (mode !== "선택 중") {
        list.mockImplementationOnce(() => new Promise(resolve => {
          finish = () => resolve({ bindings: [first, second] });
        }));
      }
      list.mockResolvedValue({ bindings: [edited] });
      if (target === second) {
        click(ui.container.querySelector("button[aria-expanded=false]"));
        click([...ui.container.querySelectorAll("button")].find(b => b.textContent?.includes(second.label))!);
      } else {
        click(ui.container.querySelector("button[aria-pressed=false]"));
        act(() => notifyBindingEdited(client, second.id));
        expect(ui.container.querySelector("button.primary")).not.toBeNull();
        if (mode === "재시도 확인 중") click(ui.container.querySelector("button.primary"));
      }
      act(() => notifyBindingEdited(client, target.id));
      if (mode !== "선택 중") await act(async () => finish!());
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.detail.newlyAvailable"));
      expect(ui.container.textContent).toContain(edited.model_id);
      expect(ui.container.querySelector("button.primary, button[aria-pressed=true]")).toBeNull();
      const cleared = t("missions.detail.selectionCleared");
      if (mode === "추가 허용 확인 중") {
        expect(ui.container.textContent).not.toContain(cleared);
      } else {
        expect([...ui.container.querySelectorAll('[role="status"]')].some(node => node.textContent === cleared)).toBe(true);
        click(ui.container.querySelector(`[data-model-option="${edited.id}"]`));
        expect(ui.container.textContent).not.toContain(cleared);
        expect(ui.container.querySelector("button.primary")?.textContent).toContain(edited.model_id);
      }
      expect(control).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each(["retry", "allow"] as const)("같은 연결 ID의 모델이 바뀌면 %s 요청을 보내지 않고 다시 선택하게 한다", async mode => {
  const { ui, client, first, second, onClose } = openPicker("retry", true);
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  try {
    await flushAsync();
    const changed = { ...(mode === "retry" ? first : second), model_id: "replacement-model" };
    vi.mocked(client.bindingList).mockResolvedValueOnce({ bindings: [changed] });
    if (mode === "retry") {
      click(ui.container.querySelector("button[aria-pressed=false]"));
      click(ui.container.querySelector("button.primary"));
    } else {
      click(ui.container.querySelector("button[aria-expanded=false]"));
      click([...ui.container.querySelectorAll("button")].find(button => button.textContent?.includes(second.label))!);
    }
    await flushAsync();
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.detail.bindingChanged"));
    expect(ui.container.textContent).toContain("replacement-model");
    expect(ui.container.querySelector("button.primary")).toBeNull();
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it.each(["ko", "en"] as const)("%s 설치 확인 실패 시 재시도 없이 해당 연결 설정으로 이동한다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const failed = { ...compatibleBinding(), model_id: "broken", runtime_version: null };
  const other = { ...compatibleBinding(), model_id: "working" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [other.id, failed.id];
  const task = fakeTask(mission.id, "failed", { binding_id: failed.id, active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [other, failed] }));
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const previous = useWorkbenchStore.getState();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    onOpenSettings={vi.fn()} onClose={vi.fn()} />);
  try {
    await flushAsync();
    const buttons = [...ui.container.querySelectorAll("button")];
    const unavailable = buttons.find(button => button.title === t("missions.compatibility.installationFailed"));
    expect(unavailable?.disabled).toBe(true);
    expect(unavailable?.textContent).toContain(failed.model_id);
    expect(buttons.find(button => button.textContent?.includes(other.model_id))?.disabled).toBe(false);
    const label = t("missions.detail.openAuthBinding", { model: "Codex · broken" });
    click(buttons.find(button => button.textContent === label)!);
    expect(useWorkbenchStore.getState()).toMatchObject({
      page: "settings", settingsGroup: "missions", settingsBindingId: failed.id,
      settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
    });
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    act(() => { useWorkbenchStore.setState(previous); });
    client.dispose();
  }
});

it.each(["쓰기 권한", "자원 설정", "배정된 연결의 자원 설정"] as const)(
  "허용된 모델을 사용할 수 없으면 검색에서 해당 연결 설정으로만 이동한다 · %s", async mode => {
    const previous = useWorkbenchStore.getState();
    const client = installMockClient();
    const mission = fakeMission();
    const target = { ...compatibleBinding(), model_id: "needs-repair" };
    if (mode === "쓰기 권한") target.capabilities.scoped_write = { supported: false, reason_code: "read_only" };
    else target.resource_policy = { ...target.resource_policy, cpu_slots: 0 };
    const assigned = mode === "배정된 연결의 자원 설정";
    const task = fakeTask(mission.id, assigned ? "ready" : "failed", { binding_id: target.id });
    const bindings = [target, ...Array.from({ length: 4 }, (_, i) => ({ ...compatibleBinding(), model_id: "other-" + i }))];
    mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
    seedStore({ missions: [mission], tasks: [task] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
    const control = vi.spyOn(client, "missionTaskControl");
    const update = vi.spyOn(client, "missionPolicyUpdate");
    const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action={assigned ? "reassign" : "retry"}
      onOpenSettings={vi.fn()} onClose={vi.fn()} />);
    try {
      await flushAsync();
      const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
      input.focus();
      setValue(input, target.model_id);
      const option = ui.container.querySelector<HTMLButtonElement>(`[data-model-option="${target.id}"]`)!;
      expect(option.disabled).toBe(true);
      expect(option.textContent).toContain(t(mode === "쓰기 권한" ? "missions.compatibility.unsupported" : "missions.blocked.resourcePolicy"));
      const recovery = ui.container.querySelectorAll(`[data-model-recovery="${target.id}"]`);
      expect(recovery).toHaveLength(1);
      pressKey(input, "Enter");
      expect(document.activeElement).toBe(recovery[0]);
      click(recovery[0]);
      expect(useWorkbenchStore.getState()).toMatchObject({
        settingsBindingId: target.id, settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
      });
      expect(control).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      useWorkbenchStore.setState(previous);
      client.dispose();
    }
  },
);

it.each(["primary", "fallback", "missing-write"])("추가 허용 직전에 팀 연결이 역할을 지원하지 않으면 정책을 보내지 않고 복구 대상을 표시한다 · %s", async mode => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { active_run_id: null, kind: "plan", role: "lead" });
  const primary = { ...compatibleBinding(), model_id: "team-primary" };
  const fallback = { ...compatibleBinding(), model_id: "team-fallback" };
  const extra = { ...compatibleBinding(), model_id: "new-model" };
  const target = mode === "primary" ? primary : fallback;
  const changed = mode === "missing-write"
    ? { ...target, capabilities: { ...target.capabilities, scoped_write: { supported: false, reason_code: "unsupported" } } }
    : { ...target, enabled: false };
  mission.policy.allowed_binding_ids = [primary.id, fallback.id];
  mission.role_bindings = [{ role: "builder", primary_binding_id: primary.id, fallback_binding_ids: [fallback.id] }];
  seedStore({ missions: [mission], tasks: [task] });
  const bindings = [primary, fallback, extra];
  const list = vi.spyOn(client, "bindingList").mockResolvedValueOnce({ bindings })
    .mockResolvedValueOnce({ bindings: bindings.map(b => b === target ? changed : b) });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl");
  const close = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    onOpenSettings={vi.fn()} onClose={close} />);
  try {
    await flushAsync();
    click(ui.container.querySelector("button[aria-expanded=false]"));
    const option = () => ui.container.querySelector(`[data-model-option="${extra.id}"]`);
    click(option());
    await flushAsync();
    expect(list).toHaveBeenCalledTimes(2);
    expect(option()).toBeNull();
    expect(ui.container.querySelector("[data-testid=unavailable-bindings]")?.textContent).toContain(extra.model_id);
    expect(ui.container.querySelector("[data-model-recovery]")?.getAttribute("data-model-recovery")).toBe(target.id);
    expect(ui.container.textContent).toContain(target.model_id);
    if (mode === "missing-write") {
      expect(ui.container.textContent).toContain(t("missions.detail.unsupportedTeamBinding", {
        model: bindingLabel(target), role: roleLabel(t, "builder"),
      }));
      expect(ui.container.textContent).not.toContain(t("missions.detail.openDisabledBinding"));
      // 읽기 전용 계획 작업에는 기존 허용 연결을 계속 사용할 수 있다.
      expect(ui.container.querySelector<HTMLButtonElement>(`[data-model-option="${target.id}"]`)?.disabled).toBe(false);
    }
    expect(ui.container.textContent).not.toContain(t("missions.detail.bindingChanged"));
    expect(update).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["primary", "fallback"])("추가 허용 직전에 사라진 팀 연결을 안내하고 복구 후에만 추가를 허용한다 · %s", async missing => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  const primary = { ...compatibleBinding(), model_id: "primary" };
  const fallback = { ...compatibleBinding(), model_id: "fallback" };
  const extra = { ...compatibleBinding(), model_id: "extra" };
  const remaining = missing === "primary" ? fallback : primary;
  mission.policy.allowed_binding_ids = [primary.id, fallback.id];
  mission.role_bindings = [{ role: "builder", primary_binding_id: primary.id, fallback_binding_ids: [fallback.id] }];
  seedStore({ missions: [mission], tasks: [task] });
  const bindings = [primary, fallback, extra];
  vi.spyOn(client, "bindingList").mockResolvedValueOnce({ bindings })
    .mockResolvedValueOnce({ bindings: [remaining, extra] }).mockResolvedValueOnce({ bindings });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    click(ui.container.querySelector("button[aria-expanded=false]"));
    const option = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-model-option="${id}"]`);
    click(option(extra.id));
    await flushAsync();
    const warning = t(missing === "primary" ? "missions.detail.missingTeamPrimary" : "missions.detail.missingTeamFallback", {
      role: roleLabel(t, "builder"), action: t("missions.control.team"),
    });
    expect(ui.container.textContent).toContain(warning);
    expect(option(remaining.id)?.disabled).toBe(false);
    expect(option(extra.id)).toBeNull();
    click(ui.container.querySelector('[data-model-recovery="refresh"]'));
    await flushAsync();
    expect(ui.container.textContent).not.toContain(warning);
    expect(option(extra.id)?.textContent).toContain(t("missions.detail.allowBinding"));
    expect(update).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([true, false])("비활성 팀 예비 연결을 검색하면 실행 없이 설정 또는 사유로 이동한다 (설정 %s)", async settings => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const current = compatibleBinding();
  const fallback = { ...compatibleBinding(), model_id: "team-fallback", enabled: false };
  const extra = ["alpha", "beta", "gamma"].map(model_id => ({ ...compatibleBinding(), model_id }));
  mission.policy.allowed_binding_ids = [current.id, fallback.id];
  mission.role_bindings = [{ role: "builder", primary_binding_id: current.id, fallback_binding_ids: [fallback.id] }];
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [current, fallback, ...extra] });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    onOpenSettings={settings ? vi.fn() : undefined} onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.focus();
    setValue(input, fallback.model_id);
    expect(ui.container.textContent).toContain(t("missions.detail.modelMatchesUnavailable", { count: 1 }));
    expect(ui.container.textContent).not.toContain(t("missions.detail.noModelMatches"));
    expect(ui.container.querySelector("[data-model-option]")).toBeNull();
    pressKey(input, "Enter");
    if (settings) expect(document.activeElement?.getAttribute("data-model-recovery")).toBe(fallback.id);
    else {
      const reason = ui.container.querySelector("p[data-model-reason]");
      expect(document.activeElement).toBe(reason);
      expect(reason?.textContent).toContain(fallback.model_id);
    }
    expect(update).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["모델 변경", "복사본", "미허용 복사본", "인증 변경", "강도 변경", "로그인 복구"])("실패 결정에서 설정 복귀 후 재시도 후보를 구분한다 · %s", async mode => {
  const client = installMockClient();
  const mission = fakeMission();
  const original = { ...compatibleBinding(), model_id: "original", effort: "low" };
  const copy = mode.includes("복사본") || mode === "인증 변경";
  const saved = { ...original, revision: "2", effort: mode === "강도 변경" ? "high" : "low",
    ...(copy && { id: crypto.randomUUID(), label: "Copy" }),
    ...(mode === "인증 변경" && { credential_ref: "other-login" }),
  };
  const other = { ...compatibleBinding(), model_id: "alternative" };
  mission.policy.allowed_binding_ids = mode === "미허용 복사본" ? [original.id, other.id] : [saved.id, other.id];
  const task = fakeTask(mission.id, "failed", { binding_id: original.id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: original, failure_code: "AUTH_REQUIRED" });
  task.active_run_id = null;
  const decision = fakeDecision(mission.id, {
    kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
    options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }],
  });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const guard = selectTaskActionGuard(useMissionStore.getState(), task);
  guard.failureDecisionId = decision.id;
  if (mode !== "로그인 복구") guard.requireFailureAlternative = true;
  useMissionUiStore.getState().openTaskDetail(mission.id, task.id, undefined, {
    id: saved.id, revision: saved.revision, openPicker: true, guard,
  });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [saved, other] });
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker reviewingRetry mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const confirm = () => ui.container.querySelector("[data-testid=confirm-model-retry]");
    if (mode === "모델 변경" || mode.includes("복사본")) {
      expect(confirm()).toBeNull();
      expect(ui.container.querySelector("[data-testid=allow-retry-model]")).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.detail.reviewChangeRequired"));
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.showAllBindings"))!);
      expect(ui.container.querySelector(`[data-model-option="${saved.id}"]`)).toBeNull();
      click(ui.container.querySelector(`[data-model-option="${other.id}"]`));
      expect(confirm()?.getAttribute("data-model-option")).toBe(other.id);
    } else {
      expect(confirm()?.getAttribute("data-model-option")).toBe(saved.id);
    }
    expect(ui.container.textContent).not.toContain(t("missions.detail.reviewChangeRequired"));
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("설정 복귀 후 다른 모델이 없으면 같은 실패 시도에서 연결 추가 설정을 연다", async () => {
  const client = installMockClient();
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission();
  const saved = { ...compatibleBinding(), model_id: "only-model", revision: "3" };
  mission.policy.allowed_binding_ids = [saved.id];
  const task = fakeTask(mission.id, "failed", { binding_id: saved.id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: saved, failure_code: "MODEL_UNAVAILABLE" });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const guard = selectTaskActionGuard(useMissionStore.getState(), task);
  useMissionUiStore.getState().openTaskDetail(mission.id, task.id, undefined, {
    id: saved.id, revision: saved.revision, openPicker: true, guard,
  });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [saved] });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={vi.fn()} />);
  try {
    await flushAsync();
    const picker = ui.container.querySelector("[data-retry-review]")!;
    expect(picker.textContent).not.toContain(t("missions.detail.showAllBindings"));
    expect(picker.querySelector("[data-testid=retry-edit-selection]")).not.toBeNull();
    click([...picker.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.manageBindings"))!);
    expect(useWorkbenchStore.getState()).toMatchObject({
      page: "settings", settingsGroup: "missions", settingsBindingId: null,
      settingsBindingOrigin: { missionId: mission.id, taskId: task.id, retryGuard: guard },
    });
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); useWorkbenchStore.setState(previous); client.dispose(); }
});

it.each([true, false])("설정 복귀 후 비활성 대안만 있으면 미션에 허용된 연결만 복구할 수 있다 (허용 %s)", async allowed => {
  const client = installMockClient();
  const previous = useWorkbenchStore.getState();
  const mission = fakeMission();
  const saved = { ...compatibleBinding(), model_id: "saved", revision: "3" };
  const disabled = { ...compatibleBinding(), model_id: "alternative", enabled: false };
  mission.policy.allowed_binding_ids = allowed ? [saved.id, disabled.id] : [saved.id];
  const task = fakeTask(mission.id, "failed", { binding_id: saved.id, active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  useMissionUiStore.getState().openTaskDetail(mission.id, task.id, undefined, {
    id: saved.id, revision: saved.revision, openPicker: true, guard: selectTaskActionGuard(useMissionStore.getState(), task),
  });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [saved, disabled] });
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    reviewingRetry onOpenSettings={vi.fn()} onClose={vi.fn()} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")?.getAttribute("data-model-option")).toBe(saved.id);
    expect(ui.container.querySelector("[data-testid=unavailable-bindings]")).toBeNull();
    const expand = [...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.showAllBindings"));
    expect(!!expand).toBe(allowed);
    if (allowed) {
      click(expand!);
      const details = ui.container.querySelector<HTMLDetailsElement>("[data-testid=unavailable-bindings]")!;
      expect(details.open).toBe(true);
      expect(ui.container.querySelector(`[data-model-option="${disabled.id}"]`)).toBeNull();
      click(details.querySelector(`[data-model-recovery="${disabled.id}"]`));
      expect(useWorkbenchStore.getState()).toMatchObject({
        settingsBindingId: disabled.id, settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
      });
    }
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each([
  [true, false], [false, false], [true, true], [false, true],
] as const)("미션에 허용된 비활성 모델을 검색해 설정으로 이동한다 (팀 예비 연결 %s, 복구 결정 %s)", async (team, recoveryDecision) => {
  const client = installMockClient();
  const mission = fakeMission();
  const current = compatibleBinding();
  const fallback = { ...compatibleBinding(), model_id: "team-fallback", enabled: false };
  const extra = ["alpha", "beta", "gamma", "delta"].map(model_id => ({ ...compatibleBinding(), model_id }));
  const bindings = [current, fallback, ...extra];
  mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
  mission.role_bindings = [{ role: "builder", primary_binding_id: current.id, fallback_binding_ids: team ? [fallback.id] : [] }];
  const task = fakeTask(mission.id, "failed", { binding_id: current.id, active_run_id: null });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: current, failure_code: "MODEL_UNAVAILABLE" });
  task.active_run_id = null;
  const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
    options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: recoveryDecision ? [decision] : [] });
  const unrelated = { ...compatibleBinding(), enabled: false, model_id: "unrelated-disabled" };
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [...bindings, unrelated] });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl");
  const previous = useWorkbenchStore.getState();
  const answer = vi.spyOn(client, "missionDecisionAnswer");
  const ui = renderUi(recoveryDecision
    ? <DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />
    : <ModelReassignPicker mission={mission} task={task} action="retry" office onOpenSettings={vi.fn()} onClose={vi.fn()} />);
  try {
    await flushAsync();
    if (recoveryDecision) {
      click(ui.container.querySelector("[data-testid=decision-change-model]"));
      await flushAsync();
    }
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(ui.container.textContent).not.toContain(unrelated.model_id);
    setValue(input, fallback.model_id);
    expect(ui.container.querySelector("[data-model-option]")).toBeNull();
    const details = ui.container.querySelector<HTMLDetailsElement>("[data-testid=unavailable-bindings]")!;
    expect(details.open).toBe(true);
    expect(details.querySelector("p")?.textContent).toBe(t(team
      ? "missions.detail.disabledTeamBinding" : "missions.detail.disabledGrant",
      { model: "Codex · team-fallback · openai" }));
    expect(details.textContent).not.toContain(t("missions.detail.disabledFailedBinding"));
    pressKey(input, "Enter");
    const recovery = details.querySelector(`[data-model-recovery="${fallback.id}"]`);
    expect(document.activeElement).toBe(recovery);
    click(recovery);
    expect(useWorkbenchStore.getState()).toMatchObject({
      settingsBindingId: fallback.id, settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
    });
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each([0, 2])("팀 예비 연결 복구 후 검색어와 새 모델 표시를 유지한다 (목록 조회 실패 %i회)", async failures => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  const current = { ...compatibleBinding(), model_id: "current" };
  const fallback = { ...compatibleBinding(), model_id: "team-fallback", enabled: false };
  const extra = ["alpha", "beta", "gamma", "delta"].map(model_id => ({ ...compatibleBinding(), model_id }));
  mission.policy.allowed_binding_ids = [current.id, fallback.id];
  mission.role_bindings = [{ role: "builder", primary_binding_id: current.id, fallback_binding_ids: [fallback.id] }];
  seedStore({ missions: [mission], tasks: [task] });
  const list = vi.spyOn(client, "bindingList").mockResolvedValueOnce({ bindings: [current, fallback, ...extra] });
  for (let i = 0; i < failures; i++) list.mockRejectedValueOnce(new Error("offline"));
  list.mockResolvedValueOnce({ bindings: [current, { ...fallback, enabled: true }, ...extra] });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    onOpenSettings={vi.fn()} onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.focus();
    setValue(input, "delta");
    const details = ui.container.querySelector<HTMLDetailsElement>("[data-testid=unavailable-bindings]")!;
    expect(details.textContent).toContain("delta");
    expect(details.textContent).not.toContain("alpha");
    expect(details.textContent).toContain(fallback.model_id);
    expect(ui.container.querySelector("[data-model-option]")).toBeNull();
    details.open = false;
    pressKey(input, "Enter");
    expect(details.open).toBe(true);
    expect(document.activeElement?.getAttribute("data-model-recovery")).toBe(fallback.id);
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!);
    await flushAsync();
    for (let i = 0; i < failures; i++) {
      expect(ui.container.textContent).toContain(t("missions.detail.reassignLoadFailed"));
      expect(ui.container.querySelector("[data-model-option]")).toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("delta");
      const retry = ui.container.querySelector('[data-action="retry"]')!;
      expect(retry.getAttribute("aria-label")).toContain(t("missions.detail.refreshBindings"));
      pressKey(input, "Enter", { isComposing: true });
      expect(document.activeElement).toBe(input);
      pressKey(input, i === 0 ? "Enter" : "ArrowDown");
      expect(document.activeElement).toBe(retry);
      expect(list).toHaveBeenCalledTimes(2 + i);
      click(retry);
      await flushAsync();
    }
    expect(list).toHaveBeenCalledTimes(2 + failures);
    expect(document.activeElement).toBe(input);
    expect(ui.container.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("delta");
    expect(ui.container.querySelector("[data-testid=unavailable-bindings]")).toBeNull();
    const option = ui.container.querySelector("[data-model-option]")!;
    pressKey(input, "ArrowDown");
    expect(document.activeElement).toBe(option);
    expect(option.textContent).toContain("delta");
    expect(option.textContent).toContain(t("missions.detail.allowBinding"));
    expect(option.textContent).toContain(t("missions.detail.newlyAvailable"));
    setValue(ui.container.querySelector<HTMLInputElement>('input[type="search"]')!, "");
    expect(ui.container.querySelector("button[aria-expanded=true]")).not.toBeNull();
    const options = [...ui.container.querySelectorAll("[data-model-option]")];
    for (const binding of extra) {
      expect(options.find(node => node.getAttribute("data-model-option") === binding.id)?.textContent)
        .toContain(t("missions.detail.newlyAvailable"));
    }
    const existing = options.find(node => node.getAttribute("data-model-option") === current.id)!;
    expect(existing.textContent).not.toContain(t("missions.detail.newlyAvailable"));
    expect(update).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["설정", "새로고침"] as const)("추가할 수 없는 연결의 사유와 복구 경로를 실행 없이 제공한다 · %s", async mode => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  const current = { ...compatibleBinding(), model_id: "current" };
  const broken = { ...compatibleBinding(), model_id: "missing-cli", runtime_version: null };
  const invalid = { ...compatibleBinding(), model_id: "invalid-policy" };
  invalid.resource_policy = { ...invalid.resource_policy, cpu_slots: 0 };
  const unsupported = { ...compatibleBinding(), model_id: "missing-events" };
  unsupported.capabilities.events = { supported: false, reason_code: "unsupported" };
  mission.policy.allowed_binding_ids = [current.id];
  seedStore({ missions: [mission], tasks: [task] });
  const list = vi.spyOn(client, "bindingList")
    .mockResolvedValueOnce({ bindings: [current, broken, invalid, unsupported] })
    .mockResolvedValueOnce({ bindings: [current, { ...broken, runtime_version: "fixed" }, invalid, unsupported] });
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const previous = useWorkbenchStore.getState();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    office onOpenSettings={vi.fn()} onClose={vi.fn()} />);
  try {
    await flushAsync();
    const details = () => ui.container.querySelector<HTMLDetailsElement>("[data-testid=unavailable-bindings]")!;
    expect(details().querySelector("summary")?.textContent).toBe(t("missions.detail.unavailableBindings", { count: 3 }));
    click(details().querySelector("summary"));
    expect(details().textContent).toContain(t("missions.compatibility.installationFailed"));
    expect(details().textContent).toContain(t("missions.blocked.resourcePolicy"));
    expect(details().textContent).toContain(t("missions.compatibility.unsupported"));
    expect(ui.container.querySelectorAll("button[aria-pressed]")).toHaveLength(1);
    expect(ui.container.querySelector("button[aria-expanded]")).toBeNull();
    if (mode === "설정") {
      click([...details().querySelectorAll("button")].find(button => button.textContent?.includes(invalid.model_id))!);
      expect(useWorkbenchStore.getState()).toMatchObject({
        settingsBindingId: invalid.id, settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
      });
    } else {
      click([...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.refreshBindings"))!);
      await flushAsync();
      expect(list).toHaveBeenCalledTimes(2);
      expect(details().textContent).not.toContain(broken.model_id);
      expect(ui.container.querySelector("button[aria-expanded=true]")).not.toBeNull();
      const repaired = [...ui.container.querySelectorAll("button")].find(button => button.textContent?.includes(broken.model_id));
      expect(repaired?.textContent).toContain(t("missions.detail.allowBinding"));
      expect(repaired?.textContent).toContain(t("missions.detail.newlyAvailable"));
      expect(repaired?.disabled).toBe(false);
      expect(ui.container.querySelectorAll("button[aria-pressed]")).toHaveLength(1);
    }
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    act(() => { useWorkbenchStore.setState(previous); });
    client.dispose();
  }
});

it("최근 실패한 개별 연결이 비활성화되면 검색에서 실행 대신 해당 연결 설정으로 이동한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const failed = { ...compatibleBinding(), model_id: "previous-worker" };
  const others = Array.from({ length: 4 }, (_, i) => ({ ...compatibleBinding(), model_id: "other-" + i }));
  mission.policy.allowed_binding_ids = [failed.id, ...others.map(b => b.id)];
  const task = fakeTask(mission.id, "failed", { binding_id: others[0].id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: failed });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  client.bindingList = vi.fn(async () => ({ bindings: [...others, { ...failed, enabled: false }] }));
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl");
  const previous = useWorkbenchStore.getState();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    office onOpenSettings={vi.fn()} onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(input, failed.model_id);
    expect(ui.container.querySelector("[data-model-option]")).toBeNull();
    const details = ui.container.querySelector<HTMLDetailsElement>("[data-testid=unavailable-bindings]")!;
    expect(details.open).toBe(true);
    expect(details.textContent).toContain(t("missions.detail.disabledFailedBinding"));
    pressKey(input, "Enter");
    const recovery = details.querySelector(`[data-model-recovery="${failed.id}"]`);
    expect(document.activeElement).toBe(recovery);
    click(recovery);
    expect(useWorkbenchStore.getState()).toMatchObject({
      settingsBindingId: failed.id, settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
    });
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it("자원 설정 오류로 멈춘 연결은 비활성화하고 사용 가능한 모델로 재배정한다", async () => {
  const client = installMockClient();
  const invalid = compatibleBinding();
  invalid.resource_policy = { ...invalid.resource_policy, cpu_slots: 0 };
  const next = { ...compatibleBinding(), label: "Alternative" };
  const mission = fakeMission({ revision: "5" });
  mission.policy.allowed_binding_ids = [invalid.id, next.id];
  const task = fakeTask(mission.id, "blocked", {
    blocked_code: "capability_resource_policy", binding_id: invalid.id, active_run_id: null,
  });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [invalid, next] }));
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="reassign"
    onOpenSettings={vi.fn()} onClose={vi.fn()} />);
  try {
    await flushAsync();
    const choices = [...ui.container.querySelectorAll("button")];
    expect(choices.find(button => button.title === t("missions.blocked.resourcePolicy"))?.disabled).toBe(true);
    expect(choices.some(button => button.textContent === t("missions.error.action.openSettings"))).toBe(true);
    click(choices.find(button => button.textContent?.includes(next.label))!);
    await flushAsync();
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "reassign", binding_id: next.id }));
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["추가 허용", "설정 변경", "종료 확인 취소"] as const)(
  "종료 확인 후 현재 모델 외의 연결을 보여 주고 재배정과 허용을 분리한다 · %s", async mode => {
    const client = installMockClient();
    const mission = fakeMission();
    const current = { ...compatibleBinding(), model_id: "original" };
    const other = { ...compatibleBinding(), model_id: "alternative" };
    mission.policy.allowed_binding_ids = [current.id];
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended", binding_id: current.id });
    const run = fakeRun(mission.id, task, "unknown");
    task.active_run_id = null;
    run.reconciliation_ref = run.context_ref;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [current, other] });
    const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
      mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
    });
    const control = vi.spyOn(client, "missionTaskControl");
    const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="reassign" onClose={vi.fn()} />);
    try {
      await flushAsync();
      const option = ui.container.querySelector(`[data-model-option="${other.id}"]`);
      expect(option?.textContent).toContain(t("missions.detail.allowBinding"));
      if (mode === "설정 변경") {
        list.mockResolvedValue({ bindings: [current, { ...other, model_id: "edited", revision: "7" }] });
      } else if (mode === "종료 확인 취소") {
        list.mockImplementationOnce(async () => {
          seedStore({ runs: [{ ...run, reconciliation_ref: null }] });
          return { bindings: [current, other] };
        });
      }
      click(option);
      await flushAsync();
      expect(control).not.toHaveBeenCalled();
      if (mode === "추가 허용") {
        expect(update).toHaveBeenCalledTimes(1);
        expect(update.mock.calls[0][0].policy.allowed_binding_ids).toEqual([current.id, other.id]);
      } else {
        expect(update).not.toHaveBeenCalled();
        if (mode === "설정 변경") expect(ui.container.textContent).toContain(t("missions.detail.bindingChanged"));
      }
    } finally { ui.unmount(); client.dispose(); }
  });

it.each(["선택기", "데몬"])("%s에서 연결 변경을 감지하면 열린 상세의 배정도 갱신하고 자동 재전송하지 않는다", async source => {
  const client = installMockClient();
  const binding = { ...compatibleBinding(), model_id: "before-edit", revision: "4" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [binding.id];
  const task = fakeTask(mission.id, "blocked", {
    blocked_code: "binding_changed", binding_id: binding.id, active_run_id: null,
  });
  seedStore({ missions: [mission], tasks: [task] });
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const control = vi.spyOn(client, "missionTaskControl").mockRejectedValue(
    new RpcClientError("MODEL_UNAVAILABLE", "changed", false, { reason_code: "binding_revision_changed" }),
  );
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={vi.fn()} />);
  const model = () => ui.container.querySelector("[data-testid=detail-model]")?.textContent;
  try {
    await flushAsync();
    expect(model()).toBe("before-edit");
    click(ui.container.querySelector("[data-testid=task-reassign]"));
    await flushAsync();
    // 선택기의 목록 확인과 Codex 세션 확인(mock은 목록을 읽는다)까지는 이전 연결이 보인다.
    if (source === "데몬") list.mockResolvedValueOnce({ bindings: [binding] }).mockResolvedValueOnce({ bindings: [binding] });
    list.mockResolvedValue({ bindings: [{ ...binding, model_id: "after-edit", revision: "5" }] });
    click(ui.container.querySelector("[data-testid=reassign-picker] button"));
    await flushAsync();
    expect(model()).toBe("after-edit");
    expect(control).toHaveBeenCalledTimes(source === "데몬" ? 1 : 0);
    expect(ui.container.querySelector("[data-testid=reassign-picker] [role=alert]")?.textContent)
      .toContain(t(source === "데몬" ? "missions.detail.bindingRevisionChanged" : "missions.detail.bindingChanged"));
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["통계만 갱신", "인증 변경", "추가 저장", "지원 중단"] as const)(
  "다른 실행의 통계 저장과 실제 연결 변경을 구분한다 · %s", async mode => {
    const { ui, client, first, mission, onClose } = openPicker("retry");
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
      mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
    });
    try {
      await flushAsync();
      const fresh = {
        ...first, revision: (BigInt(first.revision) + (mode === "추가 저장" ? 3n : 2n)).toString(),
        resource_policy: { ...first.resource_policy },
        local_evidence: {
          os: "macos", version: first.runtime_version!, model_id: first.model_id, probed_at: null, probe: null,
          runs: { succeeded_read_only: 1, succeeded_write: 1, cancelled: 0, invalid_result: 0, last_at: mission.updated_at },
        },
      };
      if (mode === "인증 변경") fresh.auth_route = "api_key";
      if (mode === "지원 중단") fresh.capabilities = {
        ...first.capabilities, events: { supported: false, reason_code: "not_checked" },
      };
      vi.mocked(client.bindingList).mockResolvedValueOnce({ bindings: [fresh] });
      // 통계만 바뀐 연결은 Codex 세션 확인(mock은 목록을 읽는다)에서도 같은 revision으로 보여야 한다.
      if (mode === "통계만 갱신") vi.mocked(client.bindingList).mockResolvedValueOnce({ bindings: [fresh] });
      click(ui.container.querySelector("button"));
      click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
      await flushAsync();
      if (mode === "통계만 갱신") {
        expect(control).toHaveBeenCalledTimes(1);
        expect(control).toHaveBeenCalledWith(expect.objectContaining({
          action: "retry", binding_id: first.id, expected_binding_revision: fresh.revision,
        }));
        expect(onClose).toHaveBeenCalledOnce();
      } else {
        expect(control).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        expect(ui.container.textContent).toContain(t("missions.detail.bindingChanged"));
      }
    } finally { ui.unmount(); }
  },
);

it.each(["retry", "reassign"] as const)("데몬이 이전 연결 버전을 거절하면 목록을 새로 읽고 직접 다시 선택해야 한다 · %s", async action => {
  const { ui, client, first, mission, onClose } = openPicker(action, true);
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "changed", false, { reason_code: "binding_revision_changed" }))
    .mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
  try {
    await flushAsync();
    click(ui.container.querySelector("button[aria-pressed=false]"));
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(control.mock.calls[0][0]).toMatchObject({ action, binding_id: first.id, expected_binding_revision: first.revision });
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.detail.bindingRevisionChanged"));
    expect(ui.container.querySelector("button.primary, button[aria-pressed]")).toBeNull();
    vi.mocked(client.bindingList).mockResolvedValue({ bindings: [{ ...first, revision: "9", model_id: "updated" }] });
    click(ui.container.querySelector('[role="alert"] button'));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(ui.container.querySelector("button.primary")).toBeNull();
    click(ui.container.querySelector("button[aria-pressed=false]"));
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(2);
    expect(control.mock.calls[1][0]).toMatchObject({ action, binding_id: first.id, expected_binding_revision: "9" });
    expect(onClose).toHaveBeenCalledOnce();
  } finally { ui.unmount(); }
});

it.each(["retry", "reassign"] as const)("이전 데몬이 연결 버전 검사를 거절하면 재전송 없이 일반 설정을 연다 · %s", async action => {
  const previous = useWorkbenchStore.getState();
  const { ui, client, first } = openPicker(action);
  const restartDaemon = vi.fn();
  Object.assign(client, { restartDaemon });
  const control = vi.spyOn(client, "missionTaskControl").mockRejectedValue(
    new RpcClientError("INVALID_ARGUMENT", "params mismatch: unknown field `expected_binding_revision`, expected one of `task_id`, `binding_id`"),
  );
  try {
    await flushAsync();
    const choice = ui.container.querySelector("button")!;
    click(choice);
    if (action === "retry") click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control.mock.calls[0][0]).toMatchObject({ action, expected_binding_revision: first.revision });
    const alert = ui.container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(t("missions.error.legacyBindingRevision"));
    expect(alert.textContent).toContain(t("missions.error.daemonRestartHelp"));
    expect(choice.isConnected).toBe(false);
    expect(ui.container.textContent).not.toContain(t("missions.detail.retryOnPick"));
    click(alert.querySelector("[data-action=open_daemon_settings]"));
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "general" });
    expect(restartDaemon).not.toHaveBeenCalled();
    expect(control).toHaveBeenCalledTimes(1);
    act(() => { setMissionClient(null); setMissionClient(client); });
    await flushAsync();
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    expect(ui.container.querySelector("button")?.textContent).toContain(first.label);
    expect(control).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    client.dispose();
  }
});

it.each([
  ["ko", "retry", false], ["en", "retry", false], ["ko", "retry", true],
  ["ko", "reassign", false], ["en", "reassign", false],
] as const)(
  "%s 목록 재조회 실패 시 같은 할 일의 %s 중단 안내만 유지한다 (할 일 전환 %s)", async (language, action, switchTask) => {
    useI18nStore.setState({ language });
    const client = installMockClient();
    const first = { ...compatibleBinding(), label: "First" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [first.id];
    const task = fakeTask(mission.id, action === "retry" ? "failed" : "ready");
    const other = fakeTask(mission.id, "failed");
    seedStore({ missions: [mission], tasks: [task, other] });
    const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [first] });
    const control = vi.spyOn(client, "missionTaskControl");
    const policy = vi.spyOn(client, "missionPolicyUpdate");
    const heading = t(action === "retry" ? "missions.detail.retryNotStarted" : "missions.detail.reassignInterrupted");
    const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action={action} onClose={vi.fn()} />);
    try {
      await flushAsync();
      list.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("still offline"));
      click(ui.container.querySelector("[data-model-option]"));
      if (action === "retry") click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.detail.reassignLoadFailed"));
      expect(ui.container.querySelector('[role="alert"] strong')?.textContent).toBe(heading);
      const refresh = ui.container.querySelector('[data-action="retry"]')!;
      expect(refresh.textContent).toBe(t("missions.detail.refreshBindings"));
      expect(refresh.getAttribute("aria-label")).toBe(refresh.textContent);
      if (switchTask) {
        ui.rerender(<ModelReassignPicker mission={mission} task={other} action="retry" onClose={vi.fn()} />);
      } else {
        click(refresh);
      }
      await flushAsync();
      expect(list).toHaveBeenCalledTimes(3);
      expect(ui.container.textContent).toContain(t("missions.detail.reassignLoadFailed"));
      expect(ui.container.textContent?.includes(heading)).toBe(!switchTask);
      click(ui.container.querySelector('[data-action="retry"]'));
      await flushAsync();
      expect(list).toHaveBeenCalledTimes(4);
      expect(ui.container.textContent).not.toContain(heading);
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
      expect(ui.container.querySelector("[data-model-option]")?.textContent).toContain(first.label);
      expect(control).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each(["클릭", "드롭"])("오피스에서 모델을 바꾸면 사용 불가 안내는 거절된 연결에만 표시한다 · %s", async mode => {
  const client = installMockClient();
  const first = { ...compatibleBinding(), model_id: "unavailable" };
  const second = { ...compatibleBinding(), model_id: "replacement" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [first.id, second.id];
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [first, second] }));
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "binding disabled"))
    .mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    const [original, replacement] = ui.container.querySelectorAll("button[aria-pressed]");
    const alert = () => ui.container.querySelector('[role="alert"]');
    click(original);
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(alert()?.textContent).toContain(t("missions.error.code.modelUnavailable"));
    if (mode === "클릭") click(replacement);
    else {
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", { value: {
        getData: (type: string) => type === "application/x-iyagi-task" ? task.id : "",
      } });
      act(() => { replacement.dispatchEvent(drop); });
    }
    expect(replacement.getAttribute("aria-pressed")).toBe("true");
    expect(alert()).toBeNull();
    expect(ui.container.textContent).not.toContain(t("missions.detail.refreshBindings"));
    click(original);
    expect(alert()?.textContent).toContain(t("missions.error.code.modelUnavailable"));
    click(replacement);
    expect(control).toHaveBeenCalledTimes(1);
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(control.mock.calls.map(([params]) => params.binding_id)).toEqual([first.id, second.id]);
  } finally { ui.unmount(); }
});

it.each([
  ["ko", false], ["en", false], ["ko", true], ["en", true],
] as const)("API 키 인증 실패 시 제출한 연결의 설정과 원래 할 일을 연결한다 · %s (오피스 %s)", async (language, office) => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const binding = { ...compatibleBinding(), model_id: "target", auth_route: "api_key" as const, credential_ref: "keyring:fixture" };
  const other = { ...compatibleBinding(), model_id: "other" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [other.id, binding.id];
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [binding, other] }));
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
  const previous = useWorkbenchStore.getState();
  const onClose = vi.fn();
  const onOpenSettings = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office={office}
    onClose={onClose} onOpenSettings={onOpenSettings} />);
  try {
    await flushAsync();
    click([...ui.container.querySelectorAll("button")].find(button => button.textContent?.includes("target"))!);
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=mission-error] strong")?.textContent)
      .toBe(t("missions.detail.retryRequestFailed", { model: "Codex · target" }));
    expect(ui.container.querySelector("[data-action=login]")?.getAttribute("aria-label")).toContain("Codex · target");
    const confirm = ui.container.querySelector("button.primary")!;
    const notice = ui.container.querySelector("[data-testid=mission-error]")!;
    expect(ui.container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(confirm.nextElementSibling).toBe(notice);
    const descriptions = confirm.getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id));
    expect(descriptions).toContain(notice.querySelector("[data-testid=mission-error-message]"));
    if (!office) expect(descriptions).toContain(ui.container.querySelector("[data-testid=retry-comparison]"));
    expect(notice.nextElementSibling?.textContent).toBe(t("missions.detail.openAuthBinding", { model: "Codex · target" }));
    click(ui.container.querySelector('[data-action="login"]'));
    const help = ui.container.querySelector("[data-testid=mission-error-login]")!.textContent;
    expect(help).toContain(language === "ko" ? "API 키" : "API key");
    expect(help).not.toMatch(/codex login|\/login/);
    expect(ui.container.textContent).not.toContain(binding.credential_ref);
    expect(ui.container.textContent).toContain(t("missions.detail.manageBindings"));
    const label = t("missions.detail.openAuthBinding", { model: "Codex · target" });
    click([...ui.container.querySelectorAll("button")].find(button => button.textContent === label)!);
    expect(useWorkbenchStore.getState()).toMatchObject({
      page: "settings", settingsGroup: "missions", settingsBindingId: binding.id,
      settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onOpenSettings).not.toHaveBeenCalled();
    expect(control).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
    act(() => { useWorkbenchStore.setState(previous); });
  }
});

it.each([false, true])("추가 허용 실패 후 기존 연결을 다시 선택하면 인증 안내를 복원한다 (오피스 %s)", async office => {
  const { ui, client, first, second } = openPicker("retry", office);
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("INTERNAL", "failed"));
  const choose = (id: string) => click(ui.container.querySelector(`[data-model-option="${id}"]`));
  const heading = () => ui.container.querySelector("[data-testid=mission-error] strong")?.textContent;
  try {
    await flushAsync();
    choose(first.id);
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(heading()).toContain(first.label);
    choose(second.id);
    await flushAsync();
    expect(heading()).toBe(t("missions.detail.allowBindingFailed"));
    choose(first.id);
    expect(heading()).toContain(first.label);
    expect(ui.container.querySelector("[data-testid=mission-error-message]")?.textContent)
      .toBe(t("missions.error.code.authRequired"));
    click(ui.container.querySelector("[data-action=login]"));
    expect(ui.container.querySelector("[data-testid=mission-error-login]")).not.toBeNull();
    expect(control).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); client.dispose(); }
});

it("추가 허용 요청의 오류는 선택한 모델의 재시도 실패로 표시하지 않는다", async () => {
  const { ui, client, second } = openPicker("retry");
  const update = vi.spyOn(client, "missionPolicyUpdate").mockRejectedValueOnce(new RpcClientError("INTERNAL", "failed"));
  const control = vi.spyOn(client, "missionTaskControl");
  try {
    await flushAsync();
    click(ui.container.querySelector("button[aria-expanded=false]"));
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent?.includes(second.label))!);
    await flushAsync();
    const notice = ui.container.querySelector("[data-testid=mission-error]")!;
    expect(notice.textContent).toContain(t("missions.error.code.internal"));
    expect(notice.querySelector("strong")?.textContent).toBe(t("missions.detail.allowBindingFailed"));
    expect(update).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("작업 폴더 충돌로 재시도가 차단되면 모델 오류 대신 복구 경로에 초점을 둔다 (오피스 %s)", async office => {
  const { ui, client, mission, first, onClose } = openPicker("retry", office);
  const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(
    new RpcClientError("INVALID_STATE", "blocked", false, { reason_code: "workspace_directory_collision" }),
  );
  try {
    await flushAsync();
    const picker = ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]")!;
    const choice = [...picker.querySelectorAll("button")].find(button => button.textContent?.includes(first.label))!;
    choice.focus();
    click(choice);
    const confirm = picker.querySelector<HTMLButtonElement>("button.primary")!;
    confirm.focus();
    click(confirm);
    await flushAsync();
    const message = picker.querySelector("[data-testid=mission-error-message]")!;
    expect(message.textContent).toBe(t("missions.detail.workspaceDirectoryCollision", { missionId: mission.id }));
    expect(document.activeElement).toBe(message);
    if (office) {
      expect(picker.querySelector("button.primary")?.textContent).toContain(t("missions.detail.actionRetryAfterMove"));
    } else {
      expect(choice.title).toBe(t("missions.detail.retryOnPickAfterMove"));
      expect(picker.textContent).toContain(t("missions.detail.retryOnPickAfterMove"));
      expect(picker.textContent).not.toContain(t("missions.detail.retryOnPick"));
    }
    expect(picker.querySelector("[data-testid=mission-error] strong")).toBeNull();
    expect(control).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["INTERNAL", "PROVIDER_UNAVAILABLE", "AUTH_REQUIRED"] as const)(
  "즉시 재시도 실패 시 오류로 초점을 옮기고 재전송 없이 모델 목록을 갱신한다 · %s", async code => {
    const { ui, client, first, onClose } = openPicker("retry");
    const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(new RpcClientError(code, "failed"));
    try {
      await flushAsync();
      const picker = ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]")!;
      const choice = [...picker.querySelectorAll("button")].find(button => button.textContent?.includes(first.label))!;
      choice.focus();
      click(choice);
      click(picker.querySelector("[data-testid=confirm-model-retry]"));
      await flushAsync();
      const message = picker.querySelector("[data-testid=mission-error-message]");
      expect(picker.querySelector("[data-testid=mission-error] strong")?.textContent)
        .toBe(t("missions.detail.retryRequestFailed", { model: "Codex · First" }));
      expect(message).not.toBeNull();
      expect(document.activeElement).toBe(message);
      vi.mocked(client.bindingList).mockResolvedValueOnce({ bindings: [{ ...first, label: "Updated model" }] });
      click([...picker.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.refreshBindings"))!);
      await flushAsync();
      expect(document.activeElement).toBe(picker);
      expect(picker.textContent).toContain("Updated model");
      expect(picker.querySelector('[role="alert"]')).toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each(["AUTH_REQUIRED", "INTERNAL", "다른 입력란"] as const)(
  "오피스 모델 확정 실패 시 선택기에 남은 포커스만 새 오류로 옮긴다 · %s", async mode => {
    const { ui, client, mission, first, second } = openPicker("retry", true);
    const outside = document.body.appendChild(document.createElement("input"));
    let rejectRequest!: (error: RpcClientError) => void;
    const control = vi.spyOn(client, "missionTaskControl").mockImplementationOnce(() =>
      new Promise((_, reject) => { rejectRequest = reject; }));
    try {
      await flushAsync();
      act(() => seedStore({ missions: [{
        ...mission, revision: "6", policy: { ...mission.policy, allowed_binding_ids: [first.id, second.id] },
      }] }));
      const picker = ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]")!;
      const [a, b] = picker.querySelectorAll<HTMLButtonElement>("button[aria-pressed]");
      click(b);
      const confirm = picker.querySelector<HTMLButtonElement>("button.primary")!;
      confirm.focus();
      click(confirm);
      await flushAsync();
      expect(document.activeElement).toBe(picker);
      if (mode === "다른 입력란") outside.focus();
      await act(async () => rejectRequest(new RpcClientError(mode === "INTERNAL" ? mode : "AUTH_REQUIRED", "failed")));
      await flushAsync();
      const message = picker.querySelector("[data-testid=mission-error-message]")!;
      expect(message.getAttribute("tabindex")).toBe("-1");
      expect(document.activeElement).toBe(mode === "다른 입력란" ? outside : message);
      a.focus();
      click(a);
      b.focus();
      click(b);
      expect(picker.querySelector("[data-testid=mission-error-message]")).not.toBeNull();
      expect(document.activeElement).toBe(b);
      expect(control).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      outside.remove();
      client.dispose();
    }
  },
);

it.each([false, true])("인증 오류 후 외부에서 수정한 연결을 다시 읽고 자동 재시도하지 않는다 (오피스 %s)", async office => {
  const { ui, client, first, onClose } = openPicker("retry", office);
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
  const update = vi.spyOn(client, "missionPolicyUpdate");
  try {
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    const button = (label: string) => [...picker.querySelectorAll("button")].find(b => b.textContent?.includes(label))!;
    click(button(first.label));
    click(picker.querySelector("button.primary"));
    await flushAsync();
    expect(button(first.label).textContent).toContain(t("missions.blocked.authRequired"));
    expect(button(first.label).textContent).not.toContain(t("missions.detail.sharedAuthOption"));
    click(picker.querySelector('[data-action="login"]'));
    expect(picker.querySelector("[data-testid=mission-error-login]")).not.toBeNull();
    const edited = { ...first, revision: "2", label: "Updated connection" };
    vi.mocked(client.bindingList).mockClear().mockResolvedValue({ bindings: [edited] });
    click(button(t("missions.detail.refreshBindings")));
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(picker);
    expect(picker.querySelector('[role="alert"], [data-testid=mission-error-login], button.primary')).toBeNull();
    expect(button(edited.label).textContent).not.toContain(t("missions.blocked.authRequired"));
    expect(button(edited.label).textContent).not.toContain(t("missions.detail.sharedAuthOption"));
    expect(button(edited.label).textContent).not.toContain(t("missions.detail.newlyAvailable"));
    if (office) expect(button(edited.label).getAttribute("aria-pressed")).toBe("false");
    expect(control).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it.each([true, false])("인증 실패 후 검색어와 일치하는 다른 인증 후보로만 이동한다 (이미 허용 %s)", async allowed => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const before = { ...compatibleBinding(), model_id: "alpha-old" };
  const shared = { ...before, id: crypto.randomUUID(), model_id: "alpha-new" };
  const hidden = { ...compatibleBinding(), model_id: "beta", credential_ref: "hidden-credential" };
  const alternative = { ...hidden, id: crypto.randomUUID(), model_id: "alpha-other" };
  const offline = { ...before, id: crypto.randomUUID(), model_id: "alpha-offline", runtime_version: null };
  const extra = { ...before, id: crypto.randomUUID(), model_id: "alpha-extra" };
  const bindings = [before, shared, hidden, alternative, offline, extra];
  mission.policy.allowed_binding_ids = [before.id, shared.id, hidden.id, ...(allowed ? [alternative.id] : [])];
  const task = fakeTask(mission.id, "failed", { binding_id: before.id });
  const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: before });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(input, "alpha");
    const status = () => document.getElementById(input.getAttribute("aria-describedby")!)?.textContent;
    const shortcut = () => ui.container.querySelector(".mission-model-search [data-testid=retry-other-auth]");
    expect(status()).toContain(t("missions.detail.sharedAuthMatches", { count: 3 }));
    expect(ui.container.innerHTML).not.toContain("hidden-credential");
    click(shortcut());
    expect(document.activeElement?.getAttribute("data-model-option")).toBe(alternative.id);
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    setValue(input, "alpha-other");
    expect(status()).not.toContain(t("missions.detail.sharedAuthMatches", { count: 3 }));
    expect(shortcut()).toBeNull();
    setValue(input, "alpha");
    for (const key of ["Enter", "ArrowDown"]) {
      input.focus();
      pressKey(input, key);
      expect(document.activeElement?.getAttribute("data-model-option")).toBe(alternative.id);
      expect(input.value).toBe("alpha");
      expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    }
    click(ui.container.querySelector(`[data-model-option="${shared.id}"]`));
    expect(shortcut()).toBeNull();
    click(ui.container.querySelector("[data-testid=retry-other-auth]"));
    expect(input.value).toBe("alpha");
    expect(document.activeElement?.getAttribute("data-model-option")).toBe(alternative.id);
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([true, false])("검색 결과가 거절된 연결뿐이면 필터를 지워 다른 후보로 초점만 옮긴다 (이미 허용 %s)", async allowed => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  const bindings = ["alpha", "beta", "gamma", "delta", "epsilon"].map(model_id => ({ ...compatibleBinding(), model_id }));
  const [first, next] = bindings;
  mission.policy.allowed_binding_ids = allowed ? [first.id, next.id] : [first.id];
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "model unavailable"));
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const reveal = () => [...ui.container.querySelectorAll("button")].find(button =>
      button.textContent === t("missions.detail.revealAlternative"));
    setValue(input, "alpha");
    expect(reveal()).toBeUndefined();
    click(ui.container.querySelector(`[data-model-option="${first.id}"]`));
    click(ui.container.querySelector('[data-testid="confirm-model-retry"]'));
    await flushAsync();
    expect(input.value).toBe("alpha");
    expect(ui.container.querySelector(`[data-model-option="${next.id}"]`)).toBeNull();
    const status = document.getElementById(input.getAttribute("aria-describedby")!)!;
    expect(reveal()!.getAttribute("aria-describedby")).toBe(status.id);
    const preview = t(allowed ? "missions.detail.alternativeAllowed" : "missions.detail.alternativeNeedsApproval");
    expect(status.textContent).toContain(preview);
    expect(status.textContent).toContain(next.model_id);
    for (const key of ["ArrowDown", "Enter"]) {
      input.focus();
      pressKey(input, key);
      expect(document.activeElement).toBe(reveal());
      expect(input.value).toBe("alpha");
    }
    click(reveal()!);
    expect(input.value).toBe("");
    expect(ui.container.textContent).not.toContain(preview);
    expect(document.activeElement?.getAttribute("data-model-option")).toBe(next.id);
    expect(ui.container.querySelector('[data-testid="confirm-model-retry"]')).toBeNull();
    expect(control).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("재시도 중 인증에 실패하면 추가 후보에서 다른 인증 설정을 먼저 보여 준다 (오피스 %s)", async office => {
  const client = installMockClient();
  const mission = fakeMission();
  const first = { ...compatibleBinding(), model_id: "first" };
  const shared = { ...compatibleBinding(), model_id: "shared" };
  const other = { ...compatibleBinding(), model_id: "other", credential_ref: "private-other" };
  mission.policy.allowed_binding_ids = [first.id];
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [first, shared, other] });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office={office} onClose={vi.fn()} />);
  try {
    await flushAsync();
    const options = () => [...ui.container.querySelectorAll<HTMLButtonElement>("button[data-model-option]")];
    click(options()[0]);
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(options().map(button => button.dataset.modelOption)).toEqual([first.id, other.id, shared.id]);
    expect(options()[1].textContent).not.toContain(t("missions.detail.sharedAuthOption"));
    expect(options()[2].textContent).toContain(t("missions.detail.sharedAuthOption"));
    expect(ui.container.innerHTML).not.toContain("private-other");
    click(ui.container.querySelector("[data-testid=retry-other-auth]"));
    expect(document.activeElement).toBe(options()[1]);
    expect(control).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("허용 모델이 모두 거절된 뒤에만 추가 후보를 펼치고 자동 허용하지 않는다 (직접 접음 %s)", async collapsed => {
  const client = installMockClient();
  const mission = fakeMission();
  const [first, second, extra] = ["First", "Second", "Fallback"].map(label => ({ ...compatibleBinding(), label }));
  mission.policy.allowed_binding_ids = [first.id, second.id];
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [first, second, extra] }));
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "model unavailable"))
    .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    const toggle = () => [...ui.container.querySelectorAll("button[aria-expanded]")].find(button =>
      button.textContent === t(button.getAttribute("aria-expanded") === "true"
        ? "missions.detail.hideBindings" : "missions.detail.moreBindings", { count: 1 }))!;
    if (collapsed) {
      click(toggle());
      expect(ui.container.textContent).toContain(extra.label);
      click(toggle());
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
    }
    const choices = ui.container.querySelectorAll("button[aria-pressed]");
    for (const choice of choices) {
      expect(ui.container.textContent).not.toContain(extra.label);
      click(choice);
      click(ui.container.querySelector("button.primary"));
      await flushAsync();
    }
    expect(ui.container.textContent).toContain(t("missions.detail.allowBindingHint"));
    expect(ui.container.textContent).toContain(extra.label);
    const extraOption = ui.container.querySelector(`[data-model-option="${extra.id}"]`);
    expect(extraOption?.textContent).toContain(t("missions.detail.sharedAuthOption"));
    expect(extraOption?.textContent).not.toContain(t("missions.blocked.authRequired"));
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.error.code.authRequired"));
    click(toggle());
    expect(ui.container.textContent).not.toContain(extra.label);
    expect(control.mock.calls.map(([params]) => params.binding_id)).toEqual([first.id, second.id]);
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it.each([
  ["INTERNAL", false], ["INTERNAL", true],
  ["PROVIDER_UNAVAILABLE", false], ["PROVIDER_UNAVAILABLE", true],
] as const)(
  "모델을 다시 선택하면 해당 연결의 인증 또는 일시적 오류만 복원한다 · %s (오피스 %s)", async (code, office) => {
    const { ui, client, mission, first, second } = openPicker("retry", office);
    const control = vi.spyOn(client, "missionTaskControl")
      .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"))
      .mockRejectedValueOnce(new RpcClientError(code, "retry later"));
    const message = () => ui.container.querySelector("[data-testid=mission-error-message]")?.textContent;
    try {
      await flushAsync();
      act(() => seedStore({ missions: [{
        ...mission, revision: "6", policy: { ...mission.policy, allowed_binding_ids: [first.id, second.id] },
      }] }));
      const [a, b] = ui.container.querySelectorAll("button[aria-pressed]");
      // 같은 인증 설정을 쓰는 a가 인증에 실패하면 b에도 공유 인증 표시가 붙고, b 자신의 일시적 오류는 사유를 더하지 않는다.
      const label = b.textContent + " · " + t("missions.detail.sharedAuthOption");
      for (const choice of [a, b]) {
        click(choice);
        click(ui.container.querySelector("button.primary"));
        await flushAsync();
      }
      const reason = t(code === "INTERNAL" ? "missions.error.code.internal" : "missions.error.code.providerUnavailable");
      expect(message()).toBe(reason);
      const heading = () => ui.container.querySelector("[data-testid=mission-error] strong")?.textContent;
      expect(heading()).toContain(second.label);
      expect(b.textContent).toBe(label);
      click(a);
      expect(heading()).toContain(first.label);
      expect(heading()).not.toContain(second.label);
      expect(message()).toBe(t("missions.error.code.authRequired"));
      click(ui.container.querySelector("[data-action=login]"));
      expect(ui.container.querySelector("[data-testid=mission-error-login]")).not.toBeNull();
      click(b);
      expect(message()).toBe(reason);
      expect(heading()).toContain(second.label);
      expect(b.textContent).toBe(label);
      expect(ui.container.querySelector("[data-testid=mission-error-login]")).toBeNull();
      expect(control.mock.calls.map(([params]) => params.binding_id)).toEqual([first.id, second.id]);
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each(["AUTH_REQUIRED", "MODEL_UNAVAILABLE"] as const)(
  "다른 연결 자동 갱신 후에도 %s 후보를 건너뛰고 해당 설정이 바뀌면 다시 허용한다", async code => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed", { active_run_id: null });
    const bindings = ["alpha", "beta", "gamma", "delta", "epsilon"].map(model_id => ({
      ...compatibleBinding(), model_id, credential_ref: "fixture-" + model_id,
    }));
    const [first, next] = bindings;
    mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
    seedStore({ missions: [mission], tasks: [task] });
    vi.spyOn(client, "bindingList").mockImplementation(async () => ({ bindings: bindings.map(item => ({ ...item })) }));
    const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(new RpcClientError(code, "rejected"));
    const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
    try {
      await flushAsync();
      const option = () => ui.container.querySelector(`[data-model-option="${first.id}"]`)!;
      click(option());
      click(ui.container.querySelector('[data-testid="confirm-model-retry"]'));
      await flushAsync();
      const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
      setValue(input, "codex");
      const reason = t(code === "AUTH_REQUIRED" ? "missions.blocked.authRequired" : "missions.blocked.modelUnavailable");
      for (const changed of [next, first]) {
        changed.credential_ref += "-updated";
        act(() => notifyBindingEdited(client, changed.id));
        await flushAsync();
        expect(option().textContent?.includes(reason)).toBe(changed !== first);
        input.focus();
        pressKey(input, "Enter");
        expect(document.activeElement?.getAttribute("data-model-option")).toBe(changed.id);
      }
      expect(control).toHaveBeenCalledOnce();
      expect(ui.container.querySelector('[data-testid="confirm-model-retry"]')).toBeNull();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it("거절 사유는 연결별로 유지하고 선택한 연결의 상세 오류만 표시한 뒤 새로고침하면 모두 지운다", async () => {
  const { ui, client, mission, first, second } = openPicker("retry", true);
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "model unavailable"))
    .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
  const message = () => ui.container.querySelector("[data-testid=mission-error-message]")?.textContent;
  const choices = () => ui.container.querySelectorAll("button[aria-pressed]");
  try {
    await flushAsync();
    act(() => seedStore({ missions: [{
      ...mission, revision: "6", policy: { ...mission.policy, allowed_binding_ids: [first.id, second.id] },
    }] }));
    const [a, b] = choices();
    click(a);
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(message()).toBe(t("missions.error.code.modelUnavailable"));
    click(b);
    expect(message()).toBeUndefined();
    // 오류 대신 비용 안내만 확정 단추의 설명이 된다.
    expect(ui.container.querySelector("button.primary")?.getAttribute("aria-describedby"))
      .toBe(ui.container.querySelector("[data-testid=retry-cost-hint]")?.id);
    expect(a.textContent).toContain(t("missions.blocked.modelUnavailable"));
    expect(b.textContent).not.toContain(t("missions.blocked.modelUnavailable"));
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(message()).toBe(t("missions.error.code.authRequired"));
    expect(b.textContent).toContain(t("missions.blocked.authRequired"));
    expect(a.textContent).not.toContain(t("missions.blocked.authRequired"));
    click(ui.container.querySelector('[data-action="login"]'));
    const help = ui.container.querySelector("[data-testid=mission-error-login]")!.textContent;
    expect(help).toContain("codex login status");
    expect(help).not.toContain("/login");
    click(a);
    expect(message()).toBe(t("missions.error.code.modelUnavailable"));
    expect(b.textContent).toContain(t("missions.blocked.authRequired"));
    expect(ui.container.querySelector("[data-testid=mission-error-login]")).toBeNull();
    click(b);
    expect(message()).toBe(t("missions.error.code.authRequired"));
    expect(ui.container.querySelector('[data-action="login"]')?.getAttribute("aria-expanded")).toBe("false");
    click(a);
    click([...ui.container.querySelectorAll("button")].find(button =>
      button.textContent === t("missions.detail.refreshBindings"))!);
    await flushAsync();
    expect(choices()).toHaveLength(2);
    for (const choice of choices()) {
      expect(choice.textContent).not.toContain(t("missions.blocked.modelUnavailable"));
      expect(choice.textContent).not.toContain(t("missions.blocked.authRequired"));
      click(choice);
      expect(message()).toBeUndefined();
    }
    expect(control.mock.calls.map(([params]) => params.binding_id)).toEqual([first.id, second.id]);
  } finally { ui.unmount(); }
});

it.each(["비활성", "미지원"] as const)("사용 불가 오류 후 새로고침하면 이전 선택을 지우고 재전송 없이 대안을 펼친다 · %s", async reason => {
  const { ui, client, first, second, onClose } = openPicker("retry", true);
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "binding disabled"));
  const update = vi.spyOn(client, "missionPolicyUpdate");
  try {
    await flushAsync();
    click(ui.container.querySelector("button[aria-pressed=false]"));
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.error.code.modelUnavailable"));
    const unavailable = reason === "비활성" ? { ...first, enabled: false } : {
      ...first, capabilities: { ...first.capabilities, events: { supported: false, reason_code: "unsupported" } },
    };
    vi.mocked(client.bindingList).mockResolvedValueOnce({
      bindings: [unavailable, { ...second, label: "Updated fallback" }],
    });
    const refresh = [...ui.container.querySelectorAll("button")]
      .find(button => button.textContent === t("missions.detail.refreshBindings"))!;
    refresh.focus();
    // 재시도 전 Codex 세션 확인도 mock에서는 목록을 읽는다. 새로고침은 목록을 한 번만 더 읽어야 한다.
    const reads = vi.mocked(client.bindingList).mock.calls.length;
    click(refresh);
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(reads + 1);
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=reassign-picker]"));
    expect(ui.container.querySelector('[role="alert"], button.primary, button[aria-pressed=true], .office-drag')).toBeNull();
    if (reason === "비활성") {
      // 비활성 연결은 선택지가 아니라 사용 불가 목록에서 사유와 함께 안내한다.
      expect(ui.container.querySelector(`[data-model-option="${first.id}"]`)).toBeNull();
      expect(ui.container.querySelector("[data-testid=unavailable-bindings]")?.textContent)
        .toContain(t("missions.detail.disabledGrant", { model: "Codex · " + first.label }));
    } else {
      expect(ui.container.querySelector("button[aria-pressed=false]:disabled")?.textContent).toContain(first.label);
    }
    expect(ui.container.querySelector("button[aria-expanded=true]")).not.toBeNull();
    expect(ui.container.textContent).toContain(t("missions.detail.allowBindingHint"));
    expect(ui.container.textContent).toContain("Updated fallback");
    expect(control).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
  }
});

it("오피스 재연결 후 같은 모델도 다시 선택해야 하며 새 연결에서 확정할 수 있다", async () => {
  const previous = useMissionConnectionStore.getState();
  const { ui, client, mission, first, onClose } = openPicker("retry", true);
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const snapshot = (clientVersion: number, reconnects: number, loading = false) => act(() => {
    useMissionStore.setState({ sync: { [mission.id]: {
      atSeq: "5", revision: mission.revision, hasSnapshot: true, loading, dirty: false,
      hintSeq: null, error: null, snapshotConnection: { clientVersion, reconnects },
    } } });
  });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  try {
    await flushAsync();
    const choice = () => ui.container.querySelector("button[aria-pressed]")!;
    const version = getMissionClientVersion();
    snapshot(version, previous.reconnects);
    click(choice());
    expect(ui.container.querySelector("button.primary")).not.toBeNull();
    act(() => applyConnection("disconnected", 1));
    expect(ui.container.textContent).toContain(t("missions.control.offline"));
    expect(ui.container.querySelector("button[aria-pressed]")).toBeNull();
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    act(() => applyConnection("connected", 2));
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelector("[data-testid=reassign-sync]")).not.toBeNull();
    expect(choice()).toBeNull();
    snapshot(version, previous.reconnects, true);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=reassign-sync]")?.disabled).toBe(true);
    expect(choice()).toBeNull();
    const { reconnects } = useMissionConnectionStore.getState();
    snapshot(version - 1, reconnects);
    expect(ui.container.querySelector("[data-testid=reassign-sync]")).not.toBeNull();
    expect(choice()).toBeNull();
    expect(policy).not.toHaveBeenCalled();
    snapshot(version, reconnects);
    expect(ui.container.querySelector("[data-testid=reassign-sync]")).toBeNull();
    expect(choice().getAttribute("aria-pressed")).toBe("false");
    expect(ui.container.querySelector("button.primary")).toBeNull();
    expect(control).not.toHaveBeenCalled();
    click(choice());
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ binding_id: first.id, action: "retry" }));
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    ui.unmount();
    useMissionConnectionStore.setState(previous);
  }
});

it.each(["success", "failure"])("보드에서 같은 클라이언트를 다시 등록하면 이전 %s 응답이 새 선택기를 바꾸지 않는다", async outcome => {
  const { ui, client, mission, first, onClose } = openPicker("retry");
  let finish!: () => void;
  let finishNext!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const next = new Promise<void>(resolve => { finishNext = resolve; });
  const control = vi.spyOn(client, "missionTaskControl").mockImplementationOnce(async () => {
    await pending;
    if (outcome === "failure") throw new Error("old request");
    return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
  }).mockImplementationOnce(async () => {
    await next;
    return { mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [] };
  });
  try {
    await flushAsync();
    click(ui.container.querySelector("button"));
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    client.bindingList = vi.fn(async () => ({ bindings: [{ ...first, label: "Updated" }] }));
    act(() => { setMissionClient(null); setMissionClient(client); });
    await flushAsync();
    const updated = ui.container.querySelector("button")!;
    expect(updated.textContent).toContain("Updated");
    expect(updated.disabled).toBe(false);
    click(updated);
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(2);
    await act(async () => finish());
    expect(updated.disabled).toBe(true);
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finishNext());
    expect(onClose).toHaveBeenCalledOnce();
    expect(control).toHaveBeenCalledTimes(2);
  } finally {
    finish();
    finishNext();
    ui.unmount();
  }
});

it.each(["시작 전", "사용량 제한", "허용 중 시작", "Effort 변경"] as const)(
  "대기 중인 할 일은 현재 연결 외의 모델을 허용하고, 다시 선택해야 배정한다 · %s", async mode => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const current = { ...compatibleBinding(), label: "Current" };
  const next = { ...compatibleBinding(), label: "Next", effort: "high" };
  const office = mode === "사용량 제한";
  const mission = fakeMission({ state: office ? "running" : "paused" });
  mission.policy.allowed_binding_ids = [current.id];
  const task = fakeTask(mission.id, office ? "blocked" : "ready", {
    attempt_count: 0, binding_id: current.id, blocked_code: office ? "provider_rate_limited" : null,
  });
  seedStore({ missions: [mission], tasks: [task] });
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [current, next] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [task.id],
  });
  const picker = (value: typeof mission) =>
    <ModelReassignPicker mission={value} task={task} action="reassign" office={office} onClose={vi.fn()} />;
  const ui = renderUi(picker(mission));
  const choice = () => [...ui.container.querySelectorAll("button")].find(button => button.textContent?.includes("Next"))!;
  try {
    await flushAsync();
    expect(ui.container.textContent).toContain(t("missions.detail.assignedConnection"));
    expect(choice().textContent).toContain(t("missions.detail.allowBinding"));
    expect(choice().textContent).toContain("Effort high");
    if (mode === "허용 중 시작") list.mockImplementationOnce(async () => {
      seedStore({ tasks: [{ ...task, state: "running", active_run_id: "started", attempt_count: 1 }] });
      return { bindings: [current, next] };
    });
    if (mode === "Effort 변경") list.mockResolvedValueOnce({ bindings: [current, { ...next, effort: "low" }] });
    click(choice());
    await flushAsync();
    expect(control).not.toHaveBeenCalled();
    if (mode === "허용 중 시작" || mode === "Effort 변경") {
      expect(update).not.toHaveBeenCalled();
      if (mode === "Effort 변경") expect(choice().textContent).toContain("Effort low");
      return;
    }
    const policy = { ...mission.policy, allowed_binding_ids: [current.id, next.id] };
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ policy, role_bindings: mission.role_bindings }));
    const refreshed = { ...mission, policy, revision: "6" };
    act(() => seedStore({ missions: [refreshed] }));
    ui.rerender(picker(refreshed));
    expect(choice().textContent).toContain(t("missions.detail.newlyAllowed"));
    expect(control).not.toHaveBeenCalled();
    click(choice());
    if (office) {
      expect(control).not.toHaveBeenCalled();
      click(ui.container.querySelector("button.primary"));
    }
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: "reassign", expected_revision: "6", task_id: task.id, binding_id: next.id,
      expected_binding_revision: next.revision,
    }));
  } finally { ui.unmount(); client.dispose(); }
});

it("실행 상세의 모델 재배정 버튼은 선택기의 펼침 상태를 알리고 Escape 후 닫힘 상태로 돌아온다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ state: "paused" });
  const task = fakeTask(mission.id, "ready", { attempt_count: 0 });
  const binding = compatibleBinding();
  mission.policy.allowed_binding_ids = [binding.id];
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />);
  try {
    const trigger = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-reassign]")!;
    trigger.focus();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    click(trigger);
    await flushAsync();
    const picker = ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]")!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(trigger.getAttribute("aria-controls")!)).toBe(picker);
    const choice = picker.querySelector("button")!;
    choice.focus();
    act(() => { choice.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(picker.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.hasAttribute("aria-controls")).toBe(false);
  } finally {
    ui.unmount();
  }
});

it.each(["failed", "cancelled"] as const)("모델 변경 재시도에서 계획 기준 커밋을 읽지 못하면 원래 목표로 저장소를 다시 선택한다 (%s)", async state => {
  const client = installMockClient();
  const goal = "README에 설치 방법 추가";
  const mission = fakeMission({ phase: "planning", goal_ref: await uploadMockText(client, goal) });
  const previous = compatibleBinding();
  const next = { ...compatibleBinding(), model_id: "alternate" };
  mission.policy.allowed_binding_ids = [previous.id, next.id];
  const task = fakeTask(mission.id, state, { kind: "plan", role: "lead", binding_id: previous.id });
  const run = fakeRun(mission.id, task, state, { binding_snapshot: previous, failure_code: state === "failed" ? "MODEL_UNAVAILABLE" : null });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [previous, next] });
  const control = vi.spyOn(client, "missionTaskControl").mockRejectedValue(
    new RpcClientError("INVALID_STATE", "unavailable", false, { reason_code: "planning_base_unavailable" }),
  );
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={vi.fn()} />);
  try {
    expect(ui.container.querySelector("[data-testid=task-choose-repository]")).toBeNull();
    click(ui.container.querySelector("[data-testid=task-reassign]"));
    await flushAsync();
    click([...ui.container.querySelectorAll("[data-testid=reassign-picker] button")].find(button => button.textContent?.includes(next.model_id))!);
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control.mock.calls[0][0]).toMatchObject({ action: "retry", binding_id: next.id });
    expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.error.reason.planningBaseUnavailable"));
    click(ui.container.querySelector("[data-testid=task-choose-repository]"));
    await flushAsync();
    expect(useWorkbenchStore.getState().missionCreate).toEqual({
      kind: "mission-create", repositoryPath: null, goal, sameGoalOf: mission.id,
    });
    expect(control).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); client.dispose(); }
});

it("이전 할 일의 모델 배정이 늦게 끝나도 현재 할 일의 선택기와 초점을 유지한다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ state: "paused" });
  const first = fakeTask(mission.id, "ready", { attempt_count: 0 });
  const second = fakeTask(mission.id, "ready", { attempt_count: 0 });
  const binding = compatibleBinding();
  mission.policy.allowed_binding_ids = [binding.id];
  seedStore({ missions: [mission], tasks: [first, second] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const control = vi.spyOn(client, "missionTaskControl").mockImplementation(async params => {
    if (params.task_id === first.id) await pending;
    return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [params.task_id] };
  });
  const detail = (task: typeof first) =>
    <RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />;
  const ui = renderUi(detail(first));
  const open = async () => {
    click(ui.container.querySelector("[data-testid=task-reassign]"));
    await flushAsync();
    return ui.container.querySelector<HTMLButtonElement>("[data-testid=reassign-picker] button")!;
  };
  try {
    click(await open());
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    ui.rerender(detail(second));
    const choice = await open();
    choice.focus();
    await act(async () => finish());
    expect(choice.isConnected).toBe(true);
    expect(document.activeElement).toBe(choice);
    expect(control).toHaveBeenCalledTimes(1);

    click(choice);
    await flushAsync();
    expect(control.mock.calls.map(([p]) => [p.task_id, p.action, p.binding_id])).toEqual([
      [first.id, "reassign", binding.id], [second.id, "reassign", binding.id],
    ]);
    expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
  } finally {
    ui.unmount();
  }
});

it.each([true, false])("허용 목록에서 빠진 모델의 선택 해제를 알리고 재허용 후에도 직접 선택해야 확정한다 (오피스 %s)", async office => {
  const { client, mission, ui, updatePolicy } = openPicker(office ? "reassign" : "retry", office);
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const notice = t("missions.detail.selectionClearedByPolicy");
  const confirm = () => ui.container.querySelector("button.primary");
  const choice = () => ui.container.querySelector("button[aria-pressed]")!;
  try {
    await flushAsync();
    click(choice());
    expect(confirm()).not.toBeNull();
    if (office) expect(confirm()?.textContent).toContain("First");
    expect(ui.container.textContent).not.toContain(notice);
    act(updatePolicy);
    expect(choice().textContent).toContain("Second");
    expect(confirm()).toBeNull();
    expect([...ui.container.querySelectorAll('[role="status"]')].some(node => node.textContent === notice)).toBe(true);
    expect(ui.container.textContent).not.toContain(t("missions.detail.selectionCleared"));
    act(() => seedStore({ missions: [{ ...mission, revision: "7" }] }));
    expect(choice().textContent).toContain("First");
    expect(choice().getAttribute("aria-pressed")).toBe("false");
    expect(confirm()).toBeNull();
    expect(ui.container.textContent).toContain(notice);
    click(choice());
    expect(ui.container.textContent).not.toContain(notice);
    expect(confirm()).not.toBeNull();
    if (office) expect(confirm()?.textContent).toContain("First");
    else expect(ui.container.querySelector("[data-testid=retry-comparison]")?.textContent).toContain("First");
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it("열린 선택기에 새로 허용된 모델을 즉시 표시하고 최신 리비전으로 재배정한다", async () => {
  const { client, second, mission, ui, onClose, updatePolicy } = openPicker("reassign");
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [],
  });
  try {
    await flushAsync();
    expect(ui.container.querySelector("button")?.textContent).toContain("First");
    act(updatePolicy);
    const pick = ui.container.querySelector("button")!;
    expect(pick.textContent).toContain("Second");
    expect(ui.container.textContent).not.toContain("First");
    expect(ui.container.textContent).not.toContain("Disabled");
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    click(pick);
    await flushAsync();
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: "reassign", binding_id: second.id, expected_revision: "6",
    }));
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    ui.unmount();
  }
});

it.each([false, true])("허용된 대안이 있어도 새 연결을 갱신해 바로 표시하고 자동 허용하지 않는다 (오피스 %s)", async office => {
  const { ui, client, first, second } = openPicker("retry", office);
  const added = { ...compatibleBinding(), label: "New fallback", model_id: "new-model" };
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  try {
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    const refresh = () => [...picker.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!;
    expect(picker.querySelector("button[aria-expanded=false]")).not.toBeNull();
    vi.mocked(client.bindingList).mockResolvedValue({ bindings: [first, second, added] });
    click(refresh());
    await flushAsync();
    expect(picker.querySelector("button[aria-expanded=true]")).not.toBeNull();
    const options = [...picker.querySelectorAll("button")].filter(b => b.textContent?.startsWith(t("missions.detail.allowBinding")));
    expect(options[0].textContent).toContain(added.model_id);
    expect(options[0].textContent).toContain(t("missions.detail.newlyAvailable"));
    expect(options[1].textContent).toContain(second.label);
    expect(picker.textContent).toContain(t("missions.detail.allowBindingHint"));
    expect(document.activeElement).toBe(picker);
    click(picker.querySelector("button[aria-expanded=true]"));
    click(refresh());
    await flushAsync();
    expect(picker.querySelector("button[aria-expanded=false]")).not.toBeNull();
    click(picker.querySelector("button[aria-expanded=false]"));
    expect(picker.textContent).not.toContain(t("missions.detail.newlyAvailable"));
    const changed = { ...second, revision: "2", model_id: "changed-model" };
    vi.mocked(client.bindingList).mockResolvedValueOnce({ bindings: [first, added, changed] });
    click(refresh());
    await flushAsync();
    const changedOption = [...picker.querySelectorAll("button")].find(b => b.textContent?.includes(changed.model_id));
    expect(changedOption?.textContent).toContain(t("missions.detail.newlyAvailable"));
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["program", "auth_route", "credential_ref", "endpoint_ref", "label"] as const)(
  "재시도 목록 갱신 시 모델이 같아도 실행 설정 변경만 펼쳐 표시한다 · %s", async field => {
    const { ui, client, first, second } = openPicker("retry", true);
    const control = vi.spyOn(client, "missionTaskControl");
    const update = vi.spyOn(client, "missionPolicyUpdate");
    try {
      await flushAsync();
      const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
      const option = () => picker.querySelector(`[data-model-option="${second.id}"]`);
      expect(option()).toBeNull();
      const edited = { ...second, revision: "2" };
      switch (field) {
        case "program": edited.program = "/fixture/bin/codex"; break;
        case "auth_route": edited.auth_route = "api_key"; break;
        case "credential_ref": edited.credential_ref = "keyring:" + crypto.randomUUID(); break;
        case "endpoint_ref": edited.endpoint_ref = crypto.randomUUID(); break;
        case "label": edited.label = "Renamed"; break;
      }
      vi.mocked(client.bindingList).mockResolvedValue({ bindings: [first, edited] });
      click([...picker.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!);
      await flushAsync();
      if (field === "label") expect(option()).toBeNull();
      else {
        expect(option()?.textContent).toContain(t("missions.detail.connectionUpdated"));
        expect(option()?.textContent).not.toContain(t("missions.detail.newlyAvailable"));
        expect(picker.textContent).not.toContain(edited[field]);
      }
      expect(control).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each(["empty", "failed"] as const)("허용된 대안이 없으면 실행 없이 새 연결을 다시 조회한다 · %s", async mode => {
  const client = installMockClient();
  const mission = fakeMission();
  const failed = { ...compatibleBinding(), model_id: "previous" };
  const next = { ...compatibleBinding(), model_id: "replacement" };
  mission.policy.allowed_binding_ids = [failed.id, next.id];
  const task = fakeTask(mission.id, "failed", { binding_id: failed.id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: failed });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const list = vi.spyOn(client, "bindingList")
    .mockResolvedValueOnce({ bindings: mode === "empty" ? [] : [failed] })
    .mockResolvedValueOnce({ bindings: [failed, next] });
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const onClose = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={onClose} />);
  try {
    await flushAsync();
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    const refresh = () => [...picker.querySelectorAll("button")].find(button =>
      button.textContent === t("missions.detail.refreshBindings"));
    if (mode === "failed") {
      click(picker.querySelector("button[aria-pressed=false]"));
      expect(picker.querySelector("button.primary")).not.toBeNull();
    }
    click(refresh()!);
    await flushAsync();
    expect(list).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(picker);
    expect(picker.querySelector("button[aria-pressed=false]")?.textContent).toContain(next.model_id);
    expect(picker.querySelector("button[aria-pressed=false]")?.textContent).toContain(t("missions.detail.newlyAvailable"));
    expect(picker.querySelector("button.primary, button[aria-pressed=true]")).toBeNull();
    expect(refresh()?.disabled).toBe(false);
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([true, false])("직전 실패 설정만 허용된 경우에만 추가 모델을 펼치고 자동 실행하지 않는다 (기존 대안 %s)", async hasAlternative => {
  const client = installMockClient();
  const mission = fakeMission();
  const failed = compatibleBinding();
  const existing = compatibleBinding();
  const extra = { ...compatibleBinding(), model_id: "extra-model" };
  mission.policy.allowed_binding_ids = hasAlternative ? [failed.id, existing.id] : [failed.id];
  const task = fakeTask(mission.id, "failed", { binding_id: failed.id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: failed });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  client.bindingList = vi.fn(async () => ({ bindings: hasAlternative ? [failed, existing, extra] : [failed, extra] }));
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const toggle = ui.container.querySelector("button[aria-expanded]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe(String(!hasAlternative));
    expect(ui.container.textContent?.includes(extra.model_id)).toBe(!hasAlternative);
    click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe(String(hasAlternative));
    expect(ui.container.textContent?.includes(extra.model_id)).toBe(hasAlternative);
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
  }
});

it.each(["ko", "en"] as const)("%s 다른 ID로 복사한 실패 설정은 표시하고 실제 대안을 먼저 보여 준다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission();
  const previous = { ...compatibleBinding(), model_id: "same-model", program: "/fixture/codex" };
  const copy = { ...previous, id: crypto.randomUUID(), label: "Copy" };
  const extraCopy = { ...copy, id: crypto.randomUUID(), label: "Extra copy" };
  const alternative = { ...copy, id: crypto.randomUUID(), label: "Alternative", effort: "high" };
  mission.policy.allowed_binding_ids = [copy.id];
  const task = fakeTask(mission.id, "failed", { binding_id: previous.id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: previous });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  client.bindingList = vi.fn(async () => ({ bindings: [copy, extraCopy, alternative] }));
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    const marker = t("missions.detail.sameFailedSettings");
    const choice = ui.container.querySelector("button[aria-pressed=false]")!;
    expect(choice.textContent).toContain(marker);
    expect(choice.textContent).not.toContain(t("missions.detail.lastFailedBinding"));
    expect(ui.container.querySelector("button[aria-expanded=true]")).not.toBeNull();
    const extra = [...ui.container.querySelectorAll("button")].filter(button =>
      button.textContent?.startsWith(t("missions.detail.allowBinding")));
    expect(extra[0].textContent).toContain(alternative.label);
    expect(extra[0].textContent).not.toContain(marker);
    expect(extra[1].textContent).toContain(marker);
    click(choice);
    const confirm = ui.container.querySelector("button.primary")!;
    expect(confirm.textContent).toContain(marker);
    expect(control).not.toHaveBeenCalled();
    click(confirm);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "retry", binding_id: copy.id }));
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["same", "label", "model", "effort", "program", "auth_route", "credential_ref", "endpoint_ref"] as const)("직전 실패 설정은 대안 뒤에 표시하고 변경된 설정과 구분한다 (%s)", async edit => {
  const client = installMockClient();
  const mission = fakeMission();
  const previous = { ...compatibleBinding(), label: "Original", model_id: "old-model" };
  const changed = edit !== "same" && edit !== "label";
  const current = { ...previous };
  switch (edit) {
    case "label": current.label = "Renamed"; break;
    case "model": current.model_id = "new-model"; break;
    case "effort": current.effort = "high"; break;
    case "program": current.program = "/test/bin/codex"; break;
    case "auth_route": current.auth_route = "api_key"; break;
    case "credential_ref": current.credential_ref = "keyring:fixture"; break;
    case "endpoint_ref": current.endpoint_ref = "endpoint-fixture"; break;
  }
  const alternative = { ...compatibleBinding(), label: "Alternative", model_id: "other-model" };
  mission.policy.allowed_binding_ids = [current.id, alternative.id];
  const task = fakeTask(mission.id, "failed", { binding_id: previous.id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: previous, requested_model: previous.model_id });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  client.bindingList = vi.fn(async () => ({ bindings: [current, alternative] }));
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    const [first, second] = ui.container.querySelectorAll("button[aria-pressed]");
    const marker = t("missions.detail.lastFailedBinding");
    expect(first.textContent).toContain(changed ? current.model_id : "other-model");
    if (edit === "effort") expect(first.textContent).toContain("Effort high");
    if (current.credential_ref) expect(ui.container.textContent).not.toContain(current.credential_ref);
    if (current.endpoint_ref) expect(ui.container.textContent).not.toContain(current.endpoint_ref);
    expect(first.textContent).not.toContain(marker);
    if (changed) {
      expect(ui.container.textContent).not.toContain(marker);
    } else {
      expect(second.textContent).toContain(marker);
      click(second);
      expect(ui.container.querySelector("button.primary")?.textContent).toContain(marker);
    }
    click(first);
    const comparison = ui.container.querySelector("[data-testid=retry-comparison]")!;
    if (edit === "program") {
      expect(comparison.textContent).toContain(t("missions.detail.programChanged"));
      expect(comparison.innerHTML).not.toContain(current.program);
    }
    if (edit === "auth_route") {
      expect(comparison.textContent).toContain(t("missions.settings.auth.subscription"));
      expect(comparison.textContent).toContain(t("missions.settings.auth.api_key"));
    }
    if (edit === "credential_ref") {
      expect(comparison.textContent).toContain(t("missions.detail.credentialChanged"));
      expect(comparison.innerHTML).not.toContain(current.credential_ref);
    }
    if (edit === "endpoint_ref") {
      expect(comparison.textContent).toContain(t("missions.detail.endpointChanged"));
      expect(comparison.innerHTML).not.toContain(current.endpoint_ref);
    }
    expect(control).not.toHaveBeenCalled();
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: "retry", binding_id: changed ? current.id : alternative.id,
    }));
  } finally {
    ui.unmount();
  }
});

it.each([false, true])("긴 모델 목록에서 허용 전 연결도 검색하되 검색과 초점 이동은 배정을 바꾸지 않는다 (오피스 %s)", async office => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const allowed = ["one", "two", "three", "four"].map((label, index) => ({
    ...compatibleBinding(), label, model_id: "alpha", effort: index ? "low" : null,
  }));
  const extra = { ...compatibleBinding(), label: "팀 연결", model_id: "beta", effort: "high",
    credential_ref: "keyring:" + crypto.randomUUID(), endpoint_ref: crypto.randomUUID() };
  mission.policy.allowed_binding_ids = allowed.map(binding => binding.id);
  const task = fakeTask(mission.id, "ready", { binding_id: allowed[0].id });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [...allowed, extra] });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const control = vi.spyOn(client, "missionTaskControl");
  const close = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="reassign" office={office} onClose={close} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const choices = () => ui.container.querySelectorAll("[data-model-option]");
    expect(choices()).toHaveLength(4);
    if (office) {
      click(choices()[0]);
      expect(ui.container.querySelector("button.primary")).not.toBeNull();
    }
    input.focus();
    setValue(input, "HIGH   codex 팀");
    expect(choices()).toHaveLength(1);
    expect(choices()[0].textContent).toContain(t("missions.detail.allowBinding"));
    expect(choices()[0].textContent).toContain("beta");
    expect(ui.container.querySelector("button.primary")).toBeNull();
    expect(ui.container.textContent).not.toContain(t("missions.detail.assignOnPick"));
    pressKey(input, "Enter", { isComposing: true });
    expect(document.activeElement).toBe(input);
    pressKey(input, "Enter");
    expect(document.activeElement).toBe(choices()[0]);
    input.focus();
    setValue(input, "alpha " + t("missions.settings.effortDefault"));
    expect(choices()).toHaveLength(1);
    expect(choices()[0].textContent).toContain("one");
    setValue(input, extra.endpoint_ref);
    expect(choices()).toHaveLength(0);
    expect(ui.container.textContent).toContain(t("missions.detail.noModelMatches"));
    pressKey(input, "Escape");
    expect(input.value).toBe("");
    expect(choices()).toHaveLength(4);
    expect(close).not.toHaveBeenCalled();
    pressKey(input, "Escape");
    expect(close).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["", "alpha"])("연결 변경 알림으로 목록을 읽는 동안에도 검색 입력과 초점을 유지한다 (%s)", async initial => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const bindings = ["alpha", "beta", "gamma", "delta", "epsilon"].map(model_id => ({ ...compatibleBinding(), model_id }));
  mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
  seedStore({ missions: [mission], tasks: [task] });
  const updated = { ...bindings[0], model_id: "new-model", revision: "2" };
  let finish!: () => void;
  vi.spyOn(client, "bindingList").mockResolvedValueOnce({ bindings }).mockImplementationOnce(() =>
    new Promise(resolve => { finish = () => resolve({ bindings: [updated, bindings[1]] }); }));
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => input.focus());
    if (initial) setValue(input, initial);
    act(() => notifyBindingEdited(client, updated.id));
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(initial);
    expect(ui.container.textContent).toContain(t("missions.detail.reassignLoading"));
    expect(ui.container.querySelector("[data-model-option]")).toBeNull();
    setValue(input, "new-model");
    pressKey(input, "Enter");
    expect(ui.container.textContent).not.toContain(t("missions.detail.noModelMatches"));
    await act(async () => finish());
    await flushAsync();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("new-model");
    expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(1);
    pressKey(input, "ArrowDown");
    expect(document.activeElement?.getAttribute("data-model-option")).toBe(updated.id);
    expect(document.activeElement?.textContent).toContain(updated.model_id);
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["Escape", "삭제", "빈 목록"])("새로고침으로 목록이 짧아져도 검색어를 지운 뒤 키보드 탐색을 이어간다 · %s", async mode => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  const bindings = ["alpha", "beta", "gamma", "delta", "epsilon"].map(model_id => ({ ...compatibleBinding(), model_id }));
  mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
  seedStore({ missions: [mission], tasks: [task] });
  const remaining = mode === "빈 목록" ? [] : bindings.slice(0, 2);
  vi.spyOn(client, "bindingList").mockResolvedValueOnce({ bindings }).mockResolvedValue({ bindings: remaining });
  const control = vi.spyOn(client, "missionTaskControl");
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const close = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={close} />);
  try {
    await flushAsync();
    const input = () => ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(input(), "epsilon");
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!);
    await flushAsync();
    expect(ui.container.textContent).toContain(t(remaining.length ? "missions.detail.noModelMatches" : "missions.detail.reassignEmpty"));
    const search = input();
    search.focus();
    if (mode === "Escape") pressKey(search, "Escape");
    else setValue(search, "");
    expect(input()).toBe(search);
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("");
    expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(remaining.length);
    if (remaining.length) {
      setValue(search, "beta");
      pressKey(search, "ArrowDown");
      expect(document.activeElement?.getAttribute("data-model-option")).toBe(bindings[1].id);
    } else {
      expect(ui.container.textContent).toContain(t("missions.detail.reassignEmpty"));
      expect(ui.container.textContent).not.toContain(t("missions.detail.noModelMatches"));
    }
    expect(close).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["ko", "en"] as const)("%s 모델 검색에서 선택 가능·추가 허용·사용 불가 수를 구분하고 검색어에 따라 갱신한다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const ready = { ...compatibleBinding(), model_id: "docs-ready" };
  const extra = { ...compatibleBinding(), model_id: "docs-extra" };
  const broken = { ...compatibleBinding(), model_id: "docs-broken", runtime_version: null };
  const offline = { ...compatibleBinding(), model_id: "docs-offline", runtime_version: null };
  mission.policy.allowed_binding_ids = [ready.id, broken.id];
  const task = fakeTask(mission.id, "failed");
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [ready, extra, broken, offline, compatibleBinding()] });
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const status = () => document.getElementById(input.getAttribute("aria-describedby")!)?.textContent;
    setValue(input, "docs");
    expect(status()).toBe(t("missions.detail.modelMatchesByStatus", {
      count: 4, selectable: 1, additional: 1, unavailable: 2,
    }));
    setValue(input, "docs-extra");
    expect(status()).toBe(t("missions.detail.modelMatchesByStatus", {
      count: 1, selectable: 0, additional: 1, unavailable: 0,
    }));
    setValue(input, "docs-broken");
    // 상태 문구 뒤에 검색어로 가려진 대안의 이름이 붙는다.
    expect(status()).toContain(t("missions.detail.modelMatchesUnavailable", { count: 1 }));
    expect(status()).toContain(ready.model_id);
    setValue(input, "docs-ready");
    expect(status()).toBe(t("missions.detail.modelMatches", { count: 1 }));
    setValue(input, "");
    expect(input.hasAttribute("aria-describedby")).toBe(false);
  } finally { ui.unmount(); client.dispose(); }
});

it.each([true, false])("검색 결과가 모두 사용 불가이면 설정 또는 사유로 이동한다 (설정 연결 %s)", async settings => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const allowed = ["one", "two", "three", "four"].map(model_id => ({ ...compatibleBinding(), model_id }));
  const broken = { ...compatibleBinding(), model_id: "missing-cli", runtime_version: null };
  const other = { ...compatibleBinding(), model_id: "offline-cli", runtime_version: null };
  mission.policy.allowed_binding_ids = allowed.map(binding => binding.id);
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [...allowed, broken, other] });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const close = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry"
    onOpenSettings={settings ? vi.fn() : undefined} onClose={close} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.focus();
    setValue(input, broken.model_id);
    expect(ui.container.textContent).toContain(t("missions.detail.modelMatchesUnavailable", { count: 1 }));
    const reveal = ui.container.querySelector(".mission-model-search button")!;
    expect(reveal.textContent).toBe(t("missions.detail.revealAlternative"));
    const details = ui.container.querySelector<HTMLDetailsElement>("[data-testid=unavailable-bindings]")!;
    expect(details.textContent).toContain(t("missions.compatibility.installationFailed"));
    details.open = false;
    setValue(input, other.model_id);
    expect(details.open).toBe(true);
    expect(details.textContent).toContain(other.model_id);
    expect(details.textContent).not.toContain(broken.model_id);
    expect(document.activeElement).toBe(input);
    const target = details.querySelector(settings ? "button" : "summary")!;
    for (const key of ["ArrowDown", "Enter"]) {
      input.focus();
      details.open = false;
      pressKey(input, key);
      expect(details.open).toBe(true);
      expect(document.activeElement).toBe(target);
    }
    // DOM 테스트에서는 브라우저의 기본 동작 대신 키 이벤트 취소 여부를 확인한다.
    for (const repeat of [true, false]) {
      const enter = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
      act(() => { target.dispatchEvent(enter); });
      expect(enter.defaultPrevented).toBe(repeat);
    }
    click(reveal);
    expect(input.value).toBe("");
    expect(document.activeElement?.getAttribute("data-model-option")).toBe(allowed[0].id);
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    input.focus();
    setValue(input, "no-such-model");
    pressKey(input, "Enter");
    expect(document.activeElement).toBe(input);
    const status = document.getElementById(input.getAttribute("aria-describedby")!);
    expect(status?.textContent).toContain(t("missions.groups.clearSearchHint"));
    const clear = ui.container.querySelector(".mission-model-search button")!;
    expect(clear.textContent).toBe(t("missions.groups.clearSearch"));
    pressKey(input, "ArrowDown", { isComposing: true });
    expect(document.activeElement).toBe(input);
    pressKey(input, "ArrowDown");
    expect(document.activeElement).toBe(clear);
    if (settings) click(clear);
    else pressKey(clear, "Escape");
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(4);
    expect(close).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["ko", "en"] as const)("%s 다른 Effort가 없는 모델도 기본값으로 검색하고 추가 허용 대상을 구분한다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const defaultLabel = "Effort " + t("missions.settings.effortDefault");
  const allowed = { ...compatibleBinding(), model_id: "alpha", effort: null };
  const extra = { ...compatibleBinding(), model_id: "beta", effort: null };
  const explicit = ["one", "two", "three"].map(model_id => ({
    ...compatibleBinding(), label: defaultLabel, model_id, effort: "high",
  }));
  mission.policy.allowed_binding_ids = [allowed.id, ...explicit.map(binding => binding.id)];
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [allowed, ...explicit, extra] });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const current = () => ui.container.querySelector(`[data-model-option="${allowed.id}"]`)!;
    expect(current().textContent).toContain(defaultLabel);
    for (const term of ["alpha Effort", language === "ko" ? "alpha Effort 기본" : "alpha Effort def"]) {
      setValue(input, term);
      expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(1);
      expect(current().textContent).toContain(defaultLabel);
    }
    setValue(input, defaultLabel.toUpperCase().normalize("NFD"));
    const options = ui.container.querySelectorAll("[data-model-option]");
    expect(options).toHaveLength(2);
    expect(current().textContent).toContain(defaultLabel);
    expect(options[1].getAttribute("data-model-option")).toBe(extra.id);
    expect(options[1].textContent).toContain(t("missions.detail.allowBinding"));
    setValue(input, "beta " + defaultLabel);
    pressKey(input, "ArrowDown");
    expect(document.activeElement?.getAttribute("data-model-option")).toBe(extra.id);
    input.focus();
    pressKey(input, "Escape");
    expect(current().textContent).toContain(defaultLabel);
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("모델 검색에서 이름과 Effort를 구분하고 일치한 연결에만 초점을 옮긴다 (오피스 %s)", async office => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const bindings = ["xhigh", "high", "medium", "low", null].map(effort => ({
    ...compatibleBinding(), label: "팀 연결 Workflow", model_id: "shared-model-max", effort,
  }));
  mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office={office} onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(input, "flow");
    expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(bindings.length);
    setValue(input, "Effort max");
    expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(0);
    for (const [term, key, target] of [
      ["HIGH", "Enter", bindings[1]], ["xhigh", "ArrowDown", bindings[0]],
      ["EFFORT   low", "Enter", bindings[3]],
      ["Effort " + t("missions.settings.effortDefault"), "ArrowDown", bindings[4]],
    ] as const) {
      input.focus();
      setValue(input, "팀".normalize("NFD") + " " + term);
      const choices = ui.container.querySelectorAll("[data-model-option]");
      expect(choices).toHaveLength(1);
      expect(choices[0].getAttribute("data-model-option")).toBe(target.id);
      pressKey(input, key);
      expect(document.activeElement).toBe(choices[0]);
      expect(ui.container.querySelector("button.primary")).toBeNull();
    }
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("오피스에서 후보가 두 개여도 CLI를 선택할 수 있고 필터 변경만으로는 재실행하지 않는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const codex = { ...compatibleBinding(), runtime: "codex" as const };
  const claude = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic" };
  mission.policy.allowed_binding_ids = [codex.id, claude.id];
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [codex, claude] });
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    const cli = ui.container.querySelector<HTMLSelectElement>(".mission-model-cli select")!;
    expect(ui.container.querySelector('input[type="search"]')).toBeNull();
    setValue(cli, "claude");
    expect(ui.container.querySelector('input[type="search"]')).toBeNull();
    const choices = [...ui.container.querySelectorAll<HTMLElement>("[data-model-option]")];
    expect(choices.map(item => item.dataset.modelOption)).toEqual([claude.id]);
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("연결 이름과 관계없이 실제 CLI와 Effort를 골라 검색하며 조건 변경은 배정하지 않는다 (오피스 %s)", async office => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const codex = ["high", "xhigh", null].map(effort => ({
    ...compatibleBinding(), label: "Codex 작업", model_id: "app", effort,
  }));
  const claude = { ...compatibleBinding(), label: "Codex 작업", runtime: "claude" as const,
    provider_id: "anthropic", model_id: "app", effort: "high" };
  const extra = { ...compatibleBinding(), model_id: "docs", effort: "high" };
  const allowed = [...codex, claude];
  mission.policy.allowed_binding_ids = allowed.map(binding => binding.id);
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [...allowed, extra] });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const close = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office={office} onClose={close} />);
  const choices = () => [...ui.container.querySelectorAll<HTMLElement>("[data-model-option]")].map(node => node.dataset.modelOption);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const [cli, effort] = ui.container.querySelectorAll<HTMLSelectElement>(".mission-model-search select");
    expect(cli.getAttribute("aria-label")).toBe(t("missions.detail.filterCli"));
    expect(effort.getAttribute("aria-label")).toBe(t("missions.detail.filterEffort"));
    setValue(input, "docs");
    setValue(effort, "xhigh");
    expect(choices()).toHaveLength(0);
    expect(ui.container.textContent).toContain(t("missions.detail.noMatchingEffort"));
    const clearEffort = ui.container.querySelector(".mission-model-search button")!;
    expect(clearEffort.textContent).toBe(t("missions.detail.clearEffortFilter", { count: 1 }));
    input.focus();
    pressKey(input, "ArrowDown");
    expect(document.activeElement).toBe(clearEffort);
    if (office) pressKey(clearEffort, "Escape");
    else click(clearEffort);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("docs");
    expect(cli.value).toBe("");
    expect(effort.value).toBe("*");
    expect(choices()).toEqual([extra.id]);
    expect(ui.container.textContent).not.toContain(t("missions.detail.noMatchingEffort"));
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    // docs는 Codex high에만 있다. 한 조건만 해제해도 결과가 없으면 검색어는 남긴다.
    setValue(cli, "claude");
    setValue(effort, "xhigh");
    expect(choices()).toHaveLength(0);
    const clearBoth = ui.container.querySelector(".mission-model-search button")!;
    expect(clearBoth.textContent).toBe(t("missions.detail.clearModelFilters", { count: 1 }));
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent)
      .toContain(t("missions.detail.modelFiltersHideMatches"));
    pressKey(input, "ArrowDown");
    expect(document.activeElement).toBe(clearBoth);
    if (office) click(clearBoth);
    else pressKey(clearBoth, "Escape");
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("docs");
    expect(cli.value).toBe("");
    expect(effort.value).toBe("*");
    expect(choices()).toEqual([extra.id]);
    expect(ui.container.textContent).not.toContain(t("missions.detail.modelFiltersHideMatches"));
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    setValue(input, "Codex");
    expect(choices()).toContain(claude.id);
    setValue(cli, "codex");
    setValue(effort, "high");
    expect(choices()).toEqual([codex[0].id, extra.id]);
    setValue(input, "no-such-model");
    expect(choices()).toHaveLength(0);
    const clearQuery = ui.container.querySelector(".mission-model-search button")!;
    expect(clearQuery.textContent).toBe(t("missions.groups.clearSearch"));
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent)
      .toContain(t("missions.groups.clearSearchHint"));
    input.focus();
    pressKey(input, "ArrowDown");
    expect(document.activeElement).toBe(clearQuery);
    if (office) pressKey(clearQuery, "Escape");
    else click(clearQuery);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("");
    expect(cli.value).toBe("codex");
    expect(effort.value).toBe("high");
    expect(choices()).toEqual([codex[0].id, extra.id]);
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    setValue(input, "app");
    expect(choices()).toEqual([codex[0].id]);
    click(ui.container.querySelector("[data-model-option]"));
    expect(ui.container.querySelector("[data-model-option]")?.getAttribute("aria-pressed")).toBe("true");
    setValue(effort, "");
    expect(choices()).toEqual([codex[2].id]);
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    expect(ui.container.querySelector("[data-model-option]")?.textContent).toContain("Effort " + t("missions.settings.effortDefault"));
    setValue(cli, "claude");
    expect(choices()).toHaveLength(0);
    expect(ui.container.textContent).toContain(t("missions.detail.noCliEffort", { cli: "Claude Code" }));
    const reset = ui.container.querySelector(".mission-model-search button")!;
    expect(reset.textContent).toBe(t("missions.detail.clearEffortFilter", { count: 1 }));
    click(reset);
    expect(cli.value).toBe("claude");
    expect(input.value).toBe("app");
    expect(choices()).toEqual([claude.id]);
    expect(document.activeElement).toBe(input);
    setValue(input, "docs");
    setValue(effort, "high");
    expect(choices()).toHaveLength(0);
    const clearCli = ui.container.querySelector(".mission-model-search button")!;
    expect(clearCli.textContent).toBe(t("missions.detail.clearCliFilter", { count: 1 }));
    const cliHint = t("missions.detail.noMatchingCli", { cli: "Claude Code" });
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toContain(cliHint);
    pressKey(input, "ArrowDown");
    expect(document.activeElement).toBe(clearCli);
    if (office) click(clearCli);
    else pressKey(clearCli, "Escape");
    expect(document.activeElement).toBe(input);
    expect(cli.value).toBe("");
    expect(input.value).toBe("docs");
    expect(effort.value).toBe("high");
    expect(choices()).toEqual([extra.id]);
    expect(ui.container.textContent).not.toContain(cliHint);
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    setValue(input, "app");
    setValue(cli, "claude");
    setValue(effort, "");
    input.focus();
    pressKey(input, "Escape", { isComposing: true });
    expect(input.value).toBe("app");
    pressKey(input, "Escape");
    expect(input.value).toBe("");
    expect(cli.value).toBe("claude");
    expect(choices()).toHaveLength(0);
    pressKey(input, "Escape");
    expect(choices()).toHaveLength(allowed.length);
    expect(ui.container.querySelector("[data-model-option][aria-pressed=true]")).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(close).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([
  ["설치 실패", true, "high"], ["설치 실패", false, "high"],
  ["인증 설정 공유", true, "high"], ["인증 설정 공유", false, "high"],
  ["설치 실패", true, "medium"], ["인증 설정 공유", false, "medium"],
] as const)("강도 해제 시 %s 후보만 남으면 다른 CLI의 대안을 안내한다 (이미 허용 %s, 대안 강도 %s)", async (reason, allowed, alternativeEffort) => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const candidate = { ...compatibleBinding(), model_id: "docs", effort: alternativeEffort === "medium" ? "medium" : "low" };
  if (reason === "설치 실패") candidate.runtime_version = null;
  const alternative = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic",
    model_id: "docs", effort: alternativeEffort };
  const others = ["one", "two", "three"].map(model_id => ({ ...compatibleBinding(), model_id, effort: "high" }));
  mission.policy.allowed_binding_ids = [...others.map(item => item.id), ...(allowed ? [alternative.id] : [])];
  const task = fakeTask(mission.id, "failed");
  const runs = reason === "인증 설정 공유"
    ? [fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: others[0] })]
    : [];
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [...others, candidate, alternative] });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const [cli, effort] = ui.container.querySelectorAll<HTMLSelectElement>(".mission-model-search select");
    setValue(input, "docs");
    setValue(cli, "codex");
    setValue(effort, "high");
    const reset = ui.container.querySelector(".mission-model-search button")!;
    const clearBoth = alternativeEffort !== "high";
    expect(reset.textContent).toBe(clearBoth
      ? t("missions.detail.clearModelFilters", { count: 2 })
      : t("missions.detail.clearCliFilter", { count: 1 }));
    click(reset);
    expect(input.value).toBe("docs");
    expect(effort.value).toBe(clearBoth ? "*" : "high");
    expect(cli.value).toBe("");
    expect(document.activeElement).toBe(input);
    pressKey(input, "Enter");
    expect(document.activeElement?.getAttribute("data-model-option")).toBe(alternative.id);
    // 검색 결과가 0개가 아니라 실패 후보 하나일 때도 무관한 허용 모델로 이동하지 않는다.
    setValue(cli, "codex");
    setValue(effort, candidate.effort);
    const reveal = ui.container.querySelector(".mission-model-search button")!;
    expect(reveal.textContent).toBe(t("missions.detail.revealAlternative"));
    click(reveal);
    expect(input.value).toBe("docs");
    expect(cli.value).toBe("");
    expect(effort.value).toBe(candidate.effort === alternativeEffort ? alternativeEffort : "*");
    expect(document.activeElement?.getAttribute("data-model-option")).toBe(alternative.id);
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).toBeNull();
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each([
  ["docs", true], ["docs", false], ["", true], ["", false],
] as const)("실패 후보만 보이면 다른 연결에서 CLI 또는 강도를 유지한다 (검색어 %s, 같은 CLI %s)", async (query, sameCli) => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  const base = { ...compatibleBinding(), model_id: "docs", effort: "high" };
  const broken = { ...base, runtime_version: null };
  const claude = { ...base, runtime: "claude" as const, provider_id: "anthropic" };
  const first = { ...claude, id: crypto.randomUUID(), effort: "low" };
  const sameEffort = { ...claude, id: crypto.randomUUID() };
  const extra = { ...(sameCli ? base : claude), id: crypto.randomUUID(), effort: "medium" };
  const other = { ...claude, id: crypto.randomUUID(), model_id: "other" };
  const bindings = [first, sameEffort, broken, other, extra];
  mission.policy.allowed_binding_ids = [first.id, sameEffort.id, broken.id];
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const control = vi.spyOn(client, "missionTaskControl");
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const [cli, effort] = ui.container.querySelectorAll<HTMLSelectElement>(".mission-model-search select");
    setValue(input, query);
    setValue(cli, "codex");
    setValue(effort, "high");
    const reveal = ui.container.querySelector(".mission-model-search button")!;
    expect(reveal.textContent).toBe(t("missions.detail.revealAlternative"));
    click(reveal);
    expect(input.value).toBe(query);
    expect(cli.value).toBe(sameCli ? "codex" : "");
    expect(effort.value).toBe(sameCli ? "*" : "high");
    expect(document.activeElement?.getAttribute("data-model-option")).toBe(sameCli ? extra.id : sameEffort.id);
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["수동", "CLI", "강도", "초기화"] as const)("갱신으로 선택한 CLI와 강도가 사라져도 검색 조건과 키보드 탐색을 유지한다 · %s", async mode => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const remaining = ["one", "two", "three", "four"].map(model_id => ({ ...compatibleBinding(), model_id }));
  const removed = { ...compatibleBinding(), model_id: "five", runtime: "claude" as const, effort: "high" };
  const bindings = [...remaining, removed];
  mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={vi.fn()} />);
  try {
    await flushAsync();
    const selects = () => ui.container.querySelectorAll<HTMLSelectElement>(".mission-model-search select");
    setValue(selects()[0], "claude");
    setValue(selects()[1], "high");
    expect(ui.container.querySelector("[data-model-option]")?.getAttribute("data-model-option")).toBe(removed.id);
    list.mockResolvedValue({ bindings: remaining });
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const reset = () => ui.container.querySelector<HTMLButtonElement>(".mission-model-search button")!;
    if (mode === "수동") {
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.refreshBindings"))!);
    } else {
      const focused = mode === "초기화" ? reset() : selects()[mode === "CLI" ? 0 : 1];
      focused.focus();
      expect(document.activeElement).toBe(focused);
      act(() => notifyBindingEdited(client, removed.id));
    }
    await flushAsync();
    expect(document.activeElement).toBe(input);
    expect([...selects()].map(select => select.value)).toEqual(["claude", "high"]);
    expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(0);
    expect(ui.container.textContent).toContain(t("missions.detail.noFilteredModels"));
    pressKey(input, "ArrowDown");
    expect(document.activeElement).toBe(reset());
    click(reset());
    expect(selects()).toHaveLength(0);
    expect(ui.container.querySelectorAll("[data-model-option]")).toHaveLength(remaining.length);
    expect(document.activeElement).toBe(ui.container.querySelector('input[type="search"]'));
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("같은 모델을 제공자로 검색하고 선택한 제공자의 연결만 확정한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const bindings = ["provider-a", "provider-b", "provider-c", "provider-d", "provider-e"].map(provider_id => ({
    ...compatibleBinding(), runtime: "opencode" as const, label: "Team", model_id: "shared-model", provider_id,
  }));
  mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    const input = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(input, "PROVIDER-B shared-model");
    const matches = ui.container.querySelectorAll("[data-model-option]");
    expect(matches).toHaveLength(1);
    expect(matches[0].textContent).toContain("provider-b");
    click(matches[0]);
    const confirm = ui.container.querySelector("button.primary")!;
    expect(confirm.textContent).toContain("provider-b");
    expect(control).not.toHaveBeenCalled();
    click(confirm);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "retry", binding_id: bindings[1].id }));
  } finally { ui.unmount(); client.dispose(); }
});

it("이름과 모델이 같은 OpenCode 연결을 구분하고 확정한 연결로만 재시도한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const bindings = ["111111", "222222"].map(suffix => ({
    ...compatibleBinding(), runtime: "opencode" as const, label: "Team", model_id: "glm-5-turbo",
    provider_id: "provider-" + suffix, id: "11111111-1111-4111-8111-111111" + suffix,
    credential_ref: "keyring:" + crypto.randomUUID(), endpoint_ref: crypto.randomUUID(),
    // 예상 비용이 없으면 확정 단추 앞에 비용 안내가 끼므로 이 확정 순서 검사에서는 비용을 채운다.
    estimated_run_cost_usd_micros: "1000",
  }));
  mission.policy.allowed_binding_ids = bindings.map(binding => binding.id);
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings }));
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    const buttons = ui.container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]");
    expect(buttons).toHaveLength(2);
    bindings.forEach((binding, index) => {
      expect(buttons[index].textContent).toContain("OpenCode · Team · glm-5-turbo · " + binding.id.slice(-6));
      expect(buttons[index].textContent).toContain(binding.provider_id);
      expect(ui.container.innerHTML).not.toContain(binding.credential_ref);
      expect(ui.container.innerHTML).not.toContain(binding.endpoint_ref);
    });
    const [first, second] = buttons;
    first.focus();
    click(first);
    expect(document.activeElement).toBe(first);
    const previous = ui.container.querySelector("button.primary")!;
    expect(first.nextElementSibling).toBe(previous);
    expect(previous.textContent).toContain("glm-5-turbo · 111111");
    expect(previous.nextElementSibling).toBe(second);
    second.focus();
    click(second);
    expect(document.activeElement).toBe(second);
    expect(previous.isConnected).toBe(false);
    expect(ui.container.querySelectorAll("button.primary")).toHaveLength(1);
    const confirm = ui.container.querySelector("button.primary");
    expect(second.nextElementSibling).toBe(confirm);
    expect(confirm?.textContent).toContain("glm-5-turbo · 222222");
    expect(control).not.toHaveBeenCalled();
    click(confirm);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "retry", binding_id: bindings[1].id }));
  } finally {
    ui.unmount();
  }
});

it("모델을 고른 뒤 상세 조회가 실패하면 다시 동기화하고 새로 선택해야 재시도할 수 있다", async () => {
  const { ui, client, mission, first } = openPicker("retry", true);
  const originalSync = useMissionStore.getState().syncMission;
  const snapshot = { atSeq: "5", revision: mission.revision, hasSnapshot: true, loading: false, dirty: false, hintSeq: null };
  const sync = vi.fn(async () => {
    useMissionStore.setState({ sync: { [mission.id]: { ...snapshot, error: null } } });
  });
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
  });
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  try {
    await flushAsync();
    click(ui.container.querySelector("button[aria-pressed]"));
    const confirm = ui.container.querySelector<HTMLButtonElement>("button.primary")!;
    act(() => useMissionStore.setState({ sync: { [mission.id]: { ...snapshot, loading: true, error: null } } }));
    expect(confirm.disabled).toBe(true);
    expect(control).not.toHaveBeenCalled();
    act(() => useMissionStore.setState({ sync: { [mission.id]: { ...snapshot, error: null } } }));
    expect(ui.container.querySelector("button.primary")).toBe(confirm);
    expect(confirm.disabled).toBe(false);
    act(() => useMissionStore.setState({
      syncMission: sync, sync: { [mission.id]: { ...snapshot, error: "offline" } },
    }));
    expect(ui.container.textContent).toContain(t("missions.detail.reassignSyncRequired"));
    expect(ui.container.querySelector("button.primary, button[aria-pressed], button[aria-expanded]")).toBeNull();
    click(ui.container.querySelector("[data-testid=reassign-sync]"));
    await flushAsync();
    expect(sync).toHaveBeenCalledWith(mission.id);
    expect(control).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    expect(ui.container.querySelector("button.primary")).toBeNull();
    click(ui.container.querySelector("button[aria-pressed=false]"));
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ binding_id: first.id, action: "retry" }));
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: originalSync });
  }
});

it("같은 할 일과 모델에서도 한도 해제 시각이 바뀌면 이전 선택을 제출할 수 없다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const current = compatibleBinding();
  const next = { ...compatibleBinding(), label: "Other" };
  mission.policy.allowed_binding_ids = [current.id, next.id];
  const task = fakeTask(mission.id, "blocked", {
    binding_id: current.id, blocked_code: "provider_rate_limited", dispatch_after_unix_ms: null,
  });
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [current, next] });
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="reassign" office onClose={vi.fn()} />);
  try {
    await flushAsync();
    click([...ui.container.querySelectorAll("button[aria-pressed]")].find(el => el.textContent?.includes("Other"))!);
    expect(ui.container.querySelector("button.primary")).not.toBeNull();
    act(() => seedStore({ tasks: [{ ...task, dispatch_after_unix_ms: String(Date.now() + 60000) }] }));
    expect(ui.container.querySelector("button.primary, button[aria-pressed]")).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.error.stale"));
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("오피스에서 새 시도가 시작되면 이전 모델 선택과 인증 오류 대신 동기화를 안내한다", async () => {
  const { ui, task, client, onClose } = openPicker("retry", true);
  const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
  const policy = vi.spyOn(client, "missionPolicyUpdate");
  try {
    await flushAsync();
    click(ui.container.querySelector("button[aria-pressed=false]"));
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    act(() => seedStore({ tasks: [{ ...task, title: "Updated" }] }));
    expect(ui.container.querySelector("button[aria-pressed=true]")).not.toBeNull();
    expect(ui.container.querySelector("[data-action=login]")).not.toBeNull();

    act(() => seedStore({ tasks: [{ ...task, attempt_count: task.attempt_count + 1 }] }));
    expect(ui.container.querySelector("button.primary, button[aria-pressed], [data-action=login], [draggable=true]")).toBeNull();
    expect(ui.container.querySelector("[data-action=resync]")).not.toBeNull();
    expect(ui.container.textContent).toContain(t("missions.error.stale"));
    click(ui.container.querySelector('button[aria-keyshortcuts="Escape"]'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(control).toHaveBeenCalledTimes(1);
    expect(policy).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("모델 변경 요청 충돌 후 시도 번호가 같아도 실패 실행이 다르면 재전송하지 않는다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const binding = { ...compatibleBinding(), label: "Replacement" };
  mission.policy.allowed_binding_ids = [binding.id];
  const task = fakeTask(mission.id, "failed");
  const run = fakeRun(mission.id, task, "failed");
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  const control = vi.spyOn(client, "missionTaskControl").mockRejectedValue(new RpcClientError("REVISION_CONFLICT", "changed"));
  const originalSync = useMissionStore.getState().syncMission;
  const sync = vi.fn(async () => {
    seedStore({ missions: [{ ...mission, revision: "6" }] });
    useMissionStore.setState({ runs: { replacement: { ...run, id: "replacement" } } });
  });
  useMissionStore.setState({ syncMission: sync });
  const onClose = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={onClose} />);
  try {
    await flushAsync();
    click(ui.container.querySelector("button"));
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledTimes(1);
    expect(ui.container.textContent).toContain(t("missions.error.stale"));
    click(ui.container.querySelector("[data-action=resync]"));
    await flushAsync();
    expect(onClose).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(control).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: originalSync });
  }
});

it("미션 충돌을 동기화하는 동안 연결 설정이 바뀌면 자동 재전송을 막는다", async () => {
  const { client, first, mission, ui, onClose } = openPicker("retry");
  const previousSync = useMissionStore.getState().syncMission;
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "changed"));
  useMissionStore.setState({ syncMission: async () => {
    seedStore({ missions: [{ ...mission, revision: "6" }] });
    vi.mocked(client.bindingList).mockResolvedValue({ bindings: [{ ...first, revision: "99" }] });
  } });
  try {
    await flushAsync();
    click(ui.container.querySelector("button"));
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.detail.bindingChanged"));
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: previousSync });
  }
});

it("충돌 후 허용 목록에서 빠진 모델로 재시도하지 않고 새 모델을 고를 수 있다", async () => {
  const { client, first, second, mission, ui, onClose, updatePolicy } = openPicker("retry");
  const previousSync = useMissionStore.getState().syncMission;
  useMissionStore.setState({ syncMission: async () => updatePolicy() });
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "policy changed"))
    .mockResolvedValue({ mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [] });
  try {
    await flushAsync();
    const original = ui.container.querySelector("button")!;
    original.focus();
    click(original);
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control.mock.calls.map(([params]) => params.binding_id)).toEqual([first.id]);
    expect(original.isConnected).toBe(false);
    // 확정 요청이 새로 실패하면 초점은 선택기가 아니라 오류 메시지로 옮겨 보조기기가 바로 읽게 한다.
    const message = ui.container.querySelector("[data-testid=mission-error-message]");
    expect(document.activeElement).toBe(message);
    expect(message?.textContent).toBe(t("missions.error.stale"));
    expect(onClose).not.toHaveBeenCalled();
    const pick = ui.container.querySelector("button")!;
    expect(pick.textContent).toContain("Second");
    click(pick);
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "retry", binding_id: second.id, expected_revision: "6",
    }));
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: previousSync });
  }
});
