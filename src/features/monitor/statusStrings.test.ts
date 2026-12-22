/**
 * monitor 섹션 i18n 연결 검증:
 * - 사전 등록된 en 번역(translate 직접 단언).
 * - statusStrings/format이 저장 언어를 따라가는지(호출 시점 t() 평가).
 * - ko 원문은 04-ui.md §7 형식과 바이트 단위로 일치해야 한다
 *   (compatMatrix.test.tsx가 같은 문구를 단언한다).
 */

import { afterEach, describe, expect, it } from "vitest";
import { translate, useI18nStore } from "../../i18n";
import {
  observeOnlyText,
  paneLimitText,
  pasteTooLargeText,
  priorityText,
  queueWaitText,
  workloadFailureText,
  workloadStateText,
  isAbnormalExit,
  isCleanExit,
} from "./statusStrings";
import { formatCores, pressureText } from "./format";

afterEach(() => {
  useI18nStore.setState({ language: null });
});

describe("monitor 사전 en 번역", () => {
  it("큐 대기 문구가 파라미터를 치환해 영어로 나온다", () => {
    expect(translate("en", "monitor.queue.concurrency", { count: 2 })).toBe(
      "Queued: 2 managed workload(s) running.",
    );
    expect(translate("en", "monitor.queue.memoryHeadroom", { need: "1.5 GiB", safe: "512 MiB" })).toBe(
      "Queued: the new workload needs 1.5 GiB, but only 512 MiB is free excluding the safety margin.",
    );
  });

  it("압력·코어 단위·pane 상한 영어 문구", () => {
    expect(translate("en", "monitor.pressure.warning")).toBe("Warning");
    expect(translate("en", "monitor.unit.cores", { value: "2.4" })).toBe("2.4 cores");
    expect(translate("en", "monitor.pane.limit", { count: 8 })).toBe(
      "This tab has reached its limit of 8 panes",
    );
  });
});

describe("statusStrings/format의 언어 전환 반영", () => {
  it("저장 언어를 바꾸면 함수 출력이 함께 바뀐다", () => {
    // node 테스트 환경(navigator 없음) → 기본 언어 ko.
    expect(workloadStateText("RUNNING")).toBe("실행 중");
    expect(priorityText(0)).toBe("높음");
    expect(formatCores(2.4)).toBe("2.4코어");
    // 살아 있지만 소량(모델 대기 중 에이전트)은 0으로 뭉개지 않고 "<0.1"로 구분한다.
    expect(formatCores(0.03)).toBe("<0.1코어");
    expect(formatCores(0)).toBe("0코어");
    expect(formatCores(null)).toBe("—");
    expect(pressureText("CRITICAL")).toBe("위험");

    useI18nStore.setState({ language: "en" });
    expect(workloadStateText("RUNNING")).toBe("Running");
    expect(priorityText(0)).toBe("High");
    expect(formatCores(2.4)).toBe("2.4 cores");
    expect(pressureText("CRITICAL")).toBe("Critical");
    expect(paneLimitText(8)).toBe("This tab has reached its limit of 8 panes");
    expect(pasteTooLargeText(1048576)).toBe(
      "Paste rejected: it exceeds 1 MiB. Please pass it as a file instead.",
    );
  });

  it("ko 관측 문구는 compatMatrix 단언과 바이트 단위로 일치한다", () => {
    expect(observeOnlyText("darwin", "observe")).toBe(
      "관측만 가능: 이 macOS 실행에서는 메모리 강제 상한을 적용할 수 없습니다.",
    );
  });

  it("ko 대기 문구 형식(04-ui.md §7)을 보존한다", () => {
    expect(
      queueWaitText("WAIT_CONCURRENCY", { runningManaged: 3, needBytes: null, safeAvailableBytes: null }),
    ).toBe("대기: 관리 작업 3개가 실행 중입니다.");
  });

  it("반올림한 필요량과 가용량이 같아도 대기 이유에 실제 부족량을 표시한다", () => {
    const needBytes = 2 * 1024 ** 3;
    const wait = (safeAvailableBytes: number | null) =>
      queueWaitText("WAIT_MEMORY_HEADROOM", { runningManaged: 0, needBytes, safeAvailableBytes });
    expect(wait(needBytes - 1024 ** 2)).toContain("1 MiB 부족");
    expect(wait(needBytes - 1)).toContain("1 B 부족");
    expect(wait(needBytes)).not.toContain("부족");
    expect(wait(null)).toContain("—");
    useI18nStore.setState({ language: "en" });
    expect(wait(needBytes - 1)).toContain("1 B short");
    expect(wait(needBytes / 2)).toBe("Queued: the new workload needs 2 GiB, but only 1 GiB is free excluding the safety margin.");
  });
});

describe("isAbnormalExit — 이어서 열기 오버레이가 사유 줄을 붙일 종료인가", () => {
  it("정상 종료(코드 0)와 사용자 취소는 아니다", () => {
    expect(isAbnormalExit({ code: 0, reason: "process_exit", detail: null })).toBe(false);
    expect(isAbnormalExit({ code: null, reason: "cancelled", detail: null })).toBe(false);
  });

  it("0이 아닌 종료 코드·코드 없음(시그널)·OOM·저널 한도·미확인은 그렇다", () => {
    expect(isAbnormalExit({ code: 1, reason: "process_exit", detail: null })).toBe(true);
    expect(isAbnormalExit({ code: null, reason: "process_exit", detail: null })).toBe(true);
    expect(isAbnormalExit({ code: null, reason: "oom_kill", detail: "oom_kill 3" })).toBe(true);
    expect(isAbnormalExit({ code: null, reason: "journal_limit", detail: null })).toBe(true);
    expect(isAbnormalExit({ code: null, reason: "something_new", detail: null })).toBe(true);
  });
});

describe("isCleanExit — 오버레이 없이 창을 닫을 종료인가(04-ui §5-1)", () => {
  it("프로그램이 스스로 코드 0으로 끝난 경우만 그렇다", () => {
    expect(isCleanExit({ code: 0, reason: "process_exit", detail: null })).toBe(true);
  });

  it("취소·시그널·0이 아닌 코드·OOM·저널 한도·구 데몬의 미확인은 아니다", () => {
    expect(isCleanExit({ code: 0, reason: "cancelled", detail: null })).toBe(false);
    expect(isCleanExit({ code: 1, reason: "process_exit", detail: null })).toBe(false);
    expect(isCleanExit({ code: null, reason: "process_exit", detail: null })).toBe(false);
    expect(isCleanExit({ code: 0, reason: "oom_kill", detail: "oom_kill 1" })).toBe(false);
    expect(isCleanExit({ code: 0, reason: "journal_limit", detail: null })).toBe(false);
    expect(isCleanExit({ code: 0, reason: "unknown", detail: null })).toBe(false);
  });
});

describe("workloadFailureText — 창 없이 끝난 작업의 실패·중단 사유", () => {
  const failed = (last_error_code: string | null, exit_code: number | null = null) =>
    workloadFailureText({ state: "FAILED", exit_code, last_error_code });
  const KNOWN: Array<[code: string, key: string]> = [
    ["SPAWN_FAILED", "monitor.failure.spawnFailed"],
    ["GROUP_ATTACH_FAILED", "monitor.failure.groupAttachFailed"],
    ["CAPABILITY_UNAVAILABLE", "monitor.failure.capabilityUnavailable"],
    ["DAEMON_UNAVAILABLE", "monitor.failure.daemonUnavailable"],
    ["INVALID_ARGUMENT", "monitor.failure.invalidArgument"],
    ["STARTING_WRITE_FAILED", "monitor.failure.startingWriteFailed"],
    ["JOURNAL_LIMIT", "monitor.exit.journalLimit"],
    ["DISK_FULL", "monitor.exit.diskFull"],
    ["DAEMON_RESTART", "monitor.interrupted"],
  ];

  it.each(["ko", "en"] as const)("알려진 코드는 %s 문장으로 말하고 코드는 근거로 남긴다", (language) => {
    useI18nStore.setState({ language });
    for (const [code, key] of KNOWN) {
      const sentence = translate(language, key);
      // 사전에 없는 키는 키 그대로 나온다 — 두 언어 모두 문장이 있어야 한다.
      expect(sentence, code).not.toBe(key);
      expect(failed(code), code).toBe(`${sentence} — ${translate(language, "monitor.exit.detail", { detail: code })}`);
    }
    expect(translate("ko", "monitor.failure.spawnFailed")).not.toBe(translate("en", "monitor.failure.spawnFailed"));
  });

  it("시작 실패는 무엇을 확인할지 말한다", () => {
    expect(failed("SPAWN_FAILED")).toBe("프로그램을 시작하지 못했습니다. 실행 파일과 작업 폴더를 확인한 뒤 다시 실행하세요 — 근거: SPAWN_FAILED");
    useI18nStore.setState({ language: "en" });
    expect(failed("SPAWN_FAILED")).toBe("The program could not be started. Check the executable and the working folder, then run it again — Evidence: SPAWN_FAILED");
  });

  it("모르는 코드는 확인할 수 없다고 말하고 코드를 그대로 보인다", () => {
    expect(failed("SOMETHING_NEW")).toBe("종료 사유를 확인할 수 없습니다 — 근거: SOMETHING_NEW");
    // 객체 기본 속성 이름이 코드로 와도 사전 키로 쓰지 않는다.
    expect(failed("constructor")).toBe("종료 사유를 확인할 수 없습니다 — 근거: constructor");
    expect(workloadFailureText({ state: "INTERRUPTED", exit_code: null, last_error_code: "SOMETHING_NEW" }))
      .toBe("종료 사유를 확인할 수 없습니다 — 근거: SOMETHING_NEW");
  });

  it("코드가 없으면 실패는 확인 불가로, 중단은 재시작 안내로 말한다", () => {
    expect(failed(null)).toBe("종료 사유를 확인할 수 없습니다");
    expect(workloadFailureText({ state: "FAILED" })).toBe("종료 사유를 확인할 수 없습니다");
    expect(failed("")).toBe("종료 사유를 확인할 수 없습니다");
    expect(workloadFailureText({ state: "INTERRUPTED", exit_code: null, last_error_code: null })).toBe(translate("ko", "monitor.interrupted"));
  });

  it("종료 코드가 있으면 그 코드를 먼저 말하고, 오류 코드가 함께 오면 근거로 붙인다", () => {
    expect(failed(null, 2)).toBe("프로세스가 종료 코드 2로 끝났습니다");
    expect(failed("JOURNAL_LIMIT", 1)).toBe("프로세스가 종료 코드 1로 끝났습니다 — 근거: JOURNAL_LIMIT");
    // 중단된 작업의 종료 코드는 결과가 아니다 — 재시작 안내가 먼저다.
    expect(workloadFailureText({ state: "INTERRUPTED", exit_code: 0, last_error_code: "DAEMON_RESTART" }))
      .toBe(`${translate("ko", "monitor.interrupted")} — 근거: DAEMON_RESTART`);
  });

  it("성공·취소·진행 중인 작업에는 사유를 붙이지 않는다", () => {
    for (const state of ["SUCCEEDED", "CANCELLED", "RUNNING", "QUEUED"] as const) {
      expect(workloadFailureText({ state, exit_code: 143, last_error_code: "SPAWN_FAILED" }), state).toBeNull();
    }
  });
});
