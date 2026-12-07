import { expect, test } from "@playwright/test";
import { MISSION_TEXT_MAX_BYTES } from "../../src/features/missions/artifactUpload";
import { instrumentMissionSend, prepare, seedAndOpen, sendCount } from "./helpers";

test("긴 메시지 끝까지 보존하고 사용자가 한도에 맞게 줄인 뒤 한 번만 보낸다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  await instrumentMissionSend(page);
  await page.getByTestId("toggle-lead").click();
  const composer = page.getByTestId("lead-composer");
  const send = page.getByTestId("lead-send");
  await composer.click();
  await page.keyboard.insertText("a".repeat(MISSION_TEXT_MAX_BYTES - 1) + "bc");
  expect((await composer.inputValue()).slice(-2)).toBe("bc");
  await expect(composer).toHaveAttribute("aria-invalid", "true");
  await expect(send).toBeDisabled();
  await composer.press("Enter");
  expect(await sendCount(page)).toBe(0);

  await composer.press("Backspace");
  expect((await composer.inputValue()).length).toBe(MISSION_TEXT_MAX_BYTES);
  await expect(send).toBeEnabled();
  await send.click();
  await expect(composer).toHaveValue("");
  expect(await sendCount(page)).toBe(1);
});
