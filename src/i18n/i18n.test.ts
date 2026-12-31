/**
 * i18n 코어 계약: {name} 치환, 키 폴백, 언어 저장소 스키마 거부,
 * 그리고 섹션별 ko/en 키 집합 동일성(번역 누락 방지).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LANGUAGE,
  createI18nStore,
  detectLanguage,
  formatMessage,
  messagesSnapshot,
  resolveLanguage,
  subscribeLanguage,
  t,
  translate,
  useI18nStore,
} from "./core";
import { mobileSection } from "./sections/mobile";
import { summarySection } from "./sections/summary";
import { appSection } from "./sections/app";
import { settingsSection } from "./sections/settings";
import { terminalSection } from "./sections/terminal";
import { monitorSection } from "./sections/monitor";
import { workloadsSection } from "./sections/workloads";
import { profilesSection } from "./sections/profiles";
import { missionsSection } from "./sections/missions";
import { scheduleSection } from "./sections/schedule";
import { autoContinueSection } from "./sections/autoContinue";
import { automationSection } from "./sections/automation";
import { cliUseSection } from "./sections/cliUse";
import { automationCatalog } from "./automationCatalog";
import { catalog, packCatalog } from "./catalog";
import { settingsPageCatalog } from "./settingsPageCatalog";
import { missionSetupCatalog } from "./missionSetupCatalog";
import { workbenchCatalog } from "./workbenchCatalog";
import { projectDialogCatalog } from "./projectDialogCatalog";

it("설정·미션 전용 문구를 분리해도 초기 화면의 공유 문구와 양쪽 언어의 전체 번역을 보존한다", () => {
  const startup = packCatalog("startup");
  const missionPage = packCatalog("missionPage");
  const result = packCatalog("missionResult");
  expect(startup.keys).toEqual(expect.arrayContaining([
    "hosts.invite", "palette.aria", "terminal.overlay.retry",
    "profile.leaveUnsaved", "profile.closeUnsaved", "profile.form.noProbe", "profile.error.programRequired",
    "settings.shortcuts.action", "settings.item.codexFullAutonomy.label", "settings.zai.launch.keyMissing",
    "missions.result.title", "missions.result.refresh", "missions.lead.decisionAnswer", "missions.decision.live", "missions.control.pause",
    "missions.create.leaveWarning", "missions.create.restoreFailed", "missions.create.openSettings",
    "missions.create.costInvalid", "missions.create.costCap", "missions.create.costCapNone", "missions.create.costCapSummary",
    "missions.settings.manage", "missions.settings.probeStatus.verified", "missions.settings.probeStatus.failed",
  ]));
  expect(missionSetupCatalog.keys).toEqual(expect.arrayContaining([
    "missions.create.goal", "missions.quickSetup.title", "missions.guide.recovery",
  ]));
  expect(missionPage.keys).toEqual(expect.arrayContaining(["missions.detail.noSelection", "missions.team.empty", "missions.result.runCount"]));
  expect(settingsPageCatalog.keys).toEqual(expect.arrayContaining([
    "profile.panel.title", "profile.importPreview", "profile.edit", "profile.deleteConfirm",
    "settings.item.missionModels.label", "missions.settings.rolesTitle", "missions.trust.local", "missions.provider.openai",
  ]));
  expect(workbenchCatalog.keys).toEqual(expect.arrayContaining([
    "project.title", "project.create", "project.loading", "project.failed", "project.chooseInsertFile",
    "handoff.title", "queue.aria.drawer", "managed.title", "layoutEditor.title", "menu.native.file", "search.title",
  ]));
  expect(projectDialogCatalog.keys).toEqual(expect.arrayContaining(["project.name", "project.files", "project.saveFailed"]));
  const parts = [startup, workbenchCatalog, projectDialogCatalog, settingsPageCatalog, missionPage, missionSetupCatalog];
  expect(parts.reduce((count, part) => count + part.keys.length, 0))
    .toBe(catalog.keys.length + result.keys.length);
  for (const lang of ["ko", "en"] as const) {
    const entries = (part: typeof catalog) => part.keys.map((key, i) => [key, part[lang][i]]);
    expect(Object.fromEntries(parts.flatMap(entries)))
      .toEqual(Object.fromEntries([...entries(catalog), ...entries(result)]));
  }
});

describe("formatMessage", () => {
  it("substitutes {name} placeholders", () => {
    expect(formatMessage("탭 {index}", { index: 3 })).toBe("탭 3");
    expect(formatMessage("{a}·{b}", { a: "x", b: 42 })).toBe("x·42");
  });

  it("leaves unknown placeholders untouched", () => {
    expect(formatMessage("WSL — {distro}", {})).toBe("WSL — {distro}");
    expect(formatMessage("no params")).toBe("no params");
    expect(formatMessage("{label}을(를) 지웁니다", {})).toBe("{label}을(를) 지웁니다");
  });

  it("picks the Korean particle that fits the filled value", () => {
    expect(formatMessage("{label}을(를) 적용할 수 없습니다", { label: "메모리 상한" })).toBe("메모리 상한을 적용할 수 없습니다");
    expect(formatMessage("{label}을(를) 되돌리기", { label: "테마" })).toBe("테마를 되돌리기");
    expect(formatMessage("‘{task}’이(가) 대기 중", { task: "API 구현" })).toBe("‘API 구현’이 대기 중");
    expect(formatMessage("{name}은(는) 켜짐", { name: "트랙패드" })).toBe("트랙패드는 켜짐");
    // ㄹ 받침 뒤의 (으)로는 "로"다.
    expect(formatMessage("{model}(으)로 바꿉니다", { model: "서울" })).toBe("서울로 바꿉니다");
    expect(formatMessage("{model}(으)로 바꿉니다", { model: "구글 검색" })).toBe("구글 검색으로 바꿉니다");
  });

  it("reads numbers aloud to pick the particle", () => {
    const attempt = (n: number | string) => formatMessage("시도 {n}이(가) 진행 중", { n });
    expect([1, 2, 3, 4, 6, 9, 10, 20, 100, 0].map(attempt)).toEqual([
      "시도 1이 진행 중", "시도 2가 진행 중", "시도 3이 진행 중", "시도 4가 진행 중", "시도 6이 진행 중",
      "시도 9가 진행 중", "시도 10이 진행 중", "시도 20이 진행 중", "시도 100이 진행 중", "시도 0이 진행 중",
    ]);
    // 모델 이름 끝의 판 번호: 오·이·육(ㄱ 받침)·칠(ㄹ 받침).
    expect(formatMessage("{m}(으)로", { m: "claude-sonnet-4-5" })).toBe("claude-sonnet-4-5로");
    expect(formatMessage("{m}(으)로", { m: "gpt-5.2" })).toBe("gpt-5.2로");
    expect(formatMessage("{m}(으)로", { m: "glm-4.6" })).toBe("glm-4.6으로");
    expect(formatMessage("{m}(으)로", { m: "o7" })).toBe("o7로");
  });

  it("keeps both forms when the value's reading is unknown", () => {
    expect(formatMessage("{keys}은(는) 충돌합니다", { keys: "ANTHROPIC_BASE_URL" })).toBe("ANTHROPIC_BASE_URL은(는) 충돌합니다");
    expect(formatMessage("{m}(으)로", { m: "Opus" })).toBe("Opus(으)로");
    expect(formatMessage("{p}이(가)", { p: "50%" })).toBe("50%이(가)");
  });

  it("reads the policy editor notices without bracketed particles", () => {
    const require = formatMessage(profilesSection.ko["caps.notice.require"], { support: "미지원", label: "메모리 상한" });
    const prefer = formatMessage(profilesSection.ko["caps.notice.prefer"], { label: "CPU 상한" });
    for (const notice of [require, prefer]) expect(notice).not.toMatch(/을\(를\)|이\(가\)/);
    expect(require).toContain("메모리 상한");
    expect(prefer).toContain("CPU 상한");
  });
});

describe("translate", () => {
  it("falls back to the default language, then the key itself", () => {
    expect(translate("en", "__missing_everywhere__").startsWith("__missing_everywhere__")).toBe(
      true,
    );
  });

  it("translates registered keys per language", () => {
    expect(translate("ko", "app.empty.title")).toBe("빈 프로젝트");
    expect(translate("en", "app.empty.title")).toBe("Empty project");
    expect(translate("ko", "automation.title")).toBe("자동 입력");
    expect(translate("en", "automation.title")).toBe("Auto input");
  });
});

describe("detectLanguage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("자동 모드에서 번역마다 시스템 언어를 다시 읽지 않고 언어 변경과 구독 해제를 반영한다", () => {
    vi.stubGlobal("window", new EventTarget());
    let locale = "ko-KR";
    const languages = vi.fn(() => ["fr-FR", locale]);
    vi.stubGlobal("navigator", { get languages() { return languages(); } });
    const title = () => t("app.empty.title");
    const changed = vi.fn(title);
    const stop = subscribeLanguage(changed);
    try {
      for (let i = 0; i < 100; i++) expect(title()).toBe("빈 프로젝트");
      expect(languages).toHaveBeenCalledTimes(1);
      locale = "en-US";
      window.dispatchEvent(new Event("languagechange"));
      expect(changed).toHaveReturnedWith("Empty project");
      expect(title()).toBe("Empty project");
      expect(languages).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
    locale = "ko-KR";
    expect(title()).toBe("빈 프로젝트");
  });

  it("returns the default language when navigator is absent (node)", () => {
    expect(detectLanguage()).toBe(DEFAULT_LANGUAGE);
  });

  it("detects Korean and English from the primary language when the preference list is unavailable", () => {
    // window까지 붙여야 브라우저 경로로 들어간다(node에선 window가 없다).
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { language: "ko-KR" });
    expect(detectLanguage()).toBe("ko");
    vi.stubGlobal("navigator", { language: "en-US" });
    expect(detectLanguage()).toBe("en");
  });

  it.each([
    { languages: ["ja-JP", "KO-kr", "en-US"], expected: "ko" },
    { languages: ["fr-CA", "en-GB", "ko-KR"], expected: "en" },
    { languages: ["kok-IN", "fr-FR"], expected: "en" },
  ])("uses the first supported language in $languages for automatic mode", ({ languages, expected }) => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { language: languages[0], languages });

    expect(resolveLanguage(null)).toBe(expected);
    expect(resolveLanguage("ko")).toBe("ko");
    expect(resolveLanguage("en")).toBe("en");
  });

  it("uses the primary language when the webview provides an empty preference list", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { language: "ko-KR", languages: [] });
    expect(resolveLanguage(null)).toBe("ko");
  });
});

describe("ko/en key parity (번역 누락 방지)", () => {
  const sections: Record<string, { ko: Record<string, string>; en: Record<string, string> }> = {
    app: appSection,
    settings: settingsSection,
    terminal: terminalSection,
    monitor: monitorSection,
    workloads: workloadsSection,
    profiles: profilesSection,
    missions: missionsSection,
    schedule: scheduleSection,
    autoContinue: autoContinueSection,
    automation: automationSection,
    mobile: mobileSection,
    summary: summarySection,
    cliUse: cliUseSection,
  };

  it("자동 입력 초기 사전은 터미널과 모바일 문구를 포함하고 화면 전용 문구를 제외한다", () => {
    expect(automationCatalog.keys).toEqual(expect.arrayContaining([
      "automation.open", "automation.form.submit", "automation.reason.ai-empty-reply", "automation.ops.loading",
      "automation.form.trigger.manual_context", "automation.ai.error.url", "automation.ai.storeError.save",
    ]));
    for (const key of [
      "automation.history.title", "automation.plan.label", "automation.ver.title",
      "automation.form.guide", "automation.ai.title", "automation.quality.title",
    ]) {
      expect(automationCatalog.keys).not.toContain(key);
    }
  });

  it("결과 탭 이름은 즉시 제공하고 실행 상세를 불러오면 결과 문구를 동기 조회한다", async () => {
    expect(translate("ko", "missions.result.title")).toBe("결과");
    expect(translate("ko", "missions.result.refresh")).toBe("갱신");
    expect(translate("en", "missions.result.refresh")).toBe("Refresh");
    expect(messagesSnapshot("ko")).not.toHaveProperty(["missions.result.runCount"]);
    await import("../features/missions/RunDetail");
    expect(translate("ko", "missions.result.runCount", { count: 3 })).toBe("실행 3건");
    expect(translate("en", "missions.result.runCount", { count: 3 })).toBe("3 runs");
  });

  it.each(["ko", "en"] as const)("화면 로드 후 %s 사전의 모든 키와 값이 섹션 병합 결과와 일치한다", async lang => {
    await import("../features/missions/ResultReview");
    await import("../features/automation/AutomationPagePlainTab");
    const expected = Object.assign({}, ...Object.values(sections).map(section => section[lang]));
    expect(messagesSnapshot(lang)).toEqual(expected);
    const translated = Object.fromEntries(Object.keys(expected).map(key => [key, translate(lang, key)]));
    expect(translated).toEqual(expected);
  });

  it.each(Object.keys(sections))("%s 섹션의 ko/en 키 집합이 동일하다", (name) => {
    const { ko, en } = sections[name];
    expect(Object.keys(en).sort()).toEqual(Object.keys(ko).sort());
  });

  it("ko 사전에 빈 문구가 없다", () => {
    for (const { ko } of Object.values(sections)) {
      for (const [key, value] of Object.entries(ko)) {
        expect(value.length, `${key} must not be empty`).toBeGreaterThan(0);
      }
    }
  });
});

describe("i18n store", () => {
  beforeEach(() => {
    useI18nStore.setState({ language: null });
  });

  it("persists an explicit language choice and resets to auto with null", () => {
    useI18nStore.getState().setLanguage("en");
    expect(useI18nStore.getState().language).toBe("en");
    useI18nStore.getState().setLanguage(null);
    expect(useI18nStore.getState().language).toBeNull();
  });

  it("rejects persisted schemas with unknown values (merge 가드)", async () => {
    const storage = new Map<string, string>([
      // persist가 쓰는 봉투 형식(version 포함)을 그대로 흉내 낸다.
      ["iyagi.language.v1", JSON.stringify({ state: { language: "fr" }, version: 0 })],
    ]);
    const store = createI18nStore({
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => void storage.set(k, v),
      removeItem: (k) => void storage.delete(k),
    });
    await vi.waitFor(() => {
      expect(store.getState().language).toBeNull();
    });
  });

  it("recovers from malformed persisted JSON and completes hydration", async () => {
    const storage = new Map<string, string>([["iyagi.language.v1", "{broken"]]);
    const setItem = vi.fn((k: string, v: string) => { storage.set(k, v); });
    const store = createI18nStore({
      getItem: (k) => storage.get(k) ?? null,
      setItem,
      removeItem: (k) => void storage.delete(k),
    });
    await vi.waitFor(() => {
      expect(store.persist.hasHydrated()).toBe(true);
    });
    expect(store.getState().language).toBeNull();
    store.getState().setLanguage("en");
    expect(store.getState().language).toBe("en");
    expect(setItem).toHaveBeenCalled();
    expect(JSON.parse(storage.get("iyagi.language.v1")!).state.language).toBe("en");
  });

  it("accepts a valid persisted language", async () => {
    const storage = new Map<string, string>([
      ["iyagi.language.v1", JSON.stringify({ state: { language: "en" }, version: 0 })],
    ]);
    const store = createI18nStore({
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => void storage.set(k, v),
      removeItem: (k) => void storage.delete(k),
    });
    await vi.waitFor(() => {
      expect(store.getState().language).toBe("en");
    });
  });
});

it("미션 목록·관리 실행·빠른 설정이 페이지 사전 없이 쓰는 문구는 초기 사전에 남는다", () => {
  // 0.1.42의 지연 사전 분리 뒤 함대·할당 보드, 관리 실행의 프로필 편집, 빠른 설정에서 키가 그대로 보였다.
  expect(packCatalog("startup").keys).toEqual(expect.arrayContaining([
    "missions.team.liveCount", "missions.team.unassigned", "missions.workspace.lead", "missions.outcome.sameGoal",
    "missions.quota.options", "missions.retry.waiting", "missions.banner.open", "missions.detail.model",
    "missions.draft.start", "missions.notice.rateLimit", "missions.planRepair.short",
    "missions.create.fullAccess", "missions.create.parallel", "missions.create.team", "missions.create.inspect",
    "missions.create.repoRequired", "missions.create.startFailedLead", "missions.create.submitReason.checking",
    "missions.settings.advanced", "missions.settings.saveTeam", "profile.form.name", "profile.delete",
    "missions.settings.effortDefault", "missions.teamPicker.effort", "missions.teamPicker.defaultOnly",
    "missions.result.unknownTask",
  ]));
});
