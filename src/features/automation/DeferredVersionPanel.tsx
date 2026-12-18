import { useEffect, useState, type ComponentProps } from "react";
import { useI18n } from "../../i18n";
import type { VersionPanel } from "./VersionPanel";

// 처음 열 때만 편집기를 가져온다. 이후 접고 펼칠 때는 편집기가 초안을 유지한다.
export function DeferredVersionPanel(props: ComponentProps<typeof VersionPanel>) {
  const { t } = useI18n();
  const [Panel, setPanel] = useState<typeof VersionPanel>();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const requested = open || !!props.incoming;
  useEffect(() => {
    if (!requested || Panel || failed) return;
    let active = true;
    void import("./VersionPanel").then(
      module => { if (active) setPanel(() => module.VersionPanel); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [requested, Panel, failed]);

  if (Panel) return <Panel {...props} initiallyOpen />;
  return <details className="automation-versions" open={requested}>
    <summary onClick={event => {
      event.preventDefault();
      setOpen(!open);
      setFailed(false);
    }}>{t("automation.ver.title")}</summary>
    {requested && (failed ? <>
      <p role="alert">{t("app.pageLoadFailed")}</p>
      <button type="button" onClick={() => setFailed(false)}>{t("app.startup.retry")}</button>
    </> : <p role="status">{t("automation.ver.loading")}</p>)}
  </details>;
}
