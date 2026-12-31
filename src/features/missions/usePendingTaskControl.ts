import { useSyncExternalStore } from "react";
import { create } from "zustand";
import { getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { useMissionConnectionStore } from "./missionConnection";

// 관리 패널을 다시 열거나 상세 화면으로 이동해도 같은 연결의 작업 제어는 한 번만 보낸다.
type PendingControl = {
  clientVersion: number;
  reconnects: number;
  taskId: string;
  action: "retry" | "cancel" | "model" | "check";
};
const usePendingControls = create<PendingControl[]>(() => []);

// Reserve every reviewed task together. Only release entries this operation owns.
export function claimTaskControls(ids: string[], action: PendingControl["action"]) {
  const clientVersion = getMissionClientVersion();
  const reconnects = useMissionConnectionStore.getState().reconnects;
  const targets = new Set(ids);
  const current = usePendingControls.getState().filter(entry =>
    entry.clientVersion === clientVersion && entry.reconnects === reconnects);
  if (!targets.size || current.some(entry => targets.has(entry.taskId))) return null;
  const locks = new Set([...targets].map(taskId => ({ taskId, clientVersion, reconnects, action })));
  usePendingControls.setState([...current, ...locks], true);
  return () => usePendingControls.setState(entries => entries.filter(entry => !locks.has(entry)), true);
}

// Commands can outlive both the picker and the composer that started them.
// Recheck the shared lock after each asynchronous step before a new send.
export function modelAssignmentPending(taskId: string) {
  const clientVersion = getMissionClientVersion();
  const reconnects = useMissionConnectionStore.getState().reconnects;
  return usePendingControls.getState().some(entry => entry.action === "model" && entry.taskId === taskId &&
    entry.clientVersion === clientVersion && entry.reconnects === reconnects);
}

export function usePendingTaskControl(taskId: string | null) {
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const reconnects = useMissionConnectionStore(state => state.reconnects);
  const matchesTask = (entry: PendingControl) => entry.clientVersion === clientVersion
    && entry.reconnects === reconnects && entry.taskId === taskId;
  const pendingAction = usePendingControls(entries => entries.find(matchesTask)?.action ?? null);
  const beginControl = (action: PendingControl["action"]) => {
    if (!taskId || getMissionClientVersion() !== clientVersion || useMissionConnectionStore.getState().reconnects !== reconnects
      || usePendingControls.getState().some(matchesTask)) return false;
    usePendingControls.setState(entries => [
      ...entries.filter(entry => entry.clientVersion === clientVersion && entry.reconnects === reconnects),
      { clientVersion, reconnects, taskId, action },
    ], true);
    return true;
  };
  const endControl = () => {
    usePendingControls.setState(entries => entries.filter(entry => !matchesTask(entry)), true);
  };

  return { clientVersion, reconnects, pendingAction, beginControl, endControl };
}
