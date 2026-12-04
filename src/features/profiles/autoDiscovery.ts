import type { CliCandidate, SystemProbe } from "./probeTypes";
import { interpreterSuggestionFor } from "./probe";
import { useProfilesStore, type ProfilesStore } from "./profileStore";
import type { CliKind, ProfileInterpreter } from "./types";
import { fileExtension, isAbsolutePath, isWindowsShellShim, normalizeProgramPath } from "./validation";

const BUILTIN_KINDS = new Set<CliKind>(["codex", "claude", "opencode", "kimi"]);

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

function nodeLocator(probe: SystemProbe): () => Promise<string | null> {
  let nodePromise: Promise<string | null> | undefined;
  return () => nodePromise ??= probe.locateProgram?.("node.exe").catch(() => null) ?? Promise.resolve(null);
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

/** Resolve the program and any interpreter prefix once per scan. */
export async function discoverAgentPrograms(probe: SystemProbe): Promise<Map<CliKind, DetectedAgentProgram>> {
  const candidates = await probe.listClis();
  const locateNode = nodeLocator(probe);
  const programs = new Map<CliKind, DetectedAgentProgram>();
  for (const kind of BUILTIN_KINDS) {
    const chosen = await chooseCandidate(candidates.filter(c => c.kind === kind), locateNode);
    if (chosen) programs.set(kind, chosen);
  }
  return programs;
}

/** Fill only untouched built-in profiles; user-selected paths always win. */
export async function autoConfigureDetectedProfiles(
  probe: SystemProbe,
  store: ProfilesStore = useProfilesStore,
): Promise<number> {
  const chosenByKind = await discoverAgentPrograms(probe);
  const targets = store.getState().profiles.filter((profile) =>
    BUILTIN_KINDS.has(profile.descriptor.kind) &&
    profile.label === profile.descriptor.kind &&
    profile.descriptor.program.trim() === "" &&
    chosenByKind.has(profile.descriptor.kind),
  );

  const detected = await Promise.all(targets.map(async (profile) => {
    const chosen = chosenByKind.get(profile.descriptor.kind) as DetectedAgentProgram;
    const version = await probe.queryVersion(chosen.program).catch(() => null);
    return { id: profile.id, ...chosen, version };
  }));

  let applied = 0;
  for (const result of detected) {
    const current = store.getState().profileById(result.id);
    // Re-check after the async version query so a concurrent user edit wins.
    if (!current || current.descriptor.program.trim() !== "") continue;
    const update = store.getState().updateProfile(result.id, {
      descriptor: {
        ...current.descriptor,
        program: result.program,
        detected_version: result.version,
      },
      interpreter: result.interpreter ?? current.interpreter,
    });
    if (update.ok) applied += 1;
  }
  return applied;
}
