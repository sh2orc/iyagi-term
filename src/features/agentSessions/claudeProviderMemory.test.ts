/**
 * 대화별 Claude Code 제공자 기억: 확정된 모델만 믿고, 최근 것만 남기고, 망가진 값·막힌
 * 저장소에서도 앱을 멈추지 않는다.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus } from "../../generated/AgentStatus";
import { CLAUDE_PROVIDERS_RETAINED, rememberClaudeProvider, rememberedClaudeProvider } from "./claudeProviderMemory";

const KEY = "iyagi.claude-conversation-providers.v1";

function stubStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const setItem = vi.fn((key: string, value: string) => void data.set(key, value));
  vi.stubGlobal("localStorage", { getItem: (key: string) => data.get(key) ?? null, setItem });
  return { data, setItem };
}

function status(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    agent: "claude", pid: 1, detected_at_ms: 1, session_id: "c1", session_name: null, session_source: "registry",
    model: "Opus 5.5", model_source: "status_line", ...overrides,
  } as AgentStatus;
}

afterEach(() => vi.unstubAllGlobals());

describe("claude provider memory", () => {
  it.each([
    ["Opus 5.5 (1M context)", "anthropic"],
    ["claude-sonnet-5", "anthropic"],
    ["glm-5.4[1m]", "zai-coding-plan"],
    ["MiniMax-M4[1m]", "minimax-m-plan"],
  ] as const)("%s → %s", (model, provider) => {
    stubStorage();
    expect(rememberedClaudeProvider("c1")).toBeNull();
    rememberClaudeProvider(status({ model }));
    expect(rememberedClaudeProvider("c1")).toBe(provider);
  });

  it("follows the conversation when the user moves it to another provider", () => {
    stubStorage();
    rememberClaudeProvider(status());
    rememberClaudeProvider(status({ model: "glm-5.4[1m]" }));
    expect(rememberedClaudeProvider("c1")).toBe("zai-coding-plan");
  });

  it("learns nothing from a model that is not confirmed, a missing id or another agent", () => {
    const { setItem } = stubStorage();
    rememberClaudeProvider(status({ model: "sonnet", model_source: "defaults" }));
    rememberClaudeProvider(status({ model: null }));
    rememberClaudeProvider(status({ session_id: null }));
    rememberClaudeProvider(status({ agent: "codex", model: "gpt-5.6-sol" }));
    expect(setItem).not.toHaveBeenCalled();
  });

  it("writes only when the provider changes", () => {
    const { setItem } = stubStorage();
    rememberClaudeProvider(status({ session_status: "busy" }));
    rememberClaudeProvider(status({ session_status: "idle", model: "Sonnet 5.5" }));
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  it("keeps only the most recent conversations", () => {
    const { data } = stubStorage();
    for (let i = 0; i <= CLAUDE_PROVIDERS_RETAINED; i++) rememberClaudeProvider(status({ session_id: `c${i}` }));
    expect(rememberedClaudeProvider("c0")).toBeNull();
    expect(rememberedClaudeProvider(`c${CLAUDE_PROVIDERS_RETAINED}`)).toBe("anthropic");
    expect(JSON.parse(data.get(KEY) ?? "[]")).toHaveLength(CLAUDE_PROVIDERS_RETAINED);
  });

  it("같은 제공자로 다시 사용한 대화는 보관 한도에서 가장 오래된 대화보다 먼저 사라지지 않는다", () => {
    const entries = Array.from({ length: CLAUDE_PROVIDERS_RETAINED }, (_, i) =>
      [`c${i}`, i === 0 ? "zai-coding-plan" : "anthropic"]);
    const { data } = stubStorage({ [KEY]: JSON.stringify(entries) });
    rememberClaudeProvider(status({ session_id: "c0", model: "glm-5.4[1m]" }));
    rememberClaudeProvider(status({ session_id: "new" }));

    expect(rememberedClaudeProvider("c0")).toBe("zai-coding-plan");
    expect(rememberedClaudeProvider("c1")).toBeNull();
    expect(rememberedClaudeProvider("new")).toBe("anthropic");
    expect(JSON.parse(data.get(KEY)!)).toHaveLength(CLAUDE_PROVIDERS_RETAINED);
  });

  it("ignores broken entries and survives blocked storage", () => {
    stubStorage({ [KEY]: JSON.stringify([["c1", "someone-else"], "x", ["c2", "anthropic"]]) });
    expect(rememberedClaudeProvider("c1")).toBeNull();
    expect(rememberedClaudeProvider("c2")).toBe("anthropic");
    stubStorage({ [KEY]: "{" });
    expect(rememberedClaudeProvider("c2")).toBeNull();
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("full"); },
    });
    expect(() => rememberClaudeProvider(status())).not.toThrow();
    expect(rememberedClaudeProvider("c1")).toBeNull();
  });
});
