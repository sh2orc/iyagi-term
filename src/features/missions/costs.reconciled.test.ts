import { expect, it } from "vitest";
import type { Run } from "../../generated/Run";
import { summarizeUsage } from "./costs";

const run = (state: Run["state"], reconciled: boolean, dispatch: Run["dispatch_state"] = "acknowledged"): Run => ({
  state,
  dispatch_state: dispatch,
  reconciliation_ref: reconciled ? { id: "proof" } : null,
  binding_snapshot: { estimated_run_cost_usd_micros: "100" },
  usage: { input_tokens: "4", output_tokens: "5", cost_usd_micros: "20", cost_source: "provider" },
} as unknown as Run);

it.each(["unknown", "interrupted"] as const)("keeps the outstanding reservation after local termination (%s)", state => {
  const expected = { observed: 20n, estimated: 80n, unknownCost: 0, input: 4n, output: 5n };
  expect(summarizeUsage([run(state, false)])).toMatchObject(expected);
  expect(summarizeUsage([run(state, true)])).toMatchObject(expected);
});

it("counts an unpriced remainder even after local termination", () => {
  const pending = run("unknown", true, "may_have_sent");
  pending.binding_snapshot!.estimated_run_cost_usd_micros = null;
  expect(summarizeUsage([pending])).toMatchObject({ observed: 20n, estimated: 0n, unknownCost: 1 });
});

it.each(["succeeded", "failed", "cancelled"] as const)("releases the unused estimate for a %s run with a final cost", state => {
  expect(summarizeUsage([run(state, false)])).toMatchObject({ observed: 20n, estimated: 0n, unknownCost: 0 });
});

it("omits a reconciled request that was never sent", () => {
  expect(summarizeUsage([run("interrupted", true, "unsent")])).toMatchObject({
    observed: 0n, estimated: 0n, input: 0n, output: 0n,
  });
});
