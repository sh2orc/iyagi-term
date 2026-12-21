import { act } from "react";
import { expect, it, vi } from "vitest";
import type { Binding } from "../../generated/Binding";
import { t } from "../../i18n";
import { newBinding } from "./configuration";
import { RunDetail } from "./RunDetail";
import { useMissionStore } from "./store";
import { notifyBindingEdited } from "./usePendingBinding";
import { compatibleBinding, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

it.each(["Codex", "인증 방식", "키", "엔드포인트", "공급자", "CLI 경로", "Effort", "꺼짐"])(
  "재시도 설정을 다시 읽을 때 실패한 연결에 해당하는 로그인 안내만 표시한다 · %s", async change => {
    resetAllMissionState();
    const client = installMockClient();
    const mission = fakeMission();
    const before = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic", model_id: "opus" };
    const after: Binding = { ...before, revision: "2" };
    if (change === "Codex") Object.assign(after, { runtime: "codex", provider_id: "openai", model_id: "codex-next" });
    if (change === "인증 방식") after.auth_route = "api_key";
    if (change === "키") after.credential_ref = "private-key-ref";
    if (change === "엔드포인트") after.endpoint_ref = "private-endpoint-ref";
    if (change === "공급자") after.provider_id = "minimax-m-plan";
    if (change === "CLI 경로") after.program = "/private-path/claude";
    if (change === "Effort") after.effort = "high";
    if (change === "꺼짐") after.enabled = false;
    mission.policy.allowed_binding_ids = [before.id];
    const task = fakeTask(mission.id, "failed", { binding_id: before.id });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: before });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const catalog = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [before] });
    const control = vi.spyOn(client, "missionTaskControl");
    const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={() => {}} />);
    try {
      const notice = () => ui.container.querySelector("[data-testid=run-auth-required]")!;
      expect(notice().textContent).not.toContain("/login");
      await flushAsync();
      expect(catalog).toHaveBeenCalledTimes(1);
      expect(notice().querySelector("details")?.open).toBe(false);
      expect(notice().textContent).toContain("/login");
      catalog.mockResolvedValue({ bindings: [after] });
      act(() => notifyBindingEdited(client, before.id));
      await flushAsync();
      expect(catalog).toHaveBeenCalledTimes(2);
      expect(ui.container.innerHTML).not.toMatch(/private-key-ref|private-endpoint-ref|private-path/);
      if (change === "Effort") {
        expect(notice().textContent).toContain(t("missions.error.sharedAuthSettings", { runtime: "Claude Code" }));
        expect(notice().textContent).toContain("/login");
      } else {
        expect(ui.container.textContent).not.toMatch(/codex login|\/login/i);
        if (change !== "꺼짐") expect(notice().textContent).toContain(
          t("missions.error.previousConnection", { runtime: "Claude Code" }));
      }
      if (change === "Codex") expect(ui.container.querySelector("[data-testid=task-retry-model]")?.textContent)
        .toContain("Codex · codex-next");
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); resetAllMissionState(); }
  });

it("재시도 대기 중 인증 오류를 지우고 다음 실패에는 새 실행의 인증 방법만 안내한다", () => {
  resetAllMissionState();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { blocked_code: "AuthRequired", attempt_count: 1 });
  const first = fakeRun(mission.id, task, "failed", {
    failure_code: "AUTH_REQUIRED",
    binding_snapshot: { ...newBinding("opencode"), credential_ref: "test-ref" },
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [first] });

  function Detail() {
    const current = useMissionStore(s => s.tasks[task.id]);
    return <RunDetail mission={mission} task={current} detailTab="changes" onDetailTabChange={() => {}} />;
  }
  const ui = renderUi(<Detail />);
  const hint = () => ui.container.querySelector('[data-testid="auth-recovery-line"]')?.textContent;
  const error = () => ui.container.querySelector('[data-testid="run-auth-required"]');
  try {
    expect(error()).not.toBeNull();
    expect(hint()).toContain("API 키를 사용합니다");
    expect(hint()).not.toMatch(/codex login|\/login/);

    act(() => seedStore({ tasks: [{ ...task, state: "ready", blocked_code: null }] }));
    expect(error()).toBeNull();
    expect(ui.container.querySelector('[data-testid="auth-recovery"]')).toBeNull();

    const retry = { ...task, attempt_count: 2 };
    const second = fakeRun(mission.id, retry, "failed", {
      failure_code: "AUTH_REQUIRED",
      binding_snapshot: newBinding("codex"),
    });
    retry.active_run_id = null;
    act(() => seedStore({ tasks: [retry], runs: [second] }));
    expect(error()).not.toBeNull();
    expect(hint()).toContain("codex login");
    expect(hint()).not.toContain("API 키");
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});
