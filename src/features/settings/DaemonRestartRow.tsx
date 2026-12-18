/**
 * 설정 → 일반: 백그라운드 실행 관리자(iyagi-termd) 재시작.
 *
 * 데몬은 앱보다 오래 산다(02-runner §1). 앱을 업데이트해도 옛 데몬 프로세스가
 * 그대로 돌면 고친 코드가 반영되지 않는다 — 앱을 다시 시작해도 새 앱이 옛
 * 데몬에 다시 붙을 뿐이다. 이 행이 그 데몬을 갈아 끼우는 유일한 UI 경로다.
 * 상태 줄은 `transportStatus().daemonOutdated`(디스크의 데몬 바이너리와의 빌드
 * 비교)를 보여 주고, 재시작은 확인을 거쳐 최신 데몬이어도 강제로 한다(멈춘
 * 데몬도 살릴 수 있게). 데몬의 PTY도 함께 끝나므로 확인 문구가 그것을 알린다.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient } from "../daemon/client";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { normalizeHostId } from "../bridge/hostKeys";
import { SettingRow } from "./controls";
import type { SettingsItemDef } from "./schema";

type Phase = "idle" | "confirm" | "restarting" | "done" | "failed";

function RestartImpact(): JSX.Element {
  const { t } = useI18n();
  const count = useWorkbenchStore(({ panes }) => {
    const sessions = new Set<string>();
    for (const pane of Object.values(panes)) {
      if (!pane.sessionId || normalizeHostId(pane.hostId) !== "local") continue;
      if (pane.phase === "live" || pane.phase === "replaying") sessions.add(pane.sessionId);
    }
    return sessions.size;
  });
  return <p role="status">{t("settings.item.daemonRestart.connected", { count })}</p>;
}

export function DaemonRestartRow({ item, client }: { item: SettingsItemDef; client: DaemonClient }): JSX.Element {
  const { t } = useI18n();
  const [outdated, setOutdated] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  // 확인 단계의 단추들은 누르면 사라진다 — 초점을 재시작 단추로 돌려놓지 않으면 문서 맨 앞으로 빠졌다.
  const restartButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (!returnFocus.current || phase === "confirm" || phase === "restarting") return;
    returnFocus.current = false;
    // 재시작을 기다리며 다른 설정으로 옮긴 초점은 그대로 둔다.
    if (document.activeElement && document.activeElement !== document.body) return;
    restartButton.current?.focus();
  }, [phase]);

  // 재시작 전에 보낸 조회가 재시작 후의 연결 상태를 덮어쓰지 않게 한다.
  const latestCheck = useRef(0);
  const refresh = useCallback(async () => {
    const check = ++latestCheck.current;
    let next: boolean | null = null;
    try {
      const status = await client.transportStatus?.();
      // 연결 해제 시 브리지가 daemonOutdated를 false로 초기화하므로 버전은 알 수 없다.
      if (status?.controlAlive) next = status.daemonOutdated;
    } catch {
      // 재연결 중이면 상태를 모른다 — 상태 줄을 비운다.
    }
    if (check === latestCheck.current) setOutdated(next);
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const restart = async (): Promise<void> => {
    returnFocus.current = true;
    setPhase("restarting");
    try {
      await client.restartDaemon?.({ force: true });
      setPhase("done");
    } catch {
      setPhase("failed");
    }
    // 시간 안에 끝나지 않았어도 새 데몬이 곧 올라올 수 있다 — 상태를 다시 맞춘다.
    void refresh();
  };

  const status =
    phase === "done"
      ? t("settings.item.daemonRestart.done")
      : outdated === true
        ? t("settings.item.daemonRestart.outdated")
        : outdated === false
          ? t("settings.item.daemonRestart.current")
          : null;

  return (
    <SettingRow item={item} layout="stacked">
      {(id) => (
        <div className="daemon-restart">
          {status ? (
            <p className="muted" role="status" data-testid="daemon-restart-status">
              {status}
            </p>
          ) : null}
          {phase === "confirm" ? (
            <>
              <p>{t("settings.item.daemonRestart.confirm")}</p>
              <RestartImpact />
              <div className="daemon-restart-actions">
                {/* 모든 터미널이 끝나는 동작이라 초점은 안전한 쪽(취소)에 둔다. */}
                <button type="button" autoFocus onClick={() => { returnFocus.current = true; setPhase("idle"); }}>
                  {t("settings.cancel")}
                </button>
                <button id={id} type="button" onClick={() => void restart()} data-testid="daemon-restart-confirm">
                  {t("settings.item.daemonRestart.button")}
                </button>
              </div>
            </>
          ) : (
            <button
              ref={restartButton}
              id={id}
              type="button"
              disabled={phase === "restarting"}
              onClick={() => setPhase("confirm")}
              data-testid="daemon-restart"
            >
              {phase === "restarting" ? t("settings.item.daemonRestart.restarting") : t("settings.item.daemonRestart.button")}
            </button>
          )}
          {/* 성공 문구(role=status)처럼 실패도 화면 낭독기에 알린다 — 로그인 시 실행 행의 오류와 같다. */}
          {phase === "failed" ? <p className="setting-error" role="alert">{t("settings.item.daemonRestart.failed")}</p> : null}
        </div>
      )}
    </SettingRow>
  );
}
