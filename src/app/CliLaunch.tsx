import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { scanAgentPrograms, type DetectedAgentProgram } from "../features/profiles/autoDiscovery";
import type { CliKind } from "../features/profiles/types";
import { AutonomyToggle } from "../features/workloads/AutonomyToggle";
import { useMissionEntryState } from "../features/missions/entryPoints";
import { runtimeNames } from "../features/missions/labels";
import { autonomyArgv, autonomySetting } from "../features/workloads/autonomy";
import { CLAUDE_PROVIDER_DAEMON_OUTDATED_KEY, claudeProviderFor } from "../features/workloads/claudeProvider";
import { getManagedRunDeps } from "../features/workloads/managedRunDeps";
import { getLastQuickstart, rememberQuickstart } from "../features/workloads/quickstartMemory";
import { useI18n } from "../i18n";
import { usePreferences } from "../store/preferences";
import { useWorkbenchStore } from "../store/workbenchStore";
import { useController } from "./controllerContext";

/** 이 컴퓨터에서 바로 실행할 수 있는 AI CLI를 찾는다. */
export function useCliScan() {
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

  return {
    probe, programs, detected, discoveryFailed, discoverySlow, discoveryHeading, retryDiscovery,
    // AI 작업을 실행할 CLI가 없다. 설정의 감지와 같은 목록을 써야 두 안내가 같다(mcode는 터미널 전용).
    missing: !!probe && !!detected && !discoveryFailed && ![...detected].some(kind => kind in runtimeNames),
    retry: () => {
      keepDiscoveryFocus();
      setDiscoverySlow(false);
      setDiscoveryFailed(false);
      setScan(null);
      setDiscoveryAttempt((attempt) => attempt + 1);
    },
  };
}

/** 찾은 CLI를 한 번 눌러 실행하고 그 터미널을 연다. 빈 탭과 통합 관제가 함께 쓴다. */
export function CliLaunch({ cli, cwd }: { cli: ReturnType<typeof useCliScan>; cwd?: string }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const quickstartId = useId();
  const pendingQuickstarts = useWorkbenchStore((s) => s.pendingQuickstarts);
  const claudeAutonomy = usePreferences(s => s.claudeFullAutonomy);
  const codexAutonomy = usePreferences(s => s.codexFullAutonomy);
  const claudeSandbox = usePreferences(s => s.claudeSandbox);
  const codexSandbox = usePreferences(s => s.codexSandbox);
  const { probe, programs, detected, discoveryFailed, discoverySlow } = cli;
  const guidesReady = useMissionEntryState().enabled;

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
        cwd: cwd ?? controller.defaultCwd(),
        priority: 1,
        reservationBytes: "2147483648",
        title: kind,
        claudeProvider: routing.provider,
        // 찾은 경로와 폴더는 이 컴퓨터의 것이다. 원격 창을 보다 와도 그 호스트로 보내지 않는다.
        hostId: "local",
        attach: true,
      });
      if (accepted) rememberQuickstart(candidate.program);
    } finally {
      useWorkbenchStore.setState(s => ({ pendingQuickstarts: s.pendingQuickstarts.filter(item => item !== kind) }));
    }
  };

  return (
    <div className="empty-quickstart">
      <h3 id={quickstartId + "-heading"} ref={cli.discoveryHeading} tabIndex={-1}>{t("app.empty.cliSection")}</h3>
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
          {/* 공식 설치 안내, 다시 찾기, 로그인이 모두 빠른 설정에 있다. */}
          {guidesReady && detected?.size === 0 && !discoveryFailed && <button type="button"
            aria-describedby={quickstartId + "-status"}
            onClick={() => useWorkbenchStore.getState().openSettings("missions")}>{t("app.empty.cliInstall")}</button>}
          {(quickstart || discoverySlow) && probe && <button ref={cli.retryDiscovery} type="button"
            aria-describedby={quickstartId + "-status"} onClick={cli.retry}>{t("app.empty.cliRetry")}</button>}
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
  );
}
