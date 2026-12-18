import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

test("낮은 창에서 결정 선택지가 질문을 덮지 않고 마지막 선택지까지 조작할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await page.evaluate(id => window.__mockDaemon!.openDecision(id, {
    blocking: true,
    question: "기존 시스템과의 호환성을 유지하기 위해 적용할 정책을 선택해주세요. ".repeat(5),
    options: Array.from({ length: 4 }, (_, i) => ({
      id: "option" + i, label: "이전 버전의 모든 기능에 대한 호환성 유지 전략 " + i,
    })),
  }), missionId);
  await page.getByTestId("decision-banner-open").click();
  const panel = page.getByTestId("decision-panel");
  const question = panel.getByTestId("decision-question");
  await expect(question).toContainText("기존 시스템");
  await panel.evaluate(el => { el.scrollTop = 0; });
  await expect(question).toBeInViewport({ ratio: 1 });
  const footer = panel.getByTestId("decision-footer");
  expect(await question.evaluate(el => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(await footer.evaluate(el => el.getBoundingClientRect().top));
  const last = panel.getByTestId("decision-option").last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await last.click({ trial: true });
});
