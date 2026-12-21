/**
 * 설정 스토어 계약: 값 정상화(잘못 저장된 값은 조용히 기본값), 항목 단위
 * 되돌리기, 지속화.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { LEGACY_DEFAULT_FONT_FAMILY, sanitizeFontFamily } from "./preferences";
import { createJSONStorage } from "zustand/middleware";
import { LEGACY_AGENT_TINTS } from "../features/terminal/paneBackground";
import {
  DEFAULT_PREFERENCES,
  MAX_BASE_FONT_SIZE,
  MIN_BASE_FONT_SIZE,
  SETTINGS_KEPT_KEYS,
  SETTINGS_RESET_KEYS,
  clampBaseFontSize,
  isPreferenceChanged,
  retryPreferenceSave,
  sanitizePreferences,
  sanitizeTabSwipe,
  sandboxDefault,
  usePreferenceSaveFailed,
  usePreferences,
} from "./preferences";

describe("clampBaseFontSize", () => {
  it("keeps sizes inside the spec range and rounds", () => {
    expect(clampBaseFontSize(MIN_BASE_FONT_SIZE - 5)).toBe(MIN_BASE_FONT_SIZE);
    expect(clampBaseFontSize(MAX_BASE_FONT_SIZE + 5)).toBe(MAX_BASE_FONT_SIZE);
    expect(clampBaseFontSize(13.6)).toBe(14);
  });

  it("falls back to the default for non-finite input", () => {
    expect(clampBaseFontSize(Number.NaN)).toBe(DEFAULT_PREFERENCES.baseFontSize);
  });
});

describe("sanitizePreferences", () => {
  it("accepts a valid payload untouched", () => {
    expect(
      sanitizePreferences({
        theme: "light",
        claudeFullAutonomy: false,
        codexFullAutonomy: true,
        claudeProvider: "zai-coding-plan",
        zaiMainModel: "glm-5.3-flash[1m]",
        minimaxMainModel: "MiniMax-M3.1-Flash",
        handoffSwitchPercent: 0,
        gatewayObservability: true,
        gatewayBlocked: true,
        gatewayPoolStrategy: "fill_first",
        resourceGuardOverrides: { cpu_cores_limit: 4, auto_resume: true },
        reliefAutoYield: false,
        baseFontSize: 16,
        terminateOnClose: true,
        quitBehavior: "keep",
        fontFamily: "Menlo, monospace",
        cursorStyle: "underline",
        imeToggle: "on",
        scrollbackLines: 5000,
        osc52Write: true,
        copyOnSelect: true,
        optionAsMeta: true,
        gpuRenderer: false,
        tabSwitchEffect: false,
        interventionTextBadge: false,
        missionEnterSend: true,
        shortcutOverrides: {},
        tabSwipe: { enabled: false, sensitivity: "high", reverse: true, wrap: true },
      }),
    ).toEqual({
      theme: "light",
      claudeFullAutonomy: false,
      codexFullAutonomy: true,
      claudeSandbox: DEFAULT_PREFERENCES.claudeSandbox,
      codexSandbox: DEFAULT_PREFERENCES.codexSandbox,
      codexSandboxNetwork: false,
      automationFullAccess: false,
      claudeProvider: "zai-coding-plan",
      zaiMainModel: "glm-5.3-flash[1m]",
      minimaxMainModel: "MiniMax-M3.1-Flash",
      handoffModels: {},
      handoffSwitchPercent: 0,
      gatewayObservability: true,
      gatewayBlocked: true,
      gatewayPoolStrategy: "fill_first",
      resourceGuardOverrides: { cpu_cores_limit: 4, auto_resume: true },
      reliefAutoYield: false,
      baseFontSize: 16,
      terminateOnClose: true,
      quitBehavior: "keep",
      fontFamily: "Menlo, monospace",
      cursorStyle: "underline",
      imeToggle: "on",
      scrollbackLines: 5000,
      osc52Write: true,
      copyOnSelect: true,
      optionAsMeta: true,
      gpuRenderer: false,
      tabSwitchEffect: false,
      interventionTextBadge: false,
      missionEnterSend: true,
      shortcutOverrides: {},
      tabSwipe: { enabled: false, sensitivity: "high", reverse: true, wrap: true },
      agentBackgrounds: true,
      agentBackgroundColors: DEFAULT_PREFERENCES.agentBackgroundColors,
    });
  });

  it("drops the Kimi launcher choices saved by 0.1.8", () => {
    const value = sanitizePreferences({
      kimiPlatform: "kimi-open-platform",
      kimiOpenModel: "kimi-k3.1-pro[1m]",
      kimiCodeModel: "k3.1-pro[1m]",
    }) as unknown as Record<string, unknown>;
    expect(value).not.toHaveProperty("kimiPlatform");
    expect(value).not.toHaveProperty("kimiOpenModel");
    expect(value).not.toHaveProperty("kimiCodeModel");
  });

  it("drops unknown themes, bad types and out-of-range sizes", () => {
    expect(sanitizePreferences({ theme: "solarized", baseFontSize: "big", terminateOnClose: 1, optionAsMeta: "yes" })).toEqual(
      DEFAULT_PREFERENCES,
    );
    expect(sanitizePreferences({ baseFontSize: 999 }).baseFontSize).toBe(MAX_BASE_FONT_SIZE);
  });

  it("예전 키 hangulToggle의 저장 값을 imeToggle으로 물려받는다(개명 마이그레이션)", () => {
    expect(sanitizePreferences({ hangulToggle: "on" }).imeToggle).toBe("on");
    // 새 키가 유효하면 우선하고, 둘 다 못 쓰면 기본값으로 돌아간다.
    expect(sanitizePreferences({ imeToggle: "off", hangulToggle: "on" }).imeToggle).toBe("off");
    expect(sanitizePreferences({ imeToggle: "bogus", hangulToggle: "on" }).imeToggle).toBe("on");
    expect(sanitizePreferences({ imeToggle: "bogus", hangulToggle: "bogus" }).imeToggle).toBe("auto");
  });

  it("종료 시 터미널 처리는 ask/keep/terminate만 받고 나머지는 묻기로 되돌린다", () => {
    expect(sanitizePreferences({ quitBehavior: "terminate" }).quitBehavior).toBe("terminate");
    expect(sanitizePreferences({ quitBehavior: "keep" }).quitBehavior).toBe("keep");
    expect(sanitizePreferences({ quitBehavior: "yes" }).quitBehavior).toBe("ask");
    expect(sanitizePreferences({ quitBehavior: true }).quitBehavior).toBe("ask");
    expect(sanitizePreferences({}).quitBehavior).toBe("ask");
  });

  it("게이트웨이 정책: 킬 스위치는 boolean만, 회전 전략은 두 값만 받는다", () => {
    expect(sanitizePreferences({ gatewayBlocked: "yes" }).gatewayBlocked).toBe(false);
    expect(sanitizePreferences({ gatewayPoolStrategy: "fill_first" }).gatewayPoolStrategy).toBe("fill_first");
    expect(sanitizePreferences({ gatewayPoolStrategy: "random" }).gatewayPoolStrategy).toBe("round_robin");
    expect(sanitizePreferences({}).gatewayPoolStrategy).toBe("round_robin");
  });

  it("treats a missing or non-object payload as defaults (첫 실행·손상 저장)", () => {
    expect(sanitizePreferences(null)).toEqual(DEFAULT_PREFERENCES);
    expect(sanitizePreferences("nope")).toEqual(DEFAULT_PREFERENCES);
  });

  it("새로 저장한 색은 옛 기본색과 같아도 유지하고 잘못된 색은 기본값으로 돌린다", () => {
    const { agentBackgroundColors } = sanitizePreferences({
      agentTintVersion: 1,
      agentBackgroundColors: { codex: "#189A6C", claude: "invalid" },
    });
    expect(agentBackgroundColors.codex).toBe("#189a6c");
    expect(agentBackgroundColors.claude).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.claude);
  });

  it("옛 기본 tint로 저장된 색은 새 기본값으로 옮기고 직접 고른 색은 그대로 둔다", () => {
    const { agentBackgroundColors } = sanitizePreferences({
      agentBackgroundColors: {
        claude: LEGACY_AGENT_TINTS[0].claude![0],
        zai: LEGACY_AGENT_TINTS[0].zai![0],
        codex: "#0000ff",
        minimax: "#e0277a",
        kimi: "#d9aa26",
      },
    });
    // 옛 기본값 = 사용자가 고른 적 없는 값 → 새 기본값으로.
    expect(agentBackgroundColors.claude).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.claude);
    expect(agentBackgroundColors.claude).not.toBe(LEGACY_AGENT_TINTS[0].claude![0]);
    expect(agentBackgroundColors.zai).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.zai);
    // 직접 고른 색은 지킨다.
    expect(agentBackgroundColors.codex).toBe("#0000ff");
    // 빠진 항목도 기본값.
    expect(agentBackgroundColors.opencode).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.opencode);
    // MiniMax Code 색조가 생기기 전에 저장한 설정도 기본값을 받는다.
    expect(agentBackgroundColors.mcode).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.mcode);
    expect(agentBackgroundColors.mcode).toMatch(/^#[0-9a-f]{6}$/);
    // 이 세대 뒤에 바뀐 MiniMax 분홍·Kimi 금색도 옛 기본값이다.
    expect(agentBackgroundColors.minimax).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.minimax);
    expect(agentBackgroundColors.kimi).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.kimi);
    expect(sanitizePreferences({ agentBackgroundColors: { kimi: "#FF00FF", codex: "#0000ff" } }).agentBackgroundColors)
      .toMatchObject({ kimi: "#ff00ff", codex: "#0000ff" });
  });

  it("버전 1 저장본의 MiniMax 옛 기본색(분홍·라임)은 노란색으로 옮기고 그 버전에서 고른 색은 둔다", () => {
    const { agentBackgroundColors } = sanitizePreferences({
      agentTintVersion: 1,
      agentBackgroundColors: { minimax: "#e0277a", mcode: "#89d723", codex: "#189a6c", kimi: "#0000ff" },
    });
    expect(agentBackgroundColors.minimax).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.minimax);
    expect(agentBackgroundColors.mcode).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.mcode);
    // 버전 1에서 저장된 색은 버전 0의 옛 기본색과 같아도 직접 고른 것이다.
    expect(agentBackgroundColors.codex).toBe("#189a6c");
    expect(agentBackgroundColors.kimi).toBe("#0000ff");
    // 버전 2 저장본의 Kimi 금색은 청록으로 옮기고, 그 버전에서 저장된 MiniMax 옛 기본색은 둔다.
    const v2 = sanitizePreferences({ agentTintVersion: 2, agentBackgroundColors: { kimi: "#d9aa26", mcode: "#89d723" } }).agentBackgroundColors;
    expect(v2.kimi).toBe(DEFAULT_PREFERENCES.agentBackgroundColors.kimi);
    expect(v2.mcode).toBe("#89d723");
    // 현재 버전으로 저장한 옛 기본색도 직접 고른 것이다.
    expect(sanitizePreferences({ agentTintVersion: 3, agentBackgroundColors: { kimi: "#d9aa26" } }).agentBackgroundColors.kimi)
      .toBe("#d9aa26");
  });
});

describe("preferences store", () => {
  afterEach(() => usePreferences.setState({ ...DEFAULT_PREFERENCES }));

  it.each([false, true])("단축키 저장 재시도 시 다른 탭의 변경도 유지한다 (기본값 복원 %s)", async reset => {
    const original = { code: "KeyG", ctrl: true, meta: false, shift: true };
    const binding = reset ? null : { ...original, code: "KeyH" };
    let raw = JSON.stringify({ version: 0, state: { shortcutOverrides: { paste: "pass", palette: original } } });
    let blocked = true;
    vi.stubGlobal("localStorage", {
      getItem: () => raw,
      setItem: (_key: string, value: string) => {
        if (blocked) throw new DOMException("full", "QuotaExceededError");
        raw = value;
      },
    });
    try {
      await usePreferences.persist.rehydrate();
      usePreferences.getState().setShortcutOverride("paste", binding);
      expect(usePreferenceSaveFailed.getState()).toBe("QuotaExceededError");

      // 저장 실패 중 다른 탭에서 팔레트와 검색 단축키를 변경했다.
      raw = JSON.stringify({ version: 0, state: { shortcutOverrides: { paste: "pass", palette: "pass", search: "pass" } } });
      blocked = false;
      retryPreferenceSave();
      expect(usePreferenceSaveFailed.getState()).toBeNull();
      const expected = { palette: "pass", search: "pass", ...(binding && { paste: binding }) };
      expect(JSON.parse(raw).state.shortcutOverrides).toEqual(expected);
      await usePreferences.persist.rehydrate();
      expect(usePreferences.getState().shortcutOverrides).toEqual(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])("손상된 저장본 뒤 커서만 바꿔도 기존 설정을 유지한다 (재복원 %s)", async rehydrate => {
    const values = new Map<string, string>();
    const key = usePreferences.persist.getOptions().name!;
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => values.set(k, v),
    });
    try {
      for (const state of [[], "broken", null, 42, false, undefined]) {
        values.set(key, JSON.stringify({ version: 0, state: { theme: "light", baseFontSize: 18, hangulToggle: "on" } }));
        await usePreferences.persist.rehydrate();
        const expected = { theme: "light", baseFontSize: 18, imeToggle: "on" };
        expect(usePreferences.getState()).toMatchObject(expected);
        values.set(key, JSON.stringify({ version: 0, state }));
        if (rehydrate) await usePreferences.persist.rehydrate();
        expect(usePreferences.getState()).toMatchObject(expected);
        usePreferences.getState().setCursorStyle("bar");
        expect(JSON.parse(values.get(key)!).state).toMatchObject({ ...expected, cursorStyle: "bar" });
      }
      values.delete(key);
      await usePreferences.persist.rehydrate();
      expect(usePreferences.getState()).toMatchObject(DEFAULT_PREFERENCES);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clamps through the setter and reports changed items", () => {
    usePreferences.getState().setBaseFontSize(200);
    expect(usePreferences.getState().baseFontSize).toBe(MAX_BASE_FONT_SIZE);
    expect(isPreferenceChanged(usePreferences.getState(), "baseFontSize")).toBe(true);
    expect(isPreferenceChanged(usePreferences.getState(), "theme")).toBe(false);
  });

  it("회전 전략 setter는 모르는 값을 round_robin으로 되돌린다", () => {
    usePreferences.getState().setGatewayPoolStrategy("fill_first");
    expect(usePreferences.getState().gatewayPoolStrategy).toBe("fill_first");
    usePreferences.getState().setGatewayPoolStrategy("random" as never);
    expect(usePreferences.getState().gatewayPoolStrategy).toBe("round_robin");
  });

  it("resets one item without disturbing the others", () => {
    usePreferences.getState().setTheme("light");
    usePreferences.getState().setTerminateOnClose(true);
    usePreferences.getState().resetPreference("theme");
    expect(usePreferences.getState().theme).toBe(DEFAULT_PREFERENCES.theme);
    expect(usePreferences.getState().terminateOnClose).toBe(true);
  });

  it("resets everything at once", () => {
    usePreferences.getState().setTheme("dark");
    usePreferences.getState().setBaseFontSize(20);
    usePreferences.getState().resetAll();
    expect({ ...usePreferences.getState() }).toMatchObject(DEFAULT_PREFERENCES);
  });

  it("되돌리기 범위 목록이 설정 전체를 빠짐없이 나눈다 — 안전 설정은 되돌리지 않는 쪽에 있다", () => {
    const all = Object.keys(DEFAULT_PREFERENCES).sort();
    expect([...SETTINGS_RESET_KEYS, ...SETTINGS_KEPT_KEYS].sort()).toEqual(all);
    // 꺼 둔 자율 권한·켜 둔 킬 스위치가 "기본값으로 되돌리기" 한 번에 풀리면 안 된다.
    for (const key of ["claudeFullAutonomy", "codexFullAutonomy", "automationFullAccess", "gatewayBlocked", "gatewayObservability", "claudeProvider", "shortcutOverrides"]) {
      expect(SETTINGS_RESET_KEYS).not.toContain(key);
      expect(SETTINGS_KEPT_KEYS).toContain(key);
    }
  });

  it("persists and rehydrates every value", async () => {
    const values = new Map<string, string>();
    usePreferences.persist.setOptions({
      storage: createJSONStorage(() => ({
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); },
        removeItem: (key: string) => { values.delete(key); },
      })),
    });
    usePreferences.getState().setTheme("light");
    usePreferences.getState().setBaseFontSize(18);
    usePreferences.getState().setTerminateOnClose(true);
    usePreferences.getState().setQuitBehavior("terminate");
    usePreferences.getState().setFontFamily("Menlo, monospace");
    usePreferences.getState().setCursorStyle("bar");
    usePreferences.getState().setImeToggle("on");
    usePreferences.getState().setScrollbackLines(4096);
    usePreferences.getState().setOsc52Write(true);
    usePreferences.getState().setCopyOnSelect(true);
    usePreferences.getState().setOptionAsMeta(true);
    usePreferences.getState().setInterventionTextBadge(true);
    usePreferences.getState().setCliAutonomy("claude", false);
    usePreferences.getState().setCliAutonomy("codex", false);
    usePreferences.getState().setCliSandbox("claudeSandbox", false);
    usePreferences.getState().setCliSandbox("codexSandboxNetwork", true);
    usePreferences.getState().setClaudeProvider("zai-coding-plan");
    usePreferences.getState().setZaiMainModel("glm-5.3-flash[1m]");
    usePreferences.getState().setMinimaxMainModel("MiniMax-M3.1-Flash");
    usePreferences.getState().setGatewayObservability(true);
    usePreferences.getState().setGatewayBlocked(true);
    usePreferences.getState().setGatewayPoolStrategy("fill_first");
    usePreferences.getState().setResourceGuardOverrides({ rss_limit_bytes: "3221225472", sustain_ms: "30000" });
    usePreferences.getState().setReliefAutoYield(false);
    usePreferences.getState().setShortcutOverride("paste", { code: "KeyG", ctrl: true, meta: false, shift: true });
    usePreferences.getState().setTabSwipe({ sensitivity: "high", wrap: true });
    usePreferences.getState().setHandoffSwitchPercent(12);
    expect(JSON.parse([...values.values()][0]).state).toEqual({
      claudeFullAutonomy: false,
      codexFullAutonomy: false,
      claudeSandbox: false,
      codexSandbox: DEFAULT_PREFERENCES.codexSandbox,
      codexSandboxNetwork: true,
      automationFullAccess: false,
      claudeProvider: "zai-coding-plan",
      zaiMainModel: "glm-5.3-flash[1m]",
      minimaxMainModel: "MiniMax-M3.1-Flash",
      handoffModels: {},
      handoffSwitchPercent: 12,
      gatewayObservability: true,
      gatewayBlocked: true,
      gatewayPoolStrategy: "fill_first",
      resourceGuardOverrides: { rss_limit_bytes: "3221225472", sustain_ms: "30000" },
      reliefAutoYield: false,
      agentBackgrounds: true,
      agentTintVersion: 3,
      agentBackgroundColors: {
        claude: "#e0521f",
        codex: "#06a86b",
        opencode: "#1f6fe8",
        kimi: "#10c8e6",
        zai: "#6d3df5",
        minimax: "#dcc320",
        mcode: "#d8d820",
      },
      theme: "light",
      baseFontSize: 18,
      terminateOnClose: true,
      quitBehavior: "terminate",
      fontFamily: "Menlo, monospace",
      cursorStyle: "bar",
      imeToggle: "on",
      scrollbackLines: 4096,
      osc52Write: true,
      copyOnSelect: true,
      optionAsMeta: true,
      gpuRenderer: true,
      tabSwitchEffect: true,
      interventionTextBadge: true,
      missionEnterSend: true,
      shortcutOverrides: { paste: { code: "KeyG", ctrl: true, meta: false, shift: true } },
      tabSwipe: { enabled: true, sensitivity: "high", reverse: false, wrap: true },
    });
    const key = [...values.keys()][0];
    const saved = values.get(key)!;
    usePreferences.setState({
      claudeFullAutonomy: true,
      codexFullAutonomy: true,
      claudeProvider: "anthropic",
      zaiMainModel: "glm-5.3[1m]",
    });
    values.set(key, saved);
    await usePreferences.persist.rehydrate();
    expect(usePreferences.getState().claudeFullAutonomy).toBe(false);
    expect(usePreferences.getState().codexFullAutonomy).toBe(false);
    expect(usePreferences.getState().claudeSandbox).toBe(false);
    expect(usePreferences.getState().codexSandboxNetwork).toBe(true);
    expect(usePreferences.getState().claudeProvider).toBe("zai-coding-plan");
    expect(usePreferences.getState().zaiMainModel).toBe("glm-5.3-flash[1m]");
    expect(usePreferences.getState().theme).toBe("light");
    expect(usePreferences.getState().baseFontSize).toBe(18);
    expect(usePreferences.getState().terminateOnClose).toBe(true);
    expect(usePreferences.getState().quitBehavior).toBe("terminate");
    expect(usePreferences.getState().tabSwipe).toEqual({
      enabled: true,
      sensitivity: "high",
      reverse: false,
      wrap: true,
    });
    expect(usePreferences.getState().resourceGuardOverrides).toEqual({
      rss_limit_bytes: "3221225472",
      sustain_ms: "30000",
    });
    expect(usePreferences.getState().reliefAutoYield).toBe(false);
  });
});

describe("자원 정책 사용자 변경분(resourceGuardOverrides · reliefAutoYield)", () => {
  afterEach(() => usePreferences.setState({ ...DEFAULT_PREFERENCES }));

  it("기본은 변경분 없음·데몬 기본값 따름이다 — 이 설정이 없던 저장값도 그렇다", () => {
    expect(DEFAULT_PREFERENCES.resourceGuardOverrides).toEqual({});
    expect(DEFAULT_PREFERENCES.reliefAutoYield).toBeNull();
    expect(sanitizePreferences({}).resourceGuardOverrides).toEqual({});
    expect(sanitizePreferences({}).reliefAutoYield).toBeNull();
  });

  it("데몬이 받아들이는 항목만 남기고 범위 밖·모르는 키·타입이 어긋난 값은 버린다", () => {
    expect(
      sanitizePreferences({
        resourceGuardOverrides: {
          cpu_cores_limit: 1024,
          rss_limit_bytes: String(256 * 1024 * 1024),
          sustain_ms: "600000",
          rss_sustain_ms: "1000",
          auto_suspend: false,
          auto_resume: true,
          bogus: 1,
        },
      }).resourceGuardOverrides,
    ).toEqual({
      cpu_cores_limit: 1024,
      rss_limit_bytes: String(256 * 1024 * 1024),
      sustain_ms: "600000",
      rss_sustain_ms: "1000",
      auto_suspend: false,
      auto_resume: true,
    });
    expect(
      sanitizePreferences({
        resourceGuardOverrides: {
          cpu_cores_limit: 0,
          rss_limit_bytes: String(255 * 1024 * 1024),
          sustain_ms: "999",
          rss_sustain_ms: 5000,
          auto_suspend: "yes",
        },
      }).resourceGuardOverrides,
    ).toEqual({});
    expect(sanitizePreferences({ resourceGuardOverrides: [1, 2] }).resourceGuardOverrides).toEqual({});
    expect(sanitizePreferences({ reliefAutoYield: "false" }).reliefAutoYield).toBeNull();
    expect(sanitizePreferences({ reliefAutoYield: true }).reliefAutoYield).toBe(true);
  });

  it("setter도 같은 정리를 거치고, 되돌리기는 기본값(변경분 없음)으로 간다", () => {
    usePreferences.getState().setResourceGuardOverrides({ cpu_cores_limit: 2, sustain_ms: "1" });
    expect(usePreferences.getState().resourceGuardOverrides).toEqual({ cpu_cores_limit: 2 });
    usePreferences.getState().setReliefAutoYield(false);
    expect(usePreferences.getState().reliefAutoYield).toBe(false);
    usePreferences.getState().setReliefAutoYield(null);
    expect(usePreferences.getState().reliefAutoYield).toBeNull();
    usePreferences.getState().resetPreference("resourceGuardOverrides");
    expect(usePreferences.getState().resourceGuardOverrides).toEqual({});
  });
});


describe("autonomy preference defaults", () => {
  it("defaults existing installations to on while retaining explicit unchecked values", () => {
    expect(sanitizePreferences({}).claudeFullAutonomy).toBe(true);
    // 새 자동 입력 규칙의 FULL ACCESS 기본값은 꺼짐 — 켜 둔 사람만 새 규칙이 그렇게 시작한다.
    expect(sanitizePreferences({}).automationFullAccess).toBe(false);
    expect(sanitizePreferences({ automationFullAccess: true }).automationFullAccess).toBe(true);
    expect(sanitizePreferences({ automationFullAccess: "true" }).automationFullAccess).toBe(false);
    expect(sanitizePreferences({}).codexFullAutonomy).toBe(true);
    expect(sanitizePreferences({ claudeFullAutonomy: false, codexFullAutonomy: true })).toMatchObject({ claudeFullAutonomy: false, codexFullAutonomy: true });
    expect(sanitizePreferences({ claudeFullAutonomy: "false", codexFullAutonomy: 0 })).toMatchObject({ claudeFullAutonomy: true, codexFullAutonomy: true });
  });

  it("샌드박스 기본값은 확인한 OS(macOS)에서만 켜고, 직접 고른 값은 OS와 무관하게 둔다", () => {
    const mac = { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", platform: "MacIntel" };
    const windows = { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", platform: "Win32" };
    const linux = { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36", platform: "Linux x86_64" };
    try {
      vi.stubGlobal("navigator", mac);
      expect(sandboxDefault()).toBe(true);
      for (const other of [windows, linux]) {
        vi.stubGlobal("navigator", other);
        expect(sandboxDefault()).toBe(false);
      }
    } finally {
      vi.unstubAllGlobals();
    }
    expect(DEFAULT_PREFERENCES.claudeSandbox).toBe(sandboxDefault());
    expect(DEFAULT_PREFERENCES.codexSandboxNetwork).toBe(false);
    expect(sanitizePreferences({ claudeSandbox: false, codexSandboxNetwork: true }))
      .toMatchObject({ claudeSandbox: false, codexSandboxNetwork: true });
    expect(sanitizePreferences({ codexSandbox: true })).toMatchObject({ codexSandbox: true });
    expect(sanitizePreferences({ codexSandboxNetwork: "true" })).toMatchObject({ codexSandboxNetwork: false });
  });
});


describe("Claude 제공자 라우팅(claudeProvider · zaiMainModel)", () => {
  it("MiniMax 제공자와 모델을 받아들이고, 목록 밖 모델은 기본값으로 되돌린다", () => {
    expect(sanitizePreferences({ claudeProvider: "minimax-m-plan", minimaxMainModel: "MiniMax-M3.1-Flash" }))
      .toMatchObject({ claudeProvider: "minimax-m-plan", minimaxMainModel: "MiniMax-M3.1-Flash" });
    expect(sanitizePreferences({ minimaxMainModel: "glm-5.3" }).minimaxMainModel).toBe("MiniMax-M4[1m]");
  });

  afterEach(() => usePreferences.setState({ ...DEFAULT_PREFERENCES }));

  it("기본은 Claude Code 자체 인증 + GLM-5.3 — 이 설정이 없던 저장값도 그렇다", () => {
    expect(DEFAULT_PREFERENCES.claudeProvider).toBe("anthropic");
    expect(DEFAULT_PREFERENCES.zaiMainModel).toBe("glm-5.3[1m]");
    expect(sanitizePreferences({ theme: "dark" })).toMatchObject({
      claudeProvider: "anthropic",
      zaiMainModel: "glm-5.3[1m]",
    });
  });

  it("형식이 맞는 값만 받고 나머지는 조용히 기본값으로 떨어진다", () => {
    expect(sanitizePreferences({ claudeProvider: "zai-coding-plan", zaiMainModel: "glm-5.3-flash[1m]" })).toMatchObject({
      claudeProvider: "zai-coding-plan",
      zaiMainModel: "glm-5.3-flash[1m]",
    });
    // 데몬이 거부할 형식의 모델 id(계약 is_valid_zai_main_model 밖)는 저장값이어도 받지 않는다.
    expect(sanitizePreferences({ claudeProvider: "openai", zaiMainModel: "gpt-4.5" })).toMatchObject({
      claudeProvider: "anthropic",
      zaiMainModel: "glm-5.3[1m]",
    });
    expect(sanitizePreferences({ claudeProvider: true, zaiMainModel: 1 })).toMatchObject({
      claudeProvider: "anthropic",
      zaiMainModel: "glm-5.3[1m]",
    });
    expect(sanitizePreferences({ zaiMainModel: "glm-5.4" })).toMatchObject({ zaiMainModel: "glm-5.4" });
    expect(sanitizePreferences({ zaiMainModel: "glm 5.4" })).toMatchObject({ zaiMainModel: "glm-5.3[1m]" });
  });

  it("setter는 형식이 틀린 값만 기본값으로 되돌리고, 항목 되돌리기가 된다", () => {
    usePreferences.getState().setClaudeProvider("zai-coding-plan");
    usePreferences.getState().setZaiMainModel("glm-5.3-flash[1m]");
    expect(usePreferences.getState().claudeProvider).toBe("zai-coding-plan");
    expect(usePreferences.getState().zaiMainModel).toBe("glm-5.3-flash[1m]");
    expect(isPreferenceChanged(usePreferences.getState(), "claudeProvider")).toBe(true);
    // 프리셋 밖이라도 형식이 맞으면 받는다(공백·대문자는 정규화).
    usePreferences.getState().setZaiMainModel("  GLM-5.4[1m] ");
    expect(usePreferences.getState().zaiMainModel).toBe("glm-5.4[1m]");
    usePreferences.getState().setZaiMainModel("glm-9");
    expect(usePreferences.getState().zaiMainModel).toBe("glm-9");
    // 형식이 틀리면 기본값으로 되돌린다.
    usePreferences.getState().setZaiMainModel("gpt-5");
    expect(usePreferences.getState().zaiMainModel).toBe("glm-5.3[1m]");
    usePreferences.getState().setZaiMainModel("glm-5.4'; rm -rf ~");
    expect(usePreferences.getState().zaiMainModel).toBe("glm-5.3[1m]");
    usePreferences.getState().setClaudeProvider("bedrock" as never);
    expect(usePreferences.getState().claudeProvider).toBe("anthropic");
    usePreferences.getState().setClaudeProvider("zai-coding-plan");
    usePreferences.getState().resetPreference("claudeProvider");
    expect(usePreferences.getState().claudeProvider).toBe("anthropic");
  });
});

describe("fontFamily — null(자동)과 레거시 마이그레이션", () => {
  it("기본값은 null(자동)이다", () => {
    expect(sanitizeFontFamily(undefined)).toBeNull();
    expect(sanitizeFontFamily(null)).toBeNull();
    expect(sanitizeFontFamily("")).toBeNull();
  });

  it("레거시 기본 스택이 저장돼 있으면 자동으로 마이그레이션된다", () => {
    expect(sanitizeFontFamily(LEGACY_DEFAULT_FONT_FAMILY)).toBeNull();
    // 따옴표·공백 변형도 잡는다.
    expect(sanitizeFontFamily("Consolas,'Courier New',monospace")).toBeNull();
    expect(sanitizeFontFamily(" consolas , 'courier new' , monospace ")).toBeNull();
  });

  it("사용자가 고른 스택은 그대로 쓴다", () => {
    expect(sanitizeFontFamily("Menlo, monospace")).toBe("Menlo, monospace");
  });
});

describe("트랙패드 제스처 설정(tabSwipe)", () => {
  afterEach(() => usePreferences.setState({ ...DEFAULT_PREFERENCES }));

  it("기본값은 켬·보통·정방향·순환 없음이다", () => {
    expect(DEFAULT_PREFERENCES.tabSwipe).toEqual({
      enabled: true,
      sensitivity: "medium",
      reverse: false,
      wrap: false,
    });
  });

  it("이 설정이 없던 시절에 저장된 값도 기본값으로 살아난다", () => {
    expect(sanitizePreferences({ theme: "dark" }).tabSwipe).toEqual(DEFAULT_PREFERENCES.tabSwipe);
    expect(sanitizeTabSwipe(undefined)).toEqual(DEFAULT_PREFERENCES.tabSwipe);
    expect(sanitizeTabSwipe(null)).toEqual(DEFAULT_PREFERENCES.tabSwipe);
    expect(sanitizeTabSwipe("nope")).toEqual(DEFAULT_PREFERENCES.tabSwipe);
  });

  it("일부만 저장된 값은 모자란 자리만 채운다(다른 선택을 지우지 않는다)", () => {
    expect(sanitizeTabSwipe({ enabled: false })).toEqual({
      enabled: false,
      sensitivity: "medium",
      reverse: false,
      wrap: false,
    });
    expect(sanitizeTabSwipe({ sensitivity: "low", wrap: true })).toEqual({
      enabled: true,
      sensitivity: "low",
      reverse: false,
      wrap: true,
    });
  });

  it("모르는 감도·타입은 조용히 기본값으로 떨어진다", () => {
    expect(sanitizeTabSwipe({ sensitivity: "turbo" }).sensitivity).toBe("medium");
    expect(sanitizeTabSwipe({ enabled: 1, reverse: "yes", wrap: null })).toEqual(
      DEFAULT_PREFERENCES.tabSwipe,
    );
  });

  it("setTabSwipe는 넘긴 항목만 바꾸고, 되돌리기는 한 번에 기본값으로", () => {
    usePreferences.getState().setTabSwipe({ sensitivity: "high" });
    usePreferences.getState().setTabSwipe({ reverse: true });
    expect(usePreferences.getState().tabSwipe).toEqual({
      enabled: true,
      sensitivity: "high",
      reverse: true,
      wrap: false,
    });
    usePreferences.getState().resetPreference("tabSwipe");
    expect(usePreferences.getState().tabSwipe).toEqual(DEFAULT_PREFERENCES.tabSwipe);
  });
});
