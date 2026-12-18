/**
 * URL 처리 보안 규칙 (04-ui.md §6):
 * - terminal output의 HTML을 DOM으로 해석하지 않는다.
 * - URL 인식은 https/http만 허용하고 사용자 클릭으로만 OS opener를 쓴다.
 * - scheme allowlist 밖이면 아무 동작도 하지 않는다.
 */

import { isTauri as detectTauri, tauriIpcAdapter } from "../bridge/ipc";

const ALLOWED_SCHEMES = new Set(["https:", "http:"]);
const HTTP_PREFIX = /^https?:\/\//i;

/** 시험에서 Tauri 판정과 invoke를 대체하기 위한 주입점. */
export interface OpenExternalDeps {
  isTauri?: () => boolean;
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}

/** https/http가 아니면 null. */
export function sanitizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!HTTP_PREFIX.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (!ALLOWED_SCHEMES.has(url.protocol)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * OS opener로 연다. Tauri 웹뷰에서는 shell 플러그인의 `open` 명령을
 * invoke로 직접 부른다(withGlobalTauri를 켜지 않으므로 `__TAURI__` 전역은
 * 없고, WKWebView/WebView2는 window.open을 무시한다). capabilities의
 * `shell:allow-open`과 플러그인 기본 scope 정규식이 http(s)를 허용한다.
 * 브라우저 미리보기에서는 window.open noopener로 처리한다.
 */
export async function openExternal(raw: string, deps: OpenExternalDeps = {}): Promise<boolean> {
  const safe = sanitizeUrl(raw);
  if (!safe) return false;
  if ((deps.isTauri ?? detectTauri)()) {
    try {
      await (deps.invoke ?? tauriIpcAdapter.invoke)("plugin:shell|open", { path: safe });
      return true;
    } catch {
      // 웹뷰는 window.open을 무시하므로 여기서 실패하면 열 수단이 없다.
      return false;
    }
  }
  try {
    const win = globalThis as { open?: (url: string, target: string, features: string) => unknown };
    win.open?.(safe, "_blank", "noopener,noreferrer");
    return true;
  } catch {
    return false;
  }
}

/** 주소에 띄어 쓰지 않고 이어 쓰는 조사와 서술어. */
const PARTICLE =
  "(?:에서|에|으로|로|까지|부터)(?:는|도|만|의|부터)?|[은는이가을를와과의도만]|이?나|입니다|이에요|예요|이다|이고|이며|인데|이?라[고는]";
/** 호스트·포트 바로 뒤의 한글은 주소일 수 없다 — "http://localhost:3000에서"는 링크가 되지도 않았다. */
const AFTER_HOST = /^(https?:\/\/[^/?#]*[a-z0-9\]])[가-힣]+$/i;
/** 경로에는 한글이 올 수 있어(…/wiki/서울, …/2024년) 영문·숫자·닫는 괄호나 맨 앞 `/` 뒤에 붙은 조사만 뺀다. */
const AFTER_PATH = new RegExp(`^(https?://[^/?#]*(?:/|[/?#].*[a-z0-9)\\]]))(?:${PARTICLE})$`, "i");
/** 여는 마크다운이 바로 앞에 있을 때의 닫는 기호(조사는 뒤에 올 수 있다). */
const MARKDOWN_END = new RegExp(`(?:\\*\\*|__|[*_])(?=(?:${PARTICLE})?$)`);

const CLOSING_QUOTES: Record<string, string> = { "“": "”", "‘": "’", "「": "」", "『": "』", "〈": "〉", "《": "》" };

/** https/http URL 후보 추출(링크 provider용). */
export function findUrls(text: string): Array<{ start: number; end: number; url: string }> {
  const results: Array<{ start: number; end: number; url: string }> = [];
  const pattern = /https?:\/\/[^\s'"<>`]+/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    // URL 안의 짝이 맞는 괄호(IPv6 대괄호 포함)는 보존하고 바깥 닫는 괄호는 제외한다.
    let depth = 0;
    let fullwidthDepth = 0;
    let bracketDepth = 0;
    let inQueryOrFragment = false;
    let end = match[0].length;
    const openingQuote = text.charAt(match.index - 1);
    const closingQuote = CLOSING_QUOTES[openingQuote];
    // ‘it’s’의 아포스트로피와 구분한다. 다음 인용 링크의 여는 기호는 넘지 않는다.
    const quoteEnd = closingQuote ? match[0].split(openingQuote, 1)[0].lastIndexOf(closingQuote) : -1;
    for (let i = 0; i < match[0].length; i++) {
      // 서버 목록은 공백 없이 이어지기도 한다. 쿼리·프래그먼트나 괄호 속 URL은 원래 주소의 일부다.
      const char = match[0][i];
      if (char === "?" || char === "#") inQueryOrFragment = true;
      const separatesUrls = !inQueryOrFragment && depth === 0 && bracketDepth === 0 && fullwidthDepth === 0 &&
        ",;|，、；".includes(char) && HTTP_PREFIX.test(match[0].slice(i + 1));
      if (separatesUrls || i === quoteEnd || (openingQuote === "（" && char === "）" && fullwidthDepth === 0)) {
        end = i;
        pattern.lastIndex = match.index + i + 1;
        break;
      }
      if (match[0][i] === "（") fullwidthDepth++;
      else if (match[0][i] === "）" && fullwidthDepth > 0) fullwidthDepth--;
      else if (match[0][i] === "(") depth++;
      else if (match[0][i] === "[") bracketDepth++;
      else if (match[0][i] === "]") {
        if (bracketDepth === 0) {
          end = i;
          pattern.lastIndex = match.index + i + 1;
          break;
        }
        bracketDepth--;
      }
      else if (match[0][i] === ")") {
        if (depth === 0) {
          end = i;
          // 닫는 괄호 뒤에 공백 없이 다른 URL이 이어져도 다시 찾는다.
          pattern.lastIndex = match.index + i + 1;
          break;
        }
        depth--;
      }
    }
    // 문장 끝 구두점("…/repo." "…/a,")과 이어 쓴 조사("…/repo를")는 주소가 아니다 — 밑줄 범위(end)도 같이 줄인다.
    const candidate = match[0].slice(0, end).replace(/[.,;:!?。！？]+$/, "");
    const wrapped = /(?:\*\*|__|[*_])$/.test(text.slice(0, match.index));
    const unwrapped = wrapped ? candidate.replace(MARKDOWN_END, "") : candidate;
    const raw = unwrapped.replace(AFTER_HOST, "$1").replace(AFTER_PATH, "$1");
    const url = sanitizeUrl(raw);
    if (url) results.push({ start: match.index, end: match.index + raw.length, url });
  }
  return results;
}
