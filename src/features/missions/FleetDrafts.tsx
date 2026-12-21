import { memo, useId, useMemo, useState } from "react";
import { useI18n } from "../../i18n";
import { metadataText, safePath } from "../../store/metadata";
import { useWorkbenchStore } from "../../store/workbenchStore";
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
  const drafts = useMissionCreateDraftStore(s => s.drafts);
  const composing = useWorkbenchStore(s => !!s.missionCreate);
  const [picked, setPicked] = useState<number>();
  const [discard, setDiscard] = useState<number>();
  const [dismissed, setDismissed] = useState<string>();
  const items = useMemo(() => Object.entries(drafts).flatMap(([key, draft]) => {
    if (!draft.origin || !hasMissionDraftContent(draft)) return [];
    const folder = safePath(draft.repositoryPath);
    const text = metadataText((draft.goal.trim() || draft.instruction?.trim() || "").replace(/\s+/g, " "));
    const title = !text ? t("missions.fleet.untitledDraft") : text === "[redacted]" ? t("missions.fleet.privateDraft")
      : text.length > 80 ? text.slice(0, 80) + "…" : text;
    const pending = !!(draft.createdMission || draft.pendingCreate);
    const { owner, ...origin } = draft.origin;
    return [{ owner, key, origin, pending,
      label: [folder && repositoryName(folder), title].filter(Boolean).join(" · ") }];
  }).sort((a, b) => b.owner - a.owner), [drafts, t]);
  const current = items.find(item => item.owner === picked) ?? items[0];
  const team = savedTeam?.id !== dismissed ? savedTeam : undefined;
  const canDiscard = current && !current.pending && !composing;
  const confirming = canDiscard && discard === current.owner;
  if (!team && !current) return null;
  return <div className="fleet-drafts">
    {team && <div className="fleet-draft-row" data-testid="fleet-saved-team">
      <span role="status"><MissionIcon name="check" />{t("missions.teamPicker.savedOnly", { team: team.label })}</span>
      <button type="button" disabled={disabled} onClick={() => open({ fresh: true, templateId: team.id })}>
        {t("missions.teamPicker.startWithTeam")}
      </button>
      <button type="button" aria-label={t("missions.common.close")} onClick={() => setDismissed(team.id)}>×</button>
    </div>}
    {current && <div className="fleet-draft-row" data-testid="fleet-drafts" onKeyDown={event => {
      if (confirming && event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        setDiscard(undefined);
      }
    }}>
      <strong title={t("missions.fleet.draftScope")}><MissionIcon name="draft" />{t("missions.fleet.draftCount", { count: items.length })}</strong>
      {items.length > 1 && !confirming ? <select aria-label={t("missions.fleet.pickDraft")} value={current.owner}
        onChange={event => setPicked(Number(event.currentTarget.value))}>
        {items.map((item, index) => <option key={item.owner} value={item.owner}>{index + 1}. {item.label}</option>)}
      </select> : <bdi id={labelId} title={current.label}>{current.label}</bdi>}
      {confirming ? <>
        <button type="button" data-testid="fleet-confirm-discard" aria-describedby={labelId} onClick={() => {
          const store = useMissionCreateDraftStore.getState();
          const draft = store.drafts[current.key];
          if (!useWorkbenchStore.getState().missionCreate && draft && !draft.createdMission && !draft.pendingCreate) {
            store.clear(current.key, current.owner);
          }
          setDiscard(undefined);
        }}>{t("missions.fleet.confirmDiscard")}</button>
        <button type="button" onClick={() => setDiscard(undefined)}>{t("missions.common.cancel")}</button>
      </> : <>
        <button type="button" data-testid="fleet-resume-draft" disabled={disabled}
          aria-describedby={items.length === 1 ? labelId : undefined} onClick={() => open(current.origin)}>
          {t(current.pending ? "missions.fleet.reviewDraft" : "missions.fleet.resumeDraft")}
        </button>
        {canDiscard && <button type="button" data-testid="fleet-discard-draft" onClick={() => setDiscard(current.owner)}>
          {t("missions.fleet.discardDraft")}
        </button>}
      </>}
    </div>}
  </div>;
});
