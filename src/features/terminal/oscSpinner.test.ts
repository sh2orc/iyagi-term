/**
 * 스피너 프레임과 저장용 제목(2026-12-07 실측 계기). 에이전트 CLI(Claude Code)는 작업 중 제목
 * 맨 앞 글리프를 프레임마다 바꿔 보낸다 — 이 기기의 저널 49개에서 제목 변경의 94–100%가
 * 글리프만 바뀐 프레임이었다. 글리프가 저장을 바꾸면 매초 localStorage를 다시 쓰게 되고,
 * 실제 앱의 WAL이 시간당 125 MiB 자랐다(반원 ◐◑ — 점자만 떼는 옛 규칙이 빗나가 있었다).
 * 글리프는 유니코드 이스케이프로 적는다 — 점자·반원은 글자가 서로 비슷해 읽어 구별할 수 없다.
 */
import { describe, expect, it } from "vitest";
import { isSpinnerFrame, persistedTitle } from "./osc";

const HALF_LEFT = "\u25d0"; // ◐ CIRCLE WITH LEFT HALF BLACK
const HALF_RIGHT = "\u25d1"; // ◑ CIRCLE WITH RIGHT HALF BLACK
const HALF_CIRCLE_TOP = "\u25d2"; // ◒
const BRAILLE_1 = "\u280b"; // ⠋
const BRAILLE_2 = "\u2819"; // ⠙
const STAR_1 = "\u2736"; // ✶ SIX POINTED BLACK STAR — 목록에 없는 글리프
const STAR_2 = "\u2737"; // ✷
const SPARKLE = "\u2733"; // ✳ — Claude Code가 대기 중에 붙이는 고정 접두사

describe("persistedTitle — 저장용 제목", () => {
  it("맨 앞 스피너(점자·반원)와 그 뒤 공백을 뗀다 — Claude Code가 써 온 두 가지", () => {
    expect(persistedTitle(`${BRAILLE_1} 오픈월드 검토 | seoul-3d`)).toBe("오픈월드 검토 | seoul-3d");
    expect(persistedTitle(`${BRAILLE_1}${BRAILLE_2}  two glyphs`)).toBe("two glyphs");
    expect(persistedTitle(`${HALF_LEFT} Working on the importer`)).toBe("Working on the importer");
    expect(persistedTitle(`${HALF_RIGHT} Working on the importer`)).toBe("Working on the importer");
    expect(persistedTitle(`${HALF_CIRCLE_TOP} Working on the importer`)).toBe("Working on the importer");
  });

  it("반원 프레임 사이에서 저장값이 같다 — 초당 한 번 다시 쓸 이유가 없다", () => {
    const frames = [HALF_LEFT, HALF_RIGHT].map((frame) => persistedTitle(`${frame} Build the importer`));
    expect(new Set(frames).size).toBe(1);
  });

  it("떼고 나면 빈 제목(글리프만)일 때는 그대로 둔다", () => {
    expect(persistedTitle(HALF_LEFT)).toBe(HALF_LEFT);
    expect(persistedTitle(BRAILLE_1)).toBe(BRAILLE_1);
  });

  it("스피너가 아닌 맨 앞 글자는 그대로 둔다 — 고정 접두사·셸 제목·경로·문장부호", () => {
    expect(persistedTitle(`${SPARKLE} Fix login bug`)).toBe(`${SPARKLE} Fix login bug`);
    expect(persistedTitle("~/Downloads — zsh")).toBe("~/Downloads — zsh");
    expect(persistedTitle("./scripts/build.sh")).toBe("./scripts/build.sh");
    expect(persistedTitle("$ ssh host")).toBe("$ ssh host");
    expect(persistedTitle("→ Deploy")).toBe("→ Deploy");
    expect(persistedTitle("「제목」 설명")).toBe("「제목」 설명");
    expect(persistedTitle("한글 제목")).toBe("한글 제목");
    expect(persistedTitle("3/5 tests")).toBe("3/5 tests");
    expect(persistedTitle(`plain ${BRAILLE_1} inside`)).toBe(`plain ${BRAILLE_1} inside`);
    expect(persistedTitle(null)).toBeNull();
    expect(persistedTitle(undefined)).toBeUndefined();
  });
});

describe("isSpinnerFrame — 맨 앞 상태 글리프만 다른 다음 프레임", () => {
  it("반원·점자·목록에 없는 기호 글리프 사이를 스피너 프레임으로 본다 — 어떤 모양으로 바뀌어도", () => {
    expect(isSpinnerFrame(`${HALF_LEFT} Build`, `${HALF_RIGHT} Build`)).toBe(true);
    expect(isSpinnerFrame(`${BRAILLE_1} Build`, `${BRAILLE_2} Build`)).toBe(true);
    expect(isSpinnerFrame(`${STAR_1} Build`, `${STAR_2} Build`)).toBe(true);
    expect(isSpinnerFrame(`${SPARKLE} Build`, `${HALF_LEFT} Build`)).toBe(true);
    // 서러게이트 쌍(2 UTF-16 단위) 글리프도 글리프 하나로 센다.
    expect(isSpinnerFrame("\u{1f6a7} Build", "\u{1f527} Build")).toBe(true);
    // 글리프뿐인 제목도 프레임이다.
    expect(isSpinnerFrame(HALF_LEFT, HALF_RIGHT)).toBe(true);
  });

  it("글리프 뒤가 다르면 다른 제목이다", () => {
    expect(isSpinnerFrame(`${HALF_LEFT} Build`, `${HALF_LEFT} Test`)).toBe(false);
    expect(isSpinnerFrame(`${HALF_LEFT} Build`, `${HALF_RIGHT} Test`)).toBe(false);
    expect(isSpinnerFrame(`${HALF_LEFT} Build 1%`, `${HALF_RIGHT} Build 2%`)).toBe(false);
  });

  it("글리프가 사라지거나 새로 생기면 다른 제목이다 — 목록에 남을 이름이 바뀐다", () => {
    expect(isSpinnerFrame(`${HALF_LEFT} Build`, "Build")).toBe(false);
    expect(isSpinnerFrame("Build", `${HALF_LEFT} Build`)).toBe(false);
    expect(isSpinnerFrame(`${SPARKLE} Build`, "Build")).toBe(false);
  });

  it("첫 글자만 다른 글자·숫자·ASCII 기호 제목은 다른 제목이다", () => {
    expect(isSpinnerFrame("alpha", "gamma")).toBe(false);
    expect(isSpinnerFrame("1/3 done", "2/3 done")).toBe(false);
    expect(isSpinnerFrame("~ path", "$ path")).toBe(false);
    expect(isSpinnerFrame("~ path", "~ path")).toBe(false);
  });
});
