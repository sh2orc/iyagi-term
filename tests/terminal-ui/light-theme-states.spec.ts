import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 라이트 테마의 색 재조정(workbench.css의 `:root[data-theme="light"] …`)은 명시도가 높아, 같은 속성을 쓰는 상태 규칙까지
 * 덮었다. 그래서 라이트에서만 파일을 끌어 온 초점 창에 아무 표시가 없었고, 동시 입력 중인 초점 창의 테두리가 회색이었고, 놓을 수
 * 없는 자리가 놓을 수 있는 자리처럼 파랗게 칠해졌고, 알림 단추는 마우스를 올려도 그대로였다. 상태는 두 테마에서 똑같이 보여야 한다.
 */

async function open(page: Page, theme: "dark" | "light"): Promise<void> {
  await prepare(page);
  await page.evaluate(`import("/src/store/preferences.ts").then((m) => m.usePreferences.getState().setTheme("${theme}"))`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
}

/** 터미널을 둘로 나눈다. 초점은 새로 생긴 둘째 창에 있다. */
async function split(page: Page): Promise<Locator> {
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  const panes = page.locator(".terminal-pane");
  await expect(panes).toHaveCount(2);
  await expect(panes.nth(1)).toHaveClass(/focused/);
  // 새 창의 터미널이 붙기 전에는 그 위로 파일을 끌어도 표시되지 않는다 — 기계가 바쁠 때 흔들렸다.
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  return panes;
}

/** 팔레트 토큰이 지금 테마에서 내는 색. */
function token(page: Page, name: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.color = `var(${name})`;
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }, name);
}

function look(pane: Locator): Promise<{ border: string; shadow: string }> {
  return pane.evaluate((el) => ({ border: getComputedStyle(el).borderTopColor, shadow: getComputedStyle(el).boxShadow }));
}

/** 바탕색의 [빨강, 초록, 파랑, 불투명도]. */
function fill(el: Locator): Promise<number[]> {
  return el.evaluate((node) => (getComputedStyle(node).backgroundColor.match(/[\d.]+/g) ?? []).map(Number));
}

/** 파일을 그 창 위로 끈다(null이면 창 밖으로). 브라우저에는 Tauri의 끌기 사건이 없어, 앱이 그때 부르는 함수를 같은 좌표로 부른다. */
async function dragFileOver(page: Page, pane: Locator | null): Promise<void> {
  const box = pane && (await pane.boundingBox());
  await page.evaluate(async (at) => {
    const { leafIdAtPoint, markDropTarget } = await import("/src/features/terminal/dropPaste.ts");
    markDropTarget(at && leafIdAtPoint(at.x, at.y, document), document);
  }, box && { x: box.x + box.width / 2, y: box.y + box.height / 2 });
}

for (const theme of ["dark", "light"] as const) {
  test(`${theme}: 파일을 끌어 온 창은 초점이 있든 없든 강조색 테두리와 안쪽 링으로 보인다`, async ({ page }) => {
    await open(page, theme);
    const panes = await split(page);
    const accent = await token(page, "--accent");
    const rest = [await look(panes.nth(0)), await look(panes.nth(1))];
    for (const target of [0, 1]) {
      await dragFileOver(page, panes.nth(target));
      const marked = await look(panes.nth(target));
      expect(marked.border).toBe(accent);
      expect(marked.shadow).toContain("inset");
      expect(marked.shadow).toContain(accent);
      expect(await look(panes.nth(1 - target))).toEqual(rest[1 - target]);
    }
    await dragFileOver(page, null);
    expect([await look(panes.nth(0)), await look(panes.nth(1))]).toEqual(rest);
  });

  test(`${theme}: 동시 입력 중에는 초점 창도 경고색 테두리이고, 그 위로 파일을 끌면 강조색이 이긴다`, async ({ page }) => {
    await open(page, theme);
    const panes = await split(page);
    const warn = await token(page, "--warn");
    const rest = await look(panes.nth(1));
    await page.locator(".broadcast-toggle").click();
    expect((await look(panes.nth(0))).border).toBe(warn);
    expect((await look(panes.nth(1))).border).toBe(warn);
    await dragFileOver(page, panes.nth(1));
    expect((await look(panes.nth(1))).border).toBe(await token(page, "--accent"));
    await dragFileOver(page, null);
    expect((await look(panes.nth(1))).border).toBe(warn);
    await page.locator(".broadcast-toggle").click();
    expect(await look(panes.nth(1))).toEqual(rest);
  });

  test(`${theme}: 탭·창을 끌 때 놓을 수 없는 자리는 붉게, 놓을 수 있는 자리는 파랗게 칠한다`, async ({ page }) => {
    await open(page, theme);
    const rect = { left: 300, top: 200, width: 240, height: 120 };
    for (const preview of [{ kind: "zone", leafId: "leaf", zone: "center", rect }, { kind: "tab", tabId: "tab", rect }] as const) {
      for (const blocked of [false, true]) {
        await page.evaluate(async ({ preview, blocked }) => {
          const { useLayoutDragStore } = await import("/src/app/layoutDragSession.ts");
          useLayoutDragStore.setState({
            view: {
              source: { kind: "pane", leafId: "leaf" }, area: "workbench", title: "터미널", x: 420, y: 260,
              resolution: { action: null, blocked: blocked ? { key: "moveTarget.full", max: 10 } : null },
              preview, sourceRect: null, dwell: null,
            },
          });
        }, { preview, blocked });
        const place = page.locator(`.layout-drop-${preview.kind}${blocked ? ".blocked" : ":not(.blocked)"}`);
        await expect(place).toBeVisible();
        const [red, , blue, alpha] = await fill(place);
        expect(alpha).toBeGreaterThan(0);
        if (blocked) expect(red).toBeGreaterThan(blue);
        else expect(blue).toBeGreaterThan(red);
      }
    }
  });

  test(`${theme}: 알림 단추는 마우스를 올리면 바탕이 짙어진다`, async ({ page }) => {
    await open(page, theme);
    await page.evaluate(async () => {
      const { useNotificationStore } = await import("/src/features/notifications/notificationStore.ts");
      useNotificationStore.getState().push({
        id: "hover:1", kind: "intervention", title: "사용량 재개 확인", detail: null, at: new Date().toISOString(),
        sessionId: "session", notificationType: "quota_auto_resume_stale", acknowledged: false,
      });
    });
    await page.locator(".notif-bell").click();
    const action = page.locator(".notif-action");
    const [, , , rest] = await fill(action);
    await action.hover();
    const [, , , hovered] = await fill(action);
    expect(hovered).toBeGreaterThan(rest);
  });
}
