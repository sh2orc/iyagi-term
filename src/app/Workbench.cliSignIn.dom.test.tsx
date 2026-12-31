/** 처음 쓰는 사람이 명령을 입력하지 않고 CLI에 로그인해 첫 AI 작업을 시작하고 통합 관제에서 상태를 본다. */
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DetectedRuntime } from "../generated/DetectedRuntime";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { CliSignIn } from "../features/missions/CliSignIn";
import { openMissionFleet } from "../features/missions/entryPoints";
import { click, flushAsync, renderUi, resetAllMissionState, setValue } from "../features/missions/testSupport";
import type { SessionController } from "../features/terminal/sessionController";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { Workbench } from "./Workbench";

const initial = useWorkbenchStore.getState();
let client: MockDaemonClient;
let signedIn: boolean;
let installed: string[];
beforeEach(() => {
  resetAllMissionState();
  localStorage.removeItem("iyagi.missionCrew.v1");
  signedIn = false;
  installed = ["codex", "claude"];
  client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const detect = client.runtimeDetect.bind(client);
  vi.spyOn(client, "runtimeDetect").mockImplementation(async () => ({
    runtimes: (await detect()).runtimes.map(cli => installed.includes(cli.runtime)
      ? { ...cli, login: signedIn ? "found" as const : "not_found" as const }
      : { ...cli, program: "", version: null, installation: "not_found" as const, grade: "not_installed" as const, alt_models: [] }),
  }));
});
afterEach(() => {
  client.dispose();
  vi.restoreAllMocks();
  useWorkbenchStore.setState(initial, true);
  resetAllMissionState();
});

const settle = async () => {
  await act(async () => { await vi.dynamicImportSettled(); });
  await flushAsync(30);
};
/** 바쁜 컴퓨터에서도 화면이 준비될 때까지 기다린다. */
const until = (check: () => void) => vi.waitFor(async () => { await settle(); check(); }, { timeout: 15_000 });
async function start() {
  useWorkbenchStore.getState().addTab("empty", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  const find = <T extends HTMLElement>(selector: string) => ui.container.querySelector<T>(selector);
  const button = (selector: string, label: string) =>
    [...(find(selector)?.querySelectorAll("button") ?? [])].find(item => item.textContent === label);
  await settle();
  act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
  await until(() => expect(button(".empty-mission-card", t("app.empty.missionNew"))!.disabled).toBe(false));
  return { ui, find, button };
}

it("로그인하지 않은 첫 사용자가 버튼으로 로그인하고 쓰던 작업을 시작해 통합 관제에서 확인한다", async () => {
  installed = ["codex"];
  const launch = vi.spyOn(client, "workloadLaunch");
  const { ui, find, button } = await start();
  try {
    click(button(".empty-mission-card", t("app.empty.missionNew"))!);
    await until(() => expect(find('[data-testid="create-goal"]')).not.toBeNull());
    setValue(find<HTMLInputElement>('[data-testid="create-repo"]')!, "/fixture");
    setValue(find<HTMLTextAreaElement>('[data-testid="create-goal"]')!, "Check the build");
    await until(() => expect(find('[data-testid="swarm-picker"]')!.getAttribute("aria-busy")).toBe("false"));
    expect(find(".swarm-cli")).toBeNull();
    expect(find<HTMLButtonElement>('[data-testid="create-submit"]')!.disabled).toBe(true);

    const signIn = button(".swarm-others", t("missions.swarm.signIn", { name: "Codex" }));
    expect(signIn, "로그인을 시작할 버튼").toBeDefined();
    // 시작 버튼 위의 안내도 같은 버튼으로 데려간다.
    click(button('[data-testid="create-submit-reason"]', find('[data-testid="create-submit-reason"] button')!.textContent!)!);
    expect(document.activeElement).toBe(signIn);
    click(signIn!);
    await until(() => expect(Object.values(useWorkbenchStore.getState().panes)[0]?.sessionId).toBeTruthy());
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0][0].argv.slice(-2)).toEqual(["/opt/homebrew/bin/codex", "login"]);
    // 로그인 창을 가리는 작성 화면은 닫혀 있어야 한다.
    expect(find('[data-testid="mission-create-sidebar"]')).toBeNull();
    const pane = Object.values(useWorkbenchStore.getState().panes)[0];

    signedIn = true;
    act(() => { client.killSession(pane.sessionId!, 0); });
    await until(() => {
      expect(useWorkbenchStore.getState().panes).toEqual({});
      expect(button(".empty-mission-card", t("app.empty.missionNew"))?.disabled).toBe(false);
    });
    click(button(".empty-mission-card", t("app.empty.missionNew"))!);
    await until(() => expect(find<HTMLButtonElement>('[data-testid="create-submit"]')?.disabled).toBe(false));
    expect(find<HTMLTextAreaElement>('[data-testid="create-goal"]')!.value).toBe("Check the build");
    expect(find<HTMLInputElement>('[data-testid="swarm-codex"]')!.checked).toBe(true);
    click(find('[data-testid="create-submit"]')!);
    await until(() => expect(client.missions.map(mission => mission.state)).toEqual(["running"]));

    act(() => { openMissionFleet(); });
    await until(() => expect(find(".mission-fleet-page")?.textContent).toContain(client.missions[0].title));
  } finally { ui.unmount(); }
}, 60_000);

it("설정의 빠른 설정에서도 로그인 창을 열고 터미널로 옮겨 간다", async () => {
  const launch = vi.spyOn(client, "workloadLaunch");
  const { ui, find, button } = await start();
  try {
    click(button(".empty-mission-card", t("missions.start.openSetup"))!);
    const card = '[data-testid="mission-quick-setup"] [data-runtime="claude"][data-provider="anthropic"]';
    const signInButton = () => button(card, t("missions.swarm.signIn", { name: "Claude Code" }));
    await until(() => expect(signInButton(), "로그인을 시작할 버튼").toBeDefined());
    const signIn = signInButton();
    // 키로 연결하는 GLM·MiniMax에는 Claude 로그인이 필요 없다.
    expect(button('[data-testid="mission-quick-setup"] [data-provider="zai-coding-plan"]', t("missions.swarm.signIn", { name: "Claude Code" }))).toBeUndefined();
    act(() => useWorkbenchStore.setState({ profileDirty: true }));
    expect(signIn!.disabled).toBe(true);
    act(() => useWorkbenchStore.setState({ profileDirty: false }));
    click(signIn!);
    await until(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(launch.mock.calls[0][0].argv.slice(-3)).toEqual(["/opt/homebrew/bin/claude", "auth", "login"]);
    expect(useWorkbenchStore.getState().page).toBe("terminal");
    expect(find('[data-testid="mission-quick-setup"]')).toBeNull();
  } finally { ui.unmount(); }
}, 60_000);

it.each([["문서 팀", false], ["", false], ["문서 팀", true]])("팀 만들기에서 로그인하면 관제로 돌아와 하던 구성을 이어 만든다 · 먼저 적은 이름 %j · 다른 탭 %s", async (typed, others) => {
  installed = ["codex"];
  const launch = vi.spyOn(client, "workloadLaunch");
  const { ui, find, button } = await start();
  const form = '[data-testid="mission-team-create"]', name = () => find<HTMLInputElement>('[data-testid="role-team-name"]');
  try {
    act(() => { openMissionFleet(); });
    await until(() => expect(find<HTMLButtonElement>('[data-testid="fleet-new-team"]')?.disabled).toBe(false));
    const fleet = useWorkbenchStore.getState().activeTabId;
    if (others) act(() => useWorkbenchStore.getState().addTab("before", "Before"));
    click(find('[data-testid="fleet-new-team"]')!);
    const signIn = () => button(form, t("missions.swarm.signIn", { name: "Codex" }));
    await until(() => expect(find<HTMLSelectElement>('[data-testid="assign-team-model"]')?.disabled).toBe(false));
    if (typed) setValue(name()!, typed);
    expect(find<HTMLButtonElement>('[data-testid="role-team-save-only"]')!.disabled).toBe(true);
    expect(signIn(), "로그인을 시작할 버튼").toBeDefined();
    // 안내가 말하는 버튼은 로그인 뒤 관제에 보이는 이름 그대로여야 한다.
    expect(t("missions.swarm.signInTeam")).toContain(t("missions.fleet.resumeTeam"));
    expect(find(form)!.textContent).toContain(t("missions.swarm.signInTeam"));
    click(signIn()!);
    await until(() => expect(Object.values(useWorkbenchStore.getState().panes)[0]?.sessionId).toBeTruthy());
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0][0].argv.slice(-2)).toEqual(["/opt/homebrew/bin/codex", "login"]);
    expect(find(form)).toBeNull();
    expect(useWorkbenchStore.getState().activeTabId).not.toBe(fleet);
    if (others) act(() => useWorkbenchStore.getState().addTab("after", "After"));

    signedIn = true;
    const session = Object.values(useWorkbenchStore.getState().panes)[0].sessionId!;
    act(() => { client.killSession(session, 0); });
    await until(() => expect(find('[data-testid="fleet-new-team"]')?.textContent).toContain(t("missions.fleet.resumeTeam")));
    expect(useWorkbenchStore.getState().activeTabId).toBe(fleet);
    click(find('[data-testid="fleet-new-team"]')!);
    await until(() => expect(find<HTMLSelectElement>('[data-testid="assign-team-model"]')?.value).toContain("codex"));
    expect(signIn()).toBeUndefined();
    expect(name()!.value).toBe(typed);
    if (!typed) setValue(name()!, "문서 팀");
    await until(() => expect(find<HTMLButtonElement>('[data-testid="role-team-save-only"]')!.disabled).toBe(false));
    click(find('[data-testid="role-team-save-only"]')!);
    await until(() => expect(find(form)).toBeNull());
    const team = (await client.templateList({ repository_id: null })).templates.find(item => item.label === "문서 팀")!;
    const { bindings } = await client.bindingList();
    expect(team.role_bindings.map(entry => bindings.find(item => item.id === entry.primary_binding_id)!.runtime))
      .toEqual(team.role_bindings.map(() => "codex"));
  } finally { ui.unmount(); }
}, 60_000);

it.each<[string, () => void, string]>([
  ["계속 보고 있었으면 시작한 탭으로 돌아간다", () => {}, "origin"],
  ["다른 탭으로 옮겨 갔으면 그 탭에 머문다", () => useWorkbenchStore.getState().setActiveTab("before"), "before"],
  ["시작한 탭을 닫았으면 이웃 탭으로 간다", () => useWorkbenchStore.getState().closeTab("origin"), "after"],
  ["새 작성 화면을 열었으면 닫지 않는다", () => useWorkbenchStore.setState({ missionCreate: { kind: "mission-create" } }), "after"],
  ["로그인 창을 다른 탭으로 옮겼으면 그 창을 따라간다", () => { useWorkbenchStore.getState().movePaneToTab("leaf", "after", "split"); }, "after"],
])("로그인 탭이 닫힐 때 %s", async (_, meanwhile, expected) => {
  const cli = (await client.runtimeDetect()).runtimes[0] as DetectedRuntime;
  const store = useWorkbenchStore.getState();
  for (const id of ["before", "origin"]) store.addTab(id, id);
  store.setActiveTab("origin");
  const newTerminal = () => {
    store.addTab("login", "login");
    useWorkbenchStore.setState(s => ({
      activeTabId: "login", focusedLeafId: "leaf", panes: { ...s.panes, leaf: { leafId: "leaf" } as never },
      tabs: s.tabs.map(tab => tab.id === "login" && tab.kind === "terminal"
        ? { ...tab, root: { kind: "leaf", id: "leaf", view_id: "view", session_id: null, host_id: "local" } } : tab),
    }));
    store.addTab("after", "after");
    return true;
  };
  const ui = renderUi(<ControllerContext.Provider value={{ newTerminal } as unknown as SessionController}><CliSignIn cli={cli} /></ControllerContext.Provider>);
  click(ui.container.querySelector("button")!);
  expect(useWorkbenchStore.getState().activeTabId).toBe("login");
  act(meanwhile);
  const { missionCreate } = useWorkbenchStore.getState();
  act(() => store.closeTab("login"));
  expect(useWorkbenchStore.getState()).toMatchObject({ activeTabId: expected, missionCreate });
  // 한 번 돌아온 뒤에는 다른 탭을 닫아도 다시 끼어들지 않는다.
  act(() => { store.setActiveTab("before"); store.closeTab("before"); });
  expect(useWorkbenchStore.getState().tabs[0]?.id).toBe(useWorkbenchStore.getState().activeTabId);
  ui.unmount();
});

it("항상 이 컴퓨터에서 로그인하고, 창을 열지 못하면 보던 화면에 머문다", async () => {
  const cli = (await client.runtimeDetect()).runtimes[0] as DetectedRuntime;
  const newTerminal = vi.fn(() => false);
  useWorkbenchStore.setState({ page: "settings", missionCreate: { kind: "mission-create" } });
  const ui = renderUi(<ControllerContext.Provider value={{ newTerminal } as unknown as SessionController}><CliSignIn cli={cli} /></ControllerContext.Provider>);
  click(ui.container.querySelector("button")!);
  expect(newTerminal).toHaveBeenCalledWith({ program: cli.program, argv: ["login"], label: "Codex" }, "local");
  expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", missionCreate: { kind: "mission-create" } });
  ui.unmount();
});
