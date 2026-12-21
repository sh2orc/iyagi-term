/**
 * 관리 실행 대화상자 (04 §1: 프로필 선택 → cwd/argv/자원 정책 확인 →
 * 실행 → 큐 또는 터미널 연결).
 *
 * - 프로필 목록은 profileStore(localStorage 지속화)에서 온다.
 * - argv는 프로필 고정 prefix(interpreter prefix 포함) + 추가 인수로
 *   편집하며 256개/64 KiB 예산을 클라이언트에서 검증한다.
 * - 자원 정책은 enforcement 세그먼트 + snapshot.capabilities의 실제
 *   지원 현실을 보여 준다. require + 미지원/권한 필요 상한 요청은 실행
 *   전에 차단하고 CAPABILITY_UNAVAILABLE 설명을 낸다(daemon도 같은
 *   코드로 거부한다).
 * - 실행 결과: session이 있으면(즉시 입장 허용) pane에 writer로 연결,
 *   없으면(대기) queue drawer만 열고 placeholder pane은 만들지 않는다.
 * - 일반 실행(direct shell) 안내 카드: 관측은 session 단위이며 관리
 *   실행은 전용 PTY/OS 그룹 attribution임을 구분해 안내한다(04 §5).
 *
 * Modals.tsx의 기존 폼을 대체하는 drop-in이다. client/probe는 props가
 * 우선, 없으면 setManagedRunDeps로 wiring된 값을 쓴다.
 */

import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { RpcClientError, type DaemonClient, type LaunchOutcome } from "../daemon/client";
import type { Capabilities } from "../../generated/Capabilities";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { ControllerContext } from "../../app/controllerContext";
import { detectPlatform, type Platform } from "../terminal/shortcuts";
import type { SystemProbe } from "../profiles/probeTypes";
import { useProfilesStore } from "../profiles/profileStore";
import { CLI_KIND_LABELS, type LaunchProfile } from "../profiles/types";
import { argvBudgetMessage, parseArgvText, validateArgvBudget, validateProfileForLaunch, type PlatformFlag } from "../profiles/validation";
import { draftToNumericPolicy, fromProfilePolicy, type PolicyDraft } from "../profiles/policyDraft";
import { PolicyEditor } from "../profiles/PolicyEditor";
import { capabilityGate } from "../profiles/capabilityUi";
import { CompatibilityMatrix } from "../profiles/CompatibilityMatrix";
import { ProfileForm } from "../profiles/ProfileForm";
import { getManagedRunDeps } from "./managedRunDeps";
import { composeLaunchRequest } from "./launchComposer";
import { CLAUDE_PROVIDER_DAEMON_OUTDATED_KEY, claudeProviderFor, claudeProviderName } from "./claudeProvider";
import { formatLaunchError } from "./managedRunErrors";
import { formatGiB } from "../monitor/format";
import { usePreferences } from "../../store/preferences";
import { autonomyEnabled, effectiveLaunchCommand, sandboxPreference } from "./autonomy";
import { AutonomyToggle } from "./AutonomyToggle";
import { HostSelect } from "../hosts/HostSelect";
import { placementSnapshot, type HostClientManager } from "../bridge/hostClients";
import "../profiles/profiles.css";

export interface ManagedRunDialogProps {
  onClose?: () => void;
  onOpenProfiles?: () => void;
  onOpenCompatibility?: () => void;
  /** 없으면 managedRunDeps seam 사용. 둘 다 없으면 실행 버튼 비활성화. */
  client?: DaemonClient | null;
  hosts?: HostClientManager;
  probe?: SystemProbe | null;
  platform?: Platform;
  /** snapshot capabilities 초기값(이미 알고 있을 때). 없으면 mount 후 systemSnapshot으로 조회. */
  capabilities?: Capabilities | null;
  /**
   * 프로필 목록 override(제어형 마운트/테스트). 없으면 profileStore에서 읽는다.
   * 참고: zustand v4는 SSR(renderToString)에서 생성 시점 state만 보여 주므로
   * 서버 렌더 시험은 이 prop으로 상태를 주입한다.
   */
  profiles?: LaunchProfile[] | null;
  /** 실행 결과 라우팅 override(테스트/커스텀 wiring). 기본: pane 연결 또는 큐. */
  onLaunched?: (outcome: LaunchOutcome, hostId: string) => void;
}

function detectPlatformSafe(): Platform {
  try {
    if (typeof navigator !== "undefined") {
      return detectPlatform(navigator.userAgent, navigator.platform);
    }
  } catch {
    // navigator 없는 환경(ssr 테스트) — Windows 규칙으로 안전하게.
  }
  return "windows";
}

function makeUuid(): () => string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return () => cryptoApi.randomUUID!();
  }
  let n = 0;
  return () => `req-${Date.now().toString(36)}-${++n}`;
}

const UUID = makeUuid();

export function ManagedRunDialog(props: ManagedRunDialogProps): JSX.Element {
  const { t } = useI18n();
  const deps = getManagedRunDeps();
  const localClient = props.client !== undefined ? props.client : (deps?.client ?? null);
  const probe = props.probe !== undefined ? props.probe : (deps?.probe ?? null);
  const controller = useContext(ControllerContext);
  const hosts = props.hosts ?? controller?.hostManager;
  const [targetHost, setTargetHost] = useState("local");
  const targetRef = useRef(targetHost);
  targetRef.current = targetHost;
  const requestGeneration = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; requestGeneration.current += 1; }; }, []);
  const client = targetHost === "local" ? localClient : hosts?.has(targetHost) ? hosts.get(targetHost) : null;
  const localPlatform: Platform = props.platform ?? detectPlatformSafe();

  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const close = props.onClose ?? closeModal;
  const storeProfiles = useProfilesStore((s) => s.profiles);
  const profiles = props.profiles ?? storeProfiles;
  const [selection, setSelection] = useState<{ id: string; overrides: Partial<PolicyDraft>; awaitingProgram?: boolean }>(
    () => {
      const first = profiles[0];
      return {
        id: first?.id ?? "",
        overrides: {},
        awaitingProgram: first?.descriptor.program === "" && first.descriptor.kind !== "custom" && first.label === first.descriptor.kind,
      };
    },
  );
  const profile = profiles.find((p) => p.id === selection.id) ?? profiles[0] ?? null;
  const profileId = profile?.id ?? "";
  const switchProfile = (id: string): void => setSelection({ id, overrides: {} });
  // 설정 탭이 열린 채 프로필 목록이 바뀌면, 새 선택에 이전 실행의 자원 설정이 남지 않게 한다.
  if (selection.id !== profileId) {
    switchProfile(profileId);
  } else if (selection.awaitingProgram && targetHost === "local") {
    // 빈 기본 프로필로 시작한 경우에만 먼저 준비된 로컬 CLI를 한 번 선택한다.
    const ready = profiles.find(p => p.label === p.descriptor.kind && p.descriptor.kind !== "custom" &&
      validateProfileForLaunch(p, localPlatform === "windows" ? "windows" : "other").ok);
    if (ready) switchProfile(ready.id);
  }
  const keepProfile = () => {
    if (selection.awaitingProgram) setSelection(s => ({ ...s, awaitingProgram: false }));
  };
  const policyDraft = useMemo(
    () => ({ ...fromProfilePolicy(profile?.policy ?? null), ...selection.overrides }),
    [profile?.policy, selection.overrides],
  );
  const terminalCwd = useWorkbenchStore((s) => {
    const pane = s.focusedLeafId ? s.panes[s.focusedLeafId] : null;
    return pane && (pane.hostId ?? "local") === targetHost ? pane.cwd : null;
  });

  const [cwdDrafts, setCwdDrafts] = useState<Record<string, string>>({});
  const cwdDraft = cwdDrafts[targetHost] ?? null;
  const setCwdDraft = (value: string | null) => setCwdDrafts((current) => {
    const next = { ...current };
    if (value === null) delete next[targetHost];
    else next[targetHost] = value;
    return next;
  });
  const cwdHintId = useId();
  const programErrorId = useId();
  const argvBudgetId = useId();
  const launchFormId = useId();
  // 호스트별 경로나 프로그램 전용 옵션이 다른 명령에 섞이지 않도록 한다.
  const [argvDrafts, setArgvDrafts] = useState(() => new Map<string, string>());
  const argvKey = JSON.stringify([
    targetHost, profileId, profile?.descriptor.program, profile?.descriptor.argv_prefix,
    profile?.interpreter?.executable, profile?.interpreter?.scriptArgvPrefix,
  ]);
  const argvText = argvDrafts.get(argvKey) ?? "";
  const setArgvText = (value: string) => setArgvDrafts(current => new Map(current).set(argvKey, value));
  const [priority, setPriority] = useState(1);
  const [capabilityState, setCapabilityState] = useState<{ hostId: string; value: Capabilities | null }>({ hostId: "local", value: props.capabilities ?? null });
  const capabilities = capabilityState.hostId === targetHost ? capabilityState.value : null;
  const remotePlatform = capabilities?.platform.toLowerCase();
  const knownRemotePlatform = remotePlatform === "windows" || remotePlatform === "win32" || remotePlatform === "linux" || remotePlatform === "macos" || remotePlatform === "darwin";
  const platformFlag: PlatformFlag = targetHost === "local" ? (localPlatform === "windows" ? "windows" : "other") : (remotePlatform === "windows" || remotePlatform === "win32" ? "windows" : "other");
  const [capabilitiesError, setCapabilitiesError] = useState<string | null>(null);
  const [capabilitiesAttempt, setCapabilitiesAttempt] = useState(0);
  const [retryingCapabilities, setRetryingCapabilities] = useState(false);
  const retryCapabilities = useRef<HTMLButtonElement>(null);
  const cwdInput = useRef<HTMLInputElement>(null);
  const [launchError, setLaunchError] = useState<{ message: string; cwd?: string; program?: string } | null>(null);
  const [launching, setLaunching] = useState(false);
  const launchingRef = useRef(false);
  const submitButton = useRef<HTMLButtonElement>(null);
  const restoreSubmitFocus = useRef(false);
  useEffect(() => {
    if (launching || !restoreSubmitFocus.current) return;
    restoreSubmitFocus.current = false;
    const button = submitButton.current;
    if (!launchError || !button || button.disabled) return;
    // 등록 중 비활성화로 잃은 초점만 복구한다. 오류 문구가 버튼을 화면 밖으로 밀 수도 있다.
    if (document.activeElement === document.body) button.focus();
    if (document.activeElement === button) button.scrollIntoView?.({ block: "nearest" });
  }, [launching, launchError]);
  const [acceptedHostChanged, setAcceptedHostChanged] = useState(false);
  const acceptedHostChangedRef = useRef(false);

  useEffect(() => {
    if (!client) return;
    let alive = true;
    (targetHost === "local" ? client.systemSnapshot() : placementSnapshot(client))
      .then((snapshot) => {
        if (!alive) return;
        if (retryCapabilities.current === document.activeElement) cwdInput.current?.focus();
        setRetryingCapabilities(false);
        setCapabilityState({ hostId: targetHost, value: snapshot.capabilities });
        setCapabilitiesError(null);
      })
      .catch((error: unknown) => {
        if (alive) {
          setRetryingCapabilities(false);
          setCapabilityState({ hostId: targetHost, value: null });
          const message = t("managed.errorCapabilities");
          const detail = error instanceof Error ? error.message : "";
          setCapabilitiesError(detail ? `${message} · ${detail}` : message);
        }
      });
    return () => {
      alive = false;
    };
  }, [client, targetHost, capabilitiesAttempt]);

  const fullAutonomy = usePreferences((s) => profile ? autonomyEnabled(profile.descriptor.kind, s) : false);
  // One object per change of its three switches (a selector must not return a fresh object).
  const sandbox = usePreferences((s) => profile ? sandboxPreference(profile.descriptor.kind, s) : true);
  const sandboxNetwork = usePreferences((s) => s.codexSandboxNetwork);
  const autonomy = useMemo(
    () => ({ enabled: fullAutonomy, sandbox, network: sandboxNetwork }),
    [fullAutonomy, sandbox, sandboxNetwork],
  );
  // Claude 프로필만 제공자 라우팅(Z.ai) 대상. 데몬 지원은 방금 조회한 capabilities가
  // 우선이고, 아직 없으면 snapshot 미러(workbenchStore)를 쓴다. 구 데몬이면
  // 실행 버튼을 잠근다 — 조용히 Anthropic으로 떨어지지 않는다.
  const storeRouting = useWorkbenchStore((s) => s.claudeProviderRouting);
  const storeMinimax = useWorkbenchStore((s) => s.claudeMinimaxRouting);
  const claudeProviderPref = usePreferences((s) => s.claudeProvider);
  const zaiMainModel = usePreferences((s) => s.zaiMainModel);
  const minimaxMainModel = usePreferences((s) => s.minimaxMainModel);
  const routingCapability = capabilities ? capabilities.claude_provider_routing === true : storeRouting;
  const minimaxCapability = capabilities ? capabilities.claude_minimax_routing === true : storeMinimax;
  const routing = useMemo(
    () =>
      profile
        ? claudeProviderFor(
            profile.descriptor.kind,
            { claudeProvider: claudeProviderPref, zaiMainModel, minimaxMainModel },
            routingCapability,
            minimaxCapability,
          )
        : null,
    [profile, claudeProviderPref, zaiMainModel, minimaxMainModel, routingCapability, minimaxCapability],
  );
  const routingRefused = routing !== null && !routing.ok;
  const claudeProvider = routing?.ok ? routing.provider : null;
  const extraArgs = useMemo(() => parseArgvText(argvText), [argvText]);
  const effective = profile ? effectiveLaunchCommand(profile, extraArgs, autonomy) : null;
  const budget = effective ? validateArgvBudget(effective.argv) : null;
  const programCheck = profile ? validateProfileForLaunch(profile, platformFlag) : null;
  const defaultCwd = (targetHost === "local" ? profile?.cwd.trim() : "") || terminalCwd?.trim() || "";
  const cwdValue = cwdDraft ?? defaultCwd;
  const launchCwd = cwdValue.trim() || defaultCwd;
  const showCwdHint = !cwdValue.trim() && !!defaultCwd;

  const numericPolicy = useMemo(() => draftToNumericPolicy(policyDraft), [policyDraft]);
  const compose = useMemo(
    () =>
      profile
        ? composeLaunchRequest(
            targetHost === "local" ? profile : { ...profile, cwd: "" },
            { profileId: profile.id, cwd: launchCwd, extraArgv: extraArgs, fullAutonomy: autonomy, claudeProvider, priority, policy: numericPolicy, cols: 80, rows: 24 },
            { uuid: UUID, platform: platformFlag },
          )
        : null,
    [profile, launchCwd, extraArgs, autonomy, claudeProvider, priority, numericPolicy, platformFlag, targetHost],
  );
  const composeRef = useRef(compose);
  composeRef.current = compose;

  const gate = capabilities
    ? capabilityGate(numericPolicy, capabilities)
    : { blocked: false, message: null as string | null, blockedLimits: [] };
  const composeErrors = compose && !compose.ok ? compose.errors : [];
  const cwdError = (compose && !compose.ok ? compose.cwdError : undefined)
    ?? (launchError?.cwd === launchCwd ? launchError.message : undefined);
  const otherErrors = cwdError ? composeErrors.filter(error => error !== cwdError) : composeErrors;
  const programInvalid = programCheck !== null && !programCheck.ok;
  const programError = programInvalid ? programCheck.message
    : launchError?.program && launchError.program === effective?.program ? launchError.message : null;
  const canLaunch =
    !!client && !!compose?.ok && !gate.blocked && !launching && !acceptedHostChanged && !programInvalid && budget?.ok !== false && !routingRefused &&
    (targetHost === "local" || (!!capabilities && knownRemotePlatform));

  /**
   * 이 컴퓨터가 받을 수 없는 크기의 예약은 데몬이 거절하지 않고 받을 수 있는 최대로
   * 줄여 받는다(effective_policy) — 줄었으면 그 값을 알린다.
   */
  const fittedNotice = (outcome: LaunchOutcome): string | null => {
    const asked = Number(compose?.ok ? compose.request.policy.reservation_bytes : NaN);
    const got = Number(outcome.effective_policy?.reservation_bytes);
    return Number.isFinite(asked) && Number.isFinite(got) && got < asked
      ? t("managed.reservationFitted", { size: formatGiB(got) })
      : null;
  };

  const routeOutcome = (outcome: LaunchOutcome, hostId: string): void => {
    const store = useWorkbenchStore.getState();
    if (controller && controller.registerWorkloadHost(outcome.workload_id, outcome.session_id, hostId) === false) {
      store.toggleQueueDrawer(true);
      controller.toast(t("managed.routeConflict"));
      return;
    }
    if (props.onLaunched) {
      props.onLaunched(outcome, hostId);
      return;
    }
    const notify = (message: string): void => {
      if (controller) controller.toast(message);
      else store.setToast(message);
    };
    const fitted = fittedNotice(outcome);
    if (outcome.session_id) {
      // 즉시 입장 허용 — 전용 PTY에 writer로 연결(04 §1).
      if (controller) {
        controller.attachSessionToNewPane(outcome.session_id, outcome.workload_id, hostId);
      } else {
        store.toggleQueueDrawer(true);
      }
      if (fitted) notify(fitted);
      return;
    }
    // 대기: placeholder pane/PTY를 미리 만들지 않는다(04 §1, U14).
    store.toggleQueueDrawer(true);
    notify(fitted ? `${t("managed.queuedToast")} · ${fitted}` : t("managed.queuedToast"));
  };

  const submit = async (): Promise<void> => {
    if (launchingRef.current || acceptedHostChangedRef.current || !client || !compose || !compose.ok || gate.blocked || routingRefused || (targetHost !== "local" && (!capabilities || !knownRemotePlatform))) return;
    setLaunchError(null);
    launchingRef.current = true;
    restoreSubmitFocus.current = document.activeElement === submitButton.current;
    const hostId = targetHost;
    const hostLabel = hostId === "local" ? t("hosts.local") : `${hosts?.hosts().find((host) => host.host_id === hostId)?.name ?? hostId} (${hostId})`;
    const generation = requestGeneration.current;
    // 같은 클라이언트를 재사용해도 실행 요청과 응답은 제출 당시 등록에만 속한다.
    const registration = hostId === "local" ? undefined : hosts?.registrationToken?.(hostId);
    const sameRemote = (): boolean => {
      try {
        return !!hosts?.has(hostId) && hosts.get(hostId) === client && hosts.registrationToken?.(hostId) === registration;
      } catch { return false; }
    };
    setLaunching(true);
    let awaitingLaunch = false;
    try {
      if (hostId !== "local") {
        const latest = await placementSnapshot(client).catch((error: unknown) => {
          const detail = error instanceof Error && error.message ? ` · ${error.message}` : "";
          throw new Error(`${t("managed.errorCapabilities")} ${t("managed.retryBeforeLaunch")}${detail}`);
        });
        if (!mounted.current || generation !== requestGeneration.current || targetRef.current !== hostId) return;
        if (composeRef.current !== compose || !sameRemote()) throw new Error(t("managed.remoteChanged"));
        if (latest.capabilities.platform !== capabilities?.platform || capabilityGate(numericPolicy, latest.capabilities).blocked ||
            (!!compose.request.claude_provider && !(compose.request.claude_provider.kind === "minimax_m_plan"
              ? latest.capabilities.claude_minimax_routing : latest.capabilities.claude_provider_routing))) throw new Error(t("managed.remoteChanged"));
      }
      awaitingLaunch = true;
      const outcome = await client.workloadLaunch(compose.request);
      if (!outcome || typeof outcome.workload_id !== "string" || !outcome.workload_id.trim()) throw new Error("Malformed launch response");
      awaitingLaunch = false;
      if (hostId !== "local" && !sameRemote()) {
        acceptedHostChangedRef.current = true;
        const message = t("managed.acceptedHostChanged", { host: hostLabel });
        if (mounted.current) {
          setAcceptedHostChanged(true);
          setLaunchError({ message });
        } else {
          useWorkbenchStore.getState().setToast(message);
        }
        return;
      }
      close();
      routeOutcome(outcome, hostId);
    } catch (error) {
      // These rejections occur before a managed workload is admitted. Other
      // errors can occur after its intent was recorded or a process started.
      const definitelyRejected = error instanceof RpcClientError &&
        (error.code === "PROGRAM_NOT_FOUND" || error.code === "CWD_UNAVAILABLE" ||
          error.code === "RESOURCE_UNSCHEDULABLE" || error.code === "QUEUE_FULL" ||
          (error.code === "CAPABILITY_UNAVAILABLE" && compose.request.policy.enforcement === "require" &&
            !!error.details?.missing?.length));
      if (awaitingLaunch && !definitelyRejected) {
        // The request may already have started and reserved resources. Keep
        // this dialog from submitting a different request until it is checked.
        acceptedHostChangedRef.current = true;
        const message = t("managed.launchOutcomeUnknown", { host: hostLabel });
        if (mounted.current) {
          setAcceptedHostChanged(true);
          setLaunchError({ message });
        } else {
          useWorkbenchStore.getState().setToast(message);
        }
      } else if (mounted.current) {
        const message = formatLaunchError(error);
        // 응답 전에 경로나 프로그램을 바꿨다면 새 입력을 오류로 표시하지 않고 실행 실패만 알린다.
        if (awaitingLaunch && error instanceof RpcClientError && error.code === "CWD_UNAVAILABLE" &&
            composeRef.current?.ok && composeRef.current.request.cwd === launchCwd) {
          setLaunchError({ message, cwd: launchCwd });
        } else if (awaitingLaunch && error instanceof RpcClientError && error.code === "PROGRAM_NOT_FOUND" &&
            composeRef.current?.ok && composeRef.current.request.program === compose.request.program) {
          setLaunchError({ message, program: compose.request.program });
        } else setLaunchError({ message });
      }
    } finally {
      launchingRef.current = false;
      if (mounted.current) setLaunching(false);
    }
  };

  const fixedPrefix = profile
    ? effectiveLaunchCommand(profile, [], autonomy).argv
    : [];

  const launchForm = (
    <form
      id={launchFormId}
      className="managed-form managed-run"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h2 id="managed-run-title">{t("managed.title")}</h2>

      {hosts ? <label>{t("managed.host")}<HostSelect manager={hosts} value={targetHost} disabled={launching || acceptedHostChanged} ariaLabel={t("managed.host")} onChange={(hostId) => {
        requestGeneration.current += 1;
        targetRef.current = hostId;
        setTargetHost(hostId);
        setRetryingCapabilities(false);
        setCapabilitiesError(null);
        setLaunchError(null);
      }} /></label> : null}
      {targetHost !== "local" ? <p className="muted">{t("managed.remoteNote")}</p> : null}

      {!client ? <p className="workload-notice notice-warn">{t("managed.noDaemon")}</p> : null}

      <label>
        {t("managed.profile")}
        <select value={profileId} onChange={(e) => switchProfile(e.target.value)} aria-label={t("managed.profileAria")}
          aria-invalid={programError ? true : undefined} aria-describedby={programError ? programErrorId : undefined}>
          {profiles.map((p) => {
            const cli = CLI_KIND_LABELS[p.descriptor.kind];
            const label = p.label === cli ? p.label : `${p.label} · ${cli}`;
            return <option key={p.id} value={p.id}>{label} — {p.descriptor.program || t("managed.noProgram")}</option>;
          })}
          {profiles.length === 0 ? <option value="">{t("managed.noProfiles")}</option> : null}
        </select>
      </label>

      {programError ? (
        <div className="workload-notice notice-warn" role="alert">
          <pre id={programErrorId}>{programError}</pre>
          {/* 경로 칸은 이 양식이 아니라 프로필에 있다 — 같은 단추가 긴 양식 맨 아래에만 있어 찾기 어려웠다. */}
          {props.onOpenProfiles ? <button type="button" onClick={props.onOpenProfiles}>{t("managed.editProfile")}</button> : null}
        </div>
      ) : null}

      {routingRefused ? (
        <div className="workload-notice notice-warn" role="alert">
          <pre>{t(CLAUDE_PROVIDER_DAEMON_OUTDATED_KEY)}</pre>
        </div>
      ) : claudeProvider ? (
        <p className="muted">{t("managed.claudeProviderRouted", { provider: claudeProviderName(claudeProvider), model: claudeProvider.main_model })}</p>
      ) : null}

      <details className="direct-shell-guide">
        <summary>{t("managed.guide.title")}</summary>
        <p className="muted">{t("managed.guide.body")}</p>
      </details>

      <label>
        {t("managed.cwdLabel")}
        <input
          ref={cwdInput}
          value={cwdValue}
          onChange={(e) => setCwdDraft(e.target.value)}
          placeholder={defaultCwd ? undefined : platformFlag === "windows" ? "D:\\project\\iyagi" : "/home/user/project"}
          aria-label={t("managed.cwdAria")}
          aria-invalid={cwdError ? true : undefined}
          aria-describedby={cwdError || showCwdHint ? cwdHintId : undefined}
        />
        {cwdError ? (
          <small id={cwdHintId} className="workload-notice notice-warn" role="alert">{cwdError}</small>
        ) : showCwdHint && (
          <small id={cwdHintId} className="muted managed-cwd-hint">
            {t("managed.cwdDefaultHint", { path: launchCwd })}
          </small>
        )}
      </label>

      {terminalCwd || profile?.cwd ? (
        <div className="modal-actions" role="group" aria-label={t("managed.cwdAria")}>
          {terminalCwd ? (
            <button type="button" disabled={cwdValue === terminalCwd} title={terminalCwd} onClick={() => setCwdDraft(terminalCwd)}>
              {t("managed.useTerminalCwd")}
            </button>
          ) : null}
          {profile?.cwd && profile.cwd !== terminalCwd ? (
            <button type="button" disabled={cwdValue === profile.cwd} title={profile.cwd} onClick={() => setCwdDraft(profile.cwd)}>
              {t("managed.useProfileCwd")}
            </button>
          ) : null}
        </div>
      ) : null}

      {profile ? <AutonomyToggle kind={profile.descriptor.kind} description inlineRetry disabled={launching} /> : null}

      <fieldset className="argv-editor">
        <legend>{t("managed.argvLegend")}</legend>
        {fixedPrefix.length > 0 ? (
          <div className="argv-fixed">
            <span className="muted">{t("managed.fixedPrefix")}</span>
            <pre>{fixedPrefix.join("\n")}</pre>
          </div>
        ) : null}
        <label>
          {t("managed.extraArgs")}
          <textarea value={argvText} onChange={(e) => { keepProfile(); setArgvText(e.target.value); }} rows={2} aria-label={t("managed.extraArgsAria")}
            aria-describedby={budget ? argvBudgetId : undefined} aria-invalid={budget && !budget.ok ? true : undefined} />
        </label>
        {budget ? (
          <p id={argvBudgetId} className="muted">
            {t("managed.argvBudget", {
              count: budget.count,
              maxCount: budget.maxCount,
              bytes: budget.bytes,
              maxBytes: budget.maxBytes,
            })}
            {budget.ok ? null : ` — ${argvBudgetMessage(budget)}`}
          </p>
        ) : null}
        {effective ? (
          <p className="muted">
            {t("managed.effectiveCommand")} <code>{[effective.program, ...effective.argv].join(" ")}</code>
          </p>
        ) : null}
      </fieldset>

      <PolicyEditor
        draft={policyDraft}
        onChange={(patch) => setSelection((s) => ({ ...s, awaitingProgram: false, overrides: { ...s.overrides, ...patch } }))}
        capabilities={capabilities}
        idPrefix="managed-run"
      />
      {capabilitiesError ? (
        <div className="workload-notice notice-warn">
          {retryingCapabilities ? <p role="status">{t("library.loading")}</p> : <p role="alert">{capabilitiesError}</p>}
          <button type="button" ref={retryCapabilities} aria-disabled={retryingCapabilities} aria-busy={retryingCapabilities}
            onClick={() => {
              if (retryingCapabilities) return;
              setRetryingCapabilities(true);
              setCapabilitiesAttempt(n => n + 1);
            }}>
            {t("managed.retryCapabilities")}
          </button>
        </div>
      ) : null}

      <label>
        {t("managed.priority")}
        <select value={priority} onChange={(e) => setPriority(Number(e.target.value))} aria-label={t("managed.priority")}>
          <option value={0}>{t("managed.priorityHigh")}</option>
          <option value={1}>{t("managed.priorityNormal")}</option>
          <option value={2}>{t("managed.priorityLow")}</option>
        </select>
      </label>

      {gate.blocked && gate.message ? (
        <div className="workload-notice notice-warn" role="alert">
          <pre>{gate.message}</pre>
        </div>
      ) : null}
      {otherErrors.length > 0 ? (
        <div className="workload-notice notice-warn" role="alert">
          <pre>{otherErrors.join("\n")}</pre>
        </div>
      ) : null}
      {launchError && !launchError.cwd && !launchError.program ? (
        <div className="workload-notice notice-warn" role="alert">
          <pre>{launchError.message}</pre>
        </div>
      ) : null}

      <p className="muted">{t("managed.queueNote")}</p>
    </form>
  );

  return (
    <div className="managed-form">
      {launchForm}
      {props.onOpenProfiles ? <button type="button" onClick={props.onOpenProfiles}>{t("managed.editProfile")}</button> : <details className="profile-edit" onChangeCapture={keepProfile}>
        <summary>{t("managed.editProfile")}</summary>
        <ProfileForm
          key={profile?.id ?? "new"}
          profile={profile}
          probe={probe}
          platform={platformFlag}
          capabilities={capabilities}
          onSaved={() => undefined}
        />
      </details>}

      {props.onOpenCompatibility ? <button type="button" onClick={props.onOpenCompatibility}>{t("managed.compatMatrix")}</button> : <details className="compat-section">
        <summary>{t("managed.compatMatrix")}</summary>
        <CompatibilityMatrix capabilities={capabilities} />
      </details>}

      <div className="modal-actions">
        <button type="button" onClick={close}>
          {t("managed.cancel")}
        </button>
        <button
          type="submit"
          form={launchFormId}
          ref={submitButton}
          disabled={!canLaunch}
          title={gate.blocked ? gate.message ?? undefined : composeErrors[0]}
        >
          {t("managed.submit")}
        </button>
      </div>
    </div>
  );
}
