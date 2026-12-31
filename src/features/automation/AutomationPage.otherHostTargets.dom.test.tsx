/**
 * 자동 입력의 대상 선택과 전송 — 다른 호스트의 터미널이 섞여 있을 때와, 만드는 도중에 고른 터미널이 끝날 때
 * (happy-dom, *.dom.test.tsx).
 *
 * 규칙과 예약은 이 컴퓨터의 데몬이 친다. 다른 호스트에서 연 터미널을 대상으로 보내면 데몬은 모르는 세션이라
 * "종료된 터미널"로 규칙 전체를 거절하고(같이 고른 이 컴퓨터의 터미널도 받지 못한다), "모든 터미널"은 말없이
 * 그 터미널을 뺀다. 그래서 대상 목록에 올리지 않고, 빠진 수를 알린다.
 *
 * 이름과 순번은 대상이 아닌 터미널까지 세어 붙인다 — 알림·토스트가 같은 터미널을 부르는 이름과 같아야 하고,
 * 탭에 놓인 순서대로 센 순번이어야 화면에서 그 터미널을 찾는다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { RpcClientError, type DaemonEvent } from "../daemon/client";
import { useNotificationStore } from "../notifications/notificationStore";
import { resetTerminalNamesForTests } from "../notifications/terminalNames";
import { useScheduleStore } from "../schedule/scheduleStore";
import { makeLeaf, type SplitNode } from "../terminal/splitTree";
import { liveTerminals, targetTerminals } from "./automationForm";
import { startAutomationSync, useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

let root: Root | null = null;
let container: HTMLElement | null = null;

const claude = { agent: "claude", pid: 1, detected_at_ms: 1, session_id: null, session_name: null, session_source: null,
  session_status: null } as unknown as NonNullable<PaneMeta["agent"]>;

function pane(leafId: string, overrides: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`, title: "zsh", terminalTitle: null,
    cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null, ...overrides,
  } as PaneMeta;
}

/** 한 탭에 a·b·c 세 터미널. `otherHost`에 든 pane은 다른 호스트(h-2)에서 열렸다. */
function seed(focus: string, otherHost: readonly string[] = ["c"]): void {
  const host = (leafId: string) => otherHost.includes(leafId) ? { hostId: "h-2" } : {};
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: {
        kind: "split", id: "split-1", axis: "row", ratio: 0.5,
        first: { kind: "split", id: "split-2", axis: "column", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") },
        second: makeLeaf("c", "view-c"),
      },
    }],
    panes: {
      a: pane("a", { terminalTitle: "claude a", agent: claude, ...host("a") }),
      b: pane("b", { terminalTitle: "zsh b", ...host("b") }),
      c: pane("c", { terminalTitle: "claude c", agent: claude, ...host("c") }),
    },
    page: "automation", homeDir: null, automationLeafId: focus, modal: null, toast: null,
  });
}

/**
 * 이 컴퓨터의 데몬 흉내 — 자기 세션(`known`)만 안다. 모르는 세션이 든 규칙은 데몬의 `check_targets`처럼
 * 통째로 거절하고, 모르는 세션의 예약도 거절한다. `hold`를 걸면 규칙 목록 응답을 붙잡는다.
 */
function localDaemon(known: readonly string[], saved: AutomationRule[] = []) {
  const live = new Set(known);
  let rules = saved;
  let listener: ((event: DaemonEvent) => void) | null = null;
  let held: Promise<void> | null = null;
  const created: AutomationSpec[] = [];
  const scheduled: string[] = [];
  const client = {
    events: { subscribe(current: (event: DaemonEvent) => void) { listener = current; return { dispose: () => undefined }; } },
    automationList: async () => { await held; return { rules, history: [] }; },
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: { base_url: "http://ai.test", model: "m", has_key: true }, supports_continuous: true }),
    automationCreate: async ({ spec }: { spec: AutomationSpec }) => {
      created.push(spec);
      const ids = spec.target.kind === "sessions" ? spec.target.session_ids : [...live];
      const unknown = ids.find((id) => !live.has(id));
      if (unknown) {
        throw new RpcClientError("INVALID_ARGUMENT", `terminal ${unknown} is not running (it may have ended)`, false,
          { reason_code: "automation_target_ended" } as never);
      }
      const saved: AutomationRule = { rule_id: `r-${rules.length + 1}`, status: "active", created_at_ms: 1, updated_at_ms: 1,
        ended_reason: null, spec, targets: ids.map((session_id) => ({ session_id, phase: "watching", fires: 0 })) };
      rules = [...rules, saved];
      return saved;
    },
    scheduleCreate: async ({ session_id }: { session_id: string }) => {
      scheduled.push(session_id);
      if (!live.has(session_id)) throw new RpcClientError("NOT_FOUND", `session ${session_id} not found`);
      return { schedule_id: `sch-${session_id}` };
    },
  } as unknown as AutomationPageClient;
  return { client, created, scheduled, live, hold(wait: Promise<void> | null) { held = wait; }, emit: (event: DaemonEvent) => listener?.(event) };
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
/** 요청과 그 뒤의 목록 조회가 끝날 때까지 기다린다. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function open(client: AutomationPageClient): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await flush();
  return container;
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el, "element to click").toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
}

function setValue(el: Element | null, value: string): void {
  expect(el, "field").toBeTruthy();
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** 대상 목록의 줄 — "이름[x]"는 고른 줄이다. */
const rows = (el: HTMLElement) => [...el.querySelectorAll(".automation-picker-item")].map((item) =>
  `${item.querySelector(".automation-picker-title")?.textContent?.trim()}${item.querySelector("input")?.checked ? "[x]" : ""}`);
const row = (el: HTMLElement, title: string) =>
  [...el.querySelectorAll(".automation-picker-item")].find((item) => item.textContent?.includes(title))?.querySelector("input");
const hints = (el: HTMLElement) => [...el.querySelectorAll(".automation-form .automation-hint, .automation-form .automation-empty")]
  .map((item) => item.textContent);
const submit = async (el: HTMLElement) => { await click(el.querySelector('button[type="submit"]')); await settle(); await settle(); };
/** 조용한 뒤 "continue"를 보내는 직접 입력 규칙. */
async function idleTextRule(el: HTMLElement): Promise<void> {
  await click(el.querySelector('input[name="automation-trigger"][value="idle"]'));
  await click([...el.querySelectorAll("button")].find((item) => item.textContent?.trim() === t("automation.form.preset.continue")));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useAutomationStore.setState({ rules: [], reviewRequests: [], history: [], loaded: false, unsupported: false, error: null, draft: null,
    providerPaused: false, providerRevision: null, ruleQuery: "", ruleStatusFilter: "all", ruleSort: "priority", terminalQuery: "", openDraft: null, listScrollTop: 0 });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  useNotificationStore.setState({ items: [], panelOpen: false });
  // 앞 시험에서 탭에서 뺀 터미널의 이름이 다음 시험에 남지 않게 한다.
  resetTerminalNamesForTests();
  vi.unstubAllGlobals();
});

it("대상이 될 터미널은 이 컴퓨터의 것뿐이다 — 이름을 세는 목록은 모든 호스트를 그대로 둔다", () => {
  seed("a");
  const { tabs, panes } = useWorkbenchStore.getState();
  // 알림은 다른 호스트의 터미널도 이름으로 부른다(NotificationBell) — 그 목록은 줄이지 않는다.
  expect(liveTerminals(tabs, panes).map((terminal) => terminal.sessionId)).toEqual(["sess-a", "sess-b", "sess-c"]);
  expect(targetTerminals(tabs, panes).map((terminal) => terminal.sessionId)).toEqual(["sess-a", "sess-b"]);
  // 다시 연결 중인 기존 선택을 남기는 것도 이 컴퓨터의 터미널만이다.
  const reconnecting = { ...panes, b: pane("b", { phase: "failed", reconnecting: true }), c: pane("c", { hostId: "h-2", phase: "failed", reconnecting: true }) };
  expect(targetTerminals(tabs, reconnecting, ["sess-b", "sess-c"]).map((terminal) => terminal.sessionId)).toEqual(["sess-a", "sess-b"]);
});

it("다른 호스트의 터미널에서 화면을 열어도 그 터미널을 고르지 않고, 목록에 올리지 않은 수를 알린다", async () => {
  seed("c");
  const el = await open(localDaemon(["sess-a", "sess-b"]).client);

  expect(rows(el)).toEqual(["claude a", "zsh b"]);
  expect(hints(el)).toContain(t("automation.form.target.otherHosts", { n: 1 }));
  // 고른 적이 없으니 "종료되어 선택에서 뺐다"는 안내도 없다.
  expect(hints(el)).not.toContain(t("automation.form.target.ended", { n: 1 }));
  // "모든 터미널"도 이 컴퓨터의 터미널만이다 — 같은 안내가 남는다.
  await click(el.querySelector('input[name="automation-target"][value="all"]'));
  expect(hints(el)).toContain(t("automation.form.target.otherHosts", { n: 1 }));
});

it("고른 터미널이 다시 연결되는 동안에도 다른 호스트의 터미널은 목록에 없다", async () => {
  seed("a");
  const el = await open(localDaemon(["sess-a", "sess-b"]).client);
  await click(row(el, "zsh b"));
  await act(async () => {
    useWorkbenchStore.setState((s) => ({ panes: { ...s.panes, b: { ...s.panes.b, phase: "failed", reconnecting: true } } }));
  });
  await flush();

  // 다시 연결 중인 선택은 해제할 수 있게 남는다 — 그 목록도 이 컴퓨터의 터미널만이다.
  expect(rows(el)).toEqual(["claude a[x]", "zsh b[x]"]);
  expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
});

it("다른 호스트의 터미널만 열려 있으면 고를 터미널이 없다고 알린다", async () => {
  seed("a", ["a", "b", "c"]);
  const el = await open(localDaemon([]).client);

  expect(rows(el)).toEqual([]);
  expect(hints(el)).toEqual(expect.arrayContaining([t("automation.form.target.none"), t("automation.form.target.otherHosts", { n: 3 })]));
});

it("다른 호스트의 터미널이 없으면 안내도 없다", async () => {
  seed("a", []);
  const el = await open(localDaemon(["sess-a", "sess-b", "sess-c"]).client);

  expect(rows(el)).toEqual(["claude a[x]", "zsh b", "claude c"]);
  expect(el.textContent).not.toContain(t("automation.form.target.otherHosts", { n: 0 }).slice(0, 8));
});

it("탭의 터미널을 모두 골라 만든 규칙은 이 컴퓨터의 세션만 보내고 거절되지 않는다", async () => {
  seed("a");
  const daemon = localDaemon(["sess-a", "sess-b"]);
  const el = await open(daemon.client);
  await click([...el.querySelectorAll(".automation-picker-head button")][0]);
  await idleTextRule(el);
  await submit(el);

  expect(daemon.created.map((spec) => spec.target)).toEqual([{ kind: "sessions", session_ids: ["sess-a", "sess-b"] }]);
  expect(useAutomationStore.getState().rules.map((rule) => rule.targets.map((target) => target.session_id))).toEqual([["sess-a", "sess-b"]]);
  expect(el.querySelector("#automation-form-error")).toBeNull();
});

it("한 번 예약은 모든 터미널이어도 다른 호스트의 세션에 보내지 않는다", async () => {
  seed("a");
  const daemon = localDaemon(["sess-a", "sess-b"]);
  const el = await open(daemon.client);
  await click(el.querySelector('input[name="automation-target"][value="all"]'));
  await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
  setValue(el.querySelector("#automation-text"), "echo hi");
  await submit(el);

  expect(daemon.scheduled).toEqual(["sess-a", "sess-b"]);
  expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.scheduled", { n: 2 }));
});

it.each(["text", "ai"] as const)("규칙을 만들기 전 조회 중에 고른 터미널이 끝나면 만들지 않았다고 알린다 (%s)", async (mode) => {
  seed("a", []);
  const daemon = localDaemon(["sess-a", "sess-b", "sess-c"]);
  const el = await open(daemon.client);
  await click(row(el, "zsh b"));
  if (mode === "ai") {
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    setValue(el.querySelector("#automation-goal"), "finish the task");
  } else await idleTextRule(el);

  let release!: () => void;
  daemon.hold(new Promise<void>((resolve) => { release = resolve; }));
  await click(el.querySelector('button[type="submit"]'));
  // 저장된 규칙을 확인하는 동안 b가 끝난다 — 화면은 그 터미널을 선택에서 뺀다.
  await act(async () => { useWorkbenchStore.setState((s) => ({ panes: { ...s.panes, b: { ...s.panes.b, phase: "exited" } } })); });
  await flush();
  daemon.live.delete("sess-b");
  daemon.hold(null);
  release();
  await settle();
  await settle();

  // 남은 대상만으로 몰래 만들지 않는다 — 만들지 않았음을 알리고, 고칠 폼은 그대로 둔다.
  expect(daemon.created).toEqual([]);
  expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.settingsChanged"));
  expect(rows(el)).toEqual(["claude a[x]", "claude c"]);
  expect(hints(el)).toContain(t("automation.form.target.ended", { n: 1 }));
  expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);

  // 다시 제출하면 남은 대상으로 만든다.
  await submit(el);
  expect(daemon.created.map((spec) => spec.target)).toEqual([{ kind: "sessions", session_ids: ["sess-a"] }]);
});

/** 탭 "work"에 제목이 모두 "claude"인 세 터미널: 놓인 순서대로 다른 호스트의 c, 이 컴퓨터의 a·b. */
function sameTitles(): void {
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: {
        kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("c", "view-c"),
        second: { kind: "split", id: "split-2", axis: "column", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") },
      },
    }],
    panes: {
      c: pane("c", { terminalTitle: "claude", agent: claude, hostId: "h-2" }),
      a: pane("a", { terminalTitle: "claude", agent: claude }),
      b: pane("b", { terminalTitle: "claude", agent: claude }),
    },
    page: "automation", homeDir: null, automationLeafId: "a", modal: null, toast: null,
  });
}

it("같은 탭·같은 제목의 순번은 다른 호스트의 터미널까지 세어 붙인다 — 알림이 부르는 이름과 같은 터미널이다", async () => {
  sameTitles();
  const rule: AutomationRule = {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: { name: "driver", target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true },
    targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }, { session_id: "sess-b", phase: "watching", fires: 0 }],
  };
  const daemon = localDaemon(["sess-a", "sess-b"], [rule]);
  const stop = startAutomationSync(daemon.client as never);
  try {
    const el = await open(daemon.client);
    await settle();
    // 탭에 놓인 순서: c(#1, 다른 호스트) · a(#2) · b(#3). 대상 목록에는 a·b만 있고 순번은 그대로다.
    expect(rows(el)).toEqual(["work · claude #2[x]", "work · claude #3"]);
    const cardName = (sessionId: string) => el.querySelector(`[id="automation-target-r-1-${sessionId}"] .automation-target-name`)?.textContent;
    expect([cardName("sess-a"), cardName("sess-b")]).toEqual(["work · claude #2", "work · claude #3"]);

    // 데몬이 b에서 멈췄다고 알린다 — 알림이 부른 이름의 터미널이 화면에서도 b다(다른 터미널이 그 이름을 갖지 않는다).
    await act(async () => {
      daemon.emit({ kind: "automation.changed", payload: { rule_id: "r-1", change: "paused", reason_code: "ai-auth",
        session_id: "sess-b", name: "driver", at_ms: Date.now() } } as DaemonEvent);
    });
    await settle();
    const noticed = "driver · work · claude #3";
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.paused", { rule: noticed, reason: t("automation.reason.ai-auth") }));
    expect(useNotificationStore.getState().items.map((item) => [item.title, item.sessionId])).toEqual([[noticed, "sess-b"]]);
    expect(noticed.endsWith(cardName("sess-b")!)).toBe(true);

    // 고른 터미널이 다시 연결되는 동안에도 목록의 순번은 그대로다.
    await act(async () => {
      useWorkbenchStore.setState((s) => ({ panes: { ...s.panes, a: { ...s.panes.a, phase: "failed", reconnecting: true } } }));
    });
    await flush();
    expect(rows(el)).toEqual(["work · claude #2[x]", "work · claude #3"]);
  } finally {
    stop();
  }
});

it("고른 터미널이 끝나 자리에 남아 있어도 남은 터미널의 순번은 그대로고, 끝난 대상도 제 이름으로 남는다", async () => {
  sameTitles();
  const rule: AutomationRule = {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: { name: "driver", target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true },
    targets: [{ session_id: "sess-a", phase: "done", fires: 1, reason_code: "session-exited" }, { session_id: "sess-b", phase: "watching", fires: 0 }],
  };
  const el = await open(localDaemon(["sess-b"], [rule]).client);
  await settle();
  // a가 끝난다 — pane은 종료 표시와 함께 그 자리에 남는다(c·a·b의 배치는 그대로다).
  await act(async () => { useWorkbenchStore.setState((s) => ({ panes: { ...s.panes, a: { ...s.panes.a, phase: "exited" } } })); });
  await flush();

  expect(rows(el)).toEqual(["work · claude #3"]);
  const cardName = (sessionId: string) => el.querySelector(`[id="automation-target-r-1-${sessionId}"] .automation-target-name`)?.textContent;
  expect([cardName("sess-a"), cardName("sess-b")]).toEqual(["work · claude #2", "work · claude #3"]);
  // 끝난 터미널은 다른 호스트의 터미널로 세지 않는다.
  expect(hints(el)).toContain(t("automation.form.target.otherHosts", { n: 1 }));
});

it("대상 터미널을 탭에서 빼면 규칙 카드는 빠지기 직전의 이름에 닫힘 표시를 붙여 부른다 — 이 창에 놓인 적이 없는 대상만 이름이 없다", async () => {
  sameTitles();
  const rule: AutomationRule = {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: { name: "driver", target: { kind: "sessions", session_ids: ["sess-a", "sess-b", "sess-z"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true },
    targets: [{ session_id: "sess-a", phase: "watching", fires: 1 }, { session_id: "sess-b", phase: "watching", fires: 0 },
      { session_id: "sess-z", phase: "done", fires: 2, reason_code: "session-exited" }],
  };
  const el = await open(localDaemon(["sess-a", "sess-b"], [rule]).client);
  await settle();
  const cardNames = () => ["sess-a", "sess-b", "sess-z"].map((sessionId) =>
    el.querySelector(`[id="automation-target-r-1-${sessionId}"] .automation-target-name`)?.textContent);
  const never = t("automation.list.closedPane");
  expect(cardNames()).toEqual(["work · claude #2", "work · claude #3", never]);

  // a를 탭에서 뺀다 — 예전에는 뺀 대상이 "닫힌 터미널"로만 읽혀, 여러 대상 가운데 어느 터미널이었는지 남지 않았다.
  await act(async () => { useWorkbenchStore.getState().applyClose("a"); });
  await flush();
  expect(cardNames()).toEqual([t("terminal.closedName", { name: "work · claude #2" }), "work · claude #2", never]);
  expect(cardNames()[0]).toBe("work · claude #2 (닫힘)");

  // 탭을 통째로 닫아도 같다 — 남은 대상도 빠지기 직전의 이름으로 남는다.
  await act(async () => { useWorkbenchStore.getState().closeTab("tab-1"); });
  await flush();
  expect(cardNames()).toEqual(["work · claude #2 (닫힘)", "work · claude #2 (닫힘)", never]);

  // 같은 세션이 다시 탭에 놓이면 놓인 자리의 이름이 먼저다 — 닫힘 표시가 남지 않는다.
  await act(async () => { sameTitles(); });
  await flush();
  expect(cardNames()).toEqual(["work · claude #2", "work · claude #3", never]);
});

it("이름이 같은 두 탭은 다른 호스트의 터미널만 있는 탭까지 세어 탭 순번을 붙인다", async () => {
  // 탭 표시줄은 두 탭을 "work #1", "work #2"로 읽는다 — 대상 목록의 탭 이름도 둘째 탭을 #2로 부른다.
  const tab = (id: string, root: SplitNode) => ({ kind: "terminal" as const, id, title: "work", root });
  useWorkbenchStore.setState({
    tabs: [
      tab("tab-1", makeLeaf("c", "view-c")),
      tab("tab-2", { kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") }),
    ],
    panes: { c: pane("c", { terminalTitle: "zsh c", hostId: "h-2" }), a: pane("a", { terminalTitle: "claude a", agent: claude }), b: pane("b", { terminalTitle: "zsh b" }) },
    page: "automation", homeDir: null, automationLeafId: "a", modal: null, toast: null,
  });
  const el = await open(localDaemon(["sess-a", "sess-b"]).client);

  expect([...el.querySelectorAll(".automation-picker-tab")].map((item) => item.textContent)).toEqual(["work #2"]);
  expect([...el.querySelectorAll(".automation-picker-head button")].map((item) => item.getAttribute("aria-label")))
    .toEqual([`${t("automation.form.target.selectTab")} · work #2`]);
});

