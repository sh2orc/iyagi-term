/**
 * ResourceStrip (04-ui.md §1): 하단 28px 상태바.
 * `CPU x.y / N cores | RAM a / b GiB · 압력 보통 | Disk R/W … | NET ↓ ↑`
 * 측정 불가는 "—" + 이유 tooltip(U15). host와 workload 메모리는 절대 합산하지
 * 않는다. 클릭하면 5분 그래프 drawer가 열린다.
 */

import { memo, useContext, useId, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { useI18n } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import { useSurfaceFocus } from "../../app/focusTerminal";
import type { HostSample } from "../../generated/HostSample";
import type { Metric } from "../../generated/Metric";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { queueWaitText } from "./statusStrings";
import {
  displayMetric,
  formatCoreNumber,
  formatGiB,
  metricNumber,
  parseU64,
  pressureText,
  UNAVAILABLE,
} from "./format";
import { usedPhysicalMemory } from "./headroom";
import { queueWaitContext } from "./queueContext";
import { RESOURCE_STRIP_PX } from "../terminal/splitTree";
import { SubscriptionUsageIndicator } from "../subscriptions/SubscriptionUsageIndicator";
import { useTerminalActivity } from "../terminal/activity";
import { summarizeAgents } from "./agentSummary";
import { heavyTasks } from "./heavyTasks";
import { journalDisk } from "./journalDisk";
import { networkTotal } from "./networkTotal";
import "./resourceStrip.css";

/** buildSegments/emptySegments로 넘기는 번역 함수(useI18n().t와 동일 형태). */
type TFunc = (key: string, params?: Record<string, string | number>) => string;

/**
 * 디스크 여유 하한 — 데몬 `retention.rs`의 `DISK_HEADROOM_FLOOR_BYTES`와 같은 값이다(값이
 * 바뀌면 함께 고친다). 이 아래로 떨어지면 데몬이 비상 정리를 시작하고, 곧 저널 쓰기와 새
 * 터미널 시작이 실패한다. 사용률 80% 강조(.strip-segment-high)는 큰 디스크에서는 수십 GiB가
 * 남아도 늘 켜져 있어 이 신호를 대신할 수 없다 — 그래서 절대 여유로 따로 알린다.
 */
export const DISK_HEADROOM_FLOOR_BYTES = 2 * 1024 ** 3;

export const ResourceStrip = memo(function ResourceStrip(): JSX.Element {
  const { t } = useI18n();
  const host = useWorkbenchStore((s) => s.host);
  const journalMount = useWorkbenchStore((s) => s.journalDiskMount);
  const running = useWorkbenchStore((s) => s.workloads.filter((w) => w.mode === "managed" && (w.state === "RUNNING" || w.state === "STARTING")).length);
  const queued = useWorkbenchStore((s) => s.queue.length);
  // 터미널마다 감지한 에이전트 — 관리 실행이 아니어도(직접 친 claude·codex) 센다. 표시줄이
  // panes에서 읽는 것은 이것뿐이다: 제목(스피너 프레임)·자원 표본으로 panes가 바뀌어도 감지가
  // 같으면 다시 그리지 않는다 — 원시값만 남긴 요약을 useShallow로 구독한다.
  const activeSessions = useTerminalActivity((s) => s.sessions);
  const agents = useWorkbenchStore(useShallow((s) => agentSummaryView(Object.values(s.panes), activeSessions)));
  // 08-pressure-relief §2: 지금 양보 중인 세션 수. CPU 세그먼트에 붙여
  // "압력 때문에 무엇이 일어나고 있는지"를 압력 문구 옆에서 바로 읽게 한다.
  const yielded = useWorkbenchStore(
    (s) => s.workloads.filter((w) => w.relief?.kind === "YIELDED").length,
  );
  // 08-pressure-relief §5: 가드가 일시정지한 작업 수. 정지된 백그라운드 탭은
  // 활동 점이 꺼져 조용한 셸과 구분되지 않는다 — 이 배지가 유일한 상시 단서다.
  const suspended = useWorkbenchStore(
    (s) => s.workloads.filter((w) => w.guard?.kind === "SUSPENDED").length,
  );
  // 이 컴퓨터의 터미널에서 도는 빌드·시험 — 이름만 이은 글자라 표본마다 다시 그리지 않는다.
  const heavy = useWorkbenchStore((s) => heavyTasks(s.workloads).join(", "));
  // 대기 사유 상시 노출(W3-3): 그래프가 아니라 이 한 줄이 사용자가 자원
  // 관리를 체감하는 자리다 — QueueDrawer를 열지 않아도 이유가 보인다.
  const waitReason = useWorkbenchStore((s) => {
    if (s.queue.length === 0) return null;
    const entry = s.queue[0];
    return queueWaitText(entry.wait_reason, queueWaitContext(entry, s.workloads, s.host, s.remoteHostSamples));
  });
  const setGraphDrawer = useWorkbenchStore((s) => s.setGraphDrawer);
  const toggleQueueDrawer = useWorkbenchStore((s) => s.toggleQueueDrawer);
  const graphDrawerOpen = useWorkbenchStore((s) => s.graphDrawerOpen);
  const queueDrawerOpen = useWorkbenchStore((s) => s.queueDrawerOpen);
  // 표시줄 단추도 벨·상단 바 토글과 같은 규칙이다 — 마우스로 눌러도 초점을 가져가지 않아,
  // 패널을 켜 둔 채 터미널에서 계속 일한다. 패널이 닫혀 초점이 사라지면(안의 "×")
  // 키보드로 연 경우 이 단추로, 아니면 터미널로 돌려준다.
  // 컨트롤러는 시험(SSR·단독 렌더)에서 없을 수 있다 — 그때는 초점을 단추로만 돌려준다.
  const controller = useContext(ControllerContext);
  const graphButton = useRef<HTMLButtonElement>(null);
  const queueButton = useRef<HTMLButtonElement>(null);
  const queueDescriptionId = useId();
  useSurfaceFocus(graphDrawerOpen, controller, graphButton);
  useSurfaceFocus(queueDrawerOpen, controller, queueButton);

  const segments = host ? buildSegments(host, t, journalMount, yielded) : emptySegments(t);
  // 고정 aria-label이 버튼 안의 상태를 가리므로 같은 요약을 접근성 설명으로 연결한다.
  const agentCount = `AI ${agents.total}`;
  const queueSummary = [
    agents.total === 0 ? t("monitor.strip.noAgents") : `${agentCount} (${agents.label})`,
    agents.working > 0 ? t("monitor.strip.agentsWorking", { n: agents.working }) : null,
    agents.waiting > 0 ? t("monitor.strip.agentsWaiting", { n: agents.waiting }) : null,
    suspended > 0 ? t("monitor.strip.suspended", { n: suspended }) : null,
    heavy ? t("monitor.strip.heavy", { tasks: heavy }) : null,
    running + queued > 0 ? t("monitor.strip.managed", { running, queued }) : null,
    waitReason,
  ].filter((part): part is string => Boolean(part)).join(" · ");

  return (
    <footer className="resource-strip" style={{ height: RESOURCE_STRIP_PX }} role="contentinfo">
      <button
        ref={graphButton}
        type="button"
        className="strip-metrics"
        aria-label={t("monitor.strip.openGraph")}
        // 옆의 대기열 단추·앱 메뉴처럼 다시 누르면 닫는다 — 예전에는 열기만 해서 패널의 작은 "×"로만 닫혔다.
        onClick={() => setGraphDrawer(!graphDrawerOpen)}
        onMouseDown={(event) => event.preventDefault()}
      >
        {segments.map((seg) => (
          <span
            key={seg.label}
            className={`strip-segment${seg.utilization !== null && seg.utilization !== undefined && seg.utilization >= 0.8 ? " strip-segment-high" : ""}${seg.critical ? " strip-segment-critical" : ""}${seg.quietExtra ? " strip-segment-quiet" : ""}`}
            title={seg.title}
          >
            <span className="strip-label">{seg.label}</span> {seg.text}
            {seg.extra ? <span className="strip-extra"> {seg.extra}</span> : null}
          </span>
        ))}
      </button>
      <SubscriptionUsageIndicator />
      <button
        ref={queueButton}
        type="button"
        className="strip-managed"
        aria-label={t("monitor.strip.openQueue")}
        aria-describedby={queueDescriptionId}
        aria-expanded={queueDrawerOpen}
        title={`${queueSummary}\n${t("monitor.strip.agentsTitle")}`}
        onClick={() => toggleQueueDrawer()}
        onMouseDown={(event) => event.preventDefault()}
      >
        <span className={agents.total === 0 ? "strip-agents-none" : undefined}>{agentCount}</span>
        {agents.working > 0 ? <span className="strip-agents-working">▶{agents.working}</span> : null}
        {agents.waiting > 0 ? <span className="strip-agents-waiting">!{agents.waiting}</span> : null}
        {suspended > 0 ? (
          <span className="strip-suspended" title={t("monitor.strip.suspendedTitle", { n: suspended })}>
            {" · "}
            {t("monitor.strip.suspended", { n: suspended })}
          </span>
        ) : null}
        {heavy ? <span title={t("monitor.strip.heavyTitle")}> · {t("monitor.strip.heavy", { tasks: heavy })}</span> : null}
        {/* 관리 실행은 쓸 때만 보인다 — 늘 "0 실행 · 0 대기"면 읽을 것이 없다. */}
        {running + queued > 0 ? <span> · {t("monitor.strip.managed", { running, queued })}</span> : null}
        {waitReason ? <span className="strip-wait-reason"> · {waitReason}</span> : null}
      </button>
      <span id={queueDescriptionId} hidden>{queueSummary}</span>
    </footer>
  );
});

/**
 * 표시줄이 그리는 요약 값 — 종류별 "이름 수"를 이은 글자와 세 수. 모두 원시값이라 감지가
 * 같으면 useShallow가 같은 객체를 돌려준다.
 */
function agentSummaryView(
  panes: PaneMeta[],
  activeSessions: ReadonlySet<string>,
): { label: string; total: number; working: number; waiting: number } {
  const { kinds, ...counts } = summarizeAgents(panes, activeSessions);
  return { ...counts, label: kinds.map((kind) => `${kind.name} ${kind.count}`).join(" · ") };
}

interface StripSegment {
  label: string;
  text: string;
  extra?: string;
  title?: string;
  utilization?: number | null;
  /** 지금 행동이 필요한 상태다 — 80% 강조와 구분되는 위험색으로 보인다. */
  critical?: boolean;
  /** 덧붙인 글이 평상시 문구(압력 보통)라 좁은 창에서 먼저 뺀다(resourceStrip.css). */
  quietExtra?: boolean;
}

function buildSegments(host: HostSample, t: TFunc, journalMount: string | null, yielded = 0): StripSegment[] {
  const cpu = displayMetric(host.cpu_cores_used, (v) => formatCoreNumber(v));
  const total = metricNumber(host.physical_total_bytes);
  const ramUsed = usedPhysicalMemory(host);
  const ram = displayMetric(ramUsed, formatGiB);

  const net = networkTotal(host.interfaces);
  const absent = absentMetric<number>(t("monitor.strip.noNetInterface"));
  const netRx = displayMetric(net ? net.rx : absent, (v) => formatRate(v));
  const netTx = displayMetric(net ? net.tx : absent, (v) => formatRate(v));

  const disk = journalDisk(host.disks, journalMount);
  const diskFreeBytes = disk ? metricNumber(disk.free_bytes) : null;
  const diskFree = disk ? displayMetric(disk.free_bytes, (v) => formatGiB(parseU64(v) ?? null)) : unavailable(t("monitor.strip.noDisk"));
  // 여유가 하한 아래다 — 기록 저장·터미널 시작이 실패하기 전에 보이게 한다. 데몬은 이 상태를
  // 로그에만 남기므로, 앞서 화면의 유일한 단서는 실패 뒤의 toast였다.
  const diskLow = diskFreeBytes !== null && diskFreeBytes < DISK_HEADROOM_FLOOR_BYTES;

  return [
    {
      label: "CPU",
      text: `${cpu.text} / ${t("monitor.unit.cores", { value: host.logical_cpu_count })}`,
      // RAM과 같은 자리·같은 문구로 CPU 압력(데몬 히스테리시스 판정)을 붙인다.
      // 값 자체가 아니라 판정이므로 근거는 tooltip 한 줄로만 설명한다.
      // 양보가 걸려 있으면 그 수를 같은 자리에 잇는다(08 §2).
      extra:
        t("monitor.strip.pressure", { level: pressureText(host.cpu_pressure ?? "NORMAL") }) +
        (yielded > 0 ? ` ${t("monitor.strip.yielded", { count: yielded })}` : ""),
      quietExtra: (host.cpu_pressure ?? "NORMAL") === "NORMAL" && yielded === 0,
      title: `${cpu.unavailableReason ?? `${cpu.source} · ${cpu.quality}`} · ${t("monitor.strip.cpuPressureBasis")}`,
      utilization: usageRatio(metricNumber(host.cpu_cores_used), host.logical_cpu_count),
    },
    {
      label: "RAM",
      text: `${ram.text} / ${formatGiB(total)}`,
      extra: t("monitor.strip.pressure", { level: pressureText(host.pressure) }),
      quietExtra: host.pressure === "NORMAL",
      title: ram.unavailableReason ?? t("monitor.strip.ramBasis", { source: ram.source }),
      utilization: usageRatio(ramUsed.value, total),
    },
    {
      // HostSample 계약에 호스트 단위 디스크 속도가 없다 — "—"와 이유 tooltip.
      label: "Disk",
      text: t("monitor.strip.disk", { rw: UNAVAILABLE, free: diskFree.text }),
      extra: diskLow ? t("monitor.strip.diskLow") : undefined,
      critical: diskLow,
      title: diskLow
        ? t("monitor.strip.diskLowDetail", { floor: formatGiB(DISK_HEADROOM_FLOOR_BYTES), free: formatGiB(diskFreeBytes) })
        : diskFree.unavailableReason ?? t("monitor.strip.noDiskRate"),
      utilization: disk ? usedCapacityRatio(metricNumber(disk.free_bytes), metricNumber(disk.capacity_bytes)) : null,
    },
    {
      label: "NET",
      text: `↓ ${netRx.text} ↑ ${netTx.text}`,
      extra: net?.label ? `· ${net.label}` : "",
      title: netRx.unavailableReason ?? netTx.unavailableReason ?? `${netRx.source} · ${netRx.quality}`,
    },
  ].map((segment) => ({
    ...segment,
    title: segment.utilization !== null && segment.utilization !== undefined
      ? `${t(segment.label === "Disk" ? "monitor.strip.diskUtilization" : "monitor.strip.utilization", { percent: Math.round(segment.utilization * 1000) / 10 })} · ${segment.title}`
      : segment.title,
  }));
}

function usageRatio(used: number | null, total: number | null): number | null {
  if (used === null || total === null || !Number.isFinite(total) || total <= 0 || used < 0 || used > total) return null;
  return used / total;
}

function usedCapacityRatio(free: number | null, total: number | null): number | null {
  return usageRatio(free !== null && total !== null ? total - free : null, total);
}

function emptySegments(t: TFunc): StripSegment[] {
  return [
    { label: "CPU", text: UNAVAILABLE, title: t("monitor.strip.awaitingSample") },
    { label: "RAM", text: UNAVAILABLE, title: t("monitor.strip.awaitingSample") },
    { label: "Disk", text: UNAVAILABLE, title: t("monitor.strip.awaitingSample") },
    { label: "NET", text: UNAVAILABLE, title: t("monitor.strip.awaitingSample") },
  ];
}

function unavailable(reason: string): { text: string; unavailableReason: string | null; source: string; quality: string | null } {
  return { text: UNAVAILABLE, unavailableReason: reason, source: "—", quality: null };
}

function absentMetric<T>(reason: string): Metric<T> {
  return { value: null, source: "monitor", quality: "unavailable", reason };
}

function formatRate(bytesPerSec: number): string {
  return `${formatGiB(bytesPerSec)}/s`;
}
