import { useContext, useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { watchGitBranch, type GitBranchInfo } from "./gitBranch";
import { ControllerContext } from "../../app/controllerContext";

/** 폴링 결과가 같으면 상태를 갈아 끼우지 않는다(4초마다 헤더 리렌더 방지). */
function sameBranch(a: GitBranchInfo | null, b: GitBranchInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.name === b.name && a.detached === b.detached;
}

/**
 * 브랜치 배지 겸 pane의 git 최상위 경로(project 메타)의 출처.
 *
 * 조회할 때마다 결과를 pane 메타(project)로 밀어 넣는다 — mission 생성
 * 대화상자의 저장소 경로 제안 등이 이 값을 쓴다. 재그룹핑(04-ui §2-5)은
 * 이 값이 아니라 cwd로 묶는다. 저장소 밖이거나 cwd를 모르면 null이다.
 */
export function GitBranchBadge({ leafId, cwd }: { leafId: string; cwd: string | null }): JSX.Element | null {
  const { t } = useI18n();
  const controller = useContext(ControllerContext);
  const hostId = useWorkbenchStore((state) => state.panes[leafId]?.hostId ?? "local");
  const [branch, setBranch] = useState<GitBranchInfo | null>(null);

  useEffect(() => {
    setBranch(null);
    useWorkbenchStore.getState().paneProject(leafId, null);
    if (!cwd) return;
    const update = (next: GitBranchInfo | null) => {
      useWorkbenchStore.getState().paneProject(leafId, next?.top_level ?? null);
      setBranch((previous) => (sameBranch(previous, next) ? previous : next));
    };
    if (hostId === "local") return watchGitBranch(cwd, update);
    let active = true;
    let pending = false;
    let refreshAfterPending = false;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!active || document.hidden) return;
      if (pending) { refreshAfterPending = true; return; }
      if (!controller) { update(null); return; }
      pending = true;
      refreshAfterPending = false;
      const requestGeneration = generation;
      const publish = (next: GitBranchInfo | null) => {
        if (active && !document.hidden && requestGeneration === generation) update(next);
      };
      void controller.gitBranchForPane(leafId, cwd).then(publish, () => publish(null)).finally(() => {
        pending = false;
        if (!active || document.hidden) return;
        if (refreshAfterPending || requestGeneration !== generation) {
          refreshAfterPending = false;
          refresh();
        } else {
          timer = setTimeout(refresh, 4000);
        }
      });
    };
    const onVisibility = () => {
      if (document.hidden) {
        generation += 1;
        clearTimeout(timer);
        timer = undefined;
      } else {
        refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    refresh();
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [cwd, leafId, hostId, controller]);

  if (!branch) return null;
  const label = t(branch.detached ? "terminal.git.detached" : "terminal.git.branch", {
    branch: branch.name,
  });
  return <span className="pane-git-branch" title={label} aria-label={label}>git:{branch.name}</span>;
}
