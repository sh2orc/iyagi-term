import { type ComponentProps, useId, useLayoutEffect, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { FleetBatchButton } from "./FleetBatchButton";
import { missionStateLabelKey, phaseLabelKey } from "./labels";
import { isFinishedMissionState } from "./missionStatus";
import "./fleetControlButton.css";

export type FleetControlAction = "pause" | "resume" | "cancel" | "archive";

export function isEndAction(action: FleetControlAction): action is "cancel" | "archive" {
  return action === "cancel" || action === "archive";
}

/** 일시정지·재개는 바로 보내고, 중단·보관은 누른 순간의 대상 이름을 보여 주고 확인받은 뒤에만 보낸다. */
export function FleetControlButton({ action, targets, onSend, onTargetsChanged, disabled, ...props }: {
  action: FleetControlAction;
  targets: Mission[];
  /** 요청을 보냈으면 true. 보내지 못했으면 확인창을 그대로 둔다. */
  onSend: (targets: Mission[], button: HTMLButtonElement) => boolean;
  onTargetsChanged: () => void;
} & Omit<ComponentProps<"button">, "ref" | "onClick">) {
  const { t } = useI18n();
  const id = useId();
  const opener = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [ids, setIds] = useState<ReadonlySet<string> | null>(null);
  // 확인하는 동안 상태가 바뀐 작업은 빼되, 보여 주지 않았던 작업은 새로 넣지 않는다.
  const confirmed = ids ? targets.filter(m => ids.has(m.id)) : [];
  const close = () => {
    const focused = document.activeElement;
    if ((focused === document.body || panel.current?.contains(focused)) && !opener.current?.disabled) opener.current?.focus();
    setIds(null);
  };
  useLayoutEffect(() => { if (ids && !confirmed.length) close(); });
  return <>
    <FleetBatchButton {...props} targets={targets} onTargetsChanged={onTargetsChanged} disabled={disabled}
      aria-expanded={isEndAction(action) ? !!confirmed.length : undefined} aria-controls={confirmed.length ? id : undefined}
      onClick={event => {
        if (!isEndAction(action)) return void onSend(targets, event.currentTarget);
        opener.current = event.currentTarget;
        setIds(new Set(targets.map(m => m.id)));
      }} />
    {confirmed.length > 0 && <div ref={panel} id={id} className="fleet-end-confirm" role="alertdialog" data-testid="fleet-end-confirm"
      aria-labelledby={id + "-title"} aria-describedby={`${id}-targets ${id}-body`}
      onKeyDown={event => {
        // 길게 누른 Enter가 방금 초점을 받은 취소까지 누르지 않게 한다.
        if (event.key === "Enter" && event.repeat) event.preventDefault();
        if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) event.stopPropagation();
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close();
      }}>
      <h4 id={id + "-title"}>{t(`missions.control.${action}`)} · {confirmed.length}</h4>
      <ul className="fleet-target-preview" role="list" id={id + "-targets"} tabIndex={0} aria-labelledby={id + "-title"}>
        {confirmed.map(m => <li key={m.id} data-end-target={m.id}>
          <strong dir="auto">{m.title || t("missions.tabTitle")}</strong>
          <span>{t(missionStateLabelKey(m.state))}
            {!isFinishedMissionState(m.state) && m.state !== "draft" && ` · ${t(phaseLabelKey(m.phase))}`}</span>
          <small><bdi>{m.repository_path}</bdi> · <bdi dir="ltr">{m.id}</bdi></small>
        </li>)}
      </ul>
      <p id={id + "-body"}>{t(action === "cancel" ? "missions.fleet.cancelSelectedBody" : "missions.control.archiveBody")}</p>
      <FleetBatchButton data-end-confirm className={action === "cancel" ? "danger" : "primary"} targets={confirmed}
        onTargetsChanged={onTargetsChanged} disabled={disabled}
        onClick={() => { if (opener.current && onSend(confirmed, opener.current)) setIds(null); }}>
        {t(`missions.control.${action}`)} · {confirmed.length}
      </FleetBatchButton>
      {/* 작업 탭의 확인창처럼 열리면 안전한 쪽에 초점을 둔다. */}
      <button type="button" autoFocus onClick={close}>{t("missions.common.cancel")}</button>
    </div>}
  </>;
}
