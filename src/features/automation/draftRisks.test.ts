import { expect, it } from "vitest";
import { draftRisks } from "./DraftRiskDialog";

it.each([
  "git push origin main",
  "git -C repo push origin main",
  "git -C ./repo -C subdir push",
])("requires publication confirmation before inserting %s", line => {
  expect(draftRisks(line)).toContain("publish");
});

it.each(["git -C repo status", "git -C repo log --grep push", "git -C repo stash push"])(
  "does not treat %s as a remote push",
  line => expect(draftRisks(line)).not.toContain("publish"),
);
