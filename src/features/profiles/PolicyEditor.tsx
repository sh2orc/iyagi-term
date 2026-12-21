/**
 * 자원 정책 편집기 (03 §3·§8, 04 §1): enforcement 세그먼트(관측만/
 * 가능하면 적용/필수) + 현재 실행 capability 현실 표시 + 예약(GiB
 * stepper, 최소 256 MiB) + cpu_slots + 상한 3종("안전장치 (강제 아님)").
 *
 * snapshot.capabilities가 있으면 require/prefer에서 어떤 상한이
 * 미지원/권한 필요인지 이유와 함께 보여 준다. 게이트 판정은
 * ManagedRunDialog가 capabilityGate로 수행한다(버튼 비활성화).
 */

import { memo } from "react";
import type { Capabilities } from "../../generated/Capabilities";
import { useI18n } from "../../i18n";
import {
  CAPS_SECTION_LABEL,
  CAPS_SECTION_NOTE,
  ENFORCEMENT_OPTIONS,
  LIMIT_LABELS,
  limitRealities,
} from "./capabilityUi";
import { MIN_RESERVATION_GIB, draftToNumericPolicy, type PolicyDraft } from "./policyDraft";
import { formatGiB } from "../monitor/format";

export interface PolicyEditorProps {
  draft: PolicyDraft;
  onChange: (patch: Partial<PolicyDraft>) => void;
  capabilities: Capabilities | null;
  idPrefix: string;
}

/** 메모리 상한의 바닥·끝(GiB). 끝은 바이트로 바꿨을 때 u64를 넘지 않는 가장 큰 값이다. */
const MEMORY_CAP_MIN_GIB = 0.01;
const MEMORY_CAP_MAX_GIB = 2 ** 34 - 1;

/**
 * 메모리 상한의 −/+ 단추와 화살표 키 한 칸 — 칸이 보이는 정밀도(소수 둘째 자리)의 0.01 GiB. 어떤 값이든 입력할 수 있게
 * 눈금은 `step="any"`로 두었기에 브라우저는 1 GiB씩 움직인다. 그래서 화살표 키는 여기서 바꾸고, 같은 자리의 네이티브 ▲▼은
 * profiles.css가 가린다. 바닥·끝을 넘지 않는다.
 */
export function stepMemoryCap(current: number | null, direction: 1 | -1): number {
  const ticks = Math.round((current ?? 0) * 100) + direction;
  return Math.min(Math.round(MEMORY_CAP_MAX_GIB * 100), Math.max(1, ticks)) / 100;
}

export const PolicyEditor = memo(function PolicyEditor(props: PolicyEditorProps): JSX.Element {
  const { draft, onChange, capabilities, idPrefix } = props;
  const { t } = useI18n();

  const stepReservation = (delta: number): void => {
    const next = Math.round((draft.reservationGiB + delta) * 100) / 100;
    onChange({ reservationGiB: Math.max(MIN_RESERVATION_GIB, next) });
  };

  const realities = capabilities ? limitRealities(draftToNumericPolicy(draft), capabilities) : null;

  return (
    <div className="policy-editor">
      <fieldset className="enforcement-segment">
        <legend>{t("policy.legend")}</legend>
        {ENFORCEMENT_OPTIONS.map((option) => (
          <label key={option.value} className={draft.enforcement === option.value ? "selected" : undefined}>
            <input
              type="radio"
              name={`${idPrefix}-enforcement`}
              aria-describedby={`${idPrefix}-enforcement-${option.value}-hint`}
              value={option.value}
              checked={draft.enforcement === option.value}
              onChange={() => onChange({ enforcement: option.value })}
            />
            {option.label}
            <span className="muted enforcement-hint" title={option.hint} aria-hidden="true">
              ?
            </span>
          </label>
        ))}
      </fieldset>
      {ENFORCEMENT_OPTIONS.map((option) => (
        <p
          key={option.value}
          id={`${idPrefix}-enforcement-${option.value}-hint`}
          className="muted"
          hidden={draft.enforcement !== option.value}
        >
          {option.hint}
        </p>
      ))}

      {realities ? (
        <ul className="capability-reality" aria-label={t("caps.realities.aria")}>
          {realities.map((reality) => (
            <li key={reality.key} className={`limit-${reality.support}`}>
              <span title={reality.reason ?? undefined}>
                {reality.label}: {reality.supportText}
                {reality.requested && reality.support !== "supported" ? t("caps.realities.requestedSuffix") : ""}
              </span>
              {reality.notice ? <div className="workload-notice">{reality.notice}</div> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">{t("caps.realities.loading")}</p>
      )}

      <div className="policy-numbers">
        {/* for 없이 감싸면 첫 단추("−")가 라벨 대상이 되어, 라벨 글자만 눌러도 예약이 줄었다. */}
        <label htmlFor={`${idPrefix}-reservation`}>
          {t("policy.reservation")}
          <span className="stepper">
            <button type="button" aria-label={t("policy.reservation.decrease")} onClick={() => stepReservation(-0.25)}>
              −
            </button>
            <input
              id={`${idPrefix}-reservation`}
              type="number"
              min={MIN_RESERVATION_GIB}
              step={0.25}
              value={draft.reservationGiB}
              onChange={(e) => onChange({ reservationGiB: Number(e.target.value) })}
              aria-label={t("policy.reservation.aria")}
            />
            <button type="button" aria-label={t("policy.reservation.increase")} onClick={() => stepReservation(0.25)}>
              +
            </button>
          </span>
          <span className="muted">
            {t("policy.reservation.note", { value: formatGiB(Math.round(draft.reservationGiB * 1024 ** 3)) })}
          </span>
        </label>
        <label>
          cpu_slots
          <input
            type="number"
            min={1}
            max={1024}
            step={1}
            value={draft.cpuSlots}
            onChange={(e) => onChange({ cpuSlots: Number(e.target.value) })}
          />
        </label>
      </div>

      <fieldset className="caps-editor">
        <legend>{t(CAPS_SECTION_LABEL)}</legend>
        <p className="muted">{t(CAPS_SECTION_NOTE)}</p>
        {/* for 없이 감싸면 첫 단추("−")가 라벨 대상이 되어, 라벨 글자만 눌러도 값이 줄어든다(예약 칸과 같다). */}
        <label htmlFor={`${idPrefix}-memory-max`}>
          {t("policy.memoryMax")}
          <span className="stepper">
            <button
              type="button"
              aria-label={`${LIMIT_LABELS.memory_max_bytes} −`}
              onClick={() => onChange({ memoryMaxGiB: stepMemoryCap(draft.memoryMaxGiB, -1) })}
            >
              −
            </button>
            <input
              id={`${idPrefix}-memory-max`}
              aria-label={t("policy.memoryMax")}
              type="number"
              // 데몬은 0만 거절한다(launch.rs LaunchPolicy::validate). 바닥은 이 칸이 소수 둘째 자리까지 보여 그 아래가 0으로
              // 되돌아오는 값이자 Linux가 적용하는 한 페이지(4–64 KiB)보다 큰 값이다. 눈금은 없다 — 0.25 간격이면 0.3·1.2 GiB를
              // 브라우저가 막았다. 눈금이 없으면 브라우저는 1 GiB씩 움직이므로 화살표 키와 −/+ 단추는 stepMemoryCap으로 0.01씩 움직인다.
              min={MEMORY_CAP_MIN_GIB}
              step="any"
              max={MEMORY_CAP_MAX_GIB}
              value={draft.memoryMaxGiB ?? ""}
              placeholder={t("policy.unsetPlaceholder")}
              onChange={(e) => onChange({ memoryMaxGiB: e.target.value === "" ? null : Number(e.target.value) })}
              onKeyDown={(event) => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                event.preventDefault();
                onChange({ memoryMaxGiB: stepMemoryCap(draft.memoryMaxGiB, event.key === "ArrowUp" ? 1 : -1) });
              }}
            />
            <button
              type="button"
              aria-label={`${LIMIT_LABELS.memory_max_bytes} +`}
              onClick={() => onChange({ memoryMaxGiB: stepMemoryCap(draft.memoryMaxGiB, 1) })}
            >
              +
            </button>
          </span>
        </label>
        <label>
          {t("policy.cpuMax")}
          <input
            type="number"
            // 바닥 0.01은 Linux cgroup의 최소 할당량(100 ms 주기에 1 ms)이다 — 데몬은 0만 거절한다.
            min={0.01}
            max={1024}
            // 단계는 min부터 센다 — step 0.5면 0.1·0.6·1.1…만 맞는 값이라 2코어를 넣으면 브라우저가 저장·실행을 막았다.
            // 데몬은 (0, 1024]의 어떤 값이든 받는다. 화살표 키는 1코어씩 움직인다.
            step="any"
            value={draft.cpuMaxCores ?? ""}
            placeholder={t("policy.unsetPlaceholder")}
            onChange={(e) => onChange({ cpuMaxCores: e.target.value === "" ? null : Number(e.target.value) })}
          />
        </label>
        <label>
          {t("policy.pidsMax")}
          <input
            type="number"
            min={1}
            max={0xffff_ffff}
            step={1}
            value={draft.pidsMax ?? ""}
            placeholder={t("policy.unsetPlaceholder")}
            onChange={(e) => onChange({ pidsMax: e.target.value === "" ? null : Number(e.target.value) })}
          />
        </label>
      </fieldset>
    </div>
  );
});
