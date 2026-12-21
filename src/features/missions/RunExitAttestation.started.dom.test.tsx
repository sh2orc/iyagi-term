/**
 * 멈춘 실행 직접 확인: 안내문은 "PID는 다시 쓰일 수 있으니 시작 시각과 명령도 함께 확인하라"고 하지만,
 * 기록된 시작 시각이 패널에 없어 비교할 수 없었다. 실행 기록에 남은 시작 시각과 CLI를 PID 아래에 보인다.
 */

import { beforeEach, expect, it } from "vitest";
import type { ExecRecord } from "../../generated/ExecRecord";
import { t, useI18nStore } from "../../i18n";
import { newBinding } from "./configuration";
import { runtimeNames } from "./labels";
import { RunExitAttestation } from "./RunExitAttestation";
import { click, fakeMission, fakeRun, fakeTask, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

const startedAt = "2026-12-20T19:01:23.456Z";
/** 라벨과 값을 한 문장으로 번역한다 — 문장 안에서 {time} 자리만 <time>이다. */
const startedLine = (language: "ko" | "en") => t("app.time.startedAt", { time: new Date(startedAt).toLocaleString(language) });

type SetupOptions = { cli?: "claude" | null; execId?: string | null; startedAt?: string | null; recordedFor?: string };

function setup(language: "ko" | "en", { cli = "claude", ...options }: SetupOptions = {}) {
  useI18nStore.setState({ language });
  installMockClient();
  const mission = fakeMission({ revision: "5" });
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
  const execId = options.execId === undefined ? "exec-stuck" : options.execId;
  const run = fakeRun(mission.id, task, "unknown", {
    exec_id: execId, ...(cli ? { binding_snapshot: newBinding(cli) } : {}),
  });
  const exec: ExecRecord = {
    id: "exec-stuck", mission_id: mission.id, run_id: options.recordedFor ?? run.id, state: "unknown",
    identity: { pid: 4242, start_token: "1", boot_id: "boot" }, group_kind: "observed_tree", group_reference: "pgid 4242",
    group_identity: null, resource_policy: newBinding().resource_policy, launch_manifest_ref: run.context_ref,
    owner_daemon_id: "previous-owner", started_at: options.startedAt === undefined ? startedAt : options.startedAt,
    ended_at: null, exit_code: null,
  };
  seedStore({ missions: [mission], tasks: [task], runs: [run], execs: execId === null ? [] : [exec] });
  const ui = renderUi(<RunExitAttestation mission={mission} run={run} />);
  const byId = (id: string) => ui.container.querySelector<HTMLElement>(`[data-testid=${id}]`);
  click(byId("run-attest-open")!);
  return { ui, byId };
}

it.each(["ko", "en"] as const)("%s 종료 확인 패널은 PID 아래에 CLI 이름과 기록된 시작 시각을 보인다", language => {
  const { ui, byId } = setup(language);
  try {
    const line = byId("run-attest-started")!;
    expect(line.querySelector("time")?.dateTime).toBe(startedAt);
    // 안내문이 요구하는 비교 대상이다 — 라벨이 붙고, 사용자 언어와 이 컴퓨터 시간대로, ps의 lstart와 견줄 수 있게 초까지.
    expect(line.textContent).toBe(`${runtimeNames.claude} · ${startedLine(language)}`);
    expect(line.textContent).toContain(language === "ko" ? "시작 시각: " : "Start time: ");
    expect(byId("run-attest-pid")!.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(byId("run-attest-command")?.textContent).toBe("ps -p 4242 -o pid,lstart,command");
  } finally {
    ui.unmount();
  }
});

it("연결 기록이 없으면 시각만 보인다", () => {
  const { ui, byId } = setup("ko", { cli: null });
  try {
    expect(byId("run-attest-started")?.textContent).toBe(startedLine("ko"));
  } finally {
    ui.unmount();
  }
});

it.each([
  { name: "실행 기록이 없다", options: { execId: null } },
  { name: "시작 시각이 기록되지 않았다", options: { startedAt: null } },
  { name: "시작 시각을 읽을 수 없다", options: { startedAt: "not a time" } },
  { name: "기록이 다른 실행의 것이다", options: { recordedFor: "another-run" } },
] satisfies Array<{ name: string; options: SetupOptions }>)("$name 경우에는 시작 시각 줄을 만들지 않는다", ({ options }) => {
  const { ui, byId } = setup("ko", options);
  try {
    expect(byId("run-attest-panel")).not.toBeNull();
    expect(byId("run-attest-started")).toBeNull();
  } finally {
    ui.unmount();
  }
});
