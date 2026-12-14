import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openRuleSearch(page: Page) {
  await prepare(page);
  const id = await page.evaluate(async () => {
    const rule = await window.__mockDaemon!.client.automationCreate({ spec: {
      name: "Release", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "check the build", submit: true, pause_on_user_input: true,
    } });
    return rule.rule_id;
  });
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "규칙 이름·보낼 내용·AI 목표 검색" });
  const clear = page.getByRole("button", { name: "규칙 검색 지우기" });
  return { id, search, clear };
}

test("빈 검색 결과에서 Tab으로 고른 지우기 버튼의 Esc는 검색 칸으로 돌아온다", async ({ page, browserName }) => {
  const { search, clear } = await openRuleSearch(page);
  await search.fill("missing");
  await expect(page.getByText("검색어와 일치하는 규칙이 없습니다.")).toBeVisible();
  await search.press("Tab");
  // macOS WebKit에서 Tab이 입력 칸만 순회하는 설정도 확인한다.
  if (browserName === "webkit" && process.platform === "darwin" && !await clear.evaluate(el => el === document.activeElement)) {
    await search.press("Alt+Tab");
  }
  await expect(clear).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(page.locator(".automation-rule-title")).toHaveText("Release");
});

test("검색 칸에서 Esc를 길게 눌러도 한 번만 지우고 초점을 유지한다", async ({ page }) => {
  const { search } = await openRuleSearch(page);
  await search.fill("missing");
  await page.keyboard.down("Escape");
  await page.keyboard.down("Escape");
  await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await search.press("Escape");
  await expect(page.locator("#automation-title")).toBeFocused();
});

test("검색 중 마지막 규칙이 삭제되어도 키보드로 검색을 지운 뒤 초점을 유지한다", async ({ page }) => {
  const { id, search, clear } = await openRuleSearch(page);
  await search.fill("missing");
  await clear.focus();
  await page.evaluate(id => window.__mockDaemon!.client.automationDelete({ rule_id: id }), id);
  await expect(page.getByText("아직 규칙이 없습니다. 왼쪽에서 만들어 보세요.")).toBeVisible();
  await expect(clear).toBeFocused();
  await page.keyboard.press("Space");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(clear).toHaveCount(0);
});

test("갱신으로 검색 결과가 사라지면 그 카드에 있던 초점만 검색 칸으로 복원한다", async ({ page }) => {
  const { id, search } = await openRuleSearch(page);
  const rename = (name: string) => page.evaluate(async ({ id, name }) => {
    const client = window.__mockDaemon!.client;
    const { rules } = await client.automationList();
    const rule = rules.find(item => item.rule_id === id)!;
    await client.automationUpdate({ rule_id: id, spec: { ...rule.spec, name } });
  }, { id, name });
  await search.fill("Release");
  await page.locator(".automation-rule-toggle").click();
  const edit = page.locator(".automation-rule").getByRole("button", { name: /^편집(?: ·|$)/ });
  await edit.focus();
  await rename("Docs");
  await expect(edit).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("Release");

  await rename("Release");
  await edit.focus();
  const draft = page.locator("#automation-text");
  await draft.fill("작성 중");
  await rename("Docs");
  await expect(edit).toHaveCount(0);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("작성 중");
});
