import { useSyncExternalStore } from "react";
import type { HostClientManager, HostTransportStatus } from "../bridge/hostClients";
import { createVisibleTicker } from "../visibleTicker";

const tick = createVisibleTicker(2000);
const feeds = new WeakMap<HostClientManager, ReturnType<typeof createFeed>>();

// Settings and the status bar share a single poll, including on narrow screens.
function createFeed(manager: HostClientManager) {
  let statuses: HostTransportStatus[] = [];
  let requested = 0;
  let applied = 0;
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  const refresh = () => {
    const request = ++requested;
    void manager.statuses().then((next) => {
      if (request <= applied || !listeners.size) return;
      applied = request;
      statuses = next;
      listeners.forEach((listener) => listener());
    }).catch(() => undefined);
  };
  return {
    snapshot: () => statuses,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1 && typeof manager.statuses === "function") {
        refresh();
        const untick = tick(refresh);
        const unsubscribe = manager.subscribe(() => {
          applied = requested;
          refresh();
        });
        stop = () => { untick(); unsubscribe(); };
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          applied = requested;
          stop?.();
          statuses = [];
        }
      };
    },
  };
}

export function useHostStatuses(manager: HostClientManager): HostTransportStatus[] {
  let feed = feeds.get(manager);
  if (!feed) {
    feed = createFeed(manager);
    feeds.set(manager, feed);
  }
  return useSyncExternalStore(feed.subscribe, feed.snapshot, feed.snapshot);
}
