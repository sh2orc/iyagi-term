/**
 * OSC 파싱 순수 함수(W1-3/4) — 브라우저 전용 xtermSetup에서 분리해
 * node 시험이 가능하게 했다.
 *
 * - 제목(OSC 0/2): 제어 문자 제거·트림·200자 상한. 빈 값은 null.
 * - cwd(OSC 7): `file://host/path`에서 경로만 쓴다(로컬 셸이 자기 cwd를
 *   알려준 것). percent-decoding하고, Windows 드라이브 문자 형태
 *   (`file:///C:/Users/...` → pathname `/C:/...`)의 앞 슬래시를 덜어낸다.
 */

import { isAbsolutePath } from "../profiles/validation";
import type { Platform } from "./shortcuts";

export const MAX_TITLE_LEN = 200;
const MAX_CWD_LEN = 4096;
// 데몬의 launch 검증은 Unicode 제어 문자(C0·DEL·C1)가 든 cwd를 거절한다.
const CWD_CONTROLS = /\p{Cc}/u;

/**
 * 셸이 보고한 cwd를 "다음 pane의 시작 cwd"로 써도 되는 형태로 다듬는다.
 * 실행 플랫폼의 절대 경로만 받는다 — Windows에서 WSL·Git Bash가 보고한
 * POSIX 경로(`/home/u`)는 PowerShell/cmd의 cwd가 될 수 없고 데몬도
 * INVALID_ARGUMENT로 거절하므로 버린다(null). 드라이브 경로는 `\\`로 통일.
 */
export function acceptReportedCwd(cwd: string, platform: Platform): string | null {
  if (CWD_CONTROLS.test(cwd)) return null;
  if (platform === "windows") {
    if (!isAbsolutePath(cwd, "windows")) return null;
    return cwd.replace(/\//g, "\\");
  }
  return isAbsolutePath(cwd, "other") ? cwd : null;
}

/**
 * 보이지 않는 제어·서식 문자: C0·DEL·C1, 그리고 bidi 임베딩·오버라이드·격리
 * (U+202A–U+202E, U+2066–U+2069). 터미널 출력이 탭 제목·알림 문구의 글자 순서를
 * 뒤집어(`\u202Egnp.exe` → "exe.png"로 보임) 다른 이름처럼 꾸미지 못하게 뗀다.
 * RTL 글자 자체와 방향 표시(LRM·RLM)는 순서를 뒤집지 못하므로 그대로 둔다.
 */
const TITLE_CONTROLS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

export function sanitizeOscTitle(raw: string): string | null {
  const title = raw.replace(TITLE_CONTROLS, "").trim();
  // 상한에서 자를 때 이모지(서로게이트 쌍)를 반으로 갈라 "�"를 남기지 않는다.
  return title.length > 0 ? title.slice(0, MAX_TITLE_LEN).replace(/[\ud800-\udbff]$/, "") : null;
}

/**
 * 저장용 제목. 에이전트 CLI는 작업 중 제목 맨 앞 스피너 글리프(⠋⠙⠹…, ◐◓◑◒…)를 프레임마다
 * 바꿔 보낸다. 그대로 저장하면 값이 매초 달라져 LocalStorage(WAL)가 불어나므로, 저장
 * 직렬화에서는 맨 앞 스피너를 뗀다(화면 제목은 그대로). 반원(◐◓◑◒)은 2026-12-07에 더했다 —
 * Claude Code가 스피너를 점자에서 반원으로 바꾼 뒤로 이 목록이 빗나가, 실제 기기에서 WAL이
 * 시간당 125 MiB 자라는 상태로 돌았다. 고정 접두사(대기 중 "✳ 작업")는 떼지 않는다.
 */
const LEADING_SPINNER = /^(?:[\u2800-\u28ff]|[\u25d0-\u25d3])+\s*/;

export function persistedTitle<T extends string | null | undefined>(title: T): T | string {
  if (typeof title !== "string") return title;
  const stripped = title.replace(LEADING_SPINNER, "");
  return stripped.length > 0 ? stripped : title;
}

/** 제목 맨 앞의 상태 글리프 — ASCII가 아닌 기호(글자·숫자·표시·공백·문장부호가 아닌 것). */
const LEADING_GLYPH = /^[^\p{L}\p{N}\p{M}\p{Z}\p{P}\p{ASCII}]+/u;

/**
 * 맨 앞 상태 글리프를 뗀 제목 — 스피너의 모든 프레임이 여기서 같은 값이 된다. 글리프가 바뀌는
 * 것에 반응하지 않아도 되는 화면 부분이 제목을 비교할 때 쓴다. 저장에는 쓰지 않는다: 거기서는
 * 목록에 없는 글리프(고정 접두사)를 남겨야 하므로 `persistedTitle`이 떼는 것이다.
 */
export function withoutStatusGlyph(title: string): string {
  return title.replace(LEADING_GLYPH, "");
}

/**
 * `after`가 `before`의 다음 스피너 프레임인가 — 맨 앞 상태 글리프만 다르고 나머지가 같은가.
 * 저장·기억이 이를 제목 변경으로 세지 않으면, 위 목록에 없는 글리프로 스피너가 바뀌어도
 * 쓰기가 나가지 않는다. 글리프는 둘 다 상태 글리프여야 한다 — 첫 글자만 다른 "alpha"와
 * "gamma"는 다른 제목이다. 글리프가 사라지거나 새로 생기는 경우는 제목 변경이다.
 */
export function isSpinnerFrame(before: string, after: string): boolean {
  const head = (title: string): string => [...title][0];
  if (before === after || !LEADING_GLYPH.test(before) || !LEADING_GLYPH.test(after)) return false;
  return withoutStatusGlyph(before) === withoutStatusGlyph(after) && head(before) !== head(after);
}

export function cwdFromOsc7(data: string): string | null {
  // URL은 file:repo도 /repo로 바꾸므로 정규화 전에 절대 경로인지 확인한다.
  if (!/^file:(?:[a-z]:)?[\\/]/i.test(data)) return null;
  try {
    const url = new URL(data);
    let path = decodeURIComponent(url.pathname);
    // file:///C:/… 의 pathname은 "/C:/…"로 온다 — 드라이브 문자 경로의
    // 앞 슬래시를 덜어 Windows 경로 형태를 맞춘다.
    path = path.replace(/^\/([A-Za-z]:\/.*)$/, "$1");
    path = path.replace(/\/+$/, "") || "/";
    // 드라이브 루트의 구분자를 보존한다. Windows에서 C:만 있으면 상대 경로다.
    if (/^[A-Za-z]:$/.test(path)) return path + "/";
    if (path.length === 0 || path.length > MAX_CWD_LEN || CWD_CONTROLS.test(path)) return null;
    return path;
  } catch {
    return null;
  }
}
