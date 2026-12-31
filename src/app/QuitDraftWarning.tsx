import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ignoreHeldEnter, ignoreSecondClick } from "./confirmGestures";
import { useController } from "./controllerContext";

/**
 * 종료 전 초안 손실 경고(ModalState "quit"의 draftLoss). 저장하지 않은 자동 입력 초안이 있다는 사실만 알린다 —
 * 초안의 내용은 읽지도 보이지도 않는다. 터미널이 없거나 종료 방식을 기억해 둔 경우에도 이 경고가 먼저 뜬다.
 * 종료를 고르면 컨트롤러가 터미널을 경고가 없을 때와 똑같이 처리한다: 바로 끝내거나 터미널 선택 창으로 바꾼다.
 */
export function QuitDraftWarning(): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const [phase, setPhase] = useState<"busy" | "failed" | null>(null);
  const busy = phase === "busy";
  const cancelRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // 요청 중에는 단추가 모두 비활성화된다. 대화상자에 초점을 두고, 실패하면 취소로 돌려준다(QuitDialog와 같다).
    const cancel = cancelRef.current;
    const dialog = cancel?.closest<HTMLElement>('[role="dialog"]');
    if (busy) dialog?.focus({ preventScroll: true });
    else if (document.activeElement === document.body || document.activeElement === dialog) cancel?.focus();
  }, [busy]);
  const proceed = () => {
    if (busy) return;
    const quitting = controller.continueQuit();
    // 터미널을 어떻게 할지 물어야 하면 컨트롤러가 이미 그 창으로 바꿨다.
    if (!quitting) return;
    setPhase("busy");
    void quitting.finally(() => {
      // 성공하면 컨트롤러가 모달을 닫는다. 이 경고가 남아 있으면 종료하지 못한 것이다.
      const modal = useWorkbenchStore.getState().modal;
      if (modal?.kind === "quit" && modal.draftLoss) setPhase("failed");
    });
  };
  return (
    <div
      className="quit-dialog"
      onClickCapture={ignoreSecondClick}
      onKeyDown={(event) => {
        ignoreHeldEnter(event);
        // Modals.tsx의 escapeCloses와 같은 판정: 종료 확인 안의 Esc는 이 창이 직접 받는다.
        const native = event.nativeEvent;
        if (event.key !== "Escape" || event.defaultPrevented || native.repeat || native.isComposing || native.keyCode === 229) return;
        event.preventDefault();
        if (!busy) controller.cancelQuit();
      }}
    >
      <h2 id="quit-title">{t("automation.leave.quitTitle")}</h2>
      <p id="quit-description" className="quit-description" role="status" aria-atomic="true">
        {t(phase === "failed" ? "quit.exitFailed" : "automation.leave.quitDescription")}
      </p>
      <div className="quit-choices" aria-busy={busy}>
        <button className="quit-choice quit-choice-danger" type="button" disabled={busy} onClick={proceed}>
          <span className="quit-choice-copy">
            <strong>{t("automation.leave.quitDiscard")}</strong>
            <span>{t("automation.leave.quitDiscardHint")}</span>
          </span>
          <span className="quit-choice-arrow" aria-hidden="true">{busy ? "…" : "→"}</span>
        </button>
      </div>
      <footer className="quit-footer" style={{ justifyContent: "flex-end" }}>
        <button ref={cancelRef} className="quit-cancel" type="button" aria-keyshortcuts="Escape" autoFocus disabled={busy} onClick={() => controller.cancelQuit()}>
          {t("quit.cancel")}
        </button>
      </footer>
    </div>
  );
}
