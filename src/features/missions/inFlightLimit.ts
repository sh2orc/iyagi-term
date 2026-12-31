/**
 * 동시에 보내는 요청 수를 묶는다. 자리가 있으면 `run`을 그 자리에서 곧바로 부르고(부른 순서 그대로),
 * 없으면 앞선 요청이 끝나는 대로(실패해도) 차례로 부른다. 돌려주는 약속은 `run`의 결과 그대로다.
 */
export function inFlightLimit(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
  let free = limit;
  const queued: (() => void)[] = [];
  const release = () => {
    // 자리를 다음 차례에 그대로 넘긴다 — 비웠다가 다시 잡으면 그 사이의 새 호출이 차례를 앞지른다.
    const next = queued.shift();
    if (next) next();
    else free++;
  };
  const begin = <T>(run: () => Promise<T>): Promise<T> => {
    let started: Promise<T>;
    try {
      started = run();
    } catch (error) {
      started = Promise.reject(error);
    }
    void started.then(release, release);
    return started;
  };
  return run => {
    if (free > 0) {
      free--;
      return begin(run);
    }
    return new Promise(resolve => queued.push(() => resolve(begin(run))));
  };
}
