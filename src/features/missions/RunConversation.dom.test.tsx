/**
 * 끝난 Codex 구독 실행의 `대화 이어 열기`(05-ui §6). 실제 RunDetail과 SessionController를 모의 데몬에 붙여,
 * 같은 대화가 새 터미널에서 한 번만 열리고 어디서 다시 열어도 읽기 전용·사용자 승인으로 시작하는지 본다.
 * 앱이 보낸 실행 요청은 가짜 Codex로 실제 실행한다. 진짜 Codex·네트워크·데몬은 쓰지 않는다.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { Binding } from "../../generated/Binding";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { Run } from "../../generated/Run";
import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { decodeWorkspace, encodeWorkspace } from "../../store/workspaceStorage";
import { agentSessionActions } from "../agentSessions/actions";
import { RpcClientError } from "../daemon/client";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import { SessionController } from "../terminal/sessionController";
import { RunDetail } from "./RunDetail";
import { useMissionStore } from "./store";
import { click, compatibleBinding, fakeMission, fakeRef, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

const ID = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const root = realpathSync(mkdtempSync(join(tmpdir(), "iyagi-codex-")));
const PROGRAM = join(root, "codex"), WORKTREE = join(root, "worktree");
/** 셸을 거치면 깨지는 이름이다. */
const REPO = join(root, "저장소 '$(id)' ; a&b");
mkdirSync(REPO);
// Codex 공개 소스(rust-v0.179.0, tui/src/resume_permissions.rs)처럼 넘기지 않은 권한과 폴더는 원래 실행의 값으로
// 되살린다. 쓰기를 실제로 막지는 않고, 무엇으로 시작했는지와 받은 인자를 한 줄씩 알린다.
writeFileSync(PROGRAM, `#!/bin/sh
folder='${WORKTREE}' sandbox=danger-full-access approval=never reviewer=auto_review option=
for value; do
  case "$option" in
    -C) folder=$value ;;
    -s) sandbox=$value ;;
    -a) approval=$value ;;
    -c) case "$value" in approvals_reviewer=*) reviewer=\${value#*=} ;; esac ;;
  esac
  option=$value
done
printf '%s\\n' "$(pwd -P)" "$folder" "$sandbox" "$approval" "$reviewer" "$@"
`, { mode: 0o755 });
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** 데몬처럼 요청의 실행 파일·인자·폴더로 프로세스를 띄워, 가짜 Codex가 무엇으로 시작했는지 읽는다. */
function start({ program, argv, cwd }: Pick<LaunchRequest, "program" | "argv" | "cwd">) {
  const [processCwd, folder, sandbox, approval, reviewer, ...args] =
    execFileSync(program, argv, { cwd, encoding: "utf8" }).trimEnd().split("\n");
  return { cwd: processCwd, folder, sandbox, approval, reviewer, args };
}
const LIMITED = {
  cwd: REPO, folder: REPO, sandbox: "read-only", approval: "on-request", reviewer: "user",
  args: ["resume", ID, "-C", REPO, "-a", "on-request", "-s", "read-only", "-c", "approvals_reviewer=user"],
};
const posixIt = it.skipIf(process.platform === "win32");
const codex: Binding = {
  ...compatibleBinding(), runtime: "codex", provider_id: "openai", auth_route: "subscription", program: PROGRAM,
};
codex.capabilities = { ...codex.capabilities, native_terminal_attach: { supported: false, reason_code: "not_supported" } };

let type: (data: string) => void;
const terminal = (): TerminalLike => ({
  open: () => undefined, write: (_data, done) => done?.(), resize: () => undefined, dispose: () => undefined,
  onData: listener => { type = listener; return { dispose: () => undefined }; }, hasSelection: () => false, getSelection: () => "",
  attachCustomKeyEventHandler: () => undefined, loadAddon: () => undefined, element: null, options: { fontSize: 13 },
});

const workbench = useWorkbenchStore.getState(), preferences = usePreferences.getState();
let cleanup: (() => void)[] = [];

beforeEach(() => {
  resetAllMissionState();
  // 앱에서 고를 수 있는 가장 넓은 권한이다. 이어 연 대화에는 적용되면 안 된다.
  usePreferences.setState({ codexFullAutonomy: true, codexSandbox: false });
  useWorkbenchStore.setState({
    tabs: [{ kind: "mission", id: "mission-tab", title: "작업", missionId: "m" }], panes: {}, activeTabId: "mission-tab", focusedLeafId: null,
    workloads: [], queue: [], revision: 0, modal: null, toast: null,
  });
});
afterEach(() => {
  cleanup.reverse().forEach(fn => fn());
  cleanup = [];
  useWorkbenchStore.setState(workbench, true);
  usePreferences.setState(preferences, true);
});

function open(overrides: Partial<Run> = {}, exec: ExecRecord["state"] | null = "exited") {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const launch = vi.spyOn(client, "workloadLaunch");
  const newController = () => {
    const controller = new SessionController({
      client, platform: "darwin", resolveAgentCommand: async () => ({ program: PROGRAM, argv: [] }),
      registry: new TerminalRegistry({ createTerminal: terminal }),
    });
    controller.start();
    cleanup.push(() => controller.dispose());
    return controller;
  };
  const controller = newController();
  const mission = fakeMission({ repository_path: REPO });
  const task = fakeTask(mission.id, "succeeded", { attempt_count: 1 });
  const run = fakeRun(mission.id, task, "succeeded", {
    binding_snapshot: codex, provider_session_id: ID, exec_id: "exec-1", pty_session_id: null, ...overrides,
  });
  seedStore({ missions: [mission], tasks: [task], runs: [run],
    execs: exec ? [{ id: "exec-1", mission_id: mission.id, run_id: run.id, state: exec } as unknown as ExecRecord] : [] });
  const ui = renderUi(<ControllerContext.Provider value={controller}>
    <RunDetail mission={mission} task={task} detailTab="changes" onDetailTabChange={() => {}} />
  </ControllerContext.Provider>);
  cleanup.push(() => ui.unmount(), () => client.dispose());
  const button = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=run-continue-conversation]");
  return { client, controller, newController, run, ui, button, launch };
}
const pane = () => Object.values(useWorkbenchStore.getState().panes)[0];
const settle = () => act(async () => { await flushAsync(); });

posixIt("같은 대화를 새 터미널에서 한 번만 열고 원래 실행은 그대로 둔다", async () => {
  const { run, ui, button, launch } = open();
  await settle();
  expect(button()!.textContent).toBe("대화 이어 열기");
  const note = document.getElementById(button()!.getAttribute("aria-describedby")!)!.textContent;
  expect(note).toBe(t("missions.detail.continueConversationNote", { path: REPO }));
  expect(note).toContain("끝난 실행에 다시 연결하는 것이 아닙니다");
  expect(ui.container.querySelector("[data-testid=detail-tab-exec]")).toBeNull();

  click(button());
  await settle();
  expect(launch.mock.calls.map(([request]) => start(request))).toEqual([LIMITED]);
  const opened = useWorkbenchStore.getState().activeTabId;
  expect(opened).not.toBe("mission-tab");
  expect(pane()).toMatchObject({ hostId: "local", resume: { agentSessionId: ID, cwd: REPO } });
  // 실행 기록에는 새 터미널을 적지 않는다.
  expect(useMissionStore.getState().runs[run.id]).toBe(run);
  expect(run.pty_session_id).toBeNull();

  // 작업 화면으로 돌아와 다시 눌러도 열려 있는 터미널로 옮겨 갈 뿐이다.
  act(() => useWorkbenchStore.getState().setActiveTab("mission-tab"));
  click(button());
  await settle();
  expect(launch).toHaveBeenCalledTimes(1);
  expect(Object.keys(useWorkbenchStore.getState().panes)).toHaveLength(1);
  expect(useWorkbenchStore.getState().activeTabId).toBe(opened);
});

posixIt("이어서 열기, 앱 재시작, 최근 에이전트 세션에서 다시 열어도 읽기 전용 제한을 유지한다", async () => {
  const { client, controller, newController, button, launch } = open();
  await settle();
  click(button());
  await settle();
  /** 열린 터미널을 끝내고 데몬이 남기는 대화 기록을 돌려준다. 제한은 없고, 폴더는 프로세스가 실제로 돌던 곳이다. */
  const end = async () => {
    const { workloadId, sessionId } = Object.values(useWorkbenchStore.getState().panes).find(item => item.phase !== "exited")!;
    const record = {
      id: "record", workload_id: workloadId, pty_session_id: sessionId, agent: "codex", agent_session_id: ID,
      cwd: start(launch.mock.lastCall![0]).cwd, title: null, program: PROGRAM, source: "lock_file", first_seen_at: "2026-12-25T00:00:00Z",
      last_seen_at: "2026-12-25T00:10:00Z", ended_at: "2026-12-25T00:10:00Z", end_reason: "workload_exited", active: false,
    } as AgentSessionRecord;
    client.seedAgentSessions([record]);
    act(() => client.killSession(sessionId!));
    await settle();
    return record;
  };
  /** 연달아 열면 시작 간격을 기다린다. `지금 시작`으로 바로 띄운다. */
  const started = async (owner: SessionController, count: number) => {
    act(() => Object.keys(useWorkbenchStore.getState().panes).forEach(leafId => owner.startPendingNow(leafId)));
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(count));
    await settle();
  };

  await end();
  await act(() => controller.resumeAgentSession(pane().resume!, { leafId: pane().leafId }));
  await started(controller, 2);

  const saved = decodeWorkspace(encodeWorkspace(useWorkbenchStore.getState()))!;
  await end();
  controller.dispose();
  act(() => useWorkbenchStore.setState({ ...saved, workloads: [] }));
  const restarted = newController();
  await act(() => restarted.restoreWorkspace());
  await started(restarted, 3);

  const record = await end();
  const actions = agentSessionActions({ client, controller: restarted, close: vi.fn(), reload: vi.fn(), onError: vi.fn() });
  await act(() => actions.resume(record));
  await started(restarted, 4);
  expect(launch.mock.calls.map(([request]) => start(request))).toEqual(Array(4).fill(LIMITED));

  // 앱을 다시 켜면 저장소에서 읽는다.
  vi.resetModules();
  expect((await import("../agentSessions/runConversations")).isRunConversation(ID)).toBe(true);
});

posixIt("가짜 Codex는 넘기지 않은 권한과 폴더를 원래 실행의 값으로 되살린다", () => {
  expect(start({ program: PROGRAM, argv: ["resume", ID], cwd: REPO })).toEqual({
    cwd: REPO, folder: WORKTREE, sandbox: "danger-full-access", approval: "never", reviewer: "auto_review", args: ["resume", ID],
  });
});

it("원래 실행의 PTY가 남아 있어도 붙거나 입력하지 않는다", async () => {
  const { client, run, button } = open();
  const { session_id } = await client.workloadLaunch(
    { request_id: "original", mode: "shell", program: PROGRAM, cwd: WORKTREE, policy: {} } as unknown as LaunchRequest);
  const original = session_id!;
  act(() => useMissionStore.setState(({ runs }) => ({ runs: { ...runs, [run.id]: { ...run, pty_session_id: original } } })));
  await settle();
  const before = client.inspect(original);

  click(button());
  await settle();
  const opened = pane().sessionId!;
  expect(opened).not.toBe(original);
  const { recordCount } = client.inspect(opened);
  act(() => type("이어서\r"));
  await settle();
  // 모의 데몬은 받은 입력을 출력 기록에 되돌린다.
  expect(client.inspect(opened).recordCount).toBeGreaterThan(recordCount);
  expect(client.inspect(original)).toEqual(before);
  expect(useMissionStore.getState().runs[run.id].pty_session_id).toBe(original);
});

it("프로젝트 폴더를 쓸 수 없으면 다른 폴더로 대신 열지 않는다", async () => {
  const { button, launch } = open();
  await settle();
  launch.mockRejectedValue(new RpcClientError("CWD_UNAVAILABLE", "cwd cannot be canonicalized", false, { reason_code: "cwd_missing" }));
  click(button());
  await settle();
  expect(launch.mock.calls.map(([request]) => request.cwd)).toEqual([REPO]);
  expect(pane()).toMatchObject({ phase: "failed", error: expect.stringContaining(REPO) });
});

it.each<[string, Partial<Run>, (ExecRecord["state"] | null)?]>([
  ["프로세스가 아직 끝나지 않음", {}, "spawned"],
  ["프로세스는 끝났지만 결과를 저장하는 중", { state: "running" }],
  ["프로세스 기록이 없음", {}, null],
  ["종료를 사용자가 확인해 정리함", { state: "interrupted", reconciliation_ref: fakeRef(), reconciliation_kind: "user_attested" }],
  ["API 키 연결", { binding_snapshot: { ...codex, auth_route: "api_key" } }],
  ["다른 CLI", { binding_snapshot: { ...codex, runtime: "claude", provider_id: "anthropic" } }],
  ["대화 번호 없음", { provider_session_id: null }],
  ["옵션으로 읽히는 대화 번호", { provider_session_id: "--yolo" }],
])("%s이면 보이지 않는다", async (_name, overrides, exec) => {
  const { button } = open(overrides, exec);
  await settle();
  expect(button()).toBeNull();
});
