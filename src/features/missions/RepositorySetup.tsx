import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { missionSwarmCatalog } from "../../i18n/missionSwarmCatalog";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { isFinishedWorkload } from "../../store/workloadState";
import { getMissionClient } from "./clientAccess";

registerCatalog("missionSwarm", missionSwarmCatalog);

/**
 * Makes "$1" usable as a task's starting point. Starts in the home folder, which must stay outside the repository
 * however the path is written. The first commit is empty (signed like the daemon's own commits), so the files and the
 * index stay as they are; the last argument refuses a branch that already has commits.
 * The first line is what the list of runs shows.
 */
const PREPARE_REPOSITORY = `# Set up a Git repository
home=$(pwd -P)
mkdir -p "$1" && cd "$1" || exit 1
top=$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)
case "$home/" in "\${top%/}/"*) exit 1 ;; esac
git rev-parse --git-dir >/dev/null 2>&1 || git init -q || exit 1
commit=$(git -c user.name="iyagi daemon" -c user.email=daemon@iyagi.local \\
  commit-tree -m "Start" "$(git mktree </dev/null)") || exit 1
git update-ref HEAD "$commit" ""
`;

const POLL_MS = 500;
/** The run may wait for a free slot first. */
const POLLS = 60;

/** Turns a plain, new or empty folder into the Git repository a task needs, without a terminal. */
export function RepositorySetup({ path, disabled, choose, onReady }: {
  path: string; disabled: boolean;
  choose: (path: string) => void;
  /** `focus`: the button that disappears now holds the focus. */
  onReady: (focus: boolean) => void;
}): JSX.Element | null {
  const { t } = useI18n();
  const home = useWorkbenchStore(s => s.homeDir)?.replace(/\/+$/, "");
  const [state, setState] = useState<"idle" | "working" | "failed">("idle");
  const button = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // shortcut: runs /bin/sh, so Windows paths get no button; add git.exe through probe.locateProgram when Windows needs it.
  if (!home?.startsWith("/") || !path.startsWith("/")) return null;
  // A repository around the home folder would offer every private file in it to the agents.
  if (`${home}/`.toLowerCase().startsWith(`${path.replace(/\/+$/, "")}/`.toLowerCase())) {
    // The first terminal opens in the home folder, so this is where most first tasks start: offer a folder to click.
    const example = `${home}/my-app`;
    return <div className="mission-create-notice mission-folder-setup" data-testid="create-folder-home">
      <p className="muted">{t("missions.folderSetup.home")}</p>
      <button type="button" disabled={disabled} onClick={() => choose(example)}><bdi>{example}</bdi></button>
    </div>;
  }

  const prepare = async () => {
    const client = getMissionClient();
    if (disabled || state === "working" || !client) return;
    setState("working");
    try {
      const { workload_id } = await client.workloadLaunch({
        request_id: crypto.randomUUID(), profile_id: "git", cwd: home,
        program: "/bin/sh", argv: ["-c", PREPARE_REPOSITORY, "sh", path], env_overrides: {},
        mode: "managed", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1, max_duration_ms: 30_000,
        policy: { reservation_bytes: "67108864", cpu_slots: 1, enforcement: "observe",
          memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
      });
      for (let i = 0; i < POLLS && mounted.current; i++) {
        const ended = useWorkbenchStore.getState().workloads.some(run => run.workload_id === workload_id && isFinishedWorkload(run.state));
        if (await client.repositoryInspect({ path }).then(() => true, () => false)) {
          if (mounted.current) onReady(document.activeElement === button.current);
          return;
        }
        if (ended) break;
        await new Promise(resolve => setTimeout(resolve, POLL_MS));
      }
    } catch { /* The sentence below covers a refused launch too. */ }
    setState("failed");
  };

  return <div className="mission-create-notice mission-folder-setup" data-testid="create-folder-setup">
    <p className="muted">{t("missions.folderSetup.hint")}</p>
    {state === "failed" && <p role="alert">{t("missions.folderSetup.failed")}</p>}
    {/* aria-disabled keeps the focus here while the run works. */}
    <button ref={button} type="button" disabled={disabled} aria-disabled={state === "working"} onClick={() => void prepare()}>
      {t(state === "working" ? "missions.folderSetup.working" : "missions.folderSetup.action")}
    </button>
  </div>;
}
