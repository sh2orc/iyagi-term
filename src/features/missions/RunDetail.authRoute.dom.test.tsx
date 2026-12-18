import { act } from "react";
import { beforeEach, expect, it } from "vitest";
import { authRecoveryHint } from "./authRecovery";
import { newBinding } from "./configuration";
import { RunDetail } from "./RunDetail";
import { fakeMission, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

const stored = { credential_ref: "private-credential", endpoint_ref: "private-endpoint" };

it.each([
  [newBinding("codex"), "codex login"],
  [newBinding("claude"), "/login"],
  [{ ...newBinding("opencode"), ...stored }, "API 키"],
  [{ ...newBinding("codex"), ...stored, auth_route: "api_key" }, "API 키"],
  [{ ...newBinding("claude"), ...stored }, "구독 토큰"],
  [{ ...newBinding("claude"), ...stored, provider_id: "zai-coding-plan" }, "API 키"],
  [{ ...newBinding("opencode"), ...stored, provider_id: "zai-coding-plan", auth_route: "subscription" }, "API 키"],
  [{ ...newBinding("claude"), provider_id: "zai-coding-plan" }, "설정 → 연동 → Z.ai"],
  [{ ...newBinding("claude"), provider_id: "minimax-m-plan" }, "설정 → 연동 → MiniMax"],
  [{ ...newBinding(), auth_route: "local" }, "로컬 모델 서버"],
  [{ ...newBinding(), auth_route: "custom" }, "사용자 지정 인증"],
] as const)("실패한 실행의 인증 방식에 맞는 복구 안내를 표시한다 (%#)", (binding, expected) => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed", { attempt_count: 1 });
  const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: binding });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const detail = (current: typeof task) =>
    <RunDetail mission={mission} task={current} detailTab="changes" onDetailTabChange={() => {}} />;
  const ui = renderUi(detail(task));
  try {
    const hint = () => ui.container.querySelector('[data-testid="auth-recovery-line"]');
    expect(hint()?.textContent).toContain(expected);
    // 펼칠 수 있는 실패 상세에도 다른 인증 방식의 로그인 절차가 섞이지 않아야 한다.
    if (binding.credential_ref) expect(ui.container.textContent).not.toMatch(/codex login|\/login/);
    expect(ui.container.textContent).not.toMatch(/private-credential|private-endpoint/);
    const ready = { ...task, state: "ready" as const };
    act(() => seedStore({ tasks: [ready] }));
    ui.rerender(detail(ready));
    expect(hint()).toBeNull();
  } finally {
    ui.unmount();
  }
});

it("인증 정보가 없으면 특정 CLI를 가정하지 않고 인증 방식 확인을 안내한다", () => {
  for (const lang of ["ko", "en"] as const) {
    const help = authRecoveryHint(null, lang);
    expect(help).toMatch(/API (키|key)/);
    expect(help).not.toMatch(/codex login|\/login/);
  }
});
