import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { scopedSessionKey } from "../bridge/hostKeys";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { HostsPanel } from "../hosts/HostsPanel";
import { loadHostSummaries, startSummarySync, useSummaryStore } from "../summary/summaryStore";
import { MobileTerminal } from "./MobileTerminal";
import { createDefaultFitAddon, createDefaultTerminalFactory, createWebglRenderer } from "../terminal/xtermSetup";
import { TerminalRegistry } from "../terminal/registry";
import "./mobile.css";

interface MobileTarget {
  hostId: string;
  hostName: string;
  sessionId: string;
  title: string;
  writer: boolean;
  initialDraft?: string;
}

export function MobileApp({ manager }: { manager: HostClientManager }): JSX.Element {
  const { t } = useI18n();
  const hosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts());
  const [targets, setTargets] = useState<MobileTarget[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [touchStart, setTouchStart] = useState<number | null>(null);
  const [foregroundRevision, setForegroundRevision] = useState(0);
  const registry = useMemo(() => new TerminalRegistry({
    createTerminal: createDefaultTerminalFactory({ platform: "android" }),
    createFitAddon: createDefaultFitAddon,
    createRenderer: createWebglRenderer,
    rendererEnabled: true,
  }), []);
  useEffect(() => () => registry.disposeAll(), [registry]);
  useEffect(() => startSummarySync(manager.local, manager), [manager]);

  const open = (target: MobileTarget) => {
    const key = `${target.hostId}:${target.sessionId}`;
    setTargets((current) => current.some((item) => `${item.hostId}:${item.sessionId}` === key)
      ? current.map((item) => `${item.hostId}:${item.sessionId}` === key ? { ...item, initialDraft: target.initialDraft ?? item.initialDraft } : item)
      : [...current, target]);
    setSelected(key);
  };
  const index = targets.findIndex((target) => `${target.hostId}:${target.sessionId}` === selected);
  const current = index >= 0 ? targets[index] : null;

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) return;
      setForegroundRevision((revision) => revision + 1);
      for (const hostId of manager.hostIds()) {
        // The open terminal reconnects its own host before reattaching.
        if (hostId === "local" || hostId === current?.hostId) continue;
        void manager.get(hostId).reconnectTransport?.().catch(() => undefined);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [manager, current?.hostId]);

  return (
    <main className="mobile-app"
      onTouchStart={(event) => setTouchStart(event.changedTouches[0]?.clientX ?? null)}
      onTouchEnd={(event) => {
        if (touchStart === null || targets.length < 2) return;
        const end = event.changedTouches[0]?.clientX ?? touchStart;
        const delta = end - touchStart;
        setTouchStart(null);
        if (Math.abs(delta) < 60 || index < 0) return;
        const next = delta < 0 ? Math.min(targets.length - 1, index + 1) : Math.max(0, index - 1);
        if (next !== index) {
          setTargets((items) => items.map((item) =>
            current && item.hostId === current.hostId && item.sessionId === current.sessionId
              ? { ...item, writer: false } : item));
        }
        setSelected(`${targets[next].hostId}:${targets[next].sessionId}`);
      }}>
      {current ? (
        <MobileTerminal
          key={`${current.hostId}:${current.sessionId}`}
          client={manager.get(current.hostId)}
          hostName={current.hostName}
          title={current.title}
          sessionId={current.sessionId}
          writer={current.writer}
          initialDraft={current.initialDraft}
          registry={registry}
          onClose={() => {
            setTargets((items) => items.filter((item) => item.sessionId !== current.sessionId || item.hostId !== current.hostId));
            setSelected(null);
          }}
        />
      ) : (
        <>
          <header className="mobile-home-header"><h1>IYAGI</h1><span>{t("mobile.homeHint")}</span></header>
          <MobileHome manager={manager} hosts={hosts} onOpen={open} foregroundRevision={foregroundRevision} />
          {targets.length > 0 ? (
            <nav className="mobile-open-tabs" aria-label={t("mobile.openTerminals")}>
              {targets.map((target) => (
                <button type="button" key={`${target.hostId}:${target.sessionId}`} onClick={() => setSelected(`${target.hostId}:${target.sessionId}`)}>
                  {target.hostName} · {target.title}
                </button>
              ))}
            </nav>
          ) : null}
        </>
      )}
    </main>
  );
}

function MobileHome({ manager, hosts, onOpen, foregroundRevision }: {
  manager: HostClientManager;
  hosts: HostDescriptor[];
  onOpen(target: MobileTarget): void;
  foregroundRevision: number;
}): JSX.Element {
  const { t } = useI18n();
  const [sessions, setSessions] = useState<Record<string, WorkloadSummary[]>>({});
  const summaryRecords = useSummaryStore((state) => state.records);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [showManager, setShowManager] = useState(false);

  useEffect(() => {
    let active = true;
    void manager.ready.then(async () => {
      await Promise.all(hosts.map(async (host) => {
        try {
          const client = manager.get(host.host_id);
          const snapshot = await client.systemSnapshot();
          const available = snapshot.workloads.filter((workload) => workload.session_id);
          if (active) setSessions((current) => ({ ...current, [host.host_id]: available }));
          if (active) setErrors((current) => ({ ...current, [host.host_id]: "" }));
          if (client.summaryList) {
            await loadHostSummaries(client, host.host_id, available.flatMap((workload) => workload.session_id ? [workload.session_id] : [])).catch(() => undefined);
          }
        } catch (cause) {
          if (active) setErrors((current) => ({ ...current, [host.host_id]: cause instanceof Error ? cause.message : String(cause) }));
        }
      }));
    });
    return () => { active = false; };
  }, [manager, hosts, foregroundRevision]);

  const launch = async (host: HostDescriptor) => {
    if (busy) return;
    setBusy(host.host_id);
    setErrors((current) => ({ ...current, [host.host_id]: "" }));
    try {
      const client = manager.get(host.host_id);
      const info = await client.hostInfo?.();
      if (!info?.home_dir) throw new Error("host.info unavailable");
      const request: LaunchRequest = {
        request_id: crypto.randomUUID(), profile_id: "mobile-shell", mode: "shell",
        cwd: info.home_dir, program: "/bin/sh", argv: [], env_overrides: {},
        executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
        policy: { reservation_bytes: "2147483648", cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
      };
      const outcome = await client.workloadLaunch(request);
      if (!outcome.session_id) throw new Error(t("mobile.notCreated"));
      onOpen({ hostId: host.host_id, hostName: host.name, sessionId: outcome.session_id, title: "sh", writer: true });
    } catch (cause) {
      setErrors((current) => ({ ...current, [host.host_id]: cause instanceof Error ? cause.message : String(cause) }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mobile-home">
      {hosts.length === 0 ? <p className="muted">{t("mobile.noHosts")}</p> : null}
      {hosts.map((host) => (
        <section className="mobile-host-card" key={host.host_id} style={{ borderColor: host.color }}>
          <header><h2>{host.name}</h2><small>{host.direct_addr}</small></header>
          {errors[host.host_id] ? <p role="alert">{errors[host.host_id]}</p> : null}
          <button type="button" className="primary" disabled={busy !== null} onClick={() => void launch(host)}>{t("mobile.newTerminal")}</button>
          <div className="mobile-session-list">
            {(sessions[host.host_id] ?? []).map((workload) => {
              const sessionId = workload.session_id!;
              const summary = summaryRecords[scopedSessionKey(host.host_id, sessionId)];
              const target = { hostId: host.host_id, hostName: host.name, sessionId, title: workload.title, writer: false };
              return (
                <div className="mobile-session" key={workload.workload_id}>
                  <button type="button" className="mobile-session-open" onClick={() => onOpen(target)}>
                    <strong>{workload.title}</strong>
                    <small>{workload.agent?.agent ?? "shell"} · {workload.state}</small>
                  </button>
                  {summary?.summary ? (
                    <div className="mobile-summary">
                      <small>{t(`summary.status.${summary.status}`)}{summary.needs_attention ? ` · ${t("summary.attentionTitle")}` : ""}</small>
                      <p>{summary.summary}</p>
                      {summary.stale ? <small role="status">{t("summary.stale")}</small> : null}
                      {summary.suggested_input ? (
                        <button type="button" onClick={() => onOpen({ ...target, initialDraft: summary.suggested_input ?? undefined })}>
                          {t("summary.insertDraft")}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
            {(sessions[host.host_id]?.length ?? 0) === 0 ? <p className="muted">{t("mobile.noSessions")}</p> : null}
          </div>
        </section>
      ))}
      <button type="button" onClick={() => setShowManager((value) => !value)}>{showManager ? t("mobile.hideHosts") : t("mobile.manageHosts")}</button>
      {showManager || hosts.length === 0 ? <HostsPanel manager={manager} client={manager.local} allowLocalRemote={false} /> : null}
    </div>
  );
}
