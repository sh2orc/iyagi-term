import type { DaemonClient } from "../daemon/client";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import { missionPolicy, policyWithReviewMode } from "./configuration";
import { newRequestId } from "./viewUtils";

// A lost template.save reply must not turn a retry in this editor into a second team.
export function createMissionTeamSaver() {
  let pending: { key: string; id: string; requestId: string } | null = null;
  return async (client: DaemonClient, name: string, assigned: TeamTemplate["role_bindings"], requireReview: boolean) => {
    // A retry's repository, verification commands and cost settings stay with the mission.
    const policy = policyWithReviewMode({
      ...missionPolicy([...new Set(assigned.map(entry => entry.primary_binding_id))]),
      allowed_roles: assigned.map(entry => entry.role),
    }, requireReview);
    const draft = { label: name.trim(), repository_id: null, role_bindings: assigned, policy };
    const key = JSON.stringify(draft);
    if (pending?.key !== key) pending = { key, id: newRequestId(), requestId: newRequestId() };
    const { id, requestId } = pending;
    const { template } = await client.templateSave({
      request_id: requestId, expected_revision: "0", template: { ...draft, id, revision: "0" },
    });
    pending = null;
    return template;
  };
}
