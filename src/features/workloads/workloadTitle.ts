/**
 * 관리 작업 목록에 보이는 이름(04-ui §1).
 *
 * 데몬의 WorkloadSummary.title은 실행 시점에 정해진 값이라 셸·에이전트가
 * 터미널 제목(OSC 0/2)을 바꿔도 따라가지 않는다. 이 작업에 붙은 pane이
 * 터미널에서 받은 최신 제목이 있으면 그것을, 창을 닫아 pane이 없으면 그
 * 작업이 마지막으로 보고한 제목(store.workloadMemory)을, 둘 다 없으면(대기
 * 중·아직 제목 보고 전) 실행 제목을 쓴다. `exit`처럼 셸을 끝낸 명령이 남긴
 * 제목은 이름으로 쓰지 않는다(isShellExitTitle) — pane이 아직 남아 있어도 닫은
 * 뒤와 같은 이름이 보이게.
 */

import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { PaneMeta } from "../../store/workbenchStore";
import { isShellExitTitle, rememberedWorkload, workloadHostId, type WorkloadMemory } from "../../store/workloadMemory";
import { persistedTitle, withoutStatusGlyph } from "../terminal/osc";
import { terminalDisplayTitle } from "../terminal/shellEnvironment";
import { normalizeHostId } from "../bridge/hostKeys";

type ListedWorkload = Pick<WorkloadSummary, "workload_id" | "session_id" | "title"> & { hostId?: string };

export function workloadListTitle(
  workload: ListedWorkload,
  panes: Record<string, PaneMeta>,
  memory: WorkloadMemory,
): string {
  // session_id는 생략될 수 있다(대기 중) — 없는 값끼리 짝짓지 않는다.
  const sessionId = workload.session_id ?? null;
  const hostId = workloadHostId(workload);
  for (const pane of Object.values(panes)) {
    if (normalizeHostId(pane.hostId) !== hostId) continue;
    const sameWorkload =
      pane.workloadId === workload.workload_id || (sessionId !== null && pane.sessionId === sessionId);
    if (sameWorkload && pane.terminalTitle && !isShellExitTitle(pane.terminalTitle)) {
      return displayTitle(workload, memory, pane.terminalTitle);
    }
  }
  return displayTitle(workload, memory);
}

export function displayTitle(workload: ListedWorkload, memory: WorkloadMemory, liveTitle?: string): string {
  const title = liveTitle ?? rememberedWorkload(memory, workload.workload_id, workloadHostId(workload))?.title ?? workload.title;
  // 실행 중인 제목과 기억한 제목 모두 스피너 프레임을 제거하되 고정 접두사는 남긴다.
  return terminalDisplayTitle(persistedTitle(title));
}

/**
 * 화면 낭독기가 읽는 작업 이름: 보이는 제목에서 맨 앞 상태 글리프를 뗀다 — 스피너의 어느 프레임이든 같은 이름이라
 * 프레임마다 바뀌지 않는다(저장용 목록에 없는 스피너 글리프도). 글리프뿐이라 남는 이름이 없으면 실행 제목으로
 * 부른다. 보이는 제목은 바꾸지 않는다(스피너가 그대로 돈다).
 */
export function spokenTitle(shown: string, workload: ListedWorkload): string {
  return withoutStatusGlyph(shown).trim() || displayTitle(workload, {});
}

/** 대기열 전체에서 공유한다. 작업 ID와 세션 ID가 서로 다른 창에 맞으면 먼저 나온 유효한 제목을 쓴다. */
export function indexWorkloadPanes(panes: Record<string, PaneMeta>) {
  type Title = { order: number; text: string };
  const byWorkload = new Map<string, PaneMeta>();
  const handoffSources = new Map<string, PaneMeta>();
  const attached = new Set<string>();
  const workloadTitles = new Map<string, Title>();
  const sessionTitles = new Map<string, Title>();
  const key = (host: string, id: string) => JSON.stringify([host, id]);

  for (const [order, pane] of Object.values(panes).entries()) {
    // 인계 예약에는 세션 ID만 있다. 기존 find와 같이 먼저 나온 창을 사용한다.
    if (pane.sessionId != null && !handoffSources.has(pane.sessionId)) {
      handoffSources.set(pane.sessionId, pane);
    }
    const host = normalizeHostId(pane.hostId);
    const job = pane.workloadId == null ? null : key(host, pane.workloadId);
    const session = pane.sessionId == null ? null : key(host, pane.sessionId);
    if (job && !byWorkload.has(job)) byWorkload.set(job, pane);
    if (session) attached.add(session);
    if (!pane.terminalTitle || isShellExitTitle(pane.terminalTitle)) continue;
    const title = { order, text: pane.terminalTitle };
    if (job && !workloadTitles.has(job)) workloadTitles.set(job, title);
    if (session && !sessionTitles.has(session)) sessionTitles.set(session, title);
  }

  return {
    handoffSource(sourceId: string) {
      return handoffSources.get(sourceId);
    },
    paneFor(workload: ListedWorkload) {
      return byWorkload.get(key(workloadHostId(workload), workload.workload_id));
    },
    isAttached(workload: ListedWorkload) {
      return workload.session_id != null && attached.has(key(workloadHostId(workload), workload.session_id));
    },
    titleFor(workload: ListedWorkload, memory: WorkloadMemory) {
      const host = workloadHostId(workload);
      const job = workloadTitles.get(key(host, workload.workload_id));
      const session = workload.session_id == null ? undefined : sessionTitles.get(key(host, workload.session_id));
      const first = session && (!job || session.order < job.order) ? session : job;
      return displayTitle(workload, memory, first?.text);
    },
  };
}

/**
 * 끝난 작업 이름 앞에 붙일 에이전트(claude/codex/opencode): 그 터미널에서
 * 마지막으로 감지한 에이전트. 에이전트가 먼저 끝나 요약의 감지값이 비어도
 * 기억한 값을 쓴다. 에이전트를 실행한 적이 없으면 null.
 */
export function workloadListAgent(
  workload: Pick<WorkloadSummary, "workload_id" | "agent"> & { hostId?: string },
  memory: WorkloadMemory,
): string | null {
  return rememberedWorkload(memory, workload.workload_id, workloadHostId(workload))?.agent ?? workload.agent?.agent ?? null;
}
