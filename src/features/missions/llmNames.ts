/**
 * A model is what an AI coding CLI runs. Claude Code also launches GLM and MiniMax, and to the
 * person choosing a model those are LLMs of their own, not Claude. Keyed by provider id.
 */
// A Map: a provider id is free text, and `constructor` must not find anything.
const OTHER_LLMS = new Map([["zai-coding-plan", "GLM"], ["minimax-m-plan", "MiniMax"]]);

/** Only for Claude Code: OpenCode on the same plan is still OpenCode, the CLI the person runs. */
export function otherLlm(runtime: string, provider: string | null | undefined): string | undefined {
  return runtime === "claude" ? OTHER_LLMS.get(provider ?? "") : undefined;
}
