import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import { manualSnippet, type HooksStatus } from "../profiles/hooksIntegration";
import type { SessionController } from "../terminal/sessionController";
import { IntegrationPanel } from "./IntegrationPanel";

const hooks = vi.hoisted(() => vi.fn());
const codex = vi.hoisted(() => vi.fn());
beforeEach(() => {
  hooks.mockReset();
  codex.mockReset();
});
vi.mock("../bridge/ipc", async (importOriginal) => ({
  ...await importOriginal<typeof import("../bridge/ipc")>(),
  isTauri: () => true,
  tauriIpcAdapter: {
    invoke: async (command: string) => {
      if (command.startsWith("claude_hooks_")) return hooks(command);
      if (command.startsWith("codex_hooks_")) return codex(command);
      throw new Error("no ipc in test");
    },
  },
}));

it("Codex hook 재조회 실패 시 이전 등록 상태와 제거 동작을 숨기고 다시 확인하면 새 상태를 표시한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const command = "iyagi-termd hook --agent codex";
  const registered: HooksStatus = {
    path: "/home/user/.codex/hooks.json", exists: true, current: manualSnippet("codex", command),
    proposed: null, managedEntries: 3, expectedEntries: 3, hookCommand: command,
  };
  let fail!: () => void;
  codex.mockResolvedValueOnce(registered)
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("offline")); }))
    .mockResolvedValueOnce({ ...registered, current: "{}", proposed: registered.current, managedEntries: 0 });
  const rootHost = document.createElement("div");
  const root = createRoot(rootHost);
  const controller = { gatewayStatus: async () => null } as unknown as SessionController;
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={controller}><IntegrationPanel /></ControllerContext.Provider>,
    ));
    const card = rootHost.querySelector('[data-setting-id="codexHooks"]')!;
    const button = (key: string) => [...card.querySelectorAll("button")].find(b => b.textContent === t("settings.codexHooks." + key));
    expect(button("remove")).toBeDefined();
    await act(async () => button("refresh")!.click());
    expect(button("refresh")!.disabled).toBe(true);
    expect(card.textContent).toContain(t("settings.codexHooks.busy"));
    await act(async () => fail());
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("offline");
    expect(card.textContent).not.toContain("3/3");
    expect(button("remove")).toBeUndefined();
    await act(async () => button("refresh")!.click());
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(button("apply")).toBeDefined();
    expect(codex.mock.calls).toEqual(Array(3).fill(["codex_hooks_status"]));
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("승인 알림 설정 첫 조회 실패 후 다시 확인하고 명시적 적용 결과를 표시한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const language = useI18nStore.getState().language;
  useI18nStore.setState({ language: "ko" });
  const preview: HooksStatus = {
    path: "/home/user/.claude/settings.json", exists: true, current: "{}",
    proposed: manualSnippet("claude", "iyagi-termd hook"),
    managedEntries: 0, expectedEntries: 3, hookCommand: "iyagi-termd hook",
  };
  hooks.mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({ ...preview, current: preview.proposed, proposed: null, managedEntries: 3 });
  const host = document.createElement("div");
  const root = createRoot(host);
  const controller = { gatewayStatus: async () => null } as unknown as SessionController;
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={controller}><IntegrationPanel /></ControllerContext.Provider>,
    ));
    const card = host.querySelector<HTMLElement>('[data-setting-id="claudeHooks"]')!;
    const button = (label: string) => [...card.querySelectorAll("button")].find(b => b.textContent === label);
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("offline");
    expect(button("적용")).toBeUndefined();
    expect(button("다시 확인")).toBeDefined();
    await act(async () => button("다시 확인")!.click());
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(card.querySelector(".hooks-diff")?.textContent).toContain("Notification");
    expect(hooks.mock.calls).toEqual([["claude_hooks_status"], ["claude_hooks_status"]]);
    await act(async () => button("적용")!.click());
    expect(hooks).toHaveBeenLastCalledWith("claude_hooks_apply");
    expect(card.querySelector('[role="status"]')?.textContent).toContain("3/3");
    expect(button("등록 제거")).toBeDefined();
    expect(button("적용")).toBeUndefined();
  } finally {
    act(() => root.unmount());
    useI18nStore.setState({ language });
    vi.unstubAllGlobals();
  }
});
