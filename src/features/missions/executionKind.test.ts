import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { attemptsSpent, FREE_UNSTARTED_ATTEMPTS } from "./executionKind";
import { compatibleBinding, fakeRun, fakeTask } from "./testSupport";

// term-core `mission/retry.rs`의 attempts_spent와 같은 결과여야 한다.
describe("attemptsSpent", () => {
  const evidence = { basis: "request_not_submitted" as const, observed_at_unix_ms: "1", retry_after_unix_ms: null };
  const unstarted = (task: ReturnType<typeof fakeTask>) =>
    fakeRun("mission", task, "failed", { binding_snapshot: null, retry_evidence: evidence });

  it("호스트가 시작시키지 않은 결정적 실행은 시도를 쓰지 않는다", () => {
    const task = fakeTask("mission", "failed", { attempt_count: 3 });
    const other = fakeTask("mission", "failed", { attempt_count: 1 });
    expect(attemptsSpent(task, [unstarted(task), unstarted(other)])).toBe(2);
    expect(attemptsSpent(task, [])).toBe(3);
  });

  it("에이전트 실행의 미전송 실패와 증거 없는 실패는 시도를 쓴다", () => {
    const task = fakeTask("mission", "failed", { attempt_count: 2 });
    const agent = fakeRun("mission", task, "failed", { binding_snapshot: compatibleBinding(), retry_evidence: evidence });
    const ran = fakeRun("mission", task, "failed", { binding_snapshot: null });
    expect(attemptsSpent(task, [agent, ran])).toBe(2);
  });

  it("빼 주는 횟수에는 상한이 있다", () => {
    const task = fakeTask("mission", "failed", { attempt_count: 6 });
    const runs = [unstarted(task), unstarted(task), unstarted(task), unstarted(task)];
    // 상한은 데몬과 화면 두 곳에 있다. 어긋나면 화면의 남은 재시도가 틀린다.
    const rust = readFileSync(fileURLToPath(new URL("../../../crates/term-core/src/mission/retry.rs", import.meta.url)), "utf8");
    expect(Number(/FREE_UNSTARTED_ATTEMPTS: u32 = (\d+);/.exec(rust)?.[1])).toBe(FREE_UNSTARTED_ATTEMPTS);
    expect(attemptsSpent(task, runs)).toBe(3);
  });
});
