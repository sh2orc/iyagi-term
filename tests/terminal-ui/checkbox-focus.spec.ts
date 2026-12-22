import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 체크박스 키보드 초점(앱 공통 규칙): 키보드로 오면 강조색 2px를 상자에서 2px 띄워 그리고, 마우스로 누르면 그리지
 * 않는다. 브라우저 기본 링은 상자에 붙어 체크된 상자와 섞였고 WebKit에서는 배경과의 대비가 2:1 남짓이었다.
 * 화면마다 따로 정한 모양(종료 대화상자 3px)은 그대로다.
 */
type Screen = { name: string; open: (page: Page) => Promise<void>; box: string; offset: string; ringOnClick?: true };

// 동의 체크박스는 Z.ai·MiniMax 카드에만 있고, 빠른 설정은 고른 제공자의 카드 하나만 보여 준다.
const ZAI_TAB = '[data-provider-tab="claude:zai-coding-plan"]';

/** 화면 상태를 바로 바꿔 연다. `ready`가 참이 될 때까지 기다렸다가 연다. */
function viaStore(body: string, ready?: string) {
  return async (page: Page) => {
    const run = (expr: string) =>
      page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => { const s = m.useWorkbenchStore.getState(); return ${expr}; })`);
    if (ready) await expect.poll(() => run(ready)).toBe(true);
    await run(body);
  };
}

/** 데몬(mock)에 AI 작업을 심고, 사용자처럼 상단 "AI 작업 목록"에서 골라 연다. */
async function seedAndOpenFromList(page: Page, title: string, stage: (missionId: string) => Promise<void>): Promise<void> {
  const missionId = await page.evaluate((title) => window.__mockDaemon!.seedMission({ title, agents: 1 }), title);
  await stage(missionId);
  await page.getByTestId("mission-list-button").click();
  await page.getByRole("dialog", { name: "AI 작업 목록" }).locator(".mission-list-open").filter({ hasText: title }).click();
  await expect(page.getByTestId("mission-page").getByRole("heading", { name: title })).toBeVisible();
}

const SCREENS: Screen[] = [
  { name: "설정 › 터미널", open: viaStore(`s.openSettings("terminal")`), box: ".setting-toggle input", offset: "2px" },
  { name: "설정 › 연동(AI CLI 자율 권한)", open: viaStore(`s.openSettings("integrations")`), box: ".cli-autonomy input", offset: "2px" },
  // 이 대화상자는 연 순간 보고 있던 터미널의 폴더가 있어야 "이 폴더만" 체크박스를 낸다.
  { name: "에이전트 세션 대화상자", open: viaStore(`s.openModal({ kind: "agent-sessions" })`, `Boolean(s.focusedLeafId && s.panes[s.focusedLeafId]?.cwd)`),
    box: ".agent-sessions-dialog input[type=checkbox]", offset: "2px" },
  { name: "셸 선택 대화상자", open: viaStore(`s.openModal({ kind: "shell-select" })`), box: ".shell-select-save input", offset: "2px" },
  { name: "창 닫기 대화상자", open: viaStore(`s.openModal({ kind: "close-panes", leafIds: Object.keys(s.panes) })`), box: ".close-panes-dialog input[type=checkbox]", offset: "2px" },
  { name: "대기열 서랍", open: viaStore(`s.toggleQueueDrawer(true)`), box: ".relief-policy input", offset: "2px" },
  { name: "그래프 서랍", open: viaStore(`s.setGraphDrawer(true)`), box: ".graph-drawer .drawer-header input", offset: "2px" },
  { name: "종료 대화상자(기존 모양)", open: viaStore(`s.openModal({ kind: "quit", sessions: 1 })`), box: ".quit-remember input", offset: "3px" },

  // 아래는 사용자가 누르는 순서 그대로 연다.
  {
    // 이 화면의 글상자·선택 상자는 1px 띄운 초점 그대로이고, 체크박스만 공통 모양(새 작업 대화상자와 같게)이다.
    name: "설정 › AI 작업 › 빠른 설정 동의",
    open: async (page) => {
      await page.getByRole("button", { name: "설정", exact: true }).click();
      await page.locator(".settings-nav button").filter({ hasText: /^AI 작업/ }).click();
      await page.locator(".mission-settings").locator(ZAI_TAB).click();
    },
    box: ".mission-settings [data-testid=quick-setup-experimental-consent]",
    offset: "2px",
  },
  {
    // 팀이 아직 없으면 새 작업 대화상자에 빠른 설정 카드(흰 바탕)가 나온다 — 설정 › AI 작업의 같은 카드와 같은 모양.
    // 카드는 접힌 "설치 안내 및 연결 설정" 안에 있다.
    name: "새 AI 작업 대화상자 › 빠른 설정 동의",
    open: async (page) => {
      await page.getByTestId("new-mission-button").click();
      const setup = page.getByTestId("create-quick-setup");
      await setup.locator(".mission-team-single > summary").click();
      await setup.locator(ZAI_TAB).click();
    },
    box: "[data-testid=mission-create] [data-testid=quick-setup-experimental-consent]",
    offset: "2px",
    // 시작이 막히면 대화상자가 막은 칸으로 초점을 직접 옮기므로, 이 구역은 :focus만으로도 같은 테두리를 그린다(createFlow.css).
    ringOnClick: true,
  },
  {
    name: "새 AI 작업 대화상자 › 완료 조건의 사용자 확인",
    open: async (page) => {
      await page.getByTestId("new-mission-button").click();
      // 완료 조건은 접힌 "세부 작업 · 완료 조건 · 그룹 · 도움말" 안에 있다.
      await page.getByTestId("create-more").locator("> summary").click();
      await page.getByTestId("create-requirements").locator("summary").click();
    },
    box: "[data-testid=create-req-human-0]",
    offset: "2px",
  },
  {
    name: "결과 검토 › 직접 확인",
    open: async (page) => {
      await seedAndOpenFromList(page, "결과 검토 대상", async (missionId) => {
        await page.evaluate((missionId) => window.__mockDaemon!.stageForAcceptance(missionId), missionId);
      });
      await expect(page.getByTestId("result-review")).toBeVisible({ timeout: 10_000 });
    },
    box: "[data-testid=human-check]",
    offset: "2px",
  },
  {
    // 종료 증거 없이 상태를 모르게 된 실행 — 할 일을 눌러 실행을 보고 "종료 확인"을 연다.
    name: "실행 상세 › 실행 종료 확인",
    open: async (page) => {
      await seedAndOpenFromList(page, "종료 확인 대상", async (missionId) => {
        await page.evaluate(async (missionId) => {
          const client = window.__mockDaemon!.client as MockDaemonClient;
          const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
          const run = snapshot.entities.flatMap((e) => (e.kind === "run" ? [e.value] : []))[0];
          client.seedMissionEntities(missionId, [
            { kind: "run", value: { ...run, state: "unknown", reconciliation_ref: null, failure_code: "OUTCOME_UNKNOWN" } },
          ]);
        }, missionId);
      });
      await page.getByTestId("team-row").first().click();
      await page.getByTestId("run-attest-open").click();
    },
    box: "[data-testid=run-attest-check]",
    offset: "2px",
  },
  {
    name: "설정 › 프로필 편집 › 보안 저장소 참조",
    open: async (page) => {
      await page.getByRole("button", { name: "설정", exact: true }).click();
      await page.locator(".settings-nav button").filter({ hasText: /^실행 프로필/ }).click();
      // 편집 단추마다 프로필 이름이 붙는다("편집: codex").
      await page.locator(".profile-list-item").first().getByRole("button", { name: /^편집: / }).click();
      await page.getByRole("button", { name: "+ 환경 변수", exact: true }).click();
    },
    box: `label:has-text("보안 저장소 참조") input[type=checkbox]`,
    offset: "2px",
  },
];

/** 테두리 모양과, 테두리 색과 그 뒤 배경(가장 가까운 불투명 배경)의 명도 대비(WCAG). */
function ring(box: Locator) {
  return box.evaluate((el) => {
    const luminance = (color: string) => {
      const [r, g, b] = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map((part) => {
        const v = Number(part) / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    let behind = el.parentElement;
    while (behind && /rgba\(.*, 0\)|transparent/.test(getComputedStyle(behind).backgroundColor)) behind = behind.parentElement;
    const style = getComputedStyle(el);
    const [light, dark] = [luminance(style.outlineColor), luminance(getComputedStyle(behind!).backgroundColor)].sort((a, b) => b - a);
    return {
      focused: el === document.activeElement,
      focusVisible: el.matches(":focus-visible"),
      style: style.outlineStyle,
      width: style.outlineWidth,
      offset: style.outlineOffset,
      contrast: (light + 0.05) / (dark + 0.05),
    };
  });
}

/** 키보드로 체크박스에 온다 — 한 칸 물러났다 돌아온다(앞이 터미널이면 Tab을 터미널이 먹으므로 반대로). */
async function reachByKeyboard(page: Page, box: Locator, webkit: boolean): Promise<void> {
  // macOS WebKit은 Option+Tab이어야 체크박스까지 간다.
  const [back, forward] = webkit ? ["Alt+Shift+Tab", "Alt+Tab"] : ["Shift+Tab", "Tab"];
  for (const keys of [[back, forward], [forward, back]]) {
    await box.evaluate((el) => (el as HTMLElement).focus());
    for (const key of keys) await page.keyboard.press(key);
    if ((await ring(box)).focused) return;
  }
  throw new Error("키보드로 가지 못했다");
}

/** 다크·라이트 각각에서 키보드로 와서, 강조색 2px 테두리를 `offset`만큼 띄워 그리고 배경과 3:1 이상 구분되는지 본다. */
async function expectKeyboardRing(page: Page, box: Locator, webkit: boolean, offset: string): Promise<void> {
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((theme) => {
      if (theme === "light") document.documentElement.dataset.theme = "light";
      else delete document.documentElement.dataset.theme;
    }, theme);
    await reachByKeyboard(page, box, webkit);
    const focused = await ring(box);
    expect(focused.focusVisible, theme).toBe(true);
    expect(focused, theme).toMatchObject({ style: "solid", width: "2px", offset });
    expect(focused.contrast, theme).toBeGreaterThanOrEqual(3);
  }
}

for (const screen of SCREENS) {
  test(`체크박스 초점 — ${screen.name}: ${screen.ringOnClick ? "초점이 있으면 언제나" : "마우스로는 테두리가 없고, 키보드로는"} 배경과 구분되는 테두리`, async ({ page, browserName }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await prepare(page);
    await screen.open(page);
    const box = page.locator(screen.box).first();
    await expect(box).toBeVisible();

    // 마우스로 두 번(선택은 그대로) — 테두리가 없다. WebKit은 눌러도 초점을 주지 않는다.
    const checked = await box.isChecked();
    await box.click();
    await box.click();
    expect(await box.isChecked()).toBe(checked);
    const clicked = await ring(box);
    // `ringOnClick` 구역은 눌러서 초점이 갔을 때 키보드와 같은 테두리다.
    if (screen.ringOnClick && clicked.focused) expect(clicked).toMatchObject({ style: "solid", width: "2px", offset: screen.offset });
    else expect(clicked.style).toBe("none");
    await page.mouse.move(2, 2);

    await expectKeyboardRing(page, box, browserName === "webkit", screen.offset);
  });
}

test("라디오 초점 — 새 AI 작업 대화상자 › 검토 방식: 마우스로 고르면 테두리가 없고, 키보드로는 체크박스와 같은 테두리", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await prepare(page);
  await page.getByTestId("new-mission-button").click();
  await page.getByTestId("create-run-settings").locator("summary").click();
  const include = page.getByTestId("create-review-include");
  const skip = page.getByTestId("create-review-skip");
  await expect(include).toBeChecked();

  // 마우스로 고른다 — 선택은 옮겨 가고 테두리는 없다.
  await skip.click();
  await expect(skip).toBeChecked();
  expect((await ring(skip)).style).toBe("none");
  await include.click();
  await expect(include).toBeChecked();
  expect((await ring(include)).style).toBe("none");
  await page.mouse.move(2, 2);

  // 기본 링은 Chromium 1px, WebKit 간격 0으로 같은 대화상자의 체크박스와 달랐다.
  const webkit = browserName === "webkit";
  await expectKeyboardRing(page, include, webkit, "2px");

  // 화살표로 고르면 선택·초점·테두리가 함께 옮겨 간다. WebKit은 이때 :focus-visible을 주지 않아 대화상자가
  // 화살표 조작을 기억해 그린다 — Chromium은 :focus-visible 그대로다.
  const expectArrowRing = async (radio: Locator) => {
    await expect(radio).toBeChecked();
    await expect(radio).toBeFocused();
    const focused = await ring(radio);
    expect(focused).toMatchObject({ style: "solid", width: "2px", offset: "2px" });
    expect(focused.contrast).toBeGreaterThanOrEqual(3);
    if (!webkit) expect(focused.focusVisible).toBe(true);
  };
  await page.keyboard.press("ArrowDown");
  await expectArrowRing(skip);
  await page.keyboard.press("ArrowUp");
  await expectArrowRing(include);

  // 화살표 다음에 마우스로 고르면 어느 라디오에도 테두리가 없다.
  await skip.click();
  await expect(skip).toBeChecked();
  for (const radio of [include, skip]) expect((await ring(radio)).style).toBe("none");
  await page.mouse.move(2, 2);

  // 다시 키보드로 오면 테두리가 돌아온다.
  await reachByKeyboard(page, skip, webkit);
  await page.keyboard.press("ArrowUp");
  await expectArrowRing(include);

  // 화살표 다음에 라디오 밖을 눌러도 화살표 표시가 풀린다 — 대화상자 제목, 대화상자 밖(아래 상태 줄), 글상자.
  const group = page.getByTestId("create-review-mode");
  for (const outside of [page.getByTestId("mission-create").locator("h2").first(), page.getByRole("contentinfo"), page.getByTestId("create-goal")]) {
    await include.click();
    await reachByKeyboard(page, include, webkit);
    await page.keyboard.press("ArrowDown");
    await expectArrowRing(skip);
    await expect(group).toHaveAttribute("data-arrowed");
    await outside.click({ position: { x: 3, y: 3 } });
    await expect(group).not.toHaveAttribute("data-arrowed");
  }
  // 그 뒤 초점이 키보드 없이(스크립트로) 돌아와도 테두리는 브라우저의 :focus-visible 판단을 따른다.
  await skip.evaluate((el) => (el as HTMLElement).focus());
  const returned = await ring(skip);
  expect(returned.style).toBe(returned.focusVisible ? "solid" : "none");
});
