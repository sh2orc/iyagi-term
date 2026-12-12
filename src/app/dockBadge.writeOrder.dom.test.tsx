import { expect, it, vi } from "vitest";
import { useNotificationStore, type NotificationItem } from "../features/notifications/notificationStore";
import { useWorkbenchStore } from "../store/workbenchStore";
import { BADGE_SETTLE_MS, startDockBadgeSync } from "./dockBadge";

it("applies a badge clear after an earlier slow badge update", async () => {
  const previousItems = useNotificationStore.getState().items;
  const previousPanes = useWorkbenchStore.getState().panes;
  let finishFirst!: () => void;
  const firstWrite = new Promise<void>((resolve) => { finishFirst = resolve; });
  const applied: Array<number | undefined> = [];
  const setBadge = vi.fn(async (count: number | undefined) => {
    if (count === 1) await firstWrite;
    applied.push(count);
  });
  vi.useFakeTimers();
  useNotificationStore.setState({ items: [] });
  useWorkbenchStore.setState({ panes: { pane: {
    leafId: "pane", viewId: "view", sessionId: "session", workloadId: null,
    title: "terminal", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
  } } });
  const stop = startDockBadgeSync(setBadge, () => false);
  try {
    useNotificationStore.setState({ items: [{
      id: "request", kind: "intervention", interventionKind: "permission", title: "request",
      sessionId: "session", acknowledged: false, awaitingVisit: true,
    } as NotificationItem] });
    await vi.advanceTimersByTimeAsync(BADGE_SETTLE_MS);
    expect(setBadge.mock.calls).toEqual([[1]]);

    useNotificationStore.setState({ items: [] });
    await vi.advanceTimersByTimeAsync(BADGE_SETTLE_MS);
    expect(setBadge.mock.calls).toEqual([[1]]);

    finishFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(setBadge.mock.calls).toEqual([[1], [undefined]]);
    expect(applied).toEqual([1, undefined]);
  } finally {
    finishFirst();
    stop();
    useNotificationStore.setState({ items: previousItems });
    useWorkbenchStore.setState({ panes: previousPanes });
    vi.useRealTimers();
  }
});
