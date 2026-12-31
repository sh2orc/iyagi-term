/** 기록의 상태 읽기: 실행하지 못한 '지금 보내기'는 터미널 끝·실패와 섞지 않는다. */
import { expect, it } from "vitest";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import { t, useI18nStore } from "../../i18n";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { registerCatalog } from "../../i18n/core";
import { historyStatus, statuses } from "./auditHistory";

// 기록 화면의 문구는 그 화면을 열 때 읽는다.
registerCatalog("automationPage", automationPageCatalog);

const entry = (change: AutomationChangedPayload["change"], reason_code: string | null) =>
  ({ rule_id: "r-1", change, reason_code, at_ms: 1 }) as AutomationChangedPayload;

it("실행하지 못한 예약의 기록은 이유가 무엇이든 미실행으로 읽고, 다른 기록은 전처럼 읽는다", () => {
  // 터미널이 끝나지 않고 대상에서 빠진 때에도 데몬은 `target_done`으로 남긴다.
  for (const reason of ["fire-session-exited", "fire-target-excluded", "fire-target-done"]) {
    expect(historyStatus(entry("target_done", reason))).toBe("not_run");
  }
  expect(historyStatus(entry("target_done", "session-exited"))).toBe("target_done");
  expect(historyStatus(entry("target_done", "ai-session-ended"))).toBe("target_done");
  // 쓰다가 결과를 모르게 된 전송은 실패로 남는다.
  expect(historyStatus(entry("failed", "delivery-unconfirmed"))).toBe("failed");
  expect(historyStatus(entry("failed", "submit-timeout"))).toBe("failed");
  expect(historyStatus(entry("paused", "ai-approval"))).toBe("pending");

  useI18nStore.setState({ language: "ko" });
  expect(t("automation.history.state.not_run")).toBe("미실행");
  useI18nStore.setState({ language: "en" });
  expect(t("automation.history.state.not_run")).toBe("Not run");
  useI18nStore.setState({ language: "ko" });
});

it("기록의 상태 필터에서 미실행을 고를 수 있고, 선택지마다 이름이 있다", () => {
  // 터미널 끝(`target_done`) 선택지와 따로다 — 페이지 조회에서는 데몬이 같은 이름으로 거른다(history.rs `status`).
  expect(statuses).toContain("not_run");
  for (const status of statuses) expect(t(`automation.history.state.${status}`)).not.toContain("automation.");
});
