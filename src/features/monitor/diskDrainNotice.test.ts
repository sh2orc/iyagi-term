import { afterEach, expect, it } from "vitest";
import type { HostSample } from "../../generated/HostSample";
import type { Metric } from "../../generated/Metric";
import { useI18nStore } from "../../i18n";
import { useNotificationStore } from "../notifications/notificationStore";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { startDiskDrainWatch } from "./diskDrainNotice";
import { formatGiB } from "./format";

const GiB = 1024 ** 3;
const MINUTE = 60_000;

const metric = <T,>(value: T): Metric<T> => ({ value, source: "test", quality: "measured", reason: null });

function host(at: number, free: number, mount = "/"): HostSample {
  return {
    monotonic_ms: at,
    physical_total_bytes: metric("1"),
    physical_available_bytes: metric("1"),
    swap_used_bytes: metric("0"),
    pressure: "NORMAL",
    cpu_pressure: "NORMAL",
    cpu_cores_used: metric(0),
    logical_cpu_count: 1,
    disks: [{ mount, capacity_bytes: metric(String(500 * GiB)), free_bytes: metric(String(Math.round(free))) }],
  } as HostSample;
}

/** 1초마다 표본을 흘린다 — at과 free는 흘린 초로 정한다. */
function feed(seconds: number, at: (second: number) => number, free: (second: number) => number): void {
  for (let second = 1; second <= seconds; second += 1) useWorkbenchStore.setState({ host: host(at(second), free(second)) });
}

const drains = () => useNotificationStore.getState().items.filter((item) => item.notificationType === "disk_drain");

const watchers: Array<() => void> = [];
const watch = () => {
  const stop = startDiskDrainWatch();
  watchers.push(stop);
  return stop;
};

afterEach(() => {
  watchers.splice(0).forEach((stop) => stop());
  useNotificationStore.getState().clear();
  useWorkbenchStore.setState({ host: null, journalDiskMount: null, toast: null });
  useI18nStore.setState({ language: null });
});

it("급감이 확인되면 알림 센터와 토스트에 한 번만 알리고, 공간이 돌아오면 걷는다", () => {
  watch();
  // 10 GiB에서 분당 0.37 GiB: 하한까지 약 20분. 0.5 GiB가 빠진 82초부터 조건이 맞고 1분 뒤(142초) 알린다.
  const free = (second: number) => (10 - (0.37 * second) / 60) * GiB;
  feed(4 * 60, (second) => second * 1000, free);
  const items = drains();
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    kind: "intervention",
    interventionKind: "notification",
    notificationType: "disk_drain",
    sessionId: null,
    acknowledged: false,
    title: "디스크 여유 공간이 빠르게 줄고 있습니다",
  });
  const dropped = (0.37 * GiB * 142) / 60;
  const left = free(142);
  const minutes = Math.round(((left - 2 * GiB) / dropped) * (142_000 / MINUTE));
  expect(items[0].detail).toBe(
    `최근 2분에 ${formatGiB(dropped)} 줄었습니다. 여유 ${formatGiB(left)} — 이 속도면 약 ${minutes}분 뒤 2 GiB 하한에 닿아 ` +
      "터미널 기록 저장이 실패하거나 새 터미널이 시작되지 않을 수 있습니다. 디스크 공간을 확보하세요.",
  );
  // 토스트는 벨을 열지 않고도 얼마나 급한지 보이게 남은 여유와 시간을 함께 실는다.
  expect(useWorkbenchStore.getState().toast).toBe(`${items[0].title} — 여유 ${formatGiB(left)}, 약 ${minutes}분 뒤 2 GiB 하한`);
  // 같은 급감이 이어지는 동안에는 다시 쌓지 않는다.
  feed(4 * 60, (second) => (240 + second) * 1000, (second) => free(240 + second));
  expect(drains()).toEqual(items);
  expect(useWorkbenchStore.getState().toastCount).toBe(1);
  // 공간을 비웠다 — 경고는 바로 걷는다(빌드가 끝나면 판정 기준인 10분이 지나야 걷는다).
  useWorkbenchStore.setState({ host: host(500_000, 30 * GiB) });
  expect(drains()).toEqual([]);
  expect(useWorkbenchStore.getState().toast).toBeNull();
});

it("하한 아래까지 이어져도 다시 알리지 않고 회복 시 다른 토스트를 보존한다", () => {
  watch();
  const sample = (minute: number, free: number) => useWorkbenchStore.setState({ host: host(minute * MINUTE, free * GiB) });
  sample(0, 5);
  sample(1, 4);
  sample(2, 3);
  const [first] = drains();
  expect(first).toBeDefined();
  useWorkbenchStore.getState().setToast("다른 안내");
  sample(3, 2);
  sample(4, 1);
  sample(5, 1);
  expect(drains()).toEqual([first]);
  sample(6, 8);
  expect(drains()).toEqual([]);
  expect(useWorkbenchStore.getState().toast).toBe("다른 안내");
  sample(7, 7);
  sample(8, 6);
  expect(drains()).toHaveLength(1);
  expect(drains()[0].id).not.toBe(first.id);
});

it("하한까지 1분도 남지 않으면 '곧'으로 알린다", () => {
  watch();
  // 2.8 GiB에서 분당 0.2 GiB: 0.5 GiB가 빠진 뒤 1분 더 확인하면 하한까지 30초.
  feed(5 * 60, (second) => second * 1000, (second) => (2.8 - (0.2 * second) / 60) * GiB);
  expect(drains()).toHaveLength(1);
  expect(drains()[0].detail).toMatch(/^최근 \d분에 .+ 줄었습니다\. 여유 2\.1 GiB — 이 속도면 곧 2 GiB 하한에 닿아/);
  expect(useWorkbenchStore.getState().toast).toBe(`${drains()[0].title} — 여유 2.1 GiB, 곧 2 GiB 하한`);
});

it("멈추면 걸어둔 알림을 걷고 더 지켜보지 않는다", () => {
  const stop = watch();
  feed(4 * 60, (second) => second * 1000, (second) => (10 - (0.37 * second) / 60) * GiB);
  expect(drains()).toHaveLength(1);
  stop();
  expect(drains()).toEqual([]);
  feed(4 * 60, (second) => 300_000 + second * 1000, (second) => (10 - (0.37 * second) / 60) * GiB);
  expect(drains()).toEqual([]);
});

it("영어 화면에서는 영어로 알린다", () => {
  useI18nStore.setState({ language: "en" });
  watch();
  feed(4 * 60, (second) => second * 1000, (second) => (10 - (0.37 * second) / 60) * GiB);
  expect(drains()[0].title).toBe("Disk space is draining fast");
  expect(drains()[0].detail).toMatch(/^Free space fell by .+ in the last 2 min\. .+ left — at this rate it reaches the 2 GiB floor in about \d+ min, and terminal history may stop saving or new terminals may not start\. Free up disk space\.$/);
  expect(useWorkbenchStore.getState().toast).toMatch(/^Disk space is draining fast — .+ left, 2 GiB floor in about \d+ min$/);
});

it("저널이 다른 디스크로 옮겨가면 그동안의 급감을 걷고 새 디스크로 다시 잰다", () => {
  watch();
  feed(4 * 60, (second) => second * 1000, (second) => (10 - (0.37 * second) / 60) * GiB);
  expect(drains()).toHaveLength(1);
  const moved = host(300_000, 3 * GiB, "/home");
  // 여유는 아직 1 GiB 밖에 안 남았지만 새 디스크의 첫 표본이다 — 옮겨가기 전의 급감과 잇지 않는다.
  moved.disks.push(host(300_000, 1 * GiB).disks[0]);
  useWorkbenchStore.setState({ journalDiskMount: "/home", host: moved });
  expect(drains()).toEqual([]);
  feed(5, (second) => 301_000 + second * 1000, () => 3 * GiB);
  expect(drains()).toEqual([]);
});

it("미리보기의 흔들리는 여유(180±2 GiB)는 급감이 아니다", () => {
  watch();
  feed(40 * 60, (second) => second * 1000, (second) => (180 + Math.sin(second / 15) * 2) * GiB);
  expect(drains()).toEqual([]);
});

it("디스크가 없는 표본이 와도 흘리지 않고 건너뛴다", () => {
  watch();
  // 다른 시험들이 메모리 칸만 채운 표본을 넣는다(QueueDrawerRelief) — 구독자가 거기서 던지면 스토어 갱신이 깨진다.
  const partial = { physical_total_bytes: metric("1"), physical_available_bytes: metric("1") } as unknown as HostSample;
  expect(() => useWorkbenchStore.setState({ host: partial })).not.toThrow();
  // 시각 없는 표본으로는 급감을 잴 수 없다 — 있어도 무시한다.
  const timeless = host(0, 10 * GiB) as unknown as Record<string, unknown>;
  delete timeless.monotonic_ms;
  for (let second = 1; second <= 5 * 60; second += 1) {
    (timeless.disks as Array<{ free_bytes: Metric<string> }>)[0].free_bytes = metric(String(Math.round((10 - second / 100) * GiB)));
    useWorkbenchStore.setState({ host: timeless as HostSample });
  }
  expect(drains()).toEqual([]);
});

it("영어 화면에서 하한까지 1분도 남지 않으면 'soon'으로 알린다", () => {
  useI18nStore.setState({ language: "en" });
  watch();
  // 2.8 GiB에서 분당 0.2 GiB: 0.5 GiB가 빠진 뒤 1분 더 확인하면 하한까지 30초.
  feed(5 * 60, (second) => second * 1000, (second) => (2.8 - (0.2 * second) / 60) * GiB);
  expect(drains()).toHaveLength(1);
  expect(drains()[0].detail).toMatch(/^Free space fell by .+ in the last \d+ min\. 2\.1 GiB left — at this rate it reaches the 2 GiB floor soon, and terminal history may stop saving or new terminals may not start\. Free up disk space\.$/);
  expect(useWorkbenchStore.getState().toast).toBe("Disk space is draining fast — 2.1 GiB left, 2 GiB floor soon");
});
