/**
 * 목록을 다시 읽어도 달라지지 않은 기록은 이전 객체를 그대로 쓴다. 데몬은 기록을 최신부터 싣고 새 항목은
 * 앞에 쌓이므로, 항목 하나가 늘 때마다 기록 전체를 지문(JSON 문자열)으로 다시 만들지 않는다 — 도는 규칙은
 * 폴맅·이벤트 조회마다 기록을 늘려서, 그때마다 1,000건을 세 번(이전·새 기록·놓친 항목 검색) 문자열로 만들었다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useNotificationStore } from "../notifications/notificationStore";
import { maskEntry } from "./auditMask";
import { pollAutomation, startAutomationSync, useAutomationStore } from "./automationStore";

const T = 1_800_000_000_000;
const HISTORY = 1_000;

function entry(index: number, patch: Partial<AutomationChangedPayload> = {}): AutomationChangedPayload {
  return {
    rule_id: "r-1", session_id: `sess-${index % 4}`, event_id: `e-${index}`, change: "fired", at_ms: T + index,
    name: "driver", text: "step text", ...patch,
  };
}

const base = (): AutomationChangedPayload[] => Array.from({ length: HISTORY }, (_value, index) => entry(index));

const AUDIT = { trigger: "manual", submit: false, proposal_id: "p-1" };

/** 이벤트 ID가 없는 이전 데몬의 항목. */
function withoutEventId({ event_id: _event_id, ...item }: AutomationChangedPayload): AutomationChangedPayload {
  return item;
}

/** 데몬과 같은 모양 — 새 항목(오래된 것부터 적는다)이 최신 먼저 앞에 쌓이고 페이지는 HISTORY건까지. */
function prepended(history: AutomationChangedPayload[], ...added: AutomationChangedPayload[]): AutomationChangedPayload[] {
  return [...added.reverse(), ...history].slice(0, HISTORY);
}

/** 응답은 매번 새로 파싱된 객체다. */
const response = (history: AutomationChangedPayload[]): AutomationListResult => JSON.parse(JSON.stringify({ rules: [], history }));

/** 이 파일에서는 살아 있는 이벤트를 보내지 않는다 — 구독만 되면 된다. */
function client(read: () => AutomationListResult) {
  return {
    automationList: async () => read(),
    events: { subscribe: () => ({ dispose: () => undefined }) },
  } as unknown as Parameters<typeof startAutomationSync>[0];
}

async function settle(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

/** 일하는 동안 앱이 JSON.stringify를 부른 횟수 — 시간이 아니라 횟수로 재서 기기·부하에 따라 흔들리지 않는다. */
async function stringifyCalls(work: () => unknown | Promise<unknown>): Promise<number> {
  const spy = vi.spyOn(JSON, "stringify");
  try {
    await work();
    // finally에서 return하면 work가 던진 예외가 삼켜진다 — 세는 일만 하다가 실패를 놓친다.
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

const history = () => useAutomationStore.getState().history;

afterEach(() => {
  useAutomationStore.setState({ rules: [], reviewSyncRequired: false, reviewRequests: [], fieldMutations: [],
    regenerations: [], pauseFailures: new Map(), providerPaused: false, providerRevision: null, history: [],
    loaded: false, unsupported: false, error: null });
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null });
  vi.restoreAllMocks();
});

describe("다시 읽은 기록의 객체 재사용", () => {
  it("앞에 쌓인 새 기록 때문에 기록 전체를 지문으로 다시 만들지 않는다", async () => {
    let next = response(base());
    const daemon = client(() => next);
    await useAutomationStore.getState().refresh(daemon);
    const before = history();

    next = response(prepended(before, entry(HISTORY, { change: "failed", reason_code: "ai-error" })));
    const calls = await stringifyCalls(() => useAutomationStore.getState().refresh(daemon));

    expect(calls).toBeLessThan(HISTORY / 10);
  });

  it("바뀌지 않은 항목은 이전 객체 그대로, 앞에 쌓인 항목만 새 객체다", async () => {
    let next = response(base());
    const daemon = client(() => next);
    await useAutomationStore.getState().refresh(daemon);
    const before = history();
    expect(before).toHaveLength(HISTORY);

    const added = [entry(HISTORY), entry(HISTORY + 1, { change: "paused", reason_code: "cli-draft", session_id: null })];
    next = response(prepended(before, ...added));
    await useAutomationStore.getState().refresh(daemon);
    const after = history();

    expect(after).not.toBe(before);
    expect(after).toHaveLength(HISTORY);
    expect(after[0]?.event_id).toBe("e-1001");
    expect(after[1]?.event_id).toBe("e-1000");
    // 제일 오래된 항목 두 개는 자리를 내준다.
    expect(after.slice(2).every((item, index) => item === before[index])).toBe(true);
    expect(after.slice(0, 2).some(item => before.includes(item))).toBe(false);
  });

  it("내용이 그대로인 읽기는 기록 배열과 문자열을 건드리지 않는다", async () => {
    let next = response(base());
    const daemon = client(() => next);
    await useAutomationStore.getState().refresh(daemon);
    const before = history();

    next = response(before);
    const calls = await stringifyCalls(() => useAutomationStore.getState().refresh(daemon));

    expect(history()).toBe(before);
    expect(calls).toBeLessThan(HISTORY / 10);
  });

  it("audit가 달려 있는 항목도 같은 내용이면 이전 객체를 쓴다", async () => {
    const audited = base().map((item, index) => index % 200 === 0 ? { ...item, audit: { ...AUDIT, feedback: "wrong_context" as const } } : item);
    let next = response(audited);
    const daemon = client(() => next);
    await useAutomationStore.getState().refresh(daemon);
    const before = history();

    next = response(prepended(before, entry(HISTORY)));
    const calls = await stringifyCalls(() => useAutomationStore.getState().refresh(daemon));
    const after = history();

    expect(after.slice(1).every((item, index) => item === before[index])).toBe(true);
    // audit가 있는 항목 다섯 개만 서로 비교한다(항목당 두 번). 이전 첫 항목(audit 있음)의 자리를 찾을 때 두 번 더.
    expect(calls).toBeLessThanOrEqual(5 * 2 + 2);
  });

  it("앞에 쌓인 새 항목도 느린 경로와 같이 가린다", async () => {
    let next = response(base());
    const daemon = client(() => next);
    await useAutomationStore.getState().refresh(daemon);

    // AI가 거절한 초안의 본문과, 열쇠 값이 든 진단.
    const secret = { text: "sk-live-123", detail: "sk-live-123" };
    const sensitive = entry(HISTORY, { reason_code: "ai-sensitive", ...secret });
    const leaked = entry(HISTORY + 1, { reason_code: "ai-error", detail: "invalid api key provided for this organization sk-live-123" });
    next = response(prepended(history(), sensitive, leaked));
    await useAutomationStore.getState().refresh(daemon);

    // 느린 경로가 쓰는 것과 같은 가림이다. 최신(leaked)이 먼저다.
    expect(history().slice(0, 2)).toEqual([maskEntry(leaked), maskEntry(sensitive)]);
    expect(history()[0]?.detail).toBe("[redacted]");
    expect(history()[1]).toMatchObject({ event_id: "e-1000", text: null, detail: null });
  });
});

describe("자리가 어긋난 기록은 내용으로 찾는다", () => {
  it("audit가 달리는 등 가운데 항목이 바뀌면 그 항목만 새 객체다", async () => {
    let next = response(base());
    const daemon = client(() => next);
    await useAutomationStore.getState().refresh(daemon);
    const before = history();

    const changed = 500;
    next = response([entry(HISTORY), ...before.map((item, index) => index === changed ? { ...item, audit: { ...AUDIT, feedback: "unsafe" as const } } : item)].slice(0, HISTORY));
    await useAutomationStore.getState().refresh(daemon);
    const after = history();

    expect(after[0]?.event_id).toBe("e-1000");
    expect(after[changed + 1]).toMatchObject({ event_id: `e-${changed}`, audit: { feedback: "unsafe" } });
    expect(after[changed + 1]).not.toBe(before[changed]);
    expect(after.every((item, index) => index === 0 || index === changed + 1 || item === before[index - 1])).toBe(true);
  });

  it("앞쪽에서 빠진 항목이 있으면 나머지를 내용으로 찾아 그대로 쓰고, 새 항목은 가린다", async () => {
    let next = response(base());
    const daemon = client(() => next);
    await useAutomationStore.getState().refresh(daemon);
    const before = history();

    const secret = entry(HISTORY, { change: "failed", reason_code: "ai-sensitive", text: "sk-live-123", detail: "sk-live-123" });
    next = response([secret, ...before.slice(3)]);
    await useAutomationStore.getState().refresh(daemon);

    expect(history()[0]).toMatchObject({ event_id: "e-1000", text: null, detail: null });
    expect(history().slice(1).every((item, index) => item === before[index + 3])).toBe(true);
  });

  it("규칙이 작아져 응답에 들어온 더 오래된 항목은 새 객체다", async () => {
    const short = base().slice(0, 5);
    let next = response(short);
    const daemon = client(() => next);
    await useAutomationStore.getState().refresh(daemon);
    const before = history();

    // 응답 한 프레임의 자리가 늘어 맨 뒤에 오래된 항목 두 개가 더 실린다.
    next = response([...prepended(before, entry(HISTORY)), entry(-2, { change: "held", reason_code: "cooldown" }), entry(-1)]);
    await useAutomationStore.getState().refresh(daemon);

    expect(history()).toHaveLength(8);
    expect(history().slice(1, 6).every((item, index) => item === before[index])).toBe(true);
    expect(history().slice(6).map(item => item.event_id)).toEqual(["e--2", "e--1"]);
    expect(history().slice(6).some(item => before.includes(item))).toBe(false);
  });

  it("이벤트 ID가 없는 이전 데몬의 기록도 같은 내용이면 이전 객체를 쓴다", async () => {
    const legacy = base().map(withoutEventId);
    let next = response(legacy);
    const daemon = client(() => next);
    await useAutomationStore.getState().refresh(daemon);
    const before = history();

    next = response(legacy);
    await useAutomationStore.getState().refresh(daemon);
    expect(history()).toBe(before);

    next = response(prepended(before, withoutEventId(entry(HISTORY))));
    await useAutomationStore.getState().refresh(daemon);
    expect(history().slice(1).every((item, index) => item === before[index])).toBe(true);
  });
});

describe("놓친 기록 알림", () => {
  it("이벤트로 오지 않은 새 기록은 한 번만 알리고, 찾을 때 기록 전체를 다시 만들지 않는다", async () => {
    let next = response(base());
    const daemon = client(() => next);
    const stop = startAutomationSync(daemon);
    try {
      await settle();
      expect(useNotificationStore.getState().items).toHaveLength(0);

      next = response(prepended(history(), entry(HISTORY, { change: "paused", reason_code: "ai-budget", session_id: null })));
      const calls = await stringifyCalls(async () => {
        pollAutomation(daemon);
        await settle();
      });
      expect(useNotificationStore.getState().items.map(item => item.id)).toEqual([`automation:e-${HISTORY}`]);
      expect(calls).toBeLessThan(HISTORY / 10);

      next = response(history());
      const again = await stringifyCalls(async () => {
        pollAutomation(daemon);
        await settle();
      });
      expect(useNotificationStore.getState().items).toHaveLength(1);
      expect(again).toBeLessThan(HISTORY / 10);
    } finally {
      stop();
    }
  });

  it("이벤트로 오지 않은 채 가운데 낀 새 기록도 알린다", async () => {
    let next = response(base());
    const daemon = client(() => next);
    const stop = startAutomationSync(daemon);
    try {
      await settle();

      const late = entry(HISTORY + 7, { change: "failed", reason_code: "ai-error", at_ms: T + 7 });
      next = response([history()[0] as AutomationChangedPayload, late, ...history().slice(1, -1)]);
      pollAutomation(daemon);
      await settle();

      expect(useNotificationStore.getState().items.map(item => item.id)).toEqual([`automation:e-${HISTORY + 7}`]);
    } finally {
      stop();
    }
  });
});

describe("stringifyCalls", () => {
  it("세는 도중의 실패를 삼키지 않는다", async () => {
    // finally에서 return하면 work가 던진 예외가 삼켜진다 — 개수만 보는 시험은 refresh가 죽어도 통과한다.
    await expect(stringifyCalls(() => { throw new Error("boom"); })).rejects.toThrow("boom");
  });
});
