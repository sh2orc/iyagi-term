import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain script without type declarations
import { environmentProblems, missingRules, releaseProblems, workflowProblems } from "../scripts/repo-guard.mjs";

const root = new URL("../", import.meta.url);
const json = (path: string) => JSON.parse(readFileSync(new URL(path, root), "utf8"));

describe("repo-guard", () => {
  it("accepts the committed rulesets and nothing weaker", () => {
    const tags = json(".github/rulesets/release-tags.json");
    const needed = ["deletion", "non_fast_forward", "update"];
    const missing = (set: object) => missingRules([set], "tag", "refs/tags/v*", needed);
    expect(missing(tags)).toEqual([]);
    expect(missingRules([json(".github/rulesets/main.json")], "branch", "refs/heads/main", ["deletion", "non_fast_forward"])).toEqual([]);
    expect(missing({ ...tags, enforcement: "evaluate" })).toEqual(needed);
    expect(missing({ ...tags, bypass_actors: [{ actor_id: 5 }] })).toEqual(needed);
    // GitHub leaves the field out when the caller may not see it.
    expect(missing({ ...tags, bypass_actors: undefined })).toEqual(needed);
    expect(missing({ ...tags, rules: tags.rules.slice(0, 2) })).toEqual(["update"]);
    expect(missingRules([], "tag", "refs/tags/v*", needed)).toEqual(needed);
  });

  it("wants a reviewer and v* tags only on the release environment", () => {
    const good = {
      protection_rules: [{ type: "required_reviewers", reviewers: [{}] }],
      deployment_branch_policy: { custom_branch_policies: true },
    };
    expect(environmentProblems(good, [{ type: "tag", name: "v*" }])).toEqual([]);
    expect(environmentProblems(null, [])).toHaveLength(1);
    expect(environmentProblems({ protection_rules: [], deployment_branch_policy: null }, [])).toHaveLength(2);
    expect(environmentProblems(good, [{ type: "tag", name: "v*" }, { type: "branch", name: "main" }])).toHaveLength(1);
  });

  it("refuses a tag that does not match its source", () => {
    const facts = { tag: "v1.2.3", versions: { "Cargo.toml": "1.2.3" }, onMain: true, ciGreen: true };
    expect(releaseProblems(facts)).toEqual([]);
    expect(releaseProblems({ ...facts, tag: "v1.2.4" })).toHaveLength(1);
    expect(releaseProblems({ ...facts, tag: "v1.2.3-rc1" })).toHaveLength(2);
    expect(releaseProblems({ ...facts, versions: { "Cargo.toml": undefined } })).toHaveLength(1);
    expect(releaseProblems({ ...facts, onMain: false, ciGreen: false })).toHaveLength(2);
  });

  it("finds unsafe jobs, and none in the committed workflows", () => {
    const unsafe = [
      "on:", "  pull_request_target:", "jobs:", "  host:", "    runs-on: [self-hosted, x]",
      "    steps:", "      - uses: actions/cache@v4", "        with:", "          key: shared", "",
    ].join("\n");
    expect(workflowProblems("x.yml", unsafe)).toHaveLength(5);
    const dir = new URL(".github/workflows/", root);
    for (const name of readdirSync(dir)) {
      expect(workflowProblems(name, readFileSync(new URL(name, dir), "utf8"))).toEqual([]);
    }
  });

  it("keeps the signing secrets away from build code and pins the release actions", () => {
    const text = readFileSync(new URL(".github/workflows/release.yml", root), "utf8");
    const jobs = text.split(/^ {2}(?=[\w-]+:\s*$)/m);
    const withSecrets = jobs.filter((job) => job.includes("secrets."));
    expect(withSecrets.map((job) => job.split(":")[0])).toEqual(["sign"]);
    expect(withSecrets[0]).toContain("environment: release");
    expect(withSecrets[0]).not.toMatch(/npm|cargo|contents: write|id-token/);
    for (const [, ref] of text.matchAll(/uses: \S+@(\S+)/g)) expect(ref).toMatch(/^[0-9a-f]{40}$/);
  });
});
