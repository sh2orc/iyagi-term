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
  /** 이번 선택을 기기에 저장했으면 true. */
  setDefault: (id: string | null) => boolean;
  hasUnsavedDefault: () => boolean;
  addCustom: (profile: ShellProfile) => boolean;
  removeCustom: (id: string) => boolean;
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
  let lastWriteSucceeded = false;
  let rollingBack = false;
  // null은 기본 셸 해제도 저장해야 한다는 뜻이다. 실패 상태는 기기에 기록하지 않는다.
  let unsavedDefault: string | null | undefined;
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
        hasUnsavedDefault: () => unsavedDefault === get().defaultProfileId,
        setDefault: (id) => {
          const selected = get().custom.find(profile => profile.id === id);
          refreshBeforeEdit();
          // 이름에서 만든 ID가 같아도 다른 창에서 실행 파일이나 인자를 바꿨을 수 있다.
          if (selected) {
            const current = get().custom.find(profile => profile.id === id);
            if (!current || JSON.stringify(current) !== JSON.stringify(selected)) return false;
          }
          set({ defaultProfileId: id });
          if (!lastWriteSucceeded) unsavedDefault = id;
          return lastWriteSucceeded;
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
          const { custom, defaultProfileId } = get();
          const current = custom.find((profile) => profile.id === id);
          if (!selected || !current || JSON.stringify(selected) !== JSON.stringify(current)) return false;
          set({
            custom: custom.filter((p) => p.id !== id),
            defaultProfileId: defaultProfileId === id ? null : defaultProfileId,
          });
          if (lastWriteSucceeded) return true;
          // 실패한 삭제를 메모리에서만 되돌린다. 다른 창의 변경을 다시 쓰지 않는다.
          rollingBack = true;
          try {
            // 다른 창의 설정을 읽었어도 삭제 실패 안내가 가리키는 동일한 셸 객체를 복원한다.
            set({ custom: custom.map(profile => profile === current ? selected : profile), defaultProfileId });
          } finally {
            rollingBack = false;
          }
          return false;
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
            if (rollingBack) return;
            lastWriteSucceeded = false;
            try {
              if (!storage || storage.getItem(name) !== lastRaw) return;
              const raw = JSON.stringify(value);
              storage.setItem(name, raw);
              lastRaw = raw;
              lastWriteSucceeded = true;
              unsavedDefault = undefined;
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
