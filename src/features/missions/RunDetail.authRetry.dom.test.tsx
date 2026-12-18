import { act } from "react";
import { expect, it } from "vitest";
import { newBinding } from "./configuration";
import { RunDetail } from "./RunDetail";
import { useMissionStore } from "./store";
import { fakeMission, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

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
