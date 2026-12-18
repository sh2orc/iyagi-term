/**
 * PolicyLimitsEditor: 현재 사용량/한도 표시, policy_ceiling clamp, 분/시간 입력,
 * 건드린 필드만 최신 정책 위에 저장, REVISION_CONFLICT 재동기화.
 */

import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { RpcClientError } from "../daemon/client";
import { useWorkbenchHistory } from "../../app/workbenchHistory";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { t } from "../../i18n";
import { PolicyLimitsEditor } from "./CostPolicyEditor";
import { useMissionStore } from "./store";
import { click, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

it("다른 미션으로 이동하고 뒤로 가면 편집한 한도만 복원하고 저장 후에는 비운다", async () => {
  const client = installMockClient();
  const first = fakeMission({ revision: "5" });
  const second = fakeMission();
  seedStore({ missions: [first, second] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(first.id));
  const previous = useWorkbenchStore.getState();
  const state = history.state;
  const url = location.href;
  history.replaceState(null, "");
  useWorkbenchStore.setState({
    page: "terminal", activeTabId: first.id, focusedLeafId: null,
    tabs: [first, second].map(m => ({ kind: "mission" as const, id: m.id, missionId: m.id, title: m.title })),
  });
  function Tabs() {
    useWorkbenchHistory();
    const mission = useWorkbenchStore(s => s.activeTabId === first.id ? first : second);
    return <PolicyLimitsEditor key={mission.id} mission={mission} />;
  }
  const ui = renderUi(<Tabs />);
  const field = (name: string) => ui.container.querySelector<HTMLInputElement>(`[data-testid=limits-${name}]`)!;
  const warns = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  try {
    setValue(field("parallel"), "6");
    act(() => useWorkbenchStore.getState().setActiveTab(second.id));
    expect(field("parallel").value).toBe(String(second.policy.max_parallel_runs));
    expect.soft(warns()).toBe(true);
    act(() => seedStore({ missions: [{ ...first, policy: { ...first.policy, max_automatic_starts: 17 } }] }));
    await act(async () => history.back());
    expect(useWorkbenchStore.getState().activeTabId).toBe(first.id);
    expect(field("parallel").value).toBe("6");
    expect(field("starts").value).toBe("17");
    expect(update).not.toHaveBeenCalled();
    click(field("save"));
    await flushAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(warns()).toBe(false);
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
    history.replaceState(state, "", url);
    client.dispose();
  }
});

const result = (missionId: string) => ({ mission_id: missionId, revision: "6", event_seq: "6", entity_ids: [] });

it("현재 사용량과 한도, 최대값을 보여 주고 실행 중/일시정지가 아니면 저장할 수 없다", () => {
  installMockClient();
  const mission = fakeMission({ active_time_ms: "5400000", automatic_start_count: 3 });
  mission.policy.active_time_limit_ms = "7200000";
  mission.policy.max_automatic_starts = 10;
  const task = fakeTask(mission.id, "running", { attempt_count: 2, repair_cycle: 1 });
  const run = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  let ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  const text = (field: string) => ui.container.querySelector(`[data-testid=limits-row-${field}]`)?.textContent ?? "";
  expect(text("active")).toContain(t("missions.limits.usage", { used: "1:30:00", limit: "2:00:00" }));
  expect(text("active")).toContain(t("missions.limits.max", { max: "24:00:00" }));
  expect(text("starts")).toContain(t("missions.limits.usage", { used: 3, limit: 10 }));
  expect(text("attempts")).toContain(t("missions.limits.usage", { used: 2, limit: mission.policy.max_attempts_per_task }));
  expect(text("repair")).toContain(t("missions.limits.usage", { used: 1, limit: mission.policy.max_repair_cycles }));
  expect(text("parallel")).toContain(t("missions.limits.usageParallel", { used: 1, limit: mission.policy.max_parallel_runs }));
  expect(text("parallel")).toContain(t("missions.limits.max", { max: 8 }));
  // 값을 바꾸기 전에는 저장 버튼이 비활성이다.
  expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=limits-save]")!.disabled).toBe(true);
  ui.unmount();
  const done = { ...mission, state: "completed" as const };
  seedStore({ missions: [done] });
  ui = renderUi(<PolicyLimitsEditor mission={done} />);
  expect(ui.container.textContent).toContain(t("missions.limits.notEditable"));
  expect(ui.container.querySelector<HTMLInputElement>("[data-testid=limits-parallel]")!.disabled).toBe(true);
  ui.unmount();
});

it("입력을 policy_ceiling으로 맞추고 분 단위 시간을 ms로 바꿔 건드린 필드만 저장한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  mission.policy.active_time_limit_ms = "5400000"; // 90분 → 분 단위로 시작
  seedStore({ missions: [mission] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} onClose={() => undefined} />);
  const field = <T extends HTMLElement>(id: string) => ui.container.querySelector<T>(`[data-testid=limits-${id}]`)!;
  expect(field<HTMLSelectElement>("active-unit").value).toBe("minutes");
  expect(field<HTMLInputElement>("active").value).toBe("90");
  setValue(field<HTMLInputElement>("active"), "120");
  setValue(field<HTMLInputElement>("parallel"), "99");
  setValue(field<HTMLInputElement>("attempts"), "0");
  setValue(field<HTMLInputElement>("cost"), "2.5");
  // 저장 전 다른 곳에서 수정 사이클과 revision이 바뀌었다.
  act(() => useMissionStore.setState((s) => ({ missions: { ...s.missions,
    [mission.id]: { ...mission, revision: "9", policy: { ...mission.policy, max_repair_cycles: 5 } } } })));
  click(field("save"));
  await flushAsync();
  expect(update).toHaveBeenCalledTimes(1);
  const params = update.mock.calls[0][0];
  expect(params.expected_revision).toBe("9");
  expect(params.policy).toMatchObject({
    active_time_limit_ms: "7200000",
    max_parallel_runs: 8,
    max_attempts_per_task: 1,
    max_cost_usd_micros: "2500000",
    max_repair_cycles: 5,
    max_automatic_starts: mission.policy.max_automatic_starts,
    unknown_cost: mission.policy.unknown_cost,
  });
  expect(field<HTMLInputElement>("parallel").value).toBe("8");
  expect(field<HTMLInputElement>("attempts").value).toBe("1");
  expect(field<HTMLInputElement>("repair").value).toBe("5");
  expect(field("row-repair").textContent).toContain(t("missions.limits.usage", { used: 0, limit: 5 }));
  expect(ui.container.querySelector("[data-testid=limits-clamped]")?.textContent).toBe(t("missions.limits.clamped"));
  expect(ui.container.querySelector("[data-testid=limits-saved]")?.textContent).toBe(t("missions.limits.saved"));
  ui.unmount();
});

it("다른 곳에서 한도가 바뀌면 편집 중인 값과 선택한 시간 단위를 유지하고 나머지 입력을 갱신한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  mission.policy.active_time_limit_ms = "7200000";
  seedStore({ missions: [mission] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  const field = (id: string) => ui.container.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-testid=limits-${id}]`)!;
  try {
    setValue(field("active-unit"), "minutes");
    setValue(field("parallel"), "3");
    const policy = { ...mission.policy, active_time_limit_ms: "5400000", max_parallel_runs: 6, max_cost_usd_micros: "2500000" };
    act(() => useMissionStore.setState({ missions: { [mission.id]: { ...mission, revision: "9", policy } } }));
    expect(field("active-unit").value).toBe("minutes");
    expect(field("active").value).toBe("90");
    expect(field("cost").value).toBe("2.500000");
    expect(field("parallel").value).toBe("3");
    click(ui.container.querySelector("[data-testid=limits-save]")!);
    await flushAsync();
    expect(update.mock.calls[0][0].policy).toEqual({ ...policy, max_parallel_runs: 3 });
    expect(field("parallel").value).toBe("3");
  } finally {
    ui.unmount();
  }
});

it.each(["before", "after"])("저장한 한도를 다른 창에서 바로 되돌리면 중간 버전을 건너뛰어도 최신 값을 표시한다 (%s)", async timing => {
  const client = installMockClient();
  const mission = fakeMission({ revision: "5" });
  seedStore({ missions: [mission] });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockImplementationOnce(async () => {
    await pending;
    return result(mission.id);
  });
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    const input = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-parallel]")!;
    setValue(input, "3");
    click(ui.container.querySelector("[data-testid=limits-save]"));
    expect(update.mock.calls[0][0].policy.max_parallel_runs).toBe(3);
    const refresh = () => act(() => seedStore({ missions: [
      { ...mission, revision: "7", policy: { ...mission.policy } },
    ] }));
    if (timing === "before") refresh();
    finish();
    await flushAsync();
    if (timing === "after") refresh();
    expect(input.value).toBe(String(mission.policy.max_parallel_runs));
  } finally {
    ui.unmount();
  }
});

it("범위를 벗어난 값을 맞춘 안내는 낭독되고, 값을 다시 고치면 사라진다", () => {
  installMockClient();
  const mission = fakeMission();
  seedStore({ missions: [mission] });
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  const parallel = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-parallel]")!;
  const notice = () => ui.container.querySelector("[data-testid=limits-clamped]");
  setValue(parallel, "99");
  act(() => parallel.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(parallel.value).toBe("8");
  expect(notice()?.getAttribute("role")).toBe("status");
  // 범위 안의 값으로 고친 뒤에는 "맞췄습니다"가 남아 있으면 안 된다.
  setValue(parallel, "3");
  expect(notice()).toBeNull();
  ui.unmount();
});

it("앞자리 0을 생략한 .5시간도 30분으로 변환해 저장한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  mission.policy.active_time_limit_ms = "7200000";
  seedStore({ missions: [mission] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    const active = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-active]")!;
    const unit = ui.container.querySelector<HTMLSelectElement>("[data-testid=limits-active-unit]")!;
    expect(unit.value).toBe("hours");
    setValue(active, ".5");
    setValue(unit, "minutes");
    expect(active.value).toBe("30");
    click(ui.container.querySelector("[data-testid=limits-save]")!);
    await flushAsync();
    expect(update.mock.calls[0][0].policy.active_time_limit_ms).toBe("1800000");
  } finally {
    ui.unmount();
  }
});

it("시간 단위를 바꾸면 같은 시간을 유지하고 24시간 상한으로 맞춘다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  mission.policy.active_time_limit_ms = "7200000";
  seedStore({ missions: [mission] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  const active = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-active]")!;
  const unit = ui.container.querySelector<HTMLSelectElement>("[data-testid=limits-active-unit]")!;
  expect(unit.value).toBe("hours");
  expect(active.value).toBe("2");
  setValue(unit, "minutes");
  expect(active.value).toBe("120");
  setValue(unit, "hours");
  setValue(active, "30");
  click(ui.container.querySelector("[data-testid=limits-save]")!);
  await flushAsync();
  expect(update.mock.calls[0][0].policy.active_time_limit_ms).toBe("86400000");
  expect(active.value).toBe("24");
  ui.unmount();
});

it.each([
  ["1", "60000"],
  ["61", "3660000"],
  ["61.00005", "3660003"],
])("%s분을 시간 단위로 저장하고 다시 분으로 바꿔도 같은 한도를 유지한다", async (minutes, expectedMs) => {
  const client = installMockClient();
  const mission = fakeMission();
  mission.policy.active_time_limit_ms = "7200000";
  seedStore({ missions: [mission] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  const active = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-active]")!;
  const unit = ui.container.querySelector<HTMLSelectElement>("[data-testid=limits-active-unit]")!;
  const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=limits-save]")!;
  try {
    setValue(unit, "minutes");
    expect(save.disabled).toBe(true);
    setValue(active, minutes);
    setValue(unit, "hours");
    click(save);
    await flushAsync();
    expect(update.mock.calls[0][0].policy.active_time_limit_ms).toBe(expectedMs);
    setValue(unit, "minutes");
    expect(active.value).toBe(minutes);
    expect(save.disabled).toBe(true);
  } finally {
    ui.unmount();
  }
});

it("저장할 때 첫 오류 입력에 초점을 두고 오류 설명을 연결한 뒤 수정한 값만 저장한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  seedStore({ missions: [mission] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  const input = (name: string) => ui.container.querySelector<HTMLInputElement>(`[data-testid=limits-${name}]`)!;
  const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=limits-save]")!;
  const checkError = (field: HTMLInputElement, message: string) => {
    save.focus();
    click(save);
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const description = document.getElementById(field.getAttribute("aria-describedby")!);
    expect(description?.textContent).toBe(message);
    expect(field.closest(".mission-limits-row")?.contains(description)).toBe(true);
    expect(update).not.toHaveBeenCalled();
  };
  setValue(input("active"), "");
  setValue(input("starts"), "1.5");
  setValue(input("cost"), "-1");
  checkError(input("active"), t("missions.limits.invalidTime"));
  setValue(input("active"), "1.5");
  expect(input("active").hasAttribute("aria-invalid")).toBe(false);
  checkError(input("starts"), t("missions.limits.invalidNumber"));
  setValue(input("starts"), "3");
  checkError(input("cost"), t("missions.create.costInvalid"));
  setValue(input("cost"), "2.75");
  click(save);
  await flushAsync();
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0][0].policy).toMatchObject({
    active_time_limit_ms: "5400000", max_automatic_starts: 3, max_cost_usd_micros: "2750000",
  });
  expect(ui.container.querySelector("[aria-invalid=true], [role=alert]")).toBeNull();
  ui.unmount();
});

it.each(["BUSY", "REVISION_CONFLICT"] as const)("한도 저장 실패(%s) 후 완료된 미션에는 다시 저장하지 않는다", async code => {
  const client = installMockClient();
  const mission = fakeMission();
  seedStore({ missions: [mission] });
  const complete = () => useMissionStore.setState({
    missions: { [mission.id]: { ...mission, state: "completed", revision: "6" } },
  });
  const original = useMissionStore.getState().syncMission;
  useMissionStore.setState({ syncMission: async () => complete() });
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError(code, "save failed"))
    .mockRejectedValue(new RpcClientError("INVALID_ARGUMENT", "mission completed"));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=limits-repair]")!, "2");
    click(ui.container.querySelector("[data-testid=limits-save]"));
    await flushAsync();
    const retry = () => ui.container.querySelector("[data-action=retry]");
    if (code === "BUSY") {
      expect(retry()).not.toBeNull();
      act(complete);
      if (retry()) click(retry());
      await flushAsync();
    }
    expect(ui.container.textContent).toContain(t("missions.limits.notEditable"));
    expect(update).toHaveBeenCalledTimes(1);
    expect(retry()).toBeNull();
    expect(ui.container.querySelector("[data-testid=limits-saved]")).toBeNull();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: original });
  }
});

it("한도 저장 실패 후 변경을 되돌리면 재시도 안내를 지우고 새 값만 저장한다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ revision: "5" });
  seedStore({ missions: [mission] });
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("BUSY", "busy"))
    .mockResolvedValueOnce(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    const input = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-parallel]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=limits-save]")!;
    const original = input.value;
    setValue(input, "6");
    click(save);
    await flushAsync();
    expect(input.value).toBe("6");
    const alert = ui.container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(t("missions.error.code.busy"));
    expect(alert.querySelector('[data-action="retry"]')).not.toBeNull();
    setValue(input, original);
    expect(save.disabled).toBe(true);
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    setValue(input, "7");
    expect(ui.container.querySelector('[data-action="retry"]')).toBeNull();
    click(save);
    await flushAsync();
    expect(update.mock.calls.map(([request]) => request.policy.max_parallel_runs)).toEqual([6, 7]);
    expect(ui.container.querySelector("[data-testid=limits-saved]")).not.toBeNull();
  } finally {
    ui.unmount();
  }
});

it("저장 거절 후 한도를 수정하면 이전 오류를 지우고 새 값으로 저장한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  seedStore({ missions: [mission] });
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "rejected"))
    .mockResolvedValueOnce(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    const input = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-parallel]")!;
    const save = ui.container.querySelector("[data-testid=limits-save]")!;
    setValue(input, "1");
    click(save);
    await flushAsync();
    expect(input.value).toBe("1");
    expect(ui.container.querySelector("[role=alert]")?.textContent).toContain(t("missions.error.code.invalidArgument"));
    setValue(input, "2");
    expect(ui.container.querySelector("[role=alert]")).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
    click(save);
    await flushAsync();
    expect(update.mock.calls[1][0].policy.max_parallel_runs).toBe(2);
    expect(ui.container.querySelector("[data-testid=limits-saved]")).not.toBeNull();
  } finally {
    ui.unmount();
  }
});

it("REVISION_CONFLICT면 재동기화한 최신 정책 위에 한 번 더 저장하고, 실패는 원인 문장으로 알린다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ revision: "5" });
  seedStore({ missions: [mission] });
  const original = useMissionStore.getState().syncMission;
  const sync = vi.fn(async () => {
    useMissionStore.setState((s) => ({ missions: { ...s.missions,
      [mission.id]: { ...mission, revision: "8", policy: { ...mission.policy, allow_network: true } } } }));
  });
  useMissionStore.setState({ syncMission: sync });
  const update = vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved"))
    .mockResolvedValueOnce(result(mission.id))
    .mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "the reduced policy conflicts with an owned run"));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=limits-repair]")!, "2");
    click(ui.container.querySelector("[data-testid=limits-save]")!);
    await flushAsync();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(update.mock.calls.map((call) => call[0].expected_revision)).toEqual(["5", "8"]);
    expect(update.mock.calls[1][0].policy).toMatchObject({ max_repair_cycles: 2, allow_network: true });
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=limits-parallel]")!, "1");
    click(ui.container.querySelector("[data-testid=limits-save]")!);
    await flushAsync();
    const alert = ui.container.querySelector("[role=alert]")!;
    expect(alert.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.code.invalidArgument"));
    expect(alert.querySelector("details")?.textContent).toContain("INVALID_ARGUMENT: the reduced policy conflicts with an owned run");
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: original });
  }
});

it("저장을 누른 뒤 초점을 돌려준다 — 저장 중 단추가 비활성이 되며 브라우저가 초점을 빼, 실패 뒤 다시 누를 곳도 성공 뒤 Esc로 닫을 곳도 없었다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ revision: "5" });
  seedStore({ missions: [mission] });
  vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "rejected"))
    .mockResolvedValueOnce(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} onClose={() => {}} />);
  setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=limits-repair]")!, "2");
  const press = async () => {
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=limits-save]")!;
    button.focus();
    click(button);
    // 브라우저는 초점이 있던 단추가 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않고 비활성 단추의 blur()도
    // 무시하므로, 잠깐 둔 칸에 초점을 줬다 지워 초점을 문서로 떨어뜨린다.
    expect(button.disabled).toBe(true);
    const sink = document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
    expect(document.activeElement).toBe(document.body);
    await flushAsync();
  };
  try {
    await press();
    expect(ui.container.querySelector("[role=alert]")).not.toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=limits-save]"));
    await press();
    expect(ui.container.querySelector("[data-testid=limits-saved]")).not.toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=limits-close]"));
  } finally {
    ui.unmount();
  }
});

it("저장 버튼으로 초점을 옮길 때 자동 조정한 실행 한도를 저장 후에도 안내한다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  seedStore({ missions: [mission] });
  const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(result(mission.id));
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    const parallel = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-parallel]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=limits-save]")!;
    const notice = () => ui.container.querySelector("[data-testid=limits-clamped]");
    act(() => parallel.focus());
    setValue(parallel, "99");
    act(() => save.focus());
    expect(parallel.value).toBe("8");
    expect(notice()).not.toBeNull();
    click(save);
    await flushAsync();
    expect(update.mock.calls[0][0].policy.max_parallel_runs).toBe(8);
    expect(ui.container.querySelector("[data-testid=limits-saved]")).not.toBeNull();
    expect(notice()?.textContent).toBe(t("missions.limits.clamped"));
    setValue(parallel, "3");
    expect(notice()).toBeNull();
  } finally {
    ui.unmount();
  }
});

it("한도 편집 중 페이지 이탈·새로고침을 경고하고 저장 실패 후에도 재시도 성공까지 유지한다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ revision: "5" });
  seedStore({ missions: [mission] });
  vi.spyOn(client, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "rejected"))
    .mockResolvedValueOnce(result(mission.id));
  const warns = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    const field = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-parallel]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=limits-save]")!;
    expect(warns()).toBe(false);
    const original = field.value;
    setValue(field, "6");
    expect(warns()).toBe(true);
    expect(field.value).toBe("6");
    expect(client.missionPolicyUpdate).not.toHaveBeenCalled();
    const cost = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-cost]")!;
    const originalCost = cost.value;
    setValue(cost, "2.75");
    setValue(field, original);
    expect(warns()).toBe(true);
    expect(cost.value).toBe("2.75");
    setValue(cost, originalCost);
    expect(warns()).toBe(false);
    expect(save.disabled).toBe(true);
    setValue(field, "6");
    click(save);
    expect(warns()).toBe(true);
    await flushAsync();
    expect(ui.container.querySelector("[role=alert]")).not.toBeNull();
    expect(field.value).toBe("6");
    expect(warns()).toBe(true);
    click(save);
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=limits-saved]")).not.toBeNull();
    expect(warns()).toBe(false);
    setValue(field, "7");
    expect(warns()).toBe(true);
  } finally {
    ui.unmount();
  }
  expect(warns()).toBe(false);
});
