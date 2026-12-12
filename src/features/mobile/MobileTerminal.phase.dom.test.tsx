import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import { MobileTerminal } from "./MobileTerminal";

it.each(["ko", "en"] as const)("shows localized restoration and live status in %s", async (language) => {
  const previousLanguage = useI18nStore.getState().language;
  const terminal: TerminalLike = {
    open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined,
    dispose: () => undefined, onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined, element: null,
  };
  let finish!: (value: unknown) => void;
  const client = {
    events: { subscribe: () => ({ dispose: () => undefined }) },
    sessionAttach: () => new Promise((resolve) => { finish = resolve; }),
    sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true })),
  } as unknown as DaemonClient;
  const registry = new TerminalRegistry({ createTerminal: () => terminal, createDom: () => document.createElement("div") });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => useI18nStore.setState({ language }));
    await act(async () => root.render(<MobileTerminal client={client} hostName="host" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />));
    const label = () => host.querySelector(".mobile-terminal-header small")?.textContent;
    expect(label()).toBe(`host · ${t("monitor.phase.replaying")}`);
    await act(async () => {
      finish({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(label()).toBe(`host · ${t("monitor.phase.live")}`);
  } finally {
    await act(async () => root.unmount());
    act(() => useI18nStore.setState({ language: previousLanguage }));
    host.remove();
    vi.unstubAllGlobals();
  }
});
