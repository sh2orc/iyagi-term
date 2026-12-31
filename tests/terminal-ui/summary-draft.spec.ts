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

test("요약 1,000건에서 화면 밖 제안 렌더링을 미루고 마지막 행까지 스크롤하면 키보드로 접근할 수 있다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium의 contentVisibilityAuto 검사");
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/features/summary/summaryStore.ts";
    const { useSummaryStore } = await import(path);
    const client = window.__mockDaemon!.client;
    const snapshot = await client.systemSnapshot();
    const row = snapshot.workloads.find(workload => workload.session_id)!;
    const items = Array.from({ length: 1000 }, (_, i) => ({
      session_id: `bench-${i}`, enabled: true, status: "working" as const, summary: `progress ${i}`,
      needs_attention: false, suggested_input: `echo ${i}`, source_seq: "1", updated_at_ms: 1, stale: false,
    }));
    const workloads = items.map(({ session_id }) => ({ ...row, session_id, title: session_id }));
    client.systemSnapshot = async () => ({ ...snapshot, workloads });
    client.summaryList = async () => ({ items });
    useSummaryStore.getState().open("local");
  });
  const rows = page.locator(".summary-item");
  await expect(rows).toHaveCount(1000);
  const preview = rows.last().locator("pre");
  await preview.waitFor({ state: "attached" });
  const rendered = () => preview.evaluate(el => el.checkVisibility({ contentVisibilityAuto: true }));
  expect(await rendered()).toBe(false);
  await page.locator(".summary-panel").evaluate(panel => { panel.scrollTop = panel.scrollHeight; });
  await expect.poll(rendered).toBe(true);
  await expect(preview).toBeInViewport();
  await expect(preview).toHaveText("echo 999");
  await rows.last().locator("button[aria-busy]").focus();
  await page.keyboard.press("Tab");
  await expect(preview).toBeFocused();
});

test("키보드로 새로 생성한 긴 제안의 끝까지 확인하고 입력창에 넣는다", async ({ page, browserName }) => {
  await openSuggestion(page);
  const item = page.locator(".summary-list .summary-item");
  const run = item.getByRole("button", { name: "지금 요약" });
  await expect(run).toBeEnabled();
  const command = "echo " + "long argument ".repeat(80) + "end";
  await page.evaluate(text => {
    const client = window.__mockDaemon!.client;
    const list = client.summaryList!.bind(client);
    client.summaryRunNow = async sessionId => {
      const { items: [record] } = await list({ session_ids: [sessionId] });
      const next = { ...record, suggested_input: text, updated_at_ms: 2 };
      client.summaryList = async () => ({ items: [next] });
      return next;
    };
  }, command);
  await run.press("Enter");
  const preview = item.locator("pre");
  await expect(preview).toHaveText(command);
  expect(await preview.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.keyboard.press(tab);
  await expect(preview).toBeFocused();
  const target = await item.locator("header strong").innerText() || await item.getAttribute("data-session-id");
  await expect.soft(preview).toHaveRole("group", { timeout: 500 });
  await expect.soft(preview).toHaveAccessibleName(`AI 명령 제안 — ${target}`, { timeout: 500 });
  // CPU가 바쁜 Chromium은 End의 부드러운 스크롤을 움직이지 않은 채 끝내기도 한다(scrollend만 온다). 끝에 닿을 때까지 다시 누른다.
  await expect(async () => {
    await page.keyboard.press("End");
    await expect.poll(() => preview.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop), { timeout: 1000 }).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 10_000 });
  await page.keyboard.press(tab);
  const insert = item.getByRole("button", { name: "입력창에 넣기" });
  await expect(insert).toBeFocused();
  await expect.soft(insert).toHaveAccessibleName(`입력창에 넣기 — ${target}`, { timeout: 500 });
  await page.keyboard.press("Enter");
  const editor = item.getByRole("textbox", { name: "전송할 초안" });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(command);
});

test("미리보기의 Enter와 Space는 제안을 적용하지 않고 적용 버튼의 Space는 초안 끝으로 이동한다", async ({ page, browserName }) => {
  await openSuggestion(page);
  const item = page.locator(".summary-list .summary-item");
  const preview = item.getByRole("group", { name: /AI 명령 제안/ });
  const editor = item.getByRole("textbox", { name: "전송할 초안" });
  await preview.focus();
  for (const key of ["Enter", "Space"]) {
    await page.keyboard.press(key);
    await expect(preview).toBeFocused();
    await expect(editor).toHaveCount(0);
  }
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(item.getByRole("button", { name: "입력창에 넣기" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("echo safe");
  await page.keyboard.type("-edited");
  await expect(editor).toHaveValue("echo safe-edited");
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [] });
});

test("이전 제안을 다시 적용하는 동안 지운 초안을 늦은 응답이 되살리지 않는다", async ({ page }) => {
  await openSuggestion(page);
  const insert = page.getByRole("button", { name: "입력창에 넣기" });
  const editor = page.getByRole("textbox", { name: "전송할 초안" });
  await insert.click();
  await editor.fill("echo edited");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const list = client.summaryList!.bind(client);
    const pending = new Promise<void>(resolve =>
      window.addEventListener("resume-summary", () => resolve(), { once: true }));
    client.summaryList = async params => {
      await pending;
      return list(params);
    };
  });
  await insert.click();
  await expect(insert).toBeDisabled();
  await editor.fill("");
  await page.evaluate(() => window.dispatchEvent(new Event("resume-summary")));
  await expect(insert).toBeEnabled();
  expect(await editor.inputValue()).toBe("");
  await expect(page.getByRole("alert").filter({ hasText: "초안이 변경되어 제안을 넣지 않았습니다" })).toBeVisible();
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [] });
  await insert.click();
  await expect(editor).toHaveValue("echo safe");
});

test("저장된 AI 제안 초안을 키보드로 열면 바로 이어서 편집할 수 있다", async ({ page }) => {
  await openSuggestion(page);
  const panel = page.locator(".summary-panel");
  await expect(panel.getByRole("button", { name: "입력창에 넣기" })).toBeEnabled();
  await panel.locator(".summary-item").evaluate(async item => {
    const load = (path: string) => import(path);
    const { useDraftStore } = await load("/src/features/summary/draftStore.ts");
    useDraftStore.getState().stage("local", item.getAttribute("data-session-id"), "echo safe", { sourceSeq: "1", updatedAtMs: 1 });
  });
  await panel.getByRole("button", { name: "작성 중인 글 열기" }).press("Enter");
  const editor = panel.getByRole("textbox", { name: "전송할 초안" });
  await expect(editor).toBeFocused();
  await page.keyboard.type("-edited");
  await expect(editor).toHaveValue("echo safe-edited");
});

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

test("요약 행이 만들어지는 순간 초점을 받아도 초점이 나간 뒤 그대로 보이고 눌린다", async ({ page }) => {
  // WebKit은 첫 화면 갱신 전에 초점을 받은 content-visibility: auto 행을 초점이 안에 있을 때만 그렸다.
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      // 행은 요약을 받기 전에 먼저 만들어진다. 그때부터 있는 체크박스에 초점을 준다.
      const control = document.querySelector<HTMLInputElement>(".summary-item input");
      if (!control) return;
      observer.disconnect();
      // Tab 이동과 자동화 도구처럼 스타일을 계산한 뒤 초점을 준다.
      void getComputedStyle(control).display;
      control.focus();
    });
    observer.observe(document, { subtree: true, childList: true });
  });
  await openSuggestion(page);
  const panel = page.locator(".summary-panel");
  const insert = panel.getByRole("button", { name: "입력창에 넣기" });
  await expect(panel.locator(".summary-item input")).toBeFocused();
  await insert.waitFor();
  await panel.getByRole("button", { name: "요약 닫기" }).focus();
  // 초점이 나간 결과는 다음 화면 갱신에 반영된다.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await insert.evaluate(el => el.checkVisibility({ contentVisibilityAuto: true }))).toBe(true);
  await insert.click();
  await expect(panel.getByRole("textbox", { name: "전송할 초안" })).toHaveValue("echo safe");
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

test("초안 편집 중 사용자 지정 붙여넣기가 여러 줄을 터미널로 보내지 않는다", async ({ page }) => {
  await openSuggestion(page);
  await page.getByRole("button", { name: "입력창에 넣기" }).press("Enter");
  const editor = page.getByRole("textbox", { name: "전송할 초안" });
  await expect(editor).toBeFocused();
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { usePreferences } = await load("/src/store/preferences.ts");
    usePreferences.getState().setShortcutOverride("paste", { code: "KeyG", ctrl: true, meta: false, shift: true });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { readText: async () => "echo one\necho two\n" },
    });
  });
  await page.keyboard.press("Control+Shift+g");
  await expect(editor).toHaveValue("echo safe");
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [] });

  await page.getByRole("textbox", { name: "터미널 입력" }).focus();
  await page.keyboard.press("Control+Shift+g");
  await expect.poll(async () => (await probe(page)).unguarded).toEqual(["echo one\recho two\r"]);
});

test("생성 중 터미널을 바꾸고 요약을 닫은 뒤 재연결하면 이전 응답이 새 제안을 덮지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Host A"));
  await page.getByTestId("new-tab-button").click();
  await page.locator(".shell-picker .host-select").selectOption("host-a");
  await page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)").click();
  await expect(page.locator('.terminal-pane:has(.host-badge) .pane-body[data-phase="live"]:visible')).toBeVisible();

  const pending = await page.evaluateHandle(async () => {
    const path = "/src/features/summary/summaryStore.ts";
    const { useSummaryStore, summaryFor } = await import(path);
    const hosts = window.__mockHosts!;
    const client = hosts.client("host-a");
    const snapshot = await client.systemSnapshot();
    const sessionId = snapshot.workloads.find(row => row.session_id)!.session_id!;
    const record = {
      session_id: sessionId, enabled: true, status: "working" as const, summary: "progress",
      needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false, suggested_input: "echo first",
    };
    client.summaryList = async () => ({ items: [record] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    const result = gate.then(() => ({ ...record, updated_at_ms: 3, suggested_input: "echo late" }));
    client.summaryRunNow = () => {
      started = true;
      return result;
    };
    useSummaryStore.getState().open("host-a");
    return {
      started: () => started,
      reopen() {
        hosts.add("host-a", "Host A");
        const next = hosts.client("host-a");
        next.systemSnapshot = async () => snapshot;
        next.summaryList = async () => ({ items: [{ ...record, updated_at_ms: 2, suggested_input: "echo new" }] });
        useSummaryStore.getState().open("host-a");
      },
      async finish() {
        release();
        await result;
        return summaryFor("host-a", sessionId)?.suggested_input;
      },
    };
  });
  const panel = page.locator(".summary-panel");
  const preview = panel.locator(".summary-item pre");
  await expect(preview).toHaveText("echo first");
  await panel.getByRole("button", { name: "지금 요약" }).click();
  await expect.poll(() => pending.evaluate(request => request.started())).toBe(true);
  const tabs = page.getByRole("tab");
  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await panel.getByRole("button", { name: "요약 닫기" }).click();
  await expect(panel).toHaveCount(0);
  await expect(tabs).toHaveCount(2);
  await pending.evaluate(request => request.reopen());
  await expect(preview).toHaveText("echo new");
  expect(await pending.evaluate(request => request.finish())).toBe("echo new");
  await expect(preview).toHaveText("echo new");
});

test("초안에서 복사할 때 터미널에 남은 선택 내용을 대신 복사하지 않는다", async ({ page }) => {
  await openSuggestion(page);
  await page.getByRole("button", { name: "입력창에 넣기" }).press("Enter");
  const editor = page.getByRole("textbox", { name: "전송할 초안" });
  await expect(editor).toBeFocused();
  const writes = await page.evaluateHandle(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { panes, focusedLeafId } = (await import(path)).useWorkbenchStore.getState();
    const copied: string[] = [];
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true, value: async (text: string) => { copied.push(text); },
    });
    const client = window.__mockDaemon!.client as import("../../src/features/daemon/mockClient").MockDaemonClient;
    client.emitProgramOutput(panes[focusedLeafId].sessionId, new TextEncoder().encode("\x1b[2J\x1b[Hterminalword\r\n"));
    return copied;
  });
  const darwin = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  const copy = darwin ? "Meta+c" : "Control+Shift+c";
  const screen = (await page.locator(".terminal-view .xterm-screen").first().boundingBox())!;
  await expect(async () => {
    await page.mouse.dblclick(screen.x + 3, screen.y + 5);
    await page.keyboard.press(copy);
    expect(await writes.jsonValue()).toContain("terminalword");
  }).toPass({ timeout: 3000 });

  await editor.selectText();
  await expect(editor).toBeFocused();
  const before = await writes.jsonValue();
  await page.keyboard.press(copy);
  expect(await writes.jsonValue()).toEqual(before);
});
