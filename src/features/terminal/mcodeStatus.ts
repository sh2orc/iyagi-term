/**
 * mcode(MiniMax Code) 화면 상태줄에서 모델·effort를 읽는다.
 *
 * 데몬의 `model_watch`는 Claude·Codex 자신의 기록에서 모델을 읽지만 mcode는
 * 그 대상이 아니다 — 그래서 여기서는 화면에 실제로 그려진 상태줄을 파싱한다.
 * 사용자가 `/model`·`/effort`로 바꾸면 다음 프레임에서 그대로 따라간다.
 *
 * mcode 0.8.8 번들에서 확인한 형태(색상 이스케이프를 지운 뒤의 글자):
 *   전체:    `✦ M4 · Effort max`
 *   compact: `✦ M4 · Eff max`
 *   minimal: `✦ M4`          (effort가 있으면 thinking은 항상 생략된다)
 * 세그먼트 사이는 ` │ `, 한 세그먼트 안의 항목 사이는 ` · `로 이어진다.
 *
 * 화면에 없는 값은 추측하지 않는다 — 폭이 좁아 상태줄이 minimal로 줄었으면
 * effort는 null이다. `✦`는 mcode가 업데이트 알림 배너에도 쓰고 대화 본문에도
 * 나올 수 있으므로, 상태줄 형태(항목 구분자·effort·세그먼트 구분자)가 보일
 * 때만 값으로 인정한다.
 */

/** 상태줄에서 읽은 mcode의 모델·effort. */
export interface McodeStatus {
  /** 상태줄에 적힌 모델 표시 이름(예: "M4"). 화면에 없으면 null. */
  model: string | null;
  /** 상태줄에 적힌 effort(예: "max"). 화면에 없으면 null. */
  effort: string | null;
  // 둘 다 null이면 상태줄에 모델이 없다는 뜻(`✦ no model`)이다 — 표시할 값은
  // 없지만 "이전 값을 지워라"는 신호로는 쓴다.
}

export interface McodeStatusOptions {
  /**
   * 이 pane이 mcode로 확인되었는가(에이전트 감지 또는 상태 보고 OSC 7501).
   * 참이면 세그먼트 구분자가 하나도 없는 상태줄(모델만 표시하도록 설정한 경우)도
   * 한 줄 전체가 그 세그먼트일 때 읽는다.
   */
  trusted?: boolean;
}

/** 청크 경계를 이어 붙이기 위해 남겨 두는 원본 꼬리 길이(글자). */
export const MCODE_STATUS_TAIL = 2048;

/** 모델 세그먼트의 머리 글자(U+2726). */
const MODEL_MARK = "\u2726";
/** 세그먼트 사이 구분자(U+2502). */
const SEGMENT_JOIN = "\u2502";
/** 한 세그먼트 안의 항목 사이 구분자(U+00B7). */
const ITEM_JOIN = "\u00b7";
/** 글자 사이에 낀 색상 이스케이프 자리 — 글자 묶음은 이어진 것으로 본다. */
const INLINE = "\u0000";
/** 그 밖의 이스케이프(커서 이동·화면 지우기·OSC) 자리 — 한 덩어리의 끝으로 본다. */
const BOUNDARY = "\u0001";

/** 터미널 이스케이프: OSC·DCS/PM/APC·CSI·그 밖의 2~3바이트 이스케이프와 8비트 형태. */
const ANSI = new RegExp(
  [
    "\\u001b\\][\\s\\S]*?(?:\\u0007|\\u001b\\\\|\\u009c)",
    "\\u001b[P^_][\\s\\S]*?(?:\\u0007|\\u001b\\\\|\\u009c)",
    "\\u001b\\[[0-?]*[ -/]*[@-~]",
    "\\u001b[ -/]*[0-~]",
    "\\u009b[0-?]*[ -/]*[@-~]",
    "\\u009d[\\s\\S]*?(?:\\u0007|\\u009c)",
  ].join("|"),
  "g",
);

/** SGR(색·굵기)만 글자 사이에 남긴다 — 나머지는 한 덩어리가 끝난 자리로 본다. */
/* eslint-disable no-control-regex -- Terminal protocol parsing requires literal control byte ranges. */
const SGR = /^(?:\u001b\[|\u009b)[0-?]*[ -/]*m$/;

/** mcode의 상태 보고(OSC 7501): `state=working:app=mcode` — 모델·effort는 실리지 않는다. */
const STATUS_PROTOCOL = /\u001b\]7501;[^\u0007\u001b]*app=mcode/;

/** mcode가 상태 보고로 알린 상태. blocked는 사람의 답을 기다리는 것이다. */
export type McodeProgramState = "idle" | "working" | "blocked" | "done" | "error";
/** blocked일 때 무엇을 기다리는지. */
export type McodeBlockedKind = "permission" | "question" | "auth";

export interface McodeProgramStatus {
  state: McodeProgramState;
  /** blocked의 종류. blocked가 아니거나 모르는 값이면 null. */
  kind: McodeBlockedKind | null;
}

const PROGRAM_STATES: readonly string[] = ["idle", "working", "blocked", "done", "error"];
const BLOCKED_KINDS: readonly string[] = ["permission", "question", "auth"];

/** 모델 이름으로 인정할 수 없는 글자: 제어 문자와 이스케이프 잔여물. */
const MODEL_REJECT = /[\u0000-\u001f\u007f-\u009f[\];]/;
/* eslint-enable no-control-regex */
/** effort 값(예: "max", "high", "xhigh") — 잘린 값·잔여물을 걸러 낸다. */
const EFFORT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/;
const MODEL_MAX = 64;

/** 상태줄에서 읽은 값 두 개가 같은가(store가 값 비교로 재렌더를 막는 데 쓴다). */
export function sameMcodeStatus(
  a: McodeStatus | null | undefined,
  b: McodeStatus | null | undefined,
): boolean {
  return (a?.model ?? null) === (b?.model ?? null) && (a?.effort ?? null) === (b?.effort ?? null);
}

/**
 * 이 출력을 낸 터미널이 mcode인가 — mcode가 상태가 바뀔 때마다 보내는
 * 상태 보고(OSC 7501, `…:app=mcode`)가 보였는지로 가린다. 시작 직후에도
 * 한 번 오므로(실제 저널에서 확인) 세션 초반부터 신뢰할 수 있다.
 */
export function reportsMcodeStatusProtocol(raw: string): boolean {
  return raw.includes("\u001b]7501;") && STATUS_PROTOCOL.test(raw);
}

/**
 * live 출력 원문에서 mcode의 마지막 상태 보고를 읽는다(OSC 7501,
 * `state=blocked:kind=permission:app=mcode`). mcode 0.8.8 번들에서 확인한 값은
 * idle·working·blocked(kind=permission|question|auth)·done·error이고, 상태가
 * 바뀔 때만 오므로 마지막 보고가 현재 상태다. 끝 표시(BEL·ST)가 아직 안 온
 * 잘린 보고는 읽지 않는다 — 다음 청크에서 꼬리와 이어져 읽힌다.
 */
export function parseMcodeProgramStatus(raw: string): McodeProgramStatus | null {
  if (!raw.includes("\u001b]7501;")) return null;
  /* eslint-disable no-control-regex -- Terminal protocol parsing requires literal control byte ranges. */
  const reports = raw.matchAll(/\u001b\]7501;([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g);
  /* eslint-enable no-control-regex */
  let latest: McodeProgramStatus | null = null;
  for (const [, payload] of reports) {
    const fields = new Map<string, string>();
    for (const part of payload.split(":")) {
      const eq = part.indexOf("=");
      if (eq > 0) fields.set(part.slice(0, eq), part.slice(eq + 1));
    }
    const state = fields.get("state") ?? "";
    // 다른 프로그램의 보고(app=mcode가 아닌 것)는 mcode의 상태가 아니다.
    if (fields.get("app") !== "mcode" || !PROGRAM_STATES.includes(state)) continue;
    const kind = fields.get("kind") ?? "";
    latest = {
      state: state as McodeProgramState,
      kind: state === "blocked" && BLOCKED_KINDS.includes(kind) ? kind as McodeBlockedKind : null,
    };
  }
  return latest;
}

/**
 * live 출력 원문(앞 청크의 꼬리 + 이번 청크)에서 상태줄을 찾아 마지막 값을 읽는다.
 *
 * TUI는 프레임마다 상태줄을 다시 그리고 PTY 청크 경계는 그 한가운데를 지날 수
 * 있으므로, 글자 묶음이 끝났다는 근거(뒤따르는 구분자·이스케이프)가 보일 때만
 * 확정한다. 잘린 값은 다음 청크에서 이어 붙어 다시 보인다.
 */
export function parseMcodeStatusLine(raw: string, options: McodeStatusOptions = {}): McodeStatus | null {
  // 확인되지 않은 pane은 구분자 없는 한 줄을 상태줄로 인정하지 않는다 — ANSI 정규화 전에 거른다.
  if (!raw.includes(MODEL_MARK) || (options.trusted !== true && !raw.includes(SEGMENT_JOIN))) return null;
  // 마지막 ✦ 앞의 줄바꿈은 유지한다. OSC·DCS 등은 여러 줄에 걸쳐 ✦를
  // 가릴 수 있으므로 그런 출력은 처음부터 해석한다.
  const start = raw.length > MCODE_STATUS_TAIL ? raw.lastIndexOf("\n", raw.lastIndexOf(MODEL_MARK)) : -1;
  const skip = start > MCODE_STATUS_TAIL && !/(?:\u001b[\]P^_]|\u009d)/.test(raw);
  const normalize = (match: string) => SGR.test(match) ? INLINE : BOUNDARY;
  const marked = (skip ? raw.slice(start) : raw).replace(ANSI, normalize);
  const at = marked.lastIndexOf(MODEL_MARK);
  if (at < 0) return null;
  const after = marked.slice(at + 1);
  /* eslint-disable no-control-regex -- The normalized line uses NUL and SOH as separators. */
  const end = /[\u0001\u2502\r\n\u2726]/.exec(after);
  const slice = end ? after.slice(0, end.index) : after;
  // 청크 끝에서 잘렸을 수 있는 값은 확정하지 않는다 — 색상 이스케이프 하나가
  // 뒤에 와서 글자 묶음이 끝났다는 것이 보일 때만 읽는다.
  if (!end && !/\u0000[ ]*$/.test(slice)) return null;
  const before = marked.slice(Math.max(0, at - 64), at);
  // 색이 켜진 터미널에서 상태줄의 세그먼트 구분자 ` │ `는 자기 색 묶음이다
  // (`…main␛[39m␛[38;2;102;102;102m │ ␛[39m␛[38;2;104;192;255m✦ M4…` — 앞뒤가
  // 모두 색 이스케이프). 본문 속 `│`(표·인용)는 글자 뒤에 이어 붙거나
  // (`…row \`│ ✦ foo`) 한 색 묶음 안의 글자라서 이 서명이 걸리지 않는다 —
  // 그래서 `│ ✦ foo` 같은 본문이 모델로 읽히지 않는다. 색이 없으면 구분할
  // 근거가 없으니 단순히 `│`가 붙어 있는지만 본다.
  // 마지막 줄에 색이 없을 때만 앞선 출력의 색상 여부가 필요하다.
  const colored = marked.includes(INLINE) || (skip && raw.slice(0, start).replace(ANSI, normalize).includes(INLINE));
  const separator = colored ? /\u0000+ \u2502 \u0000+$/ : /\u2502[ ]*$/;
  const sepBefore = separator.test(before);
  // 뒤쪽 구분자는 `│` 뒤의 공백과 색 이스케이프까지 봐야 하므로 창을 조금 더 넓힌다.
  const sepAfter = end?.[0] === SEGMENT_JOIN
    && separator.test(after.slice(Math.max(0, end.index - 64), end.index + (colored ? 3 : 1)));
  // 한 줄 전체가 이 세그먼트뿐인가 — 앞은 줄 시작(이스케이프·줄바꿈), 뒤는 줄 끝.
  const wholeLine = /[\u0001\r\n][\u0000 ]*$/.test(before)
    && end !== null && /[\u0001\r\n]/.test(end[0]);
  const parts = slice.split(ITEM_JOIN).map((part) => part.replace(/[\u0000\u0001]/g, "").trim());
  /* eslint-enable no-control-regex */
  const rawModel = parts[0] ?? "";
  if (rawModel.length === 0 || rawModel.length > MODEL_MAX || MODEL_REJECT.test(rawModel)) return null;
  // mcode는 모델이 없을 때 `no model`이라고 그린다 — 모델 없음으로 읽는다.
  const noModel = rawModel === "no model";
  const model = noModel ? null : rawModel;
  let effort: string | null = null;
  let statusShape = false;
  for (const part of parts.slice(1)) {
    const effortPart = /^Eff(?:ort)?\s+(\S+)$/.exec(part);
    if (effortPart) {
      if (!EFFORT.test(effortPart[1])) return null;
      effort = effortPart[1];
      statusShape = true;
      continue;
    }
    // effort가 없을 때만 붙는 thinking, 그리고 advisor — 둘 다 상태줄에만 있다.
    if (/^Think(?:ing)?\s+(?:On|Off)$/.test(part) || /^adv\s+\S/.test(part)) {
      statusShape = true;
      continue;
    }
    // 모르는 항목이 섞이면 상태줄로 보지 않는다(대화 본문·배너 오탐 방지).
    return null;
  }
  // effort·thinking이 붙은 형태는 세그먼트 구분자 하나면 충분하고, mcode로 확인된
  // pane에서는 한 줄 전체가 그 세그먼트일 때도 받는다(모델만 표시하는 상태줄).
  // 아무것도 없는 minimal 형태는 구분자가 붙은 한 단어일 때만 인정하되, 색이
  // 없어 구분자를 가릴 수 없을 때는 앞뒤 양쪽을 요구한다.
  if (!statusShape) {
    // minimal 형태는 한 단어 모델만 읽는다(글머리 기호 오탐 방지) — `no model`만 예외.
    if (!noModel && /\s/.test(rawModel)) return null;
    if (colored ? !(sepBefore || sepAfter) : !(sepBefore && sepAfter)) return null;
  } else if (!(sepBefore || sepAfter || (options.trusted === true && wholeLine))) {
    return null;
  }
  // 모델도 effort도 없는 상태줄(`✦ no model`)도 값이다 — 화면에서 모델이
  // 사라진 뒤에도 이전에 읽은 모델이 남지 않게 호출자가 지울 수 있게 돌려준다.
  return { model, effort };
}
