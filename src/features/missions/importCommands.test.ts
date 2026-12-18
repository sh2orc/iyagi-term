import { describe, expect, it } from "vitest";
import { branchSlug, candidateRefName, headRelation, importCommands, isOid, recommendedImport } from "./importCommands";

const BASE = "0".repeat(40);
const COMMIT = "a".repeat(40);

describe("importCommands", () => {
  it("데몬 candidate_ref 규칙과 같은 참조 이름", () => {
    expect(candidateRefName("m-1", "c-2")).toBe("refs/iyagi/missions/m-1/candidates/c-2");
  });

  it("같은 미션의 다른 후보는 다른 브랜치 이름을 받는다 — 두 번째 git switch -c가 \"already exists\"로 실패했다", () => {
    const mission = { id: "m-1", title: "Add login form" };
    const first = importCommands(mission, { id: "c-1", base_oid: BASE, commit_oid: COMMIT });
    const second = importCommands(mission, { id: "c-2", base_oid: BASE, commit_oid: "f".repeat(40) });
    expect(first.branchName).not.toBe(second.branchName);
    expect(second.branch).toBe(`git switch -c ${second.branchName} ${"f".repeat(40)}`);
  });

  it("ff-only 병합·새 브랜치·변경 보기 명령", () => {
    const commands = importCommands({ id: "m-1", title: "Add login form" }, { id: "c-2", base_oid: BASE, commit_oid: COMMIT });
    expect(commands).toEqual({
      refName: "refs/iyagi/missions/m-1/candidates/c-2",
      branchName: "ai/add-login-form-aaaaaaa",
      merge: `git merge --ff-only ${COMMIT}`,
      branch: `git switch -c ai/add-login-form-aaaaaaa ${COMMIT}`,
      diff: `git diff ${BASE} ${COMMIT}`,
    });
  });

  it("slug는 셸·git에 안전한 [a-z0-9-]만 남긴다", () => {
    expect(branchSlug("  Fix: API 호환성 (v2) / café  ", "m")).toBe("fix-api-v2-cafe");
    expect(branchSlug("로그인 기능", "0192F5A4-5b1e-7c4d")).toBe("mission-0192f5a4");
    expect(branchSlug("---", "---")).toBe("mission");
    const long = branchSlug("a".repeat(30) + " " + "b".repeat(30), "m");
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long.endsWith("-")).toBe(false);
    expect(branchSlug("..lock", "m")).toBe("lock");
  });

  it.each([40, 64])("잘못된 HEAD는 브랜치 이동으로 판단하지 않고 정상 조회 후 복구한다 (%i자리)", length => {
    const candidate = { base_oid: "a".repeat(length), commit_oid: "b".repeat(length) };
    for (const invalid of ["HEAD", "a".repeat(7), "x".repeat(length)]) {
      expect(headRelation(invalid, candidate)).toBe("unknown");
    }
    expect(headRelation("c".repeat(length), candidate)).toBe("moved");
    expect(recommendedImport(headRelation(candidate.base_oid, candidate))).toBe("merge");
  });

  it("HEAD 관계와 추천 명령", () => {
    const candidate = { base_oid: BASE, commit_oid: COMMIT };
    expect(headRelation(null, candidate)).toBe("unknown");
    expect(headRelation(BASE, candidate)).toBe("at_base");
    expect(headRelation(COMMIT, candidate)).toBe("at_commit");
    expect(headRelation("f".repeat(40), candidate)).toBe("moved");
    expect(recommendedImport("at_base")).toBe("merge");
    expect(recommendedImport("at_commit")).toBe("diff");
    expect(recommendedImport("moved")).toBe("branch");
    expect(recommendedImport("unknown")).toBe("branch");
    expect(isOid(COMMIT)).toBe(true);
    expect(isOid("HEAD")).toBe(false);
  });
});
