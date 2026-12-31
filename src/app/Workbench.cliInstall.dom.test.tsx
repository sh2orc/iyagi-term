/** AI 코딩 CLI가 하나도 없는 첫 사용자가 공식 설치 안내를 찾고, 설치한 뒤 로그인으로 이어 간다. 앱은 아무것도 설치하지 않는다. */
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { FleetCliLaunch } from "../features/missions/FleetCliLaunch";
import { MissionCreate } from "../features/missions/MissionCreate";
import { click, flushAsync, installMockClient, renderUi, resetAllMissionState } from "../features/missions/testSupport";
import * as links from "../features/security/linkOpener";
import type { SessionController } from "../features/terminal/sessionController";
import { getManagedRunDeps, setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { Workbench } from "./Workbench";

const initial = useWorkbenchStore.getState();
const previousDeps = getManagedRunDeps();
const controller = { defaultCwd: () => "/home/test", newTerminal: vi.fn() } as unknown as SessionController;
let client: MockDaemonClient;
let found: "none" | "login" | "error";
let searching: Promise<void> | undefined;
beforeEach(() => {
  resetAllMissionState();
  localStorage.removeItem("iyagi.missionCrew.v1");
  found = "none";
  searching = undefined;
  client = installMockClient();
  const detect = client.runtimeDetect.bind(client);
  vi.spyOn(client, "runtimeDetect").mockImplementation(async () => {
    await searching;
    if (found === "error") throw new Error("detection failed");
    return { runtimes: (await detect()).runtimes.map(cli => found === "login" && cli.runtime === "codex"
      ? { ...cli, login: "not_found" as const }
      : { ...cli, program: "", version: null, installation: "not_found" as const, grade: "not_installed" as const, alt_models: [] }) };
  });
});
afterEach(() => {
  client.dispose();
  vi.restoreAllMocks();
  setManagedRunDeps(previousDeps);
  useWorkbenchStore.setState(initial, true);
  resetAllMissionState();
});

async function openForm() {
  const ui = renderUi(<ControllerContext.Provider value={controller}>
    <MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />
  </ControllerContext.Provider>);
  await flushAsync(30);
  const reason = () => ui.container.querySelector<HTMLButtonElement>('[data-testid="create-submit-reason"] button')!;
  const button = (label: string) => [...ui.container.querySelectorAll("button")]
    .find(item => (item.getAttribute("aria-label") ?? item.textContent) === label);
  return { ui, reason, button, picker: () => ui.container.querySelector('[data-testid="swarm-picker"]')!.textContent };
}

it("켤 CLI가 없으면 설치 안내로 데려가고, 설치한 뒤 다시 찾으면 로그인으로 이어진다", async () => {
  const open = vi.spyOn(links, "openExternal").mockResolvedValue(true), launch = vi.spyOn(client, "workloadLaunch");
  const { ui, reason, button, picker } = await openForm();
  try {
    expect(picker()).toContain(t("missions.swarm.hintMissing"));
    expect(picker()).not.toContain(t("missions.swarm.hintNone"));
    const guide = button(t("missions.quickSetup.installGuide", { name: "Codex" }))!;
    // 접어 둔 뒤에도 하단의 이유가 첫 공식 안내를 펼쳐서 데려간다.
    guide.closest("details")!.open = false;
    const scroll = guide.scrollIntoView = vi.fn();
    expect(reason().textContent).toContain(t("missions.swarm.hintMissing"));
    click(reason());
    expect(guide.closest("details")!.open).toBe(true);
    expect(document.activeElement).toBe(guide);
    // 폼의 끝에 있어 고정된 시작 단추에 가려질 수 있다.
    expect(scroll).toHaveBeenCalledWith({ block: "center" });
    expect(open).not.toHaveBeenCalled();
    click(guide);
    expect(open.mock.calls).toEqual([["https://developers.openai.com/codex/cli/"]]);

    const again = () => button(t("missions.quickSetup.redetect"))!;
    // 아직 없으면 누른 단추에 그대로 머문다.
    again().focus();
    click(again());
    await flushAsync(30);
    expect(picker()).toContain(t("missions.swarm.hintMissing"));
    expect(document.activeElement).toBe(again());

    found = "login";
    click(again());
    await flushAsync(30);
    expect(picker()).toContain(t("missions.swarm.hintFix"));
    expect(document.activeElement).toBe(button(t("missions.swarm.signIn", { name: "Codex" })));
    expect(launch).not.toHaveBeenCalled();
    expect(controller.newTerminal).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("처음 열 때는 로그인할 CLI가 있어도 초점을 옮기지 않는다", async () => {
  found = "login";
  let finish!: () => void;
  searching = new Promise(resolve => { finish = resolve; });
  const { ui, button } = await openForm();
  try {
    (document.activeElement as HTMLElement).blur();
    finish();
    await flushAsync(30);
    expect(button(t("missions.swarm.signIn", { name: "Codex" }))).toBeDefined();
    expect(document.activeElement).toBe(document.body);
  } finally { ui.unmount(); }
});

it("다시 찾는 동안 다른 칸으로 옮겨 갔으면 초점을 빼앗지 않는다", async () => {
  const { ui, button } = await openForm();
  try {
    found = "login";
    const again = button(t("missions.quickSetup.redetect"))!;
    again.focus();
    act(() => again.click());
    const goal = ui.container.querySelector<HTMLTextAreaElement>('[data-testid="create-goal"]')!;
    goal.focus();
    await flushAsync(30);
    expect(button(t("missions.swarm.signIn", { name: "Codex" }))).toBeDefined();
    expect(document.activeElement).toBe(goal);
  } finally { ui.unmount(); }
});

it("찾기에 실패했을 때는 설치되지 않았다고 하지 않고 다시 찾기로 데려간다", async () => {
  found = "error";
  const { ui, reason, button, picker } = await openForm();
  try {
    expect(picker()).not.toContain(t("missions.swarm.hintMissing"));
    click(reason());
    expect(document.activeElement).toBe(button(t("missions.quickSetup.redetect")));
  } finally { ui.unmount(); }
});

it.each([
  ["없음", 1, async () => [], true],
  ["찾기 실패", 1, async () => { throw new Error("scan failed"); }, false],
  ["있음", 1, async () => [{ kind: "codex", program: "/tools/codex", installForm: "native", resolvedTarget: null }], false],
  ["있지만 바로 실행할 수 없음", 1, async () => [{ kind: "claude", program: "C:/npm/claude.cmd", installForm: "cmd-shim",
    resolvedTarget: "C:/npm/node_modules/@anthropic-ai/claude-code/cli.js" }], false],
  ["없음, AI 작업을 쓸 수 없는 데몬", null, async () => [], false],
] as const)("빈 탭과 통합 관제의 CLI 칸은 설치된 CLI가 없을 때만 공식 설치 안내로 보낸다 (%s)", async (_case, missionProtocol, listClis, offered) => {
  setManagedRunDeps({ client, probe: { listClis, locateProgram: async () => null, queryVersion: async () => null } as never });
  useWorkbenchStore.setState({ missionProtocol });
  const ui = renderUi(<ControllerContext.Provider value={controller}><FleetCliLaunch empty /></ControllerContext.Provider>);
  try {
    await flushAsync(30);
    const guides = [...ui.container.querySelectorAll("button")].find(item => item.textContent === t("app.empty.cliInstall"));
    expect(!!guides).toBe(offered);
    if (!guides) return;
    click(guides);
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "missions" });
  } finally { ui.unmount(); }
});

it("빈 탭의 설치 안내는 공식 주소를 외부 브라우저로 넘기고, 설치한 뒤 다시 찾으면 로그인 창까지 이어진다", async () => {
  let installed = false;
  const listClis = async () => installed
    ? [{ kind: "codex", program: "/opt/homebrew/bin/codex", installForm: "native", resolvedTarget: null }] : [];
  setManagedRunDeps({ client, probe: { listClis, locateProgram: async () => null, queryVersion: async () => null } as never });
  const launch = vi.spyOn(client, "workloadLaunch");
  useWorkbenchStore.getState().addTab("empty", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  const button = (area: string, label: string) => [...ui.container.querySelectorAll<HTMLButtonElement>(area + " button")]
    .find(item => (item.getAttribute("aria-label") ?? item.textContent) === label && !item.closest("[hidden]"));
  const until = (check: () => void) => vi.waitFor(async () => {
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushAsync();
    check();
  }, { timeout: 15_000 });
  const setup = '[data-testid="mission-quick-setup"]';
  const guide = (name: string) => button(setup, t("missions.quickSetup.installGuide", { name }));
  // openExternal은 바꾸지 않는다. 앱이 운영체제에 넘기는 명령만 받아 둔다.
  const tauri = window as { __TAURI_INTERNALS__?: unknown };
  const press = async (name: string, invoke: (command: string, args: unknown) => Promise<unknown>) => {
    const handed = vi.fn(invoke);
    tauri.__TAURI_INTERNALS__ = { invoke: (command: string, args: unknown) => handed(command, args) };
    try { click(guide(name)!); } finally { delete tauri.__TAURI_INTERNALS__; }
    await flushAsync();
    return handed.mock.calls;
  };
  try {
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    await until(() => expect(button(".empty-quickstart", t("app.empty.cliInstall"))).toBeDefined());
    click(button(".empty-quickstart", t("app.empty.cliInstall"))!);
    await until(() => expect(guide("Codex")).toBeDefined());

    for (const [name, path] of [
      ["Codex", "https://developers.openai.com/codex/cli/"],
      ["Claude Code", "https://code.claude.com/docs/en/quickstart"],
      ["Gemini CLI", "https://geminicli.com/docs/get-started/installation/"],
      ["Kimi", "https://moonshotai.github.io/kimi-code/"],
      ["OpenCode", "https://opencode.ai/docs/"],
    ]) expect(await press(name, async () => null)).toEqual([["plugin:shell|open", { path }]]);
    const manual = () => ui.container.querySelector(setup + ' [role="alert"] code')?.textContent;
    expect(manual()).toBeUndefined();
    // 브라우저를 열지 못하면 주소를 보여 직접 열게 한다.
    await press("Codex", async () => { throw new Error("no browser"); });
    expect(manual()).toBe("https://developers.openai.com/codex/cli/");
    expect(launch).not.toHaveBeenCalled();

    installed = true;
    found = "login";
    click(button(setup, t("missions.quickSetup.redetect"))!);
    const signIn = () => button(setup, t("missions.swarm.signIn", { name: "Codex" }));
    await until(() => expect(signIn()).toBeDefined());
    expect(guide("Codex")).toBeUndefined();
    click(signIn()!);
    await until(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(launch.mock.calls[0][0].argv.slice(-2)).toEqual(["/opt/homebrew/bin/codex", "login"]);
    expect(useWorkbenchStore.getState().page).toBe("terminal");
    // 로그인 창이 닫히고 빈 탭으로 돌아오면 설치 안내 대신 찾은 CLI가 있다.
    await until(() => expect(Object.values(useWorkbenchStore.getState().panes)[0]?.sessionId).toBeTruthy());
    act(() => { client.killSession(Object.values(useWorkbenchStore.getState().panes)[0].sessionId!, 0); });
    await until(() => expect(useWorkbenchStore.getState().panes).toEqual({}));
    await until(() => expect(ui.container.querySelector(".empty-cli-card")?.textContent).toContain("/opt/homebrew/bin/codex"));
    expect(button(".empty-quickstart", t("app.empty.cliInstall"))).toBeUndefined();
  } finally { ui.unmount(); }
}, 60_000);
