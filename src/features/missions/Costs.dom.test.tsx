import { compatibleBinding } from "./testSupport";
import { beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { CostPolicyEditor } from "./CostPolicyEditor";
import { UsageSummary } from "./UsageSummary";
import { RunDetail } from "./RunDetail";
import { MissionSettings } from "./MissionSettings";
import { newBinding } from "./configuration";
import { useMissionStore } from "./store";
import { useI18nStore, t } from "../../i18n";
import { click, fakeMission, fakeRef, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

it("실행 500건이 그대로면 상위 화면 갱신과 언어 변경 때 사용량을 재집계하지 않는다", () => {
  const mission = fakeMission(), task = fakeTask(mission.id, "succeeded");
  const binding = newBinding();
  let reads = 0;
  const runs = Array.from({ length: 500 }, () => fakeRun(mission.id, task, "succeeded", {
    binding_snapshot: binding,
    usage: {
      input_tokens: "1000", output_tokens: "2000", cost_usd_micros: "1500",
      get cost_source() { reads++; return "provider" as const; },
    },
  }));
  const previous = useI18nStore.getState().language;
  const ui = renderUi(<UsageSummary runs={runs} />);
  try {
    expect(ui.container.textContent).toContain("$0.750000");
    expect(reads).toBeGreaterThanOrEqual(runs.length);
    reads = 0;
    for (let i = 0; i < 5; i++) ui.rerender(<UsageSummary runs={runs} />);
    act(() => useI18nStore.setState({ language: previous === "ko" ? "en" : "ko" }));
    expect(ui.container.textContent).toContain(t("missions.result.runCount", { count: 500 }));
    expect(reads).toBe(0);
    const updated = runs.slice();
    updated[0] = { ...runs[0], usage: { ...runs[0].usage, cost_usd_micros: "2500" } };
    ui.rerender(<UsageSummary runs={updated} />);
    expect(ui.container.textContent).toContain("$0.751000");
  } finally {
    ui.unmount();
    useI18nStore.setState({ language: previous });
  }
});

it.each(["ko","en"] as const)("%s 사용량은 미확인 값을 0으로 합산하지 않고 정수 비용을 보존한다", language=>{
  useI18nStore.setState({language});
  const mission=fakeMission(),task=fakeTask(mission.id,"running");
  const unpriced=fakeRun(mission.id,task,"unknown",{binding_snapshot:newBinding(),usage:{input_tokens:null,output_tokens:null,cost_usd_micros:null,cost_source:"unknown"}});
  const reported=fakeRun(mission.id,task,"succeeded",{binding_snapshot:newBinding(),usage:{input_tokens:"9007199254740993",output_tokens:"2",cost_usd_micros:"9007199254740993",cost_source:"provider"}});
  const reserved=fakeRun(mission.id,task,"running",{binding_snapshot:{...newBinding(),estimated_run_cost_usd_micros:"600000"},usage:{input_tokens:"1",output_tokens:null,cost_usd_micros:"200000",cost_source:"provider"}});
  const ui=renderUi(<UsageSummary runs={[unpriced,reported,reserved]}/>);
  expect(ui.container.textContent).toContain("$9007199254.940993");
  expect(ui.container.textContent).toContain("$0.400000");
  expect(ui.container.textContent).toContain("9,007,199,254,740,994");
  expect(ui.container.textContent).toContain(t("missions.cost.partial",{known:"2",count:2}));
  expect(ui.container.textContent).toContain(t("missions.cost.estimates",{amount:"$0.400000",count:1}));
  ui.unmount();
});

it("로컬 종료 증거만 추가되면 사용량의 제공자 보고액과 남은 예약액은 그대로다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked");
  const run = fakeRun(mission.id, task, "interrupted", {
    binding_snapshot: { ...newBinding(), estimated_run_cost_usd_micros: "600000" },
    usage: { input_tokens: "1000", output_tokens: "600", cost_usd_micros: "200000", cost_source: "provider" },
  });
  const ui = renderUi(<UsageSummary runs={[run]} />);
  try {
    const reservation = t("missions.cost.estimates", { amount: "$0.400000", count: 0 });
    expect(ui.container.textContent).toContain(reservation);
    ui.rerender(<UsageSummary runs={[{ ...run, reconciliation_ref: fakeRef() }]} />);
    expect(ui.container.textContent).toContain(t("missions.cost.reported", { amount: "$0.200000" }));
    expect(ui.container.textContent).toContain(reservation);
  } finally {
    ui.unmount();
  }
});

it("비용 정책 저장은 최신 revision과 다른 정책 필드를 보존한다",async()=>{
  const client=installMockClient();const mission=fakeMission();seedStore({missions:[mission]});
  const save=vi.spyOn(client,"missionPolicyUpdate").mockResolvedValue({mission_id:mission.id,revision:"10",event_seq:"10",entity_ids:[]});
  const ui=renderUi(<CostPolicyEditor mission={mission}/>);
  setValue(ui.container.querySelector("input")!,"1.000001");
  setValue(ui.container.querySelector("select")!,"allow_with_notice");
  act(()=>useMissionStore.setState(s=>({missions:{...s.missions,[mission.id]:{...mission,revision:"9",policy:{...mission.policy,max_parallel_runs:2}}}})));
  click(ui.container.querySelector("button")!);await flushAsync();
  expect(save.mock.calls[0][0]).toMatchObject({expected_revision:"9",policy:{max_cost_usd_micros:"1000001",unknown_cost:"allow_with_notice",max_parallel_runs:2},role_bindings:mission.role_bindings});
  expect(ui.container.querySelector("[role=status]")?.textContent).toBe(t("missions.cost.policySaved"));
  setValue(ui.container.querySelector("input")!,"0");click(ui.container.querySelector("button")!);await flushAsync();
  expect(save).toHaveBeenCalledTimes(1);
  expect(ui.container.querySelector("[role=alert]")?.textContent).toBe(t("missions.create.costInvalid"));
  ui.unmount();
});

it.each(["cost_limit", "provider_rate_limited"])("%s 대기 작업의 모델 변경은 실패 재시도를 만들지 않는다",async blockedCode=>{
  const client=installMockClient();const mission=fakeMission();const binding=compatibleBinding();binding.label="Affordable";mission.policy.allowed_binding_ids=[binding.id];
  const task=fakeTask(mission.id,"blocked",{blocked_code:blockedCode,active_run_id:null});
  seedStore({missions:[mission],tasks:[task]});client.bindingList=vi.fn(async()=>({bindings:[binding]}));
  const save=vi.spyOn(client,"missionTaskControl").mockResolvedValue({mission_id:mission.id,revision:"6",event_seq:"6",entity_ids:[task.id]});
  const ui=renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={()=>{}}/>);
  expect(ui.container.querySelector("[data-testid=task-retry]")).toBeNull();
  const trigger = blockedCode === "provider_rate_limited" ? "rate-limit-change-model" : "task-reassign";
  expect(ui.container.querySelectorAll("[data-testid=rate-limit-change-model], [data-testid=task-reassign]")).toHaveLength(1);
  click(ui.container.querySelector(`[data-testid=${trigger}]`)!);await flushAsync();
  click(ui.container.querySelector("[data-testid=reassign-picker] button")!);await flushAsync();
  expect(save.mock.calls[0][0]).toMatchObject({action:"reassign",binding_id:binding.id,task_id:task.id});
  ui.unmount();
});

it("모델의 예상 비용을 정수 micros로 저장하고 비우면 미확인으로 저장한다",async()=>{
  const client=installMockClient();const save=vi.spyOn(client,"bindingSave");
  const ui=renderUi(<MissionSettings client={client}/>);await flushAsync();
  const field=(key:string)=>[...ui.container.querySelectorAll("label")].find(e=>e.firstChild?.textContent===t(key))!.querySelector("input,select") as HTMLInputElement;
  setValue(field("missions.settings.label"),"Budget model");
  setValue(field("missions.settings.program"),"/opt/homebrew/bin/codex");
  // 감지된 카탈로그 때문에 모델 칸은 select다 — 카탈로그에 없는 id는 '직접 입력'으로.
  setValue(field("missions.settings.model"),"__manual__");
  setValue(ui.container.querySelector(`input[aria-label="${t("missions.settings.modelCustomInput")}"]`)!,"test-model");
  setValue(field("missions.settings.estimatedCost"),"0.125001");
  const button=[...ui.container.querySelectorAll("button")].find(b=>b.textContent===t("missions.settings.saveModel"))!;
  click(button);await flushAsync();expect(save.mock.calls[0][0].binding.estimated_run_cost_usd_micros).toBe("125001");
  setValue(field("missions.settings.estimatedCost"),"");click(button);await flushAsync();
  expect(save.mock.calls[1][0].binding.estimated_run_cost_usd_micros).toBeNull();ui.unmount();
});

it("토큰 수는 시스템 지역이 아니라 앱 언어로 자릿수를 묶는다", () => {
  // 독일 지역의 영어 화면에서는 1.234.567처럼 보였다(앱의 다른 숫자·날짜는 앱 언어를 따른다).
  useI18nStore.setState({ language: "en" });
  const format = vi.spyOn(BigInt.prototype, "toLocaleString");
  const mission = fakeMission(), task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: newBinding(), usage: { input_tokens: "1234567", output_tokens: null, cost_usd_micros: null, cost_source: "unknown" } });
  const ui = renderUi(<UsageSummary runs={[run]} />);
  expect(ui.container.textContent).toContain("1,234,567");
  expect(format.mock.calls.length).toBeGreaterThan(0);
  expect(format.mock.calls.every(([locale]) => locale === "en")).toBe(true);
  format.mockRestore();
  ui.unmount();
});
