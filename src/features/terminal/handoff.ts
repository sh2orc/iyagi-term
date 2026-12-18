import { CLI_MODEL_DEFAULT, usePreferences, validHandoffModel, type HandoffProvider, type HandoffModel } from "../../store/preferences";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { t } from "../../i18n";
import type { DaemonClient, HandoffContext, HandoffRoutes } from "../daemon/client";
import { discoverAgentPrograms, type DetectedAgentProgram } from "../profiles/autoDiscovery";
import { getManagedRunDeps } from "../workloads/managedRunDeps";
import { refreshSubscriptionUsage } from "../subscriptions/client";
import { SUBSCRIPTION_POLL_MS } from "../subscriptions/autoRefresh";
import type { ProviderUsage } from "../subscriptions/types";
import { normalizeHostId } from "../bridge/hostKeys";

export type HandoffTarget = "claude" | "codex" | "opencode" | "kimi";
export interface HandoffSource {
  leafId: string;
  /** Captured when the source is selected; older callers may omit it. */
  viewId?: string;
  sessionId: string;
  workloadId?: string | null;
  hostId?: string;
  agent: string;
  pid: number | null;
  conversation: string | null;
  cwd: string;
}

export function handoffSource(pane?: PaneMeta): HandoffSource | null {
  if (!pane?.sessionId) return null;
  const identity = { leafId: pane.leafId, viewId: pane.viewId, sessionId: pane.sessionId,
    workloadId: pane.workloadId ?? null, hostId: normalizeHostId(pane.hostId) };
  if (pane.phase === "exited" && pane.resume) {
    return { ...identity, agent: pane.resume.agent,
      pid: null, conversation: pane.resume.agentSessionId, cwd: pane.resume.cwd };
  }
  if (pane.phase === "exited" && pane.cwd) {
    // A Kimi prompt can finish before its session hook reports an ID. Its
    // retained terminal journal still identifies the work to hand over.
    const work = pane.workloadId ? useWorkbenchStore.getState().workloadById.get(pane.workloadId) : undefined;
    const exe = work?.program.split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, "");
    const agent = pane.agent?.agent ?? (exe === "kimi-code" ? "kimi" : exe);
    if (agent && ["kimi", "opencode", "codex", "claude"].includes(agent) && (pane.agent || work?.session_id === pane.sessionId)) {
      return { ...identity, agent, pid: null, conversation: null, cwd: pane.cwd };
    }
  }
  if (!pane.agent || !pane.cwd || pane.phase !== "live") return null;
  return {
    ...identity, agent: pane.agent.agent,
    pid: pane.agent.pid, conversation: pane.agent.session_id ?? null, cwd: pane.cwd,
  };
}

/** An Auto Input rule's Kimi needs no hooks: the daemon reads its subscription and holds the rule until the screen is quiet. */
export function supportsHandoffReservation(agent: string, sessionSource?: string | null, automation = false): boolean {
  return agent === "claude" || agent === "codex" || (agent === "kimi" && automation)
    || ((agent === "opencode" || agent === "kimi") && sessionSource === "hook");
}

export function sourceStillOpen(source: HandoffSource): boolean {
  const current = handoffSource(useWorkbenchStore.getState().panes[source.leafId]);
  return !!current && current.sessionId === source.sessionId && current.cwd === source.cwd
    && normalizeHostId(current.hostId) === normalizeHostId(source.hostId)
    && (source.viewId === undefined || current.viewId === source.viewId)
    && (source.workloadId === undefined || current.workloadId === source.workloadId)
    && current.pid === source.pid && current.agent === source.agent
    && (!source.conversation || current.conversation === source.conversation);
}

export function sourceAtLimit(pane: PaneMeta | undefined): boolean {
  const limits = pane?.agent?.usage_limits;
  return !!limits && [limits.five_hour, limits.seven_day, limits.provider_window].some(w => w && w.used_percent >= 100
    && (w.resets_at_unix_ms == null ? Date.now() - limits.observed_at_unix_ms < SUBSCRIPTION_POLL_MS : w.resets_at_unix_ms > Date.now()));
}

export type HandoffQuota = "available" | "unknown" | "blocked" | "login";
export function handoffQuota(usage?: ProviderUsage, now = Date.now(), model = ""): HandoffQuota {
  if (usage?.status !== "ready") {
    return usage?.status === "notConfigured" || usage?.reasonCode === "subscription_login_required" ? "login" : "unknown";
  }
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
  const current = windows.filter(w => w.resetsAt === null || w.resetsAt * 1000 > now);
  if (current.some(w => w.remainingPercent <= 0 && (w.resetsAt !== null ||
    (usage.observedAt !== null && now - usage.observedAt * 1000 <= SUBSCRIPTION_POLL_MS)))) return "blocked";
  if (!accountWindows.length || current.length === 0 || current.length !== windows.length || !usage.observedAt
    || now - usage.observedAt * 1000 > SUBSCRIPTION_POLL_MS) return "unknown";
  return "available";
}

export interface HandoffCandidate extends DetectedAgentProgram {
  kind: HandoffTarget;
  provider: HandoffProvider;
  selection: HandoffModel;
  quota: HandoffQuota;
  usage?: ProviderUsage;
  routes?: HandoffRoutes;
}

export function withHandoffModel(candidate: HandoffCandidate, selection: HandoffModel): HandoffCandidate {
  const { provider, routes } = candidate;
  const verified = provider === "opencode" ? routes?.opencode_openai && selection.model.startsWith("openai/")
    : provider === "kimi" ? routes?.kimi_models.includes(selection.model) && candidate.usage?.reasonCode !== "kimi_dashboard_key" : true;
  const model = provider === "opencode" ? selection.model.slice("openai/".length)
    : provider === "minimax" ? selection.model || usePreferences.getState().minimaxMainModel : selection.model;
  return { ...candidate, selection, quota: verified ? handoffQuota(candidate.usage, Date.now(), model) : "unknown" };
}

/** Claude Code runs on the provider the launch routing names, so the switch checks that account's quota. */
export const CLAUDE_ROUTE_PROVIDERS = { anthropic: "claude", "zai-coding-plan": "zai", "minimax-m-plan": "minimax" } as const;

const pendingRoutes = new WeakMap<DaemonClient, Promise<HandoffRoutes | undefined>>();

function loadRoutes(client: DaemonClient, force: boolean) {
  const pending = pendingRoutes.get(client);
  if (pending && !force) return pending;
  const request = client.handoffRoutes().catch(() => undefined).finally(() => {
    // A manual refresh may have replaced this lookup while it was pending.
    if (pendingRoutes.get(client) === request) pendingRoutes.delete(client);
  });
  pendingRoutes.set(client, request);
  return request;
}

export async function handoffCandidates(source: HandoffSource | null, force = false): Promise<HandoffCandidate[]> {
  const deps = getManagedRunDeps();
  if (!deps?.probe) return [];
  const [programs, usage, routes] = await Promise.all([
    discoverAgentPrograms(deps.probe), refreshSubscriptionUsage({ force }).catch(() => []),
    loadRoutes(deps.client, force),
  ]);
  const targets: HandoffCandidate[] = [];
  for (const kind of ["codex", "claude", "opencode", "kimi"] as const) {
    const cli = programs.get(kind);
    if (kind === source?.agent || !cli) continue;
    const provider = kind === "claude" ? CLAUDE_ROUTE_PROVIDERS[usePreferences.getState().claudeProvider] : kind;
    const limits = usage.find(row => row.provider === (provider === "opencode" ? "codex" : provider === "kimi" ? "kimi-code" : provider));
    const selection = usePreferences.getState().handoffModels[provider] ?? CLI_MODEL_DEFAULT;
    targets.push(withHandoffModel({ ...cli, kind, provider, selection, routes, usage: limits, quota: "unknown" }, selection));
  }
  return targets;
}

export function handoffModelArgv(provider: HandoffProvider, selection: HandoffModel): string[] {
  if (!validHandoffModel(provider, selection)) throw new Error(t("handoff.invalidModel"));
  const args: string[] = provider === "opencode" ? ["run", "--interactive"] : [];
  // The routed Claude process resolves the sonnet slot to the selected GLM or MiniMax model.
  if (selection.model) args.push("--model", provider === "zai" || provider === "minimax" ? "sonnet" : selection.model);
  if (selection.effort) {
    if (provider === "codex") args.push("-c", `model_reasoning_effort=${JSON.stringify(selection.effort)}`);
    else if (provider === "opencode") args.push("--variant", selection.effort);
    else if (provider !== "kimi") args.push("--effort", selection.effort);
  }
  return args;
}

/** Kimi Code 2.x draws its empty chat editor as a single framed line.
 * Startup, trust and login screens must never receive a pasted task or Enter. */
export function kimiPromptReady(screen: string | null, cursorY: number | undefined): boolean {
  if (!screen || cursorY === undefined || cursorY < 1 || /run \/login/i.test(screen)) return false;
  // screenSignature starts with the buffer type. Only the frame around the
  // current cursor can accept input, even if an older frame is still visible.
  const [, ...rows] = screen.split("\n");
  return /^ *(?:╭─+╮|├─+┤) *$/.test(rows[cursorY - 1])
    && /^ *│ *> +│ *$/.test(rows[cursorY])
    && /^ *╰─+╯ *$/.test(rows[cursorY + 1]);
}

export function handoffPrompt(context: HandoffContext, readerArgv = JSON.stringify(context.reader_argv)): string {
  const processes = context.children === null ? t("handoff.processUnknown")
    : context.children.join(", ") || t("handoff.noChildren");
  const parts = [t("handoff.instruction"), t("handoff.processes", { list: processes })];
  if (context.reader_argv.length) {
    parts.push(t("handoff.reader", { argv: readerArgv, first: context.first_seq, last: context.last_seq }));
  }
  parts.push(t("handoff.excerpt"), context.recent);
  if (context.brief) parts.push(context.brief);
  return parts.join("\n\n");
}
