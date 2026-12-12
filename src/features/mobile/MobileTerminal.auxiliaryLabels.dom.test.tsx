import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import { MobileTerminal } from "./MobileTerminal";

it.each([
  ["ko", "보조 키", ["위쪽 화살표", "아래쪽 화살표", "왼쪽 화살표", "오른쪽 화살표"]],
  ["en", "Auxiliary keys", ["Up arrow", "Down arrow", "Left arrow", "Right arrow"]],
] as const)("%s exposes named arrow buttons in the auxiliary key group", async (language, groupName, arrowNames) => {
  const previousLanguage = useI18nStore.getState().language;
  useI18nStore.setState({ language });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const terminal: TerminalLike = {
    open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined,
    dispose: () => undefined, onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined, element: null,
  };
  const client = {
    events: { subscribe: () => ({ dispose: () => undefined }) },
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true })),
  } as unknown as DaemonClient;
  const registry = new TerminalRegistry({ createTerminal: () => terminal, createDom: () => document.createElement("div") });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MobileTerminal client={client} registry={registry}
      hostName="host" title="shell" sessionId="session" writer onClose={() => undefined} />));
    const group = container.querySelector('[role="group"]');
    expect(group?.getAttribute("aria-label")).toBe(groupName);
    const arrows = [...group!.querySelectorAll("button")].filter((button) => ["↑", "↓", "←", "→"].includes(button.textContent ?? ""));
    expect(arrows.map((button) => button.getAttribute("aria-label"))).toEqual(arrowNames);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    useI18nStore.setState({ language: previousLanguage });
  }
});
