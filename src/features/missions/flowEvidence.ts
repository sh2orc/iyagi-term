import type { Finding } from "../../generated/Finding";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import type { Verification } from "../../generated/Verification";
import { acceptanceChecklist, acknowledgementsFor, blocksAcceptance, requiredCommandIds, type AcceptanceSnapshot } from "./acceptanceChecklist";
import type { ResultAcks } from "./uiStore";

export type FlowResultTarget = "summary" | "verification" | "findings" | {
  section: "verification" | "findings" | "checklist";
  candidateId: string;
  anchor: string;
};

export function flowAcceptance(snapshot: AcceptanceSnapshot, acks?: ResultAcks | null) {
  const checklist = acceptanceChecklist(snapshot,
    acks && acks.candidateId === snapshot.mission.candidate_id ? acknowledgementsFor(acks, snapshot.runs) : undefined);
  const pending = checklist.items.filter(item => !item.ok);
  return {
    pending, total: checklist.items.length, done: checklist.items.length - pending.length,
  };
}

// A successful check covers its command even if another attempt failed.
// Keep the latest failed attempt for each unresolved command, then group by record for display.
export function flowChecks(mission: Mission, byId: ReadonlyMap<string, Task>, records: readonly Verification[]) {
  const required = new Set(requiredCommandIds(mission));
  const passed = new Set<string>();
  const failures = new Map<string, Verification>();
  for (const record of records) {
    if (record.mission_id !== mission.id || record.candidate_id !== mission.candidate_id) continue;
    for (const id of byId.get(record.task_id)?.contract.verification_ids ?? []) {
      if (!required.has(id) || passed.has(id)) continue;
      if (record.status === "passed") {
        passed.add(id);
        failures.delete(id);
      } else if (record.status === "failed") {
        const previous = failures.get(id);
        if (!previous || record.ended_at > previous.ended_at) failures.set(id, record);
      }
    }
  }
  return {
    done: passed.size, total: required.size, failed: failures.size,
    records: [...new Set(failures.values())],
  };
}

const severityOrder = { blocking: 0, major: 1, minor: 2, note: 3 };

export function flowReview(mission: Mission, findings: readonly Finding[]) {
  let blocking = 0, total = 0;
  const open: Finding[] = [];
  for (const item of findings) {
    if (item.mission_id !== mission.id || item.candidate_id !== mission.candidate_id) continue;
    total++;
    if (item.resolution !== "open") continue;
    open.push(item);
    if (blocksAcceptance(item)) blocking++;
  }
  open.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity] || a.id.localeCompare(b.id));
  return { open: open.length, blocking, total, records: open };
}
