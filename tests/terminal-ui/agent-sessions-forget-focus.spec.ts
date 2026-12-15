import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openSessions(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => {
    const record = (n: number) => ({
      id: `rec-${n}`, workload_id: `w-${n}`, pty_session_id: `s-${n}`, agent: "claude", agent_session_id: `agent-session-000${n}`,
      cwd: "/work/iyagi", title: `대화 ${n}`, program: "claude", source: "registry", first_seen_at: "2026-12-09T00:00:00Z",
      last_seen_at: `2026-12-09T0${n}:00:00Z`, ended_at: `2026-12-09T0${n}:05:00Z`, end_reason: "workload_exited", active: false,
    });
    (window as unknown as { __mockDaemon: { client: { seedAgentSessions(records: unknown[]): void } } })
      .__mockDaemon.client.seedAgentSessions([record(1), record(2), record(3)]);
  });
  await page.evaluate(() =>
    import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openModal({ kind: "agent-sessions" })));
  await expect(page.locator(".agent-session-row")).toHaveCount(3);
}

test("검색 결과가 없거나 새로 고치는 동안 키보드로 돌아온 컨트롤에 현재 상태가 연결된다", async ({ page, browserName }) => {
  await openSessions(page);
  const dialog = page.locator(".agent-sessions-dialog");
  const search = dialog.getByRole("searchbox");
  const refresh = dialog.getByRole("button", { name: "목록 새로 고침" });
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.keyboard.press(tab);
  if (await dialog.getByRole("checkbox").count()) await page.keyboard.press(tab);
  await expect(search).toBeFocused();
  await page.keyboard.type("missing");
  const empty = "현재 목록에 검색어와 일치하는 세션이 없습니다.";
  await expect(dialog.getByRole("status")).toHaveText(empty);
  await page.keyboard.press(tab);
  await expect(refresh).toBeFocused();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const list = client.agentSessionList.bind(client);
    client.agentSessionList = async params => {
      await new Promise<void>(resolve => window.addEventListener("release-list", () => resolve(), { once: true }));
      return list(params);
    };
  });
  await page.keyboard.press("Enter");
  await expect(refresh).toBeFocused();
  await expect(refresh).toBeDisabled();
  await expect(dialog.getByRole("status")).toHaveText("불러오는 중…");
  await expect(refresh).toHaveAccessibleDescription("불러오는 중…");
  await page.evaluate(() => window.dispatchEvent(new Event("release-list")));
  await expect(refresh).toBeEnabled();
  await expect(refresh).toHaveAccessibleDescription("");
  await page.keyboard.press("Shift+" + tab);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("missing");
  await expect(search).toHaveAccessibleDescription(empty);
  await page.keyboard.press("Escape");
  await expect(search).toBeFocused();
  await expect(search).toHaveAccessibleDescription("");
  await expect(dialog.locator(".agent-session-row")).toHaveCount(3);
});

/**
 * 에이전트 대화 목록에서 키보드로 "제거"를 누르면 그 행의 단추와 함께 초점이 body로 빠졌다 — Esc가 대화상자에
 * 닿지 않았고, WebKit에서는 Tab이 뒤의 탭 막대로 나갔다. 이제 초점은 다음 행(다 지우면 닫기)에 남는다.
 */
test("에이전트 대화 기록을 키보드로 제거해도 초점이 대화상자에 남고 Esc로 닫힌다", async ({ page }) => {
  await openSessions(page);
  const rows = page.locator(".agent-session-row");
  const remove = (n: number) => page.getByRole("button", { name: `대화 ${n} 기록 제거` });

  await remove(2).focus();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(2);
  await expect(remove(1)).toBeFocused();
  // 마지막 행을 지우면 그 위 행으로.
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(1);
  await expect(remove(3)).toBeFocused();
  // 다 지우면 닫기로 — Esc가 대화상자에 닿는다.
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(0);
  await expect(page.locator(".modal").getByRole("button", { name: "닫기" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".modal")).toHaveCount(0);
});

test("제거 요청 중 검색어로 해당 행을 걸러내면 갱신 후에도 검색창에서 계속 입력한다", async ({ page, browserName }) => {
  await openSessions(page);
  const dialog = page.locator(".agent-sessions-dialog");
  const search = dialog.getByRole("searchbox");
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const list = client.agentSessionList.bind(client);
    client.agentSessionList = async params => {
      await new Promise<void>(resolve => window.addEventListener("release-reload", () => resolve(), { once: true }));
      return list(params);
    };
    const forget = client.agentSessionForget.bind(client);
    client.agentSessionForget = async params => {
      await new Promise<void>(resolve => window.addEventListener("release-forget", () => resolve(), { once: true }));
      return forget(params);
    };
  });
  await page.keyboard.press(tab);
  if (await dialog.getByRole("checkbox").count()) await page.keyboard.press(tab);
  await expect(search).toBeFocused();
  await page.keyboard.type("000");
  await page.keyboard.press(tab);
  await page.keyboard.press(tab);
  const remove = dialog.getByRole("button", { name: "대화 3 기록 제거" });
  await expect(remove).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(remove).toHaveAttribute("aria-busy", "true");
  await page.keyboard.press("Shift+" + tab);
  await page.keyboard.press("Shift+" + tab);
  await expect(search).toBeFocused();
  await page.keyboard.type("2");
  await expect(remove).toHaveCount(0);
  await expect(search).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("release-forget")));
  await expect(dialog.getByRole("status")).toHaveText("불러오는 중…");
  await expect(search).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("release-reload")));
  await expect(dialog.locator(".agent-session-label")).toHaveText("대화 2");
  await expect(search).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(search).toHaveValue("000");
  await expect(dialog.locator(".agent-session-label")).toHaveText(["대화 2", "대화 1"]);
});
