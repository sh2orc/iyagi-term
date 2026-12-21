/**
 * 대기 중 작업의 자원 변경(대기열 행 — `workload.update_policy`). 대기 사유가 메모리 여유·CPU
 * 슬롯이면 예약과 CPU 슬롯을 줄여 입장을 앞당기거나 늘린다.
 *
 * 요약(WorkloadSummary)에는 예약·CPU 슬롯·적용 방식만 있고 상한 세 가지는 없다. 데몬은 정책
 * 전체를 바꾸므로 상한을 모른 채 보내면 걸려 있던 상한이 지워진다 — 실행 때 상한을 걸지 않는
 * 관측만(observe) 작업만 받는다. 가능하면 적용·필수 작업은 취소한 뒤 다시 실행한다.
 * shortcut: 요약은 호스트에 맞춘 유효 정책이라 실행 때 줄어든 예약도 칸에 채워진 값이 새 요청이 된다. 데몬이 요청 정책을 보내 주면 그 값으로 채운다.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useController } from "../../app/controllerContext";
import { useI18n } from "../../i18n";
import { workloadHostId } from "../../store/workloadMemory";
import { MIN_RESERVATION_BYTES } from "../profiles/types";
import { validPlacementCpuSlots } from "../terminal/hostPlacement";
import { BYTES_PER_GIB, bytesToGib } from "./resourcePolicy";

/** 관측만 작업만 바꿀 수 있다(이유는 파일 머리말). 취소 요청된 작업은 데몬이 거절한다. */
export function canChangeQueuedPolicy(workload: WorkloadSummary | undefined): workload is WorkloadSummary {
  return workload !== undefined && workload.state === "QUEUED" && workload.enforcement === "observe" && !workload.cancel_requested;
}

type Policy = LaunchRequest["policy"];

type Draft = {
  reservation: string;
  slots: string;
  /** 연 칸 그대로면 보내지 않는다 — 반올림해 보인 값으로 요청을 덮지 않게. */
  baseline: string;
};

const GiB_TEXT = /^\d+(?:\.\d+)?$/;

const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

export function QueuedPolicyEditor(props: {
  workload: WorkloadSummary | undefined;
  title: string;
  hostLabel: string | null;
}): JSX.Element | null {
  const { workload, title, hostLabel } = props;
  const { t } = useI18n();
  const controller = useController();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>({ reservation: "", slots: "", baseline: "" });
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  usePrePaintEffect(() => () => {
    // 적용 뒤 작업이 대기열에서 빠져 행이 사라져도 초점을 잃지 않는다(QueueCancelButton과 같은 규칙).
    const row = form.current?.closest(".queue-entry");
    if (row?.contains(document.activeElement)) row.closest<HTMLElement>(".queue-list")?.focus({ preventScroll: true });
  }, []);
  if (!canChangeQueuedPolicy(workload)) return null;

  const { reservation, slots } = draft;
  const reservationBytes = GiB_TEXT.test(reservation.trim()) ? Math.round(Number(reservation) * BYTES_PER_GIB) : NaN;
  const cpuSlots = /^\d+$/.test(slots.trim()) ? Number(slots) : NaN;
  const unchanged = `${reservation}|${slots}` === draft.baseline;
  const invalid = (): string | null => {
    if (!(reservationBytes >= MIN_RESERVATION_BYTES)) return t("launch.reservationMin", { minBytes: MIN_RESERVATION_BYTES });
    if (!Number.isSafeInteger(reservationBytes)) return t("hosts.resourceTooLarge");
    return validPlacementCpuSlots(cpuSlots) ? null : t("app.resources.cpuSlotsRange");
  };

  const apply = (): void => {
    const reason = invalid();
    setProblem(reason);
    if (reason !== null || pending || unchanged) return;
    setPending(true);
    const policy: Policy = {
      reservation_bytes: String(reservationBytes), cpu_slots: cpuSlots, enforcement: workload.enforcement,
      // 상한은 요약에 없다 — observe 작업은 실행 때도 상한을 걸지 않으므로 비워 보낸다.
      memory_max_bytes: null, cpu_max_cores: null, pids_max: null,
    };
    void controller.updateQueuedPolicy(workload.workload_id, policy, workloadHostId(workload)).then((applied) => {
      // 데몬이 호스트에 맞춰 줄였으면 그 값을 보인다 — 칸과 행이 같은 수를 말한다.
      if (!applied) return;
      const shown = String(bytesToGib(applied.reservation_bytes) ?? reservation);
      const count = String(applied.cpu_slots);
      setDraft({ reservation: shown, slots: count, baseline: `${shown}|${count}` });
    }).finally(() => setPending(false));
  };

  const actionLabel = t("queue.workloadAction", {
    title: [hostLabel, title].filter(Boolean).join(" · "), id: workload.workload_id, action: t("app.resources.change"),
  });
  return (
    <>
      <button type="button" aria-expanded={open} aria-label={actionLabel}
        onClick={() => {
          if (!open) {
            const shown = String(bytesToGib(workload.reservation_bytes) ?? "");
            const count = String(workload.cpu_slots);
            setDraft({ reservation: shown, slots: count, baseline: `${shown}|${count}` });
          }
          setProblem(null);
          setOpen(!open);
        }}>
        {t("app.resources.change")}
      </button>
      {open ? (
        <form ref={form} className="queue-policy" onSubmit={(event) => { event.preventDefault(); apply(); }}>
          <label>{t("hosts.resourceMemory")}
            <input type="text" inputMode="decimal" value={reservation} disabled={pending}
              onChange={(event) => { setDraft({ ...draft, reservation: event.target.value }); setProblem(null); }} />
          </label>
          <label>{t("hosts.resourceCpu")}
            <input type="text" inputMode="numeric" value={slots} disabled={pending}
              onChange={(event) => { setDraft({ ...draft, slots: event.target.value }); setProblem(null); }} />
          </label>
          <button type="submit" disabled={pending || unchanged}>{t("app.resources.apply")}</button>
          {problem !== null ? <span className="queue-policy-problem" role="alert">{problem}</span> : null}
        </form>
      ) : null}
    </>
  );
}
