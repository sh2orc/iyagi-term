import { describe, expect, it } from "vitest";
import type { Binding } from "../../generated/Binding";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import { newBinding } from "./configuration";
import { cliName, llmName, modelText, primaryCliNames } from "./labels";
import { llmMix, llmOf, llmShortcuts, menuOptions, modelLabel } from "./llmChoices";
import { anthropicModelId, type SetupRoute, type TeamOption } from "./QuickSetup";

const cli = (runtime: Binding["runtime"], login: DetectedRuntime["login"] = "found") =>
  ({ runtime, program: "/bin/" + runtime, login, installation: "verified" }) as DetectedRuntime;
const route = (runtime: Binding["runtime"], provider: string, keyStore: SetupRoute["keyStore"] = null,
  login?: DetectedRuntime["login"]): SetupRoute =>
  ({ key: keyStore ? `${runtime}:${provider}` : runtime, label: runtime === "claude" ? "Claude Code" : "Codex",
    detected: cli(runtime, login), provider, keyStore });
const detected = (from: SetupRoute, model: string): TeamOption => ({
  id: JSON.stringify([from.key, from.detected.program, from.provider, model]), runtime: from.detected.runtime,
  label: modelLabel(from, model), roles: ["lead"], automatic: true, levels: [], source: { route: from, model, consent: null },
});
const saved = (from: SetupRoute, model: string, patch: Partial<Binding> = {}): TeamOption => {
  const binding: Binding = { ...newBinding(from.detected.runtime), program: from.detected.program, provider_id: from.provider,
    model_id: model, ...patch };
  return { id: binding.id, runtime: binding.runtime, label: model, roles: ["lead"], automatic: false, levels: [],
    source: { saved: binding } };
};

const codex = route("codex", "openai");
const claude = route("claude", "anthropic");
const glm = route("claude", "zai-coding-plan", "zai");
const minimax = route("claude", "minimax-m-plan", "minimax");

describe("model menu", () => {
  // What a start saves: the card's name and the model, on the CLI sign-in.
  const record = (from: SetupRoute, model: string, patch: Partial<Binding> = {}) =>
    saved(from, model, { label: `${from.label} · ${model}`, ...patch });

  it("lists a model once however many connections a start saved for it", () => {
    const luna = detected(codex, "luna"), sol = detected(codex, "sol");
    const plain = record(codex, "luna"), high = record(codex, "luna", { effort: "high" });
    const options = [luna, sol, plain, high];
    expect(menuOptions(options, [])).toEqual([luna, sol]);
    expect(menuOptions(options, [sol.id])).toEqual([luna, sol]);
    // A copied team points at the saved record: that row stands in for the model's own.
    expect(menuOptions(options, [high.id])).toEqual([sol, high]);
    // One role on the record, another on the model's own row: both menus need both rows.
    expect(menuOptions(options, [high.id, luna.id])).toEqual([luna, sol, high]);
  });

  it("lists a plan model once when its transcript name lacks the context suffix it was launched with", () => {
    // The owner's list on 2026-12-22: three GLM presets, then the same three read back from transcripts.
    const big = detected(glm, "glm-5.3[1m]"), echo = detected(glm, "glm-5.3"), other = detected(glm, "glm-6");
    const opus = detected(claude, "opus"), wide = detected(claude, "opus[1m]");
    const options = [big, echo, other, opus, wide];
    expect(menuOptions(options, [])).toEqual([big, other, opus, wide]);
    expect(menuOptions(options, [echo.id])).toEqual(options);
  });

  it("keeps connections the user named or made on a key, and models no CLI lists any more", () => {
    const luna = detected(codex, "luna");
    const named = saved(codex, "luna", { label: "문서 분석" });
    const onKey = record(codex, "luna", { auth_route: "api_key", credential_ref: "keyring:x" });
    const gone = record(codex, "retired");
    const options = [luna, named, onKey, gone];
    expect(menuOptions(options, [])).toEqual(options);
  });
});

describe("LLM units", () => {
  it("names GLM and MiniMax as LLMs of their own although Claude Code runs them", () => {
    expect(modelLabel(codex, "luna")).toBe("Codex · luna");
    expect(modelLabel(claude, "opus")).toBe("Claude Code · opus");
    expect(modelLabel(glm, "glm-5.3")).toBe("GLM · glm-5.3");
    expect(llmOf(detected(minimax, "M4"))).toEqual({ key: "minimax-m-plan", name: "MiniMax" });
    expect(llmOf(saved(glm, "glm-5.3"))).toEqual({ key: "zai-coding-plan", name: "GLM" });
    expect(llmOf(saved(claude, "opus")).name).toBe("Claude Code");
  });

  it("offers one shortcut per LLM that can start, on its first model", () => {
    const options = [detected(codex, "luna"), detected(codex, "sol"), detected(claude, "opus"), detected(glm, "glm-5.3"),
      detected(glm, "glm-5.4"), saved(codex, "luna")];
    expect(llmShortcuts(options).map(option => option.label)).toEqual(["Codex · luna", "Claude Code · opus", "GLM · glm-5.3"]);
    const signedOut = route("codex", "openai", null, "not_found");
    expect(llmShortcuts([detected(signedOut, "luna"), detected(glm, "glm-5.3")]).map(option => option.label)).toEqual(["GLM · glm-5.3"]);
  });

  it("counts roles per LLM", () => {
    expect(llmMix([detected(codex, "luna"), undefined, detected(glm, "glm-5.3"), detected(codex, "sol")])).toEqual([
      { key: "codex", name: "Codex", runtime: "codex", count: 2 },
      { key: "zai-coding-plan", name: "GLM", runtime: "claude", count: 1 },
    ]);
  });

  it("names a saved connection by its LLM wherever a team or a run is listed", () => {
    const glm = { id: "g", runtime: "claude" as const, provider_id: "zai-coding-plan", model_id: "glm-5.4[1m]" };
    const claude = { id: "c", runtime: "claude" as const, provider_id: "claude", model_id: "claude-opus-5-5" };
    expect([glm, claude].map(llmName)).toEqual(["GLM", "Claude Code"]);
    // OpenCode has a provider of the same id; it is not Claude Code launching another LLM.
    expect(llmName({ runtime: "opencode", provider_id: "zai-coding-plan" })).toBe("OpenCode");
    expect(llmOf(detected(route("opencode", "zai-coding-plan"), "zai-coding-plan/glm-5.3"))).toEqual({ key: "opencode", name: "OpenCode" });
    expect(modelText(glm)).toBe("GLM · glm-5.4[1m]");
    // Under a "CLI" label, and for the CLI search, the launcher stays in the name.
    expect([glm, claude].map(cliName)).toEqual(["Claude Code (GLM)", "Claude Code"]);
    expect(llmName({ runtime: "claude", provider_id: "constructor" })).toBe("Claude Code");
    const names = new Map([glm, claude].map(binding => [binding.id, llmName(binding)]));
    const team = { role_bindings: [{ primary_binding_id: "g" }, { primary_binding_id: "c" }, { primary_binding_id: "g" }] };
    expect(primaryCliNames(team as never, names)).toBe("GLM, Claude Code");
  });

  it("keeps Claude Code's own `fable` alias with Claude Code, not with the GLM plan", () => {
    expect(["fable", "fable[1m]", "opus", "claude-fable-5-2"].every(anthropicModelId)).toBe(true);
    expect(anthropicModelId("glm-5.3[1m]")).toBe(false);
  });
});
