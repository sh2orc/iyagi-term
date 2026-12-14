#!/usr/bin/env node
/**
 * repo-guard.mjs — read-only checks behind docs/security/ci-release-controls.md.
 *
 *   node scripts/repo-guard.mjs settings   server-side CI settings (needs the owner's `gh` login)
 *   node scripts/repo-guard.mjs release    may this tag be released? (release.yml, or RELEASE_TAG=v1.2.3 locally)
 *
 * It only ever sends GET requests and never changes a setting. Anything it cannot read counts
 * as a failure, so a missing permission cannot look like a pass.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(import.meta.url), "..", "..");
const REPO = process.env.GITHUB_REPOSITORY || "sh2orc/iyagi-term";

/** Which of `needed` no active, bypass-free ruleset enforces on `target`/`ref`. */
export function missingRules(rulesets, target, ref, needed) {
  const enforced = new Set(
    rulesets
      .filter((set) => set.target === target && set.enforcement === "active")
      .filter((set) => set.conditions?.ref_name?.include?.includes(ref) && !set.conditions.ref_name.exclude?.length)
      // GitHub omits bypass_actors for callers who may not see them: only a known-empty list passes.
      .filter((set) => Array.isArray(set.bypass_actors) && set.bypass_actors.length === 0)
      .flatMap((set) => set.rules.map((rule) => rule.type)),
  );
  return needed.filter((type) => !enforced.has(type));
}

/** Problems with the `release` environment, the only place the signing secrets may live. */
export function environmentProblems(environment, policies) {
  if (!environment) return ["environment `release` does not exist"];
  const problems = [];
  const reviewers = environment.protection_rules?.find((rule) => rule.type === "required_reviewers");
  if (!reviewers?.reviewers?.length) problems.push("environment `release` has no required reviewer");
  const tagsOnly = policies?.length > 0 && policies.every((policy) => policy.type === "tag" && policy.name === "v*");
  if (!environment.deployment_branch_policy?.custom_branch_policies || !tagsOnly) {
    problems.push("environment `release` must accept only tags named `v*`");
  }
  return problems;
}

/** Static rules for a workflow file. Text checks, not the boundary — the server settings are. */
export function workflowProblems(name, text) {
  const problems = [];
  if (!/^permissions:/m.test(text)) problems.push(`${name}: no top-level \`permissions:\``);
  if (/^\s*pull_request_target:/m.test(text)) problems.push(`${name}: pull_request_target runs with secrets for forks`);
  const jobs = text.split(/^ {2}(?=[\w-]+:\s*$)/m);
  for (const job of jobs) {
    const id = `${name}: ${job.split(":")[0]}`;
    if (/uses:\s*actions\/cache@/.test(job) && !/^\s*key:.*github\.ref/m.test(job)) problems.push(`${id}: cache key is not per ref`);
    if (/runs-on:.*self-hosted/.test(job)) {
      if (!/^\s*if:.*github\.event_name == 'push'.*refs\/heads\/main/m.test(job)) problems.push(`${id}: self-hosted job is not limited to protected refs`);
      if (/uses:\s*actions\/cache@/.test(job)) problems.push(`${id}: self-hosted job uses a cache`);
    }
  }
  return problems;
}

/** Problems with the tag itself. `facts` is what `release` below collected. */
export function releaseProblems(facts) {
  const problems = [];
  if (!/^v\d+\.\d+\.\d+$/.test(facts.tag)) problems.push(`\`${facts.tag}\` is not a release tag (v<major>.<minor>.<patch>)`);
  for (const [file, version] of Object.entries(facts.versions)) {
    if (`v${version}` !== facts.tag) problems.push(`${file} says ${version}, the tag says ${facts.tag}`);
  }
  if (!facts.onMain) problems.push("the tagged commit is not on origin/main");
  if (!facts.ciGreen) problems.push("no successful `ci` push run for the tagged commit");
  return problems;
}

function gh(path, { optional = false } = {}) {
  try {
    return JSON.parse(execFileSync("gh", ["api", "--method", "GET", path], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  } catch (error) {
    if (optional && /HTTP 404/.test(String(error.stderr))) return null;
    throw new Error(`cannot read ${path}: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
  }
}

const readRulesets = () =>
  gh(`repos/${REPO}/rulesets?includes_parents=false&per_page=100`).map((set) => gh(`repos/${REPO}/rulesets/${set.id}`));

function readEnvironmentProblems() {
  const environment = gh(`repos/${REPO}/environments/release`, { optional: true });
  const custom = environment?.deployment_branch_policy?.custom_branch_policies;
  const policies = custom ? gh(`repos/${REPO}/environments/release/deployment-branch-policies`).branch_policies : [];
  return environmentProblems(environment, policies);
}

const CHECKS = {
  settings: {
    "1. self-hosted runners": () => {
      const repo = gh(`repos/${REPO}`);
      const { total_count: count } = gh(`repos/${REPO}/actions/runners`);
      return !repo.private && count > 0 ? [`${count} self-hosted runner(s) registered on a public repository`] : [];
    },
    "2. workflow token": () => {
      const token = gh(`repos/${REPO}/actions/permissions/workflow`);
      return [
        ...(token.default_workflow_permissions === "read" ? [] : ["the default workflow token can write"]),
        ...(token.can_approve_pull_request_reviews ? ["workflows may approve pull requests"] : []),
      ];
    },
    "3. protected refs": () => {
      const rulesets = readRulesets();
      const main = missingRules(rulesets, "branch", "refs/heads/main", ["deletion", "non_fast_forward"]);
      const tags = missingRules(rulesets, "tag", "refs/tags/v*", ["deletion", "non_fast_forward", "update"]);
      return [
        ...(main.length ? [`main is not protected against: ${main.join(", ")}`] : []),
        ...(tags.length ? [`release tags (v*) are not protected against: ${tags.join(", ")}`] : []),
      ];
    },
    "4. workflow files": () => {
      const dir = join(root, ".github", "workflows");
      return readdirSync(dir)
        .filter((name) => /\.ya?ml$/.test(name))
        .flatMap((name) => workflowProblems(name, readFileSync(join(dir, name), "utf8")));
    },
    "5. release environment": readEnvironmentProblems,
  },
  release: {
    "tag and source": () => {
      const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      const tag = process.env.RELEASE_TAG || (process.env.GITHUB_REF ?? "").replace(/^refs\/tags\//, "");
      if (!tag) return ["set RELEASE_TAG or run on a tag"];
      const commit = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`);
      const read = (file) => git("show", `${commit}:${file}`);
      let onMain = true;
      try {
        git("merge-base", "--is-ancestor", commit, "origin/main");
      } catch {
        onMain = false;
      }
      const { workflow_runs: runs } = gh(`repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${commit}&event=push&status=success`);
      return releaseProblems({
        tag,
        versions: {
          "Cargo.toml": read("Cargo.toml").match(/^version\s*=\s*"([^"]+)"/m)?.[1],
          "package.json": JSON.parse(read("package.json")).version,
          "package-lock.json": JSON.parse(read("package-lock.json")).version,
          "src-tauri/tauri.conf.json": JSON.parse(read("src-tauri/tauri.conf.json")).version,
        },
        onMain,
        ciGreen: runs.length > 0,
      });
    },
    // A job that names a missing environment creates it without protection, so look before using it.
    "release environment": readEnvironmentProblems,
  },
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checks = CHECKS[process.argv[2]];
  if (!checks) {
    console.error("usage: node scripts/repo-guard.mjs settings|release");
    process.exit(2);
  }
  for (const [name, check] of Object.entries(checks)) {
    let problems;
    try {
      problems = check();
    } catch (error) {
      problems = [error.message];
    }
    console.log(`${problems.length ? "FAIL" : "ok  "}  ${name}`);
    for (const problem of problems) console.log(`        - ${problem}`);
    if (problems.length) process.exitCode = 1;
  }
}
