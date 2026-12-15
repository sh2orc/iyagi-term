/** 화면과 비 React 코드가 함께 쓰는 번역 API. 섹션 등록은 catalog.ts·automationCatalog.ts에서 한다. */
export {
  detectLanguage,
  formatMessage,
  resolveLanguage,
  subscribeLanguage,
  t,
  translate,
  useI18n,
  useI18nStore,
  useLanguageSaveFailed,
  createI18nStore,
  messagesSnapshot,
  DEFAULT_LANGUAGE,
  LANGUAGES,
} from "./core";
export type { Language, MessageParams, Messages, SectionMessages } from "./core";
