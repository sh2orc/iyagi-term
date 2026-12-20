/**
 * 에이전트 시작 줄(P2-5) — 이어서 열기(앱 복원·계속 버튼·세션 목록·모두 재개)를
 * 한 줄로 세워 기동 비용이 한꺼번에 몰리지 않게 한다.
 *
 * - 슬롯은 실행·연결 RPC가 돌아와도 바로 풀지 않는다: 에이전트의 진짜 기동 비용
 *   (Node 로딩·대화 기록 읽기)은 그 뒤에 온다. 새 pane의 작업이 에이전트를
 *   보고하거나(workload.agent) 시작이 실패·종료로 끝나면(`settled`) 풀고, 그래도
 *   START_SETTLE_CAP_MS면 푼다. 시작과 시작 사이에는 START_MIN_SPACING_MS를 둔다.
 * - 호스트 메모리가 CRITICAL이면 줄 머리가 풀리길 기다린다(START_MEMORY_WAIT_CAP_MS
 *   뒤에는 그냥 시작 — 영원히 안 띄우지 않는다). 메모리 WARNING 이상이거나 CPU
 *   압력이 WARNING 이상이면 한 번에 하나만 띄운다.
 * - 앱이 스스로 여는 시작(`heldByHeavyTask`)은 같은 호스트의 셸에서 빌드·시험이 도는 동안
 *   START_HEAVY_WAIT_CAP_MS까지 기다린다. 사용자가 누른 시작은 기다리지 않고 앞질러 간다.
 * - "지금 시작"(startNow)은 줄·압력·빌드를 건너뛴다 — 사용자가 직접 고른 것이다.
 *
 * 줄은 시각·타이머·압력을 주입받는 순수 객체다(컨트롤러 밖에서 시험한다).
 */

import type { PressureLevel } from "../../generated/PressureLevel";
import type { PaneStartWait } from "../../store/workbenchStore";

/** 평소 동시에 띄우는 수. 3개면 10코어 PC에서 기동이 체감되지 않는다. */
export const START_CONCURRENCY = 3;
/** 메모리 WARNING+ 또는 CPU 압력 WARNING+일 때의 동시 시작 수. */
export const START_CONCURRENCY_UNDER_PRESSURE = 1;
/** 시작 사이 최소 간격. */
export const START_MIN_SPACING_MS = 1500;
/** 기동 확인을 기다리는 상한 — 넘기면 슬롯을 푼다(에이전트 감지가 없는 플랫폼 등). */
export const START_SETTLE_CAP_MS = 12_000;
/** 메모리 CRITICAL이 풀리길 기다리는 상한(줄 머리 하나당). */
export const START_MEMORY_WAIT_CAP_MS = 30_000;
/**
 * 스스로 여는 시작이 빌드·시험이 끝나기를 기다리는 상한(항목마다 통틀어 한 번). 빌드가
 * 이어지거나 감지가 틀려도 에이전트가 영영 안 열리지는 않는다.
 */
export const START_HEAVY_WAIT_CAP_MS = 120_000;
/** 줄이나 슬롯이 남아 있는 동안의 점검 간격. */
export const START_POLL_MS = 250;

export interface StartPressure {
  memory: PressureLevel;
  cpu: PressureLevel;
}

/** 지금 압력에서 동시에 띄울 수 있는 수(표본 전이면 평소 값). */
export function startConcurrency(pressure: StartPressure | null): number {
  if (!pressure) return START_CONCURRENCY;
  return pressure.memory !== "NORMAL" || pressure.cpu !== "NORMAL"
    ? START_CONCURRENCY_UNDER_PRESSURE
    : START_CONCURRENCY;
}

/** 시작하지 않고 버려지는 이유. */
export type StartDropReason = "cancelled" | "invalid";

export interface AgentStartJob {
  /** 대기 표시·지금 시작·취소의 열쇠(pane leaf id). */
  readonly id: string;
  /** 실제 시작. 약속이 끝나도 슬롯은 `settled()`가 참이 될 때까지(상한까지) 쥔다. */
  start(): Promise<void>;
  /** 기동이 끝났는가(에이전트 보고·실패·종료·pane 사라짐). `start`가 끝난 뒤에만 묻는다. */
  settled(): boolean;
  /** 기다리는 동안 무효가 됐는가(pane 닫힘·다른 실행 시작). 참이면 시작하지 않고 버린다. */
  cancelled(): boolean;
  /**
   * 지금 빌드·시험이 돌아 시작을 늦출 것인가. 앱이 스스로 여는 시작만 준다 —
   * 없으면(사용자가 누른 시작) 늦추지 않는다.
   */
  heldByHeavyTask?(): boolean;
  /**
   * 시작하지 않고 버려질 때 한 번 불린다. `cancelled`는 사용자가 다른 일을 골라 직접 뺀
   * 것(새 셸·닫기·폐기)이고, `invalid`는 기다리는 사이 자리가 무효가 된 것이다 — 후자만
   * 사용자에게 "다시 눌러 주세요"라고 알릴 가치가 있다.
   */
  dropped?(reason: StartDropReason): void;
}

export interface AgentStartPoolOptions {
  /** 지금 호스트 압력(표본 전이면 null — 막지 않는다). */
  pressure(): StartPressure | null;
  /** 대기 이유가 바뀔 때(null = 줄에서 빠짐) — pane 표시용. */
  onWait(id: string, wait: PaneStartWait | null): void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface QueuedStart {
  job: AgentStartJob;
  /** 사용자가 "지금 시작"을 눌렀다 — 줄·압력을 건너뛴다. */
  bypass: boolean;
  /** 줄 머리에서 메모리 CRITICAL로 막히기 시작한 시각(상한 계산). */
  memorySince: number | null;
  /** 빌드·시험 때문에 처음 막힌 시각(상한 계산 — 빌드가 바뀌어도 다시 재지 않는다). */
  heavySince: number | null;
  wait: PaneStartWait | null;
}

interface StartSlot {
  job: AgentStartJob;
  startedAt: number;
  /** `start()`가 끝났는가 — 그 뒤에만 기동 확인(`settled`)을 묻는다. */
  launched: boolean;
  promise: Promise<void>;
}

export class AgentStartPool {
  private readonly queue: QueuedStart[] = [];
  private readonly slots = new Set<StartSlot>();
  private lastStartAt = Number.NEGATIVE_INFINITY;
  private timer: unknown = null;
  private disposed = false;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly options: AgentStartPoolOptions) {
    // 시스템 시각을 조정해도 시작 간격과 대기 상한은 실제 경과 시간으로 계산한다.
    this.now = options.now ?? (() => performance.now());
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /**
   * 줄 끝에 세운다. 지금 바로 시작할 수 있으면 그 자리에서 시작하고 `start()`의
   * 약속을 돌려준다(호출자는 평소처럼 실행이 끝나길 기다릴 수 있다). 줄에서
   * 기다리게 됐으면 null — 대기 표시는 `onWait`이 맡는다.
   */
  enqueue(job: AgentStartJob): Promise<void> | null {
    if (this.disposed) return null;
    this.queue.push({ job, bypass: false, memorySince: null, heavySince: null, wait: null });
    this.pump();
    for (const slot of this.slots) if (slot.job === job) return slot.promise;
    return null;
  }

  /** 이 id가 줄에서 기다리는 중인가(시작한 것은 아니다). */
  isQueued(id: string): boolean {
    return this.queue.some((entry) => entry.job.id === id);
  }

  /**
   * 이 id가 줄에 있거나 시작 슬롯을 쥐고 있는가. 열쇠(대화별 자리)를 풀어도 되는지
   * 판단할 때 쓴다 — 기다리는 것도, 시작해 슬롯을 쥔 것도 아니면 그 열쇠는 낡은 것이다.
   */
  holds(id: string): boolean {
    return this.queue.some((entry) => entry.job.id === id) ||
      Array.from(this.slots).some((slot) => slot.job.id === id);
  }

  /** "지금 시작": 줄 맨 앞으로 옮기고 압력·간격·상한을 건너뛴다. 줄에 없으면 false. */
  startNow(id: string): boolean {
    const index = this.queue.findIndex((entry) => entry.job.id === id);
    if (index < 0) return false;
    const [entry] = this.queue.splice(index, 1);
    entry.bypass = true;
    this.queue.unshift(entry);
    this.pump();
    return true;
  }

  /** 기다리던 항목을 빼낸다(시작하지 않는다). */
  cancel(id: string): void {
    const index = this.queue.findIndex((entry) => entry.job.id === id);
    if (index < 0) return;
    const [entry] = this.queue.splice(index, 1);
    this.drop(entry, "cancelled");
    this.schedule();
  }

  /** 줄을 다시 본다 — 슬롯 정산 → 무효 항목 정리 → 시작할 수 있는 만큼 시작. */
  pump(): void {
    if (this.disposed) return;
    const now = this.now();
    // 벽시계가 뒤로 바뀌면(수동 조정·시간 동기화) 저장한 시각이 지금보다 뒤다 — 그대로 두면 시계가 따라잡을
    // 때까지 다음 시작이 "차례 대기"에 묶인다. 지금으로 당겨 간격·상한을 한 번만 다시 잰다.
    this.lastStartAt = Math.min(this.lastStartAt, now);
    for (const slot of Array.from(this.slots)) {
      slot.startedAt = Math.min(slot.startedAt, now);
      if (now - slot.startedAt >= START_SETTLE_CAP_MS || (slot.launched && this.safeSettled(slot.job))) {
        this.slots.delete(slot);
      }
    }
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      if (!this.safeCancelled(this.queue[index].job)) continue;
      const [entry] = this.queue.splice(index, 1);
      this.drop(entry, "invalid");
    }
    let blocked: PaneStartWait | null = null;
    while (this.queue.length > 0) {
      // 빌드·시험을 기다리는 시작은 그 자리에 두고 뒤의 시작을 먼저 보낸다.
      const index = this.queue.findIndex((entry) => !this.heldByHeavyTask(entry, now));
      if (index < 0) break;
      const head = this.queue[index];
      if (!head.bypass) {
        const pressure = this.safePressure();
        if (pressure?.memory === "CRITICAL") {
          head.memorySince = Math.min(head.memorySince ?? now, now);
          if (now - head.memorySince < START_MEMORY_WAIT_CAP_MS) {
            blocked = "memory";
            break;
          }
        } else {
          head.memorySince = null;
        }
        if (this.slots.size >= startConcurrency(pressure) || now - this.lastStartAt < START_MIN_SPACING_MS) {
          blocked = "turn";
          break;
        }
      }
      this.queue.splice(index, 1);
      this.launch(head, now);
    }
    for (const entry of this.queue) {
      this.markWait(entry, this.heldByHeavyTask(entry, now) ? "heavy" : blocked ?? "turn");
    }
    this.schedule();
  }

  /** 컨트롤러 폐기 — 타이머를 끄고 줄을 비운다(대기 표시는 스토어와 함께 사라진다). */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const pending = this.queue.splice(0);
    for (const entry of pending) {
      try {
        entry.job.dropped?.("cancelled");
      } catch {
        // 정리 실패가 폐기를 막지 않는다.
      }
    }
    this.slots.clear();
  }

  /** 시험·진단용: 기다리는 수와 쥐고 있는 슬롯 수. */
  get queuedCount(): number {
    return this.queue.length;
  }

  get activeCount(): number {
    return this.slots.size;
  }

  private launch(entry: QueuedStart, now: number): void {
    this.lastStartAt = now;
    if (entry.wait !== null) {
      entry.wait = null;
      this.safeWait(entry.job.id, null);
    }
    let promise: Promise<void>;
    try {
      promise = Promise.resolve(entry.job.start());
    } catch (error) {
      promise = Promise.reject(error);
    }
    const slot: StartSlot = { job: entry.job, startedAt: now, launched: false, promise };
    this.slots.add(slot);
    void promise
      .catch(() => undefined)
      .finally(() => {
        slot.launched = true;
        this.pump();
      });
  }

  private drop(entry: QueuedStart, reason: StartDropReason): void {
    if (entry.wait !== null) this.safeWait(entry.job.id, null);
    entry.wait = null;
    try {
      entry.job.dropped?.(reason);
    } catch {
      // 정리 실패가 줄을 막지 않는다.
    }
  }

  private markWait(entry: QueuedStart, wait: PaneStartWait): void {
    if (entry.wait === wait) return;
    entry.wait = wait;
    this.safeWait(entry.job.id, wait);
  }

  /**
   * 압력 읽기·대기 표시는 부르는 쪽의 부수 효과다. 여기서 예외가 나면 enqueue가
   * 통째로 깨져 호출자가 쥔 열쇠가 남는다(다음 '이어서 열기'가 영영 무음) —
   * 줄을 멈추지 않고 표본 전(null)·표시 생략으로 넘긴다.
   */
  private safePressure(): StartPressure | null {
    try {
      return this.options.pressure();
    } catch {
      return null;
    }
  }

  private safeWait(id: string, wait: PaneStartWait | null): void {
    try {
      this.options.onWait(id, wait);
    } catch {
      // 대기 표시 실패가 줄을 막지 않는다.
    }
  }

  private heldByHeavyTask(entry: QueuedStart, now: number): boolean {
    if (entry.bypass) return false;
    try {
      if (!entry.job.heldByHeavyTask?.()) return false;
    } catch {
      return false;
    }
    entry.heavySince = Math.min(entry.heavySince ?? now, now);
    return now - entry.heavySince < START_HEAVY_WAIT_CAP_MS;
  }

  private safeSettled(job: AgentStartJob): boolean {
    try {
      return job.settled();
    } catch {
      return true;
    }
  }

  private safeCancelled(job: AgentStartJob): boolean {
    try {
      return job.cancelled();
    } catch {
      return true;
    }
  }

  /** 줄이나 슬롯이 남아 있으면 다음 점검을 하나만 예약한다. */
  private schedule(): void {
    if (this.disposed || this.timer !== null) return;
    if (this.queue.length === 0 && this.slots.size === 0) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.pump();
    }, START_POLL_MS);
  }
}
