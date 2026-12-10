import { create } from "zustand";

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
}

export interface MissionCreateDraft {
  repositoryPath: string;
  locationOpen: boolean;
  includeUncommitted: boolean;
  goal: string;
  templateId: string | null;
  reviewChoice: boolean | null;
  requirements: RequirementDraft[];
  maxParallel: number;
  maxAttempts: number;
  timeLimitMs: number;
  timeLimitText: string;
  costCap: string;
  unknownCost: "block" | "allow_with_notice" | null;
  allowNetwork: boolean;
  autoPlan: boolean;
  createdMission: CreatedMissionDraft | null;
}

interface MissionCreateDraftState {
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
  useMissionCreateDraftStore.setState({ drafts: {}, owners: {} });
}
