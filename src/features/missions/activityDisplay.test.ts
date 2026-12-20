import { describe, expect, it } from "vitest";
import type { ProviderResult } from "../../generated/ProviderResult";
import { t } from "../../i18n";
import { activityPreview, activityTailStart, activityWindow, appendPreviewTail } from "./activityDisplay";

it("명령 필터는 실행 요약과 차단된 명령만 모으고 자동 검토나 본문 속 예시는 제외한다", () => {
  const { rows } = activityWindow([
    "[commandExecution] completed", "[reasoning] completed",
    "예시 [command:failed] npm test", "[review:approved] npm test", "[review.input:declined]",
    "[read:done] cat · src/main.ts", "[list:ended] ls · src", "[search:failed] rg · exit 1",
    "[command:blocked] npm install", "[command:done] npm test · exit 0 · 350 ms",
    "[files:done] ~ src/main.ts", "[tool:done] lookup",
  ].join("\r\n"), t);
  expect(rows.commands.map(row => row.text)).toEqual([
    " cat · src/main.ts", " ls · src", " rg · exit 1", " npm install", " npm test · exit 0 · 350 ms",
  ]);
  expect(rows.commands[2]).toBe(rows.problems[1]);
  expect(rows.commands[3]).toBe(rows.reviews[2]);
  expect(rows.commands[3]).toBe(rows.problems[2]);
  expect(rows.all[0].text).toBe(t("missions.activity.legacy", { count: 1 }));
});

describe("관제 실행 기록 미리보기", () => {
  const note = "TEAM_NOTE 6b912fd3-425b-4e95-81ae-317c6c824425 ";
  const failure = "[command:failed] npm test · exit 1";

  it.each([
    "-".repeat(36),
    "6b912fd3-425b-1e95-81ae-317c6c824425",
    "6B912FD3-425B-4E95-81AE-317C6C824425",
  ])("실제 작업 ID 형식과 다른 TEAM_NOTE는 주소를 숨기지 않는다 · %s", id => {
    const raw = "TEAM_NOTE " + id + " 예시";
    expect(activityPreview(raw, t, true).latest).toBe(raw);
  });

  const results: ProviderResult[] = [
    { kind: "plan", rationale_text: "계획", based_on_plan_revision: 0, tasks: [], retire_task_ids: [] },
    { kind: "question", question_text: "질문", options: [] },
    { kind: "report", report_text: "보고", knowledge: [] },
    { kind: "patch", report_text: "수정", verification_claims: [] },
    { kind: "review", report_text: "검토", candidate_id: "6b912fd3-425b-4e95-81ae-317c6c824425", findings: [] },
    { kind: "blocked", report_text: "차단", code: "missing-input" },
  ];
  it.each(results)("팀 말풍선에서 $kind 결과의 본문을 읽고 일반 출력은 그대로 둔다", result => {
    const text = result.kind === "plan" ? result.rationale_text : result.kind === "question" ? result.question_text : result.report_text;
    const raw = JSON.stringify(result);
    expect(activityPreview(raw, t, true).latest).toBe(text);
    expect(activityPreview(JSON.stringify({ result }), t, true).latest).toBe(text);
    expect(activityPreview(raw, t).latest).toBe(raw);
  });

  it("v2 계획의 비활성 필드를 건너뛰고 실제 문제와 인용된 표식을 구분한다", () => {
    const plan = JSON.stringify({ format: "iyagi-result-v2", result: {
      kind: "plan", rationale_text: "[command:failed] 예시\n설명", question_text: null, report_text: null,
      based_on_plan_revision: 0, tasks: [], retire_task_ids: [], code: null, options: null, candidate_id: null,
      findings: null, verification_claims: null, knowledge: null,
    } });
    expect(activityPreview(failure + "\n" + plan, t, true)).toEqual({
      latest: "[command:failed] 예시 설명", earlier: activityPreview(failure, t).latest, isProblem: false, problemCount: 1,
    });
  });

  it("페이지를 넘어 긴 검증 목록이 이어져도 말풍선은 본문을, 일반 미리보기는 원문 끝을 보여 준다", () => {
    const message = "수정 완료";
    const raw = "  " + JSON.stringify({ result: {
      kind: "patch", report_text: message, verification_claims: ["확인".repeat(3000)],
    } });
    const partial = appendPreviewTail(failure + "\n", raw.slice(0, 3000));
    expect(activityPreview(partial, t, true).latest).toBe(raw.slice(0, 3000).slice(-160));
    const tail = appendPreviewTail(partial, raw.slice(3000) + "\r\n");
    expect(activityPreview(tail, t, true)).toEqual({
      latest: message, earlier: activityPreview(failure, t).latest, isProblem: false, problemCount: 1,
    });
    expect(activityPreview(tail, t).latest).toBe(raw.slice(-160));
    const next = appendPreviewTail(tail, "다음 단계");
    expect(next.length).toBeLessThan(2048);
    expect(activityPreview(next, t, true)).toMatchObject({ latest: "다음 단계", problemCount: 1 });
  });

  it("결과 보관 한도까지는 본문을 읽고 초과하면 원문 끝만 남긴다", () => {
    const report = (text: string) => JSON.stringify({ kind: "report", report_text: text, knowledge: [] });
    const body = "시작".padEnd(16 * 1024 - report("").length, "가");
    const exact = appendPreviewTail("", report(body));
    expect(activityPreview(exact, t, true).latest).toBe(body.slice(0, 95) + "…" + body.slice(-64));
    const raw = report(body + "끝");
    const tail = appendPreviewTail("", raw);
    expect(tail.length).toBeLessThanOrEqual(2048);
    expect(activityPreview(tail, t, true).latest).toBe(raw.slice(-160));
  });

  it.each([
    { report_text: "일반 데이터" },
    { result: { kind: "unknown", report_text: "미지원" } },
    { result: { kind: "question", report_text: "잘못된 필드" } },
    { result: { question_text: "질문", report_text: "보고" } },
    { format: "other", result: { kind: "report", report_text: "다른 형식" } },
    { tool: "example", result: { report_text: "도구 출력" } },
  ])("유형이나 본문이 불분명한 JSON은 원문을 유지한다 · %j", value => {
    const raw = JSON.stringify(value);
    expect(activityPreview(raw, t, true).latest).toBe(raw);
  });

  it.each([failure, "[provider error, retry 2]", "[commandExecution] completed"])(
    "잘린 첫 줄의 %s 표식은 원문으로 남기고 다음 줄의 실제 문제 위치는 유지한다", first => {
      const text = first + "\r\n" + failure;
      const { rows } = activityWindow(text, t, { partialFirstLine: true });
      expect(rows.all[0]).toEqual({ text: first });
      expect(rows.commands).toEqual([rows.all[1]]);
      expect(rows.problems).toEqual([rows.all[1]]);
      expect(rows.problems[0].markerEnd).toBe(first.length + 2 + "[command:failed]".length);
    },
  );

  it("누락이 여러 번 있어도 구간 첫 줄만 제외하고 뒤따르는 실제 실패의 위치를 유지한다", () => {
    const first = "[provider error 529, retry 2]\r\n📦 확인\r\n";
    const second = failure + "\n";
    const { rows } = activityWindow(first + second + failure, t, { gapStarts: new Set([0, first.length]) });
    expect(rows.problems).toEqual([rows.all[3]]);
    expect(rows.commands).toEqual([rows.all[3]]);
    expect(rows.problems[0].markerEnd).toBe(first.length + second.length + "[command:failed]".length);
  });

  it("표시 한도에 걸친 이모지는 온전한 문자 단위로 자른다", () => {
    const text = "앞📦끝";
    expect(text.slice(activityTailStart(text, 3))).toBe("📦끝");
    expect(text.slice(activityTailStart(text, 2))).toBe("끝");
    const rest = "x".repeat(2047);
    expect(appendPreviewTail("앞📦", rest)).toBe(rest);
    const full = "📦".repeat(160);
    expect(activityPreview(note + full, t, true).latest).toBe(full);
    expect(activityPreview(note + full + "끝", t, true).latest).toBe("📦".repeat(95) + "…" + "📦".repeat(63) + "끝");
    expect(activityPreview("앞" + full, t).latest).toBe(full);
  });

  it.each([failure, "[provider error, retry 2]", note + "예시", JSON.stringify({ result: { report_text: "예시" } })])(
    "누락 직후 여러 페이지로 나뉜 %s 표식은 다음 개행까지 원문으로 취급한다", message => {
      const first = appendPreviewTail(failure, message.slice(0, 3), true);
      const tail = appendPreviewTail(first, message.slice(3));
      expect(activityPreview(tail, t, true)).toEqual({
        latest: "…" + message, isProblem: false, earlier: "", problemCount: 0,
      });
      expect(activityPreview(appendPreviewTail(tail, "\n" + failure), t, true))
        .toEqual(activityPreview(failure, t, true));
    },
  );

  it.each([note + "예시", JSON.stringify({ result: { report_text: "예시" } })])(
    "본문 중간에서 잘린 %s 예시는 팀 발화로 바꾸지 않는다", message => {
      const suffix = ("  " + message).padEnd(2048, " ");
      const quoted = appendPreviewTail("설명 속 예시 ", suffix);
      const actual = appendPreviewTail("이전 출력\n", suffix);
      expect(activityPreview(quoted, t, true).latest).toContain(message);
      expect(activityPreview(actual, t, true).latest).toBe("예시");
    },
  );

  it.each([
    { text: "[command:failed] 예시입니다", wrap: (text: string) => note + text },
    { text: "[provider error, retry 2]", wrap: (text: string) => JSON.stringify({ result: { report_text: text } }) },
    { text: "[commandExecution] completed", wrap: (text: string) => JSON.stringify({ result: { question_text: text } }) },
  ])("말풍선에서 인용한 $text 표시가 실제 문제를 대체하지 않는다", ({ text, wrap }) => {
    const raw = wrap(text);
    const tail = failure + "\r\n" + raw;
    expect(activityPreview(tail, t, true)).toEqual({
      latest: text, isProblem: false, earlier: activityPreview(failure, t).latest, problemCount: 1,
    });
    expect(activityPreview(tail, t).latest).toBe(raw);
  });

  it("같은 실패도 발생한 만큼 세고 빈 줄을 제외한 여덟 줄 밖으로 나가면 건수를 줄인다", () => {
    const tail = [failure, "", "  ", failure, "[review:approved] npm test", "진행 중"].join("\r\n");
    expect(activityPreview(tail, t).problemCount).toBe(2);
    const eight = tail + "\n완료".repeat(4);
    expect(activityPreview(eight, t).problemCount).toBe(2);
    expect(activityPreview(eight + "\n완료", t).problemCount).toBe(1);
    expect(activityPreview(eight + "\n완료\n완료", t).problemCount).toBe(0);
  });

  it("이전 완료 표시가 여러 페이지를 채워도 실제 진행 설명과 최근 실패를 남긴다", () => {
    const log = failure + "\r\n배포 경로 확인 중\r\n";
    const batch = "[commandExecution] completed\r\n[reasoning] completed\r\n".repeat(120);
    const tail = appendPreviewTail(appendPreviewTail(log, batch), batch);
    expect(tail.length).toBeLessThan(512);
    expect(activityPreview(tail, t)).toEqual({
      latest: "배포 경로 확인 중", isProblem: false, problemCount: 1,
      earlier: activityPreview(failure, t).latest,
      legacyNotice: t("missions.activity.laterCommandsMany", { count: 10 }),
    });
    expect(activityWindow(log + batch + batch, t).rows.all[2].text)
      .toBe(t("missions.activity.legacy", { count: 240 }));
    const next = appendPreviewTail(tail, "새 작업\n".repeat(6));
    expect(activityPreview(next, t)).toEqual(activityPreview(log + "새 작업\n".repeat(6), t));
    expect(activityPreview(appendPreviewTail(next, "다음 단계"), t).problemCount).toBe(0);
  });

  it("페이지에 걸친 완료 표식이 긴 팀 보고를 자르지 않고 실제 명령만 집계한다", () => {
    const report = JSON.stringify({ kind: "report", report_text: "검토 완료", knowledge: ["x".repeat(3000)] });
    const start = appendPreviewTail("", report + "\n[commandExecution] completed\n[commandExec");
    const tail = appendPreviewTail(start, "ution] completed\n[reasoning] completed\n");
    expect(activityPreview(tail, t, true)).toMatchObject({
      latest: "검토 완료", legacyNotice: t("missions.activity.laterCommands", { count: 2 }),
    });
    expect(activityPreview(appendPreviewTail(tail, "새 설명\n[reasoning] completed"), t)).toEqual({
      latest: "새 설명", legacyNotice: t("missions.activity.laterStep"), earlier: "", isProblem: false, problemCount: 0,
    });
  });

  it("완료 표시만 있으면 요약을 보여주고 직전 실패는 이전 문제로 한 번만 표시한다", () => {
    const marker = "[commandExecution] completed";
    const latest = t("missions.activity.legacy", { count: 1 });
    expect(activityPreview(marker, t)).toEqual({ latest, isProblem: false, problemCount: 0, earlier: "" });
    expect(activityPreview(failure + "\n" + marker, t)).toEqual({
      latest, isProblem: false, problemCount: 1, earlier: activityPreview(failure, t).latest,
    });
    expect(activityPreview(appendPreviewTail(failure, marker, true), t).latest).toBe("…" + marker);
    expect(activityPreview("  " + marker, t).latest).toBe("  " + marker);
    expect(activityPreview(marker + "  ", t).latest).toBe(marker);
  });

  it("한 페이지 가득 빈 줄이 이어져도 가장 최근 출력과 그 앞의 문제를 함께 남긴다", () => {
    const blank = " \t\r\n".repeat(1024);
    const log = failure + "\r\n진행 중\r\n";
    const expected = activityPreview(log, t);
    const combined = appendPreviewTail("이전 출력\n", log + blank);
    const paged = appendPreviewTail(appendPreviewTail("", log), blank);
    expect(activityPreview(combined, t)).toEqual(expected);
    expect(activityPreview(paged, t)).toEqual(expected);
    expect(activityPreview(appendPreviewTail(paged, "다음 단계"), t).latest).toBe("다음 단계");
  });

  it("긴 명령이 페이지를 넘어도 실패와 종료 코드를 유지하고 여덟 줄 밖에서만 제외한다", () => {
    const command = "[command:failed] npm test " + "📦".repeat(1600);
    const exit = " · exit 23 · 812 ms";
    const expected = activityPreview(command + exit, t);
    let tail = appendPreviewTail("", command);
    tail = appendPreviewTail(tail, exit + "\n");
    expect(activityPreview(tail, t)).toEqual(expected);
    const progress = "x".repeat(4096) + "\n";
    tail = appendPreviewTail(tail, progress.repeat(7));
    expect(activityPreview(tail, t)).toMatchObject({ earlier: expected.latest, problemCount: 1, isProblem: false });
    expect(activityPreview(appendPreviewTail(tail, progress), t)).toMatchObject({ earlier: "", problemCount: 0 });
  });

  it("페이지 끝의 들여쓰기를 보존해 이어지는 인용문을 실제 실패로 세지 않는다", () => {
    const tail = appendPreviewTail("", "출력\n" + "\n".repeat(3000) + "  ");
    const preview = activityPreview(appendPreviewTail(tail, failure), t);
    expect(preview).toMatchObject({ latest: "  " + failure, isProblem: false, problemCount: 0 });
  });

  it("긴 본문의 잘린 첫 글자가 오류 표식이어도 실제 줄 시작과 구분한다", () => {
    const suffix = failure.padEnd(2048, ".");
    const quoted = appendPreviewTail("", "설명 속 예시 " + suffix);
    const actual = appendPreviewTail("", "예시 끝\r\n" + suffix);
    expect(activityPreview(quoted, t)).toMatchObject({ isProblem: false, problemCount: 0 });
    expect(activityPreview(actual, t)).toMatchObject({ isProblem: true, problemCount: 1 });
    const split = appendPreviewTail("설명 속 예시 " + suffix.slice(0, 10), suffix.slice(10));
    expect(activityPreview(split, t).problemCount).toBe(0);
  });

  it("빈 줄을 제외한 최근 여덟 줄에서만 재시도를 유지하고 새 실패와 중복 표시하지 않는다", () => {
    const retry = "[provider error 529, retry 1/10]";
    const recent = retry + "\r\n \t\r\n".repeat(10) + "진행 중\n".repeat(7);
    expect(activityPreview(recent, t).earlier).toContain("HTTP 529 · 1/10");
    expect(activityPreview(recent + "완료", t).earlier).toBe("");
    expect(activityPreview(retry + "\n" + failure, t, true)).toMatchObject({ isProblem: true, earlier: "", problemCount: 2 });
  });

  it("긴 팀 메시지는 처음과 끝을 보존하고 일반 출력은 기존대로 끝을 보여 준다", () => {
    const message = "확인 요청 " + "📦".repeat(1200) + " release.txt";
    const { latest } = activityPreview(appendPreviewTail("", note + message), t, true);
    expect(Array.from(latest)).toHaveLength(160);
    expect(latest).toMatch(/^확인 요청 📦+…📦+ release\.txt$/u);
    expect(activityPreview(appendPreviewTail("", message), t, true).latest).toBe(Array.from(message).slice(-160).join(""));
  });
});
