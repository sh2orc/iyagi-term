import { describe, expect, it, vi } from "vitest";
import { createShellProfileStore, type ShellProfileState } from "./shellProfileStore";
import { customProfile } from "../features/terminal/shellProfiles";

/** localStorage 대체 — 지속화 라운드트립 검증용(최소 인터페이스). */
class MemoryStorage implements Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  private map = new Map<string, string>();
  getItem(name: string): string | null {
    return this.map.get(name) ?? null;
  }
  setItem(name: string, value: string): void {
    this.map.set(name, value);
  }
  removeItem(name: string): void {
    this.map.delete(name);
  }
}

/** 상태 스냅샷은 불변이므로 매 호출 후 fresh하게 읽는다. */
function fresh(): { get: () => ShellProfileState; storage: MemoryStorage } {
  const storage = new MemoryStorage();
  const useStore = createShellProfileStore(storage);
  return { get: () => useStore.getState(), storage };
}

describe("shellProfileStore", () => {
  it("기본 프로필 설정/해제", () => {
    const { get } = fresh();
    expect(get().defaultProfileId).toBeNull();
    get().setDefault("powershell");
    expect(get().defaultProfileId).toBe("powershell");
    get().setDefault(null);
    expect(get().defaultProfileId).toBeNull();
  });

  it("커스텀 프로필 추가/삭제, 중복 id 거부", () => {
    const { get } = fresh();
    const profile = customProfile("내 셸", "C:\\tools\\nu.exe", ["-l"]);
    expect(get().addCustom(profile)).toBe(true);
    expect(get().addCustom(profile)).toBe(false);
    expect(get().custom).toHaveLength(1);
    get().setDefault(profile.id);
    get().removeCustom(profile.id);
    expect(get().custom).toHaveLength(0);
    // 삭제된 기본 id는 null로 정리된다.
    expect(get().defaultProfileId).toBeNull();
  });

  it("localStorage 지속화 라운드트립", async () => {
    const { storage } = fresh();
    const first = createShellProfileStore(storage);
    first.getState().setDefault("wsl:Ubuntu");
    first.getState().addCustom(customProfile("bash", "/usr/bin/bash", []));
    // persist의 쓰기/수화 모두 비동기 — 폴링으로 완료를 기다린다.
    const second = createShellProfileStore(storage);
    await vi.waitFor(() => {
      expect(second.getState().defaultProfileId).toBe("wsl:Ubuntu");
    });
    const state = second.getState();
    expect(state.custom.map((p) => p.id)).toEqual(["custom:bash"]);
  });

  it("다른 창에서 기본 셸을 변경해도 추가한 셸이 사라지거나 삭제한 셸이 되살아나지 않는다", () => {
    const storage = new MemoryStorage();
    const first = createShellProfileStore(storage);
    const second = createShellProfileStore(storage);
    const fish = customProfile("fish", "/usr/bin/fish", ["-l"]);
    first.getState().addCustom(fish);
    second.getState().setDefault("zsh");
    expect(createShellProfileStore(storage).getState().custom).toEqual([fish]);
    expect(second.getState().custom).toEqual([fish]);

    first.getState().removeCustom(fish.id);
    expect(first.getState().defaultProfileId).toBe("zsh");
    second.getState().setDefault("bash");
    expect(createShellProfileStore(storage).getState().custom).toEqual([]);
  });

  it("두 창에서 추가한 셸을 모두 보존하고 같은 id로 덮어쓰지 않는다", () => {
    const storage = new MemoryStorage();
    const first = createShellProfileStore(storage);
    const second = createShellProfileStore(storage);
    const fish = customProfile("fish", "/usr/bin/fish", []);
    const bash = customProfile("bash", "/bin/bash", []);
    first.getState().addCustom(fish);
    expect(second.getState().addCustom({ ...fish, program: "/other/fish" })).toBe(false);
    expect(second.getState().addCustom(bash)).toBe(true);
    expect(createShellProfileStore(storage).getState().custom).toEqual([fish, bash]);
  });

  it.each([false, true])("다른 창에서 삭제한 셸을 이전 목록에서 선택해도 재실행 시 기본 셸을 유지한다 (같은 이름으로 재등록 %s)", replaced => {
    const storage = new MemoryStorage();
    const first = createShellProfileStore(storage);
    const original = customProfile("tools", "/bin/bash", []);
    first.getState().addCustom(original);
    const settings = createShellProfileStore(storage);
    first.getState().removeCustom(original.id);
    const replacement = customProfile("tools", "/bin/zsh", ["-l"]);
    if (replaced) first.getState().addCustom(replacement);
    first.getState().setDefault("fish");

    settings.getState().setDefault(original.id);
    expect(createShellProfileStore(storage).getState()).toMatchObject({
      defaultProfileId: "fish", custom: replaced ? [replacement] : [],
    });
    expect(settings.getState().defaultProfileId).toBe("fish");
    if (replaced) {
      settings.getState().setDefault(replacement.id);
      expect(createShellProfileStore(storage).getState().defaultProfileId).toBe(replacement.id);
    }
  });

  it("오래된 창에서 삭제해도 다른 창이 같은 이름으로 다시 만든 셸은 보존한다", () => {
    const storage = new MemoryStorage();
    const first = createShellProfileStore(storage);
    const old = customProfile("tools", "/bin/bash", []);
    first.getState().addCustom(old);
    const second = createShellProfileStore(storage);
    const replacement = customProfile("tools", "/bin/zsh", ["-l"]);
    first.getState().removeCustom(old.id);
    first.getState().addCustom(replacement);
    first.getState().setDefault(replacement.id);
    second.getState().removeCustom(old.id);
    expect(createShellProfileStore(storage).getState()).toMatchObject({
      custom: [replacement], defaultProfileId: replacement.id,
    });
  });

  it("스키마가 다른 저장값은 거부(빈 상태로 시작)", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      "iyagi.shellprofiles.v1",
      JSON.stringify({ state: { defaultProfileId: 123, custom: [{ bad: true }] } }),
    );
    const store = createShellProfileStore(storage);
    await vi.waitFor(() => {
      expect(store.persist.hasHydrated()).toBe(true);
    });
    const state = store.getState();
    expect(state.defaultProfileId).toBeNull();
    expect(state.custom).toHaveLength(0);
  });
});

it("저장소가 가득 차거나 막혀도 기본 셸 저장·셸 추가가 예외 없이 이번 실행 동안 반영된다", () => {
  // 예전에는 setDefault가 던져서 셸 선택 대화상자가 닫히기만 하고 터미널이 열리지 않았다.
  const storage = new MemoryStorage();
  const useStore = createShellProfileStore(storage);
  vi.spyOn(storage, "setItem").mockImplementation(() => {
    throw new DOMException("quota", "QuotaExceededError");
  });
  vi.spyOn(storage, "removeItem").mockImplementation(() => {
    throw new DOMException("blocked", "SecurityError");
  });
  const profile = customProfile("fish", "/opt/homebrew/bin/fish", []);
  expect(() => useStore.getState().setDefault("zsh")).not.toThrow();
  expect(useStore.getState().addCustom(profile)).toBe(true);
  expect(useStore.getState().defaultProfileId).toBe("zsh");
  expect(useStore.getState().custom.map((p) => p.id)).toEqual([profile.id]);
  expect(() => useStore.persist.clearStorage()).not.toThrow();
});

it("저장값의 잘못된 항목 하나는 그 항목만 버린다 — 예전에는 다른 셸과 기본 셸까지 버려, 다음 변경이 빈 목록으로 저장을 덮어써 영영 잃었다", async () => {
  const storage = new MemoryStorage();
  const bash = customProfile("bash", "/usr/bin/bash", []);
  storage.setItem(
    "iyagi.shellprofiles.v1",
    JSON.stringify({ state: { defaultProfileId: bash.id, custom: [bash, { id: "custom:broken", label: "broken" }] }, version: 0 }),
  );
  const store = createShellProfileStore(storage);
  await vi.waitFor(() => {
    expect(store.persist.hasHydrated()).toBe(true);
  });
  expect(store.getState().custom.map((p) => p.id)).toEqual([bash.id]);
  expect(store.getState().defaultProfileId).toBe(bash.id);
  // 다음 변경이 저장소에 쓰는 목록에도 그 셸이 남는다.
  store.getState().addCustom(customProfile("fish", "/usr/bin/fish", []));
  const saved = JSON.parse(storage.getItem("iyagi.shellprofiles.v1")!) as { state: ShellProfileState };
  expect(saved.state.custom.map((p) => p.id)).toEqual([bash.id, "custom:fish"]);
  expect(saved.state.defaultProfileId).toBe(bash.id);
});
