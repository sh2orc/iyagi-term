/**
 * App root: wires the workbench to a daemon client.
 *
 * Inside the Tauri webview the real transport client (bridge RPCs + Channel
 * event/output streams, ticket I04) is used; the plain-browser dev preview
 * keeps MockDaemonClient (echo shell, queue admission, resource snapshots)
 * behind the same DaemonClient interface — no component changes required.
 */

import { Component, lazy, type ReactNode, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { homeDir } from "@tauri-apps/api/path";
import { createDaemonClient } from "../features/bridge/realClient";
import { HostClientManager } from "../features/bridge/hostClients";
import { isTauri, tauriIpcAdapter } from "../features/bridge/ipc";
import { mockSystemProbe, tauriSystemProbe } from "../features/bridge/systemProbe";
import { setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { setShellProbe } from "../features/terminal/shellDeps";
import { autoConfigureDetectedProfiles } from "../features/profiles/autoDiscovery";
import { installMockDaemonTestHarness } from "../features/missions/devHarness";
import { installMockHostHarness } from "../features/hosts/devHarness";
import { t, useI18n } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { StartupLoading } from "./StartupLoading";
import "./workbench.css";
import { useWorkbenchHistory } from "./workbenchHistory";
import { currentPlatform } from "../features/terminal/shortcuts";
import { isMobileLayout } from "../features/mobile/mobileInput";

const loadMobileApp = () => import("../features/mobile/MobileApp").then(m => ({ default: m.MobileApp }));
const MobileApp = lazy(loadMobileApp);
const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

/**
 * Module-level singleton: StrictMode double-render must not duplicate it.
 * `isTauri()` is checked once at module load; the transport choice does not
 * change during a session.
 */
const nativeRuntime = isTauri();
const client = createDaemonClient();
// 모바일 홈에서는 자동화 스토어가 필요 없다. 글꼴 대기 중 미리 읽기와 첫 렌더가
// 겹쳐도 공유 클라이언트의 "초안만 받기" 재시도는 한 번만 설치한다.
let pauseRetryInstalled = false;
async function loadWorkbench() {
  const { Workbench, retryPauseForReviewOnce } = await import("./workbenchEntry");
  if (!pauseRetryInstalled) {
    retryPauseForReviewOnce(client);
    pauseRetryInstalled = true;
  }
  return { default: Workbench };
}
const Workbench = import.meta.env.SSR ? (await loadWorkbench()).default : lazy(loadWorkbench);
const hosts = new HostClientManager(client);

// Vite can replace this module without destroying the native WebView. Drop
// callbacks held by the superseded client so only the next controller owns
// daemon events; workloads themselves remain in the detached daemon.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    hosts.dispose();
    client.dispose?.();
  });
}

// 관리 실행 폼(I11)은 DaemonClient와 SystemProbe를 seam으로 주입받는다.
// Tauri 안에서는 Rust 브리지 명령 실행, 브라우저 미리보기는 결정적 mock.
const probe = import.meta.env.DEV && !nativeRuntime ? mockSystemProbe() : tauriSystemProbe(tauriIpcAdapter);
setManagedRunDeps({ client, probe });
setShellProbe(probe);
if (nativeRuntime && currentPlatform() !== "android") {
  void autoConfigureDetectedProfiles(probe).catch(() => undefined);
} else if (import.meta.env.DEV) {
  // 브라우저 미리보기 전용 시나리오 패드(O16): window.__mockDaemon 노출.
  // production build에서는 이 분기가 사라진다.
  installMockDaemonTestHarness(client);
  if (!nativeRuntime) installMockHostHarness(hosts);
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    // React.lazy는 실패한 import도 캐시하므로 새로고침으로 다시 시작한다.
    return (
      <main className="app-startup">
        <p id="app-render-error" role="alert">{t("app.startup.renderError")}</p>
        <button type="button" autoFocus aria-describedby="app-render-error" onClick={() => window.location.reload()}>
          {t("app.startup.reload")}
        </button>
      </main>
    );
  }
}

interface AppProps {
  loadFonts?: () => Promise<unknown>;
}

export function App(props: AppProps): JSX.Element {
  return <AppErrorBoundary><BrowserHistory /><AppContent {...props} /></AppErrorBoundary>;
}

// 좁은 창에서는 Workbench가 사라져도 앞으로 가기와 새로고침으로 설정을 복원해야 한다.
function BrowserHistory(): null {
  useWorkbenchHistory();
  return null;
}

function AppContent({ loadFonts }: AppProps): JSX.Element {
  const { language, t } = useI18n();
  const [home, setHome] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [homeAttempt, setHomeAttempt] = useState(0);
  const homeLookup = useRef<{ attempt: number; slowAt: number; result: Promise<string> } | null>(null);
  const [homeSlow, setHomeSlow] = useState(false);
  const platform = currentPlatform();
  const [compact, setCompact] = useState(() => isMobileLayout(typeof window === "undefined" ? 1024 : window.innerWidth, platform));
  // 관제에서 선택한 탭이 열리자마자 모바일 홈으로 전환되지 않도록 한다.
  const overviewTarget = useWorkbenchStore(s => s.overviewTargetTabId);
  const viewingTarget = useWorkbenchStore(s => !!s.overviewTargetTabId && s.activeTabId === s.overviewTargetTabId && s.page === "terminal");
  useEffect(() => {
    // resize 이벤트보다 먼저 카드를 열면 compact에는 아직 이전 폭이 반영되어 있다.
    if (overviewTarget && (!viewingTarget || (!compact && !isMobileLayout(window.innerWidth, platform)))) {
      useWorkbenchStore.setState({ overviewTargetTabId: null });
    }
  }, [compact, overviewTarget, platform, viewingTarget]);
  // 회전 중에도 열린 화면과 미션 목록에서 선택한 작업·작성 패널을 유지한다. Android는 항상 모바일 전용이다.
  const keepWorkbench = useWorkbenchStore(state => state.page === "automation" ||
    viewingTarget ||
    state.page === "settings" || state.page === "layout" || state.modal?.kind === "palette" ||
    state.modal?.kind === "shortcut-help" || state.modal?.kind === "projects" || state.modal?.kind === "mission-list" ||
    state.modal?.kind === "handoff" || state.modal?.kind === "agent-sessions" ||
    state.modal?.kind === "terminal-overview" || state.modal?.kind === "ai-office" ||
    (state.page === "terminal" && (state.missionCreate !== null ||
      state.tabs.some(tab => tab.id === state.activeTabId && (tab.kind === "mission" || tab.kind === "agent-view")))));
  const mobile = compact && (platform === "android" || !keepWorkbench);
  const wasMobile = useRef(mobile);
  usePrePaintEffect(() => { wasMobile.current = mobile; }, [mobile]);
  const [fontsLoaded, setFontsLoaded] = useState(!loadFonts);
  const [terminalRequested, setTerminalRequested] = useState(false);
  useEffect(() => {
    if (loadFonts && !fontsLoaded && (!mobile || terminalRequested)) {
      if (!mobile) void loadWorkbench().catch(() => {}); // 글꼴과 병행하고 로드 오류는 렌더 시 처리한다.
      void loadFonts().then(() => setFontsLoaded(true));
    }
  }, [loadFonts, fontsLoaded, mobile, terminalRequested]);
  useEffect(() => {
    if (platform === "android") return;
    const onResize = () => setCompact(isMobileLayout(window.innerWidth, platform));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [platform]);
  usePrePaintEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  useEffect(() => {
    if (mobile || !nativeRuntime || home !== undefined || error !== null) return;
    let active = true;
    // StrictMode나 화면 폭 전환으로 효과가 다시 실행돼도 명시적으로 재시도할 때만 새로 조회한다.
    if (homeLookup.current?.attempt !== homeAttempt) {
      homeLookup.current = { attempt: homeAttempt, slowAt: performance.now() + 5_000, result: homeDir() };
    }
    // 모바일 화면에서 보낸 시간도 같은 조회의 대기 시간에 포함한다.
    const remaining = homeLookup.current.slowAt - performance.now();
    setHomeSlow(remaining <= 0);
    const timer = remaining > 0 ? setTimeout(() => setHomeSlow(true), remaining) : undefined;
    void homeLookup.current.result.then(
      (path) => { if (active) setHome(path); },
      (cause: unknown) => { if (active) setError(String(cause)); },
    );
    return () => { active = false; clearTimeout(timer); };
  }, [home, error, mobile, homeAttempt]);
  // 글꼴 준비를 기다리는 동안에도 홈 조회 오류와 재시도를 바로 표시한다.
  if (!mobile && nativeRuntime && home === undefined) {
    return (
      <main className="app-startup">
        {error === null ? (
          <p id="home-lookup-message" role="status">{t(homeSlow ? "app.startup.slowHome" : "app.startup.loadingHome")}</p>
        ) : (
          <p id="home-lookup-message" role="alert">{t("app.startup.homeError", { reason: error })}</p>
        )}
        {(error !== null || homeSlow) && (
          <button type="button" autoFocus={homeAttempt > 0} aria-describedby="home-lookup-message"
            onKeyDown={event => {
              if (event.key === "Enter" && event.repeat && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                event.preventDefault();
              }
            }}
            onClick={() => {
              setError(null);
              setHomeAttempt(attempt => attempt + 1);
            }}>{t("app.startup.retry")}</button>
        )}
      </main>
    );
  }
  // 홈 조회는 글꼴 준비와 병행하되 두 레이아웃 모두 xterm 측정 전에 기다린다.
  if (!mobile && !fontsLoaded) return <StartupLoading slowMessage="app.startup.slowFonts" />;
  return (
    <Suspense fallback={<StartupLoading slowMessage="app.startup.slowScreen" />}>
      {mobile
        ? <MobileApp manager={hosts} focusOnMount={!wasMobile.current} onNeedFonts={fontsLoaded ? undefined : () => setTerminalRequested(true)} />
        : <Workbench client={client} hosts={hosts} home={home} />}
    </Suspense>
  );
}
