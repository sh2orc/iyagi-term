import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import { startThemeSync } from "../../app/theme";
import { syncNativeWindowTitle } from "../../app/nativeWindowTitle";
import { terminalTheme } from "../terminal/terminalPalette";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { scopedSessionKey } from "../bridge/hostKeys";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { HostSample } from "../../generated/HostSample";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { AutomationProviderReport } from "../../generated/AutomationProviderReport";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { loadHostSummaries, refreshSummary, sameReviewedSummary, startSummarySync, summaryConnectionGeneration, summaryErrorText, summarySendGuard, useSummaryStore } from "../summary/summaryStore";
import type { TerminalRegistry } from "../terminal/registry";
import { builtinProfiles, hostPlatform, resolveProfile } from "../terminal/shellProfiles";
import { currentPlatform } from "../terminal/shortcuts";
import { draftSendGuard, useDraftStore } from "../summary/draftStore";
import { workloadStateText } from "../monitor/statusStrings";
import { hostWaitOf, hostWaitText, type HostWait } from "../missions/hostWait";
import { hostErrorText } from "../hosts/hostErrors";
import { BRIEF_ABSENCE_MS, followVisibleArea, onForeground } from "./mobileInput";
import "./mobile.css";

const loadMobileTerminal = () => import("./MobileTerminal").then(m => ({ default: m.MobileTerminal }));
const MobileTerminal = lazy(loadMobileTerminal);
const HostsPanel = lazy(() => import("../hosts/HostsPanel").then(m => ({ default: m.HostsPanel })));

interface MobileTarget {
  hostId: string;
  hostName: string;
  sessionId: string;
  title: string;
  writer: boolean;
}

type SessionPosition = { hostId: string; key: string; top: number; fallback?: HTMLButtonElement };

function revealOpenTab(button: Element | null): void {
  button?.closest(".mobile-open-tab")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

export function MobileApp({ manager, onNeedFonts, focusOnMount }: { manager: HostClientManager; focusOnMount?: boolean; onNeedFonts?: () => void }): JSX.Element {
  const { t } = useI18n();
  const remoteHosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts());
  const hosts = useMemo(() => currentPlatform() === "android" ? remoteHosts : [
    { host_id: "local", name: t("hosts.local"), direct_addr: "", color: "#5b8def", control_alive: true, data_alive: true },
    ...remoteHosts,
  ], [remoteHosts, t]);
  const launchState = useMobileLaunchState();
  const [openTargets, setTargets] = useState<MobileTarget[]>([]);
  // A removed host has no client any more: its terminals cannot be shown.
  const targets = openTargets.filter((target) => hosts.some((host) => host.host_id === target.hostId));
  const [selected, setSelected] = useState<string | null>(null);
  const returnFocus = useRef<string | null>(null);
  const sessionPosition = useRef<SessionPosition | null>(null);
  const touchStartRef = useRef<{ identifier: number; x: number; y: number } | null>(null);
  const [foregroundRevision, setForegroundRevision] = useState(0);
  const registry = useRef<TerminalRegistry | null>(null);
  useEffect(() => () => registry.current?.disposeAll(), []);
  useLayoutEffect(() => startThemeSync(theme => {
    registry.current?.applyGlobalPreferences({ theme: terminalTheme(theme) });
  }), []);
  const appRef = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (focusOnMount && document.activeElement === document.body) heading.current?.focus();
  }, [focusOnMount]);
  useLayoutEffect(() => followVisibleArea(appRef.current!), []);
  useEffect(() => startSummarySync(manager.local, manager), [manager]);

  const open = useCallback((target: MobileTarget, activate = true) => {
    const key = `${target.hostId}:${target.sessionId}`;
    setTargets((current) => current.some((item) => `${item.hostId}:${item.sessionId}` === key) ? current : [...current, target]);
    if (activate) setSelected(key);
  }, []);
  const index = targets.findIndex((target) => `${target.hostId}:${target.sessionId}` === selected);
  const current = index >= 0 ? targets[index] : null;
  const nameCounts = new Map<string, number>();
  for (const target of targets) {
    const name = `${target.hostName} · ${target.title}`;
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const displayTitle = (target: MobileTarget, position: number) =>
    nameCounts.get(`${target.hostName} · ${target.title}`) === 1 ? target.title : `#${position + 1} ${target.title}`;
  const pageName = current ? `${current.hostName} · ${displayTitle(current, index)}`
    : t(currentPlatform() === "android" ? "mobile.homeHint" : "mobile.hostsHint");
  useLayoutEffect(() => {
    const title = `${pageName} — IYAGI Terminal`;
    if (document.title === title) return;
    document.title = title;
    syncNativeWindowTitle(title);
  }, [pageName]);
  useEffect(() => {
    if (current && onNeedFonts) {
      // 첫 진입 시 글꼴과 화면 코드를 함께 받는다. 로딩 오류는 lazy 렌더에서 처리한다.
      void loadMobileTerminal().catch(() => undefined);
      onNeedFonts();
    }
  }, [current, onNeedFonts]);
  const openTabs = useRef<HTMLElement>(null);
  const focusedTab = useRef<MobileTarget | null>(null);
  const showTabs = !current && targets.length > 0;
  useEffect(() => {
    if (!showTabs || !openTabs.current) return;
    // 회전 후 안전 영역만 바뀌어도 탭 목록의 실제 너비가 달라진다.
    const observer = new ResizeObserver(() => revealOpenTab(document.activeElement));
    observer.observe(openTabs.current);
    return () => observer.disconnect();
  }, [showTabs]);

  useLayoutEffect(() => {
    const focused = focusedTab.current;
    const lostFocus = focused && !targets.includes(focused);
    if (current || lostFocus) focusedTab.current = null;
    if (targets.length !== openTargets.length) {
      // 삭제된 호스트가 같은 ID로 다시 등록돼도 이전 터미널을 열지 않는다.
      setTargets(targets);
      // 홈의 열기·닫기 버튼도 호스트와 함께 사라질 수 있다.
      const removed = selected ?? (lostFocus && document.activeElement === document.body
        ? `${focused.hostId}:${focused.sessionId}` : null);
      if (!current && removed !== null) {
        setSelected(null);
        const position = openTargets.findIndex(item => `${item.hostId}:${item.sessionId}` === removed);
        const remaining = new Set(targets);
        const next = openTargets.find((item, i) => i > position && remaining.has(item)) ?? targets.at(-1);
        returnFocus.current = next ? `${next.hostId}:${next.sessionId}` : removed;
      }
    }
    const key = returnFocus.current;
    if (current || key === null) return;
    returnFocus.current = null;
    const app = appRef.current;
    if (!app) return;
    const target = targets.findIndex(item => `${item.hostId}:${item.sessionId}` === key);
    if (target >= 0) {
      const button = app.querySelectorAll<HTMLButtonElement>(".mobile-open-terminal")[target];
      // 홈 목록이 다시 로드될 때까지 같은 세션의 하단 버튼에 초점을 둔다.
      if (sessionPosition.current?.key === key) sessionPosition.current.fallback = button;
      button.focus({ preventScroll: true });
      revealOpenTab(button);
      return;
    }
    // 마지막 항목을 목록에서 지워도 세션은 홈에 남는다.
    const session = [...app.querySelectorAll<HTMLButtonElement>(".mobile-session-open")]
      .find(button => button.dataset.sessionKey === key);
    (session ?? app.querySelector<HTMLButtonElement>(".mobile-home > button") ?? heading.current)?.focus();
  }, [current, targets, openTargets, selected]);

  useEffect(() => onForeground((awayMs) => {
    setForegroundRevision((revision) => revision + 1);
    if (awayMs <= BRIEF_ABSENCE_MS) return;
    for (const hostId of manager.hostIds()) {
      // The open terminal reconnects its own host before reattaching.
      if (hostId === current?.hostId || (hostId === "local" && currentPlatform() === "android")) continue;
      void manager.get(hostId).reconnectTransport?.().catch(() => undefined);
    }
  }), [manager, current?.hostId]);

  return (
    <main className="mobile-app" ref={appRef} aria-label={pageName}
      // 호스트 관리로 옮긴 초점은 호스트 관리가 되돌린다 — 거기서 지운 호스트의 항목을 초점이 있던 항목으로 보지 않는다.
      onFocus={event => { if (event.target.closest(".hosts-panel")) focusedTab.current = null; }}
      onTouchStart={(event) => {
        // 두 번째 손가락이 닿으면 진행 중인 스와이프도 취소한다.
        touchStartRef.current = null;
        if (event.touches?.length > 1 || event.changedTouches.length !== 1) return;
        if ((event.target as Element).closest(".mobile-aux, .mobile-input textarea, .mobile-summary textarea")) return;
        const touch = event.changedTouches[0];
        touchStartRef.current = { identifier: touch.identifier, x: touch.clientX, y: touch.clientY ?? 0 };
      }}
      onTouchEnd={(event) => {
        const touchStart = touchStartRef.current;
        touchStartRef.current = null;
        if (touchStart === null || targets.length < 2) return;
        if (event.touches?.length || event.changedTouches.length !== 1) return;
        const touch = event.changedTouches[0];
        if (touch.identifier !== touchStart.identifier) return;
        const delta = touch.clientX - touchStart.x;
        const vertical = (touch.clientY ?? touchStart.y) - touchStart.y;
        if (Math.abs(delta) < 60 || Math.abs(delta) <= Math.abs(vertical) || index < 0) return;
        const next = delta < 0 ? Math.min(targets.length - 1, index + 1) : Math.max(0, index - 1);
        if (next !== index) {
          setTargets((items) => items.map((item) =>
            current && item.hostId === current.hostId && item.sessionId === current.sessionId
              ? { ...item, writer: false } : item));
        }
        setSelected(`${targets[next].hostId}:${targets[next].sessionId}`);
      }}
      onTouchCancel={() => { touchStartRef.current = null; }}>
      {current && onNeedFonts ? (
        <div role="status">{t("agentSessions.loading")}</div>
      ) : current ? (
        <Suspense fallback={<div role="status">{t("agentSessions.loading")}</div>}>
          <MobileTerminal
            key={`${current.hostId}:${current.sessionId}`}
            manager={manager}
            client={manager.get(current.hostId)}
            hostId={current.hostId}
            hostName={current.hostName}
            title={current.title}
            displayTitle={displayTitle(current, index)}
            sessionId={current.sessionId}
            writer={current.writer}
            registry={registry}
            onClose={() => {
              // 홈으로 돌아가는 것은 터미널을 목록에서 닫는 동작이 아니다.
              // 다시 열 때는 스와이프로 전환할 때와 같이 읽기 상태에서 시작한다.
              returnFocus.current = `${current.hostId}:${current.sessionId}`;
              setTargets((items) => items.map((item) =>
                item.sessionId === current.sessionId && item.hostId === current.hostId
                  ? { ...item, writer: false } : item));
              setSelected(null);
            }}
          />
        </Suspense>
      ) : (
        <>
          <header className="mobile-home-header">
            <h1 ref={heading} tabIndex={-1}>IYAGI</h1>
            <span>{pageName}</span>
          </header>
          <MobileHome launchState={launchState} manager={manager} hosts={hosts} onOpen={open} foregroundRevision={foregroundRevision}
            sessionPosition={sessionPosition} />
          {showTabs ? (
            <nav ref={openTabs} className="mobile-open-tabs" aria-label={t("mobile.openTerminals")}
              onFocus={event => {
                // 포인터 누름과 놓기 사이에 제거 단추가 이동하면 클릭이 취소된다.
                if (event.target.matches(":focus-visible")) revealOpenTab(event.target);
              }}>
              {targets.map((target, position) => {
                const key = `${target.hostId}:${target.sessionId}`;
                const name = `${target.hostName} · ${displayTitle(target, position)}`;
                return (
                  <span className="mobile-open-tab" key={key} onFocus={() => { focusedTab.current = target; }}>
                    <button type="button" tabIndex={0} className="mobile-open-terminal" title={name}
                      onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
                      onClick={() => {
                        sessionPosition.current = null;
                        setSelected(key);
                      }}>
                      {name}
                    </button>
                    <button type="button" tabIndex={0} aria-label={t("mobile.removeOpenTerminal", { name })}
                      onClick={event => {
                        if (event.currentTarget.parentElement?.contains(document.activeElement)) {
                          const next = targets[position + 1] ?? targets[position - 1];
                          returnFocus.current = next ? `${next.hostId}:${next.sessionId}` : key;
                        }
                        setTargets(items => items.filter(item => item.sessionId !== target.sessionId || item.hostId !== target.hostId));
                      }}>
                      ×
                    </button>
                  </span>
                );
              })}
            </nav>
          ) : null}
        </>
      )}
    </main>
  );
}

type HostWaitEntry = { wait: HostWait | null; host: HostSample | null };

/** 데스크톱 팀 목록의 실행 대기 줄과 같은 사유 문구 — 이 화면에는 AI 작업 목록이 없어 무엇의 대기인지 앞에 붙인다. */
function MobileHostWait({ request }: { request?: Promise<HostWaitEntry> }): JSX.Element | null {
  const { t } = useI18n();
  const [entry, setEntry] = useState<HostWaitEntry | null>(null);
  useEffect(() => {
    let active = true;
    void request?.then(value => { if (active) setEntry(value); });
    return () => { active = false; };
  }, [request]);
  const reason = entry ? hostWaitText(entry.wait, entry.host) : null;
  return reason ? <p className="muted" role="status" data-testid="mobile-host-wait">{t("mobile.missionWait", { reason })}</p> : null;
}

function MobileAutomationControl({ client, hostName, foregroundRevision }: {
  client: DaemonClient;
  hostName: string;
  foregroundRevision: number;
}): JSX.Element | null {
  const { t } = useI18n();
  const [report, setReport] = useState<AutomationProviderReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 데몬이 reason_code로 알린 거절 — 다른 기기가 먼저 상태를 바꿔 이 요청이 적용되지 않은 경우다.
  // 일반 실패 문구에 영어 원문("refresh provider status")이 섞이지 않게 따로 둔다.
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState(false);
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const pendingRef = useRef(false);

  useEffect(() => {
    const api = client.automationProviders;
    if (!api) return;
    const id = ++generation.current;
    pendingRef.current = false;
    setReport(null);
    setPending(false);
    setError(null);
    setConflict(false);
    void api.call(client, { action: "read" }).then(next => {
      if (generation.current === id) setReport(next);
    }).catch(cause => {
      if (generation.current === id) setError(hostErrorText(cause));
    });
    return () => {
      generation.current++;
      pendingRef.current = false;
    };
  }, [client, foregroundRevision, retry]);

  if (!client.automationProviders) return null;
  const action = !report && error ? t("terminal.overlay.retry")
    : report?.paused ? t("mobile.automation.resume") : t("mobile.automation.pause");
  // 가시 텍스트와 접근 가능한 이름을 같은 글자로 둔다 — pending 중에는 둘 다 "변경 중…"이다.
  const label = pending ? t("mobile.automation.changing") : action;
  const change = async () => {
    const api = client.automationProviders;
    if (!api || pendingRef.current) return;
    if (report) {
      pendingRef.current = true;
      setPending(true);
      setError(null);
      const id = ++generation.current;
      let changeSent = false;
      try {
        const latest = await api.call(client, { action: "read" });
        if (generation.current !== id) return;
        changeSent = true;
        const next = await api.call(client, {
          // 누른 단추의 의도(보이는 상태)를 그대로 보낸다 — 다른 기기가 먼저 바꿔 놓았어도 "일시정지"는 일시정지다.
          // revision만 최신 값을 써서 다른 기기의 변경과 어긋나지 않게 한다.
          action: report.paused ? "resume" : "pause", revision: latest.revision,
        });
        if (generation.current === id) setReport(next);
      } catch (cause) {
        // 변경이 적용된 뒤 응답만 유실될 수 있다. 변경을 반복하지 않고 실제 상태를 확인한다.
        if (changeSent && generation.current === id) {
          try {
            const current = await api.call(client, { action: "read" });
            if (generation.current !== id) return;
            setReport(current);
            if (current.paused !== report.paused) return;
          } catch (readError) {
            if (generation.current !== id) return;
            setReport(null);
            setConflict(false);
            setError(hostErrorText(readError).trim() || t("hosts.errorUnreachable"));
            return;
          }
        }
        if (generation.current === id) {
          setError(hostErrorText(cause));
          setConflict(cause instanceof RpcClientError && cause.details?.reason_code === "provider_conflict");
        }
      } finally {
        if (generation.current === id) {
          pendingRef.current = false;
          setPending(false);
        }
      }
    } else if (error) {
      setRetry(value => value + 1);
    }
  };

  return (
    <div className="mobile-automation" role="group" aria-label={t("mobile.automation.title")} aria-busy={pending}>
      <div>
        <strong>{t("mobile.automation.title")}</strong>
        <small role="status" aria-live="polite">
          {report ? t(report.paused ? "mobile.automation.paused" : "mobile.automation.running")
            : error ? t("mobile.automation.unknown") : t("automation.ops.loading")}
        </small>
      </div>
      {/* 기다리는 동안에도 초점을 잃지 않게 네이티브 disabled 대신 aria-disabled만 쓴다 — 단추가 초점 순서에서
          빠지면 키보드 초점 링(src/app/focusRing.css)이 사라지고, 누르던 자리도 잃는다. change()는 pending이거나
          아직 상태를 모르는 동안에는 아무것도 하지 않으므로 눌러도 요청이 나가지 않는다. */}
      <button type="button" aria-disabled={pending || (!report && !error)} aria-busy={pending}
        aria-label={`${label} · ${hostName}`}
        title={report ? t(report.paused ? "automation.provider.resumeHint" : "automation.provider.hint") : undefined} onClick={() => void change()}>
        {label}
      </button>
      {error ? <p role="alert">{conflict ? t("mobile.automation.conflict") : t(report ? "mobile.automation.failed" : "mobile.automation.loadFailed", { reason: error })}</p> : null}
    </div>
  );
}

// 기존 세션을 열어 홈이 사라져도 생성 요청과 실패 안내는 유지한다.
function useMobileLaunchState() {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const launchPending = useRef(false);
  return { errors, setErrors, busy, setBusy, launchPending };
}

function MobileHome({ manager, hosts, onOpen, foregroundRevision, sessionPosition, launchState }: {
  launchState: ReturnType<typeof useMobileLaunchState>;
  manager: HostClientManager;
  hosts: HostDescriptor[];
  onOpen(target: MobileTarget, activate?: boolean): void;
  foregroundRevision: number;
  sessionPosition: { current: SessionPosition | null };
}): JSX.Element {
  const { t } = useI18n();
  const [sessions, setSessions] = useState<Record<string, WorkloadSummary[]>>({});
  const home = useRef<HTMLDivElement>(null);
  // 목록을 기다리며 스크롤하거나 홈 안으로 초점을 옮겼다면 이전 행으로 돌아가지 않는다.
  useLayoutEffect(() => {
    const position = sessionPosition.current;
    const list = home.current;
    if (!position || !list || !sessions[position.hostId]) return;
    sessionPosition.current = null;
    if (list.scrollTop || list.contains(document.activeElement)) return;
    const row = [...list.querySelectorAll<HTMLButtonElement>(".mobile-session-open")]
      .find(button => button.dataset.sessionKey === position.key);
    if (!row) return;
    list.scrollTop = row.getBoundingClientRect().top - position.top;
    if (document.activeElement === position.fallback) row.focus({ preventScroll: true });
  }, [sessions, sessionPosition]);
  // 다른 제안을 고르거나 홈을 떠나면 앞선 조회로 초안을 넣고 세션을 열지 않는다.
  const insertGeneration = useRef(0);
  // 편집을 시작하면 다른 카드에서 응답을 기다리는 적용 요청도 취소한다.
  const beginInsert = useCallback((button: HTMLButtonElement | null) => {
    const id = ++insertGeneration.current;
    return () => id === insertGeneration.current && !!button?.isConnected;
  }, []);
  const [hostWaits, setHostWaits] = useState<Record<string, Promise<HostWaitEntry>>>({});
  // null은 사용자가 재시도한 뒤 응답을 기다리는 상태다. 성공하면 빈 문자열로 바꾼다.
  const [snapshotErrors, setSnapshotErrors] = useState<Record<string, string | null>>({});
  const retrySnapshot = useRef<((host: HostDescriptor) => void) | null>(null);
  const { errors, setErrors, busy, setBusy, launchPending } = launchState;
  // 이미 본 제안·실행 오류는 홈을 떠날 때 지우고 이후 도착한 실패만 남긴다.
  useLayoutEffect(() => () => setErrors({}), [setErrors]);
  const [showManager, setShowManager] = useState(false);
  const managerToggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // 긴 목록 끝에서도 닫기 버튼과 펼친 관리 화면을 함께 보여 준다.
    if (showManager) managerToggle.current?.scrollIntoView?.({ block: "start" });
  }, [showManager]);

  useLayoutEffect(() => {
    // 같은 ID를 다시 등록해도 새 목록을 기다리는 동안 삭제한 세션을 열 수 없게 한다.
    const registered = new Set(hosts.map(host => host.host_id));
    function retainRegistered<T>(current: Record<string, T>): Record<string, T> {
      const removed = Object.keys(current).filter(id => !registered.has(id));
      if (!removed.length) return current;
      const next = { ...current };
      for (const id of removed) delete next[id];
      return next;
    }
    setSessions(retainRegistered);
    setHostWaits(retainRegistered);
    setSnapshotErrors(retainRegistered);
    setErrors(retainRegistered);
    if (sessionPosition.current && !registered.has(sessionPosition.current.hostId)) {
      sessionPosition.current = null;
    }
  }, [hosts, sessionPosition, setErrors]);

  useEffect(() => {
    let active = true;
    const loading = new Set<string>();
    const loadHost = async (host: HostDescriptor) => {
      if (loading.has(host.host_id)) return;
      loading.add(host.host_id);
      // 다시 읽는 동안 기존 터미널은 유지하되 이전 빈 응답은 로딩 상태로 되돌린다.
      setSessions(current => {
        if (current[host.host_id]?.length !== 0) return current;
        const next = { ...current };
        delete next[host.host_id];
        return next;
      });
      try {
        await manager.ready;
        if (!active) return;
        const client = manager.get(host.host_id);
        const snapshotRequest = client.systemSnapshot();
        // 대기 사유 조회에는 스냅샷이 필요 없고, 두 결과는 안내 문구를 만들 때만 합친다.
        const waitRequest = client.hostInfo?.().then(hostWaitOf).catch(() => null);
        const snapshot = await snapshotRequest;
        const available = snapshot.workloads.filter((workload) => workload.session_id);
        if (active) setSessions((current) => ({ ...current, [host.host_id]: available }));
        if (active) setSnapshotErrors((current) => ({ ...current, [host.host_id]: "" }));
        // 늦게 도착한 host.info는 대기 안내만 갱신하고 세션 행은 다시 그리지 않는다.
        if (active && waitRequest) {
          const request = waitRequest.then(wait => ({ wait, host: snapshot.host ?? null }));
          setHostWaits(current => ({ ...current, [host.host_id]: request }));
        }
      } catch (cause) {
        if (active) setSnapshotErrors((current) => ({
          ...current, [host.host_id]: hostErrorText(cause).trim() || t("agentSessions.error"),
        }));
      } finally {
        loading.delete(host.host_id);
      }
    };
    retrySnapshot.current = loadHost;
    for (const host of hosts) void loadHost(host);
    return () => {
      active = false;
      retrySnapshot.current = null;
    };
  }, [manager, hosts, foregroundRevision]);

  const launch = async (host: HostDescriptor) => {
    if (launchPending.current || !manager.hostIds().includes(host.host_id)) return;
    const client = manager.get(host.host_id);
    // 같은 ID를 재등록하면 클라이언트가 재사용될 수 있다.
    const registration = manager.registrationToken?.(host.host_id);
    const isCurrent = () => manager.hostIds().includes(host.host_id) && manager.get(host.host_id) === client &&
      manager.registrationToken?.(host.host_id) === registration;
    launchPending.current = true;
    setBusy(host.host_id);
    setErrors((current) => ({ ...current, [host.host_id]: "" }));
    try {
      const info = await client.hostInfo?.();
      if (!isCurrent()) return;
      if (!info?.home_dir) throw new Error(t("mobile.launchUnavailable"));
      const platform = hostPlatform(info.os);
      const detected = client.hostListShells ? await client.hostListShells() : [];
      if (!isCurrent()) return;
      const shell = resolveProfile(builtinProfiles(platform, detected), null);
      if (!shell) throw new Error(t("mobile.launchUnavailable"));
      const request: LaunchRequest = {
        request_id: crypto.randomUUID(), profile_id: "mobile-shell", mode: "shell",
        cwd: info.home_dir, program: shell.program, argv: shell.argv, env_overrides: {},
        executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
        policy: { reservation_bytes: "2147483648", cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
      };
      const outcome = await client.workloadLaunch(request);
      if (!outcome.session_id?.trim()) throw new Error(t("mobile.notCreated"));
      if (!isCurrent()) return;
      // 생성 중 홈을 떠났다면 현재 터미널과 입력 권한을 유지하고 새 탭은 읽기 모드로 둔다.
      const activate = home.current !== null;
      onOpen({ hostId: host.host_id, hostName: host.name, sessionId: outcome.session_id, title: shell.label, writer: activate }, activate);
    } catch (cause) {
      if (isCurrent()) setErrors((current) => ({
        ...current, [host.host_id]: hostErrorText(cause).trim() || t("mobile.notCreated"),
      }));
    } finally {
      launchPending.current = false;
      setBusy(null);
    }
  };

  const createLabel = (hostId: string) => t(hostId === "local" ? "mobile.newLocalTerminal" : "mobile.newTerminal");
  const launchLabel = (hostId: string) => busy === hostId ? t("mobile.creatingTerminal") : createLabel(hostId);
  const launching = busy === null ? null : hosts.find(host => host.host_id === busy);
  return (
    <div className="mobile-home" ref={home} onKeyDown={event => {
      const toggle = managerToggle.current;
      if (!showManager || !toggle || event.key !== "Escape" || event.repeat || event.defaultPrevented ||
          event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.target !== toggle && !(event.target as Element).closest(".hosts-panel")) return;
      event.preventDefault();
      setShowManager(false);
      toggle.focus();
    }}>
      <span className="mobile-launch-status" role="status" aria-atomic="true">
        {launching && `${t("mobile.creatingTerminal")} · ${launching.name}`}
      </span>
      {hosts.length === 0 ? <p className="muted">{t("mobile.noHosts")}</p> : null}
      {hosts.map((host) => (
        <section className="mobile-host-card" key={host.host_id} style={{ borderColor: host.color }}>
          <header><h2 tabIndex={-1}>{host.name}</h2><small>{host.direct_addr}</small></header>
          <MobileHostWait request={hostWaits[host.host_id]} />
          {snapshotErrors[host.host_id] ? <p role="alert">{snapshotErrors[host.host_id]}</p> : null}
          {errors[host.host_id] ? <p role="alert">{errors[host.host_id]}</p> : null}
          {/* 실행한 버튼은 실패 후에도 초점을 유지한다. 중복 실행은 launchPending이 차단한다. */}
          <button type="button" tabIndex={0} className="primary" disabled={busy !== null && busy !== host.host_id}
            aria-label={host.host_id === "local" ? undefined : `${launchLabel(host.host_id)} · ${host.name}`}
            onKeyDown={event => {
              if (event.key === "Enter" && event.repeat) event.preventDefault();
            }}
            aria-disabled={busy !== null} aria-busy={busy === host.host_id} onClick={() => void launch(host)}>
            {launchLabel(host.host_id)}
          </button>
          {snapshotErrors[host.host_id] ? <button type="button" tabIndex={0} onClick={event => {
            if (document.activeElement === event.currentTarget) {
              event.currentTarget.closest(".mobile-host-card")?.querySelector("h2")?.focus();
            }
            setSnapshotErrors((current) => ({ ...current, [host.host_id]: null }));
            retrySnapshot.current?.(host);
          }}>{t("terminal.overlay.retry")}</button> : null}
          <MobileAutomationControl client={manager.get(host.host_id)} hostName={host.name} foregroundRevision={foregroundRevision} />
          {!snapshotErrors[host.host_id] && sessions[host.host_id]?.length > 0 ? (
            <MobileSummaryLoader manager={manager} hostId={host.host_id} sessions={sessions[host.host_id]} />
          ) : null}
          <div className="mobile-session-list">
            {snapshotErrors[host.host_id] === null || (!snapshotErrors[host.host_id] && sessions[host.host_id] === undefined) ? (
              <p className="muted" role="status">{t("mobile.loadingSessions")}</p>
            ) : !snapshotErrors[host.host_id] && sessions[host.host_id]?.length === 0 ? (
              <p className="muted" role="status">
                {t("mobile.noSessions")}
                {busy === null && " " + t("mobile.startTerminalHint", { action: createLabel(host.host_id) })}
              </p>
            ) : null}
            {sessions[host.host_id]?.length > 0 && (
              <MobileSessionRows manager={manager} host={host} sessions={sessions[host.host_id]}
                sessionPosition={sessionPosition} onOpen={onOpen} beginInsert={beginInsert} setErrors={setErrors} />
            )}
          </div>
        </section>
      ))}
      {hosts.length > 0 && (
        <button ref={managerToggle} type="button" aria-expanded={showManager}
          onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
          onClick={() => setShowManager((value) => !value)}>{showManager ? t("mobile.hideHosts") : t("mobile.manageHosts")}</button>
      )}
      {showManager || hosts.length === 0 ? (
        <Suspense fallback={<div role="status">{t("agentSessions.loading")}</div>}>
          <HostsPanel manager={manager} client={manager.local} allowLocalRemote={false} />
        </Suspense>
      ) : null}
    </div>
  );
}

// 다른 호스트의 조회 상태만 바뀌면 기존 세션 목록을 다시 그리지 않는다.
const MobileSessionRows = memo(function MobileSessionRows({
  manager, host, sessions, sessionPosition, onOpen, beginInsert, setErrors,
}: {
  manager: HostClientManager;
  host: HostDescriptor;
  sessions: WorkloadSummary[];
  sessionPosition: { current: SessionPosition | null };
  onOpen(target: MobileTarget): void;
  beginInsert(button: HTMLButtonElement | null): () => boolean;
  setErrors: React.Dispatch<React.SetStateAction<Record<string, string>>>;
}) {
  useI18n(); // workloadStateText는 현재 언어로 상태를 표시한다.
  const draftLoading = useDraftStore(state => state.storage === "loading");
  return <>
    {sessions.map((workload) => {
      const sessionId = workload.session_id!;
      const key = `${host.host_id}:${sessionId}`;
      const target = { hostId: host.host_id, hostName: host.name, sessionId, title: workload.title, writer: false };
      return (
        <div className="mobile-session" key={workload.workload_id}>
          <button type="button" tabIndex={0} className="mobile-session-open" data-session-key={key}
            onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
            onClick={({ currentTarget }) => {
              sessionPosition.current = { hostId: host.host_id, key, top: currentTarget.getBoundingClientRect().top };
              onOpen(target);
            }}>
            <strong>{workload.title}</strong>
            <small>{workload.agent?.agent ?? "shell"} · {workloadStateText(workload.state)}</small>
          </button>
          <MobileSessionSummary
            manager={manager}
            target={target}
            draftLoading={draftLoading}
            beginInsert={beginInsert}
            onOpen={onOpen}
            onError={message => setErrors(current => ({ ...current, [host.host_id]: message }))}
          />
        </div>
      );
    })}
  </>;
});

// 요약 조회와 재시도는 호스트별로 처리해 열려 있는 세션 목록을 유지한다.
function MobileSummaryLoader({ manager, hostId, sessions }: {
  manager: HostClientManager;
  hostId: string;
  sessions: WorkloadSummary[];
}): JSX.Element | null {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    const client = manager.get(hostId);
    if (!client.summaryList) return;
    let active = true;
    setLoading(true);
    setError(null);
    const ids = sessions.flatMap(session => session.session_id ? [session.session_id] : []);
    void loadHostSummaries(client, hostId, ids).catch(cause => {
      if (active) setError(hostErrorText(cause));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [manager, hostId, sessions, attempt]);

  if (loading) return <p role="status" className="muted">{t("summary.loadingSummaries")}</p>;
  if (error === null) return null;
  return <>
    <p role="alert">{t("summary.loadFailed", { reason: error })}</p>
    <button type="button" onClick={() => setAttempt(value => value + 1)}>{t("summary.retrySummaries")}</button>
  </>;
}

function MobileSessionSummary({ manager, target, draftLoading, beginInsert, onOpen, onError }: {
  manager: HostClientManager;
  target: MobileTarget;
  draftLoading: boolean;
  beginInsert(button: HTMLButtonElement | null): () => boolean;
  onOpen(target: MobileTarget): void;
  onError(message: string): void;
}): JSX.Element | null {
  const { t } = useI18n();
  const { hostId, sessionId } = target;
  const key = scopedSessionKey(hostId, sessionId);
  const summary = useSummaryStore(state => state.records[key]);
  const hintId = useId();
  const destination = `${target.hostName} / ${target.title || sessionId}`;
  const preview = useRef<HTMLTextAreaElement | null>(null);
  const restorePreviewFocus = useRef(false);
  const attachPreview = useCallback((field: HTMLTextAreaElement | null) => {
    // 새 제안으로 입력란이 교체될 때만 기존 편집 포커스를 이어받는다.
    if (!field) restorePreviewFocus.current = document.activeElement === preview.current;
    preview.current = field;
    if (field && restorePreviewFocus.current && document.activeElement === document.body) {
      field.focus({ preventScroll: true });
    }
  }, []);
  useLayoutEffect(() => { restorePreviewFocus.current = false; });
  if (!summary?.summary && !summary?.error) return null;
  return (
    <div className="mobile-summary">
      <small>{t(`summary.status.${summary.status}`)}{summary.needs_attention ? ` · ${t("summary.attentionTitle")}` : ""}</small>
      {summary.summary ? <p>{summary.summary}</p> : null}
      {summary.error ? <small role="status">{summaryErrorText(summary.error, false)}</small> : null}
      {summary.stale ? <small role="status">{t("summary.stale")}</small> : null}
      {summary.suggested_input ? (
        <>
          <label className="mobile-suggestion">
            <strong>{t("summary.suggestion")}</strong>
            <small id={hintId}>{t("summary.previewHint")}</small>
            {/* 같은 제안을 다시 조회해도 편집은 유지하고 새 제안에는 이전 편집을 넘기지 않는다. */}
            <textarea ref={attachPreview} aria-label={`${t("summary.suggestion")} — ${destination}`}
              aria-describedby={hintId} rows={3} spellCheck={false} autoCapitalize="none" autoCorrect="off"
              key={JSON.stringify([key, summary.source_seq, summary.updated_at_ms, summary.suggested_input])}
              defaultValue={summary.suggested_input}
              onCompositionStart={() => beginInsert(null)}
              onInput={() => beginInsert(null)} />
          </label>
          <button type="button" tabIndex={0} disabled={draftLoading} aria-label={`${t("summary.insertDraft")} — ${destination}`}
            onKeyDown={event => {
              if (event.key === "Enter" && (event.repeat || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
                event.preventDefault();
              }
            }}
            onClick={event => void (async () => {
              // 변경 안내 직후 같은 더블클릭의 후속 클릭은 새 제안의 선택이 아니다.
              if (event.defaultPrevented || event.detail > 1) return;
              const currentInsert = beginInsert(event.currentTarget);
              const field = preview.current;
              if (!field) return;
              const text = field.value;
              if (!text.trim()) {
                field.focus();
                onError(t("summary.draftEmpty"));
                return;
              }
              if (!manager.hostIds().includes(hostId)) return;
              const client = manager.get(hostId);
              // 같은 ID로 다시 등록하면 기존 클라이언트를 재사용할 수 있다.
              let registered = true;
              const unsubscribe = manager.subscribe(registeredId => {
                if (registeredId === hostId || !manager.hostIds().includes(hostId)) registered = false;
              });
              const isCurrent = () => registered && currentInsert() &&
                manager.hostIds().includes(hostId) && manager.get(hostId) === client;
              try {
                const { drafts, origins } = useDraftStore.getState();
                const sameDraft = draftSendGuard(hostId, sessionId, drafts[key] ?? "", origins[key]);
                const sameScreen = summarySendGuard(hostId, sessionId);
                // 같은 클라이언트가 재접속해도 이전 연결에서 읽은 제안을 삽입하지 않는다.
                const generation = client.transportStatus ? await summaryConnectionGeneration(client) : null;
                if (!isCurrent()) return;
                const latest = await refreshSummary(client, hostId, sessionId, isCurrent, generation);
                if (!isCurrent()) return;
                if (!sameDraft()) {
                  onError(t("summary.insertDraftChanged"));
                  return;
                }
                if (!sameReviewedSummary(summary, latest)) {
                  onError(t("summary.changed"));
                  return;
                }
                if ((latest.stale && !summary.stale) || !sameScreen()) {
                  onError(t("summary.stale"));
                  return;
                }
                if (preview.current !== field || field.value !== text) {
                  onError(t("summary.insertDraftChanged"));
                  return;
                }
                if (!latest.suggested_input || !useDraftStore.getState().stage(hostId, sessionId, text, {
                  sourceSeq: latest.source_seq, updatedAtMs: latest.updated_at_ms,
                })) throw new Error(t("summary.draftExists"));
                // The draft and its origin are in the draft store; the terminal reads them there.
                onOpen(target);
              } catch (cause) {
                if (isCurrent()) onError(hostErrorText(cause));
              } finally {
                unsubscribe();
              }
          })()}>
            {t("summary.insertDraft")}
          </button>
        </>
      ) : null}
    </div>
  );
}
