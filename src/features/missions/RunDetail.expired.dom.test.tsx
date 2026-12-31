import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { RunDetail } from "./RunDetail";
import { click, fakeCandidate, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore,
  uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);

/** 지정한 본문의 첫 조회는 일시 오류로, 그다음부터는 만료로 거절한다. */
function expireAfterRetry(client: ReturnType<typeof installMockClient>, id: string) {
  const read = client.artifactRead.bind(client);
  let attempts = 0;
  vi.spyOn(client, "artifactRead").mockImplementation(async params => {
    if (params.artifact_id !== id) return read(params);
    throw ++attempts === 1 ? new RpcClientError("STORAGE_UNAVAILABLE", "busy", true) : new RpcClientError("CONTENT_EXPIRED", "expired");
  });
  return () => attempts;
}

it.each(["결과", "보고 본문"])("보관 기간이 지난 AI 보고는 만료만 안내하고 일시 오류만 다시 읽는다 (%s)", async stage => {
  const client = installMockClient();
  const report = await uploadMockText(client, "배포 권한이 필요합니다.");
  const result = await uploadMockText(client, JSON.stringify({ kind: "blocked", report_ref: report }));
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "provider_blocked:needs_credentials" });
  const run = fakeRun(mission.id, task, "succeeded", { result_ref: result });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const attempts = expireAfterRetry(client, stage === "결과" ? result.id : report.id);
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={() => {}} />);
  try {
    await flushAsync();
    const reason = ui.container.querySelector("[data-testid=blocked-reason]")!;
    expect(reason.querySelector('[role="alert"]')?.textContent).toBe(t("missions.detail.blockedReportError"));
    click(reason.querySelector("button"));
    await flushAsync();
    expect(attempts()).toBe(2);
    expect(reason.querySelector('[role="status"]')?.textContent).toBe(t("missions.error.code.contentExpired"));
    expect(reason.querySelector('[role="alert"], button')).toBeNull();
    expect(document.activeElement).toBe(reason.querySelector(".mission-blocked-reason"));
  } finally { ui.unmount(); }
});

it("보관 기간이 지난 변경 목록은 만료만 안내하고 일시 오류만 다시 읽는다", async () => {
  const client = installMockClient();
  const ref = await uploadMockText(client, JSON.stringify({ entries: [{ path: "src/data.ts", change: "modified" }] }));
  const mission = fakeMission({ state: "completed" });
  const task = fakeTask(mission.id, "succeeded");
  const run = fakeRun(mission.id, task, "succeeded");
  const candidate = fakeCandidate(mission.id, { manifest_ref: ref, source_run_ids: [run.id] });
  mission.candidate_id = candidate.id;
  seedStore({ missions: [mission], tasks: [task], runs: [run], candidates: [candidate] });
  const attempts = expireAfterRetry(client, ref.id);
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={() => {}} />);
  const panel = ui.container.querySelector("#mission-detail-panel-changes")!;
  const state = () => panel.querySelector("[data-testid=changes-state]")!;
  try {
    await flushAsync();
    expect(state().textContent).toBe(t("missions.result.changesUnreadable", { commit: candidate.commit_oid.slice(0, 10) }));
    click(panel.querySelector("button"));
    await flushAsync();
    expect(attempts()).toBe(2);
    expect(state().getAttribute("role")).toBe("status");
    expect(state().textContent).toBe(t("missions.error.code.contentExpired"));
    expect(panel.querySelector('[role="alert"], button')).toBeNull();
    expect(panel.textContent).toContain(t("missions.detail.changes.taskIncluded"));
  } finally { ui.unmount(); }
});
