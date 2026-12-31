import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import type { Binding } from "../../generated/Binding";
import { useI18n } from "../../i18n";
import { useWorkbenchStore, type WorkbenchState } from "../../store/workbenchStore";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { useMissionCreateDraftStore } from "./createDraft";
import { requestNewMission, returnToMissionFleet, useMissionEntryState } from "./entryPoints";
import { StaleActionError } from "./errors";
import { missionReadGuard, observeMissionConnection } from "./missionConnection";
import { QuickSetup, type PrepareRoles } from "./QuickSetup";
import { createMissionTeamSaver } from "./saveMissionTeam";
import { MissionIcon } from "./MissionIcon";

// Team setup has its own lifetime. It never claims or changes the mission draft before save.
export function MissionTeamCreate({ request }: { request: NonNullable<WorkbenchState["missionCreate"]> }) {
  const version = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion);
  return <TeamEditor key={version} clientVersion={version} request={request} />;
}

function TeamEditor({ request, clientVersion }: {
  request: NonNullable<WorkbenchState["missionCreate"]>; clientVersion: number;
}) {
  const { t } = useI18n();
  const entry = useMissionEntryState();
  const client = getMissionClient();
  const terminal = useWorkbenchStore(state => state.page === "terminal");
  const [templates, setTemplates] = useState<TeamTemplate[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [restored] = useState(() => {
    const team = useMissionCreateDraftStore.getState().team;
    return team?.clientVersion === clientVersion ? team : undefined;
  });
  const [review, setReview] = useState(restored?.review ?? true);
  const [selection, setSelection] = useState(restored?.selection);
  const nameInput = useRef(restored?.name ?? "");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const busy = saving || testing;
  const [saveTeam] = useState(() => restored?.saveTeam ?? createMissionTeamSaver());
  const prepare = useRef<PrepareRoles | null>(null);
  const pending = useRef(false);
  const close = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(observeMissionConnection, []);
  useEffect(() => {
    if (!client || !terminal) return;
    let active = true;
    setFailed(false);
    setTemplates(null);
    void client.templateList({ repository_id: null }).then(result => {
      if (active) setTemplates(result.templates);
    }, () => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [client, terminal, refresh]);

  const rememberTeam = (always = false) => {
    const name = nameInput.current;
    // Keep manual picks and the retry receipt. Suggestions and consent are rechecked on entry.
    useMissionCreateDraftStore.setState({ team: always || name.trim() || selection || !review
      ? { clientVersion, name, review, selection, saveTeam } : undefined });
  };
  const leave = () => {
    if (pending.current || useWorkbenchStore.getState().missionCreate !== request) return;
    rememberTeam();
    returnToMissionFleet(request);
  };
  const settings = (bindingId?: string) => {
    if (pending.current || useWorkbenchStore.getState().missionCreate !== request) return;
    rememberTeam();
    useWorkbenchStore.getState().openSettings("missions", bindingId);
  };
  const save = async (name: string, saveOnly = false) => {
    if (!client || !prepare.current || pending.current || !templates || !entry.enabled) return;
    const current = missionReadGuard(client);
    pending.current = true;
    setSaving(true);
    try {
      const bindings: Binding[] = [];
      const assigned = await prepare.current(binding => bindings.push(binding));
      if (!assigned || useWorkbenchStore.getState().missionCreate !== request) return;
      if (!current()) throw new StaleActionError();
      const team = await saveTeam(client, name, assigned, review, {
        bindings, saveOnly, current: () => current() && useWorkbenchStore.getState().missionCreate === request,
      });
      if (useWorkbenchStore.getState().missionCreate !== request) return;
      if (!current()) throw new StaleActionError();
      useMissionCreateDraftStore.setState({ team: undefined });
      if (saveOnly) {
        returnToMissionFleet(request, { id: team.id, label: team.label, clientVersion });
      } else {
        requestNewMission(undefined, team.id, "select");
      }
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  return <div className="mission-create mission-team-create" data-testid="mission-team-create"
    onKeyDown={event => {
      event.stopPropagation();
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (!event.repeat) leave();
      } else if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey
        && event.target === (event.shiftKey ? close.current : back.current)) {
        event.preventDefault();
        (event.shiftKey ? back.current : close.current)?.focus();
      }
    }}>
    <header className="mission-create-heading">
      <h2><MissionIcon name="team" />{t(restored ? "missions.fleet.resumeTeam" : "missions.fleet.createTeam")}</h2>
      <button ref={close} type="button" className="icon-button" disabled={busy}
        onClick={leave} aria-label={t("missions.common.close")}>×</button>
    </header>
    <p className="muted mission-create-subtitle">{t("missions.fleet.createTeamHint")}</p>
    {!client || !entry.enabled ? <p role="alert">{t(entry.reasonKey ?? "missions.sync.noClient")}</p> : <>
      {failed ? <div role="alert">{t("missions.create.teamLoadError")}{" "}
        <button type="button" onClick={() => setRefresh(value => value + 1)}>{t("missions.common.retry")}</button>
      </div> : !templates && <p role="status">{t("missions.create.teamLoading")}</p>}
      <div className="mission-create-field mission-create-quick-setup">
        <QuickSetup client={client} compact onOpenSettings={busy ? undefined : () => settings()}
          missionTeam={{ createTeam: true, autoAssign: true, templates: templates ?? [], requireReview: review, onReview: setReview,
            initialName: restored?.name, onNameChange: value => { nameInput.current = value; },
            draft: selection, onDraft: setSelection,
            sessionCheck: {
              policy: { full_access: false, allow_network: false },
              begin: () => {
                if (pending.current || !templates || useWorkbenchStore.getState().missionCreate !== request) return;
                pending.current = true;
                setTesting(true);
                return () => { pending.current = false; setTesting(false); };
              },
            },
            disabled: busy || !templates, prepare, onSave: save, onSessionSettings: settings, saving,
            // Even an untouched form is offered as “continue” in the fleet once the sign-in ends.
            onSignIn: () => rememberTeam(true) }} />
      </div>
    </>}
    <button type="button" className="mission-team-back" ref={back} disabled={busy} onClick={leave}>
      ← {t("missions.fleet.backToFleet")}
    </button>
  </div>;
}
