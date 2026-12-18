import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "./helpers";

test("미션 메시지를 편집할 때 분할 창 이동 단축키가 브라우저의 커서 이동과 선택을 가로채지 않는다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("toggle-lead").click();
  const composer = page.getByTestId("lead-composer");
  await composer.fill("alpha bravo");
  await composer.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));

  const mac = process.platform === "darwin";
  await composer.press(mac ? "Meta+ArrowLeft" : "Control+Shift+ArrowLeft");

  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("alpha bravo");
  // macOS에서는 줄 처음으로 이동하고, 그 외에는 앞 단어를 선택한다.
  expect(await composer.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]))
    .toEqual(mac ? [0, 0] : [6, 11]);
});

test("메인 대화에서 키보드로 보내기 버튼을 누르면 입력칸으로 돌아와 이어 쓸 수 있다", async ({ page, browserName }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("toggle-lead").click();
  const composer = page.getByTestId("lead-composer");
  await composer.fill("진행 상황을 알려 주세요");
  const send = page.getByTestId("lead-send");
  await expect(send).toBeEnabled();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(send).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(composer).toHaveValue("");
  await expect(composer).toBeFocused();
  await page.keyboard.insertText("다음 요청");
  await expect(composer).toHaveValue("다음 요청");
});

test("미션 입력칸의 붙여넣기 단축키는 브라우저의 paste 이벤트를 한 번 전달한다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("toggle-lead").click();
  const composer = page.getByTestId("lead-composer");
  await composer.fill("draft");
  const pastes = await composer.evaluateHandle(el => {
    const events: boolean[] = [];
    el.addEventListener("paste", event => {
      // 시스템 클립보드 내용은 넣지 않고 브라우저가 보낸 이벤트만 확인한다.
      event.preventDefault();
      events.push(event.isTrusted);
    });
    return events;
  });

  await composer.press(process.platform === "darwin" ? "Meta+v" : "Control+Shift+v");
  expect(await pastes.jsonValue()).toEqual([true]);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("draft");
});

test("⌘F는 터미널 탭에서만 터미널 검색을 열고 미션 탭에서는 브라우저 찾기를 허용한다", async ({ page }) => {
  // 다른 OS의 CI에서도 브라우저 찾기와 터미널 검색이 같은 macOS 조합을 확인한다.
  if (process.platform !== "darwin") {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", { value: "MacIntel" });
      Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh)" });
    });
  }
  await prepare(page);
  await page.locator('.pane-body[data-phase="live"]').click();
  await page.keyboard.press("Meta+f");
  const search = page.getByRole("dialog", { name: "터미널 검색" });
  await expect(search).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(search).toHaveCount(0);

  await seedAndOpen(page, { agents: 1 });
  const keys = await page.evaluateHandle(() => {
    const events: KeyboardEvent[] = [];
    window.addEventListener("keydown", event => {
      if (event.code === "KeyF") events.push(event);
    }, true);
    return events;
  });
  await page.getByTestId("toggle-lead").press("Meta+f");
  expect(await keys.evaluate(events => events.map(event => event.defaultPrevented))).toEqual([false]);
  await expect(search).toHaveCount(0);
});
