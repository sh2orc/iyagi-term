import { useEffect, useState } from "react";
import { useI18n } from "../i18n";

export function StartupLoading({ slowMessage }: { slowMessage: "app.startup.slowFonts" | "app.startup.slowScreen" }): JSX.Element {
  const { t } = useI18n();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 5_000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <main className="app-startup">
      <p id="startup-loading-message" role="status">{t(slow ? slowMessage : "agentSessions.loading")}</p>
      {slow && (
        <button type="button" aria-describedby="startup-loading-message" onClick={() => window.location.reload()}>
          {t("app.startup.reload")}
        </button>
      )}
    </main>
  );
}
