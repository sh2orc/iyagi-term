/**
 * '지금 보내기'를 접수한 뒤 대상 터미널이 끝나면 그 터미널에는 실행하지 못했다고 알린다.
 *
 * 데몬은 끝난 터미널에 보내지 않고 예약을 `unconfirmed`로 조용히 닫는다. "지금 전송합니다 — 실패하면 그 이유를
 * 보입니다" 뒤로 아무 안내가 없으면 다른 터미널의 전송을 보고 모두 간 것으로 읽게 된다(`unsentFire.ts`).
 * 모의 데몬은 예약을 곧바로 보낸 것으로 치므로, 여기서는 실제 데몬의 순서(접수 → 일부 전송 → 대상 종료)를 재생한다.
 *
 * 쓰다가 결과를 모르게 된 전송과, 모든 터미널 규칙에서 살아 있는 터미널이 목록에서 빠진 경우는 미실행으로 알리지 않는다.
 *
 * 지금의 데몬은 실행하지 못한 예약을 `not_run` 영수증과 그 터미널의 기록(`target_done` · `fire-…`)으로 스스로 남긴다
 * (`automation/not_run.rs`). 그때는 그 기록 하나가 알림이고, 이 창의 추정이 겹쳐 알리지 않는다.
 *
 * 알림 행과 최근 기록은 그 기록을 "터미널 끝"이나 "실패"가 아니라 "미실행"으로 적고, 이유(터미널 종료 · 대상에서 빠짐)는
 * 문장으로 가른다. 토스트의 머리말도 "자동 입력 미실행"이고, 기록의 상태 필터에서 "미실행"만 따로 고를 수 있다.
 * 같은 틱에 따라오는 규칙 끝 안내는 미실행 토스트를 덮지 않는다.
 *
 * 최근 기록의 주의할 상태(실패 · 보류 · 멈춤 · 미실행)는 글자색만이 아니라 저마다 다른 테두리 선으로도 갈린다 — 색을 강제하는
 * 고대비 화면에서도 남는다.
 */
import { expect, test, type Page } from "@playwright/test";
import type { AutomationChangedPayload } from "../../src/generated/AutomationChangedPayload";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import type { AutomationUpdateParams } from "../../src/generated/AutomationUpdateParams";
import type { DaemonEvent } from "../../src/features/daemon/client";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/** 한 탭의 터미널 둘을 겨눈 텍스트 규칙을 띄우고 '지금 보내기'를 접수시킨다. 두 터미널 모두 예약만 된 상태다. */
async function reserve(page: Page, kind: "sessions" | "all" = "sessions") {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    const { currentPlatform } = await import(path) as typeof import("../../src/features/terminal/shortcuts");
    return currentPlatform() === "darwin";
  });
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  const gate = await page.evaluateHandle(async (kind) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path) as typeof import("../../src/store/workbenchStore");
    const storePath = "/src/features/automation/automationStore.ts";
    const { useAutomationStore } = await import(storePath) as typeof import("../../src/features/automation/automationStore");
    const ids = Object.values(useWorkbenchStore.getState().panes).map(pane => pane.sessionId!);
    const rule = {
      rule_id: "queued-rule", status: "active", created_at_ms: 1, updated_at_ms: 1, rule_revision: "rev-1", execution_revision: "1",
      spec: {
        name: "예약 확인", target: kind === "all" ? { kind } : { kind, session_ids: ids }, agents: [],
        trigger: { kind: "every", interval_ms: 60_000 }, text: "make test", submit: true, stop_phrase: null, max_fires: null,
      },
      targets: ids.map(session_id => ({ session_id, phase: "watching", fires: 0 })),
    } as unknown as AutomationRule;
    const history: AutomationChangedPayload[] = [];
    const emit = (payload: Partial<AutomationChangedPayload>) => {
      const entry = {
        rule_id: rule.rule_id, name: rule.spec.name, at_ms: Date.now(), event_id: crypto.randomUUID(), text: null,
        reason_code: null, session_id: null, ...payload,
      } as AutomationChangedPayload;
      history.unshift(entry);
      (client as unknown as { emit(event: DaemonEvent): void }).emit({ kind: "automation.changed", payload: entry });
    };
    Object.assign(client, {
      automationList: async () => structuredClone({ rules: [rule], history, history_total: history.length }),
      automationHistoryPage: async () => ({ history, pending_save: false }),
      automationUpdate: async (params: AutomationUpdateParams) => {
        if (params.action === "fire_now") {
          for (const target of rule.targets) {
            target.manual_fire = { request_id: params.request_id!, target_count: rule.targets.length, status: "pending" };
          }
        }
        return structuredClone(rule);
      },
    });
    const [first, second] = rule.targets;
    return {
      /** 스토어가 읽은 첫 터미널의 영수증 상태. */
      receipt: () => useAutomationStore.getState().rules[0]?.targets[0]?.manual_fire?.status ?? null,
      /** 다음 틱: 대상 하나에 보낸다. */
      send(index: number) {
        const target = rule.targets[index];
        Object.assign(target, { fires: 1, last_fired_at_ms: Date.now(), manual_fire: { ...target.manual_fire!, status: "completed" } });
        emit({ change: "fired", session_id: target.session_id, text: "make test" });
      },
      /** 첫 터미널이 끝난다 — 데몬은 대상을 닫고, 아직 실행하지 않은 예약이면 `unconfirmed`로 확정한다. */
      endFirst() {
        client.killSession(first.session_id, 1);
        const receipt = first.manual_fire!;
        rule.targets[0] = {
          session_id: first.session_id, phase: "done", fires: first.fires, reason_code: "session-exited",
          manual_fire: receipt.status === "pending" ? { ...receipt, status: "unconfirmed" } : receipt,
        };
        emit({ change: "target_done", session_id: first.session_id, reason_code: "session-exited" });
      },
      /**
       * 첫 터미널에 쓰는 중에 터미널이 끝났다 — 데몬은 결과를 모르는 채 영수증을 확정하며 실패를 기록하고, 다음 틱에
       * 대상을 닫는다. 화면은 그 사이의 목록을 읽지 못한다: 읽은 상태는 실행하지 않은 예약이 닫힌 것과 똑같다.
       */
      endFirstUnknown() {
        client.killSession(first.session_id, 1);
        rule.targets[0] = {
          session_id: first.session_id, phase: "done", fires: 0, reason_code: "session-exited",
          manual_fire: { ...first.manual_fire!, status: "unconfirmed" },
        };
        emit({ change: "failed", session_id: first.session_id, reason_code: "submit-timeout", text: "make test" });
        emit({ change: "target_done", session_id: first.session_id, reason_code: "session-exited" });
      },
      /** 모든 터미널 규칙: 데몬은 첫 터미널의 대상을 기록도 이벤트도 없이 목록에서 뺀다. `ended`면 그 터미널이 끝나서다. */
      dropFirst(ended: boolean) {
        if (ended) client.killSession(first.session_id, 1);
        rule.targets.splice(0, 1);
      },
      /** 미실행을 스스로 기록하는 데몬: 첫 터미널이 끝나면 예약을 `not_run`으로 확정하고 그 이유를 기록한 뒤 대상을 닫는다. */
      endFirstRecorded() {
        client.killSession(first.session_id, 1);
        rule.targets[0] = {
          session_id: first.session_id, phase: "done", fires: 0, reason_code: "session-exited",
          manual_fire: { ...first.manual_fire!, status: "not_run" },
        };
        emit({ change: "target_done", session_id: first.session_id, reason_code: "fire-session-exited" });
        emit({ change: "target_done", session_id: first.session_id, reason_code: "session-exited" });
      },
      /** 같은 데몬: 남은 마지막 터미널이 끝나면 미실행 기록 · 대상 닫힘 · 규칙 끝을 한 틱에 남긴다. */
      endLastRecorded() {
        client.killSession(first.session_id, 1);
        const at_ms = Date.now();
        rule.targets[0] = {
          session_id: first.session_id, phase: "done", fires: 0, reason_code: "session-exited",
          manual_fire: { ...first.manual_fire!, status: "not_run" },
        };
        Object.assign(rule, { status: "ended", ended_reason: "sessions-exited" });
        emit({ change: "target_done", session_id: first.session_id, reason_code: "fire-session-exited", at_ms });
        emit({ change: "target_done", session_id: first.session_id, reason_code: "session-exited", at_ms });
        emit({ change: "ended", reason_code: "sessions-exited", at_ms });
      },
      /** 같은 데몬의 모든 터미널 규칙: 살아 있는 첫 터미널의 대상을 버리면서 그 이유를 기록한다. */
      excludeFirstRecorded() {
        rule.targets.splice(0, 1);
        emit({ change: "target_done", session_id: first.session_id, reason_code: "fire-target-excluded" });
      },
      /** 둘째 터미널에 그 사건의 기록을 남긴다 — 기록 행의 상태 표시를 볼 때 쓴다. */
      recordSecond(change: "failed" | "held" | "paused", reason_code: string | null) {
        emit({ change, session_id: second.session_id, reason_code });
      },
      second: second.session_id,
      /** 알림 센터에 쌓인 행 — 자동 입력 화면에서는 벨이 가려져 있어 저장된 행을 읽는다. */
      async notices() {
        const noticePath = "/src/features/notifications/notificationStore.ts";
        const { useNotificationStore } = await import(noticePath) as typeof import("../../src/features/notifications/notificationStore");
        return useNotificationStore.getState().items.map(item => [item.title, item.automationChange, item.detail]);
      },
    };
  }, kind);
  await page.locator(".automation-button").click();
  const rows = page.locator(".automation-rule .automation-target");
  await expect(rows).toHaveCount(2);
  await page.locator(".automation-rule").getByRole("button", { name: /^지금 보내기/ }).click();
  await expect(page.locator(".toast")).toHaveText("지금 전송합니다 — 실패하면 그 이유를 보입니다");
  // 접수 응답 뒤의 조회로 예약(pending)이 화면 상태에 들어온다.
  await expect.poll(() => gate.evaluate(g => g.receipt())).toBe("pending");
  return { gate, rows };
}

/** 최근 기록을 펼쳐 그 이유가 적힌 행의 사건 이름을 읽는다. */
function historyChange(page: Page, reason: string) {
  const panel = page.locator(".automation-history-disclosure");
  return {
    open: () => panel.locator(":scope > summary").press("Enter"),
    label: panel.locator(".automation-history-row").filter({ hasText: reason }).locator(".automation-history-change"),
  };
}

const unsent = "터미널이 끝나 예약한 ‘지금 보내기’를 실행하지 못했습니다";

test("예약만 된 터미널이 끝나면 그 터미널에는 실행하지 못했다고 알리고 알림에도 남긴다", async ({ page }) => {
  const { gate, rows } = await reserve(page);
  await gate.evaluate(g => g.send(1));
  await expect(rows.nth(1)).toContainText("1회");
  await gate.evaluate(g => g.endFirst());

  await expect(page.locator(".toast")).toHaveText(`자동 입력 미실행: 예약 확인 · 탭 1 · zsh #1 — ${unsent}`);
  await expect(rows.nth(0)).toContainText("끝 · 터미널이 끝났습니다");
  await expect(rows.nth(0)).toContainText("0회");
  // 토스트가 사라진 뒤에도 어느 터미널이 받지 못했는지 알림에 남는다.
  expect(await gate.evaluate(g => g.notices())).toEqual([["예약 확인 · 탭 1 · zsh #1", "not_run", unsent]]);
});

test("보낸 뒤에 끝난 터미널은 실패로 알리지 않는다", async ({ page }) => {
  const { gate, rows } = await reserve(page);
  await gate.evaluate(g => { g.send(0); g.send(1); });
  await expect(rows.nth(0)).toContainText("1회");
  await expect.poll(() => gate.evaluate(g => g.receipt())).toBe("completed");
  await gate.evaluate(g => g.endFirst());

  await expect(rows.nth(0)).toContainText("끝 · 터미널이 끝났습니다");
  await expect(rows.nth(0)).toContainText("1회");
  await expect(page.locator(".toast")).not.toContainText(/자동 입력 (실패|미실행)/);
  expect(await gate.evaluate(g => g.notices())).toEqual([]);
});

test("쓰다가 결과를 모르게 된 전송은 대상이 닫힌 뒤에도 미실행으로 알리지 않는다", async ({ page }) => {
  const { gate, rows } = await reserve(page);
  await gate.evaluate(g => g.endFirstUnknown());

  const timedOut = "2초 동안 터미널 응답을 확인하지 못해 Enter를 보내지 않았습니다";
  await expect(page.locator(".toast")).toHaveText(`자동 입력 실패: 예약 확인 · 탭 1 · zsh #1 — ${timedOut}`);
  // 닫힌 상태(끝 · unconfirmed)를 읽은 뒤에도 알림은 그 전송의 실제 결과 하나뿐이다.
  await expect(rows.nth(0)).toContainText("끝 · 터미널이 끝났습니다");
  await expect.poll(() => gate.evaluate(g => g.receipt())).toBe("unconfirmed");
  await expect(page.locator(".toast")).not.toContainText(unsent);
  expect(await gate.evaluate(g => g.notices())).toEqual([["예약 확인 · 탭 1 · zsh #1", "failed", timedOut]]);
  // 결과를 모르는 전송은 기록에서도 미실행이 아니라 실패다.
  const recorded = historyChange(page, timedOut);
  await recorded.open();
  await expect(recorded.label).toHaveText("실패");
});

test("모든 터미널 규칙에서 예약된 터미널이 끝나 목록에서 빠지면 실행하지 못했다고 알린다", async ({ page }) => {
  const { gate, rows } = await reserve(page, "all");
  await gate.evaluate(g => g.dropFirst(true));

  await expect(page.locator(".toast")).toHaveText(`자동 입력 미실행: 예약 확인 · 탭 1 · zsh #1 — ${unsent}`);
  await expect(rows).toHaveCount(1);
  expect(await gate.evaluate(g => g.notices())).toEqual([["예약 확인 · 탭 1 · zsh #1", "not_run", unsent]]);
});

test("모든 터미널 규칙에서 살아 있는 터미널이 목록에서 빠진 것은 미실행으로 알리지 않는다", async ({ page }) => {
  const { gate, rows } = await reserve(page, "all");
  // AI CLI를 닫는 등으로 조건을 벗어난 터미널 — 데몬은 예약째 맡아 두었다가 돌아오면 보낸다.
  await gate.evaluate(g => g.dropFirst(false));

  await expect(rows).toHaveCount(1);
  await expect(page.locator(".toast")).not.toContainText(/자동 입력 (실패|미실행)/);
  expect(await gate.evaluate(g => g.notices())).toEqual([]);
});

test("데몬이 실행하지 못한 예약을 스스로 기록하면 그 기록 하나로 알리고 결과 미확인과 섞지 않는다", async ({ page }) => {
  const { gate, rows } = await reserve(page);
  await gate.evaluate(g => g.endFirstRecorded());

  await expect(page.locator(".toast")).toHaveText(`자동 입력 미실행: 예약 확인 · 탭 1 · zsh #1 — ${unsent}`);
  await expect(rows.nth(0)).toContainText("끝 · 터미널이 끝났습니다");
  await expect.poll(() => gate.evaluate(g => g.receipt())).toBe("not_run");
  // 닫힌 상태를 읽은 뒤에도 알림은 데몬의 기록 하나뿐이다.
  expect(await gate.evaluate(g => g.notices())).toEqual([["예약 확인 · 탭 1 · zsh #1", "not_run", unsent]]);
  // 최근 기록도 그 기록을 터미널 끝과 가른다 — 뒤따른 대상 닫힘은 전처럼 터미널 끝이다.
  const recorded = historyChange(page, unsent);
  await recorded.open();
  await expect(recorded.label).toHaveText("미실행");
  await expect(historyChange(page, "터미널이 끝났습니다").label).toHaveText("터미널 끝");
  // 상태 필터도 둘을 가른다 — "터미널 끝"을 고르면 미실행 기록이 섞여 나오지 않는다.
  const status = page.locator(".automation-history-filters").getByLabel("상태", { exact: true });
  const shown = page.locator(".automation-history-row .automation-history-change");
  await status.selectOption({ label: "미실행" });
  await expect(shown).toHaveText(["미실행"]);
  await expect(recorded.label).toBeVisible();
  await status.selectOption({ label: "터미널 끝" });
  await expect(shown).toHaveText(["터미널 끝"]);
});

test("모든 터미널 규칙에서 데몬이 버린 예약을 기록하면 살아 있는 터미널이어도 그 이유로 알린다", async ({ page }) => {
  const { gate, rows } = await reserve(page, "all");
  await gate.evaluate(g => g.excludeFirstRecorded());

  const excluded = "터미널이 규칙의 대상에서 빠져 예약한 ‘지금 보내기’를 실행하지 못했습니다";
  await expect(page.locator(".toast")).toHaveText(`자동 입력 미실행: 예약 확인 · 탭 1 · zsh #1 — ${excluded}`);
  await expect(rows).toHaveCount(1);
  expect(await gate.evaluate(g => g.notices())).toEqual([["예약 확인 · 탭 1 · zsh #1", "not_run", excluded]]);
  // 터미널은 살아 있다 — 기록이 "터미널 끝"이라고 적지 않는다.
  const recorded = historyChange(page, excluded);
  await recorded.open();
  await expect(recorded.label).toHaveText("미실행");
});

test("마지막 터미널이 끝나 규칙까지 끝나도 미실행 안내가 규칙 끝 안내에 덮이지 않는다", async ({ page }) => {
  const { gate } = await reserve(page);
  await gate.evaluate(g => g.endLastRecorded());

  await expect(page.locator(".toast")).toHaveText(`자동 입력 미실행: 예약 확인 · 탭 1 · zsh #1 — ${unsent}`);
  // 규칙 끝은 알림에 그대로 남는다.
  await expect.poll(async () => (await gate.evaluate(g => g.notices())).map(([title, change]) => `${title} / ${change}`).sort())
    .toEqual(["예약 확인 / ended", "예약 확인 · 탭 1 · zsh #1 / not_run"]);
  await expect(page.locator(".toast")).toHaveText(`자동 입력 미실행: 예약 확인 · 탭 1 · zsh #1 — ${unsent}`);
});

test("최근 기록의 실패 · 보류 · 멈춤 · 미실행은 색 말고도 저마다 다른 테두리 선으로 갈리고, 색을 강제해도 남는다", async ({ page, browserName }) => {
  const { gate } = await reserve(page);
  await gate.evaluate(g => {
    g.recordSecond("failed", "write-failed");
    g.recordSecond("held", "unsent-input");
    g.recordSecond("paused", null);
    g.endFirstRecorded();
  });

  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const exactly = (text: string) => ({ hasText: new RegExp(`^${text}$`) });
  const label = (text: string) => panel.locator(".automation-history-change", exactly(text));
  /** 색과 무관한 표시 — 글자를 두른 테두리 선(자리를 차지하지 않는 외곽선). */
  const outline = (text: string) => label(text).evaluate(el => {
    const style = getComputedStyle(el);
    // 외곽선이 없을 때의 굵기는 쓰이지 않는 기본값(3px)이다 — 모양이 있을 때만 굵기를 읽는다.
    return style.outlineStyle === "none" ? "none" : `${style.outlineStyle} ${style.outlineWidth}`;
  });
  const color = (text: string) => label(text).evaluate(el => getComputedStyle(el).color);
  const marks = { 실패: "solid 1px", 보류: "dotted 2px", 멈춤: "double 3px", 미실행: "dashed 1px" };
  const states = Object.keys(marks);
  const shown = async () => Object.fromEntries(await Promise.all(states.map(async text => [text, await outline(text)])));

  // 일반 표시: 상태마다 선이 다르고, 예사 기록(터미널 끝)에는 선이 없다. 주의 색도 그대로다.
  expect(await shown()).toEqual(marks);
  expect(await outline("터미널 끝")).toBe("none");
  for (const text of states) expect(await color(text), text).not.toBe(await color("터미널 끝"));
  // 표시는 그림뿐이 아니다 — 행을 여는 단추의 읽히는 이름에 상태가 들어 있다.
  for (const text of states) {
    const row = panel.locator(".automation-history-row").filter({ has: page.locator(".automation-history-change", exactly(text)) });
    await expect(row.locator("summary")).toHaveAccessibleName(new RegExp(text));
  }

  // 색을 강제하는 화면(Windows 고대비)에서는 주의 색이 사라진다 — 선은 남아 상태를 가른다.
  // WebKit은 강제 색상을 그리지 않는다(미디어 질의만 참이 된다) — 색이 실제로 강제되는 Chromium에서만 본다.
  if (browserName !== "chromium") return;
  await page.emulateMedia({ forcedColors: "active" });
  for (const text of states) expect(await color(text), text).toBe(await color("터미널 끝"));
  expect(await shown()).toEqual(marks);
  expect(await outline("터미널 끝")).toBe("none");
});
