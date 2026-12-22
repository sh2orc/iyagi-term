import { memo, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import { metadataText, safePath } from "../../store/metadata";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { hasMissionDraftContent, useMissionCreateDraftStore } from "./createDraft";
import type { openMissionFromFleet } from "./entryPoints";
import { MissionIcon } from "./MissionIcon";
import { repositoryName } from "./missionStatus";

type Props = {
  open: (options: Parameters<typeof openMissionFromFleet>[1]) => void;
  disabled: boolean;
  savedTeam?: { id: string; label: string };
};

// The list can refresh while typing in the search box. Keep the chosen draft stable by owner.
export const FleetDrafts = memo(function FleetDrafts({ open, disabled, savedTeam }: Props) {
  const { t } = useI18n();
  const labelId = useId();
  const savedId = useId();
  const drafts = useMissionCreateDraftStore(s => s.drafts);
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion);
  const composing = useWorkbenchStore(s => !!s.missionCreate);
  const [picked, setPicked] = useState<number>();
  const [discard, setDiscard] = useState<number>();
  const [dismissed, setDismissed] = useState<string>();
  const cancelButton = useRef<HTMLButtonElement>(null);
  const resumeButton = useRef<HTMLButtonElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<"discard" | "resume" | null>(null);
  const items = useMemo(() => Object.entries(drafts).flatMap(([key, draft]) => {
    if (!draft.origin || !hasMissionDraftContent(draft)) return [];
    const folder = safePath(draft.repositoryPath);
    const text = metadataText((draft.goal.trim() || draft.instruction?.trim() || "").replace(/\s+/g, " "));
    const title = !text ? t("missions.fleet.untitledDraft") : text === "[redacted]" ? t("missions.fleet.privateDraft")
      : text.length > 80 ? text.slice(0, 80) + "…" : text;
    const pending = !!(draft.createdMission || draft.pendingCreate);
    const preview = draft.teamPreview;
    const currentTeam = preview?.clientVersion === clientVersion && preview.templateId === draft.templateId
      && preview.label !== "[redacted]" ? preview : undefined;
    const name = currentTeam?.label ?? "";
    const shortName = name.length > 32 ? name.slice(0, 32) + "…" : name;
    const teamLabel = !draft.teamDraft ? shortName : shortName
      ? t("missions.fleet.editedTeam", { team: shortName }) : t("missions.fleet.customTeam");
    const { owner, ...origin } = draft.origin;
    return [{ owner, key, origin, pending, templateId: draft.templateId, customized: !!draft.teamDraft,
      label: [folder && repositoryName(folder), teamLabel, currentTeam?.hint !== "[redacted]" && currentTeam?.hint, title]
        .filter(Boolean).join(" · ") }];
  }).sort((a, b) => b.owner - a.owner), [drafts, t, clientVersion]);
  const current = items.find(item => item.owner === picked) ?? items[0];
  const team = savedTeam?.id !== dismissed ? savedTeam : undefined;
  const editable = current && !current.pending && !composing;
  const confirming = editable && discard === current.owner;
  useLayoutEffect(() => {
    if (confirming) cancelButton.current?.focus();
    else if (returnFocus.current) {
      (returnFocus.current === "discard" ? discardButton : resumeButton).current?.focus();
      returnFocus.current = null;
    }
  }, [confirming]);
  const cancelDiscard = () => {
    returnFocus.current = "discard";
    setDiscard(undefined);
  };
  const canApplyTeam = editable && team &&
    (current.templateId !== team.id || current.customized);
  const applyTeam = () => {
    if (!team || !canApplyTeam || disabled || confirming || useWorkbenchStore.getState().missionCreate) return;
    // Re-read before switching. A late create response can lock the draft
    // between painting this row and processing the click.
    const { drafts, owners } = useMissionCreateDraftStore.getState();
    const draft = drafts[current.key];
    if (!draft || owners[current.key] !== current.owner || draft.pendingCreate || draft.createdMission) return;
    open({ ...current.origin, templateId: team.id });
  };
  if (!team && !current) return null;
  return <div className="fleet-drafts">
    {team && <div className="fleet-draft-row" data-testid="fleet-saved-team">
      <span id={savedId} role="status"><MissionIcon name="check" />{t("missions.teamPicker.savedOnly", { team: team.label })}</span>
      <button type="button" disabled={disabled} onClick={() => open({ fresh: true, templateId: team.id })}>
        {t("missions.teamPicker.startWithTeam")}
      </button>
      <button type="button" aria-label={t("missions.common.close")} onClick={() => setDismissed(team.id)}>×</button>
    </div>}
    {current && <div className="fleet-draft-row" data-testid="fleet-drafts" onKeyDown={event => {
      if (confirming && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        cancelDiscard();
      }
    }}>
      <strong title={t("missions.fleet.draftScope")}><MissionIcon name="draft" />{t("missions.fleet.draftCount", { count: items.length })}</strong>
      {items.length > 1 && !confirming ? <select id={labelId} aria-label={t("missions.fleet.pickDraft")} title={current.label} value={current.owner}
        onChange={event => setPicked(Number(event.currentTarget.value))}>
        {items.map((item, index) => <option key={item.owner} value={item.owner}>
          {index + 1}. {item.pending && `${t("missions.fleet.reviewDraft")} · `}{item.label}
        </option>)}
      </select> : <bdi id={labelId} title={current.label}>
        {items.length > 1 && `${items.indexOf(current) + 1}. `}{current.label}
      </bdi>}
      {confirming ? <>
        <button type="button" data-testid="fleet-confirm-discard" aria-describedby={labelId} onClick={() => {
          const store = useMissionCreateDraftStore.getState();
          const draft = store.drafts[current.key];
          if (!useWorkbenchStore.getState().missionCreate && draft && !draft.createdMission && !draft.pendingCreate) {
            store.clear(current.key, current.owner);
          }
          returnFocus.current = "resume";
          setDiscard(undefined);
        }}>{t("missions.fleet.confirmDiscard")}</button>
        <button type="button" ref={cancelButton} onClick={cancelDiscard}>{t("missions.common.cancel")}</button>
      </> : <>
        <button type="button" ref={resumeButton} data-testid="fleet-resume-draft" disabled={disabled}
          aria-describedby={items.length === 1 ? labelId : undefined} onClick={() => open(current.origin)}>
          {t(current.pending ? "missions.fleet.reviewDraft"
            : canApplyTeam ? "missions.teamPicker.continueUnchanged" : "missions.fleet.resumeDraft")}
        </button>
        {canApplyTeam && <button type="button" data-testid="fleet-apply-team" disabled={disabled}
          aria-describedby={`${savedId} ${labelId}`} onClick={applyTeam}>
          {t("missions.teamPicker.continueWithTeam")}
        </button>}
        {editable && <button type="button" ref={discardButton} data-testid="fleet-discard-draft" onClick={() => setDiscard(current.owner)}>
          {t("missions.fleet.discardDraft")}
        </button>}
      </>}
    </div>}
  </div>;
});
