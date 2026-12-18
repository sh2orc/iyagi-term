import { useSyncExternalStore } from "react";
import { shallow } from "zustand/shallow";
import type { HostClientManager, HostTransportStatus } from "../bridge/hostClients";
import { createVisibleTicker } from "../visibleTicker";

const tick = createVisibleTicker(2000);
const feeds = new WeakMap<HostClientManager, ReturnType<typeof createFeed>>();

// Settings and the status bar share a single poll, including on narrow screens.
function createFeed(manager: HostClientManager) {
  let statuses: HostTransportStatus[] = [];
  let requested = 0;
  let applied = 0;
  const latestByHost = new Map<string, number>();
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  const publish = (next: HostTransportStatus[]) => {
    // 매 조회마다 새 객체가 오더라도 상태가 같으면 두 화면의 스냅샷을 유지한다.
    if (next.length === statuses.length && next.every((status, i) => shallow(status, statuses[i]))) return;
    statuses = next;
    listeners.forEach(listener => listener());
  };
  const refresh = () => {
    const request = ++requested;
    let streamed = false;
    void manager.statuses(status => {
      streamed = true;
      if (request <= applied || !listeners.size || request <= (latestByHost.get(status.hostId) ?? 0)) return;
      latestByHost.set(status.hostId, request);
      const index = statuses.findIndex(item => item.hostId === status.hostId);
      if (index >= 0 && shallow(statuses[index], status)) return;
      const next = statuses.slice();
      next[index < 0 ? next.length : index] = status;
      publish(next);
    }).then((next) => {
      if (request <= applied || !listeners.size) return;
      applied = request;
      // 이전 회차의 전체 결과가 이미 도착한 다음 회차의 개별 상태를 덮지 않게 한다.
      if (!streamed) publish(next);
    }).catch(() => undefined);
  };
  return {
    snapshot: () => statuses,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1 && typeof manager.statuses === "function") {
        let untick: (() => void) | undefined;
        const syncHosts = (registeredHostId?: string) => {
          applied = requested;
          latestByHost.clear();
          const hosts = manager.hosts();
          // 원격 호스트가 없으면 상태 표시줄과 설정 모두 연결 상태를 표시하지 않는다.
          if (!hosts.length) {
            untick?.();
            untick = undefined;
            publish([]);
            return;
          }
          // 삭제 없이 같은 ID로 재등록해도 새 연결을 확인할 때까지 이전 상태를 숨긴다.
          const retained = new Set(hosts.map(host => host.host_id));
          if (registeredHostId) retained.delete(registeredHostId);
          retained.add("local");
          publish(statuses.filter(status => retained.has(status.hostId)));
          untick ??= tick(refresh);
          refresh();
        };
        const unsubscribe = manager.subscribe(syncHosts);
        syncHosts();
        stop = () => { untick?.(); unsubscribe(); };
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          applied = requested;
          latestByHost.clear();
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
