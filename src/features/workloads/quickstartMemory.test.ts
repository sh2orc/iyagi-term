/** 퀵스타트 기억(W3-4): 저장·회수·손상값 방어. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLastQuickstart, rememberQuickstart } from "./quickstartMemory";

describe("quickstartMemory", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("저장한 프로그램을 그대로 돌려준다", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    expect(getLastQuickstart()).toBeNull();
    rememberQuickstart("/usr/local/bin/claude");
    expect(getLastQuickstart()).toBe("/usr/local/bin/claude");
  });

  it("새로 실행한 경로가 저장 한도를 넘으면 이전 프로그램을 마지막 사용으로 남기지 않는다", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    rememberQuickstart("/tools/opencode");
    expect(getLastQuickstart()).toBe("/tools/opencode");
    rememberQuickstart("/tools/" + "packages/".repeat(56) + "codex");
    expect(getLastQuickstart()).toBeNull();
    expect(store.size).toBe(0);
    rememberQuickstart("/tools/codex");
    expect(getLastQuickstart()).toBe("/tools/codex");
  });

  it("빈 값·과장 값은 저장하지 않는다", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    rememberQuickstart("");
    expect(getLastQuickstart()).toBeNull();
    rememberQuickstart("x".repeat(600));
    expect(getLastQuickstart()).toBeNull();
  });
});
