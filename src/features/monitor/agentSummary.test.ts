import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../../generated/AgentStatus";
import type { PaneMeta } from "../../store/workbenchStore";
import { activitySessionKey } from "../terminal/activity";
import { summarizeAgents } from "./agentSummary";

type PaneInput = Pick<PaneMeta, "phase" | "agent" | "sessionId" | "hostId">;

function pane(agent: Partial<AgentStatus> | null, overrides: Partial<PaneInput> = {}): PaneInput {
  return {
    phase: "live",
    sessionId: `s-${Math.random()}`,
    agent: agent ? { agent: "claude", pid: 1, detected_at_ms: 1, ...agent } : null,
    ...overrides,
  };
}

describe("summarizeAgents", () => {
  it("counts each detected agent kind, with GLM-routed Claude shown as Z.ai", () => {
    const summary = summarizeAgents([
      pane({ agent: "codex" }),
      pane({ agent: "claude", model: "opus" }),
      pane({ agent: "claude", model: "glm-5.3" }),
      pane({ agent: "claude" }),
      pane({ agent: "kimi", provider: "Kimi Code" }),
      pane({ agent: "kimi", provider: "Kimi Code" }),
      pane(null), // a plain shell
    ], new Set());
    expect(summary.total).toBe(6);
    expect(summary.kinds.map((kind) => [kind.id, kind.name, kind.count])).toEqual([
      ["claude", "Claude Code", 2],
      ["zai", "Z.ai", 1],
      ["codex", "Codex", 1],
      ["kimi", "Kimi Code", 2],
    ]);
  });

  it("names a kind without a provider when its terminals use different providers", () => {
    const summary = summarizeAgents([
      pane({ agent: "kimi", provider: "Kimi Code" }),
      pane({ agent: "kimi", provider: "Kimi Open Platform" }),
    ], new Set());
    // Before: "Kimi Code 2" — the second terminal runs on Kimi Open Platform.
    expect(summary.kinds.map((kind) => [kind.id, kind.name, kind.count])).toEqual([["kimi", "Kimi CLI", 2]]);
  });

  it("counts only live panes", () => {
    const summary = summarizeAgents([
      pane({ agent: "claude" }, { phase: "exited" }),
      pane({ agent: "codex" }, { phase: "replaying" }),
      pane({ agent: "opencode" }),
    ], new Set());
    expect(summary.total).toBe(1);
    expect(summary.kinds.map((kind) => kind.id)).toEqual(["opencode"]);
  });

  it("splits working and waiting by self-reported status, falling back to recent output", () => {
    const quiet = pane({ agent: "codex" }, { sessionId: "s-quiet" });
    const streaming = pane({ agent: "codex" }, { sessionId: "s-streaming" });
    const summary = summarizeAgents([
      pane({ agent: "claude", session_status: "busy" }),
      pane({ agent: "claude", session_status: "waiting" }),
      pane({ agent: "claude", session_status: "idle" }, { sessionId: "s-streaming-idle" }),
      quiet,
      streaming,
    ], new Set(["s-streaming", "s-streaming-idle"]));
    // claude busy + codex streaming = working; the idle self-report wins over output.
    expect(summary.working).toBe(2);
    expect(summary.waiting).toBe(1);
  });

  it("counts recent output only on the host that owns the session", () => {
    const remote = pane({ agent: "codex" }, { hostId: "build", sessionId: "shared" });
    const active = new Set([activitySessionKey("build", "shared")]);
    expect(summarizeAgents([remote], active).working).toBe(1);
    expect(summarizeAgents([remote], new Set(["shared"])).working).toBe(0);
    expect(summarizeAgents([remote], new Set([activitySessionKey("other", "shared")])).working).toBe(0);
  });

  it("is empty when no terminal runs an agent", () => {
    expect(summarizeAgents([pane(null)], new Set())).toEqual({ kinds: [], total: 0, working: 0, waiting: 0 });
  });
});
