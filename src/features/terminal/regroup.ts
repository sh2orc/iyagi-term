/**
 * 탭 재그룹핑 플래너(04-ui.md §2-5) — 순수 함수.
 *
 * "프로젝트별로 다시 묶기"는 두 단계다: `planRegroup`이 현재 탭·pane에서
 * 결과 배치(어떤 pane이 어느 탭으로 가는지)를 계산하고, 사용자가 미리보기를
 * 확인하면 `applyRegroupPlan`이 그 계획을 새 탭 배열로 만든다. 둘 다 세션·
 * 뷰·pane 메타에는 손대지 않는다 — leaf 노드(view_id·session_id)를 그대로
 * 옮길 뿐이라 xterm 인스턴스와 PTY는 탭 전환 때와 같은 경로로 따라온다.
 *
 * 프로젝트 키는 pane의 cwd(셸의 현재 작업 디렉터리 — OSC 7로 보고된다;
 * claude/codex 같은 에이전트 pane이면 그 에이전트를 시작한 디렉터리)다.
 * 두 pane은 호스트와 cwd가 같을 때만 같은 프로젝트다. 이미 한 프로젝트만 담고 있는
 * 탭은 id를 그대로 둔다 — 배치가 이미 새 격자(gridLayout, 위아래 두 줄)
 * 모양이면 트리는 손대지 않고(비율까지 보존, 다시 그리지 않음), 모양이
 * 다르면(예: 한 줄로 늘어선 옛 배치) leaf의 현재 시각 순서로 트리만 새로
 * 짠다("배치 정리"). 섞이거나 흩어진 그룹만 완전히 새 탭이 된다.
 *
 * 프로젝트가 있는 그룹의 이름은 유지 탭이든 새 탭이든 프로젝트 경로의
 * 마지막 조각이다. 이름이 겹치면(경로는 다른데 마지막 조각이 같거나, 상한을
 * 넘어 여러 탭으로 나뉘거나) 둘째부터 `-2`, `-3`…을 붙인다. 사용자가 이름을
 * 직접 바꾼 유지 탭(`titleEdited`)과 프로젝트를 모르는 유지 탭(빈 탭·mission
 * 탭 등)의 이름은 그대로 두고 먼저 자리를 잡는다.
 *
 * mission/agent-view 탭(05-ui §2)에는 pane이 없다 — 빈 탭과 같이 자기
 * 자리에 그대로 남고, pane을 받거나 다른 탭과 묶이지 않는다.
 */

import type { PaneMeta, TabState } from "../../store/workbenchStore";
import { normalizeHostId } from "../bridge/hostKeys";
import { findLeaf, gridLayout, layoutShape, listLeaves, MAX_PANES_PER_TAB, nearestLeaf, type SplitNode } from "./splitTree";

export interface RegroupInput {
  tabs: TabState[];
  panes: Record<string, PaneMeta>;
  activeTabId: string | null;
  focusedLeafId: string | null;
}

export interface RegroupGroup {
  /** 프로젝트 키(경로). 프로젝트를 모르는 pane 묶음은 null. */
  key: string | null;
  /** pane이 있는 그룹의 호스트. 빈 탭은 호스트가 없다. */
  hostId?: string;
  /** 결과 탭 이름(겹치면 `-2`, `-3`… — `uniqueTitle`). */
  title: string;
  /** 결과 탭에 들어갈 leaf(시각 순서). */
  leafIds: string[];
  /** 이 leaf들이 원래 있던 탭들. */
  fromTabIds: string[];
  /**
   * 원래 탭 하나가 통째로 이 그룹이면 그 탭 id — id는 그대로 두고, 배치가
   * 이미 격자 모양이고 이름도 같으면 탭 객체까지 손대지 않는다(`relayout`·`renamed` 참고).
   * 새로 만드는 탭이면 null. (빈 탭·mission 탭도 자기 자신만의 그룹으로 남는다.)
   */
  keepTabId: string | null;
  /**
   * `keepTabId`가 있는 그룹인데 배치가 새 2행 격자 모양(`gridLayout`)과
   * 달라 다시 짜야 하는가. id·leaf는 그대로, 트리만 새로 만든다.
   * 이미 격자 모양인 유지 그룹과 새로 만드는 탭은 항상 false다.
   */
  relayout: boolean;
  /**
   * `keepTabId`가 있는 그룹인데 이름이 프로젝트 이름(`title`)으로 바뀌는가.
   * 새로 만드는 탭은 항상 false다.
   */
  renamed: boolean;
}

export interface RegroupPlan {
  groups: RegroupGroup[];
  /** 적용 직전에 같은 이름 규칙·창 상한으로 미리보기를 다시 계산한다. */
  options: RegroupOptions;
  /** 하나라도 새로 만들어지는 탭이 있는가(없으면 적용할 것이 없다). */
  changed: boolean;
  tabsBefore: number;
  tabsAfter: number;
}

export interface RegroupOptions {
  /** 탭당 pane 상한(기본 MAX_PANES_PER_TAB). 넘치는 그룹은 여러 탭으로 나눈다. */
  maxPerTab?: number;
  /** 프로젝트를 모르는 pane 묶음의 탭 이름. */
  noProjectTitle: string;
}

/**
 * 재배치가 다루는 트리: terminal 탭이면 그 root, pane이 없는 mission/
 * agent-view 탭이면 null. 재배치 코드는 `.root`에 바로 닿지 않고 이것을 거친다.
 */
export function terminalRoot(tab: TabState): SplitNode | null {
  return tab.kind === "terminal" ? tab.root : null;
}

/**
 * 뒤따르는 `/`·`\` 구분자를 지운다. `/`처럼 구분자만으로 된 경로나
 * `C:\`처럼 드라이브 루트(구분자를 지우면 `C:`가 되어 의미가 달라진다)는
 * 그대로 둔다 — 빈 문자열이 되거나 루트가 아닌 경로로 바뀌지 않는다.
 */
function stripTrailingSeparators(path: string): string {
  // POSIX 절대 경로에서 역슬래시는 폴더 이름의 일부다.
  const posix = path.startsWith("/");
  let end = path.length;
  while (end > 0 && (path[end - 1] === "/" || (!posix && path[end - 1] === "\\"))) {
    end -= 1;
  }
  if (end === 0) return path;
  if (end < path.length && /^[A-Za-z]:$/.test(path.slice(0, end))) {
    return path.slice(0, end + 1);
  }
  return path.slice(0, end);
}

/** pane의 프로젝트 키: pane의 cwd(정규화된 값). cwd가 없으면 null. */
export function paneProjectKey(pane: Pick<PaneMeta, "cwd"> | undefined): string | null {
  const cwd = pane?.cwd;
  if (!cwd) return null;
  return stripTrailingSeparators(cwd);
}

/**
 * 묶을 때 견주는 값. Windows 경로(드라이브·UNC)는 대소문자와 구분자 모양을 가리지 않는다
 * (displayPath.ts와 같은 규칙) — cmd는 드라이브 글자를 친 그대로(c:\Users) 두고, 도구에 따라
 * C:/repo로 보고하기도 해서 같은 폴더가 두 탭으로 갈렸다. 이름에는 첫 pane의 원래 경로를 쓴다.
 */
function projectMatchKey(key: string): string {
  return /^(?:[A-Za-z]:|\\\\)/.test(key) ? key.replace(/\//g, "\\").toLowerCase() : key;
}

/** 경로의 마지막 조각(탭 이름용). POSIX 절대 경로는 슬래시로만 나눈다. */
export function projectTitle(key: string): string {
  const posix = key.startsWith("/");
  const trimmed = key.replace(posix ? /\/+$/ : /[\\/]+$/, "");
  const idx = posix ? trimmed.lastIndexOf("/") : Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const last = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return last.length > 0 ? last : key;
}

/**
 * `base`가 `taken`에 없으면 그대로, 있으면 `base-2`, `base-3`… 중 처음 비는 이름.
 * 재그룹핑·새 탭으로 분리·새 그룹 만들기가 같은 규칙으로 이름을 짓는다.
 */
export function uniqueTitle(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** 에이전트 pane을 앞에 두는 안정 정렬(같은 종류끼리의 순서는 유지). */
function agentsFirst(leafIds: string[], panes: Record<string, PaneMeta>): string[] {
  const rank = (id: string): number => (panes[id]?.agent ? 0 : 1);
  return leafIds
    .map((id, index) => ({ id, index, rank: rank(id) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.id);
}

export function planRegroup(input: RegroupInput, options: RegroupOptions): RegroupPlan {
  const maxPerTab = options.maxPerTab ?? MAX_PANES_PER_TAB;
  // 키 → 첫 등장 순서대로의 묶음. pane이 없는 탭(빈 terminal 탭, mission 계열
  // 탭)은 자기만의 자리(키 `tab:<id>`)를 갖는다.
  const buckets = new Map<string, { key: string | null; hostId?: string; leafIds: string[]; fromTabIds: Set<string> }>();
  const leafTab = new Map<string, string>();
  for (const tab of input.tabs) {
    const leaves = listLeaves(terminalRoot(tab));
    if (leaves.length === 0) {
      buckets.set(`tab:${tab.id}`, { key: null, leafIds: [], fromTabIds: new Set([tab.id]) });
      continue;
    }
    for (const leaf of leaves) {
      leafTab.set(leaf.id, tab.id);
      const pane = input.panes[leaf.id];
      const key = paneProjectKey(pane);
      const hostId = normalizeHostId(pane?.hostId ?? (leaf.kind === "leaf" ? leaf.host_id : undefined));
      const bucketKey = JSON.stringify([hostId, key === null ? null : projectMatchKey(key)]);
      let bucket = buckets.get(bucketKey);
      if (!bucket) {
        bucket = { key, hostId, leafIds: [], fromTabIds: new Set() };
        buckets.set(bucketKey, bucket);
      }
      bucket.leafIds.push(leaf.id);
      bucket.fromTabIds.add(tab.id);
    }
  }

  const groups: RegroupGroup[] = [];
  // groups와 같은 순서의 기본 이름 — null이면 지금 이름을 그대로 둔다(아래 이름 짓기).
  const baseTitles: (string | null)[] = [];
  // gridLayout 비교용 더미 id — layoutShape은 split id·비율을 보지 않으므로
  // 아무 값이나 되고, 실제 트리에는 쓰이지 않는다(순수성 유지).
  let dummyCounter = 0;
  const dummyId = () => `dummy-${dummyCounter++}`;
  for (const bucket of buckets.values()) {
    // 상한으로 나눈 결과도 기존 탭 전체와 일치하면 같은 탭으로 유지한다.
    const keepWholeTab = (leafIds: string[], fromTabIds: string[]): boolean => {
      if (fromTabIds.length !== 1 || leafIds.length > maxPerTab) return false;
      const soleTab = input.tabs.find(t => t.id === fromTabIds[0]);
      if (!soleTab) return false;
      // 배치가 이미 새 격자 모양이면(비율·split id는 무시) 트리는 손대지 않는다.
      // 다르면 id는 그대로, leaf의 지금 시각 순서로 트리만 새로 짠다
      // — agentsFirst로 순서를 바꾸지 않는다(사용자가 맞춰 둔 배치 존중).
      const currentRoot = terminalRoot(soleTab);
      const currentLeaves = listLeaves(currentRoot);
      if (currentLeaves.length !== leafIds.length || currentLeaves.some((leaf, i) => leaf.id !== leafIds[i])) return false;
      const expectedShape = layoutShape(gridLayout(currentLeaves, dummyId));
      const relayout = layoutShape(currentRoot) !== expectedShape;
      groups.push({
        key: bucket.key,
        ...(bucket.hostId ? { hostId: bucket.hostId } : {}),
        title: soleTab.title,
        leafIds,
        fromTabIds,
        keepTabId: soleTab.id,
        relayout,
        renamed: false,
      });
      // 직접 바꾼 이름은 덮어쓰지 않는다.
      const edited = soleTab.kind === "terminal" && soleTab.titleEdited === true;
      baseTitles.push(bucket.key === null || edited ? null : projectTitle(bucket.key));
      return true;
    };
    if (keepWholeTab(bucket.leafIds, [...bucket.fromTabIds])) continue;
    const ordered = agentsFirst(bucket.leafIds, input.panes);
    const baseTitle = bucket.key === null ? options.noProjectTitle : projectTitle(bucket.key);
    const chunks = Math.max(1, Math.ceil(ordered.length / maxPerTab));
    for (let i = 0; i < chunks; i += 1) {
      const leafIds = ordered.slice(i * maxPerTab, (i + 1) * maxPerTab);
      const fromTabIds = [...new Set(leafIds.map((id) => leafTab.get(id)!))];
      if (chunks > 1 && keepWholeTab(leafIds, fromTabIds)) continue;
      groups.push({
        key: bucket.key,
        ...(bucket.hostId ? { hostId: bucket.hostId } : {}),
        title: baseTitle,
        leafIds,
        fromTabIds,
        keepTabId: null,
        relayout: false,
        renamed: false,
      });
      baseTitles.push(baseTitle);
    }
  }

  // 이름 짓기: 그대로 두는 이름이 먼저 자리를 잡고, 나머지는 그룹 순서대로
  // 기본 이름을 받되 겹치면 `-2`, `-3`…. 순서가 첫 등장 순이라 다시 묶어도
  // 같은 이름이 나온다(이미 묶인 상태에서는 renamed가 생기지 않는다).
  const taken = new Set<string>();
  groups.forEach((group, index) => {
    if (baseTitles[index] === null) taken.add(group.title);
  });
  groups.forEach((group, index) => {
    const base = baseTitles[index];
    if (base === null) return;
    const title = uniqueTitle(base, taken);
    taken.add(title);
    if (group.keepTabId !== null) group.renamed = group.title !== title;
    group.title = title;
  });

  return {
    groups,
    options: { ...options },
    changed: groups.some((g) => g.keepTabId === null || g.relayout || g.renamed),
    tabsBefore: input.tabs.length,
    tabsAfter: groups.length,
  };
}

export interface RegroupResult {
  tabs: TabState[];
  activeTabId: string | null;
  focusedLeafId: string | null;
}

/**
 * 계획을 새 탭 배열로 만든다. 유지 그룹은 기존 TabState 객체 그대로(단,
 * `renamed`면 이름을 바꾸고, `relayout`이면 id는 두고 leaf를 `group.leafIds`
 * 순서로 다시 격자에 짜 넣는다), 새 그룹은 leaf 노드를 옮겨 격자(gridLayout)로 배치한다.
 * 초점 leaf는 그대로 두고 활성 탭은 그 leaf가 들어간 탭이다 — 사용자가
 * 보던 터미널이 계속 보인다.
 *
 * 계획이 지금 상태와 맞지 않으면(leaf가 사라짐 등) null — 호출자는 다시
 * 계산하거나 조용히 포기한다. 부분 적용은 없다.
 */
export function applyRegroupPlan(input: RegroupInput, plan: RegroupPlan, makeId: () => string): RegroupResult | null {
  // 두 groups 모두 planRegroup이 같은 순서로 만든 순수 데이터다. 미리보기에
  // 표시된 결과가 달라졌으면 새 탭·분할 id를 만들기 전에 중단한다.
  if (input.tabs.length !== plan.tabsBefore) return null;
  const current = planRegroup(input, plan.options);
  if (JSON.stringify(current.groups) !== JSON.stringify(plan.groups)) return null;

  const tabById = new Map(input.tabs.map((t) => [t.id, t]));
  const tabs: TabState[] = [];
  for (const group of plan.groups) {
    if (group.keepTabId !== null) {
      const kept = tabById.get(group.keepTabId);
      if (!kept) return null;
      if (!group.relayout) {
        tabs.push(group.renamed ? { ...kept, title: group.title } : kept);
        continue;
      }
      // 배치만 다시 짠다 — 실제로는 항상 terminal 탭이다(relayout은
      // leaf가 있는 탭에서만 계산된다). kind가 아니면 계획이 낡은 것.
      if (kept.kind !== "terminal") return null;
      const leaves: SplitNode[] = [];
      for (const leafId of group.leafIds) {
        const found = findLeaf(kept.root, leafId);
        if (!found) return null;
        leaves.push(found);
      }
      tabs.push({ ...kept, title: group.title, root: gridLayout(leaves, makeId) });
      continue;
    }
    const leaves: SplitNode[] = [];
    for (const leafId of group.leafIds) {
      let found: SplitNode | null = null;
      for (const tab of input.tabs) {
        found = findLeaf(terminalRoot(tab), leafId);
        if (found) break;
      }
      if (!found) return null;
      leaves.push(found);
    }
    tabs.push({ kind: "terminal", id: makeId(), title: group.title, root: gridLayout(leaves, makeId) });
  }
  const focused = input.focusedLeafId;
  const focusedTab = focused ? tabs.find((t) => findLeaf(terminalRoot(t), focused)) ?? null : null;
  // 초점 leaf가 없으면(빈 탭·mission 탭을 보고 있었음) 이전 활성 탭이 흘러간
  // 첫 그룹. tabs는 plan.groups와 같은 순서로 만들어졌으므로 인덱스가 곧 대응이다.
  const activeIndex = plan.groups.findIndex((g) => g.fromTabIds.includes(input.activeTabId ?? ""));
  const activeTab = focusedTab ?? (activeIndex >= 0 ? tabs[activeIndex] : null) ?? tabs[0] ?? null;
  const activeRoot = activeTab ? terminalRoot(activeTab) : null;
  const focusedLeafId = focusedTab ? focused : activeRoot ? nearestLeaf(activeRoot, "start") : null;
  return { tabs, activeTabId: activeTab?.id ?? null, focusedLeafId };
}
