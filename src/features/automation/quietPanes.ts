import { PANE_RELIEF_NONE, sameRelief, type PaneMeta, type WorkbenchState } from "../../store/workbenchStore";
import { workloadHostId } from "../../store/workloadMemory";
import { persistedTitle } from "../terminal/osc";

type Panes = WorkbenchState["panes"];
type Sessions = WorkbenchState["workloadBySession"];
/** 자동 입력 화면이 작업 공간에서 읽는 것 — 터미널 목록과, 재개 판정이 따라가는 작업 연결. */
export type QuietWorkbench = Pick<WorkbenchState, "panes" | "workloadBySession" | "workloadMemory">;

// 관제(TerminalOverview)와 같은 기준: 둘 다 스피너로 시작하고 나머지 글이 같다. 대기 표시(✳)로 바뀌거나
// 스피너가 생기고 사라지는 것은 상태 변화라 프레임으로 치지 않는다.
export function spinnerFrame(before: unknown, after: unknown): boolean {
  if (typeof before !== "string" || typeof after !== "string") return false;
  const text = persistedTitle(before);
  return text !== before && persistedTitle(after) !== after && text === persistedTitle(after);
}

// 사용량(usage)만 보지 않는다 — 초당 표본이 모든 pane에서 바꾸는 값이고 이 화면에는 보이지 않는다. 그 밖의
// 필드는 모두 비교한다: 화면이 읽는 필드가 늘어도 여기를 고칠 필요가 없다.
function samePane(before: PaneMeta, after: PaneMeta): boolean {
  const keys = Object.keys(after) as (keyof PaneMeta)[];
  return keys.length === Object.keys(before).length && keys.every(key =>
    key === "usage" || Object.is(before[key], after[key])
    || ((key === "title" || key === "terminalTitle") && spinnerFrame(before[key], after[key]))
    // 양보 상태는 표본마다 새 객체로 온다 — 값으로 비교한다.
    || (key === "relief" && sameRelief(before.relief ?? PANE_RELIEF_NONE, after.relief ?? PANE_RELIEF_NONE)));
}

function samePanes(before: Panes, after: Panes): boolean {
  const ids = Object.keys(after);
  return ids.length === Object.keys(before).length && ids.every(id => {
    const old = before[id], pane = after[id];
    return old === pane || (old !== undefined && samePane(old, pane));
  });
}

/**
 * 스피너 프레임과 사용량 표본에는 깨지 않는 pane 목록 선택자. 작업 중인 CLI는 저마다 초당 한 번 제목 맨 앞
 * 스피너만 바꾸는데, 그때마다 목록 전체를 읽는 화면을 다시 그리면 비용이 터미널 수의 제곱으로 는다(터미널
 * 수만큼의 프레임 × 터미널 수에 비례하는 화면). 그것만 다르면 이전 목록을 돌려주고, 다른 변경이 오면 그때의
 * 최신 목록(최신 프레임 포함)으로 바꾼다.
 */
export function createQuietPanesSelector(): (state: Pick<WorkbenchState, "panes">) => Panes {
  let seen: Panes | undefined;
  let kept: Panes;
  return ({ panes }) => {
    if (panes !== seen) {
      // 직전 입력과 비교한다: 프레임 관계는 이어지므로(같은 글의 프레임끼리) 돌려준 목록과 비교한 것과 같고,
      // 프레임 하나에 pane 하나만 깊이 본다.
      if (seen === undefined || !samePanes(seen, panes)) kept = panes;
      seen = panes;
    }
    return kept;
  };
}

// 재개 판정이 색인에서 읽는 것은 끝난 세션의 작업 id와 호스트뿐이다. 색인은 사용량 표본마다 새로 만들어진다.
function sameSessions(before: Sessions, after: Sessions): boolean {
  if (before.size !== after.size) return false;
  for (const [sessionId, work] of after) {
    const old = before.get(sessionId);
    if (old !== work && (!old || old.workload_id !== work.workload_id || workloadHostId(old) !== workloadHostId(work))) return false;
  }
  return true;
}

/**
 * 자동 입력 화면의 작업 공간 구독. 터미널 목록은 위 선택자를 거치고, 재개 판정("재개"·"모두 다시 시작")이
 * 읽는 작업 연결은 그 값이 바뀔 때만 새 객체가 된다 — 관제(TerminalOverview)가 읽는 필드만 비교하는 것과 같다.
 * 초당 사용량 표본은 pane·작업 목록·색인을 모두 새로 만들지만 여기서 읽는 값은 그대로라 화면을 깨우지 않는다.
 */
export function createQuietWorkbenchSelector(): (state: QuietWorkbench) => QuietWorkbench {
  const quietPanes = createQuietPanesSelector();
  let seen: Sessions | undefined;
  let sessions: Sessions;
  let result: QuietWorkbench | undefined;
  return state => {
    const panes = quietPanes(state);
    if (state.workloadBySession !== seen) {
      if (seen === undefined || !sameSessions(seen, state.workloadBySession)) sessions = state.workloadBySession;
      seen = state.workloadBySession;
    }
    if (!result || result.panes !== panes || result.workloadBySession !== sessions || result.workloadMemory !== state.workloadMemory) {
      result = { panes, workloadBySession: sessions, workloadMemory: state.workloadMemory };
    }
    return result;
  };
}
