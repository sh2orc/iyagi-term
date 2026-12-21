/**
 * Workbench (04-ui.md §1): 상단(탭·새 터미널·관리 실행),
 * 중앙 분할 터미널, 하단 28px resource strip, 우측 drawer(기본 닫힘).
 *
 * 전역 keydown: 앱 단축키에 일치할 때만 preventDefault(04 §3).
 * IME composition 상태를 중앙 key handler에 전달한다(04 §3).
 */

import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import type { DaemonClient } from "../features/daemon/client";
import type { HostClientManager } from "../features/bridge/hostClients";
import { SessionController } from "../features/terminal/sessionController";
import { TerminalRegistry } from "../features/terminal/registry";
import { watchRendererRecovery } from "../features/terminal/rendererRecovery";
import {
  browserResizeObserverFactory,
  attachWebKitImeBridge,
  attachTerminalInputLabel,
  createDefaultFitAddon,
  createDefaultTerminalFactory,
  loadWebglRenderer,
  getSearchAddon,
  serializeTerminalState,
  setOsc52Enabled,
  terminalTheme,
} from "../features/terminal/xtermSetup";
import { createIndexedDbSnapshotStore } from "../features/terminal/replaySnapshot";
import { createTerminalSearch } from "../features/terminal/terminalSearch";
import { resolveTheme, startThemeSync, systemPrefersLight, type ResolvedTheme } from "./theme";
import { revealTabScroll } from "./tabReveal";
import { platformBadgeSetter, startDockBadgeSync } from "./dockBadge";
import { usePreferences, usePreferenceSaveFailed } from "../store/preferences";
import { currentPlatform, detectPlatform, mapShortcut, shortcutHint, tabIndexForKey, type Platform, type ShortcutContext } from "../features/terminal/shortcuts";
import { isNativePasteKey, terminalLeafIdOf } from "../features/terminal/nativePaste";
import { attachTabSwipe } from "../features/terminal/tabSwipeDom";
import { tabSwitchDirectionForOrder } from "../features/terminal/tabSwitchEffect";
import { imageFileOf, pastedText } from "../features/terminal/clipboardImage";
import { dropLeafId, markDropTarget, toCssPoint } from "../features/terminal/dropPaste";
import { tauriPasteImagePort } from "../features/terminal/pasteImage";
import { listenFileDrop, routeFolderDrop } from "../features/app/fileDrop";
import { flashToast, setToastPaused, useWorkbenchStore } from "../store/workbenchStore";
import { isStartingRecoveryPending } from "../store/workloadState";
import { TerminalProjects } from "../store/terminalProjects";
import { flushWorkspaceSave, getWorkspaceSaveIssue, retryWorkspaceSave, subscribeWorkspaceSaveIssue } from "../store/workspaceStorage";
import { ControllerContext, useController } from "./controllerContext";
import { SplitContainer } from "../features/terminal/SplitContainer";
import { ResourceStrip } from "../features/monitor/ResourceStrip";
import { isTauri } from "../features/bridge/ipc";
import { copyText } from "../features/copyText";
import { requestCloseTab } from "./tabCommands";
import { refocusActiveTerminal, useModalFocusReturn } from "./focusTerminal";
import { keepTabStops } from "./plainTabStops";
import { syncNativeWindowTitle } from "./nativeWindowTitle";
import { fontFamilyToApply } from "../features/terminal/defaultFont";
import { LiveTabItem, tabDomId, type TabItemProps } from "./TabItem";
import { LayoutDragLayer } from "./LayoutDragLayer";
import { layoutPageAllowsAction, leavesLayoutPage } from "./layoutPage";
import { startLayoutDrag } from "./layoutDragSession";
import { ShellPicker } from "../features/terminal/ShellPicker";
import { HostStatusBar } from "../features/hosts/HostStatusBar";
import { DeferredSummaryPanel } from "../features/summary/DeferredSummaryPanel";
import { startSummarySync } from "../features/summary/summaryStore";
import { useShellProfileStore } from "../stores/shellProfileStore";
import { CMD_PATH, profileDisplayLabel, resolveProfile, type ShellProfile } from "../features/terminal/shellProfiles";
import { cachedBuiltinProfiles, clearFallbackShellProfiles, detectShellProfiles } from "../features/terminal/shellDeps";
import { t, translate, useI18n, useI18nStore, useLanguageSaveFailed } from "../i18n";
import type { Language } from "../i18n";
import { watchHandoffs } from "../features/terminal/autoHandoff";
import { getManagedRunDeps } from "../features/workloads/managedRunDeps";
import { getLastQuickstart, rememberQuickstart } from "../features/workloads/quickstartMemory";
import { scanAgentPrograms, discoverResumeProgram, type DetectedAgentProgram } from "../features/profiles/autoDiscovery";
import type { CliKind } from "../features/profiles/types";
import { numberDuplicateLabels } from "../features/terminal/numberDuplicateLabels";
import { terminalDisplayTitle } from "../features/terminal/shellEnvironment";
import { paneAgentLabel, resolveAgentActivity } from "../features/terminal/agentNames";
import { activitySessionKey, useTerminalActivity } from "../features/terminal/activity";
import { NotificationAnnouncements, NotificationBell } from "../features/notifications/NotificationBell";
import { autonomyArgv, autonomySetting } from "../features/workloads/autonomy";
import { CLAUDE_PROVIDER_DAEMON_OUTDATED_KEY, claudeProviderFor } from "../features/workloads/claudeProvider";
import { AutonomyToggle } from "../features/workloads/AutonomyToggle";
import { listenQuitRequested, tauriQuitPort } from "../features/app/quit";
import { fleetAttention } from "../features/missions/missionStatus";
import { startMissionSync, useMissionStore } from "../features/missions/store";
import { startScheduleSync } from "../features/schedule/scheduleStore";
import { startAutomationSync } from "../features/automation/automationStore";
import { AutomationButton } from "../features/automation/AutomationButton";
import { startAutoContinueSync } from "../features/terminal/autoContinueSync";
import { startDiskDrainWatch } from "../features/monitor/diskDrainNotice";
import { setMissionClient } from "../features/missions/clientAccess";
import { restoreMissionBatch } from "../features/missions/missionBatchStore";
import { MissionStartSteps } from "../features/missions/MissionStartSteps";
import { openMissionFleet, openMissionList, openWorkspaceOffice, useMissionEntryState } from "../features/missions/entryPoints";
import { focusedRepositoryHint, openMissionCreate } from "../features/missions/entry";
import { SettingsButton } from "./SettingsButton";
import { AutomationPage, LayoutEditorPage, SettingsPage, confirmPageNavigation } from "./pageRoutes";
import { StartupLoading } from "./StartupLoading";
import "./workbench.css";

const GraphDrawer = lazy(() => import("../features/monitor/GraphDrawer").then(m => ({ default: m.GraphDrawer })));
const QueueDrawer = lazy(() => import("../features/workloads/QueueDrawer").then(m => ({ default: m.QueueDrawer })));
const ModalHost = lazy(() => import("./Modals").then(m => ({ default: m.ModalHost })));
const MissionCreateSidebar = lazy(() => import("../features/missions/MissionCreateSidebar").then((m) => ({ default: m.MissionCreateSidebar })));
const MissionPage = lazy(() => import("../features/missions/MissionPagePlainTab").then((m) => ({ default: m.MissionPagePlainTab })));
const MissionAgentView = lazy(() => import("../features/missions/MissionAgentView").then((m) => ({ default: m.MissionAgentView })));

/** 스크롤백 검색은 앱에 하나 — 강조 색은 찾을 때의 테마를 따른다. */
const terminalSearch = createTerminalSearch(
  getSearchAddon,
  () => resolveTheme(usePreferences.getState().theme, systemPrefersLight()) === "light",
);

const MemoTabItem = memo(LiveTabItem);
const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

export interface WorkbenchProps {
  client: DaemonClient;
  hosts?: HostClientManager;
  platform?: Platform;
  projectRoot?: string | null;
  home?: string;
}

function scrollTabBarTo(bar: HTMLElement, left: number): void {
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  bar.scrollTo({ left, behavior: reduced ? "instant" : "smooth" });
}

export function Workbench(props: WorkbenchProps): JSX.Element {
  // i18n.t는 렌더링용(구독), 모듈 t는 useMemo 클로저 등 비반응 경로용
  // (클로저가 언어 전환 전 t를 물지 않는다).
  const i18n = useI18n();
  const platform = useMemo(
    () => props.platform ?? detectPlatform(navigator.userAgent, navigator.platform),
    [props.platform],
  );

  const imeRef = useRef(false);
  // 트랙패드 제스처를 붙일 워크벤치 루트(설정·배치 편집 화면에서는 떼어 둔다).
  const workbenchRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  // 탭 전환 효과(features/terminal/tabSwitchEffect.ts): 들어오는 탭이 진행
  // 방향에서 살짝 밀려 들어온다. 애니메이션은 .split-scroll에 걸고, 직전
  // 탭 순서로 방향을 정한다.
  const splitScrollRef = useRef<HTMLDivElement>(null);
  const prevTabOrderRef = useRef<{ activeId: string; ids: string[] } | null>(null);
  // 상단 탭 막대(nav.tab-bar). 활성 탭이 가려져 있으면 최소한으로 말아서
  // 화면 안에 들어오게 한다(아래 useEffect).
  const tabBarRef = useRef<HTMLElement | null>(null);
  const topActionsRef = useRef<HTMLDivElement>(null);
  useEffect(() => keepTabStops(topActionsRef.current), []);
  const renameOrigin = useRef<HTMLElement | null>(null);
  const keyboardClosedTab = useRef<string | null>(null);
  // xterm이 앱 단축키 조합을 소비하지 않게 하는 필터(design §10).
  // ref로 전달해 registry/factory 신원을 유지한다.
  const consumeKeyRef = useRef<(event: KeyboardEvent) => boolean>(() => true);
  consumeKeyRef.current = (event: KeyboardEvent) => {
    const store = useWorkbenchStore.getState();
    return (
      mapShortcut(
        {
          key: event.key,
          code: event.code,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          repeat: event.repeat,
        },
        {
          platform,
          imeComposing: imeRef.current || event.isComposing === true || event.keyCode === 229,
          modalOpen: store.modal !== null || store.page === "settings",
          hasSelection: false,
          overrides: usePreferences.getState().shortcutOverrides,
        },
      ) === null
    );
  };

  const controller = useMemo(
    () =>
      new SessionController({
        client: props.client,
        projects: new TerminalProjects(props.client),
        hosts: props.hosts,
        resolveShell: () => {
          const state = useShellProfileStore.getState();
          // 캐시된 탐지 결과 우선; 없으면 플랫폼 기본(비동기 탐지는
          // ShellPicker 마운트 시 채워진다).
          const cached = resolveProfile(
            [...cachedBuiltinProfiles(platform), ...state.custom],
            state.defaultProfileId,
          );
          return cached
            ? { program: cached.program, argv: cached.argv, label: profileDisplayLabel(cached, t) }
            : {
                // 탐지 결과가 아직 없을 때의 최후 폴백 — 플랫폼별 항상 있는 셸.
                program: platform === "windows" ? CMD_PATH : "/bin/sh",
                argv: [],
                label: t("terminal.fallbackShell"),
              };
        },
        registry: new TerminalRegistry({
          createTerminal: createDefaultTerminalFactory({
            consumeKey: (event) => consumeKeyRef.current(event),
          }),
          createFitAddon: createDefaultFitAddon,
          createResizeObserver: browserResizeObserverFactory,
          // WebGL 렌더러(설정 `gpuRenderer`, 기본 켬): 보이는 pane에 붙고, 숨은 pane은 최근 것만 유지한다.
          loadRenderer: loadWebglRenderer,
          rendererEnabled: usePreferences.getState().gpuRenderer,
          // WebKit(WKWebView)의 조합 이벤트 없는 IME 전달을 xterm에 맞게
          // 조정한다(imeBridge.ts — Chromium 계열에선 자동 무장 해제).
          // 반환된 해제 함수는 registry가 xterm 폐기 직전에 부른다.
          onOpen: (terminal, dom) => {
            const detachIme = attachWebKitImeBridge(dom as HTMLElement, terminal);
            const detachLabel = attachTerminalInputLabel(terminal);
            return () => {
              detachLabel();
              detachIme();
            };
          },
        }),
        platform,
        resolveAgentCommand: async (kind, savedProgram) => {
          const probe = getManagedRunDeps()?.probe;
          const agent = probe && await discoverResumeProgram(probe, kind, savedProgram);
          if (!agent) return null;
          return { program: agent.interpreter?.executable ?? agent.program, argv: agent.interpreter?.scriptArgvPrefix ?? [] };
        },
        config: { projectRoot: props.projectRoot ?? null, home: props.home },
        quit: isTauri() ? tauriQuitPort() : undefined,
        savePasteImage: isTauri() ? tauriPasteImagePort() : undefined,
        searchHandler: terminalSearch.search,
        clearSearchHighlights: terminalSearch.clear,
        // 화면 스냅샷: 앱을 다시 켤 때 저널 전체 대신 스냅샷 + 그 뒤 레코드만 재생한다.
        replaySnapshots: typeof indexedDB !== "undefined" ? createIndexedDbSnapshotStore() : undefined,
        serializeTerminal: serializeTerminalState,
      }),
    [props.client, props.hosts, props.projectRoot, props.home, platform],
  );

  const shellChoicePending = useRef(false);

  /**
   * 첫 터미널: 설정에 지정된 기본 프로필이면 그 셸로 전체 창 pane 1개를
   * 바로 띄우고, 저장한 셸을 확인할 수 없으면 사용자가 직접 고른다.
   */
  const startFirstTerminal = (detected: ShellProfile[] | null) => {
    if (useWorkbenchStore.getState().tabs.length !== 0) return;
    const shellState = useShellProfileStore.getState();
    const resolved = detected && shellState.defaultProfileId
      ? [...detected, ...shellState.custom].find(profile => profile.id === shellState.defaultProfileId)
      : null;
    if (resolved) {
      controller.newTerminal({
        program: resolved.program,
        argv: resolved.argv,
        label: profileDisplayLabel(resolved, t),
      });
    } else {
      shellChoicePending.current = true;
    }
  };

  // macOS 메뉴 막대(04-ui §3-2): 앱 기능 전체를 싣고 상태·언어·단축키 재정의·셸 목록을 따라 고친다.
  // 종료는 앱의 확인 흐름을, 정보는 앱 대화상자를 연다.
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let uninstall: (() => void) | undefined;
    const onError = () => {
      if (active) useWorkbenchStore.getState().setToast(t("app.nativeMenuFailed"));
    };
    void import("./nativeMenu").then(({ installNativeMenu }) => {
      if (!active) return;
      uninstall = installNativeMenu({
        platform,
        controller,
        onAbout: (version) => {
          const store = useWorkbenchStore.getState();
          if (store.modal?.kind !== "quit") store.openModal({ kind: "about", version });
        },
        onError,
      });
    }).catch(onError);
    return () => {
      active = false;
      uninstall?.();
    };
  }, [platform, controller]);

  // 사용자 홈 → 경로 표시(`~`) 전용. 컨트롤러의 대체 홈은 넣지 않는다.
  useEffect(() => {
    useWorkbenchStore.getState().setHomeDir(props.home ?? null);
  }, [props.home]);

  // 새로고침으로 복원된 생성 폼의 첫 조회 효과보다 먼저 연결한다.
  usePrePaintEffect(() => {
    setMissionClient(props.client);
    return () => setMissionClient(null);
  }, [props.client]);

  // mission.changed hint 구독(05 §10): badge 갱신만 — 강제 전환/모달 없음.
  useEffect(() => startMissionSync(props.client), [props.client]);
  const missionsReady = useMissionEntryState().enabled;
  useEffect(() => {
    if (missionsReady) void restoreMissionBatch();
  }, [props.client, missionsReady]);


  // schedule.fired 구독: 예약 목록 캐시 갱신 + 토스트·알림 센터. 구 데몬에서는
  // 이벤트가 오지 않아 아무 일도 하지 않는다.
  useEffect(() => startScheduleSync(props.client), [props.client]);
  // 자동 입력 규칙: 보류·멈춤·실패·끝을 토스트·알림 센터로, pane 배지를 목록으로 맞춘다.
  useEffect(() => startAutomationSync(props.client), [props.client]);

  // auto_continue.changed 구독: 네트워크 끊김 감지/회복 안내(토스트·알림 센터).
  useEffect(() => startAutoContinueSync(props.client), [props.client]);
  // 디스크 여유 공간 급감 안내: 하한(2 GiB)에 닿기 전에 토스트·알림 센터로 먼저 알린다.
  useEffect(() => startDiskDrainWatch(), []);
  useEffect(() => startSummarySync(props.client, props.hosts), [props.client, props.hosts]);

  // Rust(트레이 "종료"·마지막 창 파괴)가 보낸 종료 요청 → 같은 확인 흐름.
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listenQuitRequested(() => controller.requestQuit())
      .then((stop) => {
        if (active) unlisten = stop;
        else stop();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, [controller]);

  // 세션 복원을 재시도할 때 컨트롤러의 구독과 정책 적용은 유지한다.
  useEffect(() => {
    controller.start();
    return () => controller.scheduleDispose();
  }, [controller]);

  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [restoreState, setRestoreState] = useState<"loading" | "ready" | "failed">("loading");
  const restoring = restoreState === "loading";
  const retryRestore = restoreState === "failed" ? () => setRestoreAttempt(attempt => attempt + 1) : undefined;
  useEffect(() => {
    shellChoicePending.current = false;
    setRestoreState("loading");
    let active = true;
    let shellTimer: ReturnType<typeof setTimeout> | undefined;
    let stopHandoffs: (() => void) | undefined;
    void controller.restoreWorkspace().then(async () => {
      if (active) stopHandoffs = watchHandoffs(controller);
      if (!active || useWorkbenchStore.getState().tabs.length !== 0) return;
      // 탐지가 늦어도 기본 후보로 선택을 시작한다. 선택 창은 같은 탐지 요청을 이어받는다.
      const detected = await Promise.race([
        detectShellProfiles(platform),
        new Promise<null>(resolve => { shellTimer = setTimeout(() => resolve(null), 5_000); }),
      ]);
      if (active) startFirstTerminal(detected);
    }).then(
      () => { if (active) setRestoreState("ready"); },
      () => { if (active) setRestoreState("failed"); },
    ).finally(() => clearTimeout(shellTimer));
    return () => {
      active = false;
      clearTimeout(shellTimer);
      stopHandoffs?.();
    };
    // startFirstTerminal은 StrictMode 2회 스케줄에 멱등이다(tabs 가드).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, platform, restoreAttempt]);

  // 잠자기·오래 가려짐 뒤에는 GPU에 올려 둔 글리프가 사라졌을 수 있다 — 다시 올린다.
  useEffect(() => watchRendererRecovery(() => controller.registry.refreshRenderers()), [controller]);

  // Dock 아이콘 배지: 나를 기다리는 터미널 수(창이 뒤에 있어도 보인다).
  useEffect(() => {
    const setBadge = platformBadgeSetter();
    return setBadge ? startDockBadgeSync(setBadge) : undefined;
  }, []);

  // 저장 실패한 설정은 다른 탭으로 이동해도 이 문서의 메모리에만 남는다.
  const preferenceSaveFailed = usePreferenceSaveFailed();
  const languageSaveFailed = useLanguageSaveFailed();
  useEffect(() => {
    if ((!preferenceSaveFailed && !languageSaveFailed) || isTauri()) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!usePreferenceSaveFailed.getState() && !useLanguageSaveFailed.getState()) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [preferenceSaveFailed, languageSaveFailed]);

  // 테마(system→해석 포함)·기본 글자 크기 변경을 살아 있는 모든 터미널에
  // 반영한다(W1-6). startThemeSync가 <html data-theme> CSS 쪽을 맡고,
  // 같은 해석 값을 xterm 테마로도 흘린다.
  // 기본 글자 크기 "자체"가 바뀐 경우에만 fontSize를 전달한다 — 그 외
  // 설정(테마·커서·스크롤백) 변경이 pane 줌을 리셋하지 않게(W2 검토).
  const lastBaseFontRef = useRef<number | null>(null);
  // 마지막으로 터미널에 적용한 글꼴 패밀리가 사용자 지정이었는가 — 자동으로 돌아온 때에만
  // 기본 스택을 다시 준다(fontFamilyToApply).
  const lastFontFamilyRef = useRef<string | null>(null);
  useEffect(() => {
    const applyToTerminals = (theme: ResolvedTheme): void => {
      const prefs = usePreferences.getState();
      const baseChanged =
        lastBaseFontRef.current !== null && lastBaseFontRef.current !== prefs.baseFontSize;
      lastBaseFontRef.current = prefs.baseFontSize;
      const fontFamily = fontFamilyToApply(prefs.fontFamily, lastFontFamilyRef.current !== null);
      lastFontFamilyRef.current = prefs.fontFamily;
      controller.registry.applyGlobalPreferences({
        theme: terminalTheme(theme),
        ...(baseChanged ? { fontSize: prefs.baseFontSize } : {}),
        ...(fontFamily !== null ? { fontFamily } : {}),
        cursorStyle: prefs.cursorStyle,
        scrollback: prefs.scrollbackLines,
        optionAsMeta: prefs.optionAsMeta,
      });
      // 테마가 바뀌면 tint 혼합 베이스도 바뀐다 — pane 배경색을 다시 계산한다.
      controller.applyAllPaneBackgrounds();
    };
    const stopTheme = startThemeSync(applyToTerminals);
    // 테마 변경은 startThemeSync가 흘려 주므로 여기서는 터미널 옵션에
    // 닿는 항목만 본다 — 글꼴 입력 한 글자마다 전체 pane 옵션을 다시 쓰지
    // 않게(W2 검토). OSC 52 토글도 같은 구독으로 반영한다.
    const stopPreferences = usePreferences.subscribe((state, prev) => {
      if (state.osc52Write !== prev.osc52Write) setOsc52Enabled(state.osc52Write);
      if (state.gpuRenderer !== prev.gpuRenderer) controller.registry.setRendererEnabled(state.gpuRenderer);
      if (
        state.baseFontSize !== prev.baseFontSize ||
        state.fontFamily !== prev.fontFamily ||
        state.cursorStyle !== prev.cursorStyle ||
        state.scrollbackLines !== prev.scrollbackLines ||
        state.optionAsMeta !== prev.optionAsMeta
      ) {
        applyToTerminals(resolveTheme(state.theme, systemPrefersLight()));
      }
      // 에이전트별 배경 tint 설정 변경은 즉시 반영한다(테마와 무관하므로
      // 별도로 본다 — 글꼴 입력처럼 잦은 재적용을 피하지 않아도 된다).
      if (
        state.agentBackgrounds !== prev.agentBackgrounds ||
        state.agentBackgroundColors !== prev.agentBackgroundColors
      ) {
        controller.applyAllPaneBackgrounds();
      }
    });
    setOsc52Enabled(usePreferences.getState().osc52Write);
    return () => {
      stopTheme();
      stopPreferences();
      setOsc52Enabled(false);
    };
  }, [controller]);

  // 창 제목(W1-3): 포커스된 pane의 동적 제목(OSC 0/2)을 따라간다 — 작업
  // 표시줄/독에서 어느 터미널인지 식별하는 조용한 신호다. 에이전트가 작업
  // 중이면 "● ", 확인을 기다리면 "◌ "를 앞에 붙여 창이 뒤에 있어도 읽힌다.
  useEffect(() => {
    const apply = (): void => {
      const state = useWorkbenchStore.getState();
      const pane = state.page === "terminal" && state.focusedLeafId ? state.panes[state.focusedLeafId] : null;
      let title = pane ? terminalDisplayTitle(pane.title) : "";
      if (state.page !== "terminal") {
        title = i18n.t(state.page === "settings" ? "settings.title" :
          state.page === "layout" ? "layoutEditor.title" : "automation.title");
      } else if (!pane) {
        // AI 작업 탭에는 터미널이 없다. 배치 복원 시 비어 있는 탭 이름은 동기화한 화면 제목으로 채운다.
        const tab = state.tabs.find(item => item.id === state.activeTabId);
        if (tab?.kind === "terminal" && !tab.root && tab.titleEdited) title = terminalDisplayTitle(tab.title);
        const { missions, tasks } = useMissionStore.getState();
        if (tab?.kind === "mission") title = missions[tab.missionId]?.title || tab.title;
        if (tab?.kind === "agent-view") {
          const task = tasks[tab.taskId];
          title = task?.mission_id === tab.missionId ? task.title : tab.title;
        }
        if (!title && (tab?.kind === "mission" || tab?.kind === "agent-view")) {
          title = i18n.t("missions.tabTitle");
        }
      }
      // 에이전트가 떠 있으면 provider 이름과 현재 모델·effort를 붙인다
      // (/model·/effort 즉시 반영. Kimi는 provider로 어떤 계정·모델인지도
      // 읽힌다 — "Kimi Code · K3.1 Pro · high"). mcode는 데몬이 모델을
      // 모으지 않으므로 화면 상태줄에서 읽은 값이 붙는다.
      const agent = pane ? paneAgentLabel(pane) : null;
      const parts = [title, agent].filter((part): part is string => Boolean(part));
      const activity =
        pane?.agent && pane.phase === "live"
          ? resolveAgentActivity(
              pane.agent,
              typeof pane.sessionId === "string" && useTerminalActivity.getState().sessions.has(activitySessionKey(pane.hostId, pane.sessionId)),
              pane.mcodeActivity ?? null,
            )
          : null;
      const prefix = activity === "working" ? "● " : activity === "waiting" ? "◌ " : "";
      const next = `${prefix}${parts.length > 0 ? `${parts.join(" — ")} — IYAGI Terminal` : "IYAGI Terminal"}`;
      if (document.title !== next) {
        document.title = next;
        syncNativeWindowTitle(next);
      }
    };
    apply();
    const unsubscribeWorkbench = useWorkbenchStore.subscribe(apply);
    const unsubscribeActivity = useTerminalActivity.subscribe(apply);
    const unsubscribeMission = useMissionStore.subscribe((state, prev) => {
      if (state.missions === prev.missions && state.tasks === prev.tasks) return;
      if (!useWorkbenchStore.getState().focusedLeafId) apply();
    });
    return () => {
      unsubscribeWorkbench();
      unsubscribeActivity();
      unsubscribeMission();
    };
  }, [i18n]);

  useEffect(() => {
    let composingTarget: EventTarget | null = null;
    const onCompositionStart = (event: CompositionEvent) => {
      composingTarget = event.target;
      imeRef.current = true;
    };
    const onCompositionEnd = () => {
      composingTarget = null;
      imeRef.current = false;
    };
    // 조합 종료 이벤트 없이 입력칸을 벗어나도 전역 단축키가 계속 차단되지 않게 한다.
    const onFocusOut = (event: FocusEvent) => {
      if (event.target === composingTarget) onCompositionEnd();
    };
    window.addEventListener("compositionstart", onCompositionStart);
    window.addEventListener("compositionend", onCompositionEnd);
    window.addEventListener("focusout", onFocusOut);
    return () => {
      window.removeEventListener("compositionstart", onCompositionStart);
      window.removeEventListener("compositionend", onCompositionEnd);
      window.removeEventListener("focusout", onFocusOut);
    };
  }, []);

  useEffect(() => {
    // 대화상자(미리보기·팔레트 등)는 자기 Esc 처리에서 모달을 곧바로 닫는다 — 아래 bubble 단계
    // 처리기에서는 이미 닫힌 뒤라, 누른 순간 모달이 떠 있었는지를 capture 단계에서 기억해 둔다.
    let modalOpenAtKeydown = false;
    const heldActivationKeys = new Set<string>();
    const onKeyDownCapture = (event: KeyboardEvent) => {
      const modal = useWorkbenchStore.getState().modal;
      modalOpenAtKeydown = modal !== null;
      if (event.key !== "Enter" && event.key !== " ") return;
      // 탭 전환·닫기 확인으로 초점이 셸에 넘어가도 그 키의 자동 반복은 입력하지 않는다.
      if (!event.repeat) {
        const fromTab = event.target instanceof HTMLElement && event.target.matches('[role="tab"][data-tab-id]');
        if (fromTab || (event.key === "Enter" && modal?.kind === "close-panes")) heldActivationKeys.add(event.key);
        else heldActivationKeys.delete(event.key);
      } else if (heldActivationKeys.has(event.key) && !modal && terminalLeafIdOf(event.target) !== null) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const store = useWorkbenchStore.getState();
      // Keep editor hotkeys local, except for the global palette.
      const editingPage = store.page === "settings" || store.page === "automation";
      // 메시지 전송 등 입력란이 이미 처리한 키로 전역 단축키까지 실행하지 않는다.
      if (event.defaultPrevented) {
        const target = event.target;
        if (editingPage || (target instanceof HTMLElement && terminalLeafIdOf(target) === null &&
          (target.isContentEditable || target.matches("input, textarea, select")))) return;
      }
      // 토스트에 초점이 있으면 Esc는 안내를 닫는 리스너에 맡긴다.
      if (event.key === "Escape" && event.target instanceof Node && toastRef.current?.contains(event.target)) return;
      // 배치 편집 화면: Esc는 터미널로 돌아가기. 대화상자를 닫는 Esc·조합 중인 Esc는 아니다(끄는 중의
      // Esc는 끌기 세션이, 이름 칸의 Esc는 그 칸이 먼저 가져간다).
      if (
        leavesLayoutPage(
          { key: event.key, isComposing: imeRef.current || event.isComposing || event.keyCode === 229 },
          { page: store.page, modalOpen: store.modal !== null || modalOpenAtKeydown },
        )
      ) {
        event.preventDefault();
        // 그룹 이름 편집이나 대화상자를 닫은 Esc의 반복 입력으로 화면까지 닫지 않는다.
        if (!event.repeat) store.setPage("terminal");
        return;
      }
      // 탭 이름 인라인 편집 중에는 키보드 주인이 input이다.
      if (store.renamingTabId !== null) return;
      if (event.key === "?" && !event.defaultPrevented && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey
        && !event.isComposing && !imeRef.current && event.keyCode !== 229 && !modalOpenAtKeydown && !store.modal && !store.missionCreate) {
        const target = event.target;
        // 물음표는 셸·입력기에서 그대로 입력할 수 있어야 한다.
        if (target instanceof HTMLElement && (target.isContentEditable ||
          target.closest('input, textarea, select, [role="textbox"], [role="combobox"], .xterm, dialog, [aria-modal="true"], [role="menu"]'))) return;
        event.preventDefault();
        store.openModal({ kind: "shortcut-help" });
        return;
      }
      const ctx: ShortcutContext = {
        platform,
        imeComposing: imeRef.current || event.isComposing === true || event.keyCode === 229,
        modalOpen: store.modal !== null,
        hasSelection: controller.hasSelectionInFocusedPane(),
        overrides: usePreferences.getState().shortcutOverrides,
      };
      const action = mapShortcut(
        {
          key: event.key,
          code: event.code,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          repeat: event.repeat,
        },
        ctx,
      );
      if (action === null || (editingPage && action !== "palette")) return; // 터미널 입력 등 — 가로채지 않는다
      // 전역 단축키를 재지정해도 입력란의 전체 선택·실행 취소·다시 실행은 브라우저에 맡긴다.
      if (ctx.overrides?.[action] && (platform === "darwin" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
        (event.code === "KeyZ" || (!event.shiftKey && event.code === "KeyA"))) {
        const target = event.target;
        if (target instanceof HTMLElement && terminalLeafIdOf(target) === null &&
          target.matches(":read-write, input[readonly], textarea[readonly]")) return;
      }
      // macOS 브라우저에서 검색할 터미널이 없으면 기본 ⌘F는 페이지 찾기에 맡긴다.
      if (action === "search" && store.focusedLeafId === null && platform === "darwin" &&
          !ctx.overrides?.search && !isTauri()) return;
      // 일반 입력란의 복사와 커서 이동은 터미널에 선택 영역이 남아 있어도 가로채지 않는다.
      if (action === "copy" || (action.startsWith("focus-pane-") && event.code.startsWith("Arrow"))) {
        const target = event.target;
        if (store.focusedLeafId === null || (target instanceof HTMLElement && terminalLeafIdOf(target) === null &&
          (target.isContentEditable || target.matches("input, textarea, select")))) return;
      }
      // 배치 편집 화면에서는 터미널이 숨어 있다 — 화면 전환·팔레트 말고는 터미널 단축키를 쓰지 않는다.
      if (store.page === "layout" && !layoutPageAllowsAction(action)) return;
      // 일반 입력 칸에서는 사용자 지정 붙여넣기도 터미널로 보내지 않는다.
      if (action === "paste") {
        const target = event.target;
        if (terminalLeafIdOf(target) !== null) {
          if (isNativePasteKey(event, platform)) return; // 아래 onPaste에서 처리
        } else if (target instanceof HTMLElement && target.matches(":read-write, input[readonly], textarea[readonly]")) return;
      }
      event.preventDefault();
      if (action === "select-tab") {
        // 어느 탭인지는 누른 숫자가 정한다 — 없는 번째면 아무 일도 없다.
        const index = tabIndexForKey(event.code, store.tabs.length);
        if (index === null) return;
        const tabId = store.tabs[index].id;
        store.setActiveTab(tabId);
        // 같은 탭을 다시 고르면 탭 전환 효과가 실행되지 않아 화살표로 탐색하던 탭에 초점이 남는다.
        if (tabId === store.activeTabId && tabBarRef.current?.contains(document.activeElement)) {
          refocusActiveTerminal(controller);
        }
        return;
      }
      controller.dispatchShortcut(action);
    };
    // 터미널에 닿은 네이티브 붙여넣기(단축키·편집 메뉴)는 xterm 기본 처리 대신 앱
    // 붙여넣기 경로(1 MiB 한도·정화·동시 입력)로 보낸다. capture 단계라 xterm의
    // textarea 리스너보다 먼저 받는다.
    const onPaste = (event: ClipboardEvent) => {
      const leafId = terminalLeafIdOf(event.target);
      if (leafId === null) return; // 입력 칸 등은 브라우저 기본 붙여넣기
      event.preventDefault();
      event.stopPropagation();
      const text = pastedText(event.clipboardData);
      // 글이 함께 왔으면 글이 이긴다 — 그림은 글이 없을 때의 대안이다.
      if (!text) {
        const image = imageFileOf(event.clipboardData);
        if (image) {
          void controller.pasteImage(image, leafId).then(handled => {
            if (!handled) useWorkbenchStore.getState().setToast(t("terminal.clipboard.readFailed"));
          });
          return;
        }
      }
      controller.pasteText(text, leafId);
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("paste", onPaste, true);
    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("paste", onPaste, true);
    };
  }, [controller, platform]);

  // 창에 파일을 떨어뜨리면 그 자리 pane에 경로를 붙여넣는다. Tauri 창은
  // dragDropEnabled가 켜져 있어 웹뷰에 HTML5 drop이 오지 않으므로 네이티브
  // 쪽 사건을 듣는다(features/app/fileDrop.ts). 좌표는 물리 픽셀이다.
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listenFileDrop((event) => {
      if (!active) return;
      if (event.kind === "leave") {
        routeFolderDrop(null);
        markDropTarget(null, document);
        return;
      }
      const point = toCssPoint(event.position, window.devicePixelRatio);
      const target = document.elementFromPoint(point.x, point.y);
      if (routeFolderDrop(target, event.kind === "drop" ? event.paths : undefined)) {
        markDropTarget(null, document);
        return;
      }
      const leafId = dropLeafId(target);
      if (event.kind === "over") {
        markDropTarget(leafId, document);
        return;
      }
      markDropTarget(null, document);
      if (leafId !== null) controller.pasteDroppedPaths(event.paths, leafId);
    })
      .then((stop) => {
        if (active) unlisten = stop;
        else stop();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      routeFolderDrop(null);
      markDropTarget(null, document);
      unlisten?.();
    };
  }, [controller]);

  const tabs = useWorkbenchStore((s) => s.tabs);
  // 순서·구성만 담은 목록. 분할 막대를 드래그하면 매 프레임 `tabs`가 새 배열이라,
  // 탭 바 효과들이 프레임마다 ResizeObserver를 뜯고 다시 만들었다.
  const tabIds = useWorkbenchStore(useShallow((s) => s.tabs.map((tab) => tab.id)));

  // 합치기·다시 묶기는 terminal 탭끼리의 일이다(05 §2) — mission 탭은 세지 않는다.

  const terminalTabCount = tabs.filter((tab) => tab.kind === "terminal").length;
  const activeTabId = useWorkbenchStore((s) => s.activeTabId);
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  // 빈 터미널에서 복원 안내를 볼 수 있도록 배경의 미션 탭은 제외한다.
  const emptyWorkspace = (!activeTab || activeTab.kind === "terminal")
    && !tabs.some(tab => tab.kind === "terminal" && tab.root);
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const openModal = useWorkbenchStore((s) => s.openModal);
  const renamingTabId = useWorkbenchStore((s) => s.renamingTabId);
  const startTabRename = useWorkbenchStore((s) => s.startTabRename);
  const renameTab = useWorkbenchStore((s) => s.renameTab);
  const toast = useWorkbenchStore((s) => s.toast);
  const toastCount = useWorkbenchStore((s) => s.toastCount);
  const earlierToasts = useEarlierToasts(toast, toastCount);
  const toastRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!toast) return;
    // 같은 단추에서 안내만 바뀌면 포인터 진입·초점 이벤트가 다시 오지 않는다.
    setToastPaused(!!toastRef.current?.matches(":hover, :focus-within"));
    return () => setToastPaused(false);
  }, [toast, toastCount]);
  useEffect(() => {
    if (!toast) return;
    let modalAtKeydown = false;
    const capture = (): void => {
      modalAtKeydown = useWorkbenchStore.getState().modal !== null;
    };
    const dismiss = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || imeRef.current || event.isComposing || event.keyCode === 229 ||
          event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || modalAtKeydown) return;
      const state = useWorkbenchStore.getState();
      if (state.toast === toast && state.renamingTabId === null) state.setToast(null);
    };
    window.addEventListener("keydown", capture, true);
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("keydown", dismiss);
    };
  }, [toast]);
  const projectIssue = useSyncExternalStore(controller.projects!.subscribe, controller.projects!.failed, () => false);
  const workspaceSaveIssue = useSyncExternalStore(subscribeWorkspaceSaveIssue, getWorkspaceSaveIssue, () => null);
  const page = useWorkbenchStore((s) => s.page);
  useEffect(() => {
    if (isTauri()) return;
    const warn = (event: BeforeUnloadEvent) => {
      // 편집기를 나간 뒤에도 대기 중인 배치가 있으면 pagehide 전에 저장 실패를 확인한다.
      flushWorkspaceSave();
      if (!getWorkspaceSaveIssue()) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  const modal = useWorkbenchStore((s) => s.modal);
  const missionCreate = useWorkbenchStore((s) => s.missionCreate);
  const restoredFocus = useModalFocusReturn(modal);

  // 셸 탐지 중 연 다른 화면이나 대화상자를 덮지 않는다. 기다리는 사이 탭이 생기면 선택도 생략한다.
  useEffect(() => {
    // 재시도가 즉시 끝나면 로딩 화면 없이 failed → ready로 바뀔 수 있다.
    if (restoreState !== "ready" || !shellChoicePending.current) return;
    const state = useWorkbenchStore.getState();
    if (!state.tabs.length && (state.page !== "terminal" || state.modal || state.missionCreate)) return;
    // 바로 Esc로 닫아도 다시 열리지 않도록 먼저 대기를 해제한다.
    shellChoicePending.current = false;
    if (!state.tabs.length) state.openModal({ kind: "shell-select" });
  }, [restoreState, page, modal, missionCreate, tabs.length]);

  const queueOpen = useWorkbenchStore((s) => s.queueDrawerOpen);
  const graphOpen = useWorkbenchStore((s) => s.graphDrawerOpen);
  const focusedLeafId = useWorkbenchStore((s) => s.focusedLeafId);
  const loading = <div role="status">{i18n.t("agentSessions.loading")}</div>;
  const pageLoading = <StartupLoading slowMessage="app.startup.slowScreen" />;
  const settingsOpen = page === "settings";
  // 설정·배치 편집이 떠 있는 동안 워크벤치는 숨기만 한다(터미널·세션은 그대로 산다).
  const pageOpen = page !== "terminal";
  const wasPageOpen = useRef(pageOpen);
  const previousMissionTab = useRef<string | null>(null);
  // 화살표로 탐색할 때는 선택을 유지하고, 단축키 등으로 실제 탭이 바뀔 때만 초점을 맞춘다.
  usePrePaintEffect(() => {
    const bar = tabBarRef.current;
    const focused = document.activeElement;
    if (bar?.contains(focused) && focused?.matches('[role="tab"], .tab-close') &&
        focused.closest('[role="tab"][aria-selected="false"]')) {
      bar.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    }
  }, [activeTabId]);

  useEffect(() => {
    if (pageOpen) return;
    const frame = requestAnimationFrame(() => {
      const state = useWorkbenchStore.getState();
      // 모달·탭 이름 편집이 입력 초점을 가진 동안에는 터미널로 빼앗지 않는다.
      if (state.modal || state.renamingTabId !== null) return;
      const pane = state.focusedLeafId ? state.panes[state.focusedLeafId] : null;
      if (!pane) return;
      // 화면 복귀 직후 사용자가 상단 도구로 이동했을 수 있다. 초점은 아래 refocusActiveTerminal에서만 복원한다.
      controller.registry.get(pane.viewId)?.refit();
    });
    return () => cancelAnimationFrame(frame);
  }, [pageOpen, controller]);

  // 분할·탭 전환·pane 닫기·대화상자 종료·이름 편집 끝 뒤에는 초점이 body로 떨어진다 — 있던
  // 입력 칸이 DOM에서 빠졌거나 대화상자가 닫혔기 때문이다. 초점이 아무 데도 없을 때만
  // 보고 있는 pane의 터미널로 돌려준다(focusTerminal.ts).
  useEffect(() => {
    // 도움말·팔레트가 호출 위치에 초점을 복원했다면 일반 탭 전환의 초점 이동을 한 번 건너뛴다.
    const restored = restoredFocus.current;
    restoredFocus.current = null;
    // AI 작업·에이전트 화면에는 복귀할 터미널 입력란이 없으므로 이름이 있는 선택 탭에서 이어간다.
    // 뒤로·앞으로 이동하거나 탭을 닫으면 이전 미션 본문에 있던 초점이 사라질 수 있다.
    const previousId = previousMissionTab.current;
    previousMissionTab.current = activeTab?.kind === "mission" ? activeTabId : null;
    const missionChanged = previousId !== null && previousId !== activeTabId;
    const returningToTask = (wasPageOpen.current || missionChanged) && !pageOpen && !missionCreate && renamingTabId === null &&
      (activeTab?.kind === "mission" || activeTab?.kind === "agent-view");
    wasPageOpen.current = pageOpen;
    if (returningToTask || (keyboardClosedTab.current !== null && keyboardClosedTab.current !== activeTabId)) {
      keyboardClosedTab.current = null;
      const target = tabBarRef.current?.querySelector<HTMLElement>(
        activeTab ? '[role="tab"][aria-selected="true"]' : ".tab-add",
      );
      if (target && !pageOpen && !modal && document.activeElement === document.body) {
        target.focus();
        return;
      }
    }
    // 탭에서 키보드로 이름을 고쳤다면 선택을 바꾸지 않고 그 자리에서 탐색을 이어간다.
    if (renamingTabId === null && renameOrigin.current) {
      const tab = renameOrigin.current;
      renameOrigin.current = null;
      if (!pageOpen && !modal && tab.isConnected && document.activeElement === document.body) {
        tab.focus();
        return;
      }
    }
    if (pageOpen || modal !== null || renamingTabId !== null || (restored && restored === document.activeElement)) return;
    refocusActiveTerminal(controller);
  }, [pageOpen, modal, renamingTabId, activeTabId, activeTab?.kind, missionCreate, focusedLeafId, controller, restoredFocus]);

  // 트랙패드 두 손가락 가로 스와이프로 탭 전환(features/terminal/tabSwipe.ts).
  // 다른 탭으로 이동할 수 있을 때만 휠을 가로챈다. 탭 하나에서는 가로 스크롤도 터미널 몫이다.
  const canSwipeTabs = !pageOpen && tabs.length > 1;
  useEffect(() => {
    const root = workbenchRef.current;
    if (!canSwipeTabs || !root) return;
    // 터미널 위에서도 동작한다: capture 리스너가 xterm보다 먼저 보고, 가로
    // 우위 제스처만 가로챈다(세로 스크롤은 인식기가 소비하지 않아 터미널에
    // 그대로 간다). mouse tracking 중인 TUI라도 가로 휠은 앱이 거의 안 쓴다.
    return attachTabSwipe(root, {
      prefs: () => usePreferences.getState().tabSwipe,
      cycle: (direction) =>
        useWorkbenchStore
          .getState()
          .cycleTab(direction === "next" ? 1 : -1, usePreferences.getState().tabSwipe.wrap),
    });
  }, [canSwipeTabs]);

  // 활성 탭이 바뀌면(스와이프 순환·이동·닫기 뒤 인접 선택 포함) 탭 막대를
  // 최소한으로 말아서 그 탭이 화면 안에 보이게 한다. 스와이프로 가려진 쪽
  // 탭까지 넘어가면 활성 탭이 막대 밖에 있는 채로 끝나던 것을 고친다.
  // 보이는 중이면 scrollLeft를 건드리지 않는다 — 터치패드로 밀어 둔 위치를
  // 흔들지 않는다.
  useEffect(() => {
    const bar = tabBarRef.current;
    const tab =
      bar && !pageOpen && activeTabId !== null
        ? bar.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeTabId)}"]`)
        : null;
    if (!bar || !tab) return;
    // 탭 목록이 그대로여도 폭은 바뀐다: 자원 수치·배지가 붙은 탭은 넓어지며 오른쪽의 활성 탭을 밀어내고, 막대는
    // 창 크기·호스트 칸·알림 종에 따라 좁아진다. 그때마다 다시 맞추되, 사용자가 다른 탭을 보려고 밀어 둔 막대는
    // 그대로 둔다 — 활성 탭이 다 보이거나 (아래의 부드러운 스크롤처럼) 그쪽으로 가는 동안만 따라간다.
    // Tab으로 닫기 단추에 진입해도 그 단추가 속한 탭을 계속 보이게 한다.
    const focusedTab = () => bar.querySelector("[data-tab-id]:focus-visible, .tab-close:focus-visible, .tab-title-input:focus")
      ?.closest<HTMLElement>("[data-tab-id]");
    let trackedTab = tab;
    let following = true;
    let last = bar.scrollLeft;
    let revealTarget = (): number | null => null;

    // 탭을 고르고 첫 몇 프레임 안에 멀어지는 것은 사용자가 민 것이 아니라 앞 탭으로 가던 스크롤의 나머지다 —
    // 브라우저는 멈추라고 한 뒤에도 한두 프레임 더 간다. 시간이 아니라 프레임으로 세야 화면이 멈췄다 풀려도 맞다.
    let settling = 5;
    const settle = () => {
      settling -= 1;
      if (settling > 0) requestAnimationFrame(settle);
    };
    requestAnimationFrame(settle);

    const onScroll = () => {
      // 같은 프레임에 탭이 넓어졌어도 넓어지기 전의 배치로 판단한다(새 배치는 바로 뒤에 observer가 잰다).
      const left = revealTarget();
      const moved = bar.scrollLeft - last;
      last = bar.scrollLeft;
      if (left === null) following = true;
      else if (moved * (left - last) < 0) {
        // 탭 추가 직후에도 Home·End로 옮긴 초점을 이전 탭 쪽으로 되돌리지 않는다.
        const focused = settling > 0 && focusedTab();
        if (settling > 0 && (!focused || focused === trackedTab)) scrollTabBarTo(bar, left);
        else following = false;
      }
    };
    // 지켜보기 시작할 때 한 번, 그 뒤로는 폭이 바뀔 때마다 불린다.
    const revealCurrent = () => {
      // 화살표·Home·End로 탐색하는 동안은 선택을 바꾸지 않고 초점이 있는 탭을 보이게 한다.
      const target = focusedTab() ?? tab;
      if (target !== trackedTab) {
        trackedTab = target;
        following = true;
      }
      // offsetLeft의 기준은 offsetParent다 — .tab-bar가 정적 배치라 기준이
      // body가 되어 top-bar의 패딩만큼 어긋난다. rect 차이 + scrollLeft로
      // 막대 콘텐츠 좌표를 직접 잰다(스무스 스크롤 도중에도 불변인 값).
      const tabRect = trackedTab.getBoundingClientRect();
      const offsetLeft = tabRect.left - bar.getBoundingClientRect().left + bar.scrollLeft;
      // 막대 오른쪽에 붙은 +(sticky)가 가리는 폭은 보이는 자리에서 뺀다 — 활성 탭이 그 밑에 숨지 않게.
      const clientWidth = bar.clientWidth - (bar.querySelector(".tab-add")?.getBoundingClientRect().width ?? 0);
      revealTarget = () =>
        revealTabScroll({ scrollLeft: bar.scrollLeft, clientWidth }, { offsetLeft, offsetWidth: tabRect.width });
      const left = revealTarget();
      if (left === null) following = true;
      else if (following) scrollTabBarTo(bar, left);
    };
    // 초점 이동만으로는 ResizeObserver가 호출되지 않는다. 이전 탭의 스크롤이
    // 뒤늦게 도착해도 새 탭과 그 닫기 단추를 기준으로 위치를 바로잡는다.
    const onFocus = () => {
      if (!focusedTab()) return;
      following = true;
      if (settling === 0) requestAnimationFrame(settle);
      settling = 5;
      revealCurrent();
      // 즉시 이동은 scroll 이벤트보다 먼저 끝난다. 다음 프레임의 역방향 이동은 이 위치부터 잰다.
      last = bar.scrollLeft;
    };
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const onMotionChange = () => {
      // 이미 진행 중인 자동 스크롤도 즉시 끝내되 사용자가 옮겨 둔 위치는 유지한다.
      if (motion?.matches && following) revealCurrent();
    };
    motion?.addEventListener("change", onMotionChange);
    const observer = browserResizeObserverFactory(revealCurrent);
    bar.addEventListener("focusin", onFocus);
    bar.addEventListener("scroll", onScroll);
    for (const element of [bar, ...bar.querySelectorAll("[data-tab-id]")]) observer.observe(element);
    return () => {
      observer.disconnect();
      motion?.removeEventListener("change", onMotionChange);
      bar.removeEventListener("focusin", onFocus);
      bar.removeEventListener("scroll", onScroll);
      // 이 탭으로 가던 부드러운 스크롤이 남아 다음 탭을 밀어내지 않게 멈춘다.
      bar.scrollTo({ left: bar.scrollLeft });
    };
  }, [activeTabId, tabIds, pageOpen]);

  // 활성 탭이 바뀌면 들어오는 탭에 슬라이드+페이드를 건다. 방향은 인덱스
  // 변화로, on/off·모션 최소화는 설정·CSS가 정한다. 리마운트 없이 같은
  // 요소에서 애니메이션을 재시작한다(none → 리플로 → 원복).
  useEffect(() => {
    const el = splitScrollRef.current;
    const ids = tabIds;
    const dir = tabSwitchDirectionForOrder(prevTabOrderRef.current, activeTabId, ids);
    prevTabOrderRef.current = activeTabId && ids.includes(activeTabId) ? { activeId: activeTabId, ids } : null;
    if (!el || pageOpen || dir === null) return;
    if (!usePreferences.getState().tabSwitchEffect) return;
    el.style.animation = "none";
    el.dataset.tabDir = dir;
    void el.offsetWidth; // 리플로로 애니메이션 재시작을 강제한다
    el.style.animation = "";
  }, [activeTabId, tabIds, pageOpen]);

  // 선택·이름 편집만 바뀌면 다른 탭의 콜백은 그대로 유지한다.
  const tabProps = useMemo(() => tabs.map((tab, index): Omit<TabItemProps, "active" | "renaming"> => ({
    tab, index, tabCount: tabs.length, terminalTabCount,
    onSelect: () => {
      setActiveTab(tab.id);
      // 누른 탭에 초점이 남으면(tabIndex=0) 치는 글이 아무 터미널에도 닿지 않는다.
      // 우클릭 메뉴·이름 편집이 그 사이에 열리면 그쪽이 가진 초점을 그대로 둔다.
      refocusActiveTerminal(controller);
    },
    // 탭 × · 탭 메뉴 · 메뉴 막대가 같은 닫기 규칙을 쓴다(mission 계열 탭은 로컬 숨김 — 05 §8).
    onClose: keyboard => {
      if (keyboard && tab.kind === "terminal" && !tab.root && tab.id === useWorkbenchStore.getState().activeTabId) {
        keyboardClosedTab.current = tab.id;
      }
      requestCloseTab(controller, tab.id);
    },
    onCloseAll: () => controller.requestCloseAllTabs(),
    onMoveLeft: () => controller.moveTab(tab.id, -1),
    onMoveRight: () => controller.moveTab(tab.id, 1),
    onMergeInto: () => openModal({ kind: "merge-tab", tabId: tab.id }),
    onRegroup: () => controller.regroupByProject(),
    onLayoutDragStart: (event) => startLayoutDrag(event, { kind: "tab", tabId: tab.id }, controller),
    onRenameStart: () => {
      const origin = document.activeElement;
      renameOrigin.current = origin instanceof HTMLElement && origin.dataset.tabId === tab.id && origin.matches(":focus-visible")
        ? origin : null;
      startTabRename(tab.id);
    },
    onRenameCommit: (title) => {
      renameTab(tab.id, title);
      startTabRename(null);
    },
    onRenameCancel: () => startTabRename(null),
  })), [tabs, terminalTabCount, controller, setActiveTab, openModal, startTabRename, renameTab]);
  const missionTabs = useMemo(() => tabs.filter(tab => tab.kind !== "terminal"), [tabs]);
  const missionTitles = useMissionStore(useShallow(state => Object.fromEntries(
    missionTabs.map(tab => {
      if (tab.kind === "mission") return [tab.id, state.missions[tab.missionId]?.title];
      const task = state.tasks[tab.taskId];
      return [tab.id, task?.mission_id === tab.missionId ? task.title : undefined];
    }),
  )));
  const tabLabels = useMemo(() => {
    const labels = new Map<string, string>();
    tabs.forEach((tab, index) => {
      const title = tab.kind !== "terminal"
        ? missionTitles[tab.id] || tab.title || i18n.t("missions.tabTitle")
        : terminalDisplayTitle(tab.title ?? "").trim() || i18n.t("app.tabTitle", { index: index + 1 });
      labels.set(tab.id, title.trim().replace(/\s+/g, " "));
    });
    return numberDuplicateLabels(labels);
  }, [tabs, missionTitles, i18n]);
  const tabItems = useMemo(() => tabProps.map(item => (
    <MemoTabItem key={item.tab.id} {...item} displayTitle={tabLabels.get(item.tab.id)}
      active={item.tab.id === activeTabId}
      renaming={item.tab.id === renamingTabId}
    />
  )), [tabProps, tabLabels, activeTabId, renamingTabId]);

  /** 초점이 옮겨 간 탭을 막대 안으로 최소한만 민다 — 활성 탭을 보이게 할 때(tabReveal)와 같은 계산. */
  const revealFocusedTab = (tab: HTMLElement) => {
    const bar = tabBarRef.current;
    // happy-dom처럼 scrollTo가 없는 환경에서는 초점만 옮긴다.
    if (!bar || typeof bar.scrollTo !== "function") return;
    const tabRect = tab.getBoundingClientRect();
    const offsetLeft = tabRect.left - bar.getBoundingClientRect().left + bar.scrollLeft;
    // 막대 오른쪽에 붙은 +(sticky)가 가리는 폭은 보이는 자리에서 뺀다(활성 탭 공개와 같은 기준).
    const clientWidth = bar.clientWidth - (bar.querySelector(".tab-add")?.getBoundingClientRect().width ?? 0);
    const left = revealTabScroll({ scrollLeft: bar.scrollLeft, clientWidth }, { offsetLeft, offsetWidth: tabRect.width });
    if (left !== null) scrollTabBarTo(bar, left);
  };

  /**
   * 탭 막대는 tablist 하나에 초점 정지점도 하나다(로빙 tabIndex — 활성 탭만 0). 좌우 화살표·Home/End는
   * 초점만 옮기고 활성 탭은 바꾸지 않는다(수동 활성화 — Enter/Space가 TabItem에서 고른다). 지나가는
   * 탭마다 터미널을 다시 붙이지 않게. 이름 편집 중에는 화살표가 입력 칸의 커서 이동이다.
   */
  const onTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    if (renamingTabId !== null) return;
    const from = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-tab-id]") : null;
    const list = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-tab-id]"));
    const index = from ? list.indexOf(from) : -1;
    if (index < 0 || list.length === 0) return;
    const next = event.key === "Home" ? list[0]
      : event.key === "End" ? list[list.length - 1]
        : list[(index + (event.key === "ArrowRight" ? 1 : -1) + list.length) % list.length];
    event.preventDefault();
    next.focus({ preventScroll: true });
    revealFocusedTab(next);
  };

  return (
    <ControllerContext.Provider value={controller}>
      <div className="workbench" ref={workbenchRef} style={{ display: pageOpen ? "none" : undefined }}>
        <a className="workbench-skip" href="#workbench-main" tabIndex={0} onClick={event => {
          event.preventDefault();
          const main = mainRef.current;
          if (!main) return;
          // 좁은 창에서는 팀 목록도 AI 작업의 본문이 된다.
          const content = activeTab?.kind === "mission" ? main.querySelector<HTMLElement>('main, [role="main"]') : null;
          if (content) {
            content.focus();
            return;
          }
          // 상시 tabindex가 있으면 머리글을 누를 때 터미널 대신 본문이 초점을 받는다.
          main.tabIndex = -1;
          main.addEventListener("blur", () => main.removeAttribute("tabindex"), { once: true });
          main.focus();
        }}>{i18n.t("app.aria.skipToContent")}</a>
        <header className="top-bar">
          <nav className="tab-bar" aria-busy={restoring} ref={tabBarRef} aria-label={i18n.t("app.aria.workspace")}>
            {/* 탭만 tablist에 담는다 — 새 탭 단추(+)와 복원 안내(role="status")는 탭이 아니라 막대의 자식이다. */}
            <div className="tab-list" role="tablist" aria-label={i18n.t("app.aria.tabs")} onKeyDown={onTabListKeyDown}>
              {tabItems}
            </div>
            {restoring && emptyWorkspace ? <span role="status" className="project-loading">{i18n.t("project.loading")}</span> : null}
            <NewTabButton onNewTerminal={() => controller.newTab()} revealClose={revealFocusedTab} />
          </nav>
          <div className="top-actions" ref={topActionsRef}>
            <NotificationBell />
            <CommandPaletteButton platform={platform} />
            <BroadcastToggle />
            <button type="button" className="icon-button" title={i18n.t("missions.office.title")}
              aria-label={i18n.t("missions.office.title")}
              onClick={() => openWorkspaceOffice(activeTab?.kind === "mission" ? activeTab.missionId : undefined)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
                <path d="m12 2 10 5.5v9L12 22 2 16.5v-9L12 2Zm0 20v-9.5L2 7.5m10 5L22 7.5M7 5l10 5v5" />
              </svg>
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={i18n.t("terminalOverview.title")}
              title={i18n.t("terminalOverview.title")}
              onClick={() => useWorkbenchStore.getState().openModal({ kind: "terminal-overview" })}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <rect x="2" y="4" width="20" height="15" rx="2" />
                <path d="M4 12h4l2-5 4 9 2-4h4" strokeLinejoin="round" />
              </svg>
            </button>
            <LayoutEditorButton platform={platform} />
            <AutomationButton />
            <LanguageToggle />
            <NewMissionButton expanded={!!missionCreate} />
            <ShellPicker
              platform={platform}
              hosts={props.hosts}
              onNewTerminal={(shell, hostId, reserved, architecture, cpuSlots, requireGpu, memoryBytes, diskBytes, transportGeneration) => {
                // 이 단추가 초점을 가진 채(마우스·Enter) 새 pane을 만들었다 — 단추에 머물지 않고
                // 그 pane이 바로 입력을 받게 한다(focusTerminal.ts).
                const started = controller.newTerminal(shell, hostId, reserved, architecture, cpuSlots, requireGpu, memoryBytes, diskBytes, transportGeneration);
                if (started) refocusActiveTerminal(controller, ".shell-picker");
                return started;
              }}
            />
            <SettingsButton />
          </div>
        </header>
        {props.hosts ? <HostStatusBar manager={props.hosts} /> : null}
        <StartingRecoveryWarning />
        <div className="workbench-main" id="workbench-main" ref={mainRef}
          role={activeTab?.kind === "mission" ? undefined : "main"}>
          {missionCreate ? <Suspense fallback={loading}><MissionCreateSidebar /></Suspense> : null}
          <div
            className="split-scroll"
            ref={splitScrollRef}
            onAnimationEnd={event => {
              // 모션 설정만 바뀌어도 끝난 전환이 다른 애니메이션으로 다시 시작되지 않게 한다.
              if (event.target === event.currentTarget) delete event.currentTarget.dataset.tabDir;
            }}
            role={activeTab ? "tabpanel" : undefined}
            id={activeTab ? tabDomId("tabpanel", activeTab.id) : undefined}
            aria-labelledby={activeTab ? tabDomId("tab", activeTab.id) : undefined}
          >
            <Suspense fallback={activeTab?.kind === "mission"
              ? <div className="mission-sync-loading muted" role="status">{i18n.t("missions.sync.loading")}</div>
              : loading}>
              {activeTab?.kind === "terminal" && activeTab.root ? (
                <SplitContainer tabId={activeTab.id} />
              ) : activeTab && activeTab.kind === "mission" ? (
                <MissionPage missionId={activeTab.missionId} />
              ) : activeTab && activeTab.kind === "agent-view" ? (
                <MissionAgentView missionId={activeTab.missionId} taskId={activeTab.taskId} />
              ) : (
                <EmptyProject restoring={restoring && emptyWorkspace}
                  onChooseShell={restoreState === "ready" && !tabs.length ? () => {
                    clearFallbackShellProfiles(platform);
                    openModal({ kind: "shell-select" });
                  } : undefined}
                  onRetryRestore={emptyWorkspace ? retryRestore : undefined} />
              )}
            </Suspense>
          </div>
          {/* 화살표로 탐색하는 비활성 탭도 aria-controls 대상은 유지하고, 본문은 선택한 탭만 렌더링한다. */}
          {tabs.map(tab => tab.id === activeTabId ? null : (
            <div key={tab.id} role="tabpanel" id={tabDomId("tabpanel", tab.id)} aria-labelledby={tabDomId("tab", tab.id)} hidden />
          ))}
          {queueOpen && <Suspense fallback={loading}><QueueDrawer /></Suspense>}
        </div>
        {graphOpen && <Suspense fallback={loading}><GraphDrawer /></Suspense>}
        <DeferredSummaryPanel manager={props.hosts} />
        {/* 데몬이 오래됐을 때의 재시작 안내는 배너 대신 스트립의 작은 항목으로 — 배치를 흔들지 않는다. */}
        <ResourceStrip />
      </div>
      {settingsOpen ? <Suspense fallback={pageLoading}><SettingsPage client={props.client} platform={platform} hosts={props.hosts} /></Suspense> : null}
      {page === "layout" ? <Suspense fallback={pageLoading}><LayoutEditorPage platform={platform} /></Suspense> : null}
      {projectIssue && !workspaceSaveIssue ? (
        <div className="workspace-save-warning">
          <span role="alert">{i18n.t("project.failed")}</span>
          <button type="button" onClick={event => {
            // WebKit은 클릭한 버튼에 초점을 주지 않아 모달을 열기 전에 복귀 위치를 지정한다.
            event.currentTarget.focus({ preventScroll: true });
            useWorkbenchStore.getState().openModal({ kind: "projects" });
          }}>
            {i18n.t("project.title")}
          </button>
        </div>
      ) : null}
      {workspaceSaveIssue ? (
        <div className="workspace-save-warning">
          <span role="alert">{i18n.t(workspaceSaveIssue === "too-large" ? "app.workspaceSave.tooLarge" : "app.workspaceSave.unavailable")}</span>
          <button type="button" onClick={event => {
            const restoreFocus = page === "layout" && document.activeElement === event.currentTarget;
            retryWorkspaceSave(useWorkbenchStore.getState());
            if (restoreFocus && !getWorkspaceSaveIssue()) document.getElementById("layout-editor-title")?.focus();
          }}>
            {i18n.t("app.workspaceSave.retry")}
          </button>
        </div>
      ) : null}
      {page === "automation" ? <Suspense fallback={pageLoading}><AutomationPage client={props.client} handoffController={controller} /></Suspense> : null}
      {/* 토스트는 워크벤치 밖에 둔다 — 설정·배치 편집 화면이 떠 있어도(워크벤치 숨김) 막힌 이유·삭제 안내가 보여야 한다. */}
      <NotificationAnnouncements />
      {/* 첫 알림도 라이브 영역의 내용 변경으로 전달되도록 빈 상태에서도 영역을 유지한다. */}
      <div ref={toastRef} className={toast ? "toast" : undefined} role="status" aria-live="polite" aria-atomic="true"
        onMouseEnter={() => setToastPaused(true)}
        onMouseLeave={event => setToastPaused(event.currentTarget.contains(document.activeElement))}
        onFocus={() => setToastPaused(true)}
        onBlur={event => setToastPaused(event.currentTarget.matches(":hover"))}>
        {toast && earlierToasts && <span className="toast-repeat">{earlierToasts}</span>}
        {toast && <ToastDismissButton message={toast} count={toastCount} />}
        {toast && toastCount > 1 && (
          <span className="toast-repeat">{i18n.t("app.toast.repeated", { count: toastCount })}</span>
        )}
      </div>
      {/* 워크벤치가 숨겨진(설정 페이지) 동안에도 종료 확인 등 모달은 보여야 한다. */}
      {modal && (
        <Suspense fallback={<ModalLoading />}>
          <ModalHost platform={platform} restoring={restoring} onRetryRestore={retryRestore} />
        </Suspense>
      )}
      {/* 끌어 놓기 미리보기(04-ui §2-5) — 포털로 body 위에 그린다. */}
      <LayoutDragLayer />
    </ControllerContext.Provider>
  );
}

function StartingRecoveryWarning() {
  const workloads = useWorkbenchStore((s) => s.workloads);
  const { t } = useI18n();
  if (!workloads.some(isStartingRecoveryPending)) return null;
  return (
    <div className="starting-recovery-warning">
      <span role="alert">{t("queue.startRecoveryWarning")}</span>
      <button type="button" onClick={() => useWorkbenchStore.getState().toggleQueueDrawer(true)}>
        {t("queue.title")}
      </button>
    </div>
  );
}

/** 버튼은 초점을 유지하도록 재사용하되, 누를 때와 뗄 때 안내가 다르면 새 안내를 닫지 않는다. */
// 한 번의 렌더 사이에 교체된 안내도 같은 라이브 영역에서 읽는다.
// 화면에는 마지막 토스트만 남기고 연속으로 같은 안내가 오면 기존 반복 횟수를 사용한다.
function useEarlierToasts(toast: string | null, count: number) {
  const announcements = useMemo(() => {
    let pending: string | null = null;
    let earlier = "";
    return {
      subscribe: (notify: () => void) => useWorkbenchStore.subscribe((state, previous) => {
        if (state.toast === previous.toast && state.toastCount === previous.toastCount) return;
        if (!pending || !state.toast) earlier = "";
        else if (pending !== state.toast) {
          earlier += pending + ". ";
          if (previous.toastCount > 1) earlier += t("app.toast.repeated", { count: previous.toastCount }) + " ";
        }
        pending = state.toast;
        notify();
      }),
      snapshot: () => earlier,
      committed: () => { pending = null; },
    };
  }, []);
  const earlier = useSyncExternalStore(announcements.subscribe, announcements.snapshot, () => "");
  usePrePaintEffect(announcements.committed, [announcements, toast, count, earlier]);
  return earlier;
}

function ToastDismissButton({ message, count }: { message: string; count: number }) {
  const { t } = useI18n();
  const button = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  usePrePaintEffect(() => {
    const dismiss = button.current;
    return () => {
      if (document.activeElement === dismiss && origin.current?.isConnected) {
        origin.current.focus({ preventScroll: true });
      }
    };
  }, []);
  const previousMessage = useRef(message);
  usePrePaintEffect(() => {
    // 새 버튼은 이미 맨 위에 있다. 첫 커밋에서 scrollTop을 쓰면 동기 레이아웃이 발생한다.
    if (previousMessage.current === message) return;
    previousMessage.current = message;
    if (button.current) button.current.scrollTop = 0;
  }, [message]);
  const notice = useMemo(() => ({ message, count }), [message, count]);
  const pointer = useRef<typeof notice | null>(null);
  const space = useRef<typeof notice | null>(null);
  return (
    <button ref={button} type="button" className="toast-dismiss" aria-label={`${message} — ${t("app.toast.dismiss")}`}
      onFocus={event => { origin.current = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null; }}
      onPointerDown={event => { if (event.button === 0) pointer.current = notice; }}
      onPointerCancel={() => { pointer.current = null; }}
      onKeyDown={event => {
        if (event.key === " " && !event.repeat) space.current = notice;
      }}
      onBlur={() => { space.current = null; }}
      onClick={event => {
        // Enter와 보조기술의 직접 클릭은 앞선 포인터 조작과 독립적이다.
        const press = event.detail > 0 ? pointer : space;
        const start = press.current;
        press.current = null;
        if (start && start !== notice) return;
        const state = useWorkbenchStore.getState();
        if (state.toast !== message || state.toastCount !== count) return;
        void copyText(message);
        state.setToast(null);
      }}>
      {message}
    </button>
  );
}

/** 첫 대화상자를 읽는 중에도 키 입력을 뒤의 셸로 보내지 않는다. */
function ModalLoading() {
  const controller = useController();
  const { t } = useI18n();
  return (
    <div className="modal-backdrop">
      <div ref={node => node?.focus()} className="modal" role="status" tabIndex={-1}
        onKeyDown={event => {
          if (event.key === "Tab") event.preventDefault();
          if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          const { modal, closeModal } = useWorkbenchStore.getState();
          if (modal?.kind !== "quit") closeModal();
          else if (!controller.quitPending) controller.cancelQuit();
        }}>
        {t("agentSessions.loading")}
      </div>
    </div>
  );
}

function EmptyProject({ restoring, onRetryRestore, onChooseShell }: {
  restoring: boolean;
  onRetryRestore?: () => void;
  onChooseShell?: () => void;
}): JSX.Element {
  const emptyRef = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const quickstartId = useId();
  // WebKit의 기본 Tab 이동에 비동기로 나타나는 빠른 실행 카드와 권한 체크박스도 포함한다.
  useEffect(() => keepTabStops(emptyRef.current), []);
  const controller = useController();
  const openModal = useWorkbenchStore((s) => s.openModal);
  const pendingQuickstarts = useWorkbenchStore((s) => s.pendingQuickstarts);
  const claudeAutonomy = usePreferences(s => s.claudeFullAutonomy);
  const codexAutonomy = usePreferences(s => s.codexFullAutonomy);
  const claudeSandbox = usePreferences(s => s.claudeSandbox);
  const codexSandbox = usePreferences(s => s.codexSandbox);
  const { t } = useI18n();
  const probe = getManagedRunDeps()?.probe;
  const [scan, setScan] = useState<Awaited<ReturnType<typeof scanAgentPrograms>> | null>(null);
  const programs = scan?.programs;
  const detected = scan?.detected;
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [discoverySlow, setDiscoverySlow] = useState(false);
  const [discoveryAttempt, setDiscoveryAttempt] = useState(0);
  const discoveryHeading = useRef<HTMLHeadingElement>(null);
  const retryDiscovery = useRef<HTMLButtonElement>(null);
  // 다시 검색 단추가 사라질 때만 위치를 지킨다. 다음 Tab으로 결과에 접근하고 Enter로 바로 실행되지 않게 한다.
  const keepDiscoveryFocus = useCallback(() => {
    if (retryDiscovery.current && document.activeElement === retryDiscovery.current) discoveryHeading.current?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    if (!probe) return;
    const timer = setTimeout(() => setDiscoverySlow(true), 5_000);
    // StrictMode가 즉시 정리한 효과에서는 CLI 탐색을 시작하지 않는다.
    queueMicrotask(() => {
      if (!active) return;
      void scanAgentPrograms(probe, { force: discoveryAttempt > 0 }).then(
        (found) => {
          if (!active) return;
          if (found.programs.size) keepDiscoveryFocus();
          setScan(found);
        },
        () => { if (active) { setDiscoveryFailed(true); setScan({ programs: new Map(), detected: new Set() }); } },
      ).finally(() => clearTimeout(timer));
    });
    return () => { active = false; clearTimeout(timer); };
  }, [probe, discoveryAttempt, keepDiscoveryFocus]);

  const quickstart = useMemo(() => {
    if (!programs) return null;
    const list = Array.from(programs, ([kind, chosen]) => ({ kind, ...chosen }));
    // 마지막으로 쓴 CLI를 맨 앞으로(W3-4) — 두 번째 방문부터 1-클릭이
    // 더 짧아진다.
    const last = getLastQuickstart();
    if (!last) return list;
    return [...list.filter((c) => c.program === last), ...list.filter((c) => c.program !== last)];
  }, [programs]);

  const runQuickstart = async (candidate: DetectedAgentProgram & { kind: CliKind }) => {
    const { kind } = candidate;
    const state = useWorkbenchStore.getState();
    if (state.pendingQuickstarts.includes(kind)) return;
    // Claude 빠른 실행만 제공자 라우팅(Z.ai·MiniMax) 대상 — 구 데몬이면 실행하지 않고 알린다
    // (조용히 Anthropic으로 떨어지지 않는다).
    const routing = claudeProviderFor(
      candidate.kind,
      usePreferences.getState(),
      state.claudeProviderRouting,
      state.claudeMinimaxRouting,
    );
    if (!routing.ok) {
      controller.toast(t(CLAUDE_PROVIDER_DAEMON_OUTDATED_KEY));
      return;
    }
    useWorkbenchStore.setState({ pendingQuickstarts: [...state.pendingQuickstarts, kind] });
    try {
      const accepted = await controller.runManaged({
        program: candidate.interpreter?.executable ?? candidate.program,
        argv: [
          ...(candidate.interpreter?.scriptArgvPrefix ?? []),
          ...autonomyArgv(kind, [], autonomySetting(kind, usePreferences.getState())),
        ],
        cwd: controller.defaultCwd(),
        priority: 1,
        reservationBytes: "2147483648",
        title: kind,
        claudeProvider: routing.provider,
      });
      if (accepted) rememberQuickstart(candidate.program);
    } finally {
      useWorkbenchStore.setState(s => ({ pendingQuickstarts: s.pendingQuickstarts.filter(item => item !== kind) }));
    }
  };

  return (
    <div className="empty-project" ref={emptyRef}>
      <h2 ref={heading} tabIndex={-1}>
        {onRetryRestore
          ? <span id="workspace-restore-error" role="alert">{t("terminal.session.restoreFailed")}</span>
          : t(restoring ? "project.loading" : "app.empty.title")}
      </h2>
      {onRetryRestore && (
        <button type="button" aria-describedby="workspace-restore-error" onClick={event => {
          // 복원 중에는 이 버튼이 사라지므로 다음 Tab이 첫 화면 안에서 이어지게 한다.
          if (document.activeElement === event.currentTarget) heading.current?.focus();
          onRetryRestore();
        }}>
          {t("app.startup.retry")}
        </button>
      )}
      <p>
        <span id={quickstartId + "-shell"}>{t("app.empty.body")}</span>{" "}
        <span id={quickstartId + "-managed"}>{t("app.empty.managedHint")}</span>
      </p>
      <div className="empty-actions">
        <button type="button" className="primary" aria-describedby={quickstartId + "-shell"} onClick={() => controller.newTerminal()}
          onKeyDown={event => {
            // 셸 선택을 취소한 Enter가 초점 이동 뒤 새 터미널까지 열지 않게 한다.
            if (event.key === "Enter" && event.repeat) event.preventDefault();
          }}>
          {t("app.empty.newTerminal")}
        </button>
        <button type="button" aria-describedby={quickstartId + "-managed"} onClick={() => openModal({ kind: "managed-run" })}>
          {t("app.empty.managedRun")}
        </button>
        <button type="button" aria-haspopup="dialog" disabled={restoring} onClick={() => openModal({ kind: "projects" })}>
          {t("app.empty.projects")}
        </button>
      </div>
      {onChooseShell && <button type="button" aria-haspopup="dialog" onClick={onChooseShell}>
        {t("terminal.select.title")}
      </button>}
      <div className="empty-quickstart">
        <h3 id={quickstartId + "-heading"} ref={discoveryHeading} tabIndex={-1}>{t("app.empty.cliSection")}</h3>
        {!!quickstart?.length && <p id={quickstartId + "-hint"} className="muted">{t("app.empty.cliHint")}</p>}
        <p id={quickstartId + "-status"} role="status" className={quickstart?.length ? "empty-cli-announcement" : "muted"}>
          {quickstart?.length
            ? `${t("app.empty.cliSection")}: ${quickstart.map(item => item.kind).join(", ")}`
            : t(!probe ? "app.empty.cliManual"
              : !quickstart ? "app.empty.cliDetecting"
              : discoveryFailed ? "app.empty.cliDetectionFailed"
              : detected?.size ? "app.empty.cliUnavailable" : "app.empty.cliNone")}
        </p>
        {!quickstart?.length ? (
          <>
            {(quickstart || discoverySlow) && probe && <button ref={retryDiscovery} type="button" aria-describedby={quickstartId + "-status"} onClick={() => {
              keepDiscoveryFocus();
              setDiscoverySlow(false);
              setDiscoveryFailed(false);
              setScan(null);
              setDiscoveryAttempt((attempt) => attempt + 1);
            }}>{t("app.empty.cliRetry")}</button>}
          </>
        ) : (
          <div className="empty-cli-list" role="group"
            aria-labelledby={quickstartId + "-heading"} aria-describedby={quickstartId + "-hint"}>
            {quickstart.map((candidate) => {
              const pending = pendingQuickstarts.includes(candidate.kind);
              const detail = pending ? t("app.empty.cliPending") : candidate.program;
              const detailId = `${quickstartId}-${candidate.kind}`;
              const warn = candidate.kind === "claude" ? claudeAutonomy : candidate.kind === "codex" && codexAutonomy;
              const sandbox = candidate.kind === "claude" ? claudeSandbox : codexSandbox;
              return (
                <div className="empty-cli-entry" key={`${candidate.kind}:${candidate.program}`}>
                  <button
                    type="button"
                    className="empty-cli-card"
                    aria-label={t("app.empty.cliRun", { name: candidate.kind })}
                    aria-describedby={warn ? `${detailId} ${detailId}-warning` : detailId}
                    title={detail}
                    aria-disabled={pending || undefined}
                    onKeyDown={event => {
                      if (event.key === "Enter" && event.repeat) event.preventDefault();
                    }}
                    onClick={() => void runQuickstart(candidate)}
                  >
                    <span className="empty-cli-name">{candidate.kind}</span>
                    <span id={detailId} className="empty-cli-path">{detail}</span>
                  </button>
                  {/* The card's own warning repeats the toggle's note: inside the sandbox, or with nothing holding the agent. */}
                  {warn && <span hidden id={`${detailId}-warning`}>{t(sandbox ? `settings.item.${candidate.kind}Sandbox.compact`
                    : `settings.item.${candidate.kind}FullAutonomy.compact`)}</span>}
                  <AutonomyToggle kind={candidate.kind} disabled={pending} />
                  <span className="empty-cli-announcement" role="status">
                    {pending ? `${candidate.kind}: ${detail}` : ""}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      <MissionStartSteps location="empty" cliMissing={!!probe && !!detected && !discoveryFailed &&
        !detected.has("codex") && !detected.has("claude") && !detected.has("opencode") && !detected.has("gemini")} />
    </div>
  );
}

/** 상단 KO/EN 토글 — 즉시 전체 UI가 전환 언어로 다시 렌더링된다. */
/**
 * 탭 막대의 `+`(05 §3): 누르는 즉시 새 터미널 탭을 연다. 새 AI 작업은
 * 명령 팔레트·네이티브 메뉴·pane 오른쪽 클릭 메뉴에서 연다.
 */
function NewTabButton(props: { onNewTerminal: () => void; revealClose: (button: HTMLElement) => void }): JSX.Element {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="tab-add"
      tabIndex={0}
      aria-label={t("app.newTab")}
      title={t("app.newTab")}
      data-testid="new-tab-button"
      onKeyDown={event => {
        if (event.defaultPrevented || event.key !== "Tab" || !event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
        // 탭을 떠나면 닫기 단추가 Tab 순서에서 빠지므로 역방향 진입 시 활성 탭의 닫기로 돌아간다.
        const close = event.currentTarget.closest(".tab-bar")?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"] .tab-close');
        if (!close) return;
        event.preventDefault();
        // 기본 초점 스크롤은 고정된 +가 가리는 폭을 제외하지 않는다.
        close.focus({ preventScroll: true });
        props.revealClose(close);
      }}
      onClick={props.onNewTerminal}
    >
      +
    </button>
  );
}

/**
 * 새 AI 작업 버튼(05 §3): 보고 있는 터미널의 저장소를 채워 대화상자를 연다.
 * mission 프로토콜이 없으면 숨기지 않고 비활성 + 사유(tooltip)로 설명한다.
 */
function NewMissionButton({ expanded }: { expanded: boolean }): JSX.Element | null {
  const { t } = useI18n();
  const opener = useRef<{ button: HTMLButtonElement; tabId: string } | null>(null);
  useEffect(() => {
    if (expanded || !opener.current) return;
    const { button, tabId } = opener.current;
    opener.current = null;
    const state = useWorkbenchStore.getState();
    if (state.activeTabId === tabId && state.page === "terminal" && !state.modal && document.activeElement === document.body) {
      button.focus();
    }
  }, [expanded]);
  const missions = useMissionStore(s => s.missions);
  const { running, paused, attention } = useMemo(() => {
    let running = 0;
    let paused = 0;
    let attention = 0;
    for (const mission of Object.values(missions)) {
      if (mission.archived_at !== null) continue;
      if (mission.state === "running") running++;
      else if (mission.state === "paused") paused++;
      if (fleetAttention(mission)) attention++;
    }
    return { running, paused, attention };
  }, [missions]);
  const entry = useMissionEntryState();
  const overrides = usePreferences((s) => s.shortcutOverrides);
  // 프로덕션 빌드에서 데몬이 프로토콜을 선언하지 않으면 숨긴다(개발 빌드는 비활성 + 사유).
  if (entry.hidden) return null;
  const hint = shortcutHint("new-mission", currentPlatform(), overrides);
  // 쓸 수 있을 때도 무엇을 하는 버튼인지 한 줄로 알린다(발견성).
  const description = t("missions.newMission.hint");
  const title = entry.enabled
    ? hint
      ? `${description} (${hint})`
      : description
    : entry.reasonKey
      ? t(entry.reasonKey)
      : undefined;
  const badgeCount = attention || (running + paused);
  const fleetTitle = badgeCount
    ? t("missions.fleet.liveSummary", { running, paused, attention })
    : t("missions.fleet.title");
  return (
    <>
      <button
        type="button"
        className="new-mission-button"
        aria-expanded={expanded}
        disabled={!entry.enabled}
        title={title}
        data-testid="new-mission-button"
        onClick={event => {
          const state = useWorkbenchStore.getState();
          const tab = state.tabs.find(item => item.id === state.activeTabId);
          // 터미널 탭은 기존 입력란으로 복귀한다. 작업 탭에는 복귀할 터미널이 없다.
          opener.current = event.detail === 0 && tab && tab.kind !== "terminal"
            ? { button: event.currentTarget, tabId: tab.id } : null;
          openMissionCreate(focusedRepositoryHint(state));
        }}
      >
        + <span className="toolbar-label-full">{t("missions.newMission")}</span>
        <span className="toolbar-label-short" aria-hidden="true">{t("missions.newMission.short")}</span>
      </button>
      <button
        type="button"
        className="mission-fleet-button"
        disabled={!entry.enabled}
        aria-label={fleetTitle}
        title={entry.enabled ? `${fleetTitle}\n${t("missions.agents.toolbar")}` : title}
        data-testid="mission-fleet-button"
        onClick={openMissionFleet}
      >
        <span className="toolbar-label-full">{t("missions.fleet.title")}</span>
        <span className="toolbar-label-short" aria-hidden="true">▦</span>
        {entry.enabled && attention > 0 && running + paused > 0 && (
          <span className="mission-toolbar-running" aria-hidden="true">
            {running > 0 && <span>▶ {running}</span>}
            {paused > 0 && <span>Ⅱ {paused}</span>}
          </span>
        )}
        {entry.enabled && badgeCount > 0 && (
          <span className="mission-toolbar-count" data-attention={attention > 0 || undefined} aria-hidden="true">
            {attention > 0 && "!"}{badgeCount > 99 ? "99+" : badgeCount}
          </span>
        )}
      </button>
      {/* 닫은 작업 탭을 다시 여는 자리(작업은 탭과 무관하게 계속 실행된다). */}
      <button
        type="button"
        className="mission-list-button"
        disabled={!entry.enabled}
        aria-label={t("missions.list.title")}
        title={entry.enabled ? t("missions.list.title") : title}
        data-testid="mission-list-button"
        onClick={openMissionList}
      >
        ☰
      </button>
    </>
  );
}

function CommandPaletteButton({ platform }: { platform: Platform }): JSX.Element {
  const { t } = useI18n();
  const overrides = usePreferences((s) => s.shortcutOverrides);
  const label = t("palette.aria");
  const hint = shortcutHint("palette", platform, overrides);
  return (
    <button
      type="button"
      className="command-palette-button icon-button"
      aria-label={label}
      aria-haspopup="dialog"
      title={hint ? `${label} (${hint})` : label}
      data-testid="command-palette-button"
      onClick={() => useWorkbenchStore.getState().openModal({ kind: "palette" })}
      onMouseDown={(event) => event.preventDefault()}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3z" />
      </svg>
    </button>
  );
}

/**
 * 동기 입력 토글(04 §1): 기본 off인 명시적 기능이라 켜진 상태가 눈에 띄어야
 * 한다. 켤 때만 toast로 한 번 더 알린다 — 끄는 쪽은 위험하지 않다.
 * 라벨 텍스트 대신 방송(전파) 아이콘 — 이름은 aria-label·title이 유지한다.
 */
export function BroadcastToggle(): JSX.Element {
  const { t: translate } = useI18n();
  const controller = useController();
  const on = useWorkbenchStore((s) => s.broadcastInput);
  const hint = translate(on ? "app.broadcast.on" : "app.broadcast.off");
  return (
    <button
      type="button"
      className={`broadcast-toggle icon-button${on ? " on" : ""}`}
      aria-pressed={on}
      aria-label={translate("app.broadcast.label")}
      title={hint}
      onClick={() => controller.toggleBroadcast()}
      onKeyDown={(event) => {
        // Enter를 누른 채로 있어도 방금 끈 동시 입력이 다시 켜지지 않게 한다.
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
      // 마우스로 눌러도 초점을 가져가지 않는다(pane 배지·벨과 같은 규칙) — 켠 뒤에 그대로
      // 입력할 수 있게. 키보드로 누르는 길(Tab·Enter)은 그대로다.
      onMouseDown={(event) => event.preventDefault()}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="1.8" />
        <path d="M16.24 7.76a6 6 0 0 1 0 8.49" />
        <path d="M7.76 16.24a6 6 0 0 1 0-8.49" />
        <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
        <path d="M4.93 19.07a10 10 0 0 1 0-14.14" />
      </svg>
    </button>
  );
}

/**
 * 상단 바 "배치 편집"(04-ui §2-6): 탭·터미널 재배치의 눈에 보이는 진입점. 메뉴·팔레트에만
 * 두면 기능이 있는 줄 모른다. 프로젝트별로 정리(예전 "탭 정리")는 그 화면의 머리에 있다.
 */
function LayoutEditorButton({ platform }: { platform: Platform }): JSX.Element {
  const { t: translate } = useI18n();
  const overrides = usePreferences((s) => s.shortcutOverrides);
  const hint = shortcutHint("layout-editor", platform, overrides);
  return (
    <button
      type="button"
      className="layout-editor-button icon-button"
      aria-label={translate("layoutEditor.open")}
      title={hint ? `${translate("layoutEditor.openHint")} (${hint})` : translate("layoutEditor.openHint")}
      onClick={() => { if (confirmPageNavigation()) useWorkbenchStore.getState().setPage("layout"); }}
    >
      {/* 창이 나뉜 모양 — 탭·터미널 재배치. 이름은 title이 유지한다. */}
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M3 9h18" />
        <path d="M9 9v12" />
      </svg>
    </button>
  );
}

export function LanguageToggle(): JSX.Element {
  const { language, t } = useI18n();
  const setLanguage = useI18nStore((s) => s.setLanguage);
  const failed = useLanguageSaveFailed();
  const warning = useRef<string>();
  useEffect(() => {
    if (failed || !warning.current) return;
    const store = useWorkbenchStore.getState();
    if (store.toast === warning.current) store.setToast(null);
    warning.current = undefined;
  }, [failed]);
  const next: Language = language === "ko" ? "en" : "ko";
  return (
    <button
      type="button"
      className="lang-toggle icon-button"
      onKeyDown={event => {
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
      aria-label={t(next === "en" ? "app.lang.switchToEnglish" : "app.lang.switchToKorean")}
      // 지구본 아이콘에는 현재 언어가 안 보이므로 title에 전환 방향을 함께 적는다.
      title={`${t("app.lang.toggle")} (${language.toUpperCase()} → ${next.toUpperCase()})`}
      onClick={() => {
        setLanguage(next);
        if (useLanguageSaveFailed.getState()) {
          warning.current = translate(next, "app.lang.saveFailed");
          flashToast(warning.current);
        }
      }}
      // 마우스로 눌러도 초점을 가져가지 않는다(pane 배지·벨과 같은 규칙) — 바꾼 뒤에 그대로
      // 입력할 수 있게. 키보드로 누르는 길(Tab·Enter)은 그대로다.
      onMouseDown={(event) => event.preventDefault()}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M3 12h18" />
        <path d="M12 3a13.5 13.5 0 0 1 3.5 9A13.5 13.5 0 0 1 12 21a13.5 13.5 0 0 1-3.5-9A13.5 13.5 0 0 1 12 3z" />
      </svg>
    </button>
  );
}
