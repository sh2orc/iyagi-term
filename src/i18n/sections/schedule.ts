/**
 * schedule 섹션 — 한 번 예약(자동 입력 화면의 "한 번(시각)")의 상태·카운트다운·토스트/알림 문구.
 * 상태(`schedule.status.*`)와 이유(`schedule.reason.*`)는 데몬의
 * ScheduledCommandStatus/reason_code 문자열과 1:1이다.
 */
import type { SectionMessages } from "../core";

export const ko = {
  "schedule.title": "예약 명령",
  "schedule.command.hint": "명령 끝에 Enter가 함께 전송되어 셸 명령으로 실행됩니다. 그 시각에 AI CLI 등 셸이 아닌 프로그램이 입력을 받고 있으면 치지 않고 건너뛰어 알립니다.",
  "schedule.quick.1m": "+1분",
  "schedule.quick.5m": "+5분",
  "schedule.quick.30m": "+30분",
  "schedule.quick.1h": "+1시간",

  "schedule.list.cancel": "취소",
  "schedule.list.canceling": "취소 중…",
  "schedule.list.retry": "다시 불러오기",
  "schedule.list.limit": "현재 실행 관리자는 페이지 이동을 지원하지 않아 일부 예약이 보이지 않을 수 있습니다. 실행 관리자를 재시작하면 대기 중인 예약은 건너뛰어집니다.",
  "schedule.list.emptyPage": "이 페이지에 예약이 없습니다. 이전 페이지에서 확인하세요.",
  "schedule.list.pages": "예약 목록 페이지",
  "schedule.list.first": "처음",
  "schedule.list.previous": "이전",
  "schedule.list.next": "다음",
  "schedule.list.page": "{n}페이지",
  "schedule.countdown": "{time} 후",
  "schedule.countdown.now": "곧 실행",
  "schedule.duration.h": "{n}시간",
  "schedule.duration.m": "{n}분",
  "schedule.duration.s": "{n}초",

  "schedule.status.pending": "대기 중",
  "schedule.status.firing": "전송 중",
  "schedule.status.fired": "전송됨",
  "schedule.status.failed": "실패",
  "schedule.status.unconfirmed": "전송 확인 불가",
  "schedule.status.skipped": "건너뜀",
  "schedule.status.cancelled": "취소됨",

  "schedule.reason.session-gone": "대상 터미널이 이미 끝났습니다",
  "schedule.reason.guard-suspended": "자원 가드로 일시정지 중인 터미널입니다",
  "schedule.reason.session-exited": "터미널이 종료되어 건너뛰었습니다",
  "schedule.reason.write-failed": "터미널에 쓰지 못했습니다",
  "schedule.reason.delivery-unconfirmed": "전송 결과를 확인할 수 없습니다. 나중에 전송될 수도 있으니 다시 보내기 전에 터미널을 확인하세요.",
  "schedule.reason.daemon-restart": "실행 관리자가 재시작되어 건너뛰었습니다",
  "schedule.reason.program-running": "셸이 아닌 프로그램(AI CLI 등)이 입력을 받고 있어 치지 않았습니다 — 필요하면 직접 입력하세요",
  "schedule.reason.invalid-control-character": "명령에 터미널 제어 문자가 있어 입력하지 않았습니다. 해당 문자를 제거하고 다시 예약하세요",
  "schedule.reason.unknown": "알 수 없는 사유",

  "schedule.error.past": "실행 시각은 현재보다 미래여야 합니다.",
  "schedule.error.invalidTime": "올바른 현지 시각을 입력하세요. 서머타임 전환으로 존재하지 않는 시각은 사용할 수 없습니다.",
  "schedule.error.tooFar": "실행 시각은 현재부터 365일 이내여야 합니다.",
  "schedule.error.command": "명령은 NUL 문자 없이 1~4000바이트여야 합니다.",
  "schedule.error.create": "예약 결과를 확인하지 못했습니다: {message}. 다시 예약하기 전에 목록을 확인하세요.",
  "schedule.error.list": "예약 목록을 불러오지 못했습니다. 표시된 목록은 최신 상태가 아닐 수 있습니다.",
  "schedule.error.cancel": "예약 취소 결과를 확인하지 못했습니다: {message}. 목록을 확인하세요.",
  "schedule.error.cancelTooLate": "예약을 취소하지 못했습니다. 이미 전송 중이거나 끝났을 수 있으니 목록을 확인하세요.",

  "schedule.toast.fired": "예약 명령 실행됨: {command}",
  "schedule.toast.failed": "예약 명령 실패: {command}",
  "schedule.toast.unconfirmed": "예약 명령 전송 확인 불가: {command}",
  "schedule.toast.skipped": "예약 명령 건너뜀: {command} — {reason}",
};

export const en = {
  "schedule.title": "Scheduled command",
  "schedule.command.hint": "An Enter is sent after the command, so it runs as a shell command. If an AI CLI or another program, not the shell, is taking input at that time, it is skipped and you are notified.",
  "schedule.quick.1m": "+1m",
  "schedule.quick.5m": "+5m",
  "schedule.quick.30m": "+30m",
  "schedule.quick.1h": "+1h",

  "schedule.list.cancel": "Cancel",
  "schedule.list.canceling": "Canceling…",
  "schedule.list.retry": "Reload",
  "schedule.list.limit": "This daemon does not support pages, so some schedules may not appear. Restarting the daemon skips pending schedules.",
  "schedule.list.emptyPage": "There are no schedules on this page. Check the previous page.",
  "schedule.list.pages": "Schedule pages",
  "schedule.list.first": "First",
  "schedule.list.previous": "Previous",
  "schedule.list.next": "Next",
  "schedule.list.page": "Page {n}",
  "schedule.countdown": "in {time}",
  "schedule.countdown.now": "any moment",
  "schedule.duration.h": "{n}h",
  "schedule.duration.m": "{n}m",
  "schedule.duration.s": "{n}s",

  "schedule.status.pending": "Pending",
  "schedule.status.firing": "Sending",
  "schedule.status.fired": "Sent",
  "schedule.status.failed": "Failed",
  "schedule.status.unconfirmed": "Delivery unconfirmed",
  "schedule.status.skipped": "Skipped",
  "schedule.status.cancelled": "Cancelled",

  "schedule.reason.session-gone": "the target terminal already ended",
  "schedule.reason.guard-suspended": "the terminal is suspended by the resource guard",
  "schedule.reason.session-exited": "the terminal exited before the scheduled time",
  "schedule.reason.write-failed": "could not write to the terminal",
  "schedule.reason.delivery-unconfirmed": "Delivery could not be confirmed and may still complete. Check the terminal before sending again.",
  "schedule.reason.daemon-restart": "the daemon restarted before the scheduled time",
  "schedule.reason.program-running": "a program other than the shell (such as an AI CLI) was taking input, so it was not typed — enter it yourself if needed",
  "schedule.reason.invalid-control-character": "the command contains terminal control characters and was not typed; remove them and schedule it again",
  "schedule.reason.unknown": "unknown reason",

  "schedule.error.past": "The run time must be in the future.",
  "schedule.error.invalidTime": "Enter a valid local time. Times skipped during a daylight saving transition cannot be used.",
  "schedule.error.tooFar": "The run time must be within 365 days.",
  "schedule.error.command": "The command must be 1–4000 bytes and contain no NUL characters.",
  "schedule.error.create": "Could not confirm the schedule: {message}. Check the list before scheduling again.",
  "schedule.error.list": "Could not load scheduled commands. The displayed list may be out of date.",
  "schedule.error.cancel": "Could not confirm cancellation: {message}. Check the list.",
  "schedule.error.cancelTooLate": "Could not cancel. The command may already be sending or finished; check the list.",

  "schedule.toast.fired": "Scheduled command ran: {command}",
  "schedule.toast.failed": "Scheduled command failed: {command}",
  "schedule.toast.unconfirmed": "Scheduled command delivery unconfirmed: {command}",
  "schedule.toast.skipped": "Scheduled command skipped: {command} — {reason}",
};

export const scheduleSection: SectionMessages = { ko, en };
