import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 알림 항목의 동작 단추(터미널로 이동·초안 검토·재생성·재개·보호)가 두 테마에서 설계한 색 그대로 그려지는가.
 * notification-action-look.spec은 "바탕·테두리가 투명하지 않다"만 본다 — 다른 규칙이 `.notif-action`을 덮어 회색 일반
 * 단추가 되거나, 라이트 규칙이 빠져 다크 색이 나와도 그 시험은 통과한다.
 * 설계값: workbench.css의 `.notif-action`(다크)과 `:root[data-theme="light"] .notif-action`. 그 색을 바꾸면 여기도 고친다.
 */
const DESIGN = {
  dark: { background: "rgba(79, 122, 208, 0.16)", border: "rgb(79, 122, 208)", text: "rgb(143, 180, 240)" },
  light: { background: "rgba(31, 92, 176, 0.1)", border: "rgb(31, 92, 176)", text: "rgb(31, 92, 176)" },
} as const;

/** 본문, 상세 내용, 개별 지우기를 제외한 동작 단추. */
const ACTIONS = ".notif-item button:not(.notif-item > :first-child, .notif-detail button, .notif-dismiss)";

/**
 * 동작 단추가 있는 알림을 종류마다 하나씩(단추 6개), 이미 읽은 것으로 올리고 패널을 연다.
 * shortcut: notification-action-look.spec의 openPanel과 같은 장면을 옮겨 적었다(Playwright는 시험 파일끼리의 import를 막는다) —
 * 셋째 시험이 이 장면을 쓰면 tests/terminal-ui의 공용 도우미로 옮긴다.
 */
async function openPanel(page: Page, theme: "dark" | "light"): Promise<void> {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async (theme) => {
    const load = (path: string) => import(path);
    const [{ usePreferences }, { useWorkbenchStore }, { useAutomationStore }, { useNotificationStore }] = await Promise.all([
      load("/src/store/preferences.ts"), load("/src/store/workbenchStore.ts"),
      load("/src/features/automation/automationStore.ts"), load("/src/features/notifications/notificationStore.ts"),
    ]);
    usePreferences.getState().setTheme(theme);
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
  }, theme);
  await page.locator(".notif-bell").click();
  await expect(page.locator(ACTIONS)).toHaveCount(6);
}

for (const theme of ["dark", "light"] as const) {
  test(`${theme}: 읽은 알림의 동작 단추는 설계한 바탕·테두리·글자색으로 그려진다`, async ({ page }) => {
    await openPanel(page, theme);
    const looks = await page.locator(ACTIONS).evaluateAll((buttons) => buttons.map((button) => {
      const style = getComputedStyle(button);
      return { name: button.textContent, background: style.backgroundColor, border: style.borderTopColor, text: style.color };
    }));
    expect(looks).toEqual(looks.map(({ name }) => ({ name, ...DESIGN[theme] })));
  });
}
