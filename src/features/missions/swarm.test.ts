import { afterEach, describe, expect, it, vi } from "vitest";
import type { Binding } from "../../generated/Binding";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import { newBinding } from "./configuration";
import { primaryCliNames } from "./labels";
import { setupRoutes } from "./QuickSetup";
import { crewBindings, lastCrew, rememberCrew, swarmClis, swarmCrew, swarmPicks } from "./swarm";

const roles = ["lead", "builder", "reviewer", "integrator"] as const;
function detected(runtime: DetectedRuntime["runtime"], patch: Partial<DetectedRuntime> = {}): DetectedRuntime {
  return { runtime, installation: "verified", program: `/bin/${runtime}`, version: "2.0.0", login: "found", grade: "verified",
    verified_roles: [...roles], experimental_roles: [], suggested_provider_id: null, configured_model_id: null, proven_model_id: null,
    models: [{ id: runtime === "claude" ? "claude-opus-5" : "gpt-5.6", display_name: null, source: "builtin" }],
    ...patch } as DetectedRuntime;
}
const keys = { zai: true, minimax: false };
const clis = (runtimes: DetectedRuntime[], saved: Binding[] = []) => swarmClis(setupRoutes(runtimes), keys, saved);
const names = (list: { cli: { name: string } }[]) => list.map(({ cli }) => cli.name);

afterEach(() => vi.unstubAllGlobals());

describe("CLI swarm", () => {
  it("starts with every signed-in CLI that needs no further answer", () => {
    const all = clis([detected("codex"), detected("claude", { experimental_roles: [...roles] })]);
    expect(names(swarmPicks(all, {}, null))).toEqual(["Codex", "Claude Code"]);
    const glm = all.find(cli => cli.name === "GLM")!;
    expect([glm.status, glm.joins]).toEqual(["consent", false]);
    // Saying yes once keeps counting: the next swarm includes it.
    const accepted = { ...newBinding("claude"), program: "/bin/claude", provider_id: "zai-coding-plan", auth_route: "subscription" as const,
      model_id: glm.start.model, enabled: true, experimental_version: "2.0.0" } as Binding;
    const again = clis([detected("codex"), detected("claude", { experimental_roles: [...roles] })], [accepted]);
    expect(names(swarmPicks(again, {}, null))).toEqual(["Codex", "Claude Code", "GLM"]);
  });

  it("returns to the last crew and skips what is no longer usable", () => {
    const all = clis([detected("codex"), detected("claude", { login: "not_found" })]);
    expect(all.find(cli => cli.key === "claude")!.status).toBe("login");
    const last = { picks: [{ key: "claude", model: "claude-opus-5", effort: "" }, { key: "codex", model: "gone", effort: "bogus" }] };
    expect(swarmPicks(all, {}, last).map(({ pick }) => pick)).toEqual([{ key: "codex", model: "gpt-5.6", effort: "" }]);
    // An empty choice is the person's choice, not a missing one.
    expect(swarmPicks(all, { picks: [] }, last)).toEqual([]);
    expect(names(swarmPicks(all, {}, { picks: [last.picks[0]] }))).toEqual(["Codex"]);
  });

  it("lets everyone build and another AI review", () => {
    const [codex, claude] = clis([detected("codex"), detected("claude")]);
    const crew = swarmCrew([codex, claude], undefined, true)!;
    expect(crewBindings(crew, cli => cli.key)).toEqual([
      { role: "lead", primary_binding_id: "codex", fallback_binding_ids: ["claude"] },
      { role: "builder", primary_binding_id: "codex", fallback_binding_ids: [], pool_binding_ids: ["claude"] },
      { role: "reviewer", primary_binding_id: "claude", fallback_binding_ids: [] },
      { role: "integrator", primary_binding_id: "codex", fallback_binding_ids: [] },
    ]);
    expect(swarmCrew([codex, claude], "claude", true)!.reviewer).toBe(codex);
    // Mission lists name every CLI that works, not only the first builder.
    expect(primaryCliNames({ role_bindings: crewBindings(swarmCrew([codex, claude], undefined, false)!, cli => cli.key) },
      new Map([["codex", "Codex"], ["claude", "Claude Code"]]))).toBe("Codex, Claude Code");
    // One CLI is still a complete team, and the daemon gets no empty pool.
    const solo = crewBindings(swarmCrew([codex], undefined, false)!, cli => cli.key);
    expect(solo.map(entry => entry.role)).toEqual(["lead", "builder", "integrator"]);
    expect(solo.some(entry => "pool_binding_ids" in entry || entry.fallback_binding_ids.length)).toBe(false);
    expect(swarmCrew([], undefined, true)).toBeNull();
  });

  it("ignores a damaged record of the last crew", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
    expect(lastCrew()).toBeNull();
    rememberCrew({ swarm: { picks: [{ key: "codex", model: "gpt-5.6", effort: "" }], lead: "codex" } });
    expect(lastCrew()).toEqual({ swarm: { picks: [{ key: "codex", model: "gpt-5.6", effort: "" }], lead: "codex" } });
    for (const damaged of ["{", "[]", '{"swarm":{"picks":[{"key":1}]}}', '{"swarm":{"picks":[]}}']) {
      values.set("iyagi.missionCrew.v1", damaged);
      expect(lastCrew()).toBeNull();
    }
  });
});
