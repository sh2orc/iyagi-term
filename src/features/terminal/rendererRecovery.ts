/**
 * GPU에 올려 둔 글리프를 다시 올려야 하는 순간을 알린다.
 *
 * 잠자기·화면 꺼짐·오래 가려진 동안 OS와 WebKit은 GPU 메모리를 회수할 수 있는데, 이때
 * WebGL 컨텍스트 상실 이벤트가 늘 오지는 않는다. 그러면 렌더러는 이미 사라진 글리프를
 * 그대로 믿어 글자가 비거나 깨진 채 남는다. 회수됐는지 싸게 알아낼 방법이 없으므로
 * 의심스러운 순간마다 한 번씩 다시 올린다(보이는 글자만 다시 굽는 비용).
 */

/** 이보다 오래 숨었다 돌아온 창만 다시 올린다 — 앱 전환마다 하지 않게. */
export const HIDDEN_RECOVERY_MS = 30_000;
/** 잠자기 감지용 점검 간격. */
const TICK_MS = 5_000;
/** 점검 사이가 이만큼 벌어지면 그동안 잠들었던 것으로 본다(타이머는 잠자는 동안 멈춘다). */
export const WAKE_GAP_MS = 30_000;

interface VisibilitySource {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/** 감시를 시작하고 해제 함수를 돌려준다. 창이 보일 때만 `recover`를 부른다. */
export function watchRendererRecovery(recover: () => void, source: VisibilitySource = document): () => void {
  let hiddenAt: number | null = source.visibilityState === "hidden" ? Date.now() : null;
  let lastTick = Date.now();
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const stopTimer = (): void => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };
  const startTimer = (): void => {
    if (stopped || timer !== null || source.visibilityState === "hidden") return;
    timer = setInterval(() => {
      const now = Date.now();
      const gap = now - lastTick;
      lastTick = now;
      if (gap >= WAKE_GAP_MS && source.visibilityState !== "hidden") recover();
    }, TICK_MS);
  };

  const onVisibility = (): void => {
    if (source.visibilityState === "hidden") {
      hiddenAt ??= Date.now();
      stopTimer();
      return;
    }
    const hiddenFor = hiddenAt === null ? 0 : Date.now() - hiddenAt;
    // 잠자기 후 첫 타이머보다 숨김 이벤트가 먼저 오면 복귀 시 그 공백도 확인한다.
    const missedWake = hiddenAt !== null && hiddenAt - lastTick >= WAKE_GAP_MS;
    hiddenAt = null;
    // 숨은 동안 늦춰진 타이머가 돌아온 뒤 잠자기로 한 번 더 세지 않게 한다.
    lastTick = Date.now();
    if (missedWake || hiddenFor >= HIDDEN_RECOVERY_MS) recover();
    startTimer();
  };

  source.addEventListener("visibilitychange", onVisibility);
  startTimer();
  return () => {
    stopped = true;
    stopTimer();
    source.removeEventListener("visibilitychange", onVisibility);
  };
}
