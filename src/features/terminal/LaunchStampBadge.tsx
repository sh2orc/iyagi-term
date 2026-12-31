import { useMemo, useRef } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore, type PaneMeta, type WorkbenchState } from "../../store/workbenchStore";
import { workloadHostId } from "../../store/workloadMemory";
import { agentDisplayName } from "./agentNames";
import { listLeaves, type SplitNode } from "./splitTree";
import "./launchStampBadge.css";

/**
 * 확인 전 표시. 데몬은 실행 명령(`… <cli> --resume <id>`)만 보고 한 임시 식별을 요약의 `launch_stamp`로 따로
 * 알린다 — 그 CLI가 실제로 뜬 것을 확인하면 `agent`로 바뀌고(AI 배지), 끝내 못 보면 내린다. 그 사이의 창은 AI
 * 터미널이 아니다: AI 배지·활동 표시·AI 터미널 집계 어디에도 넣지 않고 이 표시만 보인다(색·아이콘 없이 점선 테두리).
 *
 * 표시는 작업 통지를 실시간으로 받는 저장소를 읽는 화면에만 둔다(창 머리글·탭·터미널 관제). 한 번 읽은 스냅샷을
 * 들고 있는 화면(모바일 목록)은 확인이 끝났는지 알 수 없어 두지 않는다.
 */
type Stamped = Pick<PaneMeta, "workloadId" | "hostId" | "phase">;

/** 이 창의 작업이 확인을 기다리는 CLI(없으면 undefined). 같은 작업 ID가 다른 호스트에 있을 수 있어 호스트도 대조한다. */
export function launchStampAgent(s: Pick<WorkbenchState, "workloadById">, pane: Stamped): string | undefined {
  if (pane.workloadId === null || pane.phase === "exited" || pane.phase === "failed") return undefined;
  const workload = s.workloadById.get(pane.workloadId);
  return workload && workloadHostId(workload) === workloadHostId(pane) ? workload.launch_stamp?.agent : undefined;
}

function Chip({ agent, className, live, tab, id }: { agent: string | undefined; className: string; live?: boolean; tab?: boolean; id?: string }): JSX.Element | null {
  const { t } = useI18n();
  if (!agent) return null;
  const name = agentDisplayName(agent);
  return (
    <span id={id} className={className} role={live ? "status" : undefined} title={t("terminal.agent.checkingTooltip", { name })}>
      {t(tab ? "terminal.agent.checkingTab" : "terminal.agent.checking", { name })}
    </span>
  );
}

/**
 * 창 머리글의 AI 칸이 AI 배지 대신 싣는 것. 알림 영역은 그 칸이다(TerminalPane의 AgentBadge): 표시가 뜨기 전부터 비어
 * 있고, 확인된 뒤의 AI 배지도 같은 요소에 들어온다. 낭독기는 이미 접근성 트리에 있는 영역에 들어온 글을 읽는다 — 글과
 * 함께 새로 생긴 영역은 읽지 않을 수 있고(머리글의 연결 해제 알림 `.pane-detached-announcement`와 같은 방식), 글이
 * 지워지는 것도 읽지 않는다. 그래서 살아 있는 터미널에서 AI가 끝나면 배지를 내린 자리에 끝났다는 글을 보이지 않게
 * 싣는다 — 끝난 터미널은 종료 화면이 알린다. 다음 표시가 오면 물러난다.
 *
 * AgentBadge가 매 렌더에 부른다: 확인된 AI를 보고 있어야 그것이 끝난 것을 안다(새로 그린 창은 지난 AI를 알리지 않는다).
 * 확인 전 표시는 CLI 이름만 구독한다 — 요약이 갈아 끼워질 때마다 다시 그리지 않는다.
 */
export function useAgentSlotNotice(pane: PaneMeta): JSX.Element | null {
  const { t } = useI18n();
  const stamped = useWorkbenchStore((s) => launchStampAgent(s, pane));
  const ended = useRef<string | null>(null);
  if (pane.agent) ended.current = agentDisplayName(pane.agent.agent, pane.agent.model, pane.agent.provider);
  else if (stamped || pane.phase !== "live") ended.current = null;
  if (stamped) return <Chip agent={stamped} className="pane-launch-stamp" />;
  return !pane.agent && ended.current ? <span className="pane-agent-ended">{t("terminal.agent.ended", { name: ended.current })}</span> : null;
}

/**
 * 탭: 이 탭의 창 중 확인을 기다리는 첫 CLI. 대기·종료 배지와 같은 자리, 같은 낭독 방식이다. 탭 배지는 90px에서
 * 말줄임되므로(workbench.css `.tab-badge`) 다른 탭 배지처럼 상태를 앞에 둔 문구를 쓴다 — 잘려도 상태는 남는다.
 */
export function TabLaunchStamp({ root }: { root: SplitNode | null }): JSX.Element | null {
  const leaves = useMemo(() => listLeaves(root), [root]);
  const agent = useWorkbenchStore((s) => {
    for (const leaf of leaves) {
      const pane = s.panes[leaf.id];
      const stamped = pane && launchStampAgent(s, pane);
      if (stamped) return stamped;
    }
    return undefined;
  });
  return <Chip agent={agent} className="tab-badge tab-badge-checking" live tab />;
}

/**
 * 터미널 관제 카드가 확인을 기다리는 CLI: 창에 놓인 터미널은 그 창으로, 창 없는 세션은 작업 ID로 찾는다. 카드 목록은
 * 임시 식별만 바뀐 통지에 다시 만들어지지 않으므로(관제의 비교는 `agent`까지만 본다) 카드가 이 값을 따로 구독한다.
 */
export function useOverviewLaunchStamp(target: ({ leafId: string } | { workloadId: string }) & Pick<Stamped, "hostId" | "phase">): string | undefined {
  return useWorkbenchStore((s) => {
    const pane = "leafId" in target ? s.panes[target.leafId] : target;
    return pane && launchStampAgent(s, pane);
  });
}

/**
 * 터미널 관제 카드의 표시. 목록 낭독을 늘리지 않게 알림 영역으로 두지 않는다 — 카드의 이동 단추가 `id`를 설명으로
 * 가리켜(aria-describedby), 단추에 초점이 오면 상태 뒤에 함께 읽힌다. 단추 이름의 CLI 칸은 확정된 CLI만 말한다.
 */
export function OverviewLaunchStamp({ id, agent }: { id: string; agent: string | undefined }): JSX.Element | null {
  return <Chip id={id} agent={agent} className="terminal-overview-checking" />;
}
