/**
 * 터미널이 사람을 부르는 신호: 벨(BEL)과 데스크톱 알림 시퀀스 — OSC 9(iTerm2·Windows Terminal)와
 * OSC 777 `notify`(urxvt·Ghostty·WezTerm). 예전에는 xterm이 이것들을 그냥 버려, 훅이 없는 CLI나
 * `make; tput bel`처럼 끝나면 부르는 명령이 다른 탭에서 울려도 알 길이 없었다. 컨트롤러가 알림센터로 올린다.
 *
 * 벨은 xterm 파서가 가려낸 것만 받는다 — 제목 시퀀스(OSC 0/2)를 끝내는 BEL은 벨이 아니다. live 출력만
 * 신호다(`isLive`): 재접속 때 저널을 재생하며 지난 벨이 다시 울리면 안 된다.
 */

import { MAX_TITLE_LEN, sanitizeOscTitle } from "./osc";

export interface AttentionTarget {
  /** 지금 파싱 중인 바이트가 live 출력이다. */
  isLive(): boolean;
  /** 부름 — 알림 시퀀스면 그 문구, 벨이면 null. */
  onAttention(message: string | null): void;
}

interface AttentionTerminal {
  onBell(listener: () => void): unknown;
  parser: { registerOscHandler(code: number, handler: (data: string) => boolean): unknown };
}

const targets = new WeakMap<object, AttentionTarget>();

/** OSC 9 본문의 알림 문구. 숫자로 시작하는 ConEmu 명령(`9;4;…` 진행률, `9;9;…` cwd 등)은 알림이 아니다. */
export function osc9Message(data: string): string | null {
  return /^\d+(;|$)/.test(data) ? null : sanitizeOscTitle(data);
}

function visibleNotificationPart(raw: string): string | null {
  const text = sanitizeOscTitle(raw);
  // 이모지 안의 결합 문자는 보존하되 보이지 않는 문자만으로 알림을 만들지 않는다.
  return text && /[^\s\p{Default_Ignorable_Code_Point}]/u.test(text) ? text : null;
}

/** OSC 777 `notify;제목;본문`의 알림 문구("제목 — 본문"). 다른 777 명령은 null. */
export function osc777Message(data: string): string | null {
  const [command, title = "", ...body] = data.split(";");
  if (command !== "notify") return null;
  const cleanTitle = visibleNotificationPart(title);
  const cleanBody = visibleNotificationPart(body.join(";"));
  if (!cleanTitle) return cleanBody;
  if (!cleanBody) return cleanTitle;
  // 제목이 상한을 채워도 실제 알림 내용이 남도록 본문에 최대 절반을 남긴다.
  const titleLimit = MAX_TITLE_LEN - " — ".length - Math.min(cleanBody.length, Math.floor(MAX_TITLE_LEN / 2));
  const shorten = (text: string, limit: number) => text.length > limit
    ? `${sanitizeOscTitle(text.slice(0, limit - 1)) ?? ""}…`
    : text;
  return shorten(`${shorten(cleanTitle, titleLimit)} — ${cleanBody}`, MAX_TITLE_LEN);
}

/**
 * 터미널마다 한 번만 건다 — attach마다 다시 부르면 대상(pipeline·세션)만 바꾼다. 걸 때마다 새 처리기를
 * 더하면 벨 하나가 attach 횟수만큼 알린다.
 */
export function bindTerminalAttention(terminal: unknown, target: AttentionTarget): void {
  const term = terminal as Partial<AttentionTerminal> | null;
  if (!term || typeof term.onBell !== "function" || !term.parser) return;
  const bound = targets.has(term);
  targets.set(term, target);
  if (bound) return;
  const signal = (message: string | null): void => {
    const current = targets.get(term);
    if (current?.isLive()) current.onAttention(message);
  };
  term.onBell(() => signal(null));
  for (const [code, parse] of [[9, osc9Message], [777, osc777Message]] as const) {
    term.parser.registerOscHandler(code, (data) => {
      const message = parse(data);
      if (message === null) return false;
      signal(message);
      return true;
    });
  }
}
