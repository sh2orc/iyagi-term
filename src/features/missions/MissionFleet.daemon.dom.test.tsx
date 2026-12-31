/**
 * 실제 데몬 프로세스의 저장소·소켓·변경 알림이 통합 관제 화면까지 이어지는지 본다. 대역은 AI CLI뿐이다.
 * 켜기: cargo build -p term-fixture --target-dir <폴더> 뒤 IYAGI_MISSION_FIXTURE_DIR=<폴더>/debug 로 이 파일을 실행한다.
 */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import type { MissionControlAction } from "../../generated/MissionControlAction";
import type { Run } from "../../generated/Run";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { IpcAdapter } from "../bridge/ipc";
import { RealDaemonClient } from "../bridge/realClient";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { useNotificationStore } from "../notifications/notificationStore";
import { uploadTextArtifact } from "./artifactUpload";
import { setMissionClient } from "./clientAccess";
import { missionPolicy, newBinding, REVIEWED_TEAM_ROLES } from "./configuration";
import { openMissionFleet } from "./entryPoints";
import { missionError } from "./errors";
import { missionStateLabelKey } from "./labels";
import { MissionCreate } from "./MissionCreate";
import { MissionList } from "./MissionList";
import { BATCH_KEY } from "./missionBatchJournal";
import { resetMissionConnectionForTests } from "./missionConnection";
import { MissionPage } from "./MissionPage";
import { selectMissionTabBadge } from "./missionStatus";
import { resetMissionStoreForTests, startMissionSync, useMissionStore } from "./store";
import { click, dispatch, renderUi, resetAllMissionState, setValue } from "./testSupport";

const bin = process.env.IYAGI_MISSION_FIXTURE_DIR;

/** 앱의 네이티브 다리 대신 데몬 소켓 하나로 요청과 알림을 나른다. */
async function connect(data: string) {
  const runtime = (name: string) => readFileSync(join(data, "runtime", name), "utf8").trim();
  const token = runtime("token"), socket = createConnection(runtime("endpoint"));
  await once(socket, "connect");
  const replies = new Map<unknown, (frame: { result?: unknown; error?: unknown }) => void>();
  let notify = (_: unknown) => {}, pending = Buffer.alloc(0);
  socket.on("error", () => {}).on("data", chunk => {
    pending = Buffer.concat([pending, chunk]);
    for (let end; pending.length >= 4 && pending.length >= (end = 4 + pending.readUInt32LE()); pending = pending.subarray(end)) {
      const frame = JSON.parse(pending.subarray(4, end).toString());
      if (frame.id) replies.get(frame.id)?.(frame);
      else notify(frame);
    }
  });
  const lost = { code: "DAEMON_UNAVAILABLE", message: "daemon connection closed", retryable: true };
  const closed = new Promise<never>((_, reject) => socket.once("close", () => reject(lost)));
  closed.catch(() => {});
  const call = (id: unknown, method: unknown, params: unknown) => new Promise<any>((resolve, reject) => {
    replies.set(id, ({ result, error }) => { replies.delete(id); if (error) reject(error); else resolve(result); });
    const body = Buffer.from(JSON.stringify({ v: 1, id, method, params })), size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    socket.write(Buffer.concat([size, body]));
  });
  const hello = await call("hello", "hello", { client_id: crypto.randomUUID(), token, role: "control" });
  const ipc: IpcAdapter = {
    channel: onMessage => { notify = onMessage as typeof notify; return {}; },
    invoke: async (command, args) => command === "bridge_rpc" ? call(args!.id, args!.method, args!.params)
      : command === "bridge_connect" ? hello
      : command === "bridge_connection_status" ? { control_alive: true, data_alive: true } : undefined,
  };
  return { ipc, closed, close: () => socket.destroy() };
}

/** 앱의 네이티브 다리처럼 끊긴 연결을 알리고 `bridge_connect`로 다시 잇는다. `cut`한 뒤에는 `restore`해야 이을 수 있다. */
async function reconnectable(data: string) {
  let line = await connect(data), alive = true, reachable = true;
  const close = () => { alive = false; line.close(); };
  const ipc: IpcAdapter = {
    channel: onMessage => line.ipc.channel(onMessage),
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "bridge_connection_status") return { control_alive: alive, data_alive: alive } as T;
      if (command === "bridge_disconnect") close();
      if (command === "bridge_connect" && !alive && reachable) {
        line = await connect(data);
        alive = true;
      }
      return Promise.race([line.ipc.invoke<T>(command, args), line.closed]);
    },
  };
  return { ipc, close, cut: () => { reachable = false; close(); }, restore: () => { reachable = true; } };
}

it.skipIf(!bin)("관제에서 고른 초안 하나를 실제 데몬이 한 번만 시작하고, CLI의 실행 중·응답 대기가 차례로 나타난다", async () => {
  const root = mkdtempSync(join(tmpdir(), "iyagi-fleet-")), repo = join(root, "repo"), data = join(root, "data");
  for (const dir of [repo, data]) mkdirSync(dir);
  // 실제 홈·로그인·셸 기록과 이 컴퓨터의 남은 메모리에 기대지 않는다.
  const env = { PATH: process.env.PATH, HOME: root, HISTFILE: "/dev/null" };
  writeFileSync(join(data, "fixed-memory"), "34359738368 34359738368");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
    { cwd: repo, env, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-qm", "base", "--allow-empty");
  const program = join(bin!, "term-fixture");
  const daemon = spawn(join(bin!, "mission-fixture-daemon"), ["--protocol-fixture", program, "--data-dir", data], { env, stdio: "ignore" });
  const closed = once(daemon, "close"), previous = useWorkbenchStore.getState();
  const cleanup: (() => void)[] = [];
  resetAllMissionState();
  try {
    const bridge = await vi.waitFor(() => connect(data), { timeout: 20_000 });
    cleanup.push(bridge.close);
    const wire = vi.spyOn(bridge.ipc, "invoke");
    const client = new RealDaemonClient(bridge.ipc);
    cleanup.push(() => client.dispose(), () => localStorage.removeItem(BATCH_KEY));
    setMissionClient(client);
    useWorkbenchStore.setState({ missionProtocol: 1 });
    cleanup.push(startMissionSync(client));
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={() => {}} />);
    cleanup.push(ui.unmount);
    // 알림은 데몬이 정한 때에 온다. 그때마다 act로 감쌀 수 없다.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    cleanup.push(() => vi.unstubAllGlobals());
    const room = (selector: string) => ui.container.querySelector(`[data-space-id] ${selector}`)?.textContent;
    const until = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000 });

    const { binding } = await client.bindingSave({ request_id: crypto.randomUUID(), expected_revision: "0",
      binding: { ...newBinding("codex"), label: "Codex", program, model_id: "fixture-model" } });
    await client.bindingProbe({ binding_id: binding.id });
    const { mission_id, revision } = await client.missionCreate({
      request_id: crypto.randomUUID(), title: "빌드 확인", repository_path: repo, expected_base_oid: git("rev-parse", "HEAD"),
      goal_ref: await uploadTextArtifact(client, "fixture-mission-message"),
      requirements: [{ id: crypto.randomUUID(), text: "빌드가 된다", verification_ids: [], human_check: true }],
      policy: missionPolicy([binding.id]),
      role_bindings: REVIEWED_TEAM_ROLES.map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
    });
    await until(() => expect(room("strong")).toBe("빌드 확인"));
    expect(room(".fleet-now")).toBeUndefined();

    // 하나뿐인 초안을 골라 시작한다. 소켓으로 나간 제어 요청을 그대로 센다.
    const batch = <T extends Element>(selector: string) => ui.container.querySelector<T>(`.mission-batch ${selector}`);
    const controls = () => wire.mock.calls.flatMap(([, args]) => args?.method === "mission.control" ? [args.params] : []);
    click(batch("button[aria-expanded]"));
    click(batch("input[type=checkbox]"));
    await until(() => expect(batch<HTMLButtonElement>("button.primary")?.disabled).toBe(false));
    expect(controls()).toEqual([]);
    const start = batch("button.primary");
    click(start);
    click(start);
    // 데몬이 CLI 프로세스를 띄우고, CLI가 일을 시작했다고 알린다.
    await until(() => expect(room(".fleet-room-status")).toContain(t("missions.fleet.activeCli", { names: "Codex" })));
    await until(() => expect(batch("li")?.textContent).toContain(t(missionStateLabelKey("running"))));
    expect(ui.container.querySelector('[data-metric="running"] .mission-list-count')?.textContent).toBe("1");
    const { entities } = await client.missionSnapshot({ mission_id, snapshot_id: null, cursor: null });
    expect(entities.flatMap(e => e.kind === "run" ? [[e.value.attempt, e.value.state]] : [])).toEqual([[1, "running"]]);
    expect(room(".fleet-now")).toBe(entities.flatMap(e => e.kind === "task" ? [e.value.title] : [])[0]);

    // CLI가 메시지를 받고 사용자에게 묻는다. 엔진도 작업을 바꾸므로 버전이 어긋나면 다시 보낸다.
    const body_ref = await uploadTextArtifact(client, "fixture-mission-question", { missionId: mission_id });
    await until(async () => {
      const [mission] = (await client.missionList({ cursor: null, limit: 1, archived: false })).items;
      await client.missionMessage({ request_id: crypto.randomUUID(), mission_id, expected_revision: mission.revision, target_task_id: null, body_ref });
    });
    await until(() => expect(room(".fleet-now")).toBe(t("missions.flow.waitingTasks", { count: 1 })));
    expect(room(".fleet-room-status b")).toBe(t("missions.team.decisionCount", { count: 1 }));
    expect(controls()).toEqual([{ request_id: expect.any(String), mission_id, expected_revision: revision, action: "start" }]);
  } finally {
    for (const undo of cleanup.reverse()) undo();
    daemon.kill();
    await closed;
    rmSync(root, { recursive: true, force: true });
    useWorkbenchStore.setState(previous, true);
    resetAllMissionState();
  }
}, 60_000);

it.skipIf(!bin)("새 AI 작업의 단추로 실제 데몬이 폴더를 Git 저장소로 준비하고, 링크로 가리킨 홈 폴더는 거절한다", async () => {
  const root = mkdtempSync(join(tmpdir(), "iyagi-folder-")), home = join(root, "home"), data = join(root, "data");
  const folder = join(home, "내 '앱'"), link = join(root, "link");
  for (const dir of [home, data, folder]) mkdirSync(dir);
  writeFileSync(join(folder, "note.txt"), "내 파일");
  symlinkSync(home, link);
  const env = { PATH: process.env.PATH, HOME: home, HISTFILE: "/dev/null" };
  writeFileSync(join(data, "fixed-memory"), "34359738368 34359738368");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, env, encoding: "utf8" }).trim();
  const daemon = spawn(join(bin!, "mission-fixture-daemon"), ["--protocol-fixture", join(bin!, "term-fixture"), "--data-dir", data], { env, stdio: "ignore" });
  const closed = once(daemon, "close"), previous = useWorkbenchStore.getState();
  const cleanup: (() => void)[] = [];
  resetAllMissionState();
  try {
    const bridge = await vi.waitFor(() => connect(data), { timeout: 20_000 });
    cleanup.push(bridge.close);
    const client = new RealDaemonClient(bridge.ipc);
    cleanup.push(() => client.dispose());
    // 이 컴퓨터에 설치된 CLI를 찾아 실행하지 않는다.
    vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [] });
    setMissionClient(client);
    useWorkbenchStore.setState({ missionProtocol: 1, homeDir: home, workloads: [] });
    // 앱에서는 sessionController가 하는 일이다.
    const events = client.events.subscribe(event => {
      if (event.kind === "workload.changed") useWorkbenchStore.getState().upsertWorkload(event.payload);
    });
    cleanup.push(() => events.dispose());
    const ui = renderUi(<MissionCreate onClose={() => {}} initialRepositoryPath={folder} />);
    cleanup.push(ui.unmount);
    const find = (id: string) => ui.container.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);
    const button = () => find("create-folder-setup")?.querySelector("button") ?? null;
    // 데몬의 응답은 act 밖에서 온다.
    const until = async (check: () => unknown) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
      try { await vi.waitFor(check, { timeout: 20_000 }); } finally { vi.unstubAllGlobals(); }
    };
    const states = () => useWorkbenchStore.getState().workloads.map(run => run.state).sort();

    await until(() => expect(button()).not.toBeNull());
    expect(find("create-repo-error")!.textContent).toContain(t("missions.error.reason.notRepository"));
    click(button());
    await until(() => expect(find("create-repo-status")?.textContent).toContain(git("rev-parse", "HEAD").slice(0, 12)));
    expect(button()).toBeNull();
    expect(find("create-repo-error")).toBeNull();
    // 빈 커밋 하나뿐이고 있던 파일은 그대로다.
    expect(git("rev-list", "--count", "HEAD")).toBe("1");
    expect(git("ls-tree", "-r", "HEAD")).toBe("");
    expect(git("status", "--porcelain")).toBe("?? note.txt");
    await until(() => expect(states()).toEqual(["SUCCEEDED"]));

    setValue(find("create-repo")!, link);
    dispatch(find("create-repo")!, new FocusEvent("focusout", { bubbles: true }));
    await until(() => expect(button()).not.toBeNull());
    click(button());
    await until(() => expect(find("create-folder-setup")?.querySelector('[role="alert"]')?.textContent).toBe(t("missions.folderSetup.failed")));
    expect(states()).toEqual(["FAILED", "SUCCEEDED"]);
    expect(existsSync(join(home, ".git"))).toBe(false);
  } finally {
    for (const undo of cleanup.reverse()) undo();
    daemon.kill();
    await closed;
    rmSync(root, { recursive: true, force: true });
    useWorkbenchStore.setState(previous, true);
    resetAllMissionState();
  }
}, 60_000);

/**
 * 대역 CLI 앞에서 요청을 그대로 나르되, 구현 할 일에는 멈출 때까지 일하는 목표를 넘긴다.
 * 대역은 계획의 구현을 곧바로 끝내므로, 이것이 없으면 Builder 둘이 함께 일하는 때를 붙잡을 수 없다.
 * `finish-<맡은 파일>`이 생기면 같은 대역에 원래 요청을 보내 일을 끝내게 하고, 이미 전한 시작 응답은 거른다.
 */
function holdingBuilders(dir: string, program: string) {
  const path = join(dir, "holding-cli");
  writeFileSync(path, `#!${process.execPath}
const { existsSync } = require("node:fs"), lines = input => require("node:readline").createInterface({ input });
const cli = require("node:child_process").spawn(${JSON.stringify(program)}, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] });
const send = frame => cli.stdin.write(JSON.stringify(frame) + "\\n");
let finishing = false;
cli.on("close", code => process.stdout.write("", () => process.exit(code ?? 1)));
lines(cli.stdout).on("line", line => {
  const frame = JSON.parse(line);
  if (!finishing || (frame.id !== "finish" && frame.method !== "turn/started")) process.stdout.write(line + "\\n");
});
lines(process.stdin).on("close", () => cli.stdin.end()).on("line", line => {
  const frame = JSON.parse(line), document = frame.method === "turn/start" && frame.params.input[0].text.split("TASK_CONTEXT_JSON\\n")[1];
  const context = document && JSON.parse(document.split("\\nEND_")[0]);
  if (context?.task_kind !== "implement") return send(frame);
  const text = "TASK_CONTEXT_JSON\\n" + JSON.stringify({ ...context, goal: "fixture-mission-message" }) + "\\nEND_TASK_CONTEXT_JSON";
  send({ ...frame, params: { ...frame.params, input: [{ type: "text", text }] } });
  const signal = require("node:path").join(${JSON.stringify(dir)}, "finish-" + context.task_contract.allowed_paths[0]);
  const waiting = setInterval(() => {
    if (!existsSync(signal)) return;
    clearInterval(waiting);
    finishing = true;
    send({ ...frame, id: "finish" });
  }, 50);
});
`, { mode: 0o755 });
  return path;
}

/** 작성 화면에서 만든 작업의 탭과 통합 관제를 나란히 열고, 단추를 누르며 실제 데몬이 바꾼 상태를 본다. */
async function driveMission(goal: string, run: (view: {
  page: HTMLElement; press: (testid: string) => Promise<void>; until: (check: () => unknown) => Promise<unknown>;
  card: (title: string) => HTMLElement | null; lane: (title: string) => string | undefined; status: (title: string) => string | null | undefined;
  runs: (title: string) => Run[]; metric: (name: string) => string | null | undefined; room: () => string | null | undefined;
  mission: () => ReturnType<typeof useMissionStore.getState>["missions"][string];
  /** 붙잡아 둔 Builder 중 이 파일을 맡은 쪽의 일을 끝낸다. */
  finish: (file: string) => void; git: (...args: string[]) => string;
  /** 소켓으로 나간 이 요청들의 내용. */
  sent: (method: string) => unknown[];
  /** 앱의 연결을 끊는다. 데몬과 CLI는 계속 일한다. */
  cut: () => Promise<void>; restore: () => Promise<void>;
  /** 데몬을 강제로 끝내고 같은 자료로 다시 띄운다. */
  crash: () => Promise<void>;
  /** 화면의 연결이 끊긴 동안 데몬과 따로 이야기하고, 그사이의 변경 알림이 모두 지나간 뒤에 돌아온다. */
  elsewhere: (work: (client: RealDaemonClient) => Promise<unknown>) => Promise<void>;
  closeScreens: () => void; badge: () => ReturnType<typeof selectMissionTabBadge>;
  client: RealDaemonClient;
  /** 화면을 거치지 않고 데몬에 다른 작업을 저장하고 바꾼다. */
  draft: (title: string, goal?: string, conditions?: string[]) => Promise<string>;
  change: (id: string, send: (target: { request_id: string; mission_id: string; expected_revision: string }) => Promise<unknown>) => Promise<unknown>;
  /** 격리 데몬이 저장한 기록을 직접 고친다. 지금 데몬이 받지 않는 예전 기록을 만들 때만 쓴다. */
  sql: (statement: string) => void;
  /** 통합 관제 화면. `reopenFleet`은 화면이 알던 작업을 모두 잊고, 데몬에 저장된 것만으로 다시 연다. */
  fleet: () => HTMLElement; reopenFleet: () => void;
}) => Promise<void>, { hold = false, access, start }: {
  hold?: boolean; access?: "auto";
  /** 있으면 데몬이 임시 PATH·HOME에서 가짜 Codex를 직접 찾고, CLI 선택과 시작 단추는 시험이 누른다. */
  start?: (form: HTMLElement, until: (check: () => unknown) => Promise<unknown>) => Promise<void>;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "iyagi-controls-")), repo = join(root, "repo"), data = join(root, "data");
  for (const dir of [repo, data]) mkdirSync(dir);
  const env = { PATH: start ? `${join(root, "bin")}:/usr/bin:/bin` : process.env.PATH, HOME: root, HISTFILE: "/dev/null" };
  writeFileSync(join(data, "fixed-memory"), "34359738368 34359738368");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: repo, env, encoding: "utf8" });
  git("init", "-q");
  git("commit", "-qm", "base", "--allow-empty");
  const fixture = join(bin!, "term-fixture"), program = start ? join(root, "bin", "codex") : hold ? holdingBuilders(root, fixture) : fixture;
  if (start) {
    for (const dir of ["bin", ".codex"]) mkdirSync(join(root, dir));
    symlinkSync(fixture, program);
    writeFileSync(join(root, ".codex", "config.toml"), 'model = "fixture-model"\n');
    writeFileSync(join(root, ".codex", "auth.json"), '{"tokens":{}}');
  }
  const boot = () => spawn(join(bin!, "mission-fixture-daemon"), ["--protocol-fixture", program, "--data-dir", data], { env, stdio: "ignore" });
  let daemon = boot(), closed = once(daemon, "close");
  const previous = useWorkbenchStore.getState();
  const cleanup: (() => void)[] = [];
  resetAllMissionState();
  try {
    const bridge = await vi.waitFor(() => reconnectable(data), { timeout: 20_000 });
    cleanup.push(bridge.close, resetTransportFeedForTests, resetMissionConnectionForTests);
    const wire = vi.spyOn(bridge.ipc, "invoke");
    const client = new RealDaemonClient(bridge.ipc);
    cleanup.push(() => client.dispose());
    // 처음 여는 작성 화면은 저장된 팀이 아니라 CLI 카드로 시작한다.
    if (start) localStorage.removeItem("iyagi.missionCrew.v1");
    // 이 컴퓨터에 설치된 CLI 대신 대역 하나만 찾은 것으로 한다.
    else vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: [{
      runtime: "codex", program, version: null, installation: "verified", login: "found", configured_model_id: "fixture-model",
      suggested_provider_id: "openai", proven_model_id: "fixture-model", models: [{ id: "fixture-model", efforts: [] }],
      verified_roles: ["lead", "builder", "reviewer", "integrator"], grade: "verified", experimental_roles: [],
    }] });
    setMissionClient(client);
    useWorkbenchStore.setState({ missionProtocol: 1, homeDir: root });
    cleanup.push(startMissionSync(client));
    const form = renderUi(<MissionCreate onClose={() => {}} initialRepositoryPath={repo} />);
    // 데몬의 응답과 알림은 act 밖에서 온다.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    cleanup.push(() => vi.unstubAllGlobals());
    const until = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000 });
    const pressIn = async (view: HTMLElement, testid: string) => {
      const button = () => view.querySelector<HTMLButtonElement>(`[data-testid="${testid}"]`);
      await until(() => expect(button()?.disabled).toBe(false));
      click(button());
    };
    setValue(form.container.querySelector<HTMLTextAreaElement>('[data-testid="create-goal"]')!, goal);
    if (access) click(form.container.querySelector(`[data-testid="create-plan-${access}"]`));
    await (start ? start(form.container, until) : pressIn(form.container, "create-submit"));
    await until(() => expect(Object.keys(useMissionStore.getState().missions)).toHaveLength(1));
    form.unmount();
    const [id] = Object.keys(useMissionStore.getState().missions);
    const page = renderUi(<MissionPage missionId={id} />);
    openMissionFleet();
    let fleet = renderUi(<MissionList onClose={() => {}} />);
    cleanup.push(page.unmount, () => fleet.unmount());
    // 앱의 세션 제어기가 2초마다 하는 점검(checkTransport)처럼, 끊겼으면 다시 잇고 결과를 화면에 알린다.
    const publish = async () => {
      const { controlAlive, dataAlive, generation } = await client.transportStatus();
      publishTransportStatus({ connected: controlAlive && dataAlive, generation });
      return controlAlive;
    };
    const checkTransport = async () => {
      try {
        if (await publish()) return;
        await client.reconnectTransport();
        await publish();
      } catch {
        publishTransportStatus({ connected: false, generation: null });
      }
    };
    await checkTransport();
    const change: Parameters<typeof run>[0]["change"] = (mission_id, send) => until(async () => {
      // 엔진도 작업을 바꾸므로 버전이 어긋나면 다시 보낸다.
      const { entities } = await client.missionSnapshot({ mission_id, snapshot_id: null, cursor: null });
      const [expected_revision] = entities.flatMap(e => e.kind === "mission" ? [e.value.revision] : []);
      await send({ request_id: crypto.randomUUID(), mission_id, expected_revision });
    });
    const card = (title: string) => page.container.querySelector<HTMLElement>(`[data-board-task][aria-label="${title}"]`);
    await run({
      card, git, finish: file => writeFileSync(join(root, `finish-${file}`), ""), page: page.container, until, press: testid => pressIn(page.container, testid), mission: () => useMissionStore.getState().missions[id],
      lane: title => card(title)?.closest<HTMLElement>("[data-lane]")?.dataset.lane,
      // 카드 제목이 가리키는 상태 글자. 단추의 '실행 중단'과 섞이지 않는다.
      status: title => document.getElementById(card(title)?.querySelector(".orchestration-title")?.getAttribute("aria-describedby")?.split(" ")[0] ?? "")?.textContent,
      runs: title => {
        const { tasks, runs } = useMissionStore.getState();
        return Object.values(runs).filter(run => tasks[run.task_id]?.title === title).sort((a, b) => a.attempt - b.attempt);
      },
      metric: name => fleet.container.querySelector(`[data-metric="${name}"] .mission-list-count`)?.textContent,
      room: () => fleet.container.querySelector("[data-space-id] .fleet-room-status")?.textContent,
      cut: () => { bridge.cut(); return checkTransport(); },
      restore: () => { bridge.restore(); return checkTransport(); },
      crash: async () => {
        daemon.kill("SIGKILL");
        await closed;
        daemon = boot();
        closed = once(daemon, "close");
        await vi.waitFor(async () => (await connect(data)).close(), { timeout: 20_000 });
      },
      elsewhere: async work => {
        const other = await connect(data), visitor = new RealDaemonClient(other.ipc);
        let heard = "0";
        visitor.events.subscribe(event => { if (event.kind === "mission.changed") heard = event.payload.latest_seq; });
        try {
          await work(visitor);
          // 알림은 저장보다 늦게 나온다. 바로 다시 이으면 놓친 변경을 뒤늦은 알림이 대신 알려 줄 수 있다.
          await until(async () => expect((await visitor.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null })).at_seq).toBe(heard));
        } finally {
          visitor.dispose();
          other.close();
        }
      },
      closeScreens: () => { page.unmount(); fleet.unmount(); },
      client, change, fleet: () => fleet.container,
      sql: statement => void execFileSync("sqlite3", ["-bail", "-cmd", ".timeout 5000", join(data, "data", "iyagi.db")], { input: statement, env }),
      draft: async (title, goal = "Create both files", conditions = ["파일이 있다"]) => {
        const { bindings: [binding] } = await client.bindingList();
        return (await client.missionCreate({
          request_id: crypto.randomUUID(), title, repository_path: repo, expected_base_oid: git("rev-parse", "HEAD").trim(),
          goal_ref: await uploadTextArtifact(client, goal),
          requirements: conditions.map(text => ({ id: crypto.randomUUID(), text, verification_ids: [], human_check: true })),
          policy: { ...missionPolicy([binding.id]), max_repair_cycles: 0 },
          role_bindings: REVIEWED_TEAM_ROLES.map(role => ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
        })).mission_id;
      },
      reopenFleet: () => {
        resetMissionStoreForTests();
        fleet = renderUi(<MissionList onClose={() => {}} />);
      },
      badge: () => selectMissionTabBadge(useMissionStore.getState(), id),
      sent: method => wire.mock.calls.flatMap(([, args]) => args?.method === method ? [args.params] : []),
    });
  } finally {
    for (const undo of cleanup.reverse()) undo();
    daemon.kill();
    await closed;
    rmSync(root, { recursive: true, force: true });
    useWorkbenchStore.setState(previous, true);
    resetAllMissionState();
  }
}

const lead = "Plan the mission";

it.skipIf(!bin)("실제 데몬이 임시 PATH·HOME에서 찾은 Codex 카드를 골라 시작하면 시작 요청은 한 번만 가고 보드와 관제가 실행 중으로 보인다", async () => {
  await driveMission("fixture-mission-message", async ({ until, lane, status, metric, room, mission, sent }) => {
    await until(() => expect([mission().state, lane(lead), status(lead), metric("running")])
      .toEqual(["running", "running", t("missions.taskStatus.running"), "1"]));
    await until(() => expect(room()).toContain(t("missions.fleet.activeCli", { names: "Codex" })));
    // 이 컴퓨터에 설치된 CLI가 아니라 데몬이 임시 폴더에서 찾은 것으로 연결했다.
    expect(sent("binding.save")).toEqual([expect.objectContaining({ binding: expect.objectContaining({
      runtime: "codex", model_id: "fixture-model", program: expect.stringMatching(/\/iyagi-controls-[^/]+\/bin\/codex$/),
    }) })]);
    expect(sent("mission.create")).toHaveLength(1);
    expect(sent("mission.control")).toEqual([expect.objectContaining({ mission_id: mission().id, action: "start" })]);
  }, { start: async (form, until) => {
    const find = <T extends Element>(id: string) => form.querySelector<T>(`[data-testid="${id}"]`);
    const card = () => find<HTMLInputElement>("swarm-codex"), submit = () => find<HTMLButtonElement>("create-submit");
    // 설치와 로그인을 확인한 CLI라 켜진 채 나온다. 끄면 시작할 수 없고, 다시 골라야 시작할 수 있다.
    await until(() => expect(card()?.checked).toBe(true));
    await until(() => expect(submit()?.disabled).toBe(false));
    click(card());
    await until(() => expect([card()?.checked, submit()?.disabled]).toEqual([false, true]));
    click(card());
    await until(() => expect([card()?.checked, submit()?.disabled]).toEqual([true, false]));
    const button = submit();
    click(button);
    click(button);
  } });
}, 90_000);

it.skipIf(!bin)("작성한 작업을 일시정지·재개·중단하면 실제 데몬이 받고 보드와 관제가 CLI가 끝날 때까지 실행 중으로 보인다", async () => {
  // 이 목표를 받은 대역 CLI는 멈출 때까지 일한다.
  await driveMission("fixture-mission-message", async ({ press, until, lane, metric, room, mission }) => {
    const live = t("missions.fleet.activeCli", { names: "Codex" });
    const working = async (state: string) => {
      await until(() => expect(mission().state).toBe(state));
      await until(() => expect([lane(lead), metric("running"), metric("paused")]).toEqual(["running", "1", "0"]));
      await until(() => expect(room()).toContain(live));
    };
    await working("running");
    await press("mission-quick-toggle");
    await working("pausing");
    await press("mission-quick-toggle");
    await working("running");
    await press("mission-quick-stop");
    await press("mission-cancel-ok");
    await until(() => expect([mission().state, lane(lead), metric("running")]).toEqual(["cancelled", "finished", "0"]));
    expect(room()).not.toContain(live);
  });
}, 90_000);

it.skipIf(!bin)("보드에서 할 일 하나만 중단하고 다시 시도하면 실제 데몬이 끝낸 실행과 새 실행이 같은 카드에 차례로 보인다", async () => {
  await driveMission("fixture-mission-message", async ({ page, press, until, card, lane, status, runs, room, mission }) => {
    const live = t("missions.fleet.activeCli", { names: "Codex" });
    const attempts = () => runs(lead).map(run => [run.attempt, run.state]);
    const running = (expected: unknown[]) => until(() => expect([lane(lead), status(lead), attempts()])
      .toEqual(["running", t("missions.taskStatus.running"), expected]));
    await running([[1, "running"]]);
    await until(() => expect(room()).toContain(live));

    click(card(lead)!.querySelector(`[aria-label="${t("missions.board.manage")} · ${lead}"]`));
    await press("task-cancel");
    // 확인하기 전에는 실행을 멈추지 않는다.
    expect(attempts()).toEqual([[1, "running"]]);
    click(page.querySelector('[data-testid="task-cancel-confirm"] .danger'));
    await until(() => expect([lane(lead), status(lead), attempts()])
      .toEqual(["finished", t("missions.taskStatus.cancelled"), [[1, "cancelled"]]]));
    await until(() => expect(room()).not.toContain(live));
    // 할 일 하나를 멈춰도 작업 전체는 계속 실행 중이다.
    expect(mission().state).toBe("running");

    await press("task-retry");
    await running([[1, "cancelled"], [2, "running"]]);
    await until(() => expect(room()).toContain(live));
  });
}, 90_000);

it.skipIf(!bin)("함께 일하는 Builder 중 하나만 중단하고 다시 시도해도 다른 Builder와 작업 전체는 하던 실행을 이어 간다", async () => {
  const [kept, stopped] = ["Write api", "Write ui"];
  await driveMission("Create both files", async ({ page, press, until, card, lane, status, runs, metric, mission }) => {
    const seat = (title: string) => [lane(title), status(title), runs(title).map(run => [run.attempt, run.state])];
    const running = (...attempts: unknown[]) => ["running", t("missions.taskStatus.running"), attempts];
    await until(() => expect([seat(kept), seat(stopped)]).toEqual([running([1, "running"]), running([1, "running"])]));
    // 끝에 한 번만 보면 그사이 멈췄다 다시 시작한 것을 놓치므로, 받은 상태를 모두 모은다.
    const others = () => JSON.stringify([runs(kept).map(run => [run.id, run.state]), mission().state, mission().phase]);
    const before = others(), seen = new Set([before]), stopWatching = useMissionStore.subscribe(() => seen.add(others()));

    try {
      click(card(stopped)!.querySelector(`[aria-label="${t("missions.board.manage")} · ${stopped}"]`));
      await press("task-cancel");
      expect(page.querySelector('[data-testid="task-cancel-confirm"] h4')?.textContent).toContain(stopped);
      click(page.querySelector('[data-testid="task-cancel-confirm"] .danger'));
      await until(() => expect(seat(stopped)).toEqual(["finished", t("missions.taskStatus.cancelled"), [[1, "cancelled"]]]));
      expect([seat(kept), metric("running")]).toEqual([running([1, "running"]), "1"]);

      await press("task-retry");
      await until(() => expect(seat(stopped)).toEqual(running([1, "cancelled"], [2, "running"])));
      expect([seat(kept), metric("running")]).toEqual([running([1, "running"]), "1"]);
    } finally {
      stopWatching();
    }
    expect([...seen]).toEqual([before]);
    expect(JSON.parse(before).slice(1)).toEqual(["running", "implementing"]);
  }, { hold: true });
}, 90_000);

it.skipIf(!bin)("붙잡은 Builder를 차례로 끝내면 둘 다 끝난 뒤에만 통합하고, 다시 시도한 Builder는 새 실행의 결과를 합친다", async () => {
  const [kept, stopped] = ["Write api", "Write ui"];
  await driveMission("Create both files", async ({ page, press, until, card, lane, runs, mission, finish, git }) => {
    const states = (title: string) => runs(title).map(run => run.state);
    await until(() => expect([states(kept), states(stopped)]).toEqual([["running"], ["running"]]));
    click(card(stopped)!.querySelector(`[aria-label="${t("missions.board.manage")} · ${stopped}"]`));
    await press("task-cancel");
    click(page.querySelector('[data-testid="task-cancel-confirm"] .danger'));
    await press("task-retry");
    await until(() => expect(states(stopped)).toEqual(["cancelled", "running"]));

    // 한쪽만 끝나면 합치지 않고 다른 Builder를 기다린다.
    finish("api.txt");
    await until(() => expect([lane(kept), states(kept)]).toEqual(["finished", ["succeeded"]]));
    expect([lane(stopped), states(stopped), mission().phase, mission().candidate_id]).toEqual(["running", ["cancelled", "running"], "implementing", null]);

    finish("ui.txt");
    await until(() => expect(mission().phase).toBe("awaiting_acceptance"));
    await until(() => expect([kept, stopped, "Independent review"].map(lane)).toEqual(Array(3).fill("finished")));
    expect([states(kept), states(stopped)]).toEqual([["succeeded"], ["cancelled", "succeeded"]]);
    // 합친 결과에는 이어서 일한 실행과 다시 시도한 실행만 들어간다.
    const candidate = useMissionStore.getState().candidates[mission().candidate_id!];
    expect([...candidate.source_run_ids].sort()).toEqual([runs(kept)[0].id, runs(stopped)[1].id].sort());
    expect(["api.txt", "ui.txt"].map(file => git("show", `${candidate.commit_oid}:${file}`)))
      .toEqual(["api.txt from a real fixture process\n", "ui.txt from a real fixture process\n"]);
  }, { hold: true });
}, 90_000);

it.skipIf(!bin)("같은 파일을 고친 Builder들의 충돌은 멈춘 통합 카드에서 결정을 열어 Integrator에게 맡기고, 해결한 내용으로 통합을 마친다", async () => {
  const integration = "Integrate captured candidates";
  await driveMission("fixture-mission-integration-conflict", async ({ page, press, until, card, lane, status, runs, metric, mission, git }) => {
    const states = () => runs(integration).map(run => run.state);
    await until(() => expect([lane(integration), status(integration), states()])
      .toEqual(["attention", t("missions.taskStatus.failed"), ["failed"]]));
    // 어느 쪽도 임의로 고르지 않고 묻는다.
    expect([mission().phase, mission().candidate_id, metric("attention")]).toEqual(["integrating", null, "1"]);
    expect(card(integration)!.textContent).toContain(t("missions.blocked.integrationConflict"));
    expect(card(integration)!.textContent).not.toContain(t("missions.error.code.resultInvalid"));

    click(card(integration)!.querySelector(`[aria-label="${t("missions.board.decide")} · ${integration}"]`));
    await until(() => expect(page.querySelector('[data-testid="integration-conflict-paths"] li')?.textContent).toBe("shared.txt"));
    click(page.querySelector('[data-option-id="resolve_and_reintegrate"]'));
    await press("toggle-board");
    await until(() => expect(mission().phase).toBe("awaiting_acceptance"));
    // 충돌한 통합, Integrator의 해결, 이어 간 통합이 모두 기록으로 남는다.
    await until(() => expect([lane(integration), states()]).toEqual(["finished", ["failed", "succeeded", "succeeded"]]));
    const { commit_oid } = useMissionStore.getState().candidates[mission().candidate_id!];
    expect(["shared.txt", "api.txt", "ui.txt"].map(file => git("show", `${commit_oid}:${file}`)))
      .toEqual(["resolved by native integrator\n", "api.txt from a real fixture process\n", "ui.txt from a real fixture process\n"]);
  }, { access: "auto" });
}, 90_000);

it.skipIf(!bin)("전체 권한에서 묻지 않고 해결한 충돌도 결과 화면이 해결 완료로 알리고 통합 할 일을 연다", async () => {
  await driveMission("fixture-mission-integration-conflict", async ({ page, press, until, mission }) => {
    const notice = () => page.querySelector('[data-testid="result-conflict-resolved"]');
    // 사용자가 답한 결정이 없다. 데몬이 Integrator에게 바로 맡겼다.
    await until(() => expect(Object.values(useMissionStore.getState().decisions).map(item => [item.kind, item.state])).toEqual([["conflict", "obsolete"]]));
    await until(() => expect(mission().candidate_id).not.toBeNull());
    await until(() => expect(mission().phase).toBe("awaiting_acceptance"));
    await press("toggle-result");
    await until(() => expect(notice()?.textContent).toContain(t("missions.integration.resolved")));
    click(notice()!.querySelector("button"));
    await until(() => expect(page.querySelector(".mission-detail-title")?.textContent).toContain("Integrate captured candidates"));
  });
}, 90_000);

it.skipIf(!bin)("작성한 작업이 계획·구현·통합·리뷰를 거치고, 화면에서 확정하고 보관하면 실제 데몬에 남는다", async () => {
  await driveMission("Create both files", async ({ page, press, until, lane, metric, mission }) => {
    await until(() => expect(mission().phase).toBe("awaiting_acceptance"));
    await until(() => expect([lead, "Write api", "Write ui", "Independent review"].map(lane)).toEqual(Array(4).fill("finished")));
    expect(metric("attention")).toBe("1");
    await press("toggle-result");
    // 사람이 확인하기로 한 완료 조건이라 직접 확인하기 전에는 확정할 수 없다.
    await until(() => expect(page.querySelector("[data-testid=human-check]")).not.toBeNull());
    // 충돌 없이 합친 결과에는 해결 안내가 없다.
    expect(page.querySelector('[data-testid="result-conflict-resolved"]')).toBeNull();
    expect(page.querySelector<HTMLButtonElement>("[data-testid=accept-button]")!.disabled).toBe(true);
    click(page.querySelector("[data-testid=human-check]"));
    await press("accept-button");
    await press("accept-confirm-ok");
    await until(() => expect([mission().state, metric("completed"), metric("attention")]).toEqual(["completed", "1", "0"]));
    await press("mission-archive");
    await press("mission-archive-ok");
    await until(() => expect(mission().archived_at).not.toBeNull());
    await until(() => expect(metric("completed") ?? "0").toBe("0"));
  });
}, 90_000);

it.skipIf(!bin)("연결이 끊긴 사이 끝난 일은 다시 연결되면 보드와 관제에 나타나고, 하던 작업은 새로 시작하지 않고 이어진다", async () => {
  const [ended, working] = ["Write api", "Write ui"];
  await driveMission("Create both files", async ({ page, until, lane, runs, metric, room, mission, finish, sent, cut, restore, elsewhere }) => {
    const live = t("missions.fleet.activeCli", { names: "Codex" });
    await until(() => expect([ended, working].map(title => runs(title).map(run => run.state))).toEqual([["running"], ["running"]]));
    await until(() => expect(room()).toContain(live));
    const { id } = mission(), before = [...runs(ended), ...runs(working)].map(run => run.id);

    await cut();
    // 마지막으로 안 상태를 지우지 않고, 지금 상태는 모른다고 알린다.
    await until(() => expect(page.textContent).toContain(t("missions.disconnected")));
    expect(room()).not.toContain(live);
    finish("api.txt");
    await elsewhere(client => until(async () => {
      const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
      expect(entities.flatMap(e => e.kind === "run" && e.value.id === before[0] ? [e.value.state] : [])).toEqual(["succeeded"]);
    }));
    expect(lane(ended)).toBe("running");

    await restore();
    await until(() => expect([lane(ended), lane(working), metric("running")]).toEqual(["finished", "running", "1"]));
    await until(() => expect(room()).toContain(live));
    expect(page.textContent).not.toContain(t("missions.disconnected"));

    // 변경 알림도 새 연결로 다시 온다.
    finish("ui.txt");
    await until(() => expect([mission().phase, metric("attention")]).toEqual(["awaiting_acceptance", "1"]));
    expect(Object.keys(useMissionStore.getState().missions)).toEqual([id]);
    expect([...runs(ended), ...runs(working)].map(run => run.id)).toEqual(before);
    expect(sent("mission.control")).toHaveLength(1);
  }, { hold: true });
}, 90_000);

it.skipIf(!bin)("작업 화면을 모두 닫아 둔 채 연결이 끊긴 사이 CLI가 물으면, 다시 연결될 때 탭 배지와 알림이 결정을 알린다", async () => {
  await driveMission("fixture-mission-message", async ({ until, lane, mission, cut, restore, elsewhere, closeScreens, badge }) => {
    await until(() => expect([lane(lead), badge()]).toEqual(["running", { kind: "running", count: 1 }]));
    const { id } = mission(), notices = () => useNotificationStore.getState().items.filter(item => item.id.startsWith(`mission:${id}:decision`));
    closeScreens();
    await cut();
    // 질문한 뒤에는 CLI가 답을 기다릴 뿐이라, 놓친 알림을 대신할 다음 알림이 없다.
    await elsewhere(async client => {
      const body_ref = await uploadTextArtifact(client, "fixture-mission-question", { missionId: id });
      const current = async () => (await client.missionList({ cursor: null, limit: 1, archived: false })).items[0];
      await until(async () => client.missionMessage({
        request_id: crypto.randomUUID(), mission_id: id, expected_revision: (await current()).revision, target_task_id: null, body_ref,
      }));
      await until(async () => expect((await current()).open_decision_count).toBe(1));
    });
    expect([badge(), notices()]).toEqual([{ kind: "running", count: 1 }, []]);

    await restore();
    await until(() => expect(badge()).toEqual({ kind: "decision", count: 1 }));
    expect(notices()).toHaveLength(1);
  });
}, 90_000);

it.skipIf(!bin)("실행 중에 데몬이 죽었다 다시 떠도 작업은 남고, 결과를 모르는 실행은 다시 보내지 않고 복구 방법을 묻는다", async () => {
  await driveMission("fixture-mission-message", async ({ until, lane, runs, metric, room, mission, sent, cut, restore, crash }) => {
    const attempts = () => runs(lead).map(run => [run.attempt, run.state]);
    await until(() => expect([lane(lead), attempts(), metric("running")]).toEqual(["running", [[1, "running"]], "1"]));
    const { id } = mission();
    await cut();
    await crash();
    await restore();
    await until(() => expect([lane(lead), attempts(), metric("attention")]).toEqual(["attention", [[1, "unknown"]], "1"]));
    await until(() => expect(room()).toContain(t("missions.team.decisionCount", { count: 1 })));
    expect(room()).not.toContain(t("missions.fleet.activeCli", { names: "Codex" }));
    expect([Object.keys(useMissionStore.getState().missions), mission().state]).toEqual([[id], "running"]);
    expect(sent("mission.control")).toHaveLength(1);
  });
}, 90_000);

/** 관제의 필터마다 적힌 수와, 그 필터를 눌렀을 때 남는 방이 이 작업들인지 본다. 끝나면 전체로 돌아온다. */
function expectFilters(fleet: HTMLElement, expected: Record<string, string[]>) {
  const find = (selector: string) => [...fleet.querySelectorAll<HTMLElement>(selector)];
  const rooms = () => find("[data-space-id] strong").map(title => title.textContent).sort();
  find('[data-testid="fleet-more-filters"][aria-expanded="false"]').forEach(click);
  expect(Object.fromEntries(find("[data-metric]").map(filter => {
    click(filter);
    const count = filter.querySelector(".mission-list-count")?.textContent;
    // 3D 공간은 방을 24개씩 그린다. 늘지 않을 때까지 더 본다.
    for (let shown = -1; shown < rooms().length;) {
      shown = rooms().length;
      find("button").filter(button => button.textContent === t("missions.fleet.showMore", { count: Number(count) - shown })).forEach(click);
    }
    return [filter.dataset.metric, [count, rooms()]];
  }))).toEqual(Object.fromEntries(Object.entries(expected).map(([name, titles]) => [name, [String(titles.length), [...titles].sort()]])));
  click(find('[data-metric="all"]')[0]);
}

it.skipIf(!bin)("여러 상태로 저장된 작업의 상태별 수와 방이 데몬의 기록과 같고, 데몬이 죽었다 다시 뜬 뒤 관제를 새로 열어도 맞는다", async () => {
  // 처음 만든 작업의 CLI는 끝까지 일하고 있다.
  await driveMission("fixture-mission-message", async ({ client, draft, change, until, mission, fleet, closeScreens, reopenFleet, cut, crash, restore }) => {
    const working = mission().title;
    const saved = async () => (await client.missionList({ cursor: null, limit: 50, archived: false })).items;
    const latest = async (id: string) => (await saved()).find(m => m.id === id)!;
    const reaches = (id: string, expected: Partial<Mission>) => until(async () => expect(await latest(id)).toMatchObject(expected));
    const entities = async (id: string) => (await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null })).entities;
    const control = (id: string, action: MissionControlAction) => change(id, target => client.missionControl({ ...target, action }));
    const start = async (title: string, goal?: string) => {
      const id = await draft(title, goal);
      await control(id, "start");
      return id;
    };
    const find = (selector: string) => [...fleet().querySelectorAll<HTMLElement>(selector)];

    await draft("초안");
    await control(await draft("취소"), "cancel");
    // 관제에 있던 작업을 보관하면 어느 수에도 남지 않는다.
    const archived = await draft("보관");
    await control(archived, "cancel");
    await until(() => expect(find("[data-space-id] strong").map(title => title.textContent)).toContain("보관"));
    await control(archived, "archive");
    const paused = await start("일시정지");
    await control(paused, "pause");
    await reaches(paused, { state: "paused" });
    // CLI가 일을 시작한 뒤에 받은 말에만 되묻는다.
    const asking = await start("질문", "fixture-mission-message");
    await until(async () => expect((await entities(asking)).some(e => e.kind === "run" && e.value.state === "running")).toBe(true));
    const question = await uploadTextArtifact(client, "fixture-mission-question", { missionId: asking });
    await change(asking, target => client.missionMessage({ ...target, target_task_id: null, body_ref: question }));
    await reaches(asking, { open_decision_count: 1 });
    // Builder가 실패하면 데몬이 묻고, 실패로 끝내기를 고른다.
    const failed = await start("실패", "fixture-mission-required-exhausted");
    await reaches(failed, { open_decision_count: 1 });
    const [decision_id] = (await entities(failed)).flatMap(e => e.kind === "decision" ? [e.value.id] : []);
    await change(failed, target => client.missionDecisionAnswer({ ...target, decision_id, option_id: "stop_failed_mission", answer_ref: null }));
    const completed = await start("완료"), awaiting = await start("확정 대기");
    for (const id of [completed, awaiting]) await reaches(id, { phase: "awaiting_acceptance" });
    const { candidate_id, requirements } = await latest(completed);
    await change(completed, target => client.missionAccept({
      ...target, candidate_id: candidate_id!, acknowledged_verification_ids: [], human_requirement_ids: requirements.map(r => r.id),
    }));

    const states = { 초안: "draft", 취소: "cancelled", 일시정지: "paused", 질문: "running", 실패: "failed", 완료: "completed", "확정 대기": "running", [working]: "running" };
    const label = (state: Mission["state"]) => t(missionStateLabelKey(state)), decision = t("missions.team.decisionCount", { count: 1 });
    /** 필터마다 적힌 수와, 그 필터를 눌렀을 때 남는 방. 모든 방의 상태 글자도 함께 본다. */
    const shows = async (filters: Record<string, string[]>, workingStatus: string) => {
      await until(async () => expect(Object.fromEntries((await saved()).map(m => [m.title, m.state]))).toEqual(states));
      await until(() => {
        expectFilters(fleet(), { all: Object.keys(states), ...filters });
        const status = Object.fromEntries(find("[data-space-id]").map(room =>
          [room.querySelector("strong")!.textContent, room.querySelector(".fleet-room-status")!.textContent]));
        expect(status).toEqual(Object.fromEntries(Object.entries({
          초안: label("draft"), 취소: label("cancelled"), 일시정지: label("paused"), 질문: decision, 실패: label("failed"), 완료: label("completed"),
          "확정 대기": t("missions.map.review"), [working]: workingStatus,
        }).map(([title, text]) => [title, expect.stringContaining(text)])));
      });
    };
    const same = { running: ["질문", "확정 대기", working], paused: ["일시정지"], completed: ["완료"], failed: ["실패"], acceptance: ["확정 대기"], finished: ["취소", "실패", "완료"] };
    await shows({ ...same, attention: ["질문", "실패", "확정 대기"], decision: ["질문"], active: ["초안", "일시정지", working] },
      t("missions.fleet.activeCli", { names: "Codex" }));

    // 일하던 CLI의 결과를 알 수 없게 되어 그 작업만 결정 필요로 옮긴다. 나머지는 저장된 그대로다.
    closeScreens();
    await cut();
    await crash();
    await restore();
    reopenFleet();
    await shows({ ...same, attention: ["질문", "실패", "확정 대기", working], decision: ["질문", working], active: ["초안", "일시정지"] }, decision);
  });
}, 90_000);

it.skipIf(!bin)("작업이 50개를 넘어 데몬이 목록을 나눠 주어도 관제가 끝까지 읽어 상태별로 세고, 쪽을 넘겨도 빠지거나 겹치는 작업이 없다", async () => {
  await driveMission("fixture-mission-message", async ({ client, draft, change, until, mission, sent, fleet, closeScreens, reopenFleet }) => {
    const working = mission().title, cancelled = ["취소 1", "취소 2", "취소 3"], paused = ["일시정지 1", "일시정지 2"];
    const drafts = Array.from({ length: 50 }, (_, i) => `초안 ${i + 1}`);
    const control = (id: string, action: MissionControlAction) => change(id, target => client.missionControl({ ...target, action }));
    closeScreens();
    for (const title of cancelled) await control(await draft(title), "cancel");
    for (const title of paused) {
      const id = await draft(title);
      await control(id, "start");
      await control(id, "pause");
      await until(async () => expect((await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null })).entities)
        .toContainEqual({ kind: "mission", value: expect.objectContaining({ state: "paused" }) }));
    }
    for (const title of drafts) await draft(title);

    // 데몬은 최근에 바뀐 순서로 나눠 준다. 초안을 나중에 만들어 취소·일시정지는 마지막 쪽에만 있다.
    const pages: Mission[][] = [];
    for (let cursor: string | null = null; pages.length === 0 || cursor;) {
      const next = await client.missionList({ cursor, limit: 50, archived: false });
      pages.push(next.items);
      cursor = next.next_cursor;
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.at(-1)!.map(m => m.title)).toEqual(expect.arrayContaining([...cancelled, ...paused]));

    const asked = sent("mission.list").length;
    reopenFleet();
    await until(() => expectFilters(fleet(), {
      all: [working, ...cancelled, ...paused, ...drafts], active: [working, ...paused, ...drafts], finished: cancelled,
      running: [working], paused, attention: [], completed: [], failed: [], decision: [], acceptance: [],
    }));
    expect(sent("mission.list").slice(asked)).toContainEqual(expect.objectContaining({ cursor: expect.any(String), archived: false }));

    // 실행 관리는 6개씩 보여 준다. 마지막 쪽까지 넘기며 모은다.
    click(fleet().querySelector('[data-testid="fleet-manage"]'));
    const listed: string[] = [], pager = (selector: string) => fleet().querySelector<HTMLButtonElement>(`.mission-fleet-pages ${selector}`)!;
    for (let index = 1; index <= 10; index++) {
      expect(pager("[role=status]").textContent).toBe(`${index} / 10`);
      listed.push(...[...fleet().querySelectorAll<HTMLElement>(".mission-fleet-grid [data-mission-id]")].map(card => card.dataset.missionId!));
      expect(pager("button:last-child").disabled).toBe(index === 10);
      if (index < 10) click(pager("button:last-child"));
    }
    expect(listed.sort()).toEqual(pages.flat().map(m => m.id).sort());
  });
}, 90_000);

it.skipIf(!bin)("한 번에 읽을 수 없을 만큼 커질 작업은 데몬이 저장하지 않고 이유를 알리며, 큰 작업은 조건을 자르지 않고 다른 작업과 함께 보인다", async () => {
  await driveMission("fixture-mission-message", async ({ client, draft, until, mission, fleet, closeScreens, reopenFleet }) => {
    const working = mission().title;
    // 조건 하나의 한도인 2,048바이트를 채운다.
    const conditions = (count: number) => Array.from({ length: count }, (_, i) => `${i + 1} `.padEnd(684, "가"));
    const refused = async (request: Promise<unknown>) => expect(missionError(t, await request.catch(error => error)))
      .toMatchObject({ code: "CONTEXT_TOO_LARGE", message: t("missions.error.code.contextTooLarge") });
    closeScreens();
    const big = await draft("큰 작업", undefined, conditions(21));
    const saved = async () => (await client.missionSnapshot({ mission_id: big, snapshot_id: null, cursor: null })).entities
      .flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
    const before = await saved();
    expect(before.requirements.map(r => r.text)).toEqual(conditions(21));

    // 요청은 프레임 하나에 들어가지만, 저장하면 기록이 64KiB를 넘어 목록 전체를 읽을 수 없게 된다.
    await refused(client.missionPolicyUpdate({
      request_id: crypto.randomUUID(), mission_id: big, expected_revision: before.revision, role_bindings: before.role_bindings,
      policy: { ...before.policy, allowed_binding_ids: [...before.policy.allowed_binding_ids, ...Array.from({ length: 600 }, () => crypto.randomUUID())] },
    }));
    await refused(draft("너무 큰 작업", undefined, conditions(29)));

    reopenFleet();
    await until(() => expectFilters(fleet(), {
      all: [working, "큰 작업"], active: [working, "큰 작업"], running: [working],
      finished: [], paused: [], attention: [], completed: [], failed: [], decision: [], acceptance: [],
    }));
    expect(useMissionStore.getState().missions[big]).toEqual(before);
  });
}, 90_000);

it.skipIf(!bin)("예전에 64KiB를 넘겨 저장된 작업도 데몬이 나눠 보낸 조각을 이어 내용을 그대로 읽고, 앞뒤 작업과 함께 보인다", async () => {
  await driveMission("fixture-mission-message", async ({ client, draft, until, mission, sql, fleet, closeScreens, reopenFleet }) => {
    const working = mission().title;
    closeScreens();
    await draft("먼저 만든 작업");
    const big = await draft("큰 작업");
    await draft("나중에 만든 작업");
    const opened = async () => (await client.missionSnapshot({ mission_id: big, snapshot_id: null, cursor: null })).entities
      .flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
    const before = await opened();
    // 조각의 경계가 여러 바이트 글자 가운데에 걸리고, JSON에서 늘어나는 글자도 들어가게 한다.
    const stored: Mission = { ...before, requirements: Array.from({ length: 32 }, (_, i) => (
      { ...before.requirements[0], id: crypto.randomUUID(), text: `${i} "\\\n${"가😀".repeat(290)}` })) };
    expect(Buffer.byteLength(JSON.stringify(stored))).toBeGreaterThan(65_536);
    sql(`UPDATE orch_missions SET document_json = '${JSON.stringify(stored)}' WHERE id = '${big}';`);

    reopenFleet();
    const all = [working, "먼저 만든 작업", "큰 작업", "나중에 만든 작업"];
    await until(() => expectFilters(fleet(), {
      all, active: all, running: [working],
      finished: [], paused: [], attention: [], completed: [], failed: [], decision: [], acceptance: [],
    }));
    expect(useMissionStore.getState().missions[big]).toEqual(stored);
    // 작업을 여는 조회도 같은 기록을 싣는다.
    expect(await opened()).toEqual(stored);
  });
}, 90_000);
