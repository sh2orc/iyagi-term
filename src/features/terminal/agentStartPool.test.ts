/**
 * 에이전트 시작 줄(P2-5) 계약: 동시 시작 수(평소 3, 압력 시 1), 시작 간격 1.5초,
 * 기동 확인까지 슬롯 유지(상한 12초), 메모리 CRITICAL 대기(상한 30초), 지금 시작,
 * 취소·무효 항목 정리, 대기 이유 표시, 빌드·시험 대기(스스로 여는 시작만, 상한 2분).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneStartWait } from "../../store/workbenchStore";
import {
  AgentStartPool,
  START_HEAVY_WAIT_CAP_MS,
  START_MEMORY_WAIT_CAP_MS,
  START_MIN_SPACING_MS,
  START_SETTLE_CAP_MS,
  startConcurrency,
  type AgentStartJob,
  type StartPressure,
} from "./agentStartPool";

interface FakeJob extends AgentStartJob {
  started: boolean;
  settle(): void;
  cancel(): void;
  droppedCount: number;
}

function job(id: string): FakeJob {
  let settled = false;
  let cancelled = false;
  const fake: FakeJob = {
    id,
    started: false,
    droppedCount: 0,
    start: async () => {
      fake.started = true;
    },
    settled: () => settled,
    cancelled: () => cancelled,
    dropped: () => {
      fake.droppedCount += 1;
    },
    settle: () => {
      settled = true;
    },
    cancel: () => {
      cancelled = true;
    },
  };
  return fake;
}

function harness(initial: StartPressure | null = null) {
  let pressure: StartPressure | null = initial;
  const waits = new Map<string, PaneStartWait | null>();
  const pool = new AgentStartPool({
    pressure: () => pressure,
    onWait: (id, wait) => waits.set(id, wait),
  });
  return {
    pool,
    waits,
    setPressure: (next: StartPressure | null) => {
      pressure = next;
    },
  };
}

const started = (jobs: FakeJob[]): string[] => jobs.filter((entry) => entry.started).map((entry) => entry.id);

describe("startConcurrency", () => {
  it("평소 3, 메모리 WARNING 이상이거나 CPU 압력 WARNING 이상이면 1", () => {
    expect(startConcurrency(null)).toBe(3);
    expect(startConcurrency({ memory: "NORMAL", cpu: "NORMAL" })).toBe(3);
    expect(startConcurrency({ memory: "WARNING", cpu: "NORMAL" })).toBe(1);
    expect(startConcurrency({ memory: "NORMAL", cpu: "WARNING" })).toBe(1);
    expect(startConcurrency({ memory: "NORMAL", cpu: "CRITICAL" })).toBe(1);
  });
});

describe("AgentStartPool", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("첫 항목은 곧바로 시작하고(약속을 돌려준다) 다음은 1.5초 간격으로, 동시 3개까지만", async () => {
    const h = harness();
    const jobs = ["a", "b", "c", "d"].map(job);
    expect(h.pool.enqueue(jobs[0])).toBeInstanceOf(Promise);
    expect(h.pool.enqueue(jobs[1])).toBeNull();
    h.pool.enqueue(jobs[2]);
    h.pool.enqueue(jobs[3]);
    expect(started(jobs)).toEqual(["a"]);
    expect(h.waits.get("b")).toBe("turn");

    await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS);
    expect(started(jobs)).toEqual(["a", "b"]);
    expect(h.waits.get("b")).toBeNull();
    await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS);
    expect(started(jobs)).toEqual(["a", "b", "c"]);
    // 슬롯 셋을 모두 쥐었다 — 간격이 지나도 넷째는 기다린다.
    await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS * 2);
    expect(started(jobs)).toEqual(["a", "b", "c"]);
    expect(h.pool.activeCount).toBe(3);

    // 기동 확인(settled)이 오면 그 슬롯을 놓고 다음을 띄운다.
    jobs[0].settle();
    await vi.advanceTimersByTimeAsync(300);
    expect(started(jobs)).toEqual(["a", "b", "c", "d"]);
    h.pool.dispose();
  });

  it("시계가 뒤로 바뀌어도 다음 시작은 간격 한 번만 기다린다", async () => {
    const h = harness();
    const wall = Date.UTC(2026, 11, 11, 10, 0);
    vi.setSystemTime(wall);
    const jobs = ["a", "b"].map(job);
    h.pool.enqueue(jobs[0]);
    await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS);
    // 시계가 한 시간 뒤로 바뀌었다(수동 조정·시간 동기화).
    vi.setSystemTime(wall - 3_600_000);
    h.pool.enqueue(jobs[1]);
    await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS);
    // 예전에는 시계가 따라잡을 때까지(한 시간) "차례 대기"였다.
    expect(started(jobs)).toEqual(["a", "b"]);
    expect(h.waits.get("b") ?? null).toBeNull();
    h.pool.dispose();
  });

  it("시스템 시각을 앞당겨도 메모리 압력 대기 시간을 건너뛰지 않는다", async () => {
    const h = harness({ memory: "CRITICAL", cpu: "NORMAL" });
    const pending = job("a");
    h.pool.enqueue(pending);
    vi.setSystemTime(Date.now() + 3_600_000);
    await vi.advanceTimersByTimeAsync(START_MEMORY_WAIT_CAP_MS - 1000);
    expect(pending.started).toBe(false);
    expect(h.waits.get("a")).toBe("memory");
    await vi.advanceTimersByTimeAsync(1000);
    expect(pending.started).toBe(true);
    expect(h.waits.get("a")).toBeNull();
    h.pool.dispose();
  });

  it("기동 확인이 없어도 시작 뒤 12초면 슬롯을 놓는다", async () => {
    const h = harness({ memory: "WARNING", cpu: "NORMAL" });
    const jobs = ["a", "b"].map(job);
    h.pool.enqueue(jobs[0]);
    h.pool.enqueue(jobs[1]);
    // 압력 중에는 하나씩: 간격이 지나도 둘째는 첫째의 슬롯을 기다린다.
    await vi.advanceTimersByTimeAsync(START_SETTLE_CAP_MS - 500);
    expect(started(jobs)).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(800);
    expect(started(jobs)).toEqual(["a", "b"]);
    h.pool.dispose();
  });

  it("메모리 CRITICAL이면 머리 항목이 '메모리'로 기다리고, 풀리면 곧 시작하며, 30초가 지나면 그냥 시작한다", async () => {
    const h = harness({ memory: "CRITICAL", cpu: "NORMAL" });
    const jobs = ["a", "b"].map(job);
    h.pool.enqueue(jobs[0]);
    h.pool.enqueue(jobs[1]);
    expect(started(jobs)).toEqual([]);
    expect(h.waits.get("a")).toBe("memory");
    expect(h.waits.get("b")).toBe("memory");

    h.setPressure({ memory: "NORMAL", cpu: "NORMAL" });
    await vi.advanceTimersByTimeAsync(300);
    expect(started(jobs)).toEqual(["a"]);
    expect(h.waits.get("b")).toBe("turn");

    // 둘째가 머리가 된 뒤 다시 CRITICAL — 상한까지 기다리고 그 뒤에는 시작한다.
    h.setPressure({ memory: "CRITICAL", cpu: "NORMAL" });
    jobs[0].settle();
    await vi.advanceTimersByTimeAsync(START_MEMORY_WAIT_CAP_MS - 1000);
    expect(started(jobs)).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(started(jobs)).toEqual(["a", "b"]);
    h.pool.dispose();
  });

  describe("빌드·시험 대기", () => {
    /** 스스로 여는 시작 — 빌드가 도는 동안 늦출 수 있다. */
    const automatic = (id: string, held: () => boolean): FakeJob => Object.assign(job(id), { heldByHeavyTask: held });

    it("스스로 여는 시작은 빌드가 끝날 때까지 이유를 보이며 기다리고, 끝나면 평소 간격으로 시작한다", async () => {
      let building = true;
      const h = harness();
      const jobs = ["a", "b"].map((id) => automatic(id, () => building));
      for (const entry of jobs) expect(h.pool.enqueue(entry)).toBeNull();
      await vi.advanceTimersByTimeAsync(START_HEAVY_WAIT_CAP_MS - 1000);
      expect(started(jobs)).toEqual([]);
      expect([h.waits.get("a"), h.waits.get("b")]).toEqual(["heavy", "heavy"]);

      building = false;
      await vi.advanceTimersByTimeAsync(300);
      expect(started(jobs)).toEqual(["a"]);
      expect([h.waits.get("a"), h.waits.get("b")]).toEqual([null, "turn"]);
      await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS);
      expect(started(jobs)).toEqual(["a", "b"]);
      h.pool.dispose();
    });

    it("빌드가 끝나지 않아도 2분이면 모두 시작한다 — 항목마다 다시 2분을 기다리지 않는다", async () => {
      const h = harness();
      const jobs = ["a", "b", "c"].map((id) => automatic(id, () => true));
      for (const entry of jobs) h.pool.enqueue(entry);
      await vi.advanceTimersByTimeAsync(START_HEAVY_WAIT_CAP_MS - 300);
      expect(started(jobs)).toEqual([]);
      await vi.advanceTimersByTimeAsync(600);
      expect(started(jobs)).toEqual(["a"]);
      await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS * 2 + 600);
      expect(started(jobs)).toEqual(["a", "b", "c"]);
      h.pool.dispose();
    });

    it("빌드가 끝났다 다시 시작돼도 기다린 시간은 이어서 센다", async () => {
      let building = true;
      const h = harness({ memory: "CRITICAL", cpu: "NORMAL" });
      const waiting = automatic("a", () => building);
      h.pool.enqueue(waiting);
      await vi.advanceTimersByTimeAsync(START_HEAVY_WAIT_CAP_MS / 2);
      building = false; // 빌드는 끝났지만 메모리를 기다린다.
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.waits.get("a")).toBe("memory");
      building = true;
      h.setPressure(null);
      await vi.advanceTimersByTimeAsync(START_HEAVY_WAIT_CAP_MS / 2 - 2000);
      expect(waiting.started).toBe(false);
      await vi.advanceTimersByTimeAsync(1500);
      expect(waiting.started).toBe(true);
      h.pool.dispose();
    });

    it("사용자가 누른 시작은 기다리지 않고, 기다리는 시작을 앞질러 간다", async () => {
      const h = harness();
      const waiting = automatic("auto", () => true);
      const clicked = ["x", "y"].map(job);
      h.pool.enqueue(waiting);
      expect(h.pool.enqueue(clicked[0])).toBeInstanceOf(Promise);
      h.pool.enqueue(clicked[1]);
      expect(started(clicked)).toEqual(["x"]);
      expect([h.waits.get("auto"), h.waits.get("y")]).toEqual(["heavy", "turn"]);
      await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS);
      expect(started(clicked)).toEqual(["x", "y"]);
      expect(waiting.started).toBe(false);
      h.pool.dispose();
    });

    it("빌드 중에도 '지금 시작'은 곧바로, 취소는 시작 없이 줄에서 뺀다", () => {
      const h = harness();
      const jobs = ["a", "b"].map((id) => automatic(id, () => true));
      for (const entry of jobs) h.pool.enqueue(entry);
      h.pool.startNow("b");
      expect(started(jobs)).toEqual(["b"]);
      h.pool.cancel("a");
      expect([jobs[0].started, jobs[0].droppedCount, h.waits.get("a")]).toEqual([false, 1, null]);
      h.pool.dispose();
    });

    it("빌드 여부를 묻다 실패하면 늦추지 않는다", () => {
      const h = harness();
      const broken = automatic("a", () => {
        throw new Error("store exploded");
      });
      h.pool.enqueue(broken);
      expect(broken.started).toBe(true);
      h.pool.dispose();
    });
  });

  it("지금 시작은 줄·압력·간격을 건너뛴다", async () => {
    const h = harness({ memory: "CRITICAL", cpu: "CRITICAL" });
    const jobs = ["a", "b"].map(job);
    h.pool.enqueue(jobs[0]);
    h.pool.enqueue(jobs[1]);
    expect(started(jobs)).toEqual([]);
    expect(h.pool.startNow("b")).toBe(true);
    expect(started(jobs)).toEqual(["b"]);
    expect(h.waits.get("b")).toBeNull();
    expect(h.pool.isQueued("a")).toBe(true);
    expect(h.pool.startNow("nope")).toBe(false);
    h.pool.dispose();
  });

  it("무효가 된 항목은 시작하지 않고 버리며(대기 표시를 지운다) 취소도 같다", async () => {
    const h = harness();
    const jobs = ["a", "b", "c"].map(job);
    h.pool.enqueue(jobs[0]);
    h.pool.enqueue(jobs[1]);
    h.pool.enqueue(jobs[2]);
    jobs[1].cancel();
    h.pool.cancel("c");
    expect(h.waits.get("c")).toBeNull();
    expect(jobs[2].droppedCount).toBe(1);
    await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS * 3);
    expect(started(jobs)).toEqual(["a"]);
    expect(jobs[1].droppedCount).toBe(1);
    expect(h.waits.get("b")).toBeNull();
    expect(h.pool.queuedCount).toBe(0);
    h.pool.dispose();
  });

  it("시작이 실패해도 슬롯은 정산되고, 할 일이 없으면 타이머를 남기지 않는다", async () => {
    const h = harness();
    const failing = job("a");
    failing.start = async () => {
      throw new Error("launch exploded");
    };
    await expect(h.pool.enqueue(failing)).rejects.toThrow("launch exploded");
    failing.settle();
    await vi.advanceTimersByTimeAsync(300);
    expect(h.pool.activeCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    h.pool.dispose();
  });

  it("폐기하면 기다리던 항목을 버리고 더 시작하지 않는다", async () => {
    const h = harness();
    const jobs = ["a", "b"].map(job);
    h.pool.enqueue(jobs[0]);
    h.pool.enqueue(jobs[1]);
    h.pool.dispose();
    await vi.advanceTimersByTimeAsync(START_MIN_SPACING_MS * 2);
    expect(started(jobs)).toEqual(["a"]);
    expect(jobs[1].droppedCount).toBe(1);
    expect(h.pool.enqueue(job("c"))).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds: 줄에 있거나 시작 슬롯을 쥐고 있으면 true", () => {
    const h = harness();
    const jobs = ["a", "b"].map(job);
    h.pool.enqueue(jobs[0]);
    expect(h.pool.holds("a")).toBe(true);
    h.pool.enqueue(jobs[1]);
    expect(h.pool.holds("b")).toBe(true);
    expect(h.pool.holds("c")).toBe(false);
    h.pool.dispose();
  });
});

describe("AgentStartPool: 버려지는 이유", () => {
  it("직접 취소는 cancelled, 무효가 된 항목은 invalid로 알린다", () => {
    const h = harness();
    const reasons: string[] = [];
    const make = (id: string, invalid = false): AgentStartJob => ({
      id,
      start: async () => undefined,
      settled: () => false,
      cancelled: () => invalid,
      dropped: (reason) => {
        reasons.push(`${id}:${reason}`);
      },
    });
    h.pool.enqueue(make("a"));
    h.pool.enqueue(make("b"));
    // 무효가 된 항목은 줄에 세우는 그 자리에서 버려진다.
    h.pool.enqueue(make("c", true));
    h.pool.cancel("b");
    expect(reasons).toEqual(["c:invalid", "b:cancelled"]);
    h.pool.dispose();
  });
});

describe("AgentStartPool: 부수 효과 콜백이 깨져도 줄은 멈추지 않는다", () => {
  it("압력을 읽다 예외가 나도 시작하고 예외를 밖으로 흘리지 않는다", () => {
    const pool = new AgentStartPool({
      pressure: () => {
        throw new Error("pressure unavailable");
      },
      onWait: () => undefined,
    });
    const first = job("a");
    expect(() => pool.enqueue(first)).not.toThrow();
    expect(first.started).toBe(true);
    pool.dispose();
  });

  it("대기 표시가 예외를 내도 줄 세우기·취소가 계속된다", () => {
    const pool = new AgentStartPool({
      pressure: () => null,
      onWait: () => {
        throw new Error("store unavailable");
      },
    });
    const jobs = ["a", "b"].map(job);
    pool.enqueue(jobs[0]);
    expect(jobs[0].started).toBe(true);
    expect(() => pool.enqueue(jobs[1])).not.toThrow();
    expect(pool.isQueued("b")).toBe(true);
    expect(() => pool.cancel("b")).not.toThrow();
    expect(jobs[1].droppedCount).toBe(1);
    pool.dispose();
  });
});
