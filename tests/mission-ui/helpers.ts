/**
 * test:mission-ui 공용 도우미(O16). plain-browser 미리보기
 * (MockDaemonClient + window.__mockDaemon harness)를 잡고 시나리오를 심는다.
 * evaluate 콜백은 브라우저 안에서 실행되므로 Node 쪽 클로저를 닫지 않는다 —
 * 모든 콜백은 window.__mockDaemon에 직접 접근하는 자기완결 함수다.
 */

import { expect, type Locator, type Page } from "@playwright/test";
import type { DaemonClient } from "../../src/features/daemon/client";

/**
 * 완료 조건·세부 작업은 새 AI 작업 창의 접힌 "세부 작업 · 완료 조건 · 그룹 · 도움말" 안에 있다.
 * 그 안의 입력을 다루는 스펙은 창이 열릴 때 이 구역을 한 번 펴 둔다. 화면을 불러오기 전에 부른다.
 */
export async function keepCreateExtrasOpen(page: Page): Promise<void> {
  await page.addInitScript(() => {
    new MutationObserver(() => {
      const more = document.querySelector<HTMLDetailsElement>("[data-testid=create-more]:not([data-test-opened])");
      if (!more) return;
      more.dataset.testOpened = "";
      more.open = true;
    }).observe(document, { childList: true, subtree: true });
  });
}

/** 첫 실행 셸 선택 모달이 뜨지 않게 기본 프로필 + 한국어를 미리 심는다. */
export async function prepare(page: Page): Promise<void> {
  await page.addInitScript(() => {
    // 미리보기는 저장된 셸이 현재 브라우저의 탐지 목록에 있어야 바로 시작한다.
    const platform = `${navigator.userAgent} ${navigator.platform}`;
    const defaultProfileId = /\bwin/i.test(platform) ? "powershell" : /mac|darwin/i.test(platform) ? "zsh" : "bash";
    window.localStorage.setItem(
      "iyagi.shellprofiles.v1",
      JSON.stringify({ state: { custom: [], defaultProfileId }, version: 0 }),
    );
    window.localStorage.setItem(
      "iyagi.language.v1",
      JSON.stringify({ state: { language: "ko" }, version: 0 }),
    );
    // 새 AI 작업은 CLI 스웜으로 열린다. 팀 선택을 다루는 시험은 지난번에 팀으로 시작한 상태에서 연다.
    if (!window.localStorage.getItem("iyagi.missionCrew.v1")) {
      window.localStorage.setItem("iyagi.missionCrew.v1", '{"templateId":null}');
    }
  });
  await page.goto("/");
  await expect(page.getByTestId("new-tab-button")).toBeVisible({ timeout: 20_000 });
}

/**
 * 자동 입력의 규칙 카드는 한 줄로 접혀 있어 편집·삭제 같은 단추는 펼쳐야 보인다. `scope`는 카드나
 * 그 상위 영역이다. 이미 펼쳐져 있으면 그대로 둔다.
 */
export async function expandRuleCard(scope: Locator | Page): Promise<void> {
  const toggle = scope.locator(".automation-rule-toggle").first();
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
}

/** 팀 관제는 한눈에 보기로 열린다. 할 일 카드는 상세 관제의 접힌 목록 안에 있다. */
export async function openTaskCards(page: Page): Promise<void> {
  await page.getByTestId("toggle-board").press("Enter");
  await page.getByTestId("board-detailed").press("Enter");
  await page.locator(".board-task-list > summary").press("Enter");
}

/** 사이에 있는 단추 수와 관계없이 `key`만 눌러 `target`까지 간다. 닿지 못하면 실패한다. */
export async function tabTo(page: Page, target: Locator, key: "Tab" | "Shift+Tab" = "Tab"): Promise<void> {
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press(key);
    if (await target.evaluate(el => el === document.activeElement)) break;
  }
  await expect(target).toBeFocused({ timeout: 1500 });
}

interface HarnessApi {
  reset(): void;
  seedMission(options?: { title?: string; goal?: string; agents?: number }): Promise<string>;
  addAgents(missionId: string, count: number): Promise<string[]>;
  addMessage(
    missionId: string,
    options: { role?: string; text: string; delivery?: string },
  ): Promise<string>;
  openDecision(missionId: string, options?: { blocking?: boolean }): Promise<string>;
  stageForAcceptance(missionId: string): Promise<{ candidateId: string }>;
  replaceCandidate(missionId: string): Promise<{ candidateId: string }>;
  failNextStart(): void;
  missions(): Array<{ id: string; state: string; title: string }>;
  openMissionTab(missionId: string): string | null;
  getActiveTabId(): string | null;
  getTabCount(): number;
  readonly client: Pick<DaemonClient, "missionMessage">;
}

type HarnessWindow = Window & { __mockDaemon?: HarnessApi };

/** mission을 심어 탭으로 연다. 반환은 mission id. */
export async function seedAndOpen(
  page: Page,
  options: { title?: string; goal?: string; agents?: number } = {},
): Promise<string> {
  const missionId = await page.evaluate((opts) => {
    const w = window as unknown as HarnessWindow;
    const api = w.__mockDaemon;
    if (!api) throw new Error("window.__mockDaemon is not installed");
    api.reset();
    return api.seedMission(opts);
  }, options);
  await page.evaluate((id) => {
    const w = window as unknown as HarnessWindow;
    const api = w.__mockDaemon;
    if (!api) throw new Error("window.__mockDaemon is not installed");
    api.openMissionTab(id);
  }, missionId);
  await expect(page.getByTestId("mission-page")).toBeVisible();
  return missionId;
}

/** An answered decision closes its panel and keeps the selected option in the daemon snapshot. */
export async function expectDecisionAnswered(page: Page, missionId: string, optionId: string): Promise<void> {
  await expect(page.getByTestId("decision-panel")).toBeHidden();
  await expect.poll(() => page.evaluate(async ({ missionId, optionId }) => {
    const { entities } = await window.__mockDaemon!.client.missionSnapshot({
      mission_id: missionId, snapshot_id: null, cursor: null,
    });
    return entities.some(entity => entity.kind === "decision"
      && entity.value.state === "answered" && entity.value.selected_option_id === optionId);
  }, { missionId, optionId })).toBe(true);
}

export function harnessAddAgents(page: Page, missionId: string, count: number): Promise<string[]> {
  return page.evaluate(
    ([id, n]) => {
      const api = (window as unknown as HarnessWindow).__mockDaemon;
      if (!api) throw new Error("window.__mockDaemon is not installed");
      return api.addAgents(id, n);
    },
    [missionId, count] as [string, number],
  );
}

export function harnessAddMessage(
  page: Page,
  missionId: string,
  options: { role?: string; text: string; delivery?: string },
): Promise<string> {
  return page.evaluate(
    ([id, opts]) => {
      const api = (window as unknown as HarnessWindow).__mockDaemon;
      if (!api) throw new Error("window.__mockDaemon is not installed");
      return api.addMessage(id, opts);
    },
    [missionId, options] as [string, { role?: string; text: string; delivery?: string }],
  );
}

export function harnessOpenDecision(
  page: Page,
  missionId: string,
  options: { blocking?: boolean } = {},
): Promise<string> {
  return page.evaluate(
    ([id, opts]) => {
      const api = (window as unknown as HarnessWindow).__mockDaemon;
      if (!api) throw new Error("window.__mockDaemon is not installed");
      return api.openDecision(id, opts);
    },
    [missionId, options] as [string, { blocking?: boolean }],
  );
}

export function harnessStageForAcceptance(page: Page, missionId: string): Promise<{ candidateId: string }> {
  return page.evaluate((id) => {
    const api = (window as unknown as HarnessWindow).__mockDaemon;
    if (!api) throw new Error("window.__mockDaemon is not installed");
    return api.stageForAcceptance(id);
  }, missionId);
}

export function harnessReplaceCandidate(page: Page, missionId: string): Promise<{ candidateId: string }> {
  return page.evaluate((id) => {
    const api = (window as unknown as HarnessWindow).__mockDaemon;
    if (!api) throw new Error("window.__mockDaemon is not installed");
    return api.replaceCandidate(id);
  }, missionId);
}

export function harnessFailNextStart(page: Page): Promise<void> {
  return page.evaluate(() => {
    const api = (window as unknown as HarnessWindow).__mockDaemon;
    if (!api) throw new Error("window.__mockDaemon is not installed");
    api.failNextStart();
  });
}

export function harnessMissions(
  page: Page,
): Promise<Array<{ id: string; state: string; title: string }>> {
  return page.evaluate(() => {
    const api = (window as unknown as HarnessWindow).__mockDaemon;
    if (!api) throw new Error("window.__mockDaemon is not installed");
    return api.missions();
  });
}

export function harnessGetActiveTabId(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const api = (window as unknown as HarnessWindow).__mockDaemon;
    if (!api) throw new Error("window.__mockDaemon is not installed");
    return api.getActiveTabId();
  });
}

export function harnessGetTabCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const api = (window as unknown as HarnessWindow).__mockDaemon;
    if (!api) throw new Error("window.__mockDaemon is not installed");
    return api.getTabCount();
  });
}

/** mission.message 호출 수를 세는 창구(U04 전송 횟수 단언). */
export async function instrumentMissionSend(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as HarnessWindow & { __missionSendCount?: () => number };
    const mockApi = w.__mockDaemon;
    if (!mockApi) throw new Error("window.__mockDaemon is not installed");
    let count = 0;
    const original = mockApi.client.missionMessage.bind(mockApi.client);
    mockApi.client.missionMessage = async params => {
      count += 1;
      return original(params);
    };
    w.__missionSendCount = () => count;
  });
}

export function sendCount(page: Page): Promise<number> {
  return page.evaluate(
    () => (window as unknown as { __missionSendCount?: () => number }).__missionSendCount?.() ?? 0,
  );
}
