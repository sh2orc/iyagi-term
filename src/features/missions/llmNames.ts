/**
 * A model is what an AI coding CLI runs. Claude Code also launches GLM and MiniMax, and to the
 * person choosing a model those are LLMs of their own, not Claude. Keyed by provider id.
 */
export const OTHER_LLMS: Record<string, string> = { "zai-coding-plan": "GLM", "minimax-m-plan": "MiniMax" };
