/**
 * 예약 명령 표시 유틸: 기간·카운트다운 문구, datetime-local 왕복,
 * 상태·이유 키 매핑, 바이트 상한.
 */
import { describe, expect, it } from "vitest";
import { t } from "../../i18n";
import {
  COMMAND_MAX_BYTES,
  countdownText,
  formatDuration,
  fromLocalInputValue,
  scheduleReasonText,
  scheduleStatusKey,
  toLocalInputValue,
  utf8ByteLength,
} from "./scheduleText";

describe("formatDuration/countdownText", () => {
  it("하루가 넘으면 일로 센다 — 주간 한도 배지가 \"131시간 12분 30초\"로 보였다", () => {
    const ms = (((5 * 24 + 11) * 60 + 12) * 60 + 30) * 1000;
    expect(formatDuration(ms, t)).toBe(
      [
        t("monitor.quota.durationDays", { days: 5 }),
        t("schedule.duration.h", { n: 11 }),
        t("schedule.duration.m", { n: 12 }),
        t("schedule.duration.s", { n: 30 }),
      ].join(" "),
    );
    // 정확히 하루는 일만, 23시간 59분은 그대로 시간.
    expect(formatDuration(86_400_000, t)).toBe(t("monitor.quota.durationDays", { days: 1 }));
    expect(formatDuration(86_400_000 - 60_000, t)).toBe(
      [t("schedule.duration.h", { n: 23 }), t("schedule.duration.m", { n: 59 })].join(" "),
    );
  });

  it("시·분·초를 i18n 단위로 조립한다", () => {
    expect(formatDuration(0, t)).toBe(t("schedule.duration.s", { n: 0 }));
    expect(formatDuration(45_000, t)).toBe(t("schedule.duration.s", { n: 45 }));
    expect(formatDuration(3 * 60_000, t)).toBe(t("schedule.duration.m", { n: 3 }));
    // 2시간 3분 20초처럼 큰 값도 내려가는 단위는 생략한다.
    expect(formatDuration((2 * 3600 + 3 * 60 + 20) * 1000, t)).toBe(
      [
        t("schedule.duration.h", { n: 2 }),
        t("schedule.duration.m", { n: 3 }),
        t("schedule.duration.s", { n: 20 }),
      ].join(" "),
    );
  });

  it("예약까지 1초 미만이면 곧 실행으로 표시하고 정확히 1초부터는 초를 표시한다", () => {
    const now = 1_000_000_000;
    expect(countdownText(now + 1, now, t)).toBe(t("schedule.countdown.now"));
    expect(countdownText(now + 999, now, t)).toBe(t("schedule.countdown.now"));
    expect(countdownText(now + 1_000, now, t)).toBe(
      t("schedule.countdown", { time: t("schedule.duration.s", { n: 1 }) }),
    );
  });

  it("카운트다운은 남은 시간을 붙이고 지나면 '곧 실행'이다", () => {
    const now = 1_000_000_000;
    expect(countdownText(now + 30_000, now, t)).toBe(
      t("schedule.countdown", { time: t("schedule.duration.s", { n: 30 }) }),
    );
    expect(countdownText(now, now, t)).toBe(t("schedule.countdown.now"));
    expect(countdownText(now - 5_000, now, t)).toBe(t("schedule.countdown.now"));
  });
});

describe("datetime-local 왕복", () => {
  it("로컬 시각 문자열과 epoch ms가 서로 되돌아간다(분 단위)", () => {
    const ms = new Date(2026, 9, 20, 14, 5).getTime();
    expect(toLocalInputValue(ms)).toBe("2026-10-20T14:05");
    expect(fromLocalInputValue(toLocalInputValue(ms))).toBe(ms);
  });

  it("초를 보존하고 1초 미만은 올려 퀵 예약이 지정 시간보다 일찍 실행되지 않게 한다", () => {
    const now = new Date(2026, 9, 20, 14, 5, 59, 980).getTime();
    const requested = now + 60_000;
    const input = toLocalInputValue(requested);
    expect(input).toBe("2026-10-20T14:07");
    expect(fromLocalInputValue(input) - requested).toBe(20);
    const withSeconds = new Date(2026, 9, 20, 14, 5, 31).getTime();
    expect(toLocalInputValue(withSeconds)).toBe("2026-10-20T14:05:31");
    expect(fromLocalInputValue(toLocalInputValue(withSeconds))).toBe(withSeconds);
  });

  it("못 쓴 값은 NaN", () => {
    expect(Number.isNaN(fromLocalInputValue(""))).toBe(true);
    expect(Number.isNaN(fromLocalInputValue("not-a-date"))).toBe(true);
    expect(Number.isNaN(fromLocalInputValue("2026-02-30T12:00"))).toBe(true);
    expect(Number.isNaN(fromLocalInputValue("2026-10-20T14:05Z"))).toBe(true);
  });
});

describe("상태·이유 문구", () => {
  it("상태 키는 그대로 접두를 붙인다", () => {
    expect(scheduleStatusKey("pending")).toBe("schedule.status.pending");
    expect(scheduleStatusKey("fired")).toBe("schedule.status.fired");
    expect(scheduleStatusKey("failed", "delivery-unconfirmed")).toBe("schedule.status.unconfirmed");
    expect(scheduleStatusKey("failed", "write-failed")).toBe("schedule.status.failed");
  });

  it("아는 이유는 문구로, 모르는 이유는 원문으로", () => {
    expect(scheduleReasonText("session-gone", t)).toBe(t("schedule.reason.session-gone"));
    expect(scheduleReasonText("guard-suspended", t)).toBe(t("schedule.reason.guard-suspended"));
    expect(scheduleReasonText("delivery-unconfirmed", t)).toBe(t("schedule.reason.delivery-unconfirmed"));
    expect(scheduleReasonText("program-running", t)).toBe(t("schedule.reason.program-running"));
    // 자동 입력과 같은 안전장치로 건너뛴 예약은 자동 입력의 이유 문구를 쓴다.
    expect(scheduleReasonText("approval-pending", t)).toBe(t("automation.reason.approval-pending"));
    expect(scheduleReasonText("agent-waiting", t)).toBe(t("automation.reason.agent-waiting"));
    expect(scheduleReasonText("secret-prompt", t)).toBe(t("automation.reason.secret-prompt"));
    expect(scheduleReasonText("unsent-input", t)).toBe(t("automation.reason.unsent-input"));
    // 명령은 입력했지만 Enter를 보내지 못했다 — 자동 입력과 같은 문구.
    expect(scheduleReasonText("left-unsent", t)).toBe(t("automation.reason.left-unsent"));
    expect(t("automation.reason.left-unsent")).not.toBe("automation.reason.left-unsent");
    expect(scheduleReasonText("brand-new-code", t)).toBe("brand-new-code");
    expect(scheduleReasonText(null, t)).toBeNull();
    expect(scheduleReasonText("", t)).toBeNull();
  });

  it("화면 응답을 확인하지 못해 Enter를 보내지 않은 예약도 원문 코드 대신 문장으로 알린다", () => {
    // 데몬(scheduled_commands.rs `fire_one`)은 명령을 쓴 뒤 2초 동안 화면 응답을 확인하지 못하면
    // `submit-timeout`으로 실패를 확정한다. 문구가 없으면 예약 목록과 알림에 코드 원문이 그대로 보인다.
    expect(scheduleReasonText("submit-timeout", t)).toBe(t("automation.reason.submit-timeout"));
    expect(t("automation.reason.submit-timeout")).not.toBe("automation.reason.submit-timeout");
    expect(t("automation.reason.submit-timeout")).not.toBe("submit-timeout");
  });
});

describe("명령 바이트 상한", () => {
  it("한글은 바이트로 센다(데몬 규칙과 같은 단위)", () => {
    expect(utf8ByteLength("cargo test")).toBe(10);
    // 한글 낱글 3바이트 × 3.
    expect(utf8ByteLength("명령을")).toBe(9);
    expect(utf8ByteLength("x".repeat(COMMAND_MAX_BYTES))).toBe(COMMAND_MAX_BYTES);
  });
});
