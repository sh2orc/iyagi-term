/**
 * 팀 바꾸기의 역할 행은 팀 목록의 할 일 행(누르는 단추)과 class를 같이 쓰지 않는다.
 * 예전에는 둘 다 `mission-team-row`여서, 누를 수 없는 역할 행에 손가락 커서·마우스를 올리면 생기는
 * 강조 테두리가 붙고, 역할·선택칸을 맞추는 격자 배치가 단추용 flex에 덮였다(브라우저에서 확인).
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";
import { MissionTeamEditor } from "./MissionTeamEditor";
import { compatibleBinding, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

const stylesheet = (name: string) =>
  readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

beforeEach(resetAllMissionState);

it("역할 행 class는 팀 목록 규칙에 걸리지 않고, 팀 편집기 규칙으로 격자 배치된다", async () => {
  const client = installMockClient();
  const binding = compatibleBinding();
  const mission = fakeMission();
  mission.policy.allowed_roles = ["lead", "builder"];
  seedStore({ missions: [mission] });
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  await flushAsync();

  const classes = [...ui.container.querySelector("[data-testid=team-row-lead]")!.classList];
  expect(classes.length).toBeGreaterThan(0);
  const teamList = stylesheet("./missions.css") + stylesheet("./missionPage.css");
  for (const name of classes) expect(teamList).not.toMatch(new RegExp(`\\.${name}(?![\\w-])`));
  const editor = stylesheet("./decisions.css");
  expect(classes.some((name) => new RegExp(`(?:^|\\n)\\.${name}\\s*\\{[^}]*display:\\s*grid`).test(editor))).toBe(true);
  ui.unmount();
});
