import { expect, test } from "@playwright/test";
import { QRCodeSVG } from "qrcode.react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prepare } from "../mission-ui/helpers";

test("파일 형식 정보가 없는 초대 이미지도 손상 여부를 확인하고 QR을 가져온다", async ({ page }) => {
  const address = "100.64.4.5:47391";
  const value = `IYAGI1/${"AB".repeat(32)}/${address}/ABCDEF23/${Date.now() + 300_000}`;
  await page.setContent(renderToStaticMarkup(createElement(QRCodeSVG, { value, size: 360, marginSize: 4 })));
  const png = await page.locator("svg").screenshot();
  await prepare(page);
  await page.evaluate(`import("/src/store/workbenchStore.ts").then(m => m.useWorkbenchStore.getState().openSettings("hosts"))`);
  const card = page.locator(".host-join");
  const input = card.getByLabel("초대 코드", { exact: true });
  await input.fill("IYAGI1/AB12");
  const upload = (data: Buffer) => card.locator('input[type="file"]').first().evaluate((el: HTMLInputElement, bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)], "invite.png"));
    el.files = transfer.files;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, Array.from(data));

  await upload(Buffer.from("broken"));
  await expect(card.getByRole("alert")).toContainText("QR을 읽지 못했습니다");
  await expect(input).toHaveValue("IYAGI1/AB12");
  await upload(png);
  await expect(card.locator(".host-preview")).toContainText(address);
  await expect(input).toHaveValue(value);
  await expect(card.getByRole("alert")).toHaveCount(0);
});
