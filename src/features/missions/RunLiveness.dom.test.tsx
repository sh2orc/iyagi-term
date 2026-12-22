/** 실행 기록 아래 생존 표시 — happy-dom. 원본은 미션 store의 runs/execs뿐이다. */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { Run } from "../../generated/Run";
import { useI18nStore } from "../../i18n";
import { useMissionConnectionStore } from "./missionConnection";
import { RunLiveness, StalledMark } from "./RunLiveness";
import { resetMissionStoreForTests, useMissionStore } from "./store";
import { renderUi, type RenderHandle } from "./testSupport";

const NOW = Date.parse("2026-12-21T14:40:00.000Z");
const run = (state: Run["state"], last_activity_at: string | null): Run => ({
  id: "r1", mission_id: "m1", task_id: "t1", attempt: 1, state, exec_id: "x1", reconciliation_ref: null, last_activity_at,
} as unknown as Run);
const exec = (state: ExecRecord["state"]): ExecRecord => ({
  id: "x1", mission_id: "m1", run_id: "r1", state, identity: { pid: 72733 }, exit_code: null,
} as unknown as ExecRecord);

let ui: RenderHandle | null = null;
function show(r: Run, e: ExecRecord[] = [exec("spawned")], noOutput = false): string | null {
  useMissionStore.setState({ runs: { r1: r }, execs: Object.fromEntries(e.map(x => [x.id, x])) });
  ui = renderUi(<RunLiveness runId="r1" noOutput={noOutput} />);
  return ui.container.querySelector("[data-testid=run-liveness]")?.textContent ?? null;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  useI18nStore.setState({ language: "ko" });
  resetMissionStoreForTests();
});
afterEach(() => { ui?.unmount(); ui = null; vi.useRealTimers(); });

it("조용한 실행도 프로세스 상태·PID와 마지막 출력 뒤 지난 시간을 보인다", () => {
  expect(show(run("running", "2026-12-21T14:31:23.840Z"))).toBe("프로세스 실행 중 · PID 72733 · 마지막 출력 8분 전");
});

it("1분 안의 출력은 초로 보인다", () => {
  expect(show(run("running", "2026-12-21T14:39:48.000Z"))).toBe("프로세스 실행 중 · PID 72733 · 마지막 출력 12초 전");
});

it("출력이 한 번도 없으면 그렇게 말하고, 프로세스 기록이 없으면 추적 불가로 보인다", () => {
  const text = show(run("running", null), []);
  expect(text).toContain("아직 출력 없음");
  expect(text).not.toContain("PID");
});

it("프로세스가 끝났는데 실행이 열려 있으면 결과를 저장하는 중이라고 말한다", () => {
  const exited = { ...exec("exited"), exit_code: 0 } as ExecRecord;
  expect(show(run("running", "2026-12-21T14:31:23.840Z"), [exited]))
    .toBe("프로세스 종료 · PID 72733 · 종료 코드 0 · 결과 저장 중 · 마지막 출력 8분 전");
});

it("기록이 비어 있는 화면에서는 시작 시각을 마지막 출력으로 말하지 않는다", () => {
  expect(show(run("running", "2026-12-21T14:39:56.000Z"), undefined, true)).toBe("프로세스 실행 중 · PID 72733 · 아직 출력 없음");
});

it("프로세스가 끝난 지 1분이 넘도록 실행이 닫히지 않으면 할 수 있는 일을 알린다", () => {
  const stuck = () => ui?.container.querySelector("[data-testid=run-result-stuck]")?.textContent ?? null;
  // 한 줄의 프로세스 상태도 같은 기준으로 바뀐다(보드 카드·프로세스 목록이 같은 표시를 쓴다).
  expect(show(run("running", "2026-12-21T14:31:23.840Z"), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T14:39:30.000Z" } as ExecRecord]))
    .toContain("결과 저장 중");
  expect(stuck()).toBeNull();
  ui?.unmount();
  expect(show(run("running", "2026-12-21T14:31:23.840Z"), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T14:35:00.000Z" } as ExecRecord]))
    .toContain("종료 코드 0 · 결과 저장 지연 · 마지막 출력");
  expect(stuck()).toBe("프로세스는 5분 전에 끝났지만 결과가 아직 저장되지 않았습니다. 계속 이 상태면 ‘이 할 일 실행 중단’ 후 다시 시도하세요.");
  ui?.unmount();
  // 몇 시간째 멈춘 실행은 시간과 분으로 말한다.
  show(run("running", "2026-12-21T12:20:00.000Z"), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T12:24:30.000Z" } as ExecRecord]);
  expect(stuck()).toBe("프로세스는 2시간 15분 전에 끝났지만 결과가 아직 저장되지 않았습니다. 계속 이 상태면 ‘이 할 일 실행 중단’ 후 다시 시도하세요.");
  ui?.unmount();
  // 중단 중인 실행은 이미 사용자가 조치한 것이다.
  show(run("stopping", "2026-12-21T14:31:23.840Z"), [{ ...exec("exited"), exit_code: 0, ended_at: "2026-12-21T14:35:00.000Z" } as ExecRecord]);
  expect(stuck()).toBeNull();
});

it("끝난 실행에는 보이지 않는다", () => {
  expect(show(run("succeeded", "2026-12-21T14:31:23.840Z"), [exec("exited")])).toBeNull();
});

it("목록용 표시는 프로세스가 끝난 지 1분이 넘은 실행에만 나오고, 연결이 끊기면 말하지 않는다", () => {
  const mark = (ended_at: string) => {
    ui?.unmount();
    useMissionStore.setState({ runs: { r1: run("running", null) }, execs: { x1: { ...exec("exited"), exit_code: 0, ended_at } as ExecRecord } });
    ui = renderUi(<p>실행 중<StalledMark runId="r1" /></p>);
    return ui.container.textContent;
  };
  expect(mark("2026-12-21T14:39:30.000Z")).toBe("실행 중");
  expect(mark("2026-12-21T12:25:00.000Z")).toBe("실행 중 · 결과 저장 지연");
  const before = useMissionConnectionStore.getState().status;
  useMissionConnectionStore.setState({ status: "disconnected" });
  expect(mark("2026-12-21T12:25:00.000Z")).toBe("실행 중");
  useMissionConnectionStore.setState({ status: before });
});
