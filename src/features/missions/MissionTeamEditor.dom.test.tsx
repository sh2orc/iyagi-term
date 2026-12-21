/**
 * MissionTeamEditor: 역할별 모델 연결 교체, 필수 역할 보호, 지원하지 않는 연결 비활성,
 * 허용 목록 합집합 저장, 편집할 수 없는 상태 안내.
 */

import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { getMissionClientVersion, setMissionClient } from "./clientAccess";
import { applyConnection, useMissionConnectionStore } from "./missionConnection";
import { newBinding } from "./configuration";
import { bindingLabel, roleLabel } from "./labels";
import { MissionTeamEditor } from "./MissionTeamEditor";
import { useMissionStore } from "./store";
import {
  click, compatibleBinding, fakeDecision, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi,
  resetAllMissionState, seedStore, setValue,
} from "./testSupport";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});
afterEach(() => vi.unstubAllGlobals());

const result = (missionId: string) => ({ mission_id: missionId, revision: "6", event_seq: "6", entity_ids: [] });

/** lead·builder·reviewer·integrator를 모두 허용하고 lead·builder만 배정한 작업. */
function teamRig(state: "running" | "completed" = "running") {
  const client = installMockClient();
  const lead = { ...compatibleBinding(), label: "Lead model" };
  const other = { ...compatibleBinding(), label: "Other model" };
  const unsupported = { ...newBinding(), label: "Unverified" };
  const mission = fakeMission({ state });
  mission.policy.allowed_roles = ["lead", "builder", "reviewer", "integrator"];
  mission.policy.allowed_binding_ids = [lead.id];
  mission.policy.require_independent_review = false;
  mission.role_bindings = [
    { role: "lead", primary_binding_id: lead.id, fallback_binding_ids: [] },
    { role: "builder", primary_binding_id: lead.id, fallback_binding_ids: [] },
  ];
  seedStore({ missions: [mission] });
  client.bindingList = vi.fn(async () => ({ bindings: [lead, other, unsupported] }));
  return { client, mission, lead, other, unsupported };
}

it("표시 이름과 Effort가 같은 연결을 팀 전체·역할·대체 모델에서 같은 번호로 구분한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const pair = [lead, other].map(binding => ({ ...binding, label: "Shared", model_id: "alpha", effort: "high" }));
  vi.mocked(client.bindingList).mockResolvedValue({ bindings: pair });
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    for (const binding of pair) {
      const suffix = binding.id.slice(-6);
      for (const testId of ["team-common", "team-pick-builder"]) {
        const option = ui.container.querySelector(`[data-testid="${testId}"] option[value="${binding.id}"]`);
        expect(option?.textContent).toContain("Effort high · " + suffix);
      }
    }
    const backup = ui.container.querySelector(`[data-testid=team-row-builder] [data-fallback-id="${other.id}"]`);
    expect(backup?.closest("label")?.textContent).toContain("Effort high · " + other.id.slice(-6));
  } finally { ui.unmount(); client.dispose(); }
});

it("같은 연결의 설정 변경은 일괄 선택과 별도로 확인하고, 시작 이력이 있는 작업은 상세에서만 연다", async () => {
  const { client, mission, lead, other } = teamRig();
  const changed = { binding_id: lead.id, blocked_code: "binding_changed", attempt_count: 0 };
  const held = fakeTask(mission.id, "blocked", changed);
  const tried = fakeTask(mission.id, "blocked", { ...changed, attempt_count: 1 });
  const unsupported = fakeTask(mission.id, "blocked", {
    binding_id: other.id, blocked_code: "capability_scoped_write", attempt_count: 0,
  });
  seedStore({ tasks: [held, tried, unsupported] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} onOpenTask={vi.fn()} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector<HTMLDetailsElement>(".mission-team-exceptions")?.open).toBe(true);
    expect(ui.container.querySelectorAll(".mission-team-confirm button")).toHaveLength(2);
    const confirmations = ui.container.querySelectorAll<HTMLInputElement>(".mission-team-confirm input");
    expect(confirmations).toHaveLength(1);
    const all = ui.container.querySelector<HTMLInputElement>("[data-testid=team-include-waiting]")!;
    const transfer = ui.container.querySelector<HTMLInputElement>(".mission-team-assignment:not(.mission-team-confirm) input")!;
    click(all);
    expect(transfer.checked).toBe(true);
    expect(confirmations[0].checked).toBe(false);
    click(confirmations[0]);
    click(all);
    expect(transfer.checked).toBe(false);
    expect(confirmations[0].checked).toBe(true);
    expect(all.indeterminate).toBe(false);
    click(ui.container.querySelector("[data-testid=team-save]"));
    await flushAsync();
    expect(update.mock.calls[0][0].unstarted_assignments).toEqual([{
      task_id: held.id, previous_binding_id: lead.id, binding_id: lead.id, expected_binding_revision: lead.revision,
    }]);
  } finally { ui.unmount(); }
});

it("여러 역할이 같은 잘못된 자원 설정을 쓰면 해당 모델의 설정 링크를 한 번만 표시한다", async () => {
  const { mission, lead } = teamRig();
  lead.resource_policy = { ...lead.resource_policy, cpu_slots: 0 };
  const settings = vi.fn();
  const ui = renderUi(<MissionTeamEditor mission={mission} onOpenSettings={settings} />);
  try {
    await flushAsync();
    const common = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-common]")!;
    expect([...common.options].some(option => option.value === lead.id)).toBe(false);
    const links = ui.container.querySelectorAll(".mission-area-error button");
    expect(links).toHaveLength(1);
    click(links[0]);
    expect(settings).toHaveBeenCalledWith(lead.id);
  } finally { ui.unmount(); }
});

it.each(["defaults", "all", "one"])("팀 저장은 선택한 시작 전 배정만 한 요청에 포함한다 (%s)", async scope => {
  const { client, mission, lead, other } = teamRig();
  const options = { binding_id: lead.id, attempt_count: 0 };
  const ready = fakeTask(mission.id, "ready", options);
  const planned = fakeTask(mission.id, "planned", options);
  const retry = fakeTask(mission.id, "ready", { ...options, attempt_count: 1 });
  const running = fakeTask(mission.id, "running", options);
  const run = fakeRun(mission.id, running, "running", { binding_snapshot: lead });
  const decision = fakeTask(mission.id, "planned", options);
  const check = fakeTask(mission.id, "ready", { ...options, kind: "verify" });
  seedStore({ tasks: [ready, planned, retry, running, decision, check], runs: [run],
    decisions: [fakeDecision(mission.id, { affected_task_ids: [decision.id] })] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} onOpenTask={vi.fn()} />);
  try {
    await flushAsync();
    setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-common]")!, other.id);
    const all = ui.container.querySelector<HTMLInputElement>("[data-testid=team-include-waiting]")!;
    expect(all.checked).toBe(false);
    click(ui.container.querySelector(".mission-team-exceptions summary"));
    const rows = ui.container.querySelectorAll<HTMLInputElement>(".mission-team-assignment input");
    expect(rows).toHaveLength(2);
    if (scope !== "defaults") click(all);
    if (scope === "one") {
      click(rows[1]);
      expect(all.indeterminate).toBe(true);
    }
    click(ui.container.querySelector("[data-testid=team-save]"));
    await flushAsync();
    expect(update).toHaveBeenCalledOnce();
    const params = update.mock.calls[0][0];
    if (scope === "defaults") {
      expect(params).not.toHaveProperty("unstarted_assignments");
    } else {
      const selected = scope === "all" ? [ready, planned] : [ready];
      expect(params.unstarted_assignments).toEqual(selected.map(task => ({
        task_id: task.id, previous_binding_id: lead.id, binding_id: other.id, expected_binding_revision: other.revision,
      })));
      expect(ui.container.querySelector("[data-testid=team-saved]")?.textContent)
        .toBe(t("missions.team.savedMoves", { count: selected.length }));
    }
  } finally { ui.unmount(); }
});

it("기존 팀 모델로 대기 작업만 변경할 때 추가된 할 일은 제외하고 실행을 시작하면 선택을 다시 확인한다", async () => {
  const { client, mission, other } = teamRig();
  const options = { binding_id: other.id, attempt_count: 0 };
  const first = fakeTask(mission.id, "blocked", { ...options, blocked_code: "binding_unavailable" });
  seedStore({ tasks: [first] });
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const editor = <MissionTeamEditor mission={mission} onOpenTask={vi.fn()} />;
  const ui = renderUi(editor);
  try {
    await flushAsync();
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    expect(save.disabled).toBe(true);
    click(ui.container.querySelector("[data-testid=team-include-waiting]"));
    expect(save.disabled).toBe(false);
    const second = fakeTask(mission.id, "planned", options);
    seedStore({ tasks: [second] });
    await flushAsync();
    expect(ui.container.querySelector<HTMLInputElement>("[data-testid=team-include-waiting]")?.indeterminate).toBe(true);
    seedStore({ tasks: [{ ...first, state: "running", attempt_count: 1 }] });
    await flushAsync();
    expect(save.disabled).toBe(true);
    expect(ui.container.textContent).toContain(t("missions.team.selectionChanged"));
    expect(update).not.toHaveBeenCalled();
    click(ui.container.querySelector(".mission-area-error button"));
    expect(ui.container.querySelector<HTMLInputElement>("[data-testid=team-include-waiting]")?.checked).toBe(false);
  } finally { ui.unmount(); }
});

it("팀 공통 모델은 필수 역할과 배정된 역할에만 적용하고 이전 대체 모델을 해제한다", async () => {
  const { client, mission, lead, other, unsupported } = teamRig();
  const backup = { ...compatibleBinding(), runtime: "claude" as const };
  const low = { ...lead, label: "Codex · shared", model_id: "shared", effort: "low" };
  const high = { ...other, label: low.label, model_id: low.model_id, effort: "high" };
  client.bindingList = async () => ({ bindings: [low, high, backup, unsupported] });
  mission.policy.require_independent_review = true;
  mission.role_bindings[1].fallback_binding_ids = [backup.id];
  mission.policy.allowed_binding_ids.push(backup.id);
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const common = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-common]")!;
    expect([...common.options].map(option => option.textContent)).toEqual(expect.arrayContaining([
      "Codex · shared · Effort low", "Codex · shared · Effort high",
    ]));
    expect([...common.options].some(option => option.value === unsupported.id)).toBe(false);
    setValue(common, high.id);
    expect(ui.container.querySelector("[data-testid=team-missing-required]")).toBeNull();
    expect(ui.container.querySelector(".mission-team-expand")?.getAttribute("aria-expanded")).toBe("false");
    click(ui.container.querySelector("[data-testid=team-save]"));
    await flushAsync();
    const saved = update.mock.calls[0][0];
    expect(saved.role_bindings).toEqual(["lead", "builder", "reviewer"].map(role => ({
      role, primary_binding_id: high.id, fallback_binding_ids: [],
    })));
    expect(saved.policy.allowed_binding_ids).toEqual([low.id, backup.id, high.id]);
  } finally { ui.unmount(); }
});

it("공통 모델을 고른 뒤 변경을 취소하면 이전 역할과 대체 순서를 복원한다", async () => {
  const { client, mission, lead, other } = teamRig();
  mission.role_bindings[1].fallback_binding_ids = [other.id];
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const common = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-common]")!;
    setValue(common, other.id);
    click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.team.reset"))!);
    expect(common.value).toBe("");
    expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!.value).toBe(lead.id);
    expect(ui.container.querySelector<HTMLInputElement>("[data-testid=team-row-builder] [data-fallback-id]")!.checked).toBe(true);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!.disabled).toBe(true);
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("선택 역할을 해제하면 빠질 대체 모델을 저장 전에 알리고 취소하면 순서를 복원한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const backup = { ...compatibleBinding(), label: "Review backup" };
  mission.policy.allowed_binding_ids.push(other.id, backup.id);
  mission.role_bindings.push({
    role: "reviewer", primary_binding_id: lead.id, fallback_binding_ids: [backup.id, other.id],
  });
  client.bindingList = vi.fn(async () => ({ bindings: [lead, other, backup] }));
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const reviewer = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-reviewer]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    setValue(reviewer, "");
    const warning = document.getElementById(save.getAttribute("aria-describedby")!)!;
    expect(warning.getAttribute("role")).toBe("status");
    expect(warning.textContent).toContain(t("missions.team.clearingBackups"));
    expect(warning.textContent).toContain(roleLabel(t, "reviewer"));
    expect(warning.textContent).toContain([bindingLabel(backup), bindingLabel(other)].join(", "));
    expect(warning.textContent).not.toContain(bindingLabel(lead));
    click([...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.team.reset"))!);
    expect(warning.isConnected).toBe(false);
    expect(save.hasAttribute("aria-describedby")).toBe(false);
    expect(reviewer.value).toBe(lead.id);
    expect(ui.container.querySelector("[data-testid=team-row-reviewer] summary small")?.textContent)
      .toBe([bindingLabel(backup), bindingLabel(other)].join(" → "));
    expect(save.disabled).toBe(true);
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("이미 배정된 할 일은 실행 당시 모델과 Effort를 표시하고 저장 없이 상세를 연다", async () => {
  const { client, mission, lead, other } = teamRig();
  const task = fakeTask(mission.id, "running", { binding_id: lead.id });
  const run = fakeRun(mission.id, task, "running", {
    binding_snapshot: { ...lead, runtime: "claude", effort: "high" }, observed_model: "opus",
  });
  const done = fakeTask(mission.id, "succeeded", { binding_id: lead.id });
  const unassigned = fakeTask(mission.id, "planned");
  seedStore({ missions: [mission], tasks: [task, done, unassigned], runs: [run] });
  const open = vi.fn();
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<MissionTeamEditor mission={mission} onOpenTask={open} />);
  try {
    await flushAsync();
    setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-common]")!, other.id);
    click(ui.container.querySelector(".mission-team-exceptions summary"));
    const links = ui.container.querySelectorAll(".mission-team-exceptions button");
    expect(links).toHaveLength(1);
    expect(links[0].textContent).toContain("Claude Code · opus · Effort high");
    click(links[0]);
    expect(open).toHaveBeenCalledWith(task.id);
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("선택 후 같은 연결의 Effort가 바뀌면 이전 선택을 저장하지 않고 목록을 새로 읽는다", async () => {
  const { client, mission, other, lead } = teamRig();
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-common]")!, other.id);
    client.bindingList = async () => ({ bindings: [lead, { ...other, effort: "high", revision: "1" }] });
    click(ui.container.querySelector("[data-testid=team-save]"));
    await flushAsync();
    expect(update).not.toHaveBeenCalled();
    expect(ui.container.querySelector("[data-testid=team-common]")?.textContent).toContain("Effort high");
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!.disabled).toBe(true);
  } finally { ui.unmount(); }
});

it.each(["primary", "fallback"])("유지한 Lead 연결의 설정이 바뀌면 Builder 편집을 보존하고 다시 저장하기를 기다린다 · %s", async mode => {
  const { client, mission, lead, other } = teamRig();
  const backup = { ...compatibleBinding(), model_id: "backup" };
  mission.role_bindings[0].fallback_binding_ids = [backup.id];
  mission.policy.allowed_binding_ids.push(backup.id);
  client.bindingList = vi.fn().mockResolvedValueOnce({ bindings: [lead, backup, other] })
    .mockResolvedValue({ bindings: [
      mode === "primary" ? { ...lead, model_id: "updated-lead", revision: "1" } : lead,
      mode === "fallback" ? { ...backup, effort: "high", revision: "1" } : backup,
      other,
    ] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const builder = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const save = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    setValue(builder(), other.id);
    click(save());
    await flushAsync();
    expect(update).not.toHaveBeenCalled();
    expect(builder().value).toBe(other.id);
    expect(ui.container.textContent).toContain(t("missions.teamPicker.changed", { roles: roleLabel(t, "lead") }));
    const row = ui.container.querySelector("[data-testid=team-row-lead]")!;
    expect(row.querySelector("details")?.open).toBe(mode === "fallback");
    expect(ui.container.querySelector<HTMLDetailsElement>("[data-testid=team-row-builder] details")?.open).toBe(false);
    if (mode === "primary") {
      expect(row.querySelector("select")?.selectedOptions[0].textContent).toContain("updated-lead");
      expect(row.textContent).not.toContain(t("missions.team.backupChanged"));
    } else {
      const label = row.querySelector("input:checked")?.closest("label");
      expect(label?.textContent).toContain("Effort high");
      expect(label?.textContent).toContain(t("missions.team.backupChanged"));
      expect(row.querySelector("input:not(:checked)")?.closest("label")?.textContent)
        .not.toContain(t("missions.team.backupChanged"));
    }
    expect(save().disabled).toBe(false);
    click(save());
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].role_bindings).toEqual([
      mission.role_bindings[0], { role: "builder", primary_binding_id: other.id, fallback_binding_ids: [] },
    ]);
    expect(ui.container.textContent).not.toContain(t("missions.team.backupChanged"));
  } finally { ui.unmount(); client.dispose(); }
});

it("변경된 대체 모델 하나를 해제해도 나머지 표시는 저장 실패 후까지 유지한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const backups = ["first", "second"].map(model_id => ({ ...compatibleBinding(), model_id }));
  mission.role_bindings[0].fallback_binding_ids = backups.map(b => b.id);
  mission.policy.allowed_binding_ids.push(...backups.map(b => b.id));
  client.bindingList = vi.fn().mockResolvedValueOnce({ bindings: [lead, other, ...backups] })
    .mockResolvedValue({ bindings: [lead, other, ...backups.map(b => ({ ...b, effort: "high", revision: "1" }))] });
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("INTERNAL", "failed"))
    .mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const save = () => click(ui.container.querySelector("[data-testid=team-save]"));
    const backup = (index: number) => ui.container.querySelector<HTMLInputElement>(
      `[data-testid=team-row-lead] [data-fallback-id="${backups[index].id}"]`)!;
    const marker = t("missions.team.backupChanged");
    setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!, other.id);
    save();
    await flushAsync();
    expect(update).not.toHaveBeenCalled();
    expect(backup(0).closest("label")?.textContent).toContain(marker);
    expect(backup(1).closest("label")?.textContent).toContain(marker);
    backup(0).focus();
    click(backup(0));
    expect(document.activeElement).toBe(backup(0));
    expect(backup(0).closest("details")?.open).toBe(true);
    expect(backup(0).closest("label")?.textContent).not.toContain(marker);
    expect(backup(1).closest("label")?.textContent).toContain(marker);
    save();
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(backup(1).closest("label")?.textContent).toContain(marker);
    save();
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1][0].role_bindings[0].fallback_binding_ids).toEqual([backups[1].id]);
    expect(ui.container.textContent).not.toContain(marker);
  } finally { ui.unmount(); client.dispose(); }
});

it("공통 모델의 Effort에서 해당 연결 설정을 열고 팀 배정은 저장하지 않는다", async () => {
  const { client, mission, lead } = teamRig();
  const settings = vi.fn();
  const update = vi.spyOn(client, "missionPolicyUpdate");
  const ui = renderUi(<MissionTeamEditor mission={mission} onOpenSettings={settings} />);
  try {
    await flushAsync();
    const toggle = ui.container.querySelector(".mission-team-expand")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    click(ui.container.querySelector(".mission-team-options button[aria-label]"));
    expect(settings).toHaveBeenCalledWith(lead.id);
    expect(update).not.toHaveBeenCalled();
    click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  } finally { ui.unmount(); }
});

it.each(["누락", "비활성", "읽기 미지원"])("저장 직전 Lead 기본 연결이 무효가 되면 Builder 편집을 유지하고 교체를 기다린다 · %s", async mode => {
  const { client, mission, lead, other } = teamRig();
  const replacement = { ...compatibleBinding(), label: "New lead" };
  const changed = mode === "누락" ? [] : mode === "비활성" ? [{ ...lead, enabled: false }]
    : [{ ...lead, capabilities: { ...lead.capabilities, read_only: { supported: false, reason_code: "unsupported" } } }];
  client.bindingList = vi.fn().mockResolvedValueOnce({ bindings: [lead, other, replacement] })
    .mockResolvedValue({ bindings: [...changed, other, replacement] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const pick = (role: string) => ui.container.querySelector<HTMLSelectElement>(`[data-testid=team-pick-${role}]`)!;
    const save = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    click(ui.container.querySelector(".mission-team-expand[aria-expanded=false]"));
    setValue(pick("builder"), other.id);
    click(save());
    await flushAsync();
    expect(update).not.toHaveBeenCalled();
    expect(pick("builder").value).toBe(other.id);
    expect(pick("lead").getAttribute("aria-invalid")).toBe("true");
    expect(save().disabled).toBe(true);
    setValue(pick("lead"), replacement.id);
    expect(save().disabled).toBe(false);
    click(save());
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].role_bindings).toEqual([
      { role: "lead", primary_binding_id: replacement.id, fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: other.id, fallback_binding_ids: [] },
    ]);
  } finally { ui.unmount(); client.dispose(); }
});

it("Builder 저장 직전에 사라진 Lead 대체 연결은 직접 제외할 때까지 저장하지 않는다", async () => {
  const { client, mission, lead, other } = teamRig();
  const backup = compatibleBinding();
  mission.role_bindings[0].fallback_binding_ids = [backup.id];
  mission.policy.allowed_binding_ids.push(backup.id);
  client.bindingList = vi.fn().mockResolvedValueOnce({ bindings: [lead, other, backup] })
    .mockResolvedValue({ bindings: [lead, other] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const builder = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const save = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    setValue(builder(), other.id);
    click(save());
    await flushAsync();
    expect(update).not.toHaveBeenCalled();
    expect(builder().value).toBe(other.id);
    expect(save().disabled).toBe(true);
    expect(ui.container.querySelector("[data-testid=team-blocked-backups]")).not.toBeNull();
    click(ui.container.querySelector("[data-testid=team-remove-unavailable-lead]"));
    expect(ui.container.querySelector("[data-testid=team-blocked-backups]")).toBeNull();
    expect(save().disabled).toBe(false);
    click(save());
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].role_bindings).toEqual([
      { role: "lead", primary_binding_id: lead.id, fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: other.id, fallback_binding_ids: [] },
    ]);
  } finally { ui.unmount(); client.dispose(); }
});

it.each([false, true])("기본 모델과 대체 순서를 유지하며 누락된 대체 연결만 제외한다 (남은 후보 %s)", async hasBackups => {
  const { client, mission, lead, other } = teamRig();
  const missing = compatibleBinding();
  const last = { ...compatibleBinding(), label: "Last model" };
  const kept = hasBackups ? [other.id, last.id] : [];
  mission.role_bindings[1].fallback_binding_ids = hasBackups ? [other.id, missing.id, last.id] : [missing.id];
  mission.policy.allowed_binding_ids = [lead.id, missing.id, ...kept];
  client.bindingList = vi.fn(async () => ({ bindings: hasBackups ? [lead, last, other] : [lead] }));
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    expect(save.disabled).toBe(true);
    if (hasBackups) {
      const details = ui.container.querySelector<HTMLDetailsElement>("[data-testid=team-row-builder] details")!;
      expect(details.open).toBe(false);
      expect(details.querySelector("summary")?.textContent).toContain(t("missions.team.fallback", { count: 2 }));
      expect(details.querySelector("summary small")?.textContent).toBe([bindingLabel(other), bindingLabel(last)].join(" → "));
      for (const [index, id] of kept.entries()) {
        const checkbox = details.querySelector(`[data-fallback-id="${id}"]`)!;
        expect(checkbox.closest("label")?.querySelector("b")?.textContent).toBe(String(index + 1));
      }
    }
    click(ui.container.querySelector("[data-testid=team-remove-unavailable-builder]"));
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=team-pick-builder]"));
    expect(ui.container.querySelector("[data-testid=team-remove-unavailable-builder]")).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.team.clearingBackups"));
    expect(save.disabled).toBe(false);
    expect(update).not.toHaveBeenCalled();
    click(save);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].role_bindings).toEqual([
      mission.role_bindings[0],
      { role: "builder", primary_binding_id: lead.id, fallback_binding_ids: kept },
    ]);
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["추가", "해제"])("정상 대체 모델을 %s해도 사용할 수 없는 연결은 직접 제외할 때까지 유지한다", async mode => {
  const { client, mission, lead, other } = teamRig();
  const blocked = { ...compatibleBinding(), auth_route: "api_key" as const };
  const kept = { ...compatibleBinding(), label: "Keep" };
  const adding = mode === "추가";
  mission.role_bindings[1].fallback_binding_ids = adding ? [blocked.id, kept.id] : [other.id, blocked.id, kept.id];
  mission.policy.allowed_binding_ids.push(blocked.id, kept.id, other.id);
  // 추가 시 목록에서 사라진 연결, 해제 시 인증 방식이 달라진 연결을 확인한다.
  client.bindingList = vi.fn(async () => ({ bindings: [lead, other, kept, ...(adding ? [] : [blocked])] }));
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const row = ui.container.querySelector("[data-testid=team-row-builder]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    click(row.querySelector("summary"));
    const option = row.querySelector<HTMLInputElement>(`[data-fallback-id="${other.id}"]`)!;
    click(option);
    expect(option.checked).toBe(adding);
    expect(ui.container.querySelector("[data-testid=team-blocked-backups]")).not.toBeNull();
    expect(save.disabled).toBe(true);
    expect(update).not.toHaveBeenCalled();
    click(row.querySelector("[data-testid=team-remove-unavailable-builder]"));
    expect(save.disabled).toBe(false);
    expect(update).not.toHaveBeenCalled();
    click(save);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].role_bindings).toEqual([
      mission.role_bindings[0],
      { role: "builder", primary_binding_id: lead.id, fallback_binding_ids: adding ? [kept.id, other.id] : [kept.id] },
    ]);
  } finally { ui.unmount(); client.dispose(); }
});

it("대체 모델을 해제하지 않고 순위를 바꾸고 원래 순서로 복원하거나 저장한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const second = { ...compatibleBinding(), label: "Second" };
  const third = { ...compatibleBinding(), label: "Third" };
  const original = [other.id, second.id, third.id];
  mission.role_bindings[1].fallback_binding_ids = original;
  mission.policy.allowed_binding_ids.push(...original);
  client.bindingList = vi.fn(async () => ({ bindings: [lead, second, third, other] }));
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const row = ui.container.querySelector("[data-testid=team-row-builder]")!;
    click(row.querySelector("summary"));
    const rank = (id: string) => row.querySelector<HTMLSelectElement>(`[data-fallback-priority="${id}"]`)!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    const select = rank(third.id);
    expect(select.getAttribute("aria-label")).toContain(bindingLabel(third));
    select.focus();
    setValue(select, "1");
    expect(document.activeElement).toBe(select);
    expect(original.map(id => rank(id).value)).toEqual(["2", "3", "1"]);
    expect(row.querySelectorAll("input:checked")).toHaveLength(3);
    expect(row.querySelector("summary small")?.textContent)
      .toBe([third, other, second].map(b => bindingLabel(b)).join(" → "));
    expect(save.disabled).toBe(false);
    setValue(select, "3");
    expect(save.disabled).toBe(true);
    setValue(select, "2");
    expect(update).not.toHaveBeenCalled();
    click(save);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].role_bindings).toEqual([
      mission.role_bindings[0],
      { role: "builder", primary_binding_id: lead.id, fallback_binding_ids: [other.id, third.id, second.id] },
    ]);
  } finally { ui.unmount(); client.dispose(); }
});

it("같은 구독 방식의 대체 모델만 명시적으로 추가하고 기본 배정은 유지한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const paid = compatibleBinding();
  client.bindingList = async () => ({ bindings: [
    { ...lead, auth_route: "subscription" }, { ...other, auth_route: "subscription" }, { ...paid, auth_route: "api_key" },
  ] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const options = ui.container.querySelectorAll<HTMLInputElement>("[data-testid=team-row-builder] [data-fallback-id]");
    expect(options).toHaveLength(1);
    expect(options[0].dataset.fallbackId).toBe(other.id);
    expect(options[0].checked).toBe(false);
    click(options[0]);
    click(ui.container.querySelector("[data-testid=team-save]"));
    await flushAsync();
    const saved = update.mock.calls[0][0];
    expect(saved.role_bindings[1]).toEqual({ role: "builder", primary_binding_id: lead.id, fallback_binding_ids: [other.id] });
    expect(saved.policy.allowed_binding_ids).toEqual([lead.id, other.id]);
  } finally { ui.unmount(); }
});

it("필수 역할은 비울 수 없고 선택 역할만 `맡기지 않음`을 가진다", async () => {
  const { mission } = teamRig();
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  await flushAsync();
  const options = (role: string) =>
    [...ui.container.querySelectorAll<HTMLOptionElement>(`[data-testid=team-pick-${role}] option`)].map((o) => o.textContent);
  expect(options("lead")).not.toContain(t("missions.team.unassigned"));
  expect(options("builder")).not.toContain(t("missions.team.unassigned"));
  // 독립 리뷰가 꺼져 있으면 reviewer도 선택 역할이다.
  expect(options("reviewer")).toContain(t("missions.team.unassigned"));
  expect(options("integrator")).toContain(t("missions.team.unassigned"));
  expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!.disabled).toBe(true);
  ui.unmount();
});

it("독립 리뷰가 켜져 있으면 필수 reviewer에 오류를 연결하고 배정 후 저장을 허용한다", async () => {
  const { mission, other } = teamRig();
  const reviewed = { ...mission, policy: { ...mission.policy, require_independent_review: true } };
  seedStore({ missions: [reviewed] });
  const ui = renderUi(<MissionTeamEditor mission={reviewed} />);
  await flushAsync();
  const options = [...ui.container.querySelectorAll<HTMLOptionElement>("[data-testid=team-pick-reviewer] option")];
  expect(options.map((o) => o.textContent)).not.toContain(t("missions.team.unassigned"));
  const alert = ui.container.querySelector('[data-testid=team-missing-required][role="alert"]')!;
  expect(alert.textContent)
    .toBe(t("missions.team.missingRequired", { roles: t("missions.role.reviewer") }));
  const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
  const reviewer = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-reviewer]")!;
  expect(save.disabled).toBe(true);
  expect(reviewer.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(reviewer.getAttribute("aria-describedby")!)).toBe(alert);
  expect(ui.container.querySelector("[data-testid=team-pick-builder]")!.hasAttribute("aria-invalid")).toBe(false);
  setValue(reviewer, other.id);
  expect(alert.isConnected).toBe(false);
  expect(reviewer.hasAttribute("aria-invalid")).toBe(false);
  expect(reviewer.hasAttribute("aria-describedby")).toBe(false);
  expect(save.disabled).toBe(false);
  ui.unmount();
});

it("사라진 연결을 교체하거나 배정 해제하기 전에는 다른 역할을 바꿔도 저장할 수 없다", async () => {
  const { mission, lead, other } = teamRig();
  const gone = compatibleBinding();
  mission.policy.allowed_binding_ids.push(gone.id);
  mission.role_bindings = [
    { ...mission.role_bindings[0], primary_binding_id: gone.id },
    mission.role_bindings[1],
    { role: "integrator", primary_binding_id: gone.id, fallback_binding_ids: [] },
  ];
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const pick = (role: string) => ui.container.querySelector<HTMLSelectElement>(`[data-testid=team-pick-${role}]`)!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    setValue(pick("builder"), other.id);
    expect(save.disabled).toBe(true);
    expect(pick("lead").getAttribute("aria-invalid")).toBe("true");
    setValue(pick("lead"), lead.id);
    expect(save.disabled).toBe(true);
    expect(pick("integrator").getAttribute("aria-invalid")).toBe("true");
    setValue(pick("integrator"), "");
    expect(save.disabled).toBe(false);
    expect(ui.container.querySelector('[aria-invalid="true"]')).toBeNull();
    expect(pick("builder").value).toBe(other.id);
  } finally {
    ui.unmount();
  }
});

it("역할이 맡는 할 일을 지원하지 않는 연결은 고를 수 없다", async () => {
  const { mission, unsupported } = teamRig();
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  await flushAsync();
  const option = [...ui.container.querySelectorAll<HTMLOptionElement>("[data-testid=team-pick-lead] option")]
    .find((o) => o.value === unsupported.id)!;
  expect(option.disabled).toBe(true);
  expect(option.textContent).toBe(t("missions.team.unsupportedOption", { model: "Unverified" }));
  ui.unmount();
});

it("이름과 모델이 같은 연결을 CLI로 구분해 선택한 Builder 연결만 저장한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const shared = { label: "Project", model_id: "shared-model" };
  client.bindingList = vi.fn(async () => ({ bindings: [
    { ...lead, ...shared },
    { ...other, ...shared, runtime: "opencode" as const },
  ] }));
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const builder = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    expect(builder.selectedOptions[0].textContent).toBe("Codex · Project · shared-model");
    const option = [...builder.options].find(item => item.textContent === "OpenCode · Project · shared-model");
    expect(option?.disabled).toBe(false);
    setValue(builder, option!.value);
    click(ui.container.querySelector("[data-testid=team-save]")!);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].role_bindings).toEqual([
      { role: "lead", primary_binding_id: lead.id, fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: other.id, fallback_binding_ids: [] },
    ]);
  } finally { ui.unmount(); }
});

it("모델을 바꾸면 새 연결을 허용 목록에 더해 policy.update로 저장한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} onClose={() => undefined} />);
  await flushAsync();
  setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!, other.id);
  setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-integrator]")!, other.id);
  click(ui.container.querySelector("[data-testid=team-save]")!);
  await flushAsync();
  expect(update).toHaveBeenCalledTimes(1);
  const params = update.mock.calls[0][0];
  expect(params.expected_revision).toBe(mission.revision);
  expect(params.role_bindings).toEqual([
    { role: "lead", primary_binding_id: lead.id, fallback_binding_ids: [] },
    { role: "builder", primary_binding_id: other.id, fallback_binding_ids: [] },
    { role: "integrator", primary_binding_id: other.id, fallback_binding_ids: [] },
  ]);
  // 허용 목록은 더하기만 한다 — 실행 중인 Run이 쓰는 연결을 지우지 않는다.
  expect([...params.policy.allowed_binding_ids].sort()).toEqual([lead.id, other.id].sort());
  expect(ui.container.querySelector("[data-testid=team-saved]")!.textContent).toBe(t("missions.team.saved"));
  ui.unmount();
});

it.each([false, true])("데몬 연결이 복구되면 저장 없이 모델 목록과 기존 선택을 복원한다 (편집 중 %s)", async editing => {
  const { client, mission, lead, other } = teamRig();
  const update = vi.spyOn(client, "missionPolicyUpdate");
  if (!editing) setMissionClient(null);
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const builder = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const save = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    if (editing) {
      click(ui.container.querySelector(".mission-team-expand[aria-expanded=false]"));
      setValue(builder(), other.id);
      expect(save().disabled).toBe(false);
      act(() => setMissionClient(null));
      await flushAsync();
    }
    expect(save().disabled).toBe(true);
    expect(ui.container.textContent).toContain(t("missions.detail.reassignLoadFailed"));
    expect(ui.container.querySelector("[data-action=retry]")?.getAttribute("aria-label"))
      .toContain(t("missions.detail.refreshBindings"));
    const added = { ...compatibleBinding(), model_id: "available-after-reconnect" };
    client.bindingList = vi.fn(async () => ({ bindings: [lead, other, added] }));
    act(() => setMissionClient(client));
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
    expect(builder().textContent).toContain(added.model_id);
    expect(builder().value).toBe(editing ? other.id : lead.id);
    expect(save().disabled).toBe(!editing);
    expect(update).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("같은 클라이언트가 재연결되면 이전 모델 목록의 늦은 응답을 무시한다", async () => {
  const previous = useMissionConnectionStore.getState();
  const { client, mission, lead, other } = teamRig();
  const update = vi.spyOn(client, "missionPolicyUpdate");
  let finish!: () => void;
  client.bindingList = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ bindings: [lead] });
  })).mockResolvedValue({ bindings: [lead, other] });
  applyConnection("connected", 1);
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    act(() => applyConnection("disconnected", 1));
    expect(ui.container.textContent).toContain(t("missions.control.offline"));
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    act(() => applyConnection("connected", 2));
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(2);
    expect(ui.container.textContent).toContain(other.label);
    finish();
    await flushAsync();
    expect(ui.container.textContent).toContain(other.label);
    expect(update).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionConnectionStore.setState(previous);
    client.dispose();
  }
});

it.each(["success", "REVISION_CONFLICT"])("재연결 이전 저장 응답으로 초안을 지우거나 다시 제출하지 않는다 · %s", async response => {
  const previous = useMissionConnectionStore.getState();
  const { client, mission, other } = teamRig();
  let finish!: () => void;
  const update = vi.spyOn(client, "missionPolicyUpdate").mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => response === "success" ? resolve(result(mission.id)) : reject(new RpcClientError("REVISION_CONFLICT", "changed"));
  })).mockResolvedValue(result(mission.id));
  const onSaved = vi.fn();
  applyConnection("connected", 1);
  const ui = renderUi(<MissionTeamEditor mission={mission} onSaved={onSaved} />);
  try {
    await flushAsync();
    const builder = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const save = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    click(ui.container.querySelector(".mission-team-expand[aria-expanded=false]"));
    setValue(builder(), other.id);
    click(save());
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    act(() => applyConnection("disconnected", 1));
    act(() => applyConnection("connected", 2));
    await flushAsync();
    finish();
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    expect(ui.container.textContent).toContain(t("missions.team.saveUnconfirmed"));
    expect(ui.container.textContent).not.toContain(t("missions.team.unsaved"));
    expect(ui.container.querySelector("[data-action=retry]")).toBeNull();
    expect(builder().value).toBe(other.id);
    expect(save().disabled).toBe(false);
    click(save());
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(ui.container.textContent).not.toContain(t("missions.team.saveUnconfirmed"));
  } finally {
    ui.unmount();
    useMissionConnectionStore.setState(previous);
    client.dispose();
  }
});

it.each([true, false])("재연결 후 새 배정과 대체 순서가 일치할 때만 미확인 안내를 해제한다 (응답 우선 %s)", async responseFirst => {
  const previous = useMissionConnectionStore.getState();
  const { client, mission, lead, other } = teamRig();
  const extra = { ...compatibleBinding(), model_id: "extra" };
  mission.policy.allowed_binding_ids.push(other.id, extra.id);
  mission.role_bindings[1].fallback_binding_ids = [other.id, extra.id];
  client.bindingList = vi.fn(async () => ({ bindings: [lead, other, extra] }));
  let finish!: () => void;
  const update = vi.spyOn(client, "missionPolicyUpdate").mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve(result(mission.id));
  }));
  const onSaved = vi.fn();
  applyConnection("connected", 1);
  const editor = (value: typeof mission) => <MissionTeamEditor mission={value} onSaved={onSaved} />;
  const ui = renderUi(editor(mission));
  try {
    await flushAsync();
    click(ui.container.querySelector("[data-testid=team-row-builder] summary"));
    setValue(ui.container.querySelector<HTMLSelectElement>(`[data-fallback-priority="${extra.id}"]`)!, "1");
    click(ui.container.querySelector("[data-testid=team-save]"));
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    act(() => applyConnection("connected", 2));
    await flushAsync();
    if (responseFirst) {
      finish();
      await flushAsync();
      ui.rerender(editor({ ...mission, revision: "6" }));
      expect(ui.container.textContent).toContain(t("missions.team.saveUnconfirmed"));
    }
    ui.rerender(editor({ ...mission, revision: "7", role_bindings: [
      mission.role_bindings[0], { ...mission.role_bindings[1], fallback_binding_ids: [extra.id, other.id] },
    ] }));
    if (!responseFirst) finish();
    await flushAsync();
    expect(ui.container.textContent).toContain(t("missions.team.matched"));
    expect(ui.container.textContent).not.toContain(t("missions.team.saveUnconfirmed"));
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!.disabled).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    useMissionConnectionStore.setState(previous);
    client.dispose();
  }
});

it("재연결 후 같은 버전의 상세 정보에서 선택한 할 일이 모두 이동해야 미확인 안내를 해제한다", async () => {
  const previous = useMissionConnectionStore.getState();
  const { syncMission } = useMissionStore.getState();
  const { client, mission, lead, other } = teamRig();
  const options = { binding_id: lead.id, attempt_count: 0 };
  const first = fakeTask(mission.id, "ready", options);
  const second = fakeTask(mission.id, "planned", options);
  seedStore({ tasks: [first, second] });
  let finish!: () => void;
  const update = vi.spyOn(client, "missionPolicyUpdate").mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve(result(mission.id));
  }));
  applyConnection("connected", 1);
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-common]")!, other.id);
    click(ui.container.querySelector("[data-testid=team-include-waiting]"));
    click(ui.container.querySelector("[data-testid=team-save]"));
    await flushAsync();
    const request = update.mock.calls[0][0];
    expect(request.unstarted_assignments).toHaveLength(2);
    const refresh = vi.fn(async () => {});
    const clientVersion = getMissionClientVersion();
    const oldConnection = { clientVersion, reconnects: useMissionConnectionStore.getState().reconnects };
    act(() => useMissionStore.setState({ syncMission: refresh, sync: { [mission.id]: {
      revision: mission.revision, atSeq: "5", hasSnapshot: true, snapshotConnection: oldConnection,
      loading: false, dirty: false, error: null, hintSeq: null,
    } } }));
    act(() => applyConnection("connected", 2));
    finish();
    await flushAsync();
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!.disabled).toBe(true);
    expect(ui.container.querySelectorAll(".mission-team-assignment input:checked")).toHaveLength(2);
    expect(ui.container.textContent).toContain(t("missions.team.syncBeforeRetry"));
    click([...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.sync.retry"))!);
    expect(refresh).toHaveBeenCalledWith(mission.id);
    expect(update).toHaveBeenCalledTimes(1);
    const latest = { ...mission, revision: "7", policy: request.policy, role_bindings: request.role_bindings };
    ui.rerender(<MissionTeamEditor mission={latest} />);
    const currentConnection = { clientVersion, reconnects: useMissionConnectionStore.getState().reconnects };
    const snapshot = (revision: string, secondId: string, snapshotConnection = currentConnection) => act(() => {
      seedStore({ tasks: [{ ...first, binding_id: other.id }, { ...second, binding_id: secondId }] });
      useMissionStore.setState({ sync: { [mission.id]: {
        revision, atSeq: revision, hasSnapshot: true, snapshotConnection, loading: false, dirty: false, error: null, hintSeq: null,
      } } });
    });
    snapshot("7", other.id, oldConnection);
    expect(ui.container.textContent).toContain(t("missions.team.syncBeforeRetry"));
    snapshot("7", other.id, { ...currentConnection, clientVersion: clientVersion - 1 });
    expect(ui.container.textContent).toContain(t("missions.team.syncBeforeRetry"));
    snapshot("6", other.id);
    expect(ui.container.textContent).toContain(t("missions.team.saveUnconfirmed"));
    expect(ui.container.textContent).not.toContain(t("missions.team.selectionChanged"));
    snapshot("7", lead.id);
    expect(ui.container.textContent).not.toContain(t("missions.team.syncBeforeRetry"));
    expect(ui.container.textContent).toContain(t("missions.team.selectionChanged"));
    expect(ui.container.textContent).toContain(t("missions.team.saveUnconfirmed"));
    snapshot("7", other.id);
    expect(ui.container.textContent).toContain(t("missions.team.matched"));
    expect(ui.container.textContent).not.toContain(t("missions.team.selectionChanged"));
    expect(ui.container.textContent).not.toContain(t("missions.team.saveUnconfirmed"));
    expect(update).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission });
    useMissionConnectionStore.setState(previous);
    client.dispose();
  }
});

it("팀 저장 중 다시 열어도 중복 제출하지 않고 실패 후 같은 배정을 재시도한다", async () => {
  const { client, mission, other } = teamRig();
  let fail!: () => void;
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new RpcClientError("INTERNAL", "offline"));
    }))
    .mockResolvedValue(result(mission.id));
  const mount = () => renderUi(<MissionTeamEditor mission={mission} />);
  let ui = mount();
  const builder = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
  const save = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
  try {
    await flushAsync();
    setValue(builder(), other.id);
    click(save());
    ui.unmount();
    ui = mount();
    await flushAsync();
    click(save());
    expect(update).toHaveBeenCalledTimes(1);
    expect(save().disabled).toBe(true);
    fail();
    await flushAsync();
    expect(builder().value).toBe(other.id);
    expect(save().disabled).toBe(false);
    click(ui.container.querySelector("[data-action=retry]"));
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1][0].role_bindings).toEqual(update.mock.calls[0][0].role_bindings);
    expect(ui.container.querySelector("[data-testid=team-saved]")).not.toBeNull();
  } finally {
    ui.unmount();
  }
});

it("팀 저장 재시도도 실패하면 편집값과 저장 초점을 유지해 다시 저장할 수 있다", async () => {
  const { client, mission, other } = teamRig();
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("INTERNAL", "socket closed"))
    .mockRejectedValueOnce(new RpcClientError("INTERNAL", "still offline"))
    .mockResolvedValueOnce(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const builder = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    setValue(builder, other.id);
    click(save);
    await flushAsync();
    expect(builder.value).toBe(other.id);
    const retry = ui.container.querySelector<HTMLButtonElement>("[data-action=retry]")!;
    retry.focus();
    click(retry);
    await flushAsync();
    expect(builder.value).toBe(other.id);
    expect(save.disabled).toBe(false);
    expect(document.activeElement === save).toBe(true);
    click(save);
    await flushAsync();
    expect(update.mock.calls.map(([request]) =>
      request.role_bindings.find(binding => binding.role === "builder")?.primary_binding_id,
    )).toEqual([other.id, other.id, other.id]);
    expect(ui.container.querySelector("[data-testid=team-saved]")).not.toBeNull();
    expect(ui.container.querySelector("[data-action=retry]")).toBeNull();
  } finally {
    ui.unmount();
  }
});

it("저장 실패 후 배정을 원래대로 되돌리면 이전 요청을 재시도하지 않고 새 변경만 저장한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("INTERNAL", "socket closed"))
    .mockResolvedValueOnce(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const builder = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    const retry = () => ui.container.querySelector<HTMLButtonElement>("[data-action=retry]");
    setValue(builder, other.id);
    click(save);
    await flushAsync();
    expect(retry()).not.toBeNull();

    setValue(builder, lead.id);
    expect(save.disabled).toBe(true);
    const staleRetry = retry();
    if (staleRetry) click(staleRetry);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(retry()).toBeNull();
    expect(ui.container.querySelector("[data-testid=team-saved]")).toBeNull();

    setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-integrator]")!, other.id);
    click(save);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1][0].role_bindings).toEqual([
      ...mission.role_bindings,
      { role: "integrator", primary_binding_id: other.id, fallback_binding_ids: [] },
    ]);
    expect(ui.container.querySelector("[data-testid=team-saved]")).not.toBeNull();
  } finally {
    ui.unmount();
  }
});

it.each(["before", "after"])("저장 응답 뒤 원래 모델로 다시 바꾼 초안을 유지한다 (첫 저장 동기화 %s 두 번째 저장)", async (timing) => {
  const { client, mission: template, lead, other } = teamRig();
  await client.missionCreate({
    request_id: crypto.randomUUID(), title: template.title, repository_path: template.repository_path,
    expected_base_oid: template.base_oid, goal_ref: template.goal_ref, requirements: template.requirements,
    policy: template.policy, role_bindings: template.role_bindings,
  });
  const mission = client.missions[0];
  seedStore({ missions: [mission] });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const persist = client.missionPolicyUpdate.bind(client);
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockImplementationOnce(async (params) => { await pending; return persist(params); });
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const builder = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    setValue(builder, other.id);
    click(save);
    expect(builder.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    finish();
    await flushAsync();
    expect(builder.disabled).toBe(false);
    expect(builder.value).toBe(other.id);
    expect(save.disabled).toBe(true);
    setValue(builder, lead.id);
    const synced = client.missions[0];
    expect(synced.role_bindings).toContainEqual(expect.objectContaining({ role: "builder", primary_binding_id: other.id }));
    const syncFirst = () => {
      seedStore({ missions: [synced] });
      ui.rerender(<MissionTeamEditor mission={synced} />);
    };
    if (timing === "before") syncFirst();
    expect(builder.value).toBe(lead.id);
    expect(save.disabled).toBe(false);
    expect(ui.container.querySelector("[data-testid=team-saved]")).toBeNull();
    click(save);
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1][0]).toMatchObject({ expected_revision: synced.revision, policy: synced.policy, role_bindings: mission.role_bindings });
    if (timing === "after") syncFirst();
    expect(builder.value).toBe(lead.id);
    expect(save.disabled).toBe(true);
    expect(ui.container.querySelector("[data-testid=team-saved]")).not.toBeNull();
    const snapshot = await client.missionSnapshot({ mission_id: mission.id, snapshot_id: null, cursor: null });
    expect(BigInt(snapshot.revision)).toBe(BigInt(synced.revision) + 1n);
    expect(snapshot.entities.find(entity => entity.kind === "mission")?.value).toMatchObject({
      id: mission.id, revision: snapshot.revision, role_bindings: mission.role_bindings,
    });
  } finally {
    ui.unmount();
  }
});

it.each(["before", "after"])("저장 응답 전후에 더 최신 배정이 오면 저장한 초안 대신 최신 모델을 표시한다 (%s)", async timing => {
  const { client, mission, lead, other } = teamRig();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockImplementation(async () => {
    await pending;
    return result(mission.id); // revision 6
  });
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const builder = ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    setValue(builder, other.id);
    click(save);
    await flushAsync();
    expect(update).toHaveBeenCalledOnce();
    // 다른 편집자가 Builder를 원래 모델로 되돌린 최신 스냅샷만 수신한다.
    const refresh = () => {
      const latest = { ...mission, revision: "7", role_bindings: [...mission.role_bindings] };
      seedStore({ missions: [latest] });
      ui.rerender(<MissionTeamEditor mission={latest} />);
    };
    if (timing === "before") refresh();
    finish();
    await flushAsync();
    if (timing === "after") refresh();
    expect(builder.value).toBe(lead.id);
    expect(save.disabled).toBe(true);
    expect(ui.container.querySelector("[data-testid=team-saved]")).toBeNull();
  } finally {
    finish();
    ui.unmount();
  }
});

it("선택 역할을 비우면 역할 연결에서 빠진다", async () => {
  const { client, mission, lead, other } = teamRig();
  const withIntegrator = {
    ...mission,
    role_bindings: [...mission.role_bindings, { role: "integrator" as const, primary_binding_id: other.id, fallback_binding_ids: [] }],
  };
  seedStore({ missions: [withIntegrator] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={withIntegrator} />);
  await flushAsync();
  setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-integrator]")!, "");
  click(ui.container.querySelector("[data-testid=team-save]")!);
  await flushAsync();
  expect(update.mock.calls[0][0].role_bindings.map((binding) => binding.role)).toEqual(["lead", "builder"]);
  expect(update.mock.calls[0][0].policy.allowed_binding_ids).toContain(lead.id);
  ui.unmount();
});

it("저장 충돌 후 Builder 변경과 다른 곳에서 갱신한 Lead·Reviewer 배정을 함께 보존한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const newFallback = compatibleBinding();
  const refreshed = {
    ...mission, revision: "8",
    role_bindings: [
      { role: "lead" as const, primary_binding_id: other.id, fallback_binding_ids: [newFallback.id] },
      mission.role_bindings[1],
      { role: "reviewer" as const, primary_binding_id: lead.id, fallback_binding_ids: [] },
    ],
  };
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "changed"))
    .mockResolvedValue(result(mission.id));
  const originalSync = useMissionStore.getState().syncMission;
  const sync = vi.fn(async () => {
    client.bindingList = vi.fn(async () => ({ bindings: [lead, other, newFallback] }));
    seedStore({ missions: [refreshed] });
  });
  useMissionStore.setState({ syncMission: sync });
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    setValue(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!, other.id);
    click(ui.container.querySelector("[data-testid=team-save]")!);
    await flushAsync();
    expect(sync).toHaveBeenCalledOnce();
    expect(update.mock.calls[1][0]).toMatchObject({
      expected_revision: refreshed.revision,
      role_bindings: [
        refreshed.role_bindings[0],
        { role: "builder", primary_binding_id: other.id, fallback_binding_ids: [] },
        refreshed.role_bindings[2],
      ],
    });
  } finally {
    useMissionStore.setState({ syncMission: originalSync });
    ui.unmount();
  }
});

it("대체 순서가 충돌하면 해당 역할의 최신 목록을 표시하고 다른 역할의 편집은 유지한다", async () => {
  const { client, mission, lead, other } = teamRig();
  const first = { ...compatibleBinding(), label: "First" };
  const second = { ...compatibleBinding(), label: "Second" };
  const added = { ...compatibleBinding(), label: "Added elsewhere" };
  mission.role_bindings[0].fallback_binding_ids = [first.id, second.id];
  mission.policy.allowed_binding_ids.push(first.id, second.id);
  const bindings = [lead, other, first, second];
  client.bindingList = vi.fn().mockResolvedValueOnce({ bindings }).mockResolvedValue({ bindings: [...bindings, added] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const editor = (value: typeof mission) => <MissionTeamEditor mission={value} />;
  const ui = renderUi(editor(mission));
  try {
    await flushAsync();
    const builder = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const save = () => click(ui.container.querySelector("[data-testid=team-save]"));
    setValue(builder(), other.id);
    const row = ui.container.querySelector("[data-testid=team-row-lead]")!;
    click(row.querySelector("summary"));
    setValue(row.querySelector<HTMLSelectElement>(`[data-fallback-priority="${second.id}"]`)!, "1");
    const latest = { ...mission, revision: "6",
      policy: { ...mission.policy, allowed_binding_ids: [...mission.policy.allowed_binding_ids, added.id] },
      role_bindings: [
        { ...mission.role_bindings[0], fallback_binding_ids: [added.id, first.id, second.id] },
        mission.role_bindings[1],
      ],
    };
    seedStore({ missions: [latest] });
    ui.rerender(editor(latest));
    click(ui.container.querySelector(".mission-team-expand[aria-expanded=true]"));
    save();
    await flushAsync();
    expect(update).not.toHaveBeenCalled();
    expect(ui.container.textContent).toContain(t("missions.team.backupConflict", { roles: roleLabel(t, "lead") }));
    expect(builder().value).toBe(other.id);
    expect(builder().closest("[hidden]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=team-row-lead] summary small")?.textContent)
      .toBe([added, first, second].map(b => bindingLabel(b)).join(" → "));
    save();
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].role_bindings).toEqual([
      latest.role_bindings[0], { ...mission.role_bindings[1], primary_binding_id: other.id },
    ]);
  } finally { ui.unmount(); client.dispose(); }
});

it("같은 역할에 다른 창에서 새로 등록한 모델이 배정되면 목록을 갱신하고 다시 선택할 수 있다", async () => {
  const { client, mission, lead, other } = teamRig();
  const third = { ...compatibleBinding(), model_id: "new-builder-model" };
  client.bindingList = vi.fn().mockResolvedValueOnce({ bindings: [lead, other] })
    .mockResolvedValue({ bindings: [lead, other, third] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const builder = () => ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-builder]")!;
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=team-save]")!;
    click(ui.container.querySelector(".mission-team-expand[aria-expanded=false]"));
    setValue(builder(), other.id);
    click(ui.container.querySelector(".mission-team-expand[aria-expanded=true]"));
    const refreshed = { ...mission, revision: "7", policy: { ...mission.policy, allowed_binding_ids: [lead.id, third.id] }, role_bindings: [
      mission.role_bindings[0], { ...mission.role_bindings[1], primary_binding_id: third.id },
    ] };
    seedStore({ missions: [refreshed] });
    ui.rerender(<MissionTeamEditor mission={refreshed} />);
    click(button);
    await flushAsync();
    expect(update).not.toHaveBeenCalled();
    expect(client.bindingList).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelector("[data-testid=mission-error-message]")?.textContent)
      .toBe(t("missions.team.assignmentConflict", { roles: roleLabel(t, "builder") }));
    expect(builder().closest("[hidden]")).toBeNull();
    expect(builder().value).toBe(third.id);
    expect(builder().selectedOptions[0].textContent).toContain(third.model_id);
    expect(builder().hasAttribute("aria-invalid")).toBe(false);
    expect(button.disabled).toBe(true);
    setValue(builder(), other.id);
    click(button);
    await flushAsync();
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0][0].role_bindings[1].primary_binding_id).toBe(other.id);
  } finally {
    ui.unmount();
  }
});

it("편집 중 최신 팀이 도착하면 직접 고른 역할만 초안으로 유지한다", async () => {
  const { mission, lead, other } = teamRig();
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    const pick = (role: string) => ui.container.querySelector<HTMLSelectElement>(`[data-testid=team-pick-${role}]`)!;
    setValue(pick("lead"), other.id);
    setValue(pick("lead"), lead.id);
    setValue(pick("builder"), other.id);
    ui.rerender(<MissionTeamEditor mission={{
      ...mission, role_bindings: [
        { role: "lead", primary_binding_id: other.id, fallback_binding_ids: [] }, mission.role_bindings[1],
      ],
    }} />);
    expect(pick("lead").value).toBe(other.id);
    expect(pick("builder").value).toBe(other.id);
  } finally {
    ui.unmount();
  }
});

it("끝난 작업은 팀을 바꿀 수 없다고 알리고 선택을 막는다", async () => {
  const { mission } = teamRig("completed");
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  await flushAsync();
  expect(ui.container.querySelector("[data-testid=team-not-editable]")!.textContent).toBe(t("missions.team.notEditable"));
  expect(ui.container.querySelector<HTMLSelectElement>("[data-testid=team-pick-lead]")!.disabled).toBe(true);
  ui.unmount();
});

it("열면 팀 공통 모델에 초점을 옮기고 사용자가 옮긴 초점은 유지한다", async () => {
  const { mission } = teamRig();
  (document.activeElement as HTMLElement | null)?.blur();
  const ui = renderUi(<MissionTeamEditor mission={mission} onClose={() => undefined} />);
  await flushAsync();
  expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=team-common]"));
  ui.unmount();
  // 사용자가 이미 다른 곳에 초점을 두었으면 빼앗지 않는다.
  const elsewhere = document.body.appendChild(document.createElement("button"));
  elsewhere.focus();
  const again = renderUi(<MissionTeamEditor mission={mission} onClose={() => undefined} />);
  await flushAsync();
  expect(document.activeElement).toBe(elsewhere);
  again.unmount(); elsewhere.remove();
});
