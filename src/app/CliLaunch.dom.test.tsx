import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RpcClientError } from "../features/daemon/client";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { FleetCliLaunch } from "../features/missions/FleetCliLaunch";
import { click, fakeMission, flushAsync, renderUi, resetAllMissionState, seedStore, setValue } from "../features/missions/testSupport";
import type { SessionController } from "../features/terminal/sessionController";
import { getManagedRunDeps, setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { Workbench } from "./Workbench";

const previousDeps = getManagedRunDeps();
const previousState = useWorkbenchStore.getState();
let client: MockDaemonClient;

beforeEach(() => {
  client = new MockDaemonClient({ resourceIntervalMs: 0, autoAdmitQueue: false });
  const listClis = async () => [{ kind: "codex", program: "/tools/codex", installForm: "native", resolvedTarget: null }];
  setManagedRunDeps({ client, probe: { listClis } as never });
});
afterEach(() => {
  client.dispose();
  setManagedRunDeps(previousDeps);
  useWorkbenchStore.setState(previousState, true);
});

const card = (host: Element) => host.querySelector<HTMLButtonElement>(".empty-cli-card")!;

it.each(["started", "queued"])("빈 탭에서 실행한 CLI가 %s이면 알맞은 화면을 보인다", async outcome => {
  const launch = client.workloadLaunch.bind(client);
  let session = "";
  vi.spyOn(client, "workloadLaunch").mockImplementation(async request => {
    const queued = await launch(request);
    client.admitTick();
    const started = await launch(request);
    session = started.session_id!;
    // 실제 데몬은 대기열에 넣은 실행에도 session_id를 준다.
    return outcome === "queued" ? { ...started, state: queued.state } : started;
  });
  useWorkbenchStore.getState().addTab("empty-cli", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  try {
    await flushAsync();
    click(card(ui.container));
    await flushAsync();
    const state = useWorkbenchStore.getState();
    expect(session).not.toBe("");
    expect(Object.values(state.panes).filter(pane => pane.sessionId === session).map(pane => pane.title))
      .toEqual(outcome === "started" ? ["codex"] : []);
    expect(state.queueDrawerOpen).toBe(outcome === "queued");
    expect(state.tabs).toHaveLength(1);
  } finally { ui.unmount(); }
});

it("통합 관제에서 고른 폴더로 CLI를 시작하고 AI가 감지돼도 고르는 중인 칸을 접지 않는다", async () => {
  const runManaged = vi.fn().mockResolvedValue(true);
  const controller = { runManaged, defaultCwd: () => "/home/test" } as unknown as SessionController;
  const store = useWorkbenchStore.getState();
  store.addTab("work", "Work");
  const view = (empty: boolean) => <ControllerContext.Provider value={controller}><FleetCliLaunch empty={empty} /></ControllerContext.Provider>;
  const ui = renderUi(view(false));
  try {
    expect(ui.container.querySelector("select")).toBeNull();
    click(ui.container.querySelector("summary")!);
    await flushAsync();
    const folder = ui.container.querySelector("select")!;
    expect(folder.value).toBe("/home/test");
    act(() => useWorkbenchStore.setState({
      tabs: [{ id: "work", title: "Work", kind: "terminal", root: { kind: "leaf", id: "leaf", hostId: "local" } }] as never,
      panes: { leaf: { leafId: "leaf", cwd: "/repo/app", hostId: "local" } } as never,
    }));
    setValue(folder, "/repo/app");
    expect(folder.value).toBe("/repo/app");
    click(card(ui.container));
    await flushAsync();
    expect(runManaged).toHaveBeenCalledWith(expect.objectContaining({ program: "/tools/codex", cwd: "/repo/app", hostId: "local", attach: true }));
    ui.rerender(view(true));
    expect(ui.container.querySelector("select")).not.toBeNull();
    expect(ui.container.textContent).toContain(t("missions.cliStart.title"));
  } finally { ui.unmount(); }
});

it("최근 AI 작업의 폴더와 직접 적은 폴더에서도 시작한다", async () => {
  resetAllMissionState();
  seedStore({ missions: [
    fakeMission({ repository_path: "/repo/old", updated_at: "2026-12-01T00:00:00.000Z" }),
    fakeMission({ repository_path: "/repo/new", updated_at: "2026-12-20T00:00:00.000Z" }),
    fakeMission({ repository_path: "/repo/archived", updated_at: "2026-12-21T00:00:00.000Z", archived_at: "2026-12-22T00:00:00.000Z" }),
  ] });
  useWorkbenchStore.setState({ tabs: [], panes: {} });
  const runManaged = vi.fn().mockResolvedValue(true);
  const controller = { runManaged, defaultCwd: () => "/home/test" } as unknown as SessionController;
  const ui = renderUi(<ControllerContext.Provider value={controller}><FleetCliLaunch empty /></ControllerContext.Provider>);
  try {
    await flushAsync();
    const folder = ui.container.querySelector("select")!;
    expect([...folder.options].map(option => option.value)).toEqual(["/repo/new", "/repo/old", "/home/test", ""]);
    expect(ui.container.querySelector("input:not([type=checkbox])")).toBeNull();
    setValue(folder, "/repo/old");
    setValue(folder, "");
    const path = ui.container.querySelector<HTMLInputElement>("input:not([type=checkbox])")!;
    // 고르던 폴더에서 이어서 고쳐 쓴다.
    expect(path.value).toBe("/repo/old");
    setValue(path, " /repo/other ");
    click(card(ui.container));
    await flushAsync();
    setValue(path, " ");
    expect(path.placeholder).toBe(t("missions.cliStart.blank", { path: "/repo/new" }));
    click(card(ui.container));
    await flushAsync();
    expect(runManaged.mock.calls.map(([request]) => request.cwd)).toEqual(["/repo/other", "/repo/new"]);
  } finally { ui.unmount(); resetAllMissionState(); }
});

it("틀린 폴더로 시작하면 무엇을 고칠지 알린다", async () => {
  vi.spyOn(client, "workloadLaunch").mockRejectedValue(
    new RpcClientError("CWD_UNAVAILABLE", "cwd cannot be canonicalized", false, { reason_code: "cwd_missing" }));
  useWorkbenchStore.getState().addTab("empty-cli", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  try {
    await flushAsync();
    click(card(ui.container));
    await flushAsync();
    const toast = ui.container.querySelector(".toast")!.textContent!;
    expect(toast).toContain("작업 폴더가 없습니다");
    expect(toast).not.toContain("canonicalized");
  } finally { ui.unmount(); }
});
