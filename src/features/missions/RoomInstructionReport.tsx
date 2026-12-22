import { memo, useMemo, useState, useSyncExternalStore } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { sendRoomInstruction } from "./messageSubmission";

type Outcome = Awaited<ReturnType<typeof sendRoomInstruction>>;
type Report = {
  version: number;
  label: string;
  teams: Pick<Mission, "id" | "title" | "repository_path" | "repository_id">[];
  outcomes: Outcome[];
  stopped: boolean;
  busy: boolean;
};

// One report per open dashboard. Only the running send holds the body and full missions.
export function createInstructionLog() {
  const listeners = new Set<() => void>();
  let report: Report | undefined;
  function update(next: Report) {
    report = next;
    for (const listener of listeners) listener();
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read: () => report,
    busy: () => !!report?.busy,
    stop() {
      if (report?.busy && !report.stopped) update({ ...report, stopped: true });
    },
    async send(label: string, targets: Mission[], text: string, current: (m: Mission) => boolean) {
      if (report?.busy) return;
      const version = getMissionClientVersion();
      const teams = targets.map(({ id, title, repository_path, repository_id }) => ({ id, title, repository_path, repository_id }));
      const outcomes: Outcome[] = [];
      update({ version, teams, label, outcomes: [], busy: true, stopped: false });
      for (const mission of targets) {
        if (report?.stopped || version !== getMissionClientVersion()) break;
        let outcome: Outcome;
        try {
          outcome = await sendRoomInstruction(mission, text, () => current(mission));
        } catch {
          outcome = "review";
        }
        outcomes.push(outcome);
        if (outcomes.length < teams.length && !report?.stopped && version === getMissionClientVersion()) {
          update({ version, teams, label, outcomes: [...outcomes], busy: true, stopped: false });
        }
      }
      update({ version, teams, label, outcomes, busy: false, stopped: outcomes.length < teams.length });
    },
  };
}

export type InstructionLog = ReturnType<typeof createInstructionLog>;

export const RoomInstructionReport = memo(function RoomInstructionReport({ log, expanded, missions, locate }: {
  log: InstructionLog;
  expanded?: boolean;
  missions?: Mission[];
  locate?: (id: string) => void;
}) {
  const { t } = useI18n();
  const version = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const report = useSyncExternalStore(log.subscribe, log.read, log.read);
  const [onlyUnconfirmed, setOnlyUnconfirmed] = useState(false);
  const hasReport = !!report;
  const rooms = useMemo(() => hasReport && missions ? new Map(missions.map(m => [m.id, m])) : undefined,
    [missions, hasReport]);
  if (!report || report.version !== version) return null;
  const { teams, outcomes, busy, stopped } = report;
  const total = teams.length;
  const saved = outcomes.filter(result => result === "saved").length;
  const mixed = !busy && saved > 0 && saved < total;
  const summary = busy ? t("missions.space.sending", { count: outcomes.length, total })
    : t("missions.space.summary", { count: saved, total });
  const filter = mixed && <button type="button" className="fleet-unconfirmed" aria-pressed={onlyUnconfirmed}
    onClick={() => setOnlyUnconfirmed(!onlyUnconfirmed)}>
    {t("missions.space.unconfirmed", { count: total - saved })}
  </button>;
  const rows = <div className="fleet-recipients">
    {teams.map((team, index) => {
      const result = outcomes[index] ?? (busy && index === outcomes.length ? "inFlight"
        : stopped ? "notSent" : "queued");
      if (mixed && onlyUnconfirmed && result === "saved") return null;
      const room = rooms?.get(team.id);
      return <div className="fleet-receipt" key={team.id}>
        <span><bdi>{team.title || t("missions.tabTitle")}</bdi> · <bdi>{team.repository_path}</bdi> · {team.id}</span>
        <b data-result={result}>{t(`missions.space.${result}`)}</b>
        {!busy && locate && room && room.repository_id === team.repository_id && room.repository_path === team.repository_path &&
          <button type="button" onClick={() => locate(team.id)}
            aria-label={t("missions.space.findTeam", { name: team.title || team.id })}>
            {t("missions.space.findRoom")}
          </button>}
      </div>;
    })}
  </div>;
  if (!expanded) return <details className="fleet-last-report">
    <summary>{t("missions.space.lastReport")} · <bdi>{report.label}</bdi> · {summary}</summary>
    {filter}
    {rows}
  </details>;
  return <>
    {filter}
    {rows}
    <div>
      <span role="status">{summary}</span>
      {busy && !stopped && outcomes.length + 1 < total &&
        <button type="button" onClick={log.stop}>{t("missions.space.stop")}</button>}
    </div>
  </>;
});
