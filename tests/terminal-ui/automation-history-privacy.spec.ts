import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

async function archive(page: Page) {
  await prepare(page);
  await page.setViewportSize({ width: 640, height: 640 });
  const calls = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const now = Date.now();
    const queries: unknown[] = [];
    const real = client.automationHistoryQuery.bind(client);
    client.automationHistoryQuery = query => { queries.push(query); return real(query); };
    client.seedAutomationRules([], Array.from({ length: 126 }, (_, i) => ({
      rule_id: "driver", name: "빌드", event_id: "e-" + i,
      session_id: i < 111 ? "session-a" : "session-b",
      change: "updated", reason_code: i < 111 ? "approved" : "rejected",
      text: i === 3 ? "API_KEY=do-not-export" : i === 4 ? '=SUM(1,2)' : "build " + i,
      at_ms: now - i * 86400000,
    })));
    return queries;
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await expect(panel.locator(":scope > summary")).toContainText("126");
  expect(await calls.jsonValue()).toHaveLength(0);
  await panel.locator(":scope > summary").press("Enter");
  await expect(panel.locator(".automation-history-row")).toHaveCount(50);
  expect(await calls.jsonValue()).toHaveLength(1);
  return panel;
}

test("대량 기록은 한 페이지만 읽고 검색·필터·정렬을 전체 기록에 적용한다", async ({ page }) => {
  const panel = await archive(page);
  const rows = panel.locator(".automation-history-row");
  const next = panel.getByRole("button", { name: "다음 페이지" });
  await next.press("Enter");
  await expect(rows.first()).toContainText("build 50");
  await expect(next).toBeFocused();
  await next.press("Space");
  await expect(rows).toHaveCount(26);
  await expect(next).toHaveAttribute("aria-disabled", "true");
  await panel.getByRole("button", { name: "이전 페이지" }).press("Enter");
  await expect(rows.first()).toContainText("build 50");
  const search = panel.getByRole("searchbox", { name: /기록 검색/ });
  await search.fill("BUILD 12");
  await expect(rows).toHaveCount(7);
  await expect(search).toBeFocused();
  await panel.getByRole("combobox", { name: "대상 터미널" }).selectOption("session-b");
  await expect(rows).toHaveCount(6);
  await panel.getByRole("combobox", { name: "상태", exact: true }).selectOption("rejected");
  await panel.getByRole("combobox", { name: "시간순" }).selectOption("asc");
  await expect(rows.first()).toContainText("build 125");
  await panel.getByRole("button", { name: "필터 초기화" }).click();
  await expect(rows).toHaveCount(50);
  await search.fill("do-not-export");
  await expect(panel).toContainText("조건에 맞는 기록이 없습니다");
  await expect(panel.getByRole("button", { name: "CSV 내보내기" })).toBeDisabled();
  await search.press("Escape");
  await expect(rows).toHaveCount(50);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test("필터로 고른 모든 페이지를 CSV와 JSON 파일로 내려받고 민감 입력과 수식을 보호한다", async ({ page }) => {
  const panel = await archive(page);
  await panel.getByRole("combobox", { name: "상태", exact: true }).selectOption("approved");
  await expect(panel).toContainText("111건 일치");
  for (const type of ["CSV", "JSON"]) {
    const received = page.waitForEvent("download", { timeout: 5000 });
    await panel.getByRole("button", { name: type + " 내보내기" }).press("Enter");
    const file = await received;
    expect(file.suggestedFilename()).toMatch(new RegExp("\\." + type.toLowerCase() + "$"));
    const data = await readFile(await file.path(), "utf8");
    expect(data).not.toMatch(/do-not-export|session-b|review_id/);
    expect(data).toContain("[redacted]");
    expect(data).toContain("build 110");
    if (type === "JSON") expect(JSON.parse(data)).toHaveLength(111);
    else {
      expect(data.trim().split("\r\n")).toHaveLength(112);
      expect(data).toContain('"\'=SUM(1,2)"');
    }
  }
});

test("내보내기 취소 후 지연된 응답을 기다리지 않고 실패한 다운로드도 다시 시도한다", async ({ page }) => {
  const panel = await archive(page);
  const tools = panel.locator(".automation-audit-tools");
  const csv = tools.getByRole("button", { name: "CSV 내보내기" });
  const json = tools.getByRole("button", { name: "JSON 내보내기" });
  const cancel = tools.getByRole("button", { name: "취소", exact: true });
  const downloads: string[] = [];
  page.on("download", file => downloads.push(file.suggestedFilename()));
  const pending = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const read = client.automationHistoryQuery.bind(client);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let fail!: () => void;
    const failure = new Promise<void>(resolve => { fail = resolve; });
    const state = { attempts: 0, release, fail };
    client.automationHistoryQuery = async query => {
      if (query.revision && !query.before) {
        state.attempts++;
        if (state.attempts === 1) await wait;
        else if (state.attempts === 2) {
          await failure;
          throw new Error("History unavailable");
        }
      }
      return read(query);
    };
    return state;
  });

  await csv.press("Enter");
  await expect(cancel).toBeVisible();
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(tools.getByRole("status")).toHaveText("내보내기를 취소했습니다.");
  await expect(cancel).toHaveCount(0);
  await expect(csv).toBeEnabled();
  await expect(json).toBeEnabled();
  await expect(csv).toBeFocused();
  await json.press("Enter");
  await expect(cancel).toBeFocused();
  await pending.evaluate(state => state.fail());
  await expect(tools.getByRole("alert")).toContainText("내보내기를 완료하지 못했습니다");
  await expect(json).toBeEnabled();
  await expect(json).toBeFocused();
  expect(downloads).toEqual([]);

  const received = page.waitForEvent("download");
  await page.keyboard.press("Enter");
  const file = await received;
  expect(JSON.parse(await readFile(await file.path(), "utf8"))).toHaveLength(126);
  await pending.evaluate(state => state.release());
  await expect(tools.getByRole("status")).toHaveText("126건의 다운로드를 요청했습니다.");
  expect(downloads).toEqual([expect.stringMatching(/\.json$/)]);
});

test("보관 기간 변경과 전체 삭제에 확인이 필요하고 Esc 취소 시 초점과 기록을 유지한다", async ({ page }) => {
  const panel = await archive(page);
  await panel.getByRole("combobox", { name: "보관 기간" }).selectOption("7");
  await panel.getByRole("button", { name: "보관 기간 변경" }).press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleDescription(/7일/);
  await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused();
  await dialog.getByRole("button", { name: "변경 적용" }).press("Enter");
  await expect(panel.locator(".automation-history-row")).toHaveCount(7);
  await panel.getByRole("searchbox").fill("build 1");
  await expect(panel.locator(".automation-history-row")).toHaveCount(1);
  const clear = panel.getByRole("button", { name: "전체 기록 삭제" });
  await clear.press("Enter");
  await expect(dialog).toHaveAccessibleDescription(/7건/);
  await page.keyboard.press("Escape");
  await expect(clear).toBeFocused();
  await expect(panel.locator(".automation-history-row")).toHaveCount(1);
  await clear.press("Enter");
  await dialog.getByRole("button", { name: "모두 삭제" }).press("Enter");
  await expect(panel).toContainText("기록 7건을 삭제했습니다");
  await expect(clear).toBeDisabled();
  await panel.locator(":scope > summary").click();
  await panel.locator(":scope > summary").click();
  await expect(panel).toContainText("아직 기록이 없습니다");
  await expect(panel.getByRole("combobox", { name: "보관 기간" })).toHaveValue("7");
});

test("삭제 확인 중 도착한 새 기록을 보존하고 이전 확인은 거부한다", async ({ page }) => {
  const panel = await archive(page);
  await panel.getByRole("button", { name: "전체 기록 삭제" }).press("Enter");
  await expect(page.getByRole("dialog")).toHaveAccessibleDescription(/126건/);
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { history } = await client.automationHistoryPage();
    const rest = await client.automationHistoryPage(history.at(-1)!.event_id!);
    client.seedAutomationRules([], [
      { rule_id: "driver", change: "fired", at_ms: Date.now(), text: "new event" }, ...history, ...rest.history,
    ]);
  });
  await page.getByRole("dialog").getByRole("button", { name: "모두 삭제" }).press("Enter");
  await expect(panel.getByRole("alert")).toContainText("변경 결과를 확인하지 못했습니다");
  await expect(panel.locator(":scope > summary")).toContainText("127");
  await expect(panel.locator(".automation-history-row").first()).toContainText("new event");
});
