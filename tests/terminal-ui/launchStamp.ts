import type { Page } from "@playwright/test";

/**
 * 첫 탭의 터미널을 확인 전(데몬의 임시 식별 `launch_stamp`)으로, `confirmed`면 확정된 AI 터미널(`agent`)로 만든다.
 * `agent`가 null이면 끝내 확인되지 않은 것처럼 임시 식별만 내린다.
 * mock 데몬은 임시 식별을 모르므로, mock이 요약을 만드는 한 곳(스냅샷과 작업 통지가 모두 거친다)에 실어 뒤따르는
 * 통지에도 남게 하고, 데몬의 작업 통지로 앱에 알린다. 아직 터미널이 준비되지 않았으면 false.
 */
export function stampFirstTab(page: Page, agent: string | null, confirmed = false): Promise<boolean> {
  return page.evaluate(`Promise.all([import("/src/store/workbenchStore.ts"), import("/src/features/terminal/splitTree.ts")])
    .then(([store, tree]) => {
      const s = store.useWorkbenchStore.getState();
      const leaf = tree.listLeaves(s.tabs[0].root).find((leaf) => s.panes[leaf.id]?.workloadId);
      const id = leaf && s.panes[leaf.id].workloadId;
      const client = window.__mockDaemon.client;
      const workload = id && client.workloads.get(id);
      if (!workload) return false;
      const agent = ${JSON.stringify(agent)};
      const status = agent ? { agent, pid: 4242, detected_at_ms: 1, session_id: "conversation-1", session_source: "launch" } : undefined;
      const held = ${confirmed} ? { agent: status, launch_stamp: undefined } : { agent: null, launch_stamp: status };
      const summarize = client.summarizeForStampSpec ?? (client.summarizeForStampSpec = client.workloadSummary.bind(client));
      client.workloadSummary = (w) => w.id === id ? { ...summarize(w), ...held } : summarize(w);
      client.emit({ kind: "workload.changed", payload: client.workloadSummary(workload) });
      client.scheduleFlush();
      return true;
    })`);
}
