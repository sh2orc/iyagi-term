import { lazy, Suspense, useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import type { HostClientManager } from "../bridge/hostClients";
import { useSummaryStore } from "./summaryStore";

const SummaryPanel = lazy(() => import("./SummaryPanel").then(m => ({ default: m.SummaryPanel })));

export function DeferredSummaryPanel({ manager }: { manager?: HostClientManager }) {
  const open = useSummaryStore(state => state.openHostId !== null);
  const [opened, setOpened] = useState(false);
  const { t } = useI18n();
  // 처음 열 때만 코드를 가져오고, 닫은 뒤에도 호스트별 설정 초안을 유지한다.
  useEffect(() => { if (open) setOpened(true); }, [open]);
  if (!open && !opened) return null;
  return (
    <Suspense fallback={open ? <div role="status">{t("summary.loadingSummaries")}</div> : null}>
      <SummaryPanel manager={manager} />
    </Suspense>
  );
}
