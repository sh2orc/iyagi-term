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

it.each(["settings file locked", "", "   "])("Claude 사용량 연결 중 중복 요청을 막고 오류(%j) 후 같은 설정으로 재시도한다", async message => {
  const command = "iyagi-termd claude-usage";
  const status = { path: "/home/user/.claude/settings.json", active: false, command,
    proposed: JSON.stringify({ model: "unrelated", statusLine: { type: "command", command, refreshInterval: 60 } }) };
  let fail!: (error: Error) => void;
  let finish!: () => void;
  usage.mockReset().mockResolvedValueOnce(status)
    .mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }))
    .mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ ...status, active: true, proposed: null });
    }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<IntegrationPanel />));
    const card = host.querySelector<HTMLElement>('[data-setting-id="claudeUsage"]')!;
    const apply = card.querySelector("button")!;
    const preview = card.querySelector("pre")?.textContent;
    expect(preview).toContain(command);
    expect(preview).not.toContain("unrelated");
    apply.focus();
    act(() => { apply.click(); apply.click(); });
    expect(usage.mock.calls.flat()).toEqual(["claude_usage_status", "claude_usage_apply"]);
    expect(apply.disabled).toBe(true);
    const notice = card.querySelector('[role="status"]');
    expect(notice?.textContent).toBe(t("settings.hooks.busy"));
    await act(async () => fail(new Error(message)));
    expect(card.textContent).not.toContain(t("settings.hooks.busy"));
    expect(notice?.textContent).toBe("");
    const alert = card.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(message.trim()
      ? t("settings.usage.error", { message })
      : t("settings.claudeUsage.unknownError"));
    expect(card.querySelector("pre")?.textContent).toBe(preview);
    expect(apply.disabled).toBe(false);
    expect(document.activeElement).toBe(apply);
    await act(async () => apply.click());
    expect(usage.mock.calls.flat()).toEqual(["claude_usage_status", "claude_usage_apply", "claude_usage_apply"]);
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(notice?.textContent).toBe(t("settings.hooks.busy"));
    await act(async () => finish());
    expect(card.querySelector('[role="status"]')).toBe(notice);
    expect(notice?.textContent).toBe(t("settings.claudeUsage.active"));
    expect(card.querySelector("button")?.textContent).toBe(t("settings.claudeUsage.remove"));
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([
  { action: "apply", next: "remove", initial: false, moved: false },
  { action: "remove", next: "apply", initial: true, moved: false },
  { action: "apply", next: "remove", initial: false, moved: true },
])("Claude 사용량 $action 후 조회 실패를 복구하고 초점을 유지한다 (재시도 중 이동 $moved)", async ({ action, next, initial, moved }) => {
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

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const visit = (key: number) => act(async () => root.render(<IntegrationPanel key={key} />));
  const card = () => host.querySelector<HTMLElement>('[data-setting-id="claudeUsage"]')!;
  const button = () => card().querySelector("button")!;
  try {
    await visit(1);
    expect(button().textContent).toBe(t(`settings.claudeUsage.${action}`));
    button().focus();
    await act(async () => button().click());
    expect(active).toBe(!initial);
    expect(card().querySelector('[role="status"]')?.textContent).toBe(t(active ? "settings.claudeUsage.active" : "settings.claudeUsage.inactive"));
    expect(document.activeElement).toBe(button());
    await visit(2);
    expect(button().textContent).toBe(t(`settings.claudeUsage.${next}`));

    usage.mockRejectedValueOnce(new Error("settings file unreadable"));
    await visit(3);
    expect(card().querySelector('[role="alert"]')?.textContent).toContain("settings file unreadable");
    expect(button().textContent).toBe(t("settings.hooks.refresh"));
    expect(card().textContent).not.toContain(t("settings.claudeUsage.consent"));

    let resolve!: (value: ClaudeUsageStatus) => void;
    usage.mockReturnValueOnce(new Promise<ClaudeUsageStatus>((done) => { resolve = done; }));
    button().focus();
    await act(async () => button().click());
    expect(card().querySelector("button")).toBeNull();
    expect(card().querySelector('[role="status"]')?.textContent).toBe(t("settings.hooks.busy"));
    const outside = moved ? document.body.appendChild(document.createElement("input")) : null;
    outside?.focus();
    await act(async () => resolve(status()));
    const focused = document.activeElement;
    outside?.remove();
    expect(card().querySelector('[role="alert"]')).toBeNull();
    expect(button().textContent).toBe(t(`settings.claudeUsage.${next}`));
    expect(button().disabled).toBe(false);
    expect(focused).toBe(outside ?? button());
    expect(usage.mock.calls.flat()).toEqual([
      "claude_usage_status", `claude_usage_${action}`, "claude_usage_status",
      "claude_usage_status", "claude_usage_status",
    ]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
