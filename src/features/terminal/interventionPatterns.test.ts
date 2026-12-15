/** 패턴 감지(W3-5): 라이브 출력 휴리스틱과 쿨다운 dedup. */
import { describe, expect, it } from "vitest";
import {
  detectInterventionPattern,
  PatternCooldown,
  PATTERN_COOLDOWN_MS,
} from "./interventionPatterns";

describe("detectInterventionPattern", () => {
  it("긴 출력에 승인 단어가 반복돼도 같은 줄의 물음표만 승인 요청으로 본다", () => {
    const log = '{"action":"allow","result":"승인"},'.repeat(1800);
    expect(detectInterventionPattern(log)).toBeNull();
    expect(detectInterventionPattern(log + "\n?")).toBeNull();
    expect(detectInterventionPattern(log + "\nAllow access?")).toBe("permission");
    expect(detectInterventionPattern(log + "\n허용할까요?")).toBe("permission");
  });

  it("URL 뒤의 반복 로그는 무시하고 같은 줄에서 승인 단어 뒤에 오는 물음표만 감지한다", () => {
    const log = 'GET /rules?limit=200\n' + '{"action":"allow","result":"승인"},'.repeat(150);
    expect(detectInterventionPattern(log + "\r?\u2028허용\u2029?")).toBeNull();
    expect(detectInterventionPattern("? " + log.replace("\n", " "))).toBeNull();
    expect(detectInterventionPattern(log + "\nRetry? Allow access?")).toBe("permission");
  });

  it("승인 문구를 permission으로 분류한다", () => {
    expect(detectInterventionPattern("Do you want to proceed? (y/n)")).toBe("permission");
    expect(detectInterventionPattern("Claude needs your permission to use Bash")).toBe("permission");
    expect(detectInterventionPattern("waiting for your approval")).toBe("permission");
  });

  it("입력 대기 문구를 question으로, 일반 출력은 null로", () => {
    expect(detectInterventionPattern("waiting for your input")).toBe("question");
    expect(detectInterventionPattern("build succeeded in 3s")).toBeNull();
    expect(detectInterventionPattern("")).toBeNull();
    expect(detectInterventionPattern("x".repeat(9000))).toBeNull();
  });

  it("한국어 승인·허용 문구도 영어처럼 물음일 때만 잡는다", () => {
    expect(detectInterventionPattern("이 명령 실행을 승인할까요?")).toBe("permission");
    expect(detectInterventionPattern("파일 쓰기를 허용하시겠습니까?")).toBe("permission");
    expect(detectInterventionPattern("PR이 승인되었습니다.")).toBeNull();
    expect(detectInterventionPattern("승인 완료\n다음 단계?")).toBeNull();
  });

  it("여러 패턴이 겹치면 permission이 우선한다", () => {
    expect(detectInterventionPattern("waiting for your approval (y/n)")).toBe("permission");
  });

  it("긴 출력에서도 경계를 가로지르는 문구를 감지하고 permission을 우선한다", () => {
    expect(detectInterventionPattern(`${".".repeat(8180)}waiting for your input`)).toBe("question");
    expect(detectInterventionPattern(`waiting for your input\n${".".repeat(9000)}\nDo you want to proceed?`)).toBe("permission");
  });

  it("검사 경계가 단어 중간에 있어도 잘못된 승인 문구로 인식하지 않는다", () => {
    expect(detectInterventionPattern(`${"x".repeat(8192 - 256)}approve?`)).toBeNull();
    expect(detectInterventionPattern(`${".".repeat(8187)}allowxyz?`)).toBeNull();
  });
});

describe("PatternCooldown — 재발화 억제", () => {
  it("같은 세션·패턴은 창 안에서 한 번만 알린다", () => {
    const cooldown = new PatternCooldown();
    expect(cooldown.shouldReport("s1", "permission", 1000)).toBe(true);
    expect(cooldown.shouldReport("s1", "permission", 1000 + PATTERN_COOLDOWN_MS - 1)).toBe(false);
    expect(cooldown.shouldReport("s1", "permission", 1000 + PATTERN_COOLDOWN_MS)).toBe(true);
    // 다른 세션·다른 패턴은 독립적이다.
    expect(cooldown.shouldReport("s2", "permission", 1000)).toBe(true);
    expect(cooldown.shouldReport("s1", "question", 1000)).toBe(true);
  });

  it("세션 정리(clear) 후에는 다시 알릴 수 있다", () => {
    const cooldown = new PatternCooldown();
    cooldown.shouldReport("s1", "permission", 1000);
    expect(cooldown.shouldReport("s1", "permission", 2000)).toBe(false);
    cooldown.clear("s1");
    expect(cooldown.shouldReport("s1", "permission", 3000)).toBe(true);
  });
});
