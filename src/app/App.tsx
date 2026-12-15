/**
 * App root: wires the workbench to a daemon client.
 *
 * Inside the Tauri webview the real transport client (bridge RPCs + Channel
 * event/output streams, ticket I04) is used; the plain-browser dev preview
 * keeps MockDaemonClient (echo shell, queue admission, resource snapshots)
 * behind the same DaemonClient interface — no component changes required.
 */

import { lazy, Suspense, useEffect, useLayoutEffect, useState } from "react";
import { homeDir } from "@tauri-apps/api/path";
import { createDaemonClient } from "../features/bridge/realClient";
import { HostClientManager } from "../features/bridge/hostClients";
import { isTauri, tauriIpcAdapter } from "../features/bridge/ipc";
import { mockSystemProbe, tauriSystemProbe } from "../features/bridge/systemProbe";
import { retryPauseForReviewOnce } from "../features/automation/pauseForReview";
import { setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { setShellProbe } from "../features/terminal/shellDeps";
import { autoConfigureDetectedProfiles } from "../features/profiles/autoDiscovery";
import { installMockDaemonTestHarness } from "../features/missions/devHarness";
import { installMockHostHarness } from "../features/hosts/devHarness";
import { useI18n } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";
import { currentPlatform } from "../features/terminal/shortcuts";
import { isMobileLayout } from "../features/mobile/mobileInput";

const MobileApp = lazy(() => import("../features/mobile/MobileApp").then(m => ({ default: m.MobileApp })));
const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

/**
 * Module-level singleton: StrictMode double-render must not duplicate it.
 * `isTauri()` is checked once at module load; the transport choice does not
 * change during a session.
 */
const client = createDaemonClient();
// "초안만 받기"는 규칙이 방금 보내거나 실패한 만큼으로도 거절된다 — 페이지는 손대지 않고 여기서 한 번 다시 보낸다.
retryPauseForReviewOnce(client);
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
const probe = import.meta.env.DEV && !isTauri() ? mockSystemProbe() : tauriSystemProbe(tauriIpcAdapter);
setManagedRunDeps({ client, probe });
setShellProbe(probe);
if (isTauri() && currentPlatform() !== "android") {
  void autoConfigureDetectedProfiles(probe).catch(() => undefined);
} else if (import.meta.env.DEV) {
  // 브라우저 미리보기 전용 시나리오 패드(O16): window.__mockDaemon 노출.
  // production build에서는 이 분기가 사라진다.
  installMockDaemonTestHarness(client);
  if (!isTauri()) installMockHostHarness(hosts);
}

export function App(): JSX.Element {
  const { language, t } = useI18n();
  const [home, setHome] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [homeAttempt, setHomeAttempt] = useState(0);
  const [homeSlow, setHomeSlow] = useState(false);
  const [width, setWidth] = useState(() => typeof window === "undefined" ? 1024 : window.innerWidth);
  const platform = currentPlatform();
  // 회전 중에도 열린 화면과 미션 목록에서 선택한 작업·작성 패널을 유지한다. Android는 항상 모바일 전용이다.
  const keepWorkbench = useWorkbenchStore(state => state.page === "automation" || state.modal?.kind === "palette" ||
    state.modal?.kind === "projects" || state.modal?.kind === "mission-list" ||
    (state.page === "terminal" && (state.missionCreate !== null ||
      state.tabs.some(tab => tab.id === state.activeTabId && tab.kind === "mission"))));
  const mobile = isMobileLayout(width, platform) && (platform === "android" || !keepWorkbench);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  usePrePaintEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  useEffect(() => {
    if (mobile || !isTauri() || home !== undefined || error !== null) return;
    let active = true;
    setHomeSlow(false);
    const timer = setTimeout(() => setHomeSlow(true), 5_000);
    void homeDir().then(
      (path) => { if (active) setHome(path); },
      (cause: unknown) => { if (active) setError(String(cause)); },
    );
    return () => { active = false; clearTimeout(timer); };
  }, [home, error, mobile, homeAttempt]);
  if (mobile) return (
    <Suspense fallback={<main className="app-startup" role="status">{t("agentSessions.loading")}</main>}>
      <MobileApp manager={hosts} />
    </Suspense>
  );
  // Resolve the native home before Workbench can launch its first session.
  if (isTauri() && home === undefined) {
    return (
      <main className="app-startup">
        {error === null ? (
          <p role="status">{t(homeSlow ? "app.startup.slowHome" : "app.startup.loadingHome")}</p>
        ) : (
          <p role="alert">{t("app.startup.homeError", { reason: error })}</p>
        )}
        {(error !== null || homeSlow) && (
          <button type="button" onClick={() => {
            setError(null);
            setHomeAttempt(attempt => attempt + 1);
          }}>{t("app.startup.retry")}</button>
        )}
      </main>
    );
  }
  return <Workbench client={client} hosts={hosts} home={home} />;
}
