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
  const search = page.getByRole("searchbox", { name: "규칙 이름·보낼 내용·조건 문구·AI 목표·터미널 검색" });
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

test("좁은 화면의 빈 목록에서 아래에 있는 규칙 작성 폼으로 이동한다", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 600 });
  await prepare(page);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  const empty = page.locator(".automation-side .automation-empty").filter({ hasText: "아직 규칙이 없습니다" });
  const heading = page.locator("#automation-form-title");
  await expect(empty).toBeVisible();
  expect((await heading.boundingBox())!.y).toBeGreaterThan((await empty.boundingBox())!.y);
  await expect(empty).not.toContainText("왼쪽");
  await page.getByRole("button", { name: "규칙 작성으로 이동" }).press("Enter");
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
});

test("검색 중 마지막 규칙이 삭제되어도 키보드로 검색을 지운 뒤 초점을 유지한다", async ({ page }) => {
  const { id, search, clear } = await openRuleSearch(page);
  await search.fill("missing");
  await clear.focus();
  await page.evaluate(id => window.__mockDaemon!.client.automationDelete({ rule_id: id }), id);
  await expect(page.getByText("아직 규칙이 없습니다.", { exact: true })).toBeVisible();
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

test("규칙 검색은 보조 기술 수정자 Escape를 양보하고 결과 수와 목록을 연결한다", async ({ page }) => {
  const { search } = await openRuleSearch(page);
  await search.fill("Release");
  await expect(search).toHaveAttribute("aria-keyshortcuts", "Escape");
  await expect(search).toHaveAttribute("aria-describedby", "automation-rule-search-count");
  await expect(search).toHaveAttribute("aria-controls", "automation-rule-results");
  await expect(page.locator("#automation-rule-search-count")).toHaveAttribute("aria-live", "polite");
  await expect(page.locator("#automation-rule-results")).toBeVisible();

  for (const modifier of ["Control", "Meta", "Alt"]) {
    await search.press(`${modifier}+Escape`);
    await expect(search).toHaveValue("Release");
    await expect(search).toBeFocused();
  }
  await search.press("Escape");
  await expect(search).toHaveValue("");

  await search.fill("missing");
  await expect(search).not.toHaveAttribute("aria-controls", "automation-rule-results");
  await expect(search).toHaveAttribute("aria-describedby", "automation-rule-search-count");
  await expect(page.locator("#automation-rule-search-count")).toHaveText("전체 1개 중 0개");
});
