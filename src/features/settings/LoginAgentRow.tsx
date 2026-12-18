import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient, LoginAgentStatus } from "../daemon/client";
import { useI18n } from "../../i18n";
import { SettingRow } from "./controls";
import type { SettingsItemDef } from "./schema";

const statusKeys: Record<LoginAgentStatus, string> = {
  disabled: "settings.item.loginAgent.disabled",
  registered: "settings.item.loginAgent.registered",
  needs_repair: "settings.item.loginAgent.needsRepair",
  needs_approval: "settings.item.loginAgent.needsApproval",
};

export function LoginAgentRow({ item, client }: { item: SettingsItemDef; client: DaemonClient }): JSX.Element {
  const { t } = useI18n();
  const [status, setStatus] = useState<LoginAgentStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const current = useRef(0);
  const controls = useRef<HTMLDivElement>(null);
  // 누른 단추는 동작 중 비활성이 되거나("복구 필요"의 끄기) 사라져 초점이 문서 맨 앞으로 빠졌다 — 끝나면 주 단추로 돌려준다.
  const mainButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);

  const update = useCallback(async (enabled?: boolean, quiet = false) => {
    // busy가 렌더링되기 전 창 복귀 조회가 진행 중인 저장 응답을 무효화하지 않도록 한다.
    if (pending.current) return;
    const id = ++current.current;
    // The focus re-check stays quiet: disabling the buttons would drop keyboard focus and flash "loading".
    if (!quiet) {
      pending.current = true;
      setBusy(true);
      setError("");
    }
    let actual: LoginAgentStatus | null = null;
    let message = "";
    try {
      actual = await client.loginAgent!(enabled);
    } catch (reason) {
      message = String(reason);
    }
    if (id !== current.current) return;
    pending.current = false;
    // 창 복귀 후 단추가 바뀌면 응답 시점에 이 행 안에 있던 초점만 복원한다.
    if (quiet) refocus.current = !!controls.current?.contains(document.activeElement);
    setStatus(actual);
    setError(message);
    setBusy(false);
  }, [client]);

  useEffect(() => {
    refocus.current = false;
    void update();
    return () => { ++current.current; pending.current = false; };
  }, [update]);

  useEffect(() => {
    if (busy || !refocus.current) return;
    refocus.current = false;
    // 그사이 사용자가 다른 곳으로 옮겼으면 빼앗지 않는다.
    if (!document.activeElement || document.activeElement === document.body) mainButton.current?.focus();
  }, [busy, status]);
  const act = (enabled?: boolean) => {
    refocus.current = true;
    void update(enabled);
  };
  useEffect(() => {
    if (busy) return;
    const refresh = () => { void update(undefined, true); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [busy, update]);

  const enable = status === "disabled" || status === "needs_repair";
  const action = enable ? "settings.item.loginAgent.enable" : "settings.item.loginAgent.disable";
  // SettingRow의 고정 라벨 대신 현재 버튼에 표시된 동작을 읽는다.
  const buttonLabel = status === null
    ? t(busy ? "settings.item.loginAgent.loading" : "settings.item.loginAgent.retry")
    : t(status === "needs_repair" ? "settings.item.loginAgent.repair" : action);
  return <SettingRow item={item} layout="stacked">{id =>
    <div ref={controls} className="daemon-restart" onKeyDown={event => {
      // 저장 뒤 같은 자리에 생긴 반대 동작을 누르고 있던 Enter로 실행하지 않는다.
      if (event.key === "Enter" && event.repeat) event.preventDefault();
    }}>
      {status && <p role="status">{t(busy ? "settings.item.loginAgent.updating" : statusKeys[status])}</p>}
      {error && <p role="alert" className="setting-error">{t("settings.item.loginAgent.error")} {error}</p>}
      {status === null
        ? <div aria-live="polite" aria-atomic="true">
          <button id={id} aria-label={buttonLabel} ref={mainButton} disabled={busy} onClick={() => act()}>
            {buttonLabel}
          </button>
        </div>
        : <div className="daemon-restart-actions" aria-busy={busy}>
          <button id={id} aria-label={buttonLabel} ref={mainButton} disabled={busy} onClick={() => act(enable)}>
            {buttonLabel}
          </button>
          {status === "needs_repair" && <button disabled={busy} onClick={() => act(false)}>{t("settings.item.loginAgent.disable")}</button>}
        </div>}
    </div>}
  </SettingRow>;
}
