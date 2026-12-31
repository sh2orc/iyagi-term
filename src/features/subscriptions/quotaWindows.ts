import { SUBSCRIPTION_POLL_MS } from "./autoRefresh";
import type { ProviderUsage } from "./types";

export type HandoffQuota = "available" | "unknown" | "blocked" | "login";
export function handoffQuota(usage?: ProviderUsage, now = Date.now(), model = ""): HandoffQuota {
  if (usage?.status !== "ready") {
    return usage?.status === "notConfigured" || usage?.reasonCode === "subscription_login_required" ? "login" : "unknown";
  }
  const { windows, accountWindows } = quotaWindows(usage, model);
  const current = windows.filter(w => w.resetsAt === null || w.resetsAt * 1000 > now);
  if (current.some(w => w.remainingPercent <= 0 && (w.resetsAt !== null ||
    (usage.observedAt !== null && now - usage.observedAt * 1000 <= SUBSCRIPTION_POLL_MS)))) return "blocked";
  if (!accountWindows.length || current.length === 0 || current.length !== windows.length || !usage.observedAt
    || now - usage.observedAt * 1000 > SUBSCRIPTION_POLL_MS) return "unknown";
  return "available";
}

export function quotaWindows(usage: ProviderUsage, model: string) {
  const normalized = model.toLowerCase().replace(/\[[^\]]*\]$/, "").replaceAll("_", "-");
  // MiniMax-M4 draws on the weekly allowance only (the daemon applies the same rule before it switches).
  const accountWindows = usage.windows.filter(w => !w.id.startsWith("model-scoped:")
    && (usage.provider !== "zai" || w.id.startsWith("tokens_limit"))
    && !(usage.provider === "minimax" && w.id === "5h" && normalized.startsWith("minimax-m4")));
  const windows = [...accountWindows];
  for (const window of usage.windows) {
    if (!normalized || !window.id.startsWith("model-scoped:")) continue;
    const bucket = window.id.slice("model-scoped:".length).toLowerCase().replace(/-(primary|secondary)$/, "").replaceAll("_", "-");
    if (bucket && (normalized === bucket || (`-${normalized}-`).includes(`-${bucket}-`))) windows.push(window);
  }
  return { windows, accountWindows };
}
