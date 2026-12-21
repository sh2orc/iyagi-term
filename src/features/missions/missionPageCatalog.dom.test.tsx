/**
 * 프로덕션 문구 분할에서 미션 작업 화면 전용 문구 여섯 개가 실제 화면에 번역되어 그려지는지 본다.
 * 개발 서버와 다른 시험은 모든 문구를 함께 읽어 원시 키 노출을 놓친다.
 */

import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { packCatalog } from "../../i18n/catalog";
import { formatMessage, messagesSnapshot } from "../../i18n/core";
import { missionsSection } from "../../i18n/sections/missions";
import { RpcClientError } from "../daemon/client";
import {
  click, compatibleBinding, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi,
  resetAllMissionState, seedStore,
} from "./testSupport";

// vite.config.ts packedMessages와 같은 분할: 시작 사전과, resultI18n.ts가 등록하는 작업 화면 사전.
vi.mock("../../i18n/catalog", async importOriginal => {
  const actual = await importOriginal<typeof import("../../i18n/catalog")>();
  return { ...actual, catalog: actual.packCatalog("startup") };
});
vi.mock("../../i18n/missionResultCatalog", async () =>
  ({ missionResultCatalog: (await import("../../i18n/catalog")).packCatalog("missionPage") }));

// 기대 문장은 등록된 사전이 아니라 원문에서 만든다. 사전이 빠지면 t()도 원시 키를 돌려주기 때문이다.
const ko = (key: string, params?: Record<string, string>) => formatMessage(missionsSection.ko[key], params);
const expectTranslated = (text: string | null, key: string, params?: Record<string, string>) => {
  expect(text).toContain(ko(key, params));
  expect(text).not.toMatch(/missions\.\w/);
};

// 타입 위치의 import()는 실행 시 모듈을 읽지 않는다.
let screens: typeof import("./MissionTeamEditor") & typeof import("./OrchestrationBoard") & typeof import("./TeamList");
beforeAll(async () => {
  // 화면을 읽기 전에는 작업 화면 사전이 없어야 아래 확인이 그 화면의 로딩 경로를 시험한다.
  const loaded = messagesSnapshot("ko");
  expect(packCatalog("missionPage").keys.filter(key => key in loaded)).toEqual([]);
  await import("./MissionPagePlainTab"); // Workbench.tsx가 미션 화면을 여는 지연 로드 경로
  screens = { ...await import("./MissionTeamEditor"), ...await import("./OrchestrationBoard"), ...await import("./TeamList") };
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});

it("팀 편집은 대기 사유와 옛 데몬의 할 일 이동 거부를 번역해 보인다", async () => {
  const { MissionTeamEditor } = screens;
  const client = installMockClient();
  const lead = { ...compatibleBinding(), label: "Lead model" };
  const other = { ...compatibleBinding(), label: "Other model" };
  const mission = fakeMission({ state: "running" });
  mission.policy.allowed_roles = ["lead", "builder", "reviewer", "integrator"];
  mission.policy.allowed_binding_ids = [lead.id];
  mission.policy.require_independent_review = false;
  mission.role_bindings = [
    { role: "lead", primary_binding_id: lead.id, fallback_binding_ids: [] },
    { role: "builder", primary_binding_id: lead.id, fallback_binding_ids: [] },
  ];
  seedStore({ missions: [mission], tasks: [
    fakeTask(mission.id, "blocked", { binding_id: lead.id, blocked_code: "binding_changed", attempt_count: 0 }),
    fakeTask(mission.id, "blocked", { binding_id: other.id, blocked_code: "binding_unavailable", attempt_count: 0 }),
  ] });
  client.bindingList = vi.fn(async () => ({ bindings: [lead, other] }));
  vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValue(new RpcClientError("INVALID_ARGUMENT", "params mismatch: unknown field `unstarted_assignments`"));
  const ui = renderUi(<MissionTeamEditor mission={mission} onOpenTask={vi.fn()} />);
  try {
    await flushAsync();
    expectTranslated(ui.container.textContent, "missions.team.changed");
    expectTranslated(ui.container.textContent, "missions.team.unavailable");
    click(ui.container.querySelector("[data-testid=team-include-waiting]"));
    click(ui.container.querySelector("[data-testid=team-save]"));
    await flushAsync();
    expectTranslated(ui.container.textContent, "missions.team.legacyMoves");
  } finally { ui.unmount(); }
});

it.each([["missions.detail.planSetupFailed", false], ["missions.detail.planBaseUnavailable", true]] as const)(
  "작업 보드는 계획 준비 실패(%s)를 번역해 보인다", (key, baseMissing) => {
  const { OrchestrationBoard } = screens;
  installMockClient();
  const mission = fakeMission({ phase: "planning", repository_path: "/missing" });
  const task = fakeTask(mission.id, "failed", {
    kind: "plan", role: "lead", blocked_code: baseMissing ? "planning_base_unavailable" : null,
  });
  const run = fakeRun(mission.id, task, "failed", {
    failure_code: baseMissing ? "INVALID_STATE" : "INTERNAL", dispatch_state: "unsent",
    workspace_id: baseMissing ? null : "workspace", started_at: null,
  });
  task.active_run_id = null;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />);
  try {
    const card = ui.container.querySelector(`[data-board-task="${task.id}"]`);
    expectTranslated(card!.textContent, key, { path: mission.repository_path, commit: mission.base_oid.slice(0, 12) });
  } finally { ui.unmount(); }
});

it("일시정지된 미션의 할 일 목록은 실행 대기 사유를 번역해 보인다", async () => {
  const { TeamList } = screens;
  installMockClient();
  const mission = fakeMission({ state: "paused" });
  seedStore({ missions: [mission], tasks: [fakeTask(mission.id, "ready", { title: "대기 중" })] });
  const ui = renderUi(<TeamList missionId={mission.id} selectedTaskId={null} filter="all" search=""
    onSelectTask={vi.fn()} onFilterChange={vi.fn()} onSearchChange={vi.fn()} />);
  try {
    await flushAsync();
    expectTranslated(ui.container.querySelector("[data-testid='ready-reason']")!.textContent, "missions.team.pausedReady");
  } finally { ui.unmount(); }
});
