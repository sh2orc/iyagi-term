/**
 * 로컬 사용자 설정의 단일 원본(04-ui.md §1 설정 페이지가 읽고 쓴다).
 *
 * - 값은 전부 localStorage에 지속하며 스키마가 어긋난 값은 조용히 기본값으로
 *   되돌린다(i18n 스토어 merge 가드와 같은 패턴). 저장 키는 예전 이름을
 *   그대로 쓴다 — 이미 배포된 `terminateOnClose` 값을 마이그레이션 코드
 *   없이 이어받기 위해서다.
 * - 터미널 출력·환경 변수는 절대 넣지 않는다(04 §4).
 * - 설정 항목을 추가하는 자리는 세 곳뿐이다: PreferenceValues,
 *   DEFAULT_PREFERENCES, sanitize. 그러면 setter·되돌리기·검색이 따라온다.
 */

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { shallow } from "zustand/shallow";
import { DEFAULT_FONT_SIZE } from "../features/terminal/zoom";
import { currentPlatform } from "../features/terminal/shortcuts";
import {
  DEFAULT_TAB_SWIPE,
  TAB_SWIPE_SENSITIVITIES,
  type TabSwipePrefs,
  type TabSwipeSensitivity,
} from "../features/terminal/tabSwipe";
import type {
  KeyBinding,
  ShortcutAction,
  ShortcutOverrides,
} from "../features/terminal/shortcuts";
import { OVERRIDABLE_ACTIONS } from "../features/terminal/shortcuts";
import {
  AGENT_TINT_KEYS,
  DEFAULT_AGENT_TINTS,
  isHexColor,
  LEGACY_AGENT_TINTS,
  type AgentTintKey,
} from "../features/terminal/paneBackground";
import type { GatewayPoolStrategy } from "../generated/GatewayPoolStrategy";
import type { GuardPolicy } from "../generated/GuardPolicy";
import { sanitizeGuardOverrides } from "../features/workloads/resourcePolicy";

export type ThemePreference = "system" | "dark" | "light";
export const THEME_PREFERENCES: readonly ThemePreference[] = ["system", "dark", "light"];

/**
 * 앱 종료 시 살아 있는 터미널 처리(04 §2의 창 닫기 정책과 짝):
 * ask = 매번 묻기, keep = 터미널을 백그라운드에 두고 앱만 종료,
 * terminate = 터미널까지 모두 종료.
 */
export type QuitBehavior = "ask" | "keep" | "terminate";
export const QUIT_BEHAVIORS: readonly QuitBehavior[] = ["ask", "keep", "terminate"];

/**
 * Shift+Space 강제 전환(iyagi 고유 기능, bridge/ime.rs) — 켜 둔 CJK(한국어·
 * 중국어·일본어) 입력 소스와 라틴 자판 사이 토글:
 * auto = OS에 CJK 입력 소스가 있을 때만, on = 항상, off = Shift+Space는 공백.
 */
export type ImeToggleMode = "auto" | "on" | "off";
export const IME_TOGGLE_MODES: readonly ImeToggleMode[] = ["auto", "on", "off"];

/**
 * Claude Code 실행의 모델 제공자(설정 → 연동 → Z.ai Coding Plan):
 * anthropic = Claude Code 자체 인증 그대로, zai-coding-plan = 데몬이 저장된
 * Z.ai 키로 Anthropic 호환 엔드포인트에 라우팅(LaunchRequest.claude_provider).
 * 값은 선택자일 뿐이다 — 키 자체는 프론트에 오지 않는다.
 */
export type ClaudeProviderPreference = "anthropic" | "zai-coding-plan" | "minimax-m-plan";
export const CLAUDE_PROVIDER_PREFERENCES: readonly ClaudeProviderPreference[] = [
  "anthropic",
  "zai-coding-plan",
  "minimax-m-plan",
];

/** MiniMax 라우팅과 ccm이 쓸 모델. term-contracts `MINIMAX_CLAUDE_MAIN_MODELS`의 미러(첫 항목이 기본값). */
export const MINIMAX_MAIN_MODELS: readonly string[] = ["MiniMax-M4[1m]", "MiniMax-M3.1-Flash"];

/**
 * Z.ai 라우팅 시 opus/sonnet 슬롯에 들어갈 주 모델 id. 프리셋 밖의 id도 형식만
 * 맞으면 쓸 수 있다([`isValidZaiMainModel`]) — Z.ai가 새 모델을 내놓아도 앱을
 * 다시 받지 않고 id를 직접 넣으면 된다.
 */
export type ZaiMainModel = string;
/** 설정 화면의 선택지. term-contracts `ZAI_CLAUDE_MAIN_MODELS`의 미러(첫 항목이 기본값). */
export const ZAI_MAIN_MODELS: readonly ZaiMainModel[] = ["glm-5.3[1m]", "glm-5.3-flash[1m]", "glm-5.4[1m]"];
/** haiku/백그라운드 슬롯은 데몬이 고정한다(`ZAI_CLAUDE_HAIKU_MODEL`) — 표시용 미러. */
export const ZAI_HAIKU_MODEL: ZaiMainModel = "glm-5.3-flash[1m]";
/** term-contracts `ZAI_CLAUDE_MAIN_MODEL_MAX_LEN`의 미러. */
export const ZAI_MAIN_MODEL_MAX_LENGTH = 64;
/** term-contracts `is_valid_zai_main_model`의 미러: 소문자 `glm`으로 시작, 소문자·숫자·`. - _ [ ]`만. */
const ZAI_MAIN_MODEL_PATTERN = /^glm[a-z0-9._[\]-]*$/;

/** 데몬이 받아들이는 형식의 주 모델 id인가(정규화하지 않는다 — [`normalizeZaiMainModel`] 먼저). */
export function isValidZaiMainModel(value: string): boolean {
  return value.length <= ZAI_MAIN_MODEL_MAX_LENGTH && ZAI_MAIN_MODEL_PATTERN.test(value);
}

/** 직접 입력값 정규화: 앞뒤 공백을 지우고 소문자로(Z.ai id는 소문자다). */
export function normalizeZaiMainModel(value: string): string {
  return value.trim().toLowerCase();
}

/** 저장·설정용: 정규화해서 형식이 맞으면 그 값, 아니면 `null`. */
function acceptZaiMainModel(value: unknown): ZaiMainModel | null {
  if (typeof value !== "string") return null;
  const model = normalizeZaiMainModel(value);
  return isValidZaiMainModel(model) ? model : null;
}

export const HANDOFF_PROVIDERS = ["codex", "claude", "zai", "minimax", "opencode", "kimi"] as const;
export type HandoffProvider = typeof HANDOFF_PROVIDERS[number];
export interface HandoffModel {
  model: string;
  effort: string;
}
export type HandoffModels = Partial<Record<HandoffProvider, HandoffModel>>;
export const CLI_MODEL_DEFAULT: HandoffModel = { model: "", effort: "" };

export function validHandoffModel(provider: HandoffProvider, value: HandoffModel): boolean {
  const modelOK = !value.model || (provider === "zai" ? isValidZaiMainModel(value.model)
    // 인계 화면은 직접 입력도 지원한다. term-contracts의 is_valid_minimax_main_model과 같은 형식이다.
    : provider === "minimax" ? value.model.length <= ZAI_MAIN_MODEL_MAX_LENGTH && /^MiniMax[a-zA-Z0-9._[\]-]*$/.test(value.model)
    : /^[a-zA-Z0-9][a-zA-Z0-9._:/[\]-]{0,127}$/.test(value.model));
  if (provider === "opencode" && value.model && !/^[^/]+\/.+/.test(value.model)) return false;
  if (provider === "kimi" && value.effort && !["low", "medium", "high", "xhigh", "max"].includes(value.effort)) return false;
  return modelOK && (!value.effort || /^[a-z][a-z0-9_-]{0,31}$/.test(value.effort));
}

function acceptSwitchPercent(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100 ? (value as number) : null;
}

function sanitizeHandoffModels(value: unknown): HandoffModels {
  const models: HandoffModels = {};
  if (!value || typeof value !== "object") return models;
  for (const provider of HANDOFF_PROVIDERS) {
    const entry = (value as HandoffModels)[provider];
    if (entry && typeof entry.model === "string" && typeof entry.effort === "string" && validHandoffModel(provider, entry)) {
      models[provider] = { model: entry.model, effort: entry.effort };
    }
  }
  return models;
}

/** 게이트웨이 키 풀 회전 전략 — 생성 타입 `GatewayPoolStrategy`의 값 목록(sanitize용). */
export const GATEWAY_POOL_STRATEGIES: readonly GatewayPoolStrategy[] = ["round_robin", "fill_first"];

/** 04-ui.md §4 "zoom 9..24px" — 기본 글꼴 크기도 같은 범위를 쓴다. */
export const MIN_BASE_FONT_SIZE = 9;
export const MAX_BASE_FONT_SIZE = 24;

export interface PreferenceValues {
  /** 화면 테마. system이면 OS의 prefers-color-scheme을 따른다. */
  theme: ThemePreference;
  claudeFullAutonomy: boolean;
  codexFullAutonomy: boolean;
  /**
   * 자율 권한이 켜져 있을 때 CLI 자체 샌드박스 안에서만 돌린다(작업 폴더 밖 쓰기·외부 접속 차단).
   * 샌드박스가 실제로 막는지 확인한 OS는 macOS뿐이라(2026-12-21) 거기서만 켜진 채로 시작한다.
   */
  claudeSandbox: boolean;
  codexSandbox: boolean;
  /** Codex 샌드박스 안에서 외부 접속까지 허락한다(패키지 설치, git fetch). */
  codexSandboxNetwork: boolean;
  /**
   * 새로 만드는 AI 자동 입력 규칙의 FULL ACCESS 기본값 — 켜면 승인 대기·화면 승인 메뉴·암호
   * 입력 가드를 건너뛰고 끝까지 진행한다. 규칙마다 저장된 `spec.full_access`가 언제나
   * 우선하며, 이 값은 새 규칙 폼의 시작값일 뿐이다.
   */
  automationFullAccess: boolean;
  /**
   * Claude Code 터미널(빠른 실행·관리 실행·재개)을 어느 제공자로 열지.
   * 일반 셸에는 적용되지 않는다. 기본은 Claude Code 자체 인증.
   */
  claudeProvider: ClaudeProviderPreference;
  /** Z.ai 라우팅 시 주 모델(opus·sonnet 슬롯). claudeProvider가 zai-coding-plan일 때만 쓰인다. */
  zaiMainModel: ZaiMainModel;
  /** MiniMax 라우팅과 ccm이 쓸 모델([`MINIMAX_MAIN_MODELS`] 중 하나). */
  minimaxMainModel: string;
  handoffModels: HandoffModels;
  /** 남은 한도가 이 비율(%) 이하가 되면 예약된 AI 전환을 한다(0이면 한도에 닿았을 때). */
  handoffSwitchPercent: number;
  /** 관측 게이트웨이: Z.ai 라우팅 Claude pane의 토큰 사용량을 데몬이 계량하고
   *  킬 스위치를 제공한다. 데몬 정책은 세션 수명이라 앱이 붙을 때마다 다시
   *  적용한다(참 진실 원본은 이 설정). */
  gatewayObservability: boolean;
  /** 게이트웨이 킬 스위치(모든 요청 403). 데몬 정책과 함께 연결마다 다시 적용한다. */
  gatewayBlocked: boolean;
  /** API 키 풀 회전 전략. 데몬 정책과 함께 연결마다 다시 적용한다. */
  gatewayPoolStrategy: GatewayPoolStrategy;
  /**
   * 사용자가 바꾼 자원 가드 정책 항목만(설정 → 자원 관리). 나머지 항목은 데몬이
   * 호스트에서 유도한 기본값을 따른다. 데몬 정책은 메모리에만 있어(재시작 →
   * 기본값) 컨트롤러가 붙을 때마다 현재 정책 위에 이 값을 얹어 다시 보낸다.
   */
  resourceGuardOverrides: Partial<GuardPolicy>;
  /** 사용자가 바꾼 자동 양보(relief.auto_yield). null이면 데몬 기본값(켬)을 따른다. */
  reliefAutoYield: boolean | null;
  /** 새 터미널이 시작하는 글꼴 크기(pane zoom의 기준점이기도 하다). */
  baseFontSize: number;
  /** 창을 닫을 때 묻지 않고 터미널까지 종료(04 §2). */
  terminateOnClose: boolean;
  /** 앱 종료 시 터미널 처리 — 기본은 매번 묻기. */
  quitBehavior: QuitBehavior;
  /** 터미널 글꼴 패밀리(쉼표 폴백 목록, W3-1). */
  /**
   * null = 자동(xtermSetup의 리졸버가 내장 Nanum/설치된 한국어 코딩 폰트를
   * 고른다). 사용자가 입력하면 그 스택을 쓴다.
   */
  fontFamily: string | null;
  /** 커서 모양(W3-1). */
  cursorStyle: "block" | "underline" | "bar";
  /** Shift+Space CJK↔라틴 강제 전환 — 기본은 자동(CJK 입력 소스가 있을 때). */
  imeToggle: ImeToggleMode;
  /** 스크롤백 줄 수(pane당, W3-1). */
  scrollbackLines: number;
  /** OSC 52 클립보드 쓰기 허용(기본 거절 — 04 §6, W2). */
  osc52Write: boolean;
  /** 마우스로 고른 글을 떼는 순간 클립보드에 복사(iTerm2처럼, copyOnSelect.ts). 기본 끔 — 클립보드가 저절로 바뀌지 않게. */
  copyOnSelect: boolean;
  /**
   * macOS에서 Option을 Meta로 쓴다(Option+B → ESC b). 끄면 Option+글자는 특수문자(∫ 등)를 낸다 —
   * 기본은 macOS 터미널들처럼 끔. 다른 OS의 Alt는 원래 Meta다.
   */
  optionAsMeta: boolean;
  /**
   * WebGL 렌더러(기본 켬). 박스·블록 글자가 행 틈 없이 이어진다. GPU/드라이버
   * 문제가 있으면 끄면 xterm 기본 DOM 렌더러를 쓴다(04-ui §4).
   */
  gpuRenderer: boolean;
  /**
   * 에이전트별 터미널 배경색(paneBackground.ts). 감지된 에이전트마다
   * 서로 다른 색조로 칠한다. 기본 켬.
   */
  agentBackgrounds: boolean;
  /** 에이전트별(claude/zai/codex/opencode) 색조 색 "#rrggbb". */
  agentBackgroundColors: Record<AgentTintKey, string>;
  /** 탭 전환 시 들어오는 탭이 살짝 밀려 들어오는 효과(features/terminal/tabSwitchEffect.ts). */
  tabSwitchEffect: boolean;
  /** 저신뢰 텍스트 패턴 감지 배지(기본 off — §2.1 opt-in fallback, W3-5). */
  interventionTextBadge: boolean;
  /**
   * AI 작업 대화 입력창에서 Enter로 전송(05-ui §4 "Enter 전송은 사용자
   * 설정을 따른다"). 끄면 Ctrl/Cmd+Enter로만 전송한다. 기본 켬.
   */
  missionEnterSend: boolean;
  /** 단축키 재정의(W3-2): 바인딩 테이블만 소유, 가드는 불가침. */
  shortcutOverrides: ShortcutOverrides;
  /**
   * 트랙패드 두 손가락 가로 스와이프로 탭 전환(features/terminal/tabSwipe.ts).
   * 감도는 문턱(px), reverse는 자연스러운 스크롤을 끈 사용자용, wrap은 끝에서
   * 반대편 끝으로 순환할지.
   */
  tabSwipe: TabSwipePrefs;
}

export const CURSOR_STYLES: readonly string[] = ["block", "underline", "bar"];
/** 레거시 기본 스택 — 저장된 이 값은 '자동'으로 마이그레이션한다. */
export const LEGACY_DEFAULT_FONT_FAMILY = "Consolas, 'Courier New', monospace";
/** 스크롤백 상한 — Wave 1 메모리 매트릭스 실행 전의 보수적 상한(W3-1). */
export const MIN_SCROLLBACK_LINES = 100;
export const MAX_SCROLLBACK_LINES = 100_000;

export function sandboxDefault(): boolean {
  return currentPlatform() === "darwin";
}

export const DEFAULT_PREFERENCES: PreferenceValues = {
  theme: "system",
  claudeFullAutonomy: true,
  codexFullAutonomy: true,
  claudeSandbox: sandboxDefault(),
  codexSandbox: sandboxDefault(),
  codexSandboxNetwork: false,
  automationFullAccess: false,
  claudeProvider: "anthropic",
  zaiMainModel: ZAI_MAIN_MODELS[0],
  minimaxMainModel: MINIMAX_MAIN_MODELS[0],
  handoffModels: {},
  handoffSwitchPercent: 5,
  gatewayObservability: false,
  gatewayBlocked: false,
  gatewayPoolStrategy: "round_robin",
  resourceGuardOverrides: {},
  reliefAutoYield: null,
  baseFontSize: DEFAULT_FONT_SIZE,
  terminateOnClose: false,
  quitBehavior: "ask",
  fontFamily: null,
  cursorStyle: "block",
  imeToggle: "auto",
  scrollbackLines: 2000,
  osc52Write: false,
  copyOnSelect: false,
  optionAsMeta: false,
  gpuRenderer: true,
  agentBackgrounds: true,
  agentBackgroundColors: { ...DEFAULT_AGENT_TINTS },
  tabSwitchEffect: true,
  interventionTextBadge: false,
  missionEnterSend: true,
  shortcutOverrides: {},
  tabSwipe: DEFAULT_TAB_SWIPE,
};

/**
 * 설정 화면의 "기본값으로 되돌리기"가 되돌리는 값 — 확인 문구가 약속한 언어·테마·터미널·
 * 자원 관리뿐이다(언어와 기본 셸은 다른 스토어에 있다). 연동(CLI 자율 권한·제공자·게이트웨이
 * 킬 스위치)·단축키·트랙패드·AI 작업 설정은 되돌리지 않는다: 꺼 둔 자율 권한과 켜 둔 킬
 * 스위치가 "초기화" 한 번에 풀리면 안 된다(각 행의 되돌리기로만 바뀐다).
 *
 * 두 목록은 설정 전체를 빠짐없이 나눈다 — 설정을 추가하면 어느 쪽인지 정해야 한다
 * (preferences.test가 지킨다). 새 항목의 기본값이 안전한지 확실하지 않으면 KEPT에 둔다.
 */
export const SETTINGS_RESET_KEYS = [
  "theme",
  "baseFontSize",
  "fontFamily",
  "cursorStyle",
  "imeToggle",
  "scrollbackLines",
  "osc52Write",
  "copyOnSelect",
  "optionAsMeta",
  "gpuRenderer",
  "agentBackgrounds",
  "agentBackgroundColors",
  "interventionTextBadge",
  "terminateOnClose",
  "quitBehavior",
  "resourceGuardOverrides",
  "reliefAutoYield",
] as const satisfies readonly (keyof PreferenceValues)[];
export const SETTINGS_KEPT_KEYS = [
  "claudeFullAutonomy",
  "codexFullAutonomy",
  "claudeSandbox",
  "codexSandbox",
  "codexSandboxNetwork",
  "automationFullAccess",
  "claudeProvider",
  "zaiMainModel",
  "minimaxMainModel",
  "handoffModels",
  "handoffSwitchPercent",
  "gatewayObservability",
  "gatewayBlocked",
  "gatewayPoolStrategy",
  "shortcutOverrides",
  "tabSwipe",
  "tabSwitchEffect",
  "missionEnterSend",
] as const satisfies readonly (keyof PreferenceValues)[];

export function clampBaseFontSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_PREFERENCES.baseFontSize;
  return Math.min(MAX_BASE_FONT_SIZE, Math.max(MIN_BASE_FONT_SIZE, Math.round(size)));
}

export function clampScrollbackLines(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_PREFERENCES.scrollbackLines;
  return Math.min(MAX_SCROLLBACK_LINES, Math.max(MIN_SCROLLBACK_LINES, Math.round(size)));
}

export const MAX_FONT_FAMILY_LENGTH = 200;

/** 글꼴 패밀리 입력 정리: null(자동) 허용, 빈 값도 자동. */
export function sanitizeFontFamily(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") return null;
  const family = raw.trim();
  if (family.length === 0 || family.length > MAX_FONT_FAMILY_LENGTH) return null;
  // 레거시 기본 스택이 저장돼 있으면 사용자가 고른 값이 아니라 기본값이
  // 굳은 것(설정 저장 시점에 함께 persist됨) — 자동 선택으로 되돌린다.
  // 따옴표·공백 변형도 잡는다(내장 한글 폰트 계약 복원).
  if (normalizeFontStack(family) === normalizeFontStack(LEGACY_DEFAULT_FONT_FAMILY)) return null;
  return family;
}

/** 폰트 스택 비교 정규화: 인용부호·공백 제거 후 소문자화. */
function normalizeFontStack(stack: string): string {
  return stack.replace(/['"\s]/g, "").toLowerCase();
}

/** 색조만 버전을 기록해 예전 기본색과 사용자가 새로 고른 같은 색을 구별한다. */
type PersistedPreferences = PreferenceValues & { agentTintVersion: 3 };

/** 저장된 값 → 유효한 설정. 모르는 값·타입은 기본값으로 떨어뜨린다. */
export function sanitizePreferences(raw: unknown): PreferenceValues {
  const value = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<
    Record<keyof PersistedPreferences, unknown>
  >;
  // 예전 키 이름(hangulToggle — imeToggle으로 개명) — 새 키가 없을 때 마이그레이션 원천.
  const legacy = value as Record<string, unknown>;
  return {
    theme: THEME_PREFERENCES.includes(value.theme as ThemePreference)
      ? (value.theme as ThemePreference)
      : DEFAULT_PREFERENCES.theme,
    baseFontSize:
      typeof value.baseFontSize === "number"
        ? clampBaseFontSize(value.baseFontSize)
        : DEFAULT_PREFERENCES.baseFontSize,
    terminateOnClose:
      typeof value.terminateOnClose === "boolean"
        ? value.terminateOnClose
        : DEFAULT_PREFERENCES.terminateOnClose,
    quitBehavior: QUIT_BEHAVIORS.includes(value.quitBehavior as QuitBehavior)
      ? (value.quitBehavior as QuitBehavior)
      : DEFAULT_PREFERENCES.quitBehavior,
    claudeFullAutonomy: typeof value.claudeFullAutonomy === "boolean" ? value.claudeFullAutonomy : DEFAULT_PREFERENCES.claudeFullAutonomy,
    codexFullAutonomy: typeof value.codexFullAutonomy === "boolean" ? value.codexFullAutonomy : DEFAULT_PREFERENCES.codexFullAutonomy,
    claudeSandbox: typeof value.claudeSandbox === "boolean" ? value.claudeSandbox : DEFAULT_PREFERENCES.claudeSandbox,
    codexSandbox: typeof value.codexSandbox === "boolean" ? value.codexSandbox : DEFAULT_PREFERENCES.codexSandbox,
    codexSandboxNetwork: typeof value.codexSandboxNetwork === "boolean" ? value.codexSandboxNetwork : false,
    automationFullAccess: typeof value.automationFullAccess === "boolean"
      ? value.automationFullAccess
      : DEFAULT_PREFERENCES.automationFullAccess,
    claudeProvider: CLAUDE_PROVIDER_PREFERENCES.includes(value.claudeProvider as ClaudeProviderPreference)
      ? (value.claudeProvider as ClaudeProviderPreference)
      : DEFAULT_PREFERENCES.claudeProvider,
    handoffModels: sanitizeHandoffModels(value.handoffModels),
    handoffSwitchPercent: acceptSwitchPercent(value.handoffSwitchPercent) ?? DEFAULT_PREFERENCES.handoffSwitchPercent,
    zaiMainModel: acceptZaiMainModel(value.zaiMainModel) ?? DEFAULT_PREFERENCES.zaiMainModel,
    minimaxMainModel: MINIMAX_MAIN_MODELS.includes(value.minimaxMainModel as string)
      ? (value.minimaxMainModel as string)
      : DEFAULT_PREFERENCES.minimaxMainModel,
    gatewayObservability:
      typeof value.gatewayObservability === "boolean"
        ? value.gatewayObservability
        : DEFAULT_PREFERENCES.gatewayObservability,
    gatewayBlocked:
      typeof value.gatewayBlocked === "boolean" ? value.gatewayBlocked : DEFAULT_PREFERENCES.gatewayBlocked,
    gatewayPoolStrategy: GATEWAY_POOL_STRATEGIES.includes(value.gatewayPoolStrategy as GatewayPoolStrategy)
      ? (value.gatewayPoolStrategy as GatewayPoolStrategy)
      : DEFAULT_PREFERENCES.gatewayPoolStrategy,
    // 데몬이 거절할 값(범위 밖·모양 어긋남)은 항목 단위로 버린다 — 붙을 때마다 거절당하지 않게.
    resourceGuardOverrides: sanitizeGuardOverrides(value.resourceGuardOverrides),
    reliefAutoYield:
      typeof value.reliefAutoYield === "boolean" ? value.reliefAutoYield : DEFAULT_PREFERENCES.reliefAutoYield,
    fontFamily: sanitizeFontFamily(value.fontFamily),
    cursorStyle: CURSOR_STYLES.includes(value.cursorStyle as string)
      ? (value.cursorStyle as PreferenceValues["cursorStyle"])
      : DEFAULT_PREFERENCES.cursorStyle,
    imeToggle: IME_TOGGLE_MODES.includes(value.imeToggle as ImeToggleMode)
      ? (value.imeToggle as ImeToggleMode)
      : // 개명 마이그레이션: 예전 키 hangulToggle의 저장 값을 물려받는다.
        IME_TOGGLE_MODES.includes(legacy.hangulToggle as ImeToggleMode)
        ? (legacy.hangulToggle as ImeToggleMode)
        : DEFAULT_PREFERENCES.imeToggle,
    scrollbackLines:
      typeof value.scrollbackLines === "number"
        ? clampScrollbackLines(value.scrollbackLines)
        : DEFAULT_PREFERENCES.scrollbackLines,
    osc52Write:
      typeof value.osc52Write === "boolean" ? value.osc52Write : DEFAULT_PREFERENCES.osc52Write,
    copyOnSelect:
      typeof value.copyOnSelect === "boolean" ? value.copyOnSelect : DEFAULT_PREFERENCES.copyOnSelect,
    optionAsMeta:
      typeof value.optionAsMeta === "boolean" ? value.optionAsMeta : DEFAULT_PREFERENCES.optionAsMeta,
    gpuRenderer:
      typeof value.gpuRenderer === "boolean" ? value.gpuRenderer : DEFAULT_PREFERENCES.gpuRenderer,
    agentBackgrounds:
      typeof value.agentBackgrounds === "boolean"
        ? value.agentBackgrounds
        : DEFAULT_PREFERENCES.agentBackgrounds,
    agentBackgroundColors: sanitizeAgentBackgroundColors(value.agentBackgroundColors, value.agentTintVersion),
    tabSwitchEffect:
      typeof value.tabSwitchEffect === "boolean"
        ? value.tabSwitchEffect
        : DEFAULT_PREFERENCES.tabSwitchEffect,
    interventionTextBadge:
      typeof value.interventionTextBadge === "boolean"
        ? value.interventionTextBadge
        : DEFAULT_PREFERENCES.interventionTextBadge,
    missionEnterSend:
      typeof value.missionEnterSend === "boolean"
        ? value.missionEnterSend
        : DEFAULT_PREFERENCES.missionEnterSend,
    shortcutOverrides: sanitizeShortcutOverrides(value.shortcutOverrides),
    tabSwipe: sanitizeTabSwipe(value.tabSwipe),
  };
}

/**
 * 트랙패드 제스처 설정 정리. 이 항목이 없던 시절에 저장된 값(undefined)도,
 * 일부만 있는 값도 모자란 자리만 기본값으로 채운다 — 설정 하나가 늘었다고
 * 사용자의 다른 트랙패드 선택이 사라지면 안 된다.
 */
export function sanitizeTabSwipe(raw: unknown): TabSwipePrefs {
  if (typeof raw !== "object" || raw === null) return DEFAULT_TAB_SWIPE;
  const value = raw as Partial<Record<keyof TabSwipePrefs, unknown>>;
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : DEFAULT_TAB_SWIPE.enabled,
    sensitivity: TAB_SWIPE_SENSITIVITIES.includes(value.sensitivity as TabSwipeSensitivity)
      ? (value.sensitivity as TabSwipeSensitivity)
      : DEFAULT_TAB_SWIPE.sensitivity,
    reverse: typeof value.reverse === "boolean" ? value.reverse : DEFAULT_TAB_SWIPE.reverse,
    wrap: typeof value.wrap === "boolean" ? value.wrap : DEFAULT_TAB_SWIPE.wrap,
  };
}

export function isPersistableShortcutCode(code: unknown): code is string {
  return typeof code === "string" && code !== "Unidentified" && code.length > 0 && code.length <= 16;
}

/** 재정의 구조만 검증(예약·충돌은 플랫폼을 아는 설정 UI에서). */
function sanitizeShortcutOverrides(raw: unknown): ShortcutOverrides {
  if (typeof raw !== "object" || raw === null) return {};
  const result: ShortcutOverrides = {};
  for (const [action, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(OVERRIDABLE_ACTIONS as readonly string[]).includes(action)) continue;
    if (value === "pass") {
      result[action as ShortcutAction] = "pass";
      continue;
    }
    if (
      typeof value === "object" &&
      value !== null &&
      isPersistableShortcutCode((value as KeyBinding).code) &&
      typeof (value as KeyBinding).ctrl === "boolean" &&
      typeof (value as KeyBinding).meta === "boolean" &&
      typeof (value as KeyBinding).shift === "boolean"
    ) {
      const binding = value as KeyBinding;
      result[action as ShortcutAction] = {
        code: binding.code,
        ctrl: binding.ctrl,
        meta: binding.meta,
        shift: binding.shift,
      };
    }
  }
  return result;
}

/** 버전이 낮은 저장본에는 직접 고르지 않은 옛 기본색도 저장되어 있다. */
function sanitizeAgentBackgroundColors(raw: unknown, version: unknown): Record<AgentTintKey, string> {
  const out = { ...DEFAULT_PREFERENCES.agentBackgroundColors };
  if (typeof raw === "object" && raw !== null) {
    // 버전 기록이 없는 저장본은 버전 0 — 그 뒤 세대의 옛 기본색이 전부 섞여 있을 수 있다.
    const retired = LEGACY_AGENT_TINTS.slice(typeof version === "number" ? version : 0);
    for (const key of AGENT_TINT_KEYS) {
      const value = (raw as Record<string, unknown>)[key];
      if (!isHexColor(value)) continue;
      const color = value.toLowerCase();
      if (retired.some((generation) => generation[key]?.includes(color))) continue;
      out[key] = color;
    }
  }
  return out;
}

export interface PreferencesState extends PreferenceValues {
  setTheme(theme: ThemePreference): void;
  setCliAutonomy(kind: "claude" | "codex", enabled: boolean): void;
  /** 자율 권한으로 띄운 CLI를 샌드박스 안에 둘지(끄면 샌드박스 없이 실행된다). */
  setCliSandbox(key: "claudeSandbox" | "codexSandbox" | "codexSandboxNetwork", enabled: boolean): void;
  /** 새 자동 입력 규칙의 FULL ACCESS 기본값. 저장된 규칙의 `spec.full_access`는 건드리지 않는다. */
  setAutomationFullAccess(enabled: boolean): void;
  /** Claude Code 제공자 — 모르는 값은 Claude Code 자체 인증으로 되돌린다. */
  setClaudeProvider(provider: ClaudeProviderPreference): void;
  /** Z.ai 라우팅 주 모델 — 목록 밖 값은 기본 모델로 되돌린다. */
  setZaiMainModel(model: ZaiMainModel): void;
  setMinimaxMainModel(model: string): void;
  setHandoffModel(provider: HandoffProvider, value: HandoffModel): void;
  /** 0..100 정수만 받는다. */
  setHandoffSwitchPercent(percent: number): void;
  setGatewayObservability(enabled: boolean): void;
  setGatewayBlocked(blocked: boolean): void;
  /** 키 풀 회전 전략 — 모르는 값은 round_robin으로 되돌린다. */
  setGatewayPoolStrategy(strategy: GatewayPoolStrategy): void;
  /**
   * 자원 가드 사용자 변경분을 통째로 바꾼다(컨트롤러가 데몬 적용이 성공한 뒤에만
   * 부른다). 범위 밖 항목은 버린다.
   */
  setResourceGuardOverrides(overrides: Partial<GuardPolicy>): void;
  /** 자동 양보 사용자 값(null이면 데몬 기본값을 따른다). */
  setReliefAutoYield(value: boolean | null): void;
  setBaseFontSize(size: number): void;
  setTerminateOnClose(value: boolean): void;
  setQuitBehavior(value: QuitBehavior): void;
  setFontFamily(family: string): void;
  setCursorStyle(style: PreferenceValues["cursorStyle"]): void;
  setImeToggle(mode: ImeToggleMode): void;
  setScrollbackLines(lines: number): void;
  setOsc52Write(value: boolean): void;
  setCopyOnSelect(value: boolean): void;
  setOptionAsMeta(value: boolean): void;
  setGpuRenderer(value: boolean): void;
  /** 에이전트별 배경 tint 켜기/끄기(paneBackground.ts). */
  setAgentBackgrounds(enabled: boolean): void;
  /** 에이전트별 tint 색 — 형식이 어긋나면 무시한다. */
  setAgentBackgroundColor(key: AgentTintKey, color: string): void;
  setTabSwitchEffect(value: boolean): void;
  setInterventionTextBadge(value: boolean): void;
  setShortcutOverride(action: ShortcutAction, binding: KeyBinding | "pass" | null): void;
  /** 트랙패드 제스처 설정 — 바꾼 항목만 넘긴다(나머지는 그대로). */
  setTabSwipe(patch: Partial<TabSwipePrefs>): void;
  /** 한 항목만 기본값으로(설정 행의 "기본값으로" 버튼). */
  resetPreference(key: keyof PreferenceValues): void;
  resetSettingsDefaults(): void;
  /** 이 스토어가 가진 값 전부를 기본값으로. 프로필·워크스페이스는 건드리지 않는다. */
  resetAll(): void;
}

/** 항목이 기본값에서 벗어났는지 — 설정 UI의 "변경됨" 배지·되돌리기 노출 조건. */
export function isPreferenceChanged(state: PreferenceValues, key: keyof PreferenceValues): boolean {
  return state[key] !== DEFAULT_PREFERENCES[key];
}

// 저장 실패 자체가 다시 저장을 일으키지 않도록 영속화 대상과 분리한다.
export const usePreferenceSaveFailed = create<string | null>(() => null);

let lastSaved: PreferenceValues = DEFAULT_PREFERENCES;

const PREFERENCES_KEY = "iyagi.terminal-preferences.v1";

function isPreferenceRecord(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergePendingPreferences(current: PreferencesState): PreferencesState {
  // 저장 실패 중에는 다른 탭의 storage 이벤트를 건너뛴다. 이 탭에서 바꾼
  // 항목만 최신 저장본에 덮어써야 재시도가 다른 탭의 변경을 취소하지 않는다.
  const { name, version } = usePreferences.persist.getOptions();
  const raw = name && safeLocalStorage.getItem(name);
  let latest: PreferenceValues | undefined;
  if (raw) {
    try {
      const stored = JSON.parse(raw);
      if (isPreferenceRecord(stored?.state) && stored.version === version) latest = sanitizePreferences(stored.state);
    } catch { /* 손상된 저장본은 현재 설정으로 복구한다. */ }
  }
  if (!latest) return current;
  const edited = (Object.keys(DEFAULT_PREFERENCES) as (keyof PreferenceValues)[])
    .filter(key => current[key] !== lastSaved[key]);
  const pending = Object.fromEntries(edited.map(key => [key, current[key]]));
  // 트랙패드의 각 설정 행은 독립적으로 바뀐다. 다른 탭이 저장한 나머지 행은 유지한다.
  if (edited.includes("tabSwipe")) {
    const fields = (Object.keys(current.tabSwipe) as (keyof TabSwipePrefs)[])
      .filter(key => current.tabSwipe[key] !== lastSaved.tabSwipe[key]);
    pending.tabSwipe = {
      ...latest.tabSwipe,
      ...Object.fromEntries(fields.map(key => [key, current.tabSwipe[key]])),
    };
  }
  if (edited.includes("agentBackgroundColors")) {
    const colors = { ...latest.agentBackgroundColors };
    for (const key of AGENT_TINT_KEYS) {
      const color = current.agentBackgroundColors[key];
      if (color !== lastSaved.agentBackgroundColors[key]) colors[key] = color;
    }
    pending.agentBackgroundColors = colors;
  }
  if (edited.includes("shortcutOverrides")) {
    const overrides = { ...latest.shortcutOverrides };
    for (const action of OVERRIDABLE_ACTIONS) {
      const binding = current.shortcutOverrides[action];
      if (shallow(binding, lastSaved.shortcutOverrides[action])) continue;
      // 기본값 복원은 해당 동작의 재정의를 삭제한다.
      if (binding === undefined) delete overrides[action];
      else overrides[action] = binding;
    }
    pending.shortcutOverrides = overrides;
  }
  lastSaved = latest;
  return { ...current, ...latest, ...pending };
}

export function retryPreferenceSave(): void {
  usePreferences.setState(mergePendingPreferences);
}

const safeLocalStorage = {
  getItem: (key: string): string | null => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem: (key: string, value: string): void => {
    try {
      localStorage.setItem(key, value);
      lastSaved = usePreferences.getState();
      usePreferenceSaveFailed.setState(null);
    } catch (error) {
      usePreferenceSaveFailed.setState(error instanceof DOMException && error.name ? error.name : "unknown");
    }
  },
  removeItem: (key: string): void => {
    try {
      localStorage.removeItem(key);
    } catch {
      /* Storage may be disabled. */
    }
  },
};

type PreferenceUpdate = Partial<PreferenceValues> | ((state: PreferencesState) => Partial<PreferenceValues>);

// 다른 탭의 storage 이벤트가 아직 도착하지 않았어도 최신 저장본에 이번 변경을 적용한다.
function withSaveRecovery(init: (set: (update: PreferenceUpdate) => void) => PreferencesState) {
  return (write: (update: PreferenceUpdate) => void) => init(update => {
    write(current => {
      const merged = mergePendingPreferences(current);
      return { ...merged, ...(typeof update === "function" ? update(merged) : update) };
    });
  });
}

export const usePreferences = create<PreferencesState>()(
  persist(
    withSaveRecovery((set) => ({
      ...DEFAULT_PREFERENCES,
      setTheme: (theme) => set({ theme }),
      setCliAutonomy: (kind, enabled) => set(kind === "claude" ? { claudeFullAutonomy: enabled } : { codexFullAutonomy: enabled }),
      setCliSandbox: (key, enabled) =>
        set(key === "claudeSandbox" ? { claudeSandbox: enabled } : key === "codexSandbox" ? { codexSandbox: enabled } : { codexSandboxNetwork: enabled }),
      setAutomationFullAccess: (enabled) => set({ automationFullAccess: enabled }),
      setClaudeProvider: (provider) =>
        set({
          claudeProvider: CLAUDE_PROVIDER_PREFERENCES.includes(provider)
            ? provider
            : DEFAULT_PREFERENCES.claudeProvider,
        }),
      setHandoffModel: (provider, value) => {
        if (validHandoffModel(provider, value)) set(state => ({ handoffModels: { ...state.handoffModels, [provider]: { ...value } } }));
      },
      setHandoffSwitchPercent: (percent) => {
        const value = acceptSwitchPercent(percent);
        if (value !== null) set({ handoffSwitchPercent: value });
      },
      setZaiMainModel: (model) =>
        set({ zaiMainModel: acceptZaiMainModel(model) ?? DEFAULT_PREFERENCES.zaiMainModel }),
      setMinimaxMainModel: (model) => {
        if (MINIMAX_MAIN_MODELS.includes(model)) set({ minimaxMainModel: model });
      },
      setGatewayObservability: (gatewayObservability) => set({ gatewayObservability }),
      setGatewayBlocked: (gatewayBlocked) => set({ gatewayBlocked }),
      setGatewayPoolStrategy: (strategy) =>
        set({
          gatewayPoolStrategy: GATEWAY_POOL_STRATEGIES.includes(strategy)
            ? strategy
            : DEFAULT_PREFERENCES.gatewayPoolStrategy,
        }),
      setResourceGuardOverrides: (overrides) =>
        set({ resourceGuardOverrides: sanitizeGuardOverrides(overrides) }),
      setReliefAutoYield: (reliefAutoYield) =>
        set({ reliefAutoYield: typeof reliefAutoYield === "boolean" ? reliefAutoYield : null }),
      setBaseFontSize: (size) => set({ baseFontSize: clampBaseFontSize(size) }),
      setTerminateOnClose: (terminateOnClose) => set({ terminateOnClose }),
      setQuitBehavior: (quitBehavior) =>
        set({ quitBehavior: QUIT_BEHAVIORS.includes(quitBehavior) ? quitBehavior : "ask" }),
      setFontFamily: (family) => set({ fontFamily: sanitizeFontFamily(family) }),
      setCursorStyle: (cursorStyle) => set({ cursorStyle }),
      setImeToggle: (imeToggle) =>
        set({ imeToggle: IME_TOGGLE_MODES.includes(imeToggle) ? imeToggle : "auto" }),
      setScrollbackLines: (lines) => set({ scrollbackLines: clampScrollbackLines(lines) }),
      setOsc52Write: (osc52Write) => set({ osc52Write }),
      setCopyOnSelect: (copyOnSelect) => set({ copyOnSelect }),
      setOptionAsMeta: (optionAsMeta) => set({ optionAsMeta }),
      setGpuRenderer: (gpuRenderer) => set({ gpuRenderer }),
      setTabSwitchEffect: (tabSwitchEffect) => set({ tabSwitchEffect }),
      setInterventionTextBadge: (interventionTextBadge) => set({ interventionTextBadge }),
      setShortcutOverride: (action, binding) =>
        set((state) => {
          const next = { ...state.shortcutOverrides };
          if (binding === null) delete next[action];
          else next[action] = binding;
          return { shortcutOverrides: next };
        }),
      setTabSwipe: (patch) =>
        set((state) => ({ tabSwipe: sanitizeTabSwipe({ ...state.tabSwipe, ...patch }) })),
      setAgentBackgrounds: (agentBackgrounds) => set({ agentBackgrounds }),
      setAgentBackgroundColor: (key, color) =>
        set((state) => ({
          agentBackgroundColors: {
            ...state.agentBackgroundColors,
            [key]: isHexColor(color) ? color.toLowerCase() : state.agentBackgroundColors[key],
          },
        })),
      resetPreference: (key) => set({ [key]: DEFAULT_PREFERENCES[key] } as Partial<PreferenceValues>),
      resetSettingsDefaults: () => set(Object.fromEntries(SETTINGS_RESET_KEYS.map(key => [key, DEFAULT_PREFERENCES[key]]))),
      resetAll: () => set({ ...DEFAULT_PREFERENCES }),
    })),
    {
      // 예전 이름 유지: 이미 저장된 terminateOnClose를 그대로 이어받는다.
      name: PREFERENCES_KEY,
      partialize: (state): PersistedPreferences => ({
        theme: state.theme,
        claudeFullAutonomy: state.claudeFullAutonomy,
        codexFullAutonomy: state.codexFullAutonomy,
        claudeSandbox: state.claudeSandbox,
        codexSandbox: state.codexSandbox,
        codexSandboxNetwork: state.codexSandboxNetwork,
        automationFullAccess: state.automationFullAccess,
        claudeProvider: state.claudeProvider,
        gatewayObservability: state.gatewayObservability,
        gatewayBlocked: state.gatewayBlocked,
        gatewayPoolStrategy: state.gatewayPoolStrategy,
        resourceGuardOverrides: state.resourceGuardOverrides,
        reliefAutoYield: state.reliefAutoYield,
        zaiMainModel: state.zaiMainModel,
        minimaxMainModel: state.minimaxMainModel,
        handoffModels: state.handoffModels,
        handoffSwitchPercent: state.handoffSwitchPercent,
        baseFontSize: state.baseFontSize,
        terminateOnClose: state.terminateOnClose,
        quitBehavior: state.quitBehavior,
        fontFamily: state.fontFamily,
        cursorStyle: state.cursorStyle,
        imeToggle: state.imeToggle,
        scrollbackLines: state.scrollbackLines,
        osc52Write: state.osc52Write,
        copyOnSelect: state.copyOnSelect,
        optionAsMeta: state.optionAsMeta,
        gpuRenderer: state.gpuRenderer,
        agentBackgrounds: state.agentBackgrounds,
        agentTintVersion: 3,
        agentBackgroundColors: state.agentBackgroundColors,
        tabSwitchEffect: state.tabSwitchEffect,
        interventionTextBadge: state.interventionTextBadge,
        missionEnterSend: state.missionEnterSend,
        shortcutOverrides: state.shortcutOverrides,
        tabSwipe: state.tabSwipe,
      }),
      merge: (persisted, current) => {
        // 키 삭제와 state 누락 모두 undefined로 전달된다. 실제 삭제만 기본값으로 복원한다.
        if (!isPreferenceRecord(persisted) &&
          (persisted !== undefined || safeLocalStorage.getItem(PREFERENCES_KEY) !== null)) return current;
        lastSaved = sanitizePreferences(persisted);
        return { ...current, ...lastSaved };
      },
      storage: createJSONStorage(() => safeLocalStorage),
    },
  ),
);
