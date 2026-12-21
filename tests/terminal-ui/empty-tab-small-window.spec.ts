import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 빈 탭 화면(Workbench EmptyProject)은 내용을 세로 가운데에 놓는다. 화면 높이를 창에 묶은 채 가운데 정렬해서, 창이 낮아
 * 내용이 더 길면 넘친 만큼이 위아래로 똑같이 밀려났다. 위로 밀린 제목("빈 프로젝트")과 설명 첫 줄은 스크롤로도 닿지 않았다
 * (가장 작은 창 640×400에서 제목 66px, 영어 80px. 감지된 CLI가 많을수록 더 큰 창에서도 생긴다).
 * 이제 내용이 길면 화면이 내용만큼 늘어나 위에서부터 놓이고, 짧으면 전처럼 가운데에 놓인다(emptyProject.css).
 */

type Fit = { titleCut: number; endCut: number; topGap: number; bottomGap: number };

/**
 * 스크롤을 맨 위로 올렸을 때 제목이 위로 잘린 높이, 맨 아래로 내렸을 때 마지막 묶음이 아래로 잘린 높이(둘 다 0 이하여야
 * 다 보인다), 그리고 스크롤하지 않은 화면에서 내용(바깥 여백 포함) 위·아래에 남은 높이.
 */
function fit(page: Page): Promise<Fit> {
  return page.evaluate(() => {
    const empty = document.querySelector(".empty-project") as HTMLElement;
    const scroller = empty.closest(".split-scroll") as HTMLElement;
    const title = empty.querySelector("h2") as HTMLElement;
    const last = empty.lastElementChild as HTMLElement;
    scroller.scrollTop = 0;
    const view = scroller.getBoundingClientRect();
    const titleTop = title.getBoundingClientRect().top;
    const contentTop = titleTop - parseFloat(getComputedStyle(title).marginTop);
    const contentBottom = last.getBoundingClientRect().bottom + parseFloat(getComputedStyle(last).marginBottom);
    scroller.scrollTop = scroller.scrollHeight;
    const endCut = last.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
    scroller.scrollTop = 0;
    return {
      titleCut: Math.round(view.top - titleTop),
      endCut: Math.round(endCut),
      topGap: Math.round(contentTop - view.top),
      bottomGap: Math.round(view.bottom - contentBottom),
    };
  });
}

/** Cmd+T(macOS 밖은 Ctrl+Shift+T)로 빈 탭을 열고, 감지된 CLI 목록과 탭 전환 애니메이션이 끝나기를 기다린다. */
async function openEmptyTab(page: Page, codexPath?: string): Promise<void> {
  await prepare(page);
  if (codexPath) await page.evaluate(async program => {
    const { getManagedRunDeps } = await import("/src/features/workloads/managedRunDeps.ts");
    const probe = getManagedRunDeps()!.probe!;
    const candidates = await probe.listClis();
    probe.listClis = async () => candidates.map(candidate => candidate.kind === "codex"
      ? { ...candidate, program, resolvedTarget: program } : candidate);
  }, codexPath);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.press(darwin ? "Meta+t" : "Control+Shift+t");
  await expect(page.locator(".empty-project h2")).toBeVisible();
  await expect(page.locator(".empty-cli-card").first()).toBeVisible();
  // 끝이 없는(무한 반복) 애니메이션은 기다리지 않는다.
  await page.locator(".split-scroll").evaluate((el) =>
    Promise.all(el.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished)).then(() => undefined),
  );
}

test("가장 작은 창(640×400)에서도 빈 탭의 제목부터 끝까지 스크롤해 볼 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await openEmptyTab(page);
  for (const language of ["ko", "en"] as const) {
    await page.evaluate((value) => import("/src/i18n/index.ts").then((m) => m.useI18nStore.getState().setLanguage(value)), language);
    await expect(page.locator(".empty-project h2")).toHaveText(language === "ko" ? "빈 프로젝트" : /\w/);
    for (const [width, height] of [[640, 400], [800, 500]] as const) {
      await page.setViewportSize({ width, height });
      const { titleCut, endCut } = await fit(page);
      expect.soft(titleCut, `${language} ${width}×${height}: 맨 위로 올리면 제목이 다 보인다`).toBeLessThanOrEqual(0);
      expect.soft(endCut, `${language} ${width}×${height}: 맨 아래로 내리면 마지막 묶음이 다 보인다`).toBeLessThanOrEqual(0);
    }
  }
});

test("640×400 초기 화면에서 AI CLI 카드가 스크롤 없이 보이고 바로 실행된다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await openEmptyTab(page);
  const scroller = page.locator(".split-scroll");
  await expect(scroller).toHaveJSProperty("scrollTop", 0);

  for (const language of ["ko", "en"] as const) {
    await page.evaluate((value) => import("/src/i18n/index.ts").then((m) => m.useI18nStore.getState().setLanguage(value)), language);
    const clipped = await page.locator(".empty-cli-card").evaluateAll((cards) => {
      const view = document.querySelector(".split-scroll")!.getBoundingClientRect();
      return cards.map((card) => {
        const rect = card.getBoundingClientRect();
        return Math.max(view.top - rect.top, rect.bottom - view.bottom);
      });
    });
    expect(clipped.length, language).toBeGreaterThan(0);
    for (const cut of clipped) expect(cut, `${language}: 카드가 초기 화면에 다 보인다`).toBeLessThanOrEqual(0);
    const note = page.locator(".empty-cli-entry").first().locator(".cli-autonomy-compact-note");
    // 샌드박스는 확인한 OS(macOS)에서만 기본이므로 두 문구 다 맞다.
    await expect(note).toHaveText(language === "ko" ? /승인 없이, 샌드박스 안에서 실행됩니다\.|승인·샌드박스 없이 실행됩니다\./
      : /Runs without approvals, in its sandbox\.|Runs without approvals or sandbox limits\./);
    const noteCut = await note.evaluate((element) => {
      const view = document.querySelector(".split-scroll")!.getBoundingClientRect();
      return element.getBoundingClientRect().bottom - view.bottom;
    });
    expect(noteCut, `${language}: 실행 전 권한 경고가 다 보인다`).toBeLessThanOrEqual(0);
  }

  await page.locator(".empty-cli-card").first().click();
  await expect(page.locator(".queue-drawer")).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("iyagi.quickstart.v1"))).toBe("C:/Users/dev/.local/bin/codex.exe");
  await expect(scroller).toHaveJSProperty("scrollTop", 0);
});

test("빈 탭에서 키보드로 빠른 실행을 선택하면 긴 경로의 파일명까지 읽을 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  const program = "/home/developer/.local/share/tools/node/versions/v22.14.0/bin/codex";
  await openEmptyTab(page, program);
  const card = page.getByRole("button", { name: "codex 관리 실행" });
  await page.locator(".empty-actions .primary").focus();
  for (let i = 0; i < 10 && !(await card.evaluate(el => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(card).toBeFocused();
  const path = card.locator(".empty-cli-path");
  await expect(path).toHaveText(program);
  expect(await path.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(path).toBeInViewport({ ratio: 0.99 });
});

test("내용이 창보다 짧으면 빈 탭은 전처럼 세로 가운데에 놓인다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openEmptyTab(page);
  const { topGap, bottomGap } = await fit(page);
  // 남는 높이는 글꼴에 따라 다르다.
  expect(topGap).toBeGreaterThan(10);
  expect(Math.abs(topGap - bottomGap)).toBeLessThanOrEqual(1);
});
