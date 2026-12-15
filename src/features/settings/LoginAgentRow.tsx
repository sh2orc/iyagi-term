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
  const current = useRef(0);
  const controls = useRef<HTMLDivElement>(null);
  // 누른 단추는 동작 중 비활성이 되거나("복구 필요"의 끄기) 사라져 초점이 문서 맨 앞으로 빠졌다 — 끝나면 주 단추로 돌려준다.
  const mainButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);

  const update = useCallback(async (enabled?: boolean, quiet = false) => {
    const id = ++current.current;
    // The focus re-check stays quiet: disabling the buttons would drop keyboard focus and flash "loading".
    if (!quiet) {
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
    // 창 복귀 후 단추가 바뀌면 응답 시점에 이 행 안에 있던 초점만 복원한다.
    if (quiet) refocus.current = !!controls.current?.contains(document.activeElement);
    setStatus(actual);
    setError(message);
    setBusy(false);
  }, [client]);

  useEffect(() => {
    refocus.current = false;
    void update();
    return () => { ++current.current; };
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
  return <SettingRow item={item} layout="stacked">{id =>
    <div ref={controls} className="daemon-restart" aria-busy={busy}>
      {status && <p role="status">{t(statusKeys[status])}</p>}
      {error && <p role="alert" className="setting-error">{t("settings.item.loginAgent.error")} {error}</p>}
      {status === null
        ? <button id={id} ref={mainButton} disabled={busy} onClick={() => act()}>{t(busy ? "settings.item.loginAgent.loading" : "settings.item.loginAgent.retry")}</button>
        : <div className="daemon-restart-actions">
          <button id={id} ref={mainButton} disabled={busy} onClick={() => act(enable)}>
            {t(status === "needs_repair" ? "settings.item.loginAgent.repair" : action)}
          </button>
          {status === "needs_repair" && <button disabled={busy} onClick={() => act(false)}>{t("settings.item.loginAgent.disable")}</button>}
        </div>}
    </div>}
  </SettingRow>;
}
