import { useLayoutEffect, useRef } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { ignoreSecondClick } from "../../app/confirmGestures";
import { FleetControlButton, type FleetControlAction } from "./FleetControlButton";

/** 이 작업에 보낸 요청의 진행이나 실패. */
export type FleetControlNote = { text: string; failed: boolean };

/** 작업 상세에서 보고 있는 작업 하나를 바로 멈추거나 이어 가고, 끝났으면 보관한다. 지금 상태에서 할 수 있는 조작만 보인다. */
export function FleetInspectorControls({ mission, disabled, note, getControlTargets, onControl, onControlChanged, focusPanel }: {
  mission: Mission;
  disabled: boolean;
  note?: FleetControlNote;
  getControlTargets: (missions: Mission[], action: FleetControlAction) => { hasEligible: boolean; targets: Mission[] };
  onControl: (targets: Mission[], action: FleetControlAction) => boolean;
  onControlChanged: () => void;
  focusPanel: () => void;
}) {
  const { t } = useI18n();
  const focused = useRef<Element | null>(null);
  useLayoutEffect(() => {
    // 다른 곳에서 상태가 바뀌어 누르려던 단추나 확인창이 사라져도 이 상세에서 키보드 조작을 이어간다.
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement === document.body) focusPanel();
  });
  const controls = (["pause", "resume", "cancel", "archive"] as const)
    .map(action => ({ action, ...getControlTargets([mission], action) })).filter(control => control.hasEligible);
  if (!controls.length) return null;
  // 일시정지한 자리에 계속 실행이 나타난다. 더블클릭의 둘째 누름이 방금 멈춘 작업을 다시 시작하지 않게 한다.
  return <div className="fleet-options" onClickCapture={ignoreSecondClick}
    onFocus={event => { focused.current = event.target; }}
    onBlur={event => { if (event.relatedTarget) focused.current = null; }}>
    {controls.map(({ action, targets }) => <FleetControlButton key={action} action={action} targets={targets}
      data-inspector-action={action} disabled={disabled || !targets.length} onTargetsChanged={onControlChanged}
      onSend={targets => {
        if (!onControl(targets, action)) return false;
        focusPanel(); // 보낸 단추는 응답을 기다리는 동안 비활성화된다.
        return true;
      }}>{t(`missions.control.${action}`)}</FleetControlButton>)}
    {/* 낭독은 목록의 안내가 맡는다. 그 안내는 지도 아래에 있어 방이 많거나 화면이 좁으면 보이지 않는다. */}
    {note && <p className="fleet-control-note" data-failed={note.failed || undefined}>{note.text}</p>}
  </div>;
}
