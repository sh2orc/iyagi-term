import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { DaemonClient } from "../daemon/client";
import type { SessionController } from "../terminal/sessionController";
import { t as translate } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { resumeInfoFrom } from "./types";

export interface AgentSessionActionDeps {
  client: Pick<DaemonClient, "agentSessionForget">;
  controller: Pick<SessionController, "resumeAgentSession" | "focusSessionPane" | "attachSessionAt">;
  close: () => void;
  reload: () => void;
  onError: (message: string | null) => void;
}

/**
 * 행 동작 — 컴포넌트와 시험이 같은 경로를 쓴다(이 환경에는 DOM이 없어
 * 클릭을 흉내 낼 수 없으므로, 버튼이 부르는 것을 그대로 노출한다).
 */
export function agentSessionActions(deps: AgentSessionActionDeps) {
  return {
    /** 창만 닫은 세션은 같은 PTY를 새 탭에 연결해 기존 탭의 분할 배치를 보존한다. */
    focus(record: AgentSessionRecord): void {
      const sessionId = record.pty_session_id;
      if (!record.active || !sessionId) return;
      const store = useWorkbenchStore.getState();
      // 최근 세션은 로컬 데몬의 기록이다. 같은 PTY ID의 원격 창으로 이동하지 않는다.
      if (!deps.controller.focusSessionPane(sessionId, "local")) {
        const placed = deps.controller.attachSessionAt(sessionId, record.workload_id, {
          kind: "new-tab", atIndex: store.tabs.length,
        });
        if (!placed) {
          deps.onError(translate("agentSessions.gotoFailed"));
          return;
        }
      }
      if (store.page !== "terminal") store.setPage("terminal");
      deps.close();
    },
    /**
     * 끝난 세션: 기록된 cwd에서 새 pane으로 이어서 연다.
     *
     * 실행이 끝나거나(바로 띄울 수 있을 때) 시작 줄에 자리를 잡을 때까지만
     * 기다린 뒤 닫는다 — 줄에서 기다리게 되면 컨트롤러가 pane을 "기다리는 중"으로
     * 만들고 곧바로 돌아오므로 메모리 여유를 기다리며 대화상자가 멈추지 않는다.
     * 실패하면 대화상자를 열어 둔 채 사유를 보여 준다(컨트롤러가 스스로 토스트를
     * 띄우는 경우도 있지만, 예외가 올라오면 여기서도 알린다).
     */
    async resume(record: AgentSessionRecord): Promise<void> {
      const info = resumeInfoFrom(record);
      if (!info) return;
      deps.onError(null);
      try {
        // 목록은 로컬 데몬에서 조회한다. 현재 원격 창으로 로컬 대화 정보를 보내지 않는다.
        await deps.controller.resumeAgentSession(info, { newPane: true, hostId: "local" });
      } catch {
        deps.onError(translate("terminal.resume.launchFailed"));
        return;
      }
      deps.close();
    },
    /** 기록만 지운다(실행 중인 세션에는 손대지 않는다). */
    async forget(record: AgentSessionRecord, beforeReload?: () => void): Promise<void> {
      // 제거 응답을 기다리는 동안 다른 기록에서 발생한 오류는 지우지 않는다.
      deps.onError(null);
      try {
        await deps.client.agentSessionForget({ id: record.id });
      } catch {
        deps.onError(translate("agentSessions.forgetFailed"));
        return;
      }
      beforeReload?.();
      deps.reload();
    },
  };
}
