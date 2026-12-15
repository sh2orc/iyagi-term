/**
 * GraphDrawer (04-ui.md §1·§11): monitor 클릭 시 5분 그래프 + 출처/품질.
 * 300-sample 고정 ring(graphRing.ts) — store 밖에 있다.
 */

import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { GRAPH_SAMPLES, resourceHistory, type GraphMetricKey } from "./graphRing";
import { formatBytesPerSec, formatCores, formatGiB, UNAVAILABLE } from "./format";

const ORDER: GraphMetricKey[] = ["cpuCores", "ramUsedGiB", "netRxBytesPerSec", "netTxBytesPerSec", "diskFreeGiB"];

export function GraphDrawer(): JSX.Element | null {
  const open = useWorkbenchStore((s) => s.graphDrawerOpen);
  return open ? <OpenGraphDrawer /> : null;
}

function readGraphs() {
  const metrics = resourceHistory.metrics();
  return ORDER.map((key) => ({ key, meta: metrics?.[key], values: resourceHistory.rings[key].toArray() }));
}

function OpenGraphDrawer(): JSX.Element {
  const { t } = useI18n();
  const setOpen = useWorkbenchStore((s) => s.setGraphDrawer);
  const [live, setLive] = useState(true);
  const [graphs, setGraphs] = useState(readGraphs);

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
        refresh();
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
    <aside className="graph-drawer" aria-label={t("monitor.graph.aria")}>
      <header className="drawer-header">
        <span>{t("monitor.graph.header", { samples: GRAPH_SAMPLES })}</span>
        <label>
          <input type="checkbox" checked={live} onChange={(event) => setLive(event.currentTarget.checked)} />
          {t("monitor.graph.liveUpdates")}
        </label>
        <button type="button" aria-label={t("monitor.graph.close")} onClick={() => setOpen(false)}>
          ×
        </button>
      </header>
      <div className="graph-grid" tabIndex={0}>
        {graphs.map(({ key, meta, values }) => (
          <figure key={key} className="graph-cell">
            <figcaption>
              {meta?.label ?? key}
              <span className="graph-source" title={meta?.unavailableReason ?? meta?.source ?? undefined}>
                {meta
                  ? meta.unavailableReason
                    ? `${UNAVAILABLE} — ${meta.unavailableReason}`
                    : `${meta.source} · ${meta.quality}`
                  : t("monitor.graph.awaitingSamples")}
              </span>
            </figcaption>
            <MetricChart metric={key} values={values} scaleMax={meta?.scaleMax ?? null} />
          </figure>
        ))}
      </div>
    </aside>
  );
}

function formatGraphValue(metric: GraphMetricKey, value: number | null): string {
  if (metric === "cpuCores") return formatCores(value);
  if (metric === "ramUsedGiB" || metric === "diskFreeGiB") return formatGiB(value === null ? null : value * 1024 ** 3);
  return formatBytesPerSec(value);
}

function MetricChart({ metric, values, scaleMax }: { metric: GraphMetricKey; values: Array<number | null>; scaleMax: number | null }): JSX.Element {
  const { t } = useI18n();
  const numeric = values.filter((v): v is number => v !== null);
  if (numeric.length === 0) {
    return <div className="sparkline sparkline-empty">{UNAVAILABLE}</div>;
  }
  const peak = Math.max(...numeric);
  // 전체 용량이 있으면 그것을 위끝으로 — 최고값 기준이면 한가한 CPU도 선이 늘 맨 위에 붙어 꽉 찬 것처럼 보였다.
  const span = Math.max(scaleMax ?? 0, peak, 0.000001);
  const width = 100;
  const height = 28;
  let d = "";
  values.forEach((v, i) => {
    const x = (i / Math.max(values.length - 1, 1)) * width;
    if (v === null) return;
    const y = height - (v / span) * height;
    const point = `${x.toFixed(2)},${y.toFixed(2)}`;
    d += i === 0 || values[i - 1] === null ? `M${point}h0` : `L${point}`;
  });
  return (
    <>
      <svg className="sparkline" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
        <path d={d} fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <small>{t(metric === "diskFreeGiB" ? "monitor.graph.currentLow" : "monitor.graph.currentHigh", {
        current: formatGraphValue(metric, values[values.length - 1]),
        extreme: formatGraphValue(metric, metric === "diskFreeGiB" ? Math.min(...numeric) : peak),
      })}{scaleMax !== null ? ` · ${t("monitor.graph.total", { total: formatGraphValue(metric, scaleMax) })}` : null}</small>
    </>
  );
}
