/**
 * 결과 화면의 직접 확인 체크: 팀 작업 ↔ 결과, 앱 탭 전환으로 결과 화면이 닫혔다 다시 그려져도 남는다.
 * 예전에는 다시 그릴 때마다 모두 풀려 확인을 처음부터 다시 눌러야 했다. 후보가 바뀌면 여전히 풀린다.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { RpcClientError } from "../daemon/client";
import { ResultReview } from "./ResultReview";
import { click, fakeCandidate, fakeMission, fakeRef, fakeRun, fakeTask, fakeVerification, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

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
  const reviewRun = fakeRun(mission.id, reviewTask, "succeeded", { result_ref: fakeRef("40") });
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
    vi.spyOn(client, "missionAccept").mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    click(accept);
    const ok = q("accept-confirm-ok")!;
    ok.focus();
    click(ok);
    expect(ok.disabled).toBe(true);
    // 브라우저는 초점이 있던 단추가 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않으므로 잠깐 둔 칸으로 초점을 떨어뜨린다.
    const sink = document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
    await flushAsync();
    expect(client.missionAccept).toHaveBeenCalledTimes(1);
    fail(new RpcClientError("INTERNAL", "socket closed"));
    await flushAsync();
    expect(q("mission-error")).not.toBeNull();
    expect(ok.disabled).toBe(false);
    expect(document.activeElement).toBe(ok);
  } finally { ui.unmount(); }
});
