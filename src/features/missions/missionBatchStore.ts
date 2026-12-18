import { create } from "zustand";
import type { Mission } from "../../generated/Mission";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { StaleActionError } from "./errors";
import { BATCH_KEY, newBatch, parseBatch, replaceSequence, type Parallel, type Sequence } from "./missionBatchJournal";
import { listAllMissions, syncMissionFromHint, upsertMissionSummaries, useMissionStore } from "./store";

export type BatchMode = "parallel" | "sequential";
type Entry = {
  mission: Mission;
  status: "waiting" | "sending" | "sent" | "error" | "skipped";
  error?: unknown;
};
type Batch = {
  mode: BatchMode;
  entries: Entry[];
  failure?: { mission: Mission; resume: () => void };
  removeWaiting: (missionId: string) => void;
  stopWaiting: () => void;
  dismiss: () => void;
};

// 관제 창을 닫고 개별 작업을 관리해도 대기열은 같은 앱 연결에서 계속된다.
type Recovery = {
  reason: "checking" | "invalid" | "unavailable" | "changed" | "unknown" | "storage" | "parallelUnknown";
  parallel?: boolean;
  rows?: { id: string; mission?: Mission; confirmed: boolean }[];
  raw: string | null;
  id?: string;
  checkedMission?: Mission;
};
export const useMissionBatch = create<{ batch: Batch | null; recovery: Recovery | null }>(() => ({
  batch: null, recovery: null,
}));

export function discardSequence(recovery: Recovery): void {
  if (useMissionBatch.getState().recovery !== recovery) return;
  if (replaceSequence(recovery.raw, null)) useMissionBatch.setState({ recovery: null });
  else void restoreMissionBatch();
}

function hasStarted(mission: Mission, draftRevision: string): boolean {
  return mission.state !== "draft" && typeof mission.revision === "string" &&
    /^\d+$/.test(mission.revision) && BigInt(mission.revision) > BigInt(draftRevision);
}

export async function restoreMissionBatch(): Promise<void> {
  const client = getMissionClient();
  const { batch, recovery } = useMissionBatch.getState();
  if (!client || batch || recovery?.reason === "checking") return;
  let raw: string | null;
  try { raw = localStorage.getItem(BATCH_KEY); }
  catch {
    useMissionBatch.setState({ recovery: { reason: "storage", raw: null } });
    return;
  }
  if (raw === null) {
    useMissionBatch.setState({ recovery: null });
    return;
  }
  const sequence = parseBatch(raw);
  const parallel = sequence?.mode === "parallel";
  const block = (reason: Recovery["reason"], id?: string, checkedMission?: Mission) =>
    useMissionBatch.setState({ recovery: { reason, raw, id, checkedMission, parallel } });
  if (!sequence) return block("invalid");

  const checking: Recovery = { reason: "checking", raw, parallel };
  useMissionBatch.setState({ recovery: checking });
  const disconnect = subscribeMissionClient(() => {
    disconnect();
    useMissionBatch.setState({ recovery: null });
  });
  let items: Mission[];
  try {
    items = await listAllMissions(client, false);
  } catch {
    if (useMissionBatch.getState().recovery === checking) block("unavailable");
    return;
  } finally {
    disconnect();
  }
  if (useMissionBatch.getState().recovery !== checking || getMissionClient() !== client) return;
  const byId = new Map(items.map(m => [m.id, m]));
  if (sequence.mode === "parallel") {
    const rows = sequence.requests.map(({ id, revision }) => {
      const mission = byId.get(id);
      const confirmed = !!mission && !mission.archived_at && hasStarted(mission, revision);
      return { id, mission, confirmed };
    });
    const confirmed = rows.flatMap(row => row.confirmed && row.mission ? [row.mission] : []);
    upsertMissionSummaries(confirmed);
    if (confirmed.length !== rows.length) {
      useMissionBatch.setState({ recovery: { reason: "parallelUnknown", raw, parallel, rows } });
      return;
    }
    useMissionBatch.setState({ recovery: null });
    runBatch(confirmed, sequence, raw);
    return;
  }
  const missions: Mission[] = [];
  for (const [i, request] of sequence.requests.entries()) {
    const mission = byId.get(request.id);
    if (!mission || mission.archived_at) return block("changed", request.id);
    if (i <= sequence.through) {
      // 전송 직후 종료됐다면 서버가 시작을 확인할 때까지 같은 초안을 재전송하지 않는다.
      if (!hasStarted(mission, request.revision)) {
        return block("unknown", request.id, mission);
      }
      if (i < sequence.through && mission.state !== "completed" &&
          !(request.skippedFailure && mission.state === "failed")) return block("changed", request.id);
    } else if (mission.state !== "draft" || mission.revision !== request.revision) {
      return block("changed", request.id);
    }
    missions.push(mission);
  }
  upsertMissionSummaries(missions);
  useMissionBatch.setState({ recovery: null });
  runBatch(missions, sequence, raw);
}

export function startMissionBatch(missions: Mission[], mode: BatchMode): void {
  const { batch, recovery } = useMissionBatch.getState();
  if (batch || recovery || new Set(missions.map(m => m.id)).size !== missions.length || missions.length < 2) return;
  runBatch(missions, newBatch(missions, mode), null);
}

function runBatch(missions: Mission[], sequence: Sequence | Parallel, raw: string | null): void {
  const client = getMissionClient();
  if (!client) return;
  const mode = sequence.mode ?? "sequential";
  const through = sequence.through ?? (raw === null ? -1 : missions.length - 1);
  let entries: Entry[] = missions.map((mission, i) => ({ mission, status: i <= through ? "sent" : "waiting" }));
  let active = true;
  let unsubscribe: (() => void) | undefined;
  const detach = () => {
    if (!active) return;
    active = false;
    unsubscribe?.();
    disconnect();
    useMissionBatch.setState({ batch: null });
  };
  const disconnect = subscribeMissionClient(detach);
  const save = (next: string | null) => {
    if (!replaceSequence(raw, next)) {
      detach();
      useMissionBatch.setState({ recovery: { reason: "storage", raw, parallel: mode === "parallel" } });
      return false;
    }
    raw = next;
    return true;
  };
  const dismiss = () => {
    if (active && (!raw || save(null))) detach();
  };
  let failure: Batch["failure"];
  const publish = () => useMissionBatch.setState({ batch: { mode, entries, failure, removeWaiting, stopWaiting, dismiss } });
  function removeWaiting(missionId: string) {
    if (!active || sequence.mode === "parallel") return;
    const index = entries.findIndex(entry => entry.mission.id === missionId && entry.status === "waiting");
    if (index <= sequence.through) return;
    // 제출된 구간은 그대로 두고 남은 요청의 ID와 순서를 보존한다.
    const requests = sequence.requests.filter((_, i) => i !== index);
    const hasWaiting = requests.length > sequence.through + 1;
    if (!save(hasWaiting ? JSON.stringify({ ...sequence, requests }) : null)) return;
    sequence.requests = requests;
    entries = entries.filter((_, i) => i !== index);
    if (!hasWaiting) {
      unsubscribe?.();
      failure = undefined;
    }
    publish();
  }
  function stopWaiting() {
    if (!active) return;
    failure = undefined;
    unsubscribe?.();
    if (raw && !save(null)) return;
    entries = entries.map(entry => entry.status === "waiting" ? { ...entry, status: "skipped" } : entry);
    publish();
  }

  const start = async (index: number) => {
    if (!active || entries[index].status !== "waiting") return;
    const { mission } = entries[index];
    const set = (status: Entry["status"], error?: unknown) => {
      entries = entries.map((entry, i) => i === index ? { mission, status, error } : entry);
      publish();
    };
    set("sending");
    try {
      // 순서를 기다리는 동안 다른 곳에서 수정하거나 시작한 초안은 자동으로 다시 제출하지 않는다.
      const latest = useMissionStore.getState().missions[mission.id];
      if (latest?.state !== "draft" || latest.archived_at || latest.revision !== mission.revision) {
        throw new StaleActionError();
      }
      if (sequence.mode !== "parallel") {
        sequence.through = index;
        if (!save(JSON.stringify(sequence))) return;
      }
      const result = await client.missionControl({
        request_id: sequence.requests[index].requestId, mission_id: mission.id, expected_revision: mission.revision, action: "start",
      });
      if (!active) return;
      set("sent");
      syncMissionFromHint(mission.id, result.event_seq);
      void useMissionStore.getState().refreshSummaries();
    } catch (error) {
      if (!active) return;
      set("error", error);
      if (mode === "sequential") stopWaiting();
      return;
    }
    if (mode === "sequential") watch(index);
  };

  const watch = (index: number) => {
    if (entries[index + 1]?.status !== "waiting") {
      if (raw) save(null);
      return;
    }
    const { mission } = entries[index];
    // 시작 응답은 완료가 아니다. 구독 전에 도착한 상태 변경도 확인한다.
    const advance = () => {
      const state = useMissionStore.getState().missions[mission.id]?.state;
      if (failure) {
        if (state === "failed") return;
        failure = undefined;
        publish();
      }
      if (state === "completed") {
        unsubscribe?.();
        void start(index + 1);
      } else if (state === "failed") {
        const resume = () => {
          if (!active || failure?.resume !== resume) return;
          unsubscribe?.();
          failure = undefined;
          sequence.requests[index].skippedFailure = true;
          void start(index + 1);
        };
        failure = { mission, resume };
        publish();
      } else if (state === "cancelled") {
        stopWaiting();
      }
    };
    unsubscribe = useMissionStore.subscribe(advance);
    advance();
  };

  if (mode === "parallel") {
    // 병렬 요청은 첫 전송 전에 한 번에 기록한다. 복원 시에는 조회만 한다.
    const restoring = raw !== null;
    if (!restoring && !save(JSON.stringify(sequence))) return;
    const clearFinished = () => {
      const current = useMissionStore.getState().missions;
      if (!missions.every(m => ["completed", "failed", "cancelled"].includes(current[m.id]?.state))) return false;
      unsubscribe?.();
      save(null);
      return true;
    };
    unsubscribe = useMissionStore.subscribe(clearFinished);
    if (restoring) {
      if (clearFinished()) detach();
      else publish();
    } else missions.forEach((_, i) => void start(i));
  } else if (through >= 0) {
    publish();
    watch(through);
  } else void start(0);
}
