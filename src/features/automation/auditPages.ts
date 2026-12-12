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
