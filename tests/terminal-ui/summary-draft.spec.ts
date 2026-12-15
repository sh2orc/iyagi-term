import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import { editDuringSummaryRefresh, probe, type Probe } from "./summaryDraft";

async function openSuggestion(page: Page) {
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
      recorded.unguarded.push(new TextDecoder().decode(Uint8Array.from(atob(params.data_b64), c => c.charCodeAt(0))));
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
}

test("제안을 넣을 때 터미널에서 확정된 한글을 한 번만 전달한다", async ({ page, browserName }) => {
  await openSuggestion(page);
  const terminal = page.locator(".pane-body .xterm-helper-textarea").first();
  await terminal.focus();
  await page.keyboard.type("abc");
  if (browserName === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    for (const text of ["ㅎ", "하", "한"]) {
      await cdp.send("Input.imeSetComposition", { text, selectionStart: 1, selectionEnd: 1 });
    }
  } else {
    // WebKit에는 CDP가 없어 확정과 blur가 같은 태스크에서 일어나는 순서를 재현한다.
    await terminal.evaluate((field: HTMLTextAreaElement) => {
      const prefix = field.value;
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      for (const data of ["ㅎ", "하", "한"]) {
        field.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data }));
        field.value = prefix + data;
        field.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true, inputType: "insertCompositionText", data }));
      }
      field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "한" }));
      field.blur();
    });
  }
  await page.locator(".summary-panel").getByRole("button", { name: "입력창에 넣기" }).click();
  await expect(page.getByRole("textbox", { name: "전송할 초안" })).toHaveValue("echo safe");
  await terminal.focus();
  await page.keyboard.type("z");
  await expect.poll(async () => (await probe(page)).unguarded.join("")).toBe("abc한z");
  expect((await probe(page)).guarded).toEqual([]);
});

test("a reviewed summary draft reaches the terminal only through the guarded send, and only while the screen is unchanged", async ({ page }) => {
  await openSuggestion(page);
  const panel = page.locator(".summary-panel");
  const editor = panel.getByRole("textbox", { name: "전송할 초안" });

  // Inserting only fills the editor; nothing reaches the terminal.
  const insert = panel.getByRole("button", { name: "입력창에 넣기" });
  await insert.focus();
  await page.keyboard.down("Enter");
  await expect(editor).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(editor).toHaveValue("echo safe");
  await page.keyboard.type("-edited");
  await expect(editor).toHaveValue("echo safe-edited");
  await insert.press("Enter");
  await expect(panel.getByRole("alert").filter({ hasText: "전송하지 않은 글이 있습니다" })).toBeVisible();
  await expect(editor).toHaveValue("echo safe-edited");
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [] });

  const send = panel.getByRole("button", { name: "초안 전송" });
  // Clearing a suggestion must never send a bare Enter to the terminal.
  await editor.fill("   ");
  await editor.press("Enter");
  await expect(panel.getByRole("alert").filter({ hasText: "빈 초안은 보내지 않습니다" })).toBeVisible();
  await expect(editor).toHaveValue("   ");
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [] });
  await test.step("editing during refresh cancels the pending send", () => editDuringSummaryRefresh(page, editor, send));
  // Only a new explicit send can submit the corrected text.
  await send.click();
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
  await editor.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(await probe(page)).toEqual({
    unguarded: [],
    guarded: [{ text: "echo reviewed\r", outcome: "sent" }, { text: "echo safe\r", outcome: "OUTPUT_CHANGED" }],
  });
});

test("요약 생성 중 다른 터미널을 열고 원래 터미널을 종료하면 늦은 제안이 다시 나타나지 않는다", async ({ page }) => {
  await openSuggestion(page);
  const item = page.locator(".summary-panel .summary-item");
  await expect(item.locator("pre")).toHaveText("echo safe");
  const pending = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const request = { started: false, release };
    client.summaryRunNow = async sessionId => {
      const { items: [record] } = await client.summaryList!({ session_ids: [sessionId] });
      request.started = true;
      await gate;
      const next = { ...record, updated_at_ms: 2, suggested_input: "echo late" };
      // 실제 데몬과 같은 순서로 갱신 이벤트를 먼저 보내고 요청 결과를 반환한다.
      const events = client as unknown as { emit(event: unknown): void; flush(): void };
      events.emit({ kind: "summary.updated", payload: { record: next } });
      events.flush();
      return next;
    };
    return request;
  });
  await item.getByRole("button", { name: "지금 요약" }).click();
  await expect.poll(() => pending.evaluate(request => request.started)).toBe(true);
  await page.getByTestId("new-tab-button").click();
  const tabs = page.getByRole("tab");
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await tabs.first().click({ button: "middle" });
  await page.getByRole("button", { name: "터미널도 종료", exact: true }).click();
  await expect(tabs).toHaveCount(1);
  await expect(item.locator("pre")).toHaveCount(0);
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect(page.locator('.pane-body[data-phase="live"]:visible')).toHaveCount(1);
  await pending.evaluate(request => request.release());
  await expect(item.getByRole("checkbox")).toBeEnabled();
  await expect(item.locator("pre")).toHaveCount(0);
  await expect(page.locator(".pane-header .summary-badge")).toHaveCount(0);
});
