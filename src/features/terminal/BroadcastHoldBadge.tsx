import { useRef } from "react";
import { useController } from "../../app/controllerContext";
import { useI18n } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { scopedSessionKey } from "../bridge/hostKeys";
import { terminalNames } from "../notifications/terminalNames";
import { releaseInputHold, useBroadcastHolds } from "./broadcastDrop";
import "./broadcastHoldBadge.css";

/**
 * 동시 입력에서 입력이 거절돼 멈춘 창의 표시와 "입력 다시 받기"(broadcastDrop.ts). 사람이 이 창의 화면을 보고
 * 누를 때까지 이 창은 입력을 받지 않는다 — 동시 입력을 꺼도 남는다. 누르면 이 창의 터미널로 초점을 옮긴다:
 * 단추가 사라지면서 초점을 잃지 않고, 어긋난 입력 줄을 바로 살필 수 있게.
 */
export function BroadcastHoldBadge({ pane }: { pane: PaneMeta }): JSX.Element | null {
  const { t } = useI18n();
  const controller = useController();
  const held = useBroadcastHolds((s) => pane.sessionId != null && s.held.get(pane.viewId) === pane.sessionId);
  // 알림과 명령 팔레트가 부르는 이름("탭 · 제목 #n")으로 이 창을 가린다 — 제목이 같은 창이 함께 멈추면 제목만으로는
  // 풍선말도 단추 이름도 서로 같아, 알림이 말한 창이 어느 창인지 알 수 없다. 창을 닫아 번호가 당겨지면 따라 바뀐다.
  // shortcut: 멈춘 동안 작업 공간이 바뀔 때마다 이름표를 다시 만든다(터미널 수에 비례), 멈춘 창이 많아 무거워지면 한 번 만들어 나눠 쓴다.
  const name = useWorkbenchStore((s) => held && pane.sessionId != null
    ? terminalNames(s.tabs, s.panes).get(scopedSessionKey(pane.hostId, pane.sessionId)) : undefined) ?? pane.title;
  const enterDown = useRef(false);
  if (!held) return null;
  const confirm = () => {
    releaseInputHold(pane.viewId);
    controller.focusPaneTerminal(pane.leafId);
  };
  return (
    <span className="pane-input-stalled pane-input-held" role="status" title={t("terminal.input.broadcastHeld", { title: name })}>
      {t("terminal.pane.inputHeld")}
      <button
        type="button"
        className="pane-guard-resume"
        // 명령 팔레트의 같은 동작과 같은 이름 — 멈춘 창이 여럿이면 단추마다 어느 창의 것인지 읽힌다.
        aria-label={t("palette.resumeHeldInput", { title: name })}
        // WebKit의 기본 Tab은 tabindex 없는 단추를 건너뛴다(plainTabStops.ts) — 키보드로 닿는 길은 Tab뿐이다.
        tabIndex={0}
        onClick={confirm}
        // Enter는 뗄 때 확인한다. 누를 때 풀면 초점이 터미널로 간 뒤의 반복 입력(길게 누름)이 방금 푼 셸에
        // Enter로 들어가 어긋난 명령줄을 실행한다. 다른 곳에서 누르기 시작한 Enter는 확인으로 치지 않는다.
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          if (!event.repeat) enterDown.current = true;
        }}
        onKeyUp={(event) => {
          if (event.key !== "Enter" || !enterDown.current) return;
          enterDown.current = false;
          confirm();
        }}
        onBlur={() => { enterDown.current = false; }}
      >
        {t("terminal.pane.inputHeldResume")}
      </button>
    </span>
  );
}
