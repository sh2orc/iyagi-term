import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

type Probe = { unguarded: string[]; guarded: { text: string; outcome: string }[] };
const probe = (page: import("@playwright/test").Page) => page.evaluate(() => (window as unknown as { __draftProbe: Probe }).__draftProbe);

test("a reviewed summary draft reaches the terminal only through the guarded send, and only while the screen is unchanged", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const { useSummaryStore } = await load("/src/features/summary/summaryStore.ts");
    const state = useWorkbenchStore.getState();
    const sessionId = state.panes[state.focusedLeafId].sessionId;
    const client = window.__mockDaemon!.client;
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
    // The suggestion was written for the screen as it is now (journal seq at this point).
    const journal = (client as unknown as { sessions: Map<string, { records: unknown[] }> }).sessions.get(sessionId)!;
    const sourceSeq = String(journal.records.length);
    client.summaryList = async () => ({ items: [{
      session_id: sessionId, enabled: true, status: "working", summary: "progress", needs_attention: false,
      suggested_input: "echo safe", source_seq: sourceSeq, updated_at_ms: 1, stale: false,
    }] });
    useSummaryStore.getState().open("local");
  });
  const panel = page.locator(".summary-panel");
  const editor = panel.getByRole("textbox", { name: "전송할 초안" });

  // Inserting only fills the editor; nothing reaches the terminal.
  await panel.getByRole("button", { name: "입력창에 넣기" }).click();
  await expect(editor).toHaveValue("echo safe");
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [] });

  // The person's explicit send goes through the guarded call while the screen is unchanged.
  await editor.fill("echo reviewed");
  await panel.getByRole("button", { name: "초안 전송" }).click();
  await expect(editor).toHaveCount(0);
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [{ text: "echo reviewed\r", outcome: "sent" }] });

  // The echo is new output after the suggestion's screen: the same draft is now refused.
  await panel.getByRole("button", { name: "입력창에 넣기" }).click();
  await expect(editor).toHaveValue("echo safe");
  await panel.getByRole("button", { name: "초안 전송" }).click();
  await expect(panel.getByRole("alert").filter({ hasText: "검토한 뒤 터미널에 새 출력이 생겨 보내지 않았습니다" })).toBeVisible();
  await expect(editor).toHaveValue("echo safe");

  // A daemon without the guarded call never falls back to plain terminal input.
  await page.evaluate(() => { window.__mockDaemon!.client.summaryDraftSend = undefined; });
  await panel.getByRole("button", { name: "초안 전송" }).click();
  await expect(panel.getByRole("alert").filter({ hasText: "안전한 초안 전송을 지원하지 않습니다" })).toBeVisible();
  await expect(editor).toHaveValue("echo safe");
  expect(await probe(page)).toEqual({
    unguarded: [],
    guarded: [{ text: "echo reviewed\r", outcome: "sent" }, { text: "echo safe\r", outcome: "OUTPUT_CHANGED" }],
  });
});
