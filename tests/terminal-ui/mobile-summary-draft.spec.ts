import { expect, test } from "@playwright/test";

type Probe = { unguarded: string[]; guarded: { text: string; outcome: string }[] };
const probe = (page: import("@playwright/test").Page) => page.evaluate(() => (window as unknown as { __draftProbe: Probe }).__draftProbe);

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

  await editor.fill("echo reviewed");
  await page.getByRole("button", { name: "전송", exact: true }).click();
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
