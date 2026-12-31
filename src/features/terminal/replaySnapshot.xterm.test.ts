/**
 * 실제 xterm과 SerializeAddon으로 본 화면 스냅샷. 제품의 직렬화(serializeTerminalState)가 만든 글이
 * 저장소(IndexedDB)를 거쳐 다음 실행의 복원(pipeline)으로 들어갔을 때 화면과 "뒤이은 출력의 해석"이
 * 그대로인가. 다른 스냅샷 시험은 직렬화를 가짜("[screen]", 쓴 글 전체)로 바꿔 이 부분을 지나지 않는다.
 *
 * 기준은 둘이다: 스냅샷을 뜬 순간의 원래 터미널, 그리고 같은 출력을 처음부터 다 받은 터미널.
 * 저장소는 실제 저장소(메모리 엔진)이고 터미널은 제품의 공장이 만든다. 실제 앱도 키체인도 쓰지 않는다.
 */

import { SerializeAddon } from "@xterm/addon-serialize";
import type { Terminal } from "@xterm/xterm";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import { bytesToBase64 } from "../daemon/base64";
import { SessionPipeline } from "./pipeline";
import { createIndexedDbSnapshotStore, type ReplaySnapshot } from "./replaySnapshot";
import { createDefaultTerminalFactory, serializeTerminalState } from "./xtermSetup";

const ESC = "\x1b";
const COLS = 20;
const ROWS = 6;
type Chunk = string | Uint8Array;

/* eslint-disable @typescript-eslint/no-explicit-any -- 여백·저장된 커서 등은 xterm 내부에만 있다(제품의 직렬화도 같은 곳을 읽는다). */

/** 사용자가 볼 수 있거나 뒤이은 출력의 해석을 바꾸는 터미널 상태 전부. */
function stateOf(terminal: Terminal) {
  const core = (terminal as any)._core;
  const cell = terminal.buffer.active.getNullCell();
  const rows = (buffer: Terminal["buffer"]["active"]): string[] => {
    const out: string[] = [];
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y)!;
      let cells = "";
      for (let x = 0; x < line.length; x++) {
        line.getCell(x, cell);
        if (cell.isAttributeDefault() && cell.getChars() === "") continue;
        const flags = [cell.isBold(), cell.isItalic(), cell.isDim(), cell.isUnderline(), cell.isBlink(), cell.isInverse(),
          cell.isInvisible(), cell.isStrikethrough(), cell.isOverline()].map((on) => (on ? 1 : 0)).join("");
        const extended = (cell as any).hasExtendedAttrs?.() ? (cell as any).extended : null;
        const look = `${cell.getFgColorMode()}.${cell.getFgColor()}/${cell.getBgColorMode()}.${cell.getBgColor()}/${flags}`
          + `/${extended?.underlineStyle ?? 0}.${extended?.underlineColor ?? 0}${extended?.urlId ? ".link" : ""}`;
        if (look !== "0.-1/0.-1/000000000/0.0") cells += ` ${x}:${look}`;
      }
      out.push(`${line.isWrapped ? "↩" : " "}${line.translateToString(true)}|${cells}`);
    }
    return out;
  };
  // 글자 모양은 뜻으로 견준다: xterm은 색 방식을 바꾼 뒤에도 내부 숫자에 앞의 색 비트를 남긴다.
  const pen = (attr: any): string => `${attr.getFgColorMode()}.${attr.getFgColor()}/${attr.getBgColorMode()}.${attr.getBgColor()}/`
    + [attr.isBold(), attr.isItalic(), attr.isDim(), attr.isUnderline(), attr.isBlink(), attr.isInverse(), attr.isInvisible(),
      attr.isStrikethrough(), attr.isOverline()].map((on) => (on ? 1 : 0)).join("");
  const active = terminal.buffer.active;
  const internal = core.buffer;
  const charsets = core._charsetService;
  return {
    grid: `${terminal.cols}x${terminal.rows}`,
    screen: active.type,
    cursor: `${active.cursorX},${active.cursorY}`,
    scrolledOff: active.baseY,
    normal: rows(terminal.buffer.normal),
    alternate: rows(terminal.buffer.alternate),
    modes: { ...terminal.modes },
    cursorHidden: core.coreService.isCursorHidden,
    mouseEncoding: core.coreMouseService.activeEncoding,
    pen: pen(core._inputHandler._curAttrData),
    margins: `${internal.scrollTop}-${internal.scrollBottom}`,
    // 줄 끝에서 저장한 커서(x = cols)는 되돌릴 때 마지막 칸으로 온다: 같은 자리다.
    savedCursor: `${Math.min(internal.savedX, terminal.cols - 1)},${Math.max(internal.savedY - internal.ybase, 0)} ${pen(internal.savedCurAttrData)}`,
    // 격자 밖의 탭 위치는 터미널을 만든 폭의 흔적이라 견주지 않는다.
    tabStops: Object.keys(internal.tabs).map(Number).filter((x) => internal.tabs[x] && x < terminal.cols).join(","),
    // 지금 쓰이는 자리(glevel)는 실제로 쓰이는 집합으로 본다: xterm의 DECRC 뒤에는 지정표와 어긋날 수 있다.
    lineDrawing: `${[0, 1, 2, 3].map((g) => ((g === charsets.glevel ? charsets.charset : charsets._charsets[g]) ? `G${g}` : "")).join("")}@${charsets.glevel}`,
  };
}
type TerminalState = ReturnType<typeof stateOf>;

/** 두 상태에서 다른 항목의 이름. */
function differing(a: TerminalState, b: TerminalState): string[] {
  return (Object.keys(a) as (keyof TerminalState)[]).filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}

const opened: Array<{ terminal: Terminal; pipeline: SessionPipeline }> = [];
afterEach(() => {
  for (const { terminal, pipeline } of opened.splice(0)) {
    pipeline.dispose();
    terminal.dispose();
  }
});

/**
 * 한 번의 실행에서 한 터미널: 제품의 공장이 만든 xterm과 실제 pipeline. `snapshot`을 주면 다음 실행의
 * 복원이다 — 터미널은 공장 기본 격자(80×24)로 시작해 스냅샷의 격자로 맞춰진다.
 */
async function openTerminal(journal: Chunk[], snapshot: ReplaySnapshot | null = null) {
  const factory = createDefaultTerminalFactory();
  await factory.prepare?.();
  const terminal = factory() as unknown as Terminal;
  if (!snapshot) {
    terminal.resize(COLS, ROWS);
    // 줄인 뒤 처음 쓰는 대체 화면은 줄이기 전의 줄 수만큼 스크롤백을 가진다(xterm). 복원 경로처럼 reset으로 없앤다.
    terminal.reset();
  }
  const attaches: Array<{ resume_from_seq?: string }> = [];
  const client = {
    // 데몬은 스냅샷 바로 다음 레코드부터 재생하겠다고 답한다(재생할 것은 없다: 뒤 레코드는 live로 온다).
    sessionAttach: async (params: { resume_from_seq?: string }) => {
      attaches.push(params);
      const from = Number(params.resume_from_seq ?? 1);
      return { epoch: "epoch", replay_from_seq: String(from), last_seq: String(from - 1), cols: COLS, rows: ROWS };
    },
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  const pipeline = new SessionPipeline({
    client: client as never, terminal: terminal as never, sessionId: "session", viewId: "view", outputCoalesceMs: 0,
  });
  opened.push({ terminal, pipeline });
  await pipeline.attach(false, snapshot);
  const settled = () => vi.waitFor(() => expect(pipeline.snapshotSeq).not.toBeNull(), { timeout: 5000, interval: 5 });
  if (snapshot) await settled();
  return {
    terminal,
    pipeline,
    attaches,
    /** 저널의 `from`..`to`번 레코드가 도착해 화면에 반영된다. */
    deliver: async (from: number, to: number) => {
      for (let seq = from; seq <= to; seq++) {
        const chunk = journal[seq - 1];
        const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
        pipeline.handleOutput({
          session_id: "session", epoch: "epoch", seq: String(seq), kind: "output",
          data_b64: bytesToBase64(bytes), raw_len: bytes.length,
        });
      }
      if (to < from) return;
      await vi.waitFor(() => expect(Number(pipeline.ackedThrough)).toBe(to), { timeout: 5000, interval: 5 });
      await settled();
    },
  };
}

/**
 * `before`를 받은 터미널을 스냅샷으로 떠 저장소에 넣고, 다음 실행이 저장소에서 읽어 복원한 뒤 `after`를
 * 받는다. 돌려주는 것은 스냅샷 순간(원래 터미널과 복원한 터미널)과 `after` 뒤(복원한 터미널과 전부 재생한
 * 터미널)의 상태다.
 */
async function throughSnapshot(before: Chunk[], after: Chunk[] = []) {
  const journal = [...before, ...after];
  const original = await openTerminal(journal);
  await original.deliver(1, before.length);
  const serialized = serializeTerminalState(original.terminal);
  if (!serialized) throw new Error("the terminal could not be serialized");
  const seq = Number(original.pipeline.snapshotSeq);

  const disk = new IDBFactory();
  await createIndexedDbSnapshotStore(disk).save({
    sessionId: "session", seq, ...serialized, clearMark: 0, terminalTitle: null, mcodeStatus: null, historyRebuilder: false, savedAt: 1,
  });
  const snapshot = await createIndexedDbSnapshotStore(disk).load("session");
  // 저장소는 직렬화한 글을 한 글자도 바꾸지 않는다.
  expect(snapshot).toMatchObject({ seq, cols: COLS, rows: ROWS, data: serialized.data });

  const restored = await openTerminal(journal, snapshot);
  expect(restored.attaches[0].resume_from_seq).toBe(String(seq + 1));
  const atSnapshot = { original: stateOf(original.terminal), restored: stateOf(restored.terminal) };
  await restored.deliver(before.length + 1, journal.length);
  const replayed = await openTerminal(journal);
  await replayed.deliver(1, journal.length);
  return {
    data: serialized.data,
    original: original.terminal,
    atSnapshot,
    afterTail: { replayed: stateOf(replayed.terminal), restored: stateOf(restored.terminal) },
  };
}

const lines = (count: number, text: (n: number) => string): string[] => Array.from({ length: count }, (_, n) => text(n));

/** SerializeAddon이 그대로 옮기는 화면: 제품이 덧붙이는 것은 커서 위치 하나다. */
const PLAIN: Record<string, { before: Chunk[]; after: Chunk[] }> = {
  "색·굵기·전각 글자·이모지와 화면을 넘긴 스크롤백": {
    before: [`${ESC}[1;31mred bold${ESC}[0m normal\r\n`, "한글 출력 ✓ 🙂 done\r\n",
      ...lines(12, (n) => `line ${n} ${ESC}[38;5;${n + 20}mc${ESC}[48;2;10;20;30mt${ESC}[0m\r\n`), "prompt> "],
    after: ["ls\r\n", "file-a  file-b\r\nprompt> "],
  },
  "쓰는 중인, 줄을 넘긴 긴 줄": { before: ["0123456789abcdefghijABCDEFGH"], after: ["IJKL\r\nnext"] },
  "커서가 내용 위에 있고 상대 이동으로 다시 그리는 화면": {
    before: ["frame 1 line a\r\nframe 1 line b\r\nframe 1 line c\r\nstatus", `${ESC}[2A\r`],
    after: [`${ESC}[2Kframe 2 line b${ESC}[1B\r${ESC}[2Kframe 2 line c`],
  },
  "붙여넣기 괄호·커서 키·키패드·포커스 보고·마우스(SGR)·숨긴 커서": {
    before: [`${ESC}[?2004h${ESC}[?1h${ESC}[?1004h${ESC}[?1003h${ESC}[?1006h${ESC}[?25l${ESC}=tui`],
    after: [`${ESC}[?1003l${ESC}[?25h`],
  },
  "켜 둔 채 멈춘 글자 색과 굵기": { before: [`start ${ESC}[32;1;4m`], after: ["green bold underlined", `${ESC}[0m plain`] },
  "배경색으로 지운 줄": { before: [`${ESC}[41m${ESC}[K red row${ESC}[0m\r\n${ESC}[44m${ESC}[2K${ESC}[0m\r\nx`], after: ["y"] },
  "취소선·윗줄·흐림·기울임·반전": {
    before: [`${ESC}[9mstrike${ESC}[0m ${ESC}[53mover${ESC}[0m ${ESC}[2mdim${ESC}[0m\r\n${ESC}[3mit${ESC}[0m ${ESC}[7minv${ESC}[0m ${ESC}[4mun${ESC}[0m`],
    after: ["\r\nend"],
  },
  "삽입 모드": { before: [`hello world${ESC}[4h${ESC}[1;1H`], after: ["XY"] },
  "줄 끝에 걸린 전각 글자와 결합 문자": { before: [`${"a".repeat(COLS - 1)}한`, "e\u0301 \u1112\u1161\u11ab 👨‍👩‍👧 x"], after: ["!"] },
  "내용에서 멀리 있는 커서": { before: [`top${ESC}[5;15H`], after: ["here"] },
  "스크롤백이 쌓인 뒤 화면 가운데로 옮긴 커서": {
    before: [...lines(15, (n) => `s${n}\r\n`), `${ESC}[2;3H`],
    after: ["MID", `${ESC}[6;1Hlast row`],
  },
};

/** SerializeAddon이 옮기지 않거나 틀리게 옮겨 제품이 바로잡는 상태. 대부분 화면에는 보이지 않고, 뒤이은 출력에서 드러난다. */
const INTERPRETATION: Record<string, { before: Chunk[]; after: Chunk[] }> = {
  "대체 화면과 그 아래의 일반 화면": {
    before: ["shell line 1\r\nshell line 2\r\n$ vim",
      `${ESC}[?1049h${ESC}[2J${ESC}[H~ file${ESC}[3;5Hcursor here${ESC}[6;1H${ESC}[7m-- INSERT --${ESC}[0m${ESC}[3;8H`],
    after: ["typed", `${ESC}[?1049l`, "\r\n$ "],
  },
  "대체 화면에 켜 둔 채 멈춘 반전: 꾸밈없는 칸과 프로그램이 끝난 뒤의 셸": {
    before: [`shell${ESC}[?1049h${ESC}[2J${ESC}[Hfirst row plain${ESC}[3;1H${ESC}[7mINV`],
    after: ["erse", `${ESC}[0m${ESC}[?1049l after`],
  },
  "대체 화면에 켜 둔 채 멈춘 배경색: 빈 칸": {
    before: [`shell${ESC}[?1049h${ESC}[2J${ESC}[2;3Hplain${ESC}[4;1H${ESC}[44;33mblue`],
    after: [`${ESC}[0m${ESC}[6;1Hlast`, `${ESC}[?1049l after`],
  },
  "색을 켠 채 들어간 대체 화면: 나올 때 그 색으로 돌아온다": {
    before: [`${ESC}[32mgreen${ESC}[?1049h${ESC}[2J${ESC}[0m${ESC}[Hplain`],
    after: [`${ESC}[?1049l after`, `${ESC}[0m plain`],
  },
  "흐린 글자 바로 뒤의 굵은 글자, 굵은 글자 바로 뒤의 흐린 글자": {
    before: [`${ESC}[2m12:00:01 ${ESC}[22;1mINFO${ESC}[0m ready\r\n`, `${ESC}[1mbold ${ESC}[22;2mdim${ESC}[0m\r\n`],
    after: [`${ESC}[2mdim${ESC}[22;1mbold`],
  },
  "굵고 흐린 낱말을 품은 흐린 줄과 굵은 줄, 굵고 흐린 채 멈춘 글자 모양": {
    before: [`${ESC}[2mdim ${ESC}[1mboth${ESC}[22;2m dim${ESC}[0m\r\n`, `${ESC}[1mbold ${ESC}[2mboth${ESC}[22;1m bold${ESC}[0m\r\n`,
      // 색의 성분(22, 1, 2)은 꾸밈 코드가 아니다.
      `${ESC}[38;5;22;48;2;1;2;22m${ESC}[1mb${ESC}[2mboth${ESC}[22;1mb${ESC}[2m`],
    after: ["more", `${ESC}[22;2mdim`],
  },
  "대체 화면: 배경색으로 지운 화면의, 마지막 글자 아래 빈 줄": {
    before: [`shell${ESC}[?1049h${ESC}[48;5;24m${ESC}[2J${ESC}[2;3Htitle${ESC}[0m`],
    after: [`${ESC}[5;1Hlower`, `${ESC}[?1049l after`],
  },
  "일반 화면: 배경색으로 지운 화면의, 마지막 글자 아래 빈 줄": {
    before: [`${ESC}[44m${ESC}[2J${ESC}[Hmenu${ESC}[3;1H${ESC}[41m${ESC}[K${ESC}[0m`],
    after: ["x", "\r\n\r\n\r\n\r\nscrolls"],
  },
  "마우스 보고를 켜기 전에 골라 둔 SGR 인코딩": { before: [`${ESC}[?1006hready`], after: [`${ESC}[?1000h`] },
  "스크롤 영역: 아래 한 줄을 상태줄로 남겨 둔 화면": {
    before: ["r1\r\nr2\r\nr3\r\nr4\r\nr5\r\nstatus bar", `${ESC}[1;5r${ESC}[5;1H`],
    after: ["\r\nnew a\r\nnew b"],
  },
  "스크롤 영역: 위쪽에 줄을 끼워 넣는 화면": {
    before: ["h1\r\nh2\r\nview a\r\nview b", `${ESC}[1;2r${ESC}[2;1H`],
    after: ["\r\nh3", `${ESC}[r${ESC}[4;7H!`],
  },
  "스크롤 영역 안의 원점 모드": {
    before: ["a\r\nb\r\nc\r\nd\r\ne\r\nf", `${ESC}[2;4r${ESC}[?6h${ESC}[2;3H`],
    after: [`Q${ESC}[1;1HR`],
  },
  "원점 모드만 켠 화면의 커서": { before: [`a\r\nb\r\nc${ESC}[?6h${ESC}[3;4H`], after: ["Q"] },
  "저장해 둔 커서로 돌아가는 진행 표시": {
    before: [`abc${ESC}[1;3;4;38;2;10;20;30;48;5;120m${ESC}7${ESC}[0m\r\n\r\nelsewhere`],
    after: [`${ESC}8X`, `${ESC}8Y`],
  },
  "스크롤백으로 밀려난 자리에 저장해 둔 커서": {
    before: [`ab${ESC}[92;103;7;9;53m${ESC}7${ESC}[0m`, ...lines(9, (n) => `\r\nrow ${n}`)],
    after: [`${ESC}8X`],
  },
  "꽉 찬 아래 줄(상태줄)을 두고 위쪽 프롬프트에 있는 커서": {
    before: [`prompt$ ${ESC}[6;1H${ESC}[7m${"=".repeat(COLS)}${ESC}[0m${ESC}[1;9H`],
    after: ["ls", "\r\nout"],
  },
  "지워진 줄 다음에, 줄바꿈 표시가 남은 줄": {
    before: ["abcdefghijklmnopqrstUVWXY", `${ESC}[1;1H${ESC}[2K${ESC}[3;1H`],
    after: ["z"],
  },
  "자동 줄바꿈을 끈 줄 끝": { before: [`${ESC}[?7l${"w".repeat(COLS + 5)}`], after: ["Z\r\nnext"] },
  "자동 줄바꿈을 끈 줄 끝에서, 줄바꿈을 다시 켜는 출력": { before: [`${ESC}[?7l${"w".repeat(COLS + 5)}`], after: [`${ESC}[?7hZ`] },
  "마지막 줄을 꽉 채워 줄바꿈을 미뤄 둔 커서": { before: ["a\r\n", "y".repeat(COLS)], after: ["Z"] },
  "스크롤백이 쌓인 뒤 화면 가운데에 저장해 둔 커서": {
    before: [...lines(9, (n) => `row ${n}\r\n`), `${ESC}[3;5H${ESC}7${ESC}[6;1H`],
    after: [`${ESC}8X`],
  },
  "원점 모드에서, 스크롤 영역 밖에 저장해 둔 커서": {
    before: ["a\r\nb\r\nc\r\nd\r\ne\r\nf", `${ESC}[1;3H${ESC}7${ESC}[3;5r${ESC}[?6h${ESC}[2;2H`],
    after: [`Q${ESC}8R`],
  },
  "줄 끝에서 미뤄 둔 줄바꿈과 그 아래의 내용": {
    before: ["top\r\nmid\r\nbottom", `${ESC}[1;1H${ESC}[1;44m${"x".repeat(COLS)}${ESC}[0m`],
    after: ["Y", "Z"],
  },
  "대체 화면에서, 전각 글자로 끝난 줄에 미뤄 둔 줄바꿈": {
    before: [`${ESC}[?1049h${ESC}[2J${ESC}[3;1Hlower row${ESC}[1;1H${"-".repeat(COLS - 2)}한`],
    after: ["가나"],
  },
  "삽입 모드에서 미뤄 둔 줄바꿈": {
    before: ["one\r\ntwo", `${ESC}[1;1H${"i".repeat(COLS)}${ESC}[4h`],
    after: ["J"],
  },
  "바꿔 둔 탭 위치": { before: [`${ESC}[3g${ESC}[1;5H${ESC}H${ESC}[1;11H${ESC}H${ESC}[1;1Ha`], after: ["\tb\tc\td"] },
  "켜 둔 채 멈춘 선 그리기 문자 집합": {
    before: [`${ESC}(0lqqk\r\n`],
    after: ["x  x\r\nmqqj", `${ESC}(B\r\nlqk`],
  },
  "G1에 두고 바꿔 쓰는 선 그리기 문자 집합": {
    before: [`${ESC})0a\x0eqq`],
    after: ["qq\x0fqq", "\x0eq"],
  },
  "선 그리기를 켠 채 저장된 커서로 돌아간 뒤(지정은 남고 쓰이지는 않는다)": {
    before: [`${ESC}7${ESC}(0lqk${ESC}8`],
    after: ["qq", `${ESC}(0qq`],
  },
  "한꺼번에: 대체 화면, 스크롤 영역, 저장된 커서, 탭, 미뤄 둔 줄바꿈": {
    before: [`shell\r\n$ tui${ESC}[?1049h${ESC}[2J${ESC}[3g${ESC}[1;4H${ESC}H${ESC}[2;5r${ESC}[4;3H${ESC}[35m${ESC}7${ESC}[0m`,
      `${ESC}[6;1Hfooter${ESC}[5;1H${ESC}[7m${"=".repeat(COLS)}`],
    after: ["A", `\tB${ESC}8C`, "\r\n\r\n\r\nscrolled", `${ESC}[?1049l done`],
  },
};

it.each(Object.entries(PLAIN))("%s: 스냅샷에서 되살린 화면이 원래 화면과 같고, 뒤이은 출력도 같게 놓인다", async (_name, { before, after }) => {
  const { data, original, atSnapshot, afterTail } = await throughSnapshot(before, after);

  expect(atSnapshot.restored).toEqual(atSnapshot.original);
  expect(afterTail.restored).toEqual(afterTail.replayed);
  // 이런 화면에 제품이 덧붙이는 것은 커서 위치뿐이다(숨긴 커서와 마우스 인코딩 말고는): 나머지는 SerializeAddon의 글 그대로다.
  const addon = new SerializeAddon();
  original.loadAddon(addon);
  const { cursorX, cursorY } = original.buffer.active;
  expect(data.replace(/\x1b\[\?1006h|\x1b\[\?25l/g, "")).toBe(`${addon.serialize()}${ESC}[${cursorY + 1};${Math.min(cursorX, COLS - 1) + 1}H`);
});

it.each(Object.entries(INTERPRETATION))("%s: 되살린 터미널이 뒤이은 출력을 원래대로 해석한다", async (_name, { before, after }) => {
  const { atSnapshot, afterTail } = await throughSnapshot(before, after);

  expect(atSnapshot.restored).toEqual(atSnapshot.original);
  expect(afterTail.restored).toEqual(afterTail.replayed);
});

it("256 KiB를 넘는 스냅샷은 조각으로 나눠 써도 줄·색·줄바꿈 표시가 그대로다", async () => {
  // 칸마다 색이 다른 전각 글자로 스크롤백(2000줄)을 채운다: 조각 경계가 글자(3바이트)와 SGR의 한가운데에 놓인다.
  const row = (n: number) => `${ESC}[48;2;${n % 256};20;30m${[..."가나다라마바사아자"].map((ch, i) => `${ESC}[38;5;${(n + i) % 200 + 16}m${ch}`).join("")}${ESC}[0m\r\n`;
  const { data, atSnapshot, afterTail } = await throughSnapshot(lines(2100, row), ["prompt> ", "echo 끝\r\n끝\r\n"]);

  expect(new TextEncoder().encode(data).length).toBeGreaterThan(256 * 1024);
  expect(atSnapshot.original.normal).toHaveLength(2000 + ROWS);
  expect(atSnapshot.restored).toEqual(atSnapshot.original);
  expect(afterTail.restored).toEqual(afterTail.replayed);
}, 30_000);

it("제어 시퀀스나 글자의 한가운데에서는 뜨지 않는다 — 나머지가 도착하면 뜬다", async () => {
  const korean = new TextEncoder().encode("한");
  const journal: Chunk[] = [`text ${ESC}[3`, "1mred", korean.subarray(0, 2), korean.subarray(2)];
  const run = await openTerminal(journal);

  const deliverOne = async (seq: number) => {
    const chunk = journal[seq - 1];
    const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
    run.pipeline.handleOutput({ session_id: "session", epoch: "epoch", seq: String(seq), kind: "output", data_b64: bytesToBase64(bytes), raw_len: bytes.length });
    await vi.waitFor(() => expect(Number(run.pipeline.ackedThrough)).toBe(seq), { timeout: 5000, interval: 5 });
  };
  await deliverOne(1);
  expect(serializeTerminalState(run.terminal)).toBeNull();
  await deliverOne(2);
  expect(serializeTerminalState(run.terminal)?.data).toBe(`text ${ESC}[31mred${ESC}[1;9H`);
  await deliverOne(3);
  expect(serializeTerminalState(run.terminal)).toBeNull();
  await deliverOne(4);
  expect(serializeTerminalState(run.terminal)?.data).toBe(`text ${ESC}[31mred한${ESC}[1;11H`);
});

it("알려진 한계: 줄바꿈을 미뤄 둔 채 지워진 줄은 끝 칸이 공백 글자로 남는다 — 뒤이은 글자는 원래대로 다음 줄로 넘어간다", async () => {
  const { atSnapshot, afterTail } = await throughSnapshot([`${ESC}[2;1Hlower${ESC}[1;1H${"e".repeat(COLS)}${ESC}[1K`], ["W", "X"]);

  // 다른 것은 첫 줄의 끝 공백뿐이다(화면에는 보이지 않는다).
  expect(differing(atSnapshot.restored, atSnapshot.original)).toEqual(["normal"]);
  expect(differing(afterTail.restored, afterTail.replayed)).toEqual(["normal"]);
  const withoutEndSpaces = (state: TerminalState) => state.normal.map((row) => row.replace(/ +\|/, "|"));
  expect(withoutEndSpaces(afterTail.restored)).toEqual(withoutEndSpaces(afterTail.replayed));
  expect(afterTail.replayed.normal[1]).toBe("↩WXwer|");
});

/**
 * 알려진 한계: SerializeAddon(0.14)이 칸에서 읽지 않는 모양. 글자와 밑줄은 남지만 링크 대상, 밑줄의 모양·색은
 * 스냅샷에 실리지 않는다. 뒤이은 출력의 해석은 달라지지 않는다. 애드온이 옮기기 시작하면 이 시험이 실패한다.
 */
it.each([
  ["OSC 8 하이퍼링크의 대상", [`${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\ text\r\n`]],
  ["밑줄의 모양(물결)과 색", [`${ESC}[4:3m${ESC}[58:2::255:0:0mcurly${ESC}[0m plain\r\n`]],
] as const)("알려진 한계: %s은 스냅샷에 실리지 않는다 — 글자와 밑줄만 남는다", async (_name, before) => {
  const { atSnapshot, afterTail } = await throughSnapshot([...before], ["more"]);

  expect(differing(atSnapshot.restored, atSnapshot.original)).toEqual(["normal"]);
  expect(differing(afterTail.restored, afterTail.replayed)).toEqual(["normal"]);
  // 다른 것은 칸의 모양뿐이다: 글자, 밑줄 여부, 커서는 같다.
  const text = (state: TerminalState) => state.normal.map((row) => row.replace(/\/\d+\.\d+(\.link)?(?= |$)/g, ""));
  expect(text(afterTail.restored)).toEqual(text(afterTail.replayed));
});
