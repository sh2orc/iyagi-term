import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// vitest(node env)에서 ?raw가 빈 문자열로 변환되므로 파일을 직접 읽는다.
const css = readFileSync(fileURLToPath(new URL("./workbench.css", import.meta.url)), "utf8");
const automationCss = readFileSync(fileURLToPath(new URL("../features/automation/automation.css", import.meta.url)), "utf8");

/**
 * 동적 클래스명-CSS 패리티 회귀 방지.
 *
 * SplitContainer는 `split-${axis}` / `divider-${axis}`를 렌더링한다(axis는
 * "row" | "column"). 과거 CSS가 `.split-col`로 정의되어 상하 분할이 좌우로
 * 렌더링되던 실제 버그(2026-09-06 브라우저 실증에서 발견)를 다시 내보내지
 * 않도록, 컴포넌트가 만들 수 있는 모든 클래스가 스타일시트에 존재해야 한다.
 */
describe("dynamic class ↔ CSS parity", () => {
  const axes = ["row", "column"] as const;
  const dynamicClasses = [
    ...axes.map((axis) => `split-${axis}`),
    ...axes.map((axis) => `divider-${axis}`),
    // .split-root는 `.split-root, .split {` 그룹 셀렉터로 정의된다.
    "split-root,",
    "pane-slot",
    "terminal-pane",
    "pane-header",
    // 범용 컨텍스트 메뉴(ContextMenu.tsx)가 만드는 클래스.
    "context-menu",
    "context-menu-item",
    "context-menu-separator",
    "context-menu-shortcut",
    "context-menu-row",
  ];

  it.each(dynamicClasses)(".%s 규칙이 workbench.css에 정의되어 있다", (cls) => {
    // 끝이 쉼표면 그룹 셀렉터 형태(split-root, split 공유 규칙) 허용.
    const needle = cls.endsWith(",") ? cls.slice(0, -1) : `.${cls} {`;
    expect(css.includes(needle), `${cls} rule missing from workbench.css`).toBe(true);
  });

  it("상하 분할은 flex-direction: column, 가로 분할선은 높이 4px", () => {
    expect(css.includes(".split-column")).toBe(true);
    expect(css.includes("flex-direction: column")).toBe(true);
    expect(css.includes(".divider-column")).toBe(true);
    expect(css.includes("height: 4px")).toBe(true);
    expect(css.includes(".divider-row")).toBe(true);
    expect(css.includes("width: 4px")).toBe(true);
  });

  it("split 노드는 부모를 채운다(전체 창 분할 회귀 방지)", () => {
    // `.split { flex: 1 1 auto; }` — 없으면 콘텐츠 폭에 머물러 창의 나머지가
    // 비는 버그(2026-09-06 실증).
    expect(css.includes(".split {")).toBe(true);
    expect(css.includes("flex: 1 1 auto")).toBe(true);
  });

  it("저널 재생 중에도 xterm 화면은 그대로 비친다 — 상태는 반투명 배지가 알린다", () => {
    // 화면을 통째로 숨기면 재생이 멈춘 듯 보이고 다시 나타날 때 깜빡인다.
    // 터미널을 가리는 규칙이 다시 들어오지 않게 못 박는다.
    expect(css).not.toMatch(/data-phase="replaying"\] \.terminal-view/);
    expect(css).toMatch(/\.pane-overlay-replay\s*\{[^}]*background: transparent;/);
    expect(css).toMatch(/\.pane-replay-badge\s*\{/);
  });

  it("IME 조합 표시는 불투명 배경으로 고스트 텍스트를 덮고 캐럿을 숨긴다(밑줄 없음)", () => {
    // TUI placeholder가 조합 글자 뒤로 비치지 않도록 투명이 아닌 불투명.
    expect(css).toMatch(/\.xterm \.composition-view\s*\{[^}]*background: var\(--bg-panel\);/);
    expect(css).not.toMatch(/\.xterm \.composition-view\s*\{[^}]*text-decoration:/);
    // 조합 중에는 블록 캐럿을 숨긴다.
    expect(css).toMatch(/\.xterm\.ime-composing \.xterm-cursor\s*\{[^}]*visibility: hidden/);
  });

  it("시작 터미널 선택 대화상자(ShellSelectDialog) 클래스가 정의되어 있다", () => {
    for (const cls of ["shell-select {", "shell-select-list", "shell-select-item", "shell-select-label", "shell-select-detail", "shell-select-save", "shell-select-empty"]) {
      expect(css.includes(`.${cls}`), `${cls} rule missing from workbench.css`).toBe(true);
    }
  });

  it("잔여량 막대는 별도 폭을 차지하지 않고 공급자 이름과 수치 뒤에 깔린다", () => {
    for (const cls of ["strip-quota {", "strip-quota-bar {", "strip-quota-fill {", "strip-quota-value {", "strip-quota-low .strip-quota-fill {"]) {
      expect(css.includes(`.${cls}`), `${cls} rule missing from workbench.css`).toBe(true);
    }
    expect(css).toMatch(/\.strip-subscriptions\s*\{[^}]*margin-left: auto;/);
    expect(css).toMatch(/\.strip-quota-value\s*\{[^}]*text-align: right;/);
    expect(css).toMatch(/\.strip-quota\s*\{[^}]*position: relative;/);
    expect(css).toMatch(/\.strip-quota-bar\s*\{[^}]*position: absolute;[^}]*inset: auto 0 0;/);
    expect(css).toMatch(/\.strip-quota-value\s*\{[^}]*min-width: 4ch;/);
  });

  it("에이전트 세션 배지·재개 오버레이·목록 클래스가 정의되어 있다(04-ui §5)", () => {
    for (const cls of [
      "pane-agent-session {",
      "pane-overlay-resume {",
      "agent-sessions-dialog {",
      "agent-session-list {",
      "agent-session-row {",
      "agent-session-actions {",
    ]) {
      expect(css.includes(`.${cls}`), `${cls} rule missing from workbench.css`).toBe(true);
    }
    // busy 점은 배지에서 물러났다 — 활동은 타이틀 앞 마커(pane-agent-marker)로만
    // 알린다. 배지에 상태 수식 클래스가 다시 붙지 않는지도 지킨다.
    expect(css).not.toMatch(/\.pane-agent-badge\.agent-busy/);
  });
});

describe("닫기 확인창의 파괴적 선택", () => {
  it("종료(실행 중 프로세스를 끝냄)는 앱의 위험 색으로 취소·분리와 구분된다", () => {
    const rule = /\.close-panes-dialog\s+\.overlay-actions\s+\.danger\s*\{([^}]*)\}/.exec(css);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/color:\s*var\(--danger\);/);
    expect(rule![1]).toMatch(/border-color:[^;]*var\(--danger\)/);
    // hover에서도 위험 색이 유지되고, 바탕이 옅게 붙는다(다른 위험 항목과 같은 결).
    expect(css).toMatch(
      /\.close-panes-dialog\s+\.overlay-actions\s+\.danger:not\(:disabled\):hover\s*\{[^}]*border-color:\s*var\(--danger\);/,
    );
  });
});

describe("에이전트 활동 마커(탭·pane 타이틀 앞)", () => {
  it("마커 클래스가 정의되어 있고 작업 중 점은 숨 쉬며, 모션 최소 설정에서는 멈춘다", () => {
    for (const cls of ["tab-agent-marker", "pane-agent-marker"]) {
      expect(css.includes(`.${cls}`), `${cls} rule missing from workbench.css`).toBe(true);
    }
    // 회전이 아니라 불투명도 호흡이다 — 링/스피너로 되돌아가지 않게 못 박는다.
    expect(css).toMatch(/\.tab-agent-marker\.working,\s*\.pane-agent-marker\.working\s*\{[^}]*animation: agent-marker-breathe/);
    expect(css).not.toMatch(/\.tab-agent-marker\.working,\s*\.pane-agent-marker\.working\s*\{[^}]*rotate/);
    expect(css).toMatch(/@keyframes agent-marker-breathe\s*\{[^}]*opacity: 0\.3;/);
    expect(css).toMatch(/\.tab-agent-marker\.waiting,\s*\.pane-agent-marker\.waiting\s*\{[^}]*background: var\(--warn\)/);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.tab-agent-marker\.working,\s*\.pane-agent-marker\.working\s*\{[^}]*animation: none;/,
    );
  });
});

describe("재생 배지(pane-replay-badge)", () => {
  it("밝은 테마에서도 글자가 읽힌다 — 어두운 알약 위에 밝은 글자색 재정의가 있다", () => {
    // 알약 배경은 테마와 무관하게 어두운데 밝은 테마의 --fg-muted는 어두운 글자다.
    // 재정의가 없으면 "기록 재생 중…"이 알약에 묻혀 보이지 않는다(실측 대비 약 1.2:1).
    const light = /:root\[data-theme="light"\] \.pane-replay-badge\s*\{([^}]*)\}/.exec(css);
    expect(light).not.toBeNull();
    expect(light![1]).toMatch(/color:\s*#[0-9a-f]{6}/i);
  });

  it("배지가 pane 배치를 밀어내지 않는다 — 재생 오버레이는 겹침층이고 배지는 한 줄이다", () => {
    // 좁은 창(최소 240px) 실측: "기록 재생 중… · 입력 보관 중" 159px, 영문 186px.
    // 오버레이가 배치에 관여하면 길어진 배지가 터미널을 밀어낸다.
    expect(css).toMatch(/\.pane-overlay-replay\s*\{[^}]*position:\s*absolute;/);
    expect(css).toMatch(/\.pane-replay-badge\s*\{[^}]*white-space:\s*nowrap;/);
  });
});

describe("자동 입력 '한 번' 예약 행", () => {
  it("취소 버튼은 줄어들지 않는다 — 긴 명령이 말줄임으로 물러난다", () => {
    // 실측: 긴 명령으로 행이 넘치면 버튼이 비율대로 함께 줄어 "취소"가 글자 사이에서 두 줄로
    // 꺾였다(1100px 창에서 32x38, 640px 창에서 41x38).
    const button = /\.automation-once-row > button\s*\{([^}]*)\}/.exec(automationCss);
    expect(button).not.toBeNull();
    expect(button![1]).toMatch(/flex:\s*none;/);
    expect(button![1]).toMatch(/white-space:\s*nowrap;/);
    // 버튼이 물러서지 않으니 명령칸이 물러난다.
    expect(automationCss).toMatch(/\.automation-once-command,\s*\.automation-history-rule\s*\{[^}]*min-width:\s*0;/);
  });
});

describe("자동 입력 규칙 카드의 전체 보기 펼침", () => {
  it("터치가 있는 화면에서는 펼침 줄이 자기 줄에 44px 높이로 눌리고, 마우스만 있는 화면 배치는 바꾸지 않는다", () => {
    // 실측: 펼침 줄은 글자 높이 14px였고 눌리는 영역도 14px였다(터치 권장 최소는 44px).
    // 위·아래가 버튼·링크와 6~18px 텈이라 자리를 안 바꾸고는 44px을 낼 수 없어 터치 화면에서만
    // 미리보기를 자기 줄로 내린다.
    // 미디어 블록은 여는 줄부터 줄 시작의 "}"까지(안쪽 규칙의 "}"는 들여쓰여 있다).
    const touchMedia = /^@media\s*\(any-pointer:\s*coarse\)\s*\{[\s\S]*?^\}/gm;
    const coarse = (automationCss.match(touchMedia) ?? []).join("\n");
    expect(coarse).toMatch(/\.automation-rule-full\s*\{[^}]*flex:\s*1 0 100%;/);
    const summary = /\.automation-rule-full > summary\s*\{([^}]*)\}/.exec(coarse);
    expect(summary).not.toBeNull();
    expect(summary![1]).toMatch(/padding:\s*15px 0;/);
    // 터치 미디어 규칙 밖에서는 펼침 줄에 크기·여백·자리를 바꾸는 규칙이 없다 — 마우스 화면은 그대로다.
    const outside = automationCss.replace(touchMedia, "");
    expect(outside).not.toMatch(/\.automation-rule-full > summary\s*\{[^}]*(padding|height|margin)/);
    expect(outside).not.toMatch(/\.automation-rule-full\s*\{[^}]*(padding|height|margin|flex)/);
  });
});
