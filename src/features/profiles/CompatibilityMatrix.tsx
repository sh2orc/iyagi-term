/**
 * 호환성 매트릭스 표 (I11): R1 기본 3플랫폼 행 + 현재 실행 행.
 * 지원 사유와 출처는 툴팁이나 표 안에서 확인한다.
 * 관리 실행 대화상자(접힘 영역)와 설정 섹션에서 함께 쓴다.
 */

import { memo, useId, useState } from "react";
import type { Capabilities } from "../../generated/Capabilities";
import { useI18n } from "../../i18n";
import { COMPAT_COLUMN_LABELS, buildCompatRows } from "./compatMatrix";
import { useCompatibilityColumns } from "./useCompatibilityColumns";
import "./compatibilityMatrix.css";

export interface CompatibilityMatrixProps {
  /** 현재 실행 capabilities(null이면 R1 문서 기본 행만). */
  capabilities?: Capabilities | null;
  /** 표 제목(기본: "플랫폼별 자원 적용 범위"). */
  title?: string;
}

export const CompatibilityMatrix = memo(function CompatibilityMatrix(
  props: CompatibilityMatrixProps,
): JSX.Element {
  const { t } = useI18n();
  const rows = buildCompatRows(props.capabilities ?? null);
  const title = props.title ?? t("compat.title");
  const hintId = useId();
  const tableId = useId();
  const [details, setDetails] = useState(false);
  const columns = useCompatibilityColumns();
  const { widths } = columns;
  // 테두리를 공유하므로 각 셀의 너비 합에 바깥쪽 반 테두리 두 개를 더한다.
  const tableWidth = widths?.reduce((sum, width) => sum + width, 1);
  return (
    <div className="compat-matrix" aria-label={title}>
      <div className="compat-column-tools">
        <span className="muted" id={hintId}>{t("managed.compatMatrix.hint")}</span>
        <button type="button" tabIndex={0} aria-expanded={details} aria-controls={tableId} onClick={() => setDetails(open => !open)}>
          {t("managed.compatMatrix.details")}
        </button>
        <button type="button" disabled={!columns.canReset} onClick={columns.reset}>
          {t("managed.compatMatrix.reset")}
        </button>
      </div>
      {columns.saveFailed && <p role="status">{t("managed.compatMatrix.saveFailed")}</p>}
      <div className="compat-table-scroll">
        <table id={tableId} className={widths ? "compat-sized" : undefined} style={{ width: tableWidth }}>
          <caption className="muted">{title}</caption>
          <thead>
            <tr ref={columns.row}>
              {["compat.platform", ...COMPAT_COLUMN_LABELS].map((labelKey, index) => (
                <th key={labelKey} scope="col" aria-label={t(labelKey)} style={{ width: widths?.[index] }}>
                  {t(labelKey)}
                  <span
                    {...columns.handle(index)}
                    className="compat-column-handle"
                    aria-label={t("managed.compatMatrix.width", { column: t(labelKey) })}
                    aria-describedby={hintId}
                  />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.platform}>
                <th scope="row">{row.platform}</th>
                {row.cells.map((c, i) => {
                  const sourceText = t("compat.source", { source: t(c.source) });
                  const description = [c.reason, sourceText].filter(Boolean).join(" — ");
                  return (
                    <td
                      key={i}
                      className={`compat-cell compat-${c.support}`}
                      title={details ? undefined : description}
                    >
                      {c.text}
                      {details && <div className="muted">{description}</div>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/* 같은 안내는 한 번만 — Mac에서는 macOS 기본 행과 현재 실행 행이 같은 문장을 낸다. */}
      {[...new Set(rows.map((row) => row.notice).filter((notice): notice is string => notice !== null))].map((notice) => (
        <p key={notice} className="workload-notice" role="note">
          {notice}
        </p>
      ))}
    </div>
  );
});
