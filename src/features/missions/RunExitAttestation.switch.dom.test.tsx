import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { RpcClientError } from "../daemon/client";
import { RunDetail } from "./RunDetail";
import { click, fakeMission, fakeRun, fakeTask, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

function setup() {
  const client = installMockClient();
  const mission = fakeMission({ revision: "5" });
  const tasks = ["첫 작업", "두 번째 작업"].map(title =>
    fakeTask(mission.id, "blocked", { title, blocked_code: "outcome_unknown" }));
  const runs = tasks.map(task => fakeRun(mission.id, task, "unknown", { exec_id: null }));
  seedStore({ missions: [mission], tasks, runs });
  const pending = new Map<string, (success: boolean) => void>();
  const attest = vi.spyOn(client, "missionRunAttestExited").mockImplementation(({ run_id }) =>
    new Promise((resolve, reject) => {
      pending.set(run_id, success => {
        pending.delete(run_id);
        if (success) resolve({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [run_id] });
        else reject(new RpcClientError("DAEMON_UNAVAILABLE", "offline", true));
      });
    }));
  const finish = (index: number, success: boolean) => act(async () => pending.get(runs[index].id)!(success));
  const detail = (index: number) => (
    <RunDetail mission={mission} task={tasks[index]} detailTab="changes" onDetailTabChange={() => undefined} />
  );
  const ui = renderUi(detail(0));
  const button = (name: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid="run-attest-${name}"]`);
  const check = () => ui.container.querySelector<HTMLInputElement>('[data-testid="run-attest-check"]')!;
  click(button("open"));
  click(check());
  click(button("submit"));
  return { ui, detail, button, check, runs, attest, finish };
}

it.each([true, false])("첫 실행의 종료 확인 응답이 다른 실행의 확인을 막거나 바꾸지 않는다 (성공=%s)", async success => {
  const { ui, detail, button, check, runs, attest, finish } = setup();
  try {
    expect(button("submit")?.disabled).toBe(true);
    ui.rerender(detail(1));
    click(button("open"));
    expect(check().checked).toBe(false);
    expect(check().disabled).toBe(false);
    expect(button("cancel")?.disabled).toBe(false);
    expect(button("submit")?.disabled).toBe(true);
    click(check());

    await finish(0, success);
    expect(ui.container.querySelector('[data-testid="run-attest"] [role="alert"]')).toBeNull();
    expect(check().checked).toBe(true);
    expect(button("submit")?.disabled).toBe(false);
    click(button("submit"));
    expect(attest.mock.calls.map(([params]) => params.run_id)).toEqual(runs.map(run => run.id));
    await finish(1, true);
    expect(button("open")).not.toBeNull();
  } finally {
    ui.unmount();
  }
});

it("응답 전에 같은 실행으로 돌아오면 다시 제출할 수 없고 실패한 뒤에 재시도할 수 있다", async () => {
  const { ui, detail, button, check, runs, attest, finish } = setup();
  try {
    ui.rerender(detail(1));
    click(button("open"));
    click(check());
    click(button("submit"));
    ui.rerender(detail(0));
    await finish(1, true);
    expect(button("submit")?.disabled).toBe(true);
    click(button("submit"));
    expect(attest).toHaveBeenCalledTimes(2);
    await finish(0, false);
    expect(check().checked).toBe(true);
    expect(button("submit")?.disabled).toBe(false);
    const retry = ui.container.querySelector('[data-testid="mission-error-action"]');
    expect(retry?.getAttribute("data-action")).toBe("retry");
    click(retry);
    expect(attest.mock.calls.map(([params]) => params.run_id)).toEqual([runs[0].id, runs[1].id, runs[0].id]);
    await finish(0, true);
    expect(button("open")).not.toBeNull();
  } finally {
    ui.unmount();
  }
});
