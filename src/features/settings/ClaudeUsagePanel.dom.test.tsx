import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { ClaudeUsageStatus } from "../subscriptions/types";
import { IntegrationPanel } from "./IntegrationPanel";

const usage = vi.hoisted(() => vi.fn());
vi.mock("../bridge/ipc", async (importOriginal) => ({
  ...await importOriginal<typeof import("../bridge/ipc")>(),
  isTauri: () => true,
  tauriIpcAdapter: {
    invoke: async (command: string) => {
      if (command.startsWith("claude_usage_")) return usage(command);
      throw new Error("no ipc in test");
    },
  },
}));

it.each([
  { action: "apply", next: "remove", initial: false },
  { action: "remove", next: "apply", initial: true },
])("Claude 사용량 $action 후 재진입 시 조회 실패를 복구해 저장된 상태를 표시한다", async ({ action, next, initial }) => {
  let active = initial;
  const command = "iyagi-termd claude-usage";
  const status = (): ClaudeUsageStatus => ({
    path: "/home/user/.claude/settings.json", active, command,
    proposed: active ? null : JSON.stringify({ statusLine: { type: "command", command } }),
  });
  usage.mockReset().mockImplementation((name: string) => {
    if (name === "claude_usage_apply") active = true;
    if (name === "claude_usage_remove") active = false;
    return status();
  });

  const host = document.createElement("div");
  const root = createRoot(host);
  const visit = (key: number) => act(async () => root.render(<IntegrationPanel key={key} />));
  const card = () => host.querySelector<HTMLElement>('[data-setting-id="claudeUsage"]')!;
  const button = () => card().querySelector("button")!;
  try {
    await visit(1);
    expect(button().textContent).toBe(t(`settings.claudeUsage.${action}`));
    await act(async () => button().click());
    expect(active).toBe(!initial);
    await visit(2);
    expect(button().textContent).toBe(t(`settings.claudeUsage.${next}`));

    usage.mockRejectedValueOnce(new Error("settings file unreadable"));
    await visit(3);
    expect(card().querySelector('[role="alert"]')?.textContent).toContain("settings file unreadable");
    expect(button().textContent).toBe(t("settings.hooks.refresh"));
    expect(card().textContent).not.toContain(t("settings.claudeUsage.consent"));

    let resolve!: (value: ClaudeUsageStatus) => void;
    usage.mockReturnValueOnce(new Promise<ClaudeUsageStatus>((done) => { resolve = done; }));
    await act(async () => button().click());
    expect(card().querySelector("button")).toBeNull();
    expect(card().querySelector('[role="status"]')?.textContent).toBe(t("settings.hooks.busy"));
    await act(async () => resolve(status()));
    expect(card().querySelector('[role="alert"]')).toBeNull();
    expect(button().textContent).toBe(t(`settings.claudeUsage.${next}`));
    expect(button().disabled).toBe(false);
    expect(usage.mock.calls.flat()).toEqual([
      "claude_usage_status", `claude_usage_${action}`, "claude_usage_status",
      "claude_usage_status", "claude_usage_status",
    ]);
  } finally {
    act(() => root.unmount());
  }
});
