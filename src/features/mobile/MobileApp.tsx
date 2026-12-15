import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { scopedSessionKey } from "../bridge/hostKeys";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { HostSample } from "../../generated/HostSample";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { AutomationProviderReport } from "../../generated/AutomationProviderReport";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { HostsPanel } from "../hosts/HostsPanel";
import { loadHostSummaries, refreshSummary, startSummarySync, summaryErrorText, useSummaryStore } from "../summary/summaryStore";
import { MobileTerminal } from "./MobileTerminal";
import { browserResizeObserverFactory, createDefaultFitAddon, createDefaultTerminalFactory, loadWebglRenderer } from "../terminal/xtermSetup";
import { TerminalRegistry } from "../terminal/registry";
import { builtinProfiles, hostPlatform, resolveProfile } from "../terminal/shellProfiles";
import { currentPlatform } from "../terminal/shortcuts";
import { useDraftStore } from "../summary/draftStore";
import { workloadStateText } from "../monitor/statusStrings";
import { hostWaitOf, hostWaitText, type HostWait } from "../missions/hostWait";
import { hostErrorText } from "../hosts/hostErrors";
import { BRIEF_ABSENCE_MS, followVisibleArea, onForeground } from "./mobileInput";
import "./mobile.css";

interface MobileTarget {
  hostId: string;
  hostName: string;
  sessionId: string;
  title: string;
  writer: boolean;
}

type SessionPosition = { hostId: string; key: string; top: number };

function revealOpenTab(button: Element | null): void {
  button?.closest(".mobile-open-tab")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

export function MobileApp({ manager }: { manager: HostClientManager }): JSX.Element {
  const { t } = useI18n();
  const remoteHosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts());
  const hosts = useMemo(() => currentPlatform() === "android" ? remoteHosts : [
    { host_id: "local", name: t("hosts.local"), direct_addr: "", color: "#5b8def", control_alive: true, data_alive: true },
    ...remoteHosts,
  ], [remoteHosts, t]);
  const [openTargets, setTargets] = useState<MobileTarget[]>([]);
  // A removed host has no client any more: its terminals cannot be shown.
  const targets = openTargets.filter((target) => hosts.some((host) => host.host_id === target.hostId));
  const [selected, setSelected] = useState<string | null>(null);
  const returnFocus = useRef<string | null>(null);
  const sessionPosition = useRef<SessionPosition | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const [foregroundRevision, setForegroundRevision] = useState(0);
  const registry = useMemo(() => new TerminalRegistry({
    createTerminal: createDefaultTerminalFactory({ platform: "android" }),
    createFitAddon: createDefaultFitAddon,
    // The keyboard, rotation and the notice above the terminal all change its space.
    createResizeObserver: browserResizeObserverFactory,
    loadRenderer: loadWebglRenderer,
    rendererEnabled: true,
  }), []);
  useEffect(() => () => registry.disposeAll(), [registry]);
  const appRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => followVisibleArea(appRef.current!), []);
  useEffect(() => {
    const reveal = () => revealOpenTab(document.activeElement);
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, []);
  useEffect(() => startSummarySync(manager.local, manager), [manager]);

  const open = (target: MobileTarget) => {
    const key = `${target.hostId}:${target.sessionId}`;
    setTargets((current) => current.some((item) => `${item.hostId}:${item.sessionId}` === key) ? current : [...current, target]);
    setSelected(key);
  };
  const index = targets.findIndex((target) => `${target.hostId}:${target.sessionId}` === selected);
  const current = index >= 0 ? targets[index] : null;

  useLayoutEffect(() => {
    if (targets.length !== openTargets.length) {
      // 삭제된 호스트가 같은 ID로 다시 등록돼도 이전 터미널을 열지 않는다.
      setTargets(targets);
      if (selected !== null && !current) {
        setSelected(null);
        const position = openTargets.findIndex(item => `${item.hostId}:${item.sessionId}` === selected);
        const remaining = new Set(targets);
        const next = openTargets.find((item, i) => i > position && remaining.has(item)) ?? targets.at(-1);
        returnFocus.current = next ? `${next.hostId}:${next.sessionId}` : selected;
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
      button.focus({ preventScroll: true });
      revealOpenTab(button);
      return;
    }
    // 마지막 항목을 목록에서 지워도 세션은 홈에 남는다.
    const session = [...app.querySelectorAll<HTMLButtonElement>(".mobile-session-open")]
      .find(button => button.dataset.sessionKey === key);
    (session ?? app.querySelector<HTMLButtonElement>(".mobile-home > button"))?.focus();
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
    <main className="mobile-app" ref={appRef}
      onTouchStart={(event) => {
        // 보조 키 스크롤과 입력란 안의 편집 동작은 세션 전환으로 처리하지 않는다.
        const touch = (event.target as Element).closest(".mobile-aux, .mobile-input textarea") ? undefined : event.changedTouches[0];
        touchStartRef.current = touch ? { x: touch.clientX, y: touch.clientY ?? 0 } : null;
      }}
      onTouchEnd={(event) => {
        const touchStart = touchStartRef.current;
        touchStartRef.current = null;
        if (touchStart === null || targets.length < 2) return;
        const touch = event.changedTouches[0];
        const delta = (touch?.clientX ?? touchStart.x) - touchStart.x;
        const vertical = (touch?.clientY ?? touchStart.y) - touchStart.y;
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
      {current ? (
        <MobileTerminal
          key={`${current.hostId}:${current.sessionId}`}
          client={manager.get(current.hostId)}
          hostId={current.hostId}
          hostName={current.hostName}
          title={current.title}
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
      ) : (
        <>
          <header className="mobile-home-header"><h1>IYAGI</h1><span>{t("mobile.homeHint")}</span></header>
          <MobileHome manager={manager} hosts={hosts} onOpen={open} foregroundRevision={foregroundRevision}
            sessionPosition={sessionPosition} />
          {targets.length > 0 ? (
            <nav className="mobile-open-tabs" aria-label={t("mobile.openTerminals")}
              onFocus={event => {
                // 포인터 누름과 놓기 사이에 제거 단추가 이동하면 클릭이 취소된다.
                if (event.target.matches(":focus-visible")) revealOpenTab(event.target);
              }}>
              {targets.map((target, position) => {
                const key = `${target.hostId}:${target.sessionId}`;
                const name = `${target.hostName} · ${target.title}`;
                return (
                  <span className="mobile-open-tab" key={key}>
                    <button type="button" tabIndex={0} className="mobile-open-terminal" title={name} onClick={() => setSelected(key)}>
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
      try {
        const latest = await api.call(client, { action: "read" });
        if (generation.current !== id) return;
        const next = await api.call(client, {
          // 누른 단추의 의도(보이는 상태)를 그대로 보낸다 — 다른 기기가 먼저 바꿔 놓았어도 "일시정지"는 일시정지다.
          // revision만 최신 값을 써서 다른 기기의 변경과 어긋나지 않게 한다.
          action: report.paused ? "resume" : "pause", revision: latest.revision,
        });
        if (generation.current === id) setReport(next);
      } catch (cause) {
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
        title={t("automation.provider.hint")} onClick={() => void change()}>
        {label}
      </button>
      {error ? <p role="alert">{conflict ? t("mobile.automation.conflict") : t("mobile.automation.failed", { reason: error })}</p> : null}
    </div>
  );
}

function MobileHome({ manager, hosts, onOpen, foregroundRevision, sessionPosition }: {
  manager: HostClientManager;
  hosts: HostDescriptor[];
  onOpen(target: MobileTarget): void;
  foregroundRevision: number;
  sessionPosition: { current: SessionPosition | null };
}): JSX.Element {
  const { t } = useI18n();
  const [sessions, setSessions] = useState<Record<string, WorkloadSummary[]>>({});
  const home = useRef<HTMLDivElement>(null);
  // 목록이 다시 로드된 뒤 한 번만 복원한다. 기다리는 동안 사용자가 스크롤했다면 그대로 둔다.
  useLayoutEffect(() => {
    const position = sessionPosition.current;
    const list = home.current;
    if (!position || !list || !sessions[position.hostId]) return;
    sessionPosition.current = null;
    if (list.scrollTop) return;
    const row = [...list.querySelectorAll<HTMLButtonElement>(".mobile-session-open")]
      .find(button => button.dataset.sessionKey === position.key);
    if (row) list.scrollTop = row.getBoundingClientRect().top - position.top;
  }, [sessions, sessionPosition]);
  const draftStorage = useDraftStore((state) => state.storage);
  // 다른 제안을 고르거나 홈을 떠나면 앞선 조회로 초안을 넣고 세션을 열지 않는다.
  const insertGeneration = useRef(0);
  const beginInsert = (button: HTMLButtonElement) => {
    const id = ++insertGeneration.current;
    return () => id === insertGeneration.current && button.isConnected;
  };
  const [hostWaits, setHostWaits] = useState<Record<string, Promise<HostWaitEntry>>>({});
  const [snapshotErrors, setSnapshotErrors] = useState<Record<string, string>>({});
  const retrySnapshot = useRef<((host: HostDescriptor) => void) | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const launchPending = useRef(false);
  const [showManager, setShowManager] = useState(false);

  useEffect(() => {
    let active = true;
    const loading = new Set<string>();
    const loadHost = async (host: HostDescriptor) => {
      if (loading.has(host.host_id)) return;
      loading.add(host.host_id);
      try {
        await manager.ready;
        if (!active) return;
        const client = manager.get(host.host_id);
        const snapshot = await client.systemSnapshot();
        const available = snapshot.workloads.filter((workload) => workload.session_id);
        if (active) setSessions((current) => ({ ...current, [host.host_id]: available }));
        if (active) setSnapshotErrors((current) => ({ ...current, [host.host_id]: "" }));
        // 늦게 도착한 host.info는 대기 안내만 갱신하고 세션 행은 다시 그리지 않는다.
        if (active && client.hostInfo) {
          const request = client.hostInfo().then(hostWaitOf, () => null)
            .then(wait => ({ wait, host: snapshot.host ?? null }));
          setHostWaits(current => ({ ...current, [host.host_id]: request }));
        }
        if (client.summaryList) {
          await loadHostSummaries(client, host.host_id, available.flatMap((workload) => workload.session_id ? [workload.session_id] : [])).catch(() => undefined);
        }
      } catch (cause) {
        if (active) setSnapshotErrors((current) => ({ ...current, [host.host_id]: hostErrorText(cause) }));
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
    if (launchPending.current) return;
    launchPending.current = true;
    setBusy(host.host_id);
    setErrors((current) => ({ ...current, [host.host_id]: "" }));
    try {
      const client = manager.get(host.host_id);
      const info = await client.hostInfo?.();
      if (!info?.home_dir) throw new Error(t("mobile.launchUnavailable"));
      const platform = hostPlatform(info.os);
      const detected = client.hostListShells ? await client.hostListShells() : [];
      const shell = resolveProfile(builtinProfiles(platform, detected), null);
      if (!shell) throw new Error(t("mobile.launchUnavailable"));
      const request: LaunchRequest = {
        request_id: crypto.randomUUID(), profile_id: "mobile-shell", mode: "shell",
        cwd: info.home_dir, program: shell.program, argv: shell.argv, env_overrides: {},
        executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
        policy: { reservation_bytes: "2147483648", cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
      };
      const outcome = await client.workloadLaunch(request);
      if (!outcome.session_id) throw new Error(t("mobile.notCreated"));
      onOpen({ hostId: host.host_id, hostName: host.name, sessionId: outcome.session_id, title: shell.label, writer: true });
    } catch (cause) {
      setErrors((current) => ({ ...current, [host.host_id]: hostErrorText(cause) }));
    } finally {
      launchPending.current = false;
      setBusy(null);
    }
  };

  return (
    <div className="mobile-home" ref={home}>
      {hosts.length === 0 ? <p className="muted">{t("mobile.noHosts")}</p> : null}
      {hosts.map((host) => (
        <section className="mobile-host-card" key={host.host_id} style={{ borderColor: host.color }}>
          <header><h2 tabIndex={-1}>{host.name}</h2><small>{host.direct_addr}</small></header>
          <MobileHostWait request={hostWaits[host.host_id]} />
          {snapshotErrors[host.host_id] ? <p role="alert">{snapshotErrors[host.host_id]}</p> : null}
          {errors[host.host_id] ? <p role="alert">{errors[host.host_id]}</p> : null}
          {/* 실행한 버튼은 실패 후에도 초점을 유지한다. 중복 실행은 launchPending이 차단한다. */}
          <button type="button" tabIndex={0} className="primary" disabled={busy !== null && busy !== host.host_id}
            aria-disabled={busy !== null} aria-busy={busy === host.host_id} onClick={() => void launch(host)}>
            {t(busy === host.host_id ? "mobile.creatingTerminal" : "mobile.newTerminal")}
          </button>
          {snapshotErrors[host.host_id] ? <button type="button" tabIndex={0} onClick={event => {
            if (document.activeElement === event.currentTarget) {
              event.currentTarget.closest(".mobile-host-card")?.querySelector("h2")?.focus();
            }
            setSnapshotErrors((current) => ({ ...current, [host.host_id]: "" }));
            retrySnapshot.current?.(host);
          }}>{t("terminal.overlay.retry")}</button> : null}
          <MobileAutomationControl client={manager.get(host.host_id)} hostName={host.name} foregroundRevision={foregroundRevision} />
          <div className="mobile-session-list">
            {(sessions[host.host_id] ?? []).map((workload) => {
              const sessionId = workload.session_id!;
              const key = `${host.host_id}:${sessionId}`;
              const target = { hostId: host.host_id, hostName: host.name, sessionId, title: workload.title, writer: false };
              return (
                <div className="mobile-session" key={workload.workload_id}>
                  <button type="button" className="mobile-session-open" data-session-key={key}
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
                    draftLoading={draftStorage === "loading"}
                    beginInsert={beginInsert}
                    onOpen={onOpen}
                    onError={message => setErrors(current => ({ ...current, [host.host_id]: message }))}
                  />
                </div>
              );
            })}
            {!snapshotErrors[host.host_id] && sessions[host.host_id] === undefined ? (
              <p className="muted" role="status">{t("mobile.loadingSessions")}</p>
            ) : !snapshotErrors[host.host_id] && sessions[host.host_id]?.length === 0 ? (
              <p className="muted" role="status">{t("mobile.noSessions")}</p>
            ) : null}
          </div>
        </section>
      ))}
      <button type="button" onClick={() => setShowManager((value) => !value)}>{showManager ? t("mobile.hideHosts") : t("mobile.manageHosts")}</button>
      {showManager || hosts.length === 0 ? <HostsPanel manager={manager} client={manager.local} allowLocalRemote={false} /> : null}
    </div>
  );
}

function MobileSessionSummary({ manager, target, draftLoading, beginInsert, onOpen, onError }: {
  manager: HostClientManager;
  target: MobileTarget;
  draftLoading: boolean;
  beginInsert(button: HTMLButtonElement): () => boolean;
  onOpen(target: MobileTarget): void;
  onError(message: string): void;
}): JSX.Element | null {
  const { t } = useI18n();
  const { hostId, sessionId } = target;
  const key = scopedSessionKey(hostId, sessionId);
  const summary = useSummaryStore(state => state.records[key]);
  if (!summary?.summary && !summary?.error) return null;
  return (
    <div className="mobile-summary">
      <small>{t(`summary.status.${summary.status}`)}{summary.needs_attention ? ` · ${t("summary.attentionTitle")}` : ""}</small>
      {summary.summary ? <p>{summary.summary}</p> : null}
      {summary.error ? <small role="status">{summaryErrorText(summary.error)}</small> : null}
      {summary.stale ? <small role="status">{t("summary.stale")}</small> : null}
      {summary.suggested_input ? (
        <button type="button" disabled={draftLoading} onClick={event => void (async () => {
          const isCurrent = beginInsert(event.currentTarget);
          try {
            const latest = await refreshSummary(manager.get(hostId), hostId, sessionId);
            if (!isCurrent()) return;
            if ((latest.stale && !summary.stale) || latest.updated_at_ms !== summary.updated_at_ms || latest.source_seq !== summary.source_seq) return;
            if (!latest.suggested_input || !useDraftStore.getState().stage(hostId, sessionId, latest.suggested_input, {
              sourceSeq: latest.source_seq, updatedAtMs: latest.updated_at_ms,
            })) throw new Error(t("summary.draftExists"));
            // The draft and its origin are in the draft store; the terminal reads them there.
            onOpen(target);
          } catch (cause) {
            if (isCurrent()) onError(hostErrorText(cause));
          }
        })()}>
          {t("summary.insertDraft")}
        </button>
      ) : null}
    </div>
  );
}
