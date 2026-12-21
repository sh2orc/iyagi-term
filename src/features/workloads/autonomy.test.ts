import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
  SANDBOX_FLAGS,
  UNSANDBOXED_FLAGS,
  autonomyArgv,
  autonomySetting,
  effectiveLaunchCommand,
} from "./autonomy";
import { DEFAULT_PREFERENCES } from "../../store/preferences";
import { AutonomyToggle } from "./AutonomyToggle";
import { defaultCliCapabilities } from "../profiles/types";

const claudeFlag = UNSANDBOXED_FLAGS.claude;
const codexFlag = UNSANDBOXED_FLAGS.codex;
const claudeSandbox = [...SANDBOX_FLAGS.claude];
const codexSandbox = [...SANDBOX_FLAGS.codex];
const codexNetwork = ["-c", "sandbox_workspace_write.network_access=true"];
const preferences = { ...DEFAULT_PREFERENCES, claudeSandbox: true, codexSandbox: true };

describe("CLI autonomy launch arguments", () => {
  it("keeps a switched-on CLI inside its own sandbox, Claude and Codex only", () => {
    expect(autonomyArgv("claude", [])).toEqual(claudeSandbox);
    expect(autonomyArgv("codex", [])).toEqual(codexSandbox);
    expect(codexSandbox).toEqual(["-a", "never", "-s", "workspace-write"]);
    expect(codexSandbox).not.toContain(codexFlag);
    expect(claudeSandbox).not.toContain(claudeFlag);
    // Claude reads the sandbox from settings: file edits and sandboxed commands run unprompted.
    expect(claudeSandbox.slice(0, 2)).toEqual(["--permission-mode", "acceptEdits"]);
    // Checked with a live run (2026-12-21, Claude Code 2.1.352): this keeps local ports open and
    // refuses a write outside the working folder, a listing of ~/.ssh and a connection to the internet.
    expect(JSON.parse(claudeSandbox[3])).toEqual({
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true, network: { allowLocalBinding: true } },
    });
    expect(autonomyArgv("custom", ["--full-auto"])).toEqual(["--full-auto"]);
    expect(autonomyArgv("opencode", [])).toEqual([]);
  });

  it("runs without any sandbox only when the user turned the sandbox off", () => {
    const off = { enabled: true, sandbox: false, network: true };
    expect(autonomyArgv("codex", [], off)).toEqual([codexFlag]);
    expect(autonomyArgv("claude", [], off)).toEqual([claudeFlag]);
    expect(autonomyArgv("codex", [], { enabled: false, sandbox: false, network: false })).toEqual([]);
    expect(autonomyArgv("claude", [], { enabled: false, sandbox: true, network: false })).toEqual([]);
  });

  it("lets Codex reach the network only when that is on, and never adds it for Claude", () => {
    const network = { enabled: true, sandbox: true, network: true };
    expect(autonomyArgv("codex", [], network)).toEqual([...codexSandbox, ...codexNetwork]);
    expect(autonomyArgv("claude", [], network)).toEqual(claudeSandbox);
  });

  it("removes Claude permission flags, modes and duplicates", () => {
    const args = [claudeFlag, "--allow-dangerously-skip-permissions", "--permission-mode", "bypassPermissions", "--permission-mode=auto", "--model", "sonnet", "--resume"];
    expect(autonomyArgv("claude", args, false)).toEqual(["--model", "sonnet", "--resume"]);
    expect(autonomyArgv("claude", args, true)).toEqual([...claudeSandbox, "--model", "sonnet", "--resume"]);
    expect(autonomyArgv("claude", args, { enabled: true, sandbox: false, network: false }))
      .toEqual([claudeFlag, "--model", "sonnet", "--resume"]);
  });

  it("leaves a profile that brings its own Claude settings alone instead of sandboxing it", () => {
    expect(autonomyArgv("claude", ["--settings", "team.json", "--model", "opus"])).toEqual(["--settings", "team.json", "--model", "opus"]);
    expect(autonomyArgv("claude", ["--settings={\"a\":1}"])).toEqual(["--settings={\"a\":1}"]);
    expect(autonomyArgv("claude", ["--settings={\"a\":1}"], { enabled: true, sandbox: false, network: false }))
      .toEqual([claudeFlag, "--settings={\"a\":1}"]);
    // After `--` it is prompt text, not an option.
    expect(autonomyArgv("claude", ["--", "--settings", "x"])).toEqual([...claudeSandbox, "--", "--settings", "x"]);
  });

  it("removes Codex aliases, legacy options, separate and attached permission values", () => {
    const args = [codexFlag, "--yolo", "--full-auto", "--approve-for-me", "--dangerously-bypass-hook-trust",
      "--ask-for-approval", "never", "-a=never", "-anever", "--sandbox=danger-full-access", "-s", "workspace-write", "-sdanger-full-access", "resume", "--last"];
    expect(autonomyArgv("codex", args, false)).toEqual(["resume", "--last"]);
    expect(autonomyArgv("codex", args)).toEqual([...codexSandbox, "resume", "--last"]);
    expect(autonomyArgv("codex", args, { enabled: true, sandbox: false, network: true })).toEqual([codexFlag, "resume", "--last"]);
  });

  it("removes permission config overrides without discarding model config, and owns the sandbox network", () => {
    const args = ["-c", 'approval_policy="never"', "--config=sandbox_mode=\"danger-full-access\"",
      "-csandbox_permissions=['disk-full-read-access']", "--config", 'permissions.network="allow"',
      "-c", "sandbox_workspace_write.network_access=true", "--config=sandbox_workspace_write.writable_roots=[\"/\"]",
      "-c", 'model="gpt-test"', "--config=model_reasoning_effort=high", "--search"];
    const kept = ["-c", 'model="gpt-test"', "--config=model_reasoning_effort=high", "--search"];
    expect(autonomyArgv("codex", args, false)).toEqual(kept);
    expect(autonomyArgv("codex", args)).toEqual([...codexSandbox, ...kept]);
    expect(autonomyArgv("codex", args, { enabled: true, sandbox: true, network: true })).toEqual([...codexSandbox, ...codexNetwork, ...kept]);
  });

  it("preserves prompt data and the end-of-options boundary", () => {
    const args = ["--system-prompt", claudeFlag, "--", claudeFlag];
    expect(autonomyArgv("claude", args, false)).toEqual(args);
    expect(autonomyArgv("claude", ["--", "a prompt"])).toEqual([...claudeSandbox, "--", "a prompt"]);
    expect(autonomyArgv("codex", ["--ask-for-approval", "--model", "test"], false)).toEqual(["--model", "test"]);
  });

  it.each([
    ["claude", "--system-prompt", claudeFlag],
    ["codex", "--config", "--full-auto"],
    ["codex", "-c", "--yolo"],
  ] as const)("preserves text after -- even when %s %s is missing a value", (kind, option, text) => {
    const args = [option, "--", text, "explain this option"];
    expect(autonomyArgv(kind, args, false)).toEqual(args);
  });

  it("reads the setting from the stored choices", () => {
    expect(autonomySetting("codex", { ...preferences, codexFullAutonomy: true, codexSandboxNetwork: true }))
      .toEqual({ enabled: true, sandbox: true, network: true });
    // Claude has no network switch: its sandbox allows no network.
    expect(autonomySetting("claude", { ...preferences, claudeFullAutonomy: true, codexSandboxNetwork: true }))
      .toEqual({ enabled: true, sandbox: true, network: false });
    expect(autonomySetting("codex", { ...preferences, codexFullAutonomy: false }, true))
      .toEqual({ enabled: true, sandbox: true, network: false });
    expect(autonomySetting("opencode", preferences)).toEqual({ enabled: false, sandbox: true, network: false });
    expect(autonomyArgv("codex", [], autonomySetting("codex", { ...preferences, codexSandbox: false }))).toEqual([codexFlag]);
  });

  it("normalizes profile and extra arguments together after the interpreter prefix", () => {
    const profile = {
      descriptor: { kind: "claude" as const, program: "C:\\cli.cmd", argv_prefix: ["--permission-mode", "auto"],
        detected_version: null, transport: "pty" as const, capabilities: defaultCliCapabilities() },
      interpreter: { executable: "C:\\node.exe", scriptArgvPrefix: ["C:\\cli.js"] },
    };
    expect(effectiveLaunchCommand(profile, [claudeFlag, "--model", "sonnet"], false)).toEqual({
      program: "C:\\node.exe", argv: ["C:\\cli.js", "--model", "sonnet"],
    });
    expect(effectiveLaunchCommand(profile).argv).toEqual(["C:\\cli.js", ...claudeSandbox]);
    expect(effectiveLaunchCommand(profile, [], { enabled: true, sandbox: false, network: false }).argv)
      .toEqual(["C:\\cli.js", claudeFlag]);
    expect(profile.descriptor.argv_prefix).toEqual(["--permission-mode", "auto"]);
  });

  it("shows an accessible, checked control for each supported CLI", () => {
    for (const kind of ["claude", "codex"] as const) {
      const html = renderToStaticMarkup(createElement(AutonomyToggle, { kind, description: true }));
      expect(html).toContain('type="checkbox"');
      expect(html).toContain('checked=""');
      expect(html).toContain('aria-describedby=');
    }
    expect(renderToStaticMarkup(createElement(AutonomyToggle, { kind: "opencode" }))).toBe("");
  });
});
