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

  const update = useCallback(async (enabled?: boolean, quiet = false) => {
    const id = ++current.current;
    // The focus re-check stays quiet: disabling the buttons would drop keyboard focus and flash "loading".
    if (!quiet) {
      setBusy(true);
      setError("");
    }
    try {
      const actual = await client.loginAgent!(enabled);
      if (id === current.current) {
        setStatus(actual);
        setError("");
      }
    } catch (reason) {
      if (id === current.current) {
        setError(String(reason));
        setStatus(null);
      }
    } finally {
      if (id === current.current) setBusy(false);
    }
  }, [client]);

  useEffect(() => {
    void update();
    return () => { ++current.current; };
  }, [update]);

  useEffect(() => {
    if (busy) return;
    const refresh = () => { void update(undefined, true); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [busy, update]);

  const enable = status === "disabled" || status === "needs_repair";
  const action = enable ? "settings.item.loginAgent.enable" : "settings.item.loginAgent.disable";
  return <SettingRow item={item} layout="stacked">{id =>
    <div className="daemon-restart" aria-busy={busy}>
      {status && <p role="status">{t(statusKeys[status])}</p>}
      {error && <p role="alert" className="setting-error">{t("settings.item.loginAgent.error")} {error}</p>}
      {status === null
        ? <button id={id} disabled={busy} onClick={() => void update()}>{t(busy ? "settings.item.loginAgent.loading" : "settings.item.loginAgent.retry")}</button>
        : <div className="daemon-restart-actions">
          <button id={id} disabled={busy} onClick={() => void update(enable)}>
            {t(status === "needs_repair" ? "settings.item.loginAgent.repair" : action)}
          </button>
          {status === "needs_repair" && <button disabled={busy} onClick={() => void update(false)}>{t("settings.item.loginAgent.disable")}</button>}
        </div>}
    </div>}
  </SettingRow>;
}
