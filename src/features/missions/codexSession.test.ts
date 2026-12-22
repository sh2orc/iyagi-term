import { describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { newBinding } from "./configuration";
import { checkCodexSession, sessionFailure, sessionTargets, TeamSessionError } from "./codexSession";
import { createMissionTeamSaver } from "./saveMissionTeam";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { StaleActionError } from "./errors";

function subscription() {
  const binding = { ...newBinding("codex"), runtime_version: "fixture", checked_at: "2026-09-16T00:00:00Z",
    provider_id: "openai", auth_route: "subscription" as const,
    model_id: "selected", effort: "xhigh", revision: "7" };
  for (const key of Object.keys(binding.capabilities) as Array<keyof typeof binding.capabilities>) {
    binding.capabilities[key] = { supported: true, reason_code: null };
  }
  return binding;
}

describe("Codex 작업 세션", () => {
  it("같은 연결의 여러 역할을 한 번에 확인하고 저장된 연결 버전을 고정한다", async () => {
    const binding = subscription();
    const pick = { primary_binding_id: binding.id, fallback_binding_ids: [] };
    const targets = sessionTargets([
      { ...pick, role: "lead" }, { ...pick, role: "builder" }, { ...pick, role: "reviewer" },
    ], [binding]);
    expect(targets).toHaveLength(1);
    const bindingProbe = vi.fn().mockResolvedValue({ binding, models: [], installation: "verified" });
    await checkCodexSession({ bindingProbe }, binding, targets[0].kinds, { full_access: true, allow_network: false });
    expect(bindingProbe).toHaveBeenCalledWith({
      binding_id: binding.id,
      session_check: { expected_revision: "7", full_access: true, allow_network: false, read_only: true, writable: true },
    });
  });

  it("확인 중 다른 모델로 바뀌면 시작할 수 없다", async () => {
    const binding = subscription();
    const bindingProbe = vi.fn().mockResolvedValue({
      binding: { ...binding, model_id: "other" }, installation: "verified", models: [],
    });
    await expect(checkCodexSession({ bindingProbe }, binding, ["plan"], { allow_network: false }))
      .rejects.toBeInstanceOf(StaleActionError);
  });

  it("마지막 역할 확인 중 이전 연결이 바뀌면 저장을 막고 재연결 후 중복 저장을 방지한다", async () => {
    const lead = subscription();
    const builder = { ...lead, id: subscription().id, model_id: "second" };
    const assigned = [
      { role: "lead" as const, primary_binding_id: lead.id, fallback_binding_ids: [] },
      { role: "builder" as const, primary_binding_id: builder.id, fallback_binding_ids: [] },
    ];
    const bindingProbe = vi.fn(async ({ binding_id }: { binding_id: string }) => ({
      binding: binding_id === lead.id ? lead : builder, installation: "verified", models: [],
    }));
    const options = { bindings: [lead, builder], current: () => true };
    const bindingList = vi.fn().mockResolvedValueOnce({ bindings: [{ ...lead, effort: "low" }, builder] })
      .mockResolvedValue({ bindings: options.bindings });
    const templateSave = vi.fn(async (params: Parameters<DaemonClient["templateSave"]>[0]) => ({ template: params.template }))
      .mockRejectedValueOnce(new Error("lost reply"));
    const client = { bindingProbe, bindingList, templateSave } as unknown as DaemonClient;
    const save = createMissionTeamSaver();
    await expect(save(client, "Team", assigned, false, options)).rejects.toBeInstanceOf(StaleActionError);
    expect(bindingProbe).toHaveBeenCalledTimes(2);
    expect(templateSave).not.toHaveBeenCalled();
    await expect(save(client, "Team", assigned, false, options)).rejects.toThrow("lost reply");
    await save({ ...client } as DaemonClient, "Team", assigned, false, options);
    expect(bindingProbe).toHaveBeenCalledTimes(6);
    expect(templateSave.mock.calls[1][0]).toEqual(templateSave.mock.calls[0][0]);
  });

  it("팀만 저장 응답을 잃은 뒤 작성으로 전환하면 같은 저장 요청으로 복구하되 현재 권한으로 검사한다", async () => {
    const binding = subscription();
    const assigned = [{ role: "builder" as const, primary_binding_id: binding.id, fallback_binding_ids: [] }];
    const bindingList = vi.fn().mockResolvedValue({ bindings: [binding] });
    const bindingProbe = vi.fn().mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "timeout", true,
      { reason_code: "codex_timeout" })).mockResolvedValue({ binding, installation: "verified", models: [] });
    const templateSave = vi.fn(async (params: Parameters<DaemonClient["templateSave"]>[0]) => ({ template: params.template }))
      .mockRejectedValueOnce(new Error("lost reply"));
    const client = { bindingProbe, bindingList, templateSave } as unknown as DaemonClient;
    const save = createMissionTeamSaver();
    const options = { bindings: [binding], current: () => true };
    await expect(save(client, "Team", assigned, false, { ...options, saveOnly: true })).rejects.toThrow("lost reply");
    expect(bindingProbe).not.toHaveBeenCalled();
    await expect(save(client, "Team", assigned, false, options)).rejects.toMatchObject({
      stopped: { index: 0, sessions: [{ id: binding.id, effort: "xhigh", roles: ["builder"] }] },
    });
    expect(templateSave).toHaveBeenCalledTimes(1);
    await save(client, "Team", assigned, false, { ...options, full_access: true, allow_network: true });
    expect(bindingProbe).toHaveBeenCalledTimes(2);
    expect(bindingProbe.mock.calls[1][0].session_check).toMatchObject({ full_access: true, allow_network: true });
    expect(templateSave.mock.calls[1][0]).toEqual(templateSave.mock.calls[0][0]);
  });

  it("저장 응답 직전에 재연결되면 새 연결을 대조하고 기존 저장 요청을 유지한다", async () => {
    const binding = subscription();
    const assigned = [{ role: "lead" as const, primary_binding_id: binding.id, fallback_binding_ids: [] }];
    let connected = true;
    const bindingList = vi.fn().mockResolvedValueOnce({ bindings: [binding] })
      .mockResolvedValueOnce({ bindings: [{ ...binding, effort: "low" }] })
      .mockResolvedValue({ bindings: [binding] });
    const templateSave = vi.fn(async (params: Parameters<DaemonClient["templateSave"]>[0]) => ({ template: params.template }))
      .mockImplementationOnce(async params => {
        connected = false;
        return { template: params.template };
      });
    const client = { bindingList, templateSave } as unknown as DaemonClient;
    const save = createMissionTeamSaver();
    const retry = () => save(client, "Team", assigned, false, { bindings: [binding], current: () => connected, saveOnly: true });
    await expect(retry()).rejects.toBeInstanceOf(StaleActionError);
    connected = true;
    await expect(retry()).rejects.toMatchObject({ roles: ["lead"] });
    expect(templateSave).toHaveBeenCalledTimes(1);
    await retry();
    expect(templateSave.mock.calls[1][0]).toEqual(templateSave.mock.calls[0][0]);
  });

  it("예전 실패는 저장된 단계까지만 설명하고 임의의 원문은 안내로 사용하지 않는다", () => {
    expect(sessionFailure(t, "Codex initialize rejected [parameters] (RPC -32602)"))
      .toContain(t("missions.codexSession.initialize"));
    expect(sessionFailure(t, "Codex model/list rejected [catalog]")).toBe(t("missions.codexSession.catalog"));
    expect(sessionFailure(t, "thread/start was rejected")).toBe(t("missions.codexSession.legacy"));
    expect(sessionFailure(t, "Codex thread/start rejected [experimental] (RPC -32602)"))
      .toContain(t("missions.codexSession.experimental"));
    expect(sessionFailure(t, "Codex model/list rejected [effort]")).toContain(t("missions.codexSession.effort"));
    expect(sessionFailure(t, "Codex model/list rejected [effort]", null)).toContain(t("missions.codexSession.defaultEffortRejected"));
    expect(sessionFailure(t, "Codex turn/start rejected [effort] (RPC -32602)", "high")).toContain(t("missions.codexSession.effort"));
    expect(sessionFailure(t, "Codex turn/start rejected [model]", null)).toContain(t("missions.codexSession.model"));
    expect(sessionFailure(t, "thread/start was rejected\nprovider text")).toBeNull();
    expect(sessionFailure(t, "Codex thread/start rejected [provider text]")).toBeNull();
  });

  it("실패한 역할과 Effort를 알려주고 팀만 저장할 때는 추가 세션을 열지 않는다", async () => {
    const binding = subscription();
    const lead = { ...subscription(), model_id: "first" };
    const assigned = [
      { role: "lead" as const, primary_binding_id: lead.id, fallback_binding_ids: [] },
      { role: "builder" as const, primary_binding_id: binding.id, fallback_binding_ids: [] },
    ];
    const bindingProbe = vi.fn()
      .mockResolvedValueOnce({ binding: lead, installation: "verified", models: [] })
      .mockRejectedValue(new RpcClientError("MODEL_UNAVAILABLE", "failure", false, { reason_code: "codex_effort" }));
    const templateSave = vi.fn(async (params: Parameters<DaemonClient["templateSave"]>[0]) => ({ template: params.template }));
    const bindingList = vi.fn().mockResolvedValueOnce({ bindings: [lead] })
      .mockResolvedValue({ bindings: [lead, binding] });
    const client = { bindingProbe, bindingList, templateSave } as unknown as DaemonClient;
    const save = createMissionTeamSaver();
    const options = { bindings: [binding, lead], current: () => true };
    const issue = await save(client, "My team", assigned, false, options).catch((error: unknown) => error);
    expect(issue).toBeInstanceOf(TeamSessionError);
    const shown = (issue as TeamSessionError).describe(t);
    expect(shown.session).toEqual({ role: "builder", roles: ["builder"], id: binding.id,
      model: binding.model_id, effort: binding.effort });
    expect(shown.message).toContain("selected · Effort xhigh");
    expect(shown.action).toBe("change_model");
    expect(templateSave).not.toHaveBeenCalled();
    await expect(save(client, "My team", assigned, false, { ...options, saveOnly: true }))
      .rejects.toMatchObject({ roles: ["builder"] });
    expect(templateSave).not.toHaveBeenCalled();
    await save(client, "My team", assigned, false, { ...options, saveOnly: true });
    expect(templateSave).toHaveBeenCalledTimes(1);
    expect(bindingProbe).toHaveBeenCalledTimes(2);
  });
});
