import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 알림 항목의 본문 단추 모양이 항목 안 모든 단추에 걸려, 동작 단추(터미널로 이동·초안 복사·재생성·재개·보호)가 바탕도 테두리도 없는
 * 글자로 보였다(다크 테마, 자원 알림은 두 테마 모두). 오래된 초안 알림은 더 나빴다: "본문 + 단추 하나"용 두 칸 격자에 단추 둘과
 * 안내 글이 들어가, 제목이 사라지고 단추와 안내 글이 서로 겹쳤다.
 */

/** 본문, 상세 내용, 개별 지우기를 제외한 동작 단추. */
const ACTIONS = ".notif-item button:not(.notif-item > :first-child, .notif-detail button, .notif-dismiss)";

/** 동작 단추가 있는 알림을 종류마다 하나씩, 이미 읽은 것으로 올리고 패널을 연다. 오래된 초안이 맨 위다. */
async function openPanel(page: Page, theme: "dark" | "light", language: "ko" | "en"): Promise<void> {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async ({ theme, language }) => {
    const load = (path: string) => import(path);
    const [{ usePreferences }, { useI18nStore }, { useWorkbenchStore }, { useAutomationStore }, { useNotificationStore }] = await Promise.all([
      load("/src/store/preferences.ts"), load("/src/i18n/index.ts"), load("/src/store/workbenchStore.ts"),
      load("/src/features/automation/automationStore.ts"), load("/src/features/notifications/notificationStore.ts"),
    ]);
    usePreferences.getState().setTheme(theme);
    useI18nStore.setState({ language });
    // 안전망이 데몬 스냅샷을 다시 받아 넣은 값을 덮지 않게 한다(느린 러너에서 실제로 덮었다).
    useWorkbenchStore.setState({ revision: Number.MAX_SAFE_INTEGER });
    const workbench = useWorkbenchStore.getState();
    const sessionId = (Object.values(workbench.panes) as Array<{ sessionId: string | null }>).find((pane) => pane.sessionId)!.sessionId;
    // 자동으로 멈춘 작업 하나("재개"·"보호"), 다시 만들 수 있는 오래된 초안의 규칙 하나("재생성").
    workbench.upsertWorkload({
      workload_id: "paused", session_id: "other", mode: "shell", state: "RUNNING", priority: 1, title: "cargo build", cwd: "/w", program: "/bin/zsh",
      reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", root_exited: false, cancel_requested: false, connection: "attached",
      relief: { kind: "NONE" }, guard: { kind: "SUSPENDED", since_ms: "10", reason: "host_memory_pressure", manual: false, partial: false },
      guard_warning: null, protected: false,
    });
    const rules = [{
      rule_id: "stale", status: "active", name: "driver", spec: { writer: { goal: "finish" } },
      targets: [{ session_id: sessionId, fires: 1, phase: "paused", reason_code: "cli-draft", draft_stale: true }],
    }];
    (window.__mockDaemon!.client as unknown as { automationList(): Promise<unknown> }).automationList = async () => ({ history: [], rules });
    useAutomationStore.setState({ rules });
    const notice = { at: new Date().toISOString(), detail: "npm test", sessionId, acknowledged: true };
    for (const item of [
      { id: "resource", kind: "resource", title: "cargo build", workloadId: "paused", sessionId: "other" },
      { id: "quota", kind: "intervention", title: "Claude Code · iyagi-term", notificationType: "quota_auto_resume_stale" },
      { id: "risky", kind: "automation", title: "deploy · zsh", sessionId: null, draftText: "git push origin main" },
      { id: "stale", kind: "automation", title: "driver · zsh", automationRuleId: "stale", draftText: "npm test" },
    ]) useNotificationStore.getState().push({ ...notice, ...item });
  }, { theme, language });
  await page.locator(".notif-bell").click();
  await expect(page.locator(ACTIONS)).toHaveCount(6);
}

test("지우기 단추를 클릭하면 해당 알림만 사라지고 패널은 열린 채로 남는다", async ({ page }) => {
  await openPanel(page, "dark", "ko");
  await page.getByRole("button", { name: "Claude Code · iyagi-term 알림 지우기", exact: true }).click();
  await expect(page.locator(".notif-panel")).toBeVisible();
  await expect(page.locator(".notif-title")).toHaveText(["driver · zsh", "deploy · zsh", "cargo build"]);
});

for (const theme of ["dark", "light"] as const) {
  test(`${theme}: 읽은 알림의 동작 단추에도 바탕과 테두리가 있다`, async ({ page }) => {
    await openPanel(page, theme, "ko");
    const plain = await page.locator(ACTIONS).evaluateAll((buttons) => buttons.filter((button) => {
      const { backgroundColor, borderTopColor } = getComputedStyle(button);
      return [backgroundColor, borderTopColor].some((color) => color === "transparent" || color.endsWith(", 0)"));
    }).map((button) => button.textContent));
    expect(plain).toEqual([]);
  });
}

/** 항목마다 제목이 잘렸는가, 글이 단추를 넘거나 단추가 항목을 넘었는가, 단추·안내 글이 서로 겹쳤는가. */
const flaws = (page: Page): Promise<string[]> => page.locator(".notif-item").evaluateAll((rows) => rows.flatMap((row) => {
  const title = row.querySelector(".notif-title")!;
  const line = row.getBoundingClientRect();
  const parts = [...row.querySelectorAll("button, p")].map((el) => {
    const text = document.createRange();
    text.selectNodeContents(el);
    return { name: el.textContent, box: el.getBoundingClientRect(), text: text.getBoundingClientRect() };
  });
  return [
    ...(title.clientWidth === 0 || title.scrollHeight > title.clientHeight + 1 ? [`제목이 잘림: ${title.textContent}`] : []),
    ...parts.filter(({ box, text }) => Math.min(text.left - box.left, box.right - text.right, box.left - line.left, line.right - box.right) < -1)
      .map(({ name }) => `상자를 넘음: ${name}`),
    ...parts.flatMap((a, i) => parts.slice(i + 1).filter((b) =>
      Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > 1
      && Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top) > 1).map((b) => `겹침: ${a.name} / ${b.name}`)),
  ];
}));

for (const [language, review, copy] of [
  ["ko", "오래된 초안 검토", "오래된 초안 그래도 복사"],
  // 영어는 검토 뒤의 글이 길어 단추 둘이 한 줄에 들어가지 않는다.
  ["en", "Review stale draft", "Copy stale draft anyway"],
] as const) {
  test(`${language}: 동작 단추와 안내 글이 제목을 밀어내거나 서로 겹치지 않고, 검토를 누른 자리에는 복사가 온다`, async ({ page }) => {
    await openPanel(page, "dark", language);
    expect(await flaws(page)).toEqual([]);

    const box = (await page.locator(ACTIONS, { hasText: review }).boundingBox())!;
    const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
    await page.mouse.click(...at);
    await expect(page.locator(ACTIONS, { hasText: copy })).toBeVisible();
    expect(await flaws(page)).toEqual([]);
    expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.textContent, at)).toBe(copy);
  });
}
