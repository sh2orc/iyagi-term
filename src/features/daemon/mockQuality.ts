import type { AutomationChangedPayload as Entry } from "../../generated/AutomationChangedPayload";
import type { AutomationQuality as Quality } from "../../generated/AutomationQuality";

// Development daemon only. Production receives compact, ranked rows from Rust.
export function mockQuality(history: Entry[]): Quality[] {
  const rows = new Map<string, Quality>();
  const suppressed = new Set<string>();
  const samples = new Map<string, { row: Quality; decision?: Entry; outcome?: Entry }>();
  for (const event of [...history].reverse()) {
    if (!event.audit) continue;
    const key = JSON.stringify([event.rule_id, event.session_id, event.audit.proposal_id]);
    const code = event.reason_code;
    if (code === "ai-approval" || code === "ai-duplicate") {
      if (samples.has(key) || suppressed.has(key)) continue;
      const row = rows.get(event.rule_id) ?? {
        rule_id: event.rule_id, name: null, proposed: 0, approved: 0, rejected: 0, sent: 0, failed: 0,
        delivered: 0, unresolved: 0, duplicates: 0, suppressed: 0, false_positives: 0, wrong_context: 0,
        already_done: 0, duplicate_reports: 0, unsafe_reports: 0, approval_rate: null, rejection_rate: null,
        false_positive_rate: null, failure_rate: null, score: null,
      };
      row.name = event.name ?? null;
      rows.set(row.rule_id, row);
      if (event.audit.duplicate || code === "ai-duplicate") row.duplicates++;
      if (code === "ai-duplicate") {
        suppressed.add(key);
        row.suppressed++;
      } else {
        row.proposed++;
        samples.set(key, { row });
      }
      continue;
    }
    const sample = samples.get(key);
    if (!sample) continue;
    if (code === "approved" || code === "rejected") {
      sample.decision = event;
      sample.outcome = undefined;
    } else if (sample.decision?.reason_code === "approved" && !sample.outcome
      && (event.change === "fired" || event.change === "failed")) {
      sample.outcome = event;
      if (event.change === "fired") sample.row.sent++;
      else sample.row.failed++;
    }
  }
  for (const { row, decision, outcome } of samples.values()) {
    if (decision?.reason_code === "approved") {
      row.approved++;
      if (!outcome) row.unresolved++;
      if (outcome?.change === "fired") row.delivered++;
    } else if (decision?.reason_code === "rejected") {
      row.rejected++;
      const reason = decision.audit?.feedback;
      if (reason) {
        row.false_positives++;
        row[reason === "unsafe" ? "unsafe_reports" : reason === "duplicate" ? "duplicate_reports" : reason]++;
      }
    }
  }
  const pct = (n: number, total: number) => total ? Math.round(100 * n / total) : null;
  for (const row of rows.values()) {
    const reviewed = row.approved + row.rejected;
    row.approval_rate = pct(row.approved, reviewed);
    row.rejection_rate = pct(row.rejected, reviewed);
    row.failure_rate = pct(row.failed, row.failed + row.sent);
    row.false_positive_rate = pct(row.false_positives, reviewed);
    const evaluated = row.delivered + row.rejected + row.failed;
    if (evaluated) row.score = pct(row.delivered + 1, evaluated + row.false_positives + row.duplicates + 2);
  }
  return [...rows.values()].sort((a, b) => (b.score ?? -1) - (a.score ?? -1)
    || b.delivered - a.delivered || a.rule_id.localeCompare(b.rule_id));
}
