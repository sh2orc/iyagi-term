import { expect, test } from "@playwright/test";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

test("검색한 AI 규칙이 삭제 확인 중 바뀌면 다시 확인하고 목록과 기록의 필터를 유지한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const create = (name: string) => client.automationCreate({ spec: {
      name, target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "작업 분석" }, submit: true, pause_on_user_input: true,
    } });
    const rule = await create("Release");
    await create("Docs");
    const remove = client.automationDelete.bind(client);
    const deletions: string[] = [];
    let finishDelete!: () => void;
    const pending = new Promise<void>(resolve => { finishDelete = resolve; });
    client.automationDelete = async params => {
      deletions.push(params.rule_id);
      await pending;
      return remove(params);
    };
    return {
      id: rule.rule_id, deletions, finishDelete,
      async edit() {
        await client.automationUpdate({
          rule_id: rule.rule_id, spec: { ...rule.spec, name: "Release v2", writer: { goal: "새 분석" } },
        });
      },
    };
  });
  await page.locator(".automation-button").click();
  const search = page.getByRole("searchbox", { name: /규칙 이름/ });
  const card = page.locator(".automation-rule");
  await search.fill("분석 release");
  await expect(card).toHaveCount(1);
  const history = page.locator(".automation-history-disclosure");
  await history.locator(":scope > summary").press("Enter");
  const filter = history.locator(".automation-history-head select");
  const id = await probe.evaluate(p => p.id);
  await filter.selectOption(id);
  await expandRuleCard(card);
  const remove = card.getByRole("button", { name: /^삭제/ });
  const confirm = card.getByRole("button", { name: /^한 번 더 누르면 삭제/ });
  await remove.press("Enter");
  await expect(confirm).toBeFocused();
  await probe.evaluate(p => p.edit());
  await expect(card.locator(".automation-rule-title")).toHaveText("Release v2");
  await expect(remove).toBeFocused();
  await expect(filter.locator("option:checked")).toHaveText("Release v2");
  await page.keyboard.press("Enter");
  await expect(confirm).toBeFocused();
  expect(await probe.evaluate(p => p.deletions)).toEqual([]);

  await page.keyboard.press("Enter");
  await expect.poll(() => probe.evaluate(p => p.deletions)).toEqual([id]);
  await expect(remove).toBeDisabled();
  await probe.evaluate(p => p.finishDelete());
  await expect(card).toHaveCount(0);
  await expect(search).toBeFocused();
  expect(await probe.evaluate(p => p.deletions)).toEqual([id]);
  await expect(search).toHaveValue("분석 release");
  await expect(page.getByText("검색어와 일치하는 규칙이 없습니다.")).toBeVisible();
  await expect(filter).toHaveValue(id);
  await page.getByRole("button", { name: "규칙 검색 지우기" }).click();
  await expect(card.locator(".automation-rule-title")).toHaveText("Docs");
});
