import { create } from "zustand";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { HostClientManager } from "../bridge/hostClients";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";
import type { DaemonClient } from "../daemon/client";
import { currentPlatform } from "../terminal/shortcuts";
import { showMobileForegroundNotification } from "../mobile/notifications";
import { maybeDesktopNotify, useNotificationStore } from "../notifications/notificationStore";
import { t } from "../../i18n";

interface SummaryState {
  records: Record<string, SummaryRecord>;
  openHostId: string | null;
  upsert(hostId: string, record: SummaryRecord): void;
  open(hostId: string): void;
  close(): void;
}

export const useSummaryStore = create<SummaryState>((set) => ({
  records: {},
  openHostId: null,
  upsert: (hostId, record) => set((state) => ({
    records: { ...state.records, [scopedSessionKey(hostId, record.session_id)]: record },
  })),
  open: (hostId) => set({ openHostId: normalizeHostId(hostId) }),
  close: () => set({ openHostId: null }),
}));

export function summaryFor(hostId: string | undefined, sessionId: string | null): SummaryRecord | null {
  if (!sessionId) return null;
  return useSummaryStore.getState().records[scopedSessionKey(hostId, sessionId)] ?? null;
}

export async function loadHostSummaries(client: DaemonClient, hostId: string, sessionIds: string[]): Promise<void> {
  if (!client.summaryList) throw new Error("summary.list unavailable");
  const result = await client.summaryList({ session_ids: sessionIds });
  for (const record of result.items) useSummaryStore.getState().upsert(hostId, record);
}

export function startSummarySync(client: DaemonClient, hosts?: HostClientManager): () => void {
  const listen = (record: SummaryRecord, hostId: string) => {
    useSummaryStore.getState().upsert(hostId, record);
    if (!record.needs_attention || record.updated_at_ms === 0) return;
    const title = t("summary.attentionTitle");
    if (currentPlatform() === "android") {
      void showMobileForegroundNotification(title, record.summary);
    } else {
      const id = `summary:${hostId}:${record.session_id}:${record.updated_at_ms}`;
      useNotificationStore.getState().push({
        id, kind: "intervention", title, detail: record.summary,
        at: new Date(record.updated_at_ms).toISOString(), sessionId: record.session_id,
        acknowledged: false,
      });
      maybeDesktopNotify(title, record.summary);
    }
  };
  const markStale = (sessionId: string, hostId: string) => {
    const record = summaryFor(hostId, sessionId);
    if (record && record.updated_at_ms > 0 && !record.stale) {
      useSummaryStore.getState().upsert(hostId, { ...record, stale: true });
    }
  };
  const local = currentPlatform() === "android" ? null : client.events.subscribe((event) => {
    if (event.kind === "summary.updated") listen(event.payload.record, "local");
    if (event.kind === "session.output") markStale(event.payload.session_id, "local");
  });
  const remote = hosts?.subscribeEvents((event, hostId) => {
    if (event.kind === "summary.updated") listen(event.payload.record, hostId);
    if (event.kind === "session.output") markStale(event.payload.session_id, hostId);
  });
  return () => {
    local?.dispose();
    remote?.();
  };
}
