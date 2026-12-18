/**
 * 멈춘 실행 직접 확인: 보내기가 실패한 뒤 "취소"하면 오류 안내도 내린다.
 * 예전에는 패널과 체크만 닫히고 오류와 "다시 시도"가 남았는데, 체크가 풀려 있어
 * 그 버튼은 눌러도 아무 일도 하지 않았다.
 */

import { beforeEach, expect, it, vi } from "vitest";
import type { ExecRecord } from "../../generated/ExecRecord";
import { RpcClientError } from "../daemon/client";
import { newBinding } from "./configuration";
import { RunExitAttestation } from "./RunExitAttestation";
import { click, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

it("중단된 실행의 종료 확인 실패 후 체크한 동안에만 다시 시도할 수 있다", async () => {
  const client = installMockClient();
  const attest = vi.fn().mockRejectedValue(new RpcClientError("DAEMON_UNAVAILABLE", "daemon offline", true));
  Object.assign(client, { missionRunAttestExited: attest });
  const mission = fakeMission({ revision: "5" });
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
  const run = fakeRun(mission.id, task, "interrupted", { exec_id: null });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<RunExitAttestation mission={mission} run={run} />);
  const byId = (id: string) => ui.container.querySelector<HTMLElement>(`[data-testid=${id}]`);
  try {
    click(byId("run-attest-open")!);
    click(byId("run-attest-check")!);
    click(byId("run-attest-submit")!);
    await flushAsync();
    expect(byId("mission-error-action")?.dataset.action).toBe("retry");
    click(byId("run-attest-check")!);
    expect(byId("mission-error")).not.toBeNull();
    expect(byId("mission-error-action")).toBeNull();
    expect(attest).toHaveBeenCalledTimes(1);
    click(byId("run-attest-check")!);
    click(byId("mission-error-action")!);
    await flushAsync();
    expect(attest).toHaveBeenCalledTimes(2);
  } finally {
    ui.unmount();
  }
});

it("실패한 뒤 취소하면 오류와 다시 시도 버튼이 함께 사라진다", async () => {
  const client = installMockClient();
  const attest = vi.fn(async () => { throw new RpcClientError("DAEMON_UNAVAILABLE", "daemon offline", true); });
  Object.assign(client, { missionRunAttestExited: attest });
  const mission = fakeMission({ revision: "5" });
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
  const run = fakeRun(mission.id, task, "unknown", { exec_id: "exec-stuck" });
  const exec: ExecRecord = {
    id: "exec-stuck", mission_id: mission.id, run_id: run.id, state: "unknown",
    identity: { pid: 4242, start_token: "1", boot_id: "boot" }, group_kind: "observed_tree", group_reference: "pgid 4242",
    group_identity: null, resource_policy: newBinding().resource_policy, launch_manifest_ref: run.context_ref,
    owner_daemon_id: "previous-owner", started_at: run.started_at, ended_at: null, exit_code: null,
  };
  seedStore({ missions: [mission], tasks: [task], runs: [run], execs: [exec] });
  const ui = renderUi(<RunExitAttestation mission={mission} run={run} />);
  const byId = (id: string) => ui.container.querySelector<HTMLElement>(`[data-testid=${id}]`)!;

  click(byId("run-attest-open"));
  click(byId("run-attest-check"));
  click(byId("run-attest-submit"));
  await flushAsync();
  expect(attest).toHaveBeenCalledTimes(1);
  expect(byId("mission-error-action").getAttribute("data-action")).toBe("retry");

  click(byId("run-attest-cancel"));
  expect(ui.container.querySelector("[role=alert]")).toBeNull();
  ui.unmount();
});

it("열면 체크 상자로, 취소하면 여는 단추로 초점을 옮긴다 — 누른 단추가 사라져 초점이 문서 맨 앞으로 빠졌다", () => {
  installMockClient();
  const mission = fakeMission({ revision: "5" });
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
  const run = fakeRun(mission.id, task, "unknown", { exec_id: null });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<RunExitAttestation mission={mission} run={run} />);
  const byId = (id: string) => ui.container.querySelector<HTMLElement>(`[data-testid=${id}]`);

  byId("run-attest-open")!.focus();
  click(byId("run-attest-open")!);
  expect(document.activeElement).toBe(byId("run-attest-check"));
  click(byId("run-attest-cancel")!);
  expect(byId("run-attest-panel")).toBeNull();
  expect(document.activeElement).toBe(byId("run-attest-open"));
  ui.unmount();
});
