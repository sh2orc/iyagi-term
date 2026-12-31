import { useContext } from "react";
import { ControllerContext } from "../../app/controllerContext";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import { useI18n } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { missionSwarmCatalog } from "../../i18n/missionSwarmCatalog";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { runtimeNames } from "./labels";

registerCatalog("missionSwarm", missionSwarmCatalog);

/** What starts each CLI's own sign-in. Gemini asks on its first screen. */
const SIGN_IN: Partial<Record<DetectedRuntime["runtime"], string[]>> =
  { codex: ["login"], claude: ["auth", "login"], kimi: ["login"], gemini: [] };

/** Runs the CLI's own sign-in in a terminal, so nobody has to know or type the command. */
export function CliSignIn({ cli, disabled, onOpen }: {
  cli: DetectedRuntime; disabled?: boolean;
  /** Before the form closes: keep what has no draft of its own. */
  onOpen?: () => void;
}): JSX.Element | null {
  const { t } = useI18n();
  const controller = useContext(ControllerContext);
  const unsaved = useWorkbenchStore(s => s.page === "settings" && s.profileDirty);
  const argv = SIGN_IN[cli.runtime], name = runtimeNames[cli.runtime];
  if (!controller || !argv || cli.installation !== "verified" || !cli.program) return null;
  return <button type="button" className="link" disabled={disabled || unsaved} title={unsaved ? t("profile.closeUnsaved") : undefined}
    onClick={() => {
      const origin = useWorkbenchStore.getState().activeTabId;
      // Detection reads this computer's sign-in, even when the focused terminal is on another host.
      if (!controller.newTerminal({ program: cli.program, argv, label: name }, "local")) return;
      onOpen?.();
      const { closeMissionCreate, setPage, activeTabId: opened, focusedLeafId: leaf } = useWorkbenchStore.getState();
      // The task form covers the terminal. Its draft stays and opening it again repeats the detection.
      closeMissionCreate();
      setPage("terminal");
      if (!origin || opened === origin) return;
      // The tab closes when the sign-in ends and its neighbour takes over: any tab. Go back to where this
      // started, unless the person has moved on to another tab, moved the pane or opened a form meanwhile.
      const stop = useWorkbenchStore.subscribe((next, prev) => {
        if (next.tabs.some(tab => tab.id === opened)) return;
        stop();
        if (prev.activeTabId === opened && !next.missionCreate && !(leaf && next.panes[leaf])) next.setActiveTab(origin);
      });
    }}>{t("missions.swarm.signIn", { name })}</button>;
}
