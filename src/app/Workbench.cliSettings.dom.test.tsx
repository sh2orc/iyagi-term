/** 설정으로 가는 단추는 설치되지 않은 CLI의 카드가 아니라 쓸 수 있는 CLI의 설정으로 데려간다. */
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DetectedRuntime } from "../generated/DetectedRuntime";
import type { MockDaemonClient } from "../features/daemon/mockClient";
import { click, flushAsync, installMockClient, renderUi, resetAllMissionState } from "../features/missions/testSupport";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

const initial = useWorkbenchStore.getState();
const PICKED = "iyagi.missions.provider.v1", program = "/opt/homebrew/bin/opencode";
let client: MockDaemonClient;
let codex: Partial<DetectedRuntime>;
beforeEach(() => {
  resetAllMissionState();
  localStorage.removeItem("iyagi.missionCrew.v1");
  localStorage.removeItem(PICKED);
  client = installMockClient();
  const detect = client.runtimeDetect.bind(client);
  const missing: Partial<DetectedRuntime> = { program: "", version: null, installation: "not_found", grade: "not_installed", alt_models: [] };
  vi.spyOn(client, "runtimeDetect").mockImplementation(async () => ({ runtimes: (await detect()).runtimes.map((cli): DetectedRuntime =>
    cli.runtime === "opencode" ? { ...cli, program, version: "1.15.5", installation: "verified", grade: "unverified" }
    : { ...cli, ...missing, ...(cli.runtime === "codex" && codex) }) }));
});
afterEach(() => {
  client.dispose();
  vi.restoreAllMocks();
  useWorkbenchStore.setState(initial, true);
  localStorage.removeItem(PICKED);
  resetAllMissionState();
});

async function openApp() {
  useWorkbenchStore.getState().addTab("empty", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  const find = <E extends HTMLElement>(selector: string) => ui.container.querySelector<E>(selector);
  const until = (check: () => void) => vi.waitFor(async () => {
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushAsync();
    check();
  }, { timeout: 15_000 });
  const button = (area: string, label: string) =>
    [...ui.container.querySelectorAll<HTMLButtonElement>(area + " button")].find(item => item.textContent === label);
  const openForm = async () => {
    click(find('[data-testid="new-mission-button"]')!);
    await until(() => expect(find('[data-testid="swarm-picker"]')?.getAttribute("aria-busy")).toBe("false"));
  };
  /** 설정 → AI 작업의 빠른 설정에서 화면에 보이는 카드. */
  const shownCard = async () => {
    await until(() => expect(find('[data-testid="mission-quick-setup"] [role="tab"][aria-selected="true"]')).not.toBeNull());
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "missions" });
    const cards = [...ui.container.querySelectorAll<HTMLElement>(".mission-provider-panel:not([hidden]) [data-runtime]")];
    expect(cards).toHaveLength(1);
    expect(find('[data-testid="mission-quick-setup"] [role="tab"][aria-selected="true"]')!.dataset.providerTab).toBe(cards[0].dataset.runtime);
    return cards[0];
  };
  act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
  await until(() => expect(find<HTMLButtonElement>('[data-testid="new-mission-button"]')?.disabled).toBe(false));
  return { ui, find, button, until, openForm, shownCard };
}

const signedOutCodex: Partial<DetectedRuntime> = { program: "/opt/homebrew/bin/codex", version: "0.154.0", installation: "verified", grade: "verified", login: "not_found" };

it.each<[string, Partial<DetectedRuntime>, string | null]>([
  ["OpenCode만 설치", {}, null],
  ["전에 Codex 카드를 골랐고 Codex도 로그인 전", signedOutCodex, "codex"],
])("OpenCode 안내의 ‘설정 열기’는 OpenCode 카드를 열고 직접 입력까지 이어진다 (%s)", async (_case, codexState, picked) => {
  codex = codexState;
  if (picked) localStorage.setItem(PICKED, picked);
  const { ui, find, button, until, openForm, shownCard } = await openApp();
  try {
    await openForm();
    const openCodeLine = () => [...ui.container.querySelectorAll(".swarm-others li")].find(line => line.textContent!.includes("OpenCode"));
    await until(() => expect(openCodeLine()).toBeDefined());
    const open = openCodeLine()!.querySelector("button")!;
    expect(open.textContent).toBe(t("missions.create.openSettings"));
    click(open);
    expect((await shownCard()).dataset.runtime).toBe("opencode");

    // 그 카드의 단추가 찾은 실행 파일을 채운 OpenCode 연결 양식을 연다.
    const manual = button(".mission-provider-panel:not([hidden])", t("missions.settings.advanced"))!;
    expect(manual.disabled).toBe(false);
    click(manual);
    const form = find<HTMLDetailsElement>('[data-testid="mission-model-advanced"]')!;
    expect(form.open).toBe(true);
    expect(document.activeElement).toBeInstanceOf(HTMLSelectElement);
    expect((document.activeElement as HTMLSelectElement).value).toBe("opencode");
    expect([...form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")].map(field => field.value)).toContain(program);
  } finally { ui.unmount(); }
}, 60_000);

// CLI를 지정하지 않는 단추들이다. 고른 카드가 없을 때만 찾은 CLI로 가고, 전에 고른 카드는 그대로 연다.
it.each<[string, Partial<DetectedRuntime>, string | null, string]>([
  ["OpenCode만 설치", {}, null, "opencode"],
  ["Codex도 설치했지만 로그인 전", signedOutCodex, null, "codex"],
  ["전에 Codex 카드를 고름", {}, "codex", "codex"],
])("시작 카드의 ‘CLI 빠른 설정 열기’와 ‘CLI 추가’의 ‘설정 열기’는 같은 카드를 연다 (%s)", async (_case, codexState, picked, card) => {
  codex = codexState;
  if (picked) localStorage.setItem(PICKED, picked);
  const { ui, button, until, openForm, shownCard } = await openApp();
  try {
    const setup = () => button('[data-testid="empty-mission-card"]', t("missions.start.openSetup"));
    await until(() => expect(setup()?.disabled).toBe(false));
    click(setup()!);
    expect((await shownCard()).dataset.runtime).toBe(card);

    act(() => useWorkbenchStore.getState().setPage("terminal"));
    await openForm();
    const add = button(".mission-team-single", t("missions.create.openSettings"))!;
    expect(add.closest("details")!.querySelector("summary")!.textContent).toBe(t("missions.swarm.add"));
    click(add);
    expect((await shownCard()).dataset.runtime).toBe(card);
    // 단추를 누른 것만으로 고른 카드가 바뀌지 않는다.
    expect(localStorage.getItem(PICKED)).toBe(picked);
  } finally { ui.unmount(); }
}, 60_000);
