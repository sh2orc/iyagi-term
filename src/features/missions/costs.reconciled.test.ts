import { expect, it } from "vitest";
import type { Run } from "../../generated/Run";
import { summarizeUsage } from "./costs";

const run = (state: "unknown" | "interrupted", reconciled: boolean, dispatch: "acknowledged" | "unsent" = "acknowledged"): Run => ({
  state,
  dispatch_state: dispatch,
  reconciliation_ref: reconciled ? { id: "proof" } : null,
  binding_snapshot: { estimated_run_cost_usd_micros: "100" },
  usage: { input_tokens: "4", output_tokens: "5", cost_usd_micros: "20", cost_source: "provider" },
} as unknown as Run);

it.each(["unknown", "interrupted"] as const)("releases the reservation after a %s run is reconciled", state => {
  expect(summarizeUsage([run(state, false)])).toMatchObject({ observed: 20n, estimated: 80n, unknownCost: 0 });
  expect(summarizeUsage([run(state, true)])).toMatchObject({ observed: 20n, estimated: 0n, unknownCost: 0 });
});

it("omits a reconciled request that was never sent", () => {
  expect(summarizeUsage([run("interrupted", true, "unsent")])).toMatchObject({
    observed: 0n, estimated: 0n, input: 0n, output: 0n,
  });
});
