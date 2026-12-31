/**
 * Real xterm wiring (browser only — never imported by node unit tests).
 *
 * - fontSize/테마는 사용자 설정(preferences 스토어)에서 읽는다:
 *   dark/light 두 가지(04-ui §4), 기본 글자 크기 저장(W1-6).
 * - unicode11 addon으로 자소·이모지 폭을 Unicode 11 baseline에 맞춘다(W1-7).
 * - OSC 52 clipboard write는 기본 거절(사용자 설정으로만 허용 — 04-ui §6).
 * - OSC 0/2(동적 제목)·OSC 7(cwd)는 registerTerminalReporting으로
 *   세션 컨트롤러에 보고한다(W1-3/4).
 * - URL 인식은 https/http만, 사용자 클릭으로 OS opener 사용.
 * - 검색은 현재 scrollback(addon-search).
 * - WebGL 렌더러(addon-webgl)는 pane이 보일 때 붙이고, 숨겨도 최근 것은
 *   살려 둔다(createWebglRenderer, registry의 RENDERER_CONTEXT_CAP — 메모리
 *   압력 WARNING 이상·5분 넘게 숨은 것은 회수): 박스·블록
 *   글자를 셀 전체에 그려 lineHeight 1.1의 행 틈에서도 TUI 테두리가 이어진다.
 *   없거나 컨텍스트를 잃으면 DOM 렌더러로 물러난다.
 */

import type { SearchAddon, SerializeAddon } from "./xtermRuntime";
import type { IBufferCell, ILink, ILinkProvider, Terminal as ITerminal } from "@xterm/xterm";
import type { FitAddonFactory, FitAddonLike, RegistryDeps, TerminalFactory, TerminalLike } from "./registry";
import { DEFAULT_FONT_SIZE } from "./zoom";
import { lineHeightForFont, resolveDefaultFontFamily } from "./defaultFont";
import type { ImeAction } from "./imeBridge";
import { detectImeEngine, type ImeEngine } from "./imeEngine";
import { currentPlatform, type Platform } from "./shortcuts";
import { defaultImeToggle, isImeToggleChord, type ImeToggle } from "./imeToggle";
import { findUrls, openExternal, sanitizeUrl } from "../security/linkOpener";
import { setHoveredLink } from "./linkHover";
import { base64ToBytes } from "../daemon/base64";
import { usePreferences } from "../../store/preferences";
import { subscribeLanguage, t } from "../../i18n";
import { resolveTheme, systemPrefersLight } from "../../app/theme";
import { cwdFromOsc7, sanitizeOscTitle } from "./osc";

// 팔레트 단일 원본은 terminalPalette.ts(node 시험 가능한 순수 모듈).
// 여기서 재수출해 기존 import 경로(Workbench 등)를 그대로 유지한다.
export { DARK_THEME, LIGHT_THEME, terminalTheme, type TerminalPalette, type TerminalThemeName } from "./terminalPalette";
import { terminalTheme } from "./terminalPalette";

/** User-settable(기본 거절이 계약 — 04 §6). 설정의 OSC 52 토글과 연결된다. */
let osc52Enabled = false;
export function setOsc52Enabled(enabled: boolean): void {
  osc52Enabled = enabled;
}

/** OSC 52로 클립보드에 쓸 수 있는 최대 바이트 — paste 상한과 대칭(W2). */
const OSC52_MAX_TEXT_BYTES = 65536;

/** scrollback 검색 접근(04 §6 R1: 현재 scrollback 검색, 다음/이전 이동). */
const searchAddons = new WeakMap<object, SearchAddon>();

export function getSearchAddon(terminal: unknown): SearchAddon | null {
  if (terminal && typeof terminal === "object") {
    return searchAddons.get(terminal) ?? null;
  }
  return null;
}

/**
 * 화면 지우기 뒤 검색 addon을 새로 단다. addon은 찾은 줄의 글자를 15초 동안 캐시하고(SearchLineCache) 줄바꿈·
 * 커서 이동·크기 변경에만 버리는데, xterm clear()는 그중 어느 것도 내지 않는다 — 그대로 두면 지운 직후의 검색이
 * 지운 줄을 계속 찾는다. 공개 API(dispose·loadAddon)만 쓴다.
 */
export function resetSearchAddon(terminal: unknown): void {
  const previous = getSearchAddon(terminal);
  if (!previous) return;
  previous.dispose();
  const fresh = new runtime.SearchAddon();
  (terminal as { loadAddon(addon: SearchAddon): void }).loadAddon(fresh);
  searchAddons.set(terminal as object, fresh);
}

/** 화면 스냅샷 직렬화(replaySnapshot.ts — 앱 재시작 때 저널 전체 재생을 건너뛴다). */
const serializeAddons = new WeakMap<object, SerializeAddon>();

export interface SerializedTerminalState {
  data: string;
  cols: number;
  rows: number;
}

/** 글자 모양(칸과 xterm 내부의 AttributeData가 같은 메서드를 가진다). */
type Pen = Pick<IBufferCell, "isBold" | "isDim" | "isItalic" | "isUnderline" | "isBlink" | "isInverse" | "isInvisible"
  | "isStrikethrough" | "isOverline" | "isFgRGB" | "isFgPalette" | "getFgColor" | "isBgRGB" | "isBgPalette" | "getBgColor">;
type InternalPen = Pen & { fg: number; bg: number };

/** 직렬화가 읽는 xterm 내부(버전별 접근이라 모두 없을 수 있다). */
interface XtermCore {
  coreMouseService?: { activeEncoding?: string };
  coreService?: { isCursorHidden?: boolean };
  _inputHandler?: {
    _parser?: {
      currentState?: number;
      registerCsiHandler?(id: { prefix?: string; final: string }, handler: (params: { params: Int32Array }) => boolean): unknown;
    };
    _utf8Decoder?: { interim?: Uint8Array };
    _curAttrData?: InternalPen;
  };
  /** 지금 보이는 버퍼. */
  buffer?: {
    scrollTop?: number;
    scrollBottom?: number;
    ybase?: number;
    savedX?: number;
    savedY?: number;
    savedCurAttrData?: InternalPen;
    tabs?: Record<number, boolean | undefined>;
  };
  _bufferService?: { buffers?: { normal?: { savedCurAttrData?: InternalPen } } };
  _charsetService?: { glevel?: number; charset?: Record<string, string>; _charsets?: Array<Record<string, string> | undefined> };
}

/** 글자 모양을 처음부터 다시 세우는 SGR. SerializeAddon과 같은 표기다(16색은 30–37·90–97, 밑줄의 모양·색은 없다). */
function penSequence(pen: Pen): string {
  const sgr = [0];
  const flags: Array<[number, number]> = [
    [pen.isBold(), 1], [pen.isDim(), 2], [pen.isItalic(), 3], [pen.isUnderline(), 4], [pen.isBlink(), 5],
    [pen.isInverse(), 7], [pen.isInvisible(), 8], [pen.isStrikethrough(), 9], [pen.isOverline(), 53],
  ];
  for (const [on, code] of flags) if (on) sgr.push(code);
  const colour = (rgb: boolean, palette: boolean, value: number, base: number): void => {
    if (rgb) sgr.push(base + 8, 2, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
    else if (palette && value >= 16) sgr.push(base + 8, 5, value);
    else if (palette) sgr.push((value & 8 ? base + 60 : base) + (value & 7));
  };
  colour(pen.isFgRGB(), pen.isFgPalette(), pen.getFgColor(), 30);
  colour(pen.isBgRGB(), pen.isBgPalette(), pen.getBgColor(), 40);
  return `\x1b[${sgr.join(";")}m`;
}

/**
 * SerializeAddon이 옮기지 않는 상태 가운데 뒤이은 출력의 해석을 바꾸는 것을 되살리는 시퀀스: 탭 위치,
 * 저장된 커서(DECSC), 스크롤 영역(DECSTBM), 원점 모드의 커서, 줄 끝에서 미뤄 둔 줄바꿈, 선 그리기 문자
 * 집합. 화면에는 보이지 않지만 빠지면 복원 뒤의 출력이 다른 자리에 놓인다. 기본값인 상태는 내지 않는다:
 * 흔한 화면에 붙는 것은 마지막의 커서 위치 하나다. 내부 값을 읽지 못하면 아무것도 붙이지 않는다.
 * shortcut: 지금 보이는 버퍼의 것만 옮긴다, 대체 화면 아래의 일반 화면에 영역·탭을 남겨 두는 프로그램이 보이면 넓힌다.
 */
function interpretationState(term: ITerminal, core: XtermCore | undefined): string {
  const buffer = core?.buffer;
  const pen = core?._inputHandler?._curAttrData;
  if (!buffer || !pen) return "";
  const active = term.buffer.active;
  const origin = term.modes.originMode;
  const top = buffer.scrollTop ?? 0;
  // 스크롤 영역을 세우기 전까지의 CUP는 원점 모드가 켜져 있어도 화면 기준이다(영역이 아직 화면 전체다).
  let out = "";
  let penChanged = false;

  // 탭 위치: 기본(tabStopWidth마다)과 다를 때만.
  const tabWidth = term.options.tabStopWidth ?? 8;
  const stops: number[] = [];
  let customTabs = false;
  for (let x = 0; buffer.tabs && x < term.cols; x++) {
    if (buffer.tabs[x]) stops.push(x);
    if (!!buffer.tabs[x] !== (x % tabWidth === 0)) customTabs = true;
  }
  if (customTabs) out += `\x1b[3g${stops.map((x) => `\x1b[${x + 1}G\x1bH`).join("")}`;

  // 저장된 커서: 그 자리와 글자 모양에서 DECSC를 다시 낸다. 행은 xterm의 restoreCursor처럼 센다.
  // shortcut: 저장된 문자 집합은 옮기지 않는다, DECRC로 선 그리기를 되돌리는 프로그램이 보이면 더한다.
  const saved = buffer.savedCurAttrData;
  const savedRow = Math.max((buffer.savedY ?? 0) - (buffer.ybase ?? 0), 0);
  if (buffer.savedX || savedRow || saved?.fg || saved?.bg) {
    const savedPen = saved && (saved.fg !== pen.fg || saved.bg !== pen.bg) ? penSequence(saved) : "";
    out += `\x1b[${savedRow + 1};${(buffer.savedX ?? 0) + 1}H${savedPen}\x1b7`;
    penChanged = savedPen !== "";
  }

  // 끝의 빈 줄에 남은 배경색. SerializeAddon은 스크롤백이 없는 화면(대체 화면은 늘 그렇다)에서 마지막 글자 뒤의
  // 줄을 내지 않아, 배경색을 켜고 지운 화면의 아랫부분이 기본색으로 돌아온다.
  const cell = active.getNullCell();
  const next = active.getNullCell();
  for (let y = term.rows - 1; y >= 0; y--) {
    const line = active.getLine(active.baseY + y);
    if (!line || line.translateToString(true) !== "") break;
    for (let x = 0, run = 1; x < term.cols; x += run) {
      if (!line.getCell(x, cell)) break;
      run = 1;
      while (line.getCell(x + run, next) && next.getBgColorMode() === cell.getBgColorMode() && next.getBgColor() === cell.getBgColor()) run++;
      if (cell.isBgDefault()) continue;
      out += `\x1b[${y + 1};${x + 1}H${penSequence(cell)}\x1b[${run}X`;
      penChanged = true;
    }
  }

  const bottom = buffer.scrollBottom ?? term.rows - 1;
  if (top !== 0 || bottom !== term.rows - 1) out += `\x1b[${top + 1};${bottom + 1}r`;

  // 커서는 언제나 절대 위치로 다시 놓는다. 위의 시퀀스들이 커서를 옮기고, SerializeAddon의 상대 이동은 꽉 찬 줄
  // 뒤에서 한 칸 왼쪽에 멈추며(줄 끝에 멈춘 커서를 한 칸 오른쪽으로 센다), 원점 모드를 켜면서는 home에 둔 채 끝낸다.
  let column = Math.min(active.cursorX, term.cols - 1);
  let reprint = "";
  if (active.cursorX >= term.cols) {
    // 줄 끝에서 미뤄 둔 줄바꿈: CUP·CUF는 마지막 칸에서 멈춰 "다음 글자는 줄을 바꾼다"를 옮기지 못한다.
    // 그 칸의 글자를 제 모양으로 다시 찍는다(전각 글자면 왼쪽 칸에서. 삽입 모드여도 밀려날 칸이 그 칸뿐이라 결과가 같다).
    // shortcut: 지워진 칸은 공백 글자로 찍혀 남는다(보이지 않고, 그 줄을 복사하면 끝 공백이 붙는다), 그 칸만 지우는 방법이 생기면 지운다.
    const line = active.getLine(active.baseY + active.cursorY);
    let at = term.cols - 1;
    if (line?.getCell(at, cell)?.getWidth() === 0) line.getCell(--at, cell);
    if (line && at + cell.getWidth() === term.cols) {
      column = at;
      reprint = `${penSequence(cell)}${cell.getChars() || " "}`;
    }
  }
  out += `\x1b[${Math.max(active.cursorY - (origin ? top : 0), 0) + 1};${column + 1}H${reprint}`;
  if (penChanged || reprint) out += penSequence(pen);

  // 선 그리기 문자 집합(DEC Special Graphics)과 G1–G3 전환. 다시 찍은 글자가 바뀌지 않게 마지막에 둔다.
  // 지금 쓰이는 자리(glevel)는 지정표가 아니라 실제로 쓰이는 집합을 따른다: xterm의 DECRC는 그쪽만 되돌린다.
  // shortcut: 나라별 문자 집합은 옮기지 않는다, 그런 터미널 설정이 보고되면 더한다.
  const charsets = core._charsetService;
  const level = charsets?.glevel ?? 0;
  for (let g = 0; g < 4; g++) {
    if ((g === level ? charsets?.charset : charsets?._charsets?.[g])?.q === "─") out += `\x1b${"()*+"[g]}0`;
  }
  out += ["", "\x0e", "\x1bn", "\x1bo"][level] ?? "";
  return out;
}

/**
 * SerializeAddon(0.14)은 굵게와 흐리게를 저마다 22로 끄는데, 터미널에서 22는 둘을 함께 끈다. 그래서 흐린 글자 바로
 * 뒤의 굵은 글자("1;22")와 굵고 흐린 글자 바로 뒤의 굵은(또는 흐린) 글자가 보통 굵기로 돌아온다. 애드온이 낸 글자
 * 모양 시퀀스를 차례로 읽어, 22 뒤에도 켜져 있어야 할 쪽을 다시 켠다.
 * shortcut: 둘 다 켜진 뒤 하나만 꺼지면 나중에 켠 쪽이 꺼졌다고 본다(겹쳐 쓴 꾸밈의 순서), 먼저 켠 쪽을 끄는 화면이 보고되면 칸에서 읽는다.
 */
function keepBoldAndDim(data: string): string {
  let bold = false;
  let dim = false;
  let boldIsNewer = false;
  // 대체 화면으로 넘어가면(?1049h) 애드온은 기본 모양에서 다시 센다.
  // eslint-disable-next-line no-control-regex -- 터미널 제어 시퀀스다.
  return data.replace(/\x1b\[\?1049h|\x1b\[([0-9;]+)m/g, (sequence: string, params?: string) => {
    const codes = params?.split(";").map(Number) ?? [0];
    const flags: number[] = [];
    for (let i = 0; i < codes.length; i++) {
      if (codes[i] === 38 || codes[i] === 48) i += codes[i + 1] === 2 ? 4 : 2; // 색의 성분은 건너뛴다.
      else flags.push(codes[i]);
    }
    const turnsOff = flags.filter((code) => code === 22).length;
    const boldOn = flags.includes(1);
    const dimOn = flags.includes(2);
    if (flags.includes(0)) bold = dim = false;
    if (turnsOff === 0) {
      if (boldOn !== dimOn) boldIsNewer = boldOn;
      bold ||= boldOn;
      dim ||= dimOn;
      return sequence;
    }
    // 22가 하나면 한쪽만 꺼진 것이다: 이 시퀀스에서 켜지는 쪽은 남고, 둘 다 켜져 있었으면 나중에 켠 쪽이 꺼진다.
    const keepBold = turnsOff === 1 && (boldOn || (bold && dim && !dimOn && !boldIsNewer));
    const keepDim = turnsOff === 1 && (dimOn || (bold && dim && !boldOn && boldIsNewer));
    bold = keepBold;
    dim = keepDim;
    return `${sequence.slice(0, -1)}${keepBold ? ";1" : ""}${keepDim && !dimOn ? ";2" : ""}m`;
  });
}

/** SerializeAddon이 대체 화면으로 넘어가며 쓰는 시퀀스. 칸에는 ESC가 없으므로 직렬화 결과에 한 번만 나온다. */
const ALT_SCREEN_SWITCH = "\x1b[?1049h\x1b[H";

/**
 * 대체 화면으로 넘어가는 자리의 글자 모양을 바로잡는다. SerializeAddon은 일반 화면 끝에 "지금"의 글자 모양을
 * 세운 채 넘어가고, 대체 화면의 칸은 기본 모양에서 시작한다고 보고 쓴다. 그래서 켜 둔 채 멈춘 색·반전이
 * (1) 대체 화면의 꾸밈없는 첫 칸들과 빈 칸의 배경에 칠해지고, (2) 들어갈 때 저장된 글자 모양 대신 남아
 * 프로그램이 끝난 뒤 셸로 돌아온다. ?1049h를 둘로 나눠, 커서 저장(?1048h)은 들어갈 때의 모양으로 하고
 * 화면 전환(?1047h)은 기본 모양으로 한다.
 */
function altScreenPen(data: string, core: XtermCore | undefined): string {
  const at = data.lastIndexOf(ALT_SCREEN_SWITCH);
  const entryPen = core?._bufferService?.buffers?.normal?.savedCurAttrData;
  if (at < 0 || !entryPen) return data;
  return `${data.slice(0, at)}${penSequence(entryPen)}\x1b[?1048h\x1b[0m\x1b[?1047h\x1b[H${data.slice(at + ALT_SCREEN_SWITCH.length)}`;
}

/**
 * 화면·스크롤백·대체 화면·모드를 되살리는 제어 시퀀스로 직렬화한다. SerializeAddon이
 * 빠뜨리는 상태 중 입력과 출력의 해석에 영향을 주는 것 — 스크롤 영역·저장된 커서 등
 * (interpretationState), 마우스 보고 인코딩(SGR), 커서 숨김 — 을 xterm 내부에서 읽어
 * 덧붙인다(버전별 내부 접근이라 없으면 건너뛴다). 덧붙인 뒤의 커서는 원래 자리다.
 */
export function serializeTerminalState(terminal: unknown): SerializedTerminalState | null {
  if (!terminal || typeof terminal !== "object") return null;
  const addon = serializeAddons.get(terminal);
  const term = terminal as ITerminal;
  if (!addon || !(term.cols > 0) || !(term.rows > 0)) return null;
  const core = (terminal as { _core?: XtermCore })._core;
  // PTY 청크 경계가 제어 시퀀스나 UTF-8 글자 한가운데일 수 있다. 파서가 그 중간이면
  // 직렬화로는 그 상태를 옮길 수 없어, 뒤이은 레코드가 깨진 글자로 시작한다 — 뜨지 않는다.
  const input = core?._inputHandler;
  if (input?._parser?.currentState !== undefined && input._parser.currentState !== 0) return null;
  if (input?._utf8Decoder?.interim?.[0]) return null;
  // SerializeAddon(0.14)은 빈 줄 다음에 줄바꿈 표시가 남은 줄을 "-"로 밀어 만든 뒤 지우는데, 그때 내는 0칸 이동을
  // 터미널은 1칸으로 읽어 "-" 하나가 화면에 남는다. 0칸 이동은 그 자리에서만 나온다(칸의 글자에는 ESC가 없다).
  let data = keepBoldAndDim(addon.serialize().replaceAll("\x1b[0C", "").replaceAll("\x1b[0D", ""));
  if (term.buffer.active.type === "alternate") data = altScreenPen(data, core);
  data += interpretationState(term, core);
  // 인코딩은 마우스 보고를 켜기 전에 골라 두는 프로그램도 있어, 보고가 꺼져 있어도 옮긴다.
  const encoding = core?.coreMouseService?.activeEncoding;
  if (encoding === "SGR") data += "\x1b[?1006h";
  else if (encoding === "SGR_PIXELS") data += "\x1b[?1016h";
  if (core?.coreService?.isCursorHidden === true) data += "\x1b[?25l";
  return { data, cols: term.cols, rows: term.rows };
}

export interface TerminalFactoryOptions {
  /**
   * Return false to make xterm ignore the key (app combo — design §10:
   * 해당 조합을 PTY 입력으로 전달하지 않는다). Defaults to "xterm keeps it".
   */
  consumeKey?: (event: KeyboardEvent) => boolean;
  /** 실행 플랫폼(기본: UA 판정) — Windows면 ConPTY 힌트를 xterm에 준다. */
  platform?: Platform;
}

/**
 * xterm의 `windowsPty` 옵션: 데몬이 Windows에서 ConPTY로 세션을 여니
 * xterm에 알려 줘야 ConPTY가 접은 줄을 표시해 선택/복사에 개행이 끼지
 * 않고 resize 후 커서 동기화가 맞는다(옛 `windowsMode`의 역할).
 * 빌드 번호는 모르므로 생략한다.
 */
export function windowsPtyOption(platform: Platform): { backend: "conpty" } | undefined {
  return platform === "windows" ? { backend: "conpty" } : undefined;
}

/**
 * xterm 6은 Shift+Enter의 Shift를 무시하고 일반 Enter처럼 CR을 보낸다.
 * 대화형 CLI(예: Codex — 줄바꿈이 Ctrl+J = LF)에서 여러 줄 입력이 되도록
 * plain Shift+Enter를 다룬다:
 *  - keydown → "send-lf": LF(\n = Ctrl+J = 0x0a)를 한 번 보낸다.
 *  - keypress → "suppress": 삼킨다. 안 그러면 브라우저가 Enter에 대해 keypress도
 *    발생시키고 xterm의 _keyPress가 뒤이어 CR(\r)을 보내, PTY에 \n\r이 흘러가
 *    Codex 등에서 제출되거나 "줄만 커지는" 이상 동작이 된다.
 * 조합 중(isComposing)에는 xterm이 IME를 먼저 확정해야 하므로 관여하지 않는다.
 */
export type ShiftEnterAction = "send-lf" | "suppress" | null;
export function shiftEnterAction(
  event: Pick<
    KeyboardEvent,
    "type" | "key" | "keyCode" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey" | "isComposing"
  >,
): ShiftEnterAction {
  const isShiftEnter =
    (event.key === "Enter" || event.keyCode === 13) &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.isComposing;
  if (!isShiftEnter) return null;
  if (event.type === "keydown") return "send-lf";
  if (event.type === "keypress") return "suppress";
  return null;
}

// 화면 마운트와 백그라운드 세션 복원이 같은 모듈을 기다린다.
let runtime: typeof import("./xtermRuntime");
let webkitIme: typeof import("./imeBridge") | undefined;
let loading: Promise<void> | undefined;
let loadError: Error | undefined;

function prepareXterm() {
  if (runtime) return;
  if (loadError) throw loadError;
  // 첫 입력 전에 브리지가 준비되도록 xterm과 병렬로 읽고, 다른 엔진에서는 요청하지 않는다.
  return loading ??= Promise.all([
    import("./xtermRuntime"),
    detectImeEngine() === "webkit" ? import("./imeBridge") : undefined,
  ]).then(([module, ime]) => {
    webkitIme = ime;
    runtime = module;
  }, (error: Error) => {
    loadError = error;
    throw error;
  });
}

const composingInputs = new WeakSet<HTMLTextAreaElement>();

/**
 * xterm 6.0.0의 "커서까지 지우기"(ED 1: ESC[1J, ESC[?1J)는 커서가 줄 끝에 있으면 버퍼의 다음 줄을 ybase 없이
 * (y + 1번째 줄로) 읽는다. 스크롤백이 아직 없는 화면의 마지막 줄에서는 그 줄이 없어 쓰기 도중 예외가 나고, xterm의
 * 쓰기 큐가 그 자리에 멈춰 같은 레코드의 나머지와 그 뒤의 출력이 하나도 그려지지 않는다. 오른쪽 아래 끝의 ED 1은
 * 화면 전체를 지우는 ED 2와 결과가 같으므로, 그 자리에서만 2로 바꿔 xterm의 처리기로 넘긴다. 공개 parser API는
 * 인자의 복사본을 주므로 내부 parser에 건다(없으면 건너뛴다).
 * shortcut: scrollOnEraseInDisplay를 켜면 ED 2가 화면을 스크롤백으로 밀어 같지 않다, 그 옵션을 켤 때 다시 본다.
 */
function guardEraseToCursorAtCorner(term: ITerminal): void {
  const parser = (term as unknown as { _core?: XtermCore })._core?._inputHandler?._parser;
  const toEraseAll = (params: { params: Int32Array }): boolean => {
    const { cursorX, cursorY } = term.buffer.active;
    if (params.params[0] === 1 && cursorY === term.rows - 1 && cursorX >= term.cols - 1) params.params[0] = 2;
    return false; // xterm의 처리기가 이어서 지운다.
  };
  parser?.registerCsiHandler?.({ final: "J" }, toEraseAll);
  parser?.registerCsiHandler?.({ prefix: "?", final: "J" }, toEraseAll);
}

export function createDefaultTerminalFactory(options: TerminalFactoryOptions = {}): TerminalFactory {
  const create = () => {
    const prefs = usePreferences.getState();
    const windowsPty = windowsPtyOption(options.platform ?? currentPlatform());
    const fontFamily = prefs.fontFamily ?? resolveDefaultFontFamily();
    const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
    const term = new runtime.Terminal({
      ...(windowsPty ? { windowsPty } : {}),
      fontSize: prefs.baseFontSize ?? DEFAULT_FONT_SIZE,
      // 글자 높이가 낮은 글꼴(내장 Nanum Gothic Coding 등)도 행 높이가 같게.
      lineHeight: lineHeightForFont(fontFamily),
      // 문장부호(따옴표·화살표·em 대시)의 좌우 여백이 좁아 이웃 글자와
      // 붙어 보이는 것을 완화한다.
      letterSpacing: 0.5,
      scrollback: prefs.scrollbackLines ?? 2000,
      fontFamily,
      cursorStyle: prefs.cursorStyle ?? "block",
      cursorBlink: !reducedMotion?.matches,
      macOptionIsMeta: prefs.optionAsMeta,
      // 박스·블록·파워라인 글자를 글꼴 대신 셀 크기로 직접 그린다 — WebGL
      // 렌더러에서만 효력이 있고 DOM 렌더러는 글꼴 그대로 그린다(xterm 계약).
      customGlyphs: true,
      allowProposedApi: true,
      theme: terminalTheme(resolveTheme(prefs.theme, systemPrefersLight())),
    });
    if (reducedMotion) {
      const updateBlink = () => { term.options.cursorBlink = !reducedMotion.matches; };
      term.loadAddon({
        activate: () => reducedMotion.addEventListener("change", updateBlink),
        dispose: () => reducedMotion.removeEventListener("change", updateBlink),
      });
    }
    // OSC 8 하이퍼링크(xterm 6 네이티치트): 활성화는 우리 링크 정책
    // (http/https만, OS opener)을 따른다 — confirm 폴백의 무조건 경고 대신.
    term.options.linkHandler = {
      activate: (_event, text) => {
        if (/^https?:\/\//i.test(text)) void openExternal(text);
      },
      // 오른쪽 클릭 메뉴의 링크 항목과 주소 툴팁의 근거 — 여는 정책과 같게 http/https만.
      hover: (_event, text) => showHoveredLink(term, /^https?:\/\//i.test(text) ? text : null),
      leave: () => showHoveredLink(term, null),
    };
    const search = new runtime.SearchAddon();
    term.loadAddon(search);
    searchAddons.set(term, search);
    const serialize = new runtime.SerializeAddon();
    term.loadAddon(serialize);
    serializeAddons.set(term, serialize);

    // Unicode 11 width tables — 한글 자소 조합·이모지 폭 정확도(W1-7).
    const unicode11 = new runtime.Unicode11Addon();
    term.loadAddon(unicode11);
    try {
      term.unicode.activeVersion = "11";
    } catch {
      // 활성화 실패 시 기본 unicode 버전으로 동작한다(치명적 아님).
    }

    // Shift+Space 강제 전환(imeToggle.ts). 전역 인스턴스는 처음 만들 때 OS
    // 가용성(ime_state)을 조회하므로 터미널 생성 시점에 데운다 — "자동" 모드의 첫
    // Shift+Space가 판정 전이라 공백으로 새지 않게.
    const imeToggle = defaultImeToggle();
    // 앱 단축키 조합은 xterm이 소비하지 않게 한다(전역 handler가 처리).
    term.attachCustomKeyEventHandler((event) => {
      // 조합 확정 Enter에 isComposing과 229가 모두 빠져도 CR/LF를 보내지 않는다.
      if ((event.key === "Enter" || event.keyCode === 13) &&
          (event.isComposing || event.keyCode === 229 || (term.textarea && composingInputs.has(term.textarea)))) return false;
      // 켜져 있으면 PTY에 공백을 보내지 않고 OS 입력기를 바꾼다. WebKit(macOS)에서는
      // IME 브리지의 capture 리스너가 Space를 xterm보다 먼저 가지므로 거기서 먼저
      // 판정한다(attachWebKitImeBridge) — 이 경로는 브리지가 없는 엔진(WebView2 등)과
      // 네이티브 조합 구간을 맡는다.
      if (imeToggle.handleKeydown(event, term)) return false;
      const shiftEnter = shiftEnterAction(event);
      if (shiftEnter === "send-lf") {
        term.input("\n", true);
        return false; // xterm의 CR 전송 차단
      }
      if (shiftEnter === "suppress") {
        return false; // 뒤따르는 keypress를 삼켜 CR(\r) 이중 전송을 막는다
      }
      return options.consumeKey ? options.consumeKey(event) : true;
    });

    guardEraseToCursorAtCorner(term);

    // OSC 52: 기본 거절. 활성화 시에만, 상한 안의 텍스트만 clipboard에 쓴다.
    term.parser.registerOscHandler(52, (data: string) => {
      if (!osc52Enabled) return true; // swallow = deny
      const base64 = data.split(";").pop() ?? "";
      try {
        const bytes = base64ToBytes(base64);
        if (bytes.byteLength > OSC52_MAX_TEXT_BYTES) return true; // 상한 초과는 거절
        const text = new TextDecoder().decode(bytes);
        void navigator.clipboard?.writeText(text).catch(() => undefined);
      } catch {
        // 잘못된 인코딩은 무시한다.
      }
      return true;
    });

    term.registerLinkProvider(makeUrlLinkProvider(term));
    return term as unknown as TerminalLike;
  };
  return Object.assign(create, { prepare: prepareXterm });
}

export const createDefaultFitAddon: FitAddonFactory = () => new runtime.FitAddon() as unknown as FitAddonLike;

/** xterm은 open 시점에만 입력란 이름을 지정한다. 숨겨 둔 터미널도 폐기 전까지 언어를 따라간다. */
export function attachTerminalInputLabel(terminal: TerminalLike): () => void {
  const input = (terminal as unknown as ITerminal).textarea;
  if (!input) return () => undefined;
  const update = () => input.setAttribute("aria-label", t("terminal.input.label"));
  update();
  return subscribeLanguage(update);
}

/** xterm 내부 표면 — IME 조정기가 쓰는 최소 부분만(없으면 no-op). */
interface XtermInternals {
  coreService?: { triggerDataEvent?(data: string, wasUserInput?: boolean): void };
  _keyDownSeen?: boolean;
  _compositionHelper?: {
    _coreService?: NonNullable<XtermInternals["coreService"]>;
    _isComposing: boolean;
    _isSendingComposition?: boolean;
    _compositionPosition?: { start: number };
    _dataAlreadySent?: string;
    _compositionView: HTMLElement;
    updateCompositionElements(dontRecurse?: boolean): void;
  };
}

/**
 * WebKit(WKWebView) IME 조정기 부착 — 상세 계약은 imeBridge.ts와
 * docs/implementation/07-korean-ime.md 참조.
 * host(xterm이 open된 컨테이너)의 capture 단계에 붙어 대상(textarea)의
 * xterm 리스너보다 먼저 돈다: insertReplacementText(조합)와 수정키 없는
 * Space는 우리가, 나머지 insertText는 게이트 리셋만 보조해 xterm이 맡고,
 * 229 keydown(활성 후)은 차단한다. compositionstart만 오면 폴백을 유지하고
 * (영→한 전환 직후 단독 발화), compositionupdate~end 구간에는 물러나
 * xterm 네이티브 조합기에 전권을 넘긴다. 다음 입력이 다시 WebKit 폴백
 * 이벤트로 오면 브리지가 재활성화된다.
 * 내부 API(_core)에 접근할 수 없으면 조용히 no-op이다.
 *
 * 조합 보류 중에는 xterm의 composition view(인라인 preedit)를 우리가
 * 구동한다 — 조합 이벤트가 없어도 커서 위치에 밑줄 텍스트로 즉시
 * 피드백을 주고, 셸은 확정 시점에만 갱신된다(네이티브 터미널과 동일).
 *
 * WebKit 전용이다(imeEngine.ts detectImeEngine): Chromium 계열(WebView2·
 * Chrome·Edge)에서는 아무 리스너도 붙이지 않고 xterm 네이티브 조합기에
 * 맡긴다 — CapsLock 한/영 풍선도 함께 꺼진다(Windows는 CapsLock이 대소문자
 * 전환이고 한/영은 별도 키 `HangulMode`다). `options.engine`은 시험 주입용.
 *
 * Shift+Space 강제 전환(imeToggle.ts)도 이 capture 리스너가 코어보다 먼저
 * 판정한다 — 수정키 없는 Space를 xterm보다 먼저 차단하는 곳이 여기라서다.
 * `options.imeToggle`은 시험 주입용(기본: 앱 전역 인스턴스).
 */
export function attachWebKitImeBridge(
  host: HTMLElement,
  terminal: unknown,
  options: {
    engine?: ImeEngine;
    imeToggle?: Pick<ImeToggle, "handleKeydown" | "availability" | "family" | "refresh">;
  } = {},
): () => void {
  const internals = (terminal as { _core?: XtermInternals })._core;
  const trigger = internals?.coreService?.triggerDataEvent?.bind(internals.coreService);
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea");
  if (!internals || !trigger || !textarea) return () => undefined;
  const webkit = (options.engine ?? detectImeEngine()) === "webkit";
  if (webkit && !webkitIme) throw new Error("WebKit IME must be prepared before opening the terminal");
  const compositionHelper = internals._compositionHelper;
  // xterm은 compositionend 다음 태스크에서 확정 글자를 읽지만 blur 때 즉시
  // textarea를 비운다. 그 사이 초점이 옮겨지면 남은 글자를 먼저 한 번만 보낸다.
  const flushCommittedText = () => {
    if (!compositionHelper?._isSendingComposition || compositionHelper._isComposing ||
        !compositionHelper._compositionPosition || typeof compositionHelper._dataAlreadySent !== "string") return;
    const start = compositionHelper._compositionPosition.start + compositionHelper._dataAlreadySent.length;
    const text = textarea.value.slice(start);
    if (!text || !compositionHelper._coreService?.triggerDataEvent) return;
    compositionHelper._isSendingComposition = false;
    compositionHelper._coreService.triggerDataEvent(text, true);
  };
  // WebKit은 한/영 전환만으로 compositionstart가 올 수 있어 실제 조합 갱신부터 추적한다.
  const markComposing = () => composingInputs.add(textarea);
  const clearComposing = () => composingInputs.delete(textarea);
  // xterm의 키 처리를 건너뛰어도 브라우저가 조합 문자열에 개행을 덧붙일 수 있다.
  const preventComposingBreak = (event: InputEvent) => {
    if (event.inputType === "insertLineBreak" && composingInputs.has(textarea)) event.preventDefault();
  };
  if (compositionHelper?._compositionPosition) {
    textarea.addEventListener("beforeinput", preventComposingBreak);
    textarea.addEventListener("compositionupdate", markComposing);
    textarea.addEventListener("compositionend", clearComposing);
    textarea.addEventListener("blur", clearComposing, true);
    textarea.addEventListener("blur", flushCommittedText, true);
  }
  const detachComposition = () => {
    if (!compositionHelper?._compositionPosition) return;
    clearComposing();
    textarea.removeEventListener("beforeinput", preventComposingBreak);
    textarea.removeEventListener("compositionupdate", markComposing);
    textarea.removeEventListener("compositionend", clearComposing);
    textarea.removeEventListener("blur", clearComposing, true);
    textarea.removeEventListener("blur", flushCommittedText, true);
  };
  if (!webkit || !webkitIme) return detachComposition;
  const { WebKitImeCore, normalizeImeText } = webkitIme;

  // 표준 composition 이벤트는 폴백 코어를 우회한다. xterm 조합기가
  // 지연 전송하는 문자열에도 같은 NBSP 보정을 적용한다. 조합기 전용
  // 서비스만 감싸므로 클립보드 paste와 터미널 응답은 원문을 유지한다.
  const compositionService = compositionHelper?._coreService;
  const compositionTrigger = compositionService?.triggerDataEvent;
  const normalizedCompositionService = compositionService && compositionTrigger
    ? Object.assign(Object.create(compositionService), {
      triggerDataEvent(data: string, wasUserInput?: boolean): void {
        compositionTrigger.call(compositionService, normalizeImeText(data), wasUserInput);
      },
    }) as NonNullable<XtermInternals["coreService"]>
    : undefined;
  if (compositionHelper && normalizedCompositionService) {
    compositionHelper._coreService = normalizedCompositionService;
  }
  const core = new WebKitImeCore();
  const imeToggle = options.imeToggle ?? defaultImeToggle();
  // 세션 계열을 코어에 알린다 — 이미 알려진 값으로 동기 시작하고, 조회(ime_state)
  // 가 끝나면 확정한다(첫 Shift+Space 전에 한국어 게이팅이 결정되게).
  core.setImeFamily(imeToggle.family());
  void imeToggle.refresh().then((state) => {
    if (state?.family) core.setImeFamily(state.family);
  });
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  // IME 진단 로그 — 마지막 400개 이벤트를 window.__imeEvents로 노출한다.
  // 재현 보고가 있을 때 웹 인스펙터에서 읽어 실 이벤트 순서를 확정한다.
  const imeEvents: string[] = [];
  const imeLogView = host.ownerDocument?.defaultView ??
    (typeof window === "undefined" ? undefined : window);
  if (imeLogView) {
    (imeLogView as unknown as { __imeEvents?: string[] }).__imeEvents = imeEvents;
  }
  // 개발 서버(vite HMR)가 붙어 있으면 트레이스를 파일로도 흘려보낸다 —
  // vite.config.ts의 iyagi-ime-trace 플러그인이 받는다(프로덕션엔 hot 없음).
  const hot = import.meta.hot;
  let traceQueue: string[] = [];
  let traceTimer: ReturnType<typeof setTimeout> | null = null;
  const note = (message: string): void => {
    const line = `${Math.round(performance.now())} ${message}`;
    imeEvents.push(line);
    if (imeEvents.length > 400) imeEvents.shift();
    if (!hot) return;
    traceQueue.push(line);
    if (traceTimer !== null) return;
    traceTimer = setTimeout(() => {
      traceTimer = null;
      const lines = traceQueue;
      traceQueue = [];
      hot.send("iyagi:ime-trace", { lines });
    }, 250);
  };
  let renderedPreedit = "";
  // 표준 compositionupdate~compositionend 구간에는 xterm 네이티브 조합기가
  // textarea와 composition view를 단독 소유한다. WebKit은 같은 attach에서도
  // 다음 입력부터 폴백 이벤트로 돌아갈 수 있으므로 영구 전환하지 않는다.
  let nativeCompositionActive = false;
  // 폴백 폰트의 한글 어드밴스는 2셀 격자보다 좁다(예: 0.865em vs 1.2em).
  // 조합 중인 글자도 두 셀에 맞춘다. 글꼴과 셀 너비가 같으면 이전 측정값을 쓴다.
  let spacingCache: { font: string; cellWidth: number; spacing: string } | null = null;
  const hangulLetterSpacing = (): string => {
    const cell = (internals as {
      _renderService?: { dimensions?: { css?: { cell?: { width: number } } } };
    })._renderService?.dimensions?.css?.cell;
    const options = (terminal as { options?: { fontFamily?: string; fontSize?: number } }).options;
    if (!cell || !options?.fontFamily) return "";
    const font = `${options.fontSize ?? 13}px ${options.fontFamily}`;
    if (spacingCache?.font === font && spacingCache.cellWidth === cell.width) return spacingCache.spacing;
    let spacing = "";
    try {
      const ctx = document.createElement("canvas").getContext("2d");
      if (ctx) {
        ctx.font = font;
        const advance = ctx.measureText("한").width;
        const want = cell.width * 2;
        if (advance > 0 && want > advance) spacing = `${want - advance}px`;
      }
    } catch {
      // 측정 실패 시 격자 보정 없이 동작한다.
    }
    spacingCache = { font, cellWidth: cell.width, spacing };
    return spacing;
  };
  // 조합 중 .xterm 루트에 .ime-composing을 부여/해제한다 — CSS가 그때만
  // 블록 캐럿을 감춰 투명 preedit 뒤로 커서가 비치지 않게 한다. (테스트의
  // FakeHost처럼 classList가 없으면 조용히 no-op.)
  const setComposingClass = (on: boolean): void => {
    const root = host.querySelector<HTMLElement>(".xterm");
    const cl = (root as { classList?: DOMTokenList } | null)?.classList;
    if (cl) cl.toggle("ime-composing", on);
  };
  const renderPreedit = (): void => {
    if (nativeCompositionActive) return;
    const helper = internals._compositionHelper;
    if (!helper?._compositionView) return;
    const text = core.pendingText;
    if (text === renderedPreedit) return;
    renderedPreedit = text;
    helper._isComposing = text.length > 0;
    helper._compositionView.textContent = text;
    if (text.length > 0) {
      helper._compositionView.style.letterSpacing = hangulLetterSpacing();
      helper._compositionView.classList.add("active");
      setComposingClass(true);
      helper.updateCompositionElements();
    } else {
      helper._compositionView.classList.remove("active");
      setComposingClass(false);
    }
  };
  // 확정된 조합 문자열을 hidden textarea에서 비운다 — 남겨두면 셸에서
  // Backspace/Alt+Backspace로 지운 과거 문자열이 다음 입력의 diff에 통째로
  // 잡혀 재전송된다. 다만 WebKit 폴백 IME는 확정 마커(값 불변 replacement)
  // 뒤에도 같은 textarea에 다음 음절을 계속 쌓는다 — 그 시점에 비우면
  // 진행 중 조합이 끊겨 자모가 샌다(안녕하세요 → 안ㄴㅕㅇ하세요). 그래서
  // 마커에서 즉시 비우지 않고 "예약(arm)"만 하고, 다음 이벤트가 조합
  // continuation이면 취소, 확정/실키/경계/유휴면 그때 실제로 비운다.
  // 확정된 조합 문자열을 hidden textarea에서 비운다 — 남겨두면 셸에서
  // 단어/줄 삭제(Alt/Cmd+Backspace, Ctrl+U/W)로 지운 과거 문자열이 다음
  // 입력의 diff에 통째로 잡혀 재전송된다. 조합 중(pendingText)이거나 이미
  // 빈 경우엔 건드리지 않는다. 반드시 apply(=emit) '이후'에만 호출한다 —
  // apply 전에 비우면 이번 입력이 담긴 textarea.value까지 지워져 스페이스·
  // 영문이 유실된다(스페이스 먹힘의 원인이었다).
  // NOTE: 예전에 확정 후 textarea.value를 ""로 비우던 clearSettledTextArea가
  // 있었으나 제거했다. WebKit IME는 확정 뒤에도 조합을 내부적으로 들고 있어,
  // textarea를 프로그램적으로 비우면 다음 Backspace에서 조합을 복원해 엉뚱한
  // 자모를 만들어냈다(안→안아, 하→하ㅎ, 스페이스 전체 유실). \x7f는 Codex
  // 등에서 정상 동작하므로, 비우지 않고 꼬리 diff(DEL+삽입)에 맡기면 분해·
  // 삭제가 깔끔하다. 줄 리셋은 CR/ETX/ESC의 resync에서만 한다(아래).
  const armSettle = (): void => {
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      note("settle-timer");
      apply(core.settle());
      renderPreedit();
      // NOTE: 여기서 textarea를 비우지 않는다. 2초 유휴 후 비우면 WebKit이
      // 아직 들고 있는 조합과 어긋나(shellValue/textarea 데스싱크) 이후
      // 스페이스·입력에서 대량 DEL/중복이 나올 수 있다. 확정 후 조합 리셋은
      // 커서 이동 키(방향키 등)에서만 한다(사용자의 명시적 "이동" 시점).
    }, core.settleDelayMs);
  };
  // 입력 소스 전환 홀드 창의 타이머 — 코어가 holdTimerMs로 (재)가동을 요청한다.
  // 만료되면 보류 키를 판정해 내보낸다(imeBridge.ts releaseHeldLatin).
  const armHold = (ms: number): void => {
    if (holdTimer !== null) clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      holdTimer = null;
      note("hold-timer");
      apply(core.releaseHeldLatin());
    }, ms);
  };
  const apply = (action: ImeAction, ev?: Event): void => {
    if (action.emit || action.block || action.preventDefault || action.resetKeyDownSeen || action.holdTimerMs) {
      note(
        `  -> ${action.emit !== undefined ? `emit=${JSON.stringify(action.emit)} ` : ""}${action.block ? "block " : ""}${action.preventDefault ? "preventDefault " : ""}${action.resetKeyDownSeen ? "resetKeyDownSeen " : ""}${action.scheduleSettle ? "scheduleSettle " : ""}${action.holdTimerMs ? `hold=${action.holdTimerMs}` : ""}`,
      );
    }
    if (action.resetKeyDownSeen) internals._keyDownSeen = false;
    if (action.emit) trigger(action.emit, true);
    if (action.block && ev) ev.stopPropagation();
    if (action.preventDefault && ev) ev.preventDefault();
    if (action.scheduleSettle) armSettle();
    if (action.holdTimerMs) armHold(action.holdTimerMs);
    if (action.textarea !== undefined) {
      note(`  -> textarea=${JSON.stringify(action.textarea)}`);
      textarea.value = action.textarea;
    }
    renderPreedit();
    // textarea 비우기는 이벤트 핸들러(onInput/onKeyDown/resync/settle-timer)가
    // 조합 continuation 여부를 보고 예약·취소·실행한다 — 여기서 즉시 비우면
    // 확정 마커 뒤에도 이어지는 조합이 끊긴다(자모 유출).
  };
  const onBeforeInput = (ev: Event): void => {
    const input = ev as InputEvent;
    note(`bi ${input.inputType} data=${JSON.stringify(input.data ?? null)}`);
    if (nativeCompositionActive || input.inputType.toLowerCase().includes("composition")) return;
    apply(core.beforeinput(input.inputType, textarea.value));
  };
  const onInput = (ev: Event): void => {
    const input = ev as InputEvent;
    note(
      `inp ${input.inputType} data=${JSON.stringify(input.data ?? null)} value=${JSON.stringify(textarea.value)}`,
    );
    if (nativeCompositionActive || input.inputType.toLowerCase().includes("composition")) return;
    apply(core.input(input.inputType, textarea.value, input.data ?? undefined), ev);
  };
  const onKeyDown = (ev: KeyboardEvent): void => {
    const key = typeof ev.key === "string" ? ev.key : undefined;
    note(
      `kd ${ev.keyCode} key=${JSON.stringify(ev.key)} composing=${ev.isComposing} shift=${ev.shiftKey} mod=${ev.ctrlKey || ev.altKey || ev.metaKey}`,
    );
    if (nativeCompositionActive) return;
    // Shift+Space 강제 전환(imeToggle.ts)은 코어보다 먼저 판정한다 — 이
    // capture 리스너는 수정키 없는 Space를 xterm보다 먼저 차단하므로(Space 단일
    // 소유, Shift는 수정키로 치지 않는다) xterm custom key handler에 둔 전환은
    // WebKit에서 영영 불리지 않았다(실기 트레이스: `kd 32 shift=true -> block` 뒤
    // 공백 전송). 소비되면 토글이 preventDefault로 공백 삽입·keypress를 막았고,
    // 코어가 보류 키·조합을 확정한 뒤(한국어 세션이면) 전환 직후 첫 키들을
    // 홀드 창으로 가른다.
    const toggled = imeToggle.handleKeydown(ev, terminal, (state) => {
      note(`ime-toggle ${JSON.stringify(state)}`);
      // CapsLock 풍선의 방향 추적을 OS가 알려 준 실제 상태로 맞춘다 — 그
      // 풍선의 추론은 한국어 전용이므로 한국어 계열에서만.
      if (!("error" in state) && state.family === "ko" && state.native !== null) {
        imeMode = state.native ? "ko" : "en";
      }
    });
    if (toggled) {
      note("ime-toggle-chord");
      core.setImeFamily(imeToggle.family());
      apply(core.inputSourceToggled());
      return;
    }
    if (isImeToggleChord(ev)) {
      // 진단: 전환이 꺼져 있어(설정 off, 또는 자동인데 CJK 입력 소스 없음·미판정)
      // Shift+Space가 보통 Space로 흘렀다 — 트레이스만 보고 원인을 가르게 남긴다.
      note(
        `ime-toggle-pass mode=${usePreferences.getState().imeToggle} available=${String(imeToggle.availability())}`,
      );
    }
    apply(core.keydown(ev.keyCode, ev.isComposing, ev.ctrlKey || ev.altKey || ev.metaKey, key), ev);
    // 아래 모드 추론·홀드 창 무장은 한국어 IME의 이벤트 짝(229=한글, 자모
    // keyup, CapsLock 한/영)을 가정한 기계다. zh/ja 세션에서는 미검증 가정을
    // 적용하지 않는다(07-korean-ime 서문 — 새 증상은 트레이스로 먼저 확정).
    // 계열 미상(null)은 한국어로 둬 한국어 전용 사용자의 동작을 그대로 유지한다.
    if (imeToggle.family() === null || imeToggle.family() === "ko") {
      if (ev.keyCode === 229 || isJamoKey(key)) {
        imeMode = "ko";
      } else if (ev.keyCode >= 65 && ev.keyCode <= 90 && key !== undefined && /^[A-Za-z]$/.test(key)) {
        // 알파벳 키가 229 없이 라틴 `key`로 오면 영문 모드다. 공백·숫자·
        // 기호는 한글 모드에서도 실제 keyCode로 오므로 판별에 쓰지 않는다.
        imeMode = "en";
      }
      if (ev.keyCode === 20) {
        // CapsLock = 한/영 전환. 풍선은 마지막으로 관찰된 모드의 반대로
        // (타이핑 관찰로 곧 보정된다). 전환 방향과 무관하게 입력 소스 홀드
        // 창을 연다 — 판정은 코어가 보류 키의 keyup(`key`가 라틴/자모)과 IME
        // 삽입으로 한다(docs/implementation/07-korean-ime.md §3-1).
        imeMode = imeMode === "ko" ? "en" : "ko";
        showModeBalloon(imeMode);
        apply(core.armInputSourceHold());
      } else if (ev.keyCode === 0 || key === "Unidentified") {
        // WebKit이 입력 소스 전환 직후 내는 잡음 keydown — 전환이 실제로
        // 일어났다는 신호이므로(메뉴바·단축키 전환 포함) 홀드 창을 (다시) 연다.
        apply(core.armInputSourceHold());
      }
    }
    // 커서 이동 키(PgUp/PgDn/End/Home/방향키) — 셸의 커서는 옮겨졌지만 WebKit
    // 한글 IME는 마지막 음절을 계속 "조합 가능"으로 들고 있어 다음 Backspace가
    // 삭제가 아니라 자소 분해(안→아)로 와 엉뚱한 자리(새 커서 앞)를 지운다.
    // textarea.value를 비우면 IME 내부 상태와 어긋나므로(불변식 4) 값은 두고
    // 선택 범위만 0→끝으로 흔든다 — WebKit은 선택이 바뀌면 입력 컨텍스트에
    // 마킹 폐기를 알려 IME가 새 음절부터 시작한다. 지원 안 되는 환경에서는
    // 아무 일도 일어나지 않는다(종전 동작 유지).
    if (ev.keyCode >= 33 && ev.keyCode <= 40 && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      nudgeImeSelection();
    }
    // xterm이 CR/ETX/ESC로 textarea를 비울 때만 재동기화 — 매 keydown마다
    // 하면 보류 중 조합을 파괴한다.
    if (ev.keyCode === 13 || ev.keyCode === 27 || (ev.ctrlKey && ev.keyCode === 67)) {
      setTimeout(() => {
        note(`resync value=${JSON.stringify(textarea.value)}`);
        core.resync(textarea.value);
        renderPreedit();
      }, 0);
    }
  };
  const nudgeImeSelection = (): void => {
    const ta = textarea as { value: string; setSelectionRange?: (a: number, b: number) => void };
    if (typeof ta.setSelectionRange !== "function") return;
    try {
      const end = ta.value.length;
      ta.setSelectionRange(0, 0);
      ta.setSelectionRange(end, end);
      note("nudge-selection");
    } catch {
      // 선택 범위를 못 바꾸는 상태(비활성 등)면 무시한다.
    }
  };
  const onKeyUp = (ev: KeyboardEvent): void => {
    note(`ku ${ev.keyCode} key=${JSON.stringify(ev.key)}`);
    if (nativeCompositionActive) return;
    apply(core.keyup(ev.keyCode, typeof ev.key === "string" ? ev.key : undefined));
  };
  const isJamoKey = (key: string | undefined): boolean =>
    typeof key === "string" && key.length === 1 && key >= "ㄱ" && key <= "ㅣ";
  // compositionstart/end는 기록하고, update는 아래에서 네이티브 경로를
  // 확정하는 신호로도 사용한다.
  const onCompositionLog = (ev: Event): void => {
    note(`${ev.type} data=${JSON.stringify((ev as CompositionEvent).data ?? null)} value=${JSON.stringify(textarea.value)}`);
  };
  // xterm 6.0은 A–Z 대문자를 keydown이 아닌 keypress에서 보낸다(macOS IME
  // HACK). 자체 전송한 키·홀드 키의 keypress만 core가 판정해 차단한다.
  const onKeyPress = (ev: KeyboardEvent): void => {
    note(`kp ${ev.keyCode} key=${JSON.stringify(ev.key)}`);
    if (nativeCompositionActive) return;
    if (core.keypress(ev.keyCode).block) ev.stopPropagation();
  };

  // 한/영(CapsLock) 전환 풍선 — macOS의 시스템 HUD는 포커스된 네이티브
  // 입력의 캐럿 위치로 뜨는데, WKWebView의 숨은 textarea는 그 위치를
  // 제대로 노출하지 않아 우리 앱에는 오지 않는다. 앱이 직접 그린다:
  // 관찰된 입력 흐름(229=한글, 실제 라틴 키=영문)으로 마지막 모드를
  // 추적하고, CapsLock이 그 모드를 뒤집는다고 간주해 캐럿 옆에 띄운다.
  let imeMode: "ko" | "en" | null = null;
  const showModeBalloon = (mode: "ko" | "en"): void => {
    const helper = internals._compositionHelper;
    const parent = helper?._compositionView?.parentElement;
    const dims = (
      internals as { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } }
    )._renderService?.dimensions?.css;
    const buffer = (terminal as { buffer?: { active?: { cursorX: number; cursorY: number } } }).buffer?.active;
    if (!parent || !dims?.cell || !buffer) return;
    parent.querySelector(".ime-mode-balloon")?.remove();
    const balloon = document.createElement("div");
    balloon.className = `ime-mode-balloon ime-mode-${mode}`;
    balloon.textContent = mode === "ko" ? "한" : "영";
    balloon.style.left = `${Math.max(buffer.cursorX * dims.cell.width - 4, 0)}px`;
    balloon.style.top = `${buffer.cursorY * dims.cell.height}px`;
    balloon.addEventListener("animationend", () => balloon.remove());
    parent.appendChild(balloon);
  };
  const onCompositionStart = (ev: Event): void => {
    onCompositionLog(ev);
    if (nativeCompositionActive) return;
    // 보류분을 마저 확정한다(물러나지 않는다 — imeBridge.ts 참조).
    apply(core.compositionstart());
    renderedPreedit = "";
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };
  const onCompositionUpdate = (ev: Event): void => {
    onCompositionLog(ev);
    if (nativeCompositionActive) return;
    nativeCompositionActive = true;
    note("native-composition");
    renderedPreedit = "";
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    // 현재 textarea는 이제 xterm 네이티브 조합기의 소유다. 폴백의 로컬
    // diff만 맞춰 두고 DOM이나 xterm 이벤트 상태에는 손대지 않는다.
    core.resync(textarea.value);
  };
  const onCompositionEnd = (ev: Event): void => {
    onCompositionLog(ev);
    if (!nativeCompositionActive) return;
    // compositionend 시점에는 textarea에 최종 문자열이 들어 있다. 다음
    // 입력이 폴백 형태로 바뀌어도 누적 접두사를 다시 보내지 않게 기준점을
    // 맞춘 뒤 폴백을 재활성화한다. DOM 값은 xterm의 지연 전송이 읽어야 한다.
    core.resync(textarea.value);
    renderedPreedit = "";
    nativeCompositionActive = false;
  };
  // xterm은 textarea blur에서 value를 비운다(_handleTextAreaBlur — 클릭·다른
  // 패널·창 전환). 코어가 모른 채 다음 입력을 옛 shellValue와 diff하면 그
  // 길이만큼 DEL이 나가 xterm이 보낸 라틴까지 지운다(ccd + 스페이스 → DEL×5).
  // blur는 capture라 xterm 리스너보다 먼저 온다: 보류 조합을 먼저 내보내고,
  // xterm이 비운 뒤(다음 태스크) 기준점을 재동기화한다. 코어의 beforeinput
  // 자가 복구(rebase)는 이 리스너가 못 본 비우기에 대한 안전망이다.
  const onBlur = (): void => {
    if (nativeCompositionActive) return;
    note("blur");
    apply(core.settle());
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    setTimeout(() => {
      note(`resync(blur) value=${JSON.stringify(textarea.value)}`);
      core.resync(textarea.value);
      renderPreedit();
    }, 0);
  };
  // 앱 시작 직후에는 WebKit이 한글 입력 소스의 키를 IME에 넘기지 않는 구간이
  // 있다(실기: 자모 keydown 우회·라틴 keydown 뒤 늦은 IME 삽입). 부착 시점에
  // 홀드 창을 열어 첫 키들을 keyup 판정으로 가른다 — 영문이면 첫 키 누름
  // 시간만큼만 지연되고, 한글이면 자모로 복원된다. zh/ja 세션(이미 알려진)은
  // 판정 신호가 한국어 전용이므로 무장하지 않는다.
  if (imeToggle.family() === null || imeToggle.family() === "ko") {
    apply(core.armInputSourceHold());
  }
  host.addEventListener("beforeinput", onBeforeInput, true);
  host.addEventListener("input", onInput, true);
  host.addEventListener("keydown", onKeyDown, true);
  host.addEventListener("keyup", onKeyUp, true);
  host.addEventListener("keypress", onKeyPress, true);
  host.addEventListener("compositionstart", onCompositionStart, true);
  host.addEventListener("compositionupdate", onCompositionUpdate, true);
  host.addEventListener("compositionend", onCompositionEnd, true);
  host.addEventListener("blur", onBlur, true);
  return () => {
    detachComposition();
    if (compositionHelper && compositionHelper._coreService === normalizedCompositionService) {
      compositionHelper._coreService = compositionService;
    }
    if (settleTimer !== null) clearTimeout(settleTimer);
    if (holdTimer !== null) clearTimeout(holdTimer);
    if (traceTimer !== null) {
      clearTimeout(traceTimer);
      traceTimer = null;
    }
    traceQueue = [];
    // 전역 진단 포인터가 이 터미널의 로그를 가리키면 끊는다 — 안 그러면
    // 폐기된 xterm의 클로저 묶음이 window를 통해 계속 살아 있다.
    const view = imeLogView as unknown as { __imeEvents?: string[] } | undefined;
    if (view && view.__imeEvents === imeEvents) delete view.__imeEvents;
    const helper = internals._compositionHelper;
    if (helper?._compositionView) {
      helper._isComposing = false;
      helper._compositionView.textContent = "";
      helper._compositionView.classList.remove("active");
    }
    setComposingClass(false); // 조합 중 캐럿 숨김 클래스 정리
    host.removeEventListener("beforeinput", onBeforeInput, true);
    host.removeEventListener("input", onInput, true);
    host.removeEventListener("keydown", onKeyDown, true);
    host.removeEventListener("keyup", onKeyUp, true);
    host.removeEventListener("keypress", onKeyPress, true);
    host.removeEventListener("compositionstart", onCompositionStart, true);
    host.removeEventListener("compositionupdate", onCompositionUpdate, true);
    host.removeEventListener("compositionend", onCompositionEnd, true);
    host.removeEventListener("blur", onBlur, true);
  };
}

/** OSC 0/2(동적 제목)·OSC 7(cwd)로 컨트롤러에 보고할 내용. */
export interface TerminalReportingHandlers {
  onTitle?(title: string): void;
  /**
   * 동적 제목이 빈 문자열로 설정되었다 — 그 프로그램이 화면을 떠났다(mcode는
   * 종료·일시 중단 때 제목을 비운다). 제목 값 자체는 건드리지 않고 신호만 준다.
   */
  onTitleCleared?(): void;
  onCwd?(cwd: string): void;
}

/**
 * 동적 제목(OSC 0/2)과 cwd(OSC 7) 보고를 등록한다. attach마다 다시 불리지만
 * 처리기는 터미널마다 한 번만 건다 — 걸 때마다 새 처리기를 더하면 파서의 OSC
 * 0/2/7 목록이 attach 횟수만큼 자라고(재부착은 같은 view·같은 xterm 인스턴스로
 * 일어난다), 제목·cwd 시퀀스마다 그 처리기 전부가 payload를 모은다. 쓰이지 않는
 * 옛 처리기는 터미널이 사는 동안 남는다 — terminalAttention.ts와 같은 가드다.
 * 다시 부르면 처리기를 늘리지 않고 보고 대상만 최신 것으로 바꾼다.
 */
const reportingTargets = new WeakMap<object, TerminalReportingHandlers>();

export function registerTerminalReporting(terminal: unknown, handlers: TerminalReportingHandlers): void {
  const term = terminal as {
    parser?: { registerOscHandler(code: number, handler: (data: string) => boolean): void };
  } | null;
  if (!term || typeof term !== "object" || !term.parser) return;
  const bound = reportingTargets.has(term);
  reportingTargets.set(term, handlers);
  if (bound) return;
  const handleTitle = (data: string): boolean => {
    const current = reportingTargets.get(term);
    const title = sanitizeOscTitle(data);
    if (title) current?.onTitle?.(title);
    else current?.onTitleCleared?.();
    return true; // swallow — 기본 동작 없음
  };
  term.parser.registerOscHandler(0, handleTitle);
  term.parser.registerOscHandler(2, handleTitle);
  term.parser.registerOscHandler(7, (data) => {
    const cwd = cwdFromOsc7(data);
    if (cwd) reportingTargets.get(term)?.onCwd?.(cwd);
    return true;
  });
}

/** DOM 렌더러가 먼저 그린다. GPU를 사용할 수 있는 창에서만 패치된 애드온을 가져온다. */
export const loadWebglRenderer: NonNullable<RegistryDeps["loadRenderer"]> = async () => {
  if (typeof document === "undefined" || typeof WebGL2RenderingContext === "undefined") return null;
  return (await import("./webglRenderer")).createWebglRenderer;
};

/** Browser ResizeObserver wiring for the registry. */
export const browserResizeObserverFactory: NonNullable<RegistryDeps["createResizeObserver"]> = (callback) =>
  typeof ResizeObserver !== "undefined"
    ? new ResizeObserver(() => callback())
    : { observe: () => undefined, unobserve: () => undefined, disconnect: () => undefined };

/**
 * 마우스 아래 링크를 기억하고(오른쪽 클릭 메뉴의 근거) 실제로 열릴 주소를 툴팁으로 보인다. OSC 8 링크는 보이는 글
 * ("PR #12")과 주소가 달라도 누르면 바로 열리므로 누르기 전에 갈 곳을 볼 수 있어야 한다. 툴팁은 여는 쪽(openExternal)과
 * 같은 정규화 결과라, 국제화 도메인은 punycode로·한글 경로는 퍼센트 인코딩으로 보인다.
 */
export function showHoveredLink(
  term: { element?: Pick<HTMLElement, "setAttribute" | "removeAttribute"> },
  url: string | null,
): void {
  setHoveredLink(term, url);
  const target = url === null ? null : sanitizeUrl(url);
  if (target) term.element?.setAttribute("title", target);
  else term.element?.removeAttribute("title");
}

/** 줄바꿈으로 이어 붙여 보는 화면 줄의 상한(앞뒤 각각). */
const MAX_WRAPPED_ROWS = 64;

function makeUrlLinkProvider(term: ITerminal): ILinkProvider {
  return {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void) {
      try {
        const buffer = term.buffer.active;
        // 터미널이 자동 줄바꿈한 줄(isWrapped)은 앞 줄에 이어 한 줄로 본다 — 예전에는 화면 한 줄만 봐서, 폭을 넘는
        // 긴 URL(`codex login`·OAuth 주소 등)이 첫 줄에서 잘린 주소로 열리고 다음 줄은 링크도 아니었다.
        // shortcut: 앞뒤 MAX_WRAPPED_ROWS 줄까지만 잇는다 — 그보다 긴 한 줄짜리 URL이 보이면 늘린다.
        // Link positions are 1-based. getLine takes a 0-based buffer row.
        const row = bufferLineNumber - 1;
        let first = row;
        while (first > 0 && row - first < MAX_WRAPPED_ROWS && buffer.getLine(first)?.isWrapped) first--;
        let last = row;
        while (last - row < MAX_WRAPPED_ROWS && buffer.getLine(last + 1)?.isWrapped) last++;
        // 글(빈 칸은 공백, 넓은 글자의 뒤 칸은 없음 — translateToString과 같다)과 UTF-16 단위마다의 칸.
        const cell = buffer.getNullCell();
        let text = "";
        const cells: Array<{ x: number; y: number; width: number }> = [];
        for (let y = first; y <= last; y++) {
          const line = buffer.getLine(y);
          if (!line) break;
          // 다음 줄로 이어지는 줄 끝의 빈 칸(글자 없음)은 넓은 글자가 한 칸에 들어가지 못하고 넘어가며 남긴 자리다 —
          // 글에 넣으면 URL이 거기서 끊긴다. 진짜 공백(" ")은 그대로 둔다.
          let end = line.length;
          while (y < last && end > 0 && line.getCell(end - 1, cell)?.getChars() === "") end--;
          for (let x = 0; x < end; x++) {
            line.getCell(x, cell);
            const width = cell.getWidth();
            if (width === 0) continue;
            const chars = cell.getChars() || " ";
            text += chars;
            for (let i = 0; i < chars.length; i++) cells.push({ x, y, width });
          }
        }
        const matches = findUrls(text.trimEnd()).filter(({ start, end }) => cells[start]!.y <= row && row <= cells[end - 1]!.y);
        if (matches.length === 0) {
          callback(undefined);
          return;
        }
        const links = matches.map(({ start, end, url }) => ({
          range: {
            start: { x: cells[start]!.x + 1, y: cells[start]!.y + 1 },
            end: { x: cells[end - 1]!.x + cells[end - 1]!.width, y: cells[end - 1]!.y + 1 },
          },
          text: url,
          activate: (_event: unknown, text: string) => {
            void openExternal(text);
          },
          hover: (_event: unknown, text: string) => {
            term.element?.style.setProperty("cursor", "pointer");
            // 오른쪽 클릭 메뉴가 "링크 열기·링크 주소 복사"를 보일 근거.
            showHoveredLink(term, text);
          },
          leave: () => {
            term.element?.style.removeProperty("cursor");
            showHoveredLink(term, null);
          },
        }));
        callback(links);
      } catch {
        callback(undefined);
      }
    },
  };
}
