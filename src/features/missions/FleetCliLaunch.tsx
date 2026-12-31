import { useContext, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { CliLaunch, useCliScan } from "../../app/CliLaunch";
import { ControllerContext, useController } from "../../app/controllerContext";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import "./cliUseI18n";
import { terminalRepositoryHints } from "./entry";
import "./fleetCliLaunch.css";
import { useMissionStore, type MissionStoreState } from "./store";

const OTHER = "";

/** 최근 AI 작업의 폴더. 새 AI 작업의 최근 폴더와 같은 기준이다. */
function recentTaskFolders(missions: MissionStoreState["missions"]): string[] {
  const latest = Object.values(missions).filter(mission => !mission.archived_at && mission.repository_path.trim())
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return [...new Set(latest.map(mission => mission.repository_path))].slice(0, 6);
}

function Launcher() {
  const { t } = useI18n();
  const controller = useController();
  const cli = useCliScan();
  const open = useWorkbenchStore(useShallow(terminalRepositoryHints));
  const missions = useMissionStore(state => state.missions);
  const recent = useMemo(() => recentTaskFolders(missions), [missions]);
  const folders = [...new Set([...open, ...recent, controller.defaultCwd()])];
  const [chosen, setChosen] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const listed = chosen === OTHER || (chosen !== null && folders.includes(chosen)) ? chosen : folders[0];
  const folder = listed === OTHER ? typed.trim() : listed;
  return <>
    <label>{t("missions.cliStart.folder")}
      <select value={listed} onChange={event => {
        const next = event.currentTarget.value;
        // 비슷한 경로를 고쳐 쓸 수 있게 고르던 폴더에서 이어서 적는다.
        if (next === OTHER) setTyped(folder);
        setChosen(next);
      }}>
        {folders.map(path => <option key={path} value={path}>{path}</option>)}
        <option value={OTHER}>{t("missions.cliStart.otherFolder")}</option>
      </select>
    </label>
    {listed === OTHER && <label>{t("missions.cliStart.folderPath")}
      <input spellCheck={false} value={typed} placeholder={t("missions.cliStart.blank", { path: folders[0] })}
        onChange={event => setTyped(event.currentTarget.value)} />
    </label>}
    <CliLaunch cli={cli} cwd={folder || folders[0]} />
    {/* 찾지 못했을 때의 안내가 가리키는 단추. */}
    {!cli.programs?.size && <button type="button"
      onClick={() => useWorkbenchStore.getState().openModal({ kind: "managed-run" })}>{t("app.empty.managedRun")}</button>}
  </>;
}

/** 통합 관제에서 바로 AI CLI를 시작한다. 실행 중인 AI가 없으면 펼쳐 둔다. */
export function FleetCliLaunch({ empty }: { empty: boolean }): JSX.Element | null {
  const { t } = useI18n();
  const controller = useContext(ControllerContext);
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? empty;
  if (!controller) return null;
  return <details className="fleet-cli-launch" open={open}>
    <summary onClick={event => {
      event.preventDefault();
      setChoice(!open);
    }}>{t("missions.cliStart.title")}</summary>
    {/* 고르는 중에 AI가 감지돼도 접지 않는다. */}
    {open && <div onFocus={() => setChoice(true)}><Launcher /></div>}
  </details>;
}
