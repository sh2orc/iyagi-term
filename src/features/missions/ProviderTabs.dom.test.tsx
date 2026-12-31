import { beforeEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import { t } from "../../i18n";
import { ProviderTabs, shownRoute } from "./ProviderTabs";
import { QuickSetup, type SetupRoute } from "./QuickSetup";
import { click, flushAsync, pressKey, renderUi } from "./testSupport";

function route(key: string, detected: Partial<DetectedRuntime> = {}, keyStore: SetupRoute["keyStore"] = null): SetupRoute {
  return { key, label: key, provider: key, keyStore,
    detected: { runtime: "codex", program: "/bin/cli", installation: "verified", login: "found", ...detected } as DetectedRuntime };
}
const noKeys = { zai: null, minimax: null };

beforeEach(() => localStorage.clear());

it("고르기 전에는 바로 쓸 수 있는 첫 provider를 보여 준다", () => {
  const routes = [
    route("codex", { login: "not_found" }),
    route("gemini", { installation: "not_found", program: "" }),
    route("claude:zai", {}, "zai"),
    route("claude"),
  ];
  expect(shownRoute(routes, noKeys, null)).toBe("claude");
  // 키 경로는 CLI 로그인이 아니라 저장된 키가 있어야 준비된 것이다.
  expect(shownRoute(routes, { zai: true, minimax: null }, null)).toBe("claude:zai");
  expect(shownRoute(routes.slice(0, 3), noKeys, null)).toBe("codex");
  expect(shownRoute([], noKeys, null)).toBeUndefined();
});

it("바로 쓸 수 있는 것이 없으면 설치되지 않은 CLI보다 찾은 CLI를 먼저 보여 준다", () => {
  const missing = { installation: "not_found", program: "", login: "unknown" } as const;
  const found = { login: "unknown" } as const;
  const routes = [route("codex", missing), route("claude", missing), route("opencode", found), route("kimi", found)];
  expect(shownRoute(routes, noKeys, null)).toBe("opencode");
  // 직접 고른 카드, 로그인한 CLI, 목록에서 앞선 찾은 CLI는 그대로 먼저다.
  expect(shownRoute(routes, noKeys, "codex")).toBe("codex");
  expect(shownRoute([...routes, route("gemini")], noKeys, null)).toBe("gemini");
  expect(shownRoute([route("codex", { login: "not_found" }), ...routes.slice(1)], noKeys, null)).toBe("codex");
  expect(shownRoute([route("codex", { installation: "timed_out", login: "unknown" }), ...routes.slice(1)], noKeys, null)).toBe("codex");
  expect(shownRoute(routes.slice(0, 2), noKeys, null)).toBe("codex");
});

it("사용자가 고른 provider는 준비되지 않았어도 유지하고, 목록에서 사라지면 기본값으로 돌아간다", () => {
  const routes = [route("codex"), route("gemini", { login: "unknown" })];
  expect(shownRoute(routes, noKeys, "gemini")).toBe("gemini");
  expect(shownRoute(routes, noKeys, "opencode")).toBe("codex");
});

it("provider 단추는 고른 것과 준비된 것을 표시하고 누른 provider를 알린다", () => {
  const onPick = vi.fn();
  const routes = [route("codex"), route("claude:zai", {}, "zai"), route("gemini", { login: "unknown" })];
  const ui = renderUi(<ProviderTabs routes={routes} keys={{ zai: true, minimax: null }} shown="codex" onPick={onPick} />);
  try {
    const tabs = [...ui.container.querySelectorAll<HTMLButtonElement>("[data-provider-tab]")];
    expect(tabs.map(tab => [tab.textContent, tab.getAttribute("aria-selected"), tab.dataset.ready, tab.title])).toEqual([
      ["codex", "true", "true", t("missions.quickSetup.login.found")],
      ["claude:zai", "false", "true", t("missions.quickSetup.zaiKey.found")],
      ["gemini", "false", undefined, ""],
    ]);
    // Tab은 고른 provider 한 곳에만 멈춘다.
    expect(tabs.map(tab => tab.tabIndex)).toEqual([0, -1, -1]);
    click(tabs[2]);
    expect(onPick).toHaveBeenCalledWith("gemini");
  } finally {
    ui.unmount();
  }
});

it("방향키와 Home·End로 provider를 옮기고 초점도 따라간다", () => {
  const onPick = vi.fn();
  const routes = [route("codex"), { ...route("claude:zai", {}, "zai"), label: "Claude Code · Z.ai Coding Plan" }, route("gemini")];
  const ui = renderUi(<ProviderTabs routes={routes} keys={noKeys} shown="codex" onPick={onPick} />);
  try {
    const tabs = [...ui.container.querySelectorAll<HTMLButtonElement>("[data-provider-tab]")];
    // 경로 이름의 CLI 부분은 단추에서 뺀다. 전체 이름은 아래 카드에 있다.
    expect(tabs[1].textContent).toBe("Z.ai Coding Plan");
    tabs[0].focus();
    pressKey(tabs[0], "ArrowRight");
    expect(onPick).toHaveBeenLastCalledWith("claude:zai");
    expect(document.activeElement).toBe(tabs[1]);
    // 고른 것은 부모가 정한다. 여기서는 그대로 codex이므로 왼쪽은 끝으로 돈다.
    pressKey(tabs[1], "ArrowLeft");
    expect(onPick).toHaveBeenLastCalledWith("gemini");
    pressKey(tabs[2], "Home");
    expect(onPick).toHaveBeenLastCalledWith("codex");
    pressKey(tabs[0], "End");
    expect(onPick).toHaveBeenLastCalledWith("gemini");
    expect(document.activeElement).toBe(tabs[2]);
    // 창 단축키와 겹치는 조합과 다른 키는 건드리지 않는다.
    pressKey(tabs[2], "ArrowLeft", { ctrlKey: true });
    pressKey(tabs[2], "a");
    expect(onPick).toHaveBeenCalledTimes(4);
  } finally {
    ui.unmount();
  }
});

it("provider가 하나뿐이면 고를 것이 없으므로 단추를 그리지 않는다", () => {
  const ui = renderUi(<ProviderTabs routes={[route("codex")]} keys={noKeys} shown="codex" onPick={() => {}} />);
  try {
    expect(ui.container.querySelector("[data-provider-tab]")).toBeNull();
  } finally {
    ui.unmount();
  }
});

it("빠른 설정은 고른 provider의 카드만 보여 주고 나머지 카드는 지우지 않고 숨긴다", async () => {
  const cli = (runtime: DetectedRuntime["runtime"], login: DetectedRuntime["login"]): DetectedRuntime => ({
    runtime, program: "/usr/local/bin/" + runtime, version: "1.0.0", installation: "verified", login,
    configured_model_id: null, suggested_provider_id: runtime === "codex" ? "openai" : "google", proven_model_id: null,
    models: [{ id: "alpha", efforts: [] }], verified_roles: [], grade: "verified", experimental_roles: [],
  });
  const client = {
    runtimeDetect: vi.fn(async () => ({ runtimes: [cli("gemini", "unknown"), cli("codex", "found")] })),
  } as unknown as DaemonClient;
  let ui = renderUi(<QuickSetup client={client} />);
  try {
    await flushAsync();
    const visible = () => [...ui.container.querySelectorAll<HTMLElement>(".mission-provider-panel")]
      .filter(panel => !panel.hidden).map(panel => panel.querySelector("[role=group]")!.getAttribute("aria-label"));
    // 로그인 기록이 있는 Codex가 목록의 첫 CLI보다 먼저 보인다.
    expect(visible()).toEqual(["Codex"]);
    click(ui.container.querySelector('[data-provider-tab="gemini"]'));
    expect(visible()).toEqual(["Gemini CLI"]);
    expect(ui.container.querySelectorAll(".mission-provider-panel")).toHaveLength(2);
    // 다시 열면 마지막으로 고른 provider가 먼저 보인다. 준비된 Codex로 몰래 바꾸지 않는다.
    ui.unmount();
    ui = renderUi(<QuickSetup client={client} />);
    await flushAsync();
    expect(visible()).toEqual(["Gemini CLI"]);
  } finally {
    ui.unmount();
  }
});
