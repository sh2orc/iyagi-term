import { create } from "zustand";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError, type HandoffRule } from "../daemon/client";
import type { SessionController } from "./sessionController";

export const useHandoffRules = create<{ rules: Record<string, HandoffRule> }>(() => ({ rules: {} }));

// Keep snapshots in RPC order, including a list already in flight when the
// user cancels or arms a reservation.
let pending = Promise.resolve();
export function syncHandoffs(read: () => Promise<HandoffRule[]>): Promise<HandoffRule[]> {
  const result = pending.then(read).then(rows => {
    useHandoffRules.setState({ rules: Object.fromEntries(rows.map(row => [row.source_id, row])) });
    return rows;
  });
  pending = result.then(() => {}, () => {});
  return result;
}

export function watchHandoffs(controller: SessionController): () => void {
  let active = true;
  let busy = false;
  let loaded = false;
  const shown = new Set<string>();
  const check = async (force = false) => {
    if (!active || busy || (!force && loaded && !Object.keys(useHandoffRules.getState().rules).length)) return;
    busy = true;
    try {
      const rows = await syncHandoffs(() => controller.handoffRules({ action: "list" }));
      loaded = true;
      for (const row of rows) {
        if (!active) return;
        if ((row.status === "review" || row.status === "interrupted") && !shown.has(row.request_id)) {
          useWorkbenchStore.getState().toggleQueueDrawer(true);
          shown.add(row.request_id);
        }
        if (row.status === "completed" && row.session_id && row.workload_id) {
          const state = useWorkbenchStore.getState();
          if (!Object.values(state.panes).some(pane => pane.sessionId === row.session_id)
            && !controller.attachSessionAt(row.session_id, row.workload_id, { kind: "new-tab", atIndex: state.tabs.length })) {
            state.toggleQueueDrawer(true);
          }
        } else if (row.status === "failed") {
          controller.toast(t("handoff.autoUnavailable") + (row.error ? " (" + row.error + ")" : ""));
        } else continue;
        await syncHandoffs(() => controller.handoffRules({ action: "ack", source_id: row.source_id, request_id: row.request_id }));
      }
    } catch (error) {
      // Retry transport failures. Older daemons can still do manual handoffs.
      loaded = error instanceof RpcClientError && /unknown method|not allowed through the bridge/.test(error.message);
    }
    finally { busy = false; }
  };
  const focus = () => void check(true);
  void check(true);
  const timer = setInterval(() => void check(), 5000);
  window.addEventListener("focus", focus);
  return () => { active = false; clearInterval(timer); window.removeEventListener("focus", focus); };
}
