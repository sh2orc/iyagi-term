import { expect, test, type Page } from "@playwright/test";
import { QRCodeSVG } from "qrcode.react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prepare } from "../mission-ui/helpers";

async function qrImage(page: Page, value: string) {
  await page.setContent(renderToStaticMarkup(createElement(QRCodeSVG, { value, size: 360, marginSize: 4 })));
  return page.locator("svg").screenshot();
}

test("초대 QR 이미지 읽기에 실패하면 작성 중인 코드를 보존하고 정상 이미지로 재시도할 수 있다", async ({ page }) => {
  const prefix = `IYAGI1/${"AB".repeat(32)}/100.64.4.5:47391/ABCDEF23/`;
  const invite = prefix + (Date.now() + 300_000);
  const blank = await page.screenshot({ clip: { x: 0, y: 0, width: 100, height: 100 } });
  const unrelated = await qrImage(page, "https://example.org/");
  const expired = await qrImage(page, prefix + (Date.now() - 1000));
  const valid = await qrImage(page, invite);

  await prepare(page);
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openSettings("hosts");
  });
  const card = page.locator(".host-join");
  const input = card.getByLabel("초대 코드", { exact: true });
  const openImage = card.getByRole("button", { name: "QR 이미지 열기" });
  // 듣는 쪽이 늘 있어야 파일 창 가로채기가 켜져 있다 — 매번 켜면 Enter가 먼저 도착할 수 있다.
  page.on("filechooser", () => {});
  const upload = async (buffer: Buffer) => {
    const chooser = page.waitForEvent("filechooser");
    await page.keyboard.press("Enter");
    await (await chooser).setFiles({ name: "invite.png", mimeType: "image/png", buffer });
  };

  const draft = "IYAGI1/AB12CD34";
  await input.fill(draft);
  await openImage.focus();
  for (const [image, message] of [
    [blank, "QR을 읽지 못했습니다"],
    [unrelated, "초대 코드를 확인하세요"],
    [expired, "초대가 만료됐습니다"],
  ] as const) {
    await upload(image);
    await expect(card.getByRole("alert")).toContainText(message);
    await expect(input).toBeEditable();
    await expect(openImage).toBeFocused();
    expect(await input.inputValue()).toBe(draft);
    await expect(card.locator(".host-preview")).toHaveCount(0);
  }

  await upload(valid);
  await expect(card.locator(".host-preview")).toContainText("100.64.4.5:47391");
  await expect(input).toHaveValue(invite);
  await expect(card.getByRole("alert")).toHaveCount(0);
  const connect = card.getByRole("button", { name: "이 호스트에 연결" });
  await expect(connect).toBeEnabled();
  await expect(connect).toBeFocused({ timeout: 1500 });
  await expect(connect).toHaveAccessibleDescription(/100\.64\.4\.5:47391/);

  await card.getByRole("button", { name: "지우기" }).click();
  await expect(input).toHaveValue("");
  await expect(card.locator(".host-preview")).toHaveCount(0);
  await expect(openImage).toBeEnabled();

  const manual = card.locator("details:last-child summary");
  await manual.focus();
  await card.locator('input[type="file"]').first().setInputFiles({ name: "invite.png", mimeType: "image/png", buffer: valid });
  await expect(connect).toBeEnabled();
  await expect(manual).toBeFocused();
});
