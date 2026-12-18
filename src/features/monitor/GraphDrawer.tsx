/**
 * GraphDrawer (04-ui.md §1·§11): monitor 클릭 시 5분 그래프 + 출처/품질.
 * 300-sample 고정 ring(graphRing.ts) — store 밖에 있다.
 */

import { memo, useEffect, useId, useMemo, useState } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { resourceHistory, type GraphMetricKey } from "./graphRing";
import { formatBytesPerSec, formatCores, formatGiB, UNAVAILABLE } from "./format";
import { formatDiskFree } from "./journalDisk";

const ORDER: GraphMetricKey[] = ["cpuCores", "ramUsedGiB", "netRxBytesPerSec", "netTxBytesPerSec", "diskFreeGiB"];
const CHART_WIDTH = 100;

export function GraphDrawer(): JSX.Element | null {
  const open = useWorkbenchStore((s) => s.graphDrawerOpen);
  return open ? <OpenGraphDrawer /> : null;
}

function readGraphs() {
  const metrics = resourceHistory.metrics();
  // 장치 교체로 짧아진 기록은 앞을 비워 다른 그래프와 같은 시간축에 맞춘다.
  const length = Math.max(...ORDER.map(key => resourceHistory.rings[key].length));
  return ORDER.map((key) => {
    const values = resourceHistory.rings[key].toArray();
    if (values.length < length) values.unshift(...Array(length - values.length).fill(null));
    return { key, meta: metrics?.[key], values };
  });
}

function OpenGraphDrawer(): JSX.Element {
  const { t } = useI18n();
  function waitingLabel(key: GraphMetricKey): string {
    switch (key) {
      case "cpuCores": return t("monitor.graph.cpu");
      case "ramUsedGiB": return t("monitor.graph.ram");
      case "netRxBytesPerSec": return "NET ↓ (B/s)";
      case "netTxBytesPerSec": return "NET ↑ (B/s)";
      case "diskFreeGiB": return t("monitor.graph.diskFree");
    }
  }
  const setOpen = useWorkbenchStore((s) => s.setGraphDrawer);
  const [live, setLive] = useState(true);
  const [graphs, setGraphs] = useState(readGraphs);
  const emptyStatusId = useId();
  // readGraphs가 모든 지표의 길이를 맞추므로 표본 수가 바뀔 때만 시간축을 계산한다.
  const length = graphs[0].values.length;
  // 같은 시각의 지표는 한 표본으로 세고, 시간축에 삽입된 측정 공백은 제외한다.
  const samples = useMemo(() => {
    let count = 0;
    for (let i = 0; i < length; i++) {
      if (graphs.some(graph => graph.values[i] !== null)) count++;
    }
    return count;
  }, [graphs, length]);
  const xPositions = useMemo(() => Array.from({ length }, (_, i) =>
    (i / Math.max(length - 1, 1) * CHART_WIDTH).toFixed(2)), [length]);

  useEffect(() => {
    if (!live) return;
    const refresh = () => setGraphs(readGraphs());
    let sub: { dispose(): void } | null = null;
    const visibilityChanged = () => {
      if (document.hidden) {
        sub?.dispose();
        sub = null;
      } else if (sub === null) {
        sub = resourceHistory.subscribe(refresh);
        // 새 표본과 디스크 교체는 지표 메타데이터를 갱신한다. 구독 전후가 같으면 이미 읽은 그래프를 유지한다.
        setGraphs(previous => {
          const metrics = resourceHistory.metrics();
          return previous.every(graph => graph.meta === metrics?.[graph.key]) ? previous : readGraphs();
        });
      }
    };
    visibilityChanged();
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      sub?.dispose();
    };
  }, [live]);

  return (
    <aside className="graph-drawer" aria-label={t("monitor.graph.aria")}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.repeat ||
            event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
            event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        setOpen(false);
      }}>
      <header className="drawer-header">
        <span>{t("monitor.graph.header", { samples })}</span>
        <label>
          <input type="checkbox" tabIndex={0} checked={live} onChange={(event) => setLive(event.currentTarget.checked)} />
          {t("monitor.graph.liveUpdates")}
        </label>
        <button type="button" tabIndex={0} aria-label={t("monitor.graph.close")} aria-keyshortcuts="Escape" onClick={() => setOpen(false)}>
          ×
        </button>
      </header>
      {length === 0 && (
        <div id={emptyStatusId} role="status">
          {t(live ? "monitor.graph.awaitingSamples" : "monitor.graph.pausedEmpty")}
        </div>
      )}
      <div className="graph-grid" role="group" aria-label={t("monitor.graph.scrollArea")}
        aria-describedby={length === 0 ? emptyStatusId : undefined} tabIndex={0}>
        {graphs.map(({ key, meta, values }) => (
          <figure key={key} className="graph-cell">
            <figcaption aria-live="polite" aria-atomic="true">
              {meta?.label ?? waitingLabel(key)}
              {meta && (
                <span className="graph-source" title={meta.unavailableReason ?? meta.source ?? undefined}>
                  {meta.unavailableReason
                    ? `${UNAVAILABLE} — ${meta.unavailableReason}`
                    : `${meta.source} · ${meta.quality}`}
                </span>
              )}
            </figcaption>
            <MetricChart metric={key} label={meta?.label ?? waitingLabel(key)} values={values} xPositions={xPositions} scaleMax={meta?.scaleMax ?? null} />
          </figure>
        ))}
      </div>
    </aside>
  );
}

function formatGraphValue(metric: GraphMetricKey, value: number | null, total = false): string {
  if (metric === "cpuCores") return formatCores(value);
  if (metric === "diskFreeGiB" && !total) return formatDiskFree(value === null ? null : value * 1024 ** 3);
  if (metric === "ramUsedGiB" || metric === "diskFreeGiB") return formatGiB(value === null ? null : value * 1024 ** 3);
  return formatBytesPerSec(value);
}

const MetricChart = memo(function MetricChart({ metric, label, values, xPositions, scaleMax }: {
  metric: GraphMetricKey;
  label: string;
  values: Array<number | null>;
  xPositions: readonly string[];
  scaleMax: number | null;
}): JSX.Element {
  const { t } = useI18n();
  const summaryId = useId();
  const numeric = values.filter((v): v is number => v !== null);
  if (numeric.length === 0) {
    return <div className="sparkline sparkline-empty">{UNAVAILABLE}</div>;
  }
  const peak = Math.max(...numeric);
  const current = values[values.length - 1];
  const previous = values[values.length - 2];
  const direction = current == null || previous == null ? undefined
    : t(current > previous ? "monitor.graph.rising" : current < previous ? "monitor.graph.falling" : "monitor.graph.steady");
  // 전체 용량이 있으면 그것을 위끝으로 — 최고값 기준이면 한가한 CPU도 선이 늘 맨 위에 붙어 꽉 찬 것처럼 보였다.
  const span = Math.max(scaleMax ?? 0, peak, 0.000001);
  const height = 28;
  let d = "";
  values.forEach((v, i) => {
    if (v === null) return;
    const y = height - (v / span) * height;
    const point = `${xPositions[i]},${y.toFixed(2)}`;
    d += i === 0 || values[i - 1] === null ? `M${point}h0` : `L${point}`;
  });
  return (
    <>
      <svg className="sparkline" viewBox={`0 0 ${CHART_WIDTH} ${height}`} preserveAspectRatio="none"
        role={direction ? "img" : undefined} aria-label={direction ? `${label} · ${direction}` : undefined}
        aria-describedby={direction ? summaryId : undefined} aria-hidden={direction ? undefined : true}>
        <path d={d} fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <small id={summaryId}>{t(metric === "diskFreeGiB" ? "monitor.graph.currentLow" : "monitor.graph.currentHigh", {
        current: formatGraphValue(metric, current),
        extreme: formatGraphValue(metric, metric === "diskFreeGiB" ? Math.min(...numeric) : peak),
      })}{scaleMax !== null ? ` · ${t("monitor.graph.total", { total: formatGraphValue(metric, scaleMax, true) })}` : null}</small>
    </>
  );
});
