import type { OutlineProposal, OutlineStep } from "./outline";
import type { DaemonClient } from "../daemon/client";
import type { MissionCreateParams } from "../../generated/MissionCreateParams";
import type { Role } from "../../generated/Role";
import type { createMissionTeamSaver } from "./saveMissionTeam";
import type { SwarmDraft } from "./swarm";
import { create } from "zustand";
import { auditText, safePath } from "../../store/metadata";

export interface RequirementDraft {
  key: number;
  text: string;
  verificationId: string;
  human: boolean;
}

export interface CreatedMissionDraft {
  id: string;
  revision: string;
  title: string;
  /** Reuse the daemon receipt if the start request may already have succeeded. */
  pendingStartId?: string;
  groupNoticeKey?: "missions.groups.attachFailed" | "missions.groups.keptAssignment";
  recreateReason?: string;
}

export interface OutlineUndo {
  proposal: OutlineProposal;
  requirements: RequirementDraft[];
  applied: { goal: string; steps: OutlineStep[]; requirements: RequirementDraft[] };
}

// IDs for detected models can contain the CLI path. Keep these choices in the
// current workbench only, outside reloadDraft and without experimental consent.
export interface MissionTeamDraft {
  picks: Partial<Record<Role, string>>;
  efforts: Record<string, string>;
  /** Overrides apply only to the current pick. An empty string selects the model default. */
  roleEfforts?: Partial<Record<Role, string>>;
  compact: boolean;
  teamName: string;
}

/** One in-memory selection per team in this mission draft. Never copied to reloadDraft. */
export interface MissionTeamEdit {
  templateId: string | null;
  revision?: string;
  clientVersion: number;
  draft: MissionTeamDraft;
}

export interface MissionCreateDraft {
  /** Entry identity is independent of the folder edited in the form. Never copied to reload storage. */
  origin?: { owner: number; path: string; goal?: string | null; followUpOf?: string | null; sameGoalOf?: string | null; draftId?: number };
  teamChosen?: boolean;
  limitsEdited?: boolean;
  repositoryPath: string;
  /** 검증 미지원 기본값을 이미 적용한 저장소. 사용자가 이후 바꾼 확인 방식을 보존한다. */
  humanDefaultsRepositoryId?: string;
  locationOpen: boolean;
  includeUncommitted: boolean;
  goal: string;
  /** 원본 조회가 실패한 뒤 아직 목표를 편집하지 않은 초안만 다시 채운다. */
  awaitingOriginalGoal?: boolean;
  steps?: OutlineStep[];
  instruction?: string;
  outlineTemplateName?: string;
  proposal?: OutlineProposal | null;
  undo?: OutlineUndo | null;
  groupId?: string;
  templateId: string | null;
  /** The CLI swarm on screen instead of a saved team. */
  swarm?: SwarmDraft;
  /** Last known team name and one-step switch history belong to this window only. */
  teamPreview?: { templateId: string; revision: string; label: string; hint?: string; clientVersion: number };
  appliedTeam?: {
    id: string;
    clientVersion: number;
    previous?: { templateId: string | null; revision?: string; chosen: boolean; edited: boolean };
  };
  teamDraft?: MissionTeamDraft;
  teamEdits?: MissionTeamEdit[];
  primaryOnly?: boolean;
  reviewChoice: boolean | null;
  requirements: RequirementDraft[];
  maxParallel: number;
  /** maxParallel still follows the number of CLIs. */
  autoParallel?: boolean;
  maxAttempts: number;
  timeLimitMs: number;
  timeLimitText: string;
  costCap: string;
  unknownCost: "block" | "allow_with_notice" | null;
  allowNetwork: boolean;
  autoPlan: boolean;
  fullAccess?: boolean;
  createdMission: CreatedMissionDraft | null;
  /** 같은 연결에서 응답 유실 후 재시도할 때만 사용한다. reloadDraft에는 포함하지 않는다. */
  pendingCreate?: { client: DaemonClient; key: string; params: MissionCreateParams } | null;
}

export interface FleetTeamDraft {
  clientVersion: number;
  name: string;
  review: boolean;
  selection?: MissionTeamDraft;
  saveTeam: ReturnType<typeof createMissionTeamSaver>;
}

interface MissionCreateDraftState {
  team?: FleetTeamDraft;
  /** The form without a folder was opened over a terminal that had not reported its folder yet. */
  folderPending?: boolean;
  drafts: Record<string, MissionCreateDraft>;
  owners: Record<string, number>;
  claim(key: string, owner: number): MissionCreateDraft | null;
  save(key: string, owner: number, draft: MissionCreateDraft): void;
  clear(key: string, owner: number): void;
}

let ownerSeed = 0;

export function nextMissionCreateDraftOwner(): number {
  ownerSeed += 1;
  return ownerSeed;
}

export const useMissionCreateDraftStore = create<MissionCreateDraftState>((set, get) => ({
  drafts: {},
  owners: {},

  claim: (key, owner) => {
    const draft = get().drafts[key] ?? null;
    set((state) => ({ owners: { ...state.owners, [key]: owner } }));
    return draft;
  },

  save: (key, owner, draft) => {
    set((state) => {
      // An older asynchronous submission must not overwrite a newly opened panel.
      if (state.owners[key] !== owner) return state;
      return { drafts: { ...state.drafts, [key]: draft } };
    });
  },

  clear: (key, owner) => {
    set((state) => {
      if (state.owners[key] !== owner) return state;
      const drafts = { ...state.drafts };
      const owners = { ...state.owners };
      delete drafts[key];
      delete owners[key];
      return { drafts, owners };
    });
  },
}));

export function resetMissionCreateDraftsForTests(): void {
  useMissionCreateDraftStore.setState({ drafts: {}, owners: {}, team: undefined, folderPending: undefined });
}

const reloadKey = "iyagi.mission.create-reload.v1";
const reloadLimit = 512 * 1024;

// Chromium은 복제 탭에 방문 기록과 sessionStorage를 복사하지만 창 이름은 복사하지 않는다.
// pagehide 시점에는 이미 다음 문서의 창 이름이 정해져 있으므로 작성 중에만 표시해 둔다.
export function markMissionTab() {
  if (window.name) return;
  const name = reloadKey + "." + crypto.getRandomValues(new Uint32Array(4)).join("-");
  window.name = name;
  return () => { if (window.name === name) window.name = ""; };
}

function safeInput(value: string): string {
  return typeof value === "string" && auditText(value) !== "[redacted]" ? value : "";
}

/** A swarm read back from storage. Unknown or damaged picks leave the suggested crew in place. */
export function safeSwarm(value: SwarmDraft | null | undefined): SwarmDraft | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { picks, lead } = value;
  const valid = Array.isArray(picks) && picks.length <= 16 && picks.every(pick => pick && typeof pick.effort === "string"
    && safeInput(pick.key) && safeInput(pick.model));
  return { ...(valid && { picks: picks.map(({ key, model, effort }) => ({ key, model, effort: safeInput(effort) })) }),
    ...(lead && safeInput(lead) && { lead }) };
}

// 작성 화면의 입력만 허용한다. AI 지시·제안, 실행 권한, 생성된 작업의 재시도 정보는 복사하지 않는다.
function reloadDraft(draft: MissionCreateDraft): MissionCreateDraft {
  // 손상된 행도 자리를 유지해 다른 입력과 선행 작업 번호가 밀리지 않게 한다.
  const requirements = draft.requirements.slice(0, 32).map((item, key) => ({
    key, text: safeInput(item?.text), human: item?.human === true, verificationId: safeInput(item?.verificationId),
  }));
  const steps = (Array.isArray(draft.steps) ? draft.steps : []).slice(0, 32).map((step, index) => ({
    text: safeInput(step?.text),
    after: Array.isArray(step?.after) ? step.after.filter(n => Number.isInteger(n) && n > 0 && n <= index) : [],
  }));
  return {
    repositoryPath: safePath(draft.repositoryPath) ?? "",
    humanDefaultsRepositoryId: safeInput(draft.humanDefaultsRepositoryId ?? "") || undefined,
    goal: safeInput(draft.goal), steps, requirements,
    locationOpen: draft.locationOpen === true,
    includeUncommitted: draft.includeUncommitted === true,
    groupId: safeInput(draft.groupId ?? "") || undefined,
    templateId: safeInput(draft.templateId ?? "") || null,
    ...(draft.primaryOnly === true && { primaryOnly: true }),
    swarm: safeSwarm(draft.swarm),
    reviewChoice: typeof draft.reviewChoice === "boolean" ? draft.reviewChoice : null,
    maxParallel: Number.isInteger(draft.maxParallel) ? draft.maxParallel : 4,
    ...(draft.autoParallel === true && { autoParallel: true }),
    maxAttempts: Number.isInteger(draft.maxAttempts) ? draft.maxAttempts : 2,
    timeLimitMs: Number.isSafeInteger(draft.timeLimitMs) ? draft.timeLimitMs : 3600000,
    timeLimitText: safeInput(draft.timeLimitText), costCap: safeInput(draft.costCap),
    unknownCost: null, allowNetwork: false, fullAccess: false, autoPlan: draft.autoPlan === true, createdMission: null,
  };
}

export function missionDraftKey(path: string, goal?: string | null, followUpOf?: string | null, sameGoalOf?: string | null, draftId?: number) {
  if (draftId !== undefined) return `fleet:${draftId}`;
  // 같은 미션의 원본 조회 성공 여부가 달라져도 편집 중인 초안은 하나다.
  return JSON.stringify([path, sameGoalOf ? null : goal ?? null, followUpOf?.trim() || null, sameGoalOf ?? null]);
}

/** A mount, automatic model suggestion or repository inspection alone is not a user draft. */
export function hasMissionDraftContent(draft: MissionCreateDraft): boolean {
  return !!(draft.createdMission || draft.pendingCreate || draft.goal.trim() || draft.instruction?.trim()
    || draft.proposal || draft.steps?.length || draft.outlineTemplateName?.trim() || draft.teamDraft || draft.teamEdits?.length || draft.swarm?.picks || draft.groupId
    || draft.allowNetwork || draft.costCap.trim() || draft.reviewChoice !== null || draft.unknownCost !== null
    || draft.teamChosen || draft.limitsEdited || draft.primaryOnly || !draft.autoPlan || !draft.fullAccess || !draft.includeUncommitted
    || draft.requirements.some(row => row.text.trim() || row.verificationId)
    || (draft.origin && draft.repositoryPath.trim() && draft.repositoryPath !== draft.origin.path));
}

let fleetDraftSeed = 0;

/** Keep the default shortcut's draft intact when starting another mission in the same folder. */
export function freshMissionDraftId(path: string): number | undefined {
  const current = useMissionCreateDraftStore.getState().drafts[missionDraftKey(path)];
  return current ? ++fleetDraftSeed : undefined;
}

/** A draft begun before the terminal reported its folder carries on in the first folder the form opens with. */
export function placeMissionDraft(path: string): void {
  const { drafts, owners, folderPending } = useMissionCreateDraftStore.getState();
  const before = missionDraftKey(""), key = missionDraftKey(path);
  const { [before]: draft, ...others } = drafts;
  if (!folderPending || !draft || drafts[key]) return;
  const { [before]: _owner, ...otherOwners } = owners;
  useMissionCreateDraftStore.setState({
    folderPending: false,
    owners: otherOwners,
    drafts: { ...others, [key]: { ...draft, origin: undefined, repositoryPath: draft.repositoryPath.trim() ? draft.repositoryPath : path } },
  });
}

/** 저장에서 제외하는 입력은 브라우저를 떠나기 전에 취소할 기회를 준다. */
export function hasUnsavedMissionInput(initialPath: string, draftId?: number): boolean {
  const key = missionDraftKey(initialPath, null, null, null, draftId);
  const draft = useMissionCreateDraftStore.getState().drafts[key];
  // 새로고침하면 같은 생성·시작 요청이나 다시 만들기를 이어갈 수 없다.
  return !!draft?.pendingCreate || !!draft?.createdMission?.pendingStartId || !!draft?.createdMission?.recreateReason ||
    !!draft?.teamDraft || !!draft?.teamEdits?.length || hasUnsavedDraftInput(key);
}

export function hasUnsavedDraftInput(draftKey: string): boolean {
  const draft = useMissionCreateDraftStore.getState().drafts[draftKey];
  if (!draft || draft.createdMission) return false;
  if (draft.instruction || draft.outlineTemplateName) return true;
  const editedGoal = draft.proposal?.selection?.editedGoal;
  if (editedGoal !== undefined && editedGoal !== draft.proposal?.proposed.goal) return true;
  const saved = reloadDraft(draft);
  return draft.allowNetwork !== saved.allowNetwork || draft.unknownCost !== saved.unknownCost ||
    draft.goal !== saved.goal || draft.repositoryPath !== saved.repositoryPath ||
    draft.requirements.some((item, i) => item.text !== saved.requirements[i]?.text ||
      item.verificationId !== saved.requirements[i]?.verificationId) ||
    !!draft.steps?.some((step, i) => step.text !== saved.steps?.[i]?.text);
}

export function saveMissionReload(projectId: string, initialPath: string, probe = false, draftId?: number): boolean {
  const draft = useMissionCreateDraftStore.getState().drafts[missionDraftKey(initialPath, null, null, null, draftId)];
  if (!draft || draft.createdMission) return true;
  try {
    sessionStorage.removeItem(reloadKey);
    if (initialPath && !safePath(initialPath)) return false;
    const tab = window.name.startsWith(reloadKey + ".") ? window.name : null;
    const data = JSON.stringify({ projectId, initialPath, tab, draft: reloadDraft(draft) });
    if (data.length > reloadLimit) return false;
    sessionStorage.setItem(reloadKey, data);
    if (probe) {
      // 이탈을 취소할 수 있을 때 실제 초안 크기로 확인하고, 취소된 이동의 사본은 남기지 않는다.
      const readable = sessionStorage.getItem(reloadKey) === data;
      sessionStorage.removeItem(reloadKey);
      return readable;
    }
    return true;
  } catch { return false; }
}

export function takeMissionReload(projectId: string, onFailure: () => void): string | null {
  const name = window.name;
  const marked = name.startsWith(reloadKey + ".");
  try {
    if (marked) window.name = "";
    const data = sessionStorage.getItem(reloadKey);
    sessionStorage.removeItem(reloadKey);
    if (data === null) return null;
    // 다른 페이지로 이동했다가 새로 방문한 경우나 복제한 탭에는 이어 붙이지 않는다.
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (navigation?.type !== "reload" && navigation?.type !== "back_forward") return null;
    if (data.length > reloadLimit) throw Error("oversized draft");
    const saved = JSON.parse(data);
    if (!name || (saved.tab !== null && saved.tab !== name)) return null;
    const path = saved.initialPath;
    if (saved.projectId !== projectId || (path !== "" && !safePath(path))) return null;
    const draft = reloadDraft(saved.draft);
    if (!draft.requirements.length) throw Error("invalid draft");
    const key = missionDraftKey(path);
    useMissionCreateDraftStore.setState(state => ({ drafts: { ...state.drafts, [key]: draft } }));
    return path;
  } catch {
    if (marked) onFailure();
    return null;
  }
}
