import type { CliCandidate, SystemProbe } from "./probeTypes";
import { interpreterSuggestionFor } from "./probe";
import type { ProfilesStore } from "./profileStore";
import type { CliKind, ProfileInterpreter } from "./types";
import { fileExtension, isAbsolutePath, isWindowsShellShim, normalizeProgramPath } from "./validation";

const BUILTIN_KINDS = new Set<CliKind>(["codex", "claude", "opencode", "kimi", "mcode", "gemini"]);

/**
 * Windows의 npm shim(`claude.cmd`·확장자 없는 bash 스크립트)은 관리 실행에서
 * 직접 띄울 수 없다(02 §3) — 같은 종류에 native 후보가 있으면 그쪽을 쓴다.
 */
function isShim(candidate: CliCandidate): boolean {
  return (
    candidate.installForm === "cmd-shim" ||
    candidate.installForm === "script" ||
    isWindowsShellShim(candidate.program) ||
    (isAbsolutePath(candidate.program, "windows") && fileExtension(candidate.program) !== ".exe")
  );
}

export interface DetectedAgentProgram {
  program: string;
  interpreter: ProfileInterpreter | null;
}

/**
 * 종류별로 등록할 후보를 고른다: native 우선; shim뿐이면 shim이 띄우는
 * `cli.js`를 node interpreter 형태로(브리지가 node 경로를 알려 줄 때만).
 * 둘 다 안 되면 비워 둔다 — 프로필 폼이 interpreter 제안을 보여 준다.
 */
async function chooseCandidate(
  candidates: readonly CliCandidate[],
  locateNode: () => Promise<string | null>,
): Promise<DetectedAgentProgram | null> {
  const native = candidates.find((candidate) => !isShim(candidate));
  if (native) return { program: native.program, interpreter: null };
  const exeTarget = candidates.find((c) =>
    isWindowsShellShim(c.program) && c.resolvedTarget && fileExtension(c.resolvedTarget) === ".exe",
  )?.resolvedTarget;
  if (exeTarget) return { program: exeTarget, interpreter: null };

  for (const shim of candidates) {
    const suggestion = interpreterSuggestionFor(shim, "windows");
    if (!suggestion) continue;
    const node = await locateNode();
    if (!node) return null;
    // program은 shim 그대로 둔다(셸 모드 실행·신원 표시용); 관리 실행은
    // interpreter(node + cli.js)로 간다 — validateProgram이 허용하는 형태.
    return { program: shim.program, interpreter: { executable: node, scriptArgvPrefix: suggestion.scriptArgvPrefix } };
  }
  return null;
}

function nodeLocator(probe: SystemProbe, onError?: (error: unknown) => void): () => Promise<string | null> {
  let nodePromise: Promise<string | null> | undefined;
  return () => nodePromise ??= probe.locateProgram?.("node.exe").catch(error => {
    onError?.(error);
    return null;
  }) ?? Promise.resolve(null);
}

export async function discoverResumeProgram(
  probe: SystemProbe,
  kind: CliKind,
  savedProgram?: string | null,
): Promise<DetectedAgentProgram | null> {
  const candidates = (await probe.listClis()).filter(candidate => candidate.kind === kind);
  const locateNode = nodeLocator(probe);
  if (kind !== "codex") return chooseCandidate(candidates, locateNode);

  // The terminal's Codex may use a shared server that a different installation
  // cannot attach to. The probe lists PATH candidates before extra install dirs.
  if (savedProgram && isAbsolutePath(savedProgram, "windows")) {
    // npm's codex, codex.ps1 and codex.cmd beside each other are one installation.
    // PATH may have changed since this pane was saved.
    const launcherStem = (path: string) =>
      normalizeProgramPath(path, "windows").toLowerCase().replace(/\.(?:cmd|bat|ps1|exe)$/, "");
    const savedStem = launcherStem(savedProgram);
    candidates.sort((a, b) =>
      Number(launcherStem(b.program) === savedStem) - Number(launcherStem(a.program) === savedStem));
  }
  for (const candidate of candidates) {
    const command = await chooseCandidate([candidate], locateNode);
    if (command) return command;
  }
  return null;
}

async function chooseByKind(
  candidates: readonly CliCandidate[],
  locateNode: () => Promise<string | null>,
): Promise<Map<CliKind, DetectedAgentProgram>> {
  const programs = new Map<CliKind, DetectedAgentProgram>();
  for (const kind of BUILTIN_KINDS) {
    const chosen = await chooseCandidate(candidates.filter(c => c.kind === kind), locateNode);
    if (chosen) programs.set(kind, chosen);
  }
  return programs;
}

/** Resolve the program and any interpreter prefix once per scan. */
export async function discoverAgentPrograms(probe: SystemProbe, options?: { force?: boolean }): Promise<Map<CliKind, DetectedAgentProgram>> {
  return (await scanAgentPrograms(probe, options)).programs;
}

export async function scanAgentPrograms(probe: SystemProbe, options?: { force?: boolean }) {
  let failure: unknown;
  const locateNode = nodeLocator(probe, error => { failure = error ?? new Error("Node lookup failed"); });
  const candidates = await probe.listClis(options);
  const programs = await chooseByKind(candidates, locateNode);
  // 실행 가능한 후보가 없을 때만 조회 실패를 알려 빈 목록과 구분한다.
  if (!programs.size && failure !== undefined) throw failure;
  const detected = new Set(candidates.map(c => c.kind).filter(kind => BUILTIN_KINDS.has(kind)));
  return { programs, detected };
}

/**
 * The version query's rejection for a path that is not a file — the Rust bridge's `validate_program`
 * (term-integrations system.rs) message. Any other failure (timeout, a shim that cannot be queried) is
 * "unknown", and the stored path is kept.
 */
const PROGRAM_MISSING = "program does not exist";

async function programMissing(probe: SystemProbe, program: string): Promise<boolean> {
  try {
    await probe.queryVersion(program);
    return false;
  } catch (error) {
    return typeof error === "object" && error !== null && (error as { message?: unknown }).message === PROGRAM_MISSING;
  }
}

/**
 * Fill untouched built-in profiles, and repair one whose program file is gone (a CLI reinstalled
 * elsewhere, e.g. opencode from ~/.opencode/bin to npm). A program that still exists always wins.
 */
export async function autoConfigureDetectedProfiles(
  probe: SystemProbe,
  profiles?: ProfilesStore,
): Promise<number> {
  const candidates = await probe.listClis();
  const chosenByKind = await chooseByKind(candidates, nodeLocator(probe));
  if (!chosenByKind.size) return 0;
  const store = profiles ?? (await import("./profileStore")).useProfilesStore;
  // A path the scan just found exists — no need to start it to know that.
  const found = new Set(candidates.flatMap((c) => (c.resolvedTarget ? [c.program, c.resolvedTarget] : [c.program])));
  const builtIns = store.getState().profiles.filter((profile) =>
    BUILTIN_KINDS.has(profile.descriptor.kind) &&
    profile.label === profile.descriptor.kind &&
    chosenByKind.has(profile.descriptor.kind),
  );

  // 관리 실행에서 준비된 프로필은 다른 CLI의 버전 조회를 기다리지 않고 쓸 수 있게 한다.
  let applied = 0;
  await Promise.all(builtIns.map(async (profile) => {
    const stored = profile.descriptor.program;
    const path = stored.trim();
    if (path !== "" && (found.has(path) || !(await programMissing(probe, path)))) return;
    const chosen = chosenByKind.get(profile.descriptor.kind) as DetectedAgentProgram;
    const version = await probe.queryVersion(chosen.program).catch(() => null);
    const current = store.getState().profileById(profile.id);
    // Re-check after the async queries so a concurrent user edit wins.
    if (!current || current.descriptor.program !== stored) return;
    const update = store.getState().updateProfile(profile.id, {
      descriptor: {
        ...current.descriptor,
        program: chosen.program,
        detected_version: version,
      },
      // A repaired program brings its own launcher; the old one belonged to the deleted install.
      interpreter: path !== "" ? chosen.interpreter : chosen.interpreter ?? current.interpreter,
    });
    if (update.ok) applied += 1;
  }));
  return applied;
}
