/**
 * 셸 프로필 저장소: 기본 프로필 선택 + 사용자 추가 프로필.
 * localStorage에 버전 묶음으로 지속한다(프로필 스토어와 동일 패턴).
 */

import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ShellProfile } from "../features/terminal/shellProfiles";

const STORAGE_KEY = "iyagi.shellprofiles.v1";

export interface ShellProfileState {
  /** 사용자가 고른 기본 프로필 id(null이면 플랫폼 관례). */
  defaultProfileId: string | null;
  /** 사용자가 추가한 프로필(내장 프로필은 프로브가 제공). */
  custom: ShellProfile[];
  setDefault: (id: string | null) => void;
  addCustom: (profile: ShellProfile) => boolean;
  removeCustom: (id: string) => void;
}

function isProfile(value: unknown): value is ShellProfile {
  if (typeof value !== "object" || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.id === "string" &&
    typeof p.label === "string" &&
    typeof p.program === "string" &&
    Array.isArray(p.argv) &&
    typeof p.kind === "string" &&
    typeof p.builtin === "boolean"
  );
}

export function createShellProfileStore(storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  // 다른 창에서 바뀐 목록에 이번 편집만 적용한다. 이 어댑터의 읽기와 수화는 동기식이다.
  let lastRaw: string | null | undefined;
  function refreshBeforeEdit(): void {
    if (!storage) return;
    try {
      if (storage.getItem(STORAGE_KEY) !== lastRaw) void store.persist.rehydrate();
    } catch {
      // 읽을 수 없으면 메모리에서만 편집한다.
    }
  }

  const store = create<ShellProfileState>()(
    persist(
      (set, get) => ({
        defaultProfileId: null,
        custom: [],
        setDefault: (id) => {
          refreshBeforeEdit();
          set({ defaultProfileId: id });
        },
        addCustom: (profile) => {
          refreshBeforeEdit();
          if (get().custom.some((p) => p.id === profile.id)) return false;
          if (!isProfile(profile)) return false;
          set({ custom: [...get().custom, profile] });
          return true;
        },
        removeCustom: (id) => {
          const selected = get().custom.find((profile) => profile.id === id);
          refreshBeforeEdit();
          // ID는 이름에서 만들어지므로 다른 창에서 같은 이름으로 교체했을 수 있다.
          const current = get().custom.find((profile) => profile.id === id);
          if (!selected || !current || JSON.stringify(selected) !== JSON.stringify(current)) return;
          set({
            custom: get().custom.filter((p) => p.id !== id),
            defaultProfileId: get().defaultProfileId === id ? null : get().defaultProfileId,
          });
        },
      }),
      {
        name: STORAGE_KEY,
        // PersistStorage 계약: persist는 StorageValue 객체를 주고받는다 —
        // 어댑터가 실제 저장소에서 JSON 직렬화를 담당한다.
        storage: {
          getItem: (name) => {
            try {
              const raw = storage?.getItem(name) ?? null;
              if (raw === null) {
                lastRaw = null;
                return { state: { defaultProfileId: null, custom: [] }, version: 0 };
              }
              const saved = JSON.parse(raw);
              if (Array.isArray(saved?.state?.custom) && (saved.version ?? 0) === 0) lastRaw = raw;
              return saved;
            } catch {
              return null;
            }
          },
          // persist calls these synchronously inside set(): a full or blocked storage would throw out of
          // setDefault/addCustom (the shell dialog closes without opening the terminal). Keep the choice
          // in memory for this run instead, as the preferences store does.
          setItem: (name, value) => {
            try {
              if (!storage || storage.getItem(name) !== lastRaw) return;
              const raw = JSON.stringify(value);
              storage.setItem(name, raw);
              lastRaw = raw;
            } catch {
              /* Storage may be full or disabled. */
            }
          },
          removeItem: (name) => {
            try {
              storage?.removeItem(name);
            } catch {
              /* Storage may be disabled. */
            }
          },
        },
        // 버전/구조가 다른 저장값은 조용히 버린다(스키마 불일치 거부).
        // persist는 merge에 봉투가 아닌 내부 state를 전달한다.
        merge: (persisted, current) => {
          const state = persisted as Record<string, unknown> | null;
          if (!state || !Array.isArray(state.custom)) return current;
          // 잘못된 항목은 그 항목만 버린다 — 통째로 버리면 다음 변경이 빈 목록을 저장해 나머지 셸까지 영영 잃는다.
          return {
            ...current,
            defaultProfileId:
              typeof state.defaultProfileId === "string" ? state.defaultProfileId : null,
            custom: state.custom.filter(isProfile),
          };
        },
      },
    ),
  );
  return store;
}

export const useShellProfileStore = createShellProfileStore(
  typeof localStorage !== "undefined" ? localStorage : undefined,
);
