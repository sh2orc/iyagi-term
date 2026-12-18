import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function seedSessions(page: Page, titles: string[], sharedId = false) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(({ titles, sharedId }) => {
    const record = (n: number) => ({
      id: `rec-${n}`, workload_id: `w-${n}`, pty_session_id: `s-${n}`, agent: "claude", agent_session_id: `agent-session-000${n}`,
      cwd: "/work/iyagi", title: titles[n - 1] ?? `대화 ${n}`, program: "claude", source: "registry", first_seen_at: "2026-12-09T00:00:00Z",
      last_seen_at: `2026-12-09T0${n}:00:00Z`, ended_at: `2026-12-09T0${n}:05:00Z`, end_reason: "workload_exited", active: false,
    });
    const second = sharedId
      ? { ...record(2), agent: "codex", program: "codex", agent_session_id: record(1).agent_session_id }
      : record(2);
    (window as unknown as { __mockDaemon: { client: { seedAgentSessions(records: unknown[]): void } } })
      .__mockDaemon.client.seedAgentSessions([record(1), second, record(3)]);
  }, { titles, sharedId });
}

async function openSessions(page: Page, titles: string[] = [], sharedId = false) {
  await seedSessions(page, titles, sharedId);
  await page.evaluate(() =>
    import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openModal({ kind: "agent-sessions" })));
  await expect(page.locator(".agent-session-row")).toHaveCount(3);
}

test("320×667에서 팔레트로 연 최근 세션은 목록 조회를 재시도해도 검색어를 유지한다", async ({ page }) => {
  await seedSessions(page, ["서버 개발", "서버 배포", "문서"]);
  await page.getByTestId("command-palette-button").press("Enter");
  await expect(page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox")).toBeFocused();
  await page.setViewportSize({ width: 320, height: 667 });
  await page.keyboard.insertText("최근 에이전트 세션");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "최근 에이전트 세션" });
  const search = dialog.getByRole("searchbox");
  const refresh = dialog.getByRole("button", { name: "목록 새로 고침" });
  const rows = dialog.locator(".agent-session-row");
  await expect(rows).toHaveCount(3);
  await search.focus();
  await page.keyboard.insertText("배포");
  await expect(rows).toHaveCount(1);
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const list = client.agentSessionList.bind(client);
    client.agentSessionList = async () => {
      client.agentSessionList = list;
      throw new Error("offline");
    };
  });
  await refresh.press("Enter");
  const stale = "새로 고침에 실패해 이전 목록을 표시합니다. ‘목록 새로 고침’을 다시 누르세요.";
  await expect(dialog.getByRole("alert")).toBeInViewport();
  await expect(dialog.getByRole("alert")).toHaveText(stale);
  await expect(rows).toContainText("서버 배포");
  await expect(search).toHaveAccessibleDescription(stale);
  await expect(refresh).toHaveAccessibleDescription(stale);
  await expect(refresh).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(search).toHaveValue("배포");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("서버 배포");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(search).toHaveAccessibleDescription("");
  await expect(refresh).toHaveAccessibleDescription("");
});

test("줄바꿈과 연속 공백이 있는 세션을 화면에 보이는 제목으로 찾는다", async ({ page }) => {
  await openSessions(page, ["배포\n  결과 확인", "배포 준비", "결과 확인"]);
  const rows = page.locator(".agent-session-row");
  const label = rows.locator(".agent-session-label").filter({ hasText: "배포 결과 확인" });
  const displayed = await label.innerText();
  expect(displayed).toBe("배포 결과 확인");
  const search = page.getByRole("searchbox");
  await search.fill(displayed);
  await expect(rows).toHaveCount(1);
  await expect(label).toBeVisible();
  await search.press("Escape");
  await expect(rows).toHaveCount(3);
});

test("같은 제목과 ID를 쓰는 서로 다른 에이전트의 세션 작업을 구분한다", async ({ page }) => {
  await openSessions(page, ["배포", "배포", "검토"], true);
  const list = page.getByRole("list", { name: "최근 에이전트 세션" });
  const rows = list.getByRole("listitem").filter({ hasText: "배포" });
  await expect(rows).toHaveCount(2);
  for (const row of await rows.all()) {
    const agent = await row.locator(".agent-session-agent").innerText();
    for (const action of ["이어서 열기", "기록 제거"]) {
      const button = row.getByRole("button", { name: new RegExp(action) });
      await expect.soft(button).toHaveAccessibleName(new RegExp(agent), { timeout: 500 });
    }
  }
});

test("방향키로 탐색할 때 공백 수만 다른 세션의 재개와 제거 버튼을 이름으로 구분한다", async ({ page }) => {
  await openSessions(page, ["배포 검토", "배포  검토", "배포   검토"]);
  const dialog = page.locator(".agent-sessions-dialog");
  await dialog.getByRole("searchbox").focus();
  for (const row of await dialog.getByRole("listitem").all()) {
    await page.keyboard.press("ArrowDown");
    const resume = row.getByRole("button", { name: /이어서 열기/ });
    await expect(resume).toBeFocused();
    expect(await resume.evaluate(el => el.matches(":focus-visible"))).toBe(true);
    const id = await row.locator(".agent-session-label").getAttribute("title");
    expect(id).toBeTruthy();
    for (const button of await row.getByRole("button").all()) {
      await expect(button).toHaveAccessibleName(new RegExp(id!), { timeout: 500 });
    }
  }
});

test("첫 조회 실패 후 다시 불러온 빈 목록도 새로 고침 버튼의 설명으로 전달한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    window.__mockDaemon!.client.agentSessionList = async () => {
      await new Promise<void>(resolve => window.addEventListener("fail-list", () => resolve(), { once: true }));
      throw new Error("offline");
    };
    const path = "/src/store/workbenchStore.ts";
    (await import(path)).useWorkbenchStore.getState().openModal({ kind: "agent-sessions" });
  });
  const dialog = page.locator(".agent-sessions-dialog");
  const refresh = dialog.getByRole("button", { name: "목록 새로 고침" });
  await expect(dialog.getByRole("status")).toHaveText("불러오는 중…");
  await expect(refresh).toHaveAccessibleDescription("불러오는 중…");
  await page.evaluate(() => {
    window.__mockDaemon!.client.agentSessionList = async () => [];
    window.dispatchEvent(new Event("fail-list"));
  });
  await expect(dialog.getByRole("alert")).toHaveText("세션 목록을 불러오지 못했습니다.");
  await expect(refresh).toHaveAccessibleDescription("세션 목록을 불러오지 못했습니다.");
  await refresh.press("Enter");
  const empty = "기록된 에이전트 세션이 없습니다.";
  await expect(dialog.getByRole("status")).toHaveText(empty);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(refresh).toBeFocused();
  await expect(refresh).toHaveAccessibleDescription(empty);
});

test("새로 고친 목록이 비면 사라진 행에서 새로 고침으로 돌아가 다시 조회한다", async ({ page }) => {
  await openSessions(page);
  const dialog = page.locator(".agent-sessions-dialog");
  const refresh = dialog.getByRole("button", { name: "목록 새로 고침" });
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const list = client.agentSessionList.bind(client);
    client.agentSessionList = async () => {
      client.agentSessionList = list;
      await new Promise<void>(resolve => window.addEventListener("empty-list", () => resolve(), { once: true }));
      return [];
    };
  });
  await refresh.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText("불러오는 중…");
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.locator(".agent-session-row :focus")).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new Event("empty-list")));
  await expect(refresh).toHaveAccessibleDescription("기록된 에이전트 세션이 없습니다.");
  await expect(refresh).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.locator(".agent-session-row")).toHaveCount(3);
});

test("검색 결과가 없거나 새로 고치는 동안 키보드로 돌아온 컨트롤에 현재 상태가 연결된다", async ({ page }) => {
  await openSessions(page);
  const dialog = page.locator(".agent-sessions-dialog");
  const search = dialog.getByRole("searchbox");
  const refresh = dialog.getByRole("button", { name: "목록 새로 고침" });
  await page.keyboard.press("Tab");
  if (await dialog.getByRole("checkbox").count()) await page.keyboard.press("Tab");
  await expect(search).toBeFocused();
  await page.keyboard.type("missing");
  const empty = "현재 목록에 검색어와 일치하는 세션이 없습니다.";
  await expect(dialog.getByRole("status")).toHaveText(empty);
  const clear = dialog.getByRole("button", { name: "검색어 지우기" });
  await page.keyboard.press("Tab");
  await expect(clear).toBeFocused();
  await page.keyboard.press("Tab");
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
  await page.keyboard.press("Shift+Tab");
  await expect(clear).toBeFocused();
  await page.keyboard.press("Shift+Tab");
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
  page.once("dialog", dialog => dialog.accept());
  await page.keyboard.down("Enter");
  await expect(rows).toHaveCount(2);
  await expect(remove(1)).toBeFocused();
  // 첫 제거가 끝나도 누르고 있던 Enter로 다음 기록까지 제거하지 않는다.
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(rows).toHaveCount(2);
  await expect(remove(1)).toBeFocused();
  // 마지막 행을 지우면 그 위 행으로.
  page.once("dialog", dialog => dialog.accept());
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(1);
  await expect(remove(3)).toBeFocused();
  // 다 지우면 닫기로 — Esc가 대화상자에 닿는다.
  page.once("dialog", dialog => dialog.accept());
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(0);
  await expect(page.locator(".modal").getByRole("button", { name: "닫기" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".modal")).toHaveCount(0);
});

test("기록 제거 뒤 목록 갱신을 기다리는 동안 초점을 유지하고 실패하면 키보드로 재시도한다", async ({ page }) => {
  await openSessions(page);
  const dialog = page.locator(".agent-sessions-dialog");
  const refresh = dialog.getByRole("button", { name: "목록 새로 고침" });
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const list = client.agentSessionList.bind(client);
    client.agentSessionList = async () => {
      client.agentSessionList = list;
      await new Promise<void>(resolve => window.addEventListener("fail-reload", () => resolve(), { once: true }));
      throw new Error("offline");
    };
  });
  page.once("dialog", prompt => prompt.accept());
  await dialog.getByRole("button", { name: "대화 2 기록 제거" }).press("Enter");
  await expect(dialog.getByRole("status")).toHaveText("불러오는 중…");
  await expect(dialog.locator(":focus")).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new Event("fail-reload")));
  await expect(dialog.getByRole("alert")).toHaveText("세션 목록을 불러오지 못했습니다.");
  await expect(refresh).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.locator(".agent-session-label")).toHaveText(["대화 3", "대화 1"]);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("제거 요청 중 검색어로 해당 행을 걸러내면 갱신 후에도 검색창에서 계속 입력한다", async ({ page }) => {
  await openSessions(page);
  const dialog = page.locator(".agent-sessions-dialog");
  const search = dialog.getByRole("searchbox");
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
  await page.keyboard.press("Tab");
  if (await dialog.getByRole("checkbox").count()) await page.keyboard.press("Tab");
  await expect(search).toBeFocused();
  await page.keyboard.type("000");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const remove = dialog.getByRole("button", { name: "대화 3 기록 제거" });
  await expect(remove).toBeFocused();
  page.once("dialog", prompt => prompt.accept());
  await page.keyboard.press("Enter");
  await expect(remove).toHaveAttribute("aria-busy", "true");
  // 제거 중인 행의 재개 버튼은 비활성화되어 Tab 순서에서 빠진다.
  await page.keyboard.press("Shift+Tab");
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

test("새로 고침 중 초점을 둔 행만 사라져도 목록 안에서 탐색하고 Escape로 호출 위치에 돌아간다", async ({ page }) => {
  await seedSessions(page, []);
  const opener = page.getByTestId("command-palette-button");
  await opener.press("Enter");
  const palette = page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox");
  await palette.fill("최근 에이전트 세션");
  await palette.press("Enter");
  const dialog = page.getByRole("dialog", { name: "최근 에이전트 세션" });
  const rows = dialog.locator(".agent-session-row");
  await expect(rows).toHaveCount(3);
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const list = client.agentSessionList.bind(client);
    client.agentSessionList = async params => {
      const records = await list(params);
      await new Promise<void>(resolve => window.addEventListener("release-refresh", () => resolve(), { once: true }));
      return records.slice(0, -1);
    };
  });
  const refresh = dialog.getByRole("button", { name: "목록 새로 고침" });
  await refresh.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText("불러오는 중…");
  await page.keyboard.press("Shift+Tab");
  await expect(rows.last().locator(":focus")).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new Event("release-refresh")));
  await expect(rows).toHaveCount(2);
  await expect(dialog.getByRole("searchbox")).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("ArrowDown");
  await expect(rows.first().locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});
