import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "./helpers";

test("미션 상세 결정 답변의 입력 안내 대비가 두 테마에서 유지된다", async ({ page }) => {
  await prepare(page);
  const mid = await seedAndOpen(page, { agents: 1 });
  await page.evaluate(async id => {
    await window.__mockDaemon!.openDecision(id, { question: "배포 환경을 알려주세요", options: [] });
  }, mid);
  await page.setViewportSize({ width: 320, height: 667 });
  await page.getByTestId("decision-banner-open").press("Enter");
  const field = page.getByTestId("decision-text");
  await expect(field).toBeVisible();
  await expect(field).toHaveAttribute("placeholder", /\S/);
  for (const theme of ["dark", "light"]) {
    const ratio = await field.evaluate((el, value) => {
      document.documentElement.dataset.theme = value;
      const ctx = document.createElement("canvas").getContext("2d")!;
      function paint(color: string) {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
          const v = channel / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const bg = paint(getComputedStyle(el).backgroundColor);
      const hint = getComputedStyle(el, "::placeholder");
      ctx.globalAlpha = Number(hint.opacity);
      const fg = paint(hint.color);
      return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
    }, theme);
    expect.soft(ratio, theme).toBeGreaterThanOrEqual(4.5);
  }
});

test("좁은 화면에서 결정 답변을 키보드로 다시 보내고 작업으로 돌아간다", async ({ page }) => {
  await prepare(page);
  const requests = await page.evaluateHandle(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    const mid = await daemon.seedMission({ agents: 1 });
    await daemon.openDecision(mid, { question: "배포 환경을 알려주세요", options: [] });
    daemon.openMissionTab(mid);
    const client = daemon.client;
    const save = client.missionDecisionAnswer.bind(client);
    const attempts: string[] = [];
    client.missionDecisionAnswer = async (request) => {
      attempts.push(request.answer_ref!.sha256);
      if (attempts.length === 1) throw new Error("gateway");
      return save(request);
    };
    return attempts;
  });

  await page.getByTestId("mission-page").waitFor();
  await page.setViewportSize({ width: 320, height: 667 });
  await page.getByTestId("decision-banner-open").press("Enter");
  const field = page.getByTestId("decision-text");
  await expect(field).toHaveAccessibleName("답변");
  await expect(field).toHaveAccessibleDescription("내용을 입력해야 보낼 수 있습니다.");
  await page.keyboard.press("Tab");
  await expect(field).toBeFocused();
  await page.keyboard.insertText("먼저 스테이징에 배포");
  await page.keyboard.press("Tab");
  const send = page.getByTestId("decision-text-send");
  await expect(send).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("decision-footer").getByRole("alert")).toBeInViewport();
  await expect(field).toHaveValue("먼저 스테이징에 배포");
  await expect(send).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("decision-saved")).toHaveText("답변을 저장했습니다");
  const attempts = await requests.jsonValue();
  expect(attempts[0]).toBeTruthy();
  expect(attempts).toEqual([attempts[0], attempts[0]]);
  await expect(page.locator('.mission-workspace-nav > button[aria-pressed="true"]')).toBeFocused();
});
