import { useEffect, useMemo, useRef, useState } from "react";
import type { AutomationChangedPayload as Entry } from "../../generated/AutomationChangedPayload";
import type { DaemonClient } from "../daemon/client";
import { maskEntry } from "./auditMask";
import { isNotRun, isUnknownMethod } from "./automationStore";

type Client = Pick<DaemonClient, "automationHistoryPage">;
type Archive = {
  owner: Client;
  entries: Entry[];
  status: "loading" | "ready" | "pending" | "failed" | "legacy";
};
export const HISTORY_LIMIT = 1000;
export const statuses = ["pending", "approved", "rejected", "fired", "failed", "not_run", "undone", "held"] as const;

export function historyStatus(e: Entry): string {
  if (e.change === "paused" && e.reason_code === "ai-approval") return "pending";
  if (e.change === "updated" && ["approved", "rejected", "undone"].includes(e.reason_code ?? "")) return e.reason_code!;
  // 접수된 '지금 보내기'를 실행하지 못한 기록 — 터미널이 끝나지 않고 대상에서 빠진 때에도 `target_done`으로 온다.
  if (e.change === "target_done" && isNotRun(e.reason_code)) return "not_run";
  return e.change;
}

// Fetch the bounded archive only while open. A poll of automation.list only
// carries the newest prefix that fit beside the rules in the RPC frame.
export function useAuditHistory(client: Client | null, open: boolean, recent: Entry[]) {
  const [archive, setArchive] = useState<Archive | null>(null);
  const [revision, refresh] = useState(0);
  const cached = useRef<(Archive & { revision: number }) | null>(null);
  const head = recent[0]?.event_id;
  useEffect(() => {
    if (!open || !client?.automationHistoryPage) {
      cached.current = null;
      setArchive(null);
      return;
    }
    let ignore = false;
    const read = client.automationHistoryPage.bind(client);
    const previous = cached.current?.owner === client ? cached.current.entries : [];
    // Only retrieve pages up to the first shared event as the live list moves.
    // 직접 다시 조회하면 첫 기록이 같아도 보관 기간이 지난 항목이 빠질 수 있다.
    const positions = new Map(cached.current?.revision === revision
      ? previous.map((entry, index) => [entry.event_id, index] as const) : []);
    if (!previous.length) setArchive({ owner: client, entries: [], status: "loading" });
    void (async () => {
      let before: string | undefined;
      const entries: Entry[] = [];
      const cursors = new Set<string>();
      try {
        do {
          const page = await read(before);
          if (ignore) return;
          const match = page.history.findIndex(e => e.event_id && positions.has(e.event_id));
          if (match >= 0) {
            const offset = positions.get(page.history[match].event_id)!;
            entries.push(...page.history.slice(0, match), ...previous.slice(offset));
          } else {
            entries.push(...page.history);
          }
          before = page.next_before ?? undefined;
          if (match >= 0 || !before || entries.length >= HISTORY_LIMIT) {
            cached.current = { owner: client, revision, entries: entries.slice(0, HISTORY_LIMIT), status: page.pending_save ? "pending" : "ready" };
            setArchive(cached.current);
            return;
          }
          if (!page.history.length || cursors.has(before)) throw new Error("Repeated audit cursor");
          cursors.add(before);
        } while (!ignore);
      } catch (error) {
        if (!ignore) setArchive({ owner: client, entries: previous.length ? previous : entries,
          status: isUnknownMethod(error) ? "legacy" : "failed" });
      }
    })();
    return () => { ignore = true; };
  }, [client, open, revision, head]);

  const current = archive?.owner === client ? archive : null;
  const history = useMemo(() => {
    if (!open) return recent;
    const older = current?.entries ?? [];
    if (!older.length) return recent.map(maskEntry);
    // Keep new live events ahead of the page snapshot, including equal timestamps.
    const ids = new Set(older.map(e => e.event_id));
    const overlap = recent.findIndex(e => ids.has(e.event_id));
    const prefix = overlap < 0 ? recent : recent.slice(0, overlap);
    return [...prefix, ...older].slice(0, HISTORY_LIMIT).map(maskEntry);
  }, [current, open, recent]);
  return { history, status: current?.status, reload: () => refresh(n => n + 1) };
}
