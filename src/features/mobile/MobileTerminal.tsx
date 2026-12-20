import { type MutableRefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { hostErrorText, isConnectionErrorText } from "../hosts/hostErrors";
import { classifyInputRejection } from "../terminal/inputHealth";
import { SessionPipeline, type PipelineMode, type PipelineSnapshot } from "../terminal/pipeline";
import { TerminalRegistry } from "../terminal/registry";
import { attachTerminalInputLabel, browserResizeObserverFactory, createDefaultFitAddon, createDefaultTerminalFactory, loadWebglRenderer, serializeTerminalState } from "../terminal/xtermSetup";
import { panePhaseText } from "../monitor/statusStrings";
import { auxiliaryInput, BRIEF_ABSENCE_MS, mobileSubmission, onForeground, type MobileAuxKey } from "./mobileInput";
import { showMobileForegroundNotification } from "./notifications";
import { draftSendGuard, draftStorageMessage, useDraftStore } from "../summary/draftStore";
import { scopedSessionKey } from "../bridge/hostKeys";
import type { HostClientManager } from "../bridge/hostClients";
import { refreshSummary, sameReviewedSummary, summarySendGuard, useSummaryStore } from "../summary/summaryStore";
import { assertDraftSendAvailable, submitReviewedDraft } from "../summary/draftSubmission";
import { bracketedPasteEnabled, sanitizePasteText } from "../security/paste";
import { CommandEditor, CommandLibrary, safeCommand, type LibraryView } from "../../app/CommandLibrary";
import { confirmationKeys, dismissConfirmation } from "../../app/dialogFocus";
import { useCompositionGuard } from "../../app/useCompositionKeys";
import { currentPlatform, mapShortcut } from "../terminal/shortcuts";
import { usePreferences } from "../../store/preferences";
import "./mobile.css";

/** Same as the desktop's transport check. */
const CONNECTION_CHECK_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 15_000;

function createMobileRegistry() {
  return new TerminalRegistry({
    createTerminal: createDefaultTerminalFactory({ platform: "android" }),
    onOpen: attachTerminalInputLabel,
    createFitAddon: createDefaultFitAddon,
    // The keyboard, rotation and the notice above the terminal all change its space.
    createResizeObserver: browserResizeObserverFactory,
    loadRenderer: loadWebglRenderer,
    rendererEnabled: true,
  });
}

export function MobileTerminal({ manager, client, hostId = "local", hostName, title, displayTitle = title, sessionId, writer, registry: source, onClose }: {
  manager?: Pick<HostClientManager, "subscribe" | "hostIds">;
  client: DaemonClient;
  hostId?: string;
  hostName: string;
  title: string;
  displayTitle?: string;
  sessionId: string;
  writer: boolean;
  registry: TerminalRegistry | MutableRefObject<TerminalRegistry | null>;
  onClose(): void;
}): JSX.Element {
  const { t } = useI18n();
  // 첫 터미널에서만 초기화하고 홈 복귀와 세션 전환 사이에도 같은 레지스트리를 쓴다.
  const registry = "current" in source ? (source.current ??= createMobileRegistry()) : source;
  const pending = registry.prepareTerminal?.();
  if (pending) throw pending;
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
  const attachedGeneration = useRef<() => number | null>(() => null);
  // 호스트 재등록이나 직접 입력 전환 후에도 클라이언트와 입력 소유자가 같을 수 있다.
  const draftContextVersion = useRef(0);
  useLayoutEffect(() => manager?.subscribe(registeredId => {
    // 목록 갱신은 등록 ID를 전달하지 않는다. 잠깐 사라진 호스트도 이전 전송을 무효화한다.
    if (registeredId === hostId || !manager.hostIds().includes(hostId)) draftContextVersion.current++;
  }), [manager, hostId]);
  const currentOwner = useRef<string | null | undefined>(writer ? viewId : undefined);
  const hostRef = useRef<HTMLDivElement>(null);
  const canWrite = ownerViewId === viewId && !readOnly;
  const id = useId();
  const retryButton = useRef<HTMLButtonElement>(null);
  const restoreRetryFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreRetryFocus.current) return;
    // 재접속 중 사라진 단추에서만 복귀한다. 다른 곳으로 이동한 사용자나 자동 재접속은 건드리지 않는다.
    if (document.activeElement !== document.body || phase === "exited") {
      restoreRetryFocus.current = false;
      return;
    }
    if (offline && !offline.reason) return;
    // 재연결 직후에는 읽기 전용으로 출력을 복원한 뒤 입력 권한을 되찾는다.
    if (!offline && (phase !== "live" || controlPending)) return;
    restoreRetryFocus.current = false;
    if (offline) retryButton.current?.focus();
    else if (canWrite && inputMode) document.getElementById(id + "-input")?.focus();
    else if (canWrite) registry.get(viewId)?.terminal.focus?.();
  }, [offline, controlPending, canWrite, inputMode, phase, id, registry, viewId]);
  const library = useRef<HTMLDialogElement>(null);
  const libraryOpener = useRef<HTMLElement | null>(null);
  const { keys: compositionKeys, isComposingIn } = useCompositionGuard();
  const [libraryView, setLibraryView] = useState<LibraryView>();
  useLayoutEffect(() => {
    const dialog = library.current;
    if (libraryView && dialog && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLInputElement>(".palette-input")?.focus();
    }
    if (!libraryView?.edit || !dialog) return;
    // 키보드는 입력란에 초점이 간 뒤 편집 창을 줄인다. 다시 초점을 주지 않고 가려진 칸만 드러낸다.
    const observer = new ResizeObserver(() => {
      const field = document.activeElement;
      if (field instanceof HTMLElement && dialog.contains(field) && field.matches("input, textarea")) {
        field.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
    observer.observe(dialog);
    return () => observer.disconnect();
  }, [libraryView]);
  const canUseAuxiliaryKeys = canWrite && phase !== "exited";

  // 입력 권한을 되찾았을 때 이전에 누른 보조 키가 첫 입력에 섞이지 않게 한다.
  useEffect(() => {
    if (canUseAuxiliaryKeys) return;
    setCtrl(false);
    setAlt(false);
  }, [canUseAuxiliaryKeys]);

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
    // 읽기 전용 xterm도 Tab을 가로채므로 직접 입력할 때만 탐색 순서에 둔다.
    const helper = hostRef.current?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
    if (helper) helper.tabIndex = direct ? 0 : -1;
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
    // An omitted IPC generation must not become an unguarded summary read (undefined).
    attachedGeneration.current = () =>
      generation !== null && Number.isSafeInteger(generation) && generation >= 0 ? generation : null;
    let failures = 0;
    let retryAt = 0;
    const resume = () => {
      if (!active || suspect || !resumeControl || lost.current || reconnecting.current || pipeline.isAttachPending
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
      if (!active || suspect) return;
      if (!(cause instanceof RpcClientError) || cause.retryable) return retryLater(cause);
      // The host answered and refused: trying again would not change that.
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
        // 종료 전에 시작한 전송용 재조회가 검토 중인 요약을 덮지 않게 한다.
        draftContextVersion.current++;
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
        if (!active || suspect) return;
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
    const pauseForRecovery = () => {
      lost.current = true;
      setOffline({ reason: null });
      suspendInput();
    };
    // A later healthy reply cannot renew a draft submission from before a failed check.
    const channelsUnavailable = (status?: { controlAlive: boolean; dataAlive: boolean }) =>
      !!client.transportStatus && (status?.controlAlive !== true || status.dataAlive !== true);
    // 상태 조회나 재접속을 기다리는 동안 세션 종료 이벤트가 먼저 도착할 수 있다.
    const canRecover = () => active && !sessionGone && !pipeline.sessionEnded && pipeline.currentMode !== "exited";
    const recover = async (redial: boolean) => {
      if (suspect) setOffline({ reason: null });
      else pauseForRecovery();
      // A second long absence during the dial must request another connection.
      suspect = false;
      try {
        if (redial) await client.reconnectTransport?.();
        if (!canRecover() || suspect) return;
        // Read before attaching: a connection replaced later must be noticed.
        const status = await client.transportStatus?.();
        if (!canRecover() || suspect) return;
        // 재접속한 연결의 세대를 확인하기 전에는 입력 권한을 복구하지 않는다.
        if (channelsUnavailable(status) || (status && (!Number.isSafeInteger(status.generation) || status.generation < 0))) {
          return retryLater(new Error(t("hosts.errorUnreachable")));
        }
        generation = status?.generation ?? null;
      } catch (cause) {
        if (!canRecover()) return;
        if (redial) suspect = true;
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
      if (!canRecover() || checking || document.hidden || pipeline.isAttachPending || performance.now() < retryAt) return;
      checking = true;
      try {
        let status;
        try {
          status = suspect ? undefined : await client.transportStatus?.();
        } catch (cause) {
          // 긴 부재 뒤에는 이전 연결의 조회 실패도 새 연결 시도를 늦추지 않는다.
          if (!suspect) throw cause;
        }
        if (!canRecover() || pipeline.isAttachPending) return;
        const dead = suspect || channelsUnavailable(status);
        const replaced = !!status && generation !== null && status.generation !== generation;
        if (dead || replaced || (lost.current && !takingControl.current)) {
          reconnecting.current = true;
          await recover(dead);
        } else if (status) {
          generation = status.generation;
        }
      } catch (cause) {
        if (canRecover()) retryLater(cause);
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
      if (awayMs > BRIEF_ABSENCE_MS && canRecover()) {
        suspect = true;
        // A status check started before suspension may still be pending.
        pauseForRecovery();
      }
      retryNow.current?.();
    });
    return () => {
      active = false;
      retryNow.current = null;
      attachedGeneration.current = () => null;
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

  const takeControl = async (resuming = false, trigger?: HTMLButtonElement) => {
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
      if (ownerVersion.current !== before && currentOwner.current !== viewId) {
        // A newer owner superseded this grant. Refresh the rotated epoch as a reader.
        lost.current = true;
        return;
      }
      // take_control rotates the daemon's epoch; obtain a matching replay
      // epoch before allowing input on this view.
      const entry = registry.get(viewId);
      const seq = pipeline.snapshotSeq;
      const serialized = seq === null || !entry ? null : serializeTerminalState(entry.terminal);
      const snapshot = seq !== null && serialized ? { seq, ...serialized, clearMark: pipeline.clearMark } : null;
      const attached = await pipeline.attach(true, snapshot, { access: "writer", requireCurrentOwner: true });
      if (!isCurrent()) return;
      // 승인을 받은 뒤에도 쓰기 연결 시점에 소유자가 없으면 입력을 열지 않는다.
      if (attached.owner_view_id !== viewId
        || (ownerVersion.current !== before && currentOwner.current !== viewId)) throw new Error(t("terminal.session.attachFailed"));
      accessRef.current = "writer";
      currentOwner.current = owner;
      pipeline.setReadOnly(false, false);
      setReadOnly(false);
      setOwnerViewId(owner);
      setOwnerLabel(null);
      // 입력창은 권한 반영 후 활성화된다. 요청 중 다른 곳으로 이동한 초점은 유지한다.
      if (!resuming && inputMode) restoreRetryFocus.current = document.activeElement === trigger;
      else if (!resuming) registry.get(viewId)?.terminal.focus?.();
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
  const needsAttention = summary?.needs_attention && origin && draft;
  const showStorage = !!draft || draftStorage === "error";
  const draftDescription = [error && id + "-error", needsAttention && id + "-attention", staleDraft && id + "-stale", showStorage && id + "-storage"]
    .filter(Boolean).join(" ") || undefined;
  return (
    <section className="mobile-terminal" aria-label={`${hostName}: ${displayTitle}`} onKeyDownCapture={e => {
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
        <button type="button" autoFocus={!writer} aria-label={t("mobile.back")}
          onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
          onClick={onClose}>‹</button>
        <div><strong>{displayTitle}</strong><small>{hostName} · {panePhaseText(offline && phase !== "exited" ? "detached" : phase === "replay" ? "replaying" : phase)}</small></div>
        <button type="button" aria-label={t("palette.aria")} aria-haspopup="dialog" aria-expanded={!!libraryView}
          aria-controls={libraryView ? id + "-library" : undefined} title={t("palette.aria")}
          onClick={e => openLibrary(e.currentTarget)}>&gt;_</button>
        <button type="button" onClick={() => {
          draftContextVersion.current++;
          setInputMode((value) => !value);
        }}>{inputMode ? t("mobile.directInput") : t("mobile.inputMode")}</button>
      </header>
      {offline && phase !== "exited" ? (
        <div className="mobile-owner" role="status">
          <span>{t("mobile.reconnecting")}{offline.reason ? ` ${offline.reason}` : ""}</span>
          {offline.reason && <button type="button" ref={retryButton}
            onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
            onClick={event => {
              restoreRetryFocus.current = event.detail === 0 && document.activeElement === event.currentTarget;
              retryNow.current?.();
            }}>{t("terminal.overlay.retry")}</button>}
        </div>
      ) : !canWrite && phase !== "exited" ? (
        <div className="mobile-owner" role="status">
          <span>{ownerViewId && ownerViewId !== viewId ? t("hosts.owner", { name: ownerLabel ?? ownerViewId }) : t("hosts.noOwner")}</span>
          <button type="button" aria-disabled={controlPending} aria-busy={controlPending}
            onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
            onClick={event => {
              if (event.defaultPrevented || event.detail > 1) return;
              void takeControl(false, event.currentTarget);
            }}>
            {t(controlPending ? "hosts.takingControl" : "hosts.takeControl")}
          </button>
        </div>
      ) : null}
      {error ? <p id={id + "-error"} className="mobile-error" role="alert">{error}</p> : null}
      <div className="mobile-terminal-view" ref={hostRef} onClick={() => {
        if (!inputMode) registry.get(viewId)?.terminal.focus?.();
      }} />
      <div className="mobile-aux" role="group" aria-label={t("mobile.auxiliaryKeys")}
        onMouseDown={event => {
          // 직접 입력 중 보조 키를 눌러도 터미널에서 계속 입력할 수 있게 한다.
          if (!inputMode && hostRef.current?.contains(document.activeElement)) event.preventDefault();
        }}
        onFocus={event => {
          if (!event.target.matches(":focus-visible")) return;
          const row = event.currentTarget;
          const bounds = row.getBoundingClientRect();
          const key = event.target.getBoundingClientRect();
          // 일부만 보이는 키도 공통 초점 링(두께 2px + 간격 2px)까지 드러낸다.
          if (key.left < bounds.left + 4) row.scrollLeft += key.left - bounds.left - 4;
          else if (key.right > bounds.right - 4) row.scrollLeft += key.right - bounds.right + 4;

          // 브라우저의 포커스 스크롤은 하단 고정 입력창에 가려진 부분을 고려하지 않는다.
          const form = row.nextElementSibling;
          if (!form) return;
          const overlap = bounds.bottom - form.getBoundingClientRect().top;
          if (overlap > 0) row.parentElement?.scrollBy(0, overlap);
        }}>
        <button type="button" disabled={!canUseAuxiliaryKeys} aria-pressed={ctrl}
          onClick={event => { if (!event.defaultPrevented) setCtrl(value => !value); }}>Ctrl</button>
        <button type="button" disabled={!canUseAuxiliaryKeys} aria-pressed={alt}
          onClick={event => { if (!event.defaultPrevented) setAlt(value => !value); }}>Alt</button>
        {(["esc", "tab", "up", "down", "left", "right", "pipe", "tilde", "slash"] as const).map((key) => (
          <button type="button" key={key} disabled={!canUseAuxiliaryKeys}
            onClick={event => { if (!event.defaultPrevented) aux(key); }}
            onMouseDown={event => {
              // 이력 탐색 뒤에도 입력창에서 같은 커서 위치로 편집을 이어 간다.
              if ((key === "up" || key === "down") && document.activeElement?.id === id + "-input") {
                event.preventDefault();
              }
            }}
            aria-label={key === "up" ? t("mobile.keyUp") : key === "down" ? t("mobile.keyDown")
              : key === "left" ? t("mobile.keyLeft") : key === "right" ? t("mobile.keyRight")
              : key === "pipe" ? t("mobile.keyPipe") : key === "tilde" ? t("mobile.keyTilde")
              : key === "slash" ? t("mobile.keySlash") : undefined}>
            {{ esc: "Esc", tab: "Tab", up: "↑", down: "↓", left: "←", right: "→", pipe: "|", tilde: "~", slash: "/" }[key]}
          </button>
        ))}
      </div>
      {inputMode ? (
        <form className="mobile-input" onSubmit={(event) => {
          if (event.defaultPrevented) return;
          event.preventDefault();
          if (submittingRef.current || isComposingIn(event.currentTarget)) return;
          if (sanitizePasteText(draft) !== draft) {
            setError(t("mobile.inputControlChars"));
            return;
          }
          submittingRef.current = true;
          setSubmitting(true);
          setError(null);
          const value = draft;
          const sameDraft = draftSendGuard(hostId, sessionId, value, origin);
          void (async () => {
            try {
              // 같은 문구라도 AI 제안이 등록되면 이전 화면의 일반 입력으로 보낼 수 없다.
              if (!sameDraft()) throw new Error(t("summary.draftChanged"));
              if (origin) {
                const sessionKey = scopedSessionKey(hostId, sessionId);
                assertDraftSendAvailable(sessionKey);
                // An AI draft goes only through the guarded send, never session.input.
                // Restoring writer access cannot renew a click from before a disconnect.
                const pipeline = pipelineRef.current;
                // 보조 키가 셸 입력을 바꿔도 터미널 출력 순번은 그대로일 수 있다.
                const inputRevision = pipeline?.userInputRevision;
                const version = ownerVersion.current;
                const generation = attachedGeneration.current();
                const context = draftContextVersion.current;
                // 백그라운드에서는 연결 점검이 멈춘다. 복귀 전 도착한 응답으로 전송하지 않는다.
                const sameControl = () => !document.hidden && !lost.current &&
                  pipelineRef.current === pipeline && ownerVersion.current === version &&
                  draftContextVersion.current === context && pipeline?.userInputRevision === inputRevision &&
                  (!manager || manager.hostIds().includes(hostId));
                // 화면에 아직 표시되지 않은 낡음 경고는 사용자가 확인한 것으로 보지 않는다.
                const before = summary;
                // Output can catch up to the summary during refresh without marking it stale.
                const sameScreen = summarySendGuard(hostId, sessionId);
                // 이전 연결의 조회 결과가 현재 요약이나 안내를 덮어쓰지 않게 한다.
                const latest = await refreshSummary(client, hostId, sessionId, sameControl, generation).catch(cause => {
                  if (!sameControl()) throw new Error(t("summary.sendNotReady"));
                  throw cause;
                });
                if (!sameDraft()) throw new Error(t("summary.draftChanged"));
                if (latest.stale && !before?.stale) throw new Error(t("summary.stale"));
                if (!before || !sameReviewedSummary(before, latest)) throw new Error(t("summary.changed"));
                if (!pipeline || !canWrite || phase === "exited" || !sameControl()) throw new Error(t("summary.sendNotReady"));
                if (!sameScreen()) throw new Error(t("summary.stale"));
                await submitReviewedDraft(pipeline, value, origin.sourceSeq,
                  () => sameControl() && sameDraft() && sameScreen(), sessionKey);
                if (sameDraft()) {
                  useDraftStore.getState().clearIfUnchanged(hostId, sessionId, value);
                }
              } else {
                const bracketed = bracketedPasteEnabled(registry.get(viewId)?.terminal);
                if (await send(mobileSubmission(value, bracketed), true) && sameDraft()) {
                  // 같은 내용을 다시 입력해도 이전 전송의 수락 응답으로 새 초안을 지우지 않는다.
                  useDraftStore.getState().clearIfUnchanged(hostId, sessionId, value);
                }
              }
            } catch (cause) {
              setError(hostErrorText(cause));
            } finally {
              submittingRef.current = false;
              setSubmitting(false);
            }
          })();
        }}>
          {needsAttention ? <span id={id + "-attention"} role="status">{t("summary.attentionTitle")}</span> : null}
          {staleDraft ? <span id={id + "-stale"} role="status">{t("summary.stale")}</span> : null}
          {showStorage ? <small id={id + "-storage"} role="status">
            {t(draft ? draftStorageMessage({ storage: draftStorage, lost: draftLost }) : "summary.draftStorageRetry")}
          </small> : null}
          <label className="palette-query-label" htmlFor={id + "-input"}>{t("mobile.inputLabel")}</label>
          <textarea
            {...compositionKeys}
            // IME 조합은 첫 onChange 전에 시작된다. 편집 전의 전송 요청은 되살리지 않는다.
            onCompositionStart={() => {
              // 이전 화면에서 보낸 요청의 응답도 새 조합을 지우지 못하게 한다.
              useDraftStore.beginComposition(hostId, sessionId);
              draftContextVersion.current++;
            }}
            id={id + "-input"} aria-describedby={draftDescription}
            value={draft}
            onKeyDown={event => {
              // 빈 명령창에서만 실행을 중단한다. 편집 중인 문구의 복사는 브라우저에 맡긴다.
              if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey &&
                  (event.code === "KeyC" || event.key.toLowerCase() === "c")) {
                if (!canUseAuxiliaryKeys || phase !== "live" || offline || event.currentTarget.value ||
                    event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
                    (event.currentTarget.form && isComposingIn(event.currentTarget.form))) return;
                event.preventDefault();
                if (!event.repeat) void send("\x03");
                return;
              }
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              // 빈 입력창에서만 화면 방향키와 같은 경로로 셸 이력을 탐색한다.
              if (!canUseAuxiliaryKeys || event.currentTarget.value || event.defaultPrevented ||
                  event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
                  event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
              event.preventDefault();
              aux(event.key === "ArrowUp" ? "up" : "down");
            }}
            onChange={(event) => {
              useDraftStore.getState().set(hostId, sessionId, event.target.value);
            }}
            rows={2}
            enterKeyHint="send"
            disabled={!canWrite || draftStorage === "loading"}
            autoFocus
          />
          <button type="submit" className="primary" aria-describedby={draftDescription}
            // 누르는 중 입력창이 초점을 잃으면 키보드가 닫혀 클릭 전에 전송 버튼이 이동한다.
            onMouseDown={event => {
              if (event.button !== 0 || document.activeElement?.id !== id + "-input") return;
              // 조합 중에는 입력기가 초점 이탈로 마지막 글자를 확정할 수 있게 둔다.
              if (event.currentTarget.form && isComposingIn(event.currentTarget.form)) return;
              event.preventDefault();
            }}
            // 응답이 빨라 전송 잠금이 풀려도 같은 조작으로 재시도하거나 빈 Enter를 보내지 않는다.
            onClick={event => { if (event.detail > 1) event.preventDefault(); }}
            onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
            // 전송 중에는 submittingRef로 중복 제출을 막고 키보드 초점은 유지한다.
            aria-busy={submitting} aria-disabled={submitting || undefined}
            disabled={!canWrite || phase === "exited" || draftStorage === "loading"}>{t("mobile.send")}</button>
        </form>
      ) : null}
    </section>
  );
}
