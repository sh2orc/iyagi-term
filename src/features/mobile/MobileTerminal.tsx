import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { hostErrorText, isConnectionErrorText } from "../hosts/hostErrors";
import { classifyInputRejection } from "../terminal/inputHealth";
import { SessionPipeline, type PipelineMode, type PipelineSnapshot } from "../terminal/pipeline";
import type { TerminalRegistry } from "../terminal/registry";
import { serializeTerminalState } from "../terminal/xtermSetup";
import { panePhaseText } from "../monitor/statusStrings";
import { auxiliaryInput, BRIEF_ABSENCE_MS, mobileSubmission, onForeground, type MobileAuxKey } from "./mobileInput";
import { showMobileForegroundNotification } from "./notifications";
import { draftSendGuard, draftStorageMessage, useDraftStore } from "../summary/draftStore";
import { scopedSessionKey } from "../bridge/hostKeys";
import { refreshSummary, summaryFor, summarySendGuard, useSummaryStore } from "../summary/summaryStore";
import { submitReviewedDraft } from "../summary/draftSubmission";
import { sanitizePasteText } from "../security/paste";
import { CommandEditor, CommandLibrary, safeCommand, type LibraryView } from "../../app/CommandLibrary";
import { confirmationKeys, dismissConfirmation } from "../../app/dialogFocus";
import { useCompositionKeys } from "../../app/useCompositionKeys";
import { currentPlatform, mapShortcut } from "../terminal/shortcuts";
import { usePreferences } from "../../store/preferences";
import "./mobile.css";

/** Same as the desktop's transport check. */
const CONNECTION_CHECK_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 15_000;

export function MobileTerminal({ client, hostId = "local", hostName, title, sessionId, writer, registry, onClose }: {
  client: DaemonClient;
  hostId?: string;
  hostName: string;
  title: string;
  sessionId: string;
  writer: boolean;
  registry: TerminalRegistry;
  onClose(): void;
}): JSX.Element {
  const { t } = useI18n();
  const [viewId] = useState(() => crypto.randomUUID());
  const [phase, setPhase] = useState<PipelineMode | "replaying">("replaying");
  // What went wrong with the last action, until the next one.
  const [error, setError] = useState<string | null>(null);
  // Set while this view is cut off from the host, with the last failure if any.
  const [offline, setOffline] = useState<{ reason: string | null } | null>(null);
  // Only the draft store: a sent draft must not reappear (without its origin) in the box.
  const draft = useDraftStore((state) => state.drafts[scopedSessionKey(hostId, sessionId)]) ?? "";
  const origin = useDraftStore((state) => state.origins[scopedSessionKey(hostId, sessionId)]);
  const draftStorage = useDraftStore((state) => state.storage);
  const draftLost = useDraftStore((state) => state.lost);
  const summary = useSummaryStore((state) => state.records[scopedSessionKey(hostId, sessionId)]);
  const [inputMode, setInputMode] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [ctrl, setCtrl] = useState(false);
  const [alt, setAlt] = useState(false);
  const [ownerViewId, setOwnerViewId] = useState<string | null | undefined>(writer ? viewId : undefined);
  const [ownerLabel, setOwnerLabel] = useState<string | null>(null);
  const [readOnly, setReadOnly] = useState(!writer);
  const [controlPending, setControlPending] = useState(false);
  const pipelineRef = useRef<SessionPipeline | null>(null);
  const submittingRef = useRef(false);
  const accessRef = useRef<"writer" | "reader">(writer ? "writer" : "reader");
  const takingControl = useRef<{ resumeOnDisconnect: boolean } | null>(null);
  const reconnecting = useRef(false);
  const retryNow = useRef<(() => void) | null>(null);
  // This view is, or may be, no longer attached on the host: attach it again.
  const lost = useRef(false);
  const ownerVersion = useRef(0);
  const currentOwner = useRef<string | null | undefined>(writer ? viewId : undefined);
  const hostRef = useRef<HTMLDivElement>(null);
  const canWrite = ownerViewId === viewId && !readOnly;
  const id = useId();
  const library = useRef<HTMLDialogElement>(null);
  const libraryOpener = useRef<HTMLElement | null>(null);
  const compositionKeys = useCompositionKeys();
  const [libraryView, setLibraryView] = useState<LibraryView>();
  useLayoutEffect(() => {
    const dialog = library.current;
    if (libraryView && dialog && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLInputElement>(".palette-input")?.focus();
    }
  }, [libraryView]);
  const canUseAuxiliaryKeys = canWrite && phase !== "exited";

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const entry = registry.acquire(viewId);
    entry.mount(host);
    return () => entry.unmount();
  }, [registry, viewId]);

  const previousInputMode = useRef(inputMode);
  useLayoutEffect(() => {
    const terminal = registry.get(viewId)?.terminal;
    const options = terminal?.options as { disableStdin?: boolean } | undefined;
    const direct = !inputMode && canWrite && phase !== "exited";
    if (options) options.disableStdin = !direct;
    // 직접 입력으로 전환한 순간에만 초점을 옮긴다. 재접속으로 권한이 돌아올 때는 그대로 둔다.
    if (previousInputMode.current && direct) terminal?.focus?.();
    previousInputMode.current = inputMode;
  }, [registry, viewId, inputMode, canWrite, phase]);

  useEffect(() => {
    const entry = registry.acquire(viewId);
    let active = true;
    let ownerEvents = 0;
    lost.current = false;
    reconnecting.current = false;
    // The connection may be dead although it looks alive: redial before use.
    let suspect = false;
    let sessionGone = false;
    // This view had the input when it was cut off, and no other view took it since.
    let resumeControl = false;
    let generation: number | null = null;
    let failures = 0;
    let retryAt = 0;
    const resume = () => {
      if (!active || !resumeControl || lost.current || reconnecting.current || pipeline.isAttachPending
        || pipeline.currentMode !== "live") return;
      resumeControl = false;
      // An older host still names this view as the owner after it came back as a reader.
      if (!currentOwner.current || currentOwner.current === viewId) void takeControl(true);
    };
    const reattach = () => {
      lost.current = true;
      void check();
    };
    const suspendInput = () => {
      // A delayed grant belongs to the previous connection. Only automatic recovery can be retried.
      if (accessRef.current === "writer" || takingControl.current?.resumeOnDisconnect) resumeControl = true;
      if (takingControl.current) {
        takingControl.current = null;
        setControlPending(false);
      }
      accessRef.current = "reader";
      ownerVersion.current += 1;
      pipeline.setReadOnly(true, false);
      setReadOnly(true);
      currentOwner.current = undefined;
      setOwnerViewId(undefined);
      setOwnerLabel(null);
    };
    const retryLater = (cause: unknown) => {
      if (!active) return;
      lost.current = true;
      // A failed status check or initial attach can reach backoff before recover runs.
      if (accessRef.current === "writer" || takingControl.current) suspendInput();
      failures += 1;
      retryAt = performance.now() + Math.min(RECONNECT_MAX_DELAY_MS, 1000 * 2 ** (failures - 1));
      setOffline({ reason: hostErrorText(cause) });
    };
    const attachFailed = (cause: unknown) => {
      if (!(cause instanceof RpcClientError) || cause.retryable) return retryLater(cause);
      // The host answered and refused: trying again would not change that.
      if (!active) return;
      lost.current = false;
      resumeControl = false;
      if (cause.message === "session not found") {
        sessionGone = true;
        setPhase("exited");
        setReadOnly(true);
      }
      setOffline(null);
      setError(hostErrorText(cause));
    };
    const pipeline = new SessionPipeline({
      client,
      sessionId,
      viewId,
      terminal: entry.terminal,
      outputCoalesceMs: 16,
    }, {
      onModeChange: (mode) => {
        if (!active) return;
        setPhase(mode);
        if (mode === "live") resume();
      },
      onExit: () => {
        if (!active) return;
        setPhase("exited");
        void showMobileForegroundNotification(title, t("mobile.exitedBody"));
      },
      onInputError: (cause) => {
        if (!active) return;
        const detached = classifyInputRejection(cause) === "detached";
        if (detached) reattach();
        setError(detached ? t("terminal.input.discardedOnReconnect") : hostErrorText(cause));
      },
      onInputDelivered: () => { if (active) setError(null); },
      onInputOwnershipLost: () => {
        if (active) setError(t(lost.current ? "terminal.input.discardedOnReconnect" : "terminal.input.ownershipLost"));
      },
      onReplayStalled: reattach,
    });
    pipelineRef.current = pipeline;
    pipeline.setReadOnly(accessRef.current === "reader", false);
    registry.setFitHandler(viewId, (dimensions) => pipeline.requestResize(dimensions.cols, dimensions.rows));
    entry.refit();
    const attach = (reset = false, snapshot: PipelineSnapshot | null = null) => {
      const before = ownerEvents;
      return pipeline.attach(reset, snapshot, { access: accessRef.current })
      .then((result) => {
        if (!active) return;
        if (before === ownerEvents && result.owner_view_id !== undefined) {
          currentOwner.current = result.owner_view_id;
          setOwnerViewId(result.owner_view_id);
          setOwnerLabel(result.owner_label ?? null);
          const observing = accessRef.current === "reader" || result.owner_view_id !== viewId;
          if (observing) accessRef.current = "reader";
          pipeline.setReadOnly(observing, false);
          setReadOnly(observing);
        }
        entry.refit();
        lost.current = false;
        failures = 0;
        setOffline(null);
        // Lost input still needs the person; a connection error is settled now.
        setError((current) => isConnectionErrorText(current) ? null : current);
      })
      .catch(attachFailed);
    };
    const subscription = client.events.subscribe((event) => {
      if (sessionGone) return;
      if (event.kind === "session.output" && event.payload.session_id === sessionId) pipeline.handleOutput(event.payload);
      if (event.kind === "session.resize_applied" && event.payload.session_id === sessionId) pipeline.handleResizeApplied(event.payload);
      if (event.kind === "session.exited" && event.payload.session_id === sessionId) pipeline.handleExit(event.payload);
      if (event.kind === "session.owner_changed" && event.payload.session_id === sessionId) {
        ownerEvents += 1;
        ownerVersion.current += 1;
        currentOwner.current = event.payload.owner_view_id;
        if (event.payload.owner_view_id && event.payload.owner_view_id !== viewId) {
          resumeControl = false;
          if (takingControl.current) takingControl.current.resumeOnDisconnect = false;
        }
        const observing = event.payload.owner_view_id !== viewId || accessRef.current === "reader" || !!takingControl.current;
        if (event.payload.owner_view_id !== viewId) accessRef.current = "reader";
        pipeline.setReadOnly(observing, false);
        setReadOnly(observing);
        setOwnerViewId(event.payload.owner_view_id);
        setOwnerLabel(event.payload.new_owner_label ?? null);
      }
      if (event.kind === "session.replay_required" && event.payload.session_id === sessionId && event.payload.view_id === viewId) {
        pipeline.whenReplayRequired(event.payload.epoch, reattach);
      }
    });
    const recover = async (redial: boolean) => {
      lost.current = true;
      setOffline({ reason: null });
      suspendInput();
      try {
        if (redial) await client.reconnectTransport?.();
        suspect = false;
        // Read before attaching: a connection replaced later must be noticed.
        generation = (await client.transportStatus?.())?.generation ?? null;
      } catch (cause) {
        return retryLater(cause);
      }
      const seq = pipeline.snapshotSeq;
      const serialized = seq === null ? null : serializeTerminalState(entry.terminal);
      await attach(true, seq !== null && serialized ? { seq, ...serialized, clearMark: pipeline.clearMark } : null);
    };
    // Nothing tells a view that its connection is gone, so ask while the app is
    // in front. Any other call of this client can also replace the connection.
    let checking = false;
    const check = async () => {
      if (!active || sessionGone || checking || document.hidden || pipeline.isAttachPending
        || pipeline.currentMode === "exited" || performance.now() < retryAt) return;
      checking = true;
      try {
        const status = await client.transportStatus?.();
        if (!active || pipeline.isAttachPending) return;
        const dead = suspect || (!!status && !(status.controlAlive && status.dataAlive));
        const replaced = !!status && generation !== null && status.generation !== generation;
        if (dead || replaced || (lost.current && !takingControl.current)) {
          reconnecting.current = true;
          await recover(dead);
        } else if (status) {
          generation = status.generation;
        }
      } catch (cause) {
        retryLater(cause);
      } finally {
        checking = false;
        if (active) reconnecting.current = false;
      }
      resume();
    };
    void attach().then(check);
    const timer = setInterval(() => void check(), CONNECTION_CHECK_MS);
    retryNow.current = () => {
      retryAt = 0;
      void check();
    };
    const stopForeground = onForeground((awayMs) => {
      if (awayMs > BRIEF_ABSENCE_MS) suspect = true;
      retryNow.current?.();
    });
    return () => {
      active = false;
      retryNow.current = null;
      clearInterval(timer);
      stopForeground();
      subscription.dispose();
      pipeline.dispose();
      pipelineRef.current = null;
      registry.setFitHandler(viewId, null);
      client.sessionUnsubscribe?.({ session_id: sessionId, view_id: viewId });
      void client.sessionDetach({ session_id: sessionId, view_id: viewId }).catch(() => undefined);
      entry.dispose();
    };
  }, [client, sessionId, viewId, registry, title, t]);

  const takeControl = async (resuming = false) => {
    const pipeline = pipelineRef.current;
    if (!pipeline || takingControl.current || reconnecting.current || pipeline.isAttachPending) return;
    const attempt = { resumeOnDisconnect: resuming };
    takingControl.current = attempt;
    const isCurrent = () => takingControl.current === attempt && pipelineRef.current === pipeline;
    setControlPending(true);
    if (!resuming) setError(null);
    const before = ownerVersion.current;
    try {
      const owner = currentOwner.current === viewId ? viewId : (await client.sessionTakeControl({
        session_id: sessionId, view_id: viewId, expected_owner: currentOwner.current ?? null,
      })).owner_view_id;
      if (!isCurrent()) return;
      // take_control rotates the daemon's epoch; obtain a matching replay
      // epoch before allowing input on this view.
      const entry = registry.get(viewId);
      const seq = pipeline.snapshotSeq;
      const serialized = seq === null || !entry ? null : serializeTerminalState(entry.terminal);
      const snapshot = seq !== null && serialized ? { seq, ...serialized, clearMark: pipeline.clearMark } : null;
      const attached = await pipeline.attach(true, snapshot, { access: "writer", requireCurrentOwner: true });
      if (!isCurrent()) return;
      if ((attached.owner_view_id != null && attached.owner_view_id !== viewId)
        || (ownerVersion.current !== before && currentOwner.current !== viewId)) throw new Error(t("terminal.session.attachFailed"));
      accessRef.current = "writer";
      currentOwner.current = owner;
      pipeline.setReadOnly(false, false);
      setReadOnly(false);
      setOwnerViewId(owner);
      setOwnerLabel(null);
      if (!resuming) registry.get(viewId)?.terminal.focus?.();
    } catch (cause) {
      if (!isCurrent()) return;
      // The host may have changed this view's epoch or owner before it failed.
      lost.current = true;
      // Nobody asked for a resume: when it fails, the button is there again.
      if (!resuming) setError(hostErrorText(cause));
    } finally {
      if (takingControl.current === attempt) {
        takingControl.current = null;
        setControlPending(false);
      }
    }
  };

  const send = async (text: string, waitForAcceptance = false, beforeEnqueue?: () => boolean): Promise<boolean> => {
    const pipeline = pipelineRef.current;
    if (!pipeline || !canWrite || phase === "exited") return false;
    try {
      const accepted = await pipeline.sendLargeInput(text, { waitForAcceptance, beforeEnqueue });
      if (!accepted && pipeline.sessionEnded) setError(t("mobile.exitedBody"));
      return accepted;
    } catch (cause) {
      setError(hostErrorText(cause));
      return false;
    }
  };

  const aux = (key: MobileAuxKey) => {
    const applicationCursor = registry.get(viewId)?.terminal.modes?.applicationCursorKeysMode ?? false;
    void send(auxiliaryInput(key, ctrl, alt, applicationCursor));
    setCtrl(false);
    setAlt(false);
  };

  const librarySession = canWrite && !offline && phase === "live" ? sessionId : undefined;
  // 저장 응답이 늦게 와도 팔레트를 다시 열거나 새로 고른 화면을 덮지 않는다.
  const navigate = (next: LibraryView) => {
    setLibraryView(current => current === libraryView ? next : current);
  };
  const libraryProps = libraryView && { client, session: librarySession, target: safeCommand(hostName + " · " + title),
    view: libraryView, navigate, libraryOnly: true };
  const openLibrary = (opener: HTMLElement) => {
    libraryOpener.current = opener;
    setLibraryView({ scope: "templates" });
  };
  const closeLibrary = () => {
    dismissConfirmation(library.current, libraryOpener.current);
    libraryOpener.current = null;
    setLibraryView(undefined);
  };
  const staleDraft = summary && origin && draft &&
    (summary.stale || summary.source_seq !== origin.sourceSeq || summary.updated_at_ms !== origin.updatedAtMs);
  const draftDescription = [error && id + "-error", staleDraft && id + "-stale", draft && id + "-storage"]
    .filter(Boolean).join(" ") || undefined;
  return (
    <section className="mobile-terminal" aria-label={`${hostName}: ${title}`} onKeyDownCapture={e => {
      if (mapShortcut(e, { platform: currentPlatform(), hasSelection: false,
        modalOpen: !!libraryView, imeComposing: e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229,
        overrides: usePreferences.getState().shortcutOverrides }) === "palette") {
        e.preventDefault();
        e.stopPropagation();
        openLibrary(e.target as HTMLElement);
      }
    }}>
      {libraryProps && <dialog ref={library} id={id + "-library"} className="modal mobile-library" data-kind="palette"
        {...compositionKeys} {...confirmationKeys(closeLibrary)}
        aria-label={t("palette.aria")} onClose={() => setLibraryView(undefined)} onTouchStart={e => e.stopPropagation()}>
        <button type="button" aria-keyshortcuts="Escape" onClick={closeLibrary}>{t("mobile.back")}</button>
        {libraryProps.view.edit ? <CommandEditor key={JSON.stringify([hostId, sessionId])} {...libraryProps} /> :
          <CommandLibrary key={libraryProps.view.scope} {...libraryProps} />}
      </dialog>}
      <header className="mobile-terminal-header">
        <button type="button" autoFocus={!writer} aria-label={t("mobile.back")} onClick={onClose}>‹</button>
        <div><strong>{title}</strong><small>{hostName} · {panePhaseText(offline && phase !== "exited" ? "detached" : phase === "replay" ? "replaying" : phase)}</small></div>
        <button type="button" aria-label={t("palette.aria")} aria-haspopup="dialog" aria-expanded={!!libraryView}
          aria-controls={libraryView ? id + "-library" : undefined} title={t("palette.aria")}
          onClick={e => openLibrary(e.currentTarget)}>&gt;_</button>
        <button type="button" onClick={() => setInputMode((value) => !value)}>{inputMode ? t("mobile.directInput") : t("mobile.inputMode")}</button>
      </header>
      {offline && phase !== "exited" ? (
        <div className="mobile-owner" role="status">
          <span>{t("mobile.reconnecting")}{offline.reason ? ` ${offline.reason}` : ""}</span>
          {offline.reason && <button type="button" onClick={() => retryNow.current?.()}>{t("terminal.overlay.retry")}</button>}
        </div>
      ) : !canWrite && phase !== "exited" ? (
        <div className="mobile-owner" role="status">
          <span>{ownerViewId && ownerViewId !== viewId ? t("hosts.owner", { name: ownerLabel ?? ownerViewId }) : t("hosts.noOwner")}</span>
          <button type="button" aria-disabled={controlPending} aria-busy={controlPending} onClick={() => void takeControl()}>
            {t(controlPending ? "hosts.takingControl" : "hosts.takeControl")}
          </button>
        </div>
      ) : null}
      {error ? <p id={id + "-error"} className="mobile-error" role="alert">{error}</p> : null}
      <div className="mobile-terminal-view" ref={hostRef} onClick={() => {
        if (!inputMode) registry.get(viewId)?.terminal.focus?.();
      }} />
      <div className="mobile-aux" role="group" aria-label={t("mobile.auxiliaryKeys")}>
        <button type="button" disabled={!canUseAuxiliaryKeys} aria-pressed={ctrl} onClick={() => setCtrl((value) => !value)}>Ctrl</button>
        <button type="button" disabled={!canUseAuxiliaryKeys} aria-pressed={alt} onClick={() => setAlt((value) => !value)}>Alt</button>
        {(["esc", "tab", "up", "down", "left", "right", "pipe", "tilde", "slash"] as const).map((key) => (
          <button type="button" key={key} disabled={!canUseAuxiliaryKeys} onClick={() => aux(key)}
            aria-label={key === "up" ? t("mobile.keyUp") : key === "down" ? t("mobile.keyDown")
              : key === "left" ? t("mobile.keyLeft") : key === "right" ? t("mobile.keyRight") : undefined}>
            {{ esc: "Esc", tab: "Tab", up: "↑", down: "↓", left: "←", right: "→", pipe: "|", tilde: "~", slash: "/" }[key]}
          </button>
        ))}
      </div>
      {inputMode ? (
        <form className="mobile-input" onSubmit={(event) => {
          event.preventDefault();
          if (submittingRef.current) return;
          if (sanitizePasteText(draft) !== draft) {
            setError(t("mobile.inputControlChars"));
            return;
          }
          submittingRef.current = true;
          setSubmitting(true);
          setError(null);
          const value = draft;
          void (async () => {
            try {
              if (origin) {
                // An AI draft goes only through the guarded send, never session.input.
                const sameDraft = draftSendGuard(hostId, sessionId, value, origin);
                const before = summaryFor(hostId, sessionId);
                const latest = await refreshSummary(client, hostId, sessionId);
                if (!sameDraft()) throw new Error(t("summary.draftChanged"));
                if (latest.stale && !before?.stale) throw new Error(t("summary.stale"));
                if (!before || latest.updated_at_ms !== before.updated_at_ms || latest.source_seq !== before.source_seq) throw new Error(t("summary.changed"));
                const pipeline = pipelineRef.current;
                if (!pipeline || !canWrite || phase === "exited") throw new Error(t("summary.sendNotReady"));
                const sameScreen = summarySendGuard(hostId, sessionId);
                await submitReviewedDraft(pipeline, value, origin.sourceSeq, () => sameDraft() && sameScreen());
                if (sameDraft()) useDraftStore.getState().clearIfUnchanged(hostId, sessionId, value);
              } else if (await send(mobileSubmission(value), true)) {
                useDraftStore.getState().clearIfUnchanged(hostId, sessionId, value);
              }
            } catch (cause) {
              setError(hostErrorText(cause));
            } finally {
              submittingRef.current = false;
              setSubmitting(false);
            }
          })();
        }}>
          {staleDraft ? <span id={id + "-stale"} role="status">{t("summary.stale")}</span> : null}
          {draft ? <small id={id + "-storage"} role="status">{t(draftStorageMessage({ storage: draftStorage, lost: draftLost }))}</small> : null}
          <label className="palette-query-label" htmlFor={id + "-input"}>{t("mobile.inputLabel")}</label>
          <textarea
            id={id + "-input"} aria-describedby={draftDescription}
            value={draft}
            onChange={(event) => useDraftStore.getState().set(hostId, sessionId, event.target.value)}
            rows={2}
            enterKeyHint="send"
            disabled={!canWrite || draftStorage === "loading"}
            autoFocus
          />
          <button type="submit" className="primary" aria-describedby={draftDescription}
            disabled={submitting || !canWrite || phase === "exited" || draftStorage === "loading"}>{t("mobile.send")}</button>
        </form>
      ) : null}
    </section>
  );
}
