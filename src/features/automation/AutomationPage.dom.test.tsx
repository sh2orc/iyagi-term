/**
 * 자동 입력 화면 — happy-dom(*.dom.test.tsx).
 *
 * 폼이 계약 모양 그대로 automation.create를 부르는지, 자기 발동 규칙은 보내기 전에 막는지,
 * 목록이 대상별 보류 이유를 보이고 멈춤·삭제(두 번 누르기)를 보내는지, "한 번(시각)"이
 * 터미널마다 schedule.create로 가는지, Esc가 칸에서는 빠져나오기만 하는지를 고정한다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { AutomationAiConfig } from "../../generated/AutomationAiConfig";
import type { AutomationAiConfigResult } from "../../generated/AutomationAiConfigResult";
import type { AutomationAiSetParams } from "../../generated/AutomationAiSetParams";
import type { AutomationAiModelsParams } from "../../generated/AutomationAiModelsParams";
import type { AutomationAiModelsResult } from "../../generated/AutomationAiModelsResult";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationCreateParams } from "../../generated/AutomationCreateParams";
import type { AutomationDeleteParams } from "../../generated/AutomationDeleteParams";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import type { ScheduleCancelParams } from "../../generated/ScheduleCancelParams";
import type { ScheduleCreateParams } from "../../generated/ScheduleCreateParams";
import { makeLeaf } from "../terminal/splitTree";
import { RpcClientError } from "../daemon/client";
import { useAutomationStore } from "./automationStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";
import { AutomationBadge } from "./AutomationBadge";
import { AutomationButton } from "./AutomationButton";

let root: Root | null = null;
let container: HTMLElement | null = null;

const claudeAgent = {
  agent: "claude",
  pid: 1,
  detected_at_ms: 1,
  session_id: null,
  session_name: null,
  session_source: null,
  session_status: null,
} as unknown as NonNullable<PaneMeta["agent"]>;

function pane(leafId: string, overrides: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId,
    viewId: `view-${leafId}`,
    sessionId: `sess-${leafId}`,
    workloadId: `wl-${leafId}`,
    title: `zsh-${leafId}`,
    cwd: null,
    phase: "live",
    error: null,
    usage: null,
    flowBlocked: false,
    agent: null,
    ...overrides,
  } as PaneMeta;
}

function rule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  return {
    rule_id: "r-1",
    spec: {
      name: "nudge",
      target: { kind: "sessions", session_ids: ["sess-a"] },
      agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "continue",
      submit: true,
      stop_phrase: null,
      max_fires: null,
      pause_on_user_input: true,
    },
    status: "active",
    created_at_ms: 1,
    updated_at_ms: 1,
    ended_reason: null,
    targets: [{ session_id: "sess-a", phase: "held", fires: 2, reason_code: "approval-pending" }],
    ...overrides,
  };
}

function fakeClient(list: AutomationListResult = { rules: [], history: [] }, ai: AutomationAiConfig | null = null) {
  let config = ai;
  return {
    automationAiGet: vi.fn(async (): Promise<AutomationAiConfigResult> => ({ config, supports_continuous: true })),
    automationAiSet: vi.fn(async (params: AutomationAiSetParams) => {
      config = {
        base_url: params.base_url.replace(/\/chat\/completions$/, ""),
        model: params.model,
        has_key: params.api_key != null ? params.api_key !== "" : (config?.has_key ?? false),
      };
      return { config, supports_continuous: true };
    }),
    automationAiClear: vi.fn(async () => {
      config = null;
      return { config, supports_continuous: true };
    }),
    automationAiTest: vi.fn(async () => ({ ok: true, message: "OK", elapsed_ms: 800 })),
    automationAiModels: vi.fn(
      async (_params: AutomationAiModelsParams): Promise<AutomationAiModelsResult> => ({
        ok: true,
        models: ["gpt-4o-mini", "gpt-test"],
      }),
    ),
    automationCreate: vi.fn(async ({ spec }: AutomationCreateParams) => ({ ...rule(), spec, targets: [] })),
    automationList: vi.fn(async () => list),
    automationUpdate: vi.fn(async (_params: AutomationUpdateParams) => rule()),
    automationDelete: vi.fn(async (_params: AutomationDeleteParams) => ({ deleted: true })),
    scheduleCreate: vi.fn(async (_params: ScheduleCreateParams) => ({ schedule_id: "sch-1" })),
    scheduleList: vi.fn(async () => []),
    scheduleCancel: vi.fn(async (_params: ScheduleCancelParams) => ({ cancelled: true })),
  } satisfies AutomationPageClient;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function render(client: AutomationPageClient): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<AutomationPage client={client} />);
  });
  await flush();
  return container;
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el, "element to click").toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

function setValue(el: Element | null, value: string): void {
  expect(el, "field").toBeTruthy();
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  act(() => {
    setter?.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function blur(el: Element | null): void {
  expect(el, "field").toBeTruthy();
  act(() => {
    el!.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

/** 최근 기록 펼치기(접혀 있으면 행을 그리지 않는다). */
async function openHistory(el: HTMLElement): Promise<void> {
  const details = el.querySelector<HTMLDetailsElement>(".automation-history-disclosure");
  expect(details, "history disclosure").toBeTruthy();
  act(() => {
    details!.open = true;
    details!.dispatchEvent(new Event("toggle"));
  });
  await flush();
}

function buttonByText(el: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...el.querySelectorAll("button")].find((button) => button.textContent?.trim() === text);
}

/** 화면을 떠난다 — 다른 화면으로 가면 AutomationPage가 사라진다. */
function leave(): void {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({
    tabs: [
      {
        kind: "terminal",
        id: "tab-1",
        title: "work",
        root: {
          kind: "split",
          id: "split-1",
          axis: "row",
          ratio: 0.5,
          first: makeLeaf("a", "view-a"),
          second: makeLeaf("b", "view-b"),
        },
      },
    ],
    panes: { a: pane("a", { agent: claudeAgent, terminalTitle: "claude" }), b: pane("b") },
    page: "automation",
    automationLeafId: "a",
    modal: null,
    toast: null,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
  useScheduleStore.setState({ items: [], loaded: false });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("터미널 자동 입력 배지", () => {
  it.each(["ai-auth", "ai-rejected"])("%s로 멈춘 터미널과 원인을 표시하고 복구 후 경고를 지운다", async (reason) => {
    const aiRule = rule({
      spec: { ...rule().spec, target: { kind: "all" }, writer: { goal: "테스트 완료" } },
      targets: [
        { session_id: "sess-a", phase: "held", reason_code: "ai-rate-limited", fires: 0 },
        { session_id: "sess-b", phase: "paused", reason_code: reason, fires: 1 },
      ],
    });
    useWorkbenchStore.setState({ page: "terminal", automationLeafId: null });
    useAutomationStore.setState({ rules: [aiRule] });
    const host = document.createElement("div");
    container = host;
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<>
      <AutomationButton />
      <AutomationBadge leafId="a" sessionId="sess-a" />
      <AutomationBadge leafId="b" sessionId="sess-b" />
    </>));
    const [retrying, paused] = host.querySelectorAll<HTMLButtonElement>(".pane-automation");
    expect(retrying.classList.contains("held")).toBe(false);
    expect(paused.textContent).toContain(t("automation.badge.aiConnection"));
    expect(paused.title).toBe(t(`automation.reason.${reason}`));
    expect(paused.getAttribute("aria-label")).toContain(paused.title);
    expect(host.querySelector(".automation-button.attention")).not.toBeNull();

    await click(paused);
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "automation", automationLeafId: "b" });
    act(() => useAutomationStore.setState({ rules: [{
      ...aiRule, targets: [aiRule.targets[0], { session_id: "sess-b", phase: "watching", fires: 1 }],
    }] }));
    expect(paused.textContent?.trim()).toBe(`⟳ ${t("automation.badge")}`);
    expect(host.querySelector(".pane-automation.held, .automation-button.attention")).toBeNull();
  });
});

describe("AutomationPage", () => {
  it("연 자리의 터미널을 미리 고르고, 무출력 규칙을 계약 모양 그대로 만든다", async () => {
    const client = fakeClient();
    const el = await render(client);
    const boxes = [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
    expect(boxes.map((box) => box.checked)).toEqual([true, false]);
    // AI CLI가 도는 터미널에서 열면 "AI CLI가 돌 때만"이 기본이고, Claude Code는 응답 끝을
    // 스스로 알리므로 조건도 "응답이 끝나면"이 기본이다(값을 받지 않고 안내만 보인다).
    expect(el.querySelector<HTMLInputElement>('input[name="automation-agents"][value="anyAi"]')?.checked).toBe(true);
    expect(el.querySelector<HTMLInputElement>('input[name="automation-trigger"][value="agent_done"]')?.checked).toBe(true);
    expect(el.textContent).toContain(t("automation.form.agentDone.hint"));
    expect(el.querySelector("#automation-idle")).toBeNull();

    await click(el.querySelector('input[name="automation-trigger"][value="idle"]'));
    await click(buttonByText(el, t("automation.form.preset.continue")));
    setValue(el.querySelector("#automation-idle"), "3");
    setValue(el.querySelector("#automation-stop"), "ALL DONE");
    await click(el.querySelector('button[type="submit"]'));

    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0]).toEqual({
      spec: {
        name: "",
        target: { kind: "sessions", session_ids: ["sess-a"] },
        agents: [],
        trigger: { kind: "idle", quiet_ms: 180_000 },
        text: "continue",
        steps: null,
        writer: null,
        submit: true,
        stop_phrase: "ALL DONE",
        max_fires: null,
        stall_limit: null,
        end_at_ms: null,
        pause_on_user_input: true,
        resume_after_input_ms: 120_000,
      },
    });
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.created"));
  });

  it("'응답이 끝나면' 규칙은 값 없는 조건으로 만든다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.preset.continue")));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.trigger).toEqual({ kind: "agent_done" });
  });

  it("반복 규칙을 연속 제출하면 한 번만 요청하고, 명시적으로 거절된 뒤에는 다시 제출할 수 있다", async () => {
    const client = fakeClient();
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.preset.continue")));
    const form = el.querySelector("form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(el.querySelector(".automation-form-actions [role=alert]")?.textContent).toContain("try later");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
  });

  it("Codex 터미널에서 AI 작성을 고르면 그 세션의 응답 완료를 조건으로 규칙을 만든다", async () => {
    const store = useWorkbenchStore.getState();
    store.paneAgent("b", { agent: "codex", pid: 2, detected_at_ms: 1 });
    store.openAutomation("b");
    const client = fakeClient(undefined, { base_url: "http://localhost:11434/v1", model: "local", has_key: false });
    const el = await render(client);
    expect(el.querySelector<HTMLInputElement>('input[name="automation-trigger"][value="agent_done"]')?.checked).toBe(true);

    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "테스트 실패 원인 찾기");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec).toMatchObject({
      target: { kind: "sessions", session_ids: ["sess-b"] },
      trigger: { kind: "agent_done" },
      writer: { goal: "테스트 실패 원인 찾기" },
      agents: [],
    });
  });

  it("차례대로 보내기: 단계를 더하고·옮기고·빼서 그 순서 그대로 만들고, 목록은 단계 진행을 보인다", async () => {
    const client = fakeClient({
      rules: [
        rule({
          spec: { ...rule().spec, text: "", steps: ["plan", "build", "review"] },
          targets: [{ session_id: "sess-a", phase: "watching", fires: 1, reason_code: null }],
        }),
      ],
      history: [],
    });
    const el = await render(client);
    // 목록: 첫 단계와 남은 단계 수, 대상은 "1/3단계".
    expect(el.querySelector(".automation-rule-text")?.textContent).toContain(
      t("automation.list.steps", { first: "plan", n: 2 }),
    );
    expect(el.querySelector(".automation-target-fires")?.textContent).toBe(
      t("automation.list.stepProgress", { done: 1, total: 3 }),
    );

    await click(el.querySelector('input[name="automation-text-mode"][value="steps"]'));
    expect(el.querySelector("#automation-text")).toBeNull();
    const steps = () => [...el.querySelectorAll<HTMLTextAreaElement>(".automation-step textarea")];
    expect(steps()).toHaveLength(2);
    setValue(steps()[0], "Implement the parser");
    setValue(steps()[1], "Write tests");
    await click(buttonByText(el, t("automation.form.step.add")));
    setValue(steps()[2], "Update the docs");
    // 3단계를 위로 → 1·3·2, 그리고 2단계(지금의 "Update the docs")를 뺀다.
    await click(el.querySelector(`button[aria-label="${t("automation.form.step.up", { n: 3 })}"]`));
    expect(steps().map((step) => step.value)).toEqual(["Implement the parser", "Update the docs", "Write tests"]);
    await click(el.querySelector(`button[aria-label="${t("automation.form.step.remove", { n: 2 })}"]`));
    await click(el.querySelector('button[type="submit"]'));

    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    const spec = client.automationCreate.mock.calls[0][0].spec;
    expect(spec.steps).toEqual(["Implement the parser", "Write tests"]);
    expect(spec.text).toBe("");
    expect(spec.submit).toBe(true);
  });

  it("보낸 텍스트가 조건 문구를 다시 채우는 규칙은 보내기 전에 막는다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
    setValue(el.querySelector("#automation-phrase"), "Continue");
    setValue(el.querySelector("#automation-text"), "continue please");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(el.querySelector('[role="alert"]')?.textContent).toBe(t("automation.error.selfTrigger"));
  });

  it("목록은 대상별 보류 이유를 보이고, 멈춤·삭제(두 번 누르기)를 보낸다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    const target = el.querySelector(".automation-target");
    expect(target?.classList.contains("attention")).toBe(true);
    expect(target?.textContent).toContain(t("automation.reason.approval-pending"));
    expect(target?.textContent).toContain("claude");

    await click(buttonByText(el, t("automation.list.pause")));
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "pause" });

    await click(buttonByText(el, t("automation.list.delete")));
    expect(client.automationDelete).not.toHaveBeenCalled();
    await click(buttonByText(el, t("automation.list.deleteConfirm")));
    expect(client.automationDelete).toHaveBeenCalledWith({ rule_id: "r-1" });
  });

  it("지금 보내기: 실행 중인 규칙은 fire_now를 보내고, 보낼 터미널이 없거나 멈춘 규칙에서는 못 누른다", async () => {
    const client = fakeClient({
      rules: [
        rule(),
        rule({ rule_id: "r-2", targets: [{ session_id: "sess-a", phase: "paused", fires: 1, reason_code: "user-input" }] }),
        rule({ rule_id: "r-3", status: "paused" }),
      ],
      history: [],
    });
    const el = await render(client);
    const cards = [...el.querySelectorAll(".automation-rule")];
    const sendNow = (card: Element) =>
      [...card.querySelectorAll("button")].find((button) => button.textContent === t("automation.list.fireNow"));
    expect(sendNow(cards[0])?.disabled).toBe(false);
    expect(sendNow(cards[1])?.disabled, "넘겨받아 멈춘 터미널뿐이다").toBe(true);
    expect(sendNow(cards[2]), "멈춘 규칙은 먼저 재개한다").toBeUndefined();

    await click(sendNow(cards[0]));
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "fire_now" });
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.fireNow"));
  });

  it("최근 기록은 규칙으로 거를 수 있고, 보낸 단계(텍스트)를 함께 보인다", async () => {
    const steps = rule({
      rule_id: "r-2",
      spec: { ...rule().spec, name: "pipeline", text: "", steps: ["plan", "build"] },
    });
    const client = fakeClient({
      rules: [rule(), steps],
      history: [
        { rule_id: "r-2", change: "fired", session_id: "sess-a", name: "pipeline", text: "build", at_ms: 3_000 },
        { rule_id: "r-1", change: "held", session_id: "sess-a", name: "nudge", text: "continue", reason_code: "approval-pending", at_ms: 2_000 },
        { rule_id: "r-2", change: "fired", session_id: "sess-a", name: "pipeline", text: "plan", at_ms: 1_000 },
      ],
    });
    const el = await render(client);
    const rows = () => [...el.querySelectorAll(".automation-history-row")];
    // 접혀 있으면 기록 행을 그리지 않는다(개수만 보인다).
    expect(rows()).toHaveLength(0);
    expect(el.querySelector(".automation-history-disclosure > summary")?.textContent).toContain("3");
    await openHistory(el);
    expect(rows()).toHaveLength(3);
    expect(rows()[0].querySelector(".automation-history-text code")?.textContent).toBe("build");

    const filter = el.querySelector<HTMLSelectElement>(".automation-history-head select");
    expect(filter?.getAttribute("aria-label")).toBe(t("automation.history.filterLabel"));
    act(() => {
      filter!.value = "r-2";
      filter!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(rows().map((row) => row.querySelector(".automation-history-text code")?.textContent)).toEqual(["build", "plan"]);

    // 삭제된 규칙도 남은 기록으로 거를 수 있다.
    act(() => {
      useAutomationStore.setState({ rules: [rule()] });
    });
    await flush();
    expect(el.querySelector(".automation-history-head select")).not.toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it("끝낼 시각이 지나 끝난 규칙은 재개 대신 편집으로 시각을 고치게 한다", async () => {
    const client = fakeClient({
      rules: [
        rule({
          status: "ended",
          ended_reason: "end-time",
          spec: { ...rule().spec, end_at_ms: Date.now() - 60_000 },
          targets: [],
        }),
      ],
      history: [],
    });
    const el = await render(client);
    expect(el.querySelector(".automation-rule-ended")?.textContent).toBe(t("automation.reason.end-time"));
    expect(buttonByText(el, t("automation.list.resume"))).toBeUndefined();
    expect(buttonByText(el, t("automation.list.edit"))).toBeTruthy();
  });

  it("편집은 폼을 그 규칙으로 채우고 저장은 automation.update로 간다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    expect(el.querySelector("#automation-form-title")?.textContent).toBe(t("automation.form.edit"));
    expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("nudge");
    // 규칙을 예약으로 바꿀 수는 없다.
    expect(el.querySelector<HTMLInputElement>('input[name="automation-trigger"][value="once"]')?.disabled).toBe(true);
    setValue(el.querySelector("#automation-name"), "nudge 2");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({ rule_id: "r-1", spec: { name: "nudge 2" } });
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.saved"));
  });

  it("끝난 AI 규칙을 초안으로 복사하고, 새 대상을 골라 만들 때만 새 규칙을 저장한다", async () => {
    const source = rule({
      status: "ended",
      spec: {
        ...rule().spec, text: "", writer: { goal: "검토를 마쳐 주세요" },
        target: { kind: "sessions", session_ids: ["closed-session"] },
        stop_phrase: "REVIEW COMPLETE", max_fires: 7,
      },
    });
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.copy")));
    expect(el.querySelector("#automation-form-title")?.textContent).toBe(t("automation.form.new"));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe(source.spec.writer?.goal);
    expect(client.automationCreate).not.toHaveBeenCalled();
    const submit = el.querySelector('button[type="submit"]');
    await click(submit);
    expect(el.querySelector(".automation-form-actions [role=alert]")?.textContent).toBe(t("automation.error.targets"));
    expect(client.automationCreate).not.toHaveBeenCalled();

    await click(el.querySelector(".automation-picker-item input"));
    setValue(el.querySelector("#automation-name"), "새 검토");
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec).toMatchObject({
      ...source.spec, name: "새 검토", target: { kind: "sessions", session_ids: ["sess-a"] },
    });
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("멈춘 규칙은 고쳐도 멈춘 채라고 알린다", async () => {
    const client = fakeClient({ rules: [rule({ status: "paused" })], history: [] });
    client.automationUpdate.mockImplementation(async () => rule({ status: "paused" }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.savedPaused"));
  });

  it("'한 번(시각)'은 고른 터미널마다 schedule.create로 간다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    await click(el.querySelector('input[name="automation-target"][value="all"]'));
    setValue(el.querySelector("#automation-text"), "cargo test");
    await click(buttonByText(el, t("schedule.quick.30m")));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.scheduleCreate).toHaveBeenCalledTimes(2);
    expect(client.scheduleCreate.mock.calls.map(([params]) => params.session_id)).toEqual(["sess-a", "sess-b"]);
    expect(client.scheduleCreate.mock.calls[0][0].command).toBe("cargo test");
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.scheduled", { n: 2 }));
  });

  it.each(["all", "sessions"])("부분 실패 뒤 재시도는 실패한 터미널에만 같은 예약을 보낸다 (%s)", async (target) => {
    const client = fakeClient();
    const rejected = new RpcClientError("BUSY", "try later");
    client.scheduleCreate
      .mockResolvedValueOnce({ schedule_id: "created-a" })
      .mockRejectedValueOnce(rejected)
      .mockRejectedValueOnce(rejected);
    const el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    if (target === "all") await click(el.querySelector('input[name="automation-target"][value="all"]'));
    else await click(el.querySelectorAll(".automation-picker-item input")[1]);
    const command = el.querySelector<HTMLTextAreaElement>("#automation-text")!;
    setValue(command, "cargo test");
    await click(buttonByText(el, t("schedule.quick.30m")));
    const submit = el.querySelector('button[type="submit"]');
    await click(submit);
    const original = client.scheduleCreate.mock.calls.map(([params]) => params);
    expect(original.map((p) => p.session_id)).toEqual(["sess-a", "sess-b"]);
    expect(command.value).toBe("cargo test");
    const summary = el.querySelector('[role="alert"]')!;
    expect(summary.textContent).toContain(t("automation.once.scheduledFor", { terminal: "claude" }));
    expect(summary.textContent).toContain(t("automation.once.failed", { terminal: "zsh-b", message: "try later" }));
    expect(submit?.textContent).toBe(t("automation.once.retry"));
    expect([...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")].map((box) => box.checked))
      .toEqual([false, true]);

    act(() => {
      const { tabs, panes } = useWorkbenchStore.getState();
      useWorkbenchStore.setState({
        tabs: [...tabs, { kind: "terminal", id: "new", title: "new", root: makeLeaf("c", "view-c") }],
        panes: { ...panes, c: pane("c") },
      });
    });
    await click(submit);
    expect(summary.textContent).toContain(t("automation.once.scheduledFor", { terminal: "claude" }));
    await click(submit);
    expect(client.scheduleCreate.mock.calls.map(([params]) => params)).toEqual([...original, original[1], original[1]]);
    expect(command.value).toBe("");
  });

  it("응답이 끊긴 터미널은 결과 확인 대상으로 남기고 명시적으로 실패한 터미널만 재시도한다", async () => {
    const client = fakeClient();
    client.scheduleCreate
      .mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "timeout", true))
      .mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    await click(el.querySelector('input[name="automation-target"][value="all"]'));
    setValue(el.querySelector("#automation-text"), "cargo test");
    await click(buttonByText(el, t("schedule.quick.30m")));
    const submit = el.querySelector('button[type="submit"]');
    await click(submit);
    await click(submit);
    expect(client.scheduleCreate.mock.calls.map(([p]) => p.session_id)).toEqual(["sess-a", "sess-b", "sess-b"]);
    expect(el.querySelector('[role="alert"]')?.textContent)
      .toContain(t("automation.once.unknown", { terminal: "claude", message: "timeout" }));
    expect([...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")].map((box) => box.checked))
      .toEqual([false, false]);
    expect((submit as HTMLButtonElement).disabled).toBe(true);
  });

  it("첫 예약의 응답을 기다리는 동안 연속 제출해도 터미널마다 한 번만 요청한다", async () => {
    const client = fakeClient();
    let finish!: (result: { schedule_id: string }) => void;
    client.scheduleCreate.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    await click(el.querySelector('input[name="automation-target"][value="all"]'));
    setValue(el.querySelector("#automation-text"), "cargo test");
    await click(buttonByText(el, t("schedule.quick.30m")));
    const form = el.querySelector("form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(client.scheduleCreate.mock.calls.map(([p]) => p.session_id)).toEqual(["sess-a", "sess-b"]);
    await act(async () => finish({ schedule_id: "created-a" }));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("");
  });

  it("Esc: 입력 칸에서는 빠져나오기만, 그 밖에서는 터미널로 돌아간다", async () => {
    const el = await render(fakeClient());
    const text = el.querySelector<HTMLTextAreaElement>("#automation-text")!;
    act(() => text.focus());
    act(() => {
      text.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(document.activeElement).not.toBe(text);
    const heading = el.querySelector("#automation-title")!;
    act(() => {
      heading.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(useWorkbenchStore.getState().page).toBe("terminal");
  });

  it("쓰다 만 규칙은 화면을 떠나도 남고, 돌아오면 이어 쓴다 — 취소로 지운다", async () => {
    const client = fakeClient();
    let el = await render(client);
    setValue(el.querySelector("#automation-text"), "continue");
    await click(el.querySelector('input[name="automation-trigger"][value="every"]'));
    expect(buttonByText(el, t("automation.form.cancel"))).toBeTruthy();
    leave();

    el = await render(client);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("continue");
    expect(el.querySelector<HTMLInputElement>('input[name="automation-trigger"][value="every"]')?.checked).toBe(true);
    await click(buttonByText(el, t("automation.form.cancel")));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("");
    expect(buttonByText(el, t("automation.form.cancel"))).toBeUndefined();
    leave();

    el = await render(client);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("");
    expect(buttonByText(el, t("automation.form.cancel"))).toBeUndefined();
  });

  it("아무것도 쓰지 않은 폼과 다 만든 규칙은 초안으로 남지 않는다", async () => {
    const client = fakeClient();
    let el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="every"]'));
    leave();
    expect(useAutomationStore.getState().draft).toBeNull();

    el = await render(client);
    setValue(el.querySelector("#automation-text"), "continue");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    leave();
    expect(useAutomationStore.getState().draft).toBeNull();
  });

  it("보내는 동안 화면을 떠나도, 만들어지거나 예약되면 초안은 남지 않는다", async () => {
    const client = fakeClient();
    type Created = Awaited<ReturnType<typeof client.automationCreate>>;
    let finishRule!: (created: Created) => void;
    let finishOnce!: (result: { schedule_id: string }) => void;
    client.automationCreate.mockImplementationOnce(() => new Promise((resolve) => { finishRule = resolve; }));
    client.scheduleCreate.mockImplementationOnce(() => new Promise((resolve) => { finishOnce = resolve; }));
    let el = await render(client);
    setValue(el.querySelector("#automation-text"), "continue");
    await click(el.querySelector('button[type="submit"]'));
    leave();
    expect(useAutomationStore.getState().draft?.text).toBe("continue");
    await act(async () => finishRule({ ...rule(), targets: [] }));
    expect(useAutomationStore.getState().draft).toBeNull();

    el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    setValue(el.querySelector("#automation-text"), "cargo test");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.scheduleCreate).toHaveBeenCalledTimes(1);
    leave();
    expect(useAutomationStore.getState().draft?.text).toBe("cargo test");
    await act(async () => finishOnce({ schedule_id: "created-a" }));
    expect(useAutomationStore.getState().draft).toBeNull();
  });

  it("고치던 규칙도 초안으로 남아 돌아오면 세부 설정이 펼쳐진 채로 이어 쓴다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    let el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-stop"), "ALL DONE");
    leave();

    el = await render(client);
    expect(el.querySelector("#automation-form-title")?.textContent).toBe(t("automation.form.edit"));
    expect(el.querySelector<HTMLInputElement>("#automation-stop")?.value).toBe("ALL DONE");
    expect(el.querySelector<HTMLDetailsElement>(".automation-advanced")?.open).toBe(true);
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationUpdate.mock.calls[0][0]).toEqual({
      rule_id: "r-1",
      spec: expect.objectContaining({ stop_phrase: "ALL DONE" }),
    });
    leave();
    expect(useAutomationStore.getState().draft).toBeNull();
  });

  it("AI가 작성: 연결이 없으면 먼저 연결을 저장·확인하게 하고, 목표로 규칙을 만든다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    expect(client.automationAiGet).toHaveBeenCalledTimes(1);
    expect(el.querySelector<HTMLInputElement>('input[name="automation-text-mode"][value="ai"]')?.checked).toBe(true);
    expect(el.querySelector("#automation-text")).toBeNull();
    // 이미 고른 길(AI가 작성)을 맨 위에 다시 권하지 않는다.
    expect(el.querySelector(".automation-ai-intro")).toBeNull();
    // 맨 셸에 글이 들어가지 않게 AI CLI가 돌 때만, 횟수 상한은 안전한 기본값으로.
    expect(el.querySelector<HTMLInputElement>('input[name="automation-agents"][value="anyAi"]')?.checked).toBe(true);
    expect(el.querySelector<HTMLInputElement>("#automation-max")?.value).toBe("20");
    expect(el.textContent).toContain(t("automation.ai.privacy"));

    setValue(el.querySelector("#automation-goal"), "Finish the CSV importer");
    await click(el.querySelector('button[type="submit"]'));
    expect(el.querySelector(".automation-error")?.textContent).toBe(t("automation.error.aiConnection"));
    // 막힌 이유는 늘 보이는 만들기 버튼 옆에 뜬다(폼 위쪽에 묻히지 않게).
    expect(el.querySelector(".automation-form-actions .automation-error")?.textContent).toBe(
      t("automation.error.aiConnection"),
    );
    expect(client.automationCreate).not.toHaveBeenCalled();

    // 연결: 잘못된 주소는 보내기 전에 막고, 저장하면 곧바로 불러 본다.
    setValue(el.querySelector("#automation-ai-url"), "api.example.com/v1");
    setValue(el.querySelector("#automation-ai-model"), "gpt-test");
    await click(buttonByText(el, t("automation.ai.save")));
    expect(el.querySelector(".automation-ai-note")?.textContent).toBe(t("automation.ai.error.url"));
    expect(client.automationAiSet).not.toHaveBeenCalled();
    setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v1/chat/completions");
    setValue(el.querySelector("#automation-ai-key"), "  sk-test  ");
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet.mock.calls[0][0]).toEqual({
      base_url: "https://api.example.com/v1/chat/completions",
      model: "gpt-test",
      api_key: "sk-test",
    });
    await flush();
    expect(client.automationAiTest).toHaveBeenCalledTimes(1);
    expect(el.querySelector(".automation-ai-note")?.textContent).toBe(
      t("automation.ai.test.ok", { reply: "OK", seconds: "0.8" }),
    );
    expect(el.querySelector(".automation-ai-summary")?.textContent).toBe(
      t("automation.ai.summary", { model: "gpt-test", host: "api.example.com", key: t("automation.ai.keySaved") }),
    );
    // 키 칸은 다시 열어도 비어 있다(저장된 키는 화면에 돌아오지 않는다).
    await click(buttonByText(el, t("automation.ai.edit")));
    expect(el.querySelector<HTMLInputElement>("#automation-ai-key")?.value).toBe("");
    expect(el.querySelector<HTMLInputElement>("#automation-ai-key")?.placeholder).toBe(t("automation.ai.key.keep"));
    // 다른 서버로 바꾸면서 키를 비워 두면 저장된 키가 지워진다고 알린다(같은 서버면 알리지 않는다).
    expect(el.textContent).not.toContain(t("automation.ai.key.moved"));
    setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v2");
    expect(el.textContent).not.toContain(t("automation.ai.key.moved"));
    setValue(el.querySelector("#automation-ai-url"), "http://127.0.0.1:11434/v1");
    expect(el.textContent).toContain(t("automation.ai.key.moved"));
    setValue(el.querySelector("#automation-ai-key"), "sk-other");
    expect(el.textContent).not.toContain(t("automation.ai.key.moved"));
    await click(buttonByText(el, t("automation.form.cancel")));

    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    const spec = client.automationCreate.mock.calls[0][0].spec;
    expect(spec.writer).toEqual({ goal: "Finish the CSV importer" });
    expect(spec.text).toBe("");
    expect(spec.steps).toBeNull();
    expect(spec.max_fires).toBe(20);
    expect(spec.agents).toEqual([]);
  });

  it("무제한 AI 규칙은 기본 횟수를 빼고 사용자가 지정한 중단 조건을 저장한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "CSV 가져오기 개선");
    setValue(el.querySelector("#automation-stop"), "RELEASE READY");
    const limit = el.querySelector<HTMLInputElement>("#automation-max")!;
    await click(el.querySelector("#automation-continuous"));
    expect(limit.disabled).toBe(true);
    expect(limit.value).toBe("");
    await click(el.querySelector("#automation-continuous"));
    expect(limit.value).toBe("20");
    await click(el.querySelector("#automation-continuous"));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec).toMatchObject({
      writer: { goal: "CSV 가져오기 개선", continuous: true }, max_fires: null, stop_phrase: "RELEASE READY",
    });
  });

  it("실행 관리자가 무제한 실행을 지원하지 않으면 해당 옵션을 비활성화한다", async () => {
    const client = fakeClient();
    client.automationAiGet.mockResolvedValue({ config: null });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    expect(el.querySelector<HTMLInputElement>("#automation-continuous")?.disabled).toBe(true);
    expect(el.textContent).toContain(t("automation.form.continuous.unsupported"));
  });

  it("저장된 무제한 규칙을 다시 열면 예전 횟수 상한을 표시하거나 적용하지 않는다", async () => {
    const saved = rule({
      status: "paused",
      spec: { ...rule().spec, text: "", writer: { goal: "CSV 가져오기 개선", continuous: true }, max_fires: 20 },
    });
    const client = fakeClient({ rules: [saved], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    const meta = el.querySelector(".automation-rule-meta")?.textContent;
    expect(meta).toContain(t("automation.form.continuous"));
    expect(meta).not.toContain(t("automation.list.maxFires", { n: 20 }));
    await click(buttonByText(el, t("automation.list.edit")));
    expect(el.querySelector<HTMLInputElement>("#automation-continuous")?.checked).toBe(true);
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationUpdate.mock.calls).toEqual([[
      { rule_id: saved.rule_id, spec: expect.objectContaining({ writer: saved.spec.writer, max_fires: null }) },
    ]]);
  });

  it("AI 연결 입력 칸에서 Enter는 연결을 저장하고 규칙 폼은 제출하지 않는다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "Finish the CSV importer");
    setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v1");
    setValue(el.querySelector("#automation-ai-key"), "sk-test");
    setValue(el.querySelector("#automation-ai-model"), "gpt-test");
    const enter = (field: Element | null, isComposing = false): boolean => {
      // true면 브라우저 기본 동작(규칙 폼 제출)을 막지 않은 것이다.
      let allowed = true;
      act(() => {
        allowed = field!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", isComposing, bubbles: true, cancelable: true }),
        );
      });
      return allowed;
    };
    // 조합 중인 Enter(한글 글자 확정)은 저장이 아니다.
    expect(enter(el.querySelector("#automation-ai-key"), true)).toBe(true);
    expect(client.automationAiSet).not.toHaveBeenCalled();
    expect(enter(el.querySelector("#automation-ai-key"))).toBe(false);
    await flush();
    expect(client.automationAiSet.mock.calls).toEqual([
      [{ base_url: "https://api.example.com/v1", model: "gpt-test", api_key: "sk-test" }],
    ]);
    expect(client.automationAiTest).toHaveBeenCalledTimes(1);
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it("AI 연결: 주소와 키를 넣으면 모델 목록을 불러와 드롭다운으로 고르게 한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    expect(el.textContent).toContain(t("automation.ai.models.hint"));

    // 키가 아직 없으면 주소만으로는 부르지 않는다(401만 보일 테니).
    setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v1");
    blur(el.querySelector("#automation-ai-url"));
    await flush();
    expect(client.automationAiModels).not.toHaveBeenCalled();

    setValue(el.querySelector("#automation-ai-key"), " sk-test ");
    blur(el.querySelector("#automation-ai-key"));
    await flush();
    expect(client.automationAiModels).toHaveBeenCalledWith({ base_url: "https://api.example.com/v1", api_key: "sk-test" });
    const select = el.querySelector<HTMLSelectElement>("select#automation-ai-model");
    expect(select).toBeTruthy();
    expect([...select!.options].map((option) => option.value)).toEqual(["", "gpt-4o-mini", "gpt-test", "\u0000manual"]);
    expect(el.textContent).toContain(t("automation.ai.models.count", { count: 2 }));

    // 같은 주소·키로 다시 벗어나도 또 부르지 않는다.
    blur(el.querySelector("#automation-ai-key"));
    await flush();
    expect(client.automationAiModels).toHaveBeenCalledTimes(1);

    act(() => {
      select!.value = "gpt-test";
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet.mock.calls[0][0]).toEqual({
      base_url: "https://api.example.com/v1",
      model: "gpt-test",
      api_key: "sk-test",
    });
  });

  it("AI 연결: 한 서버에 넣은 키는 다른 서버 프리셋으로 저절로 보내지 않고, 옛 서버의 모델 목록도 버린다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));

    setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v1");
    setValue(el.querySelector("#automation-ai-key"), "sk-example");
    blur(el.querySelector("#automation-ai-key"));
    await flush();
    expect(client.automationAiModels).toHaveBeenCalledTimes(1);
    expect(el.querySelector("select#automation-ai-model")).toBeTruthy();

    // 다른 서버 프리셋: 그 키를 보내지 않고, 옛 서버의 목록 대신 안내를 보인다.
    await click(buttonByText(el, "OpenRouter"));
    expect(client.automationAiModels).toHaveBeenCalledTimes(1);
    expect(el.querySelector("select#automation-ai-model")).toBeNull();
    expect(el.textContent).toContain(t("automation.ai.models.keyElsewhere"));
    const save = buttonByText(el, t("automation.ai.save"))!;
    expect(save.disabled).toBe(true);

    // "모델 불러오기"를 직접 누르면 보낸다.
    await click(buttonByText(el, t("automation.ai.models.load")));
    expect(client.automationAiModels).toHaveBeenLastCalledWith({ base_url: "https://openrouter.ai/api/v1", api_key: "sk-example" });
    expect(save.disabled).toBe(false);

    // 주소를 손으로 다른 서버로 바꿔도 옛 목록은 사라진다.
    expect(el.querySelector("select#automation-ai-model")).toBeTruthy();
    setValue(el.querySelector("#automation-ai-url"), "https://api.other.example/v1");
    expect(el.querySelector("select#automation-ai-model")).toBeNull();
    expect(save.disabled).toBe(true);
    setValue(el.querySelector("#automation-ai-key"), "replacement-key");
    setValue(el.querySelector("#automation-ai-model"), "other-model");
    await click(save);
    expect(client.automationAiSet).toHaveBeenCalledWith({
      base_url: "https://api.other.example/v1", api_key: "replacement-key", model: "other-model",
    });
  });

  it("AI 연결 키를 입력한 뒤 서버가 바뀌면 저장과 연결 시험을 막고 같은 서버로 돌아오면 허용한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const url = el.querySelector("#automation-ai-url");
    const save = buttonByText(el, t("automation.ai.save"))!;
    setValue(url, "https://api.example.com/v1");
    setValue(el.querySelector("#automation-ai-key"), "example-key");
    setValue(el.querySelector("#automation-ai-model"), "example-model");
    setValue(url, "https://api.example.com:8443/v1");
    await click(save);
    expect(client.automationAiSet).not.toHaveBeenCalled();
    expect(client.automationAiTest).not.toHaveBeenCalled();
    expect(el.textContent).toContain(t("automation.ai.models.keyElsewhere"));
    setValue(url, "https://api.example.com:443/v2");
    await click(save);
    expect(client.automationAiSet).toHaveBeenCalledWith({
      base_url: "https://api.example.com:443/v2", api_key: "example-key", model: "example-model",
    });
    expect(client.automationAiTest).toHaveBeenCalledTimes(1);
  });

  it("AI 연결: 키를 먼저 넣고 프리셋을 고르면 그 서버에서 바로 불러온다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-ai-key"), "sk-openai");
    blur(el.querySelector("#automation-ai-key"));
    await click(buttonByText(el, "OpenAI"));
    expect(client.automationAiModels).toHaveBeenCalledWith({ base_url: "https://api.openai.com/v1", api_key: "sk-openai" });
    expect(el.textContent).not.toContain(t("automation.ai.models.keyElsewhere"));
  });

  it("AI 연결: 같은 서버로 돌아온 뒤에는 이전 요청의 늦은 응답을 무시한다", async () => {
    const client = fakeClient();
    let finishOld!: (result: AutomationAiModelsResult) => void;
    client.automationAiModels.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    client.automationAiModels.mockResolvedValueOnce({ ok: true, models: ["current-model"] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    await click(buttonByText(el, "OpenAI"));
    await click(buttonByText(el, "Ollama"));
    expect(client.automationAiModels).toHaveBeenCalledTimes(2);
    await act(async () => finishOld({ ok: true, models: ["stale-model"] }));
    const options = [...el.querySelectorAll<HTMLOptionElement>("select#automation-ai-model option")].map((option) => option.value);
    expect(options).toContain("current-model");
    expect(options).not.toContain("stale-model");
  });

  it("AI 연결: 같은 서버의 경로나 키를 편집하면 이전 목록과 진행 중인 응답을 버린다", async () => {
    const client = fakeClient();
    let finishOld!: (result: AutomationAiModelsResult) => void;
    client.automationAiModels.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    setValue(el.querySelector("#automation-ai-url"), "http://localhost:11434/other");
    await act(async () => finishOld({ ok: true, models: ["stale-model"] }));
    expect(el.querySelector("select#automation-ai-model")).toBeNull();

    blur(el.querySelector("#automation-ai-url"));
    await flush();
    expect(el.querySelector("select#automation-ai-model")).toBeTruthy();
    setValue(el.querySelector("#automation-ai-key"), "new-key");
    expect(el.querySelector("select#automation-ai-model")).toBeNull();
  });

  it("AI 연결: 모델 목록을 못 불러오면 원인을 보이고 직접 입력하게 한다", async () => {
    const client = fakeClient();
    client.automationAiModels.mockResolvedValueOnce({ ok: false, models: [], message: "HTTP 404 Not Found" });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    // 로컬 서버는 키 없이 부르므로 고르자마자 불러 본다.
    await click(buttonByText(el, "Ollama"));
    expect(client.automationAiModels).toHaveBeenCalledWith({ base_url: "http://localhost:11434/v1", api_key: null });
    expect(el.textContent).toContain(t("automation.ai.models.failed", { message: "HTTP 404 Not Found" }));
    expect(el.querySelector("input#automation-ai-model")).toBeTruthy();

    // 다시 불러오기 버튼은 같은 값이어도 부른다.
    await click(buttonByText(el, t("automation.ai.models.load")));
    expect(client.automationAiModels).toHaveBeenCalledTimes(2);
    expect(el.querySelector("select#automation-ai-model")).toBeTruthy();
  });

  it("직접 입력으로 멈춘 터미널은 입력이 없으면 언제 다시 시작하는지 보이고, 그 시간을 고를 수 있다", async () => {
    const client = fakeClient({
      rules: [
        rule({
          targets: [
            {
              session_id: "sess-a",
              phase: "paused",
              fires: 2,
              next_fire_at_ms: Date.now() + 90_000,
              reason_code: "user-input",
            },
          ],
        }),
      ],
      history: [],
    });
    const el = await render(client);
    expect(el.textContent).toContain(t("automation.reason.user-input"));
    expect(el.textContent).toMatch(new RegExp(t("automation.list.resumeIn", { time: "(.+)" })));

    await click(buttonByText(el, t("automation.list.edit")));
    const select = el.querySelector<HTMLSelectElement>("#automation-resume-after");
    expect(select?.value).toBe("120000");
    act(() => {
      select!.value = "0";
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select?.value).toBe("0");
  });

  it("AI 규칙: 목록에 목표와 AI가 멈춘 이유를 보이고, 멈춘 터미널을 재개한다", async () => {
    const client = fakeClient(
      {
        rules: [
          rule({
            spec: { ...rule().spec, text: "", writer: { goal: "Ship the importer" } },
            targets: [
              {
                session_id: "sess-a",
                phase: "paused",
                fires: 3,
                reason_code: "ai-hold",
                detail: "the agent asks which database to use",
              },
            ],
          }),
        ],
        history: [
          {
            rule_id: "r-1",
            change: "failed",
            session_id: "sess-a",
            reason_code: "ai-error",
            detail: "HTTP 401 Unauthorized: bad key",
            at_ms: 5,
          },
        ],
      },
      { base_url: "https://api.example.com/v1", model: "gpt-test", has_key: true },
    );
    const el = await render(client);
    expect(el.querySelector(".automation-rule-text")?.textContent).toContain(
      t("automation.list.aiGoal", { goal: "Ship the importer" }),
    );
    expect(el.querySelector(".automation-phase")?.textContent).toContain(t("automation.reason.ai-hold"));
    expect(el.querySelector(".automation-target-detail")?.textContent).toBe("the agent asks which database to use");
    await openHistory(el);
    expect(el.querySelector(".automation-history-detail")?.textContent).toBe("HTTP 401 Unauthorized: bad key");
    await click(buttonByText(el, t("automation.list.resume")));
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "resume" });

    // 편집하면 AI가 작성으로 열리고, 이미 있는 연결을 보인다.
    await click(buttonByText(el, t("automation.list.edit")));
    expect(el.querySelector<HTMLInputElement>('input[name="automation-text-mode"][value="ai"]')?.checked).toBe(true);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("Ship the importer");
    expect(el.querySelector(".automation-ai-summary")?.textContent).toContain("gpt-test");
  });

  it("AI 연결 조회 실패 후 목표를 보존하고, 재조회가 성공해야 규칙을 만들 수 있다", async () => {
    const client = fakeClient();
    let finish!: (result: AutomationAiConfigResult) => void;
    client.automationAiGet
      .mockRejectedValueOnce(new Error("connection interrupted"))
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal, "미완료 테스트를 수정해줘");
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const form = el.querySelector<HTMLFormElement>(".automation-form")!;
    expect(el.querySelector(".automation-ai [role=alert]")?.textContent).toContain("connection interrupted");
    expect(submit.disabled).toBe(true);
    act(() => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(client.automationCreate).not.toHaveBeenCalled();

    await click(buttonByText(el, t("automation.ai.retryLoad")));
    expect(client.automationAiGet).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain(t("automation.ai.loading"));
    expect(submit.disabled).toBe(true);
    expect(buttonByText(el, t("automation.ai.retryLoad"))).toBeUndefined();
    await act(async () => finish({ config: { base_url: "http://localhost/v1", model: "local", has_key: false } }));
    expect(el.querySelector(".automation-ai [role=alert]")).toBeNull();
    expect(goal.value).toBe("미완료 테스트를 수정해줘");
    expect(submit.disabled).toBe(false);
    expect(client.automationCreate).not.toHaveBeenCalled();
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.writer?.goal).toBe("미완료 테스트를 수정해줘");
  });

  it("구 데몬이 AI 연결을 모르면 재시작을 안내한다", async () => {
    const client = fakeClient();
    client.automationAiGet.mockRejectedValue(new Error('unknown method "automation.ai.get"'));
    const el = await render(client);
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    expect(el.textContent).toContain(t("automation.ai.unsupported"));
    expect(buttonByText(el, t("automation.ai.retryLoad"))).toBeUndefined();
    setValue(el.querySelector("#automation-goal"), "anything");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it("세부 설정은 처음에 접혀 있고 설정 오류가 있으면 펼쳐진다", async () => {
    const el = await render(fakeClient());
    const advanced = el.querySelector<HTMLDetailsElement>(".automation-advanced")!;
    expect(advanced.open).toBe(false);
    setValue(el.querySelector("#automation-text"), "continue");
    setValue(el.querySelector("#automation-max"), "0");
    await click(el.querySelector('button[type="submit"]'));
    expect(advanced.open).toBe(true);
    expect(el.querySelector('[role="alert"]')?.textContent).toBe(t("automation.error.maxFires"));
  });

  it("구 데몬이면 재시작을 안내하고 만들기를 잠근다", async () => {
    const client = fakeClient();
    client.automationList.mockRejectedValue(new Error('unknown method "automation.list"'));
    const el = await render(client);
    expect(el.querySelector(".automation-notice")?.textContent).toBe(t("automation.unsupported"));
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  });
});
