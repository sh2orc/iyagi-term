import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { SessionPipeline } from "../terminal/pipeline";
import type { TerminalRegistry } from "../terminal/registry";
import { serializeTerminalState } from "../terminal/xtermSetup";
import { auxiliaryInput, mobileSubmission, type MobileAuxKey } from "./mobileInput";
import { showMobileForegroundNotification } from "./notifications";
import "./mobile.css";

export function MobileTerminal({ client, hostName, title, sessionId, writer, initialDraft, registry, onClose }: {
  client: DaemonClient;
  hostName: string;
  title: string;
  sessionId: string;
  writer: boolean;
  initialDraft?: string;
  registry: TerminalRegistry;
  onClose(): void;
}): JSX.Element {
  const { t } = useI18n();
  const [viewId] = useState(() => crypto.randomUUID());
  const [phase, setPhase] = useState("replaying");
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(initialDraft ?? "");
  const [inputMode, setInputMode] = useState(true);
  const [ctrl, setCtrl] = useState(false);
  const [alt, setAlt] = useState(false);
  const [ownerViewId, setOwnerViewId] = useState<string | null | undefined>(writer ? viewId : undefined);
  const [ownerLabel, setOwnerLabel] = useState<string | null>(null);
  const pipelineRef = useRef<SessionPipeline | null>(null);
  const accessRef = useRef<"writer" | "reader">(writer ? "writer" : "reader");
  const hostRef = useRef<HTMLDivElement>(null);
  const canWrite = ownerViewId === viewId;

  useEffect(() => {
    const options = registry.get(viewId)?.terminal.options as { disableStdin?: boolean } | undefined;
    if (options) options.disableStdin = inputMode || !canWrite || phase === "exited";
  }, [registry, viewId, inputMode, canWrite, phase]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const entry = registry.acquire(viewId);
    entry.mount(host);
    return () => entry.unmount();
  }, [registry, viewId]);

  useEffect(() => {
    const entry = registry.acquire(viewId);
    let active = true;
    let ownerEvents = 0;
    const pipeline = new SessionPipeline({
      client,
      sessionId,
      viewId,
      terminal: entry.terminal,
      outputCoalesceMs: 16,
    }, {
      onModeChange: (mode) => { if (active) setPhase(mode); },
      onExit: () => {
        if (!active) return;
        setPhase("exited");
        void showMobileForegroundNotification(title, t("mobile.exitedBody"));
      },
      onInputError: (cause) => { if (active) setError(cause.message); },
      onReplayStalled: () => {
        if (!active || pipeline.isAttachPending) return;
        void pipeline.attach(true, null, {
          access: accessRef.current,
          requireCurrentOwner: accessRef.current === "writer",
        }).catch((cause) => setError(String(cause)));
      },
    });
    pipelineRef.current = pipeline;
    registry.setFitHandler(viewId, (dimensions) => pipeline.requestResize(dimensions.cols, dimensions.rows));
    entry.refit();
    const attach = () => {
      const before = ownerEvents;
      return pipeline.attach(false, null, { access: accessRef.current })
      .then((result) => {
        if (!active) return;
        if (before === ownerEvents && result.owner_view_id !== undefined) {
          setOwnerViewId(result.owner_view_id);
          setOwnerLabel(result.owner_label ?? null);
          accessRef.current = result.owner_view_id === viewId ? "writer" : "reader";
        }
        entry.refit();
      })
      .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); });
    };
    const subscription = client.events.subscribe((event) => {
      if (event.kind === "session.output" && event.payload.session_id === sessionId) pipeline.handleOutput(event.payload);
      if (event.kind === "session.resize_applied" && event.payload.session_id === sessionId) pipeline.handleResizeApplied(event.payload);
      if (event.kind === "session.exited" && event.payload.session_id === sessionId) pipeline.handleExit(event.payload);
      if (event.kind === "session.owner_changed" && event.payload.session_id === sessionId) {
        ownerEvents += 1;
        accessRef.current = event.payload.owner_view_id === viewId ? "writer" : "reader";
        setOwnerViewId(event.payload.owner_view_id);
        setOwnerLabel(event.payload.new_owner_label ?? null);
      }
      if (event.kind === "session.replay_required" && event.payload.session_id === sessionId && event.payload.view_id === viewId) {
        void pipeline.attach(true, null, {
          access: accessRef.current,
          requireCurrentOwner: accessRef.current === "writer",
        }).catch(() => undefined);
      }
    });
    void attach();
    const onVisibility = async () => {
      if (document.hidden || !active) return;
      try {
        if (pipeline.isAttachPending) await pipeline.attach().catch(() => undefined);
        if (!active || document.hidden) return;
        // Ownership can change while this client is disconnected. Rejoin as a
        // reader and let the user explicitly take control again.
        accessRef.current = "reader";
        setOwnerViewId(undefined);
        setOwnerLabel(null);
        await client.reconnectTransport?.();
        const seq = pipeline.snapshotSeq;
        const serialized = seq === null ? null : serializeTerminalState(entry.terminal);
        const snapshot = seq !== null && serialized ? { seq, ...serialized, clearMark: pipeline.clearMark } : null;
        const before = ownerEvents;
        const result = await pipeline.attach(true, snapshot, { access: accessRef.current });
        if (active && before === ownerEvents && result.owner_view_id !== undefined) {
          setOwnerViewId(result.owner_view_id);
          setOwnerLabel(result.owner_label ?? null);
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibility);
      subscription.dispose();
      pipeline.dispose();
      pipelineRef.current = null;
      registry.setFitHandler(viewId, null);
      client.sessionUnsubscribe?.({ session_id: sessionId, view_id: viewId });
      void client.sessionDetach({ session_id: sessionId, view_id: viewId }).catch(() => undefined);
      entry.dispose();
    };
  }, [client, sessionId, viewId, registry, title, t]);

  const takeControl = async () => {
    try {
      const result = await client.sessionTakeControl({
        session_id: sessionId,
        view_id: viewId,
        expected_owner: ownerViewId ?? null,
      });
      accessRef.current = "writer";
      // take_control rotates the daemon's epoch; obtain a matching replay
      // epoch before allowing input on this view.
      const pipeline = pipelineRef.current;
      if (!pipeline) return;
      const entry = registry.get(viewId);
      const seq = pipeline.snapshotSeq;
      const serialized = seq === null || !entry ? null : serializeTerminalState(entry.terminal);
      const snapshot = seq !== null && serialized ? { seq, ...serialized, clearMark: pipeline.clearMark } : null;
      await pipeline.attach(true, snapshot, { access: "writer", requireCurrentOwner: true });
      setOwnerViewId(result.owner_view_id);
      setOwnerLabel(null);
      registry.get(viewId)?.terminal.focus?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const send = async (text: string): Promise<boolean> => {
    const pipeline = pipelineRef.current;
    if (!pipeline || !canWrite || phase === "exited") return false;
    try {
      const accepted = await pipeline.sendLargeInput(text);
      if (!accepted && pipeline.sessionEnded) setError(t("mobile.exitedBody"));
      return accepted;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    }
  };

  const aux = (key: MobileAuxKey) => {
    void send(auxiliaryInput(key, ctrl, alt));
    setCtrl(false);
    setAlt(false);
  };

  return (
    <section className="mobile-terminal" aria-label={`${hostName}: ${title}`}>
      <header className="mobile-terminal-header">
        <button type="button" aria-label={t("mobile.back")} onClick={onClose}>‹</button>
        <div><strong>{title}</strong><small>{hostName} · {phase}</small></div>
        <button type="button" onClick={() => setInputMode((value) => !value)}>{inputMode ? t("mobile.directInput") : t("mobile.inputMode")}</button>
      </header>
      {!canWrite && phase !== "exited" ? (
        <div className="mobile-owner" role="status">
          <span>{t("hosts.owner", { name: ownerLabel ?? hostName })}</span>
          <button type="button" onClick={() => void takeControl()}>{t("hosts.takeControl")}</button>
        </div>
      ) : null}
      {error ? <p className="mobile-error" role="alert">{error}</p> : null}
      <div className="mobile-terminal-view" ref={hostRef} onClick={() => {
        if (!inputMode) registry.get(viewId)?.terminal.focus?.();
      }} />
      <div className="mobile-aux" aria-label={t("mobile.auxiliaryKeys")}>
        <button type="button" aria-pressed={ctrl} onClick={() => setCtrl((value) => !value)}>Ctrl</button>
        <button type="button" aria-pressed={alt} onClick={() => setAlt((value) => !value)}>Alt</button>
        {(["esc", "tab", "up", "down", "left", "right", "pipe", "tilde", "slash"] as const).map((key) => (
          <button type="button" key={key} disabled={!canWrite} onClick={() => aux(key)}>
            {{ esc: "Esc", tab: "Tab", up: "↑", down: "↓", left: "←", right: "→", pipe: "|", tilde: "~", slash: "/" }[key]}
          </button>
        ))}
      </div>
      {inputMode ? (
        <form className="mobile-input" onSubmit={(event) => {
          event.preventDefault();
          const value = draft;
          void send(mobileSubmission(value)).then((accepted) => {
            if (accepted) setDraft((current) => current === value ? "" : current);
          });
        }}>
          <textarea
            aria-label={t("mobile.inputLabel")}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={2}
            enterKeyHint="send"
            disabled={!canWrite}
            autoFocus
          />
          <button type="submit" className="primary" disabled={!canWrite || phase === "exited"}>{t("mobile.send")}</button>
        </form>
      ) : null}
    </section>
  );
}
