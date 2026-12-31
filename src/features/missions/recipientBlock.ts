import type { MessageParams } from "../../i18n";
import type { PaneMeta } from "../../store/workbenchStore";
import { paneConnectionText, panePhaseText } from "../monitor/statusStrings";

/**
 * 받는 AI로 고를 수 없는 터미널(FleetTalk의 canWrite가 거짓)의 이유. 새 문구를 만들지 않고 그 터미널 창이
 * 머리글(단계·다시 연결)과 입력 안내(다른 곳에서 입력 중·읽기 전용)에 쓰는 말을 그대로 쓴다.
 */
export function recipientBlock(pane: PaneMeta, label: string, t: (key: string, params?: MessageParams) => string): string {
  if (pane.phase !== "live" || pane.reconnecting) return paneConnectionText(pane) ?? panePhaseText(pane.phase);
  if (pane.ownerViewId != null && pane.ownerViewId !== pane.viewId) return t("hosts.owner", { name: pane.ownerLabel ?? pane.ownerViewId });
  if (pane.readOnly) return t("hosts.noOwner");
  // AI CLI가 끝났거나 세션을 아직 모르는 창 — 창이 따로 쓰는 말이 없다.
  return t("missions.talk.checkOutputOnly", { name: label });
}
