import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES, sanitizePreferences, usePreferences, validHandoffModel } from "../../store/preferences";
import { handoffCandidates, handoffModelArgv, handoffQuota, kimiPromptReady, supportsHandoffReservation, withHandoffModel, type HandoffCandidate } from "./handoff";
import * as subscriptions from "../subscriptions/client";
import { setManagedRunDeps } from "../workloads/managedRunDeps";
import * as autoDiscovery from "../profiles/autoDiscovery";
import type { ProviderUsage, UsageWindow } from "../subscriptions/types";

describe("handoff model settings", () => {
  it("passes the selected model and effort as arguments for the target CLI", () => {
    expect(handoffModelArgv("codex", { model: "gpt-example", effort: "high" }))
      .toEqual(["--model", "gpt-example", "-c", 'model_reasoning_effort="high"']);
    expect(handoffModelArgv("claude", { model: "opus[1m]", effort: "max" }))
      .toEqual(["--model", "opus[1m]", "--effort", "max"]);
    expect(handoffModelArgv("zai", { model: "glm-5.4", effort: "high" }))
      .toEqual(["--model", "sonnet", "--effort", "high"]);
    expect(handoffModelArgv("minimax", { model: "MiniMax-M4[1m]", effort: "" })).toEqual(["--model", "sonnet"]);
    expect(() => handoffModelArgv("minimax", { model: "glm-5.4", effort: "" })).toThrow();
    expect(validHandoffModel("zai", { model: "MiniMax-M4[1m]", effort: "" })).toBe(false);
    expect(handoffModelArgv("opencode", { model: "openai/example", effort: "high" }))
      .toEqual(["run", "--interactive", "--model", "openai/example", "--variant", "high"]);
    expect(handoffModelArgv("kimi", { model: "kimi-code/k3", effort: "high" })).toEqual(["--model", "kimi-code/k3"]);
    expect(handoffModelArgv("kimi", { model: "", effort: "" })).toEqual([]);
    expect(handoffModelArgv("codex", { model: "", effort: "" })).toEqual([]);
  });

  it("recognizes only an empty Kimi chat editor at the active cursor", () => {
    const frame = "  ╭────────╮\n  │ >      │\n  ╰────────╯";
    const ready = (text: string, cursorY = 1) => kimiPromptReady("normal\n" + text, cursorY);
    expect(ready(frame)).toBe(true);
    expect(ready(frame.replace("╭", "├").replace("╮", "┤"))).toBe(true);
    expect(ready("Welcome to Kimi Code!\n" + frame + "\nfooter", 2)).toBe(true);
    expect(ready("Run /login or /provider to get started.\n" + frame, 2)).toBe(false);
    expect(ready(frame.replace(">", "!"))).toBe(false);
    expect(ready(frame.replace(">  ", "> a"))).toBe(false);
    expect(ready(frame + "\nTrust this workspace?\n> Yes", 4)).toBe(false);
    expect(ready(frame + "\n" + frame.replace(">  ", "> a"), 4)).toBe(false);
    expect(kimiPromptReady("alternate\n" + frame, undefined)).toBe(false);
  });

  it("restores each provider independently and rejects option-shaped input", () => {
    const claude = { model: "sonnet", effort: "high" };
    const zai = { model: "glm-5.4", effort: "" };
    expect(sanitizePreferences({ handoffModels: { codex: { model: "--help", effort: "" }, claude, zai } }).handoffModels)
      .toEqual({ claude, zai });
  });

  it("keeps the switch threshold a whole percent and defaults to 5", () => {
    expect(sanitizePreferences({}).handoffSwitchPercent).toBe(5);
    expect(sanitizePreferences({ handoffSwitchPercent: 0 }).handoffSwitchPercent).toBe(0);
    for (const bad of [101, -1, 2.5, "10"]) expect(sanitizePreferences({ handoffSwitchPercent: bad }).handoffSwitchPercent).toBe(5);
  });

  it("lets an Auto Input rule reserve a switch for Kimi without its hooks", () => {
    expect(supportsHandoffReservation("kimi", null)).toBe(false);
    expect(supportsHandoffReservation("kimi", null, true)).toBe(true);
    expect(supportsHandoffReservation("opencode", null, true)).toBe(false);
    expect(supportsHandoffReservation("opencode", "hook")).toBe(true);
  });

  it("only attributes allowance to the verified OpenCode account or the Kimi CLI login", () => {
    const base: HandoffCandidate = {
      kind: "opencode", provider: "opencode", program: "/bin/opencode", interpreter: null, quota: "unknown",
      selection: { model: "", effort: "" }, routes: { opencode_openai: true, kimi_models: ["kimi-code/k3"], kimi_catalog: [] },
      usage: { provider: "codex", displayName: "Codex", status: "ready", detail: null, reasonCode: null, plan: null,
        observedAt: Math.floor(Date.now()/1000), windows: [{ id: "primary", label: "5h", remainingPercent: 40, usedPercent: 60,
          used: null, limit: null, resetsAt: null, windowDurationMinutes: 300 }] },
    };
    const check = (candidate: HandoffCandidate, model: string) => withHandoffModel(candidate, { model, effort: "" }).quota;
    expect(check(base, "openai/demo")).toBe("available");
    expect(check(base, "opencode/demo")).toBe("unknown");
    expect(check({ ...base, routes: undefined }, "openai/demo")).toBe("unknown");
    const kimi = { ...base, kind: "kimi", provider: "kimi" } as const;
    expect(check(kimi, "kimi-code/k3")).toBe("available");
    expect(check(kimi, "custom")).toBe("unknown");
    expect(check({ ...kimi, usage: { ...base.usage!, reasonCode: "kimi_dashboard_key" } }, "kimi-code/k3")).toBe("unknown");
  });

  it("honors the selected model's own limit and never treats stale quota as available", () => {
    const window = (id: string, remaining: number): UsageWindow => ({
      id, label: id, remainingPercent: remaining, usedPercent: 100 - remaining, windowDurationMinutes: 300,
      resetsAt: null, used: null, limit: null,
    });
    const usage: ProviderUsage = { provider: "claude", displayName: "Claude", status: "ready", reasonCode: null,
      detail: null, plan: null, observedAt: 1000, windows: [window("five_hour", 80), window("model-scoped:Fable", 0)] };
    expect(handoffQuota(usage, 1000000, "claude-fable-5")).toBe("blocked");
    expect(handoffQuota(usage, 1000000, "sonnet")).toBe("available");
    expect(handoffQuota(usage, 9000000, "sonnet")).toBe("unknown");
  });
});

describe("MiniMax as a handoff target", () => {
  afterEach(() => { vi.restoreAllMocks(); usePreferences.setState({ ...DEFAULT_PREFERENCES }); setManagedRunDeps(null); });

  const window = (id: string, remaining: number): UsageWindow => ({
    id, label: id, remainingPercent: remaining, usedPercent: 100 - remaining, windowDurationMinutes: null,
    resetsAt: null, used: null, limit: null,
  });
  const usage = (provider: ProviderUsage["provider"], windows: UsageWindow[]): ProviderUsage => ({ provider, displayName: provider,
    status: "ready", reasonCode: null, detail: null, plan: null, observedAt: Math.floor(Date.now() / 1000), windows });

  it("checks the allowance the selected model draws on", () => {
    const quota = (fiveHour: number, weekly: number, model: string) =>
      handoffQuota(usage("minimax", [window("5h", fiveHour), window("7d", weekly)]), Date.now(), model);
    expect(quota(0, 40, "MiniMax-M4[1m]")).toBe("available");
    expect(quota(40, 0, "MiniMax-M4[1m]")).toBe("blocked");
    expect(quota(0, 40, "MiniMax-M3.1-Flash")).toBe("blocked");
    expect(quota(0, 40, "")).toBe("blocked");
    expect(handoffQuota(usage("minimax", [window("5h", 40)]), Date.now(), "MiniMax-M4[1m]")).toBe("unknown");
  });

  it("offers Claude Code on the routed provider with that provider's own quota", async () => {
    setManagedRunDeps({ probe: {}, client: { handoffRoutes: async () => undefined } } as never);
    vi.spyOn(autoDiscovery, "discoverAgentPrograms").mockResolvedValue(new Map([["claude", { program: "/bin/claude", interpreter: null }]]) as never);
    vi.spyOn(subscriptions, "refreshSubscriptionUsage").mockResolvedValue([
      usage("claude", [window("five_hour", 0)]), usage("zai", [window("tokens_limit", 30)]),
      usage("minimax", [window("5h", 0), window("7d", 60)]),
    ]);
    for (const [claudeProvider, provider, quota] of [["anthropic", "claude", "blocked"], ["zai-coding-plan", "zai", "available"],
      ["minimax-m-plan", "minimax", "available"]] as const) {
      usePreferences.setState({ claudeProvider });
      expect(await handoffCandidates(null)).toMatchObject([{ kind: "claude", provider, quota }]);
    }
    // The routing setting picks the model when the handoff itself names none.
    usePreferences.setState({ minimaxMainModel: "MiniMax-M3.1-Flash" });
    expect(await handoffCandidates(null)).toMatchObject([{ provider: "minimax", quota: "blocked" }]);
  });
});

describe("handoff candidate route requests", () => {
  const routes = { opencode_openai: true, kimi_models: [], kimi_catalog: [] };
  afterEach(() => { vi.restoreAllMocks(); setManagedRunDeps(null); });

  it("shares a pending route lookup on re-entry and retries after failure", async () => {
    let fail!: (error: Error) => void;
    const pending = new Promise<typeof routes>((_, reject) => { fail = reject; });
    const handoffRoutes = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(routes);
    setManagedRunDeps({ probe: {}, client: { handoffRoutes } } as never);
    vi.spyOn(autoDiscovery, "discoverAgentPrograms").mockResolvedValue(
      new Map([["codex", { program: "/bin/codex", interpreter: null }]]),
    );
    vi.spyOn(subscriptions, "refreshSubscriptionUsage").mockResolvedValue([]);

    const first = handoffCandidates(null);
    const reopened = handoffCandidates(null);
    fail(new Error("offline"));
    const results = await Promise.all([first, reopened]);
    expect(handoffRoutes).toHaveBeenCalledTimes(1);
    expect(results).toMatchObject([[{ routes: undefined }], [{ routes: undefined }]]);
    expect(await handoffCandidates(null)).toMatchObject([{ routes }]);
    expect(handoffRoutes).toHaveBeenCalledTimes(2);
  });

  it("keeps a forced refresh pending when the previous request settles", async () => {
    let finish!: () => void;
    const refresh = new Promise<void>(resolve => { finish = resolve; });
    const handoffRoutes = vi.fn().mockResolvedValue(routes).mockResolvedValueOnce(routes)
      .mockReturnValueOnce(refresh.then(() => routes));
    setManagedRunDeps({ probe: {}, client: { handoffRoutes } } as never);
    vi.spyOn(autoDiscovery, "discoverAgentPrograms").mockResolvedValue(new Map());
    vi.spyOn(subscriptions, "refreshSubscriptionUsage").mockResolvedValue([]);

    const first = handoffCandidates(null);
    const manual = handoffCandidates(null, true);
    await first;
    const reopened = handoffCandidates(null);
    finish();
    await Promise.all([manual, reopened]);
    expect(handoffRoutes).toHaveBeenCalledTimes(2);
    await handoffCandidates(null);
    expect(handoffRoutes).toHaveBeenCalledTimes(3);
  });
});
