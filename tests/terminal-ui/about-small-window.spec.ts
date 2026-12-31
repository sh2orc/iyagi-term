import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 정보(About) 대화상자를 앱의 가장 작은 창(640×400, tauri.conf.json의 minWidth·minHeight)에서 열면, 자동 초점을 받은
 * 확인 단추가 보이도록 내용이 끝까지 내려가 앱 이름과 버전이 위로 가려졌다(WebKit에서 scrollTop 209/209).
 * 아래 줄(확인 단추)을 대화상자 아래 끝에 붙여 두어, 열면 맨 위가 보이고 단추도 늘 보인다. 내용은 여전히
 * 키보드(End·Home)로 넘길 수 있다. 넉넉한 창에서는 예전처럼 넘칠 것이 없다.
 */

type View = { scrollTop: number; scrollMax: number; title: boolean; version: boolean; ok: boolean; focused: boolean };

/** 대화상자의 스크롤 위치와, 이름·버전·확인 단추가 대화상자 보이는 영역 안에 다 들어 있는지. */
function view(page: Page): Promise<View> {
  return page.evaluate(`(() => {
    const modal = document.querySelector(".modal.about-modal");
    const box = modal.getBoundingClientRect();
    const seen = (selector) => {
      const r = document.querySelector(selector).getBoundingClientRect();
      return r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5;
    };
    const ok = document.querySelector(".about-footer button");
    return {
      scrollTop: Math.round(modal.scrollTop),
      scrollMax: modal.scrollHeight - modal.clientHeight,
      title: seen("#about-title"),
      version: seen(".about-version"),
      ok: seen(".about-footer button"),
      focused: document.activeElement === ok,
    };
  })()`);
}

async function openAbout(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await prepare(page);
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    m.useWorkbenchStore.getState().openModal({ kind: "about", version: "0.1.28" }))`);
  await expect(page.locator(".about-dialog")).toBeVisible();
}

test("가장 작은 창: 열면 이름·버전과 확인 단추가 함께 보이고, 키보드로 내용을 넘겨도 단추는 남는다", async ({ page }) => {
  await openAbout(page, 640, 400);
  const opened = await view(page);
  // 이 크기에서는 내용이 넘친다 — 이 시험의 전제.
  expect(opened.scrollMax).toBeGreaterThan(0);
  expect(opened).toMatchObject({ scrollTop: 0, title: true, version: true, ok: true, focused: true });

  // 바쁜 컴퓨터에서는 Chromium의 키보드 스크롤이 움직이지 않고 끝나기도 한다. 그때는 다시 누른다.
  const scrollWith = (key: string, top: number) => expect(async () => {
    await page.keyboard.press(key);
    await expect.poll(async () => (await view(page)).scrollTop, { timeout: 1000 }).toBe(top);
  }).toPass({ timeout: 10_000 });
  await scrollWith("End", opened.scrollMax);
  expect(await view(page)).toMatchObject({ ok: true, focused: true });

  await scrollWith("Home", 0);
  expect(await view(page)).toMatchObject({ title: true, version: true, ok: true });

  // 초점은 그대로 확인 단추에 있어 Enter로 닫힌다.
  await page.keyboard.press("Enter");
  await expect(page.locator(".about-dialog")).toHaveCount(0);
});

test("탭에 초점을 둔 채 정보를 열면 Tab으로 순환하고 Escape 후 탭으로 복귀한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const tab = page.getByRole("tab", { selected: true });
  await tab.focus();
  // 네이티브 메뉴의 onAbout과 같은 경로로 연다.
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "about", version: "0.1.28" });
  });
  const dialog = page.locator(".about-dialog");
  const confirm = dialog.locator(".about-footer button");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.locator(".about-version")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  // 터미널로 초점을 옮기는 예약 작업까지 끝난 뒤 확인한다.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(tab).toBeFocused({ timeout: 1000 });
});

test("버전 복사를 클릭해 실패하면 수동 복사 칸으로 이동하고 재시도 성공 후에도 초점이 남는다", async ({ page }) => {
  await openAbout(page, 1280, 800);
  await page.evaluate(() => {
    let first = true;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText() {
        if (first) {
          first = false;
          throw new Error("denied");
        }
      },
    } });
  });
  const copy = page.locator(".about-version");
  await copy.click();
  const manual = page.locator(".about-manual-copy input");
  await expect(manual).toBeVisible();
  await expect(manual).toBeFocused({ timeout: 1000 });
  await copy.click();
  await expect(manual).toHaveCount(0);
  await expect(copy).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Escape");
  await expect(page.locator(".about-dialog")).toHaveCount(0);
});

test("기본 창(1280×800): 넘칠 것이 없고 모두 보인다", async ({ page }) => {
  await openAbout(page, 1280, 800);
  expect(await view(page)).toMatchObject({ scrollTop: 0, scrollMax: 0, title: true, version: true, ok: true, focused: true });
});
