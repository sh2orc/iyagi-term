import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonClient, LoginAgentStatus } from "../daemon/client";
import { useI18n } from "../../i18n";
import { SettingRow } from "./controls";
import type { SettingsItemDef } from "./schema";

export function LoginAgentRow({ item, client }: { item: SettingsItemDef; client: DaemonClient }): JSX.Element {
  const { t } = useI18n();
  const [status, setStatus] = useState<LoginAgentStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const current = useRef(0);

  const update = useCallback(async (enabled?: boolean) => {
    const id = ++current.current;
    setBusy(true);
    setError("");
    try {
      const actual = await client.loginAgent!(enabled);
      if (id === current.current) setStatus(actual);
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

  return <SettingRow item={item} layout="stacked">{id =>
    <div className="daemon-restart" aria-busy={busy}>
      {status && <p role="status">{t(`settings.item.loginAgent.${status === "needs_repair" ? "needsRepair" : status}`)}</p>}
      {error && <p role="alert" className="setting-error">{t("settings.item.loginAgent.error")} {error}</p>}
      {status === null
        ? <button id={id} disabled={busy} onClick={() => void update()}>{t(busy ? "settings.item.loginAgent.loading" : "settings.item.loginAgent.retry")}</button>
        : <div className="daemon-restart-actions">
          <button id={id} disabled={busy} onClick={() => void update(status !== "registered")}>
            {t(status === "registered" ? "settings.item.loginAgent.disable" : status === "needs_repair" ? "settings.item.loginAgent.repair" : "settings.item.loginAgent.enable")}
          </button>
          {status === "needs_repair" && <button disabled={busy} onClick={() => void update(false)}>{t("settings.item.loginAgent.disable")}</button>}
        </div>}
    </div>}
  </SettingRow>;
}
