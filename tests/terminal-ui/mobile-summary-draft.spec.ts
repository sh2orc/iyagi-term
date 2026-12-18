import { expect, test } from "@playwright/test";
import { editDuringSummaryRefresh, probe, type Probe } from "./summaryDraft";

test("모바일 홈에서 공백 없는 요약과 입력 버튼이 세션 카드 안에 들어간다", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/");
  await page.locator(".mobile-host-card button.primary").first().click();
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();
  const summary = "buildoutput".repeat(8);
  await page.evaluate(text => {
    const client = window.__mockDaemon!.client;
    const session = (client as unknown as { sessions: Map<string, unknown> }).sessions.keys().next().value!;
    client.summaryList = async () => ({ items: [{
      session_id: session, enabled: true, status: "working", summary: text, needs_attention: false,
      suggested_input: "echo safe", source_seq: "1", updated_at_ms: 1, stale: false,
    }] });
  }, summary);
  await page.locator(".mobile-terminal-header button").first().click();
  const card = page.locator(".mobile-session", { hasText: summary });
  await expect(card.locator(".mobile-summary p")).toHaveText(summary);
  const insert = card.locator(".mobile-summary button");
  await expect(insert).toBeVisible();
  for (const width of [320, 360, 375]) {
    await page.setViewportSize({ width, height: 568 });
    expect(await card.evaluate(el => el.scrollWidth - el.clientWidth), `${width}px`).toBeLessThanOrEqual(1);
    await insert.scrollIntoViewIfNeeded();
    await expect(insert).toBeInViewport({ ratio: 1 });
  }
});

test("모바일에서 누르고 있던 Enter로 변경된 제안을 다시 선택하지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.locator(".mobile-host-card button.primary").first().click();
  const editor = page.locator(".mobile-input textarea");
  await expect(editor).toBeEnabled();
  const change = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    const session = (await client.systemSnapshot()).workloads.find(item => item.session_id)!;
    let suggestion = "echo first";
    client.summaryList = async () => ({ items: [{
      session_id: session.session_id!, enabled: true, status: "working", summary: "review", needs_attention: false,
      suggested_input: suggestion, source_seq: "1", updated_at_ms: 1, stale: false,
    }] });
    return () => { suggestion = "echo replacement"; };
  });
  await page.locator(".mobile-terminal-header button").first().click();
  const insert = page.locator(".mobile-summary button");
  const card = page.locator(".mobile-session", { has: insert });
  const preview = card.getByRole("textbox");
  const open = card.locator(".mobile-session-open");
  await open.focus();
  await page.keyboard.press("Tab");
  await expect(preview).toBeFocused();
  await expect(preview).toHaveValue("echo first");
  await expect(preview).toHaveAccessibleDescription(await card.locator(".mobile-suggestion small").innerText());
  await page.keyboard.press("Shift+Tab");
  await expect(open).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(preview).toBeFocused();
  await preview.fill("echo edited");
  await page.keyboard.press("Enter");
  await expect(preview).toHaveValue("echo edited\n");
  await page.keyboard.press("Tab");
  await expect(insert).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(preview).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(insert).toBeFocused();
  await change.evaluate(replace => replace());
  await page.keyboard.down("Enter");
  const warning = page.locator(".mobile-host-card [role=alert]");
  await expect(warning).toBeVisible();
  await expect(insert).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(insert).toBeFocused();
  await expect(warning).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(editor).toHaveValue("echo replacement");
});

test("phone: an AI draft is shown, edited and sent only by the person through the guarded send", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({ state: { custom: [], defaultProfileId: "powershell" }, version: 0 }));
  });
  await page.goto("/");
  await page.locator(".mobile-host-card").first().locator("button.primary").click();
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();

  // A summary suggests input for the screen as it is now; record every path into the terminal.
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const sessions = (client as unknown as { sessions: Map<string, { records: unknown[] }> }).sessions;
    const [sessionId, journal] = [...sessions][0];
    const recorded: Probe = { unguarded: [], guarded: [] };
    (window as unknown as { __draftProbe: Probe }).__draftProbe = recorded;
    const input = client.sessionInput.bind(client);
    client.sessionInput = async (params) => {
      recorded.unguarded.push(atob(params.data_b64));
      return input(params);
    };
    const guarded = client.summaryDraftSend!.bind(client);
    client.summaryDraftSend = async (params) => {
      const entry = { text: atob(params.data_b64), outcome: "sent" };
      recorded.guarded.push(entry);
      try {
        return await guarded(params);
      } catch (error) {
        entry.outcome = (error as { details?: { reason_code?: string } }).details?.reason_code ?? String(error);
        throw error;
      }
    };
    const sourceSeq = String(journal.records.length);
    client.summaryList = async () => ({ items: [{
      session_id: sessionId, enabled: true, status: "working", summary: "빌드 진행 중", needs_attention: false,
      suggested_input: "echo safe", source_seq: sourceSeq, updated_at_ms: 1, stale: false,
    }] });
  });
  const insert = async () => {
    await page.getByRole("button", { name: "호스트 홈으로" }).click();
    await page.getByRole("button", { name: "입력창에 넣기" }).click();
    const take = page.getByRole("button", { name: "입력 가져오기" });
    if (await take.isVisible()) await take.click();
    await expect(page.locator(".mobile-input textarea")).toBeEnabled();
  };

  await insert();
  const editor = page.locator(".mobile-input textarea");
  await expect(editor).toHaveValue("echo safe");
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [] });

  const send = page.getByRole("button", { name: "전송", exact: true });
  await test.step("editing during refresh cancels the pending send", () => editDuringSummaryRefresh(page, editor, send));
  await send.click();
  await expect(editor).toHaveValue("");
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [{ text: "echo reviewed\r", outcome: "sent" }] });

  // The echo changed the screen after the suggestion: the same draft is refused and kept.
  await insert();
  await expect(editor).toHaveValue("echo safe");
  await page.getByRole("button", { name: "전송", exact: true }).click();
  await expect(page.locator(".mobile-error")).toContainText("검토한 뒤 터미널에 새 출력이 생겨 보내지 않았습니다");
  await expect(editor).toHaveValue("echo safe");
  expect(await probe(page)).toEqual({
    unguarded: [],
    guarded: [{ text: "echo reviewed\r", outcome: "sent" }, { text: "echo safe\r", outcome: "OUTPUT_CHANGED" }],
  });
});
