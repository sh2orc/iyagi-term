/**
 * 접수된 '지금 보내기'가 실행되기 전에 터미널이 끝난 경우만 고른다 — 실행된 전송의 결과, 결과를 모르는 전송,
 * 살아 있는 터미널이 목록에서 잠깐 빠진 경우는 고르지 않는다.
 */
import { describe, expect, it } from "vitest";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationRule } from "../../generated/AutomationRule";
import { FIRE_ENDED_UNSENT, unsentFireWatch, type ListedAutomation } from "./unsentFire";

type Target = AutomationRule["targets"][number];
type State = Omit<Target, "session_id">;
type Receipt = NonNullable<Target["manual_fire"]>;

const receipt = (status: Receipt["status"], request_id = "fire-1"): Receipt => ({ request_id, target_count: 2, status });
const waiting: State = { phase: "watching", fires: 0, manual_fire: receipt("pending") };
const closed: State = { phase: "done", fires: 0, reason_code: "session-exited", manual_fire: receipt("unconfirmed") };
const NONE = new Set<string>();
const A_ENDED = new Set(["sess-a"]);

/** 터미널 a·b의 규칙. `a`는 터미널 a의 대상 상태(null이면 목록에 없다) — b는 늘 보낸 상태다. */
function rule(a: State | null, overrides: Partial<AutomationRule> = {}, kind: "sessions" | "all" = "sessions"): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: { name: "nudge", target: kind === "all" ? { kind } : { kind, session_ids: ["sess-a", "sess-b"] }, text: "make test", submit: true },
    targets: [...(a ? [{ session_id: "sess-a", ...a }] : []),
      { session_id: "sess-b", phase: "watching", fires: 1, manual_fire: receipt("completed") }],
    ...overrides,
  } as unknown as AutomationRule;
}
const all = (a: State | null) => rule(a, {}, "all");

let at = 0;
const entry = (change: AutomationChangedPayload["change"], session_id: string | null, reason_code: string | null = null,
  rule_id = "r-1"): AutomationChangedPayload => ({ rule_id, change, session_id, reason_code, name: "nudge", text: null, at_ms: (at += 1) });
const closing = () => entry("target_done", "sess-a", "session-exited");

/** 응답 하나 — 기록은 새것이 앞이다. `total`을 주지 않으면 기록 전부를 받은 응답이다. */
const listed = (found: AutomationRule, history: AutomationChangedPayload[] = [], total = history.length): ListedAutomation =>
  ({ rules: [found], history, historyTotal: total });

const failure = {
  rule_id: "r-1", session_id: "sess-a", change: "failed", reason_code: FIRE_ENDED_UNSENT, name: "nudge", text: null,
  at_ms: 42, event_id: `${FIRE_ENDED_UNSENT}:fire-1:sess-a`,
};

describe("unsentFireWatch — 고른 터미널 규칙", () => {
  it("접수만 된 예약이 터미널 종료로 닫히면 그 터미널의 실패 하나로 알리고 되풀이하지 않는다", () => {
    const watch = unsentFireWatch();
    const old = entry("fired", "sess-a");
    expect(watch(listed(rule(waiting), [old]), NONE, 1)).toEqual([]);
    // 접수 상태가 이어지는 동안은 기다린다.
    expect(watch(listed(rule(waiting), [old]), NONE, 2)).toEqual([]);
    const after = listed(rule(closed), [closing(), old]);
    expect(watch(after, NONE, 42)).toEqual([failure]);
    expect(watch(after, NONE, 43)).toEqual([]);
  });

  it("터미널이 모두 끝나 규칙이 끝났어도, 이름 없는 규칙이어도 알린다", () => {
    const watch = unsentFireWatch();
    watch(listed(rule(waiting)), NONE, 1);
    const ended = rule(closed, { status: "ended", ended_reason: "sessions-exited", spec: { ...rule(closed).spec, name: "" } });
    // 규칙이 끝났다는 기록은 터미널의 기록이 아니다.
    expect(watch(listed(ended, [entry("ended", null, "sessions-exited"), closing()]), NONE, 1))
      .toMatchObject([{ session_id: "sess-a", name: null }]);
  });

  it.each<[string, State, State]>([
    // 실행됐다가 결과를 모르게 된 전송 — 영수증이 대상이 닫히기 전에 먼저 확정됐다.
    ["이미 확정된 영수증은", { phase: "watching", fires: 0, reason_code: "submit-timeout", manual_fire: receipt("unconfirmed") }, closed],
    ["이미 끝난 대상은", closed, closed],
    ["앞선 목록에 없던 요청은", { phase: "watching", fires: 0 }, closed],
    ["다른 요청의 예약은", { ...waiting, manual_fire: receipt("pending", "fire-0") }, closed],
    ["보낸 전송은", waiting, { phase: "done", fires: 1, reason_code: "session-exited", manual_fire: receipt("completed") }],
    ["실패로 확정된 전송은", waiting, { ...closed, manual_fire: receipt("failed") }],
    ["취소된 전송은", waiting, { ...closed, manual_fire: receipt("cancelled") }],
    ["다른 이유로 끝난 대상은", waiting, { ...closed, reason_code: "stop-phrase" }],
    ["끝나지 않은 대상은", waiting, { ...waiting, manual_fire: receipt("unconfirmed") }],
    ["영수증이 없는 끝남은", waiting, { phase: "done", fires: 0, reason_code: "session-exited" }],
  ])("%s 알리지 않는다", (_name, before, after) => {
    const watch = unsentFireWatch();
    expect(watch(listed(rule(before)), NONE, 1)).toEqual([]);
    expect(watch(listed(rule(after), [closing()]), NONE, 1)).toEqual([]);
    // 한 번 판단한 예약은 뒤에 닫힌 모습으로 다시 와도 알리지 않는다.
    expect(watch(listed(rule(closed), [closing()]), NONE, 1)).toEqual([]);
  });

  // 결과 확정과 대상 닫힘이 한 번의 조회에 합쳐진 경우: 상태만 보면 실행하지 않은 예약과 똑같다.
  it.each<[string, AutomationChangedPayload]>([
    ["Enter를 확인하지 못한 전송", entry("failed", "sess-a", "submit-timeout")],
    ["입력줄에 남은 전송", entry("failed", "sess-a", "left-unsent")],
    ["전달을 확인하지 못한 전송", entry("failed", "sess-a", "delivery-unconfirmed")],
    ["보낸 전송", entry("fired", "sess-a")],
    ["초안으로 남긴 전송", entry("paused", "sess-a", "cli-draft")],
    ["끝난 터미널이라 실패한 전송", entry("failed", "sess-a", "session-exited")],
  ])("접수 뒤에 그 터미널의 기록(%s)이 생겼으면 미실행으로 알리지 않는다", (_name, result) => {
    const watch = unsentFireWatch();
    const old = entry("failed", "sess-a", "submit-timeout");
    watch(listed(rule(waiting), [old]), NONE, 1);
    expect(watch(listed(rule(closed), [closing(), result, old]), NONE, 1)).toEqual([]);
  });

  it("접수 상태인 동안의 기록, 다른 터미널·다른 규칙의 기록은 이 예약의 결과가 아니다", () => {
    const watch = unsentFireWatch();
    const old = entry("failed", "sess-a", "submit-timeout");
    watch(listed(rule(waiting), [old]), NONE, 1);
    // 예약이 아직 접수 상태인 목록에 함께 온 기록은 이 예약의 결과일 수 없다(결과는 영수증과 함께 확정된다).
    const meanwhile = entry("held", "sess-a", "user-typing");
    watch(listed(rule(waiting), [meanwhile, old]), NONE, 2);
    const since = [closing(), entry("fired", "sess-b"), entry("failed", "sess-a", "submit-timeout", "r-2")];
    expect(watch(listed(rule(closed), [...since, meanwhile, old]), NONE, 42)).toEqual([failure]);
  });

  it.each<[string, AutomationChangedPayload[], AutomationChangedPayload[], number | undefined]>([
    ["접수 때의 기록이 새 목록에서 잘려 나갔으면", [entry("fired", "sess-b")], [closing()], 1],
    ["기록이 비어 있던 때 접수했고 새 목록이 기록 일부만 담았으면", [], [closing()], 2],
    ["기록 전체 개수를 주지 않는 데몬이면", [], [closing()], undefined],
  ])("%s 그 사이의 결과를 알 수 없어 알리지 않는다", (_name, before, after, total) => {
    const watch = unsentFireWatch();
    watch(listed(rule(waiting), before), NONE, 1);
    expect(watch({ rules: [rule(closed)], history: after, historyTotal: total }, NONE, 1)).toEqual([]);
  });
});

describe("unsentFireWatch — 모든 터미널 규칙", () => {
  it("예약된 터미널이 끝나 목록에서 빠지면 그 터미널의 실패 하나로 알린다", () => {
    const watch = unsentFireWatch();
    expect(watch(listed(all(waiting)), NONE, 1)).toEqual([]);
    const after = listed(all(null));
    expect(watch(after, A_ENDED, 42)).toEqual([failure]);
    expect(watch(after, A_ENDED, 43)).toEqual([]);
  });

  it("끝난 터미널에 쓰는 중이라 대상이 남아 있는 동안은 기다렸다가, 기록 없이 빠지면 알린다", () => {
    const watch = unsentFireWatch();
    watch(listed(all(waiting)), NONE, 1);
    expect(watch(listed(all({ ...waiting, in_flight: true })), A_ENDED, 2)).toEqual([]);
    expect(watch(listed(all(null)), A_ENDED, 42)).toEqual([failure]);
  });

  it.each<[string, ReadonlySet<string>, AutomationRule, AutomationChangedPayload[]]>([
    // 조건을 벗어난 살아 있는 터미널은 예약째 맡아 두었다가 돌아오면 보낸다.
    ["터미널이 끝난 것을 보지 못했으면", NONE, all(null), []],
    ["쓰다가 결과를 모르게 된 전송이면", A_ENDED, all(null), [entry("failed", "sess-a", "submit-timeout")]],
    ["보낸 전송이면", A_ENDED, all(null), [entry("fired", "sess-a")]],
    ["AI 작성 중에 끝나 따로 알린 대상이면", A_ENDED, all(null), [entry("target_done", "sess-a", "ai-session-ended")]],
    ["같은 터미널에 새 대상이 선 것이면", A_ENDED, all({ phase: "watching", fires: 0 }), []],
    ["규칙을 멈춰 영수증만 확정된 것이면", A_ENDED, all({ phase: "watching", fires: 0, manual_fire: receipt("unconfirmed") }), []],
    ["고른 터미널 규칙으로 바뀌어 대상이 없어진 것이면", A_ENDED, rule(null), []],
  ])("%s 미실행으로 알리지 않는다", (_name, ended, after, history) => {
    const watch = unsentFireWatch();
    watch(listed(all(waiting)), NONE, 1);
    expect(watch(listed(after, history), ended, 1)).toEqual([]);
    // 빠진 뒤에 터미널이 끝나도 이미 판단한 예약이다.
    expect(watch(listed(all(null), history), A_ENDED, 1)).toEqual([]);
  });

  it("규칙이 지워졌으면 알리지 않는다", () => {
    const watch = unsentFireWatch();
    watch(listed(all(waiting)), NONE, 1);
    expect(watch({ rules: [], history: [], historyTotal: 0 }, A_ENDED, 1)).toEqual([]);
  });
});

describe("unsentFireWatch — 미실행을 스스로 기록하는 데몬", () => {
  const recorded = () => entry("target_done", "sess-a", "fire-session-exited");

  it.each<[string, AutomationChangedPayload[]]>([
    ["기록과 함께 읽어도", [closing(), recorded()]],
    ["기록이 잘려 닫힘만 읽어도", [closing()]],
  ])("고른 터미널 규칙의 `not_run` 영수증은 %s 겹쳐 알리지 않는다", (_name, history) => {
    const watch = unsentFireWatch();
    watch(listed(rule(waiting)), NONE, 1);
    const notRun: State = { phase: "done", fires: 0, reason_code: "session-exited", manual_fire: receipt("not_run") };
    expect(watch(listed(rule(notRun), history), A_ENDED, 42)).toEqual([]);
  });

  it("모든 터미널 규칙에서 빠진 대상은 데몬이 남긴 그 터미널의 기록이 있으면 겹쳐 알리지 않는다", () => {
    const watch = unsentFireWatch();
    watch(listed(all(waiting)), NONE, 1);
    expect(watch(listed(all(null), [recorded()]), A_ENDED, 42)).toEqual([]);
  });
});
