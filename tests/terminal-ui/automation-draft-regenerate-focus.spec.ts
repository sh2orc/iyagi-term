import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 오래된 초안의 "최신 초안으로 재생성"을 키보드로 누르면 단추가 요청 동안 disabled가 되어 초점이 body로
 * 떨어졌고, 끝난 뒤에도(성공하면 단추가 사라지고, 실패하면 다시 켜지기만 해서) 돌아오지 않았다 — 그 사이와
 * 그 뒤의 Esc·화살표가 패널에 닿지 않았다. 요청 동안은 그 단추에, 성공 뒤에는 같은 항목의 복사 단추에 남는다.
 * 같은 규칙이 같은 터미널에 새 초안을 내면 알림이 새 항목으로 바뀌는데(id가 다르다), 초점이 그 안에 있었으면
 * 단추와 함께 사라졌다 — 새 초안의 복사 단추로 옮긴다.
 */

type Target = { phase: string; reason_code?: string; draft_stale?: boolean };
type DraftWindow = Window & {
  __settle: (ok: boolean) => void;
  __updates: number;
  __target: Target;
  __draft: (text: string, atMs: number) => void;
};

/** 초점 자리: 패널 밖(body), 항목의 복사 단추(마지막 동작 단추 — 글은 신선도에 따라 바뀐다), 그 밖의 단추 글. */
const focused = (page: Page) => page.evaluate(() => {
  const el = document.activeElement as HTMLElement;
  if (!el.closest(".notif-panel")) return el === document.body ? "body" : "outside";
  const actions = [...(el.closest(".notif-item")?.querySelectorAll(".notif-action") ?? [])];
  return el === actions.at(-1) ? "copy" : el.textContent?.trim() ?? "";
});

const settle = (page: Page, ok: boolean, target?: Target) => page.evaluate(({ ok, target }) => {
  const win = window as unknown as DraftWindow;
  if (target) win.__target = target;
  win.__settle(ok);
}, { ok, target });

/** 오래된 초안 하나가 알림 센터에 있고, 키보드로 연 패널에 초점이 있다. */
async function staleDraft(page: Page): Promise<void> {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const sessionId = (Object.values(useWorkbenchStore.getState().panes) as Array<{ sessionId: string | null }>)
      .find((pane) => pane.sessionId)!.sessionId;
    const win = window as unknown as DraftWindow;
    const client = window.__mockDaemon!.client as unknown as {
      automationList: () => Promise<unknown>;
      automationUpdate: () => Promise<unknown>;
      emit(event: unknown): void;
      scheduleFlush(): void;
    };
    win.__updates = 0;
    win.__target = { phase: "paused", reason_code: "cli-draft", draft_stale: true };
    // 데몬(mock)이 아는 규칙: 그 터미널에 초안을 내고 멈춘 AI 규칙. 시험이 대상 상태를 바꾼다.
    client.automationList = async () => ({
      history: [],
      rules: [{
        rule_id: "r-1", status: "active", name: "driver", spec: { writer: { goal: "finish" } },
        targets: [{ session_id: sessionId, fires: 1, ...win.__target }],
      }],
    });
    // 데몬이 답할 때까지 요청을 붙잡아 둔다 — 시험이 성공·실패를 정한다.
    client.automationUpdate = () => {
      win.__updates += 1;
      return new Promise((resolve, reject) => {
        win.__settle = (ok) => (ok ? resolve({}) : reject(new Error("the selected draft has already changed")));
      });
    };
    // 초안 알림은 데몬 이벤트로 온다. mock은 이벤트를 모아 두었다가 다음 flush에 보낸다.
    win.__draft = (text, atMs) => {
      client.emit({
        kind: "automation.changed",
        payload: { rule_id: "r-1", change: "paused", session_id: sessionId, reason_code: "cli-draft", name: "driver", text, detail: null, at_ms: atMs },
      });
      client.scheduleFlush();
    };
    win.__draft("continue the task", Date.now() - 5_000);
  });
  await expect(page.locator(".notif-bell")).toBeVisible();
  await page.locator(".notif-bell").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".notif-panel .notif-action", { hasText: "최신 초안으로 재생성" })).toBeVisible();
}

/** 같은 규칙이 같은 터미널에 낸 새 초안 — 앞 알림을 대신한다. */
async function newDraft(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as unknown as DraftWindow;
    win.__target = { phase: "paused", reason_code: "cli-draft", draft_stale: false };
    win.__draft("commit the fix", Date.now());
  });
  await expect(page.locator(".notif-panel .notif-item")).toHaveCount(1);
  await expect.poll(() => page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
    return (useNotificationStore.getState().items as Array<{ draftText?: string }>).map((item) => item.draftText);
  })).toEqual(["commit the fix"]);
}

async function expectKeyboardFocus(page: Page, where: string): Promise<void> {
  await expect.poll(() => focused(page)).toBe(where);
  expect(await page.evaluate(() => document.activeElement!.matches(":focus-visible"))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator(".notif-panel")).toHaveCount(0);
}

async function startRegenerate(page: Page): Promise<void> {
  await page.locator(".notif-panel .notif-action", { hasText: "최신 초안으로 재생성" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".notif-panel .notif-action", { hasText: "최신 초안 생성 중…" })).toBeVisible();
  expect(await focused(page)).toBe("최신 초안 생성 중…");
  // 요청 중 한 번 더 눌러도 두 번 보내지 않는다.
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => (window as unknown as DraftWindow).__updates)).toBe(1);
}

for (const ok of [true, false]) {
  test(`keyboard regenerate keeps focus in the notification panel (${ok ? "success" : "failure"})`, async ({ page }) => {
    await staleDraft(page);
    await startRegenerate(page);
    // 성공: 대상이 다시 지켜보기로 가서 재생성 단추가 사라진다 — 같은 항목의 복사 단추로. 실패: 그 단추에 남는다.
    await settle(page, ok, ok ? { phase: "watching" } : undefined);
    await expectKeyboardFocus(page, ok ? "copy" : "최신 초안으로 재생성");
  });
}

test("a new draft replacing the notice during a regenerate request keeps focus on the new draft", async ({ page }) => {
  await staleDraft(page);
  await startRegenerate(page);
  await newDraft(page);
  expect(await focused(page)).toBe("copy");
  await settle(page, true);
  await expectKeyboardFocus(page, "copy");
});

test("a new draft replacing the notice whose copy button has focus keeps focus on the new draft", async ({ page }) => {
  await staleDraft(page);
  const actions = page.locator(".notif-panel .notif-action");
  await actions.last().focus();
  expect(await focused(page)).toBe("copy");
  await newDraft(page);
  await expectKeyboardFocus(page, "copy");
});
