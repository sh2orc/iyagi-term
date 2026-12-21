import { beforeEach, expect, it, vi } from "vitest";
import { RateLimitNotice, RetryNotice } from "./RateLimitNotice";
import { click, fakeMission, fakeTask, renderUi, resetAllMissionState } from "./testSupport";
import { t, useI18nStore } from "../../i18n";
import { endTimeText } from "../automation/automationSpec";

beforeEach(resetAllMissionState);

it.each(["ko", "en"] as const)("%s 예정 시각이 없거나 유효하지 않으면 시각 미정으로 안내한다", language => {
  useI18nStore.setState({ language });
  const task = fakeTask(fakeMission().id, "blocked", { blocked_code: "transient_retry", dispatch_after_unix_ms: null });
  const ui = renderUi(<RetryNotice task={task} />);
  try {
    expect(ui.container.textContent).toContain(t("missions.notice.retryUnknown"));
    ui.rerender(<RateLimitNotice task={{ ...task, blocked_code: "provider_rate_limited",
      dispatch_after_unix_ms: "18446744073709551615" }} />);
    expect(ui.container.textContent).toContain(t("missions.notice.rateLimitUnknown"));
    expect(ui.container.textContent).not.toContain("Invalid Date");
  } finally { ui.unmount(); }
});

it.each(["ko", "en"] as const)("%s 자동 재시도 시각과 보존되는 실패를 설명한다", language => {
  useI18nStore.setState({ language });
  const after = Date.UTC(2026, 8, 16, 10, 30);
  const task = fakeTask(fakeMission().id, "blocked", { blocked_code: "transient_retry", dispatch_after_unix_ms: String(after) });
  const ui = renderUi(<RetryNotice task={task} />);
  expect(ui.container.textContent).toContain(endTimeText(after, Date.now(), language));
  expect(ui.container.textContent).toContain(t("missions.retry.options"));
  expect(ui.container.querySelector("button")).toBeNull();
  ui.unmount();
  for (const changed of [{ ...task, state: "cancelled" as const }, { ...task, blocked_code: "provider_rate_limited" }]) {
    const hidden = renderUi(<RetryNotice task={changed} />);
    expect(hidden.container.textContent).toBe("");
    hidden.unmount();
  }
});

it.each(["ko", "en"] as const)("%s 해제 시각과 이전 실패 복구의 차이를 표시한다", language => {
  useI18nStore.setState({ language });
  const reset = Date.UTC(2026, 8, 16, 10, 30);
  const task = fakeTask(fakeMission().id, "blocked", { blocked_code: "provider_rate_limited", dispatch_after_unix_ms: String(reset) });
  const ui = renderUi(<RateLimitNotice task={task} />);
  expect(ui.container.textContent).toContain(endTimeText(reset, Date.now(), language));
  expect(ui.container.textContent).toContain(t("missions.quota.options"));
  expect(ui.container.querySelector("button")).toBeNull();
  ui.unmount();
});

it("대기 시각은 알림과 같은 표기 — 오늘이면 시각만, 다른 날은 짧은 날짜, 초 없이", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 11, 6, 0));
  try {
    useI18nStore.setState({ language: "en" });
    const line = (at: Date) => {
      const task = fakeTask(fakeMission().id, "blocked", { blocked_code: "transient_retry", dispatch_after_unix_ms: String(at.getTime()) });
      const ui = renderUi(<RetryNotice task={task} />);
      const text = ui.container.querySelector("[data-testid=retry-notice-line]")?.textContent;
      ui.unmount();
      return text;
    };
    // 예전에는 "12/11/2026, 8:17:43 AM" — 12월 11일인지 11월 12일인지 알 수 없었다.
    expect(line(new Date(2026, 11, 11, 8, 17, 43))).toMatch(/· after 8:17\sAM$/u);
    expect(line(new Date(2026, 11, 12, 8, 17, 43))).toMatch(/· after Dec 12, 8:17\sAM$/u);
  } finally {
    vi.useRealTimers();
  }
});

it("종료 작업에는 과거 해제 시각을 활성 대기로 표시하지 않는다", () => {
  const task = fakeTask(fakeMission().id, "cancelled", { blocked_code: "provider_rate_limited", dispatch_after_unix_ms: "1" });
  const ui = renderUi(<RateLimitNotice task={task} />);
  expect(ui.container.textContent).toBe("");
  ui.unmount();
});

it("대기 안내는 한 줄 상태·모델 변경 행동·자세히로 보여 주고 낭독 영역을 만들지 않는다", () => {
  const onChangeModel = vi.fn();
  const reset = Date.UTC(2026, 8, 16, 10, 30);
  const task = fakeTask(fakeMission().id, "blocked", { blocked_code: "provider_rate_limited", dispatch_after_unix_ms: String(reset) });
  const ui = renderUi(<RateLimitNotice task={task} onChangeModel={onChangeModel} />);
  expect(ui.container.querySelector("[data-testid=rate-limit-notice-line]")?.textContent)
    .toBe(t("missions.notice.rateLimit", { reset: endTimeText(reset, Date.now(), "ko") }));
  expect(ui.container.querySelector("details")?.textContent).toContain(t("missions.quota.options"));
  expect(ui.container.querySelector("[role=status], [aria-live]")).toBeNull();
  click(ui.container.querySelector("[data-testid=rate-limit-change-model]")!);
  expect(onChangeModel).toHaveBeenCalledTimes(1);
  ui.rerender(<RateLimitNotice task={{ ...task, active_run_id: "new-run" }} onChangeModel={onChangeModel} />);
  expect(ui.container.querySelector("[data-testid=rate-limit-notice]")).toBeNull();
  ui.unmount();
});
