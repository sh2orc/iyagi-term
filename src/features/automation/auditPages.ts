export type HistoryPageStatus = "loading" | "failed" | "ready" | "pending";

// 실패한 조회만 현재 위치에서 다시 시도한다. 명시적인 초기화는 첫 페이지로 돌아간다.
export function historyPageRecovery(options: {
  status?: HistoryPageStatus;
  previous: boolean;
  hasPage: boolean;
  reset: () => void;
  refresh: () => void;
}) {
  const { status, previous, hasPage, reset, refresh } = options;
  const reload = () => { reset(); refresh(); };
  return {
    canGoBack: previous && (hasPage || status === "failed"),
    reload,
    reloadPage: status === "failed" ? refresh : reload,
  };
}

// 검색 실패 시 같은 데몬과 기록 버전의 선택지만 재사용한다. 결과 행은 반환하지 않는다.
export function failedHistoryQuery<R extends { revision?: string }, T>(
  request: R, previous?: { revision: string; catalog: T },
) {
  return { request, catalog: previous?.revision === request.revision ? previous?.catalog : undefined };
}

export function historyFilterCatalog<T>(
  client: object | null, revision: string | undefined,
  result?: { request: { client: object | null; revision?: string }; page?: { revision: string }; catalog?: T },
): T | undefined {
  if (!revision || !client || result?.request.client !== client) return;
  if (result.request.revision === revision || result.page?.revision === revision) return result.catalog;
}
