import { describe, expect, it, vi } from "vitest";
import type { CliCandidate, SystemProbe } from "./probeTypes";
import { autoConfigureDetectedProfiles } from "./autoDiscovery";
import { createProfilesStore, type ProfilesStorage } from "./profileStore";

/**
 * 기본 프로필의 실행 파일을 지우고 다른 곳에 다시 설치하면(예: opencode를 ~/.opencode/bin에서 npm으로) 프로필은
 * 지워진 경로를 그대로 들고 있어 관리 실행이 실패했다. 자동 발견은 빈 프로필만 채웠기 때문이다. 이제 앱을 켤 때
 * 지워진 경로만 새로 찾은 경로로 고친다.
 */

class MemoryStorage implements ProfilesStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

function storeWithOpencode(program: string) {
  const storage = new MemoryStorage();
  let id = 0;
  const store = createProfilesStore(() => storage, () => `id-${++id}`);
  const opencode = store.getState().profileByLabel("opencode")!;
  expect(store.getState().updateProfile(opencode.id, {
    descriptor: { ...opencode.descriptor, program, detected_version: "0.9.0" },
  }).ok).toBe(true);
  return store;
}

const STALE = "/Users/dev/.opencode/bin/opencode";
const NPM = "/Users/dev/.nvm/versions/node/v24/bin/opencode";
/** 브리지 `system_query_version`이 파일 없는 경로에 돌려주는 거절 값. */
const MISSING = { code: "INVALID_ARGUMENT", message: "program does not exist" };

function probe(candidates: CliCandidate[], versions: Record<string, unknown>): SystemProbe & { queryVersion: ReturnType<typeof vi.fn> } {
  return {
    listClis: async () => candidates,
    queryVersion: vi.fn(async (program: string) => {
      const answer = versions[program];
      if (answer instanceof Error || (typeof answer === "object" && answer !== null)) throw answer;
      return (answer as string | undefined) ?? null;
    }),
  };
}

const npmOpencode: CliCandidate = { program: NPM, kind: "opencode", resolvedTarget: null, installForm: "symlink" };

describe("지워진 기본 프로필 경로 고치기", () => {
  it("지워진 경로를 새로 찾은 경로와 그 버전으로 바꾼다", async () => {
    const store = storeWithOpencode(STALE);
    const scan = probe([npmOpencode], { [STALE]: MISSING, [NPM]: "1.14.2" });
    expect(await autoConfigureDetectedProfiles(scan, store)).toBe(1);
    expect(store.getState().profileByLabel("opencode")?.descriptor).toMatchObject({
      program: NPM,
      detected_version: "1.14.2",
    });
  });

  it("아직 있는 경로는 스캔이 못 찾은 곳이어도 그대로 둔다", async () => {
    const store = storeWithOpencode("/opt/custom/opencode");
    const scan = probe([npmOpencode], { "/opt/custom/opencode": "0.9.0", [NPM]: "1.14.2" });
    expect(await autoConfigureDetectedProfiles(scan, store)).toBe(0);
    expect(store.getState().profileByLabel("opencode")?.descriptor.program).toBe("/opt/custom/opencode");
  });

  it("스캔이 방금 찾은 경로(링크 대상 포함)는 실행해 보지 않는다", async () => {
    const store = storeWithOpencode("/opt/homebrew/Cellar/opencode/1.0/bin/opencode");
    const scan = probe(
      [{ program: "/opt/homebrew/bin/opencode", kind: "opencode", resolvedTarget: "/opt/homebrew/Cellar/opencode/1.0/bin/opencode", installForm: "symlink" }],
      {},
    );
    expect(await autoConfigureDetectedProfiles(scan, store)).toBe(0);
    expect(scan.queryVersion).not.toHaveBeenCalled();
    expect(store.getState().profileByLabel("opencode")?.descriptor.program).toBe("/opt/homebrew/Cellar/opencode/1.0/bin/opencode");
  });

  it("'없음'이 아닌 거절(조회할 수 없는 shim·브리지 오류)은 모름으로 보고 바꾸지 않는다", async () => {
    for (const refusal of [
      { code: "INVALID_ARGUMENT", message: "script shims cannot be version-queried" },
      new Error("bridge is not connected"),
    ]) {
      const store = storeWithOpencode(STALE);
      expect(await autoConfigureDetectedProfiles(probe([npmOpencode], { [STALE]: refusal, [NPM]: "1.14.2" }), store)).toBe(0);
      expect(store.getState().profileByLabel("opencode")?.descriptor.program).toBe(STALE);
    }
  });

  it("이름을 바꾼 프로필은 사용자 것이라 고치지 않는다", async () => {
    const store = storeWithOpencode(STALE);
    const opencode = store.getState().profileByLabel("opencode")!;
    store.getState().updateProfile(opencode.id, { label: "my opencode" });
    expect(await autoConfigureDetectedProfiles(probe([npmOpencode], { [STALE]: MISSING, [NPM]: "1.14.2" }), store)).toBe(0);
    expect(store.getState().profileByLabel("my opencode")?.descriptor.program).toBe(STALE);
  });

  it("새로 찾은 설치가 없으면 지워진 경로를 지우지 않고 둔다", async () => {
    const store = storeWithOpencode(STALE);
    expect(await autoConfigureDetectedProfiles(probe([], { [STALE]: MISSING }), store)).toBe(0);
    expect(store.getState().profileByLabel("opencode")?.descriptor.program).toBe(STALE);
  });

  it("확인하는 동안 사용자가 경로를 고치면 사용자 편집이 이긴다", async () => {
    const store = storeWithOpencode(STALE);
    const scan = probe([npmOpencode], { [NPM]: "1.14.2" });
    scan.queryVersion.mockImplementation(async (program: string) => {
      if (program !== STALE) return "1.14.2";
      const opencode = store.getState().profileByLabel("opencode")!;
      store.getState().updateProfile(opencode.id, { descriptor: { ...opencode.descriptor, program: "/mine/opencode" } });
      throw MISSING;
    });
    expect(await autoConfigureDetectedProfiles(scan, store)).toBe(0);
    expect(store.getState().profileByLabel("opencode")?.descriptor.program).toBe("/mine/opencode");
  });

  it("고친 경로는 지워진 설치의 interpreter(node + cli.js)를 버린다", async () => {
    const store = storeWithOpencode(STALE);
    const opencode = store.getState().profileByLabel("opencode")!;
    store.getState().updateProfile(opencode.id, {
      interpreter: { executable: "/old/node", scriptArgvPrefix: ["/old/lib/opencode/cli.js"] },
    });
    await autoConfigureDetectedProfiles(probe([npmOpencode], { [STALE]: MISSING, [NPM]: "1.14.2" }), store);
    expect(store.getState().profileByLabel("opencode")).toMatchObject({ descriptor: { program: NPM }, interpreter: null });
  });
});
