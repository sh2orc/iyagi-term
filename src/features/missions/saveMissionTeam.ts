import type { DaemonClient } from "../daemon/client";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import type { Binding } from "../../generated/Binding";
import { checkTeamSessions, ensureTeamBindings } from "./codexSession";
import { StaleActionError } from "./errors";
import { missionPolicy, policyWithReviewMode } from "./configuration";
import { newRequestId } from "./viewUtils";

// A lost template.save reply must not turn a retry in this editor into a second team.
export function createMissionTeamSaver() {
  let pending: { key: string; id: string; requestId: string } | null = null;
  return async (client: DaemonClient, name: string, assigned: TeamTemplate["role_bindings"], requireReview: boolean,
    check?: { bindings: Binding[]; current: () => boolean; saveOnly?: boolean; full_access?: boolean; allow_network?: boolean }) => {
    // A retry's repository, verification commands and cost settings stay with the mission.
    const policy = policyWithReviewMode({
      ...missionPolicy([...new Set(assigned.map(entry => entry.primary_binding_id))]),
      allowed_roles: assigned.map(entry => entry.role),
    }, requireReview);
    const draft = { label: name.trim(), repository_id: null, role_bindings: assigned, policy };
    const key = JSON.stringify(draft);
    // The same template can be retried with a different save action, model
    // revision or access policy. Only the write request is safe to reuse.
    if (check) {
      const plan = { assigned, bindings: check.bindings };
      if (check.saveOnly) await ensureTeamBindings(client, plan, check.current);
      else await checkTeamSessions(client, plan, {
        full_access: check.full_access ?? policy.full_access,
        allow_network: check.allow_network ?? policy.allow_network,
      }, check.current);
      if (!check.current()) throw new StaleActionError();
    }
    if (pending?.key !== key) pending = { key, id: newRequestId(), requestId: newRequestId() };
    const { id, requestId } = pending;
    const { template } = await client.templateSave({
      request_id: requestId, expected_revision: "0", template: { ...draft, id, revision: "0" },
    });
    // If the editor can no longer accept this response, keep its receipt.
    if (check && !check.current()) throw new StaleActionError();
    pending = null;
    return template;
  };
}
