import { create } from "zustand";
import { shallow } from "zustand/shallow";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { RpcClientError, type HandoffRule } from "../daemon/client";
import { useNotificationStore } from "../notifications/notificationStore";
import { handoffTargetName } from "./agentNames";
import type { SessionController } from "./sessionController";

export const useHandoffRules = create<{ rules: Record<string, HandoffRule> }>(() => ({ rules: {} }));

// Keep snapshots in RPC order, including a list already in flight when the
// user cancels or arms a reservation.
let pending = Promise.resolve();
export function syncHandoffs(read: () => Promise<HandoffRule[]>): Promise<HandoffRule[]> {
  const result = pending.then(read).then(rows => {
    const previous = useHandoffRules.getState().rules;
    const rules = Object.fromEntries(rows.map(row => {
      const saved = previous[row.source_id];
      return [row.source_id, saved && shallow(saved, row) ? saved : row] as const;
    }));
    if (!shallow(previous, rules)) useHandoffRules.setState({ rules });
    return rows;
  });
  pending = result.then(() => {}, () => {});
  return result;
}

function readyForAck(pane: PaneMeta | undefined): boolean {
  return pane?.phase === "live" || pane?.phase === "exited";
}

export function watchHandoffs(controller: SessionController): () => void {
  let active = true;
  let busy = false;
  let loaded = false;
  let refreshAfterBusy = false;
  // A completed launch can outlive a failed tab placement or an unfinished replay.
  const seen = new Map<string, { triedTab?: boolean; notice?: HandoffRule["status"] }>();
  const check = async (force = false) => {
    if (!active) return;
    if (busy) {
      if (force) refreshAfterBusy = true;
      return;
    }
    if (!force && loaded && !Object.keys(useHandoffRules.getState().rules).length) return;
    busy = true;
    try {
      const rows = await syncHandoffs(() => controller.handoffRules({ action: "list" }));
      loaded = true;
      const ids = new Set(rows.map(row => row.request_id));
      for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
      const acknowledgements: HandoffRule[] = [];
      for (const listed of rows) {
        if (!active) return;
        // A user action can replace the list while this watcher is active.
        const row = useHandoffRules.getState().rules[listed.source_id];
        if (!row || row.request_id !== listed.request_id) continue;
        const progress = seen.get(row.request_id) ?? {};
        seen.set(row.request_id, progress);
        const state = useWorkbenchStore.getState();
        if (row.status === "completed") {
          const pane = Object.values(state.panes).find(p => p.sessionId === row.session_id);
          if (!readyForAck(pane)) {
            const firstAttempt = !progress.triedTab;
            progress.triedTab = true;
            if (pane?.phase === "replaying" || pane?.phase === "starting") continue;
            if (!pane && firstAttempt && row.session_id && row.workload_id
              && controller.attachSessionAt(row.session_id, row.workload_id, { kind: "new-tab", atIndex: state.tabs.length })) continue;
            if (progress.notice !== row.status) state.toggleQueueDrawer(true);
            progress.notice = row.status;
            continue;
          }
        } else if (row.status === "review" || row.status === "interrupted") {
          if (progress.notice !== row.status) state.toggleQueueDrawer(true);
          progress.notice = row.status;
          continue;
        } else if (row.status === "failed") {
          if (progress.notice !== row.status) {
            const pane = Object.values(state.panes).find(p => p.sessionId === row.source_id);
            const title = t("handoff.failedTo", {
              source: pane?.terminalTitle || pane?.title || row.cwd || row.source_id,
              target: handoffTargetName(row.provider),
            });
            const detail = row.error?.trim() || t("handoff.autoUnavailable");
            const added = useNotificationStore.getState().push({
              id: `handoff:${row.source_id}:${row.request_id}:failed`,
              kind: "handoff",
              title,
              detail,
              at: new Date().toISOString(),
              sessionId: row.source_id,
              acknowledged: false,
            });
            if (added) controller.toast(`${title} · ${detail}`);
            progress.notice = row.status;
          }
        } else continue;
        acknowledgements.push(row);
      }
      // Process every listed terminal before waiting for a slow acknowledgement.
      // Keep RPCs serialized and recheck the snapshot after each acknowledgement.
      for (const row of acknowledgements) {
        if (!active) return;
        await syncHandoffs(async () => {
          // An ack removes the recovery record. Recheck inside the RPC queue:
          // the destination may have closed or started replaying while we waited.
          const { rules } = useHandoffRules.getState();
          const latest = rules[row.source_id];
          if (!active || !latest || latest.request_id !== row.request_id || latest.status !== row.status) {
            return Object.values(rules);
          }
          if (latest.status === "completed") {
            const pane = Object.values(useWorkbenchStore.getState().panes).find(p => p.sessionId === latest.session_id);
            if (latest.session_id !== row.session_id || !readyForAck(pane)) return Object.values(rules);
          }
          return controller.handoffRules({
            action: "ack", source_id: row.source_id, request_id: row.request_id,
          });
        }).catch(() => {});
      }
    } catch (error) {
      // Retry transport failures. Older daemons can still do manual handoffs.
      loaded = error instanceof RpcClientError && /unknown method|not allowed through the bridge/.test(error.message);
    }
    finally {
      busy = false;
      if (active && refreshAfterBusy) {
        refreshAfterBusy = false;
        void check(true);
      }
    }
  };
  const focus = () => void check(true);
  void check(true);
  const timer = setInterval(() => void check(), 5000);
  window.addEventListener("focus", focus);
  return () => { active = false; clearInterval(timer); window.removeEventListener("focus", focus); };
}
