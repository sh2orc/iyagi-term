/** CLI 프로세스 목록의 접힌 요약 — happy-dom. 원본은 미션 store의 runs/execs뿐이다. */

import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { Run } from "../../generated/Run";
import { useI18nStore } from "../../i18n";
import { CliProcesses } from "./CliProcesses";
import { useRunStalled } from "./lastOutput";
import { resetMissionStoreForTests, useMissionStore } from "./store";
import { renderUi, type RenderHandle } from "./testSupport";

const NOW = Date.parse("2026-12-21T14:40:00.000Z");
const run = (id: string): Run => ({
  id, mission_id: "m1", task_id: "t-" + id, attempt: 1, state: "running", exec_id: "x-" + id, reconciliation_ref: null,
  last_activity_at: null, started_at: null, binding_snapshot: { runtime: "claude", program: "claude" },
} as unknown as Run);
const exec = (id: string, state: ExecRecord["state"], ended_at: string | null = null): ExecRecord => ({
  id: "x-" + id, mission_id: "m1", run_id: id, state, identity: { pid: 72733 }, exit_code: state === "exited" ? 0 : null, ended_at,
} as unknown as ExecRecord);

let ui: RenderHandle | null = null;
function summary(execs: ExecRecord[]): string {
  useMissionStore.setState({
    runs: Object.fromEntries(execs.map(e => [e.run_id, run(e.run_id)])),
    execs: Object.fromEntries(execs.map(e => [e.id, e])),
  });
  const noop = () => undefined;
  ui = renderUi(<CliProcesses missionId="m1" tasks={new Map()} active disconnected={false} manage={noop} open={noop} openRecord={noop} />);
  return ui.container.querySelector(".mission-processes > button")?.textContent ?? "";
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  useI18nStore.setState({ language: "ko" });
  resetMissionStoreForTests();
});
afterEach(() => { ui?.unmount(); ui = null; vi.useRealTimers(); });

it("프로세스가 끝난 지 1분이 넘도록 닫히지 않은 실행 수를 접힌 요약에 보인다", () => {
  expect(summary([
    exec("a", "spawned"),
    exec("b", "exited", "2026-12-21T14:35:00.000Z"),
    exec("c", "exited", "2026-12-21T14:39:30.000Z"),
  ])).toBe("CLI 프로세스 · 실행 중 1 · 종료 중 0 · 전체 시도 3 · 결과 저장 지연 1");
  // 30초 전에 끝난 실행도 1분을 넘기면 함께 센다.
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(ui?.container.querySelector(".mission-processes > button")?.textContent).toContain("결과 저장 지연 2");
});

it("방금 끝났거나 살아 있는 프로세스만 있으면 요약에 덧붙이지 않는다", () => {
  expect(summary([exec("a", "spawned"), exec("c", "exited", "2026-12-21T14:39:30.000Z")]))
    .toBe("CLI 프로세스 · 실행 중 1 · 종료 중 0 · 전체 시도 2");
});

it("팀 현황 카드가 쓰는 판정: 프로세스가 끝난 지 1분이 넘은 실행만 저장 지연으로 본다", () => {
  const ended = exec("a", "exited", "2026-12-21T14:39:30.000Z");
  useMissionStore.setState({ execs: { [ended.id]: ended, "x-b": exec("b", "spawned") } });
  const Probe = ({ id }: { id: string }) => <i data-id={id}>{String(useRunStalled(run(id)))}</i>;
  ui = renderUi(<><Probe id="a" /><Probe id="b" /></>);
  const read = () => [...ui!.container.querySelectorAll("i")].map(node => node.textContent).join(",");
  expect(read()).toBe("false,false");
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(read()).toBe("true,false");
});
