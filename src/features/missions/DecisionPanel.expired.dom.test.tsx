import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { DecisionPanel } from "./DecisionPanel";
import { fakeDecision, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore,
  uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);

const notice = () => t("missions.error.code.contentExpired");

it.each(["product", "approval", "plan"] as const)("보관 기간이 지난 질문은 만료만 안내하고 다시 불러오기를 권하지 않는다 (%s)", async kind => {
  const client = installMockClient();
  const mission = fakeMission({ state: "completed" });
  const decision = fakeDecision(mission.id, { kind, state: "open", question_ref: await uploadMockText(client, "질문") });
  seedStore({ missions: [mission], decisions: [decision] });
  vi.spyOn(client, "artifactRead").mockRejectedValue(new RpcClientError("CONTENT_EXPIRED", "expired"));
  const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=decision-question]")?.textContent).toContain(notice());
    expect(ui.container.querySelector("[data-testid=decision-question-retry]")).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it("보관 기간이 지난 실패 메시지는 만료만 안내한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const result = await uploadMockText(client, "진단 내용");
  const run = fakeRun(mission.id, task, "failed", { failure_code: "INTERNAL", result_ref: result });
  task.active_run_id = null;
  const decision = fakeDecision(mission.id, {
    kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id, question_ref: await uploadMockText(client, "Retry?"),
    options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }],
  });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const read = client.artifactRead.bind(client);
  vi.spyOn(client, "artifactRead").mockImplementation(async params => {
    if (params.artifact_id === result.id) throw new RpcClientError("CONTENT_EXPIRED", "expired");
    return read(params);
  });
  const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
  try {
    await flushAsync();
    expect([...ui.container.querySelectorAll("[role=status]")].map(node => node.textContent)).toContain(notice());
    expect(ui.container.querySelector("[data-testid=decision-failure-reload]")).toBeNull();
    expect(ui.container.textContent).not.toContain(t("missions.board.runResultError"));
  } finally { ui.unmount(); client.dispose(); }
});
