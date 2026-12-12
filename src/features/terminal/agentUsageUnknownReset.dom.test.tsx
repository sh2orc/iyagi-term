import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AgentStatus } from "../../generated/AgentStatus";
import { t } from "../../i18n";
import { paneUsageLimitResetsAt } from "./agentUsage";
import { UsageLimitBadge } from "./UsageLimitBadge";

it("shows a static limit when another blocked window has no reset time", async () => {
  const now = Date.now();
  const agent = {
    agent: "claude", pid: 1, detected_at_ms: 1,
    usage_limits: {
      observed_at_unix_ms: now,
      five_hour: { used_percent: 100, resets_at_unix_ms: now + 60_000 },
      seven_day: { used_percent: 100, resets_at_unix_ms: null },
    },
  } as AgentStatus;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<UsageLimitBadge variant="pane" resetsAtMs={paneUsageLimitResetsAt(agent, now)} />));
    expect(host.textContent).toContain(t("app.usageLimitNoReset"));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
