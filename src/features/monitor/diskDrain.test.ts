import { expect, it } from "vitest";
import { createDiskDrainTracker, DRAIN_BASE_MAX_AGE_MS } from "./diskDrain";

const GiB = 1024 ** 3;
const MINUTE = 60_000;

type Tracker = ReturnType<typeof createDiskDrainTracker>;

/** 1초마다 표본을 흘리면서 free(at)로 여유를 정한다. 돌아오는 것은 알림이 시작·끝난 초(흘린 시작점부터). */
function feed(tracker: Tracker, from: number, seconds: number, free: (at: number) => number): string[] {
  const events: string[] = [];
  for (let elapsed = 0; elapsed <= seconds; elapsed += 1) {
    const event = tracker.push(from + elapsed * 1000, free(from + elapsed * 1000));
    if (event) events.push(`${event.kind}@${elapsed}`);
  }
  return events;
}

/** "started@691" → 691. 범위로 재는 이유: 1초 표본과 부동소수점 때문에 경계가 한두 초 움직인다. */
const second = (event: string): number => Number(event.slice(event.indexOf("@") + 1));

it("기준 표본(1분)이 생기기 전에는 아무것도 판단하지 않는다", () => {
  // 분당 2 GiB씩 빠지는 중이어도 비교할 과거가 없으면 모른다.
  expect(feed(createDiskDrainTracker(), 0, 59, (at) => 10 * GiB - (at / MINUTE) * 2 * GiB)).toEqual([]);
});

it("분당 0.2 GiB를 쓰는 빌드는 하한까지 30분 남은 때 한 번 알리고, 빌드가 끝나면 10분 안에 끝낸다", () => {
  const tracker = createDiskDrainTracker();
  const buildEndsAt = 20 * MINUTE;
  // 10 GiB에서 0.2 GiB/분: 하한까지 40분. 8 GiB가 되는 10분째에 30분 남고, 1분 더 확인한 뒤 알린다.
  const events = feed(tracker, 0, 40 * 60, (at) => 10 * GiB - (Math.min(at, buildEndsAt) / MINUTE) * 0.2 * GiB);
  expect(events.map(event => event.slice(0, event.indexOf("@")))).toEqual(["started", "ended"]);
  expect(second(events[0])).toBeGreaterThanOrEqual(660);
  expect(second(events[0])).toBeLessThanOrEqual(662);
  expect(second(events[1])).toBeGreaterThan(buildEndsAt / 1000);
  expect(second(events[1])).toBeLessThanOrEqual(buildEndsAt / 1000 + DRAIN_BASE_MAX_AGE_MS / 1000);
});

it("여유가 넉넉하면 같은 속도라도 알리지 않는다", () => {
  // 40 GiB에서 0.2 GiB/분: 하한까지 190분.
  expect(feed(createDiskDrainTracker(), 0, 20 * 60, (at) => 40 * GiB - (at / MINUTE) * 0.2 * GiB)).toEqual([]);
});

it("빠른 급감(분당 1 GiB)은 여유가 아직 17 GiB일 때 알린다", () => {
  // 19 GiB에서 1 GiB/분: 하한까지 17분. 1분 뒤 기준이 생기고 1분 더 확인한다.
  expect(feed(createDiskDrainTracker(), 0, 10 * 60, (at) => Math.max(0, 19 * GiB - (at / MINUTE) * GiB))).toEqual(["started@120"]);
});

it("로그·캐시 수준의 느린 자라남(10분에 0.2 GiB)은 하한 가까이서도 급감이 아니다", () => {
  expect(feed(createDiskDrainTracker(), 0, 60 * 60, (at) => 5 * GiB - (at / MINUTE) * 0.02 * GiB)).toEqual([]);
});

it("임시 파일이 40초 만에 사라지면 알리지 않는다", () => {
  // 5분째에 1.5 GiB짜리 임시 파일이 잠깐 생겼다 사라진다.
  const bump = (at: number) => (at >= 5 * MINUTE && at <= 5 * MINUTE + 40_000 ? 1.5 * GiB : 0);
  expect(feed(createDiskDrainTracker(), 0, 30 * 60, (at) => 4 * GiB - (at / MINUTE) * 0.01 * GiB - bump(at))).toEqual([]);
});

it("하한 아래에서는 시작하지 않는다 — 거기는 데몬의 disk_low가 맡는다", () => {
  expect(feed(createDiskDrainTracker(), 0, 20 * 60, (at) => Math.max(0, 1.8 * GiB - (at / MINUTE) * 0.2 * GiB))).toEqual([]);
});

it("시작한 급감은 하한을 지나도 계속되고, 공간이 돌아오면 바로 끝난다", () => {
  const tracker = createDiskDrainTracker();
  const cleanupAt = 9 * MINUTE;
  // 6 GiB에서 0.4 GiB/분: 하한까지 10분. 9분째에 12 GiB로 돌아온다.
  const events = feed(tracker, 0, 20 * 60, (at) => (at >= cleanupAt ? 12 * GiB : 6 * GiB - (at / MINUTE) * 0.4 * GiB));
  expect(events.map(event => event.slice(0, event.indexOf("@")))).toEqual(["started", "ended"]);
  expect(second(events[0])).toBeGreaterThanOrEqual(130);
  expect(second(events[0])).toBeLessThanOrEqual(140);
  expect(second(events[1])).toBe(cleanupAt / 1000);
});

it("공간이 회복되면 그 표본부터 다음 급감을 독립적으로 판단한다", () => {
  const tracker = createDiskDrainTracker();
  const events = [8, 7, 6, 12, 11, 10].map((free, minute) => tracker.push(minute * MINUTE, free * GiB)?.kind);
  expect(events).toEqual([undefined, undefined, "started", "ended", undefined, "started"]);
});

it("회복 후 여유가 그대로면 이전 고점이 비교 기준이 되어도 다시 알리지 않는다", () => {
  const tracker = createDiskDrainTracker();
  // 1~2분의 고점이 10분 창의 맨 앞에 오면 회복 전 표본만으로 급감처럼 보일 수 있다.
  const free = [6, 9, 9, 5, 4];
  expect(feed(tracker, 0, 15 * 60, (at) => (free[Math.floor(at / MINUTE)] ?? 6) * GiB))
    .toEqual(["started@240", "ended@300"]);
});

it("경계에서 깜빡이지 않는다 — 속도가 평소 수준으로 준 뒤에도 급감이었던 구간이 10분 창을 벗어날 때까지 유지된다", () => {
  const tracker = createDiskDrainTracker();
  const slowFrom = 6 * MINUTE;
  // 4 GiB에서 0.12 GiB/분(하한까지 17분): 6분째부터 0.02 GiB/분.
  const events = feed(tracker, 0, 30 * 60, (at) => {
    const fast = Math.min(at, slowFrom);
    return 4 * GiB - (fast / MINUTE) * 0.12 * GiB - (Math.max(0, at - slowFrom) / MINUTE) * 0.02 * GiB;
  });
  expect(events.map(event => event.slice(0, event.indexOf("@")))).toEqual(["started", "ended"]);
  expect(second(events[0])).toBeGreaterThanOrEqual(309);
  expect(second(events[0])).toBeLessThanOrEqual(313);
  // 창에 남은 빠른 구간(6분까지)의 감소량이 반쯤(0.25 GiB) 아래로 떨어지는 901초까지 알림이 남아 있다.
  expect(second(events[1])).toBe(901);
});

it("시작할 때 숫자를 함께 돌려준다", () => {
  let started: ReturnType<Tracker["push"]> = null;
  const tracker = createDiskDrainTracker();
  for (let elapsed = 0; elapsed <= 200 && !started; elapsed += 1) {
    started = tracker.push(elapsed * 1000, 6 * GiB - (elapsed * 1000 / MINUTE) * 0.4 * GiB);
  }
  expect(started?.kind).toBe("started");
  if (started?.kind !== "started") return;
  expect(started.drain.span).toBeGreaterThanOrEqual(130_000);
  expect(started.drain.dropped / GiB).toBeCloseTo(0.4 * started.drain.span / MINUTE, 5);
  expect(started.drain.free / GiB).toBeCloseTo(6 - 0.4 * started.drain.span / MINUTE, 5);
  // 하한(2 GiB)까지 (free − 2) / 0.4 분.
  expect(started.drain.untilFloorMs).toBeCloseTo(((started.drain.free - 2 * GiB) / (0.4 * GiB)) * MINUTE, 0);
});

it("시계가 거꾸로 가면(데몬 재시작) 기준을 버리고 진행 중이던 급감을 끝낸다", () => {
  const tracker = createDiskDrainTracker();
  // 8 GiB에서 0.2 GiB/분: 하한까지 30분이라 기준이 생기자마자 조건이 맞는다.
  const events = feed(tracker, 10 ** 9, 5 * 60, (at) => 8 * GiB - ((at - 10 ** 9) / MINUTE) * 0.2 * GiB);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatch(/^started@2(10|11)$/);
  expect(tracker.push(5_000, 5 * GiB)).toEqual({ kind: "ended" });
  // 새 시계에서는 다시 1분을 채워야 한다.
  expect(feed(tracker, 5_000, 10 * 60, (at) => Math.max(0, 5 * GiB - ((at - 5_000) / MINUTE) * GiB))).toEqual(["started@120"]);
});

it("표본이 10분 넘게 끊겼으면 끊기기 전의 여유와 비교하지 않는다", () => {
  const tracker = createDiskDrainTracker();
  expect(feed(tracker, 0, 5 * 60, () => 20 * GiB)).toEqual([]);
  const back = 5 * MINUTE + DRAIN_BASE_MAX_AGE_MS + 5 * MINUTE;
  // 20 GiB에서 6 GiB로 줄어 돌아왔다 — 40분 전 값과 비교하면 폭풍처럼 보이지만 새 기준으로 잰다.
  expect(feed(tracker, back, 110, (at) => Math.max(0, 6 * GiB - ((at - back) / MINUTE) * GiB))).toEqual([]);
});

it("reset은 진행 중이던 급감만 끝낸다", () => {
  expect(createDiskDrainTracker().reset()).toBeNull();
  const tracker = createDiskDrainTracker();
  feed(tracker, 0, 5 * MINUTE / 1000, (at) => 8 * GiB - (at / MINUTE) * 0.2 * GiB);
  expect(tracker.reset()).toEqual({ kind: "ended" });
  expect(tracker.reset()).toBeNull();
});

it("숫자가 아닌 표본은 무시한다", () => {
  const tracker = createDiskDrainTracker();
  expect(tracker.push(Number.NaN, 5 * GiB)).toBeNull();
  expect(tracker.push(0, Number.NaN)).toBeNull();
  // 잘못된 표본이 기준 점을 만들지 않는다 — 60초 뒤에도 비교할 과거가 없다.
  expect(tracker.push(60_000, 4 * GiB)).toBeNull();
});
