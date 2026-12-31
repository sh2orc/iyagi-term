/**
 * 종료 직전에 쓴 localStorage 값이 디스크에 닿을 시간.
 *
 * WKWebView는 localStorage 쓰기를 묶어 두었다가 묶음의 첫 쓰기 0.5초 뒤에 한 번에 커밋한다.
 * 그 전에 앱 프로세스가 끝나면 묶음이 통째로 사라질 수 있다. 2026-12-28 실측(WKWebView 호스트를 exit(0)으로 종료):
 * 커밋은 쓰기 뒤 0.53~0.55초에 끝났고, 0.54초가 안 된 쓰기는 204건 중 103건이 사라졌으며 그보다 오래된 170건은 모두 남았다.
 */

/** 커밋이 끝나는 시점(약 0.54초)에 디스크 플러시가 밀릴 여유를 더했다. */
export const STORAGE_COMMIT_MS = 750;

let lastWrite = Number.NEGATIVE_INFINITY;
let watching = false;

/** 웹 저장소를 바꾼 마지막 시각을 기록하기 시작한다. sessionStorage도 센다: 종료 직전에는 드물고 더 기다려도 0.75초다. */
export function watchStorageWrites(): void {
  // node 시험에는 Storage가 없다: 기다릴 쓰기도 없다.
  if (watching || typeof Storage === "undefined") return;
  watching = true;
  const methods = Storage.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["setItem", "removeItem", "clear"]) {
    const write = methods[name];
    methods[name] = function (this: Storage, ...args: unknown[]) {
      lastWrite = performance.now();
      return write.apply(this, args);
    };
  }
}

/**
 * 마지막 쓰기가 커밋될 시간이 지날 때까지 기다린다. 최근에 쓴 것이 없으면 바로 끝난다.
 * shellSyncs(셸이 종료할 때 저장소를 디스크에 맞춘다)면 쓰기가 저장소 프로세스에 도착한 것만 확인하고 끝난다.
 * 셸의 요청은 쓰기와 다른 연결로 가서, 확인 없이 종료를 요청하면 아직 가는 중인 쓰기를 앞지른다
 * (2026-12-28 실제 셸 실측, CPU 부하 중 쓰자마자 종료: 확인 없이는 78건 중 9건이 사라졌고 확인하면 66건이 모두 남았다).
 */
export async function storageCommitted(shellSyncs = false): Promise<void> {
  const wait = lastWrite + STORAGE_COMMIT_MS - performance.now();
  if (wait <= 0) return;
  // shortcut: 기다리는 동안 생긴 쓰기는 다시 기다리지 않는다, 종료 중에도 쓰는 코드가 생기면 상한을 둔 반복으로 바꾼다.
  const committed = new Promise<void>((resolve) => setTimeout(resolve, wait));
  // 도착을 확인할 수 없거나 답이 늦으면 커밋될 시간만큼 기다린 것으로 끝난다.
  await (shellSyncs ? Promise.race([committed, received()]) : committed);
}

/**
 * 앞서 보낸 쓰기를 저장소 프로세스가 받았으면 끝난다. 쓰기와 같은 연결·같은 순서로 처리되는 질문을 보내 답을 기다린다.
 * 확인할 수 없으면(navigator.storage는 보안 컨텍스트에만 있다, 또는 실패) 끝나지 않는다.
 */
function received(): Promise<void> {
  return new Promise((resolve) => {
    void navigator.storage?.persisted?.().then(() => resolve(), () => undefined);
  });
}
