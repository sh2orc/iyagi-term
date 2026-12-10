import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const triple = "x86_64-pc-windows-msvc";
const daemon = "iyagi-termd.exe";
let repo: string;
let caller: string;
let staged: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "iyagi-stage-"));
  caller = join(repo, "caller");
  staged = join(repo, "src-tauri", "binaries", `iyagi-termd-${triple}.exe`);
  mkdirSync(caller);
  mkdirSync(join(repo, "scripts"));
  copyFileSync(new URL("../scripts/prepare-bundle.mjs", import.meta.url), join(repo, "scripts", "prepare-bundle.mjs"));
  writeBuild(join(repo, "target"), "repository build");
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

function writeBuild(targetDir: string, contents: string) {
  const profileDir = join(targetDir, "release");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, daemon), contents);
}

function stage(targetDir?: string) {
  const env = { ...process.env };
  delete env.CARGO_TARGET_DIR;
  if (targetDir !== undefined) env.CARGO_TARGET_DIR = targetDir;
  return spawnSync(process.execPath, [join(repo, "scripts", "prepare-bundle.mjs"), "--triple", triple], {
    cwd: caller, env, encoding: "utf8",
  });
}

it.each(["absolute", "relative"])("stages the current daemon from an %s Cargo target directory", (form) => {
  const targetDir = join(caller, "cargo output");
  writeBuild(targetDir, "current build");
  const result = stage(form === "absolute" ? targetDir : "cargo output");
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(staged, "utf8")).toBe("current build");
});

it("fails if the configured directory has no daemon, even with a stale repository build", () => {
  const targetDir = join(caller, "missing");
  const result = stage(targetDir);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(join(targetDir, "release", daemon));
  expect(existsSync(staged)).toBe(false);
});

it("uses the repository target directory by default", () => {
  const result = stage();
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(staged, "utf8")).toBe("repository build");
});
