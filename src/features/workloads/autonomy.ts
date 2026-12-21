import type { CliKind, LaunchProfile } from "../profiles/types";
import { effectiveCommand } from "../profiles/types";
import type { PreferenceValues } from "../../store/preferences";

export function supportsAutonomy(kind: CliKind): kind is "claude" | "codex" {
  return kind === "claude" || kind === "codex";
}

export function autonomyEnabled(kind: CliKind, preferences: PreferenceValues): boolean {
  return kind === "claude" ? preferences.claudeFullAutonomy
    : kind === "codex" ? preferences.codexFullAutonomy : false;
}

type AutonomyPreferences = Pick<PreferenceValues,
  "claudeFullAutonomy" | "codexFullAutonomy" | "claudeSandbox" | "codexSandbox" | "codexSandboxNetwork">;

/**
 * What one launch gets. Inside the sandbox the agent works without prompts, but it
 * writes only in the working folder and reaches no network; outside it nothing stops it.
 */
export interface AutonomySetting {
  enabled: boolean;
  sandbox: boolean;
  /** Codex only. */
  network: boolean;
}

export function sandboxPreference(kind: CliKind, preferences: PreferenceValues): boolean {
  return kind === "codex" ? preferences.codexSandbox : preferences.claudeSandbox;
}

const SANDBOXED: AutonomySetting = { enabled: true, sandbox: true, network: false };
const OFF: AutonomySetting = { enabled: false, sandbox: true, network: false };

/** The stored choices for one CLI. `enabled` replaces the stored switch (a dialog's own checkbox). */
export function autonomySetting(kind: CliKind, preferences: AutonomyPreferences, enabled?: boolean): AutonomySetting {
  if (kind === "claude") {
    return { enabled: enabled ?? preferences.claudeFullAutonomy, sandbox: preferences.claudeSandbox, network: false };
  }
  if (kind === "codex") {
    return {
      enabled: enabled ?? preferences.codexFullAutonomy,
      sandbox: preferences.codexSandbox,
      network: preferences.codexSandboxNetwork,
    };
  }
  return { ...OFF, enabled: enabled ?? false };
}

/**
 * What each CLI gets when the sandbox is on. Checked on macOS on 2026-12-21 with a live run of each
 * CLI (codex-cli 0.179.0, Claude Code 2.1.352): a write outside the working folder and a connection
 * to the internet were both refused. Claude also cannot list ~/.ssh; its sandbox keeps local ports
 * open (`allowLocalBinding`) so tests and dev servers still work. Codex blocks loopback too unless
 * the network is on, and does not restrict reads.
 */
export const SANDBOX_FLAGS = {
  /** No prompts: what the sandbox refuses comes back to the model as a failure. */
  codex: ["-a", "never", "-s", "workspace-write"],
  /** File edits and sandboxed commands run unprompted; Claude reads its sandbox from settings. */
  claude: ["--permission-mode", "acceptEdits", "--settings",
    JSON.stringify({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true, network: { allowLocalBinding: true } } })],
} as const;

/** What each CLI gets when the user turned the sandbox off. */
export const UNSANDBOXED_FLAGS = {
  claude: "--dangerously-skip-permissions",
  codex: "--dangerously-bypass-approvals-and-sandbox",
} as const;

const CODEX_NETWORK = ["-c", "sandbox_workspace_write.network_access=true"];

const CODEX_SWITCHES = new Set([
  "--dangerously-bypass-approvals-and-sandbox", "--yolo", "--full-auto",
  "--approve-for-me", "--dangerously-bypass-hook-trust",
]);
const CLAUDE_SWITCHES = new Set([
  "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions",
]);
const CODEX_VALUES = new Set(["--ask-for-approval", "-a", "--sandbox", "-s"]);
const CLAUDE_VALUES = new Set(["--permission-mode"]);
// These values are data even when the value happens to look like a CLI flag.
const LITERAL_VALUES = new Set([
  "--model", "-m", "--system-prompt", "--system-prompt-file", "--append-system-prompt",
  "--append-system-prompt-file", "--agent", "--agents", "--settings", "--mcp-config",
  "--session-id", "--output-format", "--input-format", "--json-schema", "--effort",
]);
const PERMISSION_CONFIG = /^(?:approval_policy|sandbox_mode|sandbox_permissions|permissions|sandbox_workspace_write)(?:\s*=|\.)/;

function autonomyFlags(kind: "claude" | "codex", autonomy: AutonomySetting, cleaned: readonly string[]): string[] {
  if (!autonomy.sandbox) return [UNSANDBOXED_FLAGS[kind]];
  if (kind === "codex") return autonomy.network ? [...SANDBOX_FLAGS.codex, ...CODEX_NETWORK] : [...SANDBOX_FLAGS.codex];
  // A profile with its own --settings keeps it, and then gets no autonomy flag at all.
  // shortcut: such a launch asks for permission instead of being sandboxed, upgrade when Claude takes its sandbox another way
  const end = cleaned.indexOf("--");
  const own = end === -1 ? cleaned : cleaned.slice(0, end);
  return own.some((arg) => arg === "--settings" || arg.startsWith("--settings=")) ? [] : [...SANDBOX_FLAGS.claude];
}

/** The checkbox owns permission flags; profile/extra args cannot override it.
 * Keep interpreter args and CLI config files untouched. `--` ends option parsing.
 * `true` is autonomy inside the sandbox.
 */
export function autonomyArgv(kind: CliKind, argv: readonly string[], setting: boolean | AutonomySetting = SANDBOXED): string[] {
  if (!supportsAutonomy(kind)) return [...argv];
  const autonomy = typeof setting === "boolean" ? (setting ? SANDBOXED : OFF) : setting;
  const switches = kind === "claude" ? CLAUDE_SWITCHES : CODEX_SWITCHES;
  const values = kind === "claude" ? CLAUDE_VALUES : CODEX_VALUES;
  const cleaned: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") { cleaned.push(...argv.slice(i)); break; }
    const name = arg.split("=", 1)[0];
    if (switches.has(name)) continue;
    if (values.has(name)) {
      if (arg === name && i + 1 < argv.length && !argv[i + 1].startsWith("-")) i++;
      continue;
    }
    if (kind === "codex" && /^-[as][^-].+/.test(arg)) continue;
    if (kind === "codex" && (arg === "-c" || arg === "--config")) {
      const value = argv[i + 1];
      if (value !== undefined && value !== "--") {
        i++;
        if (!PERMISSION_CONFIG.test(value.trim())) cleaned.push(arg, value);
      } else cleaned.push(arg);
      continue;
    }
    if (kind === "codex" && (arg.startsWith("--config=") || arg.startsWith("-c"))) {
      const value = arg.startsWith("--config=") ? arg.slice(9) : arg.slice(2).replace(/^=/, "");
      if (PERMISSION_CONFIG.test(value.trim())) continue;
    }
    cleaned.push(arg);
    if (LITERAL_VALUES.has(arg) && i + 1 < argv.length && argv[i + 1] !== "--") cleaned.push(argv[++i]);
  }
  if (autonomy.enabled) cleaned.unshift(...autonomyFlags(kind, autonomy, cleaned));
  return cleaned;
}

export function effectiveLaunchCommand(
  profile: Pick<LaunchProfile, "descriptor" | "interpreter">,
  extraArgv: readonly string[] = [],
  setting: boolean | AutonomySetting = SANDBOXED,
): { program: string; argv: string[] } {
  return effectiveCommand({
    ...profile,
    descriptor: {
      ...profile.descriptor,
      argv_prefix: autonomyArgv(profile.descriptor.kind, [...profile.descriptor.argv_prefix, ...extraArgv], setting),
    },
  });
}
