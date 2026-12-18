import { useMemo } from "react";
import { useI18n as useCoreI18n } from "./core";

// 재시작 확인 화면에서만 기존 경고에 초안 보존 범위를 덧붙인다.
const draftWarning = {
  ko: "재시작하면 보류 중인 AI 초안을 다시 검토할 수 없습니다. 원문이 기록에 남더라도 필요한 수정 내용은 미리 복사하세요.",
  en: "Pending AI drafts will no longer be available for review after restart. Copy any edits you need first, even if the original text remains in history.",
};

export function useI18n(): ReturnType<typeof useCoreI18n> {
  const core = useCoreI18n();
  return useMemo<ReturnType<typeof useCoreI18n>>(() => ({
    language: core.language,
    t(key, params) {
      const text = core.t(key, params);
      return key === "settings.item.daemonRestart.confirm" ? `${text} ${draftWarning[core.language]}` : text;
    },
  }), [core]);
}

/** 화면과 비 React 코드가 함께 쓰는 번역 API. 섹션 등록은 catalog.ts·automationCatalog.ts에서 한다. */
export {
  detectLanguage,
  formatMessage,
  resolveLanguage,
  subscribeLanguage,
  t,
  translate,
  useI18nStore,
  useLanguageSaveFailed,
  createI18nStore,
  messagesSnapshot,
  DEFAULT_LANGUAGE,
  LANGUAGES,
} from "./core";
export type { Language, MessageParams, Messages, SectionMessages } from "./core";
