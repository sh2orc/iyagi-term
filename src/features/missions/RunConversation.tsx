import { useContext, useId } from "react";
import { ControllerContext } from "../../app/controllerContext";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { rememberRunConversation } from "../agentSessions/runConversations";
import { isSafeSessionId } from "../agentSessions/types";
import { usesCodexLogin } from "./codexSession";
import { useMissionConnectionStore } from "./missionConnection";
import { useI18n } from "./resultI18n";
import { ownedExec, runHoldsExecutionSlot } from "./runReconciliation";
import { useMissionStore } from "./store";

/**
 * 끝난 Codex 구독 실행의 대화를 새 터미널에서 이어 간다. 원래 실행의 PTY에 붙는 것이 아니며 실행 기록도
 * 바꾸지 않는다. 구독 실행만 사용자의 Codex 폴더에 대화를 남긴다.
 */
export function RunConversation({ mission, task, run }: { mission: Mission; task: Task; run: Run | null }): JSX.Element | null {
  const { t } = useI18n();
  const noteId = useId();
  const controller = useContext(ControllerContext);
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  const exited = useMissionStore(s => run !== null && ownedExec(s.execs, run)?.state === "exited");
  const binding = run?.binding_snapshot, id = run?.provider_session_id, cwd = mission.repository_path;
  if (!controller || !run || !exited || runHoldsExecutionSlot(run) || !binding || !usesCodexLogin(binding) || !id || !isSafeSessionId(id)) return null;
  return <div className="mission-task-actions">
    <button type="button" disabled={disconnected} aria-describedby={noteId} data-testid="run-continue-conversation"
      onClick={() => {
        rememberRunConversation(id);
        void controller.resumeAgentSession({
          recordId: null, agent: "codex", agentSessionId: id, cwd, title: task.title, program: binding.program,
        }, { newPane: true, hostId: "local" });
      }}>
      {t("missions.detail.continueConversation")}
    </button>
    <p id={noteId} className="mission-disabled-reason">{t("missions.detail.continueConversationNote", { path: cwd })}</p>
  </div>;
}
