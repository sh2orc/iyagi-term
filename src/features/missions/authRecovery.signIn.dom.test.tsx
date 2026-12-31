import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { Binding } from "../../generated/Binding";
import { t } from "../../i18n";
import type { SessionController } from "../terminal/sessionController";
import { authRecoveryHint } from "./authRecovery";
import { newBinding } from "./configuration";
import { RunDetail } from "./RunDetail";
import { click, fakeMission, fakeRun, fakeTask, flushAsync, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

const newTerminal = vi.fn(() => false);
const inApp = (node: JSX.Element) =>
  <ControllerContext.Provider value={{ newTerminal } as unknown as SessionController}>{node}</ControllerContext.Provider>;
/** 단추는 안내가 처음 보일 때 불러온다. */
const loaded = () => act(async () => { await vi.dynamicImportSettled(); });

it("로그인이 풀려 실패한 할 일에서 바로 그 CLI의 로그인을 시작한다", async () => {
  const mission = fakeMission();
  const task = { ...fakeTask(mission.id, "failed", { attempt_count: 1 }), active_run_id: null };
  const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED",
    binding_snapshot: { ...newBinding("codex"), program: "/tools/codex" } });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(inApp(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={() => {}} />));
  try {
    await loaded();
    await flushAsync();
    const notice = ui.container.querySelector("[data-testid=run-auth-required]")!;
    // 접힌 설명을 펼치지 않아도 보이고, 펼쳐도 같은 단추가 둘이 되지 않는다.
    const buttons = [...notice.querySelectorAll("button")];
    expect(buttons.map(button => button.textContent)).toEqual([t("missions.swarm.signIn", { name: "Codex" })]);
    expect(buttons[0].closest("details")).toBeNull();
    click(buttons[0]);
    expect(newTerminal).toHaveBeenCalledWith({ program: "/tools/codex", argv: ["login"], label: "Codex" }, "local");
  } finally { ui.unmount(); }
});

const claude = { ...newBinding("claude"), program: "/tools/claude" };
it.each<[string, Binding, boolean, number]>([
  ["Claude 구독", claude, false, 1],
  ["Kimi 구독", { ...newBinding("kimi"), program: "/tools/kimi" }, false, 1],
  // 통합 관제의 카드는 안내 전체가 단추 안에 있다.
  ["단추 안의 안내", claude, true, 0],
  ["실행 파일을 모르는", newBinding("codex"), false, 0],
  ["저장한 키", { ...claude, credential_ref: "key" }, false, 0],
  ["다른 제공자의 Claude Code", { ...claude, provider_id: "zai-coding-plan" }, false, 0],
  ["API 키", { ...claude, auth_route: "api_key" }, false, 0],
])("%s 안내에는 맞을 때만 로그인 단추를 붙인다", async (_, binding, inButton, count) => {
  const Box = inButton ? "button" : "p";
  const ui = renderUi(inApp(<Box data-box="">{authRecoveryHint(binding, "ko")}</Box>));
  try {
    await loaded();
    const box = ui.container.querySelector("[data-box]")!;
    expect(box.textContent!.length).toBeGreaterThan(10);
    expect(box.querySelectorAll("button")).toHaveLength(count);
  } finally { ui.unmount(); }
});
