import type { KeyboardEvent } from "react";
import type { Role } from "../../generated/Role";
import { useI18n } from "../../i18n";
import { REVIEWED_TEAM_ROLES } from "./configuration";
import type { MissionTeamDraft } from "./createDraft";
import { roleLabel } from "./labels";
import type { TeamOption } from "./QuickSetup";
import "./teamAssignmentHistory.css";

// Drafts are immutable. Never keep credentials, consent, a probe result or a
// team name in the undo stack. Detected option IDs can contain local paths.
export type Assignment = Omit<MissionTeamDraft, "teamName">;
export type HistoryAction = "undo" | "redo";
type History = { undo: Assignment[]; redo: Assignment[]; last: "edit" | HistoryAction };
export const emptyHistory: History = { undo: [], redo: [], last: "edit" };
const limit = 10;

export function advanceHistory(history: History, current: Assignment, action: History["last"]): History {
  if (action === "undo") {
    return { undo: history.undo.slice(0, -1), redo: [...history.redo, current], last: action };
  }
  return {
    undo: [...history.undo, current].slice(-limit),
    redo: action === "redo" ? history.redo.slice(0, -1) : [],
    last: action,
  };
}

export function assignmentShortcut(event: KeyboardEvent<HTMLElement>): HistoryAction | undefined {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
      event.altKey || event.ctrlKey === event.metaKey ||
      (event.target as Element).closest("input, textarea, [contenteditable], .mission-model-finder")) return;
  const key = event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  if (key === "y" && event.ctrlKey && !event.shiftKey) return "redo";
}

interface Props {
  current: Assignment;
  baseline?: Assignment;
  restoreRoles: (roles: Role[]) => void;
  history: History;
  choices: TeamOption[];
  name: (choice: TeamOption) => string;
  requireReview: boolean;
  copiedTeam: string;
  disabled: boolean;
  move: (action: HistoryAction) => void;
}

export function TeamAssignmentHistory({ current, baseline, restoreRoles, history, choices, name, requireReview, copiedTeam, disabled, move }: Props) {
  const { t } = useI18n();
  const before = (history.last === "undo" ? history.redo : history.undo).at(-1);
  if (!before && !baseline) return null;
  const describe = (draft: Assignment, role: Role) => {
    const id = draft.picks[role];
    const choice = id ? choices.find(option => option.id === id && option.roles.includes(role)) : undefined;
    const stored = choice && "saved" in choice.source ? choice.source.saved.effort : null;
    const effort = id ? draft.roleEfforts?.[role] ?? draft.efforts[id] ?? stored ?? "" : "";
    const label = !id ? t("missions.teamPicker.unassigned") : !choice ? t("missions.team.unavailable") : name(choice);
    return { id, label, effort, saved: !!choice && "saved" in choice.source };
  };
  const compare = (first: Assignment, second: Assignment) => REVIEWED_TEAM_ROLES.flatMap(role => {
    const from = describe(first, role);
    const to = describe(second, role);
    if (from.id === to.id && from.effort === to.effort) return [];
    const sourceChanged = from.saved !== to.saved && from.label === to.label;
    const display = (item: typeof from) => [
      item.label,
      sourceChanged && t(item.saved ? "missions.settings.savedConnections" : "missions.modelFinder.detected"),
      item.id && (from.effort || to.effort) && "Effort " + (item.effort || t("missions.settings.effortDefault")),
    ].filter(Boolean).join(" · ");
    return [{ role, from: display(from), to: display(to), canRestore: from.saved || (!from.id && role === "integrator") }];
  });
  const changes = before ? compare(before, current) : [];
  const differences = baseline ? compare(baseline, current).filter(({ role }) => requireReview || role !== "reviewer") : [];
  if (!before && !differences.length) return null;
  const scope = changes.length === 1 ? roleLabel(t, changes[0].role)
    : changes.length ? t("missions.teamPicker.roleCount", { count: changes.length }) : t("missions.teamPicker.assignment");
  const summary = copiedTeam ? t("missions.savedTeams.copied", { team: copiedTeam })
    : t(history.last === "undo" ? "missions.teamPicker.undone" : history.last === "redo"
      ? "missions.teamPicker.redone" : "missions.teamPicker.edited", { scope });
  const preview = (action: HistoryAction) => {
    const target = history[action].at(-1);
    if (!target) return undefined;
    const shortcut = action === "undo" ? "⌘Z / Ctrl+Z" : "⇧⌘Z / Ctrl+Shift+Z";
    const rows = compare(current, target).map(({ role, to }) => roleLabel(t, role) + " → " + to);
    return [shortcut, ...rows].join("\n");
  };
  const restore = (button: HTMLButtonElement, roles: Role[]) => {
    button.closest("details")?.querySelector("summary")?.focus({ preventScroll: true });
    restoreRoles(roles);
  };
  const rows = (items: typeof changes, saved: boolean) => <dl>
    {items.map(({ role, from, to, canRestore }) => <div key={role}
      data-changed-role={saved ? undefined : role} data-saved-role={saved ? role : undefined}>
      <dt>{roleLabel(t, role)}{role === "reviewer" && !requireReview && " · " + t("missions.teamPicker.reviewOff")}</dt>
      <dd>
        <span className="mission-sr-only">{t(saved ? "missions.teamPicker.savedValue" : "missions.teamPicker.before")} </span><bdi>{from}</bdi>
        <span aria-hidden="true"> → </span>
        <span className="mission-sr-only">{t("missions.teamPicker.after")} </span><bdi>{to}</bdi>
        {saved && canRestore && <button type="button" className="link" data-restore-role={role} disabled={disabled}
          aria-label={t("missions.teamPicker.restoreRole", { role: roleLabel(t, role) })}
          onClick={event => restore(event.currentTarget, [role])}>{t("missions.teamPicker.restoreSaved")}</button>}
      </dd>
    </div>)}
  </dl>;
  const showSaved = differences.length > 0;
  const matchesSaved = baseline && !showSaved && changes.some(({ role }) => role !== "reviewer" || requireReview);
  const title = showSaved ? t("missions.teamPicker.savedDifferences", { count: differences.length })
    : matchesSaved ? t("missions.teamPicker.matchesSaved") : summary;
  const sameRows = changes.length === differences.length && changes.every((row, i) =>
    row.role === differences[i].role && row.from === differences[i].from && row.to === differences[i].to);
  return <div className={"mission-assignment-history" + (copiedTeam ? " saved-team-receipt" : "")}>
    {showSaved || changes.length ? <details>
      <summary><span role="status">{title}</span></summary>
      {matchesSaved && <span>{summary}</span>}
      {differences.length > 1 && differences.every(item => item.canRestore) &&
        <button type="button" className="link" data-testid="restore-changed-roles" disabled={disabled}
          onClick={event => restore(event.currentTarget, differences.map(item => item.role))}>
          {t("missions.teamPicker.restoreAll", { count: differences.length })}
        </button>}
      {rows(showSaved ? differences : changes, showSaved)}
      {showSaved && !sameRows && changes.length > 0 && <details>
        <summary>{summary}</summary>
        {rows(changes, false)}
      </details>}
    </details> : <span role="status">{summary}</span>}
    {before && <div className="mission-assignment-actions">
      {history.undo.length > 0 && <button type="button" className="link" disabled={disabled}
        title={preview("undo")} aria-keyshortcuts="Control+Z Meta+Z" onClick={() => move("undo")}>{t("missions.teamPicker.undo")}</button>}
      {history.redo.length > 0 && <button type="button" className="link" disabled={disabled}
        title={preview("redo")} aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" onClick={() => move("redo")}>{t("missions.teamPicker.redo")}</button>}
    </div>}
  </div>;
}
