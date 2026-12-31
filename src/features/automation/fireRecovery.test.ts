/** 응답을 잃은 '지금 보내기'의 결과 읽기: 실행하지 못한 요청과 결과를 모르는 요청을 섞지 않는다. */
import { expect, it } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { t, useI18nStore } from "../../i18n";
import { fireOutcome } from "./fireRecovery";

type Target = AutomationRule["targets"][number];
type Status = NonNullable<Target["manual_fire"]>["status"];

const targets = (...statuses: Status[]): Target[] => statuses.map((status, index) => ({
  session_id: `sess-${index}`, phase: "done", fires: 0, manual_fire: { request_id: "fire-1", target_count: statuses.length, status },
}) as unknown as Target);

it("실행 전에 대상이 끝난 요청은 결과 미확인이 아니라 미실행으로 읽는다", () => {
  expect(fireOutcome(targets("not_run", "not_run"), "fire-1")).toBe("not_run");
  // 쓰다가 결과를 모르게 된 전송은 그대로 미확인이다.
  expect(fireOutcome(targets("unconfirmed", "unconfirmed"), "fire-1")).toBe("unconfirmed");
  // 일부 터미널만 실행하지 못한 요청도 결과를 모르는 것이 아니다 — 나머지 터미널의 결과로 읽는다.
  expect(fireOutcome(targets("not_run", "completed"), "fire-1")).toBe("partly_not_run");
  expect(fireOutcome(targets("not_run", "failed"), "fire-1")).toBe("failed");
  expect(fireOutcome(targets("not_run", "cancelled"), "fire-1")).toBe("cancelled");
  // 결과를 모르는 터미널이 하나라도 있거나 결과가 갈리면 전처럼 단정하지 않는다.
  expect(fireOutcome(targets("not_run", "unconfirmed"), "fire-1")).toBe("unconfirmed");
  expect(fireOutcome(targets("not_run", "completed", "failed"), "fire-1")).toBe("unconfirmed");
  expect(fireOutcome(targets("completed", "failed"), "fire-1")).toBe("unconfirmed");
  expect(fireOutcome(targets("completed", "completed"), "fire-1")).toBe("completed");
  expect(fireOutcome(targets("not_run", "pending"), "fire-1")).toBe("pending");
  // 카드의 안내는 결과 이름으로 문구를 고른다(`automation.recovery.<결과>`).
  useI18nStore.setState({ language: "ko" });
  expect(t("automation.recovery.not_run")).toBe("이전 요청은 대상이 끝나 실행하지 못했습니다. 입력한 것이 없습니다.");
  expect(t("automation.recovery.partly_not_run")).toBe("이전 요청은 일부 터미널에만 입력했습니다. 나머지는 대상이 끝나 실행하지 못했습니다.");
});
