/**
 * 끝난 AI 작업 실행에서 이어 연 대화. 데몬의 대화 기록에는 이 구분이 없으므로 대화 id를 기억해, 앱 어디에서
 * 다시 열어도 설정의 자율 권한이 붙지 않게 한다(resumeArgv).
 */
const STORAGE_KEY = "iyagi.run-conversations.v1";
/** "최근 에이전트 세션"이 보여 주는 100개보다 넉넉하게. */
const RETAINED = 256;

function load(): string[] {
  try {
    const value: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

const conversations = new Set(load());

export function isRunConversation(id: string): boolean {
  return conversations.has(id);
}

export function rememberRunConversation(id: string): void {
  // 다시 연 대화는 보관 순서의 끝으로 옮긴다.
  conversations.delete(id);
  conversations.add(id);
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...conversations].slice(-RETAINED)));
  } catch {
    // 저장소가 막히면 앱을 다시 켤 때까지만 기억한다.
  }
}
