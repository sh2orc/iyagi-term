import { createContext, type ReactNode, useContext, useEffect, useMemo } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { useFleetStatus } from "./FleetProgress";
import { isRunningMissionState } from "./missionStatus";
import { FleetProgressContext, useFleetProgressSource } from "./useFleetProgress";

const RunStatus = createContext<ReturnType<typeof useFleetStatus>["status"]>(null!);

type Props = {
  rows: readonly { mission: Mission; group: string }[];
  filter: string;
  listed: ReadonlyMap<string, Mission>;
  refreshKey: string;
  cliByBinding: ReadonlyMap<string, string> | null;
  children: ReactNode;
};

/** 목록의 실행 중인 작업만 관제 카드와 같은 mission.progress로 모아 읽는다. */
export function MissionRunStatus(props: Props) {
  const { listed, refreshKey } = props;
  const source = useFleetProgressSource(refreshKey);
  // 읽는 동안 요약이 먼저 갱신돼도 받은 응답을 버리지 않는다.
  useEffect(() => { source.reconcileSummaries(listed); }, [source, listed]);
  return <FleetProgressContext.Provider value={source}><RunningRows {...props} /></FleetProgressContext.Provider>;
}

function RunningRows({ rows, filter, refreshKey, cliByBinding, children }: Props) {
  const { t } = useI18n();
  const running = useMemo(() => rows.flatMap(({ mission, group }) =>
    isRunningMissionState(mission.state) && (filter === "all" || filter === group) ? [mission] : []), [rows, filter]);
  const { status } = useFleetStatus(t, running, refreshKey, cliByBinding);
  return <RunStatus.Provider value={status}>{children}</RunStatus.Provider>;
}

/** 실행 중인 작업의 실행 상태별 수와 CLI. 응답이 없으면 기본 CLI만 남는다. */
export function MissionRunSummary({ mission }: { mission: Mission }) {
  const { activity, cli, note, auto } = useContext(RunStatus)(mission);
  return <>
    {activity?.content}
    {cli && <span>{cli}</span>}
    {note && <span className="fleet-note" data-auto={auto || undefined}>{note}</span>}
  </>;
}
