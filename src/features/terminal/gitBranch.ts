import type { IpcAdapter } from "../bridge/ipc";
import { isTauri, tauriIpcAdapter } from "../bridge/ipc";

export interface GitBranchInfo {
  name: string;
  detached: boolean;
  /**
   * 저장소 최상위 작업 디렉터리(`.git`이 있는 폴더 — worktree면 그 worktree
   * 폴더). 재그룹핑의 프로젝트 키(04-ui §2-5). 구 브리지는 이 필드가 없다.
   */
  top_level?: string | null;
}

function readGitBranch(cwd: string, ipc: IpcAdapter): Promise<GitBranchInfo | null> {
  return ipc.invoke<GitBranchInfo | null>("system_git_branch", { cwd });
}

/** Read-only branch lookup for a terminal cwd. Plain browser previews have no local Git access. */
export async function queryGitBranch(
  cwd: string | null,
  ipc: IpcAdapter = tauriIpcAdapter,
  native = isTauri(),
): Promise<GitBranchInfo | null> {
  if (!cwd || !native) return null;
  try {
    return await readGitBranch(cwd, ipc);
  } catch {
    // A deleted cwd, non-repository, or temporarily unavailable Git must not
    // interfere with the terminal itself.
    return null;
  }
}

const POLL_MS = 4_000;
// 새로 합류한 pane에 결과를 재사용하는 상한(term-integrations의 GIT_CACHE_TTL).
const CACHE_MS = 3_000;
type BranchListener = (branch: GitBranchInfo | null) => void;
const watches = new Map<string, BranchWatch>();

class BranchWatch {
  private readonly listeners = new Set<BranchListener>();
  private cached: { branch: GitBranchInfo | null; expiresAt: number } | null = null;
  private pending = false;
  private invalidated = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly cwd: string) {}

  subscribe(listener: BranchListener): () => void {
    if (this.listeners.size === 0) document.addEventListener("visibilitychange", this.refresh);
    this.listeners.add(listener);
    if (!document.hidden) {
      if (this.cached && performance.now() < this.cached.expiresAt) listener(this.cached.branch);
      else void this.refresh();
    }
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size > 0) return;
      clearTimeout(this.timer);
      // 다시 합류할 수 있는 조회가 남아 있으면 배지가 없는 동안에도 숨김을 감지한다.
      if (!this.pending) this.dispose();
    };
  }

  private dispose(): void {
    document.removeEventListener("visibilitychange", this.refresh);
    watches.delete(this.cwd);
  }

  private refresh = async (): Promise<void> => {
    clearTimeout(this.timer);
    if (document.hidden) {
      this.invalidated = true;
      return;
    }
    if (this.pending) return;
    this.invalidated = false;
    this.pending = true;
    this.cached = null;
    const expiresAt = performance.now() + CACHE_MS;
    let branch: GitBranchInfo | null = null;
    try {
      branch = await readGitBranch(this.cwd, tauriIpcAdapter);
      this.cached = { branch, expiresAt };
    } catch {
      // 저장소 밖(null)은 캐시하지만 IPC 실패는 다음 구독이나 폴링에서 다시 묻는다.
    }
    this.pending = false;
    if (this.listeners.size === 0) {
      this.dispose();
      return;
    }
    // 숨기기 전 요청이 복귀 후 끝나도 그 결과를 캐시하거나 배지에 표시하지 않는다.
    if (this.invalidated || document.hidden) {
      this.cached = null;
      if (!document.hidden) void this.refresh();
      return;
    }
    this.timer = setTimeout(this.refresh, POLL_MS);
    for (const listener of this.listeners) listener(branch);
  };
}

/** 같은 cwd를 보는 pane들이 진행 중인 조회와 다음 폴링을 공유한다. */
export function watchGitBranch(cwd: string, listener: BranchListener): () => void {
  if (!isTauri()) {
    listener(null);
    return () => {};
  }
  let watch = watches.get(cwd);
  if (!watch) {
    watch = new BranchWatch(cwd);
    watches.set(cwd, watch);
  }
  return watch.subscribe(listener);
}
