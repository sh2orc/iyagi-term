/**
 * 네트워크 끊김 자동 continue 이벤트 구독(Workbench 효과에서 연결).
 * 데몬이 감지·회복을 모두 처리하므로 여기는 안내뿐이다: armed는 토스트,
 * fired는 토스트 + 알림 센터(클릭하면 그 터미널로), disarmed는 사유 토스트.
 * 구 데몬에서는 이벤트가 오지 않아 아무 일도 하지 않는다.
 */
import type { DaemonClient, DaemonEvent } from "../daemon/client";
import { flashToast, useWorkbenchStore } from "../../store/workbenchStore";
import { maybeDesktopNotify, useNotificationStore } from "../notifications/notificationStore";
import { t } from "../../i18n";
import { persistedTitle } from "./osc";
import { terminalDisplayTitle } from "./shellEnvironment";

/** disarmed 사유 문구 — 모르는 코드는 원문 그대로(데몬이 새 코드를 보내도). */
export function autoContinueReasonText(reason: string | null | undefined): string {
  if (reason == null || reason === "") return t("autoContinue.reason.unknown");
  switch (reason) {
    case "session-gone":
    case "guard-suspended":
    case "user-input":
    case "write-failed":
    case "delivery-unconfirmed":
      return t(`autoContinue.reason.${reason}`);
    // `continue`는 입력했지만 Enter를 보내지 못했다(자동 입력과 같은 이유 문구).
    case "left-unsent":
    // 오류를 낸 AI CLI가 없거나 입력을 받지 않아 아무것도 치지 않았다.
    case "agent-missing":
    case "cli-not-reading":
      return t(`automation.reason.${reason}`);
    default:
      return reason;
  }
}

/**
 * 회복 알림에 붙일 터미널 이름 — 여러 터미널이 함께 끊겼다 회복되면 "그 터미널"만으로는 알림 센터의 줄이 모두 같아
 * 어느 터미널인지 알 수 없었다. 창을 닫았으면 작업 제목, 모르면 null(이름 없이 알린다).
 */
function terminalName(sessionId: string, workloadId: string): string | null {
  const state = useWorkbenchStore.getState();
  const pane = Object.values(state.panes).find((candidate) => candidate.sessionId === sessionId);
  const title = pane ? pane.terminalTitle || pane.title : state.workloads.find((w) => w.workload_id === workloadId)?.title;
  // 알림은 남는다 — 그 순간의 스피너 프레임(맨 앞 글리프)을 달면 끝난 뒤에도 작업 중처럼 보인다(작업 목록 이름과 같은 규칙).
  return title ? terminalDisplayTitle(persistedTitle(title)) : null;
}

export function startAutoContinueSync(client: DaemonClient): () => void {
  const subscription = client.events.subscribe((event: DaemonEvent) => {
    if (event.kind !== "auto_continue.changed") return;
    const payload = event.payload;
    if (payload.state === "armed") {
      flashToast(t("autoContinue.armed"));
      return;
    }
    if (payload.state === "fired") {
      const fired = t("autoContinue.fired");
      const name = terminalName(payload.session_id, payload.workload_id);
      // 이름을 앞에 둔다 — 알림 센터는 제목을 두 줄로 접어 뒤에 붙이면 잘린다(작업 종료 알림과 같은 순서).
      const title = name ? `${name} · ${fired}` : fired;
      const added = useNotificationStore.getState().push({
        // 멱등 키: 같은 회복 건이 두 번 쌓이지 않는다.
        id: `auto-continue:${payload.session_id}:${payload.at_ms}`,
        kind: "auto-continue",
        title,
        detail: null,
        at: new Date(payload.at_ms).toISOString(),
        sessionId: payload.session_id,
        acknowledged: false,
      });
      if (!added) return;
      flashToast(title);
      maybeDesktopNotify(t("notifications.kind.autoContinue"), title);
      return;
    }
    // disarmed: 사용자가 볼 가치가 있는 사유만 조용히 알린다(세션 종료처럼
    // 자연스러운 해제는 굳이 말하지 않는다).
    if (payload.reason !== "session-gone") {
      flashToast(
        t("autoContinue.disarmed", { reason: autoContinueReasonText(payload.reason) }),
      );
    }
  });
  return () => subscription.dispose();
}
