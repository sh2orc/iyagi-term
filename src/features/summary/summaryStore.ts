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
  observedOutput: Record<string, string>;
  openHostId: string | null;
  upsert(hostId: string, record: SummaryRecord): void;
  observeOutput(hostId: string, sessionId: string, seq: string): void;
  open(hostId: string): void;
  close(): void;
}

export const useSummaryStore = create<SummaryState>((set) => ({
  records: {},
  observedOutput: {},
  openHostId: null,
  upsert: (hostId, record) => set((state) => {
    const key = scopedSessionKey(hostId, record.session_id);
    const previous = state.records[key];
    if (previous && (previous.updated_at_ms > record.updated_at_ms ||
      (previous.updated_at_ms === record.updated_at_ms && isAfter(previous.source_seq, record.source_seq)))) return state;
    const stale = record.stale || (previous?.stale === true && previous.source_seq === record.source_seq && previous.updated_at_ms === record.updated_at_ms)
      || isAfter(state.observedOutput[key], record.source_seq);
    const next = { ...record, stale };
    if (previous && Object.keys(next).length === Object.keys(previous).length &&
      (Object.keys(next) as Array<keyof SummaryRecord>).every((field) => next[field] === previous[field])) return state;
    return { records: { ...state.records, [key]: next } };
  }),
  observeOutput: (hostId, sessionId, seq) => set((state) => {
    const key = scopedSessionKey(hostId, sessionId);
    if (!isAfter(seq, state.observedOutput[key])) return state;
    const record = state.records[key];
    return {
      observedOutput: { ...state.observedOutput, [key]: seq },
      records: record && record.updated_at_ms > 0 && !record.stale && isAfter(seq, record.source_seq)
        ? { ...state.records, [key]: { ...record, stale: true } } : state.records,
    };
  }),
  open: (hostId) => set({ openHostId: normalizeHostId(hostId) }),
  close: () => set({ openHostId: null }),
}));

function isAfter(left: string | undefined, right: string | undefined): boolean {
  if (!left || left.length > 20 || !/^\d+$/.test(left)) return false;
  return !right || right.length > 20 || !/^\d+$/.test(right) || BigInt(left) > BigInt(right);
}

export function summaryFor(hostId: string | undefined, sessionId: string | null): SummaryRecord | null {
  if (!sessionId) return null;
  return useSummaryStore.getState().records[scopedSessionKey(hostId, sessionId)] ?? null;
}

/** Capture both the displayed summary and every locally observed output sequence. */
export function summarySendGuard(hostId: string | undefined, sessionId: string): () => boolean {
  const key = scopedSessionKey(hostId, sessionId);
  const state = useSummaryStore.getState();
  const record = state.records[key];
  const observed = state.observedOutput[key];
  return () => {
    const current = useSummaryStore.getState();
    const latest = current.records[key];
    return !!record && !!latest && latest.source_seq === record.source_seq &&
      latest.updated_at_ms === record.updated_at_ms && latest.stale === record.stale &&
      current.observedOutput[key] === observed;
  };
}

export async function loadHostSummaries(client: DaemonClient, hostId: string, sessionIds: string[]): Promise<void> {
  if (!client.summaryList) throw new Error("summary.list unavailable");
  const result = await client.summaryList({ session_ids: sessionIds });
  for (const record of result.items) useSummaryStore.getState().upsert(hostId, record);
}

export async function refreshSummary(client: DaemonClient, hostId: string, sessionId: string): Promise<SummaryRecord> {
  if (!client.summaryList) throw new Error("summary.list unavailable");
  const record = (await client.summaryList({ session_ids: [sessionId] })).items.find((item) => item.session_id === sessionId);
  if (!record) throw new Error("summary unavailable");
  useSummaryStore.getState().upsert(hostId, record);
  return summaryFor(hostId, sessionId)!;
}

export function startSummarySync(client: DaemonClient, hosts?: HostClientManager): () => void {
  const listen = (record: SummaryRecord, hostId: string) => {
    useSummaryStore.getState().upsert(hostId, record);
    // A failed or capped round sends the last summary again, with its error.
    if (!record.needs_attention || record.updated_at_ms === 0 || record.error) return;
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
  const markOutput = (hostId: string, output: Extract<import("../daemon/client").DaemonEvent, { kind: "session.output" }>["payload"]) => {
    if (output.kind === "output") useSummaryStore.getState().observeOutput(hostId, output.session_id, output.seq);
  };
  const local = currentPlatform() === "android" ? null : client.events.subscribe((event) => {
    if (event.kind === "summary.updated") listen(event.payload.record, "local");
    if (event.kind === "session.output") markOutput("local", event.payload);
  });
  const remote = hosts?.subscribeEvents((event, hostId) => {
    if (event.kind === "summary.updated") listen(event.payload.record, hostId);
    if (event.kind === "session.output") markOutput(hostId, event.payload);
  });
  const refreshing = new Set<string>();
  const refreshVisible = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    const ids = hosts?.hostIds() ?? ["local"];
    for (const hostId of ids) {
      if (hostId === "local" && currentPlatform() === "android") continue;
      if (refreshing.has(hostId)) continue;
      const prefix = hostId === "local" ? "" : `${hostId}:`;
      const sessionIds = Object.keys(useSummaryStore.getState().records)
        .filter((key) => hostId === "local" ? !key.includes(":") : key.startsWith(prefix))
        .map((key) => hostId === "local" ? key : key.slice(prefix.length));
      if (sessionIds.length === 0) continue;
      let target: DaemonClient;
      try { target = hostId === "local" ? client : hosts!.get(hostId); } catch { continue; }
      if (!target.summaryList) continue;
      refreshing.add(hostId);
      void loadHostSummaries(target, hostId, sessionIds).catch(() => undefined).finally(() => refreshing.delete(hostId));
    }
  };
  const timer = setInterval(refreshVisible, 5000);
  return () => {
    clearInterval(timer);
    local?.dispose();
    remote?.();
  };
}

/** The daemon's known summary errors in the app's language; any other error is shown as sent. */
// shortcut: matches summary.rs's English messages; move to a reason code on SummaryRecord if more need translating.
export function summaryErrorText(error: string): string {
  if (error === "hourly summary call limit reached") return t("summary.errorLimit");
  if (error === "summary call budget is unavailable" || error.startsWith("summary storage failed")) return t("summary.errorBudget");
  if (error === "no AI connection is saved") return t("summary.errorNoConnection");
  return error;
}
