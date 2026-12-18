/**
 * 경량 i18n 코어 — 외부 의존성 없는 자체 사전.
 *
 * - 사전은 섹션 파일(sections/*.ts)의 ko/en 평면 키→문자열 레코드를
 *   catalog.ts·automationCatalog.ts가 병합한다. 키는 "area.name" 점 표기.
 * - 문자열 파라미터는 "{name}" 치환: t("app.tabTitle", { index: 2 }).
 *   "{label}을(를)"처럼 자리표시자 바로 뒤의 괄호 조사는 채운 값의 받침에 맞춰 하나로 고른다.
 * - 언어 선택: 저장된 값(setLanguage) > 시스템 선호 순서에서 처음 지원하는 언어 > en.
 *   node 테스트 환경(navigator 없음)에서는 항상 기본 언어(ko)라 SSR/시험이
 *   결정적이다.
 * - React 컴포넌트는 useI18n()이 언어 구독까지 담당해 전환 즉시 리렌더된다.
 *   비-React 코드(sessionController 등)는 t()를 호출 시점에 평가한다.
 * - ko에 없는 키/번역 누락 en 키는 코어가 기본 언어→키 문자열로 폴백하고,
 *   섹션별 ko/en 키 동일성은 i18n.test.ts가 강제한다.
 */

import { useMemo, useSyncExternalStore } from "react";
import { catalog, startupAutomationCatalog } from "./catalog";
import { create } from "zustand";
import { persist } from "zustand/middleware";

export type Language = "ko" | "en";
export const LANGUAGES: readonly Language[] = ["ko", "en"];
export const DEFAULT_LANGUAGE: Language = "ko";

export type MessageParams = Record<string, string | number>;
export type Messages = Record<string, string>;
export interface SectionMessages {
  ko: Messages;
  en: Messages;
}

/**
 * navigator 기반 감지. window가 없으면(node 시험·SSR) 결정적 기본 언어 —
 * Node 21+는 navigator 전역이 있어 "navigator 부재" 검사로는 잡히지
 * 않아, 호스트 로케일이 시험 결과를 흔드는 결함(SOTA_GAP_REVIEW §8)이었다.
 */
export function detectLanguage(): Language {
  if (typeof window === "undefined") return DEFAULT_LANGUAGE;
  const languages = navigator.languages;
  const preferred = languages?.length ? languages : [navigator.language ?? ""];
  for (const tag of preferred) {
    const primary = tag.split("-", 1)[0].toLowerCase();
    const supported = LANGUAGES.find((language) => language === primary);
    if (supported) return supported;
  }
  return "en";
}

/** 받침에 따라 갈리는 조사 — [받침 뒤, 받침 없는 말 뒤]. 사전에는 "{label}을(를)"처럼 두 꼴을 함께 적는다. */
const PARTICLES: Record<string, readonly [string, string]> = {
  "을(를)": ["을", "를"],
  "이(가)": ["이", "가"],
  "은(는)": ["은", "는"],
  "(으)로": ["으로", "로"],
};
/** {name}, 닫는 따옴표·괄호 하나("‘{task}’이(가)"), 괄호 조사. */
const PLACEHOLDER = /\{(\w+)\}([’'"」』)\]]?)(을\(를\)|이\(가\)|은\(는\)|\(으\)로)?/g;
const RIEUL = 8;
/** 숫자를 읽은 끝소리의 종성 번호: 영 일 이 삼 사 오 육 칠 팔 구. */
const DIGIT_CODA = [21, 8, 0, 16, 0, 0, 1, 8, 8, 0];
/** 끝의 0이 n개면 십·백·천으로, 4~7개면 "만"으로 끝나게 읽는다. */
const TENS_CODA = [17, 1, 4, 4, 4, 4, 4];

/** 값을 소리 내 읽었을 때 끝 글자의 종성 번호(0 = 받침 없음). 읽는 법을 정할 수 없으면(영문 등) null. */
function finalCoda(value: string): number | null {
  const text = value.replace(/[\s’'"」』)\]]+$/, "");
  const last = text.charCodeAt(text.length - 1);
  if (last >= 0xac00 && last <= 0xd7a3) return (last - 0xac00) % 28;
  const number = /(\d+)(\.\d+)?$/.exec(text);
  if (!number) return null;
  // 소수점 아래는 한 자리씩 읽는다("4.10" → 사 점 일 영).
  const digits = number[2] ?? number[1];
  const zeros = number[2] ? 0 : /0*$/.exec(digits)![0].length;
  if (zeros === 0 || zeros === digits.length) return DIGIT_CODA[Number(digits[digits.length - 1])] ?? null;
  return TENS_CODA[zeros - 1] ?? null;
}

function pickParticle(value: string, particle: string): string {
  const coda = finalCoda(value);
  const forms = PARTICLES[particle];
  if (coda === null || !forms) return particle;
  // ㄹ 받침 뒤의 (으)로는 "로"다(서울로·1로).
  return coda === 0 || (coda === RIEUL && particle === "(으)로") ? forms[1] : forms[0];
}

/**
 * {name} 치환 — 파라미터에 없는 자리표시자는 그대로 둔다. 바로 뒤의 괄호 조사는 채운 값에 맞는 한 꼴로
 * 줄인다("메모리 상한을(를)" → "메모리 상한을"). 영문처럼 읽는 법을 모르는 값 뒤에서는 괄호 표기를 둔다.
 */
export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (whole, name: string, close: string, particle: string | undefined) => {
    if (!(name in params)) return whole;
    const value = String(params[name]);
    return value + close + (particle ? pickParticle(value, particle) : "");
  });
}

// 키 색인으로 두 언어의 값을 찾는다. 언어 전환과 네이티브 메뉴 번역은 동기적으로 유지한다.
type Catalog = typeof catalog;
const catalogs = new Map<string, { messages: Catalog; index: Map<string, number> }>();

export function registerCatalog(name: string, messages: Catalog): void {
  const { keys } = messages;
  // 첫 렌더 전에 키마다 임시 [key, index] 배열을 만들지 않는다.
  const index = new Map<string, number>();
  for (let i = 0; i < keys.length; i++) index.set(keys[i], i);
  catalogs.set(name, { messages, index });
}

registerCatalog("base", catalog);
registerCatalog("automation", startupAutomationCatalog);

/** @internal 테스트/감사용 — 등록된 키의 언어별 사본. */
export function messagesSnapshot(lang: Language): Messages {
  return Object.assign({}, ...Array.from(catalogs.values(), ({ messages }) =>
    Object.fromEntries(messages.keys.map((key, index) => [key, messages[lang][index]]))));
}

export function translate(lang: Language, key: string, params?: MessageParams): string {
  for (const { messages, index } of catalogs.values()) {
    const at = index.get(key);
    if (at === undefined) continue;
    return formatMessage(messages[lang][at] ?? messages[DEFAULT_LANGUAGE][at] ?? key, params);
  }
  return formatMessage(key, params);
}

// ------------------------------------------------------------------ store

export interface I18nState {
  /** null = 자동 감지(navigator). 사용자가 고르면 그 값이 저장된다. */
  language: Language | null;
  setLanguage: (language: Language | null) => void;
}

const STORAGE_KEY = "iyagi.language.v1";

export function createI18nStore(
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">,
) {
  return create<I18nState>()(
    persist(
      (set) => ({
        language: null,
        setLanguage: (language) => set({ language }),
      }),
      {
        name: STORAGE_KEY,
        storage: {
          getItem: (name) => {
            try {
              const raw = storage?.getItem(name);
              return raw ? JSON.parse(raw) : null;
            } catch {
              return null;
            }
          },
          setItem: (name, value) => storage?.setItem(name, JSON.stringify(value)),
          removeItem: (name) => storage?.removeItem(name),
        },
        // persist merge는 봉투가 아닌 내부 state를 받는다(shellProfileStore
        // 패턴). 스키마가 다르면 조용히 자동 감게(null) 둔다.
        merge: (persisted, current) => {
          const state = persisted as { language?: unknown } | null;
          const lang = state?.language;
          return {
            ...current,
            language: lang === "ko" || lang === "en" ? lang : null,
          };
        },
      },
    ),
  );
}

// 언어는 일반 설정과 다른 키에 저장하므로 쓰기 실패도 별도로 추적한다.
export const useLanguageSaveFailed = create<string | null>(() => null);
export const useI18nStore = createI18nStore(typeof window === "undefined" ? undefined : {
  getItem: key => localStorage.getItem(key),
  removeItem: key => localStorage.removeItem(key),
  setItem: (key, value) => {
    try {
      localStorage.setItem(key, value);
      useLanguageSaveFailed.setState(null);
    } catch (error) {
      useLanguageSaveFailed.setState(error instanceof DOMException && error.name ? error.name : "unknown");
    }
  },
});

export function resolveLanguage(stored: Language | null): Language {
  return stored ?? detectLanguage();
}

// 시스템 변경은 저장한 선택을 바꾸지 않는다. 모든 화면과 네이티브 메뉴가 창 리스너 하나를 공유한다.
const languageListeners = new Set<() => void>();
let detectedLanguage: Language | undefined;
const notifyLanguageChange = () => {
  detectedLanguage = undefined;
  languageListeners.forEach(notify => notify());
};

export function subscribeLanguage(notify: () => void): () => void {
  const unsubscribe = useI18nStore.subscribe(notify);
  if (typeof window === "undefined") return unsubscribe;
  if (!languageListeners.size) window.addEventListener("languagechange", notifyLanguageChange);
  languageListeners.add(notify);
  return () => {
    unsubscribe();
    languageListeners.delete(notify);
    if (!languageListeners.size) {
      window.removeEventListener("languagechange", notifyLanguageChange);
      detectedLanguage = undefined;
    }
  };
}

function currentLanguage(): Language {
  const stored = useI18nStore.getState().language;
  if (stored) return stored;
  // 시스템 변경을 구독하는 동안에만 감지 결과를 공유한다.
  if (!languageListeners.size) return detectLanguage();
  return detectedLanguage ??= detectLanguage();
}

/** 호출 시점 언어로 번역(비-React 코드용). */
export function t(key: string, params?: MessageParams): string {
  return translate(currentLanguage(), key, params);
}

/** 언어 구독 + 그 언어로 묶인 t(React 컴포넌트용). */
export function useI18n(): { language: Language; t: (key: string, params?: MessageParams) => string } {
  const language = useSyncExternalStore(subscribeLanguage, currentLanguage, currentLanguage);
  return useMemo(() => ({
    language,
    t: (key: string, params?: MessageParams) => translate(language, key, params),
  }), [language]);
}
