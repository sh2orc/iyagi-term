// Codex CLI 0.179.0, visible entries in models_cache.json. These are picker
// hints only. An explicit list from the selected CLI always takes priority.
const base = ["low", "medium", "high", "xhigh", "max"];
const extended = [...base, "ultra"];
export const CODEX_EFFORTS: Readonly<Record<string, readonly string[]>> = {
  "gpt-6.3-astra": [...extended, "persistent"],
  "gpt-6.2-astra": extended,
  "gpt-6.2-sol": extended,
  "gpt-6.1-terra": extended,
  "gpt-6.1-sol": extended,
  "gpt-6-astra": extended,
  "gpt-6-sol": extended,
  "gpt-6-luna": base,
  "gpt-5.6-luna": base,
};

export function modelEfforts(runtime: string, provider: string, model: string, advertised?: readonly string[]): string[] {
  if (advertised?.length) return [...new Set(advertised)];
  return runtime === "codex" && provider === "openai" && Object.hasOwn(CODEX_EFFORTS, model)
    ? [...CODEX_EFFORTS[model]] : [];
}
