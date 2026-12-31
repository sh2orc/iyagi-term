/**
 * RunDetail(05 §6) 사용성 계약: 사람 문구 라벨, 실행 탭 노출 조건, 전체 결과
 * 변경/검증 탭, 활동 로딩/빈 상태/따라가기, 비활성 사유, 대기 이유·보고,
 * mutateWithResync + MissionErrorNotice.
 */

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { MissionActivityResult } from "../../generated/MissionActivityResult";
import type { Mission } from "../../generated/Mission";
import type { MissionRunAttestExitedParams } from "../../generated/MissionRunAttestExitedParams";
import type { MutationResult } from "../../generated/MutationResult";
import type { Run } from "../../generated/Run";
import { RpcClientError } from "../daemon/client";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { newBinding } from "./configuration";
import * as manifestModule from "./manifest";
import * as viewUtils from "./viewUtils";
import { HOST_WAIT_POLL_MS } from "./hostWait";
import { setMissionClient } from "./clientAccess";
import { applyConnection, useMissionConnectionStore } from "./missionConnection";
import { BoardTaskActions, RunDetail } from "./RunDetail";
import { startMissionSync, useMissionStore, type MissionSyncStatus } from "./store";
import {
  click,
  compatibleBinding,
  dispatch,
  fakeCandidate,
  fakeDecision,
  fakeMission,
  fakeRun,
  fakeTask,
  fakeVerification,
  flushAsync,
  installMockClient,
  pressKey,
  renderUi,
  resetAllMissionState,
  seedStore,
  setValue,
  uploadMockText,
} from "./testSupport";

beforeEach(resetAllMissionState);

const result = (mission: Mission) => ({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
const noop = () => undefined;

function recordTaskSnapshot(mission: Mission, patch: Partial<MissionSyncStatus> = {}) {
  useMissionStore.setState(state => ({ sync: { ...state.sync, [mission.id]: {
    atSeq: "5", revision: mission.revision, hasSnapshot: true,
    loading: false, dirty: false, error: null, hintSeq: null, ...patch,
  } } }));
}

it.each(["same", "catalog", "changed-account", "changed-version", "legacy", "verified"] as const)(
  "저장된 강도 오류는 동일한 실행 설정에만 표시하고 새 확인 결과를 우선한다 (%s)", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const current = { ...compatibleBinding(), model_id: "alpha", effort: "high" };
    const fallback = { ...current, id: crypto.randomUUID(), effort: null };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [current.id, fallback.id];
    const task = fakeTask(mission.id, "failed", { binding_id: current.id });
    const run = fakeRun(mission.id, task, "failed", {
      failure_code: mode === "catalog" ? "MODEL_UNAVAILABLE" : "PROVIDER_UNAVAILABLE",
      binding_snapshot: mode === "changed-account" ? { ...current, credential_ref: "previous" }
        : mode === "changed-version" ? { ...current, runtime_version: "previous" } : current,
      result_ref: await uploadMockText(client, mode === "legacy" ? "thread/start was rejected"
        : mode === "catalog" ? "Codex model/list rejected [effort]" : "Codex turn/start rejected [effort] (RPC -32602)"),
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [current, fallback] });
    const probe = vi.spyOn(client, "bindingProbe");
    const control = vi.spyOn(client, "missionTaskControl");
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      if (mode === "verified") {
        click(ui.container.querySelector("[data-testid=task-check-session]"));
        await flushAsync();
        expect(ui.container.querySelector("[data-testid=session-verified]")).not.toBeNull();
      }
      const change = ui.container.querySelector("[data-testid=task-reassign]");
      expect(change?.textContent === t("missions.decision.failure.compareEffort")).toBe(mode === "same" || mode === "catalog");
      click(change);
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=reassign-picker]")).not.toBeNull();
      expect(!!ui.container.querySelector("[data-testid=compare-default-effort]")).toBe(mode === "same" || mode === "catalog");
      if (mode === "changed-version") expect(ui.container.querySelector("[data-testid=retry-session-issue]")).toBeNull();
      expect(probe).toHaveBeenCalledTimes(mode === "verified" ? 1 : 0);
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each([["xhigh", null], ["xhigh", "low"], [null, "medium"]] as const)(
  "연결 확인에서 거절된 강도를 표시하고 대안 비교와 실행을 분리한다 · %s → %s", async (effort, level) => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const current = { ...compatibleBinding(), model_id: "selected", revision: "4", effort };
  const fallback = { ...current, id: crypto.randomUUID(), effort: level, revision: "6" };
  const mission = fakeMission();
  mission.policy.allowed_binding_ids = [current.id, fallback.id];
  const task = fakeTask(mission.id, "failed", { binding_id: current.id });
  const run = fakeRun(mission.id, task, "failed", { binding_snapshot: current, failure_code: "MODEL_UNAVAILABLE" });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [current, fallback] });
  const probe = vi.spyOn(client, "bindingProbe").mockRejectedValueOnce(
    new RpcClientError("MODEL_UNAVAILABLE", "rejected", false, { reason_code: "codex_effort" }));
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
  try {
    await flushAsync();
    click(ui.container.querySelector("[data-testid=task-check-session]"));
    await flushAsync();
    const compare = ui.container.querySelector("[data-testid=mission-error-action][data-action=change_model]");
    expect(compare?.textContent).toBe(t("missions.decision.failure.compareEffort"));
    click(compare);
    await flushAsync();
    const issue = ui.container.querySelector("[data-testid=retry-session-issue]");
    expect(issue?.textContent).toContain(t(effort ? "missions.codexSession.effort" : "missions.codexSession.defaultEffortRejected"));
    if (effort) expect(issue?.textContent).toContain(effort);
    else expect(ui.container.querySelector("[data-testid=compare-default-effort]")).toBeNull();
    click(ui.container.querySelector(level ? "[data-testid=compare-saved-effort]" : "[data-testid=compare-default-effort]"));
    const levels = ui.container.querySelector<HTMLSelectElement>(".mission-retry-effort select")!;
    expect(levels.value).toBe(fallback.id);
    expect([...levels.options].find(item => item.value === current.id)?.textContent).toContain(t("missions.detail.effortRejected"));
    expect(levels.selectedOptions[0].textContent).not.toContain(t("missions.detail.effortRejected"));
    expect(ui.container.querySelector("[data-testid=confirm-model-retry]")).not.toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("연결만 확인하면 현재 모델의 세션만 열고 실패한 작업을 재개하지 않는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const previous = useMissionConnectionStore.getState();
  const binding = { ...compatibleBinding(), revision: "4", model_id: "selected", effort: "xhigh" };
  const mission = fakeMission({ phase: "planning" });
  mission.policy.allowed_binding_ids = [binding.id];
  mission.policy.full_access = true;
  const task = fakeTask(mission.id, "failed", { kind: "plan", role: "lead", binding_id: binding.id });
  const run = fakeRun(mission.id, task, "failed", {
    binding_snapshot: { ...binding, model_id: "previous" }, failure_code: "PROVIDER_UNAVAILABLE",
    result_ref: await uploadMockText(client, "thread/start was rejected"),
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const probe = vi.spyOn(client, "bindingProbe").mockRejectedValueOnce(
    new RpcClientError("MODEL_UNAVAILABLE", "rejected", false, { reason_code: "codex_effort" }));
  const control = vi.spyOn(client, "missionTaskControl");
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
  try {
    await flushAsync();
    const check = () => ui.container.querySelector("[data-testid=task-check-session]");
    click(check());
    await flushAsync();
    expect(probe).toHaveBeenCalledWith({ binding_id: binding.id, session_check: {
      expected_revision: "4", read_only: true, writable: false, full_access: true, allow_network: mission.policy.allow_network,
    } });
    expect(ui.container.textContent).toContain(t("missions.codexSession.effort"));
    click(check());
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=session-verified]")?.textContent).toContain("selected");
    expect(ui.container.textContent).not.toContain(t("missions.codexSession.effort"));
    expect(control).not.toHaveBeenCalled();
    act(() => useMissionConnectionStore.setState(state => ({ reconnects: state.reconnects + 1 })));
    expect(ui.container.querySelector("[data-testid=session-verified]")).toBeNull();
  } finally {
    ui.unmount();
    useMissionConnectionStore.setState(previous);
    client.dispose();
  }
});

it("기존 Codex 세션 거절 기록을 일반적인 연결 실패와 구분한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { kind: "plan", role: "lead" });
  const run = fakeRun(mission.id, task, "failed", {
    binding_snapshot: newBinding("codex"), failure_code: "PROVIDER_UNAVAILABLE",
    result_ref: await uploadMockText(client, "thread/start was rejected"),
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
  try {
    await flushAsync();
    const notice = ui.container.querySelector('[data-testid="cli-failure"]');
    expect(notice?.textContent).toContain(t("missions.codexSession.legacy"));
    expect(notice?.textContent).not.toContain(t("missions.notice.cliCheck"));
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it.each(["succeeded", "failed"] as const)("활동 탭에서 %s 할 일의 마지막 실행 결과만 요청해 원문을 확인한다", async state => {
  const client = installMockClient();
  const mission = fakeMission({ state: state === "succeeded" ? "completed" : "failed", phase: "done" });
  const task = fakeTask(mission.id, state, { attempt_count: 2 });
  const previous = fakeRun(mission.id, task, "failed", { attempt: 1, result_ref: await uploadMockText(client, "이전 결과") });
  const result = await uploadMockText(client, "최종 실행 보고");
  const run = fakeRun(mission.id, task, state, { attempt: 2, result_ref: result });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [previous, run] });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const read = vi.spyOn(client, "artifactRead");
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
  try {
    await flushAsync();
    const panel = ui.container.querySelector("#mission-detail-panel-activity")!;
    const button = [...panel.querySelectorAll("button")].find(b => b.textContent === t("missions.board.runResult"));
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    expect(read).not.toHaveBeenCalled();
    click(button!);
    await flushAsync();
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ artifact_id: result.id }));
    expect(panel.querySelector("pre[role=region]")?.textContent).toBe("최종 실행 보고");
    click(button!);
    expect(panel.querySelector("pre[role=region]")).toBeNull();
  } finally { ui.unmount(); }
});

it("실행 기록 탭을 떠난 동안 연결이 바뀌면 복귀할 때만 펼쳐 둔 결과를 다시 읽는다", async () => {
  const next = installMockClient({ resourceIntervalMs: 0 });
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ state: "failed", phase: "done" });
  const task = fakeTask(mission.id, "failed");
  const artifact = await uploadMockText(client, "실행 준비 오류");
  const run = fakeRun(mission.id, task, "failed", { result_ref: artifact, failure_code: "INTERNAL" });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  for (const source of [client, next]) {
    vi.spyOn(source, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  }
  const read = vi.spyOn(next, "artifactRead").mockImplementation(params => client.artifactRead(params));
  const detail = (tab: "activity" | "changes") =>
    <RunDetail mission={mission} task={task} detailTab={tab} onDetailTabChange={noop} />;
  const ui = renderUi(detail("activity"));
  try {
    const panel = ui.container.querySelector("#mission-detail-panel-activity")!;
    const toggle = [...panel.querySelectorAll("button")].find(button => button.textContent === t("missions.board.runResult"))!;
    click(toggle);
    await flushAsync();
    expect(panel.querySelector("pre[role=region]")?.textContent).toBe("실행 준비 오류");
    ui.rerender(detail("changes"));
    act(() => setMissionClient(next));
    await flushAsync();
    expect(read).not.toHaveBeenCalled();
    expect(panel.querySelector("pre[role=region]")).toBeNull();
    ui.rerender(detail("activity"));
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ artifact_id: artifact.id }));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.querySelector("pre[role=region]")?.textContent).toBe("실행 준비 오류");
  } finally {
    ui.unmount();
    client.dispose();
    next.dispose();
  }
});

describe("RunDetail 헤더", () => {
  it("편집 담당자가 있으면 자원 대기 대신 담당자와 경로를 표시하고 점유 해제 후 조회한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const info = vi.spyOn(client, "hostInfo");
    const mission = fakeMission();
    const owner = fakeTask(mission.id, "running");
    const task = fakeTask(mission.id, "ready");
    owner.contract.allowed_paths = ["src/"];
    task.contract.allowed_paths = ["src/api.ts"];
    const run = fakeRun(mission.id, owner, "running");
    seedStore({ missions: [mission], tasks: [owner, task], runs: [run] });
    const select = vi.fn();
    const open = vi.fn();
    const instruct = vi.fn();
    const gate = fakeDecision(mission.id, { blocking: true });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity"
      onDetailTabChange={noop} onSelectRelatedTask={select} onOpenQuestion={open} onOpenInstructions={instruct} />);
    try {
      const notice = () => ui.container.querySelector("[data-testid=detail-waiting]")!;
      expect(notice().textContent).toContain("src/api.ts");
      expect(notice().textContent).not.toContain(t("missions.team.readyReason"));
      expect(info).not.toHaveBeenCalledWith({ mission_id: mission.id, task_id: task.id });
      click(notice().querySelector("[data-detail-owner]"));
      expect(select).toHaveBeenCalledWith(owner, task.id);
      click(notice().querySelector("[data-contact-owner]"));
      expect(instruct).toHaveBeenCalledWith(owner.id, task.id);
      const approval = fakeDecision(mission.id, { kind: "approval", blocking: true, affected_task_ids: [owner.id],
        requesting_run_id: run.id, created_at: "2026-09-12T00:00:00Z" });
      act(() => seedStore({ decisions: [approval] }));
      expect(notice().querySelector("[data-detail-gate]")).toBeNull();
      act(() => seedStore({ decisions: [gate] }));
      expect(notice().textContent).toContain("src/api.ts");
      click(notice().querySelector("[data-contact-owner]"));
      expect(open).toHaveBeenLastCalledWith(approval.id);
      click(notice().querySelector("[data-detail-gate]"));
      expect(open).toHaveBeenLastCalledWith(gate.id);
      expect(info).not.toHaveBeenCalledWith({ mission_id: mission.id, task_id: task.id });
      act(() => seedStore({ runs: [{ ...run, state: "succeeded" }], decisions: [gate] }));
      expect(notice().querySelector("[data-contact-owner]")).toBeNull();
      expect(notice().querySelector("[data-detail-owner]")).toBeNull();
      click(notice().querySelector("[data-detail-gate]"));
      expect(open).toHaveBeenCalledWith(gate.id);
      expect(info).not.toHaveBeenCalledWith({ mission_id: mission.id, task_id: task.id });
      await act(async () => seedStore({ decisions: [{ ...gate, state: "answered" }] }));
      expect(info).toHaveBeenCalledWith({ mission_id: mission.id, task_id: task.id });
    } finally { ui.unmount(); client.dispose(); }
  });

  it("새 실행을 막지 않는 질문만 남으면 자원 대기 안내를 보여 준다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ open_decision_count: 1 });
    const task = fakeTask(mission.id, "ready");
    const question = fakeDecision(mission.id, { blocking: false });
    seedStore({ missions: [mission], tasks: [task], decisions: [question] });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      const notice = ui.container.querySelector("[data-testid=detail-waiting]")!;
      expect(notice.querySelector("[data-detail-gate]")).toBeNull();
      expect(notice.textContent).toContain(t("missions.team.readyReason"));
    } finally { ui.unmount(); client.dispose(); }
  });

  it("계획과 별개로 데몬의 자원 대기 순위를 갱신하고 잘못된 순위와 이전 할 일의 순위를 숨긴다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const host = await client.hostInfo();
    const mission = fakeMission();
    const first = fakeTask(mission.id, "ready", { ordinal: 8 });
    const next = fakeTask(mission.id, "ready");
    seedStore({ missions: [mission], tasks: [first, next] });
    const page = (position: number, total: number) => ({ ...host, mission_queue_v1: { position, total } });
    const info = vi.spyOn(client, "hostInfo")
      .mockResolvedValueOnce(page(2, 3))
      .mockResolvedValueOnce(page(1, 2))
      .mockResolvedValueOnce(page(3, 2))
      .mockResolvedValueOnce(page(1, 1))
      .mockResolvedValue(host);
    const view = (task: typeof first) => <RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />;
    vi.useFakeTimers();
    const ui = renderUi(view(first));
    const rank = () => ui.container.querySelector('[data-testid="detail-queue-position"][role="status"]')?.textContent;
    const advance = async (ms = HOST_WAIT_POLL_MS) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      await advance(0);
      expect(info).toHaveBeenCalledWith({ mission_id: mission.id, task_id: first.id });
      expect(ui.container.textContent).toContain(t("missions.board.planOrder", { position: 9 }));
      expect(rank()).toBe(t("missions.detail.queuePosition", { position: 2, total: 3 }));
      await advance();
      expect(rank()).toBe(t("missions.detail.queuePosition", { position: 1, total: 2 }));
      await advance();
      expect(rank()).toBeUndefined();
      await advance();
      expect(rank()).toBe(t("missions.detail.queuePosition", { position: 1, total: 1 }));
      ui.rerender(view({ ...first, state: "running" }));
      expect(rank()).toBeUndefined();
      ui.rerender(view(next));
      await advance(0);
      expect(info).toHaveBeenLastCalledWith({ mission_id: mission.id, task_id: next.id });
      expect(rank()).toBeUndefined();
    } finally {
      ui.unmount();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("계획 순서와 남은 선행 작업을 표시하고 실행 대기·일시정지·시작에 맞춰 안내를 바꾼다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const host = await client.hostInfo();
    const info = vi.spyOn(client, "hostInfo").mockResolvedValue({
      ...host, mission_wait_v1: { reason: "WAIT_CONCURRENCY", active: 2, need_bytes: "1" },
    });
    const mission = fakeMission();
    const done = fakeTask(mission.id, "succeeded");
    const parent = fakeTask(mission.id, "running");
    const task = fakeTask(mission.id, "planned", { ordinal: 3, depends_on: [done.id, parent.id] });
    seedStore({ missions: [mission], tasks: [done, parent, task] });
    const view = (state: typeof task.state, owner = mission) =>
      <RunDetail mission={owner} task={{ ...task, state }} detailTab="activity" onDetailTabChange={noop} />;
    const ui = renderUi(view("planned"));
    const notice = () => ui.container.querySelector("[data-testid=detail-waiting]")?.textContent;
    const order = t("missions.board.planOrder", { position: 4 });
    try {
      expect(notice()).toContain(order);
      expect(notice()).toContain(parent.title);
      expect(notice()).not.toContain(done.title);
      ui.rerender(<RunDetail mission={mission} task={{ ...task, state: "blocked", blocked_code: "awaiting_dependency" }}
        detailTab="activity" onDetailTabChange={noop} />);
      expect(notice()).toContain(parent.title);
      expect(notice()).not.toContain(done.title);
      expect(ui.container.textContent).toContain(t("missions.blocked.awaitingDependency"));
      expect(ui.container.querySelector("[data-testid=blocked-reason]")).toBeNull();
      expect(info).not.toHaveBeenCalled();
      act(() => seedStore({ tasks: [{ ...parent, state: "succeeded" }] }));
      ui.rerender(view("ready"));
      await flushAsync();
      expect(notice()).toContain(order);
      expect(notice()).not.toContain(parent.title);
      expect(notice()).toContain(t("missions.detail.hostWait", { reason: t("monitor.queue.concurrency", { count: 2 }) }));
      ui.rerender(view("ready", { ...mission, state: "paused" }));
      expect(notice()).toContain(t("missions.team.pausedReady"));
      expect(notice()).not.toContain(t("monitor.queue.concurrency", { count: 2 }));
      ui.rerender(view("running"));
      expect(notice()).toBeUndefined();
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it.each(["codex", "claude", "opencode", "gemini"] as const)("%s 실행 실패 시 실행 파일과 확인할 설정을 안내하고 미전송 증거를 구분한다", runtime => {
    const previous = useWorkbenchStore.getState();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed");
    const binding = { ...newBinding(runtime), program: `/tools/${runtime}` };
    const run = fakeRun(mission.id, task, "failed", {
      binding_snapshot: binding, failure_code: "PROVIDER_UNAVAILABLE",
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    });
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    const notice = () => ui.container.querySelector('[data-testid="cli-failure"]');
    try {
      expect(notice()?.textContent).toContain(binding.program);
      expect(notice()?.textContent).toContain(t("missions.notice.cliNotSent"));
      act(() => seedStore({ runs: [{ ...run, retry_evidence: null }] }));
      expect(notice()?.textContent).not.toContain(t("missions.notice.cliNotSent"));
      const guidance = notice()!.textContent!;
      expect(guidance).toContain(t("missions.notice.cliCheck"));
      expect(guidance).toContain(t("missions.settings.savedModels"));
      expect(guidance).toContain(t("missions.settings.saveModel"));
      expect(guidance.indexOf(t("missions.settings.probeNow"))).toBeGreaterThan(guidance.indexOf(t("missions.settings.saveModel")));
      click(notice()!.querySelector("button"));
      expect(useWorkbenchStore.getState()).toMatchObject({
        page: "settings", settingsGroup: "missions", settingsBindingId: binding.id,
        settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
      });
      act(() => seedStore({ runs: [{ ...run, binding_snapshot: null }] }));
      expect(notice()).toBeNull();
      act(() => seedStore({ runs: [{ ...run, failure_code: "AUTH_REQUIRED" }] }));
      expect(notice()).toBeNull();
      expect(ui.container.querySelector('[data-testid="run-auth-required"]')).not.toBeNull();
    } finally {
      ui.unmount();
      useWorkbenchStore.setState(previous);
    }
  });

  it("할 일을 전환하면 이전 수신자의 입력 초점을 넘기지 않고 돌아오면 초안을 복원한다", async () => {
    installMockClient();
    const mission = fakeMission();
    const first = fakeTask(mission.id, "ready");
    const second = fakeTask(mission.id, "ready");
    seedStore({ missions: [mission], tasks: [first, second] });
    const detail = (task: typeof first) =>
      <RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />;
    const ui = renderUi(detail(first));
    const input = () => ui.container.querySelector<HTMLTextAreaElement>('[data-testid="task-composer-input"]')!;
    try {
      click(ui.container.querySelector('[data-testid="instruct-toggle"]')!);
      await flushAsync(3);
      input().focus();
      setValue(input(), "첫 담당에게만 보낼 지시");
      ui.rerender(detail({ ...first }));
      expect(document.activeElement).toBe(input());

      ui.rerender(detail(second));
      await flushAsync(3);
      expect(input().value).toBe("");
      expect(document.activeElement).not.toBe(input());
      ui.rerender(detail(first));
      expect(input().value).toBe("첫 담당에게만 보낼 지시");
    } finally {
      ui.unmount();
    }
  });

  it("역할·실행 상태를 사람 문구로 보여 주고 원문 상태·실행 id와 낭독 영역을 노출하지 않는다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running", { role: "test_author", attempt_count: 2 });
    const run = fakeRun(mission.id, task, "awaiting_input");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=detail-role]")?.textContent).toBe(t("missions.role.testAuthor"));
    expect(ui.container.querySelector("[data-testid=detail-run-state]")?.textContent).toBe(t("missions.runState.awaitingInput"));
    expect(ui.container.textContent).toContain(t("missions.detail.attempt", { n: 2 }));
    expect(ui.container.textContent).not.toContain(run.id);
    expect(ui.container.textContent).not.toContain("awaiting_input");
    expect(ui.container.textContent).not.toContain("test_author");
    const note = ui.container.querySelector("[data-testid=detail-saved-note]")!;
    expect(note.getAttribute("title")).toBe(t("missions.time.savedNote"));
    expect(note.getAttribute("aria-label")).toContain(t("missions.time.savedNote"));
    expect(ui.container.querySelector("[role=status], [aria-live]")).toBeNull();
    ui.unmount();
  });

  it.each(["결과", "보고 본문"])("대기 중인 실행의 %s 조회 실패를 알리고 같은 화면에서 AI 보고를 다시 읽는다", async stage => {
    const client = installMockClient();
    const report = await uploadMockText(client, "배포 권한이 필요합니다.");
    const result = await uploadMockText(client, JSON.stringify({ kind: "blocked", report_ref: report }));
    const mission = fakeMission();
    const task = fakeTask(mission.id, "blocked", { blocked_code: "provider_blocked:needs_credentials" });
    const run = fakeRun(mission.id, task, "succeeded", { result_ref: result });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const read = client.artifactRead.bind(client);
    const failedId = stage === "결과" ? result.id : report.id;
    let attempts = 0;
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === failedId && ++attempts === 1) throw new Error("offline");
      return read(params);
    });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      const reason = ui.container.querySelector("[data-testid=blocked-reason]")!;
      expect(attempts).toBe(1);
      expect(reason.querySelector('[role="alert"]')?.textContent).toBe(t("missions.detail.blockedReportError"));
      const retry = reason.querySelector("button")!;
      expect(retry.textContent).toBe(t("missions.common.retry"));
      click(retry);
      expect(reason.querySelector('[role="status"]')?.textContent).toBe(t("missions.detail.blockedReportLoading"));
      await flushAsync();
      expect(attempts).toBe(2);
      expect(reason.querySelector('[role="alert"], [role="status"], button')).toBeNull();
      expect(reason.querySelector("[data-testid=blocked-report]")?.textContent).toBe("배포 권한이 필요합니다.");
    } finally { ui.unmount(); }
  });

  it("대기 중인 할 일은 이유와 담당 AI 보고 본문을 보여 주고, 전용 안내가 있으면 이유를 겹치지 않는다", async () => {
    const client = installMockClient();
    const report = await uploadMockText(client, "API 키가 없어 배포 단계를 진행할 수 없습니다.");
    const agentResult = await uploadMockText(client, JSON.stringify({ kind: "blocked", code: "needs_credentials", report_ref: report }));
    const mission = fakeMission();
    const task = fakeTask(mission.id, "blocked", { blocked_code: "provider_blocked:needs_credentials" });
    const run = fakeRun(mission.id, task, "succeeded", { result_ref: agentResult, ended_at: "2026-09-13T02:00:00.000Z" });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    let ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=blocked-reason]")?.textContent)
      .toContain(t("missions.detail.blockedReason", { reason: t("missions.blocked.providerBlocked") }));
    expect(ui.container.querySelector("[data-testid=blocked-report]")?.textContent).toBe("API 키가 없어 배포 단계를 진행할 수 없습니다.");
    ui.unmount();

    const waiting = fakeTask(mission.id, "blocked", { blocked_code: "dependency_failed" });
    seedStore({ tasks: [waiting] });
    ui = renderUi(<RunDetail mission={mission} task={waiting} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=blocked-reason]")?.textContent)
      .toBe(t("missions.detail.blockedReason", { reason: t("missions.blocked.dependencyFailed") }));
    expect(ui.container.querySelector("[data-testid=blocked-report]")).toBeNull();
    ui.unmount();

    const limited = fakeTask(mission.id, "blocked", { blocked_code: "provider_rate_limited", dispatch_after_unix_ms: "1" });
    seedStore({ tasks: [limited] });
    ui = renderUi(<RunDetail mission={mission} task={limited} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=blocked-reason]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=rate-limit-notice]")).not.toBeNull();
    expect(ui.container.querySelector("[role=status], [aria-live]")).toBeNull();
    ui.unmount();
  });

  it("활동 탭에 미션 전체 오류 대신 선택한 실행의 실패 원인과 로그를 함께 표시한다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "failed", failure_code: "PROVIDER_UNAVAILABLE" });
    const task = fakeTask(mission.id, "failed", { active_run_id: null, attempt_count: 1 });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "MODEL_UNAVAILABLE" });
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const body = await uploadMockText(client, "model_not_found");
    const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({
      body_ref: body, next_offset: body.bytes, complete: true,
    });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      expect(activity).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, run_id: run.id }));
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("model_not_found");
      expect(ui.container.textContent).toContain(t("missions.error.code.modelUnavailable"));
      expect(ui.container.textContent).not.toContain(t("missions.error.code.providerUnavailable"));
    } finally { ui.unmount(); }
  });

  it("실행 실패 원인과 로그인 방법을 보여 주고 재시도 대기 시 이전 오류를 지운다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed", { blocked_code: "AuthRequired", attempt_count: 1 });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED" });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const detail = (current: typeof task) =>
      <RunDetail mission={mission} task={current} detailTab="changes" onDetailTabChange={noop} />;
    const ui = renderUi(detail(task));
    try {
      expect(ui.container.querySelector('[data-testid="run-auth-required-line"]')?.textContent)
        .toBe(t("missions.error.code.authRequired"));
      expect(ui.container.querySelector('[data-testid="run-auth-required"] details')?.textContent)
        .toContain(t("missions.error.loginHelp"));
      ui.rerender(detail({ ...task, state: "ready", blocked_code: null }));
      expect(ui.container.textContent).not.toContain(t("missions.error.code.authRequired"));
      expect(ui.container.textContent).not.toContain(t("missions.error.loginHelp"));
    } finally {
      ui.unmount();
    }
  });

  it("실패 작업을 전환하면 새 진단을 읽는 동안 이전 작업의 실패 원인을 표시하지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const first = fakeTask(mission.id, "failed");
    const second = fakeTask(mission.id, "failed");
    const failure = {
      failure_code: "CAPABILITY_UNSUPPORTED",
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    } as const;
    const firstText = "Executable changed after installation check";
    const secondText = "Runtime does not support this operation";
    const firstRef = await uploadMockText(client, firstText);
    const secondRef = await uploadMockText(client, secondText);
    const runs = [
      fakeRun(mission.id, first, "failed", { ...failure, result_ref: firstRef }),
      fakeRun(mission.id, second, "failed", { ...failure, result_ref: secondRef }),
    ];
    seedStore({ missions: [mission], tasks: [first, second], runs });

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const read = client.artifactRead.bind(client);
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === secondRef.id) await gate;
      return read(params);
    });
    const detail = (task: typeof first) =>
      <RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />;
    const ui = renderUi(detail(first));
    const notice = () => ui.container.querySelector("[data-testid=capability-notice]")!;
    try {
      await flushAsync();
      expect(notice().textContent).toContain(firstText);
      ui.rerender(detail(second));
      expect(notice().textContent).not.toContain(firstText);
      expect(notice().textContent).not.toContain(t("missions.compatibility.installationChanged"));
      await act(async () => { release(); });
      expect(notice().textContent).toContain(secondText);
    } finally {
      ui.unmount();
      release();
    }
  });

  it("상태 안내의 모델 변경 행동은 재배정 선택기를 연다", async () => {
    const client = installMockClient();
    const binding = { ...compatibleBinding(), label: "Alt", model_id: "alt-model" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
    const task = fakeTask(mission.id, "blocked", { blocked_code: "provider_rate_limited", dispatch_after_unix_ms: "1" });
    seedStore({ missions: [mission], tasks: [task] });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
    click(ui.container.querySelector("[data-testid=rate-limit-change-model]")!);
    await flushAsync();
    const pick = ui.container.querySelector<HTMLButtonElement>("[data-testid=reassign-picker] button")!;
    expect(pick.textContent).toContain("Alt");
    expect(pick.title).toBe(t("missions.detail.reassignOnlyTitle", { model: "alt-model" }));
    const active = { ...task, active_run_id: "starting" };
    act(() => seedStore({ tasks: [active] }));
    ui.rerender(<RunDetail mission={mission} task={active} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=rate-limit-notice]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=task-reassign]:enabled")).toBeNull();
    ui.unmount();
  });
});

describe("RunDetail 탭", () => {
  beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("초점이 있던 실행 탭이 사라지면 선택된 활동 탭에서 키보드 탐색을 이어간다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running", { binding_snapshot: compatibleBinding() });
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const onTab = vi.fn();
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={onTab} />);
    try {
      const selected = () => ui.container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!;
      expect(selected().id).toBe("mission-detail-tab-exec");
      selected().focus();
      act(() => seedStore({ runs: [{ ...run, binding_snapshot: newBinding() }] }));
      const activity = selected();
      expect(activity.id).toBe("mission-detail-tab-activity");
      expect(activity.tabIndex).toBe(0);
      const panel = document.getElementById(activity.getAttribute("aria-controls")!)!;
      expect(panel.hidden).toBe(false);
      expect(panel.getAttribute("aria-labelledby")).toBe(activity.id);
      expect(document.activeElement === activity).toBe(true);
      dispatch(activity, new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(onTab).toHaveBeenCalledWith("changes");

      act(() => seedStore({ runs: [run] }));
      const note = ui.container.querySelector<HTMLElement>('[data-testid="detail-saved-note"]')!;
      note.focus();
      act(() => seedStore({ runs: [{ ...run, binding_snapshot: newBinding() }] }));
      expect(document.activeElement === note).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it("검증된 native attach가 없으면 실행 탭을 숨기고 방향키 탐색도 건너뛴다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running", { binding_snapshot: newBinding() });
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const onTab = vi.fn();
    let ui = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={onTab} />);
    expect(ui.container.querySelector("[data-testid=detail-tab-exec]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=detail-tab-activity]")?.getAttribute("aria-selected")).toBe("true");
    expect(ui.container.querySelector("#mission-detail-panel-activity")).not.toBeNull();
    dispatch(ui.container.querySelector("[role=tablist]")!, new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(onTab).toHaveBeenCalledWith("changes");
    ui.unmount();

    seedStore({ runs: [{ ...run, binding_snapshot: compatibleBinding() }] });
    ui = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={onTab} />);
    expect(ui.container.querySelector("[data-testid=detail-tab-exec]")?.getAttribute("aria-selected")).toBe("true");
    ui.unmount();
  });

  it("변경 탭은 전체 결과임을 밝히고 manifest entries 중 이 할 일 범위의 파일을 먼저 보여 준다", async () => {
    const client = installMockClient();
    const manifest = {
      base_oid: "b".repeat(40),
      entries: [
        { path: "README.md", change: "modified", bytes: 10, sha256: "x" },
        { path: "src/api/users.ts", change: "added", bytes: 20, sha256: "y" },
        { path: "src/api/old.ts", change: "deleted", bytes: 0, sha256: "" },
      ],
    };
    const ref = await uploadMockText(client, JSON.stringify(manifest));
    const mission = fakeMission({ phase: "validating" });
    const task = fakeTask(mission.id, "succeeded");
    task.contract.allowed_paths = ["src/api/**"];
    const run = fakeRun(mission.id, task, "succeeded");
    task.active_run_id = null;
    const candidate = fakeCandidate(mission.id, { manifest_ref: ref, source_run_ids: [run.id] });
    mission.candidate_id = candidate.id;
    seedStore({ missions: [mission], tasks: [task], runs: [run], candidates: [candidate] });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=detail-tab-changes]")?.textContent).toBe(t("missions.detail.tab.changesAll"));
    expect(ui.container.querySelector("[data-testid=detail-tab-verification]")?.textContent).toBe(t("missions.detail.tab.verification"));
    expect(ui.container.querySelector("[data-testid=changes-state]")?.textContent).toBe(t("missions.detail.changesCaptured", { count: 3 }));
    expect(ui.container.querySelector("[data-testid=changes-task-inclusion]")?.textContent).toBe(t("missions.detail.changes.taskIncluded"));
    const entries = (selector: string) => [...ui.container.querySelectorAll(`${selector} [data-testid=changes-entry]`)].map((entry) => entry.textContent);
    expect(entries("[data-testid=changes-task-scope]")).toEqual(["+ src/api/users.ts", "- src/api/old.ts"]);
    expect(entries("[data-testid=changes-other]")).toEqual(["~ README.md"]);
    const scope = ui.container.querySelector("[data-testid=changes-task-scope]")!;
    const other = ui.container.querySelector("[data-testid=changes-other]")!;
    expect(scope.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    ui.unmount();
  });

  it.each(["offline", "missing entries"])("변경 목록을 읽는 중이거나 실패했을 때 0개로 표시하지 않고 같은 탭에서 재시도한다 (%s)", async failure => {
    const client = installMockClient();
    const ref = await uploadMockText(client, JSON.stringify({ entries: [{ path: "src/data.ts", change: "modified" }] }));
    const mission = fakeMission({ phase: "validating" });
    const task = fakeTask(mission.id, "succeeded");
    const run = fakeRun(mission.id, task, "succeeded");
    const candidate = fakeCandidate(mission.id, { manifest_ref: ref, source_run_ids: [run.id] });
    mission.candidate_id = candidate.id;
    seedStore({ missions: [mission], tasks: [task], runs: [run], candidates: [candidate] });
    const original = client.artifactRead.bind(client);
    const read = vi.spyOn(client, "artifactRead").mockImplementationOnce(async params => {
      if (failure === "offline") throw new Error("offline");
      return { ...await original(params), data_b64: btoa("{}".padEnd(Number(ref.bytes))) };
    });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    const panel = ui.container.querySelector("#mission-detail-panel-changes")!;
    const state = () => panel.querySelector("[data-testid=changes-state]")!;
    const commit = candidate.commit_oid.slice(0, 10);
    try {
      expect(state().textContent).toBe(t("missions.result.changesLoading", { commit }));
      await flushAsync();
      expect(state().getAttribute("role")).toBe("alert");
      expect(state().textContent).toBe(t("missions.result.changesUnreadable", { commit }));
      expect(panel.textContent).toContain(t("missions.detail.changes.taskIncluded"));
      expect(panel.textContent).not.toContain(t("missions.detail.changesCaptured", { count: 0 }));
      const retry = panel.querySelector("button")!;
      expect(retry.textContent).toBe(t("missions.common.retry"));
      retry.focus();
      click(retry);
      expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=detail-tab-changes]"));
      expect(state().textContent).toBe(t("missions.result.changesLoading", { commit }));
      await flushAsync();
      expect(read.mock.calls.map(([params]) => params.artifact_id)).toEqual([ref.id, ref.id]);
      expect(panel.querySelector("[role=alert], button")).toBeNull();
      expect(state().textContent).toBe(t("missions.detail.changesCaptured", { count: 1 }));
      expect(panel.querySelector("[data-testid=changes-entry]")?.textContent).toContain("src/data.ts");
    } finally {
      ui.unmount();
    }
  });

  it("변경 목록을 전환하면 빈 결과를 상태 영역에 알리고 이전 목록의 늦은 응답을 무시한다", async () => {
    const client = installMockClient();
    const oldRef = await uploadMockText(client, JSON.stringify({ entries: [{ path: "old.ts", change: "added" }] }));
    const ref = await uploadMockText(client, JSON.stringify({ entries: [] }));
    const mission = fakeMission({ phase: "validating" });
    const task = fakeTask(mission.id, "succeeded");
    const previous = fakeCandidate(mission.id, { manifest_ref: oldRef });
    const candidate = fakeCandidate(mission.id, { manifest_ref: ref });
    mission.candidate_id = candidate.id;
    seedStore({ missions: [mission], tasks: [task], candidates: [previous, candidate] });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const read = client.artifactRead.bind(client);
    const reads = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === oldRef.id) await pending;
      return read(params);
    });
    const view = (id: string) =>
      <RunDetail mission={{ ...mission, candidate_id: id }} task={task} detailTab="changes" onDetailTabChange={noop} />;
    const ui = renderUi(view(previous.id));
    try {
      await flushAsync();
      ui.rerender(view(candidate.id));
      const panel = ui.container.querySelector("#mission-detail-panel-changes")!;
      const status = panel.querySelector("[data-testid=changes-state]")!;
      expect(status.getAttribute("role")).toBe("status");
      expect(status.textContent).toBe(t("missions.result.changesLoading", { commit: candidate.commit_oid.slice(0, 10) }));
      await flushAsync();
      expect(reads.mock.calls.map(([params]) => params.artifact_id)).toEqual([oldRef.id, ref.id]);
      expect(status.textContent).toBe(t("missions.detail.changesCaptured", { count: 0 }));
      release();
      await flushAsync();
      expect(panel.querySelector("[data-testid=changes-state]")).toBe(status);
      expect(status.textContent).toBe(t("missions.detail.changesCaptured", { count: 0 }));
      expect(panel.querySelector("[role=alert], button, [data-testid=changes-entry]")).toBeNull();
      expect(status.getAttribute("role")).toBe("status");
    } finally {
      release();
      ui.unmount();
    }
  });

  it("변경 탭은 같은 결과를 다시 파싱하지 않고 할 일 범위가 바뀌면 파일을 다시 분류한다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ phase: "validating" });
    const task = fakeTask(mission.id, "succeeded");
    task.contract.allowed_paths = ["src/**"];
    const entries = ["src/a", "docs/b", "src/c", "src-old/d"].map(path => ({ path, change: "modified" }));
    const ref = await uploadMockText(client, JSON.stringify({ entries }));
    const candidate = fakeCandidate(mission.id, { manifest_ref: ref });
    mission.candidate_id = candidate.id;
    seedStore({ missions: [mission], tasks: [task], candidates: [candidate] });
    const detail = (current: typeof task) =>
      <RunDetail mission={mission} task={current} detailTab="changes" onDetailTabChange={noop} />;
    const ui = renderUi(detail(task));
    const parse = vi.spyOn(manifestModule, "parseCandidateManifest");
    try {
      await flushAsync();
      const paths = (section: string) => [...ui.container.querySelectorAll(`[data-testid=changes-${section}] li`)]
        .map(item => item.textContent);
      expect(paths("task-scope")).toEqual(["~ src/a", "~ src/c"]);
      parse.mockClear();
      ui.rerender(detail({ ...task }));
      expect(parse).not.toHaveBeenCalled();
      ui.rerender(detail({ ...task, contract: { ...task.contract, allowed_paths: ["docs"] } }));
      expect(paths("task-scope")).toEqual(["~ docs/b"]);
      expect(paths("other")).toEqual(["~ src/a", "~ src/c", "~ src-old/d"]);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
      ui.unmount();
    }
  });

  it("변경 파일은 할 일 범위와 그 밖의 목록을 독립적으로 펼치고 다른 할 일에서 처음부터 보여 준다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ phase: "validating" });
    const first = fakeTask(mission.id, "succeeded");
    const second = fakeTask(mission.id, "succeeded");
    first.contract.allowed_paths = ["src"];
    second.contract.allowed_paths = ["docs"];
    const entries = ["src", "docs"].flatMap(dir =>
      Array.from({ length: 21 }, (_, index) => ({ path: `${dir}/file-${index}`, change: "modified" })),
    );
    const ref = await uploadMockText(client, JSON.stringify({ entries }));
    const candidate = fakeCandidate(mission.id, { manifest_ref: ref });
    mission.candidate_id = candidate.id;
    seedStore({ missions: [mission], tasks: [first, second], candidates: [candidate] });
    const detail = (task: typeof first) => <RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />;
    const ui = renderUi(detail(first));
    try {
      await flushAsync();
      const scope = () => ui.container.querySelector('[data-testid="changes-task-scope"]')!;
      click(scope().querySelector("button")!);
      expect(scope().textContent).toContain("src/file-20");
      expect(ui.container.querySelector('[data-testid="changes-other"]')?.textContent).not.toContain("docs/file-20");
      ui.rerender(detail(second));
      await flushAsync();
      expect(scope().querySelectorAll("li")).toHaveLength(20);
      expect(scope().textContent).toContain("docs/file-0");
      expect(scope().querySelector("button")?.textContent).toBe(t("missions.result.changesMore", { count: 1 }));
    } finally {
      ui.unmount();
    }
  });

  it("검증 탭은 실패와 입력 무결성 문구를 섞지 않고 이 할 일 관련 검증을 먼저 보여 준다", () => {
    const mission = fakeMission({ phase: "validating" });
    const task = fakeTask(mission.id, "succeeded");
    task.contract.requirement_ids = ["req-2"];
    const candidate = fakeCandidate(mission.id);
    mission.candidate_id = candidate.id;
    const unrelated = fakeVerification(mission.id, candidate.id, { requirement_ids: ["req-1"], status: "passed", input_integrity: "enforced",
      started_at: "2026-09-13T01:00:00.000Z" });
    const related = fakeVerification(mission.id, candidate.id, { requirement_ids: ["req-2"], status: "failed", input_integrity: "observed",
      exit_code: 1, started_at: "2026-09-13T02:00:00.000Z" });
    seedStore({ missions: [mission], tasks: [task], candidates: [candidate], verifications: [unrelated, related] });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="verification" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=detail-tab-verification]")?.textContent).toBe(t("missions.detail.tab.verificationAll"));
    const rows = [...ui.container.querySelectorAll("[data-testid=verification-row]")];
    expect(rows).toHaveLength(2);
    expect(ui.container.querySelector("[data-testid=verification-task]")?.contains(rows[0])).toBe(true);
    const failed = rows[0].textContent ?? "";
    expect(failed).toContain(t("missions.verification.failed"));
    expect(failed).toContain(t("missions.integrity.note.observed"));
    expect(failed).toContain(t("missions.detail.verification.exit", { code: 1 }));
    expect(failed).not.toContain(t("missions.verification.passed"));
    expect(rows[1].textContent).toContain(t("missions.verification.passed"));
    expect(rows[1].textContent).toContain(t("missions.integrity.note.enforced"));
    ui.unmount();
  });
});

describe("RunDetail 활동", () => {
  beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
  afterEach(() => { vi.unstubAllGlobals(); });

  function openRunningActivity() {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const view = (tab: "activity" | "changes") =>
      <RunDetail mission={mission} task={task} detailTab={tab} onDetailTabChange={noop} />;
    const ui = renderUi(view("activity"));
    return { ...ui, switchTab: (tab: "activity" | "changes") => ui.rerender(view(tab)) };
  }

  it("읽기에서 붙은 진행 설명과 목록을 나누고 명령과 코드 블록을 보존한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const text = [
      "## 진행 상황", "확인했습니다.이제 **통합**합니다.", "", "- `main.rs` 수정",
      "```sh", "echo **그대로**", "```", "[command:failed] echo `command`", "<img src=x>",
    ].join("\n");
    const body = await uploadMockText(client, text);
    const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({
      body_ref: body, next_offset: body.bytes, complete: true,
    });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      const log = ui.container.querySelector("[data-testid=activity-log]")!;
      expect(log.querySelector("[data-reading-row=heading]")?.textContent).toBe("진행 상황");
      expect(log.querySelector("[data-reading-row=prose] br")).not.toBeNull();
      expect(log.querySelector("b")?.textContent).toBe("통합");
      expect(log.querySelector("[data-reading-row=bullet] code")?.textContent).toBe("main.rs");
      expect(log.textContent).toContain("echo **그대로**");
      expect(log.querySelector("[data-reading-row=problem]")?.textContent).toContain("echo `command`");
      expect(log.querySelector("img")).toBeNull();
      expect(log.textContent).toContain("<img src=x>");
      click(ui.container.querySelector(".activity-presentation button:last-child"));
      expect(log.querySelector(".activity-reader")).toBeNull();
      expect(log.textContent).toContain("## 진행 상황\n확인했습니다.이제 **통합**합니다.");
      expect(log.textContent).toContain("- `main.rs` 수정");
      expect(activity).toHaveBeenCalledOnce();
    } finally { ui.unmount(); client.dispose(); }
  });

  it("형식을 바꿔도 고정한 기록과 검색어를 유지하고 실행 중 가능한 조작만 표시한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const body = await uploadMockText(client, "준비\n`update.ts` 확인\n진행 중");
    vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: body, next_offset: body.bytes, complete: false })
      .mockResolvedValue({ body_ref: null, next_offset: body.bytes, complete: false });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      const controls = ui.container.querySelector(".mission-task-actions")!;
      expect(controls.querySelector("[data-testid=instruct-toggle]")).not.toBeNull();
      expect(controls.querySelector("[data-testid=task-cancel]")).not.toBeNull();
      expect(controls.querySelector("[data-testid=task-reassign]")).toBeNull();
      expect(controls.textContent).toContain(t("missions.detail.modelAfterStop"));
      click(ui.container.querySelector("[data-testid=activity-pin]"));
      const input = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      setValue(input, "update.ts");
      click(ui.container.querySelector(".activity-presentation button:last-child"));
      expect(input.value).toBe("update.ts");
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("`update.ts` 확인");
      expect(ui.container.querySelector("[data-testid=activity-latest]")?.textContent).toBe(t("missions.detail.activityUnpin"));
    } finally { ui.unmount(); client.dispose(); }
  });

  async function setWindowHidden(value: boolean) {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  }

  it("상세를 열어 둔 채 mission.changed로 실행 상태와 경과 시간을 갱신하고 새 로그를 이어 읽는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "starting", { active_time_ms: "0" });
    const first = await uploadMockText(client, "준비\n");
    const next = await uploadMockText(client, "작업 중\n");
    const offset = String(Number(first.bytes) + Number(next.bytes));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: offset, complete: false })
      .mockResolvedValue({ body_ref: null, next_offset: offset, complete: false });
    const page = (revision: string, value: Run) => ({
      mission_id: mission.id, snapshot_id: revision, revision, at_seq: revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission" as const, value: { ...mission, revision } },
        { kind: "task" as const, value: task }, { kind: "run" as const, value },
      ],
    });
    const snapshot = vi.spyOn(client, "missionSnapshot")
      .mockResolvedValueOnce(page("5", run))
      .mockResolvedValue(page("6", { ...run, state: "running", active_time_ms: "65000" }));
    const subscribe = vi.spyOn(client.events, "subscribe");
    const stop = startMissionSync(client);
    await useMissionStore.getState().syncMission(mission.id);
    vi.useFakeTimers();
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    const find = (id: string) => ui.container.querySelector(`[data-testid="${id}"]`);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = find("activity-log");
      expect(log?.textContent).toBe("준비\n");
      expect(log?.getAttribute("role")).toBe("log");
      expect(log?.getAttribute("aria-label")).toBe(t("missions.detail.tab.activity"));
      expect(log?.getAttribute("aria-live")).toBe("polite");
      expect(log?.getAttribute("aria-atomic")).toBe("false");
      expect(find("detail-run-state")?.textContent).toBe(t("missions.runState.starting"));
      expect(find("detail-elapsed")?.textContent).toBe("0:00:00");
      await act(async () => {
        subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq: "6" } });
      });
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(find("detail-run-state")?.textContent).toBe(t("missions.runState.running"));
      expect(find("detail-elapsed")?.textContent).toBe("0:01:05");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(activity).toHaveBeenNthCalledWith(3, expect.objectContaining({ run_id: run.id, after_offset: first.bytes }));
      expect(find("activity-log")).toBe(log);
      expect(log?.textContent).toBe("준비\n작업 중\n");
      expect(log?.getAttribute("aria-live")).toBe("polite");
    } finally {
      ui.unmount();
      stop();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("이전 반복 기록을 묶고 페이지에 걸친 자동 승인과 명령 실패를 구분한다", async () => {
    const client = installMockClient();
    const first = await uploadMockText(client,
      "준비\n[commandExecution] completed\n[reasoning] completed\n[commandExecution] completed\n[review:app");
    const last = await uploadMockText(client,
      "roved] npm run build\n[command:failed] npm run build · exit 2 · 324 ms\n[files:done] ~ src/app.ts\n다음 단계");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: last, next_offset: String(Number(first.bytes) + Number(last.bytes)), complete: true });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      expect(activity).toHaveBeenNthCalledWith(2, expect.objectContaining({ after_offset: first.bytes }));
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe([
        "준비", "이전 기록 · 명령 2건 · 세부 정보 없음", "[자동 검토 승인] npm run build",
        "[명령 실패] npm run build · exit 2 · 324 ms", "[파일 변경 완료] ~ src/app.ts", "다음 단계",
      ].join("\n"));
    } finally { ui.unmount(); }
  });

  it("페이지 사이에 걸친 CRLF에서도 검토 실패와 제공자 재시도를 문제로 분류한다", async () => {
    const client = installMockClient();
    const first = await uploadMockText(client, "[commandExecution] completed\r\n[reasoning] completed\r\n[review.input:timedOut]\r");
    const last = await uploadMockText(client, "\n[provider error 529, retry 1/10]\r\n[command:failed]\r\n재시도 중");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: last, next_offset: String(Number(first.bytes) + Number(last.bytes)), complete: true });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      expect(activity).toHaveBeenNthCalledWith(2, expect.objectContaining({ after_offset: first.bytes }));
      const log = ui.container.querySelector("[data-testid=activity-log]")!;
      expect(log.textContent).toContain(t("missions.activity.legacy", { count: 1 }));
      expect(log.textContent).not.toContain("\r");
      const issues = ui.container.querySelector('[data-activity-filter="problems"]')!;
      expect(issues.textContent).toBe("문제 3");
      click(issues);
      expect(log.textContent).toBe([
        "[명령 입력 검토 시간 초과]", "[제공자 오류 · 자동 재시도] HTTP 529 · 1/10", "[명령 실패]",
      ].join("\n"));
      expect(activity).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); }
  });

  it("실행 기록 필터는 현재 창에서 자동 검토와 실패를 구분하고 읽던 위치를 복원한다", async () => {
    const client = installMockClient();
    const body = await uploadMockText(client, [
      "설명에 등장한 [command:failed] 표시는 본문입니다.",
      "[review:approved] npm run build",
      "[review.network:declined] 92 ms",
      "[review.input:timedOut]",
      "[provider error 529, retry 1/10]",
      "[provider error, retry 2]",
      "[provider error, will retry]",
      "[command:failed] npm run build · exit 2",
      "[command:done] npm run build · exit 0",
      "[files:done] ~ src/app.ts",
    ].join("\n"));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = openRunningActivity();
    const filter = (name: string) => ui.container.querySelector<HTMLButtonElement>(`[data-activity-filter="${name}"]`)!;
    try {
      await flushAsync();
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const original = log.textContent;
      Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
      Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
      log.scrollTop = 125;
      dispatch(log, new Event("scroll"));
      expect(filter("problems").getAttribute("aria-controls")).toBe(log.id);
      expect(filter("problems").textContent).toBe("문제 6");
      click(filter("problems"));
      expect(filter("problems").getAttribute("aria-pressed")).toBe("true");
      expect(log.textContent).toBe([
        "[네트워크 접근 검토 거절] 92 ms", "[명령 입력 검토 시간 초과]",
        "[제공자 오류 · 자동 재시도] HTTP 529 · 1/10", "[제공자 오류 · 자동 재시도] · 2",
        "[제공자 오류 · 자동 재시도]", "[명령 실패] npm run build · exit 2",
      ].join("\n"));
      expect(log.querySelectorAll(".is-problem")).toHaveLength(6);
      click(filter("reviews"));
      expect(log.textContent).toContain("[자동 검토 승인] npm run build");
      expect(log.textContent).not.toContain("exit");
      click(filter("changes"));
      expect(log.textContent).toBe("[파일 변경 완료] ~ src/app.ts");
      click(filter("all"));
      expect(log.textContent).toBe(original);
      expect(log.scrollTop).toBe(125);
      expect(log.getAttribute("aria-live")).toBe("off");
      expect(activity).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("명령만 보면서 실패를 읽는 동안에는 새 결과를 보류하고 End로 같은 필터의 최신 결과를 보여 준다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client,
      "[read:done] cat · app.ts\n[review:declined] git push\n[command:failed] npm test · exit 1 · 420 ms\n");
    const next = await uploadMockText(client, "[files:done] ~ app.ts\n[command:done] npm test · exit 0 · 250 ms\n");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const commands = ui.container.querySelector<HTMLButtonElement>('[data-activity-filter="commands"]')!;
      expect(commands.textContent).toBe("명령 2");
      expect(commands.getAttribute("aria-controls")).toBe(log.id);
      click(commands);
      expect(log.getAttribute("aria-label")).toBe("실행 기록 · 명령");
      expect(log.textContent).toBe("[파일 읽기 완료] cat · app.ts\n[명령 실패] npm test · exit 1 · 420 ms");
      const context = ui.container.querySelector("[data-activity-context]")!;
      click(context);
      expect(log.textContent).toContain("git push");
      log.focus();
      pressKey(log, "F8");
      expect(log.querySelector("[data-current-issue]")?.textContent).toContain("npm test · exit 1");
      expect(ui.container.querySelector('.mission-activity-issues [role="status"]')?.textContent).toContain("1/1");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(commands.textContent).toBe("명령 2");
      expect(log.textContent).not.toContain("exit 0");
      click(context);
      log.focus();
      pressKey(log, "End");
      expect(commands.getAttribute("aria-pressed")).toBe("true");
      expect(commands.textContent).toBe("명령 3");
      expect(log.textContent).toContain("[명령 완료] npm test · exit 0 · 250 ms");
      expect(log.textContent).not.toContain("git push");
      expect(log.textContent).not.toContain("~ app.ts");
      expect(activity).toHaveBeenCalledTimes(3);
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it("검색과 필터를 함께 적용하고 앞뒤 기록을 펼쳐도 일치한 문제 사이에서만 이동한다", async () => {
    const client = installMockClient();
    const repeated = "[command:failed] npm test · exit 1";
    const body = await uploadMockText(client, [
      repeated, "[review:declined] npm test", "[command:failed] cargo test", repeated, "[command:done] npm test · exit 0",
    ].join("\n"));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      const commands = ui.container.querySelector<HTMLButtonElement>('[data-activity-filter="commands"]')!;
      const position = () => ui.container.querySelector('.mission-activity-issues [role="status"]')?.textContent;
      expect(search.getAttribute("aria-controls")).toBe(log.id);
      click(commands);
      pressKey(log, "F8", { shiftKey: true });
      expect(position()).toContain("3/3");
      search.focus();
      setValue(search, "  NPM   test ");
      expect(commands.textContent).toBe("명령 3");
      expect(ui.container.querySelector(".mission-activity-search [aria-live]")?.textContent).toBe("3건 일치");
      expect(position()).toContain("2/2");
      expect(log.textContent).not.toContain("cargo");
      click(ui.container.querySelector("[data-activity-context]"));
      expect(log.textContent).toContain("cargo");
      expect(log.querySelector("[data-current-issue] strong")).toBe(log.querySelectorAll(".is-problem")[3]);
      pressKey(log, "F8", { shiftKey: true });
      expect(position()).toContain("1/2");
      expect(log.querySelector("[data-current-issue] strong")).toBe(log.querySelectorAll(".is-problem")[0]);
      setValue(search, "exit 99");
      expect(log.textContent).toBe(t("missions.activity.noMatches", { filter: "명령" }));
      expect(position()).toBeUndefined();
      search.focus();
      pressKey(search, "Enter");
      expect(document.activeElement).toBe(search);
      const clear = ui.container.querySelector<HTMLButtonElement>(".mission-activity-search button")!;
      clear.focus();
      click(clear);
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("");
      expect(commands.getAttribute("aria-pressed")).toBe("true");
      expect(commands.textContent).toBe("명령 4");
      expect(activity).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("스크롤이나 문제가 없는 검색 결과도 고정하고 실행 종료 후 End로 같은 검색과 필터의 마지막 출력을 본다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "[command:done] npm test · exit 0\n");
    const next = await uploadMockText(client, "[review:approved] npm run build\n[command:done] npm run build · exit 0\n");
    const last = await uploadMockText(client, "[command:done] cargo test\n[command:done] npm run lint · exit 0\n");
    const offset = String(Number(first.bytes) + Number(next.bytes));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: offset, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: offset, complete: false })
      .mockResolvedValueOnce({ body_ref: last, next_offset: String(Number(offset) + Number(last.bytes)), complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    const status = () => ui.container.querySelector("[data-testid=activity-status]")?.textContent;
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      const commands = ui.container.querySelector<HTMLButtonElement>('[data-activity-filter="commands"]')!;
      click(commands);
      setValue(search, "npm");
      const pin = ui.container.querySelector<HTMLButtonElement>("[data-testid=activity-pin]")!;
      expect(pin.getAttribute("aria-controls")).toBe(log.id);
      pin.focus();
      click(pin);
      expect(document.activeElement).toBe(log);
      expect(status()).toBe(t("missions.detail.activityPinned"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(status()).toBe(t("missions.detail.activityHeld"));
      expect(commands.textContent).toBe("명령 1");
      expect(log.textContent).toBe("[명령 완료] npm test · exit 0");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(status()).toBe(t("missions.detail.activityHeldFinished"));
      expect(log.textContent).not.toContain("lint");
      pressKey(log, "End");
      expect(status()).toBe(t("missions.detail.activityFinished"));
      expect(search.value).toBe("npm");
      expect(commands.getAttribute("aria-pressed")).toBe("true");
      expect(commands.textContent).toBe("명령 3");
      expect(log.textContent).toContain("npm run lint");
      expect(log.textContent).not.toContain("승인");
      expect(log.textContent).not.toContain("cargo");
      expect(ui.container.querySelector("[data-testid=activity-pin], [data-testid=activity-latest]")).toBeNull();
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes, offset, offset]);
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it("기록을 직접 고정하면 문제 선택을 해제하거나 맨 아래로 스크롤해도 고정 해제 전까지 유지한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "[command:failed] cargo test\n[command:done] npm test\n");
    const next = await uploadMockText(client, "[command:done] npm run build\n");
    const offset = String(Number(first.bytes) + Number(next.bytes));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: offset, complete: false })
      .mockResolvedValue({ body_ref: null, next_offset: offset, complete: false });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      click(ui.container.querySelector("[data-testid=activity-pin]"));
      pressKey(log, "F8");
      expect(log.querySelector("[data-current-issue]")?.textContent).toContain("cargo");
      setValue(ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!, "npm");
      expect(log.querySelector("[data-current-issue]")).toBeNull();
      Object.defineProperty(log, "scrollHeight", { configurable: true, value: 800 });
      Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
      log.scrollTop = 600;
      dispatch(log, new Event("scroll"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(log.textContent).toBe("[명령 완료] npm test");
      const latest = ui.container.querySelector<HTMLButtonElement>("[data-testid=activity-latest]")!;
      expect(latest.textContent).toBe(t("missions.detail.activityUnpin"));
      click(latest);
      expect(document.activeElement).toBe(log);
      expect(log.textContent).toContain("npm run build");
      expect(ui.container.querySelector("[data-testid=activity-pin]")).not.toBeNull();
      expect(activity).toHaveBeenCalledTimes(4);
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it("고정 전에 보던 실패는 새 문제에서 제외하고 검색에 일치한 첫 새 발생 건으로 이동한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const failure = "[command:failed] npm test · exit 1\r\n";
    const first = await uploadMockText(client, failure);
    const success = await uploadMockText(client, "[command:done] npm test · exit 0\r\n");
    const next = await uploadMockText(client, "[review:declined] cargo test\r\n" + failure + failure);
    const offset = String(Number(first.bytes) + Number(success.bytes));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: success, next_offset: offset, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: offset, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(offset) + Number(next.bytes)), complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    const shortcut = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=activity-latest-problems]");
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      const problems = ui.container.querySelector<HTMLButtonElement>('[data-activity-filter="problems"]')!;
      click(problems);
      click(ui.container.querySelector("[data-testid=activity-pin]"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(shortcut()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(shortcut()?.textContent).toBe(t("missions.detail.activityNewProblems", { count: 3 }));
      setValue(search, "npm");
      expect(shortcut()?.textContent).toBe(t("missions.detail.activityNewMatchingProblems", { count: 2 }));
      expect(ui.container.querySelector('[data-testid=activity-status][role="status"]')?.textContent)
        .toContain(t("missions.detail.activityNewMatchingProblems", { count: 2 }));
      expect(problems.textContent).toBe("문제 1");
      click(shortcut());
      expect(document.activeElement).toBe(log);
      expect(search.value).toBe("npm");
      expect(problems.textContent).toBe("문제 3");
      expect(log.querySelector("[data-current-issue] strong")).toBe(log.querySelectorAll(".is-problem")[1]);
      expect(shortcut()).toBeNull();
      pressKey(log, "F8");
      expect(log.querySelector("[data-current-issue] strong")).toBe(log.querySelectorAll(".is-problem")[2]);
      expect(activity).toHaveBeenCalledTimes(5);
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it("앞줄이 잘려도 고정 경계에서 나뉜 오류 표식과 새 재시도만 세고 기존 재시도는 제외한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const retry = "[provider error 529, retry 1/10]\r\n";
    const first = await uploadMockText(client, "이전 기록\r\n".repeat(196)
      + "[commandExecution] completed\r\n[reasoning] completed\r\n" + retry + "[command:fail");
    const next = await uploadMockText(client, "ed] npm test\r\n" + retry + "계속\r\n".repeat(80));
    vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      click(ui.container.querySelector("[data-testid=activity-pin]"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      const shortcut = ui.container.querySelector<HTMLButtonElement>("[data-testid=activity-latest-problems]")!;
      expect(shortcut.textContent).toBe(t("missions.detail.activityNewProblems", { count: 2 }));
      click(shortcut);
      expect(ui.container.querySelector("[data-testid=activity-truncated]")).not.toBeNull();
      expect(ui.container.querySelector('[data-activity-filter="problems"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(log.querySelectorAll(".is-problem")).toHaveLength(3);
      expect(log.querySelector("[data-current-issue]")?.textContent).toContain("npm test");
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it("검색어만 바꿀 때 읽던 기록과 보류한 최신 문제를 다시 정규화하지 않고 건수와 바로가기를 갱신한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "[command:failed] npm test · exit 1\n");
    const next = await uploadMockText(client, "[command:failed] cargo test\n[command:failed] npm run build · exit 2\n");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    const fold = vi.spyOn(viewUtils, "foldMissionSearch");
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      expect(fold).not.toHaveBeenCalledWith(expect.stringContaining("exit 1"));
      setValue(search, "npm");
      expect(fold).toHaveBeenCalledWith(expect.stringContaining("exit 1"));
      pressKey(log, "F8");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(log.textContent).not.toContain("build");
      expect(fold).toHaveBeenCalledWith(expect.stringContaining("exit 2"));
      const latest = ui.container.querySelector<HTMLButtonElement>("[data-testid=activity-latest-problems]")!;
      expect(latest.textContent).toBe(t("missions.detail.activityMatchingProblems", { count: 2 }));
      fold.mockClear();
      setValue(search, "NPM  test");
      expect(latest.textContent).toBe(t("missions.detail.activityMatchingProblems", { count: 1 }));
      expect(log.querySelector("[data-current-issue]")?.textContent).toContain("npm test");
      setValue(search, "npm");
      expect(latest.textContent).toBe(t("missions.detail.activityMatchingProblems", { count: 2 }));
      expect(fold).not.toHaveBeenCalledWith(expect.stringContaining("exit "));
      click(latest);
      expect(document.activeElement).toBe(log);
      expect(search.value).toBe("npm");
      expect(log.textContent).toBe("[명령 실패] npm test · exit 1\n[명령 실패] npm run build · exit 2");
      expect(activity).toHaveBeenCalledTimes(3);
    } finally { fold.mockRestore(); ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it("일반 출력도 줄별로 한글 검색하고 조합이 끝난 뒤 Esc로 원래 기록을 복원한다", async () => {
    const client = installMockClient();
    const match = "변경된 파일 경로".normalize("NFD");
    const original = "준비\n" + match + "\n완료\n";
    const body = await uploadMockText(client, original);
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      search.focus();
      setValue(search, "파일");
      expect(log.textContent).toBe(match);
      pressKey(search, "Escape", { isComposing: true });
      expect(search.value).toBe("파일");
      pressKey(search, "Enter");
      expect(document.activeElement).toBe(log);
      pressKey(log, "Escape");
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(log.textContent).toBe(original);
    } finally { ui.unmount(); }
  });

  it("실행 기록의 문제를 양방향으로 순환하고 앞뒤 기록의 다른 문제는 건너뛴다", async () => {
    const client = installMockClient();
    const body = await uploadMockText(client, [
      "준비", "[command:failed] npm test", "[review:declined] git diff", "[command:failed] npm test", "마침",
    ].join("\n"));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const next = ui.container.querySelector<HTMLButtonElement>('[aria-keyshortcuts="F8"]')!;
      const previous = ui.container.querySelector<HTMLButtonElement>('[aria-keyshortcuts="Shift+F8"]')!;
      const selected = () => log.querySelector("[data-current-issue] strong");
      const position = () => ui.container.querySelector('.mission-activity-issues [role="status"]')?.textContent;
      expect(next.getAttribute("aria-controls")).toBe(log.id);
      expect(previous.getAttribute("aria-label")).toBe(t("missions.activity.previousIssue"));
      log.focus();
      pressKey(log, "F8", { ctrlKey: true, shiftKey: true });
      pressKey(log, "F8", { isComposing: true });
      expect(selected()).toBeNull();
      pressKey(log, "F8");
      expect(document.activeElement).toBe(log);
      expect(selected()).toBe(log.querySelectorAll(".is-problem")[0]);
      expect(position()).toContain("1/3");
      pressKey(log, "F8", { shiftKey: true });
      expect(selected()).toBe(log.querySelectorAll(".is-problem")[2]);
      expect(position()).toContain("3/3");
      click(previous);
      expect(position()).toContain("2/3");
      expect(position()).toContain("git diff");
      click(next);
      expect(position()).toContain("3/3");
      click(ui.container.querySelector('[data-activity-filter="reviews"]'));
      expect(selected()).toBeNull();
      click(ui.container.querySelector("[data-activity-context]"));
      expect(log.textContent).toContain("npm test");
      pressKey(log, "F8");
      expect(position()).toContain("1/1");
      expect(selected()?.textContent).toBe("[자동 검토 거절]");
      expect(activity).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("같은 오류가 반복돼도 필터를 바꾸면 선택한 발생 건을 따라가고 앞뒤 기록으로만 남으면 해제한다", async () => {
    const client = installMockClient();
    const repeated = "[review:declined] git diff";
    const body = await uploadMockText(client, [
      "[command:failed] npm test", repeated, "[provider error, retry 2]", repeated, "[files:failed] ~ app.ts",
    ].join("\n"));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = openRunningActivity();
    const select = (key: string) => click(ui.container.querySelector('[data-activity-filter="' + key + '"]'));
    const position = () => ui.container.querySelector('.mission-activity-issues [role="status"]')?.textContent;
    try {
      await flushAsync();
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const selected = () => log.querySelector("[data-current-issue] strong");
      select("reviews");
      pressKey(log, "F8", { shiftKey: true });
      expect(position()).toContain("2/2");
      select("all");
      expect(position()).toContain("4/5");
      expect(selected()).toBe(log.querySelectorAll(".is-problem")[3]);
      expect(log.getAttribute("aria-live")).toBe("off");
      select("problems");
      expect(position()).toContain("4/5");
      select("reviews");
      expect(position()).toContain("2/2");
      pressKey(log, "F8");
      expect(position()).toContain("1/2");
      pressKey(log, "F8");
      click(ui.container.querySelector("[data-activity-context]"));
      select("changes");
      expect(log.textContent).toContain("git diff");
      expect(selected()).toBeNull();
      pressKey(log, "F8");
      expect(position()).toContain("1/1");
      expect(position()).toContain("app.ts");
      expect(activity).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it.each(["본문 일치", "라벨만 일치"])("언어 변경으로 검색 순서가 바뀌어도 다른 문제로 선택이 옮겨가지 않는다 · %s", async mode => {
    const client = installMockClient();
    const repeated = "[review:declined] 검사 실패";
    const body = await uploadMockText(client, ["[command:failed] npm test", repeated, repeated].join("\r\n"));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      const log = ui.container.querySelector("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      const selected = () => log.querySelector("[data-current-issue] strong");
      const position = () => ui.container.querySelector('.mission-activity-issues [role="status"]')?.textContent;
      search.focus();
      setValue(search, "실패");
      pressKey(search, "F8", { shiftKey: mode === "본문 일치" });
      expect(position()).toContain(mode === "본문 일치" ? "3/3" : "1/3");
      act(() => useI18nStore.setState({ language: "en" }));
      expect(document.activeElement).toBe(search);
      expect(log.querySelectorAll(".is-problem")).toHaveLength(2);
      if (mode === "본문 일치") {
        expect(position()).toContain("2/2");
        expect(selected()).toBe(log.querySelectorAll(".is-problem")[1]);
        pressKey(search, "F8");
        expect(position()).toContain("1/2");
      } else {
        expect(selected()).toBeNull();
        expect(position()).toBe(t("missions.activity.filter.problems"));
      }
      act(() => useI18nStore.setState({ language: "ko" }));
      if (mode === "본문 일치") {
        expect(position()).toContain("2/3");
        expect(selected()).toBe(log.querySelectorAll(".is-problem")[1]);
      } else {
        expect(selected()).toBeNull();
        pressKey(search, "F8", { shiftKey: true });
        expect(position()).toContain("3/3");
      }
      expect(activity).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
      client.dispose();
    }
  });

  it("문제 이동 뒤 직접 스크롤한 위치는 상세 탭을 다녀와도 유지하고 다음 이동은 선택한 문제에서 이어 간다", async () => {
    const client = installMockClient();
    const body = await uploadMockText(client, "[command:failed] npm test\n" + "기록\n".repeat(80) + "[command:failed] cargo test");
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const view = (tab: "activity" | "changes") =>
      <RunDetail mission={mission} task={task} detailTab={tab} onDetailTabChange={noop} />;
    const ui = renderUi(view("activity"));
    const log = () => ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
    try {
      await flushAsync();
      pressKey(log(), "F8");
      Object.defineProperty(log(), "scrollHeight", { configurable: true, value: 1600 });
      Object.defineProperty(log(), "clientHeight", { configurable: true, value: 200 });
      log().scrollTop = 320;
      dispatch(log(), new Event("scroll"));
      ui.rerender(view("changes"));
      ui.rerender(view("activity"));
      expect(log().scrollTop).toBe(320);
      expect(log().getAttribute("aria-live")).toBe("off");
      expect(log().querySelector("[data-current-issue]")?.textContent).toContain("npm test");
      pressKey(log(), "F8");
      expect(log().querySelector("[data-current-issue]")?.textContent).toContain("cargo test");
      expect(activity).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("문제를 읽는 동안 새 출력은 보류하고 최신으로 돌아가면 강조와 탐색 위치를 초기화한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "준비\n[command:failed] npm test\n");
    const next = await uploadMockText(client, "[command:blocked] cargo test\n");
    const end = String(Number(first.bytes) + Number(next.bytes));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: end, complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      Object.defineProperty(log, "scrollHeight", { configurable: true, value: 800 });
      Object.defineProperty(log, "clientHeight", { configurable: true, value: 150 });
      log.getBoundingClientRect = () => new DOMRect(0, 100, 300, 150);
      const label = log.querySelector<HTMLElement>(".is-problem")!;
      label.getBoundingClientRect = () => new DOMRect(0, 800, 140, 20);
      pressKey(log, "F8");
      expect(log.scrollTop).toBe(650);
      dispatch(log, new Event("scroll"));
      // 맨 아래의 문제에서 한 줄 위로 읽는 중에는 새 출력이 와도 추적을 재개하지 않는다.
      log.scrollTop = 634;
      dispatch(log, new Event("scroll"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(log.scrollTop).toBe(634);
      expect(log.getAttribute("aria-live")).toBe("off");
      expect(log.querySelector("[data-current-issue]")?.textContent).toContain("npm test");
      expect(log.textContent).not.toContain("cargo test");
      expect(ui.container.querySelector("[data-testid=activity-latest-problems]")?.textContent)
        .toBe(t("missions.detail.activityLatestProblems", { count: 2 }));
      click(ui.container.querySelector("[data-testid=activity-latest]"));
      expect(document.activeElement).toBe(log);
      expect(log.getAttribute("aria-live")).toBe("polite");
      expect(log.textContent).toContain("cargo test");
      expect(log.querySelector("[data-current-issue]")).toBeNull();
      expect(activity).toHaveBeenCalledTimes(3);
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it("스크롤할 수 없는 문제 목록에서도 로그의 End 키로만 보류한 출력을 이어 본다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "[command:failed] npm test\n");
    const next = await uploadMockText(client, "준비\n[command:failed] cargo test\n");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const filter = ui.container.querySelector<HTMLButtonElement>('[data-activity-filter="problems"]')!;
      click(filter);
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      log.focus();
      pressKey(log, "F8");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(ui.container.querySelector("[data-testid=activity-latest]")?.getAttribute("aria-keyshortcuts")).toBe("End");
      filter.focus();
      pressKey(filter, "End");
      log.focus();
      pressKey(log, "End", { shiftKey: true });
      pressKey(log, "End", { isComposing: true });
      expect(log.querySelector("[data-current-issue]")?.textContent).toContain("npm test");
      expect(log.textContent).not.toContain("cargo test");
      pressKey(log, "End");
      expect(document.activeElement).toBe(log);
      expect(log.getAttribute("aria-live")).toBe("polite");
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(log.textContent).toContain("cargo test");
      expect(log.textContent).not.toContain("준비");
      expect(log.querySelector("[data-current-issue]")).toBeNull();
      expect(ui.container.querySelector("[data-testid=activity-latest]")).toBeNull();
      expect(activity).toHaveBeenCalledTimes(3);
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it("필터 앞뒤 두 줄은 겹치는 범위만 합치고 같은 내용의 다른 실패와 생략 구간은 구분한다", async () => {
    const client = installMockClient();
    const failure = "[command:failed] npm test · exit 1";
    const body = await uploadMockText(client, [
      "시작", "준비", "[review:approved] npm test", failure, "재시도", failure, "수정 중",
      "[files:done] ~ app.ts", "중간 단계", "다시 준비", "검증", failure, "마침",
    ].join("\n"));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = openRunningActivity();
    const filter = (name: string) => ui.container.querySelector('[data-activity-filter="' + name + '"]')!;
    try {
      await flushAsync();
      const log = ui.container.querySelector("[data-testid=activity-log]")!;
      const full = log.textContent;
      expect(ui.container.querySelector("[data-activity-context]")).toBeNull();
      click(filter("problems"));
      const compact = log.textContent;
      const toggle = ui.container.querySelector<HTMLButtonElement>("[data-activity-context]")!;
      expect(toggle.getAttribute("aria-controls")).toBe(log.id);
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
      toggle.focus();
      click(toggle);
      expect(document.activeElement).toBe(toggle);
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
      const issue = "[명령 실패] npm test · exit 1";
      expect(log.textContent).toBe([
        "준비", "[자동 검토 승인] npm test", issue, "재시도", issue, "수정 중", "[파일 변경 완료] ~ app.ts",
        t("missions.result.logOmitted"), "다시 준비", "검증", issue, "마침",
      ].join("\n"));
      expect(log.querySelectorAll("[data-activity-match]")).toHaveLength(3);
      expect(filter("problems").textContent).toBe("문제 3");
      click(filter("changes"));
      expect(log.textContent).toBe([issue, "수정 중", "[파일 변경 완료] ~ app.ts", "중간 단계", "다시 준비"].join("\n"));
      expect(log.querySelectorAll("[data-activity-match]")).toHaveLength(1);
      click(filter("reviews"));
      expect(log.textContent).toBe(["시작", "준비", "[자동 검토 승인] npm test", issue, "재시도"].join("\n"));
      click(filter("problems"));
      click(toggle);
      expect(log.textContent).toBe(compact);
      click(filter("all"));
      expect(log.textContent).toBe(full);
      expect(activity).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it.each(["첫 일치 항목", "선택한 문제", "목록 하단"])("앞뒤 기록을 펼치고 접을 때 화면 안의 %s 위치를 유지한다", async mode => {
    const client = installMockClient();
    const body = await uploadMockText(client, "준비\n[command:failed] npm test\n다시 준비\n[command:failed] npm test\n".repeat(50));
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      click(ui.container.querySelector('[data-activity-filter="problems"]'));
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const toggle = ui.container.querySelector<HTMLButtonElement>("[data-activity-context]")!;
      Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => toggle.getAttribute("aria-pressed") === "true" ? 4000 : 2000 });
      Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
      if (mode === "선택한 문제") {
        for (let i = 0; i < 9; i++) pressKey(log, "F8");
      }
      const start = mode === "목록 하단" ? 1625 : 125;
      log.scrollTop = start;
      dispatch(log, new Event("scroll"));
      let measurements = 0;
      const original = HTMLElement.prototype.getBoundingClientRect;
      const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this === log) return new DOMRect(0, 100, 300, 200);
        if (!this.hasAttribute("data-activity-match")) return original.call(this);
        measurements++;
        const index = Array.from(log.querySelectorAll("[data-activity-match]")).indexOf(this);
        const extra = toggle.getAttribute("aria-pressed") === "true" ? (index + 1) * 20 : 0;
        return new DOMRect(0, 100 + index * 20 + extra - log.scrollTop, 100, 20);
      });
      try {
        click(toggle);
        // 기준 항목 앞에 추가된 설명만큼 이동한다. 하단에서도 앞의 81개 결과를 모두 측정하지 않는다.
        const extraLines = mode === "목록 하단" ? 82 : mode === "선택한 문제" ? 9 : 7;
        expect(log.scrollTop).toBe(start + extraLines * 20);
        expect(measurements).toBeLessThanOrEqual(10);
        expect(log.getAttribute("aria-live")).toBe("off");
        measurements = 0;
        click(toggle);
        expect(log.scrollTop).toBe(start);
        expect(measurements).toBeLessThanOrEqual(10);
        expect(log.getAttribute("aria-live")).toBe("off");
      } finally { bounds.mockRestore(); }
    } finally { ui.unmount(); }
  });

  it.each([
    ["위", 250, 10], ["아래", 410, 11],
  ] as const)("긴 설명만 보일 때 앞뒤 기록을 접으면 더 가까운 %s쪽 검색 결과가 보인다", async (_, scrollTop, nearest) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const failure = "[command:failed] npm test\n";
    const body = await uploadMockText(client, failure.repeat(11) + "검사 과정 설명 ".repeat(100) + "\n" + failure.repeat(19));
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      setValue(search, "npm");
      const toggle = ui.container.querySelector<HTMLButtonElement>("[data-activity-context]")!;
      click(toggle);
      Object.defineProperty(log, "clientHeight", { configurable: true, value: 180 });
      Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
      log.scrollTop = scrollTop;
      dispatch(log, new Event("scroll"));
      const original = HTMLElement.prototype.getBoundingClientRect;
      const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this === log) return new DOMRect(0, 100, 300, 180);
        if (!this.hasAttribute("data-activity-match")) return original.call(this);
        const index = Array.from(log.querySelectorAll("[data-activity-match]")).indexOf(this);
        // 11번째 결과와 12번째 결과 사이의 설명이 220~620px을 차지한다.
        const extra = index >= 11 && toggle.getAttribute("aria-pressed") === "true" ? 400 : 0;
        return new DOMRect(0, 100 + index * 20 + extra - log.scrollTop, 300, 20);
      });
      try {
        click(toggle);
        expect(log.textContent).not.toContain("검사 과정 설명");
        expect(log.scrollTop).toBe(nearest * 20 - 60);
        expect(log.getAttribute("aria-live")).toBe("off");
        expect(log.querySelector("[data-current-issue]")).toBeNull();
        expect(search.value).toBe("npm");
      } finally { bounds.mockRestore(); }
    } finally { ui.unmount(); client.dispose(); }
  });

  it("긴 실패 명령의 본문만 보일 때 새 출력이 와도 앞뒤 기록을 펼치고 접으며 읽던 위치를 유지한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "준비\n검사 시작\n[command:failed] npm test " + "src/module/".repeat(100) + " · exit 1\n");
    const next = await uploadMockText(client, "[command:failed] npm run build · exit 2\n");
    vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      setValue(ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!, "npm");
      const toggle = ui.container.querySelector<HTMLButtonElement>("[data-activity-context]")!;
      Object.defineProperty(log, "scrollHeight", { configurable: true, value: 600 });
      Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
      pressKey(log, "F8");
      log.scrollTop = 120;
      dispatch(log, new Event("scroll"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(ui.container.querySelector("[data-testid=activity-status]")?.textContent)
        .toBe(t("missions.detail.activityHeldFinished"));
      expect(log.textContent).not.toContain("npm run build");
      const original = HTMLElement.prototype.getBoundingClientRect;
      const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this === log) return new DOMRect(0, 100, 300, 200);
        if (!this.closest("[data-current-issue]")) return original.call(this);
        // 위의 두 줄이 펼쳐지면 명령 전체가 40px 내려간다. 라벨 20px은 화면 밖에 있다.
        const top = 100 + (toggle.getAttribute("aria-pressed") === "true" ? 40 : 0) - log.scrollTop;
        return new DOMRect(0, top, 300, this.tagName === "STRONG" ? 20 : 600);
      });
      try {
        click(toggle);
        expect(log.scrollTop).toBe(160);
        expect(log.textContent).toContain("검사 시작");
        click(toggle);
        expect(log.scrollTop).toBe(120);
        expect(log.querySelector("[data-current-issue]")?.textContent).toContain("npm test");
        expect(log.textContent).not.toContain("npm run build");
      } finally { bounds.mockRestore(); }
      pressKey(log, "End");
      expect(log.textContent).toContain("npm run build");
      expect(log.querySelector("[data-current-issue]")).toBeNull();
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it.each(["필터", "문제 이동"])("마지막 문제가 표시 범위를 벗어나면 초점과 전체 복귀 동작을 유지한다 · %s", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "[command:blocked] cargo test\n");
    const next = await uploadMockText(client, "작업 계속\n".repeat(200));
    const offset = String(Number(first.bytes) + Number(next.bytes));
    vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: offset, complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector("[data-testid=activity-log]")!;
      const issues = ui.container.querySelector<HTMLButtonElement>('[data-activity-filter="problems"]')!;
      issues.focus();
      click(issues);
      if (mode === "문제 이동") ui.container.querySelector<HTMLButtonElement>('[aria-keyshortcuts="F8"]')!.focus();
      expect(log.textContent).toContain("cargo test");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(ui.container.querySelector(".mission-activity-issues")).toBeNull();
      expect(document.activeElement).toBe(mode === "문제 이동" ? log : issues);
      expect(issues.textContent).toBe("문제 0");
      expect(log.textContent).toBe(t("missions.activity.empty", { filter: "문제" }));
      const toggle = ui.container.querySelector("[data-activity-context]")!;
      expect(toggle.getAttribute("aria-disabled")).toBe("true");
      click(toggle);
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
      click(ui.container.querySelector<HTMLButtonElement>('[data-activity-filter="all"]')!);
      expect(log.textContent).toBe("작업 계속\n".repeat(200));
    } finally {
      ui.unmount();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it.each([
    { count: 200, newline: false },
    { count: 200, newline: true },
    { count: 201, newline: false },
    { count: 201, newline: true },
  ])("활동 기록의 마지막 200줄을 보존한다 (전체 $count줄, 끝 개행 $newline)", async ({ count, newline }) => {
    const client = installMockClient();
    const lines = Array.from({ length: count }, (_, index) => index === 100 ? "" : `기록 ${index + 1}`);
    const body = await uploadMockText(client, lines.join("\n"));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: body, next_offset: body.bytes, complete: !newline });
    if (newline) {
      // 마지막 개행만 다음 페이지에 도착해도 앞의 한 줄을 더 버리지 않는다.
      const end = await uploadMockText(client, "\n");
      activity.mockResolvedValueOnce({ body_ref: end, next_offset: String(Number(body.bytes) + 1), complete: true });
    }
    const ui = openRunningActivity();
    try {
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent)
        .toBe(lines.slice(-200).join("\n") + (newline ? "\n" : ""));
      expect(ui.container.querySelector("[data-testid=activity-truncated]") !== null).toBe(count > 200);
    } finally { ui.unmount(); }
  });

  it.each(["버튼", "맨 아래로 스크롤"])("읽는 중 200줄을 넘으면 화면을 유지하고 최신 출력으로 복귀한다 (%s)", async method => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const lines = Array.from({ length: 200 }, (_, i) => `기록 ${i + 1}\n`);
    const first = await uploadMockText(client, lines.join(""));
    const next = await uploadMockText(client, "기록 201");
    const end = await uploadMockText(client, " 완료\n");
    const offset = Number(first.bytes) + Number(next.bytes);
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(offset), complete: false })
      .mockResolvedValueOnce({ body_ref: end, next_offset: String(offset + Number(end.bytes)), complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
      Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
      log.scrollTop = 100;
      dispatch(log, new Event("scroll"));

      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes, String(offset)]);
      expect(log.textContent).toBe(lines.join(""));
      expect(log.scrollTop).toBe(100);
      expect(log.getAttribute("aria-live")).toBe("off");
      expect(ui.container.querySelector("[data-testid=activity-truncated]")).toBeNull();
      const latest = ui.container.querySelector<HTMLButtonElement>("[data-testid=activity-latest]")!;
      expect(latest.textContent).toBe(t("missions.detail.activityNewOutput"));

      if (method === "버튼") {
        click(latest);
        expect(document.activeElement).toBe(log);
      } else {
        log.scrollTop = 800;
        dispatch(log, new Event("scroll"));
      }
      expect(log.textContent).toBe(lines.slice(1).join("") + "기록 201 완료\n");
      expect(log.scrollTop).toBe(1000);
      expect(log.getAttribute("aria-live")).toBe("polite");
      expect(ui.container.querySelector("[data-testid=activity-latest]")).toBeNull();
      expect(ui.container.querySelector("[data-testid=activity-truncated]")).not.toBeNull();
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it.each(["전체", "문제 필터", "표시 범위 이탈"])(
    "이전 화면을 읽는 중에는 최신 기록의 문제만 별도로 안내한다 · %s", async mode => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const first = await uploadMockText(client, "[files:done] ~ app.ts\n" + "작업 중\n".repeat(199));
      const next = await uploadMockText(client, "[command:failed] npm test · exit 1\n[review.network:declined]\n복구 중\n");
      const end = await uploadMockText(client, "다음 작업\n".repeat(200));
      const offset = String(Number(first.bytes) + Number(next.bytes));
      const expires = mode === "표시 범위 이탈";
      const activity = vi.spyOn(client, "missionActivity")
        .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
        .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
        .mockResolvedValueOnce({ body_ref: next, next_offset: offset, complete: !expires })
        .mockResolvedValueOnce({ body_ref: null, next_offset: offset, complete: false })
        .mockResolvedValueOnce({ body_ref: end, next_offset: String(Number(offset) + Number(end.bytes)), complete: true });
      vi.useFakeTimers();
      const ui = openRunningActivity();
      const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      try {
        await tick(0);
        const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
        const problems = ui.container.querySelector<HTMLButtonElement>('[data-activity-filter="problems"]')!;
        const shortcut = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=activity-latest-problems]");
        Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
        Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
        log.scrollTop = 120;
        dispatch(log, new Event("scroll"));
        if (mode === "문제 필터") click(problems);
        const original = log.textContent;
        const top = log.scrollTop;
        const latest = ui.container.querySelector<HTMLButtonElement>("[data-testid=activity-latest]")!;
        expect(shortcut()).toBeNull();
        await tick(1000);
        expect(log.textContent).toBe(original);
        expect(log.scrollTop).toBe(top);
        expect(log.getAttribute("aria-live")).toBe("off");
        expect(problems.textContent).toBe("문제 0");
        const action = mode === "문제 필터" ? latest : shortcut()!;
        expect(action.textContent).toBe(t("missions.detail.activityLatestProblems", { count: 2 }));
        expect(action.getAttribute("aria-controls")).toBe(log.id);
        if (mode === "문제 필터") expect(shortcut()).toBeNull();
        action.focus();
        if (expires) {
          await tick(1000);
          expect(shortcut()).toBeNull();
          expect(document.activeElement).toBe(latest);
          expect(log.textContent).toBe(original);
          expect(log.scrollTop).toBe(top);
          return;
        }
        click(action);
        expect(document.activeElement).toBe(log);
        expect(log.getAttribute("aria-live")).toBe("polite");
        expect(problems.getAttribute("aria-pressed")).toBe("true");
        expect(problems.textContent).toBe("문제 2");
        expect(log.textContent).toBe("[명령 실패] npm test · exit 1\n[네트워크 접근 검토 거절]");
        expect(ui.container.querySelector(".mission-activity-actions")).toBeNull();
        expect(activity).toHaveBeenCalledTimes(3);
      } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
    },
  );

  it("64KiB 출력 네 페이지에서 마지막 200줄의 빈 줄과 끝 개행을 그대로 표시한다", async () => {
    const client = installMockClient();
    const page = await uploadMockText(client, "log\n".repeat(16384));
    const tail = "end\n".repeat(198) + "\nOK\n";
    const last = await uploadMockText(client, "log\n".repeat(16384 - 199) + tail);
    const activity = vi.spyOn(client, "missionActivity");
    for (let i = 1; i <= 4; i++) {
      activity.mockResolvedValueOnce({ body_ref: i === 4 ? last : page, next_offset: String(i * 65536), complete: i === 4 });
    }
    const ui = openRunningActivity();
    try {
      await flushAsync();
      expect(activity).toHaveBeenCalledTimes(4);
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe(tail);
      expect(ui.container.querySelector("[data-testid=activity-truncated]")).not.toBeNull();
    } finally { ui.unmount(); }
  });

  it("긴 설명이 잘려도 인용한 실패는 최신 문제 수와 문제 필터에서 제외하고 원문 검색은 유지한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const example = "[command:failed] example";
    const prefix = await uploadMockText(client, "설명 속 예시 ");
    const head = await uploadMockText(client, (example + "\n[command:failed] npm test\n").padEnd(65536, "."));
    const filler = await uploadMockText(client, ".".repeat(65536));
    const activity = vi.spyOn(client, "missionActivity");
    let offset = 0;
    // 마지막 페이지가 도착하면 표시 한도에 걸려 설명의 접두어만 사라진다.
    const pages = [prefix, head, filler, filler, filler];
    for (const [index, body] of pages.entries()) {
      offset += Number(body.bytes);
      activity.mockResolvedValueOnce({ body_ref: body, next_offset: String(offset), complete: index === pages.length - 1 });
    }
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      pressKey(log, "F8");
      expect(log.querySelector("[data-current-issue]")?.textContent).toContain("npm test");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(ui.container.querySelector("[data-testid=activity-latest-problems]")?.textContent)
        .toBe(t("missions.detail.activityLatestProblems", { count: 1 }));
      click(ui.container.querySelector("[data-testid=activity-latest]"));
      expect(log.textContent?.startsWith(example + "\n")).toBe(true);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      setValue(search, "example");
      expect(log.textContent).toBe(example);
      setValue(search, "");
      click(ui.container.querySelector('[data-activity-filter="problems"]'));
      expect(log.textContent).toBe("[명령 실패] npm test");
      expect(activity).toHaveBeenCalledTimes(5);
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it("보존 범위가 이동한 뒤 잘린 인용문은 원문 검색에 남기고 다음 줄의 실패만 새 문제로 센다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "작업 중\n".repeat(200));
    const head = await uploadMockText(client, "[command:fai");
    const rest = await uploadMockText(client, "led] example\r\n[command:failed] npm test");
    const offset = Number(first.bytes) + 100 + Number(head.bytes);
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: head, next_offset: String(offset), complete: false })
      .mockResolvedValueOnce({ body_ref: rest, next_offset: String(offset + Number(rest.bytes)), complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      click(ui.container.querySelector("[data-testid=activity-pin]"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(ui.container.querySelector("[data-testid=activity-latest-problems]")?.textContent)
        .toBe(t("missions.detail.activityNewProblems", { count: 1 }));
      click(ui.container.querySelector("[data-testid=activity-latest]"));
      const log = ui.container.querySelector("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      setValue(search, "example");
      expect(log.textContent).toBe("[command:failed] example");
      setValue(search, "");
      click(ui.container.querySelector('[data-activity-filter="problems"]'));
      expect(log.textContent).toBe("[명령 실패] npm test");
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes, String(offset)]);
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it.each([0, 100])("활동 페이지 사이에 빠진 구간만 생략 표시로 구분한다 (누락 %i바이트)", async gap => {
    const client = installMockClient();
    const first = await uploadMockText(client, "검사 ");
    const last = await uploadMockText(client, "완료");
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({
        body_ref: last, next_offset: String(Number(first.bytes) + gap + Number(last.bytes)), complete: true,
      });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes]);
      const separator = gap ? `\n${t("missions.result.logOmitted")}\n` : "";
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe(`검사 ${separator}완료`);
    } finally { ui.unmount(); }
  });

  it.each(["일반 출력", "명령 포함"])("누락 안내만 다시 번역하고 같은 문구의 실제 출력만 검색한다 · %s", async mode => {
    const client = installMockClient();
    const original = t("missions.result.logOmitted");
    const first = await uploadMockText(client, original + "\r\n\r\n");
    const last = await uploadMockText(client, mode === "명령 포함" ? "마침\n[command:failed] npm test" : "마침");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({
        body_ref: last, next_offset: String(Number(first.bytes) + 100 + Number(last.bytes)), complete: true,
      });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      const count = () => ui.container.querySelector(".mission-activity-search [aria-live]")?.textContent;
      expect(log.textContent).toContain(original + "\n\n" + original + "\n마침");
      setValue(search, original);
      expect(count()).toBe(t("missions.activity.matches", { count: 1 }));
      expect(log.textContent).toBe(original);
      click(ui.container.querySelector("[data-activity-context]"));
      expect(log.querySelectorAll("[data-activity-match]")).toHaveLength(1);
      act(() => useI18nStore.setState({ language: "en" }));
      const translated = t("missions.result.logOmitted");
      expect(log.textContent).toBe(original + "\n\n" + translated);
      expect(count()).toBe(t("missions.activity.matches", { count: 1 }));
      setValue(search, translated);
      expect(count()).toBe(t("missions.activity.matches", { count: 0 }));
      expect(log.textContent).toBe(t("missions.activity.noMatches", { filter: t("missions.activity.filter.all") }));
      setValue(search, "");
      expect(log.textContent).toContain(original + "\n\n" + translated + "\n마침");
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes]);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
      client.dispose();
    }
  });

  it.each(["앞", "뒤"])("검색으로 접힌 구간 %s에 누락 구간이 맞닿으면 안내만 한 번 표시한다", async side => {
    const client = installMockClient();
    const notice = t("missions.result.logOmitted");
    // 실제 출력 한 줄도 안내와 같은 문구다. 이 줄은 합치지 않는다.
    const first = await uploadMockText(client, side === "앞" ? `일치 A\n${notice}\n` : "일치 A\n준비\n검사\n숨김\n");
    const last = await uploadMockText(client, side === "앞" ? "숨김\n준비\n검사\n일치 B" : `${notice}\n일치 B`);
    vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({
        body_ref: last, next_offset: String(Number(first.bytes) + 100 + Number(last.bytes)), complete: true,
      });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!, "일치");
      click(ui.container.querySelector("[data-activity-context]"));
      const log = ui.container.querySelector("[data-testid=activity-log]")!;
      const middle = side === "앞" ? [notice, notice, "준비", "검사"] : ["준비", "검사", notice, notice];
      expect(log.textContent).toBe(["일치 A", ...middle, "일치 B"].join("\n"));
      expect(log.querySelectorAll("[data-activity-match]")).toHaveLength(2);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["display limit", "daemon tail"])("알려지지 않은 활동 앞부분이 생략되면 안내한다: %s", async (kind) => {
    const client = installMockClient();
    const text = kind === "display limit"
      ? Array.from({ length: 220 }, (_, index) => `line-${index}`).join("\n")
      : "available activity";
    const body = await uploadMockText(client, text);
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    client.missionActivity = vi.fn(async () => ({
      body_ref: body,
      next_offset: (BigInt(body.bytes) + (kind === "daemon tail" ? 100n : 0n)).toString(),
      complete: true,
    }));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=activity-truncated]")?.textContent).toBe(t("missions.detail.activityTruncated"));
      const log = ui.container.querySelector("[data-testid=activity-log]")?.textContent ?? "";
      if (kind === "display limit") {
        expect(log).not.toContain("line-0\n");
        expect(log).toContain("line-219");
      } else {
        expect(log).toBe(text);
      }
    } finally { ui.unmount(); }
  });

  it("숨겨진 창에서는 조회하지 않고 복귀하면 마지막 위치부터 읽으며, 완료 후에는 다시 조회하지 않는다", async () => {
    const client = installMockClient();
    const first = await uploadMockText(client, "first\n");
    const last = await uploadMockText(client, "last\n");
    const idle = { body_ref: null, next_offset: first.bytes, complete: false };
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce(idle)
      .mockResolvedValueOnce(idle)
      .mockResolvedValueOnce({ body_ref: last, next_offset: "11", complete: true });
    await setWindowHidden(true);
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(activity).not.toHaveBeenCalled();
      await setWindowHidden(false);
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("first\n");
      const status = () => ui.container.querySelector('[data-testid=activity-status][role="status"]')?.textContent;
      expect(status()).toBe(t("missions.detail.activityUpdating"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(activity).toHaveBeenCalledTimes(3);
      await setWindowHidden(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(activity).toHaveBeenCalledTimes(3);
      await setWindowHidden(false);
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes, first.bytes]);
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("first\nlast\n");
      expect(status()).toBe(t("missions.detail.activityFinished"));
      expect(ui.container.textContent).not.toContain(t("missions.detail.activityUpdating"));
      await setWindowHidden(true);
      await setWindowHidden(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(activity).toHaveBeenCalledTimes(4);
    } finally {
      ui.unmount();
      Reflect.deleteProperty(document, "hidden");
      vi.useRealTimers();
    }
  });

  it.each(["다음 조회 대기", "응답 대기"])("상세 화면 이탈 시 로그 타이머와 창 이벤트를 정리하고 조회를 재개하지 않는다 (%s)", async phase => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const body = await uploadMockText(client, "late output");
    const read = vi.spyOn(client, "artifactRead");
    let finish!: (page: MissionActivityResult) => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    vi.useFakeTimers();
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const ui = openRunningActivity();
    try {
      const listener = add.mock.calls.find(([type]) => type === "visibilitychange")?.[1];
      expect(listener).toBeDefined();
      if (phase === "다음 조회 대기") {
        await act(async () => finish({ body_ref: null, next_offset: "0", complete: false }));
        expect(vi.getTimerCount()).toBeGreaterThan(0);
      }
      ui.unmount();
      expect(remove).toHaveBeenCalledWith("visibilitychange", listener);
      expect(vi.getTimerCount()).toBe(0);
      if (phase === "응답 대기") {
        await act(async () => finish({ body_ref: body, next_offset: body.bytes, complete: false }));
      }
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(5000);
      expect(activity).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      if (ui.container.isConnected) ui.unmount();
      add.mockRestore();
      remove.mockRestore();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("조회 도중 창이 여러 번 전환되어도 요청을 겹치지 않고 숨겨지면 다음 페이지를 기다린다", async () => {
    const client = installMockClient();
    const first = await uploadMockText(client, "buffered\n");
    let finish!: (page: MissionActivityResult) => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: true });
    const ui = openRunningActivity();
    try {
      await setWindowHidden(true);
      await setWindowHidden(false);
      await setWindowHidden(true);
      expect(activity).toHaveBeenCalledTimes(1);
      await act(async () => { finish({ body_ref: first, next_offset: first.bytes, complete: false }); });
      expect(activity).toHaveBeenCalledTimes(1);
      await setWindowHidden(false);
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes]);
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("buffered\n");
    } finally {
      ui.unmount();
      Reflect.deleteProperty(document, "hidden");
    }
  });

  it("응답 전에 상세 탭을 여러 번 오가도 같은 페이지를 한 번만 요청하고 이어 읽는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "첫 출력\n");
    let finish!: (page: MissionActivityResult) => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ body_ref: null, next_offset: first.bytes, complete: true });
    const ui = openRunningActivity();
    try {
      for (let i = 0; i < 2; i++) {
        ui.switchTab("changes");
        ui.switchTab("activity");
      }
      expect(activity).toHaveBeenCalledTimes(1);
      await act(async () => finish({ body_ref: first, next_offset: first.bytes, complete: false }));
      expect(activity.mock.calls.map(([params]) => params.after_offset)).toEqual(["0", first.bytes]);
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("첫 출력\n");
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it.each(["다음 페이지", "마지막 페이지", "본문 수신 중", "출력 없이 종료", "출력 대기"])(
    "다른 탭에서 도착한 실행 기록을 복귀 시 한 번만 반영한다 · %s", async mode => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const first = await uploadMockText(client, "첫 출력\n");
      const next = await uploadMockText(client, "새 출력\n");
      const hasBody = mode !== "출력 없이 종료" && mode !== "출력 대기";
      const complete = mode !== "다음 페이지" && mode !== "출력 대기";
      const offset = hasBody ? first.bytes : "0";
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const activity = vi.spyOn(client, "missionActivity")
        .mockImplementationOnce(async () => {
          if (mode !== "본문 수신 중") await pending;
          return { body_ref: hasBody ? first : null, next_offset: offset, complete };
        })
        .mockResolvedValue({ body_ref: next, next_offset: String(Number(offset) + Number(next.bytes)), complete: true });
      const read = client.artifactRead.bind(client);
      const artifacts = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
        if (params.artifact_id === first.id) await pending;
        return read(params);
      });
      const firstReads = () => artifacts.mock.calls.filter(([p]) => p.artifact_id === first.id).length;
      const ui = openRunningActivity();
      try {
        await flushAsync();
        ui.switchTab("changes");
        release();
        await flushAsync();
        expect(activity).toHaveBeenCalledOnce();
        expect(firstReads()).toBe(mode === "본문 수신 중" ? 1 : 0);
        ui.switchTab("activity");
        await flushAsync();
        expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(complete ? ["0"] : ["0", offset]);
        expect(firstReads()).toBe(hasBody ? 1 : 0);
        const expected = (hasBody ? "첫 출력\n" : "") + (complete ? "" : "새 출력\n");
        expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent ?? "").toBe(expected);
        expect(ui.container.textContent).toContain(t(expected ? "missions.detail.activityFinished" : "missions.detail.activityFinishedEmpty"));
      } finally {
        ui.unmount();
        release();
        client.dispose();
      }
    },
  );

  it.each(["응답 대기 중", "응답 수신 후"])("다른 탭에서 재연결되면 복귀 시 새로 조회하고 이전 연결의 응답을 버린다 · %s", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const connection = useMissionConnectionStore.getState();
    const old = await uploadMockText(client, "이전 연결");
    const fresh = await uploadMockText(client, "재연결");
    const read = vi.spyOn(client, "artifactRead");
    let finish!: (page: MissionActivityResult) => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ body_ref: fresh, next_offset: fresh.bytes, complete: true });
    const ui = openRunningActivity();
    try {
      ui.switchTab("changes");
      const oldPage = { body_ref: old, next_offset: old.bytes, complete: true };
      if (mode === "응답 수신 후") await act(async () => finish(oldPage));
      act(() => useMissionConnectionStore.setState({ reconnects: connection.reconnects + 1 }));
      expect(activity).toHaveBeenCalledTimes(1);
      ui.switchTab("activity");
      await flushAsync();
      expect(activity).toHaveBeenCalledTimes(2);
      if (mode === "응답 대기 중") await act(async () => finish(oldPage));
      expect(read.mock.calls.some(([params]) => params.artifact_id === old.id)).toBe(false);
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("재연결");
    } finally {
      ui.unmount();
      useMissionConnectionStore.setState(connection);
      client.dispose();
    }
  });

  it("상세 탭 전환으로 자동 재시도 대기 시간이 짧아지거나 한도가 초기화되지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const activity = vi.spyOn(client, "missionActivity").mockRejectedValue(new RpcClientError("BUSY", "busy", true));
    vi.useFakeTimers();
    const ui = openRunningActivity();
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      const away = 400;
      for (const [index, delay] of [1000, 2000].entries()) {
        ui.switchTab("changes");
        await tick(away);
        ui.switchTab("activity");
        expect(ui.container.querySelector("[data-testid=activity-retrying]")).not.toBeNull();
        await tick(delay - away - 1);
        expect(activity).toHaveBeenCalledTimes(index + 1);
        await tick(1);
        expect(activity).toHaveBeenCalledTimes(index + 2);
      }
      expect(ui.container.querySelector('[role="alert"]')?.textContent)
        .toContain(t("missions.detail.activityRetriesFailed", { count: 2 }));
      ui.switchTab("changes");
      ui.switchTab("activity");
      await tick(5000);
      expect(activity).toHaveBeenCalledTimes(3);
      expect(ui.container.querySelector('[role="alert"]')?.textContent)
        .toContain(t("missions.detail.activityRetriesFailed", { count: 2 }));
      activity.mockResolvedValueOnce({ body_ref: null, next_offset: "0", complete: true });
      click(ui.container.querySelector("#mission-detail-panel-activity button[aria-describedby]"));
      await tick(0);
      expect(activity).toHaveBeenCalledTimes(4);
      expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent)
        .toBe(t("missions.detail.activityFinishedEmpty"));
    } finally {
      ui.unmount();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it.each(["BUSY", "POLICY_DENIED"] as const)("다른 상세 탭에서 도착한 조회 실패도 복귀 시 재시도 조건을 지킨다 · %s", async code => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    let reject!: (error: RpcClientError) => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      ui.switchTab("changes");
      await act(async () => reject(new RpcClientError(code, "private server message", true)));
      await tick(400);
      ui.switchTab("activity");
      await tick(599);
      expect(activity).toHaveBeenCalledOnce();
      if (code === "BUSY") {
        expect(ui.container.querySelector("[data-testid=activity-retrying]")?.textContent)
          .toBe(t("missions.fleet.activityRetry"));
        await tick(1);
      } else {
        await tick(5000);
        expect(activity).toHaveBeenCalledOnce();
        const panel = ui.container.querySelector("#mission-detail-panel-activity")!;
        expect(panel.querySelector('[role="alert"]')?.textContent).toContain(t("missions.error.code.policyDenied"));
        expect(panel.textContent).not.toContain("private server message");
        click(panel.querySelector("button[aria-describedby]"));
        await tick(0);
      }
      expect(activity).toHaveBeenCalledTimes(2);
      expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent)
        .toBe(t("missions.detail.activityFinishedEmpty"));
    } finally {
      ui.unmount();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("마지막 본문을 읽는 동안 실행 종료를 알리고 일시적 실패 시 1초와 2초 뒤에 이어 읽는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "검사 시작\n");
    const next = await uploadMockText(client, "검사 완료\n");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValue({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: true });
    const read = client.artifactRead.bind(client);
    let attempts = 0;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === next.id && ++attempts <= 2) {
        await pending;
        throw new RpcClientError("STORAGE_UNAVAILABLE", "temporarily unavailable", true);
      }
      return read(params);
    });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      expect(log.textContent).toBe("검사 시작\n");
      expect(ui.container.querySelector('[data-testid=activity-loading][role="status"]')?.textContent)
        .toBe(t("missions.fleet.activityFinalLoading"));
      expect(ui.container.querySelector("[data-testid=activity-status]")).toBeNull();
      release();
      await tick(0);
      expect(ui.container.querySelector('[data-testid=activity-retrying][role="status"]')?.textContent)
        .toBe(t("missions.fleet.activityFinalRetry"));
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      await tick(400);
      await setWindowHidden(true);
      await setWindowHidden(false);
      await tick(599);
      expect(attempts).toBe(1);
      await tick(1);
      expect(attempts).toBe(2);
      await tick(1999);
      expect(attempts).toBe(2);
      expect(log.textContent).toBe("검사 시작\n");
      await tick(1);
      expect(attempts).toBe(3);
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes, first.bytes]);
      expect(log.textContent).toBe("검사 시작\n검사 완료\n");
      expect(ui.container.querySelector("[data-testid=activity-retrying]")).toBeNull();
      expect(ui.container.querySelector("[data-testid=activity-status]")?.textContent).toBe(t("missions.detail.activityFinished"));
    } finally {
      ui.unmount();
      release();
      Reflect.deleteProperty(document, "hidden");
      vi.useRealTimers();
      client.dispose();
    }
  });

  it.each([
    { code: "BUSY", retryable: true, calls: 3, reason: "missions.error.code.busy" },
    { code: "BUSY", retryable: false, calls: 1, reason: "missions.error.code.busy" },
    { code: "POLICY_DENIED", retryable: true, calls: 1, reason: "missions.error.code.policyDenied" },
    { code: "STORAGE_UNAVAILABLE", retryable: true, calls: 3, reason: "missions.error.code.storageUnavailable" },
    { code: "DAEMON_UNAVAILABLE", retryable: true, calls: 3, reason: "missions.error.code.connection" },
  ] as const)("조회 실패 후 자동 재시도 한도와 원인을 표시하고 수동 새로고침을 제공한다 · $code / $retryable", async ({ code, retryable, calls, reason }) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const activity = vi.spyOn(client, "missionActivity").mockRejectedValue(new RpcClientError(code, "private server message", retryable));
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(activity).toHaveBeenCalledTimes(calls);
      const panel = ui.container.querySelector("#mission-detail-panel-activity")!;
      const alert = panel.querySelector('[role="alert"]')!;
      const expected = () => [t("missions.detail.activityError"), t(reason),
        calls > 1 ? t("missions.detail.activityRetriesFailed", { count: calls - 1 }) : ""].filter(Boolean).join(" ");
      expect(alert.textContent).toBe(expected());
      expect(panel.textContent).not.toContain("private server message");
      expect(panel.querySelector("[data-testid=activity-retrying]")).toBeNull();
      const refresh = panel.querySelector("button")!;
      expect(refresh.textContent).toBe(t("missions.detail.activityRefresh"));
      expect(alert.id).toBeTruthy();
      expect(refresh.getAttribute("aria-describedby")).toBe(alert.id);
      act(() => useI18nStore.setState({ language: "en" }));
      expect(alert.textContent).toBe(expected());
      expect(activity).toHaveBeenCalledTimes(calls);
      activity.mockResolvedValueOnce({ body_ref: null, next_offset: "0", complete: true });
      click(refresh);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(activity).toHaveBeenCalledTimes(calls + 1);
      expect(panel.textContent).toContain(t("missions.detail.activityFinishedEmpty"));
      expect(panel.querySelector('[role="alert"]')).toBeNull();
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
      vi.useRealTimers();
      client.dispose();
    }
  });

  it.each([true, false])("만료된 로그 본문은 마지막 위치에서 한 번만 다시 조회한다 (복구 %s)", async restored => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "준비\n");
    const stale = await uploadMockText(client, "완료\n");
    const fresh = await uploadMockText(client, "완료\n");
    const end = String(Number(first.bytes) + Number(stale.bytes));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: stale, next_offset: end, complete: true })
      .mockResolvedValue({ body_ref: restored ? fresh : stale, next_offset: end, complete: true });
    const read = client.artifactRead.bind(client);
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === stale.id) throw new RpcClientError("CONTENT_EXPIRED", "expired", false);
      return read(params);
    });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(ui.container.querySelector("[data-testid=activity-retrying]")).not.toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes]);
      const panel = ui.container.querySelector("#mission-detail-panel-activity")!;
      expect(panel.querySelector("[data-testid=activity-log]")?.textContent).toBe(restored ? "준비\n완료\n" : "준비\n");
      if (restored) expect(panel.querySelector('[role="alert"]')).toBeNull();
      else {
        expect(panel.querySelector('[role="alert"]')?.textContent).toContain(t("missions.detail.activityBodyMissing"));
        expect(panel.querySelector("button[aria-describedby]")).not.toBeNull();
      }
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it.each(["page", "body"])("같은 NOT_FOUND도 실행 조회와 본문 조회를 구분하고 기존 기록을 유지한다 · %s", async stage => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "준비\n");
    const next = await uploadMockText(client, "완료\n");
    const missing = new RpcClientError("NOT_FOUND", "private server message");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false });
    if (stage === "page") activity.mockRejectedValueOnce(missing);
    activity.mockResolvedValue({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: true });
    const read = client.artifactRead.bind(client);
    let failBody = stage === "body";
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (failBody && params.artifact_id === next.id) {
        failBody = false;
        throw missing;
      }
      return read(params);
    });
    const ui = openRunningActivity();
    try {
      await flushAsync();
      const panel = ui.container.querySelector("#mission-detail-panel-activity")!;
      const log = panel.querySelector("[data-testid=activity-log]")!;
      expect(log.textContent).toBe("준비\n");
      expect(panel.querySelector('[role="alert"]')?.textContent)
        .toBe(t(stage === "page" ? "missions.detail.activityMissing" : "missions.detail.activityBodyMissing"));
      expect(panel.textContent).not.toContain("private server message");
      click(panel.querySelector("button[aria-describedby]"));
      await flushAsync();
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes]);
      expect(log.textContent).toBe("준비\n완료\n");
      expect(panel.querySelector('[role="alert"]')).toBeNull();
    } finally { ui.unmount(); client.dispose(); }
  });

  it("실행 기록 재시도 대기 중 연결이 끊기면 타이머를 취소하고 복구 때 한 번만 다시 읽는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const connection = useMissionConnectionStore.getState();
    const activity = vi.spyOn(client, "missionActivity")
      .mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "busy", true))
      .mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
    applyConnection("connected", 1);
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(ui.container.querySelector("[data-testid=activity-retrying]")).not.toBeNull();
      act(() => applyConnection("disconnected", 1));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(activity).toHaveBeenCalledTimes(1);
      expect(ui.container.querySelector("[data-testid=activity-offline]")).not.toBeNull();
      act(() => applyConnection("connected", 1));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(activity).toHaveBeenCalledTimes(2);
      expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent).toBe(t("missions.detail.activityFinishedEmpty"));
    } finally {
      ui.unmount();
      useMissionConnectionStore.setState(connection);
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("데몬이 활동 위치를 거부하면 재조회 중 기존 로그를 유지하고 복원한 로그로 교체한다", async () => {
    const client = installMockClient();
    const first = await uploadMockText(client, "오래된 출력");
    const fresh = await uploadMockText(client, "새 출력");
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    let finish!: (page: MissionActivityResult) => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "activity offset is outside the available stream or splits a character"))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    const log = () => ui.container.querySelector("[data-testid=activity-log]")?.textContent;
    try {
      await flushAsync();
      const panel = ui.container.querySelector("#mission-detail-panel-activity")!;
      expect(panel.querySelector('[role="alert"]')?.textContent).toBe(t("missions.detail.activityOffsetError"));
      const output = panel.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      Object.defineProperty(output, "scrollHeight", { configurable: true, value: 1000 });
      output.scrollTop = 100;
      dispatch(output, new Event("scroll"));
      click([...panel.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.activityRefresh"))!);
      await flushAsync();
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, "0"]);
      expect(panel.querySelector('[role="status"]')?.textContent).toBe(t("missions.detail.activityLoading"));
      expect(log()).toBe("오래된 출력");
      expect(output.scrollTop).toBe(100);
      expect(output.getAttribute("aria-live")).toBe("off");
      await act(async () => finish({ body_ref: fresh, next_offset: fresh.bytes, complete: true }));
      await flushAsync();
      expect(log()).toBe("새 출력");
      expect(output.scrollTop).toBe(1000);
      expect(output.getAttribute("aria-live")).toBe("polite");
      expect(panel.querySelector('[role="alert"], [data-testid=activity-loading]')).toBeNull();
    } finally { ui.unmount(); }
  });

  it("다음 페이지 조회가 실패해도 읽던 로그를 유지하고 마지막 위치부터 이어 받는다", async () => {
    const client = installMockClient();
    const first = await uploadMockText(client, "first\n");
    const second = await uploadMockText(client, "second\n");
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    let resume!: (page: MissionActivityResult) => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockRejectedValueOnce(new Error("disconnected"))
      .mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]");
      expect(log?.textContent).toBe("first\n");
      const streamError = [...ui.container.querySelectorAll("p")]
        .find(node => node.textContent === t("missions.detail.activityError"));
      expect(streamError?.getAttribute("role")).toBe("alert");
      expect(ui.container.querySelector("[data-testid=activity-status]")).toBeNull();
      Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
      log!.scrollTop = 100;
      dispatch(log!, new Event("scroll"));
      const retry = [...ui.container.querySelectorAll("button")]
        .find(button => button.textContent === t("missions.detail.activityRefresh"))!;
      // 로딩 표시로 버튼이 교체되기 전에 두 번 눌러도 같은 위치에서 한 번만 읽는다.
      act(() => {
        retry.click();
        retry.click();
      });
      await flushAsync();
      expect(activity.mock.calls.map(([params]) => params.after_offset)).toEqual(["0", first.bytes, first.bytes]);
      const loading = () => ui.container.querySelector("[data-testid=activity-loading]");
      expect(loading()?.getAttribute("role")).toBe("status");
      expect(loading()?.textContent).toBe(t("missions.detail.activityLoading"));
      expect(ui.container.querySelector("[data-testid=activity-status]")).toBeNull();
      expect(ui.container.textContent).not.toContain(t("missions.detail.activityError"));
      expect(log?.textContent).toBe("first\n");
      expect(log?.scrollTop).toBe(100);

      await act(async () => resume({ body_ref: second, next_offset: "13", complete: true }));
      await flushAsync();
      expect(loading()).toBeNull();
      expect(ui.container.querySelector("[data-testid=activity-log]")).toBe(log);
      expect(log?.textContent).toBe("first\nsecond\n");
      expect(ui.container.querySelector("[data-testid=activity-status]")?.textContent).toBe(t("missions.detail.activityFinished"));
      expect(log?.scrollTop).toBe(100);
      expect(log?.getAttribute("aria-live")).toBe("off");
      expect(ui.container.textContent).not.toContain(t("missions.detail.activityError"));
    } finally {
      ui.unmount();
    }
  });

  it("오프라인에서 상세를 열면 복구를 기다리고 완료된 기록은 재접속해도 다시 조회하지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const body = await uploadMockText(client, "마지막 출력");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const connection = useMissionConnectionStore.getState();
    applyConnection("disconnected", 1);
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await setWindowHidden(true);
      await setWindowHidden(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(activity).not.toHaveBeenCalled();
      expect(ui.container.querySelector('[data-testid=activity-offline][role="status"]')?.textContent)
        .toBe(t("missions.detail.activityOffline"));
      expect(ui.container.querySelector("[data-testid=activity-loading], [data-testid=activity-empty]")).toBeNull();
      act(() => applyConnection("connected", 1));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("마지막 출력");
      act(() => applyConnection("disconnected", 1));
      expect(ui.container.querySelector("[data-testid=activity-offline]")).toBeNull();
      expect(ui.container.querySelector("[data-testid=activity-status]")?.textContent).toBe(t("missions.detail.activityFinished"));
      act(() => applyConnection("connected", 2));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(activity).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      Reflect.deleteProperty(document, "hidden");
      useMissionConnectionStore.setState(connection);
      vi.useRealTimers();
      client.dispose();
    }
  });

  it.each([false, true])("오프라인으로 새로고침 버튼이 사라지면 탭 또는 기록 영역에 초점을 돌린다 · 상위 잠금 %s", async guarded => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const activity = vi.spyOn(client, "missionActivity")
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ body_ref: null, next_offset: "0", complete: true });
    const connection = useMissionConnectionStore.getState();
    applyConnection("connected", 1);
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const view = (offline: boolean) => <fieldset disabled={guarded && offline}>
      <RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />
    </fieldset>;
    const ui = renderUi(view(false));
    try {
      await flushAsync();
      const panel = ui.container.querySelector("#mission-detail-panel-activity")!;
      const refresh = panel.querySelector<HTMLButtonElement>("button")!;
      expect(refresh.textContent).toBe(t("missions.detail.activityRefresh"));
      refresh.focus();
      ui.rerender(view(true));
      act(() => applyConnection("disconnected", 1));
      expect(panel.querySelector("button, [role=alert]")).toBeNull();
      expect(document.activeElement).toBe(guarded ? panel : ui.container.querySelector("[data-testid=detail-tab-activity]"));
      ui.rerender(view(false));
      act(() => applyConnection("connected", 1));
      await flushAsync();
      expect(activity).toHaveBeenCalledTimes(2);
      expect(panel.textContent).toContain(t("missions.detail.activityFinishedEmpty"));
    } finally {
      ui.unmount();
      useMissionConnectionStore.setState(connection);
      client.dispose();
    }
  });

  it.each(["연결 복구", "같은 클라이언트 재등록"])("%s 시 이전 응답을 버리고 고정한 검색 결과와 읽은 위치를 유지한다", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await uploadMockText(client, "[command:done] npm test\n");
    const late = await uploadMockText(client, "[command:failed] npm old\n");
    const fresh = await uploadMockText(client, "[command:done] npm build\n");
    const reads = vi.spyOn(client, "artifactRead");
    let resolveOld!: (page: MissionActivityResult) => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ body_ref: fresh, next_offset: String(Number(first.bytes) + Number(fresh.bytes)), complete: true });
    const connection = useMissionConnectionStore.getState();
    applyConnection("connected", 1);
    vi.useFakeTimers();
    const ui = openRunningActivity();
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-activity-search input")!;
      setValue(search, "npm");
      click(ui.container.querySelector("[data-testid=activity-pin]"));
      await tick(1000);
      expect(activity).toHaveBeenCalledTimes(3);
      if (mode === "연결 복구") {
        act(() => applyConnection("disconnected", 1));
        expect(ui.container.querySelector("[data-testid=activity-offline]")).not.toBeNull();
        expect(ui.container.querySelector("[data-testid=activity-status]")).toBeNull();
        expect(log.textContent).toBe("[명령 완료] npm test");
      } else {
        act(() => { setMissionClient(null); setMissionClient(client); });
      }
      resolveOld({ body_ref: late, next_offset: String(Number(first.bytes) + Number(late.bytes)), complete: true });
      await tick(3000);
      expect(reads.mock.calls.some(([p]) => p.artifact_id === late.id)).toBe(false);
      if (mode === "연결 복구") {
        expect(activity).toHaveBeenCalledTimes(3);
        act(() => applyConnection("connected", 1));
        await tick(0);
      }
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes, first.bytes]);
      expect(ui.container.querySelector("[data-testid=activity-offline]")).toBeNull();
      expect(ui.container.querySelector("[data-testid=activity-log]")).toBe(log);
      expect(log.textContent).toBe("[명령 완료] npm test");
      expect(search.value).toBe("npm");
      expect(ui.container.querySelector("[data-testid=activity-status]")?.textContent).toBe(t("missions.detail.activityHeldFinished"));
      pressKey(log, "End");
      expect(log.textContent).toBe("[명령 완료] npm test\n[명령 완료] npm build");
    } finally {
      ui.unmount();
      useMissionConnectionStore.setState(connection);
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("연결이 끊긴 상태에서 다른 상세 탭을 다녀와도 로그와 읽던 위치를 유지하고 재연결 시 이어 읽는다", async () => {
    const client = installMockClient();
    const lines = "시작\n".repeat(80);
    const first = await uploadMockText(client, lines);
    const next = await uploadMockText(client, "완료\n");
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: null, next_offset: first.bytes, complete: false })
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: true });
    const view = (tab: "activity" | "changes") =>
      <RunDetail mission={mission} task={task} detailTab={tab} onDetailTabChange={noop} />;
    const connection = useMissionConnectionStore.getState();
    const ui = renderUi(view("activity"));
    const log = () => ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
    try {
      await flushAsync();
      expect(log().textContent).toBe(lines);
      const updating = t("missions.detail.activityUpdating");
      expect(ui.container.textContent).toContain(updating);
      ui.rerender(view("changes"));
      expect(ui.container.textContent).not.toContain(updating);
      ui.rerender(view("activity"));
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.detail.activityError"));
      expect(ui.container.textContent).not.toContain(updating);
      Object.defineProperty(log(), "scrollHeight", { configurable: true, value: 1600 });
      Object.defineProperty(log(), "clientHeight", { configurable: true, value: 200 });
      log().scrollTop = 320;
      dispatch(log(), new Event("scroll"));
      log().scrollTop = 180;
      dispatch(log(), new Event("scroll"));
      ui.rerender(view("changes"));
      await flushAsync();
      expect(activity).toHaveBeenCalledTimes(3);
      ui.rerender(view("activity"));
      await flushAsync();
      expect(activity).toHaveBeenCalledTimes(4);
      expect(log().textContent).toBe(lines);
      expect(log().scrollTop).toBe(180);
      expect(ui.container.querySelector("[data-testid=activity-latest]")).not.toBeNull();
      expect(ui.container.textContent).toContain(t("missions.detail.activityError"));
      act(() => useMissionConnectionStore.setState({ reconnects: connection.reconnects + 1 }));
      await flushAsync();
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes, first.bytes, first.bytes]);
      expect(log().textContent).toBe(lines + "완료\n");
      expect(log().scrollTop).toBe(180);
      expect(ui.container.textContent).not.toContain(t("missions.detail.activityError"));
    } finally {
      ui.unmount();
      useMissionConnectionStore.setState(connection);
    }
  });

  it("다른 실행으로 전환하면 처음부터 읽고 이전 실행의 늦은 응답을 버린다", async () => {
    const client = installMockClient();
    const oldBody = await uploadMockText(client, "old log");
    const newBody = await uploadMockText(client, "new log");
    const mission = fakeMission();
    const firstTask = fakeTask(mission.id, "running");
    const nextTask = fakeTask(mission.id, "running");
    const firstRun = fakeRun(mission.id, firstTask, "running");
    const nextRun = fakeRun(mission.id, nextTask, "running");
    seedStore({ missions: [mission], tasks: [firstTask, nextTask], runs: [firstRun, nextRun] });
    let finishOld!: (value: MissionActivityResult) => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: oldBody, next_offset: oldBody.bytes, complete: false })
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockResolvedValueOnce({ body_ref: newBody, next_offset: newBody.bytes, complete: true });
    const view = (task: typeof firstTask) => <RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />;
    const ui = renderUi(view(firstTask));
    try {
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("old log");
      ui.rerender(view(nextTask));
      await act(async () => finishOld({ body_ref: oldBody, next_offset: "14", complete: true }));
      await flushAsync();
      expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([
        [firstRun.id, "0"], [firstRun.id, oldBody.bytes], [nextRun.id, "0"],
      ]);
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("new log");
    } finally {
      ui.unmount();
    }
  });

  it("불러오는 중과 활동 없음, 실행 전 상태를 구분한다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    let resolve!: (page: MissionActivityResult) => void;
    client.missionActivity = vi.fn(() => new Promise<MissionActivityResult>((done) => { resolve = done; }));
    let ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=activity-loading]")?.textContent).toBe(t("missions.detail.activityLoading"));
    await act(async () => {
      resolve({ body_ref: null, next_offset: "0", complete: false });
    });
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=activity-loading]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent).toBe(t("missions.detail.activityEmpty"));
    ui.unmount();

    const idle = fakeTask(mission.id, "ready");
    seedStore({ tasks: [idle] });
    ui = renderUi(<RunDetail mission={mission} task={idle} detailTab="activity" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent).toBe(t("missions.detail.activityNoRun"));
    ui.unmount();
  });

  it.each(["succeeded", "failed", "cancelled"] as const)("%s 실행 기록을 열면 종료 상태와 마지막 출력 수신 안내를 함께 표시한다", async state => {
    const client = installMockClient();
    const body = await uploadMockText(client, "마지막 출력");
    const mission = fakeMission();
    const task = fakeTask(mission.id, state);
    const run = fakeRun(mission.id, task, state, { ended_at: "2026-09-13T02:00:00.000Z" });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=detail-run-state]")?.textContent).toBe(t(`missions.runState.${state}`));
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("마지막 출력");
      expect(ui.container.querySelector('[data-testid=activity-status][role="status"]')?.textContent).toBe(t("missions.detail.activityFinished"));
    } finally {
      ui.unmount();
    }
  });

  it("출력 없이 종료되면 활동 대기 안내를 종료 안내로 바꾸고 조회를 멈춘다", async () => {
    const client = installMockClient();
    const empty = { body_ref: null, next_offset: "0" };
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ ...empty, complete: false })
      .mockResolvedValue({ ...empty, complete: true });
    vi.useFakeTimers();
    const ui = openRunningActivity();
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const notice = () => ui.container.querySelector("[data-testid=activity-empty]")?.textContent;
      expect(notice()).toBe(t("missions.detail.activityEmpty"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(notice()).toBe(t("missions.detail.activityFinishedEmpty"));
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(activity).toHaveBeenCalledTimes(2);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("새 출력을 따라가다 사용자가 위로 스크롤하면 멈추고 최신으로 버튼을 보여 준다", async () => {
    const client = installMockClient();
    const body = await uploadMockText(client, "line 1\nline 2\n");
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    client.missionActivity = vi.fn(async () => ({ body_ref: body, next_offset: body.bytes, complete: true }));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    await flushAsync();
    const log = ui.container.querySelector<HTMLPreElement>("[data-testid=activity-log]")!;
    expect(log.textContent).toContain("line 2");
    expect(ui.container.querySelector("[data-testid=activity-truncated]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=activity-latest]")).toBeNull();
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
    // 한 줄만 올려도 추적을 멈추고, 끝에 도달하면 소수점 오차를 허용해 다시 따라간다.
    log.scrollTop = 784;
    dispatch(log, new Event("scroll"));
    expect(log.getAttribute("aria-live")).toBe("off");
    log.scrollTop = 796;
    dispatch(log, new Event("scroll"));
    expect(log.getAttribute("aria-live")).toBe("off");
    log.scrollTop = 799.5;
    dispatch(log, new Event("scroll"));
    expect(log.getAttribute("aria-live")).toBe("polite");
    log.scrollTop = 100;
    dispatch(log, new Event("scroll"));
    const latest = ui.container.querySelector<HTMLButtonElement>("[data-testid=activity-latest]")!;
    expect(log.getAttribute("aria-live")).toBe("off");
    expect(latest.textContent).toBe(t("missions.detail.activityLatest"));
    latest.focus();
    expect(document.activeElement).toBe(latest);
    click(latest);
    expect(log.scrollTop).toBe(1000);
    expect(ui.container.querySelector("[data-testid=activity-latest]")).toBeNull();
    expect(document.activeElement === log).toBe(true);
    expect(log.getAttribute("role")).toBe("log");
    expect(log.getAttribute("aria-live")).toBe("polite");
    expect(log.getAttribute("aria-label")).toBe(t("missions.detail.tab.activity"));
    ui.unmount();
  });
});

describe("RunDetail 제어", () => {
  it("다른 할 일을 선택하면 이전 할 일의 취소 확인을 닫고 새로 확인해야 한다", () => {
    const mission = fakeMission();
    const first = fakeTask(mission.id, "ready", { title: "첫 할 일" });
    const second = fakeTask(mission.id, "ready", { title: "다음 할 일" });
    seedStore({ missions: [mission], tasks: [first, second] });
    const detail = (task: typeof first) =>
      <RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />;
    const ui = renderUi(detail(first));
    try {
      click(ui.container.querySelector("[data-testid=task-cancel]")!);
      expect(ui.container.querySelector("[role=alertdialog]")).not.toBeNull();
      ui.rerender(detail(second));
      expect(ui.container.querySelector("[role=alertdialog]")).toBeNull();
      click(ui.container.querySelector("[data-testid=task-cancel]")!);
      const dialog = ui.container.querySelector("[role=alertdialog]")!;
      expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toContain(second.title);
    } finally {
      ui.unmount();
    }
  });

  it("시작 전 할 일은 할 일 취소로, 의존 작업이 없으면 개수 문구 없이 확인한다", () => {
    const mission = fakeMission();
    const ready = fakeTask(mission.id, "ready", { required: false });
    seedStore({ missions: [mission], tasks: [ready] });
    let ui = renderUi(<RunDetail mission={mission} task={ready} detailTab="changes" onDetailTabChange={noop} />);
    const cancel = ui.container.querySelector("[data-testid=task-cancel]")!;
    expect(cancel.textContent).toBe(t("missions.detail.actionCancelTask"));
    click(cancel);
    const confirm = ui.container.querySelector("[data-testid=task-cancel-confirm]")!.textContent ?? "";
    expect(confirm).toContain(t("missions.detail.actionCancelConfirmPlain"));
    expect(confirm).not.toContain(t("missions.detail.actionCancelConfirm", { count: 0 }));
    ui.unmount();

    const running = fakeTask(mission.id, "running", { required: false });
    const run = fakeRun(mission.id, running, "running");
    const dependent = fakeTask(mission.id, "planned", { depends_on: [running.id] });
    seedStore({ tasks: [running, dependent], runs: [run] });
    ui = renderUi(<RunDetail mission={mission} task={running} detailTab="changes" onDetailTabChange={noop} />);
    click(ui.container.querySelector("[data-testid=task-cancel]")!);
    expect(ui.container.querySelector("[data-testid=task-cancel]")?.textContent).toBe(t("missions.detail.actionCancel"));
    expect(ui.container.querySelector("[data-testid=task-cancel-confirm]")?.textContent).toContain(t("missions.detail.actionCancelConfirm", { count: 1 }));
    ui.unmount();
  });

  it("다시 시도·모델 변경이 같은 이유로 막히면 이유를 한 줄로 한 번만 보여 준다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    let ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")?.disabled).toBe(true);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-reassign]")?.disabled).toBe(true);
    let reasons = [...ui.container.querySelectorAll("[data-testid=task-disabled-reason]")].map((reason) => reason.textContent);
    expect(reasons).toEqual([t("missions.detail.disabled.running")]);
    ui.unmount();

    seedStore({ runs: [{ ...run, state: "stopping" }] });
    ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    reasons = [...ui.container.querySelectorAll("[data-testid=task-disabled-reason]")].map((reason) => reason.textContent);
    expect(reasons).toEqual([t("missions.detail.disabled.stopping")]);
    ui.unmount();
  });

  it("이미 다음 단계로 넘어간 취소 작업은 Lead 대화에서 대체 계획을 요청하도록 안내한다", () => {
    const mission = fakeMission({ phase: "reviewing" });
    const task = fakeTask(mission.id, "cancelled", { active_run_id: null });
    seedStore({ missions: [mission], tasks: [task] });
    const onOpenLead = vi.fn();
    let ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} onOpenLead={onOpenLead} />);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")?.disabled).toBe(true);
    const reasons = ui.container.querySelectorAll("[data-testid=task-disabled-reason]");
    expect(reasons).toHaveLength(1);
    expect(reasons[0].textContent).toContain(t("missions.detail.disabled.laterPhase"));
    const link = ui.container.querySelector("[data-testid=task-ask-lead]")!;
    expect(link.textContent).toBe(t("missions.detail.askLeadReplan"));
    click(link);
    expect(onOpenLead).toHaveBeenCalledTimes(1);
    ui.unmount();
    ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=task-disabled-reason]")?.textContent).toBe(t("missions.detail.disabled.laterPhase"));
    expect(ui.container.querySelector("[data-testid=task-ask-lead]")).toBeNull();
    ui.unmount();
  });

  it.each(["상세", "보드"])("%s 재시도 목록에서 연결 추가 시 원래 실패 시도를 유지한다", async view => {
    const client = installMockClient();
    const binding = { ...compatibleBinding(), label: "Alt", model_id: "alt-model" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "failed");
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const changePicker = vi.fn();
    const ui = renderUi(view === "보드"
      ? <BoardTaskActions mission={mission} task={task} pickerMode="manual" onPickerOpenChange={changePicker}
          onOpenLead={noop} onFocusTask={noop} />
      : <RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    if (view === "상세") click(ui.container.querySelector("[data-testid=task-reassign]")!);
    await flushAsync();
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=reassign-picker] button")?.title)
      .toBe(t("missions.detail.reassignRetryTitle", { model: "alt-model" }));
    const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
    expect(picker.textContent).toContain(t("missions.detail.retryOnPick"));
    const previous = useWorkbenchStore.getState();
    const control = vi.spyOn(client, "missionTaskControl");
    try {
      click([...picker.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.manageBindings"))!);
      expect(useWorkbenchStore.getState()).toMatchObject({
        page: "settings", settingsGroup: "missions", settingsBindingId: null,
        settingsBindingOrigin: { missionId: mission.id, taskId: task.id,
          retryGuard: { taskId: task.id, attemptCount: task.attempt_count, failedRunId: run.id } },
      });
      if (view === "보드") expect(changePicker).toHaveBeenCalledWith(false);
      else expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
      expect(control).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      useWorkbenchStore.setState(previous);
    }
  });

  it.each([
    ["verified", false], ["failed", false], ["verified", true], ["failed", true],
  ] as const)("재시도 전 설치 확인 결과 %s · 저장된 설치 실패 %s", async (installation, failedCheck) => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed", { active_run_id: null });
    const binding = compatibleBinding();
    let installed = !failedCheck;
    if (failedCheck) {
      task.binding_id = binding.id;
      mission.policy.allowed_binding_ids = [binding.id];
      vi.spyOn(client, "bindingList").mockImplementation(async () => ({
        bindings: [installed ? binding : { ...binding, runtime_version: null }],
      }));
    }
    const run = fakeRun(mission.id, task, "failed", {
      binding_snapshot: binding,
      failure_code: failedCheck ? "MODEL_UNAVAILABLE" : "CAPABILITY_UNSUPPORTED",
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const originalSync = useMissionStore.getState().syncMission;
    useMissionStore.setState({ syncMission: async () => recordTaskSnapshot(mission) });
    const probe = vi.spyOn(client, "bindingProbe").mockImplementation(async () => {
      installed = installation === "verified";
      return { binding: installed ? binding : { ...binding, runtime_version: null }, models: [], installation };
    });
    const control = vi.spyOn(client, "missionTaskControl").mockImplementation(async () => {
      expect(probe).toHaveBeenCalledTimes(1);
      return result(mission);
    });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      if (failedCheck) {
        await flushAsync();
        expect(ui.container.textContent).toContain(t("missions.settings.probeFailed"));
      }
      const retry = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")!;
      expect(retry.textContent).toBe(t("missions.compatibility.recheckRetry"));
      click(retry);
      await flushAsync(8);
      expect(probe).toHaveBeenCalledWith({ binding_id: binding.id });
      expect(control).toHaveBeenCalledTimes(installation === "verified" ? 1 : 0);
    } finally {
      ui.unmount();
      useMissionStore.setState({ syncMission: originalSync });
    }
  });

  it.each([
    { error: "offline" }, { dirty: true, hintSeq: "6" }, { loading: true },
    { hasSnapshot: false }, { revision: "4" },
  ])("설치 확인 후 최신 상세를 확인할 수 없으면 재시도를 막고 다시 동기화만 한다 (%j)", async patch => {
    const client = installMockClient();
    const mission = fakeMission({ revision: "5" });
    const task = fakeTask(mission.id, "failed");
    const binding = compatibleBinding();
    const run = fakeRun(mission.id, task, "failed", {
      binding_snapshot: binding, failure_code: "CAPABILITY_UNSUPPORTED",
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const originalSync = useMissionStore.getState().syncMission;
    const sync = vi.fn(async () => recordTaskSnapshot(mission))
      .mockImplementationOnce(async () => recordTaskSnapshot(mission, patch));
    useMissionStore.setState({ syncMission: sync });
    const probe = vi.spyOn(client, "bindingProbe").mockResolvedValue({ binding, models: [], installation: "verified" });
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(result(mission));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      const retry = () => click(ui.container.querySelector("[data-testid=task-retry]"));
      retry();
      await flushAsync();
      expect(control).not.toHaveBeenCalled();
      expect(ui.container.textContent).toContain(t("missions.compatibility.recheckSyncRequired"));
      click(ui.container.querySelector(".mission-task-actions [data-action=resync]"));
      await flushAsync();
      expect(sync).toHaveBeenCalledTimes(2);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(control).not.toHaveBeenCalled();
      expect(ui.container.textContent).not.toContain(t("missions.compatibility.recheckSyncRequired"));
      retry();
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ task_id: task.id, action: "retry" }));
    } finally {
      ui.unmount();
      useMissionStore.setState({ syncMission: originalSync });
    }
  });

  it("오피스에서 미전송 실패 후 설치 확인만 세 번 하고 작업 재시도는 한 번 보낸다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const binding = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic", model_id: "saved" };
    mission.policy.allowed_binding_ids = [binding.id];
    const task = fakeTask(mission.id, "failed", { binding_id: binding.id, ordinal: 5 });
    const run = fakeRun(mission.id, task, "failed", {
      binding_snapshot: binding, ended_at: mission.updated_at, failure_code: "CAPABILITY_UNSUPPORTED",
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const originalSync = useMissionStore.getState().syncMission;
    useMissionStore.setState({ syncMission: async () => recordTaskSnapshot(mission) });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
    const probe = vi.spyOn(client, "bindingProbe")
      .mockResolvedValueOnce({ installation: "timed_out", binding, models: [] })
      .mockResolvedValueOnce({ installation: "failed", binding, models: [] })
      .mockResolvedValue({ installation: "verified", binding, models: [] });
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(result(mission));
    const ui = renderUi(<RunDetail office officeRecovery={{ kind: "retry", showDetail: noop }}
      mission={mission} task={task} detailTab="activity" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      vi.useFakeTimers();
      click(ui.container.querySelector(".office-retry-now"));
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      expect(probe).toHaveBeenCalledTimes(2);
      expect(control).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      expect(probe).toHaveBeenCalledTimes(3);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0]).toMatchObject({ task_id: task.id, action: "retry", binding_id: binding.id });
    } finally {
      vi.useRealTimers();
      ui.unmount();
      useMissionStore.setState({ syncMission: originalSync });
    }
  });

  it("설치 확인 중 같은 시도 번호의 실패 실행이 교체되면 이전 확인 결과로 재시도하지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed");
    const binding = compatibleBinding();
    const run = fakeRun(mission.id, task, "failed", {
      binding_snapshot: binding, failure_code: "CAPABILITY_UNSUPPORTED",
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const originalSync = useMissionStore.getState().syncMission;
    useMissionStore.setState({ syncMission: async () => {
      const replacement = { ...run, id: "replacement-run" };
      useMissionStore.setState({ runs: { [replacement.id]: replacement } });
      recordTaskSnapshot(mission);
    } });
    vi.spyOn(client, "bindingProbe").mockResolvedValue({ binding, models: [], installation: "verified" });
    const control = vi.spyOn(client, "missionTaskControl");
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      click(ui.container.querySelector("[data-testid=task-retry]"));
      await flushAsync();
      expect(control).not.toHaveBeenCalled();
      expect(ui.container.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.stale"));
    } finally {
      ui.unmount();
      useMissionStore.setState({ syncMission: originalSync });
    }
  });

  it("재연결 전의 설치 확인 결과는 재시도를 보내거나 새 요청의 잠금을 풀지 않는다", async () => {
    const client = installMockClient();
    const previous = useMissionConnectionStore.getState();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed");
    const binding = compatibleBinding();
    const run = fakeRun(mission.id, task, "failed", {
      binding_snapshot: binding, failure_code: "CAPABILITY_UNSUPPORTED",
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const originalSync = useMissionStore.getState().syncMission;
    useMissionStore.setState({ syncMission: async () => recordTaskSnapshot(mission) });
    const finish: Array<() => void> = [];
    const probe = vi.spyOn(client, "bindingProbe").mockImplementation(() => new Promise(resolve => {
      finish.push(() => resolve({ binding, models: [], installation: "verified" }));
    }));
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(result(mission));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      const retry = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")!;
      click(retry());
      expect(retry().disabled).toBe(true);
      act(() => useMissionConnectionStore.setState({ reconnects: previous.reconnects + 1 }));
      expect(retry().disabled).toBe(false);
      click(retry());
      expect(probe).toHaveBeenCalledTimes(2);
      await act(async () => finish[0]());
      expect(control).not.toHaveBeenCalled();
      expect(retry().disabled).toBe(true);
      await act(async () => finish[1]());
      expect(control).toHaveBeenCalledTimes(1);
      expect(retry().disabled).toBe(false);
    } finally {
      ui.unmount();
      finish.forEach(done => done());
      useMissionStore.setState({ syncMission: originalSync });
      useMissionConnectionStore.setState(previous);
    }
  });

  it("재시도에서 처음 확인된 작업 공간 충돌을 두 재시도 버튼에 반영한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed", { kind: "implement", blocked_code: null });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "INTERNAL" });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(
      new RpcClientError("INVALID_STATE", "blocked", false, { reason_code: "workspace_directory_collision" }),
    );
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      const retry = ui.container.querySelector("[data-testid=task-retry]")!;
      expect(retry.textContent).toBe(t("missions.detail.actionRetry"));
      click(retry);
      await flushAsync();
      expect(retry.textContent).toBe(t("missions.detail.actionRetryAfterMove"));
      expect(ui.container.querySelector("[data-testid=task-reassign]")?.textContent)
        .toBe(t("missions.detail.actionReassignAfterMove"));
      expect(control).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["workspace_directory_collision", "git_worktrees_directory_collision"])(
    "모델 재시도에서 확인한 폴더 충돌은 선택기를 닫고 다시 열어도 한 번만 표시한다 (%s)", async reason => {
    const git = reason === "git_worktrees_directory_collision";
    const client = installMockClient({ resourceIntervalMs: 0 });
    const binding = compatibleBinding();
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
    const task = fakeTask(mission.id, "failed", { blocked_code: git ? "git_worktree_creation_failed" : null });
    const run = fakeRun(mission.id, task, "failed", {
      failure_code: "INTERNAL", dispatch_state: git ? "unsent" : "acknowledged", workspace_id: git ? "workspace" : null,
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(
      new RpcClientError("INVALID_STATE", "blocked", false, { reason_code: reason }),
    );
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      const picker = () => ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]");
      const trigger = ui.container.querySelector("[data-testid=task-reassign]")!;
      const message = git ? t("missions.error.reason.gitWorktreesCollision")
        : t("missions.detail.workspaceDirectoryCollision", { missionId: mission.id });
      const notices = () => [...ui.container.querySelectorAll("[data-testid=mission-error-message]")]
        .filter(node => node.textContent === message);
      click(trigger);
      await flushAsync();
      click(picker()!.querySelector("[data-model-option]"));
      click(picker()!.querySelector("[data-testid=confirm-model-retry]"));
      await flushAsync();
      expect(notices()).toHaveLength(1);
      pressKey(picker()!, "Escape");
      expect(picker()).toBeNull();
      expect(notices()).toHaveLength(1);
      expect(trigger.textContent).toBe(t("missions.detail.actionReassignAfterMove"));
      click(trigger);
      await flushAsync();
      expect(picker()!.textContent?.includes(t("missions.detail.retryOnPickAfterMove"))).toBe(!git);
      expect(picker()!.textContent?.includes(t("missions.detail.retryGitConflict"))).toBe(git);
      expect(notices()).toHaveLength(1);
      pressKey(picker()!, "Escape");
      const next = { ...task, attempt_count: task.attempt_count + 1 };
      const nextRun = fakeRun(mission.id, next, "failed", { failure_code: "AUTH_REQUIRED" });
      next.active_run_id = null;
      act(() => seedStore({ tasks: [next], runs: [nextRun] }));
      ui.rerender(<RunDetail mission={mission} task={next} detailTab="changes" onDetailTabChange={noop} />);
      expect(notices()).toHaveLength(0);
      expect(ui.container.querySelector("[data-testid=task-retry]")?.textContent).toBe(t("missions.detail.actionRetry"));
      expect(control).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each([
    [false, false], [true, false], [false, true], [true, true],
  ] as const)("모델 선택기에서 경로에 맞는 복구 방법을 안내한다 (오피스 %s, Git %s)", async (office, git) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const binding = { ...compatibleBinding(), model_id: "alt-model" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
    const task = fakeTask(mission.id, "failed", { kind: "implement", blocked_code: git ? "git_worktrees_directory_collision" : "workspace_directory_collision" });
    const run = fakeRun(mission.id, task, "failed", {
      failure_code: "INTERNAL", dispatch_state: "unsent", workspace_id: "workspace", started_at: null,
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const control = vi.spyOn(client, "missionTaskControl");
    const ui = renderUi(<RunDetail office={office} mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      click(ui.container.querySelector("[data-testid=task-reassign]"));
      await flushAsync();
      const picker = ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]")!;
      const choice = [...picker.querySelectorAll("button")].find(b => b.textContent?.includes(binding.model_id))!;
      expect(picker.textContent).not.toContain(t("missions.detail.retryOnPick"));
      const hint = t(git ? "missions.detail.retryGitConflict" : "missions.detail.retryOnPickAfterMove");
      if (git) {
        expect(picker.textContent).toContain(hint);
        expect(picker.textContent).not.toContain(t("missions.detail.retryOnPickAfterMove"));
      }
      if (office) {
        click(choice);
        const confirm = picker.querySelector("button.primary");
        expect(confirm?.textContent).toContain(t("missions.detail.actionRetryAfterMove"));
        expect(confirm?.textContent).toContain(binding.model_id);
      } else {
        expect(picker.textContent).toContain(hint);
        expect(choice.title).toBe(hint);
      }
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["다른 창", "데몬 충돌", "CLI 경로", "인증 방식", "예상 비용", "예약 메모리", "잘못된 슬롯", "연결 꺼짐", "쓰기 미지원"])("일반 재시도 중 연결 설정이 바뀌면 다시 확인한다 · %s", async mode => {
    const client = installMockClient();
    const mission = fakeMission();
    const before = { ...compatibleBinding(), model_id: "example", effort: "medium", revision: "1" };
    const after = { ...before, revision: "2" };
    if (mode === "CLI 경로") after.program = "/fixture/bin/codex";
    else if (mode === "연결 꺼짐") after.enabled = false;
    else if (mode === "예상 비용") after.estimated_run_cost_usd_micros = "1250000";
    else if (mode === "쓰기 미지원") after.capabilities = {
      ...before.capabilities, scoped_write: { supported: false, reason_code: "not_checked" },
    };
    else if (mode === "잘못된 슬롯") after.resource_policy = { ...before.resource_policy, cpu_slots: 0 };
    else if (mode === "예약 메모리") after.resource_policy = { ...before.resource_policy, reservation_bytes: "2147483649" };
    else if (mode === "인증 방식") after.auth_route = "api_key";
    else after.effort = "high";
    mission.policy.allowed_binding_ids = [before.id];
    const task = fakeTask(mission.id, "failed", { binding_id: before.id });
    const run = fakeRun(mission.id, task, "failed", { binding_snapshot: before, failure_code: "MODEL_UNAVAILABLE" });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [before] });
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(result(mission));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      await flushAsync();
      const retry = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-retry]")!;
      const model = document.getElementById(retry.getAttribute("aria-describedby")!)!;
      expect(model.textContent).toContain("Effort medium");
      if (mode === "예상 비용") expect(model.textContent).toContain(t("missions.detail.retryMissingEstimate"));
      list.mockResolvedValue({ bindings: [after] });
      if (mode === "데몬 충돌") {
        // 재시도의 목록 확인과 Codex 세션 확인(mock은 목록을 읽는다)까지는 이전 연결이 보인다.
        list.mockResolvedValueOnce({ bindings: [before] }).mockResolvedValueOnce({ bindings: [before] });
        control.mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "changed", false, {
          reason_code: "binding_revision_changed",
        }));
      }
      click(retry);
      await flushAsync(8);
      expect(control).toHaveBeenCalledTimes(mode === "데몬 충돌" ? 1 : 0);
      if (mode === "연결 꺼짐") {
        expect(ui.container.textContent).toContain(t("missions.detail.connectionTurnedOff"));
        expect(retry.disabled).toBe(true);
        expect(model.querySelector("[data-testid=disabled-connection]")?.textContent).toContain("Effort medium");
        expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-reassign]")?.disabled).toBe(false);
        return;
      }
      expect(ui.container.textContent).toContain(t("missions.detail.retryModelChanged"));
      if (mode === "잘못된 슬롯" || mode === "쓰기 미지원") {
        expect(retry.disabled).toBe(true);
        expect(model.textContent).toContain(t(mode === "잘못된 슬롯" ? "missions.blocked.resourcePolicy" : "missions.compatibility.unsupported"));
        expect(model.querySelector<HTMLButtonElement>("[data-testid=retry-model-settings]")?.disabled).toBe(false);
        return;
      }
      expect(model.textContent).toContain("Effort " + after.effort);
      if (mode === "CLI 경로") {
        expect(model.textContent).toContain(t("missions.detail.programChanged"));
        expect(model.innerHTML).not.toContain(after.program);
      }
      if (mode === "인증 방식") {
        expect(model.textContent).toContain(t(`missions.settings.auth.${before.auth_route}`) + " → " + t("missions.settings.auth.api_key"));
      }
      if (mode === "예약 메모리") {
        expect(model.textContent).toContain(t("missions.detail.memoryReservation") + " 2147483648 B → 2147483649 B");
      }
      if (mode === "예상 비용") {
        expect(model.textContent).toContain(t("missions.detail.retryEstimate", { amount: "1.250000" }));
        expect(model.textContent).not.toContain(t("missions.detail.retryMissingEstimate"));
      }
      expect(ui.container.querySelector("[data-testid=detail-effort]")?.textContent).toBe("medium");
      click(retry);
      await flushAsync(8);
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
        task_id: task.id, action: "retry", binding_id: before.id, expected_binding_revision: "2",
      }));
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["다시 시도", "모델 변경 후 재시도"])("오피스에서 %s 시 이전 데몬의 제한을 구별하고 재시작 없이 일반 설정을 연다", async mode => {
    const previous = useWorkbenchStore.getState();
    const client = installMockClient({ resourceIntervalMs: 0 });
    const restartDaemon = vi.fn();
    Object.assign(client, { restartDaemon });
    const original = compatibleBinding();
    const replacement = { ...compatibleBinding(), label: "Alt", model_id: "alt-model" };
    const mission = fakeMission({ active_time_ms: "1710397659" });
    mission.policy.allowed_binding_ids = [original.id, replacement.id];
    mission.policy.active_time_limit_ms = "14400000";
    mission.policy.run_time_limit_ms = "3600000";
    client.bindingList = vi.fn(async () => ({ bindings: [original, replacement] }));
    const task = fakeTask(mission.id, "failed", { binding_id: original.id });
    const run = fakeRun(mission.id, task, "failed", {
      binding_snapshot: original, failure_code: "BUDGET_EXCEEDED", active_time_ms: "3610593",
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const control = vi.spyOn(client, "missionTaskControl").mockRejectedValue(
      new RpcClientError("BUDGET_EXCEEDED", "mission execution budget is exhausted; adjust the policy before retrying"),
    );
    const ui = renderUi(<RunDetail office mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      const line = () => ui.container.querySelector("[data-testid=run-failure-line]")?.textContent;
      expect(line()).toBe(t("missions.error.savedRunTime", { elapsed: "1:00:10", limit: "1:00:00" }));
      act(() => seedStore({ runs: [{ ...run, active_time_ms: "60000" }] }));
      expect(line()).toBe(t("missions.error.code.budgetExceeded"));
      act(() => seedStore({ runs: [run] }));
      if (mode === "다시 시도") {
        await flushAsync();
        click(ui.container.querySelector("[data-testid=task-retry]"));
      } else {
        click(ui.container.querySelector("[data-testid=task-reassign]"));
        await flushAsync();
        const pick = ui.container.querySelector<HTMLButtonElement>("[data-testid=reassign-picker] button[aria-pressed]")!;
        expect(pick.title).toBe(t("missions.office.drag"));
        expect(ui.container.textContent).not.toContain(t("missions.detail.retryOnPick"));
        click(pick);
        expect(control).not.toHaveBeenCalled();
        click(ui.container.querySelector("[data-testid=reassign-picker] button.primary"));
      }
      await flushAsync();
      expect(control).toHaveBeenCalledWith(expect.objectContaining({
        action: "retry", binding_id: mode === "다시 시도" ? original.id : replacement.id,
        expected_binding_revision: mode === "다시 시도" ? original.revision : replacement.revision,
      }));
      const alert = ui.container.querySelector("[data-testid=mission-error]")!;
      expect(alert.textContent).toContain(t("missions.error.legacyExecutionLimit"));
      expect(alert.textContent).toContain(t("missions.error.daemonRestartHelp"));
      click(alert.querySelector("[data-action=open_daemon_settings]"));
      expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "general" });
      expect(restartDaemon).not.toHaveBeenCalled();
      expect(control).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      useWorkbenchStore.setState(previous);
      client.dispose();
    }
  });

  it("작업 제어 충돌은 재동기화 후 한 번 더 보내고, 다른 오류는 원인 문장과 자세히로 알린다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ revision: "5" });
    const task = fakeTask(mission.id, "failed", { attempt_count: mission.policy.max_attempts_per_task });
    const run = fakeRun(mission.id, task, "failed", { attempt: task.attempt_count });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const original = useMissionStore.getState().syncMission;
    const sync = vi.fn(async () => {
      useMissionStore.setState((s) => ({ missions: { ...s.missions, [mission.id]: { ...mission, revision: "9" } } }));
    });
    useMissionStore.setState({ syncMission: sync });
    const control = vi.spyOn(client, "missionTaskControl")
      .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved"))
      .mockResolvedValueOnce(result(mission))
      .mockRejectedValueOnce(new RpcClientError("POLICY_DENIED", "attempt budget exhausted"));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      click(ui.container.querySelector("[data-testid=task-retry]")!);
      await flushAsync();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(control.mock.calls.map((call) => call[0].expected_revision)).toEqual(["5", "9"]);
      expect(ui.container.querySelector("[role=alert]")).toBeNull();
      click(ui.container.querySelector("[data-testid=task-retry]")!);
      await flushAsync();
      const alerts = ui.container.querySelectorAll("[role=alert]");
      expect(alerts).toHaveLength(1);
      const message = alerts[0].querySelector("[data-testid=mission-error-message]")?.textContent ?? "";
      expect(message).toBe(t("missions.attempts.denied"));
      expect(message).not.toContain("POLICY_DENIED");
      expect(alerts[0].querySelector("details")?.textContent).toContain("POLICY_DENIED: attempt budget exhausted");
    } finally {
      ui.unmount();
      useMissionStore.setState({ syncMission: original });
    }
  });
});

describe("RunDetail 제어 전제(자동 재전송)", () => {
  it.each(["AUTH_REQUIRED", "BUDGET_EXCEEDED"] as const)(
    "같은 할 일의 다음 시도에는 이전 제어 오류와 로그인 후 재시도를 표시하지 않는다 · %s", async code => {
      const client = installMockClient();
      const mission = fakeMission();
      const task = fakeTask(mission.id, "failed", { active_run_id: null });
      seedStore({ missions: [mission], tasks: [task] });
      const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(new RpcClientError(code, "rejected"));
      const detail = (current: typeof task) =>
        <RunDetail mission={mission} task={current} detailTab="changes" onDetailTabChange={noop} />;
      const ui = renderUi(detail(task));
      try {
        const notice = () => ui.container.querySelector(".mission-task-actions [data-testid=mission-error]");
        click(ui.container.querySelector("[data-testid=task-retry]"));
        await flushAsync();
        expect(notice()).not.toBeNull();
        if (code === "AUTH_REQUIRED") {
          click(notice()!.querySelector("[data-action=login]"));
          expect(notice()!.querySelector("[data-action=retry]")).not.toBeNull();
          expect(notice()!.querySelector("[data-testid=mission-error-login]")).not.toBeNull();
        }
        const renamed = { ...task, title: "Updated task" };
        act(() => seedStore({ tasks: [renamed] }));
        ui.rerender(detail(renamed));
        expect(notice()).not.toBeNull();
        const next = { ...renamed, attempt_count: task.attempt_count + 1 };
        act(() => seedStore({ tasks: [next] }));
        ui.rerender(detail(next));
        expect(notice()).toBeNull();
        expect(ui.container.querySelector("[data-testid=task-retry]")).not.toBeNull();
        expect(control).toHaveBeenCalledTimes(1);
      } finally {
        ui.unmount();
        client.dispose();
      }
    },
  );

  it.each(["cancel", "retry"] as const)("충돌 뒤 미션이 실패로 끝나면 같은 할 일에도 %s 요청을 재전송하지 않는다", async action => {
    const client = installMockClient();
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, "failed", { active_run_id: null });
    seedStore({ missions: [mission], tasks: [task] });
    const original = useMissionStore.getState().syncMission;
    const failed = { ...mission, revision: "6", state: "failed" as const };
    useMissionStore.setState({ syncMission: async () => seedStore({ missions: [failed] }) });
    const control = vi.spyOn(client, "missionTaskControl")
      .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved"))
      .mockResolvedValue(result(mission));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      click(ui.container.querySelector(`[data-testid=task-${action}]`));
      if (action === "cancel") click(ui.container.querySelector("[data-testid=task-cancel-confirm] button.danger"));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0]).toMatchObject({ action, expected_revision: "5", task_id: task.id });
      expect(ui.container.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.stale"));
    } finally {
      ui.unmount();
      useMissionStore.setState({ syncMission: original });
      client.dispose();
    }
  });

  it("충돌 뒤 재동기화에서 할 일 상태·시도 수가 바뀌었으면 다시 시도를 재전송하지 않고 상태가 바뀌었다고 알린다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ revision: "5" });
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "failed");
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const original = useMissionStore.getState().syncMission;
    // 재동기화 사이에 데몬이 자동으로 새 시도를 시작했다.
    const sync = vi.fn(async () => {
      const next = fakeRun(mission.id, { ...task }, "running", { attempt: 2 });
      seedStore({
        missions: [{ ...mission, revision: "9" }],
        tasks: [{ ...task, state: "running", attempt_count: 2, active_run_id: next.id }],
        runs: [next],
      });
    });
    useMissionStore.setState({ syncMission: sync });
    const control = vi.spyOn(client, "missionTaskControl").mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved"));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    try {
      click(ui.container.querySelector("[data-testid=task-retry]")!);
      await flushAsync();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledTimes(1);
      expect(ui.container.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.stale"));
    } finally {
      ui.unmount();
      useMissionStore.setState({ syncMission: original });
    }
  });

  it("취소 확인창을 연 뒤 실행이 끝나 의미가 바뀌면 확인을 눌러도 보내지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running", { required: false });
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(result(mission));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    click(ui.container.querySelector("[data-testid=task-cancel]")!);
    // 확인창이 떠 있는 동안 실행이 끝나 할 일이 실패로 바뀌었다.
    act(() => seedStore({ tasks: [{ ...task, state: "failed", active_run_id: null }], runs: [{ ...run, state: "failed" }] }));
    const ok = ui.container.querySelector("[data-testid=task-cancel-confirm] button.danger")!;
    click(ok);
    await flushAsync();
    expect(control).not.toHaveBeenCalled();
    expect(ui.container.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.stale"));
    ui.unmount();
  });

  it("모델 선택기를 연 뒤 할 일 배정이 바뀌면 고른 모델로 보내지 않는다", async () => {
    const client = installMockClient();
    const binding = { ...compatibleBinding(), label: "Alt", model_id: "alt-model" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "failed");
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(result(mission));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    click(ui.container.querySelector("[data-testid=task-reassign]")!);
    await flushAsync();
    // 다른 창에서 같은 할 일의 모델을 먼저 바꿨다.
    act(() => seedStore({ tasks: [{ ...task, binding_id: "binding-other" }] }));
    expect(ui.container.querySelector("[data-testid=reassign-picker]")?.textContent).not.toContain("alt-model");
    expect(ui.container.querySelector("[data-testid=reassign-picker] [data-action=resync]")).not.toBeNull();
    await flushAsync();
    expect(control).not.toHaveBeenCalled();
    expect(ui.container.querySelector("[data-testid=reassign-picker] [data-testid=mission-error-message]")?.textContent)
      .toBe(t("missions.error.stale"));
    ui.unmount();
  });

  it("동의한 버전과 관측 버전이 달라도 연결을 고를 수 있다(동의는 연결당 한 번)", async () => {
    const client = installMockClient();
    // 11 §3.4: 동의에 붙은 버전은 표시용이다 — 버전이 바뀌면 설정에서 `지금 확인`을 다시 누른다.
    const updated = { ...compatibleBinding(), label: "Updated", model_id: "updated-model", experimental_version: "2.1.0", runtime_version: "2.2.0" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [updated.id];
    client.bindingList = vi.fn(async () => ({ bindings: [updated] }));
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "failed");
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(result(mission));
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    click(ui.container.querySelector("[data-testid=task-reassign]")!);
    await flushAsync();
    const button = [...ui.container.querySelectorAll<HTMLButtonElement>("[data-testid=reassign-picker] button")]
      .find((candidate) => candidate.textContent?.includes("Updated"))!;
    expect(button.disabled).toBe(false);
    expect(ui.container.querySelector("[data-testid=reassign-consent-stale]")).toBeNull();
    click(button);
    click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    ui.unmount();
  });
});

describe("RunDetail 멈춘 실행 사용자 확인 정리(계약 C)", () => {
  function execFor(run: Run, overrides: Partial<ExecRecord> = {}): ExecRecord {
    return {
      id: run.exec_id!, mission_id: run.mission_id, run_id: run.id, state: "unknown",
      identity: { pid: 4242, start_token: "1", boot_id: "boot" }, group_kind: "observed_tree", group_reference: "pgid 4242",
      group_identity: null, resource_policy: newBinding().resource_policy, launch_manifest_ref: run.context_ref,
      owner_daemon_id: "previous-owner", started_at: run.started_at, ended_at: null, exit_code: null,
      ...overrides,
    };
  }

  function stuckRun() {
    const mission = fakeMission({ revision: "5" });
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
    const run = fakeRun(mission.id, task, "unknown", { exec_id: "exec-stuck" });
    const exec = execFor(run);
    seedStore({ missions: [mission], tasks: [task], runs: [run], execs: [exec] });
    return { mission, task, run };
  }

  it("데몬이 되찾아 감시할 수 있는 프로세스 그룹이면 직접 확인 버튼 대신 대기 안내만 보인다", () => {
    installMockClient();
    const mission = fakeMission({ revision: "5" });
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
    const run = fakeRun(mission.id, task, "unknown", { exec_id: "exec-guarded" });
    const exec = execFor(run, {
      group_identity: {
        kind: "macos_guardian",
        guardian: { pid: 99, start_token: "7", boot_id: "boot" },
        endpoint: "guardian.sock",
      },
    });
    seedStore({ missions: [mission], tasks: [task], runs: [run], execs: [exec] });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=run-attest-supervised-line]")?.textContent).toBe(t("missions.attest.supervisedLine"));
    expect(ui.container.querySelector("[data-testid=run-attest-open]")).toBeNull();
    ui.unmount();
  });

  it("종료 증거 없는 실행은 확인 방법과 고지를 펼치고, 체크 전에는 보낼 수 없으며 계약 params로 보낸다", async () => {
    const client = installMockClient();
    const { mission, task, run } = stuckRun();
    const attest = vi.fn(async (_params: MissionRunAttestExitedParams): Promise<MutationResult> => result(mission));
    Object.assign(client, { missionRunAttestExited: attest });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=run-attest-notice-line]")?.textContent).toBe(t("missions.attest.line"));
    expect(ui.container.querySelector("[data-testid=run-attest-panel]")).toBeNull();

    click(ui.container.querySelector("[data-testid=run-attest-open]")!);
    const panel = ui.container.querySelector("[data-testid=run-attest-panel]")!;
    expect(panel.querySelector("[data-testid=run-attest-pid]")?.textContent).toBe(t("missions.attest.pid", { pid: 4242 }));
    expect(panel.querySelector("[data-testid=run-attest-group]")?.textContent).toBe(t("missions.attest.group", { group: "pgid 4242" }));
    expect(panel.querySelector("[data-testid=run-attest-command]")?.textContent).toBe("ps -p 4242 -o pid,lstart,command");
    expect(panel.querySelector("[data-testid=run-attest-windows]")?.textContent).toBe(t("missions.attest.windowsHint"));
    expect(panel.textContent).toContain(t("missions.attest.check"));
    expect(panel.querySelector("[data-testid=run-attest-unverified]")?.textContent).toBe(t("missions.attest.unverified"));

    const submit = panel.querySelector<HTMLButtonElement>("[data-testid=run-attest-submit]")!;
    expect(submit.disabled).toBe(true);
    click(submit);
    await flushAsync();
    expect(attest).not.toHaveBeenCalled();

    click(panel.querySelector("[data-testid=run-attest-check]")!);
    expect(submit.disabled).toBe(false);
    click(submit);
    await flushAsync();
    expect(attest).toHaveBeenCalledTimes(1);
    expect(attest.mock.calls[0][0]).toEqual({
      request_id: expect.any(String),
      mission_id: mission.id,
      expected_revision: "5",
      run_id: run.id,
      attestation: "process_absent_confirmed",
    });
    expect(ui.container.querySelector("[data-testid=run-attest-panel]")).toBeNull();
    expect(ui.container.querySelector("[role=alert]")).toBeNull();
    expect(ui.container.querySelector("[role=status], [aria-live]")).toBeNull();
    ui.unmount();
  });

  it("PID 기록이 없으면 PID와 명령 대신 찾아보는 방법을 안내한다", () => {
    installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
    const run = fakeRun(mission.id, task, "interrupted");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    click(ui.container.querySelector("[data-testid=run-attest-open]")!);
    expect(ui.container.querySelector("[data-testid=run-attest-pid]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=run-attest-command]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=run-attest-no-pid]")?.textContent).toBe(t("missions.attest.noPid"));
    expect(ui.container.querySelector("[data-testid=run-attest-unix]")?.textContent).toBe(t("missions.attest.unixHintNoPid"));
    ui.unmount();
  });

  it("데몬 거절(attestation_not_applicable)은 원인 문장과 다시 동기화 행동으로 알린다", async () => {
    const client = installMockClient();
    const { mission, task } = stuckRun();
    const attest = vi.fn(async (_params: MissionRunAttestExitedParams): Promise<MutationResult> => {
      throw new RpcClientError("INVALID_STATE", "run already reconciled", false, { reason_code: "attestation_not_applicable" });
    });
    Object.assign(client, { missionRunAttestExited: attest });
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    click(ui.container.querySelector("[data-testid=run-attest-open]")!);
    click(ui.container.querySelector("[data-testid=run-attest-check]")!);
    click(ui.container.querySelector("[data-testid=run-attest-submit]")!);
    await flushAsync();
    const alert = ui.container.querySelector("[data-testid=run-attest] [role=alert]")!;
    expect(alert.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.reason.attestationNotApplicable"));
    expect(alert.querySelector("[data-testid=mission-error-action]")?.getAttribute("data-action")).toBe("resync");
    expect(alert.textContent).not.toContain("attestation_not_applicable:");
    ui.unmount();
  });

  it("종료 증거가 있거나 live(멈추는 중 포함)면 동선이 없다 — 데몬 대상은 증거 없는 unknown/interrupted뿐", () => {
    installMockClient();
    const mission = fakeMission();
    const ended = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended" });
    const endedRun = fakeRun(mission.id, ended, "unknown");
    endedRun.reconciliation_ref = endedRun.context_ref;
    const running = fakeTask(mission.id, "running");
    const runningRun = fakeRun(mission.id, running, "running", { last_activity_at: "2026-09-13T01:00:00.000Z" });
    const stopping = fakeTask(mission.id, "running");
    const stoppingRun = fakeRun(mission.id, stopping, "stopping", { last_activity_at: "2026-09-13T01:00:00.000Z" });
    const interrupted = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
    const interruptedRun = fakeRun(mission.id, interrupted, "interrupted");
    seedStore({
      missions: [mission],
      tasks: [ended, running, stopping, interrupted],
      runs: [endedRun, runningRun, stoppingRun, interruptedRun],
    });
    for (const task of [ended, running, stopping]) {
      const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
      expect(ui.container.querySelector("[data-testid=run-attest]")).toBeNull();
      ui.unmount();
    }
    const ui = renderUi(<RunDetail mission={mission} task={interrupted} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=run-attest]")).not.toBeNull();
    ui.unmount();
  });

  it("사용자 확인으로 정리된 실행은 종료 관측 안내 대신 '직접 확인으로 정리됨 · 외부 영향 미확인'을 보인다", () => {
    installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended" });
    const run = fakeRun(mission.id, task, "interrupted", { reconciliation_kind: "user_attested" });
    run.reconciliation_ref = run.context_ref;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    let ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=run-attested-notice-line]")?.textContent).toBe(t("missions.attest.label"));
    expect(ui.container.querySelector("[data-testid=recovery-notice]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=run-attest]")).toBeNull();
    ui.unmount();

    // 관측한 종료(exec_exited)는 기존 종료 확인 안내 그대로.
    seedStore({ runs: [{ ...run, reconciliation_kind: "exec_exited" }] });
    ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=run-attested-notice]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=recovery-notice]")).not.toBeNull();
    ui.unmount();
  });
});

describe("RunDetail 실험적 연결(계약 A)", () => {
  it("실험적 연결로 실행한 할 일은 헤더에 배지와 툴팁을 보이고, 일반 연결은 보이지 않는다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const experimental = compatibleBinding();
    experimental.capabilities.events = { supported: true, reason_code: "experimental_opt_in" };
    const run = fakeRun(mission.id, task, "running", { binding_snapshot: experimental });
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    let ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    const badge = ui.container.querySelector("[data-testid=detail-experimental-badge]")!;
    expect(badge.textContent).toContain(t("missions.experimental.badge"));
    expect(badge.getAttribute("title")).toBe(t("missions.experimentalRun.tooltip"));
    ui.unmount();

    seedStore({ runs: [{ ...run, binding_snapshot: compatibleBinding() }] });
    ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=detail-experimental-badge]")).toBeNull();
    ui.unmount();

    // 11 §8: 배지는 이 할 일에 필요한 기능만 본다 — 선택 기능의 동의로는 붙지 않는다.
    const optional = compatibleBinding();
    optional.capabilities.steer = { supported: true, reason_code: "experimental_opt_in" };
    optional.capabilities.resume = { supported: true, reason_code: "experimental_opt_in" };
    seedStore({ runs: [{ ...run, binding_snapshot: optional }] });
    ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={noop} />);
    expect(ui.container.querySelector("[data-testid=detail-experimental-badge]")).toBeNull();
    ui.unmount();
  });
});
