/**
 * 자동 입력 폼 모델: 대상 목록(살아 있는 터미널만)·기본값·폼 ↔ 규칙 정의 변환·예약 요청.
 */
import { describe, expect, it } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { PaneMeta, TabState } from "../../store/workbenchStore";
import type { WorkloadMemory } from "../../store/workloadMemory";
import { makeLeaf, type SplitNode } from "../terminal/splitTree";
import { toLocalInputValue } from "../schedule/scheduleText";
import {
  defaultForm,
  endedRuleHasTargets,
  formFromRule,
  formHasDraft,
  groupByTab,
  liveTerminals,
  nextLocalHour,
  oncePlan,
  restartableRules,
  restartedSpec,
  resumedSessions,
  ruleFormError,
  specFromForm,
  terminalLabels,
  withAgentGuard,
  type AutomationFormState,
  type LiveTerminal,
} from "./automationForm";
import { specFullAccess, withFullAccess } from "./automationSpec";

const NOW = 1_800_000_000_000;

function pane(leafId: string, overrides: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId,
    viewId: `view-${leafId}`,
    sessionId: `sess-${leafId}`,
    workloadId: `wl-${leafId}`,
    title: `zsh ${leafId}`,
    cwd: `/work/${leafId}`,
    phase: "live",
    error: null,
    usage: null,
    flowBlocked: false,
    agent: null,
    ...overrides,
  } as PaneMeta;
}

function row(first: string, second: string): SplitNode {
  return {
    kind: "split",
    id: `split-${first}`,
    axis: "row",
    ratio: 0.5,
    first: makeLeaf(first, `view-${first}`),
    second: makeLeaf(second, `view-${second}`),
  };
}

const tabs: TabState[] = [
  { kind: "terminal", id: "tab-1", title: "api", root: row("a", "b") },
  { kind: "terminal", id: "tab-2", title: "", root: row("c", "d") },
  { kind: "terminal", id: "tab-3", title: "empty", root: null },
];

const agentStatus = {
  agent: "claude",
  pid: 1,
  detected_at_ms: 1,
  session_id: null,
  session_name: null,
  session_source: null,
  session_status: null,
} as unknown as NonNullable<PaneMeta["agent"]>;

const panes: Record<string, PaneMeta> = {
  a: pane("a", { agent: agentStatus, terminalTitle: "claude" }),
  b: pane("b", { phase: "exited" }),
  c: pane("c", { sessionId: null }),
  d: pane("d"),
};

describe("liveTerminals", () => {
  it("세션이 살아 있는 pane만 탭·분할 순서로", () => {
    const live = liveTerminals(tabs, panes);
    expect(live.map((terminal) => terminal.leafId)).toEqual(["a", "d"]);
    expect(live[0]).toMatchObject({ sessionId: "sess-a", tabName: "api", title: "claude", agent: "claude" });
    // 이름 없는 탭은 순번 이름.
    expect(live[1].tabName).not.toBe("");
    expect(groupByTab(live).map((group) => group.items.length)).toEqual([1, 1]);
  });

  it("같은 이름의 탭은 검색으로 하나만 남아도 기존 번호를 유지하고 직접 지은 이름을 피한다", () => {
    const [first, second] = liveTerminals(tabs, panes);
    const live = [first, { ...second, tabName: "api" }, { ...first, tabId: "other", tabName: "api #1" }];
    expect(groupByTab(live).map(group => group.tabName)).toEqual(["api #2", "api #3", "api #1"]);
    expect(groupByTab([live[1]], live)[0].tabName).toBe("api #3");
  });
});

describe("resumedSessions — 데몬 재시작으로 끝난 대상을 이어서 열린 터미널으로", () => {
  const workload = (workload_id: string, session_id: string | null) => ({ workload_id, session_id }) as WorkloadSummary;
  // 재시작 전: pane a는 wl-a(sess-a). 재시작으로 wl-a는 끝났고 pane a에서 wl-a2(sess-a2)가 이어받았다.
  const workloads = [workload("wl-a", "sess-a"), workload("wl-a2", "sess-a2"), workload("wl-b", null)];
  const bySession = (listed: WorkloadSummary[]) =>
    new Map(listed.flatMap((item) => item.session_id ? [[item.session_id, item] as const] : []));
  const memory: WorkloadMemory = { "wl-a": { title: null, agent: null, recoveredBy: "wl-a2" } };
  const resumed = { ...panes, a: pane("a", { sessionId: "sess-a2", workloadId: "wl-a2" }) };
  const live = liveTerminals(tabs, resumed);

  it("끝난 세션 → 그 작업을 이어받은 살아 있는 pane의 세션. 기억이 없거나 모르는 세션은 없다", () => {
    const found = resumedSessions(["sess-a", "sess-b", "sess-unknown"], live, { workloadBySession: bySession(workloads), workloadMemory: memory, panes: resumed });
    expect([...found]).toEqual([["sess-a", "sess-a2"]]);
  });

  it("이어받은 작업도 끝났으면(재시작이 거듭난 경우) 그다음 이어받은 작업까지 따라간다", () => {
    const twice = { ...panes, a: pane("a", { sessionId: "sess-a3", workloadId: "wl-a3" }) };
    const found = resumedSessions(["sess-a"], liveTerminals(tabs, twice), {
      workloadBySession: bySession(workloads),
      workloadMemory: { ...memory, "wl-a2": { title: null, agent: null, recoveredBy: "wl-a3" } },
      panes: twice,
    });
    expect([...found]).toEqual([["sess-a", "sess-a3"]]);
  });

  it("이어받은 작업이 살아 있는 pane에 없으면(닫았거나 아직 이어서 열지 않음) 없다", () => {
    const closed = { ...panes, a: pane("a", { phase: "exited" }) };
    expect(resumedSessions(["sess-a"], liveTerminals(tabs, closed), { workloadBySession: bySession(workloads), workloadMemory: memory, panes: closed }).size).toBe(0);
  });

  it("기억이 서로를 가리켜도 끝난다", () => {
    const loop: WorkloadMemory = { "wl-a": { title: null, agent: null, recoveredBy: "wl-x" }, "wl-x": { title: null, agent: null, recoveredBy: "wl-a" } };
    expect(resumedSessions(["sess-a"], live, { workloadBySession: bySession(workloads), workloadMemory: loop, panes: resumed }).size).toBe(0);
  });

  describe("restartedSpec — 재개 한 번으로 다시 돌릴 정의", () => {
    const state = { workloadBySession: bySession(workloads), workloadMemory: memory, panes: resumed };
    const ended = (overrides: Partial<AutomationRule> = {}, spec: Partial<AutomationRule["spec"]> = {}): AutomationRule => ({
      rule_id: "r-1", status: "ended", ended_reason: "daemon-restart", created_at_ms: 1, updated_at_ms: 2, targets: [],
      spec: { name: "loop", target: { kind: "sessions", session_ids: ["sess-gone", "sess-a", "sess-d", "sess-a"] }, agents: [],
        trigger: { kind: "idle", quiet_ms: 10_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
        pause_on_user_input: true, ...spec },
      ...overrides,
    });

    it("대상만 바꾼다 — 이어서 열린 터미널은 그 자리에, 살아 있는 터미널은 그대로, 열리지 않은 터미널은 뺀다", () => {
      const rule = ended();
      expect(restartedSpec(rule, live, state)).toEqual({
        ...rule.spec, target: { kind: "sessions", session_ids: ["sess-a2", "sess-d"] },
      });
    });

    it("이어서 열린 터미널이 없으면 없다 — 살아 있는 대상만 있는 규칙은 기존 재개가 맡는다", () => {
      expect(restartedSpec(ended(), liveTerminals(tabs, panes), { ...state, panes })).toBeNull();
      expect(restartedSpec(ended({}, { target: { kind: "sessions", session_ids: ["sess-d"] } }), live, state)).toBeNull();
    });

    it("다른 이유로 끝났거나 도는 규칙, 모든 터미널 규칙, 폼을 거쳐야 하는 규칙은 없다", () => {
      expect(restartedSpec(ended({ ended_reason: "sessions-exited" }), live, state)).toBeNull();
      expect(restartedSpec(ended({ status: "paused", ended_reason: null }), live, state)).toBeNull();
      expect(restartedSpec(ended({}, { target: { kind: "all" } }), live, state)).toBeNull();
      expect(restartedSpec(ended({}, { writer: { goal: "[redacted]" } }), live, state)).toBeNull();
      expect(restartedSpec(ended({}, { writer: { goal: "계속", policy: {} as never } }), live, state)).toBeNull();
      expect(restartedSpec(ended({}, { writer: { goal: "계속" } }), live, state)?.target)
        .toEqual({ kind: "sessions", session_ids: ["sess-a2", "sess-d"] });
    });

    it("AI CLI가 돌던 터미널은 AI CLI가 도는 터미널만 잇는다 — 그 자리에 연 새 셸로는 규칙을 옮기지 않는다", () => {
      // pane a에서 Claude Code가 돌았다(wl-a). 재시작 뒤 그 자리에서 "새 셸"을 열어도 같은 연결(recoveredBy)이 남는다.
      const ranClaude = { ...state, workloadMemory: { "wl-a": { title: null, agent: "claude", recoveredBy: "wl-a2" } } };
      // AI CLI 조건이 없는 규칙 — 맨 셸로 옮기면 보낼 글이 셸 명령으로 실행된다.
      const rule = ended({}, { target: { kind: "sessions", session_ids: ["sess-a"] }, agents: null });
      expect(resumedSessions(["sess-a"], live, ranClaude).size).toBe(0);
      expect(restartedSpec(rule, live, ranClaude)).toBeNull();
      expect(restartableRules([rule], live, ranClaude, NOW)).toEqual([]);

      // 대화를 이어서 열었거나 그 셸에서 AI CLI가 돌기 시작했으면 잇는다.
      const withAgent = { ...panes, a: pane("a", { sessionId: "sess-a2", workloadId: "wl-a2", agent: agentStatus }) };
      expect(restartedSpec(rule, liveTerminals(tabs, withAgent), { ...ranClaude, panes: withAgent })?.target)
        .toEqual({ kind: "sessions", session_ids: ["sess-a2"] });
    });

    it("끝난 규칙의 재개 조건 — 모든 터미널이거나, 고른 터미널이 살아 있거나 이어서 열렸다", () => {
      const only = (ids: string[], overrides: Partial<AutomationRule> = {}) =>
        ended(overrides, { target: { kind: "sessions", session_ids: ids } });
      expect(endedRuleHasTargets(only(["sess-a"]), live, state)).toBe(true);
      expect(endedRuleHasTargets(only(["sess-d"], { ended_reason: "max-fires" }), live, state)).toBe(true);
      expect(endedRuleHasTargets(ended({ ended_reason: "max-fires" }, { target: { kind: "all" } }), live, state)).toBe(true);
      expect(endedRuleHasTargets(only(["sess-gone"]), live, state)).toBe(false);
      // 이어서 열린 터미널은 데몬 재시작으로 끝난 규칙만 대신 고른다.
      expect(endedRuleHasTargets(only(["sess-a"], { ended_reason: "max-fires" }), live, state)).toBe(false);
      expect(endedRuleHasTargets(only(["sess-d"], { status: "paused", ended_reason: null }), live, state)).toBe(false);
    });

    it("모두 다시 시작의 대상 — 데몬 재시작으로 끝났고 재개할 수 있으며 종료 시각 전인 규칙만, 목록 순서대로", () => {
      const named = (id: string, ids: string[], overrides: Partial<AutomationRule> = {}, spec: Partial<AutomationRule["spec"]> = {}) =>
        ended({ rule_id: id, ...overrides }, { target: { kind: "sessions", session_ids: ids }, ...spec });
      const rules = [
        named("reopened", ["sess-a"]),
        named("other-reason", ["sess-d"], { ended_reason: "max-fires" }),
        named("survived", ["sess-d"]),
        named("closed", ["sess-gone"]),
        named("expired", ["sess-a"], {}, { end_at_ms: NOW - 1 }),
        named("not-yet", ["sess-a"], {}, { end_at_ms: NOW + 1 }),
        named("managed", ["sess-a"], {}, { writer: { goal: "계속", policy: {} as never } }),
        named("active", ["sess-d"], { status: "active", ended_reason: null }),
      ];
      expect(restartableRules(rules, live, state, NOW).map((rule) => rule.rule_id)).toEqual(["reopened", "survived", "not-yet"]);
    });
  });
});

describe("defaultForm", () => {
  it("연 자리의 터미널을 고르고, AI CLI가 돌면 'AI CLI가 돌 때만'으로 시작한다", () => {
    const [claude, shell] = liveTerminals(tabs, panes);
    const forClaude = defaultForm(claude, NOW);
    expect(forClaude.sessionIds).toEqual(["sess-a"]);
    expect(forClaude.agentMode).toBe("anyAi");
    // 응답 끝을 스스로 알리는 CLI면 조건도 "응답이 끝나면".
    expect(forClaude.trigger).toBe("agent_done");
    expect(forClaude.submit).toBe(true);
    expect(forClaude.pauseOnUserInput).toBe(true);
    expect(defaultForm(shell, NOW).agentMode).toBe("any");
    expect(defaultForm(shell, NOW).trigger).toBe("idle");
    expect(defaultForm({ ...claude, agent: "codex" }, NOW).trigger).toBe("agent_done");
    expect(defaultForm({ ...claude, agent: "opencode" }, NOW).trigger).toBe("agent_done");
    expect(defaultForm({ ...claude, agent: "kimi" }, NOW).trigger).toBe("idle");
    expect(defaultForm(null, NOW).sessionIds).toEqual([]);
  });

  it("'응답이 끝나면'은 값 없는 조건으로 오가고, 문구 검사가 없다", () => {
    const [claude] = liveTerminals(tabs, panes);
    const form = { ...defaultForm(claude, NOW), text: "continue" };
    const spec = specFromForm(form);
    expect(spec.trigger).toEqual({ kind: "agent_done" });
    expect(ruleFormError(form)).toBeNull();
    const rule = {
      rule_id: "r-1",
      spec,
      status: "active",
      created_at_ms: 0,
      updated_at_ms: 0,
      ended_reason: null,
      targets: [],
    } as AutomationRule;
    const back = formFromRule(rule, liveTerminals(tabs, panes), NOW);
    expect(back.trigger).toBe("agent_done");
    expect(specFromForm(back)).toEqual(spec);
  });
});

describe("specFromForm", () => {
  const base = (patch: Partial<AutomationFormState>): AutomationFormState => ({
    ...defaultForm(null, NOW),
    sessionIds: ["sess-a"],
    text: "continue",
    ...patch,
  });

  it("우선순위는 작은 정수가 먼저이고 기본 0은 생략하며 편집·초안에 반영한다", () => {
    expect(specFromForm(base({})).priority).toBeUndefined();
    expect(specFromForm(base({ priority: "0" })).priority).toBeUndefined();
    expect(specFromForm(base({ priority: " -2 " })).priority).toBe(-2);
    expect(ruleFormError(base({ priority: "1.5" }))).toBe("automation.error.priority");
    expect(ruleFormError(base({ priority: "not-a-number" }))).toBe("automation.error.priority");
    expect(formHasDraft(base({ priority: "-1" }))).toBe(true);

    const saved = base({ priority: "-2" });
    const spec = specFromForm(saved);
    const source: AutomationRule = {
      rule_id: "priority", spec, status: "active", created_at_ms: 1, updated_at_ms: 1, targets: [],
    };
    expect(formFromRule(source, liveTerminals(tabs, panes), NOW).priority).toBe("-2");
  });

  it("AI가 쓰는 규칙이 '모든 터미널'을 겨누면 보호 모드로 저장된다 — 맨 셸에 친 글은 명령이 된다", () => {
    const ai = (patch: Partial<AutomationFormState>): ReturnType<typeof specFromForm> => specFromForm(base({
      textMode: "ai", text: "", goal: "Finish the importer", protected: false, ...patch,
    }));
    expect(ai({ agentMode: "any" }).protected).toBe(true);
    // AI CLI만 겨누면, 그리고 고정된 글을 보내는 규칙이면 사용자가 고른 대로다.
    expect(ai({ agentMode: "anyAi" }).protected).toBe(false);
    expect(ai({ agentMode: "only", agents: ["codex"] }).protected).toBe(false);
    expect(specFromForm(base({ agentMode: "any" })).protected).toBe(false);
  });

  it("CLI를 가리지 않는 비보호 AI 규칙을 편집 폼에 올리면 저장될 대로 보호 모드가 켜져 보인다", () => {
    const aiSpec = specFromForm(base({ textMode: "ai", text: "", goal: "Finish the importer", agentMode: "anyAi" }));
    const loaded = (patch: Partial<typeof aiSpec>) => formFromRule({
      rule_id: "r-1", spec: { ...aiSpec, ...patch }, status: "active",
      created_at_ms: 0, updated_at_ms: 0, ended_reason: null, targets: [],
    } as AutomationRule, [], NOW);
    // 폼은 이 규칙을 보호 모드로 저장한다 — 체크 상자가 꺼져 보이면 저장할 때 말없이 승인 대기로 바뀐다.
    for (const stored of [false, undefined]) {
      const form = loaded({ agents: null, protected: stored });
      expect(form.agentMode).toBe("any");
      expect(form.protected).toBe(true);
      expect(specFromForm(form).protected).toBe(true);
    }
    // AI CLI만 겨누는 규칙과 고정된 글을 보내는 규칙은 저장된 값 그대로다.
    expect(loaded({ agents: [], protected: false }).protected).toBe(false);
    expect(loaded({ agents: ["codex"], protected: false }).protected).toBe(false);
    expect(loaded({ agents: null, writer: null, text: "continue", protected: false }).protected).toBe(false);
  });

  it("값·단위를 ms로, 문구·이름의 앞뒤 공백을 걷어 계약 모양으로 바꾼다", () => {
    const spec = specFromForm(
      base({ name: "  nudge ", idleValue: "2.5", idleUnit: "m", stopPhrase: "  ALL DONE ", maxFires: "20" }),
    );
    expect(spec).toEqual({
      name: "nudge",
      target: { kind: "sessions", session_ids: ["sess-a"] },
      agents: null,
      trigger: { kind: "idle", quiet_ms: 150_000 },
      text: "continue",
      steps: null,
      writer: null,
      protected: false,
      full_access: false,
      submit: true,
      stop_phrase: "ALL DONE",
      max_fires: 20,
      stall_limit: null,
      end_at_ms: null,
      pause_on_user_input: true,
      resume_after_input_ms: 120_000,
    });
    expect(specFromForm(base({ trigger: "every", everyValue: "1", everyUnit: "h" })).trigger).toEqual({
      kind: "every",
      interval_ms: 3_600_000,
    });
    expect(specFromForm(base({ trigger: "output", phrase: " Tests passed " })).trigger).toEqual({
      kind: "output",
      phrase: "Tests passed",
    });
  });

  it("CLI 필터 세 방식 → None / [] / 목록", () => {
    expect(specFromForm(base({ agentMode: "any" })).agents).toBeNull();
    expect(specFromForm(base({ agentMode: "anyAi" })).agents).toEqual([]);
    expect(specFromForm(base({ agentMode: "only", agents: ["codex"] })).agents).toEqual(["codex"]);
    expect(specFromForm(base({ targetKind: "all" })).target).toEqual({ kind: "all" });
  });

  it("변경 없는 차례 한도: 빈 칸은 보지 않음, 숫자는 그대로, 범위 밖은 막는다", () => {
    expect(specFromForm(base({})).stall_limit).toBeNull();
    expect(specFromForm(base({ stallLimit: " 3 " })).stall_limit).toBe(3);
    expect(ruleFormError(base({ stallLimit: "3" }))).toBeNull();
    expect(ruleFormError(base({ stallLimit: "0" }))).toBe("automation.error.stallLimit");
    expect(ruleFormError(base({ stallLimit: "21" }))).toBe("automation.error.stallLimit");
    expect(ruleFormError(base({ stallLimit: "2.5" }))).toBe("automation.error.stallLimit");
  });

  it("끝낼 시각: 로컬 시각으로 오가고, 지난 시각·못 읽는 값은 막는다", () => {
    const later = new Date(2026, 11, 4, 7, 0).getTime();
    const form = base({ endAt: toLocalInputValue(later) });
    expect(specFromForm(form).end_at_ms).toBe(later);
    expect(ruleFormError(form, later - 60_000)).toBeNull();
    expect(ruleFormError(form, later)).toBe("automation.error.endPast");
    expect(ruleFormError(base({ endAt: "not a time" }), NOW)).toBe("automation.error.endAt");
    expect(specFromForm(base({ endAt: "" })).end_at_ms).toBeNull();
    const rule: AutomationRule = {
      rule_id: "r-3",
      spec: specFromForm(form),
      status: "active",
      created_at_ms: 1,
      updated_at_ms: 2,
      ended_reason: null,
      targets: [],
    };
    expect(formFromRule(rule, liveTerminals(tabs, panes), NOW).endAt).toBe(toLocalInputValue(later));
  });

  it.each([
    "2027-11-07T01:30:00-05:00", // 뉴욕에서 서머타임 종료 후 두 번째 01:30
    "2027-11-08T12:30:00.456-05:00",
  ])("AI 규칙 이름만 바꾸면 기존 종료 시각을 그대로 저장한다 (%s)", iso => {
    const end = Date.parse(iso);
    const now = end - 30 * 60_000;
    const spec = specFromForm(base({ textMode: "ai", goal: "테스트 결과 요약" }));
    const rule: AutomationRule = {
      rule_id: "ai", spec: { ...spec, end_at_ms: end }, status: "active",
      created_at_ms: 1, updated_at_ms: 2, ended_reason: null, targets: [],
    };
    const form = formFromRule(rule, liveTerminals(tabs, panes), now);
    form.name = "새 이름";
    expect(specFromForm(form).end_at_ms).toBe(end);
    expect(ruleFormError(form, now)).toBeNull();
    expect(ruleFormError(form, end)).toBe("automation.error.endPast");
    const changed = Date.parse("2027-11-10T12:00:00-05:00");
    expect(specFromForm({ ...form, endAt: toLocalInputValue(changed) }).end_at_ms).toBe(changed);
    expect(specFromForm({ ...form, endAt: "" }).end_at_ms).toBeNull();
  });

  it("'아침 7시'는 지금 뒤에 처음 오는 7시 정각이다", () => {
    expect(nextLocalHour(new Date(2026, 11, 3, 23, 30).getTime(), 7)).toBe(new Date(2026, 11, 4, 7, 0).getTime());
    expect(nextLocalHour(new Date(2026, 11, 3, 6, 15).getTime(), 7)).toBe(new Date(2026, 11, 3, 7, 0).getTime());
    expect(nextLocalHour(new Date(2026, 11, 3, 7, 0).getTime(), 7)).toBe(new Date(2026, 11, 4, 7, 0).getTime());
  });

  it("폼 검증: CLI를 고르지 않은 '이 CLI만'·숫자가 아닌 간격·자기 발동", () => {
    expect(ruleFormError(base({}))).toBeNull();
    expect(ruleFormError(base({ agentMode: "only", agents: [] }))).toBe("automation.error.agents");
    expect(ruleFormError(base({ idleValue: "abc" }))).toBe("automation.error.quiet");
    expect(ruleFormError(base({ idleValue: "" }))).toBe("automation.error.quiet");
    expect(ruleFormError(base({ trigger: "output", phrase: "continue" }))).toBe("automation.error.selfTrigger");
    expect(ruleFormError(base({ sessionIds: [] }))).toBe("automation.error.targets");
    expect(ruleFormError(base({ maxFires: "0" }))).toBe("automation.error.maxFires");
  });

  it("보낼 텍스트에 탭 같은 터미널 제어 문자가 있으면 저장 전에 막는다 — CR/LF는 그대로", () => {
    // 저장 검사는 길이와 NUL만 본다. 데몬은 보내는 때에만 거절하므로(inject.rs), 그대로 저장하면 규칙이 매회 실패한다.
    for (const control of ["\t", "\u0003", "\u001b", "\u007f"]) {
      expect(ruleFormError(base({ text: `echo a${control}b` })), JSON.stringify(control)).toBe("automation.error.onceControl");
      expect(ruleFormError(base({ textMode: "steps", steps: [`echo a${control}b`, "echo next"] })), `단계 ${JSON.stringify(control)}`)
        .toBe("automation.error.onceControl");
    }
    expect(ruleFormError(base({ text: "echo 한글\r\necho next" }))).toBeNull();
    expect(ruleFormError(base({ textMode: "steps", steps: ["echo\ra", "echo\nb"] }))).toBeNull();
  });
});

describe("formHasDraft", () => {
  const blank = defaultForm(null, NOW);
  const written = (patch: Partial<AutomationFormState>): boolean => formHasDraft({ ...blank, ...patch });

  it("기본값만 있는 폼은 초안이 아니고, 쓴 글이 하나라도 있으면 초안이다", () => {
    expect(formHasDraft(blank)).toBe(false);
    expect(written({ trigger: "every", everyValue: "3", maxFires: "20", submit: false })).toBe(false);
    expect(written({ text: " \n " })).toBe(false);
    expect(written({ text: "continue" })).toBe(true);
    expect(written({ goal: "Finish the tests" })).toBe(true);
    expect(written({ steps: ["", "run tests"] })).toBe(true);
    expect(written({ phrase: "Tests passed" })).toBe(true);
    expect(written({ name: "nudge" })).toBe(true);
    expect(written({ stopPhrase: "ALL DONE" })).toBe(true);
  });

  it("고치던 규칙은 바꾼 것이 없어도(Enter만 보내는 규칙) 초안이다", () => {
    const enterOnly: AutomationRule = {
      rule_id: "r-1",
      spec: { name: "", target: { kind: "sessions", session_ids: ["sess-a"] }, trigger: { kind: "agent_done" }, text: "", submit: true, pause_on_user_input: true },
      status: "active",
      created_at_ms: 1,
      updated_at_ms: 1,
      ended_reason: null,
      targets: [],
    };
    expect(formHasDraft(formFromRule(enterOnly, [], NOW))).toBe(true);
  });
});

describe("formFromRule", () => {
  it("규칙 → 폼 → 규칙이 같은 정의로 돌아오고, 끝난 터미널은 대상에서 빠진다", () => {
    const live = liveTerminals(tabs, panes);
    const rule: AutomationRule = {
      rule_id: "r-1",
      spec: {
        name: "loop",
        target: { kind: "sessions", session_ids: ["sess-a", "sess-gone"] },
        agents: ["claude"],
        trigger: { kind: "every", interval_ms: 1_800_000 },
        text: "continue",
        submit: true,
        stop_phrase: "ALL DONE",
        max_fires: 5,
        pause_on_user_input: false,
        resume_after_input_ms: 300_000,
      },
      status: "ended",
      created_at_ms: 1,
      updated_at_ms: 2,
      ended_reason: "sessions-exited",
      targets: [],
    };
    const form = formFromRule(rule, live, NOW);
    expect(form.editingRuleId).toBe("r-1");
    expect(form.sessionIds).toEqual(["sess-a"]);
    expect(form.everyValue).toBe("30");
    expect(form.everyUnit).toBe("m");
    expect(form.agentMode).toBe("only");
    expect(specFromForm(form)).toEqual({
      ...rule.spec,
      steps: null,
      writer: null,
      stall_limit: null,
      end_at_ms: null,
      protected: false,
      full_access: false,
      target: { kind: "sessions", session_ids: ["sess-a"] },
    });
  });

  it("이어서 열린 터미널이 있으면 끝난 대상 자리에서 대신 고르고 그 수를 기억한다", () => {
    const live = liveTerminals(tabs, panes);
    const rule: AutomationRule = {
      rule_id: "r-1",
      spec: { name: "loop", target: { kind: "sessions", session_ids: ["sess-b", "sess-gone-1", "sess-gone-2"] },
        agents: [], trigger: { kind: "idle", quiet_ms: 10_000 }, text: "", writer: { goal: "계속" },
        submit: true, stop_phrase: null, max_fires: null, pause_on_user_input: true },
      status: "ended", created_at_ms: 1, updated_at_ms: 2, ended_reason: "daemon-restart", targets: [],
    };
    expect(formFromRule(rule, live, NOW).sessionIds).toEqual([]);
    expect(formFromRule(rule, live, NOW)).not.toHaveProperty("resumedSessionIds");
    // sess-gone-2가 이어받은 터미널은 살아 있지 않다 — 그 대상은 빠진다.
    const resumedLive = [...live, { ...live[0], sessionId: "sess-a2" }];
    const substitutes = new Map([["sess-b", "sess-a2"], ["sess-gone-1", "sess-d"], ["sess-gone-2", "sess-closed"]]);
    const form = formFromRule(rule, resumedLive, NOW, substitutes);
    expect(form.sessionIds).toEqual(["sess-a2", "sess-d"]);
    expect(form.resumedSessionIds).toEqual(["sess-a2", "sess-d"]);
    // 아직 살아 있는 대상은 바꾸지 않는다.
    const stillLive = { ...rule, spec: { ...rule.spec, target: { kind: "sessions" as const, session_ids: ["sess-a", "sess-b"] } } };
    expect(formFromRule(stillLive, resumedLive, NOW, new Map([["sess-a", "sess-x"], ["sess-b", "sess-a2"]])).sessionIds)
      .toEqual(["sess-a", "sess-a2"]);
  });

  it("AI가 작성: 목표만 실어 보내고(텍스트·단계는 비운다), 규칙에서 다시 열면 그 방식·목표로 돌아온다", () => {
    const live = liveTerminals(tabs, panes);
    const form: AutomationFormState = {
      ...defaultForm(null, NOW),
      sessionIds: ["sess-a"],
      text: "leftover",
      steps: ["old step"],
      textMode: "ai",
      goal: "Ship the importer\nwith tests",
    };
    const spec = specFromForm(form);
    expect(spec.writer).toEqual({ goal: "Ship the importer\nwith tests", suggest_commits: true });
    expect(specFromForm({ ...form, submit: false }).writer?.suggest_commits).toBeUndefined();
    expect(specFromForm({ ...form, trigger: "manual_context" }).writer?.suggest_commits).toBeUndefined();
    expect(specFromForm({ ...form, suggestCommits: false }).writer?.suggest_commits).toBeUndefined();
    expect(spec.text).toBe("");
    expect(spec.steps).toBeNull();
    expect(ruleFormError(form, NOW)).toBeNull();
    expect(ruleFormError({ ...form, goal: "   " }, NOW)).toBe("automation.error.goal");
    // AI가 쓰면 텍스트가 비어 있어도 Enter를 끌 수 있다(보낼 글은 AI가 정한다).
    expect(ruleFormError({ ...form, submit: false }, NOW)).toBeNull();

    const rule: AutomationRule = {
      rule_id: "r-ai",
      spec,
      status: "active",
      created_at_ms: 1,
      updated_at_ms: 1,
      ended_reason: null,
      targets: [],
    };
    const reopened = formFromRule(rule, live, NOW);
    expect(reopened.textMode).toBe("ai");
    const delegated = { ...reopened, fullAccess: true };
    const delegatedSpec = specFromForm(delegated);
    expect(delegatedSpec.writer?.delegate_commits).toBe(true);
    expect(specFromForm(formFromRule({ ...rule, spec: delegatedSpec }, live, NOW))).toEqual(delegatedSpec);
    expect(specFromForm({ ...delegated, fullAccess: false }).writer?.delegate_commits).toBeUndefined();
    expect(specFromForm({ ...delegated, submit: false }).writer?.delegate_commits).toBe(true);
    const disabled = specFromForm({ ...delegated, suggestCommits: false });
    expect(disabled.writer?.delegate_commits).toBeUndefined();
    expect(disabled.writer?.suggest_commits).toBe(false);
    expect(formFromRule({ ...rule, spec: disabled }, live, NOW).suggestCommits).toBe(false);
    expect(specFromForm({ ...delegated, trigger: "manual_context" }).writer?.delegate_commits).toBeUndefined();
    for (const writer of [{ goal: form.goal }, { goal: form.goal, suggest_commits: true, delegate_commits: false }]) {
      const old = formFromRule({ ...rule, spec: { ...delegatedSpec, submit: false, writer } }, live, NOW);
      expect(specFromForm(old).writer).toEqual(delegatedSpec.writer);
    }
    const legacy = formFromRule({ ...rule, spec: { ...spec, writer: { goal: form.goal } } }, live, NOW);
    expect(legacy.suggestCommits).toBe(false);
    expect(specFromForm(legacy).writer).toEqual({ goal: form.goal });
    expect(reopened.goal).toBe("Ship the importer\nwith tests");
    expect(specFromForm(reopened)).toEqual(spec);
    const continuous = specFromForm({ ...reopened, continuous: true, maxFires: "20" });
    expect(continuous.max_fires).toBeNull();
    expect(continuous.writer).toEqual({ goal: form.goal, continuous: true, suggest_commits: true });
    expect(specFromForm(formFromRule({ ...rule, spec: continuous }, live, NOW))).toEqual(continuous);
    // 다른 방식으로 바꾸면 목표는 싣지 않는다.
    expect(specFromForm({ ...reopened, textMode: "same", text: "continue" }).writer).toBeNull();
  });

  it("차례대로 보내기: 빈 칸은 빼고 단계 목록으로 오가며, 텍스트 칸은 비운다", () => {
    const live = liveTerminals(tabs, panes);
    const base = (patch: Partial<AutomationFormState>): AutomationFormState => ({
      ...defaultForm(null, NOW),
      sessionIds: ["sess-a"],
      text: "continue",
      ...patch,
    });
    const form = base({ textMode: "steps", steps: ["Implement the parser", "  ", "Write tests"], text: "leftover" });
    const spec = specFromForm(form);
    expect(spec.steps).toEqual(["Implement the parser", "Write tests"]);
    expect(spec.text).toBe("");
    expect(ruleFormError(form)).toBeNull();
    const rule: AutomationRule = {
      rule_id: "r-2",
      spec,
      status: "active",
      created_at_ms: 1,
      updated_at_ms: 2,
      ended_reason: null,
      targets: [],
    };
    const back = formFromRule(rule, live, NOW);
    expect(back.textMode).toBe("steps");
    expect(back.steps).toEqual(["Implement the parser", "Write tests"]);
    expect(specFromForm(back)).toEqual(spec);
    // 단계가 하나도 없으면, 또는 어느 단계에 멈춤 문구가 들어 있으면 만들지 않는다.
    expect(ruleFormError(base({ textMode: "steps", steps: ["", " "] }))).toBe("automation.error.steps");
    expect(ruleFormError(base({ textMode: "steps", steps: ["go", "print ALL DONE"], stopPhrase: "all done" }))).toBe(
      "automation.error.selfStop",
    );
    // 같은 텍스트로 돌아가면 단계는 보내지 않는다.
    expect(specFromForm(base({ textMode: "same", steps: ["a"] })).steps).toBeNull();
  });
});

describe("oncePlan", () => {
  const live = liveTerminals(tabs, panes);
  const later = toLocalInputValue(NOW + 10 * 60_000);

  it("고른 터미널(또는 지금 열린 모든 터미널)마다 한 번", () => {
    const form = { ...defaultForm(live[0], NOW), trigger: "once" as const, text: "cargo test", onceAt: later };
    const plan = oncePlan(form, live, NOW);
    expect(plan).toMatchObject({ sessionIds: ["sess-a"], command: "cargo test" });
    const all = oncePlan({ ...form, targetKind: "all" }, live, NOW);
    expect("error" in all ? all.error : all.sessionIds).toEqual(["sess-a", "sess-d"]);
    expect(oncePlan({ ...form, sessionIds: ["sess-a", "sess-a"] }, live, NOW)).toEqual(plan);
  });

  it("지난 시각·빈 텍스트·대상 없음은 요청하지 않는다", () => {
    const form = { ...defaultForm(live[0], NOW), trigger: "once" as const, text: "ls", onceAt: later };
    expect(oncePlan({ ...form, onceAt: toLocalInputValue(NOW - 60_000) }, live, NOW)).toEqual({
      error: "automation.error.past",
    });
    expect(oncePlan({ ...form, text: "  " }, live, NOW)).toEqual({ error: "automation.error.onceText" });
    expect(oncePlan({ ...form, sessionIds: ["sess-b"] }, live, NOW)).toEqual({ error: "automation.error.targets" });
  });
});

describe("terminalLabels", () => {
  const terminal = (sessionId: string, tabId: string, title: string): LiveTerminal => ({
    leafId: `leaf-${sessionId}`,
    sessionId,
    tabId,
    tabName: tabId === "t1" ? "api" : "web",
    title,
    agent: null,
    cwd: null,
  });

  it("겹치지 않으면 제목만, 다른 탭과 겹치면 탭 이름, 같은 탭 안에서도 겹치면 순번", () => {
    const labels = terminalLabels([
      terminal("s1", "t1", "zsh"),
      terminal("s2", "t1", "claude"),
      terminal("s3", "t1", "claude"),
      terminal("s4", "t2", "claude"),
    ]);
    expect(Object.fromEntries(labels)).toEqual({
      s1: "zsh",
      s2: "api · claude #1",
      s3: "api · claude #2",
      s4: "web · claude",
    });
  });

  it("이름이 같은 두 탭에서 제목이 겹쳐도 서로 다른 이름이 된다 — 예전에는 둘 다 'api · claude'였다", () => {
    const sameName = (sessionId: string, tabId: string): LiveTerminal => ({ ...terminal(sessionId, tabId, "claude"), tabName: "api" });
    const labels = terminalLabels([sameName("s1", "t1"), sameName("s2", "t3"), terminal("s3", "t2", "claude")]);
    expect(Object.fromEntries(labels)).toEqual({
      s1: "api · claude #1",
      s2: "api · claude #2",
      s3: "web · claude",
    });
  });
});

describe("withAgentGuard — 맨 셸에 보내지 않게", () => {
  const live = [
    { leafId: "a", sessionId: "sess-a", tabId: "t", tabName: "api", title: "claude", agent: "claude", cwd: null },
    { leafId: "b", sessionId: "sess-b", tabId: "t", tabName: "api", title: "zsh", agent: null, cwd: null },
  ] satisfies LiveTerminal[];
  const shellForm = (): AutomationFormState => defaultForm(live[1], NOW);

  it("새 규칙에 AI CLI 터미널을 더하거나 모든 터미널로 바꾸면 'AI CLI가 돌 때만'으로 둔다", () => {
    const before = shellForm();
    expect(before.agentMode).toBe("any");
    expect(withAgentGuard(before, { ...before, sessionIds: ["sess-b", "sess-a"] }, live).agentMode).toBe("anyAi");
    expect(withAgentGuard(before, { ...before, targetKind: "all" }, live).agentMode).toBe("anyAi");
  });

  it("맨 셸만 고르거나, 이미 고른 값·고치는 규칙·이미 있던 대상은 그대로 둔다", () => {
    const before = shellForm();
    const noAi = { ...before, sessionIds: [], targetKind: "sessions" as const };
    expect(withAgentGuard(noAi, { ...noAi, sessionIds: ["sess-b"] }, live).agentMode).toBe("any");
    expect(withAgentGuard(before, { ...before, sessionIds: ["sess-b", "sess-a"], agentMode: "only", agents: ["codex"] }, live).agentMode).toBe("only");
    const editing = { ...before, editingRuleId: "r-1" };
    expect(withAgentGuard(editing, { ...editing, sessionIds: ["sess-b", "sess-a"] }, live).agentMode).toBe("any");
    // 사람이 AI CLI 터미널을 둔 채 "가리지 않음"으로 바꿨다면 다른 대상을 빼도 되돌리지 않는다.
    const chosen = { ...before, sessionIds: ["sess-a", "sess-b"] };
    expect(withAgentGuard(chosen, { ...chosen, sessionIds: ["sess-a"] }, live).agentMode).toBe("any");
    const all = { ...before, targetKind: "all" as const };
    expect(withAgentGuard(all, { ...all, name: "x" }, live).agentMode).toBe("any");
  });
});


describe("보호 모드", () => {
  it("새 규칙은 꺼져 있고, 사용자가 켠 값과 값이 없는 기존 규칙을 구분해 읽는다", () => {
    const [claude] = liveTerminals(tabs, panes);
    const form = defaultForm(claude, NOW);
    expect(form.protected).toBe(false);
    expect(specFromForm(form).protected).toBe(false);
    expect(specFromForm({ ...form, protected: true }).protected).toBe(true);

    const spec = { ...specFromForm(form), protected: false };
    const stored = {
      rule_id: "protected-rule",
      spec,
      status: "active",
      created_at_ms: 0,
      updated_at_ms: 0,
      ended_reason: null,
      targets: [],
    } as AutomationRule;
    expect(formFromRule(stored, liveTerminals(tabs, panes), NOW).protected).toBe(false);
    const legacy = { ...stored, spec: { ...spec, protected: undefined } };
    expect(formFromRule(legacy, liveTerminals(tabs, panes), NOW).protected).toBe(false);
  });

  it("FULL ACCESS는 새 규칙에서 꺼져 있고, '전송 전 검토'와는 함께 보내지 않는다", () => {
    const live = liveTerminals(tabs, panes);
    const form = defaultForm(live[0], NOW);
    expect(form.fullAccess).toBe(false);
    expect(specFullAccess(specFromForm(form))).toBe(false);
    expect(specFullAccess(specFromForm({ ...form, fullAccess: true }))).toBe(true);
    expect(specFromForm({ ...form, fullAccess: true, submit: false }).submit).toBe(true);
    expect(specFromForm({ ...form, fullAccess: false, submit: false }).submit).toBe(false);

    // "전송 전 검토"(manual context)는 사람이 지시를 넣는 규칙 — 데몬이 조합을 거절하므로 보내지 않는다.
    const manual = specFromForm({ ...form, fullAccess: true, trigger: "manual_context", textMode: "ai", goal: "Check" });
    expect("full_access" in manual).toBe(false);

    // 저장된 규칙의 full_access가 폼과 다시 만든 정의를 정한다(왕복).
    const stored = {
      rule_id: "full-access-rule",
      spec: withFullAccess(specFromForm({ ...form, fullAccess: true }), true),
      status: "active",
      created_at_ms: 0,
      updated_at_ms: 0,
      ended_reason: null,
      targets: [],
    } as AutomationRule;
    const back = formFromRule(stored, live, NOW);
    expect(back.fullAccess).toBe(true);
    expect(formFromRule({ ...stored, spec: { ...stored.spec, submit: false } }, live, NOW).submit).toBe(true);
    expect(specFullAccess(specFromForm(back))).toBe(true);
  });
});

it("round-trips manual context without permitting direct terminal delivery", () => {
  const form = defaultForm(null, NOW);
  const spec = specFromForm({ ...form, targetKind: "all", trigger: "manual_context", textMode: "ai", goal: "Check", protected: false });
  expect(spec.protected).toBe(true);
  expect(spec.trigger.kind).toBe("manual_context");
  const rule: AutomationRule = { rule_id: "review", status: "active", targets: [], created_at_ms: NOW, updated_at_ms: NOW, spec };
  const restored = formFromRule(rule, [], NOW);
  expect(restored.trigger).toBe("manual_context");
  expect(restored.protected).toBe(true);
  expect(specFromForm(restored).trigger).toEqual(spec.trigger);
});
