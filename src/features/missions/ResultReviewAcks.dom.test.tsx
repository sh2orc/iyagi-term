/**
 * 결과 화면의 직접 확인 체크: 팀 작업 ↔ 결과, 앱 탭 전환으로 결과 화면이 닫혔다 다시 그려져도 남는다.
 * 예전에는 다시 그릴 때마다 모두 풀려 확인을 처음부터 다시 눌러야 했다. 후보가 바뀌면 여전히 풀린다.
 */

import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { ResultReview } from "./ResultReview";
import { click, fakeCandidate, fakeMission, fakeRef, fakeRun, fakeTask, fakeVerification, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);

it("직접 확인 체크는 결과 화면을 다시 그려도 남고, 후보가 바뀌면 풀린다", async () => {
  installMockClient();
  const mission = fakeMission({ phase: "awaiting_acceptance", state: "running" });
  const candidate = fakeCandidate(mission.id);
  mission.candidate_id = candidate.id;
  seedStore({ missions: [mission], candidates: [candidate] });
  const show = async (shown = mission) => {
    const ui = renderUi(<ResultReview mission={shown} onRefresh={() => undefined} />);
    await flushAsync();
    return ui;
  };
  const box = (root: HTMLElement) => root.querySelector<HTMLInputElement>('[data-testid="human-check"]')!;

  let ui = await show();
  expect(box(ui.container).checked).toBe(false);
  click(box(ui.container));
  expect(box(ui.container).checked).toBe(true);
  ui.unmount();

  ui = await show();
  expect(box(ui.container).checked).toBe(true);
  ui.unmount();

  const next = fakeCandidate(mission.id);
  seedStore({ candidates: [next] });
  ui = await show({ ...mission, candidate_id: next.id });
  expect(box(ui.container).checked).toBe(false);
  ui.unmount();
});

it("확정 확인창은 열리면 취소에 초점을 두고, 취소하면 확정 단추로, 확정이 실패하면 확인 단추로 초점을 돌려준다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ phase: "awaiting_acceptance", state: "running" });
  const candidate = fakeCandidate(mission.id);
  mission.candidate_id = candidate.id;
  // 확정할 수 있는 결과: 통과한 검증 실행과 독립 리뷰(ResultReview.dom.test의 stage와 같은 모양).
  const verifyTask = fakeTask(mission.id, "succeeded", { kind: "verify", role: null, title: "verify" });
  verifyTask.contract.verification_ids = ["vcmd-1"];
  const verifyRun = fakeRun(mission.id, verifyTask, "succeeded");
  verifyTask.active_run_id = null;
  const verification = fakeVerification(mission.id, candidate.id, { task_id: verifyTask.id, run_id: verifyRun.id, input_integrity: "enforced" });
  const reviewTask = fakeTask(mission.id, "succeeded", { kind: "review", role: "reviewer", title: "review" });
  const reviewRun = fakeRun(mission.id, reviewTask, "succeeded", { result_ref: await uploadMockText(client, JSON.stringify({
    kind: "review", candidate_id: candidate.id, findings: [], report_ref: fakeRef("0"),
  })) });
  reviewTask.active_run_id = null;
  seedStore({ missions: [mission], candidates: [candidate], tasks: [verifyTask, reviewTask], runs: [verifyRun, reviewRun], verifications: [verification] });
  const ui = renderUi(<ResultReview mission={mission} onRefresh={() => undefined} />);
  try {
    await flushAsync();
    const q = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    for (const box of ui.container.querySelectorAll<HTMLInputElement>('[data-testid="human-confirmations"] input[type="checkbox"]')) {
      if (!box.disabled && !box.checked) click(box);
    }
    await flushAsync();
    expect(q("accept-blocked-reason")?.textContent ?? "").toBe("");
    const accept = q("accept-button")!;
    expect(accept.disabled).toBe(false);

    click(accept);
    expect(document.activeElement).toBe(q("accept-confirm-cancel"));
    click(q("accept-confirm-cancel")!);
    expect(q("accept-confirm")).toBeNull();
    expect(document.activeElement).toBe(accept);

    let fail!: (value: unknown) => void;
    vi.spyOn(client, "missionAccept")
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
    click(accept);
    const ok = q("accept-confirm-ok")!;
    ok.focus();
    act(() => { ok.click(); ok.click(); });
    expect(client.missionAccept).toHaveBeenCalledTimes(1);
    expect(ok.disabled).toBe(true);
    expect(ok.textContent).toBe(t("missions.result.accepting"));
    // 브라우저는 초점이 있던 단추가 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않으므로 잠깐 둔 칸으로 초점을 떨어뜨린다.
    const sink = document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
    await flushAsync();
    expect(client.missionAccept).toHaveBeenCalledTimes(1);
    fail(new RpcClientError("INTERNAL", "socket closed"));
    await flushAsync();
    expect(q("mission-error")).not.toBeNull();
    expect(q("mission-error")?.getAttribute("role")).toBe("alert");
    expect(ui.container.querySelector<HTMLInputElement>('[data-testid="human-check"]')?.checked).toBe(true);
    expect(ok.disabled).toBe(false);
    expect(document.activeElement).toBe(ok);

    // 실패 후 확인을 취소하면 오류 안내의 재시도도 다시 확인을 거쳐야 한다.
    click(q("accept-confirm-cancel")!);
    expect(q("accept-confirm")).toBeNull();
    click(q("mission-error-action")!);
    await flushAsync();
    expect(client.missionAccept).toHaveBeenCalledTimes(1);
    expect(q("accept-confirm")).not.toBeNull();
    expect(document.activeElement).toBe(q("accept-confirm-cancel"));
    expect(q("mission-error")).toBeNull();
    const retryOk = q("accept-confirm-ok")!;
    retryOk.focus();
    click(retryOk);
    await flushAsync();
    expect(client.missionAccept).toHaveBeenCalledTimes(2);
    expect(client.missionAccept).toHaveBeenLastCalledWith(expect.objectContaining({
      candidate_id: candidate.id, human_requirement_ids: ["req-1"],
    }));
    expect(q("accept-confirm")).toBeNull();
    expect(q("mission-error")).toBeNull();
    expect(document.activeElement === q("result-summary")!.querySelector("h3")).toBe(true);
  } finally { ui.unmount(); }
});
