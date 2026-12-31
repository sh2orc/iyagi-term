import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 동시 입력에서 입력이 거절돼 멈춘 창(broadcastDrop.ts)의 머리글. "입력 멈춤 [입력 다시 받기]"(133px)는 줄지 않아,
// 2×3으로 나눈 1280px 창에서 멈춘 창만 제목이 0으로 줄고 ×가 머리글 밖으로 잘렸다 — 어느 터미널이 멈췄는지 그
// 창에서 읽을 수 없었다. 멈춘 동안 좁은 머리글은 CPU·RAM 칸과 "동시 입력" 표시를 비운다(broadcastHoldBadge.css).
// 제목이 같은 창이 함께 멈추면 알림·풍선말·단추가 같은 이름("탭 · 제목 #n")으로 창을 가려 부른다.

/** 소유자의 실제 배치(위아래 두 줄 × 가로 셋). */
const OWNER = { width: 1280, height: 800 };

async function panes(page: Page, rows: 1 | 2): Promise<void> {
  const darwin: boolean = await page.evaluate(`import("/src/features/terminal/shortcuts.ts").then((m) => m.currentPlatform() === "darwin")`);
  const keys = darwin
    ? { right: "Meta+d", down: "Meta+Shift+d", up: "Meta+ArrowUp" }
    : { right: "Control+Shift+d", down: "Control+Shift+e", up: "Control+Shift+ArrowUp" };
  await page.locator(".xterm-helper-textarea").first().focus();
  if (rows === 1) {
    await page.keyboard.press(keys.right);
  } else {
    await page.keyboard.press(keys.down);
    await expect(page.locator(".terminal-pane")).toHaveCount(2);
    await page.keyboard.press(keys.right);
    await page.keyboard.press(keys.right);
    await expect(page.locator(".terminal-pane")).toHaveCount(4);
    await page.keyboard.press(keys.up);
    await page.keyboard.press(keys.right);
    await page.keyboard.press(keys.right);
  }
  // 터미널 여섯 개가 뜨는 데는 부하가 높으면 5초가 넘는다.
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(rows === 1 ? 2 : 6, { timeout: 20_000 });
}

/** 보고 있지 않은 두 창의 입력만 데몬이 거절한다(dispatch.rs의 입력 큐 가득 참). */
async function refuseTwo(page: Page): Promise<void> {
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const { panes, focusedLeafId } = m.useWorkbenchStore.getState();
    const refused = Object.values(panes).filter((pane) => pane.leafId !== focusedLeafId).slice(0, 2).map((pane) => pane.sessionId);
    const client = window.__mockDaemon.client;
    const send = client.sessionInput.bind(client);
    client.sessionInput = async (params) => {
      if (!refused.includes(params.session_id)) return send(params);
      throw Object.assign(new Error("input queue is full; nothing was sent"), { code: "BUSY", details: { reason_code: "INPUT_QUEUE_FULL" } });
    };
  })`);
}

/** 여섯 창 모두 Claude Code가 돌고 AI 작성 규칙이 보고 있다 — 머리글이 가장 빽빽한 배치(두 창은 "AI 작성 중 ↵"). */
async function denseHeaders(page: Page): Promise<void> {
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    Object.values(m.useWorkbenchStore.getState().panes).forEach((pane, i) => {
      window.__mockDaemon.client.reportAgent(pane.workloadId, {
        agent: "claude", pid: 4242 + i, detected_at_ms: 1, session_status: "idle",
        session_id: "0123456789abcdef" + i, model: "glm-5.4[1m]", model_source: "transcript",
      });
    });
  })`);
  await expect(page.locator(".pane-agent-badge")).toHaveCount(6);
  await page.evaluate(`Promise.all([import("/src/store/workbenchStore.ts"), import("/src/features/automation/automationStore.ts")]).then(([m, a]) => {
    const panes = { ...m.useWorkbenchStore.getState().panes };
    for (const id of Object.keys(panes)) {
      panes[id] = { ...panes[id], title: "멀티 자원 오케스트레이션 지원 범위와 격차", cwd: "/Users/sh2orc/project/iyagi-term",
        usage: { cpuCores: 3.6, residentBytes: 720 * 1024 ** 2 } };
    }
    m.useWorkbenchStore.setState({ panes });
    const sessions = Object.values(panes).map((pane) => pane.sessionId);
    const rule = {
      rule_id: "r-1", rule_revision: "7", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "", target: { kind: "sessions", session_ids: sessions }, agents: [], trigger: { kind: "idle", quiet_ms: 10000 },
        text: "", submit: true, full_access: true, pause_on_user_input: true, writer: { goal: "개선", continuous: true } },
      targets: sessions.map((session_id, index) => ({ session_id, fires: 12 + index, phase: "watching",
        ...(index < 2 ? { reason_code: "ai-writing", in_flight: true } : {}) })),
    };
    // 화면이 2초마다 다시 읽으므로 조회 자체를 바꿔 둔다.
    Object.assign(window.__mockDaemon.client, { automationList: async () => ({ rules: [rule], history: [] }) });
    a.useAutomationStore.setState({ rules: [rule] });
  })`);
  await expect(page.locator(".pane-automation")).toHaveCount(6);
}

/** 동시 입력을 켜고 보고 있는 창에서 한 글자를 친다 — 거절된 두 창이 멈춘다. */
async function typeIntoAll(page: Page): Promise<Locator> {
  await page.locator(".broadcast-toggle").click();
  await expect(page.locator(".broadcast-toggle")).toHaveAttribute("aria-pressed", "true");
  await page.locator(".terminal-pane.focused .xterm-helper-textarea").focus();
  await page.keyboard.type("x");
  const held = page.locator(".terminal-pane .pane-header:has(.pane-input-held)");
  await expect(held).toHaveCount(2);
  return held;
}

/** 머리글이 가로로 넘치지 않고, 멈춤 표시·"입력 다시 받기"·⋯·×가 머리글 안에 있으며, 제목이 보인다. */
async function expectReadable(header: Locator, label: string): Promise<void> {
  expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth), `${label}: 머리글 가로 넘침`).toBeLessThanOrEqual(1);
  const box = (await header.boundingBox())!;
  for (const selector of [".pane-input-held", ".pane-input-held button", ".pane-menu", ".pane-close"]) {
    const part = (await header.locator(selector).boundingBox())!;
    expect(part.x, `${label}: ${selector} 왼쪽`).toBeGreaterThanOrEqual(box.x - 0.5);
    expect(part.x + part.width, `${label}: ${selector} 오른쪽`).toBeLessThanOrEqual(box.x + box.width + 0.5);
  }
  expect((await header.locator(".pane-title-text").boundingBox())!.width, `${label}: 제목 폭`).toBeGreaterThan(6);
}

test("2×3으로 나눈 창에서 두 창이 함께 거절되면 멈춘 창마다 제목과 단추가 머리글에 남고, 알림과 단추가 두 창을 같은 이름으로 가려 부른다", async ({ page }) => {
  await page.setViewportSize(OWNER);
  await prepare(page);
  await panes(page, 2);
  await refuseTwo(page);
  const held = await typeIntoAll(page);

  const names: string[] = [];
  for (const [index, header] of (await held.all()).entries()) {
    await expectReadable(header, `멈춘 창 ${index}`);
    // 셸 제목은 줄지 않고 통째로 보인다.
    const title = header.locator(".pane-title-text");
    await expect(title).toHaveText("zsh");
    expect(await title.evaluate((el) => el.scrollWidth - el.clientWidth), `멈춘 창 ${index}: 제목 잘림`).toBeLessThanOrEqual(1);
    // 자리를 내준 것: CPU·RAM 칸과 "동시 입력" 표시.
    await expect(header.locator(".pane-usage")).toBeHidden();
    await expect(header.locator(".pane-broadcast")).toBeHidden();
    const name = (await header.locator(".pane-input-held button").getAttribute("aria-label"))!.replace("입력 다시 받기: ", "");
    expect(name, `멈춘 창 ${index}: 알림이 부르는 이름`).toMatch(/ · zsh #\d$/);
    expect(await header.locator(".pane-input-held").getAttribute("title")).toContain(`${name}에 입력이 전달되지 않아`);
    names.push(name);
  }
  expect(new Set(names).size).toBe(2);
  // 창마다 나온 알림이 서로를 덮어도 화면에 남은 알림은 두 창을 모두 부른다.
  const toast = page.locator(".toast");
  for (const name of names) await expect(toast).toContainText(name);
  for (const name of names) await expect(page.getByRole("button", { name: `입력 다시 받기: ${name}`, exact: true })).toHaveCount(1);
  // 멈추지 않은 창은 그대로다.
  await expect(page.locator(".pane-broadcast:visible")).toHaveCount(4);
  await expect(page.locator(".pane-usage:visible")).toHaveCount(4);

  // 한 창을 확인하면 그 창의 머리글만 돌아온다.
  await page.getByRole("button", { name: `입력 다시 받기: ${names[0]}`, exact: true }).click();
  await expect(held).toHaveCount(1);
  await expect(page.locator(".pane-broadcast:visible")).toHaveCount(5);
  await expect(page.locator(".pane-usage:visible")).toHaveCount(5);
  await expect(page.getByRole("button", { name: `입력 다시 받기: ${names[1]}`, exact: true })).toHaveCount(1);
});

test("에이전트와 자동 입력 배지가 함께 있는 머리글에서도 멈춘 창의 제목·단추·⋯·×가 머리글 안에 남는다", async ({ page }) => {
  await page.setViewportSize(OWNER);
  await prepare(page);
  await panes(page, 2);
  await denseHeaders(page);
  await refuseTwo(page);
  const held = await typeIntoAll(page);
  for (const [index, header] of (await held.all()).entries()) await expectReadable(header, `멈춘 창 ${index}`);
});

test("넓은 머리글에서는 멈춘 창도 CPU·RAM 칸과 동시 입력 표시를 그대로 둔다", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 800 });
  await prepare(page);
  await panes(page, 1);
  // 창이 둘뿐이라 보고 있지 않은 한 창만 거절된다.
  await refuseTwo(page);
  await page.locator(".broadcast-toggle").click();
  await page.locator(".terminal-pane.focused .xterm-helper-textarea").focus();
  await page.keyboard.type("x");
  const header = page.locator(".terminal-pane .pane-header:has(.pane-input-held)");
  await expect(header).toHaveCount(1);
  await expectReadable(header, "멈춘 창");
  await expect(header.locator(".pane-usage")).toBeVisible();
  await expect(header.locator(".pane-broadcast")).toBeVisible();
});
