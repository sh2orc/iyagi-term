/**
 * 자동 입력 화면 — happy-dom(*.dom.test.tsx).
 *
 * 폼이 계약 모양 그대로 automation.create를 부르는지, 자기 발동 규칙은 보내기 전에 막는지,
 * 목록이 대상별 보류 이유를 보이고 멈춤·삭제(두 번 누르기)를 보내는지, "한 번(시각)"이
 * 터미널마다 schedule.create로 가는지, Esc가 칸에서는 빠져나오기만 하는지를 고정한다.
 */

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { usePreferences } from "../../store/preferences";
import type { AutomationAiConfig } from "../../generated/AutomationAiConfig";
import type { AutomationAiConfigResult } from "../../generated/AutomationAiConfigResult";
import type { AutomationAiSetParams } from "../../generated/AutomationAiSetParams";
import type { AutomationAiModelsParams } from "../../generated/AutomationAiModelsParams";
import type { AutomationAiModelsResult } from "../../generated/AutomationAiModelsResult";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationCommitRequest } from "../../generated/AutomationCommitRequest";
import type { AutomationCommitResult } from "../../generated/AutomationCommitResult";
import type { AutomationDeleteParams } from "../../generated/AutomationDeleteParams";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import type { AutomationFieldRequest } from "../../generated/AutomationFieldRequest";
import { mockFieldReport } from "../daemon/mockFields";
import type { ScheduleCancelParams } from "../../generated/ScheduleCancelParams";
import type { ScheduleCreateParams } from "../../generated/ScheduleCreateParams";
import type { ScheduledCommand } from "../../generated/ScheduledCommand";
import * as displayPath from "../terminal/displayPath";
import * as handoff from "../terminal/handoff";
import { useHandoffRules } from "../terminal/autoHandoff";
import type { HandoffRule } from "../daemon/client";
import type { HandoffController } from "./quickHandoff";
import { gridLayout, makeLeaf } from "../terminal/splitTree";
import { type DaemonClient, RpcClientError } from "../daemon/client";
import { startAutomationSync, useAutomationStore } from "./automationStore";
import { MockDaemonClient } from "../daemon/mockClient";
import { specFromForm } from "./automationForm";
import { automationFailureText } from "./automationLoopStatus";
import * as auditMask from "./auditMask";
import { useScheduleStore } from "../schedule/scheduleStore";
import * as scheduleText from "../schedule/scheduleText";
import { failedHistoryQuery, historyFilterCatalog, historyPageRecovery } from "./auditPages";
import { AutomationPage, historyFilterOptions, HistoryFilterReset, HistoryPageReload, proposalTimelines, type AutomationPageClient } from "./AutomationPage";
import { endTimeText } from "./automationSpec";
import { AutomationBadge } from "./AutomationBadge";
import { AutomationButton } from "./AutomationButton";
import { AuditTools } from "./AuditTools";
import { clearTerminalActivity, recordSessionOutput } from "../terminal/activity";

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
    automationCreate: vi.fn<DaemonClient["automationCreate"]>(async ({ spec }) => rule({ spec, targets: [] })),
    automationList: vi.fn(async () => list),
    automationUpdate: vi.fn(async (params: AutomationUpdateParams) => {
      if (params.spec) return rule({ rule_id: params.rule_id, spec: params.spec });
      if (params.action !== "fire_now" || !params.request_id) return { ...rule(), rule_id: params.rule_id };
      const ids = params.expected_session_ids ?? ["sess-a"];
      return {
        ...rule(), rule_id: params.rule_id,
        targets: ids.map(session_id => ({
          session_id, phase: "watching" as const, fires: 0,
          manual_fire: { request_id: params.request_id!, status: "pending" as const, target_count: ids.length },
        })),
      };
    }),
    automationDelete: vi.fn(async (_params: AutomationDeleteParams) => ({ deleted: true })),
    scheduleCreate: vi.fn(async (_params: ScheduleCreateParams) => ({ schedule_id: "sch-1" })),
    scheduleList: vi.fn(async (): Promise<ScheduledCommand[]> => []),
    scheduleCancel: vi.fn(async (_params: ScheduleCancelParams) => ({ cancelled: true })),
  } satisfies AutomationPageClient;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function render(client: AutomationPageClient, handoffController?: HandoffController): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<AutomationPage client={client} handoffController={handoffController} />);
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

function spyOnHistoryTime() {
  // Intl.DateTimeFormat.format은 인스턴스에 묶인 함수를 돌려주는 접근자다.
  const prototype: { readonly format: unknown } = Intl.DateTimeFormat.prototype;
  const format = vi.fn((date: number | Date) => String(date));
  vi.spyOn(prototype, "format", "get").mockReturnValue(format);
  return format;
}

function buttonByText(el: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...el.querySelectorAll("button")].find((button) => button.textContent?.trim() === text);
}

/** 규칙 목록 쪽의 "불러오는 중" 안내(첫 불러오기·다시 시도). 목록에는 다른 status 역할(규칙 개수, 카드 안 상태)도 있어 글자로 가린다. */
function loadingNotice(side: Element): Element | null {
  return [...side.querySelectorAll('[role="status"]')].find(node => node.textContent === t("automation.list.loading")) ?? null;
}

function linkedDescriptions(control: Element): string[] {
  const ids = control.getAttribute("aria-describedby")?.split(/\s+/) ?? [];
  return ids.map(id => {
    const description = document.getElementById(id);
    expect(description, id).not.toBeNull();
    return description!.textContent ?? "";
  });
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
    homeDir: null,
    automationLeafId: "a",
    modal: null,
    toast: null,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  clearTerminalActivity("sess-a");
  root = null;
  container?.remove();
  container = null;
  // 화면 상태(검색어·열린 초안·스크롤)도 초기화한다 — 화면을 떠나도 유지되는 값이라 시험 사이에 새면 안 된다.
  useAutomationStore.setState({ rules: [], reviewRequests: [], history: [], loaded: false, unsupported: false, error: null, draft: null,
    providerPaused: false, providerRevision: null, ruleQuery: "", ruleStatusFilter: "all", ruleSort: "priority", terminalQuery: "", openDraft: null, listScrollTop: 0 });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  useHandoffRules.setState({ rules: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function confirmationKey(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  act(() => { document.activeElement!.dispatchEvent(event); });
  return event.defaultPrevented;
}

// happy-dom은 키보드의 기본 버튼 활성화를 합성하지 않는다.
async function enterOnFocus(repeat = false) {
  const focused = document.activeElement;
  if (!confirmationKey("Enter", { repeat }) && focused instanceof HTMLButtonElement) await click(focused);
}

describe("기록 관리 확인창", () => {
  it.each(["성공", "실패"])("전체 삭제 요청 후 연결을 바꾸면 이전 %s 응답으로 새 기록을 갱신하지 않는다", async outcome => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const manage = vi.fn(async () => {
      await pending;
      if (outcome === "실패") throw new Error("failed");
      return 2;
    });
    const reload = vi.fn();
    const page = {
      history: [], total: 2, matched: 2, pending_save: false, retention_days: 0, revision: "v1",
      next_before: null, catalog: [], catalog_next: null,
    };
    const host = document.body.appendChild(document.createElement("div"));
    container = host;
    root = createRoot(host);
    const renderTools = (client: AutomationPageClient) =>
      act(() => root!.render(<AuditTools client={client} filter={{}} reload={reload} page={page} />));
    renderTools({ ...fakeClient(), automationHistoryManage: manage });
    const opener = buttonByText(host, t("automation.history.clear"))!;
    await click(opener);
    await click(buttonByText(host, t("automation.history.confirmClear")));
    expect(manage).toHaveBeenCalledTimes(1);
    renderTools({ ...fakeClient(), automationHistoryManage: vi.fn(async () => 2) });
    expect.soft(opener.disabled).toBe(false);
    await act(async () => finish());
    expect(reload).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe("");
  });

  it.each(["client", "revision", "total", "pending", "loading"])("전체 삭제 확인 중 대상이 바뀌면 이전 확인을 취소한다 (%s)", async change => {
    const manage = vi.fn(async () => 2);
    const client = { ...fakeClient(), automationHistoryManage: manage };
    const page = {
      history: [], total: 2, matched: 2, pending_save: false, retention_days: 0, revision: "v1",
      next_before: null, catalog: [], catalog_next: null,
    };
    const host = document.body.appendChild(document.createElement("div"));
    container = host;
    root = createRoot(host);
    const reload = vi.fn();
    const renderTools = (target: typeof client, snapshot?: typeof page) =>
      act(() => root!.render(<AuditTools client={target} filter={{}} reload={reload} page={snapshot} />));
    renderTools(client, page);
    const opener = buttonByText(host, t("automation.history.clear"))!;
    await click(opener);
    const dialog = host.querySelector<HTMLDialogElement>("dialog[open]")!;
    const confirm = buttonByText(dialog, t("automation.history.confirmClear"))!;
    const next = change === "client" ? { ...fakeClient(), automationHistoryManage: vi.fn(async () => 2) } : client;
    const snapshot = {
      ...page, revision: change === "revision" ? "v2" : "v1",
      total: change === "total" ? 3 : page.total, pending_save: change === "pending",
    };
    renderTools(next, change === "loading" ? undefined : snapshot);
    if (dialog.open) await click(confirm);
    expect(manage).not.toHaveBeenCalled();
    expect(next.automationHistoryManage).not.toHaveBeenCalled();
    expect(dialog.open).toBe(false);

    renderTools(next, { ...snapshot, pending_save: false });
    await click(opener);
    await click(buttonByText(dialog, t("automation.history.confirmClear")));
    expect(next.automationHistoryManage).toHaveBeenCalledTimes(1);
    expect(next.automationHistoryManage).toHaveBeenCalledWith({
      action: "clear", revision: snapshot.revision, days: null, confirm: true,
    });
  });

  it.each(["clear", "apply"] as const)("%s 확인창은 취소에서 시작하고 두 방향을 순환한 뒤 호출 단추로 돌아간다", async action => {
    const manage = vi.fn(async () => 1);
    const client = { ...fakeClient(), automationHistoryManage: manage };
    const host = document.body.appendChild(document.createElement("div"));
    container = host;
    root = createRoot(host);
    act(() => root!.render(<AuditTools client={client} filter={{}} reload={vi.fn()} page={{
      history: [], total: 2, matched: 2, pending_save: false, retention_days: 0, revision: "test",
      next_before: null, catalog: [], catalog_next: null,
    }} />));
    const period = host.querySelector("select")!;
    expect(host.querySelector("label")!.htmlFor).toBe(period.id);
    act(() => {
      period.value = "7";
      period.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const opener = buttonByText(host, t(`automation.history.${action}`))!;
    expect(opener.getAttribute("aria-haspopup")).toBe("dialog");
    await click(opener);
    const dialog = host.querySelector<HTMLDialogElement>("dialog[open]")!;
    const [cancel, confirm] = dialog.querySelectorAll("button");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe(opener.textContent);
    expect(linkedDescriptions(confirm)).toEqual([dialog.querySelector("p")!.textContent]);
    expect(linkedDescriptions(dialog)).toEqual(linkedDescriptions(confirm));
    expect(document.activeElement).toBe(cancel);
    for (const shiftKey of [false, true]) {
      expect(confirmationKey("Tab", { shiftKey })).toBe(true);
      expect(document.activeElement).toBe(confirm);
      expect(confirmationKey("Tab", { shiftKey })).toBe(true);
      expect(document.activeElement).toBe(cancel);
    }
    confirmationKey("Escape", { isComposing: true });
    expect(dialog.open).toBe(true);
    expect(confirmationKey("Escape")).toBe(true);
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
    await click(opener);
    act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
    expect(manage).not.toHaveBeenCalled();
  });
});

describe("터미널 자동 입력 배지", () => {
  it.each(["ai-auth", "ai-rejected", "ai-max-tokens", "ai-quota"])("%s로 멈춘 터미널과 원인을 표시하고 복구 후 경고를 지운다", async (reason) => {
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
    expect(retrying.textContent).toContain("재시도 대기");
    expect(retrying.getAttribute("aria-label")).toContain(t("automation.reason.ai-rate-limited"));
    expect(paused.classList.contains("held")).toBe(true);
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
  it("FULL ACCESS가 건너뛴 변경은 상태만 표시하고 커밋 승인을 요청하지 않는다", async () => {
    const ai = rule({
      spec: { ...rule().spec, full_access: true, writer: { goal: "파서 복구" }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 2, progress: {
        completed: "빈 줄 처리", remaining: "", blocker: "", basis: "", strategy_change: false,
        steps: [], commit_skipped: true, last_commit: "abcdef12345678", last_commit_by_ai: true,
      } }],
    });
    const el = await render({ ...fakeClient({ rules: [ai], history: [] }), automationCommit: vi.fn() });
    expect(el.textContent).toContain(t("automation.commit.skipped"));
    expect(el.textContent).toContain(t("automation.commit.lastAi", { oid: "abcdef1234" }));
    expect(el.querySelector("[data-commit-review]")).toBeNull();
    expect(el.querySelector(".automation-call-budget")).toBeNull();
  });

  it("커밋 파일 선택 한도를 채우고 다음 파일로 이동하면 새 목록에 초점이 남는다", async () => {
    const ai = rule({
      spec: { ...rule().spec, writer: { goal: "변경 검토", suggest_commits: true }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 2, progress: {
        completed: "", remaining: "", blocker: "", basis: "", strategy_change: false,
        steps: [], commit: { id: "pick", message: "", count: 25 },
      } }],
    });
    const paths = Array.from({ length: 25 }, (_, i) => `src/${i}.ts`);
    const automationCommit = vi.fn(async ({ action }: AutomationCommitRequest): Promise<AutomationCommitResult> => {
      if (action.kind !== "files") throw new Error(action.kind);
      return {
        kind: "files", repo: "/work", branch: "main", head: "abc", offset: action.offset,
        total: paths.length, max_files: 24, paths: paths.slice(action.offset, action.offset + 24),
      };
    });
    const el = await render({ ...fakeClient({ rules: [ai], history: [] }), automationCommit });
    await click(buttonByText(el, t("automation.commit.pick")));
    const files = () => el.querySelector<HTMLElement>(".automation-commit-files")!;
    for (const box of files().querySelectorAll("input")) await click(box);
    const next = buttonByText(el, t("automation.commit.next"))!;
    next.focus();
    await click(next);
    expect(files().textContent).toContain("src/24.ts");
    expect(files().querySelector("input")?.disabled).toBe(true);
    expect(document.activeElement === files()).toBe(true);
    const prev = buttonByText(el, t("automation.commit.prev"))!;
    prev.focus();
    await click(prev);
    expect(files().querySelectorAll("input:checked")).toHaveLength(24);
    expect(document.activeElement === files().querySelector("input")).toBe(true);
  });

  it("큰 커밋은 페이지를 넘겨도 검토 대상을 유지하고 새 diff를 확인한 파일만 승인한다", async () => {
    const ai = rule({
      spec: { ...rule().spec, writer: { goal: "파서 복구", suggest_commits: true }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 2, progress: {
        completed: "빈 줄 처리", remaining: "", blocker: "", basis: "", strategy_change: false,
        steps: [], commit: { id: "pick", message: "", count: 25 }, last_commit: "abcdef12345678",
        commit_mixed_blocked: true,
      } }],
    });
    const repo = { repo: "/work", branch: "main", head: "abc" };
    const automationCommit = vi.fn(async ({ action }: AutomationCommitRequest): Promise<AutomationCommitResult> => {
      if (action.kind === "files") return {
        ...repo, kind: "files", offset: action.offset, total: 25, max_files: 24,
        paths: action.offset === 0 ? Array.from({ length: 24 }, (_, i) => `src/${i}.ts`) : ["new.ts"],
      };
      if (action.kind === "preview") {
        if (!action.paths) throw new RpcClientError("INVALID_STATE", "limit", false, { reason_code: "commit_limit" });
        return {
          ...repo, kind: "preview", ticket: "subset", excluded: 0,
          files: action.paths.map<[string, string]>(path => [path, "--- old\n+++ new\n@@ -1 +1 @@\n-old\n+new\n"]),
        };
      }
      return { kind: "committed", oid: "abc123456789" };
    });
    const el = await render({ ...fakeClient({ rules: [ai], history: [] }), automationCommit });
    expect(el.textContent).toContain(t("automation.commit.mixedBlocked"));
    await click(buttonByText(el, t("automation.commit.show")));
    expect(el.textContent).toContain(t("automation.commit.limit"));
    await click(el.querySelector('.automation-commit input[type="checkbox"]'));
    const next = buttonByText(el, t("automation.commit.next"))!;
    next.focus();
    await click(next);
    const newFile = el.querySelector<HTMLInputElement>('.automation-commit input[type="checkbox"]')!;
    expect(document.activeElement === newFile).toBe(true);
    await click(newFile);
    const review = buttonByText(el, t("automation.commit.reviewChosen"))!;
    review.focus();
    await click(review);
    expect(document.activeElement === el.querySelector('.automation-commit-diff input[type="checkbox"]')).toBe(true);
    expect(automationCommit.mock.calls.at(-1)?.[0].action).toEqual({
      kind: "preview", paths: ["src/0.ts", "new.ts"],
    });
    expect(el.querySelectorAll(".automation-commit pre")).toHaveLength(2);
    expect(el.querySelector(".automation-commit-stat")?.textContent).toBe("+1 −1");
    expect(el.querySelector(".automation-commit input:checked")).toBeNull();
    await click(el.querySelector('.automation-commit input[type="checkbox"]'));
    expect(buttonByText(el, t("automation.commit.approve", { n: 1 }))!.disabled).toBe(true);
    setValue(el.querySelector('.automation-commit input[type="text"]'), "fix: 빈 줄");
    await click(buttonByText(el, t("automation.commit.approve", { n: 1 })));
    expect(automationCommit.mock.calls.at(-1)?.[0].action).toEqual({
      kind: "approve", ticket: "subset", paths: ["src/0.ts"], message: "fix: 빈 줄",
    });
  });

  it("커밋 제안은 미리보기에서 직접 선택한 변경과 수정한 메시지만 승인한다", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const ai = rule({
      spec: { ...rule().spec, writer: { goal: "파서 복구", suggest_commits: true }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 2, progress: {
        completed: "빈 줄 처리", remaining: "", blocker: "", basis: "", strategy_change: false, steps: [],
        commit: { id: "p1", message: "fix: 빈 줄 처리", count: 2 },
      } }],
    });
    const automationCommit = vi.fn(async ({ action }: AutomationCommitRequest): Promise<AutomationCommitResult> => {
      if (action.kind === "preview") return {
        kind: "preview", ticket: "t1", repo: "/work", branch: "topic", head: "abc", excluded: 0,
        files: [["parser.ts", "+skip()"], ["unrelated.ts", "+other()"]],
      };
      if (action.kind === "approve") throw new RpcClientError("INVALID_STATE", "stale", false, { reason_code: "commit_stale" });
      return { kind: "dismissed" };
    });
    const el = await render({ ...fakeClient({ rules: [ai], history: [] }), automationCommit });
    expect(automationCommit).not.toHaveBeenCalled();
    await click(buttonByText(el, t("automation.commit.show")));
    expect(el.textContent).toContain("+skip()");
    expect(buttonByText(el, t("automation.commit.approve", { n: 0 }))!.disabled).toBe(true);
    await click(el.querySelector('.automation-commit input[type="checkbox"]'));
    // 직접 편집한 제목도 보이지 않는 문자뿐이면 빈 제안과 같이 취급한다.
    const approve = buttonByText(el, t("automation.commit.approve", { n: 1 }))!;
    setValue(el.querySelector('.automation-commit input[type="text"]'), " \u200b \u200d ");
    expect(approve.disabled).toBe(true);
    await click(approve);
    expect(automationCommit).toHaveBeenCalledTimes(1);
    setValue(el.querySelector('.automation-commit input[type="text"]'), "fix: CSV 빈 줄 처리");
    expect(approve.disabled).toBe(false);
    // 절전 해제 직후 만료 타이머가 아직 실행되지 않아도 이전 승인은 보낼 수 없다.
    now.mockReturnValue(1_120_000);
    await click(buttonByText(el, t("automation.commit.approve", { n: 1 })));
    expect(automationCommit).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain(t("automation.commit.expired"));
    await click(buttonByText(el, t("automation.commit.show")));
    expect(el.querySelector(".automation-commit input:checked")).toBeNull();
    expect(el.querySelector<HTMLInputElement>('.automation-commit input[type="text"]')?.value)
      .toBe("fix: CSV 빈 줄 처리");
    await click(el.querySelector('.automation-commit input[type="checkbox"]'));
    await click(buttonByText(el, t("automation.commit.approve", { n: 1 })));
    expect(automationCommit).toHaveBeenLastCalledWith({
      rule_id: "r-1", session_id: "sess-a", proposal_id: "p1",
      action: { kind: "approve", ticket: "t1", paths: ["parser.ts"], message: "fix: CSV 빈 줄 처리" },
    });
    expect(el.textContent).toContain(t("automation.commit.stale"));
    expect(el.querySelector(".automation-commit pre")).toBeNull();
    expect(automationCommit).toHaveBeenCalledTimes(3);
  });

  function commitRule(id: string, message: string, lastCommit?: string) {
    return rule({
      spec: { ...rule().spec, writer: { goal: "파서 복구", suggest_commits: true }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 2, progress: {
        completed: "빈 줄 처리", remaining: "", blocker: "", basis: "", strategy_change: false, steps: [],
        commit: { id, message, count: 1 }, last_commit: lastCommit,
      } }],
    });
  }

  it("AI 커밋 검토를 접으면 변경 보기로 초점이 돌아가고 다시 열면 수정한 제목만 유지한다", async () => {
    const automationCommit = vi.fn(async ({ action }: AutomationCommitRequest): Promise<AutomationCommitResult> => {
      if (action.kind !== "preview") throw new Error("unexpected commit action");
      return { kind: "preview", ticket: "t1", repo: "/work", branch: "topic", head: "abc", excluded: 0,
        files: [["parser.ts", "+skip()"]] };
    });
    const el = await render({ ...fakeClient({ rules: [commitRule("p1", "fix: 파서")], history: [] }), automationCommit });
    const review = el.querySelector<HTMLElement>(".automation-commit")!;
    const editor = () => review.querySelector<HTMLInputElement>('input[type="text"]');
    await click(buttonByText(review, t("automation.commit.show")));
    setValue(editor(), "fix: 빈 행 건너뛰기");
    await click(review.querySelector('input[type="checkbox"]'));
    const close = buttonByText(review, t("automation.commit.close"))!;
    close.focus();
    await click(close);
    expect(editor()).toBeNull();
    const show = buttonByText(review, t("automation.commit.show"))!;
    expect(document.activeElement === show).toBe(true);
    await click(show);
    expect(editor()?.value).toBe("fix: 빈 행 건너뛰기");
    expect(review.querySelector("input:checked")).toBeNull();
    expect(automationCommit.mock.calls.map(([request]) => request.action.kind)).toEqual(["preview", "preview"]);
  });

  it.each(["적용", "취소"])("새 AI 커밋 제안을 %s할 때까지 작성 중인 메시지를 보존한다", async decision => {
    const automationCommit = vi.fn(async ({ proposal_id, action }: AutomationCommitRequest): Promise<AutomationCommitResult> => {
      if (action.kind === "preview") return {
        kind: "preview", ticket: `ticket-${proposal_id}`, repo: "/work", branch: "topic", head: "abc", excluded: 0,
        files: [["parser.ts", "+skip()"]],
      };
      return { kind: "committed", oid: "abc123456789" };
    });
    const list = { rules: [commitRule("p1", "fix: 빈 줄 처리")], history: [] };
    const el = await render({ ...fakeClient(list), automationCommit });
    const review = () => el.querySelector<HTMLElement>(".automation-commit")!;
    const field = () => review().querySelector<HTMLInputElement>('input[type="text"]');
    const edited = "fix: CSV 빈 행 건너뛰기";
    const suggested = "fix: 빈 행과 주석 무시";
    await click(buttonByText(review(), t("automation.commit.show")));
    expect(field()?.value).toBe("fix: 빈 줄 처리");
    setValue(field(), edited);
    await click(review().querySelector('input[type="checkbox"]'));
    field()!.focus();

    list.rules = [commitRule("p2", suggested)];
    act(() => useAutomationStore.setState({ rules: list.rules }));
    expect(review().querySelector("pre")).toBeNull();
    expect(field()?.value).toBe(edited);
    expect(document.activeElement).toBe(field());
    expect(review().querySelector('[role="status"]')?.textContent).toContain(suggested);
    await click(buttonByText(review(), t("automation.commit.show")));
    expect(field()?.value).toBe(edited);
    expect(review().querySelector("input:checked")).toBeNull();
    await click(buttonByText(review(), t(decision === "적용" ? "automation.commit.applySuggestion" : "automation.form.cancel")));
    const expected = decision === "적용" ? suggested : edited;
    expect(field()?.value).toBe(expected);
    expect(buttonByText(review(), t("automation.commit.applySuggestion"))).toBeUndefined();
    expect(automationCommit).toHaveBeenCalledTimes(2);

    await click(review().querySelector('input[type="checkbox"]'));
    await click(buttonByText(review(), t("automation.commit.approve", { n: 1 })));
    expect(automationCommit).toHaveBeenLastCalledWith({
      rule_id: "r-1", session_id: "sess-a", proposal_id: "p2",
      action: { kind: "approve", ticket: "ticket-p2", paths: ["parser.ts"], message: expected },
    });
  });

  it("공백과 너비 없는 문자뿐인 AI 커밋 제안으로 편집 내용을 덮지 않는다", async () => {
    const automationCommit = vi.fn(async (): Promise<AutomationCommitResult> => ({
      kind: "preview", ticket: "t1", repo: "/work", branch: "topic", head: "abc", excluded: 0,
      files: [["parser.ts", "+skip()"]],
    }));
    const el = await render({ ...fakeClient({ rules: [commitRule("p1", "처음")], history: [] }), automationCommit });
    const field = () => el.querySelector<HTMLInputElement>('.automation-commit input[type="text"]');
    await click(buttonByText(el, t("automation.commit.show")));
    setValue(field(), "직접 작성한 제목");
    act(() => useAutomationStore.setState({ rules: [commitRule("p2", " \u200b \u200d ")] }));
    expect(buttonByText(el, t("automation.commit.applySuggestion"))).toBeUndefined();
    await click(buttonByText(el, t("automation.commit.show")));
    expect(field()?.value).toBe("직접 작성한 제목");

    const valid = "fix: 👩‍💻 표시";
    act(() => useAutomationStore.setState({ rules: [commitRule("p3", valid)] }));
    await click(buttonByText(el, t("automation.commit.applySuggestion")));
    await click(buttonByText(el, t("automation.commit.show")));
    expect(field()?.value).toBe(valid);
  });

  it("직접 비운 메시지에는 최신 제안만 적용하고 커밋 후 남은 파일은 새 메시지로 시작한다", async () => {
    const automationCommit = vi.fn(async (): Promise<AutomationCommitResult> => ({
      kind: "preview", ticket: "t1", repo: "/work", branch: "topic", head: "abc", excluded: 0,
      files: [["parser.ts", "+skip()"]],
    }));
    const el = await render({ ...fakeClient({ rules: [commitRule("p1", "처음")], history: [] }), automationCommit });
    const field = () => el.querySelector<HTMLInputElement>('.automation-commit input[type="text"]');
    await click(buttonByText(el, t("automation.commit.show")));
    setValue(field(), "");
    act(() => useAutomationStore.setState({ rules: [commitRule("p2", "이전 제안")] }));
    act(() => useAutomationStore.setState({ rules: [commitRule("p3", "최신 제안")] }));
    expect(field()?.value).toBe("");
    expect(el.querySelector(".automation-commit")?.textContent).not.toContain("이전 제안");
    await click(buttonByText(el, t("automation.commit.applySuggestion")));
    expect(automationCommit).toHaveBeenCalledTimes(1);
    await click(buttonByText(el, t("automation.commit.show")));
    expect(field()?.value).toBe("최신 제안");

    act(() => useAutomationStore.setState({ rules: [commitRule("remaining", "", "abc123456789")] }));
    await click(buttonByText(el, t("automation.commit.show")));
    expect(field()?.value).toBe("");
    expect(buttonByText(el, t("automation.commit.applySuggestion"))).toBeUndefined();
  });

  it("대상별 작업 요약과 최근 지시의 추정 결과를 펼쳐 본다", async () => {
    const ai = rule({
      spec: { ...rule().spec, writer: { goal: "파서 복구" }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 2, progress: {
        completed: "원인 확인", remaining: "빈 줄 처리", blocker: "누락된 분기",
        basis: "빈 줄에서 중단", strategy_change: true, steps: [
          { instruction: "실패 위치 확인", submitted: true, outcome: "success" },
          { instruction: "빈 줄 분기 추가", submitted: false, outcome: "unknown" },
        ],
      } }],
    });
    const el = await render(fakeClient({ rules: [ai], history: [] }));
    const panel = el.querySelector<HTMLDetailsElement>(".automation-work-progress")!;
    expect(panel.open).toBe(false);
    expect(panel.querySelector("dl, ol")).toBeNull();
    expect(panel.textContent).not.toContain("실패 위치 확인");
    await click(panel.querySelector("summary")!);
    expect(panel.open).toBe(true);
    for (const text of ["파서 복구", "원인 확인", "빈 줄 처리", "누락된 분기", "빈 줄에서 중단",
      t("automation.progress.strategy"), t("automation.progress.success"),
      t("automation.progress.typed"), "빈 줄 분기 추가"]) {
      expect(panel.textContent).toContain(text);
    }
  });

  it.each([
    ["2026-03-08T01:59:55-05:00", "2026-03-08T03:00:05.625-04:00"],
    ["2026-11-01T01:59:55-04:00", "2026-11-01T01:00:05.625-05:00"],
  ])("서머타임 경계에서도 저장된 반복 간격과 다음 실행까지의 경과 시간을 표시한다 (%s)", async (start, next) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(start));
    const repeat = rule({
      spec: { ...rule().spec, trigger: { kind: "every", interval_ms: 10_625 }, text: "", writer: { goal: "검사" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 1, next_fire_at_ms: Date.parse(next) }],
    });
    const el = await render(fakeClient({ rules: [repeat], history: [] }));
    const card = el.querySelector(".automation-rule")!;
    expect(card.querySelector(".automation-target-when")?.textContent).toBe(
      t("automation.list.next", { time: t("schedule.duration.s", { n: 11 }) }),
    );
    expect(card.querySelector(".automation-rule-meta")?.textContent).toContain(
      t("automation.trigger.every", { time: t("schedule.duration.s", { n: 10.625 }) }),
    );
  });

  it("AI 호출 잔량은 여러 터미널의 전송 횟수와 별개로 규칙당 한 번만 표시한다", async () => {
    const ai = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "CSV 정리" } },
      targets: [
        { session_id: "sess-a", phase: "watching", fires: 2 },
        { session_id: "sess-b", phase: "watching", fires: 3 },
      ],
    });
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const meter = () => el.querySelector('.automation-call-budget [role="meter"]');
    expect(meter()).toBeNull(); // A legacy daemon has no usage information.
    const refresh = async (remaining: number) => {
      client.automationList.mockResolvedValue({
        rules: [{ ...ai, call_budget: { remaining, limit: 20 } }], history: [],
      });
      await act(async () => useAutomationStore.getState().refresh(client));
    };
    await refresh(8);
    expect(el.querySelectorAll(".automation-call-budget")).toHaveLength(1);
    expect(meter()?.textContent).toBe(t("automation.budget.remaining", { remaining: 8, limit: 20 }));
    expect(meter()?.getAttribute("aria-valuemax")).toBe("20");
    await click(el.querySelector(".automation-call-budget summary"));
    expect(el.querySelector(".automation-call-budget p")?.textContent)
      .toBe(t("automation.budget.hint", { limit: 20 }));
    await refresh(1);
    expect(meter()?.getAttribute("aria-valuenow")).toBe("1");
    expect(el.querySelector(".automation-call-budget")?.hasAttribute("data-low")).toBe(true);
    await refresh(0);
    expect(meter()?.getAttribute("aria-valuenow")).toBe("0");
    expect(el.textContent).not.toContain(t("automation.reason.ai-budget"));
  });

  it("기록이 비어도 예산 소진과 초안 대기를 함께 보이고 재개 후 이전 경고를 지운다", async () => {
    const ai = rule({
      status: "paused",
      spec: { ...rule().spec, text: "", protected: true, writer: { goal: "CSV 정리" } },
      targets: [{ session_id: "sess-a", phase: "paused", reason_code: "ai-approval",
        review_status: "pending", pending_text: "다음 단계", fires: 0 }],
    });
    const client = fakeClient({ rules: [{ ...ai, call_budget: { remaining: 0, limit: 64 } }], history: [] });
    const el = await render(client);
    expect(el.querySelector(".automation-phase")?.textContent).toContain(t("automation.target.reviewPaused"));
    expect(el.textContent).toContain(t("automation.reason.ai-budget"));
    expect(buttonByText(el, t("automation.list.resume"))).toBeTruthy();
    client.automationList.mockResolvedValue({
      rules: [{ ...ai, status: "active", call_budget: { remaining: 64, limit: 64 } }], history: [],
    });
    await act(async () => useAutomationStore.getState().refresh(client));
    expect(el.textContent).not.toContain(t("automation.reason.ai-budget"));
    expect(el.querySelector(".automation-call-budget [role=meter]")?.getAttribute("aria-valuenow")).toBe("64");
  });

  it("예약된 한도 재연결은 멈춘 대상에도 카운트다운을 보이고 승인 대기에는 보이지 않는다", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const retryAt = 1_005_000;
    const quota = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "한도 복구" } },
      targets: [
        { session_id: "sess-a", phase: "paused", reason_code: "ai-quota", fires: 0, next_fire_at_ms: retryAt },
        { session_id: "sess-b", phase: "held", reason_code: "cli-quota", fires: 0, next_fire_at_ms: retryAt },
        { session_id: "sess-c", phase: "paused", reason_code: "ai-approval", review_status: "pending", fires: 0, next_fire_at_ms: retryAt },
      ],
    });
    const el = await render(fakeClient({ rules: [quota], history: [] }));
    const rows = el.querySelectorAll(".automation-target");
    const countdown = t("automation.list.next", { time: t("schedule.duration.s", { n: 5 }) });
    expect(rows[0].querySelector(".automation-target-when")?.textContent).toBe(countdown);
    expect(rows[1].querySelector(".automation-target-when")?.textContent).toBe(countdown);
    expect(rows[2].querySelector(".automation-target-when")).toBeNull();

    act(() => useAutomationStore.setState({ rules: [{ ...quota, status: "paused" }] }));
    expect(el.querySelector(".automation-target-when")).toBeNull();
  });

  it("AI 규칙의 한도 전환 선택을 해당 규칙과 터미널에 연결한다", async () => {
    const aiRule = rule();
    aiRule.spec = { ...aiRule.spec, writer: { goal: "Finish the parser" }, text: "" };
    useWorkbenchStore.setState(({ panes }) => ({ panes: { ...panes, a: { ...panes.a, cwd: "/work" } } }));
    const el = await render(fakeClient({ rules: [aiRule], history: [] }));
    await click(buttonByText(el, t("automation.handoff.choose")));
    expect(useWorkbenchStore.getState().modal).toMatchObject({
      kind: "handoff", automationRuleId: aiRule.rule_id, source: { sessionId: "sess-a", agent: "claude" },
    });
  });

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
    expect(el.querySelector<HTMLInputElement>("#automation-protected")?.checked).toBe(false);
    expect(el.querySelector("#automation-idle")).toBeNull();

    await click(el.querySelector('input[name="automation-trigger"][value="idle"]'));
    await click(buttonByText(el, t("automation.form.preset.continue")));
    setValue(el.querySelector("#automation-idle"), "3");
    expect(linkedDescriptions(el.querySelector("#automation-idle")!)).toContain(t("automation.form.idle.hint"));
    expect(linkedDescriptions(el.querySelector("#automation-stall")!)).toContain(t("automation.form.stallLimit.hint"));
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
        protected: false,
        full_access: false,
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

  it("FULL ACCESS는 체크만으로는 켜지지 않고, 확인 줄의 [켜기]를 눌러야 규칙에 실린다", async () => {
    const client = fakeClient();
    const el = await render(client);
    const box = () => el.querySelector<HTMLInputElement>("#automation-full-access");
    expect(box()).not.toBeNull();
    expect(box()?.checked).toBe(false);
    expect(linkedDescriptions(box()!)).toContain(t("automation.form.fullAccess.hint"));

    // 체크만 하면 켜지지 않고, 같은 자리에 확인 줄이 열린다.
    await click(box());
    expect(el.querySelector("#automation-full-access-note")?.textContent).toBe(t("automation.form.fullAccess.confirm"));
    expect(box()?.checked).toBe(false);
    expect(useAutomationStore.getState().draft?.fullAccess ?? false).toBe(false);

    const [, cancel] = [...el.querySelector("#automation-full-access-note")!.parentElement!.querySelectorAll("button")];
    await click(cancel);
    expect(box()?.checked).toBe(false);
    expect(el.textContent).not.toContain(t("automation.form.fullAccess.confirm"));

    // [켜기]를 눌러야 폼 값이 바뀌고, 저장된 규칙에 full_access가 실린다.
    await click(box());
    const [enable] = [...el.querySelector("#automation-full-access-note")!.parentElement!.querySelectorAll("button")];
    await click(enable);
    expect(box()?.checked).toBe(true);
    expect(linkedDescriptions(box()!)).toContain(t("automation.form.fullAccess.on"));

    await click(buttonByText(el, t("automation.form.preset.continue")));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    const created = client.automationCreate.mock.calls[0][0].spec as { full_access?: boolean | null };
    expect(created.full_access).toBe(true);
  });

  it.each(["edit", "copy", "goal"] as const)("FULL ACCESS 확인은 AI 규칙이나 목표가 바뀌면 닫힌다 (%s)", async mode => {
    const saved = rule({ spec: { ...rule().spec, text: "", writer: { goal: "저장된 목표" } } });
    const client = fakeClient({ rules: [saved], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const box = () => el.querySelector<HTMLInputElement>("#automation-full-access")!;
    const enable = () => buttonByText(el, t("automation.form.fullAccess.enable"));
    await click(box());
    expect(enable()).toBeTruthy();

    if (mode === "goal") {
      setValue(el.querySelector("#automation-goal"), "변경한 목표");
    } else {
      const card = el.querySelector<HTMLElement>(".automation-rule")!;
      await click(buttonByText(card, t(mode === "edit" ? "automation.list.edit" : "automation.list.copy")));
    }
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value)
      .toBe(mode === "goal" ? "변경한 목표" : "저장된 목표");
    expect(enable()).toBeUndefined();
    expect(box().checked).toBe(false);
    expect(linkedDescriptions(box())).toContain(t("automation.form.fullAccess.hint"));

    await click(box());
    await click(enable());
    expect(box().checked).toBe(true);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("FULL ACCESS를 켜면 입력만 하던 규칙도 Enter까지 전송하며 보호 모드 안내가 사라진다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.preset.continue")));
    const enter = () => [...el.querySelectorAll("label")].find(label =>
      label.textContent?.trim() === t("automation.form.submit"))!.querySelector("input")!;
    await click(enter());
    expect(enter().checked).toBe(false);
    await click(el.querySelector("#automation-protected"));
    await click(el.querySelector("#automation-full-access"));
    await click(buttonByText(el, t("automation.form.fullAccess.enable")));
    expect(enter().checked).toBe(true);
    expect(enter().disabled).toBe(true);
    expect(el.querySelector("#automation-protected")).toBeNull();
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledWith({ spec: expect.objectContaining({ full_access: true, submit: true }) });
  });

  it("AI 규칙 작성 중 FULL ACCESS를 켰다가 끄면 입력만 하도록 선택한 설정을 유지한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "테스트 결과 검토");
    const enter = el.querySelector<HTMLInputElement>("#automation-submit-enter")!;
    await click(enter);
    expect(enter.checked).toBe(false);

    await click(el.querySelector("#automation-full-access"));
    await click(buttonByText(el, t("automation.form.fullAccess.enable")));
    expect(enter.checked).toBe(true);
    expect(enter.disabled).toBe(true);
    await click(el.querySelector("#automation-full-access"));
    expect(enter.disabled).toBe(false);
    expect(enter.checked).toBe(false);
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.ai.insertMode"));

    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledWith({
      spec: expect.objectContaining({ full_access: false, submit: false, writer: { goal: "테스트 결과 검토" } }),
    });
  });

  it("FULL ACCESS에서는 커밋 제안이 자동 커밋으로 바뀌고 별도 승인 선택이 없다", async () => {
    const el = await render(fakeClient());
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    expect(el.textContent).toContain(t("automation.commit.enable"));
    await click(el.querySelector("#automation-full-access"));
    await click(buttonByText(el, t("automation.form.fullAccess.enable")));
    const automatic = el.querySelector<HTMLInputElement>('input[aria-describedby="automation-commit-hint"]')!;
    expect(automatic.checked).toBe(true);
    expect(automatic.closest("label")?.textContent).toContain(t("automation.commit.auto"));
    expect(linkedDescriptions(automatic)).toContain(t("automation.commit.delegated"));
    expect(el.querySelector("#automation-delegate-commits")).toBeNull();
    await click(automatic);
    expect(useAutomationStore.getState().draft?.suggestCommits).toBe(false);
    await click(el.querySelector("#automation-full-access"));
    expect(el.textContent).toContain(t("automation.commit.enable"));
    expect(el.textContent).not.toContain(t("automation.commit.auto"));
  });

  it("'응답이 끝나면' 규칙은 값 없는 조건으로 만든다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.preset.continue")));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.trigger).toEqual({ kind: "agent_done" });
  });

  it("IME 조합 중 Enter는 폼 기본 제출도 막고 조합 후에는 허용한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    const text = el.querySelector<HTMLTextAreaElement>("#automation-text")!;
    const form = text.closest("form")!;
    setValue(text, "계속");
    const enter = () => new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => { text.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    const composing = enter();
    act(() => { text.dispatchEvent(composing); });
    expect(composing.defaultPrevented).toBe(true);
    if (!composing.defaultPrevented) act(() => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(client.automationCreate).not.toHaveBeenCalled();
    act(() => { text.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    const finished = enter();
    act(() => { text.dispatchEvent(finished); });
    if (!finished.defaultPrevented) act(() => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it("같은 이름의 터미널도 선택기와 탭 전체 선택 버튼에서 구분해 읽는다", async () => {
    useWorkbenchStore.setState(({ panes }) => ({
      panes: {
        ...panes,
        a: { ...panes.a, agent: null, cwd: "/work" },
        b: { ...panes.b, agent: null, title: "claude", cwd: "/work" },
      },
    }));
    const el = await render(fakeClient());
    const boxes = [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual(["work · claude #1", "work · claude #2"]);
    expect([...el.querySelectorAll(".automation-picker-title")].map(item => item.textContent))
      .toEqual(["work · claude #1", "work · claude #2"]);
    const selectTab = buttonByText(el, t("automation.form.target.selectTab"))!;
    expect(selectTab.getAttribute("aria-label")).toBe(`${selectTab.textContent} · work`);

    await click(boxes[0]);
    boxes[1].focus();
    expect(document.activeElement).toBe(boxes[1]);
    await click(boxes[1]);
    expect(boxes[1].checked).toBe(true);
    expect(el.querySelector(".automation-plan")?.textContent).toContain("work · claude #2");
    expect(el.querySelector(".automation-plan")?.textContent).not.toContain("work · claude #1");
  });

  it("대상 검색에 같은 이름의 터미널 표시명을 입력하면 번호가 맞는 항목만 보이고 기존 선택은 유지된다", async () => {
    useWorkbenchStore.setState(({ panes }) => ({
      panes: { ...panes, b: { ...panes.b, title: "claude" } },
    }));
    const el = await render(fakeClient());
    const search = el.querySelector<HTMLInputElement>('.automation-form input[type="search"]')!;
    const boxes = () => [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
    const second = boxes()[1].getAttribute("aria-label")!;
    expect(second).toBe("work · claude #2");
    setValue(search, second);
    expect(boxes().map(box => box.getAttribute("aria-label"))).toEqual([second]);
    expect(boxes()[0].checked).toBe(false);
    await click(boxes()[0]);
    setValue(search, "");
    expect(boxes().map(box => box.checked)).toEqual([true, true]);
  });

  it("선택이 없으면 선택만 보기 버튼은 키보드 초점에서 제외된다", async () => {
    const el = await render(fakeClient());
    await click(el.querySelector(".automation-picker-item input")!);
    const toggle = buttonByText(el, t("automation.plan.selectedOnly"))!;
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    expect(toggle.disabled).toBe(true);
  });

  it("선택한 터미널에 없는 CLI를 선택하면 저장 전에 대기 이유와 수정 방법을 알린다", async () => {
    const client = fakeClient();
    const el = await render(client);
    const boxes = el.querySelectorAll<HTMLInputElement>(".automation-picker-item input");
    await click(boxes[0]);
    await click(boxes[1]);
    await click(el.querySelector('input[name="automation-agents"][value="only"]'));
    await click(el.querySelector(".automation-agent-list input"));

    expect(el.textContent).toContain(t("automation.form.targetAgentMismatch", { n: 1 }));
    await click(boxes[1]);
    expect(el.textContent).not.toContain(t("automation.form.targetAgentMismatch", { n: 1 }));
    await click(boxes[1]);
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it("대상 검색에서 Windows 경로 구분자만 호환하고 POSIX 파일명의 역슬래시는 보존한다", async () => {
    useWorkbenchStore.setState(({ panes }) => ({
      homeDir: "C:\\Users\\dev",
      panes: {
        ...panes,
        a: { ...panes.a, cwd: "C:\\Users\\dev\\Projects\\api" },
        b: { ...panes.b, cwd: "/tmp/Projects\\api" },
      },
    }));
    const el = await render(fakeClient());
    const search = el.querySelector<HTMLInputElement>('.automation-form input[type="search"]')!;
    const titles = () => Array.from(el.querySelectorAll(".automation-picker-title"), node => node.textContent);
    for (const query of ["C:/Users/dev/Projects/api", "~/Projects/api", "Projects/api"]) {
      setValue(search, query);
      expect(titles(), query).toEqual(["claude"]);
    }
    setValue(search, "/tmp/Projects\\api");
    expect(titles()).toEqual(["zsh-b"]);
  });

  it("대상 검색은 작업 경로의 한글 조합 방식이 달라도 같은 터미널을 찾는다", async () => {
    useWorkbenchStore.setState(({ panes }) => ({
      panes: { ...panes, a: { ...panes.a, cwd: "/Projects/이야기".normalize("NFD") } },
    }));
    const el = await render(fakeClient());
    const search = el.querySelector<HTMLInputElement>('.automation-form input[type="search"]')!;
    setValue(search, "projects 이야기");
    expect(Array.from(el.querySelectorAll(".automation-picker-title"), node => node.textContent)).toEqual(["claude"]);
  });

  it("탭·AI·작업 경로로 대상을 검색하고 Enter와 Esc로 규칙을 제출하거나 화면을 떠나지 않는다", async () => {
    const client = fakeClient();
    useWorkbenchStore.setState(({ panes }) => ({
      homeDir: "/home/user",
      panes: { ...panes, a: { ...panes.a, cwd: "/home/user/Projects/parser" } },
    }));
    const el = await render(client);
    const search = el.querySelector<HTMLInputElement>('input[type="search"]')!;
    const titles = () => [...el.querySelectorAll(".automation-picker-title")].map(item => item.textContent);
    setValue(search, "  WORK   code  ~/projects ");
    expect(titles()).toEqual(["claude"]);
    setValue(search, "/HOME/USER/projects");
    expect(titles()).toEqual(["claude"]);
    setValue(search, "no-such-project");
    expect(titles()).toEqual([]);
    const status = el.querySelector(".automation-form [role=status]")!;
    expect(status.textContent).toContain(t("automation.form.target.searchCount", { matches: 0, selected: 1 }));
    expect(status.textContent).toContain(t("automation.form.target.hiddenSelected", { n: 1 }));

    search.focus();
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => { search.dispatchEvent(enter); });
    expect(enter.defaultPrevented).toBe(true);
    act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);
    expect(titles()).toEqual(["claude", "zsh-b"]);
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it("터미널 512개에서 검색어를 좁히고 선택을 바꿀 때 숨은 경로를 다시 가공하지 않는다", async () => {
    const ids = Array.from({ length: 512 }, (_, i) => `p${i}`);
    let split = 0;
    const root = gridLayout(ids.map(id => makeLeaf(id, `view-${id}`)), () => `split-${++split}`);
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "work", title: "work", root }],
      panes: Object.fromEntries(ids.map(id => [id, pane(id, { cwd: `/home/dev/${id}` })])),
      homeDir: "/home/dev",
      automationLeafId: "p0",
    });
    const el = await render(fakeClient());
    const search = el.querySelector<HTMLInputElement>('.automation-form input[type="search"]')!;
    const boxes = () => [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
    expect(boxes()).toHaveLength(512);
    // 모든 행에 cwd가 있어 검색용 경로가 이미 준비됐거나 검색이 없으면 행마다 한 번만 호출된다.
    const abbreviate = vi.spyOn(displayPath, "abbreviateHome");
    await click(boxes()[111]);
    expect(abbreviate.mock.calls.length).toBeLessThanOrEqual(1);
    setValue(search, "~/p");
    abbreviate.mockClear();
    setValue(search, "~/p1");
    expect(boxes()).toHaveLength(111);
    expect(abbreviate).not.toHaveBeenCalled();
    const next = boxes().find(box => box.getAttribute("aria-label") === "zsh-p110")!;
    await click(next);
    expect(boxes().filter(box => box.checked)).toHaveLength(2);
    setValue(search, "~/p51");
    expect(boxes()).toHaveLength(3);
    abbreviate.mockClear();
    setValue(search, "~/p511");
    expect(boxes()).toHaveLength(1);
    expect.soft(abbreviate.mock.calls.length).toBeLessThanOrEqual(1);
    abbreviate.mockClear();
    await click(boxes()[0]);
    expect(boxes()[0].checked).toBe(true);
    expect(abbreviate.mock.calls.length).toBeLessThanOrEqual(1);
    setValue(search, "~/p51");
    expect(boxes().map(box => box.checked)).toEqual([false, false, true]);
    act(() => useWorkbenchStore.setState({ homeDir: "/other" }));
    expect(boxes()).toHaveLength(0);
  });

  it("탭에서 검색 결과만 해제하면 숨은 선택과 다른 탭의 일치 항목은 그대로 저장한다", async () => {
    let nextSplit = 0;
    const root = gridLayout(["a", "b", "c"].map(id => makeLeaf(id, `view-${id}`)), () => `split-${++nextSplit}`);
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "work", title: "work", root },
        { kind: "terminal", id: "other", title: "other", root: makeLeaf("d", "view-d") },
      ],
      panes: {
        a: pane("a", { title: "build-1" }), b: pane("b", { title: "build-2" }),
        c: pane("c"), d: pane("d", { title: "build-3" }),
      },
      automationLeafId: "d",
    });
    const client = fakeClient();
    const el = await render(client);
    const search = el.querySelector<HTMLInputElement>('input[type="search"]')!;
    const tab = buttonByText(el, t("automation.form.target.selectTab"))!;
    await click(tab);
    expect(tab.textContent).toBe(t("automation.form.target.deselectTab"));
    await click(tab);
    expect([...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")].map(box => box.checked))
      .toEqual([false, false, false, true]);
    await click(tab);
    setValue(search, "build");
    expect(tab.getAttribute("aria-label")).toBe(`${t("automation.form.target.deselectMatches")} · work`);
    await click(tab);
    expect(search.value).toBe("build");
    expect(tab.textContent).toBe(t("automation.form.target.selectMatches"));
    await click(buttonByText(el, t("automation.form.preset.continue")));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec.target).toEqual({
      kind: "sessions", session_ids: ["sess-d", "sess-c"],
    });
  });

  it("검색 결과 일괄 선택은 해당 탭의 일치 항목만 추가하고 결과 밖의 기존 선택을 함께 저장한다", async () => {
    let nextSplit = 0;
    const root = gridLayout(["a", "b", "c"].map(id => makeLeaf(id, `view-${id}`)), () => `split-${++nextSplit}`);
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "work", title: "work", root },
        { kind: "terminal", id: "other", title: "other", root: makeLeaf("d", "view-d") },
      ],
      panes: { a: pane("a", { title: "build-1" }), b: pane("b", { title: "build-2" }), c: pane("c"), d: pane("d") },
      automationLeafId: "d",
    });
    const client = fakeClient();
    const el = await render(client);
    const search = el.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(search, "build");
    await click(buttonByText(el, t("automation.form.target.selectMatches")));
    expect(el.querySelector(".automation-form [role=status]")?.textContent)
      .toContain(t("automation.form.target.searchCount", { matches: 2, selected: 3 }));
    await click(buttonByText(el, t("automation.form.target.clearSearch")));
    const boxes = [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
    expect(boxes.map(box => box.checked)).toEqual([true, true, false, true]);
    setValue(search, "build");
    await click(buttonByText(el, t("automation.form.preset.continue")));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec.target).toEqual({
      kind: "sessions", session_ids: ["sess-d", "sess-a", "sess-b"],
    });
    expect(search.value).toBe("");
  });

  it.each(["ko", "en"] as const)("규칙 검색 결과 수가 같아도 상태 필터를 바꾸면 선택한 상태와 건수를 함께 알린다 (%s)", async language => {
    useI18nStore.setState({ language });
    const rules = [
      rule({ rule_id: "ok", status: "ended", ended_reason: "completed", spec: { ...rule().spec, name: "Build A" } }),
      rule({ rule_id: "failed", status: "ended", ended_reason: "sessions-exited", spec: { ...rule().spec, name: "Build B" } }),
    ];
    const el = await render(fakeClient({ rules, history: [] }));
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    setValue(search, "Build");
    const count = el.querySelector('#automation-rule-search-count[aria-live="polite"][aria-atomic="true"]')!;
    for (const [filter, title] of [["success", "Build A"], ["failure", "Build B"]]) {
      const button = el.querySelector<HTMLButtonElement>(`[data-rule-filter="${filter}"]`)!;
      const label = t(`automation.list.filter.${filter}`);
      expect(button.getAttribute("aria-label")).toContain(label);
      button.focus();
      await click(button);
      expect(document.activeElement).toBe(button);
      expect(button.getAttribute("aria-pressed")).toBe("true");
      expect(el.querySelector(".automation-rule-title")?.textContent).toBe(title);
      expect(count.textContent).toContain(label);
      expect(count.textContent).toContain(t("automation.list.searchCount", { matches: 1, total: 2 }));
      expect(linkedDescriptions(search)).toContain(count.textContent);
    }
  });

  it("규칙 결과 없음에서 초기화하면 검색창에 초점이 돌아오는 순간 전체 결과를 안내한다", async () => {
    const el = await render(fakeClient({ rules: [rule()], history: [] }));
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    await click(el.querySelector('[data-rule-filter="failure"]'));
    setValue(search, "no match");
    expect(el.querySelector(".automation-empty")?.textContent).toBe(t("automation.list.noFilterMatches"));
    const reset = buttonByText(el, t("automation.list.resetFilters"))!;
    reset.focus();
    expect(document.activeElement).toBe(reset);
    const onFocus = vi.fn(() => [search.value, ...linkedDescriptions(search)]);
    search.addEventListener("focus", onFocus, { once: true });
    await click(reset);
    expect(document.activeElement).toBe(search);
    expect(onFocus.mock.results[0]?.value).toEqual(["", t("automation.list.count", { n: 1 })]);
    expect(el.querySelector('[data-rule-filter="all"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(el.querySelectorAll(".automation-rule")).toHaveLength(1);
  });

  it("규칙 상태 필터를 전환하고 검색과 함께 결과 없음을 보여 준다", async () => {
    const named = (id: string, name: string, status: AutomationRule["status"], targets: AutomationRule["targets"], endedReason: string | null = null) =>
      rule({ rule_id: id, status, targets, ended_reason: endedReason, spec: { ...rule().spec, name } });
    const client = fakeClient({ rules: [
      named("waiting", "대기 규칙", "active", [{ session_id: "sess-a", phase: "watching", fires: 0 }]),
      named("running", "작성 규칙", "active", [{ session_id: "sess-a", phase: "watching", fires: 0, in_flight: true, reason_code: "ai-writing" }]),
      named("success", "완료 규칙", "ended", [{ session_id: "sess-a", phase: "done", fires: 1 }], "completed"),
      named("failed", "종료 실패", "ended", [{ session_id: "sess-a", phase: "done", fires: 0 }], "sessions-exited"),
      named("active-failure", "전송 실패", "active", [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error" }]),
      named("paused", "일시 정지", "paused", [{ session_id: "sess-a", phase: "watching", fires: 0 }]),
    ], history: [] });
    const el = await render(client);
    const titles = () => [...el.querySelectorAll(".automation-rule-title")].map(node => node.textContent);
    const filter = (name: string) => buttonByText(el, t(`automation.list.filter.${name}`))!;
    expect(titles()).toEqual(["대기 규칙", "작성 규칙", "완료 규칙", "종료 실패", "전송 실패", "일시 정지"]);
    expect(filter("all").getAttribute("aria-pressed")).toBe("true");

    await click(filter("waiting"));
    expect(titles()).toEqual(["대기 규칙", "일시 정지"]);
    expect(filter("all").getAttribute("aria-pressed")).toBe("false");
    expect(filter("waiting").getAttribute("aria-pressed")).toBe("true");
    await click(filter("running"));
    expect(titles()).toEqual(["작성 규칙"]);
    await click(filter("success"));
    expect(titles()).toEqual(["완료 규칙"]);
    await click(filter("failure"));
    expect(titles()).toEqual(["종료 실패", "전송 실패"]);

    setValue(el.querySelector('.automation-side input[type="search"]'), "없는 규칙");
    expect(el.querySelector(".automation-rule-title")).toBeNull();
    expect(el.querySelector(".automation-empty")?.textContent).toBe(t("automation.list.noFilterMatches"));
    await click(filter("all"));
    expect(el.querySelector(".automation-empty")?.textContent).toBe(t("automation.list.noMatches"));
  });

  it("검색한 규칙이 멈추면 이전 작성 표시가 남아도 실행 중 개수에서 빠지고 대기에 표시된다", async () => {
    const writing = rule({
      spec: { ...rule().spec, name: "배포 검토", writer: { goal: "검토" }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-writing", in_flight: true }],
    });
    const other = { ...writing, rule_id: "other", spec: { ...writing.spec, name: "다른 작업" } };
    const el = await render(fakeClient({ rules: [writing, other], history: [] }));
    const filter = (name: string) => el.querySelector<HTMLButtonElement>(`[data-rule-filter="${name}"]`)!;
    const count = (name: string) => filter(name).querySelector("[data-count]")?.getAttribute("data-count");
    setValue(el.querySelector('.automation-side input[type="search"]'), "배포");
    await click(filter("running"));
    expect(count("running")).toBe("1");
    expect(el.querySelector(".automation-rule-title")?.textContent).toBe("배포 검토");

    act(() => useAutomationStore.setState({ rules: [{ ...writing, status: "paused" }, other] }));
    expect(count("running")).toBe("0");
    expect(count("waiting")).toBe("1");
    expect(el.querySelector("#automation-rule-search-count")?.textContent)
      .toBe(`${t("automation.list.filter.running")} · ${t("automation.list.searchCount", { matches: 0, total: 2 })}`);
    expect(el.querySelector(".automation-filter-empty .automation-empty")?.textContent).toBe(t("automation.list.noFilterMatches"));
    await click(filter("waiting"));
    expect(el.querySelector(".automation-rule-title")?.textContent).toBe("배포 검토");
    expect(el.querySelector(".automation-filter-empty .automation-empty")).toBeNull();
  });

  it("규칙을 실행 순서·이름순·최근 생성순으로 바꿔도 검색과 필터를 유지한다", async () => {
    const client = fakeClient({ rules: [
      rule({ rule_id: "charlie", created_at_ms: 3000, spec: { ...rule().spec, name: "Charlie" } }),
      rule({ rule_id: "alpha", created_at_ms: 1000, spec: { ...rule().spec, name: "Alpha" } }),
      rule({ rule_id: "beta", created_at_ms: 2000, spec: { ...rule().spec, name: "Beta" } }),
    ], history: [] });
    const el = await render(client);
    const titles = () => [...el.querySelectorAll(".automation-rule-title")].map(node => node.textContent);
    const select = el.querySelector<HTMLSelectElement>(".automation-rule-sort")!;
    const sort = (value: string) => act(() => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(titles()).toEqual(["Charlie", "Alpha", "Beta"]);
    expect(select.getAttribute("aria-label")).toBe(t("automation.list.sortLabel"));

    sort("name");
    expect(titles()).toEqual(["Alpha", "Beta", "Charlie"]);
    sort("created");
    expect(titles()).toEqual(["Charlie", "Beta", "Alpha"]);
    setValue(el.querySelector('.automation-side input[type="search"]'), "Beta");
    expect(titles()).toEqual(["Beta"]);
    await click(buttonByText(el, t("automation.list.filter.running")));
    expect(el.querySelector(".automation-empty")?.textContent).toBe(t("automation.list.noFilterMatches"));
    sort("priority");
    setValue(el.querySelector('.automation-side input[type="search"]'), "");
    await click(buttonByText(el, t("automation.list.filter.all")));
    expect(titles()).toEqual(["Charlie", "Alpha", "Beta"]);
  });

  it("규칙 목록에서 방향키와 Home·End로 상태를 탐색하고 버튼의 키는 가로채지 않는다", async () => {
    const client = fakeClient({ rules: ["첫 규칙", "둘째 규칙", "셋째 규칙"].map((name, index) =>
      rule({ rule_id: `r-${index}`, spec: { ...rule().spec, name } })), history: [] });
    const el = await render(client);
    const list = el.querySelector<HTMLElement>(".automation-rules:not(.automation-creation-failures)")!;
    const statuses = () => [...el.querySelectorAll<HTMLElement>("[data-rule-status]")];
    const press = (key: string) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    expect(list.tabIndex).toBe(0);
    expect(list.getAttribute("aria-keyshortcuts")).toBe("ArrowUp ArrowDown Home End");
    expect(document.getElementById(list.getAttribute("aria-describedby")!)?.textContent)
      .toBe(t("automation.list.keyboardHint"));

    act(() => list.focus());
    press("ArrowDown");
    expect(document.activeElement).toBe(statuses()[0]);
    press("ArrowDown");
    expect(document.activeElement).toBe(statuses()[1]);
    press("End");
    expect(document.activeElement).toBe(statuses()[2]);
    press("ArrowDown");
    expect(document.activeElement).toBe(statuses()[2]);
    press("Home");
    expect(document.activeElement).toBe(statuses()[0]);
    press("ArrowUp");
    expect(document.activeElement).toBe(statuses()[0]);

    const action = statuses()[1].closest(".automation-rule")!.querySelector<HTMLButtonElement>("button")!;
    act(() => action.focus());
    press("ArrowDown");
    expect(document.activeElement).toBe(action);
  });

  it("검색에 가려진 선택을 한 번에 확인하고 원래 검색을 유지한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    const search = () => el.querySelector<HTMLInputElement>('.automation-form input[type="search"]')!;
    setValue(search(), "zsh-b");
    const selected = buttonByText(el, t("automation.plan.selectedOnly"))!;
    await click(selected);
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(el.querySelector(".automation-picker-title")?.textContent).toBe("claude");
    await click(el.querySelector(".automation-picker-item input"));
    // 선택이 비면 토글이 비활성화되므로 초점은 다시 그린 목록의 첫 터미널로 간다.
    expect(document.activeElement).toBe(el.querySelector(".automation-picker-item input"));
    expect(search().value).toBe("zsh-b");
    expect(el.querySelector(".automation-plan")?.textContent).toContain(t("automation.plan.chooseTarget"));
    await click(el.querySelector(".automation-picker-item input"));
    expect(el.querySelector(".automation-plan")?.textContent).toContain("zsh-b");
    await click(buttonByText(el, t("automation.plan.clearSelection")));
    expect(el.querySelector(".automation-picker-item input:checked")).toBeNull();
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it("하단 요약은 FULL ACCESS의 Enter 전송과 한 번 예약을 구분하며 설정 이동만 한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    const plan = () => el.querySelectorAll<HTMLButtonElement>(".automation-plan button");
    await click(el.querySelector("#automation-full-access"));
    await click(buttonByText(el, t("automation.form.fullAccess.enable")));
    expect(plan()[2].textContent).toContain("FULL ACCESS ⏎");
    await click(plan()[2]);
    expect(document.activeElement?.id).toBe("automation-full-access");
    await click(plan()[0]);
    expect(document.activeElement).toBe(el.querySelector('[name="automation-target"]:checked'));
    await click(el.querySelector('[name="automation-trigger"][value="once"]'));
    expect(plan()[2].textContent).toContain(t("automation.plan.schedule"));
    expect(plan()[2].textContent).not.toContain("FULL ACCESS");
    await click(plan()[2]);
    expect(document.activeElement?.id).toBe("automation-text");
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it("확인 필요 건수는 검색 범위에서 규칙별로 세고, 펼친 규칙은 필터를 지워도 유지한다", async () => {
    const client = fakeClient({ rules: [
      rule({ targets: [
        { session_id: "sess-a", phase: "paused", reason_code: "ai-auth", fires: 0 },
        { session_id: "sess-b", phase: "watching", fires: 1 },
      ] }),
      rule({ rule_id: "other", spec: { ...rule().spec, name: "other" }, targets: [
        { session_id: "sess-b", phase: "watching", in_flight: true, fires: 1 },
      ] }),
    ], history: [] });
    const el = await render(client);
    const attention = el.querySelector<HTMLButtonElement>('[data-rule-filter="attention"]')!;
    const count = (filter: string) => el.querySelector(`[data-rule-filter="${filter}"] [data-count]`)?.getAttribute("data-count");
    expect(count("attention")).toBe("1");
    expect(count("running")).toBe("1");
    await click(attention);
    expect(el.querySelectorAll(".automation-rule")).toHaveLength(1);
    const status = el.querySelector<HTMLElement>("[data-rule-status]")!;
    const expanded = () => el.querySelector(".automation-rule-toggle")?.getAttribute("aria-expanded");
    expect(expanded()).toBe("false");
    act(() => {
      status.focus();
      status.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(expanded()).toBe("true");
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    setValue(search, "other");
    expect(count("all")).toBe("1");
    expect(count("attention")).toBe("0");
    await click(buttonByText(el, t("automation.list.resetFilters")));
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);
    expect(el.querySelectorAll(".automation-rule")).toHaveLength(2);
    expect(expanded()).toBe("true");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("가상 목록 검토 바로가기는 검색 밖의 승인·부분 입력·커밋을 순서대로 찾아가며 실행하지 않는다", async () => {
    const rules = Array.from({ length: 40 }, (_, index) => rule({ rule_id: `bulk-${index}` }));
    rules[18].targets = [
      { session_id: "sess-a", phase: "paused", fires: 1, reason_code: "ai-approval",
        review_id: "proposal", review_status: "pending", pending_text: "review this" },
      { session_id: "sess-b", phase: "paused", fires: 1, reason_code: "left-unsent",
        review_id: "partial", review_status: "partial", pending_text: "check this" },
    ];
    rules[39] = rule({ rule_id: "ended", status: "ended", targets: [{
      session_id: "sess-a", phase: "done", fires: 2, progress: {
        completed: "done", remaining: "", blocker: "", basis: "", strategy_change: false, steps: [],
        commit: { id: "commit", message: "checkpoint", count: 1 },
      },
    }] });
    const client = { ...fakeClient({ rules, history: [] }), automationCommit: vi.fn() };
    const el = await render(client);
    const jump = buttonByText(el, t("automation.review.checkInput", { n: 3 }));
    expect(el.querySelector("[data-pending-review], [data-commit-review]")).toBeNull();
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    setValue(search, "no such rule");
    await click(buttonByText(el, t("automation.list.filter.running")));
    for (const marker of ["data-pending-review", "data-partial-recovery", "data-commit-review", "data-pending-review"]) {
      await click(jump);
      expect(search.value).toBe("");
      expect(document.activeElement?.hasAttribute(marker), marker).toBe(true);
      expect(document.activeElement?.closest(".automation-rule")?.classList.contains("collapsed")).toBe(false);
      expect(document.activeElement?.matches("button, input, summary")).toBe(false);
      expect(el.querySelectorAll(".automation-rule").length).toBeLessThanOrEqual(12);
    }
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(client.automationCommit).not.toHaveBeenCalled();
  });

  it("검토 바로가기는 접힌 종료 결과를 열어 각 터미널의 커밋 제안 본문을 찾는다", async () => {
    const ended = rule({ status: "ended", targets: ["sess-a", "sess-b"].map(session_id => ({
      session_id, phase: "done", fires: 1, progress: {
        completed: "done", remaining: "", blocker: "", basis: "", strategy_change: false, steps: [],
        commit: { id: session_id, message: "checkpoint", count: 1 },
      },
    })) });
    const client = { ...fakeClient({ rules: [ended], history: [] }), automationCommit: vi.fn() };
    const el = await render(client);
    const jump = buttonByText(el, t("automation.review.jump", { n: 2 }));
    for (const sessionId of ["sess-a", "sess-b"]) {
      await click(el.querySelector(".automation-target-results > summary"));
      expect(el.querySelector(".automation-commit")).toBeNull();
      await click(jump);
      expect(document.activeElement?.matches("section[data-commit-review]")).toBe(true);
      expect(document.activeElement?.closest(".automation-target")?.id).toBe(`automation-target-r-1-${sessionId}`);
    }
    expect(client.automationCommit).not.toHaveBeenCalled();
  });

  it("가상 목록 초안 바로가기는 화면 밖 규칙을 정렬 순서대로 순환하고 사라진 초안은 건너뛴다", async () => {
    const rules = Array.from({ length: 40 }, (_, index) => rule({ rule_id: `bulk-${index}`, created_at_ms: index }));
    for (const index of [1, 20]) {
      rules[index].spec = { ...rule().spec, writer: { goal: "draft" }, text: "" };
      rules[index].status = "paused";
      rules[index].targets = [{ session_id: "sess-a", phase: "paused", fires: 0, reason_code: "cli-draft" }];
    }
    const client = fakeClient({ rules, history: [] });
    const el = await render(client);
    act(() => useAutomationStore.setState({ ruleSort: "created" }));
    const jump = buttonByText(el, t("automation.review.draftJump", { n: 2 }));
    for (const index of [20, 1, 20]) {
      await click(jump);
      expect(document.activeElement?.id).toBe(`automation-target-bulk-${index}-sess-a`);
      expect(document.activeElement?.closest(".automation-rule")?.classList.contains("collapsed")).toBe(false);
      expect(el.querySelectorAll(".automation-rule").length).toBeLessThanOrEqual(12);
    }
    act(() => useAutomationStore.setState({ rules: rules.filter(item => item !== rules[20]) }));
    await click(buttonByText(el, t("automation.review.draftJump", { n: 1 })));
    expect(document.activeElement?.id).toBe("automation-target-bulk-1-sess-a");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("대량 규칙은 렌더 DOM을 제한하고 화면 밖 처음·마지막 규칙도 키보드로 찾는다", async () => {
    const client = fakeClient({ rules: Array.from({ length: 40 }, (_, index) => rule({
      rule_id: `bulk-${index}`, created_at_ms: index + 1,
      spec: { ...rule().spec, name: `Rule ${String(index).padStart(2, "0")}` },
    })), history: [] });
    const el = await render(client);
    const cards = () => el.querySelectorAll(".automation-rule");
    const list = el.querySelector<HTMLElement>(".automation-rules:not(.automation-creation-failures)")!;
    const press = (key: string) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    expect(cards().length).toBeLessThanOrEqual(12);
    expect(cards().length).toBeLessThan(40);
    expect(el.querySelector(".automation-virtual-spacer")).not.toBeNull();

    act(() => list.focus());
    press("End");
    expect((document.activeElement as HTMLElement).dataset.ruleStatus).toBe("bulk-39");
    expect(cards().length).toBeLessThanOrEqual(12);
    const last = document.activeElement!.closest(".automation-rule")!;
    expect(last.getAttribute("aria-posinset")).toBe("40");
    expect(last.getAttribute("aria-setsize")).toBe("40");
    press("Home");
    expect((document.activeElement as HTMLElement).dataset.ruleStatus).toBe("bulk-0");
    expect(cards().length).toBeLessThanOrEqual(12);

    setValue(el.querySelector('.automation-side input[type="search"]'), "Rule 39");
    expect(cards()).toHaveLength(1);
    setValue(el.querySelector('.automation-side input[type="search"]'), "");
    await click(buttonByText(el, t("automation.list.filter.running")));
    expect(el.querySelector(".automation-empty")?.textContent).toBe(t("automation.list.noFilterMatches"));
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

  it.each(["missing", "null", "blank-id"])("일반 규칙 저장 응답에 식별자가 없으면 입력을 보존하고 재시도를 안내한다 (%s)", async kind => {
    const client = fakeClient();
    client.automationCreate.mockImplementationOnce(async ({ spec }) => {
      if (kind === "blank-id") return rule({ spec, rule_id: " " });
      return (kind === "null" ? null : undefined) as unknown as ReturnType<typeof rule>;
    });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.preset.continue")));
    setValue(el.querySelector("#automation-text"), "배포 확인");
    setValue(el.querySelector("#automation-name"), "배포 규칙");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("배포 확인");
    expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("배포 규칙");
    const message = t("automation.error.ruleUnconfirmed", { message: t("automation.provider.invalid_response") });
    expect(el.querySelector('#automation-form-error[role="alert"]')?.textContent).toContain(message);
    expect(useWorkbenchStore.getState().toast).not.toBe(t("automation.form.created"));
    const retry = buttonByText(el, t("automation.form.retryCreate"))!;
    expect(linkedDescriptions(retry)).toContain(message);
    await click(retry);
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
    expect(el.querySelector(".automation-creation-failure")).toBeNull();
  });

  it("생성 실패 카드에 원인을 보이고 재시도하면 같은 요청으로 한 번만 만든다", async () => {
    const client = fakeClient();
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.preset.continue")));
    await click(el.querySelector('button[type="submit"]'));
    const failed = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    expect(failed.textContent).toContain(t("automation.form.createFailed"));
    expect(failed.textContent).toContain("try later");
    const saved = rule({ spec: client.automationCreate.mock.calls[0][0].spec });
    client.automationList.mockImplementation(async () => client.automationCreate.mock.calls.length > 1
      ? { rules: [saved], history: [] } : { rules: [], history: [] });

    await click(buttonByText(failed, t("automation.form.retryCreate")));
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
    expect(el.querySelector(".automation-creation-failure")).toBeNull();
    expect(el.querySelectorAll(".automation-rule:not(.automation-creation-failure)")).toHaveLength(1);
  });

  it.each(["일반", "AI"])("생성 재시도 전에 이미 저장된 같은 규칙을 찾으면 다시 만들지 않고 그 카드로 간다 (%s)", async kind => {
    const client = kind === "AI"
      ? fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false })
      : fakeClient();
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true));
    const el = await render(client);
    if (kind === "AI") {
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    } else {
      await click(buttonByText(el, t("automation.form.preset.continue")));
    }
    await click(el.querySelector('button[type="submit"]'));
    const failed = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    const requested = client.automationCreate.mock.calls[0][0].spec;
    if (kind === "AI") expect(requested.writer?.goal).toBe("배포 결과 검토");
    const saved = rule({ spec: requested });
    client.automationList.mockResolvedValue({ rules: [saved], history: [] });

    const retry = buttonByText(failed, t("automation.form.retryCreate"))!;
    retry.focus();
    await click(retry);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(el.querySelector(".automation-creation-failure")).toBeNull();
    expect(el.querySelectorAll(".automation-rule:not(.automation-creation-failure)")).toHaveLength(1);
    expect(document.activeElement).toBe(el.querySelector(`[data-rule-status="${saved.rule_id}"]`));
  });

  it("구 데몬이 보호 규칙 저장을 거절하면 직접 전송으로 재시도하지 않고 초안을 남긴다", async () => {
    const client = fakeClient();
    client.automationCreate.mockRejectedValueOnce(
      new RpcClientError("INVALID_ARGUMENT", 'unknown method "automation.create_protected"'),
    );
    const el = await render(client);
    await click(el.querySelector("#automation-protected"));
    await click(buttonByText(el, t("automation.form.preset.continue")));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.protected).toBe(true);
    expect(el.querySelector(".automation-form-actions [role=alert]")?.textContent)
      .toContain(t("automation.error.protectionUnsupported"));
    expect(useAutomationStore.getState().draft?.protected).toBe(true);
  });

  it("일반 규칙 생성 전 조회 중 취소하면 생성하지 않고 다시 제출할 수 있다", async () => {
    const client = fakeClient();
    const el = await render(client);
    const preset = () => click(buttonByText(el, t("automation.form.preset.continue")));
    const submit = () => el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await preset();
    let finishLookup!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => {
      finishLookup = () => resolve({ rules: [], history: [] });
    }));
    await click(submit());
    expect(submit().getAttribute("aria-disabled")).toBe("true");
    const lookups = client.automationList.mock.calls.length;
    await click(submit());
    expect(client.automationList).toHaveBeenCalledTimes(lookups);
    await click(buttonByText(el, t("automation.form.cancel")));
    expect(useAutomationStore.getState().draft).toBeNull();
    await act(async () => finishLookup());

    expect(client.automationCreate).not.toHaveBeenCalled();
    await preset();
    expect(submit().disabled).toBe(false);
    expect(submit().getAttribute("aria-disabled")).not.toBe("true");
    await click(submit());
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it("생성 응답이 끊기면 초안을 유지하고 새로 읽은 규칙 목록에서 처리 결과를 확인하도록 안내한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.preset.continue")));
    const saved = rule({ spec: { ...rule().spec, name: "데몬에 저장된 규칙" } });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true));
    client.automationList.mockResolvedValue({ rules: [saved], history: [] });
    await click(el.querySelector('button[type="submit"]'));
    const alert = el.querySelector(".automation-form-actions [role=alert]");
    expect(alert?.textContent).toContain("최근 기록");
    expect(alert?.textContent).toContain("reply lost");
    expect(el.querySelector(".automation-rule:not(.automation-creation-failure)")?.textContent).toContain(saved.spec.name);
    expect(useAutomationStore.getState().draft?.text).toBeTruthy();
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it("반복·Enter 설정만 바꿔도 화면을 나갔다 돌아오면 이어 쓰고 취소로 지운다", async () => {
    const client = fakeClient();
    let el = await render(client);
    expect(useAutomationStore.getState().draft).toBeNull();
    expect(buttonByText(el.querySelector<HTMLElement>(".automation-form")!, t("automation.form.cancel"))).toBeUndefined();
    await click(el.querySelector('input[name="automation-trigger"][value="every"]'));
    setValue(el.querySelector("#automation-every"), "3");
    const submit = [...el.querySelectorAll<HTMLLabelElement>("label")]
      .find((label) => label.textContent === t("automation.form.submit"))!
      .querySelector<HTMLInputElement>("input")!;
    await click(submit);
    expect(useAutomationStore.getState().draft).toMatchObject({ trigger: "every", everyValue: "3", submit: false });

    leave();
    el = await render(client);
    expect(el.querySelector<HTMLInputElement>('input[name="automation-trigger"][value="every"]')?.checked).toBe(true);
    expect(el.querySelector<HTMLInputElement>("#automation-every")?.value).toBe("3");
    const restoredSubmit = [...el.querySelectorAll<HTMLLabelElement>("label")]
      .find((label) => label.textContent === t("automation.form.submit"))!
      .querySelector<HTMLInputElement>("input")!;
    expect(restoredSubmit.checked).toBe(false);
    await click(buttonByText(el.querySelector<HTMLElement>(".automation-form")!, t("automation.form.cancel")));
    expect(useAutomationStore.getState().draft).toBeNull();
    expect(el.querySelector<HTMLInputElement>('input[name="automation-trigger"][value="agent_done"]')?.checked).toBe(true);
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

  it.each([
    { agent: "kimi", trigger: { kind: "idle", quiet_ms: 300_000 } },
    { agent: "codex", trigger: { kind: "agent_done" } },
  ] as const)("한 번 예약에서 AI 작성으로 전환하면 현재 선택한 $agent 터미널에 맞는 조건을 저장한다", async ({ agent, trigger }) => {
    useWorkbenchStore.getState().paneAgent("b", { agent, pid: 2, detected_at_ms: 1 });
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    const [first, second] = el.querySelectorAll(".automation-picker-item input");
    await click(first);
    await click(second);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    expect(el.querySelector<HTMLInputElement>('input[name="automation-trigger"]:checked')?.value).toBe(trigger.kind);
    setValue(el.querySelector("#automation-goal"), "변경 사항 검토");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledWith({ spec: expect.objectContaining({
      target: { kind: "sessions", session_ids: ["sess-b"] }, trigger, agents: [], writer: { goal: "변경 사항 검토", suggest_commits: true },
    }) });
    expect(client.scheduleCreate).not.toHaveBeenCalled();
  });

  it.each([
    { codexOnly: false, trigger: "idle" },
    { codexOnly: true, trigger: "agent_done" },
  ])("한 번 예약에서 AI 작성으로 전환하면 모든 터미널의 CLI 필터를 반영한다 (Codex만 선택: $codexOnly)", async ({ codexOnly, trigger }) => {
    const el = await render(fakeClient());
    await click(el.querySelector('input[name="automation-target"][value="all"]'));
    if (codexOnly) {
      await click(el.querySelector('input[name="automation-agents"][value="only"]'));
      const option = [...el.querySelectorAll(".automation-agent-list label")].find(label => label.textContent === "Codex");
      await click(option?.querySelector("input"));
    }
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    expect(el.querySelector<HTMLInputElement>('input[name="automation-trigger"]:checked')?.value).toBe(trigger);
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

  it.each(["up", "down"] as const)("단계 이동 후 같은 지시를 키보드로 끝까지 옮긴다 (%s)", async (direction) => {
    const client = fakeClient();
    const el = await render(client);
    await click(el.querySelector('input[name="automation-text-mode"][value="steps"]'));
    await click(buttonByText(el, t("automation.form.step.add")));
    const fields = () => [...el.querySelectorAll<HTMLTextAreaElement>(".automation-step textarea")];
    fields().forEach((field, index) => setValue(field, ["plan", "build", "review"][index]));
    const move = (step: number) => el.querySelector<HTMLButtonElement>(
      `button[aria-label="${t(`automation.form.step.${direction}`, { n: step })}"]`,
    )!;
    const first = direction === "up" ? 3 : 1;
    const last = direction === "up" ? 1 : 3;
    move(first).focus();
    await click(document.activeElement);
    expect(document.activeElement).toBe(move(2));
    await click(document.activeElement);
    expect(document.activeElement).toBe(fields()[last - 1]);
    const expected = direction === "up" ? ["review", "plan", "build"] : ["build", "review", "plan"];
    expect(fields().map(field => field.value)).toEqual(expected);
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec.steps).toEqual(expected);
  });

  it("단계를 추가하면 새 입력 칸에, 삭제하면 이어서 편집할 입력 칸에 초점을 둔다", async () => {
    const el = await render(fakeClient());
    await click(el.querySelector('input[name="automation-text-mode"][value="steps"]'));
    const fields = () => [...el.querySelectorAll<HTMLTextAreaElement>(".automation-step textarea")];
    const remove = (n: number) => el.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("automation.form.step.remove", { n })}"]`,
    )!;
    const add = buttonByText(el, t("automation.form.step.add"))!;
    add.focus();
    await click(add);
    expect(document.activeElement).toBe(fields()[2]);
    setValue(fields()[2], "review");

    remove(2).focus();
    await click(document.activeElement);
    expect(document.activeElement).toBe(fields()[1]);
    expect(fields()[1].value).toBe("review");
    remove(2).focus();
    await click(document.activeElement);
    expect(document.activeElement).toBe(fields()[0]);
    setValue(fields()[0], "plan");
    const clear = el.querySelector<HTMLButtonElement>(`button[aria-label="${t("automation.form.step.clear")}"]`)!;
    expect(clear).toBeTruthy();
    clear.focus();
    await click(document.activeElement);
    expect(fields()).toHaveLength(1);
    expect(document.activeElement).toBe(fields()[0]);
    expect(fields()[0].value).toBe("");
    expect(clear.disabled).toBe(true);
    await click(clear);
    expect(document.activeElement).toBe(fields()[0]);
    expect(el.querySelector(".automation-steps [role=status]")?.textContent).toBe(t("automation.form.step.cleared"));
  });

  it.each(["ko", "en"] as const)("단계 편집 결과를 같은 낭독 영역에서 알리고 경계 버튼과 텍스트 입력은 알리지 않는다 (%s)", async (language) => {
    useI18nStore.setState({ language });
    const el = await render(fakeClient());
    await click(el.querySelector('input[name="automation-text-mode"][value="steps"]'));
    const editor = el.querySelector<HTMLElement>(".automation-steps")!;
    const status = editor.querySelector("[role=status]");
    expect(status?.textContent).toBe("");
    const button = (key: string, n: number) => editor.querySelector<HTMLButtonElement>(
      `button[aria-label="${t(`automation.form.step.${key}`, { n })}"]`,
    )!;
    expect(button("up", 1).disabled).toBe(true);
    expect(button("down", 2).disabled).toBe(true);
    await click(button("up", 1));
    await click(button("down", 2));
    expect(status?.textContent).toBe("");

    await click(buttonByText(editor, t("automation.form.step.add")));
    expect(status?.textContent).toBe(t("automation.form.step.added", { n: 3 }));
    await click(button("up", 2));
    const moved = t("automation.form.step.moved", { from: 2, to: 1, count: 3 });
    expect(status?.textContent).toBe(moved);
    // 같은 위치로 또 옮기면 문구가 같아도 낭독할 변경이 있어야 한다.
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver(records => changes.push(...records));
    observer.observe(status!, { subtree: true, childList: true, characterData: true });
    try {
      await click(button("up", 2));
      changes.push(...observer.takeRecords());
      expect(status?.textContent).toBe(moved);
      expect(changes.length).toBeGreaterThan(0);
      changes.length = 0;
      setValue(editor.querySelector("textarea"), "지시 원문");
      expect(observer.takeRecords()).toHaveLength(0);
      expect(changes).toHaveLength(0);
    } finally {
      observer.disconnect();
    }
    await click(button("remove", 2));
    expect(status?.textContent).toBe(t("automation.form.step.removed", { n: 2, position: 2, count: 2 }));
    expect(editor.querySelector("[role=status]")).toBe(status);
  });

  it.each(["목록 갱신", "입력", "이동", "끝에 추가", "끝에서 삭제"] as const)("긴 단계 목록에서 %s 때 바뀌지 않은 입력 칸은 다시 읽지 않는다", async (action) => {
    const steps = Array.from({ length: action === "끝에 추가" ? 49 : 50 }, (_, i) => `step ${i + 1}`);
    const source = rule({ spec: { ...rule().spec, text: "", steps } });
    const client = fakeClient({ rules: [source], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const fields = [...el.querySelectorAll<HTMLTextAreaElement>(".automation-step textarea")];
    expect(fields).toHaveLength(steps.length);
    const reads = fields.map(field => vi.spyOn(field, "value", "get"));
    const changed = new Set<number>();
    if (action === "입력") {
      changed.add(24);
      setValue(fields[24], "updated step");
      expect(useAutomationStore.getState().draft?.steps[24]).toBe("updated step");
    } else if (action === "이동") {
      changed.add(24);
      changed.add(25);
      await click(el.querySelector('button[data-move="down"][aria-label="25단계를 아래로"]'));
      expect(useAutomationStore.getState().draft?.steps.slice(24, 26)).toEqual(["step 26", "step 25"]);
    } else if (action === "끝에 추가") {
      changed.add(48); // 마지막 행의 아래로 이동 버튼이 활성화된다.
      await click(buttonByText(el, t("automation.form.step.add")));
      expect(useAutomationStore.getState().draft?.steps).toHaveLength(50);
    } else if (action === "끝에서 삭제") {
      changed.add(48);
      changed.add(49);
      await click(el.querySelector(`button[aria-label="${t("automation.form.step.remove", { n: 50 })}"]`));
      expect(useAutomationStore.getState().draft?.steps).toHaveLength(49);
    } else {
      client.automationList.mockResolvedValue({ rules: [source], history: [] });
      await act(async () => { await useAutomationStore.getState().refresh(client); });
    }
    const revisited = reads.flatMap((read, index) => !changed.has(index) && read.mock.calls.length ? [index + 1] : []);
    expect(revisited).toEqual([]);
  });

  it.each(["ko", "en"] as const)("단계 저장 오류는 빈 칸을 포함한 화면 순서로 첫 문제에 초점을 두고 고치는 방법을 설명한다 (%s)", async (language) => {
    useI18nStore.setState({ language });
    const client = fakeClient();
    const el = await render(client);
    await click(el.querySelector('input[name="automation-text-mode"][value="steps"]'));
    await click(buttonByText(el, t("automation.form.step.add")));
    const [blank, long, nul] = el.querySelectorAll<HTMLTextAreaElement>(".automation-step textarea");
    setValue(blank, " ".repeat(4001)); // 공백뿐인 행은 저장할 때 제외한다.
    setValue(long, "가".repeat(1334));
    setValue(nul, "check\0again");
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.focus();
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(long);
    expect(blank.getAttribute("aria-invalid")).not.toBe("true");
    expect(long.getAttribute("aria-invalid")).toBe("true");
    const description = (field: HTMLTextAreaElement) => document.getElementById(field.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(description(long)).toBe(t("automation.form.step.tooLong", { n: 2, bytes: 4002, max: 4000 }));

    const valid = "가".repeat(1333) + "a";
    setValue(long, valid);
    submit.focus();
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(long.getAttribute("aria-invalid")).not.toBe("true");
    expect(document.activeElement).toBe(nul);
    expect(description(nul)).toBe(t("automation.form.step.hasNul", { n: 3 }));
    expect(nul.value.slice(nul.selectionStart, nul.selectionEnd)).toBe("\0");
    setValue(nul, nul.value.slice(0, nul.selectionStart) + " " + nul.value.slice(nul.selectionEnd));
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.steps).toEqual([valid, "check again"]);
  });

  it("단계 합계가 24000바이트를 처음 넘긴 칸으로 이동하고 빈 칸을 제외해 한도까지 저장한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(el.querySelector('input[name="automation-text-mode"][value="steps"]'));
    const values = ["   ", ...Array(5).fill("a".repeat(4000)), "b".repeat(3998), "가", "z"];
    for (let i = 2; i < values.length; i++) await click(buttonByText(el, t("automation.form.step.add")));
    const fields = el.querySelectorAll<HTMLTextAreaElement>(".automation-step textarea");
    values.forEach((value, index) => setValue(fields[index], value));
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(16); return 0; });
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(el.querySelector("#automation-form-error")?.textContent).toContain(t("automation.error.stepsTotal"));
    expect(document.activeElement).toBe(fields[7]);
    expect([...fields].map(field => field.value)).toEqual(values);
    expect(fields[7].getAttribute("aria-invalid")).toBe("true");
    expect(linkedDescriptions(fields[7])).toContain(t("automation.error.stepsTotal"));
    setValue(fields[7], "x");
    expect(fields[7].hasAttribute("aria-invalid")).toBe(false);
    expect(fields[7].hasAttribute("aria-describedby")).toBe(false);
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.steps).toEqual([...values.slice(1, 7), "x", "z"]);
  });

  it("규칙 편집에서 단계 삭제를 더블클릭해도 다음 단계가 보존된 채 저장된다", async () => {
    const source = rule({ spec: { ...rule().spec, text: "", steps: ["first", "second"] } });
    const client = fakeClient({ rules: [source], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const remove = el.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("automation.form.step.remove", { n: 1 })}"]`,
    )!;
    for (const detail of [1, 2]) {
      act(() => {
        remove.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      });
    }
    const fields = el.querySelectorAll<HTMLTextAreaElement>(".automation-step textarea");
    expect([...fields].map(field => field.value)).toEqual(["second"]);
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({
      rule_id: source.rule_id, spec: { steps: ["second"] },
    });
  });

  it("규칙 편집에서 모든 단계가 비면 첫 칸에 오류를 연결하고 수정 후에만 저장한다", async () => {
    const source = rule({ spec: { ...rule().spec, text: "", steps: ["first", "second"] } });
    const client = fakeClient({ rules: [source], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const [first, second] = el.querySelectorAll<HTMLTextAreaElement>(".automation-step textarea");
    setValue(first, "");
    setValue(second, "  ");
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(16); return 0; });
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    submit.focus();
    await click(submit);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(first);
    expect(second.value).toBe("  ");
    expect(el.querySelector('#automation-form-error[role="alert"]')?.textContent).toBe(t("automation.error.steps"));
    expect(first.getAttribute("aria-invalid")).toBe("true");
    expect(linkedDescriptions(first)).toContain(t("automation.error.steps"));
    setValue(second, "corrected");
    expect(first.hasAttribute("aria-invalid")).toBe(false);
    expect(first.hasAttribute("aria-describedby")).toBe(false);
    await click(submit);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({
      rule_id: source.rule_id, spec: { name: source.spec.name, steps: ["corrected"] },
    });
  });

  it("단계 추가 한도에서 마지막 입력 칸에 이유를 안내하고 한 칸을 빼면 다시 추가할 수 있다", async () => {
    const steps = Array.from({ length: 49 }, (_, i) => String(i + 1));
    const source = rule({ spec: { ...rule().spec, text: "", steps } });
    const el = await render(fakeClient({ rules: [source], history: [] }));
    await click(buttonByText(el, t("automation.list.edit")));
    const editor = el.querySelector<HTMLElement>(".automation-steps")!;
    const add = buttonByText(editor, t("automation.form.step.add"))!;
    await click(add);
    const fields = () => [...editor.querySelectorAll("textarea")];
    const last = fields()[49];
    expect(document.activeElement).toBe(last);
    expect(add.disabled).toBe(true);
    const hintId = add.getAttribute("aria-describedby");
    expect(hintId).toBeTruthy();
    expect(last.getAttribute("aria-describedby")).toBe(hintId);
    expect(document.getElementById(hintId!)?.textContent).toBe(t("automation.form.step.limit", { max: 50 }));
    await click(add);
    expect(fields()).toHaveLength(50);
    await click(editor.querySelector(`button[aria-label="${t("automation.form.step.remove", { n: 50 })}"]`));
    expect(document.activeElement).toBe(fields()[48]);
    expect(add.disabled).toBe(false);
    expect(add.hasAttribute("aria-describedby")).toBe(false);
    expect(document.getElementById(hintId!)).toBeNull();
  });

  it.each(["작성", "편집"])("규칙 %s 중 이름 안의 제어 문자만 고쳐 다시 저장한다", async mode => {
    const editing = mode === "편집";
    const client = fakeClient({ rules: editing ? [rule()] : [], history: [] });
    const el = await render(client);
    if (editing) await click(buttonByText(el, t("automation.list.edit")));
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(16); return 0; });
    const name = el.querySelector<HTMLInputElement>("#automation-name")!;
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    setValue(name, "\t 🚀배포\t검토 ");
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(name);
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.selectionStart).toBe("\t 🚀배포".length);
    expect(name.selectionEnd).toBe(name.selectionStart! + 1);
    setValue(name, name.value.slice(0, name.selectionStart!) + " " + name.value.slice(name.selectionEnd!));
    expect(name.hasAttribute("aria-invalid")).toBe(false);
    await click(submit);
    const save = editing ? client.automationUpdate : client.automationCreate;
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].spec?.name).toBe("🚀배포 검토");
  });

  it.each(["작성", "편집"])("수동 규칙 %s 중 보이지 않는 NUL만 선택해 고친 뒤 저장한다", async mode => {
    const editing = mode === "편집";
    const client = fakeClient({ rules: editing ? [rule()] : [], history: [] });
    const el = await render(client);
    if (editing) await click(buttonByText(el, t("automation.list.edit")));
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(16); return 0; });
    const field = el.querySelector<HTMLTextAreaElement>("#automation-text")!;
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    setValue(field, "빌드 완료\0확인");
    submit.focus();
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-errormessage")).toBe("automation-form-error");
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe("\0");
    setValue(field, field.value.slice(0, field.selectionStart) + " " + field.value.slice(field.selectionEnd));
    expect(field.hasAttribute("aria-errormessage")).toBe(false);
    await click(submit);
    const save = editing ? client.automationUpdate : client.automationCreate;
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].spec?.text).toBe("빌드 완료 확인");
    expect(useWorkbenchStore.getState().toast).toBe(t(editing ? "automation.form.saved" : "automation.form.created"));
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

  it("대량 규칙에서 상태 필터만 바꾸면 같은 검색어로 긴 단계 본문을 다시 검색하지 않는다", async () => {
    const rules = Array.from({ length: 1000 }, (_, i) => rule({
      rule_id: `bulk-${i}`, status: i < 32 ? "active" : "ended", targets: [],
      spec: { ...rule().spec, name: `Rule ${i}`, text: "", steps: ["x".repeat(2000) + ` check-${i}`] },
    }));
    const el = await render(fakeClient({ rules, history: [] }));
    const includes = vi.spyOn(String.prototype, "includes");
    try {
      const scans = () => includes.mock.calls.filter(([term]) => term === "check-31").length;
      setValue(el.querySelector('.automation-side input[type="search"]'), "check-31");
      expect(scans()).toBe(rules.length);
      includes.mockClear();
      await click(el.querySelector('[data-rule-filter="waiting"]'));
      expect(el.querySelector(".automation-rule-title")?.textContent).toBe("Rule 31");
      expect(el.querySelectorAll(".automation-rule")).toHaveLength(1);
      await click(el.querySelector('[data-rule-filter="all"]'));
      expect(el.querySelectorAll(".automation-rule")).toHaveLength(11);
      expect(scans()).toBe(0);
    } finally { includes.mockRestore(); }
  });

  it("대량 규칙 검색을 이어 입력하거나 목록을 갱신할 때 바뀌지 않은 긴 단계 본문은 다시 정규화하지 않는다", async () => {
    const rules = Array.from({ length: 62 }, (_, i) => rule({
      rule_id: `bulk-${i}`, status: i < 32 ? "active" : "ended", targets: [],
      spec: { ...rule().spec, name: `Rule ${i}`, text: "",
        steps: Array.from({ length: 40 }, (_, step) =>
          `check-${i} step-${step} ` + "Verify build artifacts and release notes. ".repeat(10)) },
    }));
    const client = fakeClient({ rules, history: [] });
    const el = await render(client);
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    const normalize = vi.spyOn(String.prototype, "normalize");
    try {
      const scans = () => normalize.mock.contexts.filter(text => String(text).includes("step-39")).length;
      setValue(search, "check-");
      expect(scans()).toBe(rules.length);
      normalize.mockClear();
      for (const query of ["check-3", "check-30", "check-3", "check-31"]) setValue(search, query);
      expect([...el.querySelectorAll(".automation-rule-title")].map(node => node.textContent)).toEqual(["Rule 31"]);
      expect(scans()).toBe(0);
      for (const name of ["check-31", "Updated"]) {
        const changed = { ...rules[0], spec: { ...rules[0].spec, name } };
        client.automationList.mockResolvedValue({ rules: [changed, ...rules.slice(1)], history: [] });
        normalize.mockClear();
        await act(async () => { await useAutomationStore.getState().refresh(client); });
        expect([...el.querySelectorAll(".automation-rule-title")].map(node => node.textContent))
          .toEqual(name === "check-31" ? ["check-31", "Rule 31"] : ["Rule 31"]);
        expect(scans()).toBe(1);
      }
    } finally { normalize.mockRestore(); }
  });

  it("이름 없는 AI 규칙의 제목과 실행 버튼은 보이지 않는 줄을 건너뛰고 실제 목표를 표시한다", async () => {
    const first = "👩‍💻 배포 전 검토";
    const goal = `\u200b \u200d\n${first}\n결과 요약`;
    const active = rule({
      spec: { ...rule().spec, name: "", text: "", writer: { goal }, protected: true },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
    });
    const el = await render(fakeClient({ rules: [active], history: [] }));
    expect(el.querySelector(".automation-rule-title")?.textContent).toContain(first);
    expect(el.querySelector(".automation-rule-fire")?.getAttribute("aria-label")).toContain(first);
    expect(el.querySelector(".automation-rule-full > code")?.textContent).toBe(goal);
  });

  it("규칙 검색은 붙여넣은 AI 목표의 한글 조합 방식이 달라도 원래 검색어를 유지한다", async () => {
    const spec = rule().spec;
    const rules = [
      rule({ spec: { ...spec, name: "Release", text: "", writer: { goal: "배포 준비" } } }),
      rule({ rule_id: "r-2", spec: { ...spec, name: "Review", text: "", writer: { goal: "검토 준비" } } }),
    ];
    const el = await render(fakeClient({ rules, history: [] }));
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    const query = "배포 준비".normalize("NFD");
    setValue(search, query);
    expect(Array.from(el.querySelectorAll(".automation-rule-title"), node => node.textContent)).toEqual(["Release"]);
    expect(search.value).toBe(query);
  });

  it.each(["ko", "en"] as const)("규칙 목록 검색은 이름·조건 문구·후속 단계·전체 본문·AI 목표에서 일치하는 규칙을 찾는다 (%s)", async language => {
    useI18nStore.setState({ language });
    const spec = rule().spec;
    const rules = [
      rule({ spec: { ...spec, name: "Release", trigger: { kind: "output", phrase: "Tests passed" },
        stop_phrase: "Release complete", text: "", steps: ["build", "publish changelog"] } }),
      rule({ rule_id: "r-2", spec: { ...spec, name: "Review", text: "", writer: { goal: "Check for missing translations" } } }),
      rule({ rule_id: "r-3", spec: { ...spec, name: "Notes", text: "Save a copy of the release notes\nVerify the checksum" } }),
    ];
    const client = fakeClient({ rules, history: [] });
    const el = await render(client);
    const draft = el.querySelector<HTMLTextAreaElement>("#automation-text")!;
    setValue(draft, "계속 쓰고 있는 초안");
    const side = el.querySelector<HTMLElement>(".automation-side")!;
    const search = side.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search, "규칙 목록 검색 입력").not.toBeNull();
    expect(search!.getAttribute("aria-label")).toBe(t("automation.list.search"));
    const titles = () => Array.from(side.querySelectorAll(".automation-rule-title"), node => node.textContent);

    setValue(search, "  CHANGELOG   release ");
    expect(titles()).toEqual(["Release"]);
    setValue(search, "TESTS PASSED");
    expect(titles()).toEqual(["Release"]);
    setValue(search, "release complete");
    expect(titles()).toEqual(["Release"]);
    setValue(search, "translations");
    expect(titles()).toEqual(["Review"]);
    setValue(search, "CHECKSUM");
    expect(titles()).toEqual(["Notes"]);
    setValue(search, "no match");
    expect(titles()).toEqual([]);
    expect(side.textContent).toContain(t("automation.list.noMatches"));
    expect(side.querySelector('[aria-live="polite"]')?.textContent).toBe(t("automation.list.searchCount", { matches: 0, total: 3 }));
    await click(buttonByText(side, t("automation.list.clearSearch")));
    expect(titles()).toEqual(["Release", "Review", "Notes"]);
    expect(document.activeElement).toBe(search);
    expect(draft.value).toBe("계속 쓰고 있는 초안");
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["ctrlKey", "metaKey", "altKey", "shiftKey"] as const)("%s+Escape는 보조 기술에 양보하고 수정자 없는 Escape만 검색을 지운다", async modifier => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    search.focus();
    setValue(search, "nudge");
    const forwarded = vi.fn();
    document.addEventListener("keydown", forwarded);
    onTestFinished(() => document.removeEventListener("keydown", forwarded));
    const modified = new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true, [modifier]: true,
    });
    act(() => { search.dispatchEvent(modified); });
    expect(modified.defaultPrevented).toBe(true);
    expect(search.value).toBe("nudge");
    expect(forwarded).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(search);

    act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);

    const emptyModified = new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true, [modifier]: true,
    });
    act(() => { search.dispatchEvent(emptyModified); });
    expect(document.activeElement).toBe(search);
    expect(forwarded).toHaveBeenCalledTimes(2);

    act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(el.querySelector("#automation-title"));
  });

  it("규칙 검색 입력은 결과 수와 목록, Escape 단축키를 보조 기술에 연결한다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    const results = () => document.getElementById("automation-rule-results");
    const count = () => document.getElementById("automation-rule-search-count");
    expect(search.getAttribute("aria-label")).toContain("조건 문구");
    expect(search.getAttribute("aria-label")).toContain("터미널");
    expect(search.getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect(search.getAttribute("aria-controls")).toBe("automation-rule-results");
    expect(results()?.classList.contains("automation-rules")).toBe(true);
    expect(count()?.getAttribute("aria-live")).toBe("polite");
    expect(linkedDescriptions(search)).toEqual([t("automation.list.count", { n: 1 })]);

    setValue(search, "no match");
    expect(results()).toBeNull();
    expect(search.getAttribute("aria-controls")).toBeNull();
    expect(linkedDescriptions(search)).toEqual([t("automation.list.searchCount", { matches: 0, total: 1 })]);

    setValue(search, "");
    expect(results()).not.toBeNull();
    expect(search.getAttribute("aria-controls")).toBe("automation-rule-results");
    expect(linkedDescriptions(search)).toEqual([t("automation.list.count", { n: 1 })]);
  });

  it("규칙 목록 검색은 조회가 갱신되어도 검색어를 유지하고 Esc로 목록 전체를 복원한다", async () => {
    const first = rule();
    const second = rule({ rule_id: "r-2", spec: { ...first.spec, name: "Watch", text: "build" } });
    const client = fakeClient({ rules: [first, second], history: [] });
    const el = await render(client);
    const side = el.querySelector<HTMLElement>(".automation-side")!;
    const search = side.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(search, "규칙 목록 검색 입력").not.toBeNull();
    search.focus();
    setValue(search, "build");
    expect(side.querySelector(".automation-rule-title")?.textContent).toBe("Watch");
    client.automationList.mockResolvedValue({ rules: [first], history: [] });
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    expect(search.value).toBe("build");
    expect(side.querySelector(".automation-rule-title")).toBeNull();
    expect(side.textContent).toContain(t("automation.list.noMatches"));
    const imeEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(imeEscape, "keyCode", { value: 229 });
    act(() => { search.dispatchEvent(imeEscape); });
    expect(search.value).toBe("build");
    expect(document.activeElement).toBe(search);
    act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);
    expect(side.querySelector(".automation-rule-title")?.textContent).toBe("nudge");
    expect(useWorkbenchStore.getState().page).toBe("automation");
  });

  it("전송 간격 보류는 같은 터미널에서 처리 중인 규칙만 표시하고 불명확하면 추정하지 않는다", async () => {
    const held = rule({ targets: [{ session_id: "sess-a", phase: "held", reason_code: "cooldown", fires: 0 }] });
    const writer = rule({
      rule_id: "other", spec: { ...rule().spec, name: "검토", text: "", writer: { goal: "숨긴 목표" } },
      targets: [{ session_id: "sess-a", phase: "watching", reason_code: "ai-writing", fires: 0 }],
    });
    const client = fakeClient({ rules: [held, writer], history: [] });
    const el = await render(client);
    const reason = () => el.querySelector(".automation-target.phase-held .automation-phase")!.textContent;
    const refresh = (...others: AutomationRule[]) => act(() => useAutomationStore.setState({ rules: [held, ...others] }));
    const fallback = t("automation.reason.cooldown");
    expect(reason()).toContain(t("automation.reason.otherRuleProcessing", { name: "검토" }));
    refresh({ ...writer, spec: { ...writer.spec, name: "" } });
    expect(reason()).toContain(t("automation.reason.unnamedRuleProcessing"));
    expect(reason()).not.toContain("숨긴 목표");
    refresh({ ...writer, targets: [{ ...writer.targets[0], session_id: "sess-b" }] });
    expect(reason()).toContain(fallback);
    refresh({ ...writer, targets: [{ ...writer.targets[0], in_flight: false }] });
    expect(reason()).toContain(fallback);
    refresh({ ...writer, status: "paused" });
    expect(reason()).toContain(fallback);
    refresh(writer, { ...writer, rule_id: "third" });
    expect(reason()).toContain(fallback);
    refresh();
    expect(reason()).toContain(fallback);
    expect(client.automationUpdate).not.toHaveBeenCalled();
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

  it("조회 중 선택한 필터에서 규칙이 빠졌다 돌아오면 이전 삭제 확인을 되살리지 않는다", async () => {
    const waiting = rule({ targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }] });
    const running = { ...waiting, targets: waiting.targets.map(target => ({ ...target, in_flight: true })) };
    const client = fakeClient({ rules: [waiting], history: [] });
    const el = await render(client);
    let release!: (value: AutomationListResult) => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = useAutomationStore.getState().refresh(client);
    const filter = el.querySelector('[data-rule-filter="waiting"]')!;
    await click(filter);
    await click(buttonByText(el, t("automation.list.delete")));
    expect(buttonByText(el, t("automation.list.deleteConfirm"))).toBeDefined();
    await act(async () => {
      release({ rules: [running], history: [] });
      await pending;
    });
    expect(el.querySelector(".automation-rule")).toBeNull();
    await act(async () => useAutomationStore.getState().refresh(client));
    expect(filter.getAttribute("aria-pressed")).toBe("true");
    expect(el.querySelector(".automation-rule")).not.toBeNull();
    expect(buttonByText(el, t("automation.list.deleteConfirm"))).toBeUndefined();
    await click(buttonByText(el, t("automation.list.delete")));
    expect(client.automationDelete).not.toHaveBeenCalled();
  });

  it("규칙 삭제 확인에서 Escape는 목록을 떠나지 않고 같은 버튼에서 확인만 취소한다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    const remove = buttonByText(el, t("automation.list.delete"))!;
    remove.focus();
    await click(remove);
    expect(remove.textContent).toBe(t("automation.list.deleteConfirm"));
    confirmationKey("Escape", { isComposing: true });
    expect(remove.textContent).toBe(t("automation.list.deleteConfirm"));
    expect(confirmationKey("Escape")).toBe(true);
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(document.activeElement).toBe(remove);
    expect(remove.textContent).toBe(t("automation.list.delete"));
    await click(remove);
    expect(client.automationDelete).not.toHaveBeenCalled();
    await click(remove);
    expect(client.automationDelete.mock.calls).toEqual([[{ rule_id: "r-1" }]]);
  });

  it("삭제 확인 중 다른 규칙으로 초점을 옮겨도 Escape는 목록을 떠나기 전에 확인만 취소한다", async () => {
    const client = fakeClient({ rules: [rule(), rule({ rule_id: "r-2" })], history: [] });
    const el = await render(client);
    const remove = buttonByText(el, t("automation.list.delete"))!;
    remove.focus();
    await click(remove);
    expect(remove.textContent).toBe(t("automation.list.deleteConfirm"));
    const next = el.querySelectorAll<HTMLButtonElement>(".automation-rule-toggle")[1];
    next.focus();
    expect(confirmationKey("Escape")).toBe(true);
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(document.activeElement).toBe(next);
    expect(remove.textContent).toBe(t("automation.list.delete"));
    expect(client.automationDelete).not.toHaveBeenCalled();
    confirmationKey("Escape");
    expect(useWorkbenchStore.getState().page).toBe("terminal");
  });

  it("삭제 확인 중 설정이 바뀌면 같은 ID와 이름이어도 확인을 취소하고 진행 갱신은 허용한다", async () => {
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } } });
    const client = fakeClient({ rules: [source], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.delete")));
    const changed = { ...source, spec: { ...source.spec, writer: { goal: "새 목표" } } };
    act(() => useAutomationStore.setState({ rules: [changed] }));
    expect(buttonByText(el, t("automation.list.deleteConfirm"))).toBeUndefined();
    await click(buttonByText(el, t("automation.list.delete")));
    expect(client.automationDelete).not.toHaveBeenCalled();
    act(() => useAutomationStore.setState({ rules: [{
      ...changed, spec: structuredClone(changed.spec), updated_at_ms: 20,
      targets: changed.targets.map(target => ({ ...target, fires: target.fires + 1 })),
    }] }));
    await click(buttonByText(el, t("automation.list.deleteConfirm")));
    expect(client.automationDelete).toHaveBeenCalledTimes(1);
    expect(client.automationDelete).toHaveBeenCalledWith({ rule_id: source.rule_id });
  });

  it("삭제 확인을 누르기 직전에 대상이 갱신되면 화면이 바뀌기 전에도 삭제하지 않는다", async () => {
    const source = rule();
    const client = fakeClient({ rules: [source], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.delete")));
    const confirm = buttonByText(el, t("automation.list.deleteConfirm"))!;
    act(() => {
      useAutomationStore.setState({ rules: [{ ...source, spec: { ...source.spec, target: { kind: "all" } } }] });
      confirm.click();
    });
    await flush();
    expect(client.automationDelete).not.toHaveBeenCalled();
    expect(buttonByText(el, t("automation.list.delete"))).toBeDefined();
  });

  it.each([true, false])("삭제 확인 직후 실행 표시를 지우고 이전 조회로 되살리지 않는다 (deleted=%s)", async deleted => {
    const running = rule({
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", reason_code: "ai-writing", in_flight: true, fires: 0 }],
    });
    const other = rule({ rule_id: "r-2" });
    const list = { rules: [running, other], history: [] };
    const client = fakeClient(list);
    const el = await render(client);
    let release!: (value: AutomationListResult) => void;
    let fail!: (reason: Error) => void;
    client.automationList
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    client.automationDelete.mockResolvedValueOnce({ deleted });
    const old = useAutomationStore.getState().refresh(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    await click(buttonByText(card, t("automation.list.delete")));
    await click(buttonByText(card, t("automation.list.deleteConfirm")));
    const remaining = () => useAutomationStore.getState().rules.map(item => item.rule_id);
    expect(remaining()).toEqual([other.rule_id]);
    expect(card.isConnected).toBe(false);
    await act(async () => { release(list); await old; });
    expect(remaining()).toEqual([other.rule_id]);
    await act(async () => fail(new Error("offline")));
    expect(remaining()).toEqual([other.rule_id]);
    expect(useAutomationStore.getState().error).toBe("offline");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("다른 데몬으로 전환한 뒤 도착한 삭제 확인이 같은 ID의 새 규칙을 지우지 않는다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    let finish!: (value: { deleted: boolean }) => void;
    client.automationDelete.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.delete")));
    await click(buttonByText(el, t("automation.list.deleteConfirm")));
    leave();
    const replacement = rule({ spec: { ...rule().spec, name: "다른 데몬" } });
    const next = await render(fakeClient({ rules: [replacement], history: [] }));
    await act(async () => finish({ deleted: true }));
    expect(next.querySelector(".automation-rule-title")?.textContent).toBe("다른 데몬");
    expect(client.automationList).toHaveBeenCalledTimes(1);
  });

  describe("편집 중인 규칙 삭제", () => {
    async function editAndDelete(client: ReturnType<typeof fakeClient>) {
      const el = await render(client);
      await click(buttonByText(el, t("automation.list.edit")));
      setValue(el.querySelector("#automation-name"), "저장하지 않은 이름");
      await click(buttonByText(el, t("automation.list.delete")));
      await click(buttonByText(el, t("automation.list.deleteConfirm")));
      return el;
    }

    function pendingDelete(client: ReturnType<typeof fakeClient>, remaining: AutomationRule[] = []) {
      let finish!: (result: { deleted: boolean }) => void;
      client.automationDelete.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      return (deleted: boolean) => {
        client.automationList.mockResolvedValue({ rules: remaining, history: [] });
        finish({ deleted });
      };
    }

    it("삭제가 거절되면 입력을 유지하고 원래 규칙에 저장할 수 있다", async () => {
      const source = rule();
      const client = fakeClient({ rules: [source], history: [] });
      client.automationDelete.mockRejectedValueOnce(new RpcClientError("BUSY", "delete rejected", true));
      let el = await editAndDelete(client);
      expect(el.querySelector(".automation-rule [role=alert]")?.textContent).toContain("delete rejected");
      leave();
      el = await render(client);
      expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("저장하지 않은 이름");
      await click(el.querySelector('button[type="submit"]'));
      expect(client.automationUpdate).toHaveBeenCalledWith({
        rule_id: source.rule_id, spec: expect.objectContaining({ name: "저장하지 않은 이름" }),
      });
      expect(client.automationCreate).not.toHaveBeenCalled();
    });

    it.each([true, false])("삭제 응답으로 규칙이 없음을 확인한 뒤 해당 폼을 비운다 (deleted=%s)", async deleted => {
      const client = fakeClient({ rules: [rule()], history: [] });
      const finish = pendingDelete(client);
      const el = await editAndDelete(client);
      expect(useAutomationStore.getState().draft?.name).toBe("저장하지 않은 이름");
      await act(async () => finish(deleted));
      expect(useAutomationStore.getState().draft).toBeNull();
      expect(el.querySelector("#automation-form-title")?.textContent).toBe(t("automation.form.new"));
      expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("");
    });

    it("삭제 대기 중 더 작성한 내용은 새 규칙 초안에 남고 직접 제출할 때만 생성한다", async () => {
      const source = rule();
      const client = fakeClient({ rules: [source], history: [] });
      const finish = pendingDelete(client);
      const el = await editAndDelete(client);
      setValue(el.querySelector("#automation-text"), "이어서 검토");
      await act(async () => finish(true));
      expect(useAutomationStore.getState().draft).toMatchObject({
        editingRuleId: null, name: "저장하지 않은 이름", text: "이어서 검토",
      });
      expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.deletedDraft"));
      expect(client.automationCreate).not.toHaveBeenCalled();
      await click(el.querySelector('button[type="submit"]'));
      expect(client.automationCreate).toHaveBeenCalledWith({
        spec: expect.objectContaining({ name: "저장하지 않은 이름", text: "이어서 검토", target: source.spec.target }),
      });
      expect(client.automationUpdate).not.toHaveBeenCalled();
    });

    it("삭제 응답이 유실되고 새 목록에서 규칙이 사라졌으면 편집한 내용을 새 초안으로 복구한다", async () => {
      const client = fakeClient({ rules: [rule()], history: [] });
      client.automationDelete.mockImplementationOnce(async () => {
        client.automationList.mockResolvedValue({ rules: [], history: [] });
        throw new RpcClientError("BUSY", "rpc timed out", true);
      });
      await editAndDelete(client);
      expect(useAutomationStore.getState().draft).toMatchObject({ editingRuleId: null, name: "저장하지 않은 이름" });
      expect(client.automationDelete).toHaveBeenCalledTimes(1);
      expect(client.automationCreate).not.toHaveBeenCalled();
    });

    it("삭제 결과가 누락되고 목록 조회도 실패하면 카드와 편집값을 유지하고 다시 확인받는다", async () => {
      const source = rule();
      const client = fakeClient({ rules: [source], history: [] });
      client.automationDelete.mockImplementationOnce(async () => {
        client.automationList.mockRejectedValueOnce(new Error("offline"));
        return {} as { deleted: boolean };
      });
      const el = await editAndDelete(client);
      const card = el.querySelector<HTMLElement>(".automation-rule");
      expect(card).not.toBeNull();
      expect(card!.querySelector('[role="alert"]')?.textContent).toContain(
        t("automation.error.ruleUnconfirmed", { message: t("automation.provider.invalid_response") }));
      expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("저장하지 않은 이름");
      expect(useAutomationStore.getState().draft?.editingRuleId).toBe(source.rule_id);
      await click(buttonByText(card!, t("automation.list.delete")));
      expect(client.automationDelete).toHaveBeenCalledTimes(1);
      client.automationList.mockResolvedValue({ rules: [], history: [] });
      await click(buttonByText(card!, t("automation.list.deleteConfirm")));
      expect(client.automationDelete.mock.calls).toEqual(Array(2).fill([{ rule_id: source.rule_id }]));
      expect(el.querySelector(".automation-rule")).toBeNull();
    });

    it("삭제 응답과 목록 조회가 모두 실패하면 규칙이 사라졌다고 단정하지 않는다", async () => {
      const source = rule();
      const client = fakeClient({ rules: [source], history: [] });
      client.automationDelete.mockImplementationOnce(async () => {
        client.automationList.mockRejectedValue(new Error("unknown method automation.list"));
        throw new RpcClientError("DAEMON_UNAVAILABLE", "connection closed", true);
      });
      await editAndDelete(client);
      expect(useAutomationStore.getState().draft).toMatchObject({ editingRuleId: source.rule_id, name: "저장하지 않은 이름" });
    });

    it("늦은 삭제 결과는 화면을 다시 열어 편집한 다른 규칙에 영향을 주지 않는다", async () => {
      const other = rule({ rule_id: "r-2" });
      const client = fakeClient({ rules: [rule(), other], history: [] });
      const finish = pendingDelete(client, [other]);
      await editAndDelete(client);
      leave();
      const el = await render(client);
      await click(buttonByText(el.querySelectorAll<HTMLElement>(".automation-rule")[1], t("automation.list.edit")));
      await click(buttonByText(el, t("automation.history.replaceDraft")));
      expect(useAutomationStore.getState().draft?.editingRuleId).toBe(other.rule_id);
      setValue(el.querySelector("#automation-text"), "두 번째 규칙 수정");
      await act(async () => finish(true));
      expect(useAutomationStore.getState().draft).toMatchObject({ editingRuleId: other.rule_id, text: "두 번째 규칙 수정" });
      expect(el.querySelector("#automation-form-title")?.textContent).toBe(t("automation.form.edit"));
    });
  });

  it("AI 작성을 빈 단계로 바꾸면 저장과 기존 목표의 즉시 실행을 막고 작성 방식을 복구하면 풀린다", async () => {
    const ai = rule({ spec: { ...rule().spec, text: "", writer: { goal: "검토" } } });
    const client = fakeClient({ rules: [ai, { ...ai, rule_id: "r-2" }], history: [] },
      { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    const [card, other] = el.querySelectorAll<HTMLElement>(".automation-rule");
    const send = buttonByText(card, t("automation.list.fireNow"))!;
    await click(buttonByText(card, t("automation.list.edit")));
    expect(send.disabled).toBe(false);
    await click(el.querySelector('input[name="automation-text-mode"][value="steps"]'));
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(el.querySelector("#automation-form-error")?.textContent).toBe(t("automation.error.steps"));
    expect(send.disabled).toBe(true);
    expect(linkedDescriptions(send)).toContain(t("automation.list.unsavedTextMode"));
    expect(buttonByText(other, t("automation.list.fireNow"))?.disabled).toBe(false);
    await click(send);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    expect(send.disabled).toBe(false);
    expect(linkedDescriptions(send)).not.toContain(t("automation.list.unsavedTextMode"));
  });

  it("AI 규칙의 대상이나 CLI 필터를 바꾸면 해당 규칙만 즉시 실행을 막고 원복하면 허용한다", async () => {
    const ai = rule({ spec: { ...rule().spec, text: "", writer: { goal: "검토" } } });
    const client = fakeClient({ rules: [ai, { ...ai, rule_id: "r-2" }], history: [] });
    const el = await render(client);
    const cards = el.querySelectorAll<HTMLElement>(".automation-rule");
    const send = (index = 0) => buttonByText(cards[index], t("automation.list.fireNow"))!;
    await click(buttonByText(cards[0], t("automation.list.edit")));
    const boxes = el.querySelectorAll(".automation-picker-item input");
    await click(boxes[1]);
    await click(boxes[0]);
    expect(send().disabled).toBe(true);
    expect(send(1).disabled).toBe(false);
    expect(buttonByText(cards[0], t("automation.list.pause"))?.disabled).toBe(false);
    await click(send());
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await click(boxes[0]);
    await click(boxes[1]);
    expect(send().disabled).toBe(false);
    await click(el.querySelector('input[name="automation-agents"][value="any"]'));
    expect(send().disabled).toBe(true);
    await click(el.querySelector('input[name="automation-agents"][value="anyAi"]'));
    expect(send().disabled).toBe(false);
    await click(el.querySelector('input[name="automation-target"][value="all"]'));
    expect(send().disabled).toBe(true);
    await click(buttonByText(el.querySelector<HTMLElement>(".automation-form-buttons")!, t("automation.form.cancel")));
    expect(send().disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("전송 뒤 조회 실패 시 이전 상태로 전송·재시도할 수 없고 목록을 다시 읽으면 풀린다", async () => {
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error" }],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    const el = await render(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    const send = () => buttonByText(card, t("automation.list.fireNow"))!;
    const retry = () => buttonByText(card, t("automation.target.retry"))!;
    client.automationList.mockRejectedValueOnce(new Error("offline"));
    await click(send());
    expect(send().disabled).toBe(true);
    expect(retry().disabled).toBe(true);
    expect(buttonByText(card, t("automation.list.pause"))!.disabled).toBe(false);
    await click(send());
    await click(retry());
    await click(el.querySelector(".automation-side > .automation-error button"));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(send().disabled).toBe(false);
    expect(retry().disabled).toBe(false);
  });

  it.each(["ko", "en"] as const)("미전송 입력을 복원하면 성공한 AI 대상의 재전송을 막고 해결 후 해제한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const sent = { session_id: "sess-a", phase: "watching" as const, fires: 1 };
    const partial = { session_id: "sess-b", phase: "paused" as const, fires: 0, reason_code: "left-unsent" };
    const ai = rule({
      spec: { ...rule().spec, target: { kind: "all" }, text: "", writer: { goal: "검토" } },
      targets: [sent, partial],
    });
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const send = buttonByText(el, t("automation.list.fireNow"))!;
    const hint = () => document.getElementById(send.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(send.disabled).toBe(true);
    expect(hint()).toBe(t("automation.list.checkPartial"));
    expect(buttonByText(el, t("automation.target.retry"))).toBeUndefined();
    expect(buttonByText(el, t("automation.list.pause"))!.disabled).toBe(false);
    await click(send);
    expect(client.automationUpdate).not.toHaveBeenCalled();

    const refresh = (target: AutomationRule["targets"][number]) =>
      act(() => useAutomationStore.setState({ rules: [{ ...ai, targets: [target, sent] }] }));
    // 이전 데몬은 부분 입력 뒤에도 감시 중일 수 있다.
    refresh({ ...partial, phase: "watching" });
    expect(send.disabled).toBe(true);
    refresh({ ...partial, reason_code: "submit-timeout" });
    expect(send.disabled).toBe(true);
    refresh({ ...partial, reason_code: "user-input" });
    expect(send.disabled).toBe(false);
    expect(hint()).toBeUndefined();
  });

  it.each(["ko", "en"] as const)("일부 AI 대상 실패·재시도 중 이미 보낸 대상의 중복 전송을 막고 복구 후 해제한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const sent = { session_id: "sess-a", phase: "watching" as const, fires: 1 };
    const failed = { session_id: "sess-b", phase: "watching" as const, fires: 0, reason_code: "ai-error" };
    const ai = rule({
      spec: { ...rule().spec, target: { kind: "all" }, text: "", writer: { goal: "검토" } },
      targets: [sent, failed],
    });
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const send = buttonByText(el, t("automation.list.fireNow"))!;
    const hint = () => document.getElementById(send.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(send.disabled).toBe(true);
    expect(hint()).toContain(t("automation.target.retry"));
    await click(send);
    await click(buttonByText(el, t("automation.target.retry")));
    expect(client.automationUpdate.mock.calls).toEqual([
      [{ rule_id: ai.rule_id, action: "retry_target", session_id: failed.session_id }],
    ]);

    const refresh = (next: AutomationRule) => act(() => useAutomationStore.setState({ rules: [next] }));
    refresh({ ...ai, targets: [sent, { ...failed, reason_code: "ai-writing" }] });
    expect(send.disabled).toBe(true);
    expect(hint()).toBe(t("automation.list.waitForTargets"));
    refresh({ ...ai, targets: [sent, { ...sent, session_id: failed.session_id }] });
    expect(send.disabled).toBe(false);
    expect(send.hasAttribute("aria-describedby")).toBe(false);
    await click(send);
    expect(client.automationUpdate).toHaveBeenLastCalledWith({ rule_id: ai.rule_id, action: "fire_now", expected_session_ids: [sent.session_id, failed.session_id] });
  });

  it("다른 규칙이 작성 중인 터미널을 포함한 전체 전송만 막고 별도 대상 재시도는 허용한다", async () => {
    const spec = { ...rule().spec, target: { kind: "all" as const }, writer: { goal: "검토" }, text: "" };
    const failed = { session_id: "sess-a", phase: "watching" as const, reason_code: "ai-error", fires: 0 };
    const both = rule({ spec, targets: [failed, { ...failed, session_id: "sess-b" }] });
    const active = rule({
      rule_id: "other", spec,
      targets: [{ ...failed, reason_code: "ai-writing" }],
    });
    const client = fakeClient({ rules: [both, active], history: [] });
    const el = await render(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    const send = () => buttonByText(card, t("automation.list.fireNow"))!;
    const retry = (i: number) =>
      buttonByText(card.querySelectorAll<HTMLElement>(".automation-target")[i], t("automation.target.retry"))!;
    expect(send().disabled).toBe(true);
    expect(retry(0).disabled).toBe(true);
    expect(retry(1).disabled).toBe(false);
    await click(send());
    await click(retry(0));
    await click(retry(1));
    expect(client.automationUpdate.mock.calls).toEqual([
      [{ rule_id: both.rule_id, action: "retry_target", session_id: "sess-b" }],
    ]);
    // 승인 전 초안 작성은 전송을 차지하지 않지만, 승인 후 입력 중이면 다시 막는다.
    const draft = { ...active, spec: { ...spec, protected: true } };
    const refresh = async (...others: AutomationRule[]) => {
      client.automationList.mockResolvedValue({ rules: [both, ...others], history: [] });
      await act(async () => useAutomationStore.getState().refresh(client));
    };
    await refresh(draft);
    expect(retry(0).disabled).toBe(false);
    await refresh({ ...draft, targets: [{ ...failed, reason_code: "approved", in_flight: true }] });
    expect(retry(0).disabled).toBe(true);
    await refresh();
    expect(send().disabled).toBe(false);
    expect(retry(0).disabled).toBe(false);
  });

  it.each(["fire_now", "retry_target"])("%s 응답 전에 다시 열어도 같은 터미널의 실행·재시도를 차단한다", async action => {
    const failed = rule({
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", reason_code: "ai-error", fires: 0 }],
    });
    const event = {
      rule_id: failed.rule_id, session_id: "sess-a", event_id: "new", change: "failed" as const,
      reason_code: "ai-error", text: "이전 입력", at_ms: 1000,
    };
    const client = fakeClient({ rules: [failed, { ...failed, rule_id: "r-2" }], history: [event] });
    let fail!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error("offline"));
    }));
    let el = await render(client);
    const card = (index = 0) => el.querySelectorAll<HTMLElement>(".automation-rule")[index];
    const send = () => buttonByText(card(), t("automation.list.fireNow"))!;
    const retry = (index = 0) => buttonByText(card(index), t("automation.target.retry"))!;
    await click(action === "fire_now" ? send() : retry());
    leave();
    el = await render(client);
    await openHistory(el);
    await click(el.querySelector(".automation-history-text summary"));
    // 응답 유실 후 상태를 다시 확인하는 동안 기록의 재시도 버튼이 사라졌다가 다시 렌더링된다.
    const replay = () => buttonByText(el, t("automation.history.retry"))!;
    expect(replay().disabled).toBe(true);
    expect(send().disabled).toBe(true);
    expect(retry().disabled).toBe(true);
    expect(retry(1).disabled).toBe(true);
    expect(buttonByText(card(), t("automation.list.pause"))!.disabled).toBe(false);
    await click(retry());
    await click(send());
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await act(async () => fail());
    await flush();
    expect(replay().disabled).toBe(false);
    expect(retry(1).disabled).toBe(false);
    expect(send().disabled).toBe(false);
    expect(retry().disabled).toBe(false);
  });

  it.each([false, true])("검색으로 숨긴 검토용 초안의 작성·실패·완료를 같은 상태 영역에서 한 번씩 알린다 (FULL ACCESS %s)", async fullAccess => {
    const ai = rule({
      status: "paused",
      spec: { ...rule().spec, name: "빌드", full_access: fullAccess, text: "", writer: { goal: "비공개 목표" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
    });
    const el = await render(fakeClient({ rules: [ai], history: [] }));
    const status = el.querySelector('.automation-target-live[role="status"][aria-live="polite"][aria-atomic="true"]')!;
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    search.focus();
    setValue(search, "no match");
    expect(el.querySelector(".automation-rule")).toBeNull();
    const refresh = (target: AutomationRule["targets"][number]) =>
      act(() => useAutomationStore.setState({ rules: [{ ...ai, targets: [target] }] }));
    const writing = { ...ai.targets[0], in_flight: true, reason_code: "ai-review-writing" };
    refresh(writing);
    expect(status.textContent).toBe(`빌드 · claude · ${t("automation.target.reviewWriting")}`);
    const failed: AutomationRule["targets"][number] = {
      ...ai.targets[0], phase: fullAccess ? "watching" : "paused", reason_code: "ai-auth", detail: "private",
      next_fire_at_ms: fullAccess ? Date.now() + 60_000 : null,
    };
    refresh(failed);
    expect(status.textContent).toBe(`빌드 · claude · ${t("automation.target.aiFailed")}`);
    const message = status.firstChild;
    refresh({ ...failed });
    expect(status.firstChild).toBe(message);
    refresh(writing);
    refresh({ ...ai.targets[0], phase: "paused", reason_code: "cli-draft" });
    expect(status.textContent).toBe(`빌드 · claude · ${t("automation.target.draftReady")}`);
    expect(document.activeElement).toBe(search);
  });

  it("규칙 검색 중 AI가 추가 입력 없이 목표 달성을 알리면 초점을 유지하고 해당 대상의 완료만 읽는다", async () => {
    const ai = rule({
      spec: { ...rule().spec, name: "빌드", target: { kind: "all" }, text: "", writer: { goal: "비공개 목표" } },
      targets: [
        { session_id: "sess-a", phase: "done", fires: 1, reason_code: "ai-done" },
        { session_id: "sess-b", phase: "watching", fires: 2 },
      ],
    });
    const el = await render(fakeClient({ rules: [ai], history: [] }));
    const status = el.querySelector('.automation-target-live[role="status"][aria-live="polite"][aria-atomic="true"]')!;
    expect(status.textContent).toBe("");
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    search.focus();
    setValue(search, "no match");
    expect(el.querySelector(".automation-rule")).toBeNull();

    const refresh = (...targets: AutomationRule["targets"]) =>
      act(() => useAutomationStore.setState({ rules: [{ ...ai, targets }] }));
    const [a, b] = ai.targets;
    refresh(a, { ...b, in_flight: true, reason_code: "ai-writing" });
    expect(status.textContent).toBe(`빌드 · zsh-b · ${t("automation.reason.ai-writing")}`);
    const done = { ...b, phase: "done" as const, reason_code: "ai-done", detail: "비공개 결과" };
    refresh(a, done);
    expect(status.textContent).toBe(`빌드 · zsh-b · ${t("automation.reason.ai-done")}`);
    expect(el.querySelector(".automation-delivery-row")).toBeNull();
    expect(document.activeElement).toBe(search);

    const message = status.firstChild;
    refresh({ ...done }, a);
    confirmationKey("Escape");
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);
    expect(status.isConnected).toBe(true);
    expect(status.firstChild).toBe(message);
    const phase = el.querySelector("#automation-target-r-1-sess-b .automation-phase")!;
    expect(phase.getAttribute("aria-label")).toContain(t("automation.reason.ai-done"));
    expect(phase.hasAttribute("aria-live")).toBe(false);
  });

  it.each(["ko", "en"] as const)("AI 입력 완료는 대상별 횟수가 늘 때만 알린다 (%s)", async language => {
    useI18nStore.setState({ language });
    const ai = rule({
      spec: { ...rule().spec, name: "", target: { kind: "all" }, writer: { goal: "private goal" }, text: "" },
      targets: [
        { session_id: "sess-a", phase: "watching", fires: 4 },
        { session_id: "sess-b", phase: "watching", fires: 1 },
      ],
    });
    const el = await render(fakeClient({ rules: [ai], history: [] }));
    const live = el.querySelector(".automation-target-live")!;
    const refresh = (...targets: AutomationRule["targets"]) =>
      act(() => useAutomationStore.setState({ rules: [{ ...ai, targets }] }));
    const [a, b] = ai.targets;
    expect(live.textContent).toBe("");
    refresh(b, a);
    expect(live.textContent).toBe("");
    const sent = { ...b, fires: 2 };
    refresh(sent, a);
    expect(live.textContent).toBe(language === "ko" ? "zsh-b · AI 입력 완료 · 누적 2회" : "zsh-b · AI input complete · 2 total");
    const text = live.firstChild;
    refresh({ ...a }, { ...sent, next_fire_at_ms: Date.now() + 5000 });
    expect(live.firstChild).toBe(text);
    refresh({ ...a, phase: "paused", fires: 5, reason_code: "cli-draft" }, sent);
    expect(live.textContent).toBe(`claude · ${t("automation.target.draftReady")}`);
  });

  it("AI 규칙 저장이 확인된 때만 실행 탭에 규칙 ID를 알린다", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("BroadcastChannel", class {
      postMessage = postMessage;
      close = vi.fn();
    });
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "기존 목표" } } });
    const list = { rules: [source], history: [] };
    const client = fakeClient(list, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-goal"), "공유하지 않을 목표");
    const save = el.querySelector('.automation-form button[type="submit"]');
    client.automationUpdate.mockRejectedValueOnce(new Error("rejected"));
    await click(save);
    expect(postMessage).not.toHaveBeenCalled();

    // 저장 뒤 편집 탭에서 목록을 못 읽더라도 실행 탭은 자체 조회를 시작해야 한다.
    client.automationUpdate.mockImplementationOnce(async params => {
      client.automationList.mockRejectedValueOnce(new Error("offline"));
      return { ...source, spec: params.spec! };
    });
    await click(save);
    expect(postMessage.mock.calls).toEqual([[[source.rule_id]]]);
  });

  it.each(["expired", "unconfirmed", "submitted", "inserted", "rejected"] as const)(
    "재시작한 규칙의 %s 결과를 읽을 수 있고 옛 승인과 입력은 복원하지 않는다", async outcome => {
      const ended = { ...rule({ status: "ended", ended_reason: "daemon-restart", targets: [] }),
        execution_revision: "36893488147419103232", recovered_approval: outcome };
      const client = fakeClient({ rules: [ended], history: [] });
      const el = await render(client);
      const notice = [...el.querySelectorAll('.automation-rule [role="status"]')]
        .find(item => item.textContent === t(`automation.recovered.${outcome}`));
      expect(notice?.getAttribute("aria-atomic")).toBe("true");
      expect(buttonByText(el, t("automation.review.approve"))).toBeUndefined();
      expect(client.automationUpdate).not.toHaveBeenCalled();
    },
  );

  it("중단·재개·승인·취소의 실행 버전이 바뀔 때만 탭에 규칙 ID를 보낸다", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("BroadcastChannel", class { postMessage = postMessage; close = vi.fn(); });
    const ai = {
      ...rule({ spec: { ...rule().spec, writer: { goal: "private" }, text: "" } }),
      status: "paused" as const, execution_revision: "paused-1",
    };
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const resumed = { ...ai, status: "active" as const, execution_revision: "resumed-1" };
    client.automationList.mockResolvedValue({ rules: [resumed], history: [] });
    client.automationUpdate.mockResolvedValueOnce(resumed);
    await click(buttonByText(el, t("automation.list.resume")));
    expect(client.automationUpdate.mock.calls).toEqual([[
      { rule_id: ai.rule_id, action: "resume", expected_execution_revision: "paused-1" },
    ]]);
    const publish = (execution_revision: string, reason_code: string, review_id?: string) => {
      const next = { ...resumed, execution_revision, targets: [{ ...ai.targets[0], reason_code, review_id }] };
      act(() => useAutomationStore.setState({ rules: [next] }));
    };
    publish("approved", "approved");
    publish("interrupted", "ai-focus-changed", "private-token");
    publish("cancelled", "ai-turn-cancelled");
    publish("cancelled", "ai-turn-cancelled");
    expect(postMessage.mock.calls).toEqual(Array.from({ length: 4 }, () => [[ai.rule_id]]));
  });

  it("다른 탭의 재개를 확인하는 중에 도착한 이전 조회는 새 상태나 입력을 덮지 않는다", async () => {
    let receive!: (event: { data: string[] }) => void;
    vi.stubGlobal("BroadcastChannel", class {
      postMessage = vi.fn();
      close = vi.fn();
      set onmessage(handler: typeof receive) { receive = handler; }
    });
    const ai = { ...rule({ status: "paused", spec: { ...rule().spec, writer: { goal: "review" }, text: "" } }),
      execution_revision: "v1" };
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const resume = buttonByText(el, t("automation.list.resume"))!;
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    setValue(search, "nudge");
    let old!: () => void;
    let latest!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => {
      old = () => resolve({ rules: [{ ...ai, status: "ended", execution_revision: "stale" }], history: [] });
    })).mockImplementationOnce(() => new Promise(resolve => {
      latest = () => resolve({ rules: [{ ...ai, status: "active", execution_revision: "v2" }], history: [] });
    }));
    const pending = useAutomationStore.getState().refresh(client);
    act(() => receive({ data: [ai.rule_id] }));
    expect(resume.disabled).toBe(true);
    await click(resume);
    await act(async () => { old(); await pending; });
    expect(useAutomationStore.getState().rules[0]).toMatchObject({ status: "paused", execution_revision: "v1" });
    await act(async () => latest());
    expect(useAutomationStore.getState().rules[0]).toMatchObject({ status: "active", execution_revision: "v2" });
    expect(buttonByText(el, t("automation.list.resume"))).toBeUndefined();
    expect(search.value).toBe("nudge");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("재조회 중 같은 규칙의 변경 알림이 겹쳐도 최신 설정을 확인할 때까지 실행을 막는다", async () => {
    let receive!: (event: { data: unknown }) => void;
    vi.stubGlobal("BroadcastChannel", class {
      postMessage = vi.fn();
      close = vi.fn();
      set onmessage(handler: typeof receive) { receive = handler; }
    });
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "기존 목표" } } });
    const client = fakeClient({ rules: [source], history: [] });
    const el = await render(client);
    const send = buttonByText(el, t("automation.list.fireNow"))!;
    let finish!: () => void;
    const pending = () => new Promise<AutomationListResult>(resolve => {
      finish = () => resolve({ rules: [source], history: [] });
    });
    client.automationList.mockClear().mockImplementationOnce(pending).mockImplementationOnce(pending);
    const signal = () => act(() => receive({ data: [source.rule_id] }));
    signal();
    signal();
    signal();
    expect(client.automationList).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(client.automationList).toHaveBeenCalledTimes(2);
    expect(send.disabled).toBe(true);
    await act(async () => finish());
    expect(send.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("다른 탭의 중단 알림은 데몬에서 재확인하고 그동안 해당 규칙의 실행만 막는다", async () => {
    const postMessage = vi.fn();
    const close = vi.fn();
    let receive!: (event: { data: unknown }) => void;
    vi.stubGlobal("BroadcastChannel", class {
      postMessage = postMessage;
      close = close;
      set onmessage(handler: typeof receive) { receive = handler; }
    });
    const ai = rule({
      spec: { ...rule().spec, writer: { goal: "private" }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", reason_code: "ai-error", fires: 0 }],
    });
    const other = rule({ rule_id: "r-2", targets: [{ session_id: "sess-b", phase: "watching", fires: 0 }] });
    const client = fakeClient({ rules: [ai, other], history: [] });
    const el = await render(client);
    const [card, independent] = el.querySelectorAll<HTMLElement>(".automation-rule");
    const retry = buttonByText(card, t("automation.target.retry"))!;
    let finish!: () => void;
    client.automationList.mockClear().mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ rules: [ai, other], history: [] });
    }));
    act(() => receive({ data: ["unknown"] }));
    expect(client.automationList).not.toHaveBeenCalled();
    act(() => receive({ data: [ai.rule_id] }));
    expect(retry.disabled).toBe(true);
    expect(buttonByText(independent, t("automation.list.fireNow"))!.disabled).toBe(false);
    await click(retry);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(retry.disabled).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();

    act(() => useAutomationStore.setState({ rules: [{ ...ai, status: "paused" }, other] }));
    expect(postMessage.mock.calls).toEqual([[[ai.rule_id]]]);
    leave();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(["ko", "en"] as const)("다른 탭과 대상이 겹치면 전체 전송을 버리고 재시도는 지정한 터미널만 잠근다 (%s)", async language => {
    useI18nStore.setState({ language });
    const held = new Set(["iyagi:automation-session:sess-b"]);
    const request = vi.fn(async (name: string, options: LockOptions, callback: LockGrantedCallback<Promise<void>>) => {
      expect(options.ifAvailable).toBe(true);
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        await callback({ name, mode: "exclusive" });
      } finally {
        held.delete(name);
      }
    });
    vi.stubGlobal("navigator", { locks: { request } });
    const ai = rule({
      spec: { ...rule().spec, target: { kind: "all" }, writer: { goal: "검토" }, text: "" },
      targets: [
        { session_id: "sess-b", phase: "watching", reason_code: "ai-error", fires: 0 },
        { session_id: "sess-a", phase: "watching", reason_code: "ai-error", fires: 0 },
      ],
    });
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const send = buttonByText(el, t("automation.list.fireNow"))!;
    const [busy, free] = el.querySelectorAll<HTMLElement>(".automation-target");
    await click(send);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.otherRuleTab"));
    expect(send.disabled).toBe(false);
    await click(buttonByText(busy, t("automation.target.retry")));
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect([...held]).toEqual(["iyagi:automation-session:sess-b"]);
    await click(buttonByText(free, t("automation.target.retry")));
    expect(client.automationUpdate.mock.calls).toEqual([
      [{ rule_id: ai.rule_id, action: "retry_target", session_id: "sess-a" }],
    ]);
    expect([...held]).toEqual(["iyagi:automation-session:sess-b"]);
  });

  it.each(["ko", "en"] as const)("다른 탭이 실행 중이면 보내기와 재시도를 대기열에 넣지 않는다 (%s)", async language => {
    useI18nStore.setState({ language });
    const request = vi.fn(async (_name: string, _options: LockOptions, callback: LockGrantedCallback<Promise<void>>) => callback(null));
    vi.stubGlobal("navigator", { locks: { request } });
    const ai = rule({
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", reason_code: "ai-error", fires: 0 }],
    });
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const send = buttonByText(el, t("automation.list.fireNow"))!;
    await click(send);
    await click(buttonByText(el, t("automation.target.retry")));
    expect(request).toHaveBeenCalledTimes(2);
    for (const [name, options] of request.mock.calls) {
      expect(name).toBe(`iyagi:automation:${ai.rule_id}`);
      expect(options.ifAvailable).toBe(true);
    }
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.otherTab"));
    expect(send.disabled).toBe(false);
  });

  it("취소 직전 입력한 글자가 남으면 재개한 규칙도 다시 보내지 않고 입력 줄 정리를 안내한다", async () => {
    const target = { session_id: "sess-a", phase: "paused" as const, reason_code: "left-unsent", fires: 0 };
    const active = rule({
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      targets: [target],
    });
    const client = fakeClient({ rules: [active], history: [] });
    const el = await render(client);
    const warning = () => el.querySelector('.automation-target [role="alert"]');
    expect(warning()?.textContent).toContain("Enter를 누르면 남은 글자도 전송됩니다");
    expect(buttonByText(el, t("automation.list.resume"))).toBeUndefined();
    const send = () => buttonByText(el, t("automation.list.fireNow"))!;
    expect(send().disabled).toBe(true);
    act(() => useAutomationStore.setState({
      rules: [{ ...active, targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }] }],
    }));
    expect(warning()).toBeNull();
    expect(send().disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["resume", "cancel"] as const)("터미널 전환 후 중단한 대상과 해당 실행에만 결정을 보낸다 (%s)", async choice => {
    const ai = {
      ...rule({ targets: [
        { session_id: "sess-a", phase: "paused", reason_code: "ai-focus-changed", review_id: "turn-1", fires: 0 },
        { session_id: "sess-b", phase: "watching", fires: 0 },
      ] }),
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      rule_revision: "rev2",
    };
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const rows = el.querySelectorAll<HTMLElement>(".automation-target");
    const label = t(`automation.interruption.${choice}`);
    const action = buttonByText(rows[0], label)!;
    expect(action.getAttribute("aria-label")).toContain(label);
    expect(linkedDescriptions(action)).toEqual([
      t("automation.reason.ai-focus-changed"), t("automation.interruption.hint"),
    ]);
    expect(buttonByText(rows[1], label)).toBeUndefined();
    expect(buttonByText(el, t("automation.list.resume"))).toBeUndefined();
    await click(action);
    expect(client.automationUpdate.mock.calls).toEqual([[
      { rule_id: ai.rule_id, session_id: "sess-a", expected_rule_revision: "rev2",
        review_id: "turn-1", action: `${choice}_interrupted` },
    ]]);
  });

  it.each(["resume", "cancel"] as const)("다른 창에서 중단 상태가 바뀌면 사라진 %s 버튼의 초점만 해당 터미널 상태로 돌린다", async choice => {
    const target = { session_id: "sess-b", phase: "paused" as const, reason_code: "ai-focus-changed", review_id: "turn-1", fires: 0 };
    const other = { session_id: "sess-a", phase: "watching" as const, fires: 0 };
    const ai = {
      ...rule({ targets: [other, target] }),
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      rule_revision: "rev2",
    };
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const refresh = (next: AutomationRule["targets"][number]) =>
      act(() => useAutomationStore.setState({ rules: [{ ...ai, targets: [other, next] }] }));
    const action = () => buttonByText(el, t(`automation.interruption.${choice}`))!;
    const phase = el.querySelectorAll<HTMLElement>(".automation-target .automation-phase")[1];
    const original = action();
    original.focus();
    refresh({ ...target });
    expect(document.activeElement).toBe(original);
    // 같은 위치의 새 실행을 연속 Enter로 재개하거나 취소할 수 없어야 한다.
    const next = { ...target, reason_code: "ai-input-changed", review_id: "turn-2" };
    refresh(next);
    expect(document.activeElement).toBe(phase);
    expect(linkedDescriptions(phase)).toEqual([t("automation.reason.ai-input-changed")]);
    expect(linkedDescriptions(action())).toEqual([t("automation.reason.ai-input-changed"), t("automation.interruption.hint")]);
    action().focus();
    const watching = { ...other, session_id: target.session_id };
    refresh(watching);
    expect(document.activeElement).toBe(phase);
    expect(phase.getAttribute("aria-live")).toBe("polite");
    expect(phase.getAttribute("aria-label")).toContain(t("automation.phase.watching"));
    expect(phase.hasAttribute("aria-describedby")).toBe(false);
    refresh(target);
    action().focus();
    const pause = buttonByText(el, t("automation.list.pause"))!;
    pause.focus();
    refresh(watching);
    expect(document.activeElement).toBe(pause);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["ai-owner-changed", "ai-shell-changed", "ai-input-cancelled", "ai-input-changed", "ai-focus-changed"] as const)("작성 중 소유권이 바뀌면 원래 대상에만 미전송을 알리고 자동으로 재시도하지 않는다 (%s)", async reason => {
    const target = { session_id: "sess-a", phase: "watching" as const, fires: 0 };
    const other = { ...target, session_id: "sess-b" };
    const ai = rule({
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      targets: [{ ...target, reason_code: "ai-writing", in_flight: true }, other],
    });
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const refresh = (next: AutomationRule) => act(() => useAutomationStore.setState({ rules: [next] }));
    refresh({ ...ai, targets: [other, { ...target, phase: "paused", reason_code: reason }] });
    const rows = el.querySelectorAll(".automation-target");
    expect(rows[0].querySelector('[role="alert"]')).toBeNull();
    const notice = rows[1].querySelector('[role="alert"]')?.textContent;
    expect(notice).toContain(t(`automation.reason.${reason}`));
    if (reason === "ai-shell-changed") expect(notice).toContain("입력 모드");
    if (reason === "ai-input-changed") expect(notice).toContain("직접 입력");
    expect(el.textContent).not.toContain(t("automation.reason.ai-writing"));
    expect(buttonByText(el, t("notifications.action.copyDraft"))).toBeUndefined();
    refresh({ ...ai, targets: [other, target] });
    expect(el.querySelector('.automation-target [role="alert"]')).toBeNull();
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("접힌 규칙과 실행 줄에 작성 대상 수, 검토용 초안 작성, 취소 과정을 함께 표시한다", async () => {
    const target = { session_id: "sess-a", phase: "watching" as const, fires: 0 };
    const ai = rule({ spec: { ...rule().spec, writer: { goal: "검토" }, text: "", protected: false },
      targets: [target] });
    const el = await render(fakeClient({ rules: [ai], history: [] }));
    const summary = () => el.querySelector(".automation-rule-summary")?.textContent;
    const writing = { ...target, reason_code: "ai-writing", in_flight: true };
    const refresh = (next: AutomationRule) => act(() => useAutomationStore.setState({ rules: [next] }));
    const check = (label: string, overview = label) => {
      expect(el.querySelector(".automation-rule-toggle")?.getAttribute("aria-expanded")).toBe("false");
      expect(summary()).toContain(overview);
      expect(el.querySelector(".automation-run-status strong")?.textContent).toBe(label);
    };
    refresh({ ...ai, targets: [writing, { ...writing, session_id: "sess-b" }] });
    check("AI 작성 중 · 터미널 2개", t("automation.reason.ai-writing") + " · 터미널 2개");
    refresh({ ...ai, status: "paused", targets: [{ ...writing, reason_code: "ai-review-writing" }] });
    check("초안 작성 중");
    refresh({ ...ai, status: "paused", targets: [writing] });
    check(t("automation.target.cancelling"));
    refresh({ ...ai, status: "paused", targets: [{ ...target, reason_code: "ai-cancelled" }] });
    expect(summary()).not.toContain(t("automation.target.cancelling"));
    expect(el.querySelector(".automation-run-bar")).toBeNull();
  });

  it("복귀 단추에서 실행 줄의 검토·중단을 양방향으로 탐색하고 양 끝에서는 Tab을 가두지 않는다", async () => {
    const ai = {
      ...rule({ targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-writing", in_flight: true }] }),
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      rule_revision: "rev1",
    };
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const back = el.querySelector<HTMLButtonElement>(".automation-return")!;
    const bar = el.querySelector<HTMLElement>(".automation-run-bar")!;
    const [review, stop] = bar.querySelectorAll("button");
    const tab = (shiftKey = false) => {
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    back.focus();
    expect(tab(true)).toBe(false);
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(review);
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(stop);
    expect(tab()).toBe(false);
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(review);
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(back);
    review.disabled = true;
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(stop);
    back.focus();
    bar.style.display = "none";
    expect(tab()).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("자동 입력 끄기는 표시한 버전만 멈추고 취소와 구별해 초안 준비를 안내한다", async () => {
    const target = { session_id: "sess-a", phase: "watching" as const, fires: 0 };
    const ai = {
      ...rule({ targets: [{ ...target, reason_code: "ai-writing", in_flight: true }] }),
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      rule_revision: "rev1",
    };
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const paused = { ...ai, status: "paused" as const,
      targets: [{ ...target, reason_code: "ai-review-writing", in_flight: true }] };
    client.automationList.mockResolvedValue({ rules: [paused], history: [] });
    await click(buttonByText(el, t("automation.list.pauseForReview")));
    expect(client.automationUpdate.mock.calls).toEqual([[
      { rule_id: ai.rule_id, action: "pause_for_review", expected_rule_revision: "rev1" },
    ]]);
    const status = () => el.querySelector('.automation-target [role="status"]')?.textContent;
    expect(status()).toContain(t("automation.target.reviewWriting"));
    expect(el.textContent).not.toContain(t("automation.target.cancelling"));
    act(() => useAutomationStore.setState({ rules: [{
      ...paused, targets: [{ ...target, phase: "paused", reason_code: "cli-draft" }],
    }] }));
    expect(status()).toContain(t("automation.target.draftReady"));
    expect(buttonByText(el, t("automation.list.fireNow"))).toBeUndefined();
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("멈춘 대상은 AI 작성 취소 중과 미전송 확정을 구분하고 재개하면 안내를 지운다", async () => {
    const target = { session_id: "sess-a", phase: "watching" as const, fires: 0 };
    const paused = rule({
      status: "paused",
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      targets: [{ ...target, reason_code: "ai-writing", in_flight: true }],
    });
    const el = await render(fakeClient({ rules: [paused], history: [] }));
    const status = () => el.querySelector('.automation-target [role="status"]')?.textContent;
    expect(status()).toContain(t("automation.target.cancelling"));
    expect(el.textContent).not.toContain(t("automation.reason.ai-writing"));
    const refresh = (next: AutomationRule) => act(() => useAutomationStore.setState({ rules: [next] }));
    refresh({ ...paused, targets: [{ ...target, reason_code: "ai-cancelled" }] });
    expect(status()).toContain(t("automation.target.cancelled"));
    refresh({ ...paused, targets: [{ ...target, reason_code: "left-unsent" }] });
    expect(el.textContent).not.toContain(t("automation.target.cancelled"));
    expect(el.textContent).toContain(t("automation.reason.left-unsent"));
    refresh({ ...paused, status: "active", targets: [target] });
    expect(status()).toBeUndefined();
  });

  it("저장 목표 검토와 적용·취소의 접근 가능한 이름으로 규칙과 대상 터미널을 구분한다", async () => {
    const ids = ["sess-a", "sess-b"];
    const ai = {
      ...rule({ targets: ids.map(session_id => ({ session_id, phase: "paused" as const, reason_code: "edit-review", fires: 0 })) }),
      spec: { ...rule().spec, name: "Build", writer: { goal: "저장된 목표" }, text: "",
        target: { kind: "sessions" as const, session_ids: ids } },
      rule_revision: "rev1",
    };
    const el = await render(fakeClient({ rules: [ai], history: [] }));
    const reviews = el.querySelectorAll<HTMLDetailsElement>(".automation-safety-summary details");
    expect(reviews).toHaveLength(2);
    reviews.forEach((review, index) => {
      review.open = true;
      const controls = review.parentElement!.querySelectorAll<HTMLElement>("summary, button");
      expect(controls).toHaveLength(3);
      for (const control of controls) {
        const name = control.getAttribute("aria-label") ?? control.textContent;
        expect(name).toContain(control.textContent);
        expect(name).toContain("Build");
        expect(name).toContain(index === 0 ? "claude" : "zsh-b");
      }
    });
  });

  it("검토 중 다시 저장되면 적용 선택을 닫고 새로 검토한 대상과 버전만 요청한다", async () => {
    const ai = {
      ...rule({ targets: [{ session_id: "sess-a", phase: "paused", reason_code: "edit-review", fires: 0 }] }),
      spec: { ...rule().spec, writer: { goal: "저장된 목표" }, text: "" },
      rule_revision: "rev1",
    };
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const review = () => el.querySelector<HTMLDetailsElement>(".automation-safety-summary details")!;
    expect(review().open).toBe(false);
    review().open = true;
    const updated = { ...ai, rule_revision: "rev2" };
    client.automationList.mockResolvedValue({ rules: [updated], history: [] });
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    expect(review().open).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    review().open = true;
    await click(buttonByText(el, t("automation.editReview.apply")));
    expect(client.automationUpdate.mock.calls).toEqual([[
      { rule_id: ai.rule_id, session_id: "sess-a", expected_rule_revision: "rev2", action: "recompose_edited" },
    ]]);
  });

  it.each(["pending", "completed", "failed", "cancelled"] as const)("지금 보내기 응답에서 확인된 실행 상태를 알린다 (%s)", async status => {
    const target = { session_id: "sess-a", phase: "watching" as const, fires: 0 };
    const active = { ...rule({ targets: [target] }), rule_revision: "rev" };
    const client = fakeClient({ rules: [active], history: [] });
    client.automationUpdate.mockImplementationOnce(async ({ request_id }) => ({
      ...active, targets: [{ ...target, manual_fire: { request_id: request_id!, status, target_count: 1 } }],
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.fireNow")));
    expect(client.automationUpdate.mock.calls[0][0].request_id).toBeTruthy();
    expect(useWorkbenchStore.getState().toast).toBe(
      status === "pending" ? t("automation.toast.fireNow") : t(`automation.recovery.${status}`));
  });

  it.each(["completed", "cancelled"] as const)("응답 유실 시 같은 요청의 모든 대상이 확인된 뒤에만 %s 상태를 알린다", async status => {
    const target = { session_id: "sess-a", phase: "watching" as const, fires: 3 };
    const ai = {
      ...rule({ targets: [target] }),
      spec: { ...rule().spec, writer: { goal: "목표" }, text: "" },
      rule_revision: "rev",
    };
    const client = fakeClient({ rules: [ai], history: [] });
    client.automationUpdate.mockRejectedValueOnce(new RpcClientError("BUSY", "rpc timed out", true));
    const el = await render(client);
    const send = () => buttonByText(el, t("automation.list.fireNow"))!;
    await click(send());
    const request = client.automationUpdate.mock.calls[0][0].request_id!;
    expect(send().disabled).toBe(true);
    const check = async (id: string, count: number) => {
      const manual_fire = { request_id: id, status, target_count: count };
      client.automationList.mockResolvedValue({ rules: [{ ...ai, targets: [{ ...target, manual_fire }] }], history: [] });
      await click(buttonByText(el, t("automation.recovery.check")));
    };
    await check("other", 1);
    expect(el.textContent).toContain(t("automation.recovery.unconfirmed"));
    await click(el.querySelector(".automation-recovery-row button"));
    const card = el.querySelector(".automation-rule")!;
    expect(document.activeElement).toBe(card);
    expect(card.getAttribute("aria-label")).toBe(ai.spec.name);
    const descriptions = card.getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id)!.textContent);
    expect(descriptions).toContain(t("automation.recovery.unconfirmed"));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await check(request, 2);
    expect(el.textContent).toContain(t("automation.recovery.unconfirmed"));
    await check(request, 1);
    expect(el.textContent).toContain(t(`automation.recovery.${status}`));
    expect(el.textContent).not.toContain(t("automation.recovery.unconfirmed"));
    await click(send());
    await click(buttonByText(el, t("automation.recovery.dismiss")));
    expect(send().disabled).toBe(false);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it.each(["현재 화면", "다시 연 화면"])("영수증 없는 접수 응답은 %s에서 결과 확인 후 미확인 경고를 해제한다", async screen => {
    const target = { session_id: "sess-a", phase: "watching" as const, fires: 0 };
    const ai = {
      ...rule({ targets: [target] }),
      spec: { ...rule().spec, writer: { goal: "목표" }, text: "" }, rule_revision: "rev",
    };
    const client = fakeClient({ rules: [ai], history: [] });
    client.automationUpdate.mockResolvedValueOnce(ai);
    const recoveryKey = `iyagi.automation.unconfirmed.${ai.rule_id}`;
    onTestFinished(() => localStorage.removeItem(recoveryKey));
    let el = await render(client);
    await click(buttonByText(el, t("automation.list.fireNow")));
    const request = client.automationUpdate.mock.calls[0][0].request_id!;
    expect(localStorage.getItem(recoveryKey)).toBe(request);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.recovery.unconfirmed"));
    expect(buttonByText(el, t("automation.list.fireNow"))?.disabled).toBe(true);

    if (screen === "다시 연 화면") {
      leave();
      el = await render(client);
    }
    const card = el.querySelector(".automation-rule")!;
    expect(card.textContent).toContain(t("automation.recovery.unconfirmed"));
    client.automationList.mockResolvedValue({ rules: [{ ...ai, targets: [{
      ...target, fires: 1, manual_fire: { request_id: request, status: "completed", target_count: 1 },
    }] }], history: [] });
    await click(buttonByText(el, t("automation.recovery.check")));
    expect(card.textContent).toContain(t("automation.recovery.completed"));
    expect(card.textContent).not.toContain(t("automation.recovery.unconfirmed"));
    expect(buttonByText(el, t("automation.list.fireNow"))?.disabled).toBe(true);
    await click(buttonByText(el, t("automation.recovery.dismiss")));
    expect(localStorage.getItem(recoveryKey)).toBeNull();
    expect(buttonByText(el, t("automation.list.fireNow"))?.disabled).toBe(false);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it.each(["automation_targets_changed", "automation_session_busy", "automation_request_superseded"] as const)("지금 보내기는 보호 모드에서는 충돌 시 자동 재시도하지 않는다 (%s)", async reason => {
    const active = {
      ...rule({ targets: [
        { session_id: "sess-a", phase: "watching", fires: 0 },
        { session_id: "sess-b", phase: "paused", fires: 0 },
      ] }),
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "", protected: true },
      rule_revision: "same", fire_generation: "9007199254740993",
    };
    const client = fakeClient({ rules: [active], history: [] });
    client.automationUpdate.mockRejectedValueOnce(new RpcClientError(
      reason === "automation_session_busy" ? "INVALID_STATE" : "REVISION_CONFLICT", "conflict", false, { reason_code: reason },
    ));
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.composeNow")));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({
      action: "fire_now", expected_rule_revision: "same", expected_session_ids: ["sess-a"],
      expected_fire_generation: active.fire_generation,
    });
    expect(el.querySelector(".automation-rule [role=alert]")?.textContent)
      .toContain(t(`automation.error.rejected.${reason}`));
  });

  it.each(["automation_rule_changed", "automation_targets_changed", "automation_session_busy", "automation_request_superseded"] as const)(
    "비보호 모드는 충돌 뒤 대상이 그대로면 최신 활성 규칙으로 같은 터미널에 한 번 재시도한다 (%s)", async reason => {
      const active = {
        ...rule({ targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }] }),
        spec: { ...rule().spec, writer: { goal: "최신 목표" }, text: "", protected: false },
        rule_revision: "latest", fire_generation: "9007199254740993",
      };
      const client = fakeClient({ rules: [active], history: [] });
      client.automationUpdate.mockRejectedValueOnce(new RpcClientError(
        reason === "automation_session_busy" ? "INVALID_STATE" : "REVISION_CONFLICT", "conflict", false, { reason_code: reason },
      ));
      const el = await render(client);
      await click(buttonByText(el, t("automation.list.fireNow")));

      expect(client.automationUpdate).toHaveBeenCalledTimes(2);
      // 다시 보내는 곳은 누를 때 본 터미널 그대로다(대상이 달라진 경우는 AutomationPage.fireTargetsRetry.dom.test.tsx).
      expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({ action: "fire_now", expected_session_ids: ["sess-a"] });
      expect(client.automationUpdate.mock.calls[1][0]).toMatchObject({
        rule_id: active.rule_id, action: "fire_now", expected_rule_revision: "latest",
        expected_session_ids: ["sess-a"], expected_fire_generation: active.fire_generation,
      });
      const ids = client.automationUpdate.mock.calls.map(([request]) => request.request_id);
      expect(ids[1]).not.toBe(ids[0]);
      expect(el.querySelector(".automation-rule [role=alert]")).toBeNull();
    });

  it.each(["ko", "en"] as const)("목표 변경으로 검색에서 빠진 충돌은 명시적으로 확인한 뒤에만 최신 버전으로 보낸다 (%s)", async language => {
    useI18nStore.setState({ language });
    const ai = {
      ...rule({ targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }] }),
      spec: { ...rule().spec, writer: { goal: "기존 목표" }, text: "", protected: true },
      rule_revision: "old",
    };
    const saved = { ...ai, spec: { ...ai.spec, writer: { goal: "새 목표" } }, rule_revision: "new" };
    const other = rule({ rule_id: "other" });
    const client = fakeClient({ rules: [other, ai], history: [] });
    client.automationUpdate.mockImplementationOnce(async () => {
      client.automationList.mockResolvedValue({ rules: [other, saved], history: [] });
      throw new RpcClientError("REVISION_CONFLICT", "changed", false, { reason_code: "automation_rule_changed" });
    });
    const el = await render(client);
    const side = el.querySelector<HTMLElement>(".automation-side")!;
    const search = side.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(search, "기존 목표");
    await click(buttonByText(side, t("automation.list.composeNow")));
    expect(side.querySelector(".automation-rule")).toBeNull();
    expect(side.querySelector('[role="alert"]')?.textContent).toContain(t("automation.list.hiddenConflict", { name: ai.spec.name }));
    expect(search.value).toBe("기존 목표");
    await click(buttonByText(side, t("automation.list.showLatest")));
    const card = document.activeElement?.closest<HTMLElement>(".automation-rule");
    expect(card?.textContent).toContain("새 목표");
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await click(buttonByText(card!, t("automation.list.composeNow")));
    expect(client.automationUpdate.mock.calls).toEqual(["old", "new"].map(expected_rule_revision => [
      { rule_id: ai.rule_id, action: "fire_now", expected_rule_revision, request_id: expect.any(String), expected_session_ids: ["sess-a"] },
    ]));
    const ids = client.automationUpdate.mock.calls.map(([request]) => request.request_id);
    expect(ids[1]).not.toBe(ids[0]);
  });

  it.each(["fire_now", "retry_target"])("저장 알림이 늦어도 %s 직전에 같은 시각의 다른 설정을 거절한다", async action => {
    const held = new Set<string>();
    vi.stubGlobal("navigator", { locks: {
      request: async (name: string, _options: LockOptions, callback: LockGrantedCallback<Promise<void>>) => {
        held.add(name);
        try {
          await callback({ name, mode: "exclusive" });
        } finally {
          held.delete(name);
        }
      },
    } });
    const ai = rule({
      spec: { ...rule().spec, writer: { goal: "기존 목표" }, text: "", protected: true },
      targets: [{ session_id: "sess-a", phase: "watching", reason_code: "ai-error", fires: 0 }],
    });
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    const send = () => buttonByText(el, t(action === "fire_now" ? "automation.list.composeNow" : "automation.target.retry"));
    const saved = { ...ai, spec: { ...ai.spec, writer: { goal: "새 목표" } } };
    const editLock = `iyagi:automation-edit:${ai.rule_id}`;
    const checks: boolean[] = [];
    client.automationList.mockImplementation(async () => {
      checks.push(held.has(editLock));
      return { rules: [saved], history: [] };
    });
    await click(send());
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.checkRule"));
    expect(el.querySelector(".automation-rule")?.textContent).toContain("새 목표");
    expect(checks).toEqual([true]);
    expect(held.size).toBe(0);

    // 진행 시각만 바뀌면 다시 누른 요청은 허용하되, 제출까지 편집 잠금을 놓지 않는다.
    client.automationList.mockResolvedValue({ rules: [{ ...saved, updated_at_ms: 2 }], history: [] });
    client.automationUpdate.mockImplementation(async () => {
      checks.push(held.has(editLock));
      return saved;
    });
    await click(send());
    expect(checks).toEqual([true, true]);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(held.size).toBe(0);
  });

  it.each(["offline", "targets"])("제출 직전 조회에 실패하거나 전송 대상이 달라지면 중단한다 (%s)", async change => {
    vi.stubGlobal("navigator", { locks: {
      request: (name: string, _options: LockOptions, callback: LockGrantedCallback<Promise<void>>) =>
        callback({ name, mode: "exclusive" }),
    } });
    const ai = rule({
      spec: { ...rule().spec, target: { kind: "all" }, writer: { goal: "검토" }, text: "", protected: true },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
    });
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    if (change === "offline") client.automationList.mockRejectedValueOnce(new Error("offline"));
    else client.automationList.mockResolvedValueOnce({
      rules: [{ ...ai, targets: [{ ...ai.targets[0], session_id: "sess-b" }] }], history: [],
    });
    await click(buttonByText(el, t("automation.list.composeNow")));
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.checkRule"));
    expect(useAutomationStore.getState().error).toBe(change === "offline" ? "offline" : null);
  });

  it("충돌 후 최신 규칙이 보호 모드로 바뀌면 자동 재시도하지 않는다", async () => {
    const ai = {
      ...rule({
        spec: { ...rule().spec, writer: { goal: "기존 목표" }, text: "", protected: false },
        targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
      }),
      rule_revision: "old",
    };
    const protectedRule = { ...ai, spec: { ...ai.spec, protected: true }, rule_revision: "new" };
    const client = fakeClient({ rules: [ai], history: [] });
    client.automationUpdate.mockRejectedValueOnce(new RpcClientError(
      "REVISION_CONFLICT", "changed", false, { reason_code: "automation_rule_changed" },
    ));
    const el = await render(client);
    client.automationList.mockResolvedValue({ rules: [protectedRule], history: [] });
    await click(buttonByText(el, t("automation.list.fireNow")));

    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(el.querySelector(".automation-rule [role=alert]")?.textContent)
      .toContain(t("automation.error.rejected.automation_rule_changed"));
  });

  it.each([
    { title: "바뀐 최신 목표·세대로, 누를 때 본 대상에 진행한다", latest: "sess-a" },
    { title: "대상까지 바뀌었으면 최신 대상으로 보내지 않고 목록을 확인하라고 알린다", latest: "sess-b" },
  ])("비보호 모드는 제출 전 조회에서 $title", async ({ latest }) => {
    vi.stubGlobal("navigator", { locks: {
      request: (name: string, _options: LockOptions, callback: LockGrantedCallback<Promise<void>>) =>
        callback({ name, mode: "exclusive" }),
    } });
    const ai = {
      ...rule({
        spec: { ...rule().spec, target: { kind: "all" }, writer: { goal: "기존 목표" }, text: "" },
        targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
      }),
      rule_revision: "old", fire_generation: "1",
    };
    const saved = {
      ...ai,
      spec: { ...ai.spec, writer: { goal: "새 목표" } },
      targets: [{ session_id: latest, phase: "watching" as const, fires: 0 }],
      rule_revision: "new", fire_generation: "2",
    };
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    client.automationList.mockResolvedValue({ rules: [saved], history: [] });
    await click(buttonByText(el, t("automation.list.fireNow")));

    // 어느 쪽이든 카드는 최신 규칙을 보인다.
    expect(el.querySelector(".automation-rule")?.textContent).toContain("새 목표");
    if (latest === "sess-a") {
      expect(client.automationUpdate).toHaveBeenCalledTimes(1);
      expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({
        action: "fire_now", expected_rule_revision: "new", expected_session_ids: ["sess-a"], expected_fire_generation: "2",
      });
      expect(useWorkbenchStore.getState().toast).not.toBe(t("automation.toast.checkRule"));
    } else {
      // 누를 때 화면에 없던 터미널(sess-b)로는 보내지 않는다 — 새 목록을 보고 다시 눌러야 한다.
      expect(client.automationUpdate).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.checkRule"));
    }
  });

  it("탭 간 잠금을 얻기 전에 규칙이 멈추면 이전 요청을 실행하지 않는다", async () => {
    const ai = rule({ spec: { ...rule().spec, writer: { goal: "검토" }, text: "" } });
    const client = fakeClient({ rules: [ai], history: [] });
    let grant!: () => void;
    vi.stubGlobal("navigator", { locks: {
      request: (_name: string, _options: LockOptions, callback: LockGrantedCallback<Promise<void>>) =>
        new Promise(resolve => { grant = () => resolve(callback({ name: "test", mode: "exclusive" })); }),
    } });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.fireNow")));
    act(() => useAutomationStore.setState({ rules: [{ ...ai, status: "paused" }] }));
    await act(async () => grant());
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("탭 간 잠금을 얻기 전에 진행만 바뀐 같은 규칙으로 목록이 바뀌면 이전 요청을 그대로 실행한다", async () => {
    const ai = rule({ spec: { ...rule().spec, writer: { goal: "검토" }, text: "" } });
    const client = fakeClient({ rules: [ai], history: [] });
    let held = true;
    let grant!: () => void;
    vi.stubGlobal("navigator", { locks: {
      request: (name: string, _options: LockOptions, callback: LockGrantedCallback<Promise<void>>) => held
        ? new Promise(resolve => { grant = () => { held = false; resolve(callback({ name, mode: "exclusive" })); }; })
        : callback({ name, mode: "exclusive" }),
    } });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.fireNow")));
    // 누른 뒤에 온 목록 갱신 — 멈추지도 바뀌지도 않은 규칙이 다른 객체다.
    const refreshed = { ...ai, updated_at_ms: 2 };
    client.automationList.mockResolvedValue({ rules: [refreshed], history: [] });
    act(() => useAutomationStore.setState({ rules: [refreshed] }));
    await act(async () => grant());
    for (let i = 0; i < 6; i += 1) await flush();
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().toast).not.toBe(t("automation.toast.checkRule"));
  });

  it.each(["성공", "실패", "충돌"])("지금 보내기: 화면 이탈 뒤 늦은 %s 응답이 새 연결의 목록과 안내를 바꾸지 않는다", async result => {
    const ai = {
      ...rule({
        spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
        targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
      }),
      ...(result === "충돌" ? { rule_revision: "v1" } : {}),
    };
    const client = fakeClient({ rules: [ai], history: [] });
    let finish!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => {
        if (result === "성공") resolve(ai);
        else if (result === "실패") reject(new Error("offline"));
        else reject(new RpcClientError("REVISION_CONFLICT", "changed", false, { reason_code: "automation_rule_changed" }));
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.fireNow")));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    leave();
    const next = rule({ rule_id: "new-rule" });
    await render(fakeClient({ rules: [next], history: [] }));
    act(() => useWorkbenchStore.setState({ toast: "새 화면 안내" }));
    const reads = client.automationList.mock.calls.length;
    await act(async () => finish());
    await flush();
    expect(client.automationList).toHaveBeenCalledTimes(reads);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(useAutomationStore.getState().rules).toEqual([next]);
    expect(useWorkbenchStore.getState().toast).toBe("새 화면 안내");
  });

  it("지금 보내기: 화면을 다시 열어도 같은 연결의 같은 터미널만 잠그고 실패하면 재시도할 수 있다", async () => {
    const ai = rule({
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
    });
    const independent = rule({
      rule_id: "r-3", spec: { ...ai.spec, target: { kind: "sessions", session_ids: ["sess-b"] } },
      targets: [{ ...ai.targets[0], session_id: "sess-b" }],
    });
    const client = fakeClient({ rules: [ai, { ...ai, rule_id: "r-2" }, independent], history: [] });
    let fail!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error("offline"));
    }));
    let el = await render(client);
    const send = (index = 0) =>
      buttonByText(el.querySelectorAll<HTMLElement>(".automation-rule")[index], t("automation.list.fireNow"))!;
    await click(send());
    leave();
    el = await render(fakeClient({ rules: [ai], history: [] }));
    expect(send().disabled).toBe(false);
    leave();
    el = await render(client);
    expect(send().disabled).toBe(true);
    expect(send(1).disabled).toBe(true);
    expect(send(2).disabled).toBe(false);
    await click(send(1));
    await click(send());
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);

    act(() => useWorkbenchStore.setState({ toast: "재진입 안내" }));
    await act(async () => fail());
    await flush();
    expect(useWorkbenchStore.getState().toast).toBe("재진입 안내");
    expect(send().disabled).toBe(false);
    await click(send());
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
    expect(client.automationUpdate).toHaveBeenLastCalledWith({ rule_id: ai.rule_id, action: "fire_now", expected_session_ids: ["sess-a"] });
  });

  it("생성된 활성 규칙을 멈추고 재개할 때 초점이 이동한 상태 영역이 요청과 확정을 구분한다", async () => {
    const client = fakeClient();
    client.automationCreate.mockImplementationOnce(async ({ spec }) => {
      const saved = rule({ spec, targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }] });
      client.automationList.mockResolvedValue({ rules: [saved], history: [] });
      return { ...saved, targets: [] };
    });
    const el = await render(client);
    setValue(el.querySelector("#automation-text"), "cargo test");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    const status = el.querySelector<HTMLElement>("[data-rule-status]")!;
    expect(status.textContent).toBe(t("automation.status.active"));
    for (const [action, pending, result] of [
      ["pause", "멈춤 요청 중", "paused"], ["resume", "재개 요청 중", "active"],
    ] as const) {
      let finish!: () => void;
      client.automationUpdate.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => {
          const updated = { ...useAutomationStore.getState().rules[0], status: result };
          client.automationList.mockResolvedValue({ rules: [updated], history: [] });
          resolve(updated);
        };
      }));
      const button = el.querySelector<HTMLButtonElement>(".automation-rule-run")!;
      expect(button.getAttribute("aria-label")).toContain(t(`automation.list.${action}`));
      button.focus();
      await click(button);
      expect(client.automationUpdate).toHaveBeenLastCalledWith({ rule_id: "r-1", action });
      expect(document.activeElement).toBe(status);
      expect(status.textContent).toContain(pending);
      expect(status.getAttribute("aria-label")).toContain(pending);
      await act(async () => finish());
      expect(status.textContent).toBe(t(`automation.status.${result}`));
      expect(document.activeElement).toBe(status);
    }
  });

  it("첫 규칙에서 Enter를 끄면 즉시 실행도 입력만 한다고 안내하고 최근 기록에서 결과를 확인한다", async () => {
    const client = fakeClient();
    client.automationCreate.mockImplementationOnce(async ({ spec }) => {
      const saved = rule({ spec, targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }] });
      client.automationList.mockResolvedValue({ rules: [saved], history: [] });
      client.automationUpdate.mockImplementationOnce(async () => {
        client.automationList.mockResolvedValue({ rules: [saved], history: [
          { rule_id: saved.rule_id, session_id: "sess-a", change: "fired", text: spec.text, at_ms: 3000 },
        ] });
        return saved;
      });
      return { ...saved, targets: [] };
    });
    const el = await render(client);
    setValue(el.querySelector("#automation-text"), "cargo test");
    await click(el.querySelector("#automation-submit-enter"));
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec.submit).toBe(false);
    expect(el.querySelector("[data-rule-status]")?.textContent).toBe(t("automation.status.active"));
    const fire = el.querySelector<HTMLButtonElement>(".automation-rule-fire")!;
    expect(fire.title).toContain("Enter를 누르지 않습니다");
    expect(fire.textContent).toBe("지금 입력만 하기");
    await click(fire);
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "fire_now", expected_session_ids: ["sess-a"] });
    expect(useWorkbenchStore.getState().toast).toContain("Enter 없이");
    await click(el.querySelector(".automation-history-link"));
    expect(el.querySelector(".automation-history-disclosure")?.textContent).toContain("cargo test");
  });

  it("지금 보내기: 실행 중인 규칙은 fire_now를 보내고, 보낼 터미널이 없거나 멈춘 규칙에서는 못 누른다", async () => {
    const client = fakeClient({
      rules: [
        rule(),
        rule({ rule_id: "r-2", targets: [{ session_id: "sess-a", phase: "paused", fires: 1, reason_code: "cli-draft" }] }),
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
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "fire_now", expected_session_ids: ["sess-a"] });
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.fireNow"));
  });

  it.each([
    { reason_code: "ai-writing" },
    { reason_code: null, in_flight: true },
  ])("AI가 보내는 중인 대상만 있으면 지금 보내기를 막고, 받을 대상이 생기면 허용한다 ($reason_code)", async (progress) => {
    const writing = { session_id: "sess-a", phase: "watching" as const, fires: 1, ...progress };
    const ready = { session_id: "sess-b", phase: "watching" as const, fires: 0 };
    const active = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "결과 검토" }, target: { kind: "all" } },
      targets: [writing],
    });
    const client = fakeClient({ rules: [active], history: [] });
    const el = await render(client);
    const sendNow = buttonByText(el, t("automation.list.fireNow"))!;
    await click(sendNow);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(sendNow.disabled).toBe(true);

    client.automationList.mockResolvedValue({ rules: [{ ...active, targets: [writing, ready] }], history: [] });
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    expect(sendNow.disabled).toBe(false);
    await click(sendNow);
    expect(client.automationUpdate.mock.calls).toEqual([[{ rule_id: active.rule_id, action: "fire_now", expected_session_ids: [ready.session_id] }]]);
  });

  it("초안으로 멈춘 터미널은 이 화면에서 보낼 글만 복사하고 그 터미널로 간다 — 이 화면에는 벨이 없다", async () => {
    const draft = (rule_id: string, session_id: string, text: string, at_ms: number) =>
      ({ rule_id, change: "paused" as const, session_id, reason_code: "cli-draft", name: "nudge", text, at_ms });
    const client = fakeClient({
      rules: [rule({ targets: [
        { session_id: "sess-a", phase: "paused", fires: 2, reason_code: "cli-draft" },
        { session_id: "sess-b", phase: "paused", fires: 1, reason_code: "cli-draft" },
      ] })],
      // 최신 먼저 — 같은 터미널의 지난 초안, 다른 규칙의 초안, Enter만인 초안(복사할 글이 없다).
      history: [
        draft("r-2", "sess-a", "other rule", 4_000),
        draft("r-1", "sess-a", "run the tests", 3_000),
        draft("r-1", "sess-b", "", 2_500),
        draft("r-1", "sess-a", "old draft", 2_000),
      ],
    });
    const el = await render(client);
    const rows = [...el.querySelectorAll(".automation-target")];
    const copy = () => buttonByText(rows[0] as HTMLElement, t("notifications.action.copyDraft"));
    expect(copy()).toBeTruthy();
    expect(buttonByText(rows[1] as HTMLElement, t("notifications.action.copyDraft"))).toBeUndefined();

    const writeText = vi.fn(async (_text: string): Promise<void> => { throw new Error("denied"); });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await click(copy());
    expect(useWorkbenchStore.getState()).toMatchObject({ toast: t("automation.draft.copyFailed"), page: "automation" });

    writeText.mockResolvedValue(undefined);
    await click(copy());
    expect(writeText).toHaveBeenLastCalledWith("run the tests");
    expect(useWorkbenchStore.getState()).toMatchObject({ toast: t("notifications.draft.copied"), page: "terminal", focusedLeafId: "a" });
  });

  it("현재 초안의 온전한 미리보기와 일치하는 기록만 대상 행에서 복사한다", async () => {
    const target = { session_id: "sess-a", phase: "paused" as const, fires: 1, reason_code: "cli-draft", draft_id: "new" };
    const current = rule({ status: "paused", spec: { ...rule().spec, text: "", writer: { goal: "검토" } }, targets: [target] });
    const event = { rule_id: current.rule_id, session_id: target.session_id, change: "paused" as const,
      reason_code: "cli-draft", text: "old command", at_ms: 3_000 };
    const el = await render(fakeClient({ rules: [current], history: [event] }));
    const copy = () => buttonByText(el.querySelector<HTMLElement>(".automation-target")!, t("notifications.action.copyDraft"));
    expect(copy()).toBeUndefined();
    const text = "run the tests";
    act(() => useAutomationStore.setState({ rules: [{ ...current, targets: [{ ...target, draft_preview: text }] }] }));
    expect(copy()).toBeUndefined();
    act(() => useAutomationStore.setState({ history: [{ ...event, text, at_ms: 4_000 }] }));
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await click(copy());
    expect(writeText.mock.calls).toEqual([[text]]);
  });

  it("위험한 초안은 대상 행에서 내용을 검토한 뒤에만 복사한다", async () => {
    const text = "printf updated > settings.json";
    const client = fakeClient({
      rules: [rule({ targets: [{ session_id: "sess-a", phase: "paused", fires: 1, reason_code: "cli-draft" }] })],
      history: [{ rule_id: "r-1", change: "paused", session_id: "sess-a", reason_code: "cli-draft", text, at_ms: 3_000 }],
    });
    const writeText = vi.fn(async (_text: string): Promise<void> => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = await render(client);
    const row = el.querySelector<HTMLElement>(".automation-target")!;

    await click(buttonByText(row, t("notifications.action.reviewDraft")));
    expect(writeText).not.toHaveBeenCalled();
    expect(row.textContent).toContain(text);
    expect(useWorkbenchStore.getState().page).toBe("automation");

    await click(buttonByText(row, t("notifications.action.copyReviewedDraft")));
    expect(writeText).toHaveBeenCalledWith(text);
    expect(useWorkbenchStore.getState().page).toBe("terminal");
  });

  it("입력줄이 바뀐 뒤 도착한 AI 초안은 미입력을 알리고 먼저 검토만 한다", async () => {
    const target = { session_id: "sess-a", phase: "paused" as const, fires: 0, reason_code: "cli-draft", draft_stale: true };
    const ai = rule({ spec: { ...rule().spec, writer: { goal: "검토" }, text: "" }, targets: [target] });
    const event = { rule_id: ai.rule_id, change: "paused" as const, session_id: target.session_id,
      reason_code: "cli-draft", text: "previous prompt", at_ms: 3_000 };
    const client = fakeClient({ rules: [ai], history: [event] });
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = await render(client);
    const row = el.querySelector<HTMLElement>(".automation-target")!;
    expect(row.querySelector('[role="status"]')?.textContent).toContain(t("automation.target.promptChanged"));
    await click(el.querySelector(".automation-recovery-row button"));
    expect(document.activeElement).toBe(row);
    const phase = document.getElementById(row.getAttribute("aria-labelledby")!)!;
    expect(phase.getAttribute("aria-label")).toContain(ai.spec.name);
    expect(phase.getAttribute("aria-label")).toContain(row.querySelector(".automation-target-name")!.textContent);
    const draft = document.getElementById(row.getAttribute("aria-describedby")!)!;
    expect(draft.textContent).toContain(t("automation.target.promptChanged"));
    expect(draft.textContent).not.toContain(event.text);
    expect(row.querySelector('[role="note"]')).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(buttonByText(row, t("notifications.action.copyDraft"))).toBeUndefined();
    await click(buttonByText(row, t("automation.draft.reviewStale")));
    const note = row.querySelector('[role="note"]')!;
    expect(note.textContent).toContain(event.text);
    expect(document.activeElement).toBe(note);
    expect(buttonByText(row, t("automation.draft.copyStale"))?.getAttribute("aria-describedby")).toBe(note.id);
    act(() => { note.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(row.querySelector('[role="note"]')).toBeNull();
    expect(document.activeElement).toBe(buttonByText(row, t("automation.draft.reviewStale")));
    expect(buttonByText(row, t("automation.draft.copyStale"))).toBeUndefined();
    expect(writeText).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["성공", "실패"])("초안 검토를 닫고 다시 연 뒤 늦은 복사 결과가 화면이나 안내를 바꾸지 않는다 (%s)", async outcome => {
    const target = { session_id: "sess-a", phase: "paused" as const, fires: 1, reason_code: "cli-draft", draft_stale: true };
    const event = { rule_id: "r-1", change: "paused" as const, session_id: "sess-a", reason_code: "cli-draft", text: "continue", at_ms: 3_000 };
    const el = await render(fakeClient({ rules: [rule({ targets: [target] })], history: [event] }));
    const row = el.querySelector<HTMLElement>(".automation-target")!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const writeText = vi.fn(async () => {
      await gate;
      if (outcome === "실패") throw new Error("denied");
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await click(buttonByText(row, t("automation.draft.reviewStale")));
    await click(buttonByText(row, t("automation.draft.copyStale")));
    expect(writeText).toHaveBeenCalledWith(event.text);
    await click(buttonByText(row, t("automation.draft.closeReview")));
    await click(buttonByText(row, t("automation.draft.reviewStale")));
    await act(async () => { release(); await gate; });
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "automation", toast: null });
    expect(document.activeElement).toBe(row.querySelector('[role="note"]'));
  });

  it("검토 후 초안이 오래되거나 같은 내용으로 다시 만들어지면 다시 검토한다", async () => {
    const text = "rm -rf build";
    const target = { session_id: "sess-a", phase: "paused" as const, fires: 1, reason_code: "cli-draft" };
    const event = { rule_id: "r-1", change: "paused" as const, session_id: "sess-a", reason_code: "cli-draft", text, at_ms: 3_000 };
    const client = fakeClient({ rules: [rule({ targets: [target] })], history: [event] });
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = await render(client);
    const row = el.querySelector<HTMLElement>(".automation-target")!;

    await click(buttonByText(row, t("notifications.action.reviewDraft")));
    const close = buttonByText(row, t("automation.draft.closeReview"))!;
    expect(close.getAttribute("aria-keyshortcuts")).toBe("Escape");
    close.focus();
    await click(close);
    expect(document.activeElement).toBe(buttonByText(row, t("notifications.action.reviewDraft")));
    expect(row.querySelector('[role="note"]')).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
    await click(buttonByText(row, t("notifications.action.reviewDraft")));
    act(() => useAutomationStore.setState({ rules: [rule({ targets: [{ ...target, draft_stale: true }] })] }));
    expect(buttonByText(row, t("automation.draft.reviewStale"))).toBeTruthy();
    expect(document.activeElement).toBe(row.querySelector(".automation-phase"));
    act(() => useAutomationStore.setState({ rules: [rule({ targets: [target] })] }));
    expect(row.querySelector('[role="note"]')).toBeNull();
    expect(buttonByText(row, t("notifications.action.reviewDraft"))).toBeTruthy();
    expect(buttonByText(row, t("notifications.action.copyReviewedDraft"))).toBeUndefined();
    act(() => useAutomationStore.setState({ rules: [rule({ targets: [{ ...target, draft_stale: true }] })] }));
    await click(buttonByText(row, t("automation.draft.reviewStale")));
    expect(writeText).not.toHaveBeenCalled();

    act(() => useAutomationStore.setState({ rules: [rule({ targets: [target] })], history: [{ ...event, at_ms: 4_000 }] }));
    expect(buttonByText(row, t("notifications.action.reviewDraft"))).toBeTruthy();
    await click(buttonByText(row, t("notifications.action.reviewDraft")));
    expect(writeText).not.toHaveBeenCalled();
    await click(buttonByText(row, t("notifications.action.copyReviewedDraft")));
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it("오래된 초안을 검토한 뒤 같은 시각에 출력이 더 와도 다시 검토한다", async () => {
    vi.spyOn(Date, "now").mockReturnValue(5_000);
    recordSessionOutput("sess-a");
    const text = "continue";
    const target = { session_id: "sess-a", phase: "paused" as const, fires: 1, reason_code: "cli-draft", draft_stale: true };
    const event = { rule_id: "r-1", change: "paused" as const, session_id: "sess-a", reason_code: "cli-draft", text, at_ms: 3_000 };
    const client = fakeClient({ rules: [rule({ targets: [target] })], history: [event] });
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = await render(client);
    const row = el.querySelector<HTMLElement>(".automation-target")!;

    await click(buttonByText(row, t("automation.draft.reviewStale")));
    recordSessionOutput("sess-a");
    await click(buttonByText(row, t("automation.draft.copyStale")));
    expect(writeText).not.toHaveBeenCalled();
    await click(buttonByText(row, t("automation.draft.copyStale")));
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it("새 출력이 오면 목록에서 오래된 AI 초안과 재검토 필요를 자동으로 표시한다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const target = { session_id: "sess-a", phase: "paused" as const, fires: 1, reason_code: "cli-draft" };
    const aiRule = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "상태 확인" } },
      targets: [target],
    });
    const client = fakeClient({ rules: [aiRule], history: [{
      rule_id: "r-1", change: "paused", session_id: "sess-a", reason_code: "cli-draft", text: "continue", at_ms: 10_000,
    }] });
    const el = await render(client);
    const row = el.querySelector<HTMLElement>(".automation-target")!;
    expect(row.textContent).not.toContain(t("automation.draft.stale"));
    expect(buttonByText(row, t("automation.draft.regenerate"))).toBeUndefined();

    vi.setSystemTime(10_500);
    act(() => recordSessionOutput("sess-a"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(row.textContent).toContain(t("automation.draft.stale"));
    expect(buttonByText(row, t("automation.draft.regenerate"))).toBeTruthy();
    await click(buttonByText(row, t("automation.draft.reviewStale")));
    expect(buttonByText(row, t("automation.draft.copyStale"))).toBeTruthy();

    act(() => recordSessionOutput("sess-a"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(buttonByText(row, t("automation.draft.reviewStale"))).toBeTruthy();
    expect(buttonByText(row, t("automation.draft.copyStale"))).toBeUndefined();
  });

  it("저장 중 감시 행을 다시 그리지 않고 재시도·재생성과 새로 실패한 대상은 잠근다", async () => {
    const spec = { ...rule().spec, text: "", writer: { goal: "검토" } };
    const watched = rule({ spec, targets: [
      { session_id: "sess-a", phase: "watching", fires: 1, last_fired_at_ms: 12345 },
      { session_id: "sess-b", phase: "watching", fires: 0, reason_code: "ai-error" },
    ] });
    const stale = rule({ rule_id: "r-2", spec, targets: [
      { session_id: "sess-a", phase: "paused", fires: 0, reason_code: "cli-draft", draft_stale: true },
    ] });
    const client = fakeClient({
      rules: [watched, stale],
      history: [{ rule_id: "r-2", change: "paused", session_id: "sess-a", reason_code: "cli-draft", text: "초안", at_ms: 3000 }],
    }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(watched); }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-goal"), "수정한 목표");
    const retry = () => [...el.querySelectorAll<HTMLButtonElement>(`.automation-rule-retry[aria-label^="${t("automation.target.retry")}"]`)];
    const regenerate = () => buttonByText(el, t("automation.draft.regenerate"))!;
    expect(retry()[0].disabled).toBe(false);
    expect(regenerate().disabled).toBe(false);
    const format = vi.spyOn(Date.prototype, "toLocaleTimeString");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(format.mock.contexts.some(date => date instanceof Date && date.getTime() === 12345)).toBe(false);
    expect(retry()[0].disabled).toBe(true);
    expect(regenerate().disabled).toBe(true);

    const failed = { ...watched, targets: watched.targets.map(target => ({ ...target, reason_code: "ai-error" })) };
    act(() => useAutomationStore.setState({ rules: [failed, stale] }));
    expect(retry().map(button => button.disabled)).toEqual([true, true]);
    await act(async () => finish());
    expect(retry()[0].disabled).toBe(false);
    expect(regenerate().disabled).toBe(false);
  });

  it.each([
    ["화면 닫기", "성공"], ["화면 닫기", "실패"],
    ["연결 교체", "성공"], ["연결 교체", "실패"],
    ["대상 교체", "성공"], ["대상 교체", "실패"],
  ])("%s 후 늦은 AI 초안 재생성 %s 응답이 새 화면의 안내를 덮지 않는다", async (transition, outcome) => {
    const stale = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "최신 상태로 마무리" } },
      targets: [{ session_id: "sess-a", phase: "paused", fires: 1, reason_code: "cli-draft", draft_stale: true }],
    });
    const client = fakeClient({
      rules: [stale],
      history: [{ rule_id: "r-1", change: "paused", session_id: "sess-a", reason_code: "cli-draft", text: "이전 지시", at_ms: 3000 }],
    });
    let finish!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "성공" ? resolve(stale) : reject(new Error("offline"));
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.draft.regenerate")));
    expect(client.automationUpdate).toHaveBeenCalledOnce();
    if (transition === "대상 교체") {
      const next = rule({
        spec: { ...stale.spec, target: { kind: "sessions", session_ids: ["sess-b"] } },
        targets: [{ ...stale.targets[0], session_id: "sess-b" }],
      });
      client.automationList.mockResolvedValue({ rules: [next], history: [
        { rule_id: "r-1", change: "paused", session_id: "sess-b", reason_code: "cli-draft", text: "새 대상 지시", at_ms: 4000 },
      ] });
      await act(async () => useAutomationStore.getState().refresh(client));
      expect(el.querySelector(".automation-target")?.textContent).toContain("zsh-b");
    } else {
      const next = fakeClient();
      await act(async () => root!.render(transition === "화면 닫기" ? null : <AutomationPage client={next} />));
    }
    useWorkbenchStore.setState({ toast: "새 화면 안내" });
    await act(async () => finish());
    expect(useWorkbenchStore.getState().toast).toBe("새 화면 안내");
    if (transition === "대상 교체") {
      expect(el.querySelector(".automation-target")?.textContent).toContain("zsh-b");
      expect(useAutomationStore.getState().history[0]?.text).toBe("새 대상 지시");
      expect(el.textContent).not.toContain("offline");
    }
  });

  it("자동 입력 화면을 다시 열어도 진행 중인 초안 재생성을 중복 요청하지 않고 실패 뒤 다시 시도한다", async () => {
    const stale = rule({
      spec: { ...rule().spec, target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, text: "", writer: { goal: "최신 상태로 마무리" } },
      targets: ["sess-a", "sess-b"].map(session_id => ({
        session_id, phase: "paused" as const, fires: 1, reason_code: "cli-draft", draft_stale: true,
      })),
    });
    const client = fakeClient({
      rules: [stale],
      history: ["sess-a", "sess-b"].map(session_id => ({
        rule_id: "r-1", change: "paused" as const, session_id, reason_code: "cli-draft", text: "이전 지시", at_ms: 3000,
      })),
    });
    let fail!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error("offline"));
    }));
    const el = await render(client);
    const regenerate = () => buttonByText(el, t("automation.draft.regenerate"))!;
    const requesting = () => [...el.querySelectorAll(".automation-target")].map(row =>
      [...row.querySelectorAll('[role="status"]')].some(status => status.textContent?.includes(t("automation.review.regenerating"))));
    await click(regenerate());
    expect(requesting()).toEqual([true, false]);
    await act(async () => root!.render(null));
    await act(async () => root!.render(<AutomationPage client={client} />));
    await click(regenerate());
    expect(client.automationUpdate).toHaveBeenCalledOnce();
    expect(regenerate().disabled).toBe(true);
    expect(requesting()).toEqual([true, false]);

    useWorkbenchStore.setState({ toast: "새 화면 안내" });
    await act(async () => fail());
    expect(useWorkbenchStore.getState().toast).toBe("새 화면 안내");
    expect(regenerate().disabled).toBe(false);
    expect(requesting()).toEqual([false, false]);
    await click(regenerate());
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.draft.regenerateRequested"));
  });

  it.each(["성공", "실패"])("초안 재생성 중 반복 클릭은 막고 멈춤 후 늦은 %s 안내를 무시한다", async outcome => {
    const stale = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "최신 상태로 마무리" } },
      targets: [{ session_id: "sess-a", phase: "paused", fires: 1, reason_code: "cli-draft", draft_stale: true }],
    });
    const list: AutomationListResult = {
      rules: [stale],
      history: [{ rule_id: "r-1", change: "paused", session_id: "sess-a", reason_code: "cli-draft", text: "이전 지시", at_ms: 3000 }],
    };
    const client = fakeClient(list);
    let finish!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "성공" ? resolve(stale) : reject(new Error("late error"));
    })).mockImplementationOnce(async () => {
      const paused = { ...stale, status: "paused" as const };
      list.rules = [paused];
      return paused;
    });
    const el = await render(client);
    const regenerate = buttonByText(el, t("automation.draft.regenerate"))!;
    await click(regenerate);
    await click(regenerate);
    expect(client.automationUpdate).toHaveBeenCalledOnce();
    expect(el.textContent).toContain(t("automation.review.regenerating"));
    const pause = buttonByText(el, t("automation.list.pause"))!;
    expect(pause.disabled).toBe(false);
    await click(pause);
    expect(client.automationUpdate.mock.calls.map(([request]) => request.action)).toEqual(["regenerate", "pause"]);
    expect(el.querySelector("[data-rule-status]")?.textContent).toBe(t("automation.status.paused"));
    expect(el.textContent).not.toContain(t("automation.review.regenerating"));
    const toast = useWorkbenchStore.getState().toast;
    await act(async () => finish());
    expect(useWorkbenchStore.getState().toast).toBe(toast);
    expect(el.textContent).not.toContain("late error");
  });

  it("새 맥락이 생긴 AI 초안은 오래됨을 표시하고 그 대상만 재생성한다", async () => {
    const stale = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "최신 상태로 마무리" } },
      targets: [{ session_id: "sess-a", phase: "paused", fires: 1, reason_code: "cli-draft", draft_stale: true }],
    });
    const client = fakeClient({
      rules: [stale],
      history: [{ rule_id: "r-1", change: "paused", session_id: "sess-a", reason_code: "cli-draft", text: "이전 지시", at_ms: 3_000 }],
    });
    const el = await render(client);
    const row = el.querySelector<HTMLElement>(".automation-target")!;
    expect(row.textContent).toContain(t("automation.draft.stale"));

    await click(buttonByText(row, t("automation.draft.regenerate")));
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "regenerate", session_id: "sess-a" });
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.draft.regenerateRequested"));
  });

  it("터미널별 초안 작업은 보이는 동작과 대상을 함께 읽고 초점이 맞는 대상을 제어한다", async () => {
    const stale = rule({
      spec: {
        ...rule().spec,
        target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] },
        text: "", writer: { goal: "최신 상태로 마무리" },
      },
      targets: ["sess-a", "sess-b"].map((session_id) => ({
        session_id, phase: "paused" as const, fires: 1, reason_code: "cli-draft", draft_stale: true,
      })),
    });
    const client = fakeClient({
      rules: [stale],
      history: ["sess-a", "sess-b"].map((session_id, index) => ({
        rule_id: "r-1", change: "paused" as const, session_id, reason_code: "cli-draft", text: `${session_id} 지시`, at_ms: 3_000 - index,
      })),
    });
    const el = await render(client);
    const rows = [...el.querySelectorAll<HTMLElement>(".automation-target")];
    for (const row of rows) {
      const terminal = row.querySelector(".automation-target-name")?.textContent ?? "";
      for (const button of row.querySelectorAll<HTMLButtonElement>("button:not(.automation-target-name)")) {
        // 같은 터미널을 보는 다른 규칙의 단추와 가려지게 규칙 이름도 읽는다.
        expect(button.getAttribute("aria-label")).toBe(t("automation.draft.actionFor", {
          action: button.textContent, target: `${stale.spec.name} · ${terminal}`,
        }));
      }
    }

    const regenerate = buttonByText(rows[1], t("automation.draft.regenerate"))!;
    regenerate.focus();
    expect(document.activeElement).toBe(regenerate);
    await click(regenerate);
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "regenerate", session_id: "sess-b" });
  });

  it("최근 기록의 터미널 이름은 열려 있는 터미널이면 눌러서 이동한다 — 닫힌 터미널은 글자로 남는다", async () => {
    const client = fakeClient({
      rules: [rule()],
      history: [
        { rule_id: "r-1", change: "fired", session_id: "sess-a", name: "nudge", text: "continue", at_ms: 3_000 },
        { rule_id: "r-1", change: "fired", session_id: "sess-gone", name: "nudge", text: "continue", at_ms: 2_000 },
      ],
    });
    const el = await render(client);
    await openHistory(el);
    const rows = [...el.querySelectorAll(".automation-history-row")];
    // 열려 있는 터미널(sess-a = 창 a)만 눌린다 — 입력이 들어간 곳으로 가서 결과를 본다.
    // 행에는 링크가 두 개다 — 앞이 규칙 이름(편집), 뒤가 터미널 이름(이동).
    const jump = rows[0].querySelector<HTMLButtonElement>("button.automation-target-name:not(.automation-history-rule)");
    expect(jump?.textContent).toBeTruthy();
    // 툴팁은 글 위에 있다 — 단추에 두면 이름에 든 동작을 설명으로 한 번 더 읽는다.
    expect(jump?.title).toBe("");
    expect(jump?.querySelector("[title]")?.getAttribute("title")).toBe(t("search.journal.goto"));
    // 닫힌 터미널 행에는 터미널로 가는 버튼이 없다(규칙 이름 편집 버튼은 그대로 있다).
    expect(rows[1].querySelector("button.automation-target-name:not(.automation-history-rule)")).toBeNull();
    expect(rows[1].querySelector(".automation-history-target")?.textContent).toBeTruthy();

    // 다른 탭을 보고 있던 상태에서 누르면 그 터미널이 있는 탭으로 가고, 창에 초점을 준다.
    const tabs = useWorkbenchStore.getState().tabs;
    act(() => useWorkbenchStore.setState({
      tabs: [...tabs, { kind: "terminal", id: "tab-2", title: "other", root: { kind: "leaf", id: "c", session_id: null, view_id: "view-c" } }],
      activeTabId: "tab-2",
    }));
    await click(jump);
    const state = useWorkbenchStore.getState();
    expect(state.page).toBe("terminal");
    expect(state.activeTabId).toBe("tab-1");
    expect(state.focusedLeafId).toBe("a");
  });

  it.each([
    ["ko", /오후\s3:45:46/, "2026. 12. 8."],
    ["en", /3:45:46\sPM/, "12/8/2026"],
  ] as const)("마지막 입력·한 번 예약·기록 시각은 시스템이 아닌 앱 언어로 쓴다 (%s)", async (language, time, date) => {
    // 한국어 화면에 "12/8/2026, 3:45:46 PM"이 섞여 나왔다.
    useI18nStore.setState({ language });
    const at = new Date(2026, 11, 8, 15, 45, 46).getTime();
    const client = fakeClient({
      rules: [rule({ targets: [{ session_id: "sess-a", phase: "watching", fires: 2, last_fired_at_ms: at }] })],
      history: [{ rule_id: "r-1", change: "fired", session_id: "sess-a", name: "nudge", text: "continue", at_ms: at }],
    });
    client.scheduleList.mockResolvedValue([{
      schedule_id: "sch-1", session_id: "sess-a", command: "deploy", fire_at_ms: at,
      status: "fired", attempts: 1, created_at_ms: at - 60_000, fired_at_ms: at, reason_code: null,
    }]);
    const el = await render(client);
    await openHistory(el);
    const last = el.querySelector(".automation-target-when")?.textContent ?? "";
    expect(last).toBe(t("automation.list.last", { time: new Date(at).toLocaleTimeString(language) }));
    expect(last).toMatch(time);
    expect(el.querySelector(".automation-once-when")?.textContent).toMatch(time);
    const history = el.querySelector(".automation-history-time")?.textContent ?? "";
    expect(history).toContain(date);
    expect(history).toMatch(time);
  });

  it.each(["once", "end", "edit"] as const)("시간대 변경 후 재진입해도 예약의 표시와 저장 시점을 유지한다 (%s)", async kind => {
    const end = Date.now() + 3_600_000;
    const source = rule({ spec: { ...rule().spec, end_at_ms: end } });
    const client = fakeClient({ rules: kind === "edit" ? [source] : [], history: [] });
    let el = await render(client);
    if (kind === "edit") await click(buttonByText(el, t("automation.list.edit")));
    if (kind === "once") await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    setValue(el.querySelector("#automation-text"), "cargo test");
    if (kind !== "edit") await click(buttonByText(el, t(kind === "once" ? "schedule.quick.30m" : "automation.form.endAt.3h")));
    const draft = useAutomationStore.getState().draft!;
    const at = kind === "edit" ? end : (kind === "once" ? draft.onceAtMs : draft.endAtMs)!;
    leave();
    // 이전 시간대의 현지 표시는 현재보다 한 시간 빠르지만 절대 시각은 같다.
    const previous = scheduleText.toLocalInputValue(at + 3_600_000);
    useAutomationStore.setState({ draft: { ...draft, [kind === "once" ? "onceAt" : "endAt"]: previous } });
    el = await render(client);
    const displayed = el.querySelector<HTMLInputElement>(kind === "once" ? "#automation-once" : "#automation-end")?.value;
    await click(el.querySelector('.automation-form button[type="submit"]'));
    if (kind === "once") expect(client.scheduleCreate.mock.calls[0][0].fire_at_ms).toBe(at);
    else if (kind === "edit") expect(client.automationUpdate.mock.calls[0][0].spec?.end_at_ms).toBe(at);
    else expect(client.automationCreate.mock.calls[0][0].spec.end_at_ms).toBe(at);
    expect(displayed).toBe(scheduleText.toLocalInputValue(at));
  });

  it.each([
    ["ko", /2026년 12월 9일 수요일 오전 7:00:30/, /2026년 12월 8일 화요일 오후 3:45$/],
    ["en", /Wednesday, December 9, 2026.*7:00:30\sAM/, /Tuesday, December 8, 2026.*3:45\sPM$/],
  ] as const)("날짜·시간 칸 아래에 고른 시각을 앱 언어로 다시 쓴다 — 칸은 브라우저가 시스템 언어로 그린다 (%s)", async (language, end, once) => {
    useI18nStore.setState({ language });
    const el = await render(fakeClient());
    const picked = (id: string) => el.querySelector(`#${id}`)?.textContent;

    const endInput = el.querySelector("#automation-end");
    expect(endInput?.hasAttribute("aria-describedby")).toBe(false);
    expect(picked("automation-end-picked")).toBeUndefined();
    setValue(endInput, "2026-12-09T07:00:30");
    await flush();
    expect(endInput?.getAttribute("aria-describedby")).toBe("automation-end-picked");
    expect(picked("automation-end-picked")).toMatch(end);
    setValue(endInput, "");
    await flush();
    expect(endInput?.hasAttribute("aria-describedby")).toBe(false);
    expect(picked("automation-end-picked")).toBeUndefined();

    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    setValue(el.querySelector("#automation-once"), "2026-12-08T15:45");
    await flush();
    expect(el.querySelector("#automation-once")?.getAttribute("aria-describedby")).toBe("automation-once-picked");
    expect(picked("automation-once-picked")).toBe(
      new Date(2026, 11, 8, 15, 45).toLocaleString(language, { dateStyle: "full", timeStyle: "short" }));
    expect(picked("automation-once-picked")).toMatch(once);
  });

  it.each([
    ["ko", /2020년 1월 2일 오전\s7:00까지/],
    ["en", /until Jan 2, 2020, 7:00\sAM/],
  ] as const)("규칙 카드의 끝 시각은 앱 언어로 쓰고, 올해가 아니면 연도도 쓴다 (%s)", async (language, until) => {
    useI18nStore.setState({ language });
    // 지난 해 — 시험을 돌리는 날과 겹쳐 시각만 나오는 일이 없다.
    const end = new Date(2020, 0, 2, 7, 0).getTime();
    const el = await render(fakeClient({ rules: [rule({ spec: { ...rule().spec, end_at_ms: end } })], history: [] }));
    const meta = el.querySelector(".automation-rule")?.textContent ?? "";
    expect(meta).toContain(t("automation.list.endAt", { time: endTimeText(end, Date.now(), language) }));
    expect(meta).toMatch(until);
  });

  it.each(["covered", "visible", "footer"])("한 열 폼에서 만들기 막대에 가려진 초점만 본문 안으로 옮긴다 (%s)", async state => {
    const el = await render(fakeClient());
    const body = el.querySelector<HTMLElement>(".automation-body")!;
    const form = el.querySelector<HTMLFormElement>(".automation-form")!;
    const footer = form.querySelector<HTMLElement>(".automation-form-actions")!;
    const button = form.querySelector<HTMLButtonElement>(state === "footer"
      ? '.automation-form-actions button[type="submit"]' : ".automation-ai-intro button")!;
    form.style.overflowY = "visible";
    body.getBoundingClientRect = () => new DOMRect(0, 150, 375, 660);
    // 만들기 막대는 본문 아래에 붙어(sticky) 마지막 90px를 덮는다 — 폼이 220px보다 좁으면 static이라 덮지 않는다.
    const barHeight = 90;
    footer.style.position = "sticky";
    footer.getBoundingClientRect = () => new DOMRect(0, 720, 375, barHeight);
    button.getBoundingClientRect = () => new DOMRect(30, (state === "visible" ? 640 : 740) - body.scrollTop, 180, 36);
    act(() => button.focus());
    expect(document.activeElement).toBe(button);
    expect(form.scrollTop).toBe(0);
    if (state === "covered") {
      const bounds = button.getBoundingClientRect();
      expect(bounds.top).toBeGreaterThanOrEqual(body.getBoundingClientRect().top);
      expect(bounds.bottom).toBeLessThanOrEqual(body.getBoundingClientRect().bottom - barHeight);
    } else {
      expect(body.scrollTop).toBe(0);
    }
  });

  it.each([["every", 168], ["idle", 24]] as const)("AI 규칙의 %s 시간 입력 범위가 단위별 저장 검증과 일치한다", async (trigger, maxHours) => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    await click(el.querySelector(`input[name="automation-trigger"][value="${trigger}"]`));
    const field = el.querySelector<HTMLInputElement>(`#automation-${trigger}`)!;
    const unit = el.querySelector<HTMLSelectElement>(`#automation-${trigger}-unit`)!;
    const choose = (value: string) => act(() => {
      unit.value = value;
      unit.dispatchEvent(new Event("change", { bubbles: true }));
    });
    choose("s");
    setValue(field, "9");
    expect(field.validity.rangeUnderflow).toBe(true);
    await click(el.querySelector('button[type="submit"]'));
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(client.automationCreate).not.toHaveBeenCalled();
    setValue(field, "10");
    expect(field.validity.valid).toBe(true);
    choose("h");
    setValue(field, String(maxHours + 1));
    expect(field.validity.rangeOverflow).toBe(true);
    setValue(field, String(maxHours));
    expect(field.validity.valid).toBe(true);
    choose("m");
    setValue(field, "0.5");
    expect(field.validity.valid).toBe(true);
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec.trigger).toEqual(trigger === "every"
      ? { kind: "every", interval_ms: 30000 } : { kind: "idle", quiet_ms: 30000 });
  });

  it.each([
    ["automation-text", "", "automation.error.onceText"],
    ["automation-text", "빌드\t확인", "automation.error.onceControl"],
    ["automation-once", "", "automation.error.past"],
    ["automation-once", "2099-01-01T12:00", "schedule.error.tooFar"],
  ])("예약 필드 %s의 오류 %j를 연결하고 수정할 칸으로 초점을 옮긴다", async (id, value, key) => {
    const client = fakeClient();
    const el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const field = el.querySelector<HTMLInputElement | HTMLTextAreaElement>("#" + id)!;
    setValue(el.querySelector("#automation-text"), "빌드 확인");
    setValue(field, value);
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    submit.focus();
    await click(submit);
    act(() => frames.splice(0).forEach(callback => callback(16)));
    const alert = el.querySelector('.automation-form [role="alert"]')!;
    expect(alert?.textContent).toBe(t(key));
    expect(client.scheduleCreate).not.toHaveBeenCalled();
    expect(document.activeElement?.id).toBe(id);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("aria-errormessage")).toBe(alert.id);
    expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
    setValue(field, id === "automation-text" ? "빌드 확인" : scheduleText.toLocalInputValue(Date.now() + 3_600_000));
    expect(field.hasAttribute("aria-invalid")).toBe(false);
    expect(field.hasAttribute("aria-errormessage")).toBe(false);
    expect(field.getAttribute("aria-describedby")?.split(" ")).not.toContain(alert.id);
    expect(alert.isConnected).toBe(false);
    await click(submit);
    expect(client.scheduleCreate).toHaveBeenCalledTimes(1);
    expect(client.scheduleCreate.mock.calls[0][0].command).toBe("빌드 확인");
  });

  it("조건 문구와 예약 시각은 필수이고 Enter만 보낼 수 있을 때는 본문이 선택 사항이다", async () => {
    const el = await render(fakeClient());
    await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
    const text = () => el.querySelector<HTMLTextAreaElement>("#automation-text")!;
    expect(el.querySelector<HTMLInputElement>("#automation-phrase")!.required).toBe(true);
    expect(text().required).toBe(false);
    await click(el.querySelector("#automation-submit-enter"));
    expect(text().required).toBe(true);
    await click(el.querySelector("#automation-submit-enter"));
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    expect(el.querySelector<HTMLInputElement>("#automation-once")!.required).toBe(true);
    expect(text().required).toBe(true);
  });

  it("폼 오류가 나면 아래 막대에 알리는 데서 그치지 않고 고칠 칸으로 초점을 옮겨 보이게 한다 — 고급 설정 안이면 펼친 뒤에", async () => {
    // 오류는 아래 막대에만 떴고 초점은 만들기 단추에 남아, 위쪽 터미널 목록이나 고급 설정의 어느 칸인지 찾아야 했다.
    const client = fakeClient();
    const el = await render(client);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
    const advanced = el.querySelector<HTMLDetailsElement>(".automation-advanced")!;
    const submitAndFocus = async (error: string): Promise<Element | null> => {
      await click(el.querySelector('button[type="submit"]'));
      expect(el.querySelector('.automation-form [role="alert"]')?.textContent).toBe(t(error));
      act(() => frames.splice(0).forEach((callback) => callback(16)));
      expect(scroll.mock.contexts.at(-1)).toBe(document.activeElement);
      expect(scroll.mock.calls.at(-1)).toEqual([{ block: "center" }]);
      return document.activeElement;
    };

    await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
    setValue(el.querySelector("#automation-phrase"), "ok");
    expect((await submitAndFocus("automation.error.phrase"))?.id).toBe("automation-phrase");

    // 같은 오류 문구라도 조건의 문구가 멀쩡하면 고급 설정의 멈출 문구다.
    setValue(el.querySelector("#automation-phrase"), "Tests passed");
    setValue(el.querySelector("#automation-stop"), "ab");
    expect((await submitAndFocus("automation.error.phrase"))?.id).toBe("automation-stop");
    expect(advanced.open).toBe(true);
    setValue(el.querySelector("#automation-stop"), "");

    setValue(el.querySelector("#automation-end"), "2020-01-01T09:00");
    expect((await submitAndFocus("automation.error.endPast"))?.id).toBe("automation-end");
    setValue(el.querySelector("#automation-end"), "");

    for (const box of el.querySelectorAll<HTMLInputElement>(".automation-picker-item input:checked")) await click(box);
    const firstTerminal = el.querySelector(".automation-picker-item input");
    expect(await submitAndFocus("automation.error.targets")).toBe(firstTerminal);
    await click(firstTerminal);

    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    setValue(el.querySelector("#automation-text"), "deploy");
    setValue(el.querySelector("#automation-once"), "2020-01-01T09:00");
    expect((await submitAndFocus("automation.error.past"))?.id).toBe("automation-once");

    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.scheduleCreate).not.toHaveBeenCalled();
  });

  it("폼 오류를 낸 칸은 초점이 떠나도 표시가 남고(aria-invalid·오류 문구 연결), 칸을 고치면 지워진다", async () => {
    // 초점만 옮겼을 때는 초점이 떠나면 아래 막대의 문구만 남아, 어느 칸이 문제인지 다시 찾아야 했다.
    const el = await render(fakeClient());
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(16); return 0; });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
    const marked = () => [...el.querySelectorAll('[aria-invalid="true"]')].map((field) => field.id);
    const alert = () => el.querySelector('.automation-form [role="alert"]');

    await click(el.querySelector('input[name="automation-trigger"][value="every"]'));
    setValue(el.querySelector("#automation-every"), "0");
    await click(el.querySelector('button[type="submit"]'));
    expect(alert()?.textContent).toBe(t("automation.error.interval"));
    expect(marked()).toEqual(["automation-every"]);
    expect(el.querySelector("#automation-every")?.getAttribute("aria-errormessage")).toBe(alert()?.id);
    expect(el.querySelector("#automation-every")?.getAttribute("aria-describedby")).toBe(alert()?.id);
    const unit = el.querySelector<HTMLSelectElement>("#automation-every-unit")!;
    const unitLabel = el.querySelector<HTMLLabelElement>('label[for="automation-every-unit"]')!;
    expect(unitLabel.htmlFor).toBe(unit.id);
    expect(unitLabel.textContent).toContain(t("automation.form.every.label"));
    expect(unitLabel.textContent).toContain(t("automation.form.unit"));
    // 칸을 고치면 오류와 함께 표시도 지워진다.
    setValue(el.querySelector("#automation-every"), "5");
    expect(alert()).toBeNull();
    expect(marked()).toEqual([]);
    expect(el.querySelector("#automation-every")?.hasAttribute("aria-describedby")).toBe(false);

    // 같은 문구 오류라도 조건 문구가 멀쩡하면 고급 설정의 멈출 문구 칸이 표시된다.
    await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
    setValue(el.querySelector("#automation-phrase"), "Tests passed");
    setValue(el.querySelector("#automation-stop"), "ab");
    await click(el.querySelector('button[type="submit"]'));
    expect(marked()).toEqual(["automation-stop"]);
    expect(el.querySelector("#automation-stop")?.getAttribute("aria-describedby")?.split(" "))
      .toEqual([alert()?.id, "automation-stop-bytes"]);
    setValue(el.querySelector("#automation-stop"), "");

    // 칸 하나가 아닌 오류(터미널 목록)는 표시할 칸이 없다 — 앞 표시도 남지 않는다.
    for (const box of el.querySelectorAll<HTMLInputElement>(".automation-picker-item input:checked")) await click(box);
    await click(el.querySelector('button[type="submit"]'));
    expect(alert()?.textContent).toBe(t("automation.error.targets"));
    expect(marked()).toEqual([]);
  });

  it("이름 칸은 저장될 UTF-8 크기를 보이고 공백만 남으면 안내를 지운다", async () => {
    const el = await render(fakeClient());
    const name = el.querySelector<HTMLInputElement>("#automation-name");
    const hint = () => el.querySelector("#automation-name-bytes");
    expect(hint()).toBeNull();
    setValue(name, "아주 긴 규칙 이름을 붙여서 목록에서 어떻게 보이는지 확인하는 규칙");
    expect(hint()?.textContent).toBe(t("automation.form.name.bytes", { bytes: 93, max: 80 }));
    expect(name?.getAttribute("aria-describedby")).toBe("automation-name-bytes");
    setValue(name, "  build  ");
    expect(hint()?.textContent).toBe(t("automation.form.name.bytes", { bytes: 5, max: 80 }));
    setValue(name, "   ");
    expect(hint()).toBeNull();
    expect(name?.hasAttribute("aria-describedby")).toBe(false);
    setValue(name, "");
    expect(hint()).toBeNull();
    expect(name?.hasAttribute("aria-describedby")).toBe(false);
  });

  it.each(["create", "update"])("이름 칸은 앞뒤 공백 제외 81바이트를 차단하고 80바이트를 저장한다 (%s)", async mode => {
    const client = fakeClient({ rules: mode === "update" ? [rule()] : [], history: [] });
    const el = await render(client);
    if (mode === "update") await click(buttonByText(el, t("automation.list.edit")));
    else setValue(el.querySelector("#automation-text"), "continue");
    const name = el.querySelector<HTMLInputElement>("#automation-name")!;
    const hint = () => el.querySelector("#automation-name-bytes")?.textContent;
    const submit = () => click(el.querySelector('button[type="submit"]'));
    const limit = mode === "create" ? "a".repeat(80) : `${"가".repeat(24)} 😀abc`;
    setValue(name, `  ${limit}x  `);
    expect(hint()).toBe(t("automation.form.name.bytes", { bytes: 81, max: 80 }));
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(el.querySelector("#automation-name-bytes")?.classList.contains("automation-error")).toBe(true);
    expect(linkedDescriptions(name)).toContain(hint());
    setValue(name, limit);
    expect(name.hasAttribute("aria-invalid")).toBe(false);
    expect(el.querySelector("#automation-name-bytes")?.classList.contains("automation-hint")).toBe(true);
    setValue(name, `  ${limit}x  `);
    await submit();
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(el.querySelector('.automation-form [role="alert"]')?.textContent).toBe(t("automation.error.name"));
    expect(name.hasAttribute("maxlength")).toBe(false);
    setValue(name, `  ${limit}  `);
    expect(name.value).toBe(`  ${limit}  `);
    expect(hint()).toBe(t("automation.form.name.bytes", { bytes: 80, max: 80 }));
    expect(name.hasAttribute("aria-invalid")).toBe(false);
    await submit();
    const save = mode === "update" ? client.automationUpdate : client.automationCreate;
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].spec?.name).toBe(limit);
  });

  it("조건 문구 오류는 고급 설정을 펼치지 않고, 멈춤 문구 오류는 펼쳐서 그 칸으로 초점을 옮긴다", async () => {
    // 두 문구가 같은 오류 문구를 써서, 조건 문구가 짧아도 상관없는 고급 설정이 펼쳐졌다.
    const el = await render(fakeClient());
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
    const advanced = el.querySelector<HTMLDetailsElement>(".automation-advanced")!;
    const submit = async (): Promise<string | undefined> => {
      await click(el.querySelector('button[type="submit"]'));
      expect(el.querySelector('.automation-form [role="alert"]')?.textContent).toBe(t("automation.error.phrase"));
      act(() => frames.splice(0).forEach((callback) => callback(16)));
      return document.activeElement?.id;
    };

    // 둘 다 짧으면 조건 문구가 먼저 걸린다 — 고급 설정은 접힌 채다.
    await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
    setValue(el.querySelector("#automation-phrase"), "ok");
    setValue(el.querySelector("#automation-stop"), "ab");
    expect(await submit()).toBe("automation-phrase");
    expect(advanced.open).toBe(false);

    // 조건 문구를 고치면 멈춤 문구 차례다 — 고급 설정을 펼치고 그 칸으로 간다.
    setValue(el.querySelector("#automation-phrase"), "Tests passed");
    expect(await submit()).toBe("automation-stop");
    expect(advanced.open).toBe(true);

    // 문구 조건이 아닐 때도 멈춤 문구 오류는 같다(접어 둔 뒤 다시).
    act(() => {
      advanced.open = false;
      advanced.dispatchEvent(new Event("toggle"));
    });
    expect(advanced.open).toBe(false);
    await click(el.querySelector('input[name="automation-trigger"][value="idle"]'));
    expect(await submit()).toBe("automation-stop");
    expect(advanced.open).toBe(true);
  });

  it("요청이 진행 중인 동안 기록의 규칙 이름은 링크 모양을 유지하고 눌리지 않는다", async () => {
    const client = fakeClient({
      rules: [rule()],
      history: [{ rule_id: "r-1", change: "fired", session_id: "sess-a", name: "nudge", text: "continue", at_ms: 3_000 }],
    });
    let release!: (value: AutomationRule) => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise<AutomationRule>((done) => { release = done; }));
    const el = await render(client);
    await openHistory(el);
    const name = () => el.querySelector<HTMLButtonElement>(".automation-history-row button.automation-history-rule");
    expect(name()?.disabled).toBe(false);
    await click(buttonByText(el, t("automation.list.pause")));
    // 요청이 끝나기 전까지 눌리지 않는다 — 링크가 글자로 바뀌었다 돌아오면 깜빡인다.
    expect(name()).toBeTruthy();
    expect(name()?.disabled).toBe(true);
    await act(async () => { release(rule()); });
    for (let i = 0; i < 6; i += 1) await flush();
    expect(name()?.disabled).toBe(false);
  });

  it("대상 상태와 다른 제안이 바뀌어도 기존 기록을 다시 그리지 않고 편집은 최신 규칙을 연다", async () => {
    const active = rule({ spec: { ...rule().spec, text: "", writer: { goal: "첫 목표" } } });
    const event = {
      rule_id: active.rule_id, event_id: "first", change: "fired" as const, at_ms: 3_000,
      audit: { proposal_id: "a", submit: true, trigger: "manual" },
    };
    const client = fakeClient({ rules: [active], history: [event] });
    const el = await render(client);
    await openHistory(el);
    const edit = el.querySelector<HTMLButtonElement>("button.automation-history-rule");
    expect(edit?.textContent).toBe("nudge");
    const format = spyOnHistoryTime();
    const updated = {
      ...active, spec: { ...active.spec, writer: { goal: "새 목표" } },
      targets: [{ ...active.targets[0], fires: 3 }],
    };
    const other = { ...event, event_id: "second", at_ms: 4_000, audit: { ...event.audit, proposal_id: "b" } };
    client.automationList.mockResolvedValue({ rules: [updated], history: [other, structuredClone(event)] });
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    expect(el.querySelectorAll(".automation-history-row")).toHaveLength(2);
    const times = format.mock.calls.map(([date]) => Number(date));
    expect(times).toContain(other.at_ms);
    expect(times).not.toContain(event.at_ms);
    await click(edit);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("새 목표");
  });

  it.each(["ko", "en"] as const)("가려진 목표의 위험을 접힌 카드에 알리고 해당 규칙의 목표만 다시 작성한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const saved = rule({ spec: { ...rule().spec, text: "", writer: { goal: "[redacted]" } } });
    const rules = [
      saved,
      rule({ rule_id: "r-2", spec: { ...saved.spec, writer: { goal: "Explain [redacted]" } } }),
      rule({ rule_id: "r-3", spec: { ...rule().spec, text: "[redacted]" } }),
    ];
    const client = fakeClient({ rules, history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    const card = el.querySelector<HTMLElement>("#automation-rule-r-1")!;
    expect(card.classList.contains("collapsed")).toBe(true);
    expect(el.querySelectorAll(".automation-goal-warning")).toHaveLength(1);
    const warning = t("automation.form.goal.redacted");
    expect(warning).toContain(language === "ko" ? "의도와 다른 지시" : "unintended instructions");
    const edit = buttonByText(card, language === "ko" ? "목표 편집" : "Edit goal")!;
    expect(linkedDescriptions(edit)).toContain(warning);
    expect(linkedDescriptions(card.querySelector(".automation-rule-fire")!)).toContain(warning);
    await click(edit);
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    expect(document.activeElement).toBe(goal);
    expect(goal.value).toBe("[redacted]");
    expect([goal.selectionStart, goal.selectionEnd]).toEqual([0, goal.value.length]);
    expect(linkedDescriptions(goal)).toContain(warning);
    setValue(goal, "새로 작성한 목표");
    expect(linkedDescriptions(goal)).toEqual([
      t("automation.plan.bytes", { bytes: 23, max: 4000 }), t("automation.form.goal.hint"),
    ]);
    // 작성 중인 목표는 저장된 규칙에 반영되지 않았다. 편집기를 다시 열어도 초안을 지우지 않는다.
    expect(linkedDescriptions(edit)).toContain(warning);
    await click(edit);
    expect(goal.value).toBe("새로 작성한 목표");
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await click(buttonByText(el, t("automation.form.save")));
    expect(client.automationUpdate.mock.calls).toEqual([[{
      rule_id: saved.rule_id, spec: expect.objectContaining({ writer: { goal: "새로 작성한 목표" } }),
    }]]);
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it.each(["ko", "en"] as const)("가려진 목표 편집도 다른 규칙의 초안을 교체하기 전에 확인한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const saved = rule({ spec: { ...rule().spec, text: "", writer: { goal: "기존 목표" } } });
    const other = rule({ rule_id: "r-2", spec: { ...saved.spec, writer: { goal: " [redacted] " } } });
    const client = fakeClient({ rules: [saved, other], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const goal = () => el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal(), "작성 중인 목표");
    const edit = buttonByText(el, t("automation.list.editGoal"));
    await click(edit);
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(goal().value).toBe("작성 중인 목표");
    await click(edit);
    await click(buttonByText(el, t("automation.history.replaceDraft")));
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(other.rule_id);
    expect(document.activeElement).toBe(goal());
    expect(goal().value).toBe(" [redacted] ");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["ko", "en"] as const)("버전 편집기에서 가려진 목표를 교체하면 경고를 거둔다 (%s)", async language => {
    useI18nStore.setState({ language });
    const automationVersions = vi.fn(async () => ({
      rule_id: null, revision: "v1", current: null, draft: null, stage: null, stale: false,
      rollback_from: null, history: [], active_version: null, rollout: null, candidate_policy: null, metrics: [],
    }));
    const el = await render({ ...fakeClient(), automationVersions });
    expect(automationVersions).not.toHaveBeenCalled();
    await click(el.querySelector(".automation-versions summary"));
    await act(async () => { await vi.dynamicImportSettled(); });
    const goal = el.querySelector<HTMLTextAreaElement>(".automation-versions textarea")!;
    setValue(goal, "[redacted]");
    expect(linkedDescriptions(goal)).toEqual([t("automation.form.goal.redacted")]);
    setValue(goal, "새 목표");
    expect(goal.hasAttribute("aria-describedby")).toBe(false);
    expect(el.querySelector(".automation-versions .automation-goal-warning")).toBeNull();
    await click(el.querySelector(".automation-versions summary"));
    await click(el.querySelector(".automation-versions summary"));
    expect(el.querySelector<HTMLTextAreaElement>(".automation-versions textarea")?.value).toBe("새 목표");
    expect(automationVersions.mock.calls).toHaveLength(1);
  });

  it.each(["new", "edit"])("우선순위만 바꾼 폼을 교체할 때 확인하고 원래 값이면 바로 연다 (%s)", async mode => {
    const saved = rule({ spec: { ...rule().spec, priority: -2 } });
    const client = fakeClient({ rules: [saved], history: [] });
    const el = await render(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    if (mode === "edit") await click(buttonByText(card, t("automation.list.edit")));
    const priority = el.querySelector<HTMLInputElement>("#automation-priority")!;
    const original = priority.value;
    const replace = () => click(buttonByText(card, t(mode === "edit" ? "automation.list.copy" : "automation.list.edit")));
    setValue(priority, "3");
    await replace();
    expect(el.querySelector("#history-edit-warning")?.textContent).toBe(t("automation.list.replaceTextWarning"));
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(priority.value).toBe("3");
    setValue(priority, original);
    await replace();
    expect(el.querySelector("#history-edit-warning")).toBeNull();
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(mode === "edit" ? null : saved.rule_id);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it("새 AI 규칙의 실행 상한을 직접 바꾼 경우에만 다른 규칙을 열기 전에 확인한다", async () => {
    const saved = rule();
    const el = await render(fakeClient({ rules: [saved], history: [] }));
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    const max = el.querySelector<HTMLInputElement>("#automation-max")!;
    const edit = () => click(buttonByText(el.querySelector<HTMLElement>(".automation-rule")!, t("automation.list.edit")));
    expect(max.value).toBe("20");
    setValue(max, "5");
    await edit();
    expect(el.querySelector("#history-edit-warning")?.textContent).toBe(t("automation.list.replaceTextWarning"));
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(max.value).toBe("5");
    setValue(max, "20");
    await edit();
    expect(el.querySelector("#history-edit-warning")).toBeNull();
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(saved.rule_id);
  });

  it("편집 중 보호 모드만 켠 초안은 다른 규칙으로 교체하기 전에 확인하고 되돌리면 바로 연다", async () => {
    const saved = rule();
    const other = rule({ rule_id: "r-2" });
    const client = fakeClient({ rules: [saved, other], history: [] });
    const el = await render(client);
    const cards = () => [...el.querySelectorAll<HTMLElement>(".automation-rule")];
    await click(buttonByText(cards()[0], t("automation.list.edit")));
    const protection = () => el.querySelector<HTMLInputElement>("#automation-protected")!;
    expect(protection().checked).toBe(false);
    await click(protection());
    expect(protection().checked).toBe(true);
    const open = () => click(buttonByText(cards()[1], t("automation.list.edit")));
    await open();
    expect(el.querySelector("#history-edit-warning")?.textContent).toBe(t("automation.list.replaceTextWarning"));
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(protection().checked).toBe(true);
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(saved.rule_id);
    await click(protection());
    expect(protection().checked).toBe(false);
    await open();
    expect(el.querySelector("#history-edit-warning")).toBeNull();
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(other.rule_id);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["3", ""])("AI 규칙의 실행 상한만 %j로 바꿔도 복사 전에 확인하고 취소하면 유지한다", async limit => {
    const saved = rule({ spec: { ...rule().spec, text: "", writer: { goal: "배포 검토" }, max_fires: 7 } });
    const client = fakeClient({ rules: [saved], history: [] });
    const el = await render(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    await click(buttonByText(card, t("automation.list.edit")));
    const max = el.querySelector<HTMLInputElement>("#automation-max")!;
    const copy = () => click(buttonByText(card, t("automation.list.copy")));
    setValue(max, limit);
    await copy();
    expect(el.querySelector("#history-edit-warning")?.textContent).toBe(t("automation.list.replaceTextWarning"));
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(max.value).toBe(limit);
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(saved.rule_id);
    setValue(max, "7");
    await copy();
    expect(el.querySelector("#history-edit-warning")).toBeNull();
    expect(useAutomationStore.getState().draft?.copiedFromRuleId).toBe(saved.rule_id);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it.each(["stall", "end"])("편집 중 %s 종료 조건만 지우고 돌아와도 복사 전에 확인하고 취소하면 변경을 유지한다", async field => {
    const saved = rule({ spec: { ...rule().spec, stall_limit: 4, end_at_ms: Date.now() + 3600000 } });
    const client = fakeClient({ rules: [saved], history: [] });
    let el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const input = () => el.querySelector<HTMLInputElement>("#automation-" + field)!;
    const original = input().value;
    expect(original).not.toBe("");
    setValue(input(), "");
    leave();
    el = await render(client);
    expect(input().value).toBe("");
    const copy = () => click(buttonByText(el, t("automation.list.copy")));
    await copy();
    expect(el.querySelector("#history-edit-warning")?.textContent).toBe(t("automation.list.replaceTextWarning"));
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(input().value).toBe("");
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(saved.rule_id);
    setValue(input(), original);
    await copy();
    expect(el.querySelector("#history-edit-warning")).toBeNull();
    expect(useAutomationStore.getState().draft?.copiedFromRuleId).toBe(saved.rule_id);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["name", "phrase", "stop"])("규칙의 %s 입력만 고쳐도 저장된 규칙으로 교체하기 전에 확인한다", async field => {
    const saved = rule({ spec: { ...rule().spec, trigger: { kind: "output", phrase: "READY" }, stop_phrase: "DONE" } });
    const client = fakeClient({ rules: [saved], history: [] });
    const el = await render(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    await click(buttonByText(card, t("automation.list.edit")));
    const input = () => el.querySelector<HTMLInputElement>("#automation-" + field)!;
    const original = input().value;
    setValue(input(), "수정한 내용");
    const copy = () => click(buttonByText(card, t("automation.list.copy")));
    await copy();
    expect(el.querySelector("#history-edit-warning")?.textContent).toBe(t("automation.list.replaceTextWarning"));
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(input().value).toBe("수정한 내용");
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(saved.rule_id);
    await copy();
    await click(buttonByText(el, t("automation.list.replaceCopy")));
    expect(input().value).toBe(original);
    expect(useAutomationStore.getState().draft?.editingRuleId).toBeNull();
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it.each(["edit", "copy"] as const)("새 규칙의 문구와 AI 작성으로 전환해 숨긴 단계도 교체 전에 확인한다 (%s)", async mode => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    const open = () => click(buttonByText(card, t(mode === "edit" ? "automation.list.edit" : "automation.list.copy")));
    if (mode === "edit") {
      setValue(el.querySelector<HTMLTextAreaElement>("#automation-text")!, "작성 중인 지시");
    } else {
      await click(el.querySelector('input[name="automation-text-mode"][value="steps"]'));
      setValue(el.querySelectorAll<HTMLTextAreaElement>(".automation-step textarea")[1], "두 번째 지시");
      await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    }
    const draft = useAutomationStore.getState().draft;
    await open();
    expect(el.querySelector("#history-edit-warning")?.textContent).toBe(t("automation.list.replaceTextWarning"));
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(useAutomationStore.getState().draft).toBe(draft);

    await open();
    await click(buttonByText(el, t(mode === "copy" ? "automation.list.replaceCopy" : "automation.history.replaceDraft")));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe(rule().spec.text);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["copy", "edit"] as const)("카드에서 목표를 덮어쓰기 전에 확인하고 선택한 방식으로 최신 규칙을 연다 (%s)", async mode => {
    const saved = rule({ spec: { ...rule().spec, text: "", writer: { goal: "기존 목표" } } });
    const other = { ...saved, rule_id: "r-2" };
    const client = fakeClient({ rules: [saved, other], history: [] });
    const el = await render(client);
    const cards = el.querySelectorAll<HTMLElement>(".automation-rule");
    await click(buttonByText(cards[0], t("automation.list.edit")));
    const goal = () => el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal(), "저장 전 수정");
    const trigger = mode === "copy" ? buttonByText(cards[0], t("automation.list.copy")) : buttonByText(cards[1], t("automation.list.edit"));
    await click(trigger);
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(goal().value).toBe("저장 전 수정");
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(saved.rule_id);

    await click(trigger);
    const target = mode === "copy" ? saved : other;
    act(() => useAutomationStore.setState({
      rules: [{ ...target, spec: { ...target.spec, writer: { goal: "최신 목표" } } }],
    }));
    await click(buttonByText(el, t(mode === "copy" ? "automation.list.replaceCopy" : "automation.history.replaceDraft")));
    expect(goal().value).toBe("최신 목표");
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(mode === "copy" ? null : other.rule_id);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it("기록에서 초안 교체를 취소하면 입력을 유지하고 확인하면 최신 규칙만 연다", async () => {
    const saved = rule({ spec: { ...rule().spec, text: "", writer: { goal: "기존 목표" } } });
    const client = fakeClient({
      rules: [saved],
      history: [{ rule_id: saved.rule_id, change: "fired", at_ms: 3000, text: "과거 입력" }],
    });
    const el = await render(client);
    await click(el.querySelector(".automation-ai-intro button"));
    const goal = () => el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal(), "작성 중");
    await openHistory(el);
    const edit = () => el.querySelector("button.automation-history-rule");
    await click(edit());
    expect(document.activeElement).toBe(buttonByText(el, t("automation.history.keepDraft")));
    expect(confirmationKey("Tab", { shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(buttonByText(el, t("automation.history.replaceDraft")));
    expect(confirmationKey("Escape")).toBe(true);
    expect(document.activeElement).toBe(edit());
    expect(goal().value).toBe("작성 중");
    await click(edit());
    await click(buttonByText(el, t("automation.history.keepDraft")));
    expect(document.activeElement).toBe(edit());
    expect(goal().value).toBe("작성 중");
    await click(edit());
    act(() => useAutomationStore.setState({
      rules: [{ ...saved, spec: { ...saved.spec, writer: { goal: "최신 목표" } } }],
    }));
    await click(buttonByText(el, t("automation.history.replaceDraft")));
    expect(goal().value).toBe("최신 목표");
    setValue(goal(), "편집 중");
    await click(edit());
    expect(el.querySelector("dialog[open]")).toBeNull();
    expect(goal().value).toBe("편집 중");
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it.each(["draft", "rule"])("기록 편집 확인 중 초안이 바뀌거나 규칙이 사라지면 교체를 취소한다 (%s)", async change => {
    const client = fakeClient({
      rules: [rule()],
      history: [{ rule_id: "r-1", change: "fired", at_ms: 3000 }],
    });
    const el = await render(client);
    await click(el.querySelector(".automation-ai-intro button"));
    setValue(el.querySelector("#automation-goal"), "초안");
    await openHistory(el);
    await click(el.querySelector("button.automation-history-rule"));
    expect(el.querySelector("dialog[open]")).toBeTruthy();
    const draft = useAutomationStore.getState().draft!;
    act(() => useAutomationStore.setState(change === "draft" ? { draft: { ...draft, goal: "새 초안" } } : { rules: [] }));
    expect(el.querySelector("dialog[open]")).toBeNull();
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe(change === "draft" ? "새 초안" : "초안");
    expect(useAutomationStore.getState().draft?.editingRuleId).toBeNull();
  });

  it("최근 기록의 규칙 이름을 누르면 그 규칙의 편집 폼이 열린다 — 지워진 규칙은 글자로 남는다", async () => {
    const client = fakeClient({
      rules: [rule()],
      history: [
        { rule_id: "r-1", change: "fired", session_id: "sess-a", name: "nudge", text: "contnue", at_ms: 3_000 },
        { rule_id: "r-gone", change: "fired", session_id: "sess-a", name: "old rule", text: "continue", at_ms: 2_000 },
      ],
    });
    const el = await render(client);
    await openHistory(el);
    const rows = [...el.querySelectorAll(".automation-history-row")];
    // 잘못 보낸 입력을 만든 규칙을 기록에서 바로 고친다 — 목록에서 카드를 찾지 않아도 된다.
    const edit = rows[0].querySelector<HTMLButtonElement>("button.automation-history-rule");
    expect(edit?.textContent).toBe("nudge");
    // 툴팁은 글 위에 있다 — 단추에 두면 이름에 든 동작을 설명으로 한 번 더 읽는다.
    expect(edit?.title).toBe("");
    expect(edit?.querySelector("[title]")?.getAttribute("title")).toBe(t("automation.form.edit"));
    expect(rows[1].querySelector("button.automation-history-rule")).toBeNull();
    expect(rows[1].querySelector(".automation-history-rule")?.textContent).toBe("old rule");

    await click(edit);
    expect(el.querySelector("#automation-form-title")?.textContent).toBe(t("automation.form.edit"));
    expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("nudge");
  });

  it("규칙 카드의 미리보기는 가려진 내용이 있을 때만 전체를 안내한다 — 편집을 열지 않고 보낼 내용을 검토한다", async () => {
    const long = "계속 진행해 주세요. 이전 단계에서 멈춘 작업을 이어서 끝내고 검증까지 실행해 주세요";
    const client = fakeClient({
      rules: [
        rule(),
        rule({ rule_id: "r-2", spec: { ...rule().spec, name: "long", text: long } }),
        rule({ rule_id: "r-3", spec: { ...rule().spec, name: "pipeline", text: "", steps: ["plan", "build", "review"] } }),
        rule({ rule_id: "r-4", spec: { ...rule().spec, name: "no-steps", text: "continue", steps: [] } }),
      ],
      history: [],
    });
    const el = await render(client);
    const cards = [...el.querySelectorAll(".automation-rule")];
    const preview = (card: Element) => card.querySelector<HTMLElement>(".automation-rule-text summary code, .automation-rule-text > code")!;
    // 다 보이는 "continue"에는 안내도 펼침도 없다 — 보이는 글을 되풀이하지 않는다.
    expect(preview(cards[0]).textContent).toBe("continue");
    expect(preview(cards[0]).hasAttribute("title")).toBe(false);
    expect(cards[0].querySelector("details")).toBeNull();
    // 40자를 넘는 텍스트: 마우스를 올리면 전체.
    expect(preview(cards[1]).textContent).toContain("…");
    expect(preview(cards[1]).title).toBe(long);
    // 차례대로 보내기: 첫 단계와 개수만 보이고, 전체는 번호를 붙여 안내한다.
    expect(preview(cards[2]).textContent).toContain(t("automation.list.steps", { first: "plan", n: 2 }));
    expect(preview(cards[2]).title).toBe("1. plan\n2. build\n3. review");
    // 빈 단계 목록은 텍스트 규칙처럼 보인다 — 화면이 죽지 않는다.
    expect(cards[3]).toBeTruthy();
    expect(preview(cards[3]).textContent).toBe("continue");
    expect(cards[3].querySelector("details")).toBeNull();
  });

  it("전체 보기는 summary를 눌러(키보드·터치도 같은 활성화) 열고 닫는다 — 열고 닫기만으로 작성 중인 초안은 그대로다", async () => {
    const long = "계속 진행해 주세요. 이전 단계에서 멈춘 작업을 이어서 끝내고 검증까지 실행해 주세요";
    const client = fakeClient({ rules: [rule({ rule_id: "r-2", spec: { ...rule().spec, name: "long", text: long } })], history: [] });
    const el = await render(client);
    // 새 규칙을 쓰던 중이다 — 텍스트 칸에 아직 저장하지 않은 초안이 있다.
    setValue(el.querySelector("#automation-text"), "draft in progress");

    const card = el.querySelector(".automation-rule") as HTMLElement;
    const details = card.querySelector<HTMLDetailsElement>("details.automation-rule-full")!;
    const summary = details.querySelector("summary")!;
    // summary가 전체를 들고 있으므로 폼(초안)을 건드릴 것이 없다.
    expect(details.open).toBe(false);
    expect(card.querySelector(".automation-rule-full > code")?.textContent).toBe(long);
    await click(summary);
    expect(details.open).toBe(true);
    await click(summary);
    expect(details.open).toBe(false);

    // 펼치고 닫기만 했다 — 폼은 여전히 "새 규칙"이고 초안도 그대로다.
    expect(el.querySelector("#automation-form-title")?.textContent).toBe(t("automation.form.new"));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("draft in progress");
  });

  it("목록을 불러오는 동안에는 '규칙이 없습니다'라고 하지 않고 불러오는 중이라고 보인다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    let resolve!: (value: AutomationListResult) => void;
    client.automationList.mockImplementationOnce(() => new Promise<AutomationListResult>((done) => { resolve = done; }));
    const el = await render(client);
    const side = el.querySelector(".automation-side") as HTMLElement;
    // 데몬이 늦게 일어나는 동안 규칙이 사라진 것처럼 보이면 안 된다.
    expect(loadingNotice(side)).not.toBeNull();
    expect(side.textContent).not.toContain(t("automation.list.empty"));
    expect(side.textContent).not.toContain(t("automation.list.count", { n: 0 }));

    await act(async () => { resolve({ rules: [rule()], history: [] }); });
    await flush();
    expect(el.querySelector(".automation-rule")).toBeTruthy();
    expect(side.textContent).not.toContain(t("automation.list.loading"));
    expect(side.textContent).toContain(t("automation.list.count", { n: 1 }));
  });

  it("32개 대상 중 카운트다운 한 곳만 갱신하고 해당 행의 전환 정보도 다시 계산하지 않는다", async () => {
    vi.useFakeTimers();
    try {
      const ids = Array.from({ length: 32 }, (_, index) => `p${index}`);
      let split = 0;
      const tree = gridLayout(ids.map((id) => makeLeaf(id, `view-${id}`)), () => `split-${++split}`);
      const sessionIds = ids.map((id) => `sess-${id}`);
      useWorkbenchStore.setState({
        tabs: [{ kind: "terminal", id: "work", title: "work", root: tree }],
        panes: Object.fromEntries(ids.map((id) => [id, pane(id, { agent: claudeAgent, terminalTitle: "claude" })])),
      });
      const targets = sessionIds.map((session_id) => ({
        session_id, phase: "paused" as const, fires: 1, reason_code: "cli-draft",
      }));
      const largeRule = rule({
        spec: { ...rule().spec, target: { kind: "sessions", session_ids: sessionIds }, text: "", writer: { goal: "상태 확인" } },
        targets,
      });
      const client = fakeClient({ rules: [largeRule], history: [] });
      const source = vi.spyOn(handoff, "handoffSource");
      const el = await render(client);
      expect(el.querySelectorAll(".automation-target")).toHaveLength(32);

      source.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(source).toHaveBeenCalledTimes(0);

      client.automationList.mockResolvedValue({
        rules: [{
          ...largeRule,
          targets: targets.map((target, index) => index === 0
            ? { ...target, phase: "watching" as const, reason_code: null, next_fire_at_ms: Date.now() + 5_000 }
            : target),
        }],
        history: [],
      });
      await act(async () => { await useAutomationStore.getState().refresh(client); });
      const before = el.querySelector(".automation-target-when")?.textContent;
      source.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(source).not.toHaveBeenCalled();
      expect(before).toBeTruthy();
      expect(el.querySelector(".automation-target-when")?.textContent).not.toBe(before);
    } finally {
      leave();
      vi.useRealTimers();
    }
  });

  it("AI 규칙 조회가 폴링 주기보다 느려도 실행·일시 정지 상태를 차례로 표시한다", async () => {
    vi.useFakeTimers();
    try {
      const client = fakeClient();
      let daemonRule = rule({ spec: { ...rule().spec, writer: { goal: "배포 준비" } } });
      client.automationList.mockImplementation(() => {
        const snapshot = { rules: [daemonRule], history: [] };
        return new Promise((resolve) => setTimeout(() => resolve(snapshot), 3_000));
      });
      const el = await render(client);
      const status = () => el.querySelector(".automation-rule .automation-status")?.textContent;

      daemonRule = { ...daemonRule, status: "paused" };
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(status()).toBe(t("automation.status.active"));
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(status()).toBe(t("automation.status.paused"));
    } finally {
      leave();
      vi.useRealTimers();
    }
  });

  it("규칙 목록 조회가 빈 오류 메시지로 실패해도 안내하고 다시 시도할 수 있다", async () => {
    const client = fakeClient();
    client.automationList.mockRejectedValueOnce(new Error(""));
    const el = await render(client);
    const side = el.querySelector<HTMLElement>(".automation-side")!;
    const alert = side.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(t("automation.loadError.noDetails"));
    expect(side.textContent).not.toContain(t("automation.list.empty"));
    await click(buttonByText(side, t("missions.error.action.retry")));
    expect(client.automationList).toHaveBeenCalledTimes(2);
    expect(side.querySelector('[role="alert"]')).toBeNull();
    expect(side.textContent).toContain(t("automation.list.empty"));
  });

  it.each([0, 1])("첫 조회 실패 시 필터 건수를 숨기고 재시도 성공 후 실제 건수를 표시한다 (%i건)", async count => {
    const client = fakeClient({ rules: count ? [rule()] : [], history: [] });
    client.automationList.mockRejectedValueOnce(new Error("offline"));
    const el = await render(client);
    const filters = el.querySelector(".automation-status-filters")!;
    const all = filters.querySelector('[data-rule-filter="all"]')!;
    const label = t("automation.list.filter.all");
    expect(filters.querySelector("[data-count]")).toBeNull();
    expect(all.getAttribute("aria-label")).toBe(label);

    await click(buttonByText(el, t("missions.error.action.retry")));
    expect(all.querySelector("[data-count]")?.getAttribute("data-count")).toBe(String(count));
    expect(all.getAttribute("aria-label")).toBe(`${label} · ${count}`);
  });

  it("목록 불러오기가 실패하면 '규칙이 없습니다'라고 하지 않고, 다시 시도로 회복한다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    client.automationList.mockRejectedValueOnce(new Error("daemon connection closed"));
    const el = await render(client);
    const side = el.querySelector(".automation-side") as HTMLElement;
    expect(side.querySelector('[role="alert"]')?.textContent).toContain(
      t("automation.loadError", { message: "daemon connection closed" }),
    );
    expect(side.textContent).not.toContain(t("automation.list.empty"));
    expect(side.textContent).not.toContain(t("automation.list.count", { n: 0 }));

    // 다시 시도: 응답이 늦게 오면 그동안 버튼은 비활성화되고 진행 중이라고 보인다.
    let resolve!: (value: AutomationListResult) => void;
    client.automationList.mockImplementationOnce(() => new Promise<AutomationListResult>((done) => { resolve = done; }));
    const retry = buttonByText(el, t("missions.error.action.retry")) as HTMLButtonElement;
    retry.focus();
    expect(document.activeElement).toBe(retry);
    await click(retry);
    expect(retry.disabled).toBe(true);
    expect(loadingNotice(side)).not.toBeNull();

    await act(async () => { resolve({ rules: [rule()], history: [] }); });
    await flush();
    expect(side.querySelector('[role="alert"]')).toBeNull();
    expect(loadingNotice(side)).toBeNull();
    expect(el.querySelector(".automation-rule")).toBeTruthy();
    expect(side.textContent).toContain(t("automation.list.count", { n: 1 }));
    const heading = side.querySelector(".automation-side-heading h2")!;
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute("aria-describedby")).toBe("automation-rule-search-count");
  });

  it("재조회가 다시 실패하면 버튼에서 재시도하고 빈 목록으로 회복하면 목록 제목에 초점을 둔다", async () => {
    const client = fakeClient();
    client.automationList.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("timeout"));
    const el = await render(client);
    const side = el.querySelector<HTMLElement>(".automation-side")!;
    const retry = buttonByText(side, t("missions.error.action.retry"))!;
    retry.focus();
    await click(retry);
    expect(side.querySelector('[role="alert"]')?.textContent).toContain("timeout");
    expect(document.activeElement).toBe(retry);
    await click(retry);
    expect(side.textContent).toContain(t("automation.list.empty"));
    expect(document.activeElement).toBe(side.querySelector(".automation-side-heading h2"));
  });

  it("실패해도 목록이 직전 값으로 남아 있으면, 다시 시도 중에도 목록은 그대로 두고 진행 중을 알린다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    const side = el.querySelector(".automation-side") as HTMLElement;
    // 배경 조회가 실패한다 — 목록(캐시)은 그대로 남고 오류만 적힌다.
    client.automationList.mockRejectedValueOnce(new Error("rpc timed out"));
    act(() => { void useAutomationStore.getState().refresh(client); });
    await flush();
    expect(side.querySelector(".automation-rule")).toBeTruthy();
    expect(side.querySelector('[role="alert"]')?.textContent).toContain("rpc timed out");

    let resolve!: (value: AutomationListResult) => void;
    client.automationList.mockImplementationOnce(() => new Promise<AutomationListResult>((done) => { resolve = done; }));
    const retry = buttonByText(el, t("missions.error.action.retry")) as HTMLButtonElement;
    retry.focus();
    await click(retry);
    // 버튼은 눌리지 않고 진행 중이라고 말한다 — 캐시된 규칙을 가리지 않는다.
    expect(retry.disabled).toBe(true);
    expect(loadingNotice(side)).not.toBeNull();
    expect(side.querySelector(".automation-rule")).toBeTruthy();
    expect(side.querySelector('[data-rule-filter="all"] [data-count]')?.getAttribute("data-count")).toBe("1");
    const search = side.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.focus();

    await act(async () => { resolve({ rules: [rule()], history: [] }); });
    await flush();
    expect(document.activeElement).toBe(search);
    expect(side.querySelector('[role="alert"]')).toBeNull();
    expect(loadingNotice(side)).toBeNull();
    expect(side.querySelector(".automation-rule")).toBeTruthy();
  });

  it("배경 조회로 빈 목록을 확인하면 늦은 재시도의 진행 안내를 거두고 다음 재시도를 허용한다", async () => {
    const client = fakeClient();
    client.automationList.mockRejectedValueOnce(new Error("offline"));
    const el = await render(client);
    const side = el.querySelector<HTMLElement>(".automation-side")!;
    const retry = () => buttonByText(side, t("missions.error.action.retry"))!;
    let rejectOld!: (error: Error) => void;
    client.automationList.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    retry().focus();
    await click(retry());
    expect(loadingNotice(side)).not.toBeNull();
    await act(async () => useAutomationStore.getState().refresh(client));
    expect(side.textContent).toContain(t("automation.list.empty"));
    expect(loadingNotice(side)).toBeNull();
    expect(document.activeElement === side.querySelector(".automation-side-heading h2")).toBe(true);

    client.automationList.mockRejectedValueOnce(new Error("offline again"));
    await act(async () => useAutomationStore.getState().refresh(client));
    expect(retry().disabled).toBe(false);
    let finish!: (value: AutomationListResult) => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click(retry());
    await act(async () => rejectOld(new Error("late failure")));
    expect(retry().disabled).toBe(true);
    expect(loadingNotice(side)).not.toBeNull();
    await act(async () => finish({ rules: [rule()], history: [] }));
    expect(side.querySelector(".automation-rule")).not.toBeNull();
    expect(side.querySelector('[role="alert"]')).toBeNull();
    expect(loadingNotice(side)).toBeNull();
  });

  it("오류가 보이는 동안 도는 배경 조회(2초마다)에는 진행 중 안내를 띄우지 않고 다시 시도도 눌린다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    const side = el.querySelector(".automation-side") as HTMLElement;
    client.automationList.mockRejectedValueOnce(new Error("rpc timed out"));
    act(() => { void useAutomationStore.getState().refresh(client); });
    await flush();
    expect(side.querySelector('[role="alert"]')).toBeTruthy();

    // 데몬이 느리거나 죽어 있으면 2초마다 도는 조회가 계속 진행 중이다 — 그때마다 안내가
    // 떴다 사라지고 버튼이 깜빡이면 쓸 수 없다. 사용자가 누른 다시 시도에만 안내를 붙인다.
    let release!: (value: AutomationListResult) => void;
    client.automationList.mockImplementationOnce(() => new Promise<AutomationListResult>((done) => { release = done; }));
    act(() => { void useAutomationStore.getState().refresh(client); });
    await flush();
    expect(loadingNotice(side)).toBeNull();
    const retry = buttonByText(side, t("missions.error.action.retry"))!;
    expect(retry.disabled).toBe(false);
    retry.focus();
    expect(document.activeElement).toBe(retry);
    await act(async () => { release({ rules: [rule()], history: [] }); });
    await flush();
    expect(retry.isConnected).toBe(false);
    expect(document.activeElement === side.querySelector(".automation-side-heading h2")).toBe(true);
  });


  it("첫 규칙에 선택할 터미널이 없으면 여는 방법을 안내하고 연결 후 같은 내용으로 생성한다", async () => {
    const { tabs, panes } = useWorkbenchStore.getState();
    useWorkbenchStore.setState({ tabs: [], panes: {}, automationLeafId: null });
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.goToForm")));
    expect(document.activeElement).toBe(el.querySelector("#automation-form-title"));
    setValue(el.querySelector("#automation-text"), "cargo test");
    const submit = el.querySelector('.automation-form button[type="submit"]');
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    const alert = el.querySelector("#automation-form-error")!;
    expect(alert.textContent).toContain("터미널을 열");
    expect(alert.textContent).toBe(el.querySelector(".automation-form .automation-empty[role=status]")?.textContent);

    await click(el.querySelector(".automation-return"));
    expect(useWorkbenchStore.getState().page).toBe("terminal");
    leave();
    useWorkbenchStore.setState({ tabs, panes, page: "automation" });
    const reopened = await render(client);
    expect(reopened.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("cargo test");
    await click(reopened.querySelector(".automation-picker-item input"));
    expect(reopened.querySelector("#automation-form-error")).toBeNull();
    await click(reopened.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec).toMatchObject({
      text: "cargo test", target: { kind: "sessions", session_ids: ["sess-a"] },
    });
  });

  it("첫 조회가 빈 목록으로 끝나면 로딩 안내를 빈 상태로 갱신하고 규칙 작성으로 이동한다", async () => {
    const client = fakeClient();
    let resolve!: (value: AutomationListResult) => void;
    client.automationList.mockImplementationOnce(() => new Promise<AutomationListResult>(done => { resolve = done; }));
    const el = await render(client);
    const side = el.querySelector<HTMLElement>(".automation-side")!;
    const status = loadingNotice(side);
    expect(status).not.toBeNull();
    expect(buttonByText(side, t("automation.list.goToForm"))).toBeUndefined();

    await act(async () => resolve({ rules: [], history: [] }));
    const empty = side.querySelector(".automation-filter-empty .automation-empty");
    expect(empty?.textContent).toBe(t("automation.list.empty"));
    expect(empty?.closest('[role="status"], [aria-live="polite"]')).toBe(status);
    await click(buttonByText(side, t("automation.list.goToForm")));
    expect(document.activeElement).toBe(el.querySelector("#automation-form-title"));
  });

  it("빈 목록을 성공적으로 읽으면 '아직 규칙이 없습니다'를 보인다", async () => {
    const el = await render(fakeClient());
    expect(el.querySelector(".automation-side")?.textContent).toContain(t("automation.list.empty"));
    expect(el.querySelector(".automation-side")?.textContent).not.toContain(t("automation.list.loading"));
  });

  it("규칙 제어 버튼은 보이는 이름과 대상 규칙을 함께 읽어 주고 키보드 초점과 동작을 유지한다", async () => {
    const first = rule({ spec: { ...rule().spec, name: "API 재개" } });
    const second = rule({
      rule_id: "r-2",
      spec: { ...rule().spec, name: "Web 재개", target: { kind: "sessions", session_ids: ["sess-b"] } },
      targets: [{ session_id: "sess-b", phase: "held", fires: 0, reason_code: "approval-pending" }],
    });
    const client = fakeClient({ rules: [first, second], history: [] });
    const el = await render(client);
    const cards = [...el.querySelectorAll(".automation-rule")];
    for (const [index, name] of ["API 재개", "Web 재개"].entries()) {
      const actions = [...cards[index].querySelectorAll<HTMLButtonElement>(".automation-rule-actions button")];
      expect(actions.length).toBeGreaterThan(0);
      for (const button of actions) {
        expect(button.getAttribute("aria-label")).toBe(`${button.textContent} · ${name}`);
        expect(button.type).toBe("button");
      }
    }

    const pause = buttonByText(cards[0] as HTMLElement, t("automation.list.pause"))!;
    pause.focus();
    expect(document.activeElement).toBe(pause);
    await click(pause);
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "pause" });
  });

  it("지금 보내기가 즉시 실패하거나 성공해도 더블클릭으로 재실행하지 않고 새 클릭만 받는다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    client.automationUpdate.mockRejectedValueOnce(new RpcClientError("BUSY", "server busy", true));
    const el = await render(client);
    const fire = async (detail: number) => {
      const button = buttonByText(el, t("automation.list.fireNow"))!;
      expect(button.disabled).toBe(false);
      await act(async () => {
        button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
      });
      await flush();
    };
    const alert = () => el.querySelector(".automation-rule [role=alert]");
    await fire(1);
    expect(alert()?.textContent).toContain("server busy");
    await fire(2);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(alert()?.textContent).toContain("server busy");
    await fire(1);
    expect(alert()).toBeNull();
    await fire(2);
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
  });

  it("요청이 진행 중인 동안 규칙 버튼은 다시 눌리지 않는다 — 지금 보내기 두 번은 입력 두 번이 될 수 있다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    let release!: (value: AutomationRule) => void;
    client.automationUpdate.mockImplementationOnce(
      () => new Promise<AutomationRule>((resolve) => { release = resolve; }),
    );
    const el = await render(client);
    const card = el.querySelector(".automation-rule") as HTMLElement;
    const byText = (text: string) =>
      [...card.querySelectorAll("button")].find((button) => button.textContent === text);

    const fire = byText(t("automation.list.fireNow"))!;
    const status = card.querySelector<HTMLElement>("[data-rule-status]")!;
    await act(async () => {
      fire.click();
      fire.click();
    });
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(status);
    expect(linkedDescriptions(status)).toContain(t("automation.provider.started"));
    // 첫 요청이 아직 끝나지 않았다 — 규칙의 버튼들이 그동안 멈춰 있다.
    expect(byText(t("automation.list.fireNow"))?.disabled).toBe(true);
    // 멈춤만은 응답을 기다리지 않는다(아래 "중단" 시험).
    expect(byText(t("automation.list.pause"))?.disabled).toBe(false);
    expect(byText(t("automation.list.delete"))?.disabled).toBe(true);
    await click(byText(t("automation.list.fireNow")));
    await click(byText(t("automation.list.delete")));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "fire_now", expected_session_ids: ["sess-a"] });
    expect(client.automationDelete).not.toHaveBeenCalled();

    // 요청이 끝나면 다시 눌린다.
    await act(async () => { release(rule()); });
    for (let i = 0; i < 6; i += 1) await flush();
    expect(linkedDescriptions(status)).not.toContain(t("automation.provider.started"));
    expect(byText(t("automation.list.fireNow"))?.disabled).toBe(false);
    expect(byText(t("automation.list.pause"))?.disabled).toBe(false);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.fireNow"));
  });

  it.each(["성공", "거절", "유실"])("중단은 실행 응답을 기다리지 않고, 늦은 응답(%s)은 중단을 덮거나 알리지 않는다", async (late) => {
    const ai = { spec: { ...rule().spec, text: "", writer: { goal: "결과 검토" } } };
    const client = fakeClient({ rules: [rule(ai)], history: [] });
    const stopped = rule({ ...ai, status: "paused" });
    let answer!: (value: AutomationRule) => void;
    let fail!: (error: Error) => void;
    let stop!: () => void;
    client.automationUpdate.mockImplementation((params: AutomationUpdateParams) => params.action === "pause"
      ? new Promise<AutomationRule>(resolve => { stop = () => {
        client.automationList.mockResolvedValue({ rules: [stopped], history: [] });
        resolve(stopped);
      }; })
      : new Promise<AutomationRule>((resolve, reject) => { answer = resolve; fail = reject; }));
    const el = await render(client);
    const button = (key: Parameters<typeof t>[0]) => buttonByText(el.querySelector(".automation-rule") as HTMLElement, t(key));
    const actions = () => client.automationUpdate.mock.calls.map(([params]) => params.action);

    await click(button("automation.list.fireNow"));
    // 데몬은 작성을 시작했지만 접수 응답은 아직 오지 않았다.
    client.automationList.mockResolvedValue({ rules: [rule({ ...ai,
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, in_flight: true, reason_code: "ai-writing" }] })], history: [] });
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    const bar = () => el.querySelector<HTMLButtonElement>(".automation-run-stop")!;
    await click(bar());
    expect(actions()).toEqual(["fire_now", "pause"]);
    // 중단 응답을 기다리는 동안에는 두 번 누를 수 없다.
    expect([bar().disabled, button("automation.list.pause")?.disabled]).toEqual([true, true]);
    await click(bar());
    expect(actions()).toHaveLength(2);

    await act(async () => stop());
    for (let i = 0; i < 6; i += 1) await flush();
    useWorkbenchStore.setState({ toast: null });
    await act(async () => {
      if (late === "성공") answer(rule(ai));
      else fail(new RpcClientError(late === "거절" ? "INVALID_STATE" : "BUSY", late === "거절" ? "the rule is paused" : "rpc timed out", late !== "거절"));
    });
    for (let i = 0; i < 6; i += 1) await flush();
    expect(button("automation.list.resume")?.disabled).toBe(false);
    expect(el.querySelector(".automation-rule [role=alert]")).toBeNull();
    expect(useWorkbenchStore.getState().toast).toBeNull();
    expect(actions()).toEqual(["fire_now", "pause"]);
  });

  it("AI 실행 충돌 후 목록을 다시 읽는 동안 중단하면 실행을 재시도하지 않는다", async () => {
    const active = {
      ...rule({ targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }] }),
      spec: { ...rule().spec, writer: { goal: "결과 검토" }, text: "", protected: false },
      rule_revision: "latest",
    };
    const list = { rules: [active], history: [] };
    const client = fakeClient(list);
    let listed!: () => void;
    let paused!: () => void;
    client.automationUpdate.mockImplementationOnce(async () => {
      client.automationList.mockImplementationOnce(() => new Promise(resolve => { listed = () => resolve(list); }));
      throw new RpcClientError("REVISION_CONFLICT", "conflict", false, { reason_code: "automation_rule_changed" });
    }).mockImplementationOnce(() => new Promise(resolve => {
      paused = () => resolve({ ...active, status: "paused" });
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.fireNow")));
    await click(buttonByText(el, t("automation.list.pause")));
    await act(async () => listed());
    await act(async () => paused());
    expect(client.automationUpdate.mock.calls.map(([params]) => params.action)).toEqual(["fire_now", "pause"]);
  });

  it("보내기 전 확인 중에 중단하면 실행 요청을 보내지 않는다", async () => {
    const ai = rule({ spec: { ...rule().spec, text: "", writer: { goal: "결과 검토" } } });
    const client = fakeClient({ rules: [ai], history: [] });
    const original = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", { configurable: true, value: {
      request: (_key: string, _options: unknown, work: (lock: object) => unknown) => Promise.resolve(work({})),
    } });
    onTestFinished(() => {
      if (original) Object.defineProperty(navigator, "locks", original);
      else Reflect.deleteProperty(navigator, "locks");
    });
    const el = await render(client);
    let listed!: (value: { rules: AutomationRule[]; history: [] }) => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => { listed = resolve; }));
    await click(buttonByText(el, t("automation.list.fireNow")));
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await click(buttonByText(el, t("automation.list.pause")));
    await act(async () => listed({ rules: [ai], history: [] }));
    for (let i = 0; i < 6; i += 1) await flush();
    expect(client.automationUpdate.mock.calls.map(([params]) => params.action)).toEqual(["pause"]);
  });

  it("모두 멈춤도 실행 응답을 기다리지 않는다", async () => {
    const client = fakeClient({ rules: [rule(), rule({ rule_id: "r-2" })], history: [] });
    client.automationUpdate.mockImplementation((params: AutomationUpdateParams) => params.action === "fire_now"
      ? new Promise<AutomationRule>(() => undefined)
      : Promise.resolve(rule({ rule_id: params.rule_id, status: "paused" })));
    const el = await render(client);
    const pauseAll = buttonByText(el, t("automation.list.pauseAll", { n: 2 }))!;
    await click(buttonByText(el.querySelector(".automation-rule") as HTMLElement, t("automation.list.fireNow")));
    expect(pauseAll.disabled).toBe(false);
    await click(pauseAll);
    expect(client.automationUpdate.mock.calls.map(([params]) => `${params.rule_id}:${params.action}`))
      .toEqual(["r-1:fire_now", "r-1:pause", "r-2:pause"]);
  });

  it("한 규칙의 요청이 늦어져도 다른 규칙은 멈출 수 있다", async () => {
    const first = rule();
    const second = rule({
      rule_id: "r-2",
      spec: { ...first.spec, name: "second", target: { kind: "sessions", session_ids: ["sess-b"] } },
      targets: [{ session_id: "sess-b", phase: "watching", fires: 0, reason_code: null }],
    });
    const client = fakeClient({ rules: [first, second], history: [] });
    let release!: (value: AutomationRule) => void;
    client.automationUpdate.mockImplementation((params: AutomationUpdateParams) =>
      params.rule_id === "r-1"
        ? new Promise<AutomationRule>((resolve) => { release = resolve; })
        : Promise.resolve(second),
    );
    const el = await render(client);
    const cards = el.querySelectorAll(".automation-rule");
    const firstPause = buttonByText(cards[0] as HTMLElement, t("automation.list.pause"));
    const secondPause = buttonByText(cards[1] as HTMLElement, t("automation.list.pause"));

    await click(buttonByText(cards[0] as HTMLElement, t("automation.list.fireNow")));
    expect(firstPause?.disabled).toBe(false);
    expect(secondPause?.disabled).toBe(false);
    await click(secondPause);
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-2", action: "pause" });
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);

    await act(async () => { release(first); });
    await flush();
  });

  it.each([
    ["ko", "규칙 목록과 최근 기록", "잠시 후 다시 시도"],
    ["en", "Check Rules and Recent activity", "Try again in a moment"],
  ] as const)("지금 보내기의 응답 시간 초과와 데몬이 직접 거절한 BUSY를 구분한다 (%s)", async (language, checkHistory, retryLater) => {
    useI18nStore.setState({ language });
    const client = fakeClient({ rules: [rule()], history: [] });
    client.automationUpdate
      .mockRejectedValueOnce(new RpcClientError("BUSY", "rpc timed out", true))
      .mockRejectedValueOnce(new RpcClientError("BUSY", "cannot restore automation rules", true));
    const el = await render(client);
    const fire = buttonByText(el, t("automation.list.fireNow"));
    const alert = () => el.querySelector(".automation-rule [role=alert]")?.textContent;
    await click(fire);
    expect(alert()).toContain(checkHistory);
    expect(alert()).toContain("rpc timed out");
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await click(fire);
    expect(alert()).toContain(retryLater);
    expect(alert()).toContain("cannot restore automation rules");
  });

  it.each(["ko", "en"] as const)("데몬이 이유를 붙여 거절하면 영어 원문 대신 할 일을 알리고, 모르는 이유는 원문을 둔다 (%s)", async (language) => {
    // "처리하지 못했습니다: none of this rule's terminals can take input now"가 그대로 보였다.
    useI18nStore.setState({ language });
    const reject = (code: "INVALID_STATE" | "INVALID_ARGUMENT", message: string, reason_code: string) =>
      new RpcClientError(code, message, false, { reason_code });
    const client = fakeClient({ rules: [rule()], history: [] });
    client.automationUpdate
      .mockRejectedValueOnce(reject("INVALID_STATE", "none of this rule's terminals can take input now", "automation_no_ready_target"))
      .mockRejectedValueOnce(reject("INVALID_ARGUMENT", "automation rule not found", "automation_rule_missing"))
      .mockRejectedValueOnce(reject("INVALID_STATE", "something new", "automation_from_the_future"));
    client.automationCreate.mockRejectedValueOnce(reject(
      "INVALID_STATE", "too many automation rules (max 32 active or paused) — delete some first", "automation_rule_limit"));
    const el = await render(client);
    const alert = () => el.querySelector(".automation-rule [role=alert]")?.textContent;

    await click(buttonByText(el, t("automation.list.fireNow")));
    expect(alert()).toBe(t("automation.error.rejected.automation_no_ready_target"));
    expect(alert()).not.toContain("none of this rule");
    await click(buttonByText(el, t("automation.list.pause")));
    expect(alert()).toBe(t("automation.error.rejected.automation_rule_missing"));
    await click(buttonByText(el, t("automation.list.pause")));
    expect(alert()).toBe(t("automation.error.request", { message: "something new" }));

    setValue(el.querySelector("#automation-text"), "continue");
    await click(el.querySelector('button[type="submit"]'));
    const limit = t("automation.error.rejected.automation_rule_limit", { max: 32 });
    expect(limit).toContain("32");
    expect(el.querySelector('.automation-form [role="alert"]')?.textContent).toBe(limit);
  });

  it("멈춤은 규칙이 방금 보내거나 실패해 실행 버전이 바뀌었으면 다시 읽어 한 번 더 멈춘다", async () => {
    // 보내는 중에 누른 멈춤은 옛 버전이라 거절된다 — 거절만 보이고 규칙이 계속 도는 일이 없게 한다.
    const ai = { ...rule({ spec: { ...rule().spec, text: "", writer: { goal: "결과 검토" } } }),
      rule_revision: "spec", execution_revision: "1" };
    const fired = { ...ai, execution_revision: "2" };
    const paused = { ...fired, status: "paused" as const };
    const client = fakeClient({ rules: [ai], history: [] });
    client.automationUpdate
      .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "automation execution changed", false,
        { reason_code: "automation_execution_changed" }))
      .mockImplementationOnce(async () => {
        client.automationList.mockResolvedValue({ rules: [paused], history: [] });
        return paused;
      });
    const el = await render(client);
    client.automationList.mockResolvedValue({ rules: [fired], history: [] });
    await click(buttonByText(el, t("automation.list.pause")));
    for (let i = 0; i < 6; i += 1) await flush();
    expect(client.automationUpdate.mock.calls).toEqual([
      [{ rule_id: ai.rule_id, action: "pause", expected_execution_revision: "1" }],
      [{ rule_id: ai.rule_id, action: "pause", expected_execution_revision: "2" }],
    ]);
    expect(el.querySelector(".automation-rule [role=alert]")).toBeNull();
    expect(buttonByText(el, t("automation.list.resume"))).toBeTruthy();
  });

  it("모두 재개는 멈춘 규칙마다 한 번만 요청하고 키보드 초점을 목록으로 옮긴다", async () => {
    const list = { rules: [rule({ status: "paused" }), rule({ rule_id: "r-2", status: "paused" })], history: [] };
    const client = fakeClient(list);
    client.automationUpdate.mockImplementation(async ({ rule_id }) => {
      const resumed = rule({ rule_id });
      list.rules = list.rules.map(current => current.rule_id === rule_id ? resumed : current);
      return resumed;
    });
    const el = await render(client);
    const resume = el.querySelector<HTMLButtonElement>(".automation-resume-all")!;
    resume.focus();
    await act(async () => {
      resume.click();
      resume.click();
    });
    await flush();
    expect(client.automationUpdate.mock.calls).toEqual([
      [{ rule_id: "r-1", action: "resume" }],
      [{ rule_id: "r-2", action: "resume" }],
    ]);
    expect(el.querySelector(".automation-resume-all")).toBeNull();
    expect(el.querySelector(".automation-stop-all")).not.toBeNull();
    expect(document.activeElement).toBe(el.querySelector('.automation-side input[type="search"]'));
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.list.resumedAll", { n: 2 }));
  });

  it("개별 규칙을 더블클릭으로 멈추면 멈춘 상태를 유지하고 새 클릭으로만 재개한다", async () => {
    const list = { rules: [rule()], history: [] };
    const client = fakeClient(list);
    client.automationUpdate.mockImplementation(async ({ action }) => {
      const updated = rule({ status: action === "pause" ? "paused" : "active" });
      list.rules = [updated];
      return updated;
    });
    const el = await render(client);
    const toggle = () => el.querySelector<HTMLButtonElement>(".automation-rule-run")!;
    const status = () => el.querySelector("[data-rule-status]")?.textContent;
    const press = async (detail: number) => {
      expect(toggle().disabled).toBe(false);
      await act(async () => {
        toggle().dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
      });
      await flush();
    };
    await press(1);
    expect(toggle().textContent).toBe(t("automation.list.resume"));
    expect(status()).toBe(t("automation.status.paused"));
    await press(2);
    expect(client.automationUpdate.mock.calls).toEqual([[{ rule_id: "r-1", action: "pause" }]]);
    expect(status()).toBe(t("automation.status.paused"));
    await press(1);
    expect(client.automationUpdate).toHaveBeenLastCalledWith({ rule_id: "r-1", action: "resume" });
    expect(status()).toBe(t("automation.status.active"));
    expect(toggle().textContent).toBe(t("automation.list.pause"));
  });

  it("모두 멈춤이 즉시 끝나도 더블클릭으로 기존에 멈춘 규칙까지 재개하지 않는다", async () => {
    const list = { rules: [rule(), rule({ rule_id: "r-2", status: "paused" })], history: [] };
    const client = fakeClient(list);
    client.automationUpdate.mockImplementation(async ({ rule_id, action }) => {
      const updated = rule({ rule_id, status: action === "pause" ? "paused" : "active" });
      list.rules = list.rules.map(item => item.rule_id === rule_id ? updated : item);
      return updated;
    });
    const el = await render(client);
    const press = async (selector: string, detail: number) => {
      await act(async () => {
        el.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
      });
      await flush();
    };
    await press(".automation-stop-all", 1);
    await press(".automation-resume-all", 2);
    expect(client.automationUpdate.mock.calls).toEqual([[{ rule_id: "r-1", action: "pause" }]]);
    await press(".automation-resume-all", 1);
    expect(client.automationUpdate.mock.calls.slice(1)).toEqual([
      [{ rule_id: "r-1", action: "resume" }],
      [{ rule_id: "r-2", action: "resume" }],
    ]);
  });

  it("상단에서 모두 멈춤을 탭하면 검색 칸을 열지 않고 응답을 기다리는 동안 중복 요청을 막는다", async () => {
    const active = rule();
    const list = { rules: [active], history: [] };
    const client = fakeClient(list);
    let finish!: (value: AutomationRule) => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = await render(client);
    const buttons = el.querySelectorAll<HTMLButtonElement>(".automation-stop-all");
    expect(buttons).toHaveLength(1);
    const pause = buttons[0];
    expect(pause.closest(".automation-header")).not.toBeNull();
    pause.focus();
    act(() => {
      pause.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      pause.click();
    });
    expect(pause.disabled).toBe(true);
    expect(document.activeElement).toBe(el.querySelector("#automation-title"));
    expect(client.automationUpdate.mock.calls).toEqual([[{ rule_id: active.rule_id, action: "pause" }]]);
    list.rules = [{ ...active, status: "paused" }];
    await act(async () => { finish(list.rules[0]); });
    await flush();
    expect(el.querySelector(".automation-stop-all")).toBeNull();
    expect(document.activeElement).toBe(el.querySelector("#automation-title"));
  });

  it("모두 멈춤에 다른 규칙의 응답이 오면 성공으로 알리지 않고 원래 규칙을 다시 멈출 수 있다", async () => {
    const source = rule();
    const client = fakeClient({ rules: [source], history: [] });
    client.automationUpdate.mockResolvedValueOnce(rule({ rule_id: "r-2", status: "paused" }));
    const el = await render(client);
    const pause = () => buttonByText(el, t("automation.list.pauseAll", { n: 1 }));
    await click(pause());
    const alert = () => el.querySelector(".automation-side > [role=alert]");
    expect(useWorkbenchStore.getState().toast).not.toBe(t("automation.list.pausedAll", { n: 1 }));
    expect(alert()?.textContent).toContain(t("automation.provider.invalid_response"));
    expect(useAutomationStore.getState().rules[0]).toMatchObject({ rule_id: source.rule_id, status: "active" });

    const paused = { ...source, status: "paused" as const };
    client.automationUpdate.mockResolvedValueOnce(paused);
    client.automationList.mockResolvedValue({ rules: [paused], history: [] });
    await click(pause());
    expect(client.automationUpdate.mock.calls.map(([request]) => request.rule_id)).toEqual([source.rule_id, source.rule_id]);
    expect(useAutomationStore.getState().rules[0].status).toBe("paused");
    expect(alert()).toBeNull();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.list.pausedAll", { n: 1 }));
  });

  it("실행 중인 규칙을 모두 멈춤으로 한 번에 세우고, 일부가 실패하면 몇 개가 왜 남았는지 알린다", async () => {
    // AI가 여러 터미널에 잘못 보내는 동안 카드마다 멈춤을 눌러야 했다.
    const rules = [
      rule(),
      rule({ rule_id: "r-2" }),
      rule({ rule_id: "r-3", status: "paused" }),
      rule({ rule_id: "r-4", status: "ended", ended_reason: "max-fires", targets: [] }),
    ];
    const client = fakeClient({ rules, history: [] });
    const el = await render(client);
    const pauseAll = () => buttonByText(el, t("automation.list.pauseAll", { n: 2 }));
    pauseAll()?.focus();
    await click(pauseAll());
    expect(document.activeElement).toBe(el.querySelector('.automation-side input[type="search"]'));
    expect(client.automationUpdate.mock.calls).toEqual([
      [{ rule_id: "r-1", action: "pause" }],
      [{ rule_id: "r-2", action: "pause" }],
    ]);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.list.pausedAll", { n: 2 }));

    client.automationUpdate.mockClear();
    client.automationUpdate
      .mockResolvedValueOnce(rule({ status: "paused" }))
      .mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "automation rule not found", false,
        { reason_code: "automation_rule_missing" }));
    await click(pauseAll());
    const failed = t("automation.list.pauseAllFailed", {
      n: 1, reason: t("automation.error.rejected.automation_rule_missing"),
    });
    expect(el.querySelector(".automation-side > [role=alert]")?.textContent).toBe(failed);
    expect(useWorkbenchStore.getState().toast).toBe(failed);

    act(() => root?.unmount());
    container?.remove();
    const single = await render(fakeClient({ rules: [rule(), rules[2]], history: [] }));
    expect([...single.querySelectorAll("button")].some((button) => button.textContent?.startsWith(
      t("automation.list.pauseAll", { n: 1 }).split(" (")[0])), "실행 중인 규칙이 하나여도 터미널 화면과 같은 전체 정지를 제공한다").toBe(true);
  });

  it("고정 문구 실행 응답이 다른 규칙이면 기록 확인을 안내하고 직접 다시 누를 때만 실행한다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    client.automationUpdate.mockResolvedValueOnce(rule({ rule_id: "r-2" }));
    const el = await render(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    const fire = () => click(buttonByText(card, t("automation.list.fireNow")));
    await fire();
    const message = t("automation.error.ruleUnconfirmed", { message: t("automation.provider.invalid_response") });
    expect(useWorkbenchStore.getState().toast).toBe(message);
    expect(card.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await fire();
    expect(client.automationUpdate.mock.calls.map(([p]) => [p.rule_id, p.action])).toEqual([
      ["r-1", "fire_now"], ["r-1", "fire_now"],
    ]);
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.toast.fireNow"));
  });

  it("두 규칙의 실패를 따로 유지하고 다시 시도한 규칙만 지운다", async () => {
    const client = fakeClient({ rules: [rule(), rule({ rule_id: "r-2" })], history: [] });
    client.automationUpdate.mockRejectedValueOnce(new Error("first failure")).mockRejectedValueOnce(new Error("second failure"));
    const el = await render(client);
    const cards = el.querySelectorAll<HTMLElement>(".automation-rule");
    const fire = (i: number) => click(buttonByText(cards[i], t("automation.list.fireNow")));
    await fire(0);
    await fire(1);
    expect(cards[0].querySelector("[role=alert]")?.textContent).toContain("first failure");
    expect(cards[1].querySelector("[role=alert]")?.textContent).toContain("second failure");
    await fire(0);
    expect(cards[0].querySelector("[role=alert]")).toBeNull();
    expect(cards[1].querySelector("[role=alert]")?.textContent).toContain("second failure");
  });

  it("멈춘 규칙은 남아 있는 작성·재시도 이유를 현재 상태로 읽지 않고 미전송 입력은 알린다", async () => {
    const paused = rule({
      status: "paused",
      spec: { ...rule().spec, writer: { goal: "검토" }, text: "" },
      targets: [
        { session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-writing", in_flight: true },
        { session_id: "sess-b", phase: "watching", fires: 1, reason_code: "ai-error", next_fire_at_ms: Date.now() + 5000 },
        { session_id: "sess-c", phase: "paused", fires: 0, reason_code: "left-unsent" },
        { session_id: "sess-d", phase: "paused", fires: 0, reason_code: "ai-approval", review_status: "pending", pending_text: "review" },
      ],
    });
    const el = await render(fakeClient({ rules: [paused], history: [] }));
    const phases = [...el.querySelectorAll(".automation-phase")].map(el => el.textContent);
    expect(phases[0]).toContain(t("automation.target.rulePaused"));
    expect(phases[1]).toContain(t("automation.target.rulePaused"));
    expect(phases[2]).toContain(t("automation.reason.left-unsent"));
    expect(phases[3]).toContain(t("automation.target.reviewPaused"));
    expect(el.querySelector(".automation-target-when, [data-pending-review]")).toBeNull();
    expect(buttonByText(el, t("automation.target.retry"))).toBeUndefined();
  });

  it("오류로 펼쳐 둔 규칙은 접기 불가를 알리고 Enter가 재시도 뒤 펼침 상태를 바꾸지 않는다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    client.automationUpdate.mockRejectedValueOnce(new Error("rpc timed out"));
    const el = await render(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    const toggle = card.querySelector<HTMLButtonElement>(".automation-rule-toggle")!;
    if (toggle.getAttribute("aria-expanded") === "false") await click(toggle);
    await click(buttonByText(card, t("automation.list.pause")));
    expect(card.querySelector('[role="alert"]')).not.toBeNull();
    const status = card.querySelector<HTMLElement>("[data-rule-status]")!;
    act(() => {
      status.focus();
      status.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(status);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect.soft(toggle.getAttribute("aria-disabled")).toBe("true");
    await click(buttonByText(card, t("automation.list.pause")));
    expect(card.querySelector('[role="alert"]')).toBeNull();
    expect(toggle.hasAttribute("aria-disabled")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("요청이 실패하면 방금 누른 규칙 카드 안에 alert로 남는다 — 목록을 스크롤해도 보이고 다시 실패하면 다시 읽힌다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    client.automationUpdate.mockRejectedValueOnce(new Error("rpc timed out"));
    const el = await render(client);
    const card = el.querySelector(".automation-rule") as HTMLElement;
    const alert = () => card.querySelector('[role="alert"]');
    const message = t("automation.error.ruleUnconfirmed", { message: "rpc timed out" });

    await click(buttonByText(el, t("automation.list.pause")));
    expect(useWorkbenchStore.getState().toast).toBe(message);
    // 오류는 방금 누른 버튼 줄 바로 아래, 그 카드 안에 있다 — 목록을 스크롤했어도 누른 자리에 보인다.
    expect(alert()?.textContent).toBe(message);
    expect(alert()?.getAttribute("role")).toBe("alert");
    expect(alert()).toBe(card.querySelector(".automation-rule-head")?.nextElementSibling ?? null);
    // 규칙은 여전히 실행 중이다 — 놓치면 AI가 계속 입력한다.
    expect(buttonByText(el, t("automation.list.pause"))).toBeTruthy();

    // 토스트는 4초면 사라진다 — 카드의 오류는 남는다.
    useWorkbenchStore.setState({ toast: null });
    expect(alert()?.textContent).toBe(message);

    // 다시 시도하는 동안에는 치우고, 같은 문구로 또 실패하면 새로 넣는다 — 글자가 그대로이면
    // 바뀐 것이 없어서 보조 기술이 다시 읽지 않는다.
    let reject!: (reason: unknown) => void;
    client.automationUpdate.mockImplementationOnce(
      () => new Promise<AutomationRule>((_resolve, rejectFn) => { reject = rejectFn; }),
    );
    const first = alert();
    await click(buttonByText(el, t("automation.list.pause")));
    expect(alert()).toBeNull();
    await act(async () => { reject(new Error("rpc timed out")); });
    for (let i = 0; i < 6; i += 1) await flush();
    expect(alert()?.textContent).toBe(message);
    expect(alert()).not.toBe(first);

    // 성공하면 지워진다.
    await click(buttonByText(el, t("automation.list.pause")));
    expect(client.automationUpdate).toHaveBeenCalledTimes(3);
    expect(alert()).toBeNull();
  });

  it("전송 확인 불가 결과를 실패로 오인시키지 않고 재전송 전 터미널 확인을 안내한다", async () => {
    const client = fakeClient();
    client.scheduleList.mockResolvedValue([{
      schedule_id: "sch-unconfirmed", session_id: "sess-a", command: "deploy",
      fire_at_ms: Date.now() - 1_000, status: "failed", attempts: 1, created_at_ms: Date.now() - 2_000,
      fired_at_ms: Date.now(), reason_code: "delivery-unconfirmed",
    }]);
    const el = await render(client);
    const row = el.querySelector(".automation-once-row")!;
    expect(row.querySelector(".automation-once-status")?.textContent).toBe(t("schedule.status.unconfirmed"));
    expect(row.textContent).toContain(t("schedule.reason.delivery-unconfirmed"));
    expect(row.textContent).not.toContain(t("schedule.status.failed"));
    expect(row.querySelector("button:not(.automation-collapse-toggle)")).toBeNull();
  });

  it("한 번(시각) 취소도 요청이 진행 중인 동안 다시 눌리지 않고, 실패하면 그 목록 안에 남는다", async () => {
    const client = fakeClient({ rules: [], history: [] });
    client.scheduleList.mockResolvedValue([{
      schedule_id: "sch-1", session_id: "sess-a", command: "deploy", fire_at_ms: Date.now() + 60_000,
      status: "pending", attempts: 0, created_at_ms: Date.now(), fired_at_ms: null, reason_code: null,
    }]);
    const el = await render(client);
    const alert = () => el.querySelector(".automation-once [role='alert']");

    client.scheduleCancel.mockRejectedValueOnce(new Error("daemon connection closed"));
    await click(buttonByText(el, t("schedule.list.cancel")));
    const message = t("schedule.error.cancel", { message: "daemon connection closed" });
    expect(alert()?.textContent).toBe(message);

    let release!: (value: { cancelled: boolean }) => void;
    client.scheduleCancel.mockImplementationOnce(() => new Promise<{ cancelled: boolean }>((resolve) => { release = resolve; }));
    const cancel = buttonByText(el, t("schedule.list.cancel")) as HTMLButtonElement;
    await click(cancel);
    expect(cancel.disabled).toBe(true);
    await click(cancel);
    expect(client.scheduleCancel).toHaveBeenCalledTimes(2);
    // 다시 시도하는 동안에는 앞선 실패를 치운다 — 끝나기 전까지는 결과를 알 수 없다.
    expect(alert()).toBeNull();
    await act(async () => { release({ cancelled: true }); });
    for (let i = 0; i < 6; i += 1) await flush();
    expect(client.scheduleCancel).toHaveBeenCalledTimes(2);
    expect(alert()).toBeNull();
  });

  it.each([999, 1000, 1001])("한 번 예약의 남은 시간은 1초 미만일 때만 곧 실행으로 표시한다 (%dms)", async remaining => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const client = fakeClient({ rules: [], history: [] });
    client.scheduleList.mockResolvedValue([{
      schedule_id: "sch-1", session_id: "sess-a", command: "deploy", fire_at_ms: now + remaining,
      status: "pending", attempts: 0, created_at_ms: now - 60_000, fired_at_ms: null, reason_code: null,
    }]);
    const el = await render(client);
    expect(el.querySelector(".automation-once-when")?.textContent).toBe(
      scheduleText.countdownText(now + remaining, now, t),
    );
  });

  it("명령을 입력할 때 한 번 예약 목록을 다시 그리지 않고 상태 변경은 반영한다", async () => {
    const client = fakeClient();
    const now = Date.now();
    const items = Array.from({ length: 50 }, (_, i): ScheduledCommand => ({
      schedule_id: `sch-${i}`, session_id: "sess-a", command: `echo ${i}`,
      fire_at_ms: now + (40 - i) * 60000, created_at_ms: now - 3600000,
      status: i < 40 ? "pending" : "fired", attempts: i < 40 ? 0 : 1,
      fired_at_ms: i < 40 ? null : now - (i - 40) * 60000, reason_code: null,
    }));
    client.scheduleList.mockResolvedValue(items);
    const el = await render(client);
    expect(el.querySelectorAll(".automation-once-row")).toHaveLength(50);
    const status = vi.spyOn(scheduleText, "scheduleStatusKey");
    const input = el.querySelector<HTMLTextAreaElement>("#automation-text")!;
    for (const char of "cargo test") setValue(input, input.value + char);
    expect(input.value).toBe("cargo test");
    expect(status.mock.calls.length).toBe(0);
    act(() => useScheduleStore.setState({ items: [{ ...items[0], status: "firing" }, ...items.slice(1)] }));
    expect(el.querySelector('[data-schedule-status="sch-0"]')?.textContent).toBe(t("schedule.status.firing"));
    expect(status).toHaveBeenCalledTimes(1);
  });

  it.each(["ko", "en"] as const)("이미 전송 중인 예약의 취소가 거절되면 최신 상태와 취소 결과를 함께 알린다 (%s)", async (language) => {
    useI18nStore.setState({ language });
    const client = fakeClient();
    const pending: ScheduledCommand = {
      schedule_id: "sch-1", session_id: "sess-a", command: "deploy",
      fire_at_ms: Date.now(), status: "pending", attempts: 0, created_at_ms: Date.now(),
    };
    client.scheduleList.mockResolvedValueOnce([pending]).mockResolvedValue([{ ...pending, status: "firing" }]);
    client.scheduleCancel.mockResolvedValue({ cancelled: false });
    const el = await render(client);
    await click(buttonByText(el, t("schedule.list.cancel")));

    expect(el.querySelector(".automation-once-row")?.textContent).toContain(t("schedule.status.firing"));
    expect(el.querySelector(".automation-once [role=alert]")?.textContent).toBe(t("schedule.error.cancelTooLate"));
    expect(buttonByText(el, t("schedule.list.cancel"))).toBeUndefined();
    expect(client.scheduleCancel).toHaveBeenCalledTimes(1);
  });

  it.each(["ko", "en"] as const)("취소 응답이 유실되면 목록만 다시 읽고 항목이 사라져도 안내를 남긴다 (%s)", async (language) => {
    useI18nStore.setState({ language });
    const client = fakeClient();
    client.scheduleList.mockResolvedValueOnce([{
      schedule_id: "sch-1", session_id: "sess-a", command: "deploy",
      fire_at_ms: Date.now(), status: "pending", attempts: 0, created_at_ms: Date.now(),
    }]).mockResolvedValue([]);
    client.scheduleCancel.mockRejectedValueOnce(new RpcClientError("BUSY", "rpc timed out", true));
    const el = await render(client);
    await click(buttonByText(el, t("schedule.list.cancel")));

    expect(client.scheduleList).toHaveBeenCalledTimes(2);
    expect(el.querySelector(".automation-once-row")).toBeNull();
    expect(el.querySelector(".automation-once [role=alert]")?.textContent)
      .toBe(t("schedule.error.cancel", { message: "rpc timed out" }));
    expect(client.scheduleCancel).toHaveBeenCalledTimes(1);
  });

  it("기록 대상 1,000개를 규칙 검색마다 다시 가리지 않고 언어와 대상 변경은 반영한다", async () => {
    const history = Array.from({ length: 1000 }, (_, i) => ({
      rule_id: "r-1", change: "fired" as const, session_id: "closed-" + i, name: "nudge", at_ms: 10000 - i,
    }));
    const el = await render(fakeClient({ rules: [rule()], history }));
    const mask = vi.spyOn(auditMask, "auditText");
    await openHistory(el);
    const target = el.querySelector<HTMLSelectElement>(`select[aria-label="${t("automation.history.target")}"]`)!;
    expect(target.options).toHaveLength(1001);
    const closed = t("automation.list.closedPane");
    expect(mask).toHaveBeenCalledWith(closed);
    mask.mockClear();
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    for (const value of ["n", "nu", "nud", "nudg", "nudge", ""]) setValue(search, value);
    expect(mask.mock.calls.filter(([name]) => name === closed)).toHaveLength(0);
    act(() => useI18nStore.setState({ language: "en" }));
    expect(target.options[1].textContent).toContain(t("automation.list.closedPane"));
    act(() => {
      target.value = "closed-999";
      target.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(target.value).toBe("closed-999");
    expect(el.querySelectorAll(".automation-history-row")).toHaveLength(1);
  });

  it("최근 기록은 여러 행에 같은 날짜 서식을 쓰고 화면 언어가 바뀌면 갱신한다", async () => {
    const history = Array.from({ length: 100 }, (_, index) => ({
      rule_id: "r-1", change: "fired" as const, at_ms: Date.UTC(2026, 10, 1, 6, 30) - index * 60_000,
    }));
    // Date 범위 밖인 기록 한 건도 기존 표시를 유지하고 나머지 행을 가리지 않는다.
    history[0].at_ms = Number.MAX_SAFE_INTEGER;
    const el = await render(fakeClient({ rules: [], history }));
    const formats = vi.spyOn(Intl, "DateTimeFormat");
    const historyFormats = () => formats.mock.calls.filter(([, options]) => options?.timeZoneName === "longOffset");
    const times = () => [...el.querySelectorAll(".automation-history-time")].map(node => node.textContent);
    const expected = (language: string) => history.map(entry =>
      new Date(entry.at_ms).toLocaleString(language, { timeZoneName: "longOffset" }));
    await openHistory(el);
    expect(times()).toEqual(expected("ko"));
    expect(historyFormats()).toHaveLength(1);
    act(() => useI18nStore.setState({ language: "en" }));
    expect(times()).toEqual(expected("en"));
    expect(historyFormats()).toHaveLength(2);
  });

  it("최근 기록은 100건씩 펼쳐 대량 DOM을 한 번에 만들지 않고, 다시 열면 최신 100건부터 보인다", async () => {
    const history = Array.from({ length: 250 }, (_, index) => ({
      rule_id: "r-1", change: "fired" as const, session_id: "sess-a", name: "nudge", text: `step ${index}`, at_ms: 10_000 - index,
    }));
    const el = await render(fakeClient({ rules: [rule()], history }));
    const rows = () => el.querySelectorAll(".automation-history-row");
    await openHistory(el);
    expect(rows()).toHaveLength(100);
    expect(rows()[0].textContent).toContain("step 0");
    const more = buttonByText(el, t("automation.history.more", { n: 100 }));
    expect(more).toBeTruthy();
    more!.focus();
    await click(more);
    expect(rows()).toHaveLength(200);
    expect(document.activeElement).toBe(rows()[100].querySelector("summary"));
    const last = buttonByText(el, t("automation.history.more", { n: 50 }))!;
    last.focus();
    await click(last);
    expect(rows()).toHaveLength(250);
    expect(document.activeElement).toBe(rows()[200].querySelector("summary"));
    expect(buttonByText(el, t("automation.history.more", { n: 50 }))).toBeUndefined();

    const details = el.querySelector<HTMLDetailsElement>(".automation-history-disclosure")!;
    act(() => {
      details.open = false;
      details.dispatchEvent(new Event("toggle"));
    });
    await flush();
    await openHistory(el);
    expect(rows()).toHaveLength(100);
  });

  it("품질 집계가 비어 있으면 보호 모드를 안내하고 규칙 작성으로 이동한다", async () => {
    const el = await render({
      ...fakeClient({ rules: [], history: [], history_revision: "1" }),
      automationQuality: vi.fn(async () => ({ rows: [], total: 0, revision: "1", pending_save: false })),
    });
    const panel = el.querySelector<HTMLDetailsElement>(".automation-quality")!;
    await act(async () => {
      panel.open = true;
      panel.dispatchEvent(new Event("toggle"));
    });
    expect(panel.querySelector('[role="status"]')?.textContent).toContain("보호 모드");
    const jump = panel.querySelector("button");
    expect(jump?.textContent).toBe("규칙 작성으로 이동");
    await click(jump);
    expect(document.activeElement).toBe(el.querySelector("#automation-form-title"));
  });

  it("규칙 검색 중 품질 순위 20행을 다시 계산하지 않고 새 기록 버전은 반영한다", async () => {
    const rate = vi.fn(() => 100);
    const rows = Array.from({ length: 20 }, (_, i) => ({
      rule_id: `r-${i + 1}`, name: `quality ${i}`, proposed: 1, approved: 1, rejected: 0,
      sent: 1, failed: 0, delivered: 1, unresolved: 0, duplicates: 0, suppressed: 0,
      false_positives: 0, wrong_context: 0, already_done: 0, duplicate_reports: 0, unsafe_reports: 0,
      get approval_rate() { return rate(); },
      rejection_rate: 0, failure_rate: 0, false_positive_rate: 0, score: 100,
    }));
    const client = {
      ...fakeClient({ rules: [rule()], history: [], history_revision: "1" }),
      automationQuality: vi.fn(async () => ({ rows, total: rows.length, revision: "1", pending_save: false })),
    };
    const el = await render(client);
    const panel = el.querySelector<HTMLDetailsElement>(".automation-quality")!;
    await act(async () => {
      panel.open = true;
      panel.dispatchEvent(new Event("toggle"));
    });
    expect(panel.querySelectorAll(".automation-quality-row")).toHaveLength(20);
    expect(rate).toHaveBeenCalled();
    rate.mockClear();
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    for (const value of ["n", "nu", "nud", "nudg", "nudge"]) setValue(search, value);
    expect(rate).not.toHaveBeenCalled();
    expect(client.automationQuality).toHaveBeenCalledTimes(1);
    client.automationQuality.mockResolvedValueOnce({
      rows: [{ ...rows[0], name: "updated" }], total: 1, revision: "2", pending_save: false,
    });
    await act(async () => useAutomationStore.setState({ historyRevision: "2" }));
    expect(panel.querySelectorAll(".automation-quality-row")).toHaveLength(1);
    expect(panel.textContent).toContain("updated");
    await click(panel.querySelector(".automation-quality-row button"));
    expect(el.querySelector<HTMLDetailsElement>(".automation-history-disclosure")?.open).toBe(true);
  });

  it("제공자 요청 추적 시 기존 알림 영역에 조회 진행, 실패와 재시도 결과를 전달한다", async () => {
    const id = "01234567-89ab-cdef-0123-456789abcdef";
    let fail!: (error: Error) => void;
    const read = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce({
        history: [], next_before: null, revision: "1", total: 1, matched: 0,
        retention_days: 0, pending_save: false, catalog: [], catalog_next: null,
      });
    const el = await render({
      ...fakeClient({ rules: [], history: [], history_revision: "1", history_total: 1 }),
      automationProviders: async () => ({
        revision: 1, paused: false, providers: [], recent: [{
          at_ms: 1, correlation_id: id, request_id: id, provider_id: "0123456789abcdef",
          fallback: false, attempt: 1, elapsed_ms: 30, outcome: "success",
        }],
      }),
      automationHistoryQuery: read,
    });
    const details = el.querySelector<HTMLDetailsElement>(".automation-providers details")!;
    act(() => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    const trace = details.querySelector<HTMLButtonElement>("li button")!;
    expect(trace.getAttribute("aria-label")).toBe(t("automation.ops.trace") + " · " + id);
    trace.focus();
    expect(document.activeElement).toBe(trace);
    const live = () => [...el.querySelectorAll('[role="status"]')];
    const before = live();
    await click(trace);
    expect(read.mock.calls[0][0].search).toBe(id);
    expect.soft(before.some(node => node.isConnected && node.textContent === t("automation.history.archive.loading"))).toBe(true);
    const pending = live();
    await act(async () => fail(new Error("offline")));
    const panel = el.querySelector<HTMLElement>(".automation-history-disclosure")!;
    const reload = buttonByText(panel, t("automation.history.reload"))!;
    const error = document.getElementById(reload.getAttribute("aria-describedby")!);
    expect.soft(pending.includes(error!)).toBe(true);
    expect(error?.textContent).toBe(t("automation.history.archive.pageFailed"));
    await click(reload);
    expect(read.mock.calls[1][0].search).toBe(id);
    expect(pending.some(node => node.isConnected && node.textContent ===
      t("automation.history.range", { total: 1, n: 0, start: 0, end: 0 }))).toBe(true);
    expect(reload.hasAttribute("aria-describedby")).toBe(false);
  });

  it("실행 기록 1,000건의 첫 페이지에서 스크롤과 새 기록 추가 시 기존 일반 행을 다시 그리지 않는다", async () => {
    const history = Array.from({ length: 50 }, (_, i) => ({
      rule_id: "r", event_id: String(1000 - i), change: "fired" as const, at_ms: 1000 - i,
    }));
    const page = {
      history, next_before: "951", revision: "1", total: 1000, matched: 1000,
      retention_days: 0, pending_save: false, catalog: [], catalog_next: null,
    };
    const latest = { ...history[0], event_id: "1001", at_ms: 1001 };
    const read = vi.fn().mockResolvedValueOnce(page).mockResolvedValue({
      ...page, revision: "2", total: 1001, matched: 1001, next_before: "952",
      history: [latest, ...structuredClone(history.slice(0, -1))],
    });
    const el = await render({
      ...fakeClient({ rules: [], history: [], history_revision: "1", history_total: 1000 }),
      automationHistoryQuery: read,
    });
    const format = spyOnHistoryTime();
    await openHistory(el);
    expect(format).toHaveBeenCalledTimes(50);
    format.mockClear();
    const side = el.querySelector(".automation-side")!;
    act(() => {
      side.scrollTop = 600;
      side.dispatchEvent(new Event("scroll"));
    });
    expect(format).not.toHaveBeenCalled();
    await act(async () => useAutomationStore.setState({ historyRevision: "2" }));
    expect(format.mock.calls.map(([date]) => Number(date))).toContain(latest.at_ms);
    expect(format).toHaveBeenCalledTimes(1);
  });

  it("카운트다운과 내용이 같은 조회는 최근 기록 행의 날짜 서식을 다시 계산하지 않는다", async () => {
    vi.useFakeTimers();
    const list = {
      rules: [rule()],
      history: [{ rule_id: "r-1", change: "fired" as const, session_id: "sess-a", name: "nudge", text: "continue", at_ms: 3_000 }],
    };
    const client = fakeClient(list);
    const el = await render(client);
    await openHistory(el);
    const format = spyOnHistoryTime();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(format).not.toHaveBeenCalled();

    client.automationList.mockResolvedValue(structuredClone(list));
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    expect(format).not.toHaveBeenCalled();
    expect(el.querySelectorAll(".automation-history-row")).toHaveLength(1);
  });

  it("실행 기록 검색어 변경 직후 이전 응답이 와도 최신 검색의 결과만 알린다", async () => {
    const empty = {
      history: [], next_before: null, revision: "1", total: 1, matched: 0,
      retention_days: 0, pending_save: false, catalog: [], catalog_next: null,
    };
    const read = vi.fn().mockResolvedValue(empty);
    const el = await render({
      ...fakeClient({ rules: [], history: [], history_revision: "1" }),
      automationHistoryQuery: read,
    });
    await openHistory(el);
    const panel = el.querySelector<HTMLElement>(".automation-history-disclosure")!;
    const search = panel.querySelector<HTMLInputElement>(".automation-audit-search")!;
    expect(search.getAttribute("aria-label")).toBe(t("automation.history.search"));
    search.focus();
    vi.useFakeTimers();
    let finish!: () => void;
    read.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ...empty, matched: 1, history: [
        { rule_id: "r1", event_id: "old", change: "fired", at_ms: 1, text: "old" },
      ] });
    }));
    setValue(search, "old");
    confirmationKey("Enter");
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ search: "old" }));
    setValue(search, "new");
    await act(async () => { finish(); });
    expect(panel.querySelector(".automation-history-row")).toBeNull();
    const stats = () => panel.querySelector('.automation-history-stats [role="status"]')?.textContent;
    expect(stats()).toBe("");
    expect(panel.querySelector(".automation-empty")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ search: "new" }));
    expect(panel.querySelector(".automation-empty")?.textContent).toBe(t("automation.history.emptyFiltered"));
    expect(stats()).toBe(t("automation.history.range", { total: 1, n: 0, start: 0, end: 0 }));
    expect(document.activeElement).toBe(search);
  });

  it("실행 기록 검색에서 조합 중이 아닌 Enter는 대기 없이 한 번만 조회한다", async () => {
    const read = vi.fn().mockResolvedValue({
      history: [], next_before: null, revision: "1", total: 0, matched: 0,
      retention_days: 0, pending_save: false, catalog: [], catalog_next: null,
    });
    const el = await render({
      ...fakeClient({ rules: [], history: [], history_revision: "1" }),
      automationHistoryQuery: read,
    });
    await openHistory(el);
    const search = el.querySelector<HTMLInputElement>(".automation-audit-search")!;
    search.focus();
    read.mockClear();
    vi.useFakeTimers();
    setValue(search, " 배포 기록 ");
    for (const options of [{ isComposing: true }, { keyCode: 229 }]) {
      expect(confirmationKey("Enter", options)).toBe(false);
    }
    expect(read).not.toHaveBeenCalled();
    expect(confirmationKey("Enter")).toBe(true);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ search: "배포 기록" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(read).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(search);
  });

  it("실행 기록 검색에서 한글 조합 취소와 수정자 조합은 검색어를 유지하고 단독 Escape만 지운다", async () => {
    const el = await render({
      ...fakeClient({ rules: [], history: [], history_revision: "1" }),
      automationHistoryQuery: async () => ({
        history: [], next_before: null, revision: "1", total: 0, matched: 0,
        retention_days: 0, pending_save: false, catalog: [], catalog_next: null,
      }),
    });
    await openHistory(el);
    const search = el.querySelector<HTMLInputElement>(".automation-audit-search")!;
    search.focus();
    setValue(search, "배포 기록");
    for (const options of [{ isComposing: true }, { keyCode: 229 }]) {
      expect(confirmationKey("Escape", options)).toBe(false);
      expect(search.value).toBe("배포 기록");
      expect(document.activeElement).toBe(search);
    }
    for (const modifier of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) {
      expect(confirmationKey("Escape", { [modifier]: true })).toBe(true);
      expect(search.value).toBe("배포 기록");
      expect(document.activeElement).toBe(search);
    }
    expect(confirmationKey("Escape")).toBe(true);
    expect(search.value).toBe("");
    expect(confirmationKey("Escape", { shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(search);
  });

  it.each([true, false])("기록 필터 초기화 후 키보드 초점은 검색 칸이나 상태 선택란에 남는다 (페이지 조회 %s)", async paged => {
    const client = fakeClient({ rules: [], history: [], history_revision: paged ? "1" : undefined });
    const el = await render(paged ? {
      ...client,
      automationHistoryQuery: async () => ({
        history: [], next_before: null, revision: "1", total: 0, matched: 0,
        retention_days: 0, pending_save: false, catalog: [], catalog_next: null,
      }),
    } : client);
    await openHistory(el);
    const panel = el.querySelector<HTMLElement>(".automation-history-disclosure")!;
    const status = panel.querySelector<HTMLSelectElement>(`select[aria-label="${t("automation.history.status")}"]`)!;
    await act(async () => {
      status.value = "failed";
      status.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const reset = buttonByText(panel, t("automation.history.reset"))!;
    reset.focus();
    await click(reset);
    expect(reset.isConnected).toBe(false);
    expect(status.value).toBe("");
    expect(document.activeElement).toBe(paged ? panel.querySelector("input[type=search]") : status);
  });

  it("필터 조회 실패 시 같은 버전의 선택지만 유지하고 다른 버전의 규칙 이름과 결과는 남기지 않는다", async () => {
    const entry = { rule_id: "r1", session_id: "s1", event_id: "one", change: "fired" as const, at_ms: 1, text: "old" };
    const page = {
      history: [entry], next_before: null, revision: "1", total: 1, matched: 1,
      retention_days: 0, pending_save: false, catalog_next: null,
      catalog: [["r1", "첫 규칙", "s1"], ["r2", "둘째 규칙", "s2"]],
    };
    const read = vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce(page).mockRejectedValue(new Error("offline"));
    const el = await render({
      ...fakeClient({ rules: [], history: [entry], history_revision: "1", history_total: 1 }),
      automationHistoryQuery: read,
    });
    await openHistory(el);
    const panel = el.querySelector<HTMLElement>(".automation-history-disclosure")!;
    const rule = panel.querySelector<HTMLSelectElement>(".automation-history-head select")!;
    const target = panel.querySelector<HTMLSelectElement>(`select[aria-label="${t("automation.history.target")}"]`)!;
    const choose = async (field: HTMLSelectElement, value: string) => {
      await act(async () => {
        field.value = value;
        field.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };
    await choose(rule, "r1");
    await choose(target, "s1");
    expect(panel.querySelector(".automation-history-row")).toBeNull();
    expect(rule.value).toBe("r1");
    expect(rule.selectedOptions[0].textContent).toBe("첫 규칙");
    expect(target.value).toBe("s1");
    expect(target.options).toHaveLength(3);
    await act(async () => useAutomationStore.setState({ historyRevision: "2" }));
    expect(rule.textContent).not.toContain("첫 규칙");
    expect(rule.textContent).not.toContain("둘째 규칙");
    expect(target.options).toHaveLength(2);
    expect(rule.value).toBe("r1");
    expect(target.value).toBe("s1");
    expect(panel.querySelector(".automation-history-row")).toBeNull();
  });

  it("페이지 조회 실패 후 같은 위치에서 재시도하고 만료된 위치에서는 이전 페이지로 돌아갈 수 있다", async () => {
    const first = { rule_id: "r", event_id: "first", change: "fired" as const, text: "first", at_ms: 2 };
    const last = { ...first, event_id: "last", text: "last", at_ms: 1 };
    const page = {
      history: [first], next_before: "first", revision: "1", total: 2, matched: 2,
      retention_days: 0, pending_save: false, catalog: [], catalog_next: null,
    };
    const read = vi.fn().mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ...page, history: [last], next_before: null })
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new Error("expired cursor"))
      .mockResolvedValueOnce(page);
    const el = await render({
      ...fakeClient({ rules: [], history: [first], history_revision: "1", history_total: 2 }),
      automationHistoryQuery: read,
    });
    await openHistory(el);
    const panel = el.querySelector<HTMLElement>(".automation-history-disclosure")!;
    const next = buttonByText(panel, t("automation.history.next"));
    const prev = buttonByText(panel, t("automation.history.prev"));
    await click(next);
    expect(panel.querySelector(".automation-empty")).toBeNull();
    expect(panel.querySelector(".automation-history-row")).toBeNull();
    await click(buttonByText(panel, t("automation.history.reload")));
    expect(read.mock.calls[2][0]).toEqual(read.mock.calls[1][0]);
    expect(panel.querySelector("code")?.textContent).toBe("last");
    await click(prev);
    await click(next);
    expect(prev?.getAttribute("aria-disabled")).toBe("false");
    await click(prev);
    expect(panel.querySelector("code")?.textContent).toBe("first");
    expect(read.mock.calls.map(([q]) => q.before)).toEqual([undefined, "first", "first", undefined, "first", undefined]);
  });

  it.each(["fired", "failed"] as const)("같은 시각의 승인과 %s 결과는 목록 정렬을 바꿔도 순서가 유지된다", async change => {
    const common = {
      rule_id: "r", session_id: "s", at_ms: 1000,
      audit: { proposal_id: "proposal", submit: true, trigger: "manual" },
    };
    const history = [
      { ...common, event_id: "result", change, reason_code: change === "failed" ? "write-failed" : null },
      { ...common, event_id: "approval", change: "updated" as const, reason_code: "approved" },
      { ...common, event_id: "request", change: "paused" as const, reason_code: "ai-approval" },
    ];
    const el = await render({
      ...fakeClient({ rules: [], history, history_revision: "1", history_total: 3 }),
      automationHistoryQuery: async query => ({
        history: query.oldest_first ? [...history].reverse() : history,
        revision: "1", total: 3, matched: 3, pending_save: false, next_before: null,
        retention_days: 0, catalog: [], catalog_next: null,
      }),
    });
    await openHistory(el);
    const reason = () => el.querySelectorAll(".automation-history-row")[1].querySelector(".automation-history-reason")?.textContent;
    const original = reason();
    if (change === "fired") expect(original).toBe(t("automation.history.sent"));
    else expect(original).toContain(t("automation.history.failed", { reason: "" }));
    const order = el.querySelector<HTMLSelectElement>(`select[aria-label="${t("automation.history.order")}"]`)!;
    await act(async () => {
      order.value = "asc";
      order.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(el.querySelector(".automation-history-change")?.textContent).toBe(t("automation.history.state.pending"));
    expect(reason()).toBe(original);
  });

  it("승인만 남은 기록은 전송으로 간주하지 않고, 새 결과가 오면 겹치는 페이지에서 조회를 멈춘다", async () => {
    const approval = {
      rule_id: "r", session_id: "s", event_id: "a", at_ms: 5, change: "updated" as const, reason_code: "approved",
      audit: { proposal_id: "proposal", submit: true, trigger: "manual" },
    };
    const proposal = { ...approval, change: "paused" as const, reason_code: "ai-approval", event_id: "p" };
    const sent = { ...approval, change: "fired" as const, reason_code: null, event_id: "f" };
    const read = vi.fn()
      .mockResolvedValueOnce({ history: [approval], next_before: "a", pending_save: false })
      .mockResolvedValueOnce({ history: [proposal], pending_save: false })
      .mockResolvedValueOnce({ history: [sent, approval], next_before: "a", pending_save: false });
    const el = await render({ ...fakeClient({ rules: [], history: [approval] }), automationHistoryPage: read });
    await openHistory(el);
    const panel = el.querySelector(".automation-history-disclosure")!;
    expect(panel.textContent).toContain(t("automation.history.unconfirmed"));
    act(() => useAutomationStore.setState({ history: [sent] }));
    await flush();
    expect(read.mock.calls).toEqual([[undefined], ["a"], [undefined]]);
    expect(panel.querySelectorAll(".automation-history-row")).toHaveLength(3);
    expect(panel.textContent).toContain(t("automation.history.sent"));
    expect(panel.textContent).not.toContain(t("automation.history.unconfirmed"));
  });

  it("구버전 기록에서 선택한 규칙이 사라지면 초기화 전까지 다른 규칙의 기록을 표시하지 않는다", async () => {
    const old = { rule_id: "old", event_id: "a", session_id: "s1", change: "fired", at_ms: 1, text: "first" };
    const fresh = { ...old, rule_id: "new", event_id: "b", at_ms: 2, text: "second" };
    const read = vi.fn()
      .mockResolvedValueOnce({ history: [fresh, old], pending_save: false })
      .mockResolvedValueOnce({ history: [fresh], pending_save: false });
    const el = await render({ ...fakeClient(), automationHistoryPage: read });
    await openHistory(el);
    const panel = el.querySelector<HTMLElement>(".automation-history-disclosure")!;
    const filter = () => panel.querySelector<HTMLSelectElement>(".automation-history-head select");
    await act(async () => {
      filter()!.value = "old";
      filter()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(panel.querySelector("code")?.textContent).toBe("first");
    await click(buttonByText(panel, t("automation.history.reload")));
    expect(panel.querySelector(".automation-history-row")).toBeNull();
    expect(filter()?.value).toBe("old");
    expect(panel.querySelector(".automation-empty")?.textContent).toBe(t("automation.history.emptyFiltered"));
    await click(buttonByText(panel, t("automation.history.reset")));
    expect(panel.querySelector("code")?.textContent).toBe("second");
  });

  it("구버전 기록을 새로 읽어 선택한 대상이 사라져도 필터 표시와 결과가 일치한다", async () => {
    const old = { rule_id: "r", event_id: "old", session_id: "s1", change: "fired", at_ms: 1, text: "first" };
    const fresh = { ...old, event_id: "new", session_id: "s2", at_ms: 2, text: "second" };
    const read = vi.fn()
      .mockResolvedValueOnce({ history: [old], pending_save: false })
      .mockResolvedValueOnce({ history: [fresh], pending_save: false });
    const el = await render({ ...fakeClient(), automationHistoryPage: read });
    await openHistory(el);
    const panel = el.querySelector<HTMLElement>(".automation-history-disclosure")!;
    const target = panel.querySelector<HTMLSelectElement>(`select[aria-label="${t("automation.history.target")}"]`)!;
    await act(async () => {
      target.value = "s1";
      target.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(panel.querySelector("code")?.textContent).toBe("first");
    await click(buttonByText(panel, t("automation.history.reload")));
    expect(target.value).toBe("s1");
    expect(panel.querySelector(".automation-empty")?.textContent).toBe(t("automation.history.emptyFiltered"));
    await click(buttonByText(panel, t("automation.history.reset")));
    expect(target.value).toBe("");
    expect(panel.querySelector("code")?.textContent).toBe("second");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("이력 조회 중과 실패 시 빈 기록 안내를 숨기고 재조회 성공 후에만 표시한다", async () => {
    let fail!: (error: Error) => void;
    const read = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce({ history: [], pending_save: false });
    const el = await render({ ...fakeClient({ rules: [], history: [] }), automationHistoryPage: read });
    await openHistory(el);
    const panel = el.querySelector<HTMLElement>(".automation-history-disclosure")!;
    expect(panel.textContent).toContain(t("automation.history.archive.loading"));
    expect.soft(panel.textContent).not.toContain(t("automation.history.empty"));
    const count = t("automation.history.matches", { n: 0, total: 0 });
    expect.soft(panel.textContent).not.toContain(count);

    await act(async () => fail(new Error("offline")));
    expect(panel.textContent).toContain(t("automation.history.archive.failed"));
    expect.soft(panel.textContent).not.toContain(t("automation.history.empty"));
    expect.soft(panel.textContent).not.toContain(count);

    await click(buttonByText(panel, t("automation.history.reload")));
    expect(read).toHaveBeenCalledTimes(2);
    expect(panel.textContent).toContain(t("automation.history.empty"));
    expect(panel.textContent).toContain(count);
    expect(panel.textContent).not.toContain(t("automation.history.archive.failed"));
  });

  it("이력을 펼칠 때만 페이지를 조회하고, 실패 시 일부 기록을 가린 채 유지한 뒤 재조회한다", async () => {
    const head = { rule_id: "r", event_id: "new", change: "failed" as const, at_ms: 3, detail: "Authorization: Bearer hidden" };
    const older = { ...head, event_id: "old", text: "curl --token hidden", name: "password=hidden" };
    const read = vi.fn()
      .mockResolvedValueOnce({ history: [head], next_before: "new", pending_save: false })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ history: [head, older], pending_save: true });
    const client = { ...fakeClient({ rules: [], history: [head] }), automationHistoryPage: read };
    const el = await render(client);
    expect(read).not.toHaveBeenCalled();
    await openHistory(el);
    expect(read.mock.calls).toEqual([[undefined], ["new"]]);
    const panel = el.querySelector<HTMLElement>(".automation-history-disclosure")!;
    expect(panel.textContent).toContain(t("automation.history.archive.failed"));
    expect(panel.querySelectorAll(".automation-history-row")).toHaveLength(1);
    await click(buttonByText(panel, t("automation.history.reload")));
    expect(panel.textContent).toContain(t("automation.history.archive.pending"));
    expect(panel.querySelectorAll(".automation-history-row")).toHaveLength(2);
    expect(panel.innerHTML).not.toContain("Bearer hidden");
    expect(panel.innerHTML).not.toContain("token hidden");
    expect(panel.innerHTML).not.toContain("password=hidden");
    expect(panel.querySelector("code")?.textContent).toBe("[redacted]");
  });

  it.each([true, false])("기록 필터 초기화는 키보드로 실행할 때만 초점을 돌린다 (검색 지원 %s)", async searchable => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const searchRef = createRef<HTMLInputElement>();
    const statusRef = createRef<HTMLSelectElement>();
    const onReset = vi.fn();
    await act(async () => root?.render(<>
      {searchable && <input type="search" ref={searchRef} />}
      <select ref={statusRef} />
      <HistoryFilterReset label="Reset" searchRef={searchRef} statusRef={statusRef} onReset={onReset}
        focus={field => field?.focus()} />
    </>));
    const reset = container.querySelector("button")!;
    reset.focus();
    act(() => { reset.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
    expect(document.activeElement).toBe(reset);
    await click(reset);
    expect(document.activeElement).toBe(searchable ? searchRef.current : statusRef.current);
    expect(onReset).toHaveBeenCalledTimes(2);
  });

  it("조회 실패 후 같은 데몬과 기록 버전에서만 필터 선택지를 유지한다", () => {
    const client = {};
    const catalog = [["r1", "검토", "s1"]];
    const previous = { revision: "1", catalog, history: ["old"] };
    const failed = failedHistoryQuery({ client, revision: "1" }, previous);
    expect(failed).not.toHaveProperty("history");
    expect(failedHistoryQuery({ client, revision: "2" }, previous).catalog).toBeUndefined();
    expect(historyFilterCatalog(client, "1", failed)).toBe(catalog);
    expect(historyFilterCatalog({}, "1", failed)).toBeUndefined();
    expect(historyFilterCatalog(client, "2", failed)).toBeUndefined();
    expect(historyFilterCatalog(client, undefined, failed)).toBeUndefined();
    const current = historyFilterOptions(new Map([["r1", "검토"]]), new Set(["s1"]), "r1", "s1");
    expect(current.historyRules.get("r1")).toBe("검토");
    expect(current.historyTargets).toEqual(["s1"]);
    const missing = historyFilterOptions(new Map(), new Set(), "r1", "s1");
    expect(missing.historyRules.get("r1")).toBe("r1");
    expect(missing.historyTargets).toEqual(["s1"]);
  });

  it("실패한 페이지에서 다시 조회할 때 위치와 초점을 유지하고 중복 조회를 차단한다", async () => {
    const reset = vi.fn(), refresh = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const show = async (status: "failed" | "loading" | "ready") => {
      const recovery = historyPageRecovery({ status, previous: true, hasPage: status === "ready", reset, refresh });
      await act(async () => root?.render(
        <HistoryPageReload status={status} label="Reload" onReload={recovery.reloadPage} />,
      ));
      return recovery;
    };
    expect((await show("failed")).canGoBack).toBe(true);
    const button = container.querySelector("button")!;
    expect(button.getAttribute("aria-describedby")).toBe(container.querySelector('[role="status"]')?.id);
    button.focus();
    await click(button);
    expect(refresh).toHaveBeenCalledOnce();
    expect(reset).not.toHaveBeenCalled();
    expect((await show("loading")).canGoBack).toBe(false);
    await click(button);
    expect(refresh).toHaveBeenCalledOnce();
    await show("ready");
    expect(document.activeElement).toBe(button);
    expect(button.hasAttribute("aria-describedby")).toBe(false);
    await click(button);
    expect(reset).toHaveBeenCalledOnce();
  });

  it.each(["fired", "failed"])("같은 시각에 기록된 승인과 %s 결과를 제안별로 발생 순서대로 묶는다", change => {
    const common = { at_ms: 1000, audit: { proposal_id: "p" } };
    const approval = { ...common, change: "updated", reason_code: "approved" };
    const other = { ...common, change: "fired", audit: { proposal_id: "other" } };
    const outcome = { ...common, change };
    const entries = [approval, other, outcome];
    expect(proposalTimelines(entries, true).get("p")).toEqual([approval, outcome]);
    expect(proposalTimelines([...entries].reverse(), false).get("p")).toEqual([approval, outcome]);
    expect(entries).toEqual([approval, other, outcome]);
  });

  it("되돌린 실행 기록의 상세 펼침 이름에 일반 변경 대신 되돌림 상태를 포함한다", async () => {
    const el = await render(fakeClient({ rules: [], history: [
      { rule_id: "r", at_ms: 1000, change: "updated", reason_code: "undone" },
    ] }));
    await openHistory(el);
    const summary = el.querySelector(".automation-history-text summary")!;
    const labels = summary.getAttribute("aria-labelledby")!.split(" ")
      .map(id => document.getElementById(id)?.textContent);
    expect(labels).toContain(t("automation.history.state.undone"));
    expect(labels).not.toContain(t("automation.change.updated"));
  });

  it("기록 펼침 이름은 해당 행의 표시 정보만 참조하고 입력과 상세 사유를 읽지 않는다", async () => {
    const el = await render(fakeClient({ rules: [rule()], history: [
      { rule_id: "r-1", session_id: "sess-a", at_ms: 3000, change: "fired", text: "input-only" },
      { rule_id: "old", session_id: "closed", at_ms: 2000, name: "검토", change: "failed", detail: "detail-only" },
      { rule_id: "old", at_ms: 1000, name: "password=hidden", change: "held", text: "hidden" },
    ] }));
    await openHistory(el);
    const rows = el.querySelectorAll(".automation-history-row");
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const summary = row.querySelector("summary")!;
      const ids = summary.getAttribute("aria-labelledby")!.split(" ");
      const labels = ids.map(id => document.getElementById(id));
      expect(labels.every(label => label && row.contains(label))).toBe(true);
      const name = labels.map(label => label!.textContent).join(" ");
      expect(name).toContain(t("automation.history.details"));
      for (const selector of [".automation-history-rule", ".automation-history-change", ".automation-history-time"]) {
        expect(name).toContain(row.querySelector(selector)!.textContent);
      }
      expect(name).not.toMatch(/input-only|detail-only|hidden/);
    }
  });

  it("기록 결과 복사는 선택한 입력의 공백과 줄바꿈을 보존하고 실패 행은 상세 사유를 복사한다", async () => {
    const text = "  변경 검토\n다음 단계  ";
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const client = fakeClient({ rules: [], history: [
      { rule_id: "old", at_ms: 3, change: "fired", name: "검토", text, detail: "추가 설명" },
      { rule_id: "old", at_ms: 2, change: "failed", text: "과거 입력", detail: "연결이 끊겼습니다" },
      { rule_id: "old", at_ms: 1, change: "held", detail: "검토 필요" },
    ] });
    const el = await render(client);
    await openHistory(el);
    const rows = el.querySelectorAll<HTMLElement>(".automation-history-row");
    for (const row of rows) {
      await click(row.querySelector("summary"));
      await click(buttonByText(row, t("automation.history.copy")));
      expect(row.querySelector('[role="status"]')?.textContent).toBe(t("automation.history.copied"));
    }
    expect(writeText.mock.calls).toEqual([[text], ["연결이 끊겼습니다"], ["검토 필요"]]);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().page).toBe("automation");
  });

  it("빈 기록과 가려진 기록은 복사할 수 없고 실패 상세가 가려졌을 때 입력으로 대체하지 않는다", async () => {
    const el = await render(fakeClient({ rules: [], history: [
      { rule_id: "r1", at_ms: 5, change: "fired", text: "  " },
      { rule_id: "r1", at_ms: 4, change: "paused", text: "private", reason_code: "secret-prompt" },
      { rule_id: "r1", at_ms: 3, change: "fired", text: "API_KEY=private" },
      { rule_id: "r1", at_ms: 2, change: "failed", detail: "[redacted]", text: "다른 입력" },
      { rule_id: "r1", at_ms: 1, change: "created" },
    ] }));
    await openHistory(el);
    for (const summary of el.querySelectorAll(".automation-history-text summary")) await click(summary);
    expect(el.querySelectorAll(".automation-history-text[open]")).toHaveLength(5);
    expect(buttonByText(el, t("automation.history.copy"))).toBeUndefined();
    expect(el.querySelector(".automation-history")?.innerHTML).not.toContain("private");
  });

  it("기록 복사 중 중복 요청을 막고 실패 후 같은 버튼으로 다시 복사한다", async () => {
    let fail!: () => void;
    const writeText = vi.fn(() => new Promise<void>((_, reject) => { fail = () => reject(new Error("denied")); }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = await render(fakeClient({ rules: [], history: [
      { rule_id: "r1", at_ms: 1, change: "fired", text: "확인 완료" },
    ] }));
    await openHistory(el);
    await click(el.querySelector(".automation-history-text summary"));
    const button = buttonByText(el, t("automation.history.copy"))!;
    const status = el.querySelector('.automation-history-copy [role="status"]')!;
    button.focus();
    await click(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await click(button);
    expect(writeText).toHaveBeenCalledTimes(1);
    await act(async () => fail());
    expect(status.textContent).toBe(t("automation.history.copyFailed"));
    expect(document.activeElement).toBe(button);
    writeText.mockResolvedValueOnce(undefined);
    await click(button);
    expect(status.textContent).toBe(t("automation.history.copied"));
    expect(writeText).toHaveBeenCalledTimes(2);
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

  it.each([
    ["다음 실행", 2_000, "결과를 정리해 주세요"],
    ["같은 시각과 내용의 기록", 1_000, "변경을 검토해 주세요"],
  ] as const)("AI 실행 기록에 %s이 추가돼도 읽던 지시문의 펼침과 초점을 유지한다", async (_, at, text) => {
    const aiRule = rule({ spec: { ...rule().spec, text: "", writer: { goal: "변경 검토" } } });
    const first = { rule_id: aiRule.rule_id, change: "fired" as const, session_id: "sess-a", at_ms: 1_000, text: "변경을 검토해 주세요" };
    const client = fakeClient({ rules: [aiRule], history: [first] });
    const el = await render(client);
    await openHistory(el);
    const details = () => [...el.querySelectorAll<HTMLDetailsElement>(".automation-history-text")];
    const summary = details()[0].querySelector("summary")!;
    await click(summary);
    summary.focus();
    expect(details()[0].open).toBe(true);
    expect(document.activeElement).toBe(summary);

    client.automationList.mockResolvedValue({ rules: [aiRule], history: [{ ...first, at_ms: at, text }, { ...first }] });
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    expect(details().map((row) => row.open)).toEqual([false, true]);
    expect(document.activeElement).toBe(details()[1].querySelector("summary"));
  });

  it("실행 중 규칙도 종료된 대상은 글자로 남기고 살아 있는 대상만 이동 버튼을 제공한다", async () => {
    useWorkbenchStore.setState(({ panes }) => ({ panes: { ...panes, a: { ...panes.a, phase: "exited" } } }));
    const client = fakeClient({
      rules: [rule({
        spec: { ...rule().spec, target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] } },
        targets: [
          { session_id: "sess-a", phase: "done", fires: 1, reason_code: "session-exited" },
          { session_id: "sess-b", phase: "paused", fires: 1, reason_code: "approval-pending" },
        ],
      })],
      history: [],
    });
    const el = await render(client);
    const rows = [...el.querySelectorAll(".automation-target")];
    expect(rows[0].querySelector("button.automation-target-name")).toBeNull();
    expect(rows[0].querySelector(".automation-target-name")?.tagName).toBe("SPAN");
    expect(rows[1].querySelector("button.automation-target-name")).not.toBeNull();
  });

  it("AI 규칙이 끝나면 카드에서 각 터미널의 종료 사유와 AI의 완료 설명을 확인할 수 있다", async () => {
    const detail = "가져온 파일 12개의 검증이 모두 끝났습니다.";
    const completed = { session_id: "sess-a", phase: "done" as const, fires: 3, reason_code: "ai-done", detail };
    const active = rule({
      spec: { ...rule().spec, target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, text: "", writer: { goal: "파일 검증" } },
      targets: [completed, { session_id: "sess-b", phase: "watching", fires: 1 }],
    });
    const client = fakeClient({ rules: [active], history: [] });
    const el = await render(client);
    const card = el.querySelector<HTMLElement>(".automation-rule")!;
    expect(card.textContent).toContain(detail);

    client.automationList.mockResolvedValue({
      rules: [{
        ...active, status: "ended", ended_reason: "completed",
        targets: [completed, { session_id: "sess-b", phase: "done", fires: 1, reason_code: "session-exited" }],
      }],
      history: [],
    });
    await act(async () => {
      useWorkbenchStore.setState(({ panes }) => ({ panes: { a: panes.a } }));
      await useAutomationStore.getState().refresh(client);
    });
    expect(card.querySelector(".automation-rule-ended")?.textContent).toContain(t("automation.reason.completed"));
    expect(card.querySelector(".automation-target")).toBeNull();
    await click(card.querySelector(".automation-target-results > summary"));
    const rows = card.querySelectorAll(".automation-target");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain(t("automation.reason.ai-done"));
    expect(rows[0].textContent).toContain(detail);
    expect(rows[0].textContent).toContain(t("automation.list.fires", { n: 3 }));
    expect(rows[1].textContent).toContain(t("automation.reason.session-exited"));
    // 탭에서 빠진 대상은 빠지기 직전의 이름으로 남는다(예전에는 "닫힌 터미널"로만 읽혔다).
    expect(rows[1].textContent).toContain(t("terminal.closedName", { name: "zsh-b" }));
    expect(rows[1].querySelector("button:not(.automation-collapse-toggle)")).toBeNull();
    expect(client.automationUpdate).not.toHaveBeenCalled();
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
    expect(el.querySelector(".automation-target-results")).toBeNull();
    expect(buttonByText(el, t("automation.list.resume"))).toBeUndefined();
    expect(buttonByText(el, t("automation.list.edit"))).toBeTruthy();
  });

  it("터미널에서 열면 그 터미널을 보는 규칙을 표시하고 보이게 한다 — 사람이 볼 대상이 있는 규칙이 먼저다", async () => {
    // 경고색 "⟳ 자동" 배지를 눌러도 새 규칙 폼만 그 터미널로 채워졌다 — 멈춘 규칙은 목록에서 찾아야 했다.
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    const titled = (name: string) => ({ ...rule().spec, name });
    const client = fakeClient({ rules: [
      rule({ rule_id: "r-ended", status: "ended", ended_reason: "max-fires", spec: titled("ended"),
        targets: [{ session_id: "sess-a", phase: "done", fires: 3, reason_code: "max-fires" }] }),
      rule({ rule_id: "r-other", spec: { ...titled("other"), target: { kind: "sessions", session_ids: ["sess-b"] } },
        targets: [{ session_id: "sess-b", phase: "held", fires: 0, reason_code: "approval-pending" }] }),
      rule({ rule_id: "r-calm", spec: titled("calm"), targets: [{ session_id: "sess-a", phase: "watching", fires: 1 }] }),
      rule({ rule_id: "r-stuck", spec: { ...titled("stuck"), target: { kind: "all" } }, targets: [
        { session_id: "sess-b", phase: "watching", fires: 0 },
        { session_id: "sess-a", phase: "paused", fires: 2, reason_code: "ai-auth" },
      ] }),
    ], history: [] });
    const titleOf = (card: Element | undefined) => card?.querySelector(".automation-rule-title")?.textContent;
    const current = (el: HTMLElement) => [...el.querySelectorAll(".automation-rule[aria-current]")].map(titleOf);

    const el = await render(client);
    expect(current(el)).toEqual(["stuck"]);
    expect(scroll.mock.contexts.map((card) => titleOf(card as Element))).toEqual(["stuck"]);

    act(() => root?.unmount());
    container?.remove();
    scroll.mockClear();
    useWorkbenchStore.setState({ automationLeafId: null });
    const fromHeader = await render(client);
    expect(current(fromHeader), "열어 준 터미널이 없으면 표시하지 않는다").toEqual([]);
    expect(scroll).not.toHaveBeenCalled();
  });

  it("우선순위를 만들기에 반영하고 잘못된 숫자는 해당 칸에서 거절한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(el.querySelector(".automation-advanced summary"));
    await click(buttonByText(el, t("automation.form.preset.continue")));
    const priority = el.querySelector<HTMLInputElement>("#automation-priority")!;
    setValue(priority, "1.5");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(priority.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(priority);

    setValue(priority, "-2");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.priority).toBe(-2);
  });

  it("기존 규칙의 멈춤 문구에 붙여 넣은 탭을 안내하고 공백으로 고친 뒤 같은 규칙을 저장한다", async () => {
    const saved = rule({ spec: { ...rule().spec, stop_phrase: "Build finished" } });
    const client = fakeClient({ rules: [saved], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const stop = el.querySelector<HTMLInputElement>("#automation-stop")!;
    const submit = el.querySelector('.automation-form button[type="submit"]');
    setValue(stop, "Tests\tpassed");
    await click(submit);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(stop);
    expect(stop.value).toBe("Tests\tpassed");
    expect(stop.getAttribute("aria-invalid")).toBe("true");
    expect(linkedDescriptions(stop).join(" ")).toContain("제어 문자");
    expect(stop.value.slice(stop.selectionStart!, stop.selectionEnd!)).toBe("\t");

    setValue(stop, "Tests passed");
    expect(stop.hasAttribute("aria-invalid")).toBe(false);
    expect(el.querySelector("#automation-form-error")).toBeNull();
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({
      rule_id: saved.rule_id, spec: { stop_phrase: "Tests passed", text: saved.spec.text },
    });
  });

  it("규칙 편집 중 언어를 바꾸면 우선순위 라벨과 연결된 검증 오류를 함께 번역한다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const priority = el.querySelector<HTMLInputElement>("#automation-priority")!;
    setValue(priority, "1.5");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(priority);
    expect(linkedDescriptions(priority)).toContain(t("automation.error.priority"));

    act(() => useI18nStore.setState({ language: "en" }));
    expect(el.querySelector('label[for="automation-priority"]')?.textContent).toBe(t("automation.form.priority"));
    expect(priority.value).toBe("1.5");
    expect(priority.getAttribute("aria-invalid")).toBe("true");
    expect(linkedDescriptions(priority)).toContain(t("automation.error.priority"));
    setValue(priority, "2");
    expect(priority.hasAttribute("aria-invalid")).toBe(false);
    expect(el.querySelector("#automation-form-error")).toBeNull();
  });

  it("편집에서 저장된 우선순위를 읽고 바꾼 값을 저장한다", async () => {
    const saved = rule({ spec: { ...rule().spec, priority: -2 } });
    const client = fakeClient({ rules: [saved], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const priority = el.querySelector<HTMLInputElement>("#automation-priority")!;
    expect(priority.value).toBe("-2");
    setValue(priority, "3");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({ rule_id: saved.rule_id, spec: { priority: 3 } });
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

  it("텍스트 규칙 편집 응답이 다른 규칙이면 수정값을 보존하고 원래 규칙에 다시 저장한다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    client.automationUpdate.mockImplementationOnce(async ({ spec }) => rule({ rule_id: "r-2", spec: spec! }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-name"), "배포 규칙");
    setValue(el.querySelector("#automation-text"), "배포 확인");
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.focus();
    await click(submit);
    expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("배포 규칙");
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("배포 확인");
    const alert = el.querySelector(".automation-form-actions [role=alert]");
    expect(alert?.textContent).toContain(t("automation.provider.invalid_response"));
    expect(linkedDescriptions(submit)).toContain(alert!.textContent);
    expect(submit.disabled).toBe(false);
    await click(submit);
    expect(client.automationUpdate.mock.calls.map(([request]) => request.rule_id)).toEqual(["r-1", "r-1"]);
    expect(client.automationUpdate.mock.calls[1][0].spec).toEqual(client.automationUpdate.mock.calls[0][0].spec);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.saved"));
  });

  it("규칙 편집을 저장하면 저장한 규칙의 상태로 초점을 옮긴다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-name"), "nudge 2");
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.focus();
    await click(submit);

    const status = el.querySelector('[data-rule-status="r-1"]');
    expect(document.activeElement).toBe(status);
    expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("");
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.saved"));
  });

  it.each(["sess-b", "replacement"])("AI 규칙의 재연결 중 제출을 막고 같은 세션만 다시 선택한다 (%s)", async sessionId => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "완료된 작업을 검토해 줘");
    const targets = () => [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
    await click(targets()[1]);
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    const reconnect = (phase: PaneMeta["phase"], reconnecting: boolean, id = "sess-b") => {
      act(() => useWorkbenchStore.setState(({ panes }) => ({
        panes: { ...panes, b: pane("b", { phase, reconnecting, sessionId: id }) },
      })));
    };
    reconnect("failed", true);
    expect(submit.disabled).toBe(true);
    expect(targets().map(target => target.checked)).toEqual([true, true]);
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.form.target.reconnecting"));
    await act(async () => { submit.form!.requestSubmit(); });
    expect(client.automationCreate).not.toHaveBeenCalled();
    reconnect("replaying", true);
    expect(submit.disabled).toBe(true);
    reconnect("live", false, sessionId);
    const restored = sessionId === "sess-b";
    expect(targets().map(target => target.checked)).toEqual([true, restored]);
    expect(submit.disabled).toBe(false);
    await click(submit);
    expect(client.automationCreate.mock.calls[0][0].spec.target).toEqual({ kind: "sessions", session_ids: restored ? ["sess-a", "sess-b"] : ["sess-a"] });
  });

  it("새 AI 규칙 작성 중 끝난 대상도 남은 대상으로 만들기 전에 알리고 화면을 다시 열어도 유지한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "완료된 작업을 검토해 줘");
    const targets = () => [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
    await click(targets()[1]);
    expect(targets().map(target => target.checked)).toEqual([true, true]);

    act(() => useWorkbenchStore.setState({
      panes: { ...useWorkbenchStore.getState().panes, b: pane("b", { phase: "exited" }) },
    }));
    const hint = () => [...el.querySelectorAll(".automation-hint")]
      .find(item => item.textContent === t("automation.form.target.ended", { n: 1 }));
    expect(targets().map(target => target.checked)).toEqual([true]);
    expect(hint()).toBeTruthy();

    leave();
    el = await render(client);
    expect(hint()).toBeTruthy();
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec.target).toEqual({ kind: "sessions", session_ids: ["sess-a"] });
  });

  it("고치는 규칙의 터미널이 끝났으면 선택에서 뺀 개수를 알린다 — 모든 터미널이면 알리지 않는다", async () => {
    // 데몬 재시작 뒤처럼 터미널이 모두 끝난 규칙을 열면 선택이 말없이 비고 저장만 거절됐다.
    const ended = rule({
      rule_id: "r-old",
      status: "ended",
      ended_reason: "sessions-exited",
      spec: { ...rule().spec, name: "old", target: { kind: "sessions", session_ids: ["sess-a", "sess-gone-1", "sess-gone-2"] } },
      targets: [],
    });
    const el = await render(fakeClient({ rules: [ended, rule()], history: [] }));
    const card = (name: string) => [...el.querySelectorAll<HTMLElement>(".automation-rule")]
      .find((item) => item.querySelector(".automation-rule-title")?.textContent === name);
    const hint = () => [...el.querySelectorAll(".automation-hint")]
      .find((item) => item.textContent === t("automation.form.target.ended", { n: 2 }));
    expect(hint()).toBeUndefined();

    await click(buttonByText(card("old")!, t("automation.list.edit")));
    expect(hint(), "살아 있는 sess-a는 남고 끝난 두 개만 센다").toBeTruthy();
    await click(el.querySelector('input[name="automation-target"][value="all"]'));
    expect(hint()).toBeUndefined();
    await click(el.querySelector('input[name="automation-target"][value="sessions"]'));
    expect(hint()).toBeTruthy();

    await click(buttonByText(card("nudge")!, t("automation.list.edit")));
    expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("nudge");
    expect(hint(), "대상이 모두 살아 있는 규칙").toBeUndefined();
  });

  it("복사해서 만들기도 끝난 터미널을 말없이 빼지 않고 센다 — 화면을 다시 열어도 남고, 만들거나 취소하면 지운다", async () => {
    // 데몬 재시작은 터미널을 고른 규칙을 끝낸다. 다시 만드는 길이 "복사해서 만들기"인데 끝난 터미널이 말없이 빠졌다.
    const ended = rule({
      rule_id: "r-old",
      status: "ended",
      ended_reason: "daemon-restart",
      spec: { ...rule().spec, name: "old", target: { kind: "sessions", session_ids: ["sess-a", "sess-gone-1", "sess-gone-2"] } },
      targets: [],
    });
    const client = fakeClient({ rules: [ended], history: [] });
    let el = await render(client);
    const hint = () => [...el.querySelectorAll(".automation-hint")]
      .find((item) => item.textContent === t("automation.form.target.ended", { n: 2 }));

    await click(buttonByText(el, t("automation.list.copy")));
    expect(el.querySelector("#automation-form-title")?.textContent).toBe(t("automation.form.new"));
    expect(hint(), "살아 있는 sess-a는 남고 끝난 두 개만 센다").toBeTruthy();
    expect([...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")].map((box) => box.checked)).toEqual([true, false]);
    // 다른 화면에 갔다 와도 초안과 함께 안내가 남는다.
    leave();
    el = await render(client);
    expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("old");
    expect(hint(), "다시 연 화면").toBeTruthy();
    await click(buttonByText(el, t("automation.form.cancel")));
    expect(hint()).toBeUndefined();

    await click(buttonByText(el, t("automation.list.copy")));
    expect(hint()).toBeTruthy();
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec.target).toEqual({ kind: "sessions", session_ids: ["sess-a"] });
    expect(hint(), "만든 뒤의 빈 폼").toBeUndefined();
  });

  it.each(["카드", "최근 기록"])("같은 규칙의 편집기로 돌아가면 수정 중인 내용을 이어 쓴다 (%s)", async entry => {
    const saved = rule({ spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } } });
    const client = fakeClient({
      rules: [saved], history: [{ rule_id: saved.rule_id, change: "fired", at_ms: 3000 }],
    }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-goal"), "새 목표");
    setValue(el.querySelector("#automation-name"), "고친 이름");
    if (entry === "최근 기록") {
      await openHistory(el);
      await click(el.querySelector("button.automation-history-rule"));
    } else {
      await click(buttonByText(el, t("automation.list.edit")));
    }

    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("새 목표");
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await click(buttonByText(el, t("automation.form.save")));
    expect(client.automationUpdate.mock.calls).toEqual([[{
      rule_id: saved.rule_id, spec: expect.objectContaining({ name: "고친 이름", writer: { goal: "새 목표" } }),
    }]]);
  });

  it("같은 규칙의 AI 연결을 고칠 때 작성 중인 전송 방식과 내용을 보존한다", async () => {
    const saved = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } },
      targets: [{ session_id: "sess-a", phase: "paused", fires: 1, reason_code: "ai-auth" }],
    });
    const client = fakeClient({ rules: [saved], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: true });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    await click(el.querySelector('input[name="automation-text-mode"][value="same"]'));
    setValue(el.querySelector("#automation-text"), "사용자가 작성한 지시");
    await click(buttonByText(el, t("automation.list.fixConnection")));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("사용자가 작성한 지시");
    expect(document.activeElement?.id).toBe("automation-ai-key");

    setValue(el.querySelector("#automation-ai-key"), "new-test-key");
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await click(buttonByText(el, t("automation.form.save")));
    expect(client.automationUpdate.mock.calls).toEqual([[{
      rule_id: saved.rule_id, spec: expect.objectContaining({ text: "사용자가 작성한 지시", writer: null }),
    }]]);
  });

  it.each([
    { kind: "every", interval_ms: 10_625 },
    { kind: "idle", quiet_ms: 30_125 },
  ] as const)("AI 규칙 이름만 바꾸면 $kind 조건의 밀리초를 보존한다", async (trigger) => {
    const source = rule();
    source.spec = { ...source.spec, trigger, text: "", writer: { goal: "편집 결과 검토" } };
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-name"), "검토 규칙");
    await click(buttonByText(el, t("automation.form.save")));

    expect(client.automationUpdate).toHaveBeenCalledWith({
      rule_id: source.rule_id,
      spec: expect.objectContaining({ name: "검토 규칙", trigger, writer: source.spec.writer }),
    });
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

  it.each(["ko", "en"] as const)("AI 규칙 편집 충돌은 폴링 전에도 감지하고 초안을 지우지 않는다 (%s)", async language => {
    useI18nStore.setState({ language });
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } } });
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-goal"), "내 수정");
    leave();
    el = await render(client);
    const save = el.querySelector('.automation-form button[type="submit"]');
    // 시각이 같아도 설정이 달라졌으면 이전 편집본으로 덮지 않는다.
    const changed = { ...source, spec: { ...source.spec, name: "다른 탭" } };
    client.automationList.mockResolvedValue({ rules: [changed], history: [] });
    await click(save);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(el.querySelector(".automation-form-actions [role=alert]")?.textContent).toBe(t("automation.form.editConflict"));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("내 수정");

    client.automationList.mockRejectedValueOnce(new Error("offline"));
    await click(save);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(el.querySelector(".automation-form-actions [role=alert]")?.textContent).toBe(t("automation.form.editCheckFailed"));
    // 실행 상태나 갱신 시각만 달라진 경우에는 정상 저장한다.
    client.automationList.mockResolvedValue({ rules: [{ ...source, status: "paused", updated_at_ms: 2 }], history: [] });
    await click(save);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate.mock.calls[0][0].spec?.writer?.goal).toBe("내 수정");
  });

  it("같은 텍스트 규칙을 다시 입력하면 생성하지 않고 기존 규칙으로 이동한다", async () => {
    const source = rule({ spec: { ...rule().spec, name: "", agents: [], trigger: { kind: "agent_done" } } });
    const client = fakeClient({ rules: [source], history: [] });
    const el = await render(client);
    setValue(el.querySelector("#automation-text"), source.spec.text);
    const submit = buttonByText(el, t("automation.form.showExisting"));
    expect(submit).toBeTruthy();
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(el.querySelector("[data-rule-status]"));
    expect(el.querySelectorAll(".automation-rule")).toHaveLength(1);
  });

  it("텍스트 규칙도 다른 탭의 최신 편집을 덮지 않고 현재 입력으로 다시 시도할 수 있다", async () => {
    const source = rule();
    const client = fakeClient({ rules: [source], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-text"), "내가 고친 지시");
    const changed = { ...source, spec: { ...source.spec, text: "다른 탭에서 저장한 지시" } };
    client.automationList.mockResolvedValue({ rules: [changed], history: [] });
    await click(buttonByText(el, t("automation.form.save")));
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(el.querySelector(".automation-form-actions [role=alert]")?.textContent).toBe(t("automation.form.editConflict"));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("내가 고친 지시");
    expect(useAutomationStore.getState().rules[0].spec.text).toBe("다른 탭에서 저장한 지시");

    client.automationList.mockResolvedValue({ rules: [source], history: [] });
    await click(buttonByText(el, t("automation.form.save")));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate.mock.calls[0][0].spec?.text).toBe("내가 고친 지시");
  });

  it.each([false, true])("AI 규칙이 메모리에만 반영되면 같은 수정본만 다시 저장한다 (다른 편집 %s)", async changed => {
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } } });
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationUpdate.mockImplementationOnce(async ({ spec }) => {
      // 데몬은 비어 있는 선택 필드를 생략하고 요청과 다른 순서로 필드를 반환할 수 있다.
      const { writer, ...rest } = spec!;
      const applied: AutomationRule["spec"] = JSON.parse(JSON.stringify(
        { writer, ...rest }, (_, value) => value === null ? undefined : value,
      ));
      if (changed) applied.writer!.goal = "다른 탭의 수정";
      client.automationList.mockResolvedValue({ rules: [{ ...source, spec: applied }], history: [] });
      throw new RpcClientError("BUSY", "disk full", false, { reason_code: "automation_applied_not_persisted" });
    });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal, "배포 전 검토");
    const save = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(save);
    expect(el.querySelector("#automation-form-error")?.textContent).toContain(
      t("automation.error.appliedNotPersisted", { message: "disk full" }));
    expect(goal.value).toBe("배포 전 검토");
    expect(save.disabled).toBe(false);
    await click(save);
    if (changed) {
      expect(client.automationUpdate).toHaveBeenCalledTimes(1);
      expect(el.querySelector("#automation-form-error")?.textContent).toContain(t("automation.form.editConflict"));
    } else {
      expect(client.automationUpdate).toHaveBeenCalledTimes(2);
      expect(client.automationUpdate.mock.calls[1]).toEqual(client.automationUpdate.mock.calls[0]);
      expect(el.querySelector("#automation-form-error")).toBeNull();
    }
  });

  it.each(["success", "timeout"] as const)("새 연결에서 저장에 실패한 AI 목표는 이전 편집 응답 뒤에도 재시도할 수 있다 (%s)", async outcome => {
    const ai = { base_url: "http://localhost/v1", model: "local", has_key: false };
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } } });
    const goal = "배포 전 변경 사항 검토";
    const saved = { ...source, spec: { ...source.spec, writer: { goal } } };
    const previous = fakeClient({ rules: [source], history: [] }, ai);
    let finish!: () => void;
    previous.automationUpdate.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "success" ? resolve(saved) : reject(new Error("timeout"));
    }));
    const first = await render(previous);
    await click(buttonByText(first, t("automation.list.edit")));
    setValue(first.querySelector("#automation-goal"), goal);
    await click(first.querySelector('.automation-form button[type="submit"]'));
    expect(previous.automationUpdate).toHaveBeenCalledTimes(1);
    leave();

    const current = fakeClient({ rules: [source], history: [] }, ai);
    current.automationUpdate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later")).mockResolvedValueOnce(saved);
    const el = await render(current);
    const save = () => el.querySelector('.automation-form button[type="submit"]');
    const failure = () => el.querySelector(".automation-form-actions [role=alert]")?.textContent;
    await click(save());
    expect(failure()).toContain("try later");
    previous.automationList.mockClear();

    await act(async () => finish());
    await flush();
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe(goal);
    expect(failure()).toContain("try later");
    expect(previous.automationList).not.toHaveBeenCalled();
    expect(current.automationUpdate).toHaveBeenCalledTimes(1);
    await click(save());
    expect(current.automationUpdate).toHaveBeenCalledTimes(2);
    expect(current.automationUpdate.mock.calls[1][0]).toMatchObject({ rule_id: source.rule_id, spec: { writer: { goal } } });
    expect(useAutomationStore.getState().draft).toBeNull();
  });

  it.each([
    ["success", "input"], ["failure", "input"], ["success", "range"], ["failure", "range"],
    ["success", "input+range"], ["failure", "input+range"],
  ] as const)("저장 중 화면을 다시 열어 고친 AI 목표는 이전 저장이 끝난 뒤 제출한다 (%s, %s)", async (outcome, edit) => {
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } } });
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "success" ? resolve(source) : reject(new Error("offline"));
    }));
    let el = await render(client);
    const submit = () => el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-goal"), "첫 저장");
    await click(submit());
    leave();
    el = await render(client);
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    expect(submit().disabled).toBe(true);
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.form.saving"));
    if (edit === "input") {
      setValue(goal, "최종 수정");
      await act(async () => {
        submit().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
    } else {
      if (edit === "input+range") setValue(goal, "중간 수정");
      goal.setRangeText("최종 수정", 0, goal.value.length);
      expect(goal.value).toBe("최종 수정");
    }
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await flush();
    expect(goal.value).toBe("최종 수정");
    expect(useAutomationStore.getState().draft?.goal).toBe("최종 수정");
    expect(submit().disabled).toBe(false);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await click(submit());
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
    expect(client.automationUpdate.mock.calls[1][0].spec?.writer?.goal).toBe("최종 수정");
  });

  it.each(["ended", "active"] as const)("AI 규칙 편집에서 저장이 재시작을 뜻하면 누르기 전에 알린다 (편집 시작 상태 %s)", async (status) => {
    const source = rule({ status, spec: { ...rule().spec, text: "", writer: { goal: "변경 사항 검토" } } });
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-name"), "검토 규칙");
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    if (status === "active") {
      expect(submit.textContent).toBe(t("automation.form.save"));
      client.automationList.mockResolvedValue({ rules: [{ ...source, status: "ended", ended_reason: "completed" }], history: [] });
      await act(async () => { await useAutomationStore.getState().refresh(client); });
    }
    expect(submit.textContent).toBe("저장하고 다시 시작");
    const hint = document.getElementById(submit.getAttribute("aria-describedby")?.split(" ")[0] ?? "");
    expect(hint?.textContent).toContain("횟수가 초기화");
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await click(submit);
    expect(client.automationUpdate.mock.calls).toEqual([[
      { rule_id: source.rule_id, spec: expect.objectContaining({ name: "검토 규칙", writer: source.spec.writer }) },
    ]]);
    expect(useWorkbenchStore.getState().toast).toBe("규칙을 저장했습니다. 자동 입력이 실행 중입니다.");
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

  it("한 번 예약을 저장하면 새 예약의 상태로 초점을 옮긴다", async () => {
    const client = fakeClient();
    client.scheduleList.mockResolvedValue([{
      schedule_id: "sch-1", session_id: "sess-a", command: "cargo test",
      fire_at_ms: Date.now() + 30 * 60_000, status: "pending", attempts: 0, created_at_ms: Date.now(),
    }]);
    const el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    setValue(el.querySelector("#automation-text"), "cargo test");
    await click(buttonByText(el, t("schedule.quick.30m")));
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.focus();
    await click(submit);

    const status = el.querySelector(".automation-once-status");
    expect(status?.getAttribute("data-schedule-status")).toBe("sch-1");
    expect(document.activeElement).toBe(status);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("");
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

    // 이미 예약된 터미널만 보이도록 검색해도 재시도는 실패한 대상에만 간다.
    setValue(el.querySelector('input[type="search"]'), "claude");
    expect(el.querySelector(".automation-form [role=status]")?.textContent)
      .toContain(t("automation.form.target.hiddenSelected", { n: 1 }));
    expect(submit?.textContent).toBe(t("automation.once.retry"));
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

  it.each([
    new RpcClientError("DAEMON_UNAVAILABLE", "timeout", true),
    new RpcClientError("BUSY", "rpc timed out", true),
  ])("응답이 끊긴 터미널은 결과 확인 대상으로 남기고 명시적으로 실패한 터미널만 재시도한다 (%s)", async (lostReply) => {
    const client = fakeClient();
    client.scheduleCreate
      .mockRejectedValueOnce(lostReply)
      .mockRejectedValueOnce(new RpcClientError("BUSY", "try later", true));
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
      .toContain(t("automation.once.unknown", { terminal: "claude", message: lostReply.message }));
    expect([...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")].map((box) => box.checked))
      .toEqual([false, false]);
    expect((submit as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(["ko", "en"] as const)("예약 응답 유실 뒤 목록 조회도 실패하면 예약을 재전송하지 않고 목록만 다시 확인한다 (%s)", async (language) => {
    useI18nStore.setState({ language });
    const client = fakeClient();
    client.scheduleCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "rpc timed out", true));
    const el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    setValue(el.querySelector("#automation-text"), "cargo test");
    let failLookup!: (reason: Error) => void;
    client.scheduleList.mockImplementationOnce(() => new Promise((_resolve, reject) => { failLookup = reject; }));
    await click(el.querySelector('button[type="submit"]'));

    expect(el.querySelector(".automation-once-outcomes")?.textContent)
      .toContain(t("automation.once.unknown", { terminal: "claude", message: "rpc timed out" }));
    const list = el.querySelector<HTMLElement>(".automation-side")!;
    expect(list.textContent).not.toContain(t("automation.once.empty"));
    expect(list.textContent).toContain(t("automation.once.loading"));
    await act(async () => { failLookup(new Error("connection lost")); });
    expect(list.textContent).not.toContain(t("automation.once.empty"));
    expect(list.querySelector("[role=alert]")?.textContent).toContain(t("schedule.error.list"));

    const [params] = client.scheduleCreate.mock.calls[0];
    client.scheduleList.mockResolvedValue([{
      ...params, schedule_id: "sch-1", status: "pending", attempts: 0, created_at_ms: Date.now(),
    }]);
    await click(buttonByText(list, t("schedule.list.retry")));
    expect(list.querySelector(".automation-once-command")?.textContent).toBe("cargo test");
    expect(list.querySelector("[role=alert]")).toBeNull();
    expect(client.scheduleCreate).toHaveBeenCalledTimes(1);
  });

  it("예약 재조회 응답에 null 항목이 있으면 기존 예약과 재시도를 유지하고 정상 빈 목록으로 복구한다", async () => {
    const client = fakeClient();
    client.scheduleList.mockResolvedValueOnce([{
      schedule_id: "sch-1", session_id: "sess-a", command: "cargo test", status: "pending",
      fire_at_ms: Date.now() + 60000, created_at_ms: Date.now(), attempts: 0,
    }]).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([null] as unknown as ScheduledCommand[])
      .mockResolvedValueOnce([]);
    const el = await render(client);
    const list = el.querySelector<HTMLElement>(".automation-side")!;
    await act(async () => { await useScheduleStore.getState().refresh(client); });
    await click(buttonByText(list, t("schedule.list.retry")));
    expect(list.querySelector(".automation-once-command")?.textContent).toBe("cargo test");
    expect(list.querySelector('[role="alert"]')?.textContent).toContain(t("schedule.error.list"));
    expect(list.textContent).not.toContain(t("automation.once.empty"));
    await click(buttonByText(list, t("schedule.list.retry")));
    expect(list.textContent).toContain(t("automation.once.empty"));
    expect(list.querySelector(".automation-once-command")).toBeNull();
    expect(buttonByText(list, t("schedule.list.retry"))).toBeUndefined();
  });

  it("첫 예약 목록 조회 실패 후 재시도 중에는 진행을 알리고 중복 조회를 막는다", async () => {
    const client = fakeClient();
    let finish!: (items: ScheduledCommand[]) => void;
    client.scheduleList.mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = await render(client);
    const list = el.querySelector<HTMLElement>(".automation-side")!;
    const retry = buttonByText(list, t("schedule.list.retry"))!;
    expect(retry.closest('[role="alert"]')?.textContent).toContain(t("schedule.error.list"));
    await click(retry);
    await click(retry);
    expect(client.scheduleList).toHaveBeenCalledTimes(2);
    expect(retry.closest('[role="status"]')?.textContent).toContain(t("automation.once.loading"));
    await act(async () => { finish([]); });
    expect(list.textContent).toContain(t("automation.once.empty"));
    expect(list.textContent).not.toContain(t("schedule.error.list"));
  });

  it("첫 예약 목록 응답이 와야 대기 중인 예약이 없다고 안내한다", async () => {
    const client = fakeClient();
    let finish!: (items: ScheduledCommand[]) => void;
    client.scheduleList.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = await render(client);
    const list = el.querySelector(".automation-side")!;
    expect(list.textContent).not.toContain(t("automation.once.empty"));
    const status = Array.from(list.querySelectorAll("h2"))
      .find(heading => heading.textContent === t("automation.once.title"))?.nextElementSibling;
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.textContent).toContain(t("automation.once.loading"));
    await act(async () => { finish([]); });
    expect(list.textContent).toContain(t("automation.once.empty"));
  });

  it.each(["once", "regular"])("저장 응답 대기 중 진행 안내를 유지하고 연속 제출을 막는다 (%s)", async mode => {
    const client = fakeClient();
    let finish!: () => void;
    if (mode === "once") {
      client.scheduleCreate.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ schedule_id: "scheduled" });
      }));
    } else {
      client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
        finish = () => resolve(rule({ spec, targets: [] }));
      }));
    }
    const el = await render(client);
    if (mode === "once") {
      await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
      await click(buttonByText(el, t("schedule.quick.30m")));
    }
    const form = el.querySelector<HTMLFormElement>(".automation-form")!;
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const text = form.querySelector("#automation-text");
    setValue(text, "빌드 확인");
    const status = form.querySelector('#automation-submit-notice[role="status"]');
    submit.focus();
    await act(async () => { submit.click(); submit.click(); form.requestSubmit(); });
    await flush();
    if (mode === "regular") setValue(text, "수정한 내용");
    await click(submit);
    expect(mode === "once" ? client.scheduleCreate : client.automationCreate).toHaveBeenCalledTimes(1);
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(form.querySelector('#automation-submit-notice[role="status"]')?.textContent).toBe(t("automation.form.processing"));
    expect(form.querySelector("#automation-submit-notice")).toBe(status);
    expect(linkedDescriptions(submit)).toContain(t("automation.form.processing"));
    await act(async () => finish());
    expect(status?.textContent).not.toBe(t("automation.form.processing"));
    expect(submit.hasAttribute("aria-disabled")).toBe(false);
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

  it("Esc는 초점이 있는 실행 기록 상세만 닫고 그 행으로 돌아간다", async () => {
    const client = fakeClient({ rules: [], history: [
      { rule_id: "a", change: "fired", text: "first", at_ms: 2 },
      { rule_id: "b", change: "failed", detail: "second", at_ms: 1 },
    ] });
    const el = await render(client);
    await openHistory(el);
    const [first, second] = el.querySelectorAll<HTMLDetailsElement>(".automation-history-text");
    await click(first.querySelector("summary"));
    const summary = second.querySelector("summary")!;
    await click(summary);
    const copy = second.querySelector<HTMLButtonElement>(".automation-history-copy button")!;
    copy.focus();
    const escape = (options: KeyboardEventInit = {}) => {
      const key = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...options });
      act(() => { document.activeElement!.dispatchEvent(key); });
      return key;
    };
    escape({ isComposing: true });
    expect(second.open).toBe(true);
    expect(escape().defaultPrevented).toBe(true);
    expect(second.open).toBe(false);
    expect(first.open).toBe(true);
    expect(document.activeElement).toBe(summary);
    escape({ repeat: true });
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(client.automationUpdate).not.toHaveBeenCalled();
    escape();
    expect(useWorkbenchStore.getState().page).toBe("terminal");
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

  it.each(["edit", "copy", "ai"] as const)("%s로 새 작업을 시작하면 이전 초안 복원 버튼으로 덮어쓸 수 없다", async mode => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    setValue(el.querySelector("#automation-text"), "이전 작업");
    await click(buttonByText(el, t("automation.form.cancel")));
    const restore = () => buttonByText(el, t("automation.form.restoreDraft"));
    expect(restore()).toBeTruthy();

    if (mode === "ai") {
      await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
      expect(useAutomationStore.getState().draft?.textMode).toBe("ai");
    } else {
      const card = el.querySelector<HTMLElement>(".automation-rule")!;
      await click(buttonByText(card, t(mode === "edit" ? "automation.list.edit" : "automation.list.copy")));
      expect(useAutomationStore.getState().draft?.text).toBe("continue");
    }
    expect(restore()).toBeUndefined();
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["배포 결과 검토", "최종 결과 검토"])("AI 생성 실패 후 초안을 취소하고 복원하면 마지막 목표와 고급 설정을 유지해 재시도할 수 있다 (%s)", async finalGoal => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    const advanced = el.querySelector<HTMLDetailsElement>(".automation-advanced")!;
    await click(advanced.querySelector("summary"));
    expect(advanced.open).toBe(true);
    setValue(el.querySelector("#automation-name"), "배포 검토");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(el.querySelector(".automation-creation-failure")?.textContent).toContain("try later");
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    if (finalGoal !== goal.value) goal.setRangeText(finalGoal, 0, goal.value.length);
    await click(buttonByText(el, t("automation.form.cancel")));
    await click(buttonByText(el, t("automation.form.restoreDraft")));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe(finalGoal);
    expect(el.querySelector<HTMLDetailsElement>(".automation-advanced")?.open).toBe(true);
    const name = el.querySelector<HTMLInputElement>("#automation-name")!;
    expect(name.value).toBe("배포 검토");
    setValue(name, "배포 검토 수정");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1][0].spec).toMatchObject({
      name: "배포 검토 수정", writer: { goal: finalGoal },
    });
  });

  it("취소한 초안은 복원할 수 있고 새 입력을 시작하면 삭제본을 폐기한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(el.querySelector(".automation-advanced summary"));
    setValue(el.querySelector("#automation-priority"), "-2");
    setValue(el.querySelector("#automation-text"), "긴 작업 초안");
    await click(buttonByText(el, t("automation.form.cancel")));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("");
    const restore = () => buttonByText(el, t("automation.form.restoreDraft"));
    expect(restore()).toBeTruthy();

    await click(restore());
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("긴 작업 초안");
    expect(el.querySelector<HTMLInputElement>("#automation-priority")?.value).toBe("-2");
    expect(useAutomationStore.getState().draft).toMatchObject({ text: "긴 작업 초안", priority: "-2" });
    expect(restore()).toBeUndefined();

    await click(buttonByText(el, t("automation.form.cancel")));
    setValue(el.querySelector("#automation-text"), "새 초안");
    expect(restore()).toBeUndefined();
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("새 초안");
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

  it("손대지 않은 폼과 다 만든 규칙은 초안으로 남지 않는다", async () => {
    const client = fakeClient();
    let el = await render(client);
    leave();
    expect(useAutomationStore.getState().draft).toBeNull();

    el = await render(client);
    await click(el.querySelector('input[name="automation-trigger"][value="every"]'));
    leave();
    expect(useAutomationStore.getState().draft).toMatchObject({ trigger: "every" });

    el = await render(client);
    setValue(el.querySelector("#automation-text"), "continue");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    leave();
    expect(useAutomationStore.getState().draft).toBeNull();
  });

  it("복구 직후 빈 캐시에서 제출해도 최신 목록에 같은 멈춘 AI 규칙이 있으면 만들거나 재개하지 않는다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "결과 검토");
    const saved = rule({ status: "paused", spec: specFromForm(useAutomationStore.getState().draft!) });
    client.automationList.mockResolvedValue({ rules: [saved], history: [] });
    const submit = el.querySelector('button[type="submit"]')!;
    await click(submit);
    expect(submit.textContent).toBe(t("automation.form.showExisting"));
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.form.existingPaused"));
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(useAutomationStore.getState().draft?.goal).toBe("결과 검토");
    setValue(el.querySelector("#automation-name"), "별도 검토");
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.name).toBe("별도 검토");
  });

  it("생성 실패 후 표시된 AI 목표가 바뀌면 이전 목표로 재시도하지 않고 수정한 목표를 검증한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const submit = el.querySelector('button[type="submit"]')!;
    setValue(goal, "첫 목표");
    await click(submit);
    const failed = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    const tooLong = "가".repeat(1334);
    goal.setRangeText(tooLong, 0, goal.value.length);
    await click(buttonByText(failed, t("automation.form.retryCreate")));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(goal);
    expect(goal.value).toBe(tooLong);
    expect(el.querySelector("#automation-form-error")?.textContent).toContain(t("automation.form.goalChanged"));
    expect(goal.getAttribute("aria-errormessage")).toBe("automation-goal-error");
    expect(el.querySelector(".automation-creation-failure")).toBeNull();
    setValue(goal, "수정한 목표");
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1][0].spec.writer?.goal).toBe("수정한 목표");
  });

  it.each(["success", "failure"])("AI 생성 전 조회 취소를 알리고 연속 제출과 늦은 응답을 차단한다 (%s)", async outcome => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = "첫 목표\n검토 내용 유지";
    setValue(el.querySelector("#automation-goal"), goal);
    let finish!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "success" ? resolve({ rules: [], history: [] }) : reject(new Error("late error"));
    }));
    const reads = client.automationList.mock.calls.length;
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await act(async () => { submit.click(); submit.click(); });
    await flush();
    expect(client.automationList).toHaveBeenCalledTimes(reads + 1);
    const status = el.querySelector('#automation-submit-notice[role="status"]')!;
    expect(status.textContent).toBe(t("automation.form.creating"));
    await click(buttonByText(el, t("automation.form.cancel")));
    expect(el.querySelector("#automation-submit-notice")).toBe(status);
    expect(status.textContent).toBe(t("automation.form.createCancelled"));
    await click(buttonByText(el, t("automation.form.restoreDraft")));
    expect(submit.getAttribute("aria-disabled")).not.toBe("true");
    expect(submit.disabled).toBe(false);
    await act(async () => finish());
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe(goal);
    expect(el.textContent).not.toContain("late error");
    expect(el.textContent).not.toContain(t("automation.form.createCancelled"));
  });

  it("AI 생성 전 조회 중 화면을 다시 열고 취소하면 복원한 초안을 바로 제출할 수 있다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 전 검토");
    let finish!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ rules: [], history: [] });
    }));
    const submit = () => el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit());
    expect(client.automationCreate).not.toHaveBeenCalled();
    leave();
    el = await render(client);
    expect(submit().disabled).toBe(true);
    expect(buttonByText(el, t("automation.form.clearDraft"))).toBeUndefined();
    await click(buttonByText(el, t("automation.form.cancel")));
    await click(buttonByText(el, t("automation.form.restoreDraft")));
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("배포 전 검토");
    expect(submit().disabled).toBe(false);
    await click(submit());
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.writer?.goal).toBe("배포 전 검토");
    await act(async () => finish());
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each(["ko", "en"] as const)("AI 생성 전 조회 중 무제한 실행을 켜면 미전송을 알리고 다시 제출할 때만 적용한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    const continuous = el.querySelector<HTMLInputElement>("#automation-continuous")!;
    let finishLookup!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => {
      finishLookup = () => resolve({ rules: [], history: [] });
    }));
    await click(submit);
    await click(continuous);
    await act(async () => finishLookup());
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(continuous.checked).toBe(true);
    expect(useWorkbenchStore.getState().toast).toBe(language === "ko"
      ? "설정이 바뀌어 규칙을 만들지 않았습니다. 설정을 확인하고 다시 제출하세요."
      : "Settings changed. No rule was created. Review the settings and submit again.");
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec).toMatchObject({
      writer: { goal: "배포 결과 검토", continuous: true }, max_fires: null,
    });
  });

  it("생성 전 조회 중 AI 목표를 고치면 미전송을 알리고 수정한 목표만 다시 제출한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    setValue(goal, "첫 목표");
    let finishLookup!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => {
      finishLookup = () => resolve({ rules: [], history: [] });
    }));
    await click(submit);
    setValue(goal, "수정한 목표");
    await act(async () => { goal.form!.requestSubmit(); });
    await act(async () => finishLookup());

    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(goal.value).toBe("수정한 목표");
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.goalChanged"));
    await click(submit);
    expect(client.automationCreate.mock.calls.map(([{ spec }]) => spec.writer?.goal)).toEqual(["수정한 목표"]);
  });

  it.each(["success", "failure"])("AI 생성 재시도 조회 중 취소하면 늦은 응답(%s)을 기다리지 않고 새 목표로 제출할 수 있다", async outcome => {
    const client = fakeClient({ rules: [], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(client);
    const startAi = () => click(buttonByText(el, t("automation.form.aiIntro.action")));
    const submit = () => el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await startAi();
    setValue(el.querySelector("#automation-goal"), "첫 목표");
    await click(submit());

    let finishLookup!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishLookup = () => outcome === "failure" ? reject(new Error("cancelled lookup"))
        : resolve({ rules: [rule({ rule_id: "obsolete" })], history: [] });
    }));
    const card = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    await click(buttonByText(card, t("automation.form.retryCreate")));
    await click(buttonByText(el, t("automation.form.cancel")));
    await startAi();
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal, "다음 목표");
    expect(submit().disabled).toBe(false);
    expect(submit().getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => finishLookup());

    expect(useAutomationStore.getState().error).toBeNull();
    expect(useAutomationStore.getState().rules).toHaveLength(0);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(goal.value).toBe("다음 목표");
    expect(useWorkbenchStore.getState().toast).not.toBe(t("automation.form.goalChanged"));
    expect(el.querySelector(".automation-creation-failure")).toBeNull();
    expect(submit().disabled).toBe(false);
    await click(submit());
    expect(client.automationCreate.mock.calls.map(([{ spec }]) => spec.writer?.goal)).toEqual(["첫 목표", "다음 목표"]);
  });

  it("AI 생성 실패 후 대상 재연결 중에는 재시도를 막고 복구되면 같은 목표로 다시 제출한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal, "배포 결과 검토");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit);
    const retry = el.querySelector<HTMLButtonElement>(".automation-creation-failure button")!;
    const reconnect = (reconnecting: boolean) => act(() => useWorkbenchStore.setState(({ panes }) => ({
      panes: { ...panes, a: pane("a", { phase: reconnecting ? "replaying" : "live", reconnecting, sessionId: "sess-a" }) },
    })));
    reconnect(true);
    expect(submit.disabled).toBe(true);
    expect(goal.value).toBe("배포 결과 검토");
    expect(el.querySelector("#automation-form-error")?.textContent).toContain("try later");
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.form.target.reconnecting"));
    expect(retry.disabled).toBe(true);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    reconnect(false);
    expect(retry.disabled).toBe(false);
    client.automationCreate.mockImplementationOnce(async ({ spec }) => {
      const saved = rule({ rule_id: "reconnected", spec, targets: [] });
      client.automationList.mockResolvedValue({ rules: [saved], history: [] });
      return saved;
    });
    await click(retry);
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
    expect(el.querySelector(".automation-creation-failure, #automation-form-error")).toBeNull();
    expect(el.querySelector('[data-rule-status="reconnected"]')?.textContent).toBe(t("automation.status.active"));
    expect(useAutomationStore.getState().rules).toMatchObject([
      { rule_id: "reconnected", spec: { writer: { goal: "배포 결과 검토" }, target: { kind: "sessions", session_ids: ["sess-a"] } } },
    ]);
  });

  it("다른 요청이 제출을 막는 동안 AI 생성 실패 안내를 유지하고 재시도도 비활성화한다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    let release!: (value: AutomationRule) => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise<AutomationRule>(resolve => { release = resolve; }));
    const el = await render(client);
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit);
    const card = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    const retry = buttonByText(card, t("automation.form.retryCreate"))!;
    expect(retry.disabled).toBe(false);
    await click(buttonByText(el, t("automation.list.pause")));
    expect(submit.disabled).toBe(true);
    expect(linkedDescriptions(retry)).toEqual([
      expect.stringContaining("try later"), t("automation.form.createFailedHint"),
    ]);
    expect(retry.disabled).toBe(true);
    await act(async () => { release(rule()); });
    await flush();
    expect(retry.disabled).toBe(false);
    await click(retry);
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(el.querySelector(".automation-creation-failure")).toBeNull();
  });

  it.each([[null, false], ["새 화면 안내", false], [null, true]] as const)("재진입 후 AI 생성 응답이 시간 초과돼도 같은 규칙을 확인하면 현재 폼의 미확인 오류만 지운다 (기존 안내 %s, 후속 조회 %s)", async (notice, delayed) => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let timeout!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((_, reject) => {
      timeout = () => {
        if (!delayed) client.automationList.mockResolvedValue({ rules: [rule({ spec })], history: [] });
        reject(new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" }));
      };
    }));
    let el = await render(client);
    const submit = () => el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    await click(submit());
    leave();
    el = await render(client);
    expect(submit().disabled).toBe(true);
    act(() => useWorkbenchStore.setState({ toast: notice }));
    await act(async () => timeout());
    if (delayed) {
      const message = el.querySelector('#automation-form-error[role="alert"]')?.textContent;
      expect(message).toContain("rpc timed out");
      expect(linkedDescriptions(submit())).toContain(message);
      const { spec } = client.automationCreate.mock.calls[0][0];
      client.automationList.mockResolvedValue({ rules: [rule({ spec })], history: [] });
      await act(async () => useAutomationStore.getState().refresh(client));
      expect(linkedDescriptions(submit())).not.toContain(message);
      expect(linkedDescriptions(submit())).toContain(t("automation.form.existingActive"));
    }
    expect(submit().textContent).toBe(t("automation.form.showExisting"));
    expect(el.querySelector("#automation-form-error")?.textContent).toBeUndefined();
    expect(useWorkbenchStore.getState().toast).toBe(notice);
    expect(useAutomationStore.getState().draft?.goal).toBe("배포 결과 검토");
    await click(submit());
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each(["active", "paused"] as const)("AI 생성 요청 시간 초과 뒤 같은 규칙을 확인하면 미확인 오류를 걷고 기존 규칙만 보여 준다 (%s)", async status => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockImplementationOnce(async ({ spec }) => {
      client.automationList.mockResolvedValue({ rules: [rule({ spec, status })], history: [] });
      throw new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" });
    });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit);
    expect(submit.textContent).toBe(t("automation.form.showExisting"));
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(
      t(status === "paused" ? "automation.form.existingPaused" : "automation.form.existingActive"),
    );
    expect(el.querySelector("#automation-form-error, .automation-creation-failure")).toBeNull();
    await click(submit);
    expect(useAutomationStore.getState().draft?.goal).toBe("배포 결과 검토");
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("AI 생성 응답 유실 뒤 후속 조회에서 같은 규칙을 찾으면 재시도 안내를 걷고 목표를 유지한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit);
    const retry = buttonByText(el, t("automation.form.retryCreate"))!;
    retry.focus();
    const spec = client.automationCreate.mock.calls[0][0].spec;
    client.automationList.mockResolvedValue({ rules: [rule({ spec: { ...spec, name: "다른 규칙" } })], history: [] });
    await act(async () => useAutomationStore.getState().refresh(client));
    expect(el.querySelector(".automation-creation-failure output")?.textContent).toBe(t("automation.form.createUnconfirmed"));
    expect(document.activeElement).toBe(retry);
    client.automationList.mockResolvedValue({ rules: [rule({ spec })], history: [] });
    await act(async () => useAutomationStore.getState().refresh(client));
    expect(submit.textContent).toBe(t("automation.form.showExisting"));
    expect(el.querySelector("#automation-form-error, .automation-creation-failure")).toBeNull();
    expect(document.activeElement).toBe(submit);
    expect(useAutomationStore.getState().draft?.goal).toBe("배포 결과 검토");
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["ko", "규칙 요청을 처리하지 못했습니다. 규칙 상태를 확인한 뒤 다시 시도하세요."],
    ["en", "Could not process the rule request. Check the rule status and try again."],
  ] as const)("AI 생성 내부 오류에 상세 설명이 없어도 복구 방법을 알리고 같은 입력으로 재시도한다 (%s)", async (language, message) => {
    useI18nStore.setState({ language });
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("INTERNAL", "   ", true));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    const retry = el.querySelector<HTMLButtonElement>(".automation-creation-failure button")!;
    expect(el.querySelector('#automation-form-error[role="alert"]')?.textContent).toBe(message);
    expect(linkedDescriptions(retry)).toContain(message);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("배포 결과 검토");
    await click(retry);
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
    expect(el.querySelector(".automation-creation-failure, #automation-form-error")).toBeNull();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.created"));
  });

  it("AI 생성 입력 오류의 상세 사유가 공백이면 수정 안내를 표시하고 재시도 중 중복 제출을 막는다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "   "));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = "배포 결과 검토";
    setValue(el.querySelector("#automation-goal"), goal);
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit);
    const retry = el.querySelector<HTMLButtonElement>(".automation-creation-failure button")!;
    const message = t("automation.error.invalidRuleInput");
    expect(el.querySelector("#automation-form-error")?.textContent).toContain(message);
    expect(linkedDescriptions(retry)).toContain(message);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe(goal);

    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => resolve(rule({ rule_id: "retried", spec }));
    }));
    await click(retry);
    expect(el.querySelector('#automation-submit-notice[role="status"]')?.textContent).toBe(t("automation.form.aiSent"));
    await click(submit);
    await click(retry);
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
    await act(async () => finish());
    expect(el.querySelector(".automation-creation-failure, #automation-form-error")).toBeNull();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.created"));
  });

  it("AI 규칙 생성 응답이 유실되면 실패로 단정하지 않고 목표를 보존해 재시도한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = "배포 결과 검토\n실패한 단계 확인";
    setValue(el.querySelector("#automation-goal"), goal);
    await click(el.querySelector('.automation-form button[type="submit"]'));

    const card = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    const message = t("automation.error.ruleUnconfirmed", { message: "reply lost" });
    expect(el.querySelector("#automation-form-error")?.textContent).toContain(message);
    expect(linkedDescriptions(card.querySelector("button")!)).toContain(message);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe(goal);
    expect(useAutomationStore.getState().draft?.goal).toBe(goal);
    expect(card.querySelector("output")?.textContent).toBe("생성 여부 미확인");

    await click(buttonByText(card, t("automation.form.retryCreate")));
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
    expect(el.querySelector(".automation-creation-failure, #automation-form-error")).toBeNull();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.created"));
  });

  it("AI 생성 실패 후 연결 설정을 수정하면 재시도도 보류하고 편집 취소 후 같은 목표로 재시도한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit);
    const retry = el.querySelector<HTMLButtonElement>(".automation-creation-failure button")!;
    expect(retry.disabled).toBe(false);
    const panel = el.querySelector<HTMLElement>(".automation-ai")!;
    await click(buttonByText(panel, t("automation.ai.edit")));
    setValue(panel.querySelector("#automation-ai-url"), "http://localhost:9000/v1");
    expect(submit.disabled).toBe(true);
    expect(retry.disabled).toBe(true);
    expect(linkedDescriptions(retry)).toContain(t("automation.ai.unsavedChanges"));
    await click(retry);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    await click(buttonByText(panel, t("automation.form.cancel")));
    expect(retry.disabled).toBe(false);
    expect(linkedDescriptions(retry)).not.toContain(t("automation.ai.unsavedChanges"));
    await click(retry);
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
  });

  it("AI 생성 재시도 중 목록 조회가 실패하면 실패 카드의 원인을 갱신하고 같은 요청으로 복구한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 결과 검토");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    const card = () => el.querySelector<HTMLElement>(".automation-creation-failure")!;
    const retry = () => click(buttonByText(card(), t("automation.form.retryCreate")));
    expect(card().textContent).toContain("try later");

    let failLookup!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise((_, reject) => {
      failLookup = () => reject(new Error("offline"));
    }));
    const retryButton = card().querySelector("button")!;
    expect(retryButton.textContent).toBe(t("automation.form.retryCreate"));
    expect(retryButton.getAttribute("aria-label")).toContain(retryButton.textContent);
    retryButton.focus();
    await retry();
    expect(card().textContent).not.toContain("try later");
    expect(card().textContent).not.toContain(t("automation.form.createFailed"));
    expect(card().querySelector("output")?.textContent).toBe(t("automation.provider.started"));
    expect(retryButton.disabled).toBe(false);
    expect(retryButton.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(retryButton);
    const lookups = client.automationList.mock.calls.length;
    await retry();
    expect(client.automationList).toHaveBeenCalledTimes(lookups);
    expect(linkedDescriptions(card().querySelector("button")!)).toEqual([]);
    expect(el.querySelector('#automation-submit-notice[role="status"]')?.textContent).toBe(t("automation.form.creating"));
    await act(async () => failLookup());
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(retryButton);
    expect(retryButton.hasAttribute("aria-disabled")).toBe(false);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("배포 결과 검토");
    const message = t("automation.form.checkRulesFailed");
    expect(el.querySelector(".automation-form-actions [role=alert]")?.textContent).toBe(message);
    expect([...el.querySelectorAll("[role=alert]")].filter(node => node.textContent === message)).toHaveLength(1);
    expect(linkedDescriptions(card().querySelector("button")!)).toContain(message);

    // 실패 직후에도 초점이 남는다. 누르고 있던 Enter로 다시 요청하지 않는다.
    const enterRetry = async (repeat: boolean) => {
      if (!confirmationKey("Enter", { repeat })) await click(retryButton);
    };
    const beforeRepeat = client.automationList.mock.calls.length;
    await enterRetry(true);
    expect(client.automationList).toHaveBeenCalledTimes(beforeRepeat);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);

    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => {
        const saved = { ...rule({ rule_id: "retried", spec }), targets: [] };
        client.automationList.mockResolvedValue({ rules: [saved], history: [] });
        resolve(saved);
      };
    }));
    await enterRetry(false);
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    const creating = t("automation.form.aiSent");
    expect(el.querySelector('#automation-submit-notice[role="status"]')?.textContent).toBe(creating);
    expect(linkedDescriptions(submit)).toContain(creating);
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(retryButton.getAttribute("aria-disabled")).toBe("true");
    await retry();
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    await act(async () => finish());
    expect(card()).toBeNull();
    expect(el.querySelector("#automation-form-error")).toBeNull();
    expect(el.querySelector("#automation-submit-notice")?.textContent).not.toBe(creating);
    expect(submit.hasAttribute("aria-disabled")).toBe(false);
    expect(el.querySelector('[data-rule-status="retried"]')?.textContent).toBe(t("automation.status.active"));
    expect(useAutomationStore.getState().rules).toMatchObject([
      { rule_id: "retried", spec: { writer: { goal: "배포 결과 검토" } } },
    ]);
  });

  it("저장 여부를 확인하지 못하면 AI 목표를 보존하고 조회 성공 후에만 만든다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "결과 검토");
    client.automationList.mockRejectedValueOnce(new Error("offline"));
    const submit = el.querySelector('button[type="submit"]')!;
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(el.querySelector(".automation-form-actions [role=alert]")?.textContent).toBe(t("automation.form.checkRulesFailed"));
    expect(linkedDescriptions(submit)).toContain(t("automation.form.checkRulesFailed"));
    expect(useAutomationStore.getState().draft?.goal).toBe("결과 검토");
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it("다시 연 화면에서 같은 AI 규칙의 생성만 막고 실패하면 원래 목표로 재시도할 수 있다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let fail!: () => void;
    client.automationCreate.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error("rejected"));
    }));
    let el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "결과 검토");
    const submit = () => el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit());
    leave();
    el = await render(client);
    expect(submit().disabled).toBe(true);
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.form.aiSent"));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal, "다른 목표");
    expect(submit().disabled).toBe(false);
    setValue(goal, "결과 검토");
    expect(submit().disabled).toBe(true);
    await act(async () => {
      submit().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    await act(async () => fail());
    expect(goal.value).toBe("결과 검토");
    expect(submit().disabled).toBe(false);
    const message = t("automation.error.ruleUnconfirmed", { message: "rejected" });
    expect(el.querySelector('#automation-form-error[role="alert"]')?.textContent).toContain(message);
    expect(linkedDescriptions(submit())).toContain(message);
    await click(submit());
    expect(el.querySelector("#automation-form-error")).toBeNull();
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
  });

  it("한 연결에서 응답을 기다려도 다른 연결의 동일한 폼을 잠그지 않는다", async () => {
    const client = fakeClient();
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => resolve({ ...rule(), spec, targets: [] });
    }));
    let el = await render(client);
    setValue(el.querySelector("#automation-text"), "continue");
    await click(el.querySelector('button[type="submit"]'));
    leave();
    el = await render(fakeClient());
    expect(el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!.disabled).toBe(false);
    setValue(el.querySelector("#automation-text"), "다른 세션에서 편집");
    await act(async () => finish());
    expect(useAutomationStore.getState().draft?.text).toBe("다른 세션에서 편집");
  });

  it.each(["성공", "실패"])("화면을 유지하고 연결만 교체하면 이전 AI 생성 응답(%s)이 새 폼과 안내에 영향을 주지 않는다", async outcome => {
    const ai = { base_url: "http://localhost/v1", model: "local", has_key: false };
    const previous = fakeClient(undefined, ai);
    const current = fakeClient(undefined, ai);
    let finish!: () => void;
    previous.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => outcome === "성공" ? resolve({ ...rule(), spec, targets: [] })
        : reject(new RpcClientError("BUSY", "previous error"));
    }));
    const el = await render(previous);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = () => el.querySelector<HTMLTextAreaElement>("#automation-goal");
    const submit = () => el.querySelector('.automation-form button[type="submit"]');
    setValue(goal(), "이전 연결 목표");
    await click(submit());
    expect(previous.automationCreate).toHaveBeenCalledTimes(1);

    await act(async () => { root!.render(<AutomationPage client={current} />); });
    await flush();
    setValue(goal(), "새 연결 목표");
    current.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "current error"));
    await click(submit());
    expect(current.automationCreate).toHaveBeenCalledTimes(1);
    expect(el.querySelector(".automation-creation-failure")?.textContent).toContain("current error");
    act(() => useWorkbenchStore.setState({ toast: "새 연결 안내" }));

    await act(async () => finish());
    await flush();
    expect(goal()?.value).toBe("새 연결 목표");
    expect(useWorkbenchStore.getState().toast).toBe("새 연결 안내");
    expect(el.querySelector(".automation-creation-failure")?.textContent).toContain("current error");
  });

  it.each(["success", "unknown"] as const)("이전 연결의 늦은 AI 생성 응답이 새 연결의 재시도와 작성 상태를 덮지 않는다 (%s)", async outcome => {
    const ai = { base_url: "http://localhost/v1", model: "local", has_key: false };
    const previous = fakeClient(undefined, ai);
    let finish!: () => void;
    previous.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => outcome === "success" ? resolve({ ...rule(), spec, targets: [] }) : reject(new Error("timeout"));
    }));
    const first = await render(previous);
    await click(buttonByText(first, t("automation.form.aiIntro.action")));
    setValue(first.querySelector("#automation-goal"), "배포 전 검토");
    await click(first.querySelector('.automation-form button[type="submit"]'));
    expect(previous.automationCreate).toHaveBeenCalledTimes(1);
    leave();

    const writing = rule({
      rule_id: "current",
      spec: { ...rule().spec, writer: { goal: "진행 중인 작업" }, text: "" },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-writing", in_flight: true }],
    });
    const current = fakeClient({ rules: [writing], history: [] }, ai);
    current.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"));
    const el = await render(current);
    const progress = () => el.querySelector(".automation-rule:not(.automation-creation-failure) .automation-rule-summary")?.textContent;
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(el.querySelector(".automation-creation-failure")?.textContent).toContain("try later");
    expect(progress()).toContain(t("automation.reason.ai-writing"));
    previous.automationList.mockClear();

    await act(async () => finish());
    expect(progress()).toContain(t("automation.reason.ai-writing"));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("배포 전 검토");
    expect(previous.automationList).not.toHaveBeenCalled();
    const failure = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    expect(failure.textContent).toContain("try later");
    await click(buttonByText(failure, t("automation.form.retryCreate")));
    expect(current.automationCreate).toHaveBeenCalledTimes(2);
    expect(current.automationCreate.mock.calls[1]).toEqual(current.automationCreate.mock.calls[0]);
  });

  it.each([
    "goal", "target", "sessions", "name", "id", "null", "spec", "trigger", "status", "sessionType", "agents", "invalidFullAccess", "missingPause",
    "invalidDelegation", "unexpectedDelegation", "invalidReviewStatus", "invisibleRuleId", "invisibleReviewId",
    "invalidTargetDetail", "invalidTargetReason", "missingApprovalStatus",
    "nullTargets", "nullTargetItem", "targetSession", "targetPhase", "targetFires", "targetOverflow", "duplicateSession",
    "invalidInFlight", "invalidDraftPreview", "missingDraftId", "invalidDraftId", "invisibleDraftId", "draft_stale", "fields_applied",
    "duplicate_proposal", "risk_confirmation_required", "last_pty_submitted",
    "missingPendingText", "invalidPendingText", "blankPendingText", "invisiblePendingText", "emptyPartialText", "invalidPendingSubmit", "blankReviewId", "invalidReviewId",
    "unicodeBlankPendingText", "nulPendingText", "oversizedPendingText",
    "missingPendingId", "missingPartialId", "nulPartialText", "oversizedPartialText",
    "unselectedSession", "created_at_ms", "updated_at_ms",
  ])("불완전한 AI 규칙 생성 응답으로 작성 중인 폼을 지우지 않고 재시도할 수 있다 (%s)", async field => {
    const client = fakeClient({ rules: [], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockImplementationOnce(async ({ spec }) => {
      const saved = { ...rule(), spec: structuredClone(spec), targets: [] };
      if (field === "invalidDelegation") Reflect.set(saved.spec.writer!, "delegate_commits", "false");
      if (field === "unexpectedDelegation") saved.spec.writer!.delegate_commits = true;
      if (field === "invalidFullAccess") Reflect.set(saved.spec, "full_access", "true");
      if (field === "null") return null as unknown as typeof saved;
      if (field === "created_at_ms" || field === "updated_at_ms") Reflect.deleteProperty(saved, field);
      if (field === "nullTargets") Reflect.set(saved, "targets", null);
      const target = { session_id: "sess-a", phase: "watching", fires: 0 };
      if (field === "invalidTargetDetail") Reflect.set(saved, "targets", [{ ...target, detail: { text: "오류" } }]);
      if (field === "invalidTargetReason") Reflect.set(saved, "targets", [{ ...target, reason_code: 42 }]);
      if (field === "missingApprovalStatus") Reflect.set(saved, "targets", [{
        ...target, phase: "paused", reason_code: "ai-approval", review_id: "review-a", pending_text: "빌드 확인",
      }]);
      if (["missingPendingId", "missingPartialId", "nulPartialText", "oversizedPartialText"].includes(field)) {
        const pending = field === "missingPendingId";
        Reflect.set(saved, "targets", [{
          ...target, phase: "paused", reason_code: pending ? "ai-approval" : "left-unsent",
          review_status: pending ? "pending" : "partial",
          ...(field.startsWith("missing") ? {} : { review_id: "review-a" }),
          ...(pending ? { pending_submit: false } : {}),
          pending_text: field === "nulPartialText" ? "빌드\0확인" :
            field === "oversizedPartialText" ? "가".repeat(10923) : "빌드 확인",
        }]);
      }
      if (field === "invalidReviewStatus") Reflect.set(saved, "targets", [{
        ...target, phase: "paused", reason_code: "ai-approval", review_status: "unknown",
      }]);
      if (["invalidPendingSubmit", "blankReviewId", "invalidReviewId", "invisibleReviewId"].includes(field)) {
        Reflect.set(saved, "targets", [{
          ...target, phase: "paused", reason_code: "ai-approval", review_status: "pending",
          review_id: field === "blankReviewId" ? "   " : field === "invisibleReviewId" ? " \u200b\u200d " :
            field === "invalidReviewId" ? 42 : "review-a",
          pending_text: "빌드 확인", pending_submit: field === "invalidPendingSubmit" ? "false" : false,
        }]);
      }
      if (["missingPendingText", "invalidPendingText", "blankPendingText", "invisiblePendingText", "emptyPartialText",
        "unicodeBlankPendingText", "nulPendingText", "oversizedPendingText"].includes(field)) {
        const partial = field === "emptyPartialText";
        Reflect.set(saved, "targets", [{
          ...target, phase: "paused", review_id: "review-a",
          reason_code: partial ? "left-unsent" : "ai-approval",
          review_status: partial ? "partial" : "pending",
          pending_text: partial ? "" : field === "blankPendingText" ? " \t\n " :
            field === "invisiblePendingText" ? " \u200b \u200d " :
            field === "unicodeBlankPendingText" ? "\u0085" :
            field === "nulPendingText" ? "빌드\0확인" :
            field === "oversizedPendingText" ? "가".repeat(10923) :
            field === "invalidPendingText" ? { text: "잘못된 형식" } : undefined,
        }]);
      }
      if (field === "nullTargetItem") Reflect.set(saved, "targets", [target, null]);
      if (field === "invalidInFlight") Reflect.set(saved, "targets", [{ ...target, in_flight: "false" }]);
      if (["duplicate_proposal", "risk_confirmation_required", "last_pty_submitted"].includes(field)) {
        Reflect.set(saved, "targets", [{ ...target, [field]: "false" }]);
      }
      if (field === "draft_stale" || field === "fields_applied") Reflect.set(saved, "targets", [{
        ...target, phase: "paused", reason_code: "ai-approval", review_status: "pending",
        review_id: "review-a", pending_text: "빌드 확인", [field]: "false",
      }]);
      if (field === "invalidDraftPreview") Reflect.set(saved, "targets", [{ ...target, draft_preview: { text: "일부" } }]);
      if (["missingDraftId", "invalidDraftId", "invisibleDraftId"].includes(field)) {
        Reflect.set(saved, "targets", [{
          ...target, phase: "paused", reason_code: "cli-draft", draft_preview: "빌드 확인",
          draft_id: field === "missingDraftId" ? undefined : field === "invalidDraftId" ? 42 : " \u200b\u200d ",
        }]);
      }
      if (field === "duplicateSession") Reflect.set(saved, "targets", [target, { ...target, phase: "paused" }]);
      if (field === "targetSession") Reflect.set(saved, "targets", [{ ...target, session_id: " " }]);
      if (field === "unselectedSession") Reflect.set(saved, "targets", [{ ...target, session_id: "sess-b" }]);
      if (field === "targetPhase") Reflect.set(saved, "targets", [{ ...target, phase: "unknown" }]);
      if (field === "targetFires") Reflect.set(saved, "targets", [{ ...target, fires: 1.5 }]);
      if (field === "targetOverflow") Reflect.set(saved, "targets", [{ ...target, fires: 2 ** 32 }]);
      if (field === "spec") Reflect.deleteProperty(saved, "spec");
      if (field === "missingPause") Reflect.deleteProperty(saved.spec, "pause_on_user_input");
      if (field === "trigger") Reflect.deleteProperty(saved.spec, "trigger");
      if (field === "status") Reflect.set(saved, "status", "unknown");
      if (field === "sessionType") Reflect.set(saved.spec.target, "session_ids", "sess-a");
      if (field === "agents") Reflect.set(saved.spec, "agents", "codex");
      if (field === "goal") Reflect.deleteProperty(saved.spec.writer!, "goal");
      if (field === "target") Reflect.deleteProperty(saved.spec, "target");
      if (field === "sessions") Reflect.deleteProperty(saved.spec.target, "session_ids");
      if (field === "name") Reflect.set(saved.spec, "name", 42);
      if (field === "id") saved.rule_id = "";
      if (field === "invisibleRuleId") saved.rule_id = " \u200b\u200d ";
      return saved;
    });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 전 검토");
    setValue(el.querySelector("#automation-name"), "검토 규칙");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(useAutomationStore.getState().draft).toMatchObject({
      goal: "배포 전 검토", name: "검토 규칙", sessionIds: ["sess-a"],
    });
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("배포 전 검토");
    expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("검토 규칙");
    const message = t("automation.error.ruleUnconfirmed", { message: t("automation.provider.invalid_response") });
    expect(el.querySelector('#automation-form-error[role="alert"]')?.textContent).toContain(message);
    expect(useWorkbenchStore.getState().toast).not.toBe(t("automation.form.created"));
    const failure = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    const retry = buttonByText(failure, t("automation.form.retryCreate"))!;
    retry.focus();
    expect(document.activeElement).toBe(retry);
    expect(linkedDescriptions(retry)).toContain(message);
    expect(linkedDescriptions(retry)).toContain(t("automation.form.createFailedHint"));
    if (!confirmationKey("Enter")) await click(retry);
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
    expect(el.querySelector(".automation-creation-failure, #automation-form-error")).toBeNull();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.created"));
  });

  it.each([
    "missingGoal", "invalidGoal", "null", "id", "status", "target", "sessions", "trigger", "name", "invalidTargets", "invalidPause",
    "missingFires", "duplicateSession", "missingSession", "missingSubmit", "invalidFullAccess", "unexpectedDelegation", "invalidSuggestCommits",
    "invalidReviewStatus",
    "unselectedSession", "created_at_ms", "updated_at_ms",
  ])("AI 규칙 편집 응답이 잘못되면 초안을 보존하고 재시도할 수 있다 (%s)", async field => {
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } } });
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationUpdate.mockImplementationOnce(async ({ spec }) => {
      if (field === "null") return null as unknown as AutomationRule;
      const saved = { ...source, spec: structuredClone(spec!) };
      if (field === "unexpectedDelegation") saved.spec.writer!.delegate_commits = true;
      if (field === "created_at_ms" || field === "updated_at_ms") Reflect.deleteProperty(saved, field);
      if (field === "invalidTargets") Reflect.set(saved, "targets", {});
      if (field === "invalidReviewStatus") Reflect.set(saved, "targets", [{ ...source.targets[0], review_status: 1 }]);
      if (field === "missingSession") Reflect.set(saved.spec.target, "session_ids", []);
      if (field === "missingSubmit") Reflect.deleteProperty(saved.spec, "submit");
      if (field === "invalidPause") Reflect.set(saved.spec, "pause_on_user_input", "false");
      if (field === "invalidSuggestCommits") Reflect.set(saved.spec.writer!, "suggest_commits", "false");
      if (field === "invalidFullAccess") Reflect.set(saved.spec, "full_access", "true");
      if (field === "missingFires") Reflect.set(saved, "targets", [{ session_id: "sess-a", phase: "held" }]);
      if (field === "duplicateSession") saved.targets = [...source.targets, { ...source.targets[0], fires: 3 }];
      if (field === "unselectedSession") saved.targets = [{ ...source.targets[0], session_id: "sess-b" }];
      if (field === "missingGoal") Reflect.deleteProperty(saved.spec.writer!, "goal");
      if (field === "invalidGoal") Reflect.set(saved.spec.writer!, "goal", 42);
      if (field === "id") saved.rule_id = "another-rule";
      if (field === "status") Reflect.set(saved, "status", "unknown");
      if (field === "target") Reflect.deleteProperty(saved.spec, "target");
      if (field === "sessions") Reflect.set(saved.spec.target, "session_ids", "sess-a");
      if (field === "trigger") Reflect.deleteProperty(saved.spec, "trigger");
      if (field === "name") saved.spec.name = "다른 규칙";
      return saved;
    }).mockImplementationOnce(async ({ spec }) => ({ ...source, spec: spec! }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-goal"), "배포 전 검토");
    const withoutEnter = field === "missingSubmit" || field === "invalidSuggestCommits";
    if (withoutEnter) await click(el.querySelector("#automation-submit-enter"));
    const submit = () => el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit());
    expect(useAutomationStore.getState().draft).toMatchObject({ editingRuleId: source.rule_id, goal: "배포 전 검토" });
    expect(useAutomationStore.getState().draft?.sessionIds).toEqual(["sess-a"]);
    if (withoutEnter) {
      expect(client.automationUpdate.mock.calls[0][0].spec?.submit).toBe(false);
      expect(el.querySelector<HTMLInputElement>("#automation-submit-enter")?.checked).toBe(false);
    }
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("배포 전 검토");
    expect(el.querySelector("#automation-form-error")?.textContent).toContain(
      t("automation.error.ruleUnconfirmed", { message: t("automation.provider.invalid_response") }));
    await click(submit());
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
    expect(client.automationUpdate.mock.calls[1]).toEqual(client.automationUpdate.mock.calls[0]);
    expect(el.querySelector("#automation-form-error")).toBeNull();
  });

  it.each([false, true])("기존 AI 규칙 저장 응답이 요청 중 편집한 연결 폼을 닫지 않는다 (화면 재진입 %s)", async reopen => {
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } } });
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ...source, spec: { ...source.spec, writer: { goal: "배포 전 검토" } } });
    }));
    let el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-goal"), "배포 전 검토");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    if (reopen) {
      leave();
      el = await render(client);
    }
    await click(buttonByText(el, t("automation.ai.edit")));
    const url = el.querySelector<HTMLInputElement>("#automation-ai-url")!;
    act(() => url.focus());
    setValue(url, "http://localhost:9000/v1");
    await act(async () => finish());
    await flush();
    expect(el.querySelector<HTMLInputElement>("#automation-ai-url")?.value).toBe("http://localhost:9000/v1");
    expect(document.activeElement).toBe(url);
    expect(client.automationAiSet).not.toHaveBeenCalled();
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(source.rule_id);
  });

  it.each([false, true])("AI 규칙 생성 응답이 요청 중 수정한 연결 주소와 모델을 지우지 않는다 (화면 재진입 %s)", async reopen => {
    const client = fakeClient(undefined, { base_url: "http://localhost:8000/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => {
        const created = { ...rule({ rule_id: "created", spec }), targets: [] };
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    let el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 전 검토");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    if (reopen) {
      leave();
      el = await render(client);
    }
    await click(buttonByText(el, t("automation.ai.edit")));
    const url = "http://localhost:9000/v1";
    setValue(el.querySelector("#automation-ai-url"), url);
    const model = el.querySelector<HTMLInputElement>("#automation-ai-model")!;
    act(() => model.focus());
    setValue(model, "next-model");
    await act(async () => finish());
    await flush();

    expect(el.querySelector<HTMLInputElement>("#automation-ai-url")?.value).toBe(url);
    expect(el.querySelector<HTMLInputElement>("#automation-ai-model")?.value).toBe("next-model");
    expect(document.activeElement).toBe(model);
    expect(useAutomationStore.getState().rules.map(item => item.rule_id)).toEqual(["created"]);
    expect(client.automationAiSet).not.toHaveBeenCalled();
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith({ base_url: url, model: "next-model", api_key: null });
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["성공", false], ["실패", false], ["성공", true], ["실패", true],
  ] as const)("AI 생성 중 중복 제출을 막고 입력 이벤트 없이 바뀐 목표를 늦은 %s 응답에서 보존한다 (재진입 %s)", async (outcome, reopen) => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "try later"));
        const created = rule({ rule_id: "created", spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    let el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "첫 목표");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    if (reopen) {
      leave();
      el = await render(client);
    }
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    goal.setRangeText("다음 목표", 0, goal.value.length);
    if (!reopen) await act(async () => { goal.form!.requestSubmit(); });
    if (reopen) act(() => useWorkbenchStore.setState({ toast: "새 화면 안내" }));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(goal.value).toBe("다음 목표");
    await act(async () => finish());
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("다음 목표");
    expect(useAutomationStore.getState().draft?.goal).toBe("다음 목표");
    if (reopen) {
      expect(el.querySelector(".automation-creation-failure, #automation-form-error")).toBeNull();
      const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
      expect(submit.disabled).toBe(false);
      expect(submit.getAttribute("aria-disabled")).not.toBe("true");
      expect(useAutomationStore.getState().rules.map(r => r.spec.writer?.goal)).toEqual(outcome === "성공" ? ["첫 목표"] : []);
      expect(useWorkbenchStore.getState().toast).toBe("새 화면 안내");
    }
  });

  it("제출 직전에 입력 이벤트 없이 바뀐 AI 실행 횟수를 다시 검증하고 저장한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 확인");
    const max = el.querySelector<HTMLInputElement>("#automation-max")!;
    const submit = el.querySelector('.automation-form button[type="submit"]');
    max.value = "0";
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(document.activeElement === max).toBe(true);
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(el.querySelector("#automation-form-error")?.textContent).toContain(t("automation.error.maxFires"));
    max.value = "3";
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.max_fires).toBe(3);
  });

  it("제출 직전에 입력 이벤트 없이 바뀐 AI 규칙 이름을 확인하고 재제출한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 확인");
    const name = el.querySelector<HTMLInputElement>("#automation-name")!;
    const submit = el.querySelector('.automation-form button[type="submit"]');
    name.setRangeText("검토 규칙", 0, name.value.length);
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(el.querySelector("#automation-form-error")?.textContent).toContain(t("automation.form.nameChanged"));
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.name).toBe("검토 규칙");
  });

  it("AI 생성 대기 중 다시 연 폼에서 input 이벤트 없이 바뀐 출력 조건을 늦은 응답이 지우지 않는다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => resolve(rule({ spec, targets: [] }));
    }));
    let el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
    setValue(el.querySelector("#automation-phrase"), "Build ready");
    setValue(el.querySelector("#automation-goal"), "배포 확인");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    leave();
    el = await render(client);
    const phrase = el.querySelector<HTMLInputElement>("#automation-phrase")!;
    expect(phrase.value).toBe("Build ready");
    phrase.setRangeText("Tests passed", 0, phrase.value.length);
    await act(async () => finish());
    expect(el.querySelector<HTMLInputElement>("#automation-phrase")?.value).toBe("Tests passed");
    expect(useAutomationStore.getState().draft).toMatchObject({ goal: "배포 확인", phrase: "Tests passed" });
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["priority", "priority", "-2"],
    ["stall", "stallLimit", "3"],
    ["every", "everyValue", "17"],
    ["idle", "idleValue", "19"],
  ] as const)("AI 생성 요청 중 input 이벤트 없이 바뀐 %s 값을 늦은 응답이 지우지 않는다", async (id, key, value) => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => resolve(rule({ spec, targets: [] }));
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    if (id === "every" || id === "idle") {
      await click(el.querySelector(`input[name="automation-trigger"][value="${id}"]`));
    }
    setValue(el.querySelector("#automation-goal"), "배포 확인");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    const field = () => el.querySelector<HTMLInputElement>(`#automation-${id}`)!;
    expect(field().value).not.toBe(value);
    field().value = value;
    await act(async () => finish());
    expect(useAutomationStore.getState().draft).toMatchObject({ goal: "배포 확인", [key]: value });
    expect(field().value).toBe(value);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it("AI 생성 요청 중 input 이벤트 없이 바뀐 중단 문구를 응답 후에도 보존한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => resolve(rule({ spec, targets: [] }));
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 확인");
    const stop = el.querySelector<HTMLInputElement>("#automation-stop")!;
    setValue(stop, "첫 문구");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec.stop_phrase).toBe("첫 문구");
    stop.setRangeText("새 문구", 0, stop.value.length);
    await act(async () => finish());
    expect(el.querySelector<HTMLInputElement>("#automation-stop")?.value).toBe("새 문구");
    expect(useAutomationStore.getState().draft).toMatchObject({ goal: "배포 확인", stopPhrase: "새 문구" });
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each([[false, false], [true, false], [true, true]] as const)("AI 생성 응답 전에 입력 이벤트 없이 수정한 이름과 목표를 보존한다 (목표도 수정 %s, 먼저 직접 입력 %s)", async (changeGoal, typed) => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => resolve(rule({ spec, targets: [] }));
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const name = el.querySelector<HTMLInputElement>("#automation-name")!;
    setValue(goal, "첫 목표");
    setValue(name, "첫 이름");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    await act(async () => { name.form!.requestSubmit(); });
    if (typed) setValue(goal, "직접 수정");
    name.setRangeText("새 이름", 0, name.value.length);
    if (changeGoal) goal.setRangeText("새 목표", 0, goal.value.length);
    expect(name.value).toBe("새 이름");
    await act(async () => finish());
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.name).toBe("첫 이름");
    expect(goal.value).toBe(changeGoal ? "새 목표" : "첫 목표");
    expect(useAutomationStore.getState().draft).toMatchObject({ name: "새 이름", goal: changeGoal ? "새 목표" : "첫 목표" });
    expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("새 이름");
  });

  it.each(["배포 전 검토\n변경 사항 확인", "token=hidden-value"])("승인 대기 없이 AI 목표를 작성하면 재진입 시 유지하고 새로고침 시 안전한 입력만 복원한다 (%s)", async goal => {
    const connect = () => {
      const client = Object.assign(new MockDaemonClient(), fakeClient(undefined, {
        base_url: "http://localhost/v1", model: "local", has_key: false,
      }));
      const stop = startAutomationSync(client);
      return { client, close: () => { stop(); client.dispose(); } };
    };
    let connection = connect();
    onTestFinished(() => connection.close());
    let el = await render(connection.client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), goal);
    leave();
    el = await render(connection.client);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe(goal);

    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(sessionStorage.getItem("iyagi.automation.review-reload.v1") ?? "").not.toContain("hidden-value");
    leave();
    connection.close();
    useAutomationStore.setState({ draft: null, loaded: false });
    connection = connect();
    el = await render(connection.client);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe(
      goal.startsWith("token=") ? undefined : goal,
    );
    expect(connection.client.automationCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["성공", "새 화면 안내"], ["실패", "새 화면 안내"], ["성공", null], ["실패", null],
  ] as const)("재진입 후 그대로 둔 AI 초안의 늦은 %s 응답을 처리하고 현재 안내를 보호한다 (%s)", async (outcome, notice) => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "try later"));
        const created = rule({ rule_id: "created", spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    let el = await render(client);
    const submit = () => el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    const goal = () => el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value;
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "제출한 목표");
    await click(submit());
    leave();
    el = await render(client);
    expect(goal()).toBe("제출한 목표");
    expect(submit().disabled).toBe(true);
    const status = () => el.querySelector('#automation-submit-notice[role="status"]')?.textContent;
    const error = () => el.querySelector('#automation-form-error[role="alert"]');
    expect(status()).toBe(t("automation.form.aiSent"));
    expect(error()).toBeNull();
    act(() => useWorkbenchStore.setState({ toast: notice }));
    await act(async () => finish());
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(status()).not.toBe(t("automation.form.aiSent"));
    expect(submit().getAttribute("aria-disabled")).not.toBe("true");
    const { draft, rules } = useAutomationStore.getState();
    const failureMessage = t("automation.error.ruleBusyNoRetry", { message: "try later" });
    if (outcome === "성공") {
      expect(draft).toBeNull();
      expect(goal()).toBeUndefined();
      expect(error()).toBeNull();
      expect(rules.map(r => r.spec.writer?.goal)).toEqual(["제출한 목표"]);
    } else {
      expect(draft?.goal).toBe("제출한 목표");
      expect(goal()).toBe("제출한 목표");
      expect(submit().disabled).toBe(false);
      expect(rules).toHaveLength(0);
      if (notice) {
        expect(error()?.textContent).toBe(failureMessage);
        expect(linkedDescriptions(submit())).toContain(failureMessage);
      } else expect(error()).toBeNull();
    }
    const toast = useWorkbenchStore.getState().toast;
    if (notice) expect(toast).toBe(notice);
    else if (outcome === "성공") expect(toast).toBe(t("automation.form.created"));
    else expect(toast).toBe(failureMessage);
  });

  it.each([
    ["성공", true], ["실패", true], ["성공", false], ["실패", false],
    ["성공", "edited"], ["실패", "edited"],
  ] as const)("이탈 뒤 AI 생성 %s 응답이 규칙 검색과 필터를 초기화하지 않는다 (복귀 후 응답 %s)", async (outcome, reopen) => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "try later"));
        const created = rule({ rule_id: "created", spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    let el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "제출한 목표");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.form.aiSent"));
    if (reopen) {
      leave();
      el = await render(client);
    }
    if (reopen === "edited") {
      setValue(el.querySelector("#automation-goal"), "새 화면 목표");
      setValue(el.querySelector("#automation-name"), "새 화면 이름");
      act(() => useWorkbenchStore.setState({ toast: "새 화면 안내" }));
    }
    const search = () => el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    setValue(search(), "빌드");
    await click(el.querySelector('[data-rule-filter="failure"]'));
    if (!reopen) leave();
    expect(useAutomationStore.getState()).toMatchObject({ ruleQuery: "빌드", ruleStatusFilter: "failure" });
    await act(async () => finish());
    expect(useAutomationStore.getState()).toMatchObject({ ruleQuery: "빌드", ruleStatusFilter: "failure" });
    if (!reopen) el = await render(client);
    expect(search().value).toBe("빌드");
    expect(el.querySelector('[data-rule-filter="failure"]')?.getAttribute("aria-pressed")).toBe("true");
    const { rules, draft } = useAutomationStore.getState();
    expect(rules.map(item => item.rule_id)).toEqual(outcome === "성공" ? ["created"] : []);
    if (reopen === "edited") {
      expect(draft).toMatchObject({ goal: "새 화면 목표", name: "새 화면 이름" });
      expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("새 화면 목표");
      expect(el.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("새 화면 이름");
      expect(useWorkbenchStore.getState().toast).toBe("새 화면 안내");
      expect(el.querySelector("#automation-form-error, .automation-creation-failure")).toBeNull();
      if (outcome === "성공") expect(rules[0].spec.writer?.goal).toBe("제출한 목표");
    } else if (outcome === "성공") expect(draft).toBeNull();
    else expect(draft?.goal).toBe("제출한 목표");
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("AI 생성 성공은 요청 중 입력한 터미널 검색어를 지우지 않는다 (재진입 %s)", async reopen => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => {
        const created = rule({ rule_id: "created", spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "제출한 목표");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    if (reopen) leave();
    const back = reopen ? await render(client) : el;
    const search = back.querySelector<HTMLInputElement>('.automation-form input[type="search"]')!;
    search.focus();
    setValue(search, "claude");
    expect(document.activeElement).toBe(search);
    expect(useAutomationStore.getState().terminalQuery).toBe("claude");
    await act(async () => finish());
    expect(useAutomationStore.getState().draft).toBeNull();
    expect(useAutomationStore.getState().rules.map(item => item.rule_id)).toEqual(["created"]);
    expect(search.value).toBe("claude");
    expect(useAutomationStore.getState().terminalQuery).toBe("claude");
  });

  it.each(["성공", "실패", "시간 초과 후 생성 확인"])("터미널로 돌아간 뒤 AI 생성 %s 응답은 목록과 초안만 갱신한다", async outcome => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "try later"));
        const created = rule({ rule_id: "created", spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        if (outcome === "성공") resolve(created);
        else reject(new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" }));
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "제출한 목표");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    await click(el.querySelector(".automation-return"));
    leave();
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", toast: null });
    await act(async () => finish());
    await flush();
    const { rules, draft } = useAutomationStore.getState();
    expect(rules.map(r => r.rule_id)).toEqual(outcome === "실패" ? [] : ["created"]);
    expect(draft?.goal).toBe(outcome === "성공" ? undefined : "제출한 목표");
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", toast: null });
  });

  it.each(["성공", "실패"])("화면 이탈 후 재진입 전에 AI 생성 %s 응답이 도착해도 이탈 직전 수정한 초안을 복원한다", async outcome => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "try later"));
        const saved = rule({ rule_id: "created", spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [saved], history: [] });
        resolve(saved);
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "첫 목표");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.form.aiSent"));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const name = el.querySelector<HTMLInputElement>("#automation-name")!;
    name.setRangeText("다음 이름", 0, name.value.length);
    goal.setRangeText("다음 목표", 0, goal.value.length);
    leave();
    expect(goal.isConnected).toBe(false);
    const draft = useAutomationStore.getState().draft;
    expect(draft).toMatchObject({ goal: "다음 목표", name: "다음 이름" });
    act(() => useWorkbenchStore.setState({ toast: "새 화면 안내" }));
    await act(async () => finish());
    expect(useAutomationStore.getState().draft).toBe(draft);
    expect(useWorkbenchStore.getState().toast).toBe("새 화면 안내");
    expect(useAutomationStore.getState().rules.map(r => r.spec.writer?.goal)).toEqual(outcome === "성공" ? ["첫 목표"] : []);
    const reopened = await render(client);
    expect(reopened.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("다음 목표");
    expect(reopened.querySelector<HTMLInputElement>("#automation-name")?.value).toBe("다음 이름");
    expect(reopened.querySelector("#automation-form-error, .automation-creation-failure")).toBeNull();
    expect(reopened.querySelector("#automation-submit-notice")?.textContent).not.toBe(t("automation.form.aiSent"));
    expect(useAutomationStore.getState().draft?.goal).toBe("다음 목표");
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it("이탈 후 AI 생성 재시도 조회에서 같은 규칙을 찾아도 검색·필터와 새 화면 안내를 유지한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationCreate.mockRejectedValueOnce(new Error("timeout"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "제출한 목표");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    const saved = rule({ rule_id: "created", spec: client.automationCreate.mock.calls[0][0].spec, targets: [] });
    let finish!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ rules: [saved], history: [] });
    }));
    await click(el.querySelector(".automation-creation-failure button"));
    setValue(el.querySelector('.automation-side input[type="search"]'), "빌드");
    await click(el.querySelector('[data-rule-filter="failure"]'));
    leave();
    act(() => useWorkbenchStore.setState({ toast: "새 화면 안내" }));
    await act(async () => finish());
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(useAutomationStore.getState()).toMatchObject({
      rules: [{ rule_id: "created" }], draft: null, ruleQuery: "빌드", ruleStatusFilter: "failure",
    });
    expect(useWorkbenchStore.getState().toast).toBe("새 화면 안내");
  });

  it("AI 생성 재시도 응답 유실 후 목록 확인 중 바뀐 목표를 이전 규칙으로 초기화하지 않는다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"))
      .mockImplementationOnce(async ({ spec }) => {
        client.automationList.mockImplementationOnce(() => new Promise(resolve => {
          finish = () => resolve({ rules: [rule({ spec })], history: [] });
        }));
        throw new Error("timeout");
      });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "첫 목표");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    const card = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    await click(buttonByText(card, t("automation.form.retryCreate")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    goal.setRangeText("다음 목표", 0, goal.value.length);
    await act(async () => finish());
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("다음 목표");
    expect(useAutomationStore.getState().draft?.goal).toBe("다음 목표");
  });

  it.each([false, true, "edited"] as const)("취소한 AI 생성 요청이 늦게 실패해도 토스트와 새 초안을 보존하고 제출 대기를 해제한다 (재진입 %s)", async reopen => {
    const client = fakeClient({ rules: [], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let fail!: () => void;
    client.automationCreate.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new RpcClientError("BUSY", "cancelled creation"));
    }));
    let el = await render(client);
    const startAi = () => click(buttonByText(el, t("automation.form.aiIntro.action")));
    const submit = () => el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await startAi();
    setValue(el.querySelector("#automation-goal"), "첫 목표");
    await click(submit());
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(submit().getAttribute("aria-disabled")).toBe("true");
    if (reopen === "edited") setValue(el.querySelector("#automation-goal"), "수정한 목표");
    if (reopen) {
      leave();
      el = await render(client);
    }
    await click(buttonByText(el, t("automation.form.clearDraft")));
    await startAi();
    setValue(el.querySelector("#automation-goal"), "다음 목표");
    act(() => useWorkbenchStore.setState({ toast: "새 초안 안내" }));
    const toast = useWorkbenchStore.getState().toast;
    await act(async () => fail());

    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("다음 목표");
    expect(useAutomationStore.getState().draft?.goal).toBe("다음 목표");
    expect(el.querySelector(".automation-creation-failure")).toBeNull();
    expect(submit().disabled).toBe(false);
    expect(submit().getAttribute("aria-disabled")).not.toBe("true");
    expect(useWorkbenchStore.getState().toast).toBe(toast);
  });

  it.each([
    ["성공", "다른 작업 안내"], ["실패", "다른 작업 안내"], ["성공", null], ["실패", null],
  ] as const)("전송 후 지운 AI 초안의 늦은 %s 응답이 빈 폼과 현재 알림을 보존한다 (%s)", async (outcome, toast) => {
    const client = fakeClient({ rules: [], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "try later"));
        const created = rule({ rule_id: "created", spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "이전 목표");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    await click(buttonByText(el, t("automation.form.clearDraft")));
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.form.aiSent"));
    act(() => useWorkbenchStore.setState({ toast }));
    await act(async () => finish());

    expect(useAutomationStore.getState().draft).toBeNull();
    expect(el.querySelector("#automation-goal, #automation-form-error, .automation-creation-failure")).toBeNull();
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("");
    expect(buttonByText(el, t("automation.form.restoreDraft"))).toBeDefined();
    expect(el.querySelector("#automation-submit-notice")?.textContent).not.toBe(t("automation.form.aiSent"));
    expect(submit.hasAttribute("aria-disabled")).toBe(false);
    expect(useAutomationStore.getState().rules.map(item => item.rule_id)).toEqual(outcome === "성공" ? ["created"] : []);
    expect(useWorkbenchStore.getState().toast).toBe(toast ?? (outcome === "성공"
      ? t("automation.form.createdEarlierSelected", { n: 1 }) : null));
  });

  it.each(["거절", "시간 초과", "초점 이동"])("대기 중단에 초점을 둔 뒤 AI 생성 실패 시 오류 설명이 연결된 제출 버튼으로 복귀한다 (%s)", async outcome => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let fail!: () => void;
    client.automationCreate.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(outcome === "시간 초과"
        ? new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" })
        : new RpcClientError("BUSY", "try later"));
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    expect(document.activeElement).toBe(goal);
    expect(el.querySelector('label[for="automation-goal"]')?.textContent).toBe(t("automation.form.goal"));
    setValue(goal, "검토 목표");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    expect(submit.textContent).toBe(t("automation.form.create"));
    submit.focus();
    if (!confirmationKey("Enter")) await click(submit);
    const stop = buttonByText(el, t("automation.form.stopWaiting"))!;
    expect(el.querySelector('#automation-submit-notice[role="status"]')?.textContent).toBe(t("automation.form.aiSent"));
    expect(linkedDescriptions(stop)).toContain(t("automation.form.aiSent"));
    stop.focus();
    if (outcome === "초점 이동") goal.focus();
    await act(async () => fail());
    await flush();
    expect(stop.isConnected).toBe(false);
    expect(document.activeElement === (outcome === "초점 이동" ? goal : submit)).toBe(true);
    const alert = el.querySelector('#automation-form-error[role="alert"]')!;
    expect(alert.textContent).toContain(outcome === "시간 초과" ? "rpc timed out" : "try later");
    expect(linkedDescriptions(submit)).toContain(alert.textContent);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each(["성공", "실패"])("AI 생성 대기 중단 뒤 늦은 %s 응답이 새 초안과 다음 제출 잠금을 건드리지 않는다", async outcome => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    let finishNext!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "old error"));
        const created = rule({ rule_id: "first", spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    })).mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finishNext = () => resolve(rule({ rule_id: "next", spec, targets: [] }));
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    const status = el.querySelector('#automation-submit-notice[role="status"]')!;
    setValue(goal, "첫 목표");
    setValue(el.querySelector("#automation-name"), "검토");
    await click(submit);
    const stop = buttonByText(el, t("automation.form.stopWaiting"))!;
    expect(linkedDescriptions(stop)).toContain(t("automation.form.aiSent"));
    await click(stop);
    expect(status.textContent).toBe(t("automation.form.waitStopped"));
    expect(document.activeElement).toBe(goal);
    expect(goal.value).toBe("첫 목표");
    expect(useAutomationStore.getState().draft).toMatchObject({ name: "검토", sessionIds: ["sess-a"] });
    expect(submit.disabled).toBe(true);
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    setValue(goal, "다음 목표");
    expect(submit.disabled).toBe(false);
    expect(submit.hasAttribute("aria-disabled")).toBe(false);
    await click(submit);
    expect(client.automationCreate.mock.calls.map(([{ spec }]) => spec.writer?.goal)).toEqual(["첫 목표", "다음 목표"]);
    await act(async () => finish());
    expect(goal.value).toBe("다음 목표");
    expect(useAutomationStore.getState().draft?.goal).toBe("다음 목표");
    expect(el.querySelector("#automation-form-error, .automation-creation-failure")).toBeNull();
    expect(status.textContent).toBe(t("automation.form.aiSent"));
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(useAutomationStore.getState().rules.map(r => r.rule_id)).toEqual(outcome === "성공" ? ["first"] : []);
    await act(async () => finishNext());
    expect(useAutomationStore.getState().draft).toBeNull();
  });

  it.each(["성공", "실패"])("AI 생성 재시도 대기를 중단하면 이전 실패 카드를 거두고 늦은 %s 뒤에도 되살리지 않는다", async outcome => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockRejectedValueOnce(new RpcClientError("BUSY", "try later"))
      .mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
        finish = () => {
          if (outcome === "실패") return reject(new RpcClientError("BUSY", "late error"));
          const created = rule({ rule_id: "retried", spec, targets: [] });
          client.automationList.mockResolvedValue({ rules: [created], history: [] });
          resolve(created);
        };
      }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    setValue(goal, "배포 검토");
    await click(submit);
    const card = el.querySelector<HTMLElement>(".automation-creation-failure")!;
    expect(card.textContent).toContain("try later");
    await click(buttonByText(card, t("automation.form.retryCreate")));
    await click(buttonByText(el, t("automation.form.stopWaiting")));
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.form.waitStopped"));
    expect(submit.disabled).toBe(true);
    expect(el.querySelector(".automation-creation-failure")).toBeNull();
    await act(async () => finish());
    await flush();
    expect(el.querySelector(".automation-creation-failure, #automation-form-error")).toBeNull();
    expect(goal.value).toBe("배포 검토");
    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe(t(outcome === "성공" ? "automation.form.showExisting" : "automation.form.create"));
    expect(client.automationCreate).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["직전", "성공"], ["직전", "실패"], ["직후", "성공"], ["직후", "실패"],
  ])("AI 생성 대기 중단 %s 입력 이벤트 없이 고친 목표를 늦은 %s 응답이 지우지 않는다", async (timing, outcome) => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "old error"));
        const created = rule({ spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    setValue(goal, "첫 목표");
    await click(submit);
    if (timing === "직전") goal.setRangeText("다음 목표", 0, goal.value.length);
    await click(buttonByText(el, t("automation.form.stopWaiting")));
    if (timing === "직후") goal.setRangeText("다음 목표", 0, goal.value.length);
    expect(goal.value).toBe("다음 목표");
    await act(async () => finish());
    expect(goal.value).toBe("다음 목표");
    expect(useAutomationStore.getState().draft?.goal).toBe("다음 목표");
    expect(document.activeElement).toBe(goal);
    expect(submit.disabled).toBe(false);
    expect(el.querySelector("#automation-form-error, .automation-creation-failure")).toBeNull();
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each(["성공", "실패"])("AI 생성 대기 중단 후 입력을 그대로 둬도 늦은 %s 응답이 초안을 지우지 않는다", async outcome => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "old error"));
        const created = rule({ rule_id: "first", spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    setValue(goal, "검토 목표");
    await click(submit);
    await click(buttonByText(el, t("automation.form.stopWaiting")));
    await act(async () => finish());
    expect(el.querySelector("#automation-goal")).toBe(goal);
    expect(goal.value).toBe("검토 목표");
    expect(useAutomationStore.getState().draft?.goal).toBe("검토 목표");
    expect(el.querySelector("#automation-form-error, .automation-creation-failure")).toBeNull();
    expect(submit.disabled).toBe(false);
    expect(submit.hasAttribute("aria-disabled")).toBe(false);
    if (outcome === "성공") expect(submit.textContent).toBe(t("automation.form.showExisting"));
    else {
      await click(submit);
      expect(client.automationCreate).toHaveBeenCalledTimes(2);
      expect(client.automationCreate.mock.calls[1]).toEqual(client.automationCreate.mock.calls[0]);
    }
  });

  it("생성 요청 중 취소했다 복원한 AI 초안은 이전 생성 응답이 와도 유지한다", async () => {
    const client = fakeClient({ rules: [], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => {
        const created = { ...rule({ rule_id: "created", spec }), targets: [] };
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = () => el.querySelector<HTMLTextAreaElement>("#automation-goal");
    setValue(goal(), "배포 전 검토");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    const discard = buttonByText(el, "초안 지우기");
    expect(discard).toBeDefined();
    expect(buttonByText(el, t("automation.form.cancel"))).toBeUndefined();
    const notice = el.querySelector('#automation-submit-notice[role="status"]')?.textContent;
    expect(notice).toContain("초안을 지워도 요청은 계속됩니다");
    expect(linkedDescriptions(discard!)).toContain(notice);
    await click(discard);
    expect(goal()).toBeNull();
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(notice);
    await click(buttonByText(el, t("automation.form.restoreDraft")));
    expect(goal()?.value).toBe("배포 전 검토");
    await act(async () => finish());
    expect(goal()?.value).toBe("배포 전 검토");
    expect(useAutomationStore.getState().draft?.goal).toBe("배포 전 검토");
    expect(useAutomationStore.getState().rules.map(item => item.rule_id)).toEqual(["created"]);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each(["success", "timeout"])("AI 생성 응답 후 목록 조회 중에는 생성 진행 안내를 바꾼다 (%s)", async outcome => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    let refresh!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        const created = { ...rule({ spec }), targets: [] };
        client.automationList.mockImplementationOnce(() => new Promise(done => {
          refresh = () => done({ rules: outcome === "success" ? [created] : [], history: [] });
        }));
        if (outcome === "success") resolve(created);
        else reject(new Error("timeout"));
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal, "첫 목표");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(submit);
    const status = el.querySelector('#automation-submit-notice[role="status"]')!;
    expect(status.textContent).toBe(t("automation.form.aiSent"));
    if (outcome === "success") setValue(goal, "다음 목표");
    await act(async () => finish());
    if (outcome === "success") {
      expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.createdEarlierSelected", { n: 1 }));
    } else {
      expect(el.querySelector('#automation-form-error[role="alert"]')?.textContent).toContain("timeout");
    }
    const during = status.textContent;
    const descriptions = linkedDescriptions(submit);
    await act(async () => refresh());
    expect(during).toBe(t("automation.list.loading"));
    expect(descriptions).toContain(t("automation.list.loading"));
    expect(status.textContent).not.toBe(during);
    expect(goal.value).toBe(outcome === "success" ? "다음 목표" : "첫 목표");
  });

  it("AI 생성 전 조회 중 대상을 바꾸면 늦은 조회 결과가 새 대상 안내를 덮지 않는다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 검토");
    let finish!: () => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ rules: [], history: [] });
    }));
    const submit = el.querySelector('button[type="submit"]');
    await click(submit);
    await click(el.querySelectorAll(".automation-picker-item input")[1]);
    act(() => useWorkbenchStore.getState().setToast("새 대상 안내"));
    await act(async () => finish());
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe("새 대상 안내");
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.target).toEqual({ kind: "sessions", session_ids: ["sess-a", "sess-b"] });
  });

  it.each(["성공", "실패"])("AI 생성 중 대상 변경 후 새 안내를 이전 대상의 늦은 %s 응답이 덮지 않는다", async outcome => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "실패") return reject(new RpcClientError("BUSY", "previous error"));
        const created = rule({ spec, targets: [] });
        client.automationList.mockResolvedValue({ rules: [created], history: [] });
        resolve(created);
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 검토");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec.target).toEqual({ kind: "sessions", session_ids: ["sess-a"] });
    await click(el.querySelectorAll(".automation-picker-item input")[1]);
    act(() => useWorkbenchStore.getState().setToast("새 대상 안내"));
    await act(async () => finish());
    expect(useAutomationStore.getState().draft).toMatchObject({ goal: "배포 검토", sessionIds: ["sess-a", "sess-b"] });
    expect(el.querySelector("#automation-form-error, .automation-creation-failure")).toBeNull();
    expect(useWorkbenchStore.getState().toast).toBe("새 대상 안내");
    expect(useAutomationStore.getState().rules).toHaveLength(outcome === "성공" ? 1 : 0);
  });

  it.each(["sessions", "all"])("늦은 생성 응답은 제출한 범위를 알리고 새 목표·대상과 기존 규칙을 보존한다 (%s)", async kind => {
    const existing = rule();
    const client = fakeClient({ rules: [existing], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => {
        const created = { ...rule({ rule_id: "new-rule", spec }), targets: [] };
        client.automationList.mockResolvedValue({ rules: [created, existing], history: [] });
        resolve(created);
      };
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const target = (value: string) => el.querySelector(`input[name="automation-target"][value="${value}"]`);
    if (kind === "all") await click(target("all"));
    else await click(el.querySelectorAll(".automation-picker-item input")[1]);
    setValue(goal, "첫 작업 검토");
    await click(el.querySelector('button[type="submit"]'));
    if (kind === "all") await click(target("sessions"));
    else await click(el.querySelectorAll(".automation-picker-item input")[1]);
    setValue(goal, "다음 작업 준비");
    await act(async () => finish());
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("다음 작업 준비");
    expect(useAutomationStore.getState().draft).toMatchObject({
      goal: "다음 작업 준비", targetKind: "sessions", sessionIds: ["sess-a"],
    });
    expect(useWorkbenchStore.getState().toast).toBe(kind === "all"
      ? t("automation.form.createdEarlierAll") : t("automation.form.createdEarlierSelected", { n: 2 }));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(useAutomationStore.getState().rules.map(r => r.spec)).toEqual([
      expect.objectContaining({
        writer: expect.objectContaining({ goal: "첫 작업 검토" }),
        target: kind === "all" ? { kind } : { kind, session_ids: ["sess-a", "sess-b"] },
      }), existing.spec,
    ]);
  });

  it.each(["rule", "once", "ai"] as const)("늦은 생성 응답은 화면을 다시 열어 편집한 다른 규칙의 초안을 보존한다 (%s)", async kind => {
    const existing = rule();
    const client = fakeClient({ rules: [existing], history: [] },
      kind === "ai" ? { base_url: "http://localhost/v1", model: "local", has_key: false } : null);
    let finish!: () => void;
    if (kind !== "once") {
      client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
        finish = () => resolve({ ...rule({ rule_id: "new-rule", spec }), targets: [] });
      }));
    } else {
      client.scheduleCreate.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ schedule_id: "new-schedule" });
      }));
    }
    let el = await render(client);
    if (kind === "once") await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    if (kind === "ai") await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector(kind === "ai" ? "#automation-goal" : "#automation-text"), "첫 요청");
    await click(el.querySelector('.automation-form button[type="submit"]'));
    leave();
    el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    await click(buttonByText(el, t("automation.history.replaceDraft")));
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(existing.rule_id);
    setValue(el.querySelector("#automation-text"), "아직 저장하지 않은 수정");
    await act(async () => finish());
    leave();
    el = await render(client);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("아직 저장하지 않은 수정");
    expect(useAutomationStore.getState().draft?.editingRuleId).toBe(existing.rule_id);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["rule", "once"] as const)("새 초안을 연 뒤 이전 생성 요청이 실패하면 그 초안에 오류나 재시도 대상을 붙이지 않는다 (%s)", async kind => {
    const client = fakeClient();
    let fail!: (error: Error) => void;
    if (kind === "rule") client.automationCreate.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    else client.scheduleCreate.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const el = await render(client);
    if (kind === "once") await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    setValue(el.querySelector("#automation-text"), "첫 요청");
    await click(el.querySelector('button[type="submit"]'));
    await click(buttonByText(el, t("automation.form.cancel")));
    setValue(el.querySelector("#automation-text"), "다음 규칙");
    await act(async () => fail(new RpcClientError("BUSY", "try again later", true)));
    expect(el.querySelector(".automation-form [role=alert]")).toBeNull();
    expect(useWorkbenchStore.getState().toast).toContain("try again later");
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("다음 규칙");
    expect(useAutomationStore.getState().draft?.sessionIds).toEqual(["sess-a"]);
  });

  it("화면을 다시 열고 제출한 초안을 고치지 않았으면 성공 응답 뒤 폼도 초기화한다", async () => {
    const client = fakeClient();
    let finish!: () => void;
    client.automationCreate.mockImplementationOnce(({ spec }) => new Promise(resolve => {
      finish = () => resolve({ ...rule({ spec }), targets: [] });
    }));
    let el = await render(client);
    setValue(el.querySelector("#automation-text"), "완료할 요청");
    await click(el.querySelector('button[type="submit"]'));
    leave();
    el = await render(client);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("완료할 요청");
    await act(async () => finish());
    expect(el.querySelector<HTMLTextAreaElement>("#automation-text")?.value).toBe("");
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

  it.each([false, true])("AI 규칙 대상 초과 시 오류를 연결하고 선택을 고칠 곳으로 초점을 옮긴다 (검색으로 숨김 %s)", async hidden => {
    const ids = Array.from({ length: 65 }, (_, i) => `p${i}`);
    let split = 0;
    const tree = gridLayout(ids.map(id => makeLeaf(id, `view-${id}`)), () => `split-${++split}`);
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "work", title: "work", root: tree }],
      panes: Object.fromEntries(ids.map(id => [id, pane(id)])),
    });
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(16); return 0; });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    setValue(el.querySelector("#automation-goal"), "배포 전 검토");
    await click(el.querySelector(".automation-picker-head button"));
    expect(el.querySelectorAll(".automation-picker-item input:checked")).toHaveLength(65);
    const group = el.querySelector(".automation-picker")!.closest("fieldset")!;
    if (hidden) setValue(group.querySelector('input[type="search"]'), "no-such-terminal");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    submit.focus();
    await click(submit);
    const alert = el.querySelector("#automation-form-error")!;
    expect(alert.textContent).toBe(t("automation.error.targetsMany"));
    expect(client.automationCreate).not.toHaveBeenCalled();
    const control = group.querySelector(hidden ? ".automation-selection button[aria-pressed]" : ".automation-picker-item input:checked")!;
    expect(document.activeElement).toBe(control);
    expect(group.getAttribute("aria-describedby")).toBe(alert.id);
    if (hidden) await click(control);
    await click(group.querySelector(".automation-picker-item input:checked"));
    expect(group.hasAttribute("aria-describedby")).toBe(false);
    expect(alert.isConnected).toBe(false);
  });

  it("AI 규칙 대상 누락 시 초점이 이동한 터미널 그룹에 오류를 연결하고 선택하면 해제한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(16); return 0; });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    setValue(el.querySelector("#automation-goal"), "배포 전 검토");
    for (const box of el.querySelectorAll(".automation-picker-item input:checked")) await click(box);
    await click(el.querySelector('.automation-form button[type="submit"]'));
    const first = el.querySelector<HTMLInputElement>(".automation-picker-item input")!;
    const group = first.closest("fieldset")!;
    const alert = el.querySelector("#automation-form-error")!;
    expect(document.activeElement).toBe(first);
    expect(group.querySelector("legend")?.textContent).toContain(t("automation.form.target"));
    expect(alert.textContent).toBe(t("automation.error.targets"));
    expect(group.getAttribute("aria-describedby")).toBe(alert.id);
    await click(first);
    expect(group.hasAttribute("aria-describedby")).toBe(false);
    expect(alert.isConnected).toBe(false);
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it.each(["ko", "en"] as const)("AI 설정의 간격 오류는 다른 값을 고쳐도 남고 수정한 값으로 저장된다 (%s)", async language => {
    useI18nStore.setState({ language });
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(16); return 0; });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    await click(el.querySelector('input[name="automation-trigger"][value="every"]'));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const interval = el.querySelector<HTMLInputElement>("#automation-every")!;
    setValue(goal, "작성 중인 목표");
    setValue(interval, "0");
    await click(el.querySelector('button[type="submit"]'));
    const alert = () => el.querySelector<HTMLElement>("#automation-form-error");
    expect(alert()?.textContent).toBe(t("automation.error.interval"));
    expect(interval.getAttribute("aria-invalid")).toBe("true");
    expect(interval.getAttribute("aria-errormessage")).toBe(alert()?.id);
    expect(client.automationCreate).not.toHaveBeenCalled();

    setValue(goal, "수정한 목표를 보존한다");
    expect(alert()?.textContent).toBe(t("automation.error.interval"));
    expect(interval.getAttribute("aria-invalid")).toBe("true");
    setValue(interval, "00");
    expect(alert()?.textContent).toBe(t("automation.error.interval"));
    setValue(interval, "5");
    expect(alert()).toBeNull();
    expect(interval.hasAttribute("aria-invalid")).toBe(false);
    expect(goal.value).toBe("수정한 목표를 보존한다");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.writer?.goal).toBe("수정한 목표를 보존한다");
    expect(client.automationCreate.mock.calls[0][0].spec.trigger).toMatchObject({ kind: "every", interval_ms: 300_000 });
  });

  it.each(["ko", "en"] as const)("AI 목표의 바이트 사용량과 한도를 입력칸 설명에 한 번만 연결한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const counter = (bytes: number) => t("automation.plan.bytes", { bytes, max: 4000 });
    expect(linkedDescriptions(goal)).toContain(counter(0));
    setValue(goal, "가🙂");
    expect(linkedDescriptions(goal)).toContain(counter(7));
    setValue(goal, "가".repeat(1334));
    expect(linkedDescriptions(goal)).toContain(t("automation.form.goal.tooLong", { bytes: 4002, max: 4000 }));
    expect(linkedDescriptions(goal)).not.toContain(counter(4002));
    setValue(goal, "가".repeat(1333) + "a");
    expect(linkedDescriptions(goal)).toEqual([counter(4000), t("automation.form.goal.hint")]);
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  it.each(["", " \u200b\n "])("제출 직전 입력 이벤트 없이 비워진 AI 목표는 첫 제출에서 필수 입력 오류를 알린다 (%j)", async value => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    setValue(goal, "배포 검토");
    goal.setRangeText(value, 0, goal.value.length);
    await act(async () => { goal.form!.requestSubmit(); });
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(goal.value).toBe(value);
    expect(document.activeElement).toBe(goal);
    expect(goal.getAttribute("aria-invalid")).toBe("true");
    expect(linkedDescriptions(goal)).toContain(t("automation.error.goal"));
    setValue(goal, "수정한 목표");
    expect(goal.hasAttribute("aria-invalid")).toBe(false);
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.writer?.goal).toBe("수정한 목표");
  });

  it.each(["", " \u200b\n\u200d ", "\u0085"])("보이지 않는 문자뿐인 AI 목표는 제출하지 않고 수정한 목표의 결합 문자는 보존한다 (%j)", async value => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    setValue(goal, value);
    submit.focus();
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(goal);
    expect(goal.getAttribute("aria-invalid")).toBe("true");
    expect(goal.getAttribute("aria-errormessage")).toBe("automation-form-error");
    expect(el.querySelector("#automation-form-error[role=alert]")?.textContent).toContain(t("automation.error.goal"));
    expect(linkedDescriptions(goal)).toContain(t("automation.error.goal"));
    expect(submit.disabled).toBe(false);

    const corrected = "👩‍💻 테스트 결과 요약";
    setValue(goal, corrected);
    expect(goal.hasAttribute("aria-errormessage")).toBe(false);
    expect(el.querySelector("#automation-form-error")).toBeNull();
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.writer?.goal).toBe(corrected);
  });

  it.each(["ko", "en"] as const)("AI 규칙의 CLI 선택이 비면 첫 체크박스에 오류를 연결하고 선택 후 해제한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 전 검토");
    const advanced = el.querySelector<HTMLDetailsElement>(".automation-advanced")!;
    await click(advanced.querySelector("summary"));
    await click(advanced.querySelector('input[name="automation-agents"][value="only"]'));
    await click(advanced.querySelector("summary"));
    const first = advanced.querySelector<HTMLInputElement>(".automation-agent-list input")!;
    const group = first.closest("fieldset")!;
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    submit.focus();
    await act(async () => { submit.form!.requestSubmit(submit); });
    act(() => frames.splice(0).forEach(callback => callback(16)));
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(advanced.open).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(linkedDescriptions(first)).toContain(t("automation.error.agents"));
    expect(group.getAttribute("aria-invalid")).toBe("true");
    expect(group.getAttribute("aria-errormessage")).toBe("automation-form-error");

    await click(first);
    expect(first.hasAttribute("aria-describedby")).toBe(false);
    expect(group.hasAttribute("aria-invalid")).toBe(false);
    expect(group.hasAttribute("aria-errormessage")).toBe(false);
    expect(el.querySelector("#automation-form-error")).toBeNull();
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
  });

  it.each(["ko", "en"] as const)("AI 목표 오류를 입력 칸에서 고치고 작성한 원문을 저장한다 (%s)", async (language) => {
    useI18nStore.setState({ language });
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const describedBy = () => (goal.getAttribute("aria-describedby") ?? "").split(/\s+/)
      .map(id => document.getElementById(id)?.textContent ?? "").join(" ");

    setValue(goal, "   ");
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(goal.getAttribute("aria-invalid")).toBe("true");
    expect(goal.getAttribute("aria-errormessage")).toBe("automation-form-error");
    expect(describedBy()).toContain(t("automation.error.goal"));

    const tooLong = "가".repeat(1334);
    setValue(goal, tooLong);
    expect(goal.getAttribute("aria-errormessage")).toBe("automation-goal-error");
    expect(el.querySelector("#automation-form-error")).toBeNull();
    submit.focus();
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(goal.value).toBe(tooLong);
    expect(document.activeElement?.id).toBe(goal.id);
    expect(goal.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(goal.getAttribute("aria-errormessage")!)).toBe(el.querySelector("#automation-goal-error"));
    expect(describedBy()).toMatch(language === "ko" ? /4002바이트.*4000바이트/ : /4002 bytes.*4000 bytes/);

    setValue(goal, "첫 단계\0다음 단계");
    submit.focus();
    await click(submit);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(document.activeElement?.id).toBe(goal.id);
    expect(describedBy()).toContain("NUL");
    expect(goal.value.slice(goal.selectionStart, goal.selectionEnd)).toBe("\0");

    const atLimit = "가".repeat(1333) + "a";
    setValue(goal, atLimit);
    expect(goal.getAttribute("aria-invalid")).not.toBe("true");
    expect(goal.hasAttribute("aria-errormessage")).toBe(false);
    expect(describedBy()).not.toMatch(/NUL|4002/);
    await click(submit);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.writer?.goal).toBe(atLimit);
  });

  it("AI 설정을 연 뒤 연결 입력으로 이동하면 다음 프레임에도 그곳에서 계속 입력한다", async () => {
    const el = await render(fakeClient());
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    expect(document.activeElement?.id).toBe("automation-goal");
    const url = el.querySelector<HTMLInputElement>("#automation-ai-url")!;
    url.focus();
    act(() => frames.forEach(callback => callback(16)));
    expect(document.activeElement?.id).toBe(url.id);
  });

  it.each([
    "   ",
    "HTTP 503 Service Unavailable: try later: client -p [redacted]",
  ])("AI 연결 확인 실패 사유(%s) 또는 재시도 안내를 표시하고 성공 후 오류를 지운다", async message => {
    const client = fakeClient({ rules: [], history: [] }, {
      base_url: "https://api.example.com/v1", model: "gpt-test", has_key: true,
    });
    client.automationAiTest.mockResolvedValueOnce({ ok: false, message, elapsed_ms: 5 });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, t("automation.ai.test")));
    // 진단 화면은 원인을 우리말로 읽고 데몬 원문을 괄호에 남긴다.
    const expected = message.trim()
      ? t("automation.ai.test.failed", { message: message.startsWith("HTTP 503")
        ? `AI 공급자가 일시적으로 응답하지 않습니다 (${message})` : message })
      : t("automation.ai.test.noDetails");
    expect(el.querySelector(".automation-ai-note[role=alert]")?.textContent).toBe(expected);
    expect(buttonByText(el, t("automation.ai.test"))?.disabled).toBe(false);

    await click(buttonByText(el, t("automation.ai.test")));
    expect(client.automationAiTest).toHaveBeenCalledTimes(2);
    expect(el.querySelector(".automation-ai-note[role=alert]")).toBeNull();
    expect(el.querySelector(".automation-ai-note[role=status]")?.textContent).toContain("OK");
  });

  it("잘못된 연결 확인 응답으로 AI 규칙 생성을 허용하지 않고 정상 재확인 뒤에만 잠금을 푼다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    client.automationAiTest.mockResolvedValueOnce({ ok: "false" as unknown as boolean, message: "", elapsed_ms: 1 });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "배포 검토");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    await click(buttonByText(el, t("automation.ai.test")));
    expect(el.querySelector(".automation-ai-note[role=alert]")?.textContent).toBe(t("automation.ai.test.noDetails"));
    expect(submit.disabled).toBe(true);
    expect(client.automationCreate).not.toHaveBeenCalled();
    await click(buttonByText(el, t("automation.ai.test")));
    expect(submit.disabled).toBe(false);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("배포 검토");
  });

  it("AI 연결 확인을 연속 클릭해도 첫 응답 전에 중복 성공을 표시하지 않고 실패 후 재시도한다", async () => {
    const client = fakeClient({ rules: [], history: [] }, {
      base_url: "http://localhost/v1", model: "local", has_key: false,
    });
    let fail!: () => void;
    client.automationAiTest.mockImplementationOnce(() => new Promise(resolve => {
      fail = () => resolve({ ok: false, message: "offline", elapsed_ms: 50 });
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const check = buttonByText(el, t("automation.ai.test"))!;
    await act(async () => {
      check.click();
      check.click();
    });
    const pending = {
      requests: client.automationAiTest.mock.calls.length,
      locked: check.getAttribute("aria-disabled"),
      success: el.querySelector(".automation-ai-note[role=status]")?.textContent?.includes("OK") ?? false,
    };
    await act(async () => fail());
    expect(el.querySelector(".automation-ai-note[role=alert]")?.textContent).toContain("offline");
    expect(pending).toEqual({ requests: 1, locked: "true", success: false });
    await click(buttonByText(el, t("automation.ai.test")));
    expect(client.automationAiTest).toHaveBeenCalledTimes(2);
    expect(el.querySelector(".automation-ai-note[role=alert]")).toBeNull();
    expect(el.querySelector(".automation-ai-note[role=status]")?.textContent).toContain("OK");
  });

  it("AI 연결 저장 중 연속 제출을 막고 공백 오류 후 입력을 유지한 채 재시도한다", async () => {
    const client = fakeClient();
    let rejectSave!: (error: Error) => void;
    client.automationAiSet.mockReturnValueOnce(new Promise((_, reject) => { rejectSave = reject; }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const panel = el.querySelector<HTMLElement>(".automation-ai")!;
    setValue(panel.querySelector("#automation-ai-url"), "http://localhost/v1");
    setValue(panel.querySelector("#automation-ai-model"), "local");
    const save = buttonByText(panel, t("automation.ai.save"))!;
    await act(async () => {
      save.click();
      save.click();
    });
    expect(client.automationAiSet).toHaveBeenCalledTimes(1);
    expect(panel.getAttribute("aria-busy")).toBe("true");
    expect(buttonByText(panel, t("automation.ai.saving"))?.disabled).toBe(true);
    await act(async () => rejectSave(new Error("   ")));
    expect(panel.querySelector("[role=alert]")?.textContent).toBe(t("automation.ai.changeUnconfirmed"));
    expect(client.automationAiTest).not.toHaveBeenCalled();
    expect(buttonByText(panel, t("automation.ai.save"))?.disabled).toBe(false);
    await click(buttonByText(panel, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledTimes(2);
    expect(client.automationAiSet.mock.calls[1]).toEqual(client.automationAiSet.mock.calls[0]);
    expect(client.automationAiTest).toHaveBeenCalledTimes(1);
    expect(panel.querySelector("[role=alert]")).toBeNull();
    expect(panel.getAttribute("aria-busy")).toBe("false");
    expect(panel.querySelector(".automation-ai-note[role=status]")?.textContent).toContain("OK");
  });

  it.each(["?test=1", "#models", "#"])("AI 연결 주소에 %s가 있으면 조회와 저장을 막고 수정 후 연결을 확인한다", async suffix => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const panel = el.querySelector<HTMLElement>(".automation-ai")!;
    const url = panel.querySelector<HTMLInputElement>("#automation-ai-url")!;
    setValue(url, "https://api.example.com/v1" + suffix);
    setValue(panel.querySelector("#automation-ai-model"), "local");
    // 키가 없어서 자동 조회를 건너뛰는 경우와 구분한다.
    const key = panel.querySelector<HTMLInputElement>("#automation-ai-key")!;
    setValue(key, "sk-test");
    blur(key);
    await flush();
    expect(client.automationAiModels).not.toHaveBeenCalled();
    const load = buttonByText(panel, t("automation.ai.models.load"))!;
    expect(load.disabled).toBe(true);
    await click(load);
    expect(client.automationAiModels).not.toHaveBeenCalled();
    await click(buttonByText(panel, t("automation.ai.save")));
    expect(client.automationAiSet).not.toHaveBeenCalled();
    expect(client.automationAiTest).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(url);
    expect(url.getAttribute("aria-invalid")).toBe("true");
    const alert = panel.querySelector("[role=alert]")!;
    expect(url.getAttribute("aria-errormessage")).toBe(alert.id);
    expect(alert.textContent).toContain(suffix[0]);

    setValue(url, "https://api.example.com/v1");
    expect(load.disabled).toBe(false);
    blur(url);
    await flush();
    expect(client.automationAiModels).toHaveBeenCalledTimes(1);
    expect(client.automationAiModels).toHaveBeenCalledWith({ base_url: url.value, api_key: "sk-test" });
    expect(url.hasAttribute("aria-invalid")).toBe(false);
    expect(panel.querySelector("[role=alert]")).toBeNull();
    await click(buttonByText(panel, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledTimes(1);
    expect(client.automationAiSet.mock.calls[0][0].base_url).toBe("https://api.example.com/v1");
    expect(client.automationAiTest).toHaveBeenCalledTimes(1);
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
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.error.aiConnection"));
    await click(buttonByText(el, t("automation.ai.jump")));
    expect(document.activeElement?.id).toBe("automation-ai-url");
    expect(client.automationCreate).not.toHaveBeenCalled();

    // 연결: 잘못된 주소는 보내기 전에 막고, 저장하면 곧바로 불러 본다.
    setValue(el.querySelector("#automation-ai-url"), "api.example.com/v1");
    setValue(el.querySelector("#automation-ai-model"), "gpt-test");
    await click(buttonByText(el, t("automation.ai.save")));
    expect(el.querySelector(".automation-ai-note")?.textContent).toBe(t("automation.ai.error.url"));
    const address = el.querySelector("#automation-ai-url")!;
    expect(document.getElementById(address.getAttribute("aria-errormessage")!)?.textContent).toBe(t("automation.ai.error.url"));
    expect(client.automationAiSet).not.toHaveBeenCalled();
    setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v1/chat/completions");
    expect(address.hasAttribute("aria-errormessage")).toBe(false);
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
    const saveConnection = buttonByText(el, t("automation.ai.save"))!;
    expect(linkedDescriptions(saveConnection)).toEqual([t("automation.ai.key.moved"), t("automation.ai.privacy")]);
    expect(linkedDescriptions(el.querySelector("#automation-ai-key")!)).toContain(t("automation.ai.key.moved"));
    setValue(el.querySelector("#automation-ai-key"), "sk-other");
    expect(el.textContent).not.toContain(t("automation.ai.key.moved"));
    expect(linkedDescriptions(saveConnection)).toEqual([t("automation.ai.privacy")]);
    await click(buttonByText(el, t("automation.form.cancel")));

    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    const spec = client.automationCreate.mock.calls[0][0].spec;
    expect(spec.writer).toEqual({ goal: "Finish the CSV importer", suggest_commits: true });
    expect(spec.text).toBe("");
    expect(spec.steps).toBeNull();
    expect(spec.max_fires).toBe(20);
    expect(spec.agents).toEqual([]);
  });

  it("AI 규칙을 만들 때 현재 CLI를 제외한 잔여량 있는 AI를 기본으로 자동 예약한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    useWorkbenchStore.setState(({ panes }) => ({ panes: { ...panes, a: { ...panes.a, cwd: "/work" } } }));
    const candidate: handoff.HandoffCandidate = {
      kind: "claude", provider: "claude", program: "/tools/claude", interpreter: null,
      selection: { model: "", effort: "" }, quota: "available",
    };
    const codex: handoff.HandoffCandidate = { ...candidate, kind: "codex", provider: "codex", program: "/tools/codex" };
    vi.spyOn(handoff, "handoffCandidates").mockResolvedValue([candidate, { ...codex, quota: "unknown" }, codex]);
    const controller = { handoffRules: vi.fn().mockResolvedValue([]), reserveHandoff: vi.fn().mockResolvedValue([]) };
    const el = await render(client, controller);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "Finish the parser");
    const select = el.querySelector<HTMLSelectElement>("#automation-handoff")!;
    expect(select.value).toBe("auto");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(controller.reserveHandoff).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess-a", agent: "claude" }), codex, expect.any(String), false, "r-1",
    );
  });

  it("인계 모델을 바꾸면 모델별 잔여량을 미리보기에 반영하고 저장한 모델로 예약한다", async () => {
    const { handoffModels } = usePreferences.getState();
    usePreferences.setState({ handoffModels: {} });
    try {
      const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
      useWorkbenchStore.setState(({ panes }) => ({ panes: { ...panes, a: { ...panes.a, cwd: "/work" } } }));
      const window = { label: "5h", resetsAt: null, windowDurationMinutes: 300, used: null, limit: null };
      const candidate: handoff.HandoffCandidate = {
        kind: "codex", provider: "codex", program: "/tools/codex", interpreter: null,
        selection: { model: "", effort: "" }, quota: "available",
        usage: { provider: "codex", displayName: "Codex", status: "ready", observedAt: Date.now() / 1000,
          reasonCode: null, detail: null, plan: null, windows: [
            { ...window, id: "5h", usedPercent: 20, remainingPercent: 80 },
            { ...window, id: "model-scoped:gpt-6-luna", usedPercent: 100, remainingPercent: 0 },
          ] },
      };
      const discover = vi.spyOn(handoff, "handoffCandidates").mockImplementation(async () => [
        handoff.withHandoffModel(candidate, usePreferences.getState().handoffModels.codex ?? candidate.selection),
      ]);
      const controller = { handoffRules: vi.fn().mockResolvedValue([]), reserveHandoff: vi.fn().mockResolvedValue([]) };
      const el = await render(client, controller);
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      setValue(el.querySelector("#automation-goal"), "Finish the parser");
      const section = el.querySelector("#automation-handoff")!.closest("fieldset")!;
      const preview = () => section.querySelector('[role="status"]')?.textContent;
      await act(async () => section.querySelector<HTMLSelectElement>("#automation-handoff")!.focus());
      expect(preview()).toContain("→ Codex");
      const models = section.querySelector<HTMLDetailsElement>(".handoff-model-settings")!;
      await act(async () => { models.open = true; models.dispatchEvent(new Event("toggle")); });
      const select = models.querySelector("select")!;
      const choose = (model: string) => act(() => {
        select.value = model;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const calls = discover.mock.calls.length;
      choose("gpt-6-luna");
      expect(preview()).toContain(t("automation.handoff.noneAvailable"));
      choose("gpt-6.2-sol");
      expect(preview()).toContain("→ Codex");
      expect(discover).toHaveBeenCalledTimes(calls);
      await click(el.querySelector('button[type="submit"]'));
      expect(controller.reserveHandoff.mock.calls[0][1].selection.model).toBe("gpt-6.2-sol");
    } finally {
      act(() => usePreferences.setState({ handoffModels }));
    }
  });

  it("자동 전환 후보가 없어도 AI 규칙은 저장하고 예약이 없음을 알린다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    useWorkbenchStore.setState(({ panes }) => ({ panes: { ...panes, a: { ...panes.a, cwd: "/work" } } }));
    vi.spyOn(handoff, "handoffCandidates").mockResolvedValue([]);
    const controller = { handoffRules: vi.fn().mockResolvedValue([]), reserveHandoff: vi.fn().mockResolvedValue([]) };
    const el = await render(client, controller);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "Finish the parser");
    expect(el.querySelector<HTMLSelectElement>("#automation-handoff")?.value).toBe("auto");
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(controller.reserveHandoff).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.handoff.noQuotaYet", { n: 1 }));
  });

  it("한도 전환은 4번 묶음에 모여 있고, 모델 기본값은 펼쳐 고르면 바로 저장되며 Enter로 규칙을 만들지 않는다", async () => {
    usePreferences.setState({ handoffModels: {} });
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "local", has_key: false });
    vi.spyOn(handoff, "handoffCandidates").mockResolvedValue([]);
    const controller = { handoffRules: vi.fn().mockResolvedValue([]), reserveHandoff: vi.fn().mockResolvedValue([]) };
    const el = await render(client, controller);
    const select = el.querySelector<HTMLSelectElement>("#automation-handoff")!;
    const section = select.closest("fieldset")!;
    expect(section.querySelector("legend")?.textContent).toContain(t("automation.handoff.onLimit"));
    // AI가 쓰지 않는 규칙은 고를 수 없고 까닭을 보인다.
    expect(select.disabled).toBe(true);
    expect(section.textContent).toContain(t("automation.handoff.needsAi"));
    expect(section.querySelector<HTMLDetailsElement>(".automation-handoff-details")?.open).toBe(false);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    expect(select.disabled).toBe(false);
    expect(section.textContent).not.toContain(t("automation.handoff.needsAi"));
    expect(section.querySelector<HTMLDetailsElement>(".automation-handoff-details")?.open).toBe(true);

    // 모델 칸은 펼칠 때 그린다(칸마다 설치된 CLI를 조회한다).
    const models = section.querySelector<HTMLDetailsElement>(".handoff-model-settings")!;
    expect(models.querySelector("summary")?.textContent).toBe(t("automation.handoff.models"));
    expect(models.querySelector("fieldset")).toBeNull();
    act(() => {
      models.open = true;
      models.dispatchEvent(new Event("toggle"));
    });
    await flush();
    const [codex, claude] = models.querySelectorAll("fieldset");
    const choose = (target: HTMLSelectElement, value: string) => act(() => {
      target.value = value;
      target.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // Claude Code는 /model 목록 그대로(기본값 Opus 5.5가 맨 앞) 고르고, 목록에 없는 Codex 모델은 직접 입력한다.
    const claudeOptions = [...claude.querySelectorAll("select")[0].options];
    expect(claudeOptions.map(option => option.value)).toEqual(["", "claude-opus-5-5", "claude-fable-5-1", "claude-haiku-4-5-20251001",
      "claude-sonnet-5", "claude-opus-5", "claude-fable-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6", "<typed>"]);
    expect(claudeOptions.slice(1, -1).map(option => option.textContent)).toEqual(["Opus 5.5", "Fable 5.1", "Haiku 4.5", "Sonnet 5",
      "Opus 5", "Fable 5", "Opus 4.8", "Opus 4.7", "Opus 4.6", "Sonnet 4.6"]);
    choose(claude.querySelectorAll("select")[0], "claude-opus-5-5");
    expect(usePreferences.getState().handoffModels.claude).toEqual({ model: "claude-opus-5-5", effort: "" });
    const [codexModelPick, codexEffort] = codex.querySelectorAll("select");
    // GPT는 고정 목록이고, 추론 강도는 모델마다 Codex가 받는 것만 보인다.
    expect([...codexModelPick.options].map(option => option.value))
      .toEqual(["", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol",
        "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-luna", "<typed>"]);
    const efforts = () => [...codexEffort.options].map(option => option.value);
    choose(codexModelPick, "gpt-6.3-astra");
    expect(efforts()).toEqual(["", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "<typed>"]);
    choose(codexModelPick, "gpt-6-luna");
    expect(efforts()).toEqual(["", "low", "medium", "high", "xhigh", "max", "<typed>"]);
    choose(codexModelPick, "gpt-6.2-sol");
    expect(efforts()).toEqual(["", "low", "medium", "high", "xhigh", "max", "ultra", "<typed>"]);
    expect(codex.querySelector("input")).toBeNull();
    choose(codexModelPick, "<typed>");
    const codexModel = codex.querySelector("input")!;
    setValue(codexModel, "example-codex");
    choose(codexEffort, "high");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => { codexModel.dispatchEvent(enter); });
    expect(enter.defaultPrevented).toBe(true);
    expect(usePreferences.getState().handoffModels).toEqual({
      claude: { model: "claude-opus-5-5", effort: "" }, codex: { model: "example-codex", effort: "high" },
    });
    expect(client.automationCreate).not.toHaveBeenCalled();
    act(() => usePreferences.setState({ handoffModels: {} }));
  });

  it("한도 전환 미리보기에서 모든 대상에 이미 예약이 있으면 기존 예약을 보이고 저장해도 추가하지 않는다", async () => {
    const aiRule = rule({ spec: { ...rule().spec, writer: { goal: "Finish the parser" }, text: "" } });
    const client = fakeClient({ rules: [aiRule], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    useWorkbenchStore.setState(({ panes }) => ({ panes: { ...panes, a: { ...panes.a, cwd: "/work" } } }));
    const armed: HandoffRule = { automation_rule_id: aiRule.rule_id, source_id: "sess-a", request_id: "q-1", provider: "codex", status: "armed" };
    useHandoffRules.setState({ rules: { "sess-a": armed } });
    vi.spyOn(handoff, "handoffCandidates").mockResolvedValue([]);
    const controller = { handoffRules: vi.fn().mockResolvedValue([armed]), reserveHandoff: vi.fn().mockResolvedValue([]) };
    const el = await render(client, controller);
    await click(buttonByText(el, t("automation.list.edit")));
    await flush();
    const select = el.querySelector<HTMLSelectElement>("#automation-handoff")!;
    const section = select.closest("fieldset")!;
    expect(select.disabled).toBe(false);
    expect(section.textContent).toContain(t("automation.handoff.current", { list: "claude → Codex" }));
    act(() => {
      select.value = "auto";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(section.querySelector('[role="status"]')?.textContent).toBe(t("automation.handoff.alreadyReserved"));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(controller.handoffRules).toHaveBeenCalledWith({ action: "list" });
    expect(controller.reserveHandoff).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.saved"));
  });

  it("한도 전환 미리보기는 다른 규칙과의 충돌을 알리고 예약이 풀리면 저장할 경로만 표시한다", async () => {
    const aiRule = rule({ spec: { ...rule().spec, target: { kind: "all" }, writer: { goal: "Finish the parser" }, text: "" } });
    const client = fakeClient({ rules: [aiRule], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    useWorkbenchStore.setState(({ panes }) => ({ panes: {
      a: { ...panes.a, cwd: "/first" },
      b: { ...panes.b, cwd: "/second", agent: { ...claudeAgent, agent: "codex" }, terminalTitle: "second" },
    } }));
    const own: HandoffRule = { automation_rule_id: aiRule.rule_id, source_id: "sess-a", request_id: "q-a", provider: "codex", status: "armed" };
    const other: HandoffRule = { automation_rule_id: "another-rule", source_id: "sess-b", request_id: "q-b", provider: "claude", status: "armed" };
    useHandoffRules.setState({ rules: { "sess-a": own, "sess-b": other } });
    const claude: handoff.HandoffCandidate = {
      kind: "claude", provider: "claude", program: "/tools/claude", interpreter: null,
      selection: { model: "", effort: "" }, quota: "available",
    };
    vi.spyOn(handoff, "handoffCandidates").mockResolvedValue([claude]);
    const controller = {
      handoffRules: vi.fn().mockResolvedValueOnce([own, other]).mockResolvedValue([own]),
      reserveHandoff: vi.fn().mockResolvedValue([own]),
    };
    const el = await render(client, controller);
    await click(buttonByText(el, t("automation.list.edit")));
    const select = el.querySelector<HTMLSelectElement>("#automation-handoff")!;
    const section = select.closest("fieldset")!;
    act(() => {
      select.value = "auto";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    const conflict = t("automation.handoff.conflict", { terminal: "second" });
    expect(section.querySelector('[role="status"]')?.textContent).toBe(conflict);
    await click(el.querySelector('button[type="submit"]'));
    expect(el.textContent).toContain(t("automation.error.request", { message: conflict }));
    expect(client.automationUpdate).not.toHaveBeenCalled();

    act(() => useHandoffRules.setState({ rules: { "sess-a": own } }));
    const route = `${t("terminal.agent.codex")} → ${t("terminal.agent.claude")}`;
    expect(section.querySelector('[role="status"]')?.textContent).toBe(`${t("automation.handoff.scope")} · ${route}`);
    expect(section.textContent).toContain(t("automation.handoff.current", { list: "claude → Codex" }));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(controller.reserveHandoff).toHaveBeenCalledTimes(1);
    expect(controller.reserveHandoff).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "sess-b" }), claude,
      expect.any(String), false, aiRule.rule_id);
  });

  it("멈춘 규칙을 고칠 때는 한도 전환을 고를 수 없다고 알린다", async () => {
    const paused = rule({ status: "paused", spec: { ...rule().spec, writer: { goal: "Finish the parser" }, text: "" } });
    const client = fakeClient({ rules: [paused], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const controller = { handoffRules: vi.fn().mockResolvedValue([]), reserveHandoff: vi.fn().mockResolvedValue([]) };
    const el = await render(client, controller);
    await click(buttonByText(el, t("automation.list.edit")));
    const select = el.querySelector<HTMLSelectElement>("#automation-handoff")!;
    expect(select.disabled).toBe(true);
    expect(select.closest("fieldset")!.textContent).toContain(t("automation.handoff.needsActive"));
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
    expect(linkedDescriptions(el.querySelector("#automation-continuous")!)).toContain(t("automation.form.continuous.unsupported"));
  });

  it("저장된 AI 규칙에서 무제한 실행을 해제하면 기본 상한을 표시하고 저장한다", async () => {
    const saved = rule({
      status: "paused",
      spec: { ...rule().spec, text: "", writer: { goal: "CSV 가져오기 개선", continuous: true }, max_fires: null },
    });
    const client = fakeClient({ rules: [saved], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const continuous = el.querySelector<HTMLInputElement>("#automation-continuous")!;
    const limit = el.querySelector<HTMLInputElement>("#automation-max")!;
    expect(continuous.checked).toBe(true);
    await click(continuous);
    expect(limit.value).toBe("20");
    expect(el.textContent).toContain(t("automation.form.aiLimitSummary", { n: 20 }));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    const spec = client.automationUpdate.mock.calls[0][0].spec;
    expect(spec?.max_fires).toBe(20);
    expect(spec?.writer?.continuous).not.toBe(true);
  });

  it("전송 전 검토의 목표 예시와 안내는 자료 선택과 별도 승인을 설명하고 조건을 바꾸면 복원된다", async () => {
    const el = await render(fakeClient());
    const trigger = (value: string) => el.querySelector(`input[name="automation-trigger"][value="${value}"]`);
    await click(trigger("manual_context"));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    expect(linkedDescriptions(goal)).not.toContain(t("automation.form.goal.hint"));
    const hint = linkedDescriptions(goal).join(" ");
    expect(hint).toContain(t("context.open"));
    expect(hint).toContain(t("context.output"));
    expect(hint).toContain("제안을 따로 승인하면 터미널에 입력합니다");
    expect(goal.placeholder).toBe(t("automation.form.goal.manualPlaceholder"));
    setValue(goal, "실패한 테스트 확인");
    await click(trigger("idle"));
    expect(goal.value).toBe("실패한 테스트 확인");
    expect(goal.placeholder).toBe(t("automation.form.goal.placeholder"));
    expect(linkedDescriptions(goal)).toContain(t("automation.form.goal.hint"));
  });

  it.each([
    { continuous: true, max: null, expected: 20 },
    { continuous: true, max: 7, expected: 7 },
    { continuous: false, max: null, expected: null },
  ])("전송 전 검토로 전환할 때 무제한 실행을 해제한 경우에만 빈 상한을 채운다 ($continuous, $max)", async ({ continuous, max, expected }) => {
    const saved = rule({
      status: "paused",
      spec: { ...rule().spec, text: "", writer: { goal: "검토", continuous }, max_fires: max },
    });
    const client = fakeClient({ rules: [saved], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    await click(el.querySelector('input[name="automation-trigger"][value="manual_context"]'));
    const toggle = el.querySelector<HTMLInputElement>("#automation-continuous")!;
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
    expect(el.querySelector<HTMLInputElement>("#automation-max")?.value).toBe(String(expected ?? ""));
    if (expected !== null) expect(el.textContent).toContain(t("automation.form.aiLimitSummary", { n: expected }));
    await click(el.querySelector('.automation-form button[type="submit"]'));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    const spec = client.automationUpdate.mock.calls[0][0].spec;
    expect(spec).toMatchObject({ trigger: { kind: "manual_context" }, max_fires: expected, writer: { goal: "검토" } });
    expect(spec?.writer?.continuous).not.toBe(true);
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

  it("저장 후 검증 중·실패 상태는 폼 재진입과 직접 제출에도 유지하고 재확인만으로 복구한다", async () => {
    const client = fakeClient();
    let reject!: (err: Error) => void;
    client.automationAiTest.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "검토할 지시");
    setValue(el.querySelector("#automation-ai-url"), "http://localhost:11434/v1");
    setValue(el.querySelector("#automation-ai-model"), "local");
    await click(buttonByText(el, t("automation.ai.save")));
    const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const forceSubmit = () => act(() => {
      submit.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(submit.disabled).toBe(true);
    expect(el.querySelector("#automation-submit-notice")?.textContent).toBe(t("automation.ai.checkingSaved"));
    forceSubmit();
    await click(el.querySelector('input[name="automation-text-mode"][value="same"]'));
    await act(async () => reject(new Error("timeout")));
    await click(el.querySelector('input[name="automation-text-mode"][value="ai"]'));
    expect(el.querySelector(".automation-ai [role=alert]")?.textContent).toContain("timeout");
    expect(submit.disabled).toBe(true);
    forceSubmit();
    expect(client.automationCreate).not.toHaveBeenCalled();
    await click(buttonByText(el, t("automation.ai.test")));
    expect(submit.disabled).toBe(false);
    expect(el.querySelector(".automation-ai [role=alert]")).toBeNull();
    expect(client.automationAiSet).toHaveBeenCalledTimes(1);
    expect(client.automationAiTest).toHaveBeenCalledTimes(2);
    await click(submit);
    expect(client.automationCreate.mock.calls[0][0].spec.writer?.goal).toBe("검토할 지시");
  });

  it("서버 주소를 바꾼 AI 규칙은 연결을 저장한 뒤에만 생성한다", async () => {
    const saved = { base_url: "http://localhost:8000/v1", model: "local", has_key: false };
    const nextUrl = "http://localhost:9000/v1";
    const client = fakeClient(undefined, saved);
    const persist = client.automationAiSet.getMockImplementation()!;
    let finishSave!: () => void;
    client.automationAiSet.mockImplementationOnce(async (params) => {
      await new Promise<void>((resolve) => { finishSave = resolve; });
      return persist(params);
    });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "수집 결과 검토");
    await click(buttonByText(el, t("automation.ai.edit")));
    const create = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(create.disabled).toBe(false);
    setValue(el.querySelector("#automation-ai-url"), nextUrl);
    await click(create);
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(create.disabled).toBe(true);
    expect(el.querySelector(".automation-form-actions [role=status]")?.textContent).toBe(t("automation.ai.unsavedChanges"));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("수집 결과 검토");

    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith({ base_url: nextUrl, model: saved.model, api_key: null });
    expect(create.disabled).toBe(true);
    expect(el.querySelector(".automation-form-actions [role=status]")?.textContent).toBe(t("automation.ai.applyingChanges"));
    await act(async () => finishSave());
    expect(create.disabled).toBe(false);
    await click(create);
    expect(client.automationCreate).toHaveBeenCalledTimes(1);
    expect(client.automationCreate.mock.calls[0][0].spec.writer?.goal).toBe("수집 결과 검토");
  });

  it("AI 연결 저장 응답을 기다리는 동안 주소·키·모델과 빠른 선택을 잠근다", async () => {
    const saved = { base_url: "http://localhost:8000/v1", model: "local", has_key: true };
    const client = fakeClient(undefined, saved);
    const persist = client.automationAiSet.getMockImplementation()!;
    let finishSave!: () => void;
    client.automationAiSet.mockImplementationOnce(async (params) => {
      await new Promise<void>((resolve) => { finishSave = resolve; });
      return persist(params);
    });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "수집 결과 검토");
    await click(buttonByText(el, t("automation.ai.edit")));
    setValue(el.querySelector("#automation-ai-url"), "http://localhost:9000/v1");
    await click(buttonByText(el, t("automation.ai.save")));

    const panel = el.querySelector<HTMLElement>(".automation-ai")!;
    expect(panel.getAttribute("aria-busy")).toBe("true");
    const edit = panel.querySelector<HTMLFieldSetElement>(".automation-ai-edit")!;
    expect(edit.disabled).toBe(true);
    for (const id of ["url", "key", "model"]) {
      expect(edit.contains(panel.querySelector(`#automation-ai-${id}`))).toBe(true);
    }
    expect(edit.contains(buttonByText(panel, "Ollama")!)).toBe(true);
    expect(edit.contains(buttonByText(panel, t("automation.ai.models.load"))!)).toBe(true);
    expect(buttonByText(panel, t("automation.form.cancel"))?.disabled).toBe(true);

    await act(async () => finishSave());
    await flush();
    expect(panel.getAttribute("aria-busy")).toBe("false");
    expect(panel.querySelector(".automation-ai-summary")?.textContent).toContain("localhost:9000");
  });

  it("AI 연결 키 변경을 취소하면 기존 연결로 편집하던 규칙을 저장할 수 있다", async () => {
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "이전 목표" } } });
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: true });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-goal"), "새 목표");
    await click(buttonByText(el, t("automation.ai.edit")));
    setValue(el.querySelector("#automation-ai-key"), "replacement-key");
    await act(async () => {
      el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(client.automationUpdate).not.toHaveBeenCalled();

    await click(buttonByText(el.querySelector<HTMLElement>(".automation-ai")!, t("automation.form.cancel")));
    expect(client.automationAiSet).not.toHaveBeenCalled();
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationUpdate.mock.calls).toEqual([[
      { rule_id: source.rule_id, spec: expect.objectContaining({ writer: { goal: "새 목표" } }) },
    ]]);
  });

  it("취소한 연결 편집의 주소·키·모델이 다음 연결 설정에 남지 않는다", async () => {
    const saved = { base_url: "https://saved.example/v1", model: "saved-model", has_key: true };
    const client = fakeClient({ rules: [], history: [] }, saved);
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "검토를 마쳐 줘");
    const panel = el.querySelector<HTMLElement>(".automation-ai")!;
    await click(buttonByText(panel, t("automation.ai.edit")));
    setValue(panel.querySelector("#automation-ai-url"), "https://draft.example/v1");
    setValue(panel.querySelector("#automation-ai-key"), "discarded-key");
    setValue(panel.querySelector("#automation-ai-model"), "draft-model");
    await click(buttonByText(panel, t("automation.form.cancel")));
    expect(panel.querySelector(".automation-ai-summary")?.textContent).toContain(saved.model);
    expect(client.automationAiSet).not.toHaveBeenCalled();
    expect(client.automationAiClear).not.toHaveBeenCalled();

    await click(buttonByText(panel, t("automation.ai.clear")));
    await click(buttonByText(panel, t("automation.ai.clearConfirm")));
    const fields = ["url", "key", "model"].map(id => panel.querySelector<HTMLInputElement>(`#automation-ai-${id}`)!.value);
    expect(fields).toEqual(["", "", ""]);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")!.value).toBe("검토를 마쳐 줘");
    expect(client.automationAiClear).toHaveBeenCalledTimes(1);
  });

  it.each(["success", "failure"] as const)("취소한 연결 편집의 늦은 모델 조회가 새 연결 설정을 바꾸지 않는다 (%s)", async (outcome) => {
    const client = fakeClient({ rules: [], history: [] }, { base_url: "http://localhost:11434/v1", model: "local", has_key: false });
    let finish!: () => void;
    client.automationAiModels.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "success"
        ? resolve({ ok: true, models: ["obsolete-model"] })
        : reject(new Error("obsolete request failed"));
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const panel = el.querySelector<HTMLElement>(".automation-ai")!;
    await click(buttonByText(panel, t("automation.ai.edit")));
    expect(buttonByText(panel, t("automation.ai.models.loading"))?.disabled).toBe(true);
    await click(buttonByText(panel, t("automation.form.cancel")));
    await click(buttonByText(panel, t("automation.ai.clear")));
    await click(buttonByText(panel, t("automation.ai.clearConfirm")));
    expect(buttonByText(panel, t("automation.ai.models.loading"))).toBeUndefined();
    await act(async () => finish());
    expect(panel.querySelector("select#automation-ai-model, [role=alert]")).toBeNull();
    expect(client.automationAiModels).toHaveBeenCalledTimes(1);

    await click(buttonByText(panel, "Ollama"));
    expect(client.automationAiModels).toHaveBeenCalledTimes(2);
    expect(panel.querySelector("select#automation-ai-model")?.textContent).toContain("gpt-test");
  });

  it("AI 연결 키 삭제 체크박스에서 Enter를 눌러도 저장 버튼을 누르기 전에는 키를 지우지 않는다", async () => {
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "이전 목표" } } });
    const client = fakeClient({ rules: [source], history: [] }, { base_url: "http://localhost/v1", model: "local", has_key: true });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    await click(buttonByText(el, t("automation.ai.edit")));
    const panel = el.querySelector<HTMLElement>(".automation-ai")!;
    const drop = panel.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    drop.focus();
    await click(drop);
    expect(drop.checked).toBe(true);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => { drop.dispatchEvent(enter); });
    expect(enter.defaultPrevented).toBe(true);
    expect(client.automationAiSet).not.toHaveBeenCalled();
    expect(client.automationAiTest).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();

    await click(buttonByText(panel, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledTimes(1);
    expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({ api_key: "" }));
  });

  it("AI 연결 입력 칸에서 Enter는 연결을 저장하고 규칙 폼은 제출하지 않는다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    setValue(el.querySelector("#automation-goal"), "Finish the CSV importer");
    setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v1");
    setValue(el.querySelector("#automation-ai-key"), "sk-test");
    setValue(el.querySelector("#automation-ai-model"), "gpt-test");
    const enter = (field: Element | null, isComposing = false, keyCode = 13): boolean => {
      // true면 브라우저 기본 동작(규칙 폼 제출)을 막지 않은 것이다.
      let allowed = true;
      act(() => {
        const event = new KeyboardEvent("keydown", { key: "Enter", isComposing, bubbles: true, cancelable: true });
        Object.defineProperty(event, "keyCode", { value: keyCode });
        allowed = field!.dispatchEvent(event);
      });
      return allowed;
    };
    // 조합 중인 Enter(한글 글자 확정)은 저장이 아니다.
    expect(enter(el.querySelector("#automation-ai-key"), true)).toBe(true);
    expect(enter(el.querySelector("#automation-ai-model"), false, 229)).toBe(true);
    expect(client.automationAiSet).not.toHaveBeenCalled();
    expect(enter(el.querySelector("#automation-ai-key"))).toBe(false);
    await flush();
    expect(client.automationAiSet.mock.calls).toEqual([
      [{ base_url: "https://api.example.com/v1", model: "gpt-test", api_key: "sk-test" }],
    ]);
    expect(client.automationAiTest).toHaveBeenCalledTimes(1);
    expect(client.automationCreate).not.toHaveBeenCalled();
  });

  // 키체인이 키 저장·읽기를 거절한 경우. 예전에는 어떤 실패든 "처리하지 못했습니다: the OS
  // credential store is unavailable …" 한 문장이어서 잠겼는지 거절됐는지 알 수 없었다.
  describe("키체인 저장소 실패를 이유와 할 일로 보여 준다", () => {
    const unavailable = "the OS credential store is unavailable, so the API key cannot be saved or read";
    const read = "the saved API key could not be read from the OS credential store";
    const saved = { base_url: "https://api.example.com/v1", model: "gpt-test", has_key: true };
    const failNote = (el: HTMLElement) => el.querySelector(".automation-ai-note.fail")?.textContent ?? "";

    it("키 저장이 거절되면(다른 빌드가 저장한 키·권한 거절) 원인과 할 일, OS 상태 코드를 보인다", async () => {
      const client = fakeClient();
      client.automationAiSet = vi.fn(async () => {
        throw new RpcClientError("CAPABILITY_UNAVAILABLE", unavailable, false, { reason_code: "credential_denied", os_status: -25244 });
      });
      const el = await render(client);
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v1");
      setValue(el.querySelector("#automation-ai-key"), "sk-test");
      setValue(el.querySelector("#automation-ai-model"), "gpt-test");
      await click(buttonByText(el, t("automation.ai.save")));

      expect(failNote(el)).toBe(
        `${t("automation.ai.storeError.save")} ${t("automation.ai.storeError.cause.denied")} ${t("automation.ai.storeError.status", { status: -25244 })}`,
      );
      expect(failNote(el)).not.toContain("credential store");
      // 저장되지 않았다 — 입력 칸은 그대로 두고(다시 시도할 수 있게) 연결 확인으로 넘어가지 않는다.
      expect(el.querySelector("#automation-ai-key")).toBeTruthy();
      expect(client.automationAiTest).not.toHaveBeenCalled();
    });

    it("키체인이 잠겨 있으면(승인 창을 띄울 수 없음) 그렇게 말한다", async () => {
      const client = fakeClient();
      client.automationAiSet = vi.fn(async () => {
        throw new RpcClientError("CAPABILITY_UNAVAILABLE", unavailable, false, { reason_code: "credential_locked", os_status: -25308 });
      });
      const el = await render(client);
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v1");
      setValue(el.querySelector("#automation-ai-key"), "sk-test");
      setValue(el.querySelector("#automation-ai-model"), "gpt-test");
      await click(buttonByText(el, t("automation.ai.save")));

      expect(failNote(el)).toBe(
        `${t("automation.ai.storeError.save")} ${t("automation.ai.storeError.cause.locked")} ${t("automation.ai.storeError.status", { status: -25308 })}`,
      );
    });

    it("저장된 키만 지우는 요청이 거절되면 삭제 실패를 표시하고 교체용 입력은 폐기한다", async () => {
      const client = fakeClient(undefined, saved);
      client.automationAiGet.mockResolvedValue({ config: saved, endpoints: [saved] });
      client.automationAiSet.mockRejectedValueOnce(new RpcClientError(
        "CAPABILITY_UNAVAILABLE", unavailable, false, { reason_code: "credential_denied" },
      ));
      const el = await render(client);
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      await click(buttonByText(el, t("automation.ai.edit")));
      const input = el.querySelector<HTMLInputElement>("#automation-ai-key")!;
      setValue(input, "discarded-key");
      const drop = el.querySelector<HTMLInputElement>(".automation-ai input[type=checkbox]")!;
      await click(drop);
      expect(input.value).toBe("");
      expect(input.disabled).toBe(true);
      await click(buttonByText(el, t("automation.ai.save")));
      expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({
        base_url: saved.base_url, mode: "update", api_key: "",
      }));
      expect(client.automationAiClear).not.toHaveBeenCalled();
      expect(client.automationAiTest).not.toHaveBeenCalled();
      expect(failNote(el)).toContain(t("automation.ai.storeError.clear"));
      await click(drop);
      expect(input.value).toBe("");
      expect(input.placeholder).toBe(t("automation.ai.key.keep"));
      await click(buttonByText(el, t("automation.ai.save")));
      expect(client.automationAiSet).toHaveBeenLastCalledWith(expect.objectContaining({ api_key: null }));
    });

    it("연결을 지우다 거절되도 같은 방식이다", async () => {
      const client = fakeClient({ rules: [], history: [] }, saved);
      client.automationAiClear = vi.fn(async () => {
        throw new RpcClientError("CAPABILITY_UNAVAILABLE", unavailable, false, { reason_code: "credential_denied" });
      });
      const el = await render(client);
      // 저장된 연결이 있으면 "AI가 다음 지시 작성"을 눌러야 연결 상자가 보인다.
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      await click(buttonByText(el, t("automation.ai.clear")));
      await click(buttonByText(el, t("automation.ai.clearConfirm")));
      expect(failNote(el)).toBe(`${t("automation.ai.storeError.clear")} ${t("automation.ai.storeError.cause.denied")}`);
    });

    it("연결 확인이 저장된 키 읽기 거절로 실패하면 원인을 언어별로 보인다 — 영어 데몬 문구 대신", async () => {
      const client = fakeClient({ rules: [], history: [] }, saved);
      client.automationAiTest = vi.fn(async () => ({ ok: false, message: `${read} (credential_locked -25308)`, elapsed_ms: 5 }));
      const el = await render(client);
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      await click(buttonByText(el, t("automation.ai.test")));
      expect(failNote(el)).toBe(t("automation.ai.test.failed", {
        message: `${t("automation.ai.storeError.read")} ${t("automation.ai.storeError.cause.locked")} ${t("automation.ai.storeError.status", { status: -25308 })}`,
      }));
    });

    it("모델 목록을 저장된 키로 불러오다 거절되도 원인을 보인다", async () => {
      const client = fakeClient({ rules: [], history: [] }, saved);
      client.automationAiModels = vi.fn(async () => ({ ok: false, models: [], message: `${read} (credential_denied -25244)` }));
      const el = await render(client);
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      await click(buttonByText(el, t("automation.ai.edit")));
      expect(el.querySelector(".automation-ai-models-fail")?.textContent).toBe(t("automation.ai.models.failed", {
        message: `${t("automation.ai.storeError.read")} ${t("automation.ai.storeError.cause.denied")} ${t("automation.ai.storeError.status", { status: -25244 })}`,
      }));
    });

    it("저장소 실패가 아닌 오류(옛 데몬의 분류 없는 응답·다른 오류)는 데몬 메시지 그대로", async () => {
      const client = fakeClient();
      client.automationAiSet = vi.fn(async () => {
        throw new RpcClientError("CAPABILITY_UNAVAILABLE", unavailable, false);
      });
      const el = await render(client);
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      setValue(el.querySelector("#automation-ai-url"), "https://api.example.com/v1");
      setValue(el.querySelector("#automation-ai-key"), "sk-test");
      setValue(el.querySelector("#automation-ai-model"), "gpt-test");
      await click(buttonByText(el, t("automation.ai.save")));
      expect(failNote(el)).toBe(t("automation.error.request", { message: unavailable }));
    });
  });

  it("연결에 실패한 목록 밖 모델은 직접 입력에서도 안내하고 다른 모델로 복구한다", async () => {
    const client = fakeClient(undefined, { base_url: "http://localhost/v1", model: "retired", has_key: false });
    client.automationAiTest.mockResolvedValueOnce({ ok: false, message: "model not found", elapsed_ms: 5 });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, t("automation.ai.test")));
    expect(el.querySelector(".automation-ai-note[role=alert]")?.textContent).toContain("model not found");
    const submit = el.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
    await click(buttonByText(el, t("automation.ai.edit")));
    const list = el.querySelector<HTMLSelectElement>("select#automation-ai-model")!;
    const missing = t("automation.ai.models.notListed", { model: "retired" });
    expect(list.selectedOptions[0].text).toBe(missing);
    act(() => {
      list.value = "\u0000manual";
      list.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const input = el.querySelector<HTMLInputElement>("input#automation-ai-model")!;
    expect(input.value).toBe("retired");
    expect(linkedDescriptions(input)).toContain(missing);
    setValue(input, " gpt-test ");
    expect(linkedDescriptions(input)).toEqual([]);
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-test" }));
    expect(client.automationAiTest).toHaveBeenCalledTimes(2);
    expect(el.querySelector(".automation-ai-note[role=status]")?.textContent).toContain("OK");
    expect(submit.disabled).toBe(false);
  });

  it.each(["gpt-test", "custom"])("기존 AI 연결에서 직접 입력한 모델을 저장할 ID로 목록과 비교한다 (%s)", async model => {
    const source = rule({ spec: { ...rule().spec, text: "", writer: { goal: "원래 목표" } } });
    const client = fakeClient({ rules: [source], history: [] }, {
      base_url: "http://localhost/v1", model: "gpt-4o-mini", has_key: false,
    });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    await click(buttonByText(el, t("automation.ai.edit")));
    const list = () => el.querySelector<HTMLSelectElement>("select#automation-ai-model")!;
    act(() => {
      list().value = "\u0000manual";
      list().dispatchEvent(new Event("change", { bubbles: true }));
    });
    setValue(el.querySelector("input#automation-ai-model"), `  ${model}  `);
    await click(buttonByText(el, t("automation.ai.models.fromList")));
    const selected = list().selectedOptions[0];
    expect(selected.text).toBe(model === "custom" ? t("automation.ai.models.notListed", { model }) : model);
    expect(selected.value).toBe(model);
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({ model }));
  });

  it.each(["http://localhost:65536/v1", "https://user:pass@localhost/v1", "https:///v1"])(
    "잘못된 AI 주소는 모델 조회와 저장 전에 차단하고 주소를 고치면 다시 조회한다 (%s)", async url => {
      const client = fakeClient();
      const el = await render(client);
      await click(buttonByText(el, t("automation.form.aiIntro.action")));
      const address = el.querySelector<HTMLInputElement>("#automation-ai-url")!;
      setValue(address, url);
      blur(address);
      await flush();
      expect(buttonByText(el, t("automation.ai.models.load"))?.disabled).toBe(true);
      expect(client.automationAiModels).not.toHaveBeenCalled();
      setValue(el.querySelector("#automation-ai-model"), "local");
      await click(buttonByText(el, t("automation.ai.save")));
      expect(client.automationAiSet).not.toHaveBeenCalled();
      expect(address.getAttribute("aria-invalid")).toBe("true");
      setValue(address, "http://[::1]:11434/v1/chat/completions");
      blur(address);
      await flush();
      expect(client.automationAiModels).toHaveBeenCalledTimes(1);
      expect(address.hasAttribute("aria-invalid")).toBe(false);
    },
  );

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

  it.each(["성공", "실패"])("모델 조회 %s 직전 입력 이벤트 없이 바꾼 모델과 연결 이름을 저장한다", async outcome => {
    const client = fakeClient();
    client.automationAiGet.mockResolvedValue({ config: null, endpoints: [] });
    let finish!: () => void;
    client.automationAiModels.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "성공" ? resolve({ ok: true, models: ["server-model"] }) : reject(new Error("offline"));
    }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    const model = el.querySelector<HTMLInputElement>("input#automation-ai-model")!;
    const label = el.querySelector<HTMLInputElement>("#automation-ai-label")!;
    model.setRangeText("my-model", 0, model.value.length);
    label.setRangeText("내 연결", 0, label.value.length);
    await act(async () => finish());
    expect(el.querySelector<HTMLInputElement>("input#automation-ai-model")?.value).toBe("my-model");
    expect(label.value).toBe("내 연결");
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({ model: "my-model", label: "내 연결" }));
  });

  it.each(["local/cu", ""])("모델 목록 응답은 편집 중인 ID와 커서를 보존하고 목록 전환은 선택한 칸에 초점을 둔다 (%j)", async (typed) => {
    const client = fakeClient();
    let finish!: (result: AutomationAiModelsResult) => void;
    client.automationAiModels.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    const input = el.querySelector<HTMLInputElement>("input#automation-ai-model")!;
    act(() => input.focus());
    setValue(input, "local/c");
    setValue(input, typed);
    const cursor = Math.min(3, typed.length);
    input.setSelectionRange(cursor, cursor);

    await act(async () => finish({ ok: true, models: ["listed-model"] }));
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(typed);
    expect(input.selectionStart).toBe(cursor);
    setValue(input, "local/custom");
    await click(buttonByText(el, t("automation.ai.models.fromList")));
    const list = el.querySelector<HTMLSelectElement>("select#automation-ai-model")!;
    expect(document.activeElement).toBe(list);
    expect(list.value).toBe("local/custom");
    expect([...list.options].some(option => option.value === "listed-model")).toBe(true);
    const manual = [...list.options].find(option => option.text === t("automation.ai.models.manual"))!;
    act(() => {
      list.value = manual.value;
      list.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const restored = el.querySelector<HTMLInputElement>("input#automation-ai-model")!;
    expect(document.activeElement).toBe(restored);
    setValue(restored, "local/custom-v2");
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({ model: "local/custom-v2" }));
  });

  it("AI 자동 입력 서버를 바꾸면 이전 서버가 자동 선택한 모델을 새 연결에 저장하지 않는다", async () => {
    const client = fakeClient();
    client.automationAiModels
      .mockResolvedValueOnce({ ok: true, models: ["ollama-only"] })
      .mockResolvedValueOnce({ ok: true, models: ["studio-only"] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    expect(el.querySelector<HTMLSelectElement>("#automation-ai-model")?.value).toBe("ollama-only");
    await click(buttonByText(el, "LM Studio"));
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({
      base_url: "http://localhost:1234/v1", model: "studio-only",
    }));
  });

  it.each([false, true])("제공자 전환 시 이전 목록에서 고른 모델을 새 서버에 저장하지 않는다 (키 수정 %s)", async changeKey => {
    const client = fakeClient();
    client.automationAiModels
      .mockResolvedValueOnce({ ok: true, models: ["ollama-a", "ollama-b"] })
      .mockResolvedValueOnce({ ok: true, models: ["studio-only"] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    const list = el.querySelector<HTMLSelectElement>("select#automation-ai-model")!;
    act(() => {
      list.value = "ollama-b";
      list.dispatchEvent(new Event("change", { bubbles: true }));
    });
    if (changeKey) {
      setValue(el.querySelector("#automation-ai-key"), "local-key");
      setValue(el.querySelector("#automation-ai-key"), "");
    }
    expect(el.querySelector<HTMLInputElement | HTMLSelectElement>("#automation-ai-model")?.value).toBe("ollama-b");
    await click(buttonByText(el, "LM Studio"));
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({
      base_url: "http://localhost:1234/v1", model: "studio-only",
    }));
  });

  it("새 서버의 모델이 여러 개면 자동 선택만 지우고 직접 입력한 모델은 유지한다", async () => {
    const client = fakeClient();
    client.automationAiModels.mockResolvedValueOnce({ ok: true, models: ["ollama-only"] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    await click(buttonByText(el, "LM Studio"));
    const list = el.querySelector<HTMLSelectElement>("select#automation-ai-model")!;
    expect(list.value).toBe("");
    expect([...list.options].map(option => option.value)).not.toContain("ollama-only");
    act(() => {
      list.value = "\u0000manual";
      list.dispatchEvent(new Event("change", { bubbles: true }));
    });
    setValue(el.querySelector("#automation-ai-model"), "custom-model");
    await click(buttonByText(el, "Ollama"));
    expect(el.querySelector<HTMLSelectElement>("#automation-ai-model")?.value).toBe("custom-model");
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
    const load = buttonByText(el, t("automation.ai.models.load"))!;
    for (const control of [url!, el.querySelector("#automation-ai-key")!, load, save]) {
      const descriptions = linkedDescriptions(control);
      expect(descriptions).toContain(t("automation.ai.models.keyElsewhere"));
      expect(descriptions.join(" ")).not.toContain("example-key");
    }
    setValue(url, "https://api.example.com:443/v2");
    expect(linkedDescriptions(load)).toEqual([]);
    expect(linkedDescriptions(save)).toEqual([t("automation.ai.privacy")]);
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

  it.each([
    ["success", "before-save"], ["failure", "before-save"],
    ["success", "after-check"], ["failure", "after-check"],
  ] as const)("제공자 전환 뒤 이전 모델 조회의 늦은 %s가 목록·선택·연결 상태를 바꾸지 않는다 (%s)", async (outcome, timing) => {
    const client = fakeClient();
    let finishOld!: () => void;
    client.automationAiModels.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishOld = () => outcome === "success"
        ? resolve({ ok: true, models: ["obsolete-model"] })
        : reject(new Error("obsolete error"));
    })).mockResolvedValueOnce({ ok: true, models: ["current-model"] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    await click(buttonByText(el, "LM Studio"));
    expect(client.automationAiModels.mock.calls.map(([params]) => params.base_url)).toEqual([
      "http://localhost:11434/v1", "http://localhost:1234/v1",
    ]);
    const checkSelection = () => {
      const list = el.querySelector<HTMLSelectElement>("#automation-ai-model")!;
      expect([...list.options].map(option => option.value)).toEqual(["", "current-model", "\u0000manual"]);
      expect(list.value).toBe("current-model");
      expect(el.querySelector(".automation-ai-models-fail")).toBeNull();
    };
    checkSelection();
    if (timing === "before-save") {
      await act(async () => finishOld());
      checkSelection();
    }
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({
      base_url: "http://localhost:1234/v1", model: "current-model",
    }));
    const status = () => el.querySelector(".automation-ai-note[role=status]")?.textContent;
    const connected = status();
    expect(connected).toContain("OK");
    if (timing === "after-check") await act(async () => finishOld());
    expect(status()).toBe(connected);
    expect(el.querySelector(".automation-ai [role=alert]")).toBeNull();
    expect(client.automationAiTest).toHaveBeenCalledTimes(1);
    expect(client.automationAiSet).toHaveBeenCalledTimes(1);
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
    expect(el.querySelector<HTMLSelectElement>("select#automation-ai-model")?.value).toBe("current-model");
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

  it.each([["new", null], ["new", "other"]] as const)("모델 조회 실패 후 복구하면 사라진 자동 선택을 저장하지 않는다 (%s, %s)", async (first, second) => {
    const client = fakeClient();
    client.automationAiModels
      .mockResolvedValueOnce({ ok: true, models: ["old"] })
      .mockRejectedValueOnce(new Error("HTTP 503"))
      .mockResolvedValueOnce({ ok: true, models: second ? [first, second] : [first] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    const list = el.querySelector<HTMLSelectElement>("#automation-ai-model")!;
    await click(buttonByText(el, t("automation.ai.models.load")));
    expect(el.querySelector(".automation-ai-models-fail")?.textContent).toContain("HTTP 503");
    expect(list.value).toBe("old");
    await click(buttonByText(el, t("automation.ai.models.load")));
    expect(el.querySelector(".automation-ai-models-fail")).toBeNull();
    expect(list.value).toBe(second ? "" : first);
    await click(buttonByText(el, t("automation.ai.save")));
    if (second) {
      expect(client.automationAiSet).not.toHaveBeenCalled();
      expect(list.getAttribute("aria-invalid")).toBe("true");
      expect(el.querySelector(".automation-ai-note")?.textContent).toBe(t("automation.ai.error.model"));
      act(() => {
        list.value = second;
        list.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await click(buttonByText(el, t("automation.ai.save")));
    }
    expect(client.automationAiSet).toHaveBeenCalledWith(expect.objectContaining({ model: second ?? first }));
  });

  it.each(["오류", "빈 목록", "공백 응답", "빈 예외", "잘못된 모델 ID", "목록 형식 오류"])("모델 재조회 %s 뒤에도 기존 선택을 바꾸고 다시 불러올 수 있다", async failure => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    const list = el.querySelector<HTMLSelectElement>("select#automation-ai-model")!;
    const choose = (id: string) => act(() => {
      list.value = id;
      list.dispatchEvent(new Event("change", { bubbles: true }));
    });
    choose("gpt-test");
    if (failure === "오류") client.automationAiModels.mockRejectedValueOnce(new Error("HTTP 503"));
    else if (failure === "공백 응답") client.automationAiModels.mockResolvedValueOnce({ ok: false, models: [], message: "   " });
    else if (failure === "빈 예외") client.automationAiModels.mockRejectedValueOnce(new Error());
    else if (failure === "잘못된 모델 ID") client.automationAiModels.mockResolvedValueOnce({ ok: true, models: ["valid", "  "] });
    else if (failure === "목록 형식 오류") client.automationAiModels.mockResolvedValueOnce({ ok: true, models: "bad" } as unknown as AutomationAiModelsResult);
    else client.automationAiModels.mockResolvedValueOnce({ ok: true, models: [] });
    await click(buttonByText(el, t("automation.ai.models.load")));
    expect(el.querySelector("select#automation-ai-model")).toBe(list);
    expect(list.value).toBe("gpt-test");
    const alert = el.querySelector(".automation-ai-models-fail")!;
    expect(alert.textContent).toContain(t("automation.ai.models.previous"));
    expect(alert.textContent).toContain(failure === "오류" ? "HTTP 503" : t("automation.ai.models.empty"));
    choose("gpt-4o-mini");
    client.automationAiModels.mockResolvedValueOnce({ ok: true, models: ["updated", "updated"] });
    await click(buttonByText(el, t("automation.ai.models.load")));
    expect(el.querySelector(".automation-ai-models-fail")).toBeNull();
    expect(list.value).toBe("gpt-4o-mini");
    expect([...list.options].map(option => option.value)).toEqual(["", "gpt-4o-mini", "updated", "\u0000manual"]);
    setValue(el.querySelector("#automation-ai-key"), "new-key");
    expect(el.querySelector("select#automation-ai-model")).toBeNull();
    expect(el.querySelector<HTMLInputElement>("input#automation-ai-model")?.value).toBe("gpt-4o-mini");
  });

  it("모델 재조회 시간 초과 시 다시 불러오는 방법을 알리고 선택과 초점을 유지한다", async () => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    const list = el.querySelector<HTMLSelectElement>("select#automation-ai-model")!;
    act(() => {
      list.value = "gpt-test";
      list.dispatchEvent(new Event("change", { bubbles: true }));
    });
    let timeout!: () => void;
    client.automationAiModels.mockImplementationOnce(() => new Promise((_, reject) => {
      timeout = () => reject(new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" }));
    }));
    const load = buttonByText(el, t("automation.ai.models.load"))!;
    load.focus();
    await enterOnFocus();
    expect(load.textContent).toContain(t("automation.ai.models.loading"));
    expect(load.getAttribute("aria-disabled")).toBe("true");
    await act(async () => timeout());
    const alert = el.querySelector(".automation-ai-models-fail")!;
    expect(alert.textContent).toContain(t("automation.ai.models.timeout"));
    expect(load.getAttribute("aria-describedby")).toBe(alert.id);
    expect(document.activeElement).toBe(load);
    expect(list.value).toBe("gpt-test");
    await enterOnFocus();
    expect(client.automationAiModels).toHaveBeenCalledTimes(3);
    expect(el.querySelector(".automation-ai-models-fail")).toBeNull();
    expect(el.querySelector("#automation-ai-model")).toBe(list);
    expect(list.value).toBe("gpt-test");
  });

  it.each(["Enter 길게 누르기", "더블클릭"])("AI 연결: 모델 조회 실패 뒤 반복 입력을 무시하고 새 입력으로 복구한다 (%s)", async gesture => {
    const client = fakeClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, "Ollama"));
    const load = buttonByText(el, t("automation.ai.models.load"))!;
    load.focus();
    client.automationAiModels.mockClear()
      .mockRejectedValueOnce(new Error("HTTP 503"))
      .mockResolvedValueOnce({ ok: true, models: ["recovered"] });

    const activate = async (detail: number) => {
      if (gesture === "더블클릭") {
        act(() => { load.dispatchEvent(new MouseEvent("click", { bubbles: true, detail })); });
      } else {
        await enterOnFocus(detail > 1);
      }
      await flush();
    };
    await activate(1);
    expect(document.activeElement).toBe(load);
    await activate(2);
    expect(client.automationAiModels).toHaveBeenCalledTimes(1);
    expect(el.querySelector(".automation-ai-models-fail")?.textContent).toContain("HTTP 503");

    await activate(1);
    expect(client.automationAiModels).toHaveBeenCalledTimes(2);
    expect(el.querySelector(".automation-ai-models-fail")).toBeNull();
    expect(el.querySelector<HTMLSelectElement>("#automation-ai-model")?.value).toBe("recovered");
  });

  it("AI 연결: 모델 목록을 못 불러오면 원인을 보이고 직접 입력하게 한다", async () => {
    const client = fakeClient();
    client.automationAiModels.mockResolvedValueOnce({ ok: false, models: [], message: "HTTP 404 Not Found" });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    // 로컬 서버는 키 없이 부르므로 고르자마자 불러 본다.
    await click(buttonByText(el, "Ollama"));
    expect(client.automationAiModels).toHaveBeenCalledWith({ base_url: "http://localhost:11434/v1", api_key: null });
    expect(el.textContent).toContain(t("automation.ai.models.failed", {
      message: "요청한 API 주소나 모델을 찾지 못했습니다 (HTTP 404 Not Found)" }));
    expect(el.querySelector("input#automation-ai-model")).toBeTruthy();

    // 다시 불러오기 버튼은 같은 값이어도 부른다.
    await click(buttonByText(el, t("automation.ai.models.load")));
    expect(client.automationAiModels).toHaveBeenCalledTimes(2);
    expect(el.querySelector("select#automation-ai-model")).toBeTruthy();
  });

  it("초안에서 효과가 없는 ‘직접 입력하면 멈춤/다시 시작’은 보이지 않고, 고쳐 저장하면 옛 값을 그대로 돌려보낸다", async () => {
    const legacy = { ...rule().spec, pause_on_user_input: false, resume_after_input_ms: 300_000 };
    const client = fakeClient({ rules: [rule({ spec: legacy })], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    expect(el.querySelector(".automation-advanced")?.textContent).toContain(t("automation.form.endAt.hint"));
    expect(el.querySelector("#automation-resume-after")).toBeNull();
    expect(el.textContent).not.toMatch(/직접 입력하면|다시 시작:|Pause in a terminal|Resume when/);
    setValue(el.querySelector("#automation-name"), "nudge 2");
    await click(el.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({
      rule_id: "r-1",
      spec: { name: "nudge 2", pause_on_user_input: false, resume_after_input_ms: 300_000 },
    });
  });

  it("재시도 대기 중인 실제 입력 실패는 정상 감시와 구분해 경고로 보인다", async () => {
    const client = fakeClient({
      rules: [rule({
        targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "input-blocked" }],
      })],
      history: [],
    });
    const el = await render(client);
    expect(el.querySelector(".automation-target")?.classList.contains("attention")).toBe(true);
    expect(el.querySelector(".automation-phase")?.classList.contains("attention")).toBe(true);
    expect(el.querySelector(".automation-phase")?.textContent).toContain(t("automation.reason.input-blocked"));
  });

  it("검색에서 숨겨진 텍스트 규칙의 전송 실패를 알리고 재전송 없이 해당 대상으로 이동한다", async () => {
    const failed = rule({
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "write-failed" }],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    const el = await render(client);
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    setValue(search, "other");
    expect(el.querySelector(".automation-target")).toBeNull();
    const recovery = el.querySelector('.automation-recovery [aria-live="polite"] .automation-recovery-row');
    expect(recovery?.textContent).toContain(t("automation.reason.write-failed"));
    await click(recovery!.querySelector("button"));
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(el.querySelector(".automation-target"));
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("터미널 입력 실패 복구 안내에서 대상 행과 재시도 조작으로 이동한다", async () => {
    const aiRule = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "input-blocked" }],
    });
    const client = fakeClient({ rules: [aiRule], history: [] });
    const el = await render(client);
    const recovery = el.querySelector<HTMLElement>(".automation-recovery-row")!;
    expect(recovery.textContent).toContain(t("automation.reason.input-blocked"));
    await click(recovery.querySelector("button"));
    const row = el.querySelector<HTMLElement>(".automation-target")!;
    expect(document.activeElement).toBe(row);
    expect(row.querySelector(`[aria-label^="${t("automation.target.retry")}"]`)).not.toBeNull();
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("여러 터미널의 초안 성공과 AI 실패를 구분하고 실패한 대상만 다시 시도한다", async () => {
    const aiRule = rule({
      spec: { ...rule().spec, target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, text: "", writer: { goal: "검토" } },
      targets: [
        { session_id: "sess-a", phase: "paused", fires: 1, reason_code: "cli-draft" },
        { session_id: "sess-b", phase: "watching", fires: 0, reason_code: "ai-error", detail: "network" },
      ],
    });
    const client = fakeClient({ rules: [aiRule], history: [{
      rule_id: "r-1", session_id: "sess-a", change: "paused", reason_code: "cli-draft", text: "review", at_ms: 100,
    }] });
    let finish!: (value: AutomationRule) => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = await render(client);
    const [success, failed] = [...el.querySelectorAll(".automation-target")];
    expect(success.textContent).toContain(t("automation.target.draftReady"));
    expect(success.textContent).not.toContain(t("automation.target.aiFailed"));
    expect(failed.textContent).toContain(t("automation.target.aiFailed"));
    expect(failed.textContent).toContain(t("automation.reason.ai-error"));
    expect(success.querySelector(`[aria-label^="${t("automation.target.retry")}"]`)).toBeNull();
    const retry = failed.querySelector<HTMLButtonElement>(`[aria-label^="${t("automation.target.retry")}"]`)!;
    act(() => retry.click());
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "retry_target", session_id: "sess-b" });
    expect(retry.disabled).toBe(true);
    act(() => retry.click());
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await act(async () => finish(aiRule));
  });

  it("AI 초안 실패 후 대상만 바꾸면 저장된 범위로 재시도함을 알리고 목표와 편집 설정을 유지한다", async () => {
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "빌드 결과 확인" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error", detail: "offline" }],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const retry = () => buttonByText(el, t("automation.target.retry"))!;
    const all = el.querySelector<HTMLInputElement>('input[name="automation-target"][value="all"]')!;
    await click(all);
    expect(all.checked).toBe(true);
    expect(linkedDescriptions(retry()).join(" ")).toContain("저장된 대상");
    setValue(el.querySelector("#automation-goal"), "새 빌드 결과 확인");
    expect(linkedDescriptions(retry()).join(" ")).toContain("저장된 목표");
    expect(linkedDescriptions(retry()).join(" ")).toContain("저장된 대상");
    client.automationUpdate.mockResolvedValueOnce(failed);
    await click(retry());
    expect(client.automationUpdate.mock.calls).toEqual([
      [{ rule_id: "r-1", session_id: "sess-a", action: "retry_target" }],
    ]);
    expect(el.textContent).toContain(t("automation.target.retryQueued"));
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("새 빌드 결과 확인");
    expect(el.querySelector<HTMLInputElement>('input[name="automation-target"][value="all"]')?.checked).toBe(true);
    expect(useAutomationStore.getState().draft).toMatchObject({ targetKind: "all", goal: "새 빌드 결과 확인" });
  });

  it("일부 터미널의 AI 작성 실패 후 목표를 편집하면 재시도에 저장된 목표가 쓰임을 알린다", async () => {
    const ai = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "기존 목표" } },
      targets: [
        { session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error", detail: "provider unavailable" },
        { session_id: "sess-b", phase: "watching", fires: 1 },
      ],
    });
    const client = fakeClient({ rules: [ai], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const goal = el.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    const retry = () => buttonByText(el, t("automation.target.retry"))!;
    setValue(goal, "편집 중인 목표");
    expect(el.textContent).toContain(t("automation.list.retryOnly", { retry: t("automation.target.retry") }));
    expect(linkedDescriptions(retry()).join(" ")).toContain("저장된 목표");
    await click(el.querySelector(".automation-rule-toggle"));
    expect(linkedDescriptions(retry()).join(" ")).toContain("저장된 목표");
    expect(linkedDescriptions(retry()).join(" ")).toContain("provider unavailable");
    expect(retry().disabled).toBe(false);
    expect(goal.value).toBe("편집 중인 목표");
    setValue(goal, "기존 목표");
    expect(linkedDescriptions(retry()).join(" ")).not.toContain("저장된 목표");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["제공자 503", "provider temporarily unavailable"],
    ["네트워크 시간 초과", "AI request timed out"],
  ])("초안 생성 중 %s 오류를 안내하고 편집 중인 목표를 유지하며 해당 터미널만 재시도한다", async (_, detail) => {
    const spec = { ...rule().spec, protected: true, text: "", writer: { goal: "기존 목표" } };
    const target = { session_id: "sess-a", phase: "watching" as const, fires: 0 };
    const writing = rule({ spec, targets: [{ ...target, in_flight: true, reason_code: "ai-writing" }] });
    const failed = rule({ spec, targets: [{ ...target, reason_code: "ai-error", detail,
      next_fire_at_ms: Date.now() + 60_000 }] });
    const list = { rules: [writing], history: [] };
    const client = fakeClient(list, { base_url: "http://localhost/v1", model: "local", has_key: false });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    const goal = () => el.querySelector<HTMLTextAreaElement>("#automation-goal");
    setValue(goal(), "저장하지 않은 목표");
    const refresh = async (next: AutomationRule) => {
      list.rules = [next];
      await act(async () => useAutomationStore.getState().refresh(client));
    };
    await refresh(failed);
    const row = () => el.querySelector<HTMLElement>(".automation-target")!;
    expect(row().textContent).toContain(t("automation.target.aiFailed"));
    expect(row().textContent).toContain(t("automation.reason.ai-error"));
    expect(goal()?.value).toBe("저장하지 않은 목표");
    const retry = buttonByText(row(), t("automation.target.retry"))!;
    expect(retry.disabled).toBe(false);
    // 데몬의 영어 원문 대신 규칙 행은 우리말 원인을 읽는다(beforeEach가 언어를 ko로 둔다).
    const shown = automationFailureText(detail, "ko") ?? detail;
    expect(linkedDescriptions(retry).join(" ")).toContain(shown);
    expect(linkedDescriptions(retry).join(" ")).not.toContain(detail);
    client.automationUpdate.mockResolvedValueOnce(failed);
    await click(retry);
    expect(client.automationUpdate.mock.calls).toEqual([
      [{ rule_id: "r-1", session_id: "sess-a", action: "retry_target" }],
    ]);
    expect(row().textContent).toContain(t("automation.target.retryQueued"));
    expect(row().textContent).not.toContain(shown);
    expect(goal()?.value).toBe("저장하지 않은 목표");
    await refresh(writing);
    expect(row().textContent).toContain(t("automation.reason.ai-writing"));
    expect(buttonByText(row(), t("automation.target.retry"))).toBeUndefined();
    await refresh(rule({ spec, targets: [{ ...target, phase: "paused", reason_code: "ai-approval",
      review_status: "pending", pending_text: "새로 받은 초안" }] }));
    expect(row().textContent).toContain("새로 받은 초안");
    expect(row().textContent).not.toContain(t("automation.target.aiFailed"));
    expect(goal()?.value).toBe("저장하지 않은 목표");
  });

  it("펼친 규칙의 AI 대상 재시도가 즉시 거절돼도 더블클릭은 한 번만 처리하고 키보드 재시도는 허용한다", async () => {
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error" }],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    client.automationUpdate.mockRejectedValue(new RpcClientError("BUSY", "server busy"));
    const el = await render(client);
    await click(el.querySelector(".automation-rule-toggle"));
    const retry = buttonByText(el, t("automation.target.retry"))!;
    const press = async (detail: number) => {
      expect(retry.isConnected).toBe(true);
      expect(retry.disabled).toBe(false);
      await act(async () => {
        retry.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
      });
      await flush();
    };
    await press(1);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await press(2);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(el.querySelector(".automation-rule [role=alert]")?.textContent).toContain("server busy");
    await press(0);
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
    expect(client.automationUpdate.mock.calls[1]).toEqual(client.automationUpdate.mock.calls[0]);
  });

  it.each(["ko", "en"] as const)("접힌 규칙에서 재시도 버튼마다 해당 터미널의 실패 원인을 연결한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [
        { session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-empty-reply" },
        { session_id: "sess-b", phase: "watching", fires: 0, reason_code: "ai-error" },
      ],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    const el = await render(client);
    const retries = el.querySelectorAll<HTMLButtonElement>(".automation-rule-retry");
    expect(retries).toHaveLength(2);
    const reasons = [t("automation.reason.ai-empty-reply"), t("automation.reason.ai-error")];
    retries.forEach((button, i) => {
      button.focus();
      expect(document.activeElement).toBe(button);
      expect(linkedDescriptions(button)).toContain(reasons[i]);
      expect(linkedDescriptions(button)).not.toContain(reasons[1 - i]);
    });
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("빈 AI 응답은 연결 오류와 구분해 터미널 미입력과 재시도를 안내한다", async () => {
    useI18nStore.setState({ language: "ko" });
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-empty-reply" }],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    const el = await render(client);
    expect(el.querySelector(".automation-phase")?.textContent).toContain(
      "AI 응답이 비어 있어 터미널에 아무것도 입력하지 않았습니다.",
    );
    expect(el.textContent).not.toContain(t("automation.reason.ai-error"));
    expect(buttonByText(el, t("automation.target.retry"))?.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["ko", "en"] as const)("재시도 접수 뒤 늦은 목록과 조회 오류를 거쳐 같은 실패가 다시 오면 재시도를 복원한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error", detail: "AI timeout",
        next_fire_at_ms: Date.now() + 60_000 }],
    });
    const list = { rules: [failed], history: [] };
    const client = fakeClient(list);
    client.automationUpdate.mockResolvedValueOnce(failed);
    const el = await render(client);
    const retry = () => buttonByText(el, t("automation.target.retry"));
    const phase = () => el.querySelector(".automation-phase");
    let finish!: (result: AutomationListResult) => void;
    client.automationList.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { refresh } = useAutomationStore.getState();
    const old = refresh(client);
    await click(retry());
    await act(async () => { finish(list); await old; });
    client.automationList.mockRejectedValueOnce(new Error("offline"));
    await act(async () => refresh(client));
    expect(phase()?.textContent).toBe(t("automation.target.retryQueued"));
    expect(phase()?.getAttribute("aria-live")).toBe("polite");
    expect(el.querySelector(".automation-target-when, .automation-failure-detail")).toBeNull();
    expect(retry()).toBeUndefined();
    expect(buttonByText(el, t("automation.list.pause"))?.disabled).toBe(false);
    expect(buttonByText(el, t("automation.list.fireNow"))?.disabled).toBe(true);
    await act(async () => refresh(client));
    expect(phase()?.textContent).toContain(t("automation.reason.ai-error"));
    expect(el.querySelector(".automation-target")?.textContent).toContain("AI timeout");
    expect(retry()?.disabled).toBe(false);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("늦은 재시도 응답은 먼저 도착한 터미널 결과를 덮어쓰지 않는다 (같은 대상 %s)", async sameTarget => {
    const failed = rule({
      spec: { ...rule().spec, target: { kind: "all" }, text: "", writer: { goal: "검토" } },
      targets: [
        { session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error" },
        { session_id: "sess-b", phase: "watching", fires: 0 },
      ],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    const el = await render(client);
    let finish!: (result: AutomationRule) => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click(buttonByText(el, t("automation.target.retry")));
    const fresh = structuredClone(failed);
    Object.assign(fresh.targets[sameTarget ? 0 : 1], { fires: 1, reason_code: null });
    client.automationList.mockResolvedValueOnce({ rules: [fresh], history: [] });
    await act(async () => useAutomationStore.getState().refresh(client));
    await act(async () => { finish(failed); });
    const [first, second] = el.querySelectorAll(".automation-target");
    expect((sameTarget ? first : second).querySelector(".automation-target-fires")?.textContent)
      .toBe(t("automation.list.fires", { n: 1 }));
    expect(first.textContent?.includes(t("automation.target.retryQueued"))).toBe(!sameTarget);
    expect(second.textContent).not.toContain(t("automation.target.retryQueued"));
  });

  it.each(["접수", "거절", "미확인"])("화면 이탈 후 늦은 AI 작성 재시도 %s 응답이 새 화면 안내를 덮지 않는다", async outcome => {
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error" }],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    const el = await render(client);
    let finish!: () => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "거절") return reject(new RpcClientError("BUSY", "try later"));
        resolve(outcome === "접수" ? failed : { ...failed, rule_id: "unrelated" });
      };
    }));
    await click(buttonByText(el, t("automation.target.retry")));
    expect(client.automationUpdate).toHaveBeenCalledWith(expect.objectContaining({ action: "retry_target" }));
    leave();
    useWorkbenchStore.setState({ page: "terminal", toast: "새 화면 안내" });
    await act(async () => finish());
    await flush();
    expect(useWorkbenchStore.getState().toast).toBe("새 화면 안내");
    if (outcome === "접수") expect(useAutomationStore.getState().rules[0].targets[0]).toMatchObject({ retryQueued: true });
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("다른 규칙의 재시도 응답은 접수로 알리지 않고 현재 대상에서 다시 시도할 수 있다", async () => {
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error" }],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    client.automationUpdate.mockResolvedValueOnce({ ...failed, rule_id: "unrelated" }).mockResolvedValueOnce(failed);
    const el = await render(client);
    const retry = () => buttonByText(el, t("automation.target.retry"));
    await click(retry());
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.target.retryUnconfirmed"));
    expect(retry()?.disabled).toBe(false);
    expect(el.querySelector(".automation-phase")?.textContent).toContain(t("automation.reason.ai-error"));

    await click(retry());
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.target.retryRequested"));
    expect(el.querySelector(".automation-phase")?.textContent).toBe(t("automation.target.retryQueued"));
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
  });

  it("빈 응답 재시도의 접수 여부를 확인하는 동안 전체 실행으로 중복 요청하지 않는다", async () => {
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-empty-reply" }],
    });
    const list = { rules: [failed], history: [] };
    const client = fakeClient(list);
    const el = await render(client);
    let finish!: (result: AutomationListResult) => void;
    client.automationUpdate.mockRejectedValueOnce(new Error("retry reply lost"));
    client.automationList.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const fire = () => buttonByText(el, t("automation.list.fireNow"));
    await click(buttonByText(el, t("automation.target.retry")));
    await flush();
    expect(el.querySelector(".automation-phase")?.textContent).toBe(t("automation.target.retryUnconfirmed"));
    await click(fire());
    expect(client.automationUpdate.mock.calls.map(([request]) => request.action)).toEqual(["retry_target"]);
    expect(fire()?.disabled).toBe(true);

    await act(async () => finish(list));
    await flush();
    expect(fire()?.disabled).toBe(false);
    expect(buttonByText(el, t("automation.target.retry"))?.disabled).toBe(false);
  });

  it.each(["응답 유실", "규칙 누락", "대상 목록 누락"] as const)("미확인 재시도의 상태 조회가 실패하면 같은 대상을 잠그고 성공 조회 뒤에만 복구한다 (%s)", async failure => {
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error", next_fire_at_ms: Date.now() + 60_000 }],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    if (failure === "응답 유실") client.automationUpdate.mockRejectedValueOnce(new Error("retry reply lost"));
    else client.automationUpdate.mockResolvedValueOnce(
      (failure === "규칙 누락" ? undefined : { ...failed, targets: undefined }) as unknown as AutomationRule,
    );
    const el = await render(client);
    const countdown = () => el.querySelector(".automation-target .automation-target-when");
    expect(countdown()).not.toBeNull();
    const retry = () => buttonByText(el, t("automation.target.retry"));
    client.automationList.mockRejectedValueOnce(new Error("status unavailable"));
    await click(retry());
    await flush();
    expect(retry()?.disabled ?? true).toBe(true);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.target.retryUnconfirmed"));
    expect(el.querySelector(".automation-phase")?.textContent).toBe(t("automation.target.retryUnconfirmed"));
    expect(countdown()).toBeNull();
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);

    await act(async () => useAutomationStore.getState().refresh(client));
    expect(countdown()).not.toBeNull();
    expect(retry()?.disabled).toBe(false);
    const card = retry()!.closest(".automation-rule")!;
    expect(card.textContent).not.toContain(t("automation.target.retryUnconfirmed"));
    expect(card.querySelector(".automation-rule-toggle")?.getAttribute("aria-disabled")).not.toBe("true");
    await click(retry());
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
  });

  it.each(["automation_review_changed", "rpc_deadline"])("AI 작성 실패 재시도의 거절과 시간 초과를 구분하고 편집 중인 목표를 보존한다 (%s)", async reason => {
    const failed = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "저장된 목표" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error", detail: "AI timeout" }],
    });
    const client = fakeClient({ rules: [failed], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.list.edit")));
    setValue(el.querySelector("#automation-goal"), "편집 중인 목표");
    const retry = () => buttonByText(el, t("automation.target.retry"));
    const deadline = reason === "rpc_deadline";
    client.automationUpdate.mockRejectedValueOnce(new RpcClientError("BUSY",
      deadline ? "rpc timed out" : "review update in progress", true, { reason_code: reason }));
    client.automationList.mockRejectedValueOnce(new Error("status unavailable"));
    await click(retry());
    await flush();
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("편집 중인 목표");
    expect(useWorkbenchStore.getState().toast).toBe(t(deadline
      ? "automation.target.retryUnconfirmed" : "automation.error.rejected.automation_review_changed"));
    expect(el.querySelector(".automation-phase")?.textContent === t("automation.target.retryUnconfirmed")).toBe(deadline);
    await act(async () => useAutomationStore.getState().refresh(client));
    expect(retry()?.disabled).toBe(false);
  });

  it("재시도가 상태 변경으로 거절되면 최신 목록을 즉시 읽어 복구 동작을 갱신한다", async () => {
    const active = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error" }],
    });
    const paused: AutomationRule = {
      ...active, status: "paused",
      targets: [{ ...active.targets[0], phase: "paused" }],
    };
    const client = fakeClient({ rules: [active], history: [] });
    const el = await render(client);
    let answer!: (value: AutomationRule) => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    act(() => { buttonByText(el, t("automation.target.retry"))!.click(); });
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    client.automationList.mockResolvedValue({ rules: [paused], history: [] });
    const reads = client.automationList.mock.calls.length;
    await act(async () => answer(paused));
    await flush();

    expect(useWorkbenchStore.getState().toast).toBe(t("automation.error.rejected.automation_target_not_retryable"));
    expect(client.automationList.mock.calls.length).toBeGreaterThan(reads);
    expect(buttonByText(el, t("automation.list.resume"))).toBeDefined();
    expect(buttonByText(el, t("automation.target.retry"))).toBeUndefined();
  });

  it("연결 교체 뒤 늦은 재시도 실패는 이전 데몬의 목록이나 오류를 새 연결에 표시하지 않는다", async () => {
    const failed = rule({
      spec: { ...rule().spec, name: "이전 연결", text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error" }],
    });
    const currentRule = rule({
      spec: { ...rule().spec, name: "새 연결", text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
    });
    const previous = fakeClient({ rules: [failed], history: [] });
    const current = fakeClient({ rules: [currentRule], history: [] });
    const el = await render(previous);
    let fail!: (error: Error) => void;
    previous.automationUpdate.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    await click(buttonByText(el, t("automation.target.retry")));
    await act(async () => { root!.render(<AutomationPage client={current} />); });
    expect(el.querySelector(".automation-rule-title")?.textContent).toBe("새 연결");
    const reads = previous.automationList.mock.calls.length;
    const toast = useWorkbenchStore.getState().toast;
    await act(async () => { fail(new Error("previous-retry-offline")); await flush(); });
    expect(previous.automationList).toHaveBeenCalledTimes(reads);
    expect(el.querySelector(".automation-rule-title")?.textContent).toBe("새 연결");
    expect(el.querySelector(".automation-rule")?.textContent).not.toContain("previous-retry-offline");
    expect(useWorkbenchStore.getState().toast).toBe(toast);
    expect(current.automationUpdate).not.toHaveBeenCalled();
  });

  it("수동 검토 규칙의 생성 실패는 자동 재시도를 예고하거나 기록에서 바로 재실행하지 않는다", async () => {
    const failed = rule({
      spec: { ...rule().spec, trigger: { kind: "manual_context" }, text: "", writer: { goal: "검토" }, protected: true },
      targets: [{ session_id: "sess-a", phase: "watching", reason_code: "ai-rate-limited", fires: 0 }],
    });
    const client = fakeClient({ rules: [failed], history: [{
      rule_id: failed.rule_id, session_id: "sess-a", event_id: "latest", change: "failed",
      reason_code: "ai-rate-limited", at_ms: 1000,
    }] });
    const el = await render(client);
    const recovery = el.querySelector(".automation-recovery")!;
    expect(recovery.textContent).toContain(t("context.rateLimited"));
    expect(recovery.textContent).not.toContain("자동 재시도 대기");
    expect(el.querySelector(".automation-phase")?.textContent).toContain(t("context.rateLimited"));
    await openHistory(el);
    const row = el.querySelector<HTMLElement>(".automation-history-row")!;
    await click(row.querySelector("summary"));
    expect(row.textContent).toContain(t("context.rateLimited"));
    expect(buttonByText(row, t("automation.history.retry"))).toBeUndefined();
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("기록 재실행은 최신 실패 한 곳만 확인하며 중복 확인이나 접수 직후 재전송을 막는다", async () => {
    const failed = rule({
      spec: { ...rule().spec, target: { kind: "all" }, writer: { goal: "검토" }, text: "", protected: false },
      targets: [
        { session_id: "sess-a", phase: "watching", reason_code: "ai-error", fires: 0 },
        { session_id: "sess-b", phase: "watching", fires: 1 },
      ],
    });
    const event = {
      rule_id: failed.rule_id, session_id: "sess-a", event_id: "new", change: "failed" as const,
      reason_code: "ai-error", text: "이전 입력", at_ms: 1000,
    };
    const client = fakeClient({ rules: [failed], history: [event, { ...event, event_id: "old" }] });
    let finish!: (result: AutomationRule) => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const el = await render(client);
    await openHistory(el);
    const rows = el.querySelectorAll<HTMLElement>(".automation-history-row");
    for (const row of rows) await click(row.querySelector("summary"));
    expect(buttonByText(rows[1], t("automation.history.retry"))).toBeUndefined();
    const retry = buttonByText(rows[0], t("automation.history.retry"))!;
    await click(retry);
    const prompt = el.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(document.activeElement).toBe(prompt.querySelector("button"));
    expect(confirmationKey("Tab")).toBe(true);
    expect(document.activeElement).toBe(buttonByText(el, t("automation.history.retryConfirm")));
    expect(linkedDescriptions(document.activeElement!)).toEqual(linkedDescriptions(prompt));
    expect(confirmationKey("Escape")).toBe(true);
    expect(document.activeElement).toBe(retry);
    expect(prompt.isConnected).toBe(false);
    await click(retry);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(el.querySelector("dialog[open]")?.textContent).toContain(t("automation.ai.directMode"));
    const confirm = buttonByText(el, t("automation.history.retryConfirm"))!;
    act(() => { confirm.click(); confirm.click(); });
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: failed.rule_id, action: "retry_target", session_id: "sess-a" });
    expect(retry.disabled).toBe(true);
    await act(async () => finish(failed));
    expect(buttonByText(el, t("automation.history.retry"))).toBeUndefined();
    expect(el.querySelector(".automation-phase")?.textContent).toBe(t("automation.target.retryQueued"));
    const progress = (row: HTMLElement) => Array.from(row.querySelectorAll(".automation-history-text [role=status]"))
      .find(status => status.textContent)?.textContent;
    expect(progress(rows[0])).toBe(t("automation.target.retryQueued"));
    const writing = { ...failed.targets[0], in_flight: true, reason_code: "ai-writing" };
    act(() => useAutomationStore.setState({ rules: [{ ...failed, targets: [writing, failed.targets[1]] }] }));
    expect(progress(rows[0])).toBe(t("automation.reason.ai-writing"));
    expect(progress(rows[1])).toBeUndefined();
    expect(buttonByText(el, t("automation.history.retry"))).toBeUndefined();
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    act(() => useAutomationStore.setState({ rules: [failed] }));
    expect(progress(rows[0])).toBeUndefined();
    expect(buttonByText(rows[0], t("automation.history.retry"))?.disabled).toBe(false);
  });

  it.each(["newer", "spec", "paused", "partial", "offline", "inFlight", "closed"])(
    "기록 재실행 확인 중 대상이나 설정이 바뀌면 요청을 취소한다 (%s)", async change => {
      const target = { session_id: "sess-a", phase: "watching" as const, reason_code: "ai-error", fires: 0 };
      const failed = rule({ spec: { ...rule().spec, text: "", writer: { goal: "검토" }, protected: true }, targets: [target] });
      const event = {
        rule_id: failed.rule_id, session_id: target.session_id, event_id: "failure", at_ms: 1000,
        change: "failed" as const, reason_code: target.reason_code,
      };
      const el = await render(fakeClient({ rules: [failed], history: [event] }));
      await openHistory(el);
      const summary = el.querySelector<HTMLElement>(".automation-history-text summary")!;
      await click(summary);
      await click(buttonByText(el, t("automation.history.retry")));
      expect(el.querySelector("dialog[open]")?.textContent).toContain(t("automation.ai.approvalMode"));
      buttonByText(el, t("automation.history.retryConfirm"))!.focus();
      act(() => {
        const { setState } = useAutomationStore;
        if (change === "closed") useWorkbenchStore.setState({ panes: {} });
        if (change === "newer") setState({ history: [{ ...event, event_id: "new", change: "fired" }, event] });
        if (change === "spec") setState({ rules: [{ ...failed, spec: { ...failed.spec, protected: false } }] });
        if (change === "paused") setState({ rules: [{ ...failed, status: "paused" }] });
        if (change === "partial") setState({ rules: [{ ...failed, targets: [{ ...target, review_status: "partial" }] }] });
        if (change === "offline") setState({ error: "offline" });
        if (change === "inFlight") setState({ rules: [{ ...failed, targets: [{ ...target, in_flight: true }] }] });
      });
      expect(el.querySelector("dialog[open]")).toBeNull();
      expect(document.activeElement).toBe(summary);
      expect(buttonByText(el, t("automation.history.retryConfirm"))).toBeUndefined();
    },
  );

  it.each(["ko", "en"] as const)("max_tokens 거절 시 수동 재시도 대신 확인 방법을 안내한다 (%s)", async language => {
    useI18nStore.setState({ language });
    const aiRule = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "paused", fires: 0, reason_code: "ai-max-tokens" }],
    });
    const client = fakeClient({ rules: [aiRule], history: [] });
    const el = await render(client);
    const recovery = el.querySelector<HTMLElement>(".automation-recovery-row")!;
    expect(recovery.textContent).toContain(t("automation.reason.ai-max-tokens"));
    const option = recovery.querySelector("button")!;
    await click(option);
    const target = el.querySelector<HTMLElement>(".automation-target")!;
    expect(document.activeElement).toBe(target);
    expect(target.querySelector(`[aria-label^="${t("automation.target.retry")}"]`)).toBeNull();
    expect(option.textContent).toBe(language === "ko" ? "확인 방법 보기" : "Show status options");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("연결 실패를 따로 재시도할 수 있고 이미 처리 중인 대상에는 재시도를 제공하지 않는다", async () => {
    const aiRule = rule({
      spec: { ...rule().spec, target: { kind: "all" }, text: "", writer: { goal: "검토" } },
      targets: [
        { session_id: "sess-a", phase: "paused", fires: 0, reason_code: "ai-auth" },
        { session_id: "sess-b", phase: "watching", fires: 0, reason_code: "ai-error", in_flight: true },
      ],
    });
    const client = fakeClient({ rules: [aiRule], history: [] });
    const el = await render(client);
    const retries = el.querySelectorAll(`[aria-label^="${t("automation.target.retry")}"]`);
    expect(retries).toHaveLength(1);
    expect(el.querySelector(".automation-target")?.textContent).toContain(t("automation.target.aiFailed"));
    expect(buttonByText(el, t("automation.list.fixConnection"))).toBeDefined();
    await click(retries[0]);
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "retry_target", session_id: "sess-a" });
  });

  it("구 데몬이 대상별 재시도를 거절해도 전체 터미널 재실행으로 대체하지 않는다", async () => {
    const aiRule = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error" }],
    });
    const client = fakeClient({ rules: [aiRule], history: [] });
    client.automationUpdate.mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "unknown action retry_target"));
    const el = await render(client);
    await click(el.querySelector(`[aria-label^="${t("automation.target.retry")}"]`));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "retry_target", session_id: "sess-a" });
    expect(el.querySelector(".automation-rule [role=alert]")?.textContent).toContain("unknown action retry_target");
  });

  it.each(["cli-not-reading", "input-blocked", "write-failed"])("초안을 알리지 못한 %s 대상만 재시도한다", async (reason) => {
    const aiRule = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{ session_id: "sess-a", phase: "watching", fires: 0, reason_code: reason }],
    });
    const client = fakeClient({ rules: [aiRule], history: [] });
    const el = await render(client);
    expect(el.querySelector(".automation-target")?.textContent).toContain(t("automation.target.aiFailed"));
    await click(el.querySelector(`[aria-label^="${t("automation.target.retry")}"]`));
    expect(client.automationUpdate).toHaveBeenCalledWith({ rule_id: "r-1", action: "retry_target", session_id: "sess-a" });
  });

  it.each([false, true])("left-unsent는 검토 ID로 한 단계 되돌리고 완료 안내를 표시한다 (응답 유실 %s)", async lostReply => {
    const aiRule = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "검토" } },
      targets: [{
        session_id: "sess-a", phase: "paused" as const, fires: 0, reason_code: "left-unsent",
        pending_text: "partially entered", review_id: "review-partial-1", review_status: "partial" as const,
      }],
    });
    const client = fakeClient({ rules: [aiRule], history: [] });
    const el = await render(client);
    expect(el.querySelector(".automation-target")?.textContent).toContain(t("automation.reason.left-unsent"));
    expect(el.querySelector(`[aria-label^="${t("automation.target.retry")}"]`)).toBeNull();
    const undo = el.querySelector(`[aria-label^="${t("automation.recovery.undo")}"]`);
    expect(undo).toBeTruthy();
    expect(linkedDescriptions(undo!)).toEqual([
      "partially entered", t("automation.recovery.hint"), t("automation.recovery.undoHint"),
    ]);

    const undone = rule({
      ...aiRule,
      targets: [{
        ...aiRule.targets[0], phase: "watching" as const, reason_code: "undone", review_status: "undone" as const,
      }],
    });
    client.automationUpdate.mockImplementationOnce(async () => {
      client.automationList.mockResolvedValue({ rules: [undone], history: [] });
      if (lostReply) throw new Error("undo reply lost");
      return undone;
    });
    await click(undo);
    expect(client.automationUpdate).toHaveBeenCalledWith({
      rule_id: "r-1", action: "undo", session_id: "sess-a", review_id: "review-partial-1",
    });
    expect(el.querySelector(`[aria-label^="${t("automation.recovery.undo")}"]`)).toBeNull();
    expect(el.querySelector(".automation-review-status")?.textContent).toBe(t("automation.review.undone"));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.recovery.undoneToast"));
    expect(useAutomationStore.getState().reviewRequests).toHaveLength(0);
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

  it.each(["ai-auth", "ai-rejected", "ai-max-tokens", "ai-quota"])("키·요청 거절(%s)로 멈춘 AI 규칙: 카드의 'AI 연결'이 저장된 연결의 키 칸까지 바로 간다", async (reason) => {
    // 밤사이 키가 거절돼 규칙이 멈췄다 — 알림을 받고 돌아온 사람이 "AI가 작성"을 다시 누르고
    // "변경"을 찾아 돌지 않도록, 멈춘 카드에서 한 번에 키를 고친다.
    const saved = { base_url: "https://api.example.com/v1", model: "gpt-test", has_key: true };
    const paused = rule({
      spec: { ...rule().spec, text: "", writer: { goal: "Ship the importer" } },
      targets: [{ session_id: "sess-a", phase: "paused", fires: 3, reason_code: reason, detail: "HTTP 401 Unauthorized" }],
    });
    const client = fakeClient({ rules: [paused], history: [] }, saved);
    const el = await render(client);
    const fix = buttonByText(el, t("automation.list.fixConnection"));
    expect(fix?.title).toBe(t("automation.list.fixConnectionHint"));
    await click(fix);

    // 그 규칙의 편집 폼이 AI가 작성으로 열리고, 연결을 읽은 뒤 저장된 연결을 고치는 칸이 펼쳐진다.
    expect(el.querySelector<HTMLInputElement>('input[name="automation-text-mode"][value="ai"]')?.checked).toBe(true);
    expect(el.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("Ship the importer");
    expect(el.querySelector<HTMLInputElement>("#automation-ai-url")?.value).toBe(saved.base_url);
    expect(el.querySelector<HTMLInputElement>("#automation-ai-key")?.value).toBe("");
    expect(client.automationAiModels).toHaveBeenCalledWith({ base_url: saved.base_url, api_key: null });
    // 초점은 바로 키 칸에 — 폼 제목이 그 뒤에 빼앗지 않는다.
    expect(document.activeElement?.id).toBe("automation-ai-key");

    // 키를 고쳐 저장한다 — 데몬이 연결 문제로 멈춘 규칙을 다시 돌린다.
    setValue(el.querySelector("#automation-ai-key"), "sk-new");
    await click(buttonByText(el, t("automation.ai.save")));
    expect(client.automationAiSet).toHaveBeenCalledWith({ base_url: saved.base_url, model: saved.model, api_key: "sk-new" });
    // 폼은 그 규칙을 편집 중인 그대로다(새 규칙 폼으로 바뀌지 않는다).
    expect(el.querySelector('button[type="submit"]')?.textContent).toBe(t("automation.form.save"));

    // 저장된 연결이 없으면(지운 뒤) 고치는 칸이 이미 펼쳐져 있다 — 주소 칸부터.
    await leave();
    const bare = await render(fakeClient({ rules: [paused], history: [] }, null));
    await click(buttonByText(bare, t("automation.list.fixConnection")));
    expect(bare.querySelector<HTMLInputElement>("#automation-ai-url")?.value).toBe("");
    expect(document.activeElement?.id).toBe("automation-ai-url");

    // 다른 이유로 멈춘 규칙, AI가 쓰지 않는 규칙, 끝난 규칙(연결을 고쳐도 다시 돌지 않는다)에는 단추가 없다.
    const other = fakeClient(
      {
        rules: [
          rule({ targets: [{ session_id: "sess-a", phase: "paused", fires: 1, reason_code: "cli-draft" }] }),
          rule({
            rule_id: "r-2",
            spec: { ...rule().spec, text: "", writer: { goal: "Ship" } },
            targets: [{ session_id: "sess-b", phase: "paused", fires: 1, reason_code: "cli-draft" }],
          }),
          rule({ ...paused, rule_id: "r-3", status: "ended", ended_reason: "end-time" }),
        ],
        history: [],
      },
      saved,
    );
    await leave();
    const plain = await render(other);
    expect(buttonByText(plain, t("automation.list.fixConnection"))).toBeUndefined();
  });

  it.each([
    ["ai-rejected", "automation.reason.ai-rejected", false],
    ["ai-max-tokens", "automation.reason.ai-max-tokens", true],
  ] as const)("거절 원인 %s에 맞는 안내를 대상 행에 보인다", async (reason, key, maxTokens) => {
    const client = fakeClient({
      rules: [
        rule({
          spec: { ...rule().spec, text: "", writer: { goal: "Ship the importer" } },
          targets: [{ session_id: "sess-a", phase: "paused", fires: 3, reason_code: reason,
            detail: maxTokens ? "provider rejected max_tokens" : "provider rejected the request" }],
        }),
      ],
      history: [],
    });
    const el = await render(client);
    const phase = el.querySelector(".automation-phase")?.textContent ?? "";
    expect(phase).toContain(t(key));
    expect(phase.includes("max_tokens")).toBe(maxTokens);
    expect(buttonByText(el, t("automation.list.fixConnection"))).toBeDefined();
    expect(buttonByText(el, t("automation.target.retry")) !== undefined).toBe(!maxTokens);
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

  it.each(["automation.ai.edit", "automation.ai.add"] as const)("AI 연결 설정을 취소하면 선택한 개인 계정과 기존 이름을 유지한다 (%s)", async action => {
    const work = { base_url: "https://work.example.test/v1", label: "회사", model: "work", has_key: true };
    const personal = { base_url: "https://personal.example.test/v1", label: "개인 계정", model: "home", has_key: true };
    const client = fakeClient();
    client.automationAiGet.mockResolvedValue({ config: work, endpoints: [work, personal] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const panel = el.querySelector<HTMLElement>(".automation-ai")!;
    const picker = () => panel.querySelector<HTMLSelectElement>("#automation-ai-endpoint")!;
    act(() => {
      picker().value = personal.base_url;
      picker().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(buttonByText(panel, t(action)));
    const name = () => panel.querySelector<HTMLInputElement>("#automation-ai-label")!;
    expect(name().value).toBe(action === "automation.ai.edit" ? personal.label : "");
    setValue(name(), "수정 중");
    if (action === "automation.ai.add") {
      const model = panel.querySelector<HTMLInputElement>("input#automation-ai-model")!;
      expect(model.value).toBe("");
      setValue(model, "draft-model");
    }
    await click(buttonByText(panel, t("automation.form.cancel")));
    expect(picker().value).toBe(personal.base_url);
    expect(picker().selectedOptions[0].text).toContain(personal.model);
    expect(panel.querySelector(".automation-ai-summary")?.textContent).toContain(work.label);
    await click(buttonByText(panel, t("automation.ai.edit")));
    expect(name().value).toBe(personal.label);
    expect(panel.querySelector<HTMLSelectElement | HTMLInputElement>("#automation-ai-model")?.value).toBe(personal.model);
    expect(client.automationAiSet).not.toHaveBeenCalled();
  });

  it("AI 연결 목록을 새로고침하는 중 데몬이 바뀌면 이전 조회 응답을 무시한다", async () => {
    const first = { base_url: "https://example.test/one", model: "first", has_key: true };
    const next = { base_url: "https://example.test/two", model: "next", has_key: false };
    const client = fakeClient();
    let finish!: (result: AutomationAiConfigResult) => void;
    client.automationAiGet.mockResolvedValueOnce({ config: first, endpoints: [first] })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const el = await render(client);
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    const picker = () => el.querySelector<HTMLSelectElement>("#automation-ai-endpoint");
    expect(picker()?.value).toBe(first.base_url);
    await click(buttonByText(el, t("automation.ai.refresh")));
    expect(client.automationAiGet).toHaveBeenCalledTimes(2);
    const other = fakeClient();
    other.automationAiGet.mockResolvedValue({ config: next, endpoints: [next] });
    await act(async () => { root!.render(<AutomationPage client={other} />); });
    expect(picker()?.value).toBe(next.base_url);
    await act(async () => finish({ config: first, endpoints: [first] }));
    expect(picker()?.value).toBe(next.base_url);
    expect(el.querySelector(".automation-ai")?.textContent).not.toContain(first.base_url);
    expect(other.automationAiModels).not.toHaveBeenCalled();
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
    client.automationList.mockRejectedValueOnce(new Error('unknown method "automation.list"'));
    const el = await render(client);
    expect(el.querySelector(".automation-notice")?.textContent).toContain(t("automation.unsupported"));
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    const side = el.querySelector<HTMLElement>(".automation-side")!;
    expect(side.textContent).not.toContain(t("automation.list.empty"));
    expect(side.querySelector("#automation-rule-search-count")).toBeNull();
    expect(buttonByText(side, t("automation.list.goToForm"))).toBeUndefined();
    expect(buttonByText(el, t("automation.openDaemonSettings"))?.disabled).toBe(false);

    await act(async () => { await useAutomationStore.getState().refresh(client); });
    expect(el.textContent).not.toContain(t("automation.unsupported"));
    expect(side.textContent).toContain(t("automation.list.empty"));
    await click(buttonByText(side, t("automation.list.goToForm")));
    expect(document.activeElement).toBe(el.querySelector("#automation-form-title"));
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
  });

  it("앱보다 오래된 데몬이 돌면 재시작할 곳을 알리고, 최신이거나 상태를 모르면 조용하다", async () => {
    // 앱을 업데이트해도 데몬은 남는다 — 전환 예약이 "invalid handoff action"으로만 실패했다.
    const status = (daemonOutdated: boolean) => async () =>
      ({ controlAlive: true, dataAlive: true, generation: 1, daemonOutdated });
    const outdated = { ...fakeClient(), transportStatus: vi.fn(status(true)) };
    const el = await render(outdated);
    const notice = el.querySelector(".automation-notice");
    expect(notice?.textContent).toContain(t("automation.daemonOutdated"));
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, "만들기는 막지 않는다").toBe(false);
    await click(buttonByText(el, t("automation.openDaemonSettings")));
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "general" });

    for (const client of [
      { ...fakeClient(), transportStatus: vi.fn(status(false)) },
      { ...fakeClient(), transportStatus: vi.fn(async () => { throw new Error("reconnecting"); }) },
      fakeClient(),
    ]) {
      act(() => root?.unmount());
      container?.remove();
      useWorkbenchStore.setState({ page: "automation" });
      expect((await render(client)).querySelector(".automation-notice")).toBeNull();
    }
  });
});

describe("AI CLI가 끝난 뒤 맨 셸에 보내지 않기", () => {
  const agentMode = (el: HTMLElement) => el.querySelector<HTMLInputElement>('input[name="automation-agents"]:checked')?.value;
  const summaries = (el: HTMLElement) => [...el.querySelectorAll(".automation-safety-summary")].map((p) => p.textContent);

  it("맨 셸에서 연 새 규칙에 AI CLI 터미널을 고르면 'AI CLI가 돌 때만'으로 두고 접힌 고급 설정 밖에 알린다", async () => {
    useWorkbenchStore.setState({ automationLeafId: "b" });
    const client = fakeClient();
    const el = await render(client);
    const [claudeBox] = [...el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
    expect(agentMode(el)).toBe("any");
    expect(summaries(el)).toContain(t("automation.form.safetySummary"));

    await click(claudeBox);
    expect(agentMode(el)).toBe("anyAi");
    expect(el.querySelector<HTMLDetailsElement>(".automation-advanced")?.open).toBe(false);
    expect(summaries(el)).toContain(t("automation.form.agentsSummary.waits"));

    // 사람이 "가리지 않음"을 고르면 따르고, 선택한 CLI 제한과 보호 모드 안내를 함께 보인다.
    await click(el.querySelector('input[name="automation-agents"][value="any"]'));
    expect(summaries(el)).toContain(t("automation.form.agentsSummary.any"));
    await click(el.querySelector('input[name="automation-trigger"][value="idle"]'));
    await click(buttonByText(el, t("automation.form.preset.continue")));
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate.mock.calls[0][0].spec).toMatchObject({
      target: { kind: "sessions", session_ids: ["sess-b", "sess-a"] }, agents: null,
    });
  });

  it("모든 터미널로 바꾸면 'AI CLI가 돌 때만'이 되고, 고치는 규칙은 저장된 값을 그대로 둔다", async () => {
    useWorkbenchStore.setState({ automationLeafId: "b" });
    const saved = rule({ spec: { ...rule().spec, agents: null, target: { kind: "sessions", session_ids: ["sess-b"] } }, targets: [] });
    const client = fakeClient({ rules: [saved], history: [] });
    const el = await render(client);
    await click(el.querySelector('input[name="automation-target"][value="all"]'));
    expect(agentMode(el)).toBe("anyAi");
    // "한 번"은 이 설정을 쓰지 않는다 — 요약도 없다.
    await click(el.querySelector('input[name="automation-trigger"][value="once"]'));
    expect(summaries(el)).toEqual([]);
    expect(el.querySelector("#automation-protected")).toBeNull();

    await click(buttonByText(el, t("automation.list.edit")));
    expect(agentMode(el)).toBe("any");
    await click(el.querySelectorAll<HTMLInputElement>(".automation-picker-item input")[0]);
    expect(agentMode(el)).toBe("any");
    expect(summaries(el)).toContain(t("automation.form.agentsSummary.any"));
  });
});


describe("보호 모드 검토", () => {
  const pendingRule = (): AutomationRule => rule({
    spec: {
      ...rule().spec,
      text: "",
      writer: { goal: "review safely" },
      protected: true,
    },
    targets: [{
      session_id: "sess-a",
      phase: "paused",
      fires: 0,
      reason_code: "ai-approval",
      pending_text: "run the tests",
      review_id: "proposal-1",
      review_status: "pending",
    }],
  });

  it("승인 바로가기에서 Enter는 본문에 머물고 Tab으로 동작을 선택한 뒤 Escape로 돌아간다", async () => {
    const rules = Array.from({ length: 20 }, (_, index) => rule({ rule_id: `plain-${index}` }));
    const client = fakeClient({ rules: [...rules, pendingRule()], history: [] });
    const el = await render(client);
    const jump = buttonByText(el, t("automation.review.jump", { n: 1 }))!;
    // 넓은 창에서는 모바일용 폼·목록 바로가기가 숨겨진다.
    for (const button of el.querySelectorAll<HTMLElement>(".automation-jump")) button.hidden = true;
    expect(document.activeElement?.id).toBe("automation-title");
    expect(confirmationKey("Tab")).toBe(true);
    expect(document.activeElement).toBe(jump);
    expect(confirmationKey("Tab", { shiftKey: true })).toBe(false);
    await enterOnFocus();
    const text = el.querySelector<HTMLElement>("[data-pending-review]")!;
    expect(document.activeElement).toBe(text);
    await enterOnFocus();
    expect(document.activeElement).toBe(text);
    expect(confirmationKey("Escape", { isComposing: true })).toBe(false);
    expect(confirmationKey("Escape", { repeat: true })).toBe(false);
    expect(confirmationKey("Tab", { ctrlKey: true })).toBe(false);
    expect(confirmationKey("Tab", { shiftKey: true })).toBe(false);
    expect(confirmationKey("Tab")).toBe(true);
    const approve = text.closest(".automation-target")!.querySelector("button.primary");
    expect(document.activeElement).toBe(approve);
    expect(confirmationKey("Tab", { shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(text);
    expect(confirmationKey("Tab")).toBe(true);
    expect(confirmationKey("Escape")).toBe(true);
    expect(document.activeElement).toBe(jump);
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(confirmationKey("Escape")).toBe(true);
    expect(useWorkbenchStore.getState().page).toBe("terminal");
  });

  it("여러 줄 제안의 입력 조건을 미리보기와 위험 확인, 승인 버튼에 한 번씩 연결한다", async () => {
    const pending = pendingRule();
    Object.assign(pending.targets[0], { pending_text: "first\nsecond", risk_confirmation_required: true });
    const client = fakeClient({ rules: [pending], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.review.jump", { n: 1 })));
    const preview = el.querySelector("[data-pending-review]")!;
    expect(document.activeElement).toBe(preview);
    const risk = el.querySelector(".automation-review-warning input")!;
    const approve = buttonByText(el, t("automation.review.approve"))!;
    for (const control of [preview, risk, approve]) {
      expect(linkedDescriptions(control).filter(text => text === t("automation.review.multiline"))).toHaveLength(1);
    }
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("승인은 이중 클릭과 Enter 반복에도 한 번만 보낸다", async () => {
    const client = fakeClient({ rules: [pendingRule()], history: [] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => {
      await gate;
      const approved = pendingRule();
      Object.assign(approved.targets[0], { review_status: "approved", reason_code: "approved" });
      return approved;
    });
    const el = await render(client);
    const approve = buttonByText(el, t("automation.review.approve"))!;
    approve.focus();
    act(() => { approve.click(); approve.click(); });
    await enterOnFocus();
    await enterOnFocus();
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it.each(["automation.review.approve", "automation.fields.open"] as const)(
    "승인 실패 직후 더블클릭의 두 번째 클릭을 무시하고 Enter 재시도를 허용한다 (%s)", async key => {
      const client = fieldClient();
      client.automationUpdate.mockRejectedValueOnce(new Error("offline"));
      const el = await render(client);
      const approve = () => buttonByText(el, t("automation.review.approve"))!;
      await click(approve());
      expect(el.querySelector(".automation-review-warning")?.textContent).toBe(t("automation.review.unconfirmed"));
      // 오류 안내가 생기면서 같은 좌표에 줄별 검토 버튼이 올 수도 있다.
      await act(async () => {
        buttonByText(el, t(key))!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      });
      expect(client.automationUpdate).toHaveBeenCalledTimes(1);
      expect(approve().disabled).toBe(false);
      approve().focus();
      await enterOnFocus();
      expect(client.automationUpdate).toHaveBeenCalledTimes(2);
      expect(client.automationUpdate.mock.calls[1]).toEqual(client.automationUpdate.mock.calls[0]);
    },
  );

  it("승인 탐색은 잠긴 동작을 건너뛰고 끝에서 Tab을 놓으며 행을 떠나면 복귀 대상을 잊는다", async () => {
    const client = fakeClient({ rules: [pendingRule()], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.review.jump", { n: 1 })));
    const row = el.querySelector<HTMLElement>(".automation-target")!;
    const approve = row.querySelector<HTMLButtonElement>("button.primary")!;
    const reject = row.querySelector<HTMLButtonElement>("button.danger")!;
    approve.disabled = true;
    expect(confirmationKey("Tab")).toBe(true);
    expect(document.activeElement).toBe(reject);
    const feedback = row.querySelector("select");
    if (feedback) {
      expect(confirmationKey("Tab")).toBe(true);
      expect(document.activeElement).toBe(feedback);
    }
    expect(confirmationKey("Tab")).toBe(false);
    act(() => el.querySelector<HTMLElement>("#automation-title")!.focus());
    act(() => reject.focus());
    expect(confirmationKey("Escape")).toBe(true);
    expect(useWorkbenchStore.getState().page).toBe("terminal");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("커밋 제안은 Escape로 원래 단추에 돌아가고 Tab으로 선택한 미리보기만 Enter로 연다", async () => {
    const proposal = rule({ status: "ended", targets: [{
      session_id: "sess-a", phase: "done", fires: 1, progress: {
        completed: "done", remaining: "", blocker: "", basis: "", strategy_change: false, steps: [],
        commit: { id: "commit", message: "checkpoint", count: 1 },
      },
    }] });
    const automationCommit = vi.fn(async (_params: AutomationCommitRequest): Promise<AutomationCommitResult> => ({
      kind: "preview", ticket: "preview", repo: "/work", branch: "main", head: "abc", excluded: 0, files: [],
    }));
    const client = { ...fakeClient({ rules: [pendingRule(), { ...proposal, rule_id: "other" }], history: [] }), automationCommit };
    const el = await render(client);
    const jump = buttonByText(el, t("automation.review.jump", { n: 2 }))!;
    act(() => jump.focus());
    await enterOnFocus();
    expect(document.activeElement?.hasAttribute("data-pending-review")).toBe(true);
    expect(confirmationKey("Escape")).toBe(true);
    expect(document.activeElement).toBe(jump);
    await enterOnFocus();
    expect(document.activeElement?.matches("section[data-commit-review]")).toBe(true);
    await enterOnFocus();
    expect(automationCommit).not.toHaveBeenCalled();
    expect(confirmationKey("Tab")).toBe(true);
    expect(document.activeElement).toBe(buttonByText(el, t("automation.commit.show")));
    await enterOnFocus();
    expect(automationCommit).toHaveBeenCalledTimes(1);
    expect(automationCommit.mock.calls[0][0].action).toEqual({ kind: "preview" });
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(confirmationKey("Escape")).toBe(true);
    expect(document.activeElement).toBe(jump);
    expect(useWorkbenchStore.getState().page).toBe("automation");
  });

  function aiProposal(id: string, stale = false) {
    const proposal = pendingRule();
    Object.assign(proposal.targets[0], { review_id: id, pending_text: `proposal ${id}`, draft_stale: stale });
    return proposal;
  }

  it.each(["성공", "실패"])("AI 제안 재생성 A의 늦은 %s 뒤에도 B만 표시하고 승인한다", async outcome => {
    const list = { rules: [aiProposal("source-A", true)], history: [] };
    const client = fakeClient(list);
    let finishA!: () => void;
    const gate = new Promise<void>(resolve => { finishA = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => {
      await gate;
      if (outcome === "실패") throw new Error("late A");
      return aiProposal("A");
    }).mockImplementationOnce(async () => {
      list.rules = [aiProposal("B")];
      return list.rules[0];
    });
    const el = await render(client);
    const regenerate = () => buttonByText(el, t("automation.draft.regenerate"))!;
    const text = () => el.querySelector("[data-pending-review]")?.textContent;
    await click(regenerate());
    expect(regenerate().disabled).toBe(true);
    // A의 RPC가 돌아오기 전에 같은 터미널에서 다른 검토본이 먼저 관측된다.
    // 같은 검토본에 대한 중복 요청 잠금을 우회하지 않고 B를 요청한다.
    list.rules = [aiProposal("source-B", true)];
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    await click(regenerate());
    expect(client.automationUpdate.mock.calls.map(([p]) => [p.action, p.review_id])).toEqual([
      ["regenerate", "source-A"], ["regenerate", "source-B"],
    ]);
    expect(text()).toBe("proposal B");
    const reads = client.automationList.mock.calls.length;
    const approve = buttonByText(el, t("automation.review.approve"))!;
    act(() => approve.focus());
    await act(async () => { finishA(); });
    expect(client.automationList).toHaveBeenCalledTimes(reads);
    expect(text()).toBe("proposal B");
    expect(document.activeElement).toBe(approve);
    expect(linkedDescriptions(approve)).toContain("proposal B");
    expect(el.textContent).not.toContain(t("automation.review.regenerationFailed"));
    expect(useAutomationStore.getState().regenerations).toHaveLength(0);
    await click(approve);
    expect(client.automationUpdate).toHaveBeenCalledTimes(3);
    expect(client.automationUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "approve", rule_id: "r-1", session_id: "sess-a", review_id: "B",
    }));
  });

  it.each(["성공", "실패"])("AI 제안 목록 조회 B 이후에 끝난 A의 %s가 검토 본문과 승인 상태를 바꾸지 않는다", async outcome => {
    const client = fakeClient({ rules: [pendingRule()], history: [] });
    const el = await render(client);
    let finishA!: () => void;
    const gate = new Promise<void>(resolve => { finishA = resolve; });
    client.automationList.mockImplementationOnce(async () => {
      await gate;
      if (outcome === "실패") throw new Error("late A");
      return { rules: [aiProposal("A")], history: [] };
    }).mockResolvedValueOnce({ rules: [aiProposal("B")], history: [] });
    const refresh = () => useAutomationStore.getState().refresh(client);
    const a = refresh();
    await act(async () => { await refresh(); });
    const text = () => el.querySelector("[data-pending-review]")?.textContent;
    expect(text()).toBe("proposal B");
    await act(async () => { finishA(); await a; });
    const snapshot = useAutomationStore.getState();
    expect(snapshot.error).toBeNull();
    expect(snapshot.rules[0].targets[0].review_id).toBe("B");
    expect(text()).toBe("proposal B");
    expect(buttonByText(el, t("automation.review.approve"))?.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["unknown", "automation_paused"])("재생성 중 화면을 다시 열어도 중복 요청을 막고 최신 실패만 안내한 뒤 재시도한다 (%s)", async reason => {
    const stale = pendingRule();
    stale.targets[0].draft_stale = true;
    const list = { rules: [stale], history: [] };
    const client = fakeClient(list);
    let fail!: () => void;
    const gate = new Promise<void>(resolve => { fail = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => {
      await gate;
      if (reason === "automation_paused") throw new RpcClientError("INVALID_STATE", "private provider detail", false, { reason_code: reason });
      throw new Error("private provider detail");
    }).mockImplementationOnce(async () => {
      const fresh = pendingRule();
      Object.assign(fresh.targets[0], { review_id: "new", pending_text: "latest" });
      list.rules = [fresh];
      return fresh;
    });
    let el = await render(client);
    const regenerate = () => buttonByText(el, t("automation.draft.regenerate"))!;
    await click(regenerate());
    leave();
    el = await render(client);
    expect(regenerate().disabled).toBe(true);
    expect(regenerate().getAttribute("aria-busy")).toBe("true");
    expect(el.querySelector(".automation-review-status")?.textContent).toBe(t("automation.review.regenerating"));
    await click(regenerate());
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    await act(async () => { fail(); });
    expect(regenerate().disabled).toBe(false);
    expect(regenerate().getAttribute("aria-busy")).toBe("false");
    const guidance = t(reason === "automation_paused" ? "automation.error.rejected.automation_paused" : "automation.review.regenerationFailed");
    expect(linkedDescriptions(regenerate())).toContain(guidance);
    expect(linkedDescriptions(regenerate()).filter(text => text === t("automation.review.stale"))).toHaveLength(1);
    expect(el.textContent).not.toContain("private provider detail");
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("run the tests");
    await click(regenerate());
    expect(client.automationUpdate).toHaveBeenCalledTimes(2);
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("latest");
    expect(el.textContent).not.toContain(guidance);
  });

  it("승인·거절 단추는 입력 내용과 함께 실행 범위와 안전 절차를 낭독한다", async () => {
    const el = await render(fakeClient({ rules: [pendingRule()], history: [] }));
    const approve = buttonByText(el, t("automation.review.approve"))!;
    const reject = buttonByText(el, t("automation.review.reject"))!;
    expect(linkedDescriptions(approve)).toEqual([
      "run the tests", t("automation.review.approveHint"),
    ]);
    expect(linkedDescriptions(reject)).toEqual([
      "run the tests", t("automation.review.rejectHint"),
    ]);
  });

  function fieldClient(text = "first\nsecond") {
    const original = pendingRule();
    original.targets[0].pending_text = text;
    const list = { rules: [original], history: [] };
    let revision = 1;
    const automationFields = vi.fn(async (request: AutomationFieldRequest) => {
      const source = request.action === "undo" ? original : useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      if (request.action !== "preview" && !report.issue) {
        const next = structuredClone(original);
        Object.assign(next.targets[0], {
          review_id: "proposal-" + ++revision, pending_text: report.text, pending_submit: report.submit,
          fields_applied: request.action === "apply",
        });
        list.rules = [next];
      }
      return report;
    });
    return { ...fakeClient(list), automationFields };
  }

  function decide(select: HTMLSelectElement, value: "edit" | "accept" | "reject") {
    act(() => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("32줄 중 편집하는 줄의 선택 칸만 갱신하고 다른 줄의 조작에도 최신 입력과 Undo를 유지한다", async () => {
    const lines = Array.from({ length: 32 }, (_, i) => `line ${i + 1}`);
    const client = fieldClient(lines.join("\n"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const selects = [...fields.querySelectorAll("select")];
    expect(selects).toHaveLength(32);
    decide(selects[15], "edit");
    const reads = selects.map(select => vi.spyOn(select, "options", "get"));
    const input = fields.querySelector("textarea")!;
    setValue(input, "rev");
    setValue(input, "revised");
    expect(reads.flatMap((read, i) => read.mock.calls.length ? [i + 1] : [])).toEqual([16]);
    expect(client.automationFields).toHaveBeenCalledTimes(1);

    decide(selects[31], "reject");
    expect(input.value).toBe("revised");
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 16 })));
    expect(input.value).toBe("line 16");
    expect(selects[31].value).toBe("reject");
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(fields.querySelector("pre")?.textContent).toBe(lines.slice(0, 31).join("\n"));
  });

  it("미리보기 후 범위 편집을 하고 Enter 전송을 끄면 최신 표시값만 재검증해 적용한다", async () => {
    const client = fieldClient("first");
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    decide(fields.querySelector("select")!, "edit");
    const editor = fields.querySelector("textarea")!;
    setValue(editor, "draft A");
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    editor.setRangeText("B", 6, 7);
    expect(editor.value).toBe("draft B");
    const editedText = editor.value;
    await click(fields.querySelector('input[type="checkbox"]'));
    expect(apply.disabled).toBe(true);
    await click(preview);
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "preview", choices: [{ kind: "edit", text: editedText }], submit: false,
    }));
    expect(fields.querySelector("pre")?.textContent).toBe(editedText);
    expect(apply.disabled).toBe(false);
    await click(apply);
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "apply", choices: [{ kind: "edit", text: editedText }], submit: false,
    }));
  });

  it.each(["apply", "preview"])("검증 뒤 이벤트 없이 바뀐 입력과 Enter 설정을 보존하고 오래된 %s 요청을 막는다", async action => {
    const client = fieldClient("first\nsecond\nthird");
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    const [first, second, third] = fields.querySelectorAll("select");
    decide(first, "edit");
    decide(third, "edit");
    const [one, three] = fields.querySelectorAll("textarea");
    setValue(one, "draft A");
    setValue(three, "keep");
    const enter = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe("draft A\nsecond\nkeep");
    // 같은 바이트 길이의 교체도 내용이 다르면 이전 검증을 사용할 수 없다.
    one.value = "draft B";
    second.value = "reject";
    enter.checked = false;
    await click(action === "apply" ? apply : preview);
    expect(client.automationFields).toHaveBeenCalledTimes(2);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(fields.querySelector("pre")).toBeNull();
    expect([...fields.querySelectorAll(".automation-field-diff del")].map(node => node.textContent))
      .toEqual(["first", "second", "third"]);
    expect([...fields.querySelectorAll(".automation-field-diff ins")].map(node => node.textContent))
      .toEqual(["draft B", "keep"]);
    expect(document.getElementById(apply.getAttribute("aria-details")!)).toBe(fields.querySelector(".automation-field-diff"));
    expect(apply.disabled).toBe(true);
    expect(document.activeElement).toBe(preview);
    expect(linkedDescriptions(preview)).toContain(t("automation.fields.editConflict"));
    expect(linkedDescriptions(enter)).toContain(t("automation.fields.editConflict"));
    expect(enter.checked).toBe(false);
    expect(one.value).toBe("draft B");
    expect(second.value).toBe("reject");
    for (const control of [one, second]) {
      expect(document.getElementById(control.getAttribute("aria-errormessage")!)?.textContent)
        .toBe(t("automation.fields.changedInput"));
    }
    expect(three.value).toBe("keep");
    expect(three.hasAttribute("aria-errormessage")).toBe(false);
    await click(preview);
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    expect(fields.querySelector("pre")?.textContent).toBe("draft B\nkeep");
    expect(apply.disabled).toBe(false);
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 1 })));
    expect(one.value).toBe("draft A");
    expect(second.value).toBe("reject");
    expect(three.value).toBe("keep");
    expect(enter.checked).toBe(false);
    expect(apply.disabled).toBe(true);
  });

  it("검증 뒤 직접 교체된 민감값은 전송·복원하지 않고 다른 줄의 편집은 보존한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    for (const select of fields.querySelectorAll("select")) decide(select, "edit");
    await click(buttonByText(fields, t("automation.fields.preview")));
    const [one, two] = fields.querySelectorAll("textarea");
    one.value = "token=private-example";
    two.value = "safe revision";
    await click(buttonByText(fields, t("automation.fields.apply")));
    expect(one.value).toBe("");
    expect(one.readOnly).toBe(true);
    expect(two.value).toBe("safe revision");
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(t("automation.fields.sensitive"));
    expect(fields.innerHTML).not.toContain("private-example");
    expect(buttonByText(fields, t("automation.fields.undoLine", { n: 1 }))).toBeUndefined();
    expect(client.automationFields).toHaveBeenCalledTimes(2);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("줄마다 마지막 변경을 되돌리고 편집 취소를 복구해도 다시 검증하기 전에는 적용하지 않는다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const badge = () => el.querySelector(".automation-review-status")!.textContent;
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const mode = () => fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const undoKey = (target: HTMLElement, init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { key: "z", bubbles: true, cancelable: true, ...init });
      act(() => { target.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    await click(buttonByText(fields, t("automation.fields.open")));
    expect(badge()).toBe(t("automation.review.editing"));
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    const input = fields.querySelector("textarea")!;
    setValue(input, "rev");
    setValue(input, "revised");
    expect(undoKey(input, { metaKey: true })).toBe(false);
    decide(first, "reject");
    decide(second, "reject");
    await click(mode());
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 1 })));
    expect(document.activeElement).toBe(first);
    expect(fields.querySelector("textarea")?.value).toBe("revised");
    expect(second.value).toBe("reject");
    expect(mode().checked).toBe(false);
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(fields.querySelector("pre")?.textContent).toBe("revised");
    await click(buttonByText(fields, t("automation.fields.close")));
    expect(badge()).toBe(t("automation.review.pending"));
    const restore = buttonByText(fields, t("automation.fields.undoCancel"))!;
    expect(restore.getAttribute("aria-keyshortcuts")).toContain("Meta+Z");
    await click(restore);
    const [restored, rejected] = fields.querySelectorAll("select");
    expect(document.activeElement).toBe(restored);
    expect(fields.querySelector("textarea")?.value).toBe("revised");
    expect(mode().checked).toBe(false);
    expect(fields.querySelector("pre")).toBeNull();
    expect(buttonByText(fields, t("automation.fields.apply"))!.disabled).toBe(true);
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(true);
    expect(undoKey(restored, { ctrlKey: true, isComposing: true })).toBe(false);
    expect(undoKey(restored, { metaKey: true })).toBe(true);
    expect(document.activeElement).toBe(mode());
    expect(mode().checked).toBe(true);
    expect(undoKey(mode(), { ctrlKey: true })).toBe(true);
    expect(rejected.value).toBe("accept");
    await click(buttonByText(fields, t("automation.fields.undoEdit", { n: 2 })));
    expect(fields.querySelector("textarea")?.value).toBe("first");
    await click(buttonByText(fields, t("automation.fields.undoEdit", { n: 1 })));
    expect(restored.value).toBe("accept");
    expect(fields.querySelector("[aria-keyshortcuts*='Control+Z']")).toBeNull();
    expect(client.automationFields.mock.calls.map(([req]) => req.action)).toEqual(["preview", "preview"]);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["accept", "reject"] as const)("줄 선택을 %s로 바꿨다가 되돌리면 마지막 표시값을 복원해 적용한다", async kind => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    const first = fields.querySelector("select")!;
    decide(first, "edit");
    const input = fields.querySelector("textarea")!;
    setValue(input, "초안");
    input.setRangeText("최종 수정", 0, input.value.length);
    decide(first, kind);
    expect(fields.querySelector("textarea")).toBeNull();
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 1 })));
    expect(fields.querySelector("textarea")?.value).toBe("최종 수정");
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(fields.querySelector("pre")?.textContent).toBe("최종 수정\nsecond");
    await click(buttonByText(fields, t("automation.fields.apply")));
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("최종 수정\nsecond");
  });

  it("검증 뒤 둘째 줄에 입력해도 범위 편집한 첫 줄을 보존하고 두 수정값을 재검증해 적용한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    for (const select of fields.querySelectorAll("select")) decide(select, "edit");
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    const [first, second] = fields.querySelectorAll("textarea");
    first.setRangeText("첫 수정", 0, first.value.length);
    setValue(second, "임시 입력");
    expect(first.value).toBe("첫 수정");
    expect(apply.disabled).toBe(true);
    expect(fields.querySelector("pre")).toBeNull();
    // 둘째 줄 입력을 원점으로 돌려도 첫 줄의 범위 편집 이력은 남아야 한다.
    setValue(second, "second");
    expect(buttonByText(fields, t("automation.fields.undoEdit", { n: 3 }))).toBeDefined();
    setValue(second, "둘째 수정");
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe("첫 수정\n둘째 수정");
    await click(apply);
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "apply", choices: [{ kind: "edit", text: "첫 수정" }, { kind: "edit", text: "둘째 수정" }],
    }));
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("검증 뒤 둘째 줄을 제외해도 입력 이벤트 없이 고친 첫 줄을 보존해 적용한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    const input = fields.querySelector("textarea")!;
    input.setRangeText("revised", 0, input.value.length);
    decide(second, "reject");
    expect(input.value).toBe("revised");
    expect(second.value).toBe("reject");
    expect(apply.disabled).toBe(true);
    client.automationFields.mockRejectedValueOnce(new Error("offline"));
    await click(preview);
    expect(fields.querySelector('[role="alert"]')).not.toBeNull();
    expect(input.value).toBe("revised");
    expect(second.value).toBe("reject");
    expect(apply.disabled).toBe(true);
    await click(preview);
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    expect(fields.querySelector("pre")?.textContent).toBe("revised");
    await click(apply);
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("revised");
  });

  it("둘째 줄을 되돌릴 때 입력 이벤트 없이 바뀐 첫 줄을 보존하고 재검증한 내용만 적용한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    decide(second, "reject");
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    const input = fields.querySelector("textarea")!;
    input.setRangeText("revised", 0, input.value.length);
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 2 })));
    expect(second.value).toBe("accept");
    expect(input.value).toBe("revised");
    expect(fields.querySelector(".automation-field-diff ins")?.textContent).toBe("revised");
    expect(fields.querySelector("pre")).toBeNull();
    expect(apply.disabled).toBe(true);
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe("revised\nsecond");
    await click(apply);
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("revised\nsecond");
    await click(buttonByText(el, t("automation.fields.undo")));
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("first\nsecond");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("Enter 설정을 되돌려도 입력 이벤트 없이 바뀐 수정값을 보존하고 다시 검증한 뒤 적용한다", async () => {
    const client = fieldClient("first");
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    decide(fields.querySelector("select")!, "edit");
    const enter = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await click(enter);
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    const input = fields.querySelector("textarea")!;
    input.setRangeText("revised", 0, input.value.length);
    await click(buttonByText(fields, t("automation.fields.undoEdit", { n: 2 })));
    expect(enter.checked).toBe(true);
    expect(input.value).toBe("revised");
    expect(fields.querySelector(".automation-field-diff ins")?.textContent).toBe("revised");
    expect(fields.querySelector("pre")).toBeNull();
    expect(apply.disabled).toBe(true);
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe("revised");
    await click(apply);
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "apply", choices: [{ kind: "edit", text: "revised" }], submit: true,
    }));
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("편집 칸에서 입력을 원상 복구하면 빈 단계 없이 해당 줄과 다른 줄의 Undo를 유지한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    decide(second, "reject");
    decide(first, "edit");
    const input = fields.querySelector("textarea")!;
    input.focus();
    setValue(input, "draft");
    setValue(input, "first");
    expect(buttonByText(fields, t("automation.fields.undoEdit", { n: 2 }))).toBeTruthy();
    setValue(input, "another draft");
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 1 })));
    expect(input.value).toBe("first");
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 1 })));
    expect(first.value).toBe("accept");
    expect(second.value).toBe("reject");
    await click(buttonByText(fields, t("automation.fields.undoEdit", { n: 1 })));
    expect(second.value).toBe("accept");
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("32단계가 가득 차도 입력을 원상 복구하면 가장 오래된 줄별 변경이 남는다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    decide(second, "reject");
    const mode = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    for (let i = 0; i < 30; i++) act(() => mode.click());
    decide(first, "edit");
    const input = fields.querySelector("textarea")!;
    input.focus();
    setValue(input, "temporary");
    setValue(input, "first");
    expect(buttonByText(fields, t("automation.fields.undoEdit", { n: 32 }))).toBeTruthy();
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 2 })));
    expect(second.value).toBe("accept");
    expect(input.value).toBe("first");
    expect(mode.checked).toBe(true);
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("원안을 다시 열어도 취소한 편집의 32단계를 복구하고 새 편집과 섞지 않는다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const open = () => click(buttonByText(fields, t("automation.fields.open")));
    const close = () => click(buttonByText(fields, t("automation.fields.close")));
    const recover = () => buttonByText(fields, t("automation.fields.undoCancel"));
    const mode = () => fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await open();
    decide(fields.querySelector("select")!, "reject");
    for (let i = 0; i < 31; i++) act(() => mode().click());
    await close();
    await open();
    expect(mode().checked).toBe(true);
    expect(fields.querySelector("select")!.value).toBe("accept");
    expect(buttonByText(fields, t("automation.fields.undoLine", { n: 1 }))).toBeUndefined();
    await click(recover());
    expect(mode().checked).toBe(false);
    expect(fields.querySelector("select")!.value).toBe("reject");
    expect(buttonByText(fields, t("automation.fields.undoEdit", { n: 32 }))).toBeTruthy();
    expect(buttonByText(fields, t("automation.fields.apply"))!.disabled).toBe(true);
    await close();
    await open();
    decide(fields.querySelectorAll("select")[1], "reject");
    expect(recover()).toBeUndefined();
    await click(buttonByText(fields, t("automation.fields.undoEdit", { n: 1 })));
    expect([...fields.querySelectorAll("select")].map(control => control.value)).toEqual(["accept", "accept"]);
    expect(client.automationFields.mock.calls.every(([request]) => request.action === "preview")).toBe(true);
  });

  it("최근 32단계만 보관하고 적용 후에는 새 검토 ID의 서버 되돌리기만 제공한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const mode = el.querySelector<HTMLInputElement>('.automation-fields input[type="checkbox"]')!;
    for (let i = 0; i < 33; i++) act(() => mode.click());
    expect(buttonByText(el, t("automation.fields.undoEdit", { n: 32 }))).toBeTruthy();
    await click(buttonByText(el, t("automation.fields.preview")));
    await click(buttonByText(el, t("automation.fields.apply")));
    expect(el.querySelector(".automation-fields [aria-keyshortcuts*='Control+Z']")).toBeNull();
    await click(buttonByText(el, t("automation.fields.undo")));
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "undo", review_id: "proposal-2", choices: [],
    }));
    expect(el.querySelector(".automation-review-status")?.textContent).toBe(t("automation.review.pending"));
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("한 줄이 가려져도 다른 줄과 Enter를 독립적으로 되돌리고 가려진 값은 복원하지 않는다", async () => {
    const client = fieldClient("first\nsecond\nthird");
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second, third] = fields.querySelectorAll("select");
    const mode = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const undo = (n: number) => buttonByText(fields, t("automation.fields.undoLine", { n }));
    decide(first, "edit");
    const edit = fields.querySelector("textarea")!;
    setValue(edit, "revised");
    decide(second, "reject");
    await click(mode);
    decide(third, "edit");
    const secret = fields.querySelectorAll("textarea")[1];
    setValue(secret, "token=private-example");
    expect(undo(3)).toBeUndefined();
    expect(undo(1)!.getAttribute("aria-controls")!.split(" ")).toEqual([first.id, edit.id]);
    expect(linkedDescriptions(undo(1)!)).toContain("first");
    await click(undo(1));
    expect(edit.value).toBe("first");
    expect(second.value).toBe("reject");
    expect(mode.checked).toBe(false);
    expect(secret.value).toBe("");
    expect(secret.readOnly).toBe(true);
    expect(buttonByText(fields, t("automation.fields.preview"))!.disabled).toBe(true);
    await click(buttonByText(fields, t("automation.fields.reset")));
    expect(undo(3)).toBeUndefined();
    await click(buttonByText(fields, t("automation.fields.undoEdit", { n: 3 })));
    expect(mode.checked).toBe(true);
    await click(undo(2));
    expect(second.value).toBe("accept");
    setValue(secret, "safe");
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(fields.querySelector("pre")?.textContent).toBe("first\nsecond\nsafe");
    expect(JSON.stringify(client.automationFields.mock.calls)).not.toContain("private-example");
  });

  it("줄별 검토 화면 복귀 시 수정과 제외, Enter 설정만 복원하고 다시 검증하게 한다", async () => {
    const client = fieldClient("one\ntwo\nthree");
    let el = await render(client);
    const fields = () => el.querySelector<HTMLElement>(".automation-fields")!;
    const action = (label: string) => buttonByText(fields(), label)!;
    await click(action(t("automation.fields.open")));
    const [, second, third] = fields().querySelectorAll("select");
    decide(second, "edit");
    decide(third, "reject");
    setValue(fields().querySelector("textarea"), "둘째 줄 수정값");
    await click(fields().querySelector('input[type="checkbox"]'));
    await click(action(t("automation.fields.preview")));
    expect(action(t("automation.fields.apply")).disabled).toBe(false);
    leave();
    el = await render(client);
    expect(fields().querySelector("textarea")?.value).toBe("둘째 줄 수정값");
    expect([...fields().querySelectorAll("select")].map(s => s.value)).toEqual(["accept", "edit", "reject"]);
    expect(fields().querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
    expect(action(t("automation.fields.apply")).disabled).toBe(true);
    expect(client.automationFields).toHaveBeenCalledTimes(2);
    await click(action(t("automation.fields.preview")));
    expect(fields().querySelector("pre")?.textContent).toBe("one\n둘째 줄 수정값");
    await click(action(t("automation.fields.close")));
    leave();
    el = await render(client);
    expect(fields().querySelector("textarea")).toBeNull();
    expect(action(t("automation.fields.open"))).toBeTruthy();
  });

  it.each(["연결", "제안"])("줄별 검토 화면을 떠난 사이 %s이 바뀌면 이전 편집을 복원하지 않는다", async change => {
    const client = fieldClient();
    let el = await render(client);
    const fields = () => el.querySelector<HTMLElement>(".automation-fields")!;
    const open = () => click(buttonByText(fields(), t("automation.fields.open")));
    await open();
    decide(fields().querySelector("select")!, "edit");
    setValue(fields().querySelector("textarea"), "이전 연결의 입력");
    leave();
    if (change === "제안") {
      const next = pendingRule();
      Object.assign(next.targets[0], { review_id: "new", pending_text: "first\nsecond" });
      client.automationList.mockResolvedValue({ rules: [next], history: [] });
      await useAutomationStore.getState().refresh(client);
    }
    el = await render(change === "연결" ? fieldClient() : client);
    await open();
    expect(fields().querySelector("textarea")).toBeNull();
    expect(fields().querySelector("pre")?.textContent).toBe("first\nsecond");
  });

  it.each([false, true])("기존 줄을 제외만 했어도 새 제안의 세 번째 줄을 선택해 적용할 수 있다 (연속 제안 %s)", async consecutive => {
    const client = fieldClient("one\ntwo\nthree");
    const el = await render(client);
    const form = () => el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(form(), t("automation.fields.open")));
    decide(form().querySelectorAll("select")[1], "reject");
    if (consecutive) {
      const middle = aiProposal("middle");
      middle.targets[0].pending_text = "interim one\ninterim two\ninterim three";
      act(() => useAutomationStore.setState({ rules: [middle] }));
    }
    const next = aiProposal("replacement");
    next.targets[0].pending_text = "A\nB\nC";
    act(() => useAutomationStore.setState({ rules: [next] }));

    const lines = form().querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(lines).toHaveLength(3);
    await click(lines[2]);
    // 줄을 고르는 동안 전체 제안을 승인하면 제외한 둘째 줄까지 전송된다.
    const approve = buttonByText(el, t("automation.review.approve"))!;
    expect(approve.disabled).toBe(true);
    expect(buttonByText(form(), t("automation.fields.useProposal"))).toBeDefined();
    await click(buttonByText(form(), t("automation.fields.useSelected")));
    const choices = [{ kind: "edit", text: "one" }, { kind: "reject" }, { kind: "accept" }];
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "preview", review_id: "replacement", choices,
    }));
    await click(buttonByText(form(), t("automation.fields.apply")));
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "apply", review_id: "replacement", choices,
    }));
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("one\nC");
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("새 제안에서 선택한 줄만 반영하고 수동 수정과 기존 원문, 제외 상태를 검증과 적용까지 유지한다", async () => {
    const client = fieldClient("one\ntwo\nthree\nfour");
    const el = await render(client);
    const form = () => el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(form(), t("automation.fields.open")));
    const [first, second, , fourth] = form().querySelectorAll("select");
    decide(first, "edit");
    decide(second, "edit");
    decide(fourth, "reject");
    const [one, two] = form().querySelectorAll("textarea");
    setValue(one, "직접 쓴 첫 줄");
    setValue(two, "직접 쓴 둘째 줄");
    await click(form().querySelector('input[type="checkbox"]'));
    const replacement = pendingRule();
    Object.assign(replacement.targets[0], { review_id: "new", pending_text: "A\nB\nC\nD\nE" });
    act(() => useAutomationStore.setState({ rules: [replacement] }));
    const select = () => buttonByText(form(), t("automation.fields.useSelected"))!;
    expect(select().disabled).toBe(true);
    expect([...form().querySelectorAll("ins")].map(n => n.textContent)).toEqual(["A", "B", "C", "D", "E"]);
    await click(form().querySelectorAll('input[type="checkbox"]')[1]);
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    select().focus();
    await enterOnFocus();
    expect(document.activeElement).toBe(buttonByText(form(), t("automation.fields.close")));
    // 선택 적용 후 취소 단추로 초점이 옮겨져도 누르고 있던 Enter로 편집을 닫지 않는다.
    await enterOnFocus(true);
    expect([...form().querySelectorAll("textarea")].map(row => row.value)).toEqual(["직접 쓴 첫 줄", "three"]);
    const choices = [{ kind: "edit", text: "직접 쓴 첫 줄" }, { kind: "accept" },
      { kind: "edit", text: "three" }, { kind: "reject" }, { kind: "reject" }];
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "preview", review_id: "new", choices, submit: false,
    }));
    expect(form().querySelector("pre")?.textContent).toBe("직접 쓴 첫 줄\nB\nthree");
    await click(buttonByText(form(), t("automation.fields.apply")));
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "apply", review_id: "new", choices, submit: false,
    }));
    expect(el.querySelector(".automation-review-text")?.textContent).toContain("직접 쓴 첫 줄\nB\nthree");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["새 제안 적용", "취소", "Escape"])("줄별 수정 중 새 AI 제안이 와도 입력을 보존한다 · %s", async decision => {
    const client = fieldClient("first\nsecond");
    const el = await render(client);
    const form = () => el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(form(), t("automation.fields.open")));
    const [first, second] = form().querySelectorAll("select");
    decide(first, "edit");
    decide(second, "edit");
    const [one, two] = form().querySelectorAll("textarea");
    setValue(one, "직접 입력한 내용");
    setValue(two, "");
    const values = () => [...form().querySelectorAll("textarea")].map(row => row.value);

    const replacement = pendingRule();
    Object.assign(replacement.targets[0], { review_id: "new", pending_text: "새 AI 제안" });
    act(() => useAutomationStore.setState({ rules: [replacement] }));
    expect(values()).toEqual(["직접 입력한 내용", ""]);
    expect(form().textContent).toContain(t("automation.fields.shorter"));
    expect(buttonByText(form(), t("automation.fields.useSelected"))).toBeUndefined();
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("새 AI 제안");
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(true);
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    if (decision === "Escape") {
      buttonByText(form(), "새 제안 적용")!.focus();
      expect(confirmationKey("Escape")).toBe(true);
      expect(document.activeElement).toBe(buttonByText(form(), "새 제안 다시 보기"));
    } else {
      await click(buttonByText(form(), decision));
    }
    if (decision !== "새 제안 적용") {
      expect(values()).toEqual(["직접 입력한 내용", ""]);
      expect(buttonByText(form(), "새 제안 적용")).toBeUndefined();
      expect(client.automationFields).toHaveBeenCalledTimes(1);
      await click(buttonByText(form(), "새 제안 다시 보기"));
      expect(values()).toEqual(["직접 입력한 내용", ""]);
    } else {
      expect(values()).toEqual([]);
      expect(form().querySelector("pre")?.textContent).toBe("새 AI 제안");
      expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
        review_id: "new", action: "preview", choices: [{ kind: "accept" }],
      }));
    }
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("다른 창에서 줄별 적용한 결과가 늦게 도착해도 직접 수정한 줄을 복사할 수 있다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const applied = pendingRule();
    Object.assign(applied.targets[0], { review_id: "other", pending_text: "다른 창의 결과", fields_applied: true });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationList.mockImplementationOnce(async () => {
      await gate;
      return { rules: [applied], history: [] };
    });
    const pending = useAutomationStore.getState().refresh(client);
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "edit");
    setValue(el.querySelector(".automation-fields textarea"), "직접 수정한 내용");
    await act(async () => { release(); await pending; });
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("다른 창의 결과");
    expect(el.querySelector<HTMLTextAreaElement>(".automation-fields textarea[readonly]")?.value).toBe("직접 수정한 내용");
    expect(el.textContent).toContain(t("automation.recovery.localEdits"));
    expect(el.textContent).toContain(t("automation.review.editConflict"));
    expect(buttonByText(el, t("automation.fields.undo"))?.disabled).toBe(false);
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("새 AI 제안이 미리보기 전용이어도 직접 고친 줄을 복사할 수 있다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "edit");
    setValue(el.querySelector(".automation-fields textarea"), "직접 고친 첫 줄");
    const next = aiProposal("preview-only");
    next.targets[0].safety = {
      action: "preview", reason: "policy", risk: "low", confidence: 90, min_confidence: 80, successes: 3,
    };
    act(() => useAutomationStore.setState({ rules: [next] }));

    expect(el.querySelector(".automation-review-text")?.textContent).toBe("proposal preview-only");
    expect(el.textContent).toContain(t("automation.review.editConflict"));
    expect(el.querySelector<HTMLTextAreaElement>(".automation-fields textarea[readonly]")?.value).toBe("직접 고친 첫 줄");
    expect(el.textContent).toContain(t("automation.recovery.localEdits"));
    expect(buttonByText(el, t("automation.fields.useProposal"))).toBeUndefined();
    expect(buttonByText(el, t("automation.review.approve"))).toBeUndefined();
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("AI 제안 재생성 중 검토 ID가 사라져도 직접 고친 줄을 보존하고 새 제안 적용을 확인받는다", async () => {
    const client = fieldClient("first\nsecond");
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelectorAll<HTMLSelectElement>(".automation-fields select")[1], "edit");
    setValue(el.querySelector(".automation-fields textarea"), "직접 작성한 둘째 줄");
    const kept = () => [...el.querySelectorAll<HTMLTextAreaElement>(".automation-fields textarea[readonly]")];

    const stale = pendingRule();
    Object.assign(stale.targets[0], { pending_text: "first\nsecond", draft_stale: true });
    const show = async (next: AutomationRule) => {
      client.automationList.mockResolvedValue({ rules: [next], history: [] });
      await act(async () => { await useAutomationStore.getState().refresh(client); });
    };
    await show(stale);
    // 재생성 접수 직후에는 이전 검토본이 없어지고, 다음 틱에 AI 작성이 시작된다.
    const queued = pendingRule();
    queued.targets = [{ session_id: "sess-a", phase: "watching", fires: 0 }];
    client.automationUpdate.mockResolvedValueOnce(queued);
    client.automationList.mockResolvedValue({ rules: [queued], history: [] });
    await click(buttonByText(el, t("automation.draft.regenerate")));
    expect(client.automationUpdate).toHaveBeenCalledWith({
      rule_id: "r-1", session_id: "sess-a", action: "regenerate", review_id: "proposal-1",
    });
    expect(el.querySelector("[data-pending-review]")).toBeNull();
    expect(kept()[0]?.value).toBe("직접 작성한 둘째 줄");
    const writing = structuredClone(queued);
    Object.assign(writing.targets[0], { in_flight: true, reason_code: "ai-writing" });
    await show(writing);
    expect(kept()[0]?.value).toBe("직접 작성한 둘째 줄");
    const next = aiProposal("replacement");
    next.targets[0].pending_text = "new first\nnew second";
    await show(next);

    expect(kept().map(input => input.value)).toEqual(["직접 작성한 둘째 줄"]);
    expect(kept()[0].closest("label")?.textContent).toContain(t("automation.fields.previousLine", { n: 2 }));
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(true);
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    await click(buttonByText(el, t("automation.fields.useProposal")));
    expect(kept()).toHaveLength(0);
    expect(el.querySelector(".automation-fields pre")?.textContent).toBe("new first\nnew second");
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "preview", review_id: "replacement", choices: [{ kind: "accept" }, { kind: "accept" }],
    }));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ...[null, "ai-error", "ai-rate-limited", "ai-empty-reply", "ai-not-configured"].map(reason => ({ reason, phase: "watching" })),
    ...["ai-auth", "ai-rejected", "ai-max-tokens", "ai-quota"].map(reason => ({ reason, phase: "paused" })),
  ])("조회 중 고친 줄은 AI 재생성 후 새 제안을 선택할 때까지 남는다 (중간 오류 $reason)", async ({ reason, phase }) => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const writing = pendingRule();
    writing.targets = [{ session_id: "sess-a", phase: "watching", fires: 0, in_flight: true, reason_code: "ai-writing" }];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationList.mockImplementationOnce(async () => {
      await gate;
      return { rules: [writing], history: [] };
    });
    const refresh = () => useAutomationStore.getState().refresh(client);
    const pending = refresh();
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "edit");
    setValue(el.querySelector(".automation-fields textarea"), "직접 고친 첫 줄");
    await act(async () => { release(); await pending; });
    const kept = () => el.querySelector<HTMLTextAreaElement>(".automation-fields textarea[readonly]")?.value;
    expect(kept()).toBe("직접 고친 첫 줄");
    if (reason) {
      const failed = structuredClone(writing);
      Object.assign(failed.targets[0], {
        phase, in_flight: false, reason_code: reason,
        next_fire_at_ms: phase === "watching" || reason === "ai-quota" ? Date.now() + 60_000 : null,
      });
      client.automationList.mockResolvedValueOnce({ rules: [failed], history: [] });
      await act(refresh);
      expect(kept()).toBe("직접 고친 첫 줄");
      client.automationList.mockResolvedValueOnce({ rules: [writing], history: [] });
      await act(refresh);
      expect(kept()).toBe("직접 고친 첫 줄");
    }

    client.automationList.mockResolvedValue({ rules: [aiProposal("replacement")], history: [] });
    await act(refresh);
    expect(kept()).toBe("직접 고친 첫 줄");
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(true);
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    await click(buttonByText(el, t("automation.fields.useProposal")));
    expect(kept()).toBeUndefined();
    expect(el.querySelector(".automation-fields pre")?.textContent).toBe("proposal replacement");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("연속 제안에서는 가려진 줄을 제외한 수정값을 보존하고 최신 원문만 검증한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    for (const select of el.querySelectorAll<HTMLSelectElement>(".automation-fields select")) decide(select, "edit");
    const [one, two] = el.querySelectorAll<HTMLTextAreaElement>(".automation-fields textarea");
    setValue(one, "token=private-example");
    setValue(two, "keep this");
    for (const id of ["intermediate", "latest"]) {
      const next = pendingRule();
      Object.assign(next.targets[0], { review_id: id, pending_text: id });
      act(() => useAutomationStore.setState({ rules: [next] }));
      const kept = el.querySelectorAll<HTMLTextAreaElement>(".automation-fields textarea");
      expect([...kept].map(input => input.value)).toEqual(["keep this"]);
      expect(el.innerHTML).not.toContain("private-example");
      expect(buttonByText(el, t("automation.review.reject"))!.disabled).toBe(false);
    }
    await click(buttonByText(el, t("automation.fields.useProposal")));
    expect(client.automationFields).toHaveBeenCalledTimes(2);
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "preview", review_id: "latest", choices: [{ kind: "accept" }],
    }));
    expect(el.querySelector(".automation-fields pre")?.textContent).toBe("latest");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["superseded", "replacement"] as const)("조회 도중 직접 수정하면 늦은 제안을 구별한다 (%s)", async outcome => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const next = pendingRule();
    Object.assign(next.targets[0], { review_id: "other", pending_text: "different suggestion" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationList.mockImplementationOnce(async () => {
      await gate;
      return { rules: [next], history: [] };
    });
    const refresh = () => useAutomationStore.getState().refresh(client);
    const pending = refresh();
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "edit");
    const edit = el.querySelector<HTMLTextAreaElement>(".automation-fields textarea")!;
    edit.focus();
    setValue(edit, "my manual edit");
    if (outcome === "superseded") await act(refresh);
    await act(async () => { release(); await pending; });
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    const notice = t("automation.review.editConflict");
    if (outcome === "superseded") {
      expect(document.activeElement).toBe(edit);
      expect(edit.value).toBe("my manual edit");
      expect(el.textContent).not.toContain(notice);
      expect(el.textContent).not.toContain("different suggestion");
      return;
    }
    const draft = el.querySelector(".automation-review-text")!;
    expect(draft.textContent).toBe("different suggestion");
    expect(linkedDescriptions(draft)).toContain(notice);
    expect(linkedDescriptions(buttonByText(el, t("automation.review.approve"))!)).toContain(notice);
    expect(el.querySelector(".automation-target [role=alert]")?.textContent).toBe(notice);
    const previous = el.querySelector<HTMLTextAreaElement>(".automation-fields textarea")!;
    expect(previous.readOnly).toBe(true);
    expect(previous.value).toBe("my manual edit");
    await click(buttonByText(el, t("automation.fields.useProposal")));
    expect(previous.isConnected).toBe(false);
    expect(el.textContent).not.toContain(notice);
    expect(el.querySelector(".automation-fields pre")?.textContent).toBe("different suggestion");
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "preview", review_id: "other", choices: [{ kind: "accept" }],
    }));
  });

  it.each(["untouched", "restored", "cancelled"])("남은 수정이 없으면 제안 교체를 충돌로 알리지 않는다 (%s)", async mode => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    if (mode !== "untouched") {
      decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "reject");
      await click(buttonByText(el, mode === "cancelled" ? t("automation.fields.close") : t("automation.fields.undoLine", { n: 1 })));
    }
    const next = pendingRule();
    next.targets[0].review_id = "replacement";
    act(() => useAutomationStore.setState({ rules: [next] }));
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("run the tests");
    expect(el.textContent).not.toContain(t("automation.review.editConflict"));
  });

  it("민감한 수정이나 검토 ID 교체 뒤에는 이전 변경을 복원할 수 없다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "edit");
    const input = el.querySelector<HTMLTextAreaElement>(".automation-fields textarea")!;
    setValue(input, "earlier edit");
    setValue(input, "token=private-example");
    expect(el.querySelector(".automation-fields [aria-keyshortcuts*='Control+Z']")).toBeNull();
    await click(buttonByText(el, t("automation.fields.close")));
    expect(buttonByText(el, t("automation.fields.undoCancel"))).toBeUndefined();
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "reject");
    await click(buttonByText(el, t("automation.fields.close")));
    expect(buttonByText(el, t("automation.fields.undoCancel"))).toBeTruthy();
    const next = structuredClone(useAutomationStore.getState().rules[0]);
    next.targets[0].review_id = "replacement";
    act(() => useAutomationStore.setState({ rules: [next] }));
    expect(buttonByText(el, t("automation.fields.undoCancel"))).toBeUndefined();
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["success", "failure", "sensitive"])("검증 중 바뀐 입력과 Enter 설정은 늦은 %s 응답보다 우선한다", async outcome => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    const edit = fields.querySelector("textarea")!;
    const enter = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    setValue(edit, "draft A");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send = client.automationFields.getMockImplementation()!;
    client.automationFields.mockImplementationOnce(async request => {
      const report = await send(request);
      await gate;
      if (outcome === "failure") throw new Error("private provider detail");
      if (outcome === "sensitive") {
        report.rows[0].issue = "sensitive";
        report.issue = "sensitive";
        report.text = null;
      }
      return report;
    });
    await click(preview);
    expect(edit.disabled).toBe(true);
    const help = fields.querySelector<HTMLButtonElement>('[aria-keyshortcuts="?"]')!;
    help.focus();
    edit.value = "draft B";
    second.value = "reject";
    enter.checked = false;
    await act(async () => { release(); });
    expect(document.activeElement).toBe(help);
    expect(edit.value).toBe("draft B");
    expect(edit.disabled).toBe(false);
    expect(second.value).toBe("reject");
    expect(enter.checked).toBe(false);
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(t("automation.fields.previewConflict"));
    expect(linkedDescriptions(preview)).toContain(t("automation.fields.previewConflict"));
    expect(fields.querySelector("pre")).toBeNull();
    expect([...fields.querySelectorAll(".automation-field-diff del")].map(node => node.textContent)).toEqual(["first", "second"]);
    expect(fields.querySelector(".automation-field-diff ins")?.textContent).toBe("draft B");
    expect(apply.disabled).toBe(true);
    await click(apply);
    expect(client.automationFields).toHaveBeenCalledTimes(2);
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe("draft B");
    expect(apply.disabled).toBe(false);
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 1 })));
    expect(edit.value).toBe("draft A");
    expect(second.value).toBe("reject");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("검증 중 입력 이벤트가 오면 바로 재검증할 수 있고 이전 응답이 새 미리보기를 바꾸지 않는다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    decide(fields.querySelector("select")!, "edit");
    const edit = fields.querySelector("textarea")!;
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send = client.automationFields.getMockImplementation()!;
    client.automationFields.mockImplementationOnce(async request => {
      const report = await send(request);
      await gate;
      return report;
    });
    await click(preview);
    setValue(edit, "new input");
    expect(edit.disabled).toBe(false);
    expect(apply.disabled).toBe(true);
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(t("automation.fields.previewConflict"));
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe("new input\nsecond");
    await act(async () => { release(); });
    expect(fields.querySelector("pre")?.textContent).toBe("new input\nsecond");
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    expect(apply.disabled).toBe(false);
    expect(client.automationFields.mock.calls.map(([req]) => req.action)).toEqual(["preview", "preview", "preview"]);
  });

  it.each(["line", "shortcut"])("검증 중 %s 되돌리기는 해당 변경만 복원하고 뒤늦은 결과를 무시한다", async method => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    const edit = fields.querySelector("textarea")!;
    setValue(edit, "keep");
    decide(second, "reject");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationFields.mockImplementationOnce(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      await gate;
      return report;
    });
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    expect(second.disabled).toBe(true);
    expect(edit.disabled).toBe(true);
    if (method === "line") {
      await click(buttonByText(fields, t("automation.fields.undoLine", { n: 2 })));
    } else {
      const key = new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true });
      act(() => { preview.dispatchEvent(key); });
      expect(key.defaultPrevented).toBe(true);
    }
    expect(document.activeElement).toBe(second);
    expect(second.value).toBe("accept");
    expect(edit.value).toBe("keep");
    expect(apply.disabled).toBe(true);
    await click(preview);
    await act(async () => { release(); });
    expect(fields.querySelector("pre")?.textContent).toBe("keep\nsecond");
    expect(apply.disabled).toBe(false);
    expect(client.automationFields.mock.calls.map(([request]) => request.action)).toEqual(["preview", "preview", "preview"]);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("취소한 검증이 나중에 도착해도 다시 연 검토본을 덮어쓰지 않는다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const open = () => click(buttonByText(el, t("automation.fields.open")));
    await open();
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "reject");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationFields.mockImplementationOnce(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      await gate;
      return report;
    });
    await click(buttonByText(el, t("automation.fields.preview")));
    buttonByText(el, t("automation.fields.close"))!.focus();
    await enterOnFocus();
    expect(document.activeElement).toBe(buttonByText(el, t("automation.fields.open")));
    await open();
    await act(async () => { release(); });
    expect(el.querySelector(".automation-fields pre")?.textContent).toBe("first\nsecond");
    expect(el.querySelector(".automation-field-diff")).toBeNull();
    expect(client.automationFields.mock.calls.map(([req]) => req.action)).toEqual(["preview", "preview", "preview"]);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["preview", "apply"])("불완전한 민감값 %s 응답은 수정과 줄별 되돌리기를 지우지 않는다", async action => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    decide(second, "edit");
    const [one, two] = fields.querySelectorAll("textarea");
    setValue(one, "keep");
    setValue(two, "revised");
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    if (action === "apply") await click(preview);
    client.automationFields.mockImplementationOnce(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      report.issue = "sensitive";
      report.text = null;
      Object.assign(report.rows[1], { issue: "sensitive", bytes: "private-response" });
      return report;
    });
    await click(action === "apply" ? apply : preview);
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(t("automation.fields.mismatch"));
    expect(fields.innerHTML).not.toContain("private-response");
    expect(fields.querySelector("pre")).toBeNull();
    expect([...fields.querySelectorAll(".automation-field-diff del")].map(node => node.textContent)).toEqual(["first", "second"]);
    expect([...fields.querySelectorAll(".automation-field-diff ins")].map(node => node.textContent)).toEqual(["keep", "revised"]);
    expect(apply.disabled).toBe(true);
    expect(one.value).toBe("keep");
    expect(one.getAttribute("aria-invalid")).toBe("false");
    expect(two.value).toBe("revised");
    expect(two.readOnly).toBe(false);
    expect(document.getElementById(two.getAttribute("aria-errormessage")!)?.textContent)
      .toBe(t("automation.fields.invalidResult"));
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 2 })));
    expect(two.value).toBe("second");
    expect(two.hasAttribute("aria-errormessage")).toBe(false);
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe("keep\nsecond");
    expect(apply.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("구조가 유효한 서버 민감값 판정은 수정값과 복원 이력을 숨긴다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    decide(fields.querySelector("select")!, "edit");
    const input = fields.querySelector("textarea")!;
    setValue(input, "server flagged");
    client.automationFields.mockImplementationOnce(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      report.rows[0].issue = "sensitive";
      report.issue = "sensitive";
      report.text = null;
      return report;
    });
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(t("automation.fields.sensitive"));
    expect(input.value).toBe("");
    expect(input.readOnly).toBe(true);
    expect(buttonByText(fields, t("automation.fields.undoLine", { n: 1 }))).toBeUndefined();
    expect(buttonByText(fields, t("automation.fields.apply"))!.disabled).toBe(true);
  });

  it("보이지 않는 문자만 남은 미리보기는 적용을 막고 수정 후 재검증한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    decide(second, "reject");
    const input = fields.querySelector("textarea")!;
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    setValue(input, " \u200b\u200d ");
    await click(preview);
    expect(apply.disabled).toBe(true);
    expect(fields.querySelector("pre")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.value).toBe(" \u200b\u200d ");
    setValue(input, "검토한 내용 👩‍💻");
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe(input.value);
    expect(apply.disabled).toBe(false);
  });

  it.each(["앞\t뒤", "앞\u202e뒤", "앞\u2066뒤"])("생성 원문에 금지 문자가 있으면 성공 응답이어도 미리보기와 적용을 막는다 (%j)", async value => {
    const client = fieldClient(value + "\nsecond");
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    client.automationFields.mockImplementationOnce(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      report.rows[0].issue = null;
      report.issue = null;
      report.text = value + "\nsecond";
      return report;
    });
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(t("automation.fields.mismatch"));
    expect(fields.querySelector("pre")).toBeNull();
    expect(buttonByText(fields, t("automation.fields.apply"))!.disabled).toBe(true);
  });

  it("32줄을 넘는 생성 원문은 한 필드로 유지하고 줄바꿈을 포함해 적용한다", async () => {
    const text = Array.from({ length: 33 }, (_, i) => "line " + i).join("\n");
    const client = fieldClient(text);
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(fields.querySelector("pre")?.textContent).toBe(text);
    await click(buttonByText(fields, t("automation.fields.apply")));
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "apply", choices: [{ kind: "accept" }],
    }));
    expect(useAutomationStore.getState().rules[0].targets[0].pending_text).toBe(text);
  });

  it.each(["  ", "첫 줄\n추가 줄", "앞\t뒤", "앞\u202e뒤", "앞\u2066뒤"])("잘못된 필드 수정값을 정상으로 보고해도 다른 줄과 합쳐 적용하지 않는다 (%j)", async value => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    decide(fields.querySelector("select")!, "edit");
    const input = fields.querySelector("textarea")!;
    setValue(input, value);
    client.automationFields.mockImplementationOnce(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      report.rows[0].issue = null;
      report.issue = null;
      report.text = value + "\nsecond";
      return report;
    });
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(input.value).toBe(value);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(fields.querySelector("pre")).toBeNull();
    expect(buttonByText(fields, t("automation.fields.apply"))!.disabled).toBe(true);
    setValue(input, "수정 완료");
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(fields.querySelector("pre")?.textContent).toBe("수정 완료\nsecond");
    expect(buttonByText(fields, t("automation.fields.apply"))!.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each([
    "text", "submit", "rows", "confidence", "accepted", "misses", "rowBytes", "bytes", "limit",
    "missingRowIssue", "rowIssueType", "missingIssue", "issueType", "unknownIssue", "conflictingIssues",
    "rejectedRowSensitive", "acceptedOverflow", "missesOverflow", "falseRowLength", "rowSubmit", "rowPolicy",
  ])("미리보기의 %s가 잘못되면 적용을 막고 같은 선택으로 재검증한다", async mismatch => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    setValue(fields.querySelector("textarea"), "revised");
    decide(second, "reject");
    client.automationFields.mockImplementationOnce(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      if (mismatch === "text") report.text = "unexpected replacement";
      if (mismatch === "submit") report.submit = !report.submit;
      if (mismatch === "rows") report.rows.pop();
      if (mismatch === "confidence") report.rows[0].confidence = 101;
      if (mismatch === "accepted") report.rows[0].accepted = -1;
      if (mismatch === "misses") report.rows[0].misses = 0.5;
      if (mismatch === "acceptedOverflow") report.rows[0].accepted = 0x1_0000_0000;
      if (mismatch === "missesOverflow") {
        report.rows[0].misses = 0x1_0000_0000;
        report.rows[0].issue = "sensitive";
        report.issue = "sensitive";
        report.text = null;
      }
      if (mismatch === "rowBytes") report.rows[1].bytes = 1;
      if (mismatch === "rowSubmit" || mismatch === "rowPolicy") {
        report.issue = mismatch === "rowSubmit" ? "submit" : "policy";
        report.rows[0].issue = report.issue;
        report.text = null;
      }
      if (mismatch === "falseRowLength") {
        report.rows[0].issue = "length";
        report.issue = "length";
        report.text = null;
      }
      if (mismatch === "bytes") report.bytes++;
      if (mismatch === "limit") report.limit = report.bytes - 1;
      if (mismatch === "missingRowIssue") Reflect.deleteProperty(report.rows[0], "issue");
      if (mismatch === "rowIssueType") Object.assign(report.rows[0], { issue: false });
      if (mismatch === "missingIssue") Reflect.deleteProperty(report, "issue");
      if (mismatch === "issueType") Object.assign(report, { issue: 0 });
      if (mismatch === "unknownIssue") Object.assign(report, { issue: "unknown", text: null });
      if (mismatch === "rejectedRowSensitive") {
        report.rows[1].issue = "sensitive";
        report.issue = "sensitive";
        report.text = null;
      }
      if (mismatch === "conflictingIssues") {
        report.rows[0].issue = "format";
        report.issue = "length";
        report.text = null;
      }
      return report;
    });
    const validate = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(validate);
    const alert = fields.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(t("automation.fields.mismatch"));
    expect(validate.getAttribute("aria-describedby")!.split(" ")).toContain(alert.id);
    expect(fields.querySelector("pre")).toBeNull();
    expect([...fields.querySelectorAll(".automation-field-diff del")].map(node => node.textContent)).toEqual(["first", "second"]);
    expect(fields.querySelector(".automation-field-diff ins")?.textContent).toBe("revised");
    expect(fields.textContent).not.toContain("unexpected replacement");
    expect(apply.disabled).toBe(true);
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(true);
    expect(second.value).toBe("reject");
    expect(fields.querySelector("textarea")!.value).toBe("revised");
    await click(validate);
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    expect(validate.getAttribute("aria-describedby")!.split(" ")).not.toContain(alert.id);
    expect(fields.querySelector("textarea")!.value).toBe("revised");
    expect(fields.querySelector("pre")?.textContent).toBe("revised");
    expect(fields.querySelector("ins")?.textContent).toBe("revised");
    expect(apply.disabled).toBe(false);
    expect(client.automationFields.mock.calls.map(([req]) => req.action)).toEqual(["preview", "preview", "preview"]);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("거부한 줄을 뺀 뒤 키와 값이 이어지면 검증 전 두 칸만 숨기고 안전하게 다시 입력한다", async () => {
    const client = fieldClient("first\nsecond\nthird\nfourth");
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, key, skip, value] = fields.querySelectorAll("select");
    decide(first, "edit");
    decide(key, "edit");
    decide(skip, "reject");
    decide(value, "edit");
    const [kept, marker, input] = fields.querySelectorAll("textarea");
    setValue(kept, "keep this edit");
    setValue(input, "private-example");
    setValue(marker, "api_key");
    expect(kept.value).toBe("keep this edit");
    expect(fields.innerHTML).not.toContain("private-example");
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    expect(preview.disabled).toBe(true);
    expect(apply.disabled).toBe(true);
    await click(preview);
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    const reset = t("automation.fields.reset");
    const buttons = [...fields.querySelectorAll("button")].filter(button => button.textContent === reset);
    expect(buttons.map(button => button.getAttribute("aria-label") ?? button.textContent))
      .toEqual([2, 4].map(n => `${reset} · ${t("automation.fields.line", { n })}`));
    for (const field of [marker, input]) {
      expect(field.value).toBe("");
      expect(field.readOnly).toBe(true);
      expect(document.getElementById(field.getAttribute("aria-errormessage")!)?.textContent)
        .toBe(t("automation.fields.sensitive"));
      await click(buttonByText(field.closest("fieldset")!, t("automation.fields.reset")));
      expect(document.activeElement).toBe(field);
      setValue(field, field === marker ? "safe" : "replacement");
    }
    expect(apply.disabled).toBe(true);
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe("keep this edit\nsafe\nreplacement");
    expect(apply.disabled).toBe(false);
    expect(JSON.stringify(client.automationFields.mock.calls)).not.toContain("private-example");
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("마지막 줄로 단독 선택한 키 이름은 허용하고 뒤에 줄을 다시 선택하면 재검증을 막는다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    decide(second, "reject");
    decide(first, "edit");
    const input = fields.querySelector("textarea")!;
    setValue(input, "password");
    expect(input.value).toBe("password");
    decide(second, "edit");
    expect(input.value).toBe("");
    expect(buttonByText(fields, t("automation.fields.preview"))!.disabled).toBe(true);
    expect(client.automationFields).toHaveBeenCalledTimes(1);
  });

  it("조회 연결이 바뀌어 적용을 시작할 수 없으면 새로 고침 안내를 띄우고 초점을 적용 단추로 되돌린다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const fields = () => el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(el, t("automation.fields.open")));
    expect(client.automationFields).toHaveBeenCalledTimes(1);

    // 목록 조회가 다른 연결로 바뀌면 이 검토본으로는 적용을 시작할 수 없다.
    await act(async () => { await useAutomationStore.getState().refresh(fieldClient()); });
    const reopen = buttonByText(el, t("automation.fields.open"));
    if (reopen) await click(reopen);
    else await click(buttonByText(fields(), t("automation.fields.preview")));
    const apply = buttonByText(fields(), t("automation.fields.apply"))!;
    expect(apply.disabled).toBe(false);

    apply.focus();
    await click(apply);
    expect(client.automationFields.mock.calls.map(([request]) => request.action)).not.toContain("apply");
    expect(fields().querySelector("p[role=alert]")?.textContent).toBe(t("automation.fields.stale"));
    expect(document.activeElement).toBe(apply);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });
  it("한글과 줄 구분자를 포함해 전송 바이트 수가 맞는 검토본만 적용할 수 있다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    decide(fields.querySelector("select")!, "edit");
    setValue(fields.querySelector("textarea"), "검토");
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(fields.querySelector("pre")?.textContent).toBe("검토\nsecond");
    // 전송 크기는 JSON 인코딩 기준 — 따옴표 2개와 줄바꿈 2바이트가 붙어 16바이트다.
    expect(fields.textContent).toContain(t("automation.fields.result", { bytes: 16 }));
    expect(buttonByText(fields, t("automation.fields.apply"))!.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["preview", "apply"])("Enter를 해제한 뒤 %s 응답이 다시 해제를 요구하면 선택을 유지하고 재검증한다", async action => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const submit = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await click(submit);
    expect(submit.checked).toBe(false);
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    if (action === "apply") await click(preview);
    client.automationFields.mockImplementationOnce(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      report.issue = "submit";
      report.text = null;
      return report;
    });
    await click(action === "apply" ? apply : preview);
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(t("automation.fields.mismatch"));
    expect(apply.disabled).toBe(true);
    await click(preview);
    expect(submit.checked).toBe(false);
    expect(apply.disabled).toBe(false);
  });

  it.each(["preview", "apply"])("정확히 4000바이트인 선택에 대한 잘못된 %s 길이 오류는 입력을 줄이지 않고 재검증한다", async action => {
    const client = fieldClient("first\n!");
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    decide(fields.querySelector("select")!, "edit");
    const input = fields.querySelector("textarea")!;
    const edit = "가".repeat(1332) + "ab";
    setValue(input, edit);
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    if (action === "apply") await click(preview);
    client.automationFields.mockImplementationOnce(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      report.issue = "length";
      report.text = null;
      return report;
    });
    await click(action === "apply" ? apply : preview);
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(t("automation.fields.mismatch"));
    expect(apply.disabled).toBe(true);
    expect(input.value).toBe(edit);
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe(edit + "\n!");
    expect(apply.disabled).toBe(false);
  });

  it("검토 전송 상한(32KiB) 안의 4001바이트 편집본도 그대로 적용할 수 있다", async () => {
    const client = fieldClient("first\n!");
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    decide(fields.querySelector("select")!, "edit");
    const input = fields.querySelector("textarea")!;
    const edit = "가".repeat(1333);
    setValue(input, edit);
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    expect(apply.disabled).toBe(false);
    expect(input.value).toBe(edit);
    expect(fields.querySelector("pre")?.textContent).toBe(edit + "\n!");
  });

  it("합계 한도를 처음 넘긴 원안으로 이동하고 제외한 줄을 빼고 정확히 4000바이트면 적용을 허용한다", async () => {
    const client = fieldClient("first\nomit\nlast\n!");
    // 길이 상한을 두던 예전 데몬을 흉내 낸다 — 새 데몬의 검토 전송 상한은 32KiB라 이 합계는 그대로 통과한다.
    client.automationFields.mockImplementation(async request => {
      const source = useAutomationStore.getState().rules[0];
      const { report } = mockFieldReport(source.spec, source.targets[0], request, []);
      return report.bytes > 4000
        ? { ...report, limit: 4000, issue: "length" as const, text: null }
        : { ...report, limit: 4000 };
    });
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second, third, fourth] = fields.querySelectorAll("select");
    decide(first, "edit");
    decide(second, "reject");
    const edit = fields.querySelector("textarea")!;
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    setValue(edit, "가".repeat(1332));
    await click(preview);
    const message = t("automation.fields.totalLength", { n: 3, bytes: 4007, limit: 4000, excess: 7 });
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(document.getElementById(third.getAttribute("aria-errormessage")!)?.textContent).toBe(message);
    expect([...fields.querySelectorAll('[aria-invalid="true"]')]).toEqual([third]);
    expect(apply.disabled).toBe(true);
    await click(buttonByText(fields, t("automation.fields.goTo", { n: 3 })));
    expect(document.activeElement).toBe(third);
    expect(second.value).toBe("reject");
    expect(fourth.value).toBe("accept");
    // 전송 크기(JSON 인코딩)가 정확히 4000바이트가 되도록 원문 3,989바이트로 줄인다.
    setValue(edit, "가".repeat(1329) + "ab");
    expect(third.hasAttribute("aria-errormessage")).toBe(false);
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    expect(apply.disabled).toBe(true);
    await click(preview);
    expect(fields.textContent).toContain(t("automation.fields.result", { bytes: 4000 }));
    expect(apply.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("오류 안내에서 문제가 있는 수정 칸으로 돌아가고 전체 제외 시 첫 선택 칸으로 이동한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    decide(second, "edit");
    const edit = fields.querySelector("textarea")!;
    setValue(edit, "line\nbreak");
    const preview = () => click(buttonByText(fields, t("automation.fields.preview")));
    const jump = (n: number) => buttonByText(fields, t("automation.fields.goTo", { n }));
    expect(first.closest("label")?.htmlFor).toBe(first.id);
    expect(first.closest("label")?.textContent).toContain(t("automation.fields.choice", { n: 1 }));
    expect(edit.closest("label")?.htmlFor).toBe(edit.id);
    expect(edit.closest("label")?.textContent).toContain(t("automation.fields.edit", { n: 2 }));
    await preview();
    expect(edit.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(edit.getAttribute("aria-errormessage")!)?.textContent).toBe(t("automation.fields.format"));
    expect(linkedDescriptions(edit).join(" ")).toContain(t("automation.fields.format"));
    expect(linkedDescriptions(first).join(" ")).not.toContain(t("automation.fields.format"));
    const validate = buttonByText(fields, t("automation.fields.preview"))!;
    const problem = fields.querySelector('[role="alert"]')!;
    expect(validate.getAttribute("aria-describedby")!.split(" ")).toContain(problem.id);
    expect(document.getElementById(jump(2)!.getAttribute("aria-describedby")!)?.textContent).toBe(t("automation.fields.format"));
    await click(jump(2));
    expect(document.activeElement).toBe(edit);
    setValue(edit, "fixed");
    expect(edit.hasAttribute("aria-errormessage")).toBe(false);
    expect(edit.getAttribute("aria-invalid")).toBe("false");
    expect(linkedDescriptions(edit).join(" ")).not.toContain(t("automation.fields.format"));
    expect(linkedDescriptions(edit)).toContain("second");
    expect(validate.getAttribute("aria-describedby")!.split(" ")).not.toContain(problem.id);
    expect(jump(2)).toBeUndefined();
    expect(buttonByText(fields, t("automation.fields.apply"))!.disabled).toBe(true);
    decide(second, "reject");
    decide(first, "reject");
    await preview();
    expect(fields.querySelector('[role="alert"]')?.textContent).toBe(t("automation.fields.empty"));
    await click(jump(1));
    expect(document.activeElement).toBe(first);
    expect(linkedDescriptions(first)).toContain(t("automation.fields.empty"));
    decide(first, "edit");
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    expect(linkedDescriptions(first)).not.toContain(t("automation.fields.empty"));
    await preview();
    expect(buttonByText(fields, t("automation.fields.apply"))!.disabled).toBe(false);
    expect(client.automationFields.mock.calls.every(([req]) => req.action === "preview")).toBe(true);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["clipped", "visible", "moved"])("한 열 전환 시 초점이 남은 검토 칸만 보이게 하고 선택 영역을 유지한다 (%s)", async scenario => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    decide(fields.querySelector("select")!, "edit");
    const edit = fields.querySelector("textarea")!;
    setValue(edit, "draft A");
    edit.focus();
    edit.setSelectionRange(6, 7);
    const outside = el.querySelector<HTMLButtonElement>(".automation-return")!;
    if (scenario === "moved") outside.focus();

    const body = fields.closest<HTMLElement>(".automation-body")!;
    const side = fields.closest<HTMLElement>(".automation-side")!;
    side.style.overflowY = "visible";
    body.getBoundingClientRect = () => new DOMRect(0, 190, 375, 560);
    fields.closest<HTMLElement>(".automation-target")!.getBoundingClientRect = () => new DOMRect(0, 190, 375, 1600);
    edit.getBoundingClientRect = () => new DOMRect(50, (scenario === "visible" ? 320 : 1200) - body.scrollTop, 250, 54);
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(document.activeElement).toBe(scenario === "moved" ? outside : edit);
    expect(edit.value).toBe("draft A");
    expect([edit.selectionStart, edit.selectionEnd]).toEqual([6, 7]);
    expect(side.scrollTop).toBe(0);
    if (scenario === "clipped") {
      expect(edit.getBoundingClientRect().top).toBeGreaterThanOrEqual(body.getBoundingClientRect().top);
      expect(edit.getBoundingClientRect().bottom).toBeLessThanOrEqual(body.getBoundingClientRect().bottom);
    } else {
      expect(body.scrollTop).toBe(0);
    }
    expect(client.automationFields).toHaveBeenCalledTimes(1);
  });

  it.each(["clipped", "visible", "moved"])("변경 목록이 펼쳐져도 검증 단추에 초점이 남고 가려진 경우만 스크롤한다 (%s)", async scenario => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    decide(fields.querySelectorAll("select")[1], "reject");
    const validate = buttonByText(fields, t("automation.fields.preview"))!;
    const close = buttonByText(fields, t("automation.fields.close"))!;
    const side = fields.closest<HTMLElement>(".automation-side")!;
    side.style.overflowY = "auto";
    side.getBoundingClientRect = () => new DOMRect(0, 100, 400, 500);
    fields.closest<HTMLElement>(".automation-target")!.getBoundingClientRect = () => new DOMRect(0, 100, 400, 1200);
    validate.getBoundingClientRect = () => {
      const expanded = scenario !== "visible" && fields.querySelector(".automation-field-diff");
      return new DOMRect(0, (expanded ? 800 : 550) - side.scrollTop, 100, 32);
    };
    const send = client.automationFields.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationFields.mockImplementationOnce(async request => {
      await gate;
      return send(request);
    });
    validate.focus();
    await click(validate);
    if (scenario === "moved") close.focus();
    await act(async () => { release(); });
    expect(fields.querySelector(".automation-field-diff")).not.toBeNull();
    expect(document.activeElement).toBe(scenario === "moved" ? close : validate);
    if (scenario === "clipped") {
      expect(validate.getBoundingClientRect().top).toBeGreaterThanOrEqual(100);
      expect(validate.getBoundingClientRect().bottom).toBeLessThanOrEqual(600);
    } else {
      expect(side.scrollTop).toBe(0);
    }
  });

  it.each([
    { state: "clipped", top: 168, height: 194 },
    { state: "visible", top: 230, height: 194 },
    { state: "oversized", top: 200, height: 400 },
  ])("검토 도움말은 안내 전체가 들어가면 첫 줄부터, 아니면 닫기 단추를 보인다 ($state)", async ({ state, top, height }) => {
    const el = await render(fieldClient());
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const body = fields.closest<HTMLElement>(".automation-body")!;
    fields.closest<HTMLElement>(".automation-side")!.style.overflowY = "visible";
    body.getBoundingClientRect = () => new DOMRect(0, 189, 375, 309);
    const initialScroll = 800;
    body.scrollTop = initialScroll;
    const original = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const y = top + initialScroll - body.scrollTop;
      if (this.matches('[role="note"]')) return new DOMRect(52, y, 270, height);
      if (this.matches('[role="note"] button')) return new DOMRect(52, y + height - 33, 44, 28);
      return original.call(this);
    });
    const origin = fields.querySelector("select")!;
    origin.focus();
    act(() => { origin.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true })); });
    const note = fields.querySelector<HTMLElement>('[role="note"]')!;
    const close = note.querySelector("button")!;
    expect(document.activeElement).toBe(close);
    const viewport = body.getBoundingClientRect();
    expect(close.getBoundingClientRect().top).toBeGreaterThanOrEqual(viewport.top);
    expect(close.getBoundingClientRect().bottom).toBeLessThanOrEqual(viewport.bottom);
    if (state !== "oversized") {
      expect(note.getBoundingClientRect().top).toBeGreaterThanOrEqual(viewport.top);
      expect(note.getBoundingClientRect().bottom).toBeLessThanOrEqual(viewport.bottom);
    }
    if (state === "visible") expect(body.scrollTop).toBe(initialScroll);
  });

  it("? 도움말은 입력과 조합을 가로채지 않고 Esc로 닫아도 검증한 선택과 초점을 유지한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    decide(second, "reject");
    const editor = fields.querySelector("textarea")!;
    setValue(editor, "변경할까요?");
    const key = (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const help = fields.querySelector<HTMLButtonElement>('[aria-keyshortcuts="?"]')!;
    editor.focus();
    expect(key("?")).toBe(false);
    await click(buttonByText(fields, t("automation.fields.preview")));
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    const diff = fields.querySelector(".automation-field-diff")!;
    expect(apply.disabled).toBe(false);
    apply.focus();
    expect(key("?", { isComposing: true })).toBe(false);
    expect(key("?", { ctrlKey: true })).toBe(false);
    expect(help.getAttribute("aria-expanded")).toBe("false");
    expect(key("?", { shiftKey: true })).toBe(true);
    const note = document.getElementById(help.getAttribute("aria-controls")!)!;
    expect(note.textContent).toContain(t("automation.fields.prior"));
    expect(document.activeElement).toBe(note.querySelector("button"));
    expect(key("Escape")).toBe(true);
    expect(document.activeElement).toBe(apply);
    expect(note.isConnected).toBe(false);
    expect(help.hasAttribute("aria-controls")).toBe(false);
    await click(help);
    await click(fields.querySelector('[role="note"] button'));
    expect(document.activeElement).toBe(help);
    expect(diff.querySelector("ins")?.textContent).toBe("변경할까요?");
    expect(second.value).toBe("reject");
    expect(apply.disabled).toBe(false);
    expect(client.automationFields.mock.calls.map(([req]) => req.action)).toEqual(["preview", "preview"]);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("한글 조합 중 Esc는 수정 칸에 남고 조합이 끝난 뒤에만 편집 취소 단추로 이동한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "edit");
    const edit = el.querySelector<HTMLTextAreaElement>(".automation-fields textarea")!;
    setValue(edit, "수정 중");
    edit.focus();
    const escape = () => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      act(() => { edit.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    act(() => { edit.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    expect(escape()).toBe(false);
    expect(document.activeElement).toBe(edit);
    act(() => { edit.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    expect(escape()).toBe(true);
    expect(document.activeElement).toBe(buttonByText(el, t("automation.fields.close")));
    expect(edit.value).toBe("수정 중");
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("Enter 해제는 미리보기 전에도 변경 목록에 표시하고 원상 복구하면 즉시 제거한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const mode = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    const diff = () => fields.querySelector(".automation-field-diff");
    await click(mode);
    expect(diff()).not.toBeNull();
    expect(diff()!.textContent).toContain(t("automation.fields.noEnter"));
    expect(apply.getAttribute("aria-details")).toBe(diff()!.id);
    expect(apply.disabled).toBe(true);
    await click(mode);
    expect(diff()).toBeNull();
    expect(apply.hasAttribute("aria-details")).toBe(false);
    expect(client.automationFields).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("Enter를 해제하면 원안의 전송 안내를 읽지 않고 Esc로 편집을 취소하면 원래 설정을 복원한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const open = buttonByText(el, t("automation.fields.open"))!;
    await click(open);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const mode = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    const description = () => apply.getAttribute("aria-describedby")!.split(" ")
      .map(id => document.getElementById(id)!.textContent).join(" ");
    expect(mode.checked).toBe(true);
    await click(mode);
    expect(description()).toContain(t("automation.history.type"));
    expect(description()).not.toContain(t("automation.history.enter"));
    expect(apply.disabled).toBe(true);
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect(apply.disabled).toBe(false);
    expect(description()).not.toContain(t("automation.history.enter"));
    const escape = (target: HTMLElement) => act(() => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    mode.focus();
    escape(mode);
    expect(document.activeElement).toBe(open);
    expect(mode.checked).toBe(false);
    escape(open);
    expect(open.getAttribute("aria-expanded")).toBe("false");
    expect(fields.getAttribute("aria-label")).toContain(t("automation.history.enter"));
    await click(open);
    expect(fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
    expect(client.automationFields.mock.calls.every(([req]) => req.action === "preview")).toBe(true);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("두 AI 제안을 키보드로 열면 선택 적용 버튼 이름으로 규칙을 구분할 수 있다", async () => {
    const client = fieldClient("run the tests");
    const rules = ["Parser", "Renderer"].map(name => {
      const item = pendingRule();
      return { ...item, rule_id: name, spec: { ...item.spec, name } };
    });
    client.automationList.mockResolvedValue({ rules, history: [] });
    const el = await render(client);
    const panels = [...el.querySelectorAll<HTMLElement>(".automation-fields")];
    expect(panels).toHaveLength(2);
    const names = new Set<string>();
    for (const panel of panels) {
      const open = buttonByText(panel, t("automation.fields.open"))!;
      open.focus();
      expect(document.activeElement).toBe(open);
      await enterOnFocus();
      const apply = buttonByText(panel, t("automation.fields.apply"))!;
      expect(apply.disabled).toBe(false);
      apply.focus();
      expect(document.activeElement).toBe(apply);
      const name = apply.getAttribute("aria-label") ?? apply.textContent ?? "";
      expect(name).toContain(t("automation.fields.apply"));
      expect(name).toContain(client.automationFields.mock.calls.at(-1)![0].rule_id);
      names.add(name);
    }
    expect(names.size).toBe(2);
    expect(client.automationFields.mock.calls.map(([request]) => request.action)).toEqual(["preview", "preview"]);
    const preview = client.automationFields.mock.calls.at(-1)![0];
    await enterOnFocus();
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "apply", rule_id: preview.rule_id, session_id: preview.session_id,
    }));
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("선택 적용과 되돌리기는 전송하지 않고 마지막 검토본만 별도로 승인한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const approve = () => buttonByText(el, t("automation.review.approve"))!;
    const apply = () => buttonByText(el, t("automation.fields.apply"))!;
    const open = buttonByText(el, t("automation.fields.open"))!;
    const context = el.querySelector(".automation-review-text")!.getAttribute("aria-labelledby")!;
    expect(open.getAttribute("aria-describedby")).toBe(context);
    await click(open);
    expect(apply().getAttribute("aria-describedby")!.split(" ")).toContain(context);
    expect(approve().disabled).toBe(true);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    expect(first.closest("label")?.htmlFor).toBe(first.id);
    expect(first.closest("fieldset")?.textContent).toContain(t("automation.fields.score", { score: 50, yes: 0, no: 0 }));
    decide(first, "edit");
    const edit = fields.querySelector("textarea")!;
    expect(edit.closest("label")?.htmlFor).toBe(edit.id);
    setValue(edit, "revised");
    decide(second, "reject");
    expect(apply().disabled).toBe(true);
    await click(buttonByText(fields, t("automation.fields.preview")));
    expect([...fields.querySelectorAll("del")].map(node => node.textContent)).toEqual(["first", "second"]);
    expect(fields.querySelector("ins")?.textContent).toBe("revised");
    expect(document.getElementById(apply().getAttribute("aria-details")!)).toBe(fields.querySelector(".automation-field-diff"));
    expect(apply().getAttribute("aria-describedby")!.split(" ")).toContain(fields.querySelector("pre")!.id);
    await click(buttonByText(fields, t("automation.fields.restoreLine", { n: 2 })));
    expect([...fields.querySelectorAll(".automation-field-diff del")].map(node => node.textContent)).toEqual(["first"]);
    expect(fields.querySelector(".automation-field-diff ins")?.textContent).toBe("revised");
    expect(fields.querySelector("pre")).toBeNull();
    expect(document.getElementById(apply().getAttribute("aria-details")!)).toBe(fields.querySelector(".automation-field-diff"));
    expect(apply().getAttribute("aria-describedby")!.split(" ")).toContain(fields.querySelector(".automation-field-diff strong")!.id);
    expect(document.activeElement).toBe(second);
    expect(edit.value).toBe("revised");
    expect(apply().disabled).toBe(true);
    decide(second, "reject");
    await click(buttonByText(fields, t("automation.fields.preview")));
    await click(apply());
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "apply", review_id: "proposal-1", choices: [{ kind: "edit", text: "revised" }, { kind: "reject" }],
    }));
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("revised");
    expect(el.querySelector(".automation-review-status")?.textContent).toBe(t("automation.review.ready"));
    expect(el.textContent).not.toContain(t("automation.review.editConflict"));
    const undo = buttonByText(el, t("automation.fields.undo"))!;
    const current = el.querySelector(".automation-review-text")!;
    // 좁은 화면에서 승인 대기 중인 동안만 알림을 검토 영역 밖으로 배치한다.
    expect(current.hasAttribute("data-pending-review")).toBe(true);
    expect(undo.disabled).toBe(false);
    expect(undo.getAttribute("aria-describedby")!.split(" ")).toEqual(expect.arrayContaining([
      current.getAttribute("aria-labelledby"), current.querySelector("code")!.id,
    ]));
    await click(undo);
    expect(client.automationFields).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "undo", review_id: "proposal-2", choices: [], submit: false,
    }));
    expect(el.querySelector(".automation-review-text[data-pending-review]")?.textContent).toBe("first\nsecond");
    expect(buttonByText(el, t("automation.fields.undo"))).toBeUndefined();
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await click(approve());
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).toHaveBeenCalledWith(expect.objectContaining({ action: "approve", review_id: "proposal-3" }));
  });

  it.each(["apply", "undo"] as const)("화면을 다시 열어도 %s 도중과 성공 후 이전 ID로 재요청하지 않는다", async action => {
    const client = fieldClient();
    let el = await render(client);
    const button = (key: string) => buttonByText(el, t(key))!;
    await click(button("automation.fields.open"));
    decide(el.querySelectorAll<HTMLSelectElement>(".automation-fields select")[1], "reject");
    await click(button("automation.fields.preview"));
    if (action === "undo") await click(button("automation.fields.apply"));
    const old = structuredClone(useAutomationStore.getState().rules[0]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send = client.automationFields.getMockImplementation()!;
    client.automationFields.mockImplementationOnce(async request => {
      await gate;
      return send(request);
    });
    await click(button(action === "apply" ? "automation.fields.apply" : "automation.fields.undo"));
    leave();
    el = await render(client);
    const badge = () => el.querySelector(".automation-review-status")?.textContent;
    expect(badge()).toBe(t(action === "apply" ? "automation.review.applying" : "automation.review.undoing"));
    // 적용 중에는 편집기가 열린 채로 복원되므로 실제 적용 버튼을 다시 누른다.
    const retry = button(action === "apply" ? "automation.fields.apply" : "automation.fields.undo");
    expect(retry.disabled).toBe(true);
    await click(retry);
    expect(button("automation.review.approve").disabled).toBe(true);
    expect(button("automation.review.reject").disabled).toBe(true);

    // 응답이 성공해도 목록에는 아직 처리 전 검토 ID가 남아 있다.
    client.automationList.mockResolvedValueOnce({ rules: [old], history: [] });
    await act(async () => { release(); });
    const search = el.querySelector<HTMLInputElement>('.automation-side input[type="search"]')!;
    setValue(search, "no such rule");
    expect(el.querySelector(".automation-fields")).toBeNull();
    setValue(search, "");
    expect(badge()).toBe(t("automation.review.refreshRequired"));
    expect(button("automation.review.approve").disabled).toBe(true);
    await click(button("automation.fields.reload"));
    expect(el.querySelector(".automation-review-text")?.textContent).toBe(action === "apply" ? "first" : "first\nsecond");
    expect(button("automation.review.approve").disabled).toBe(false);
    expect(client.automationFields.mock.calls.map(([req]) => req.action)).toEqual(
      action === "apply" ? ["preview", "preview", "apply"] : ["preview", "preview", "apply", "undo"]);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("적용 응답 뒤 같은 검토본이 남아도 기존 검증으로 재적용하지 않는다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "reject");
    await click(buttonByText(el, t("automation.fields.preview")));
    const apply = buttonByText(el, t("automation.fields.apply"))!;
    const original = structuredClone(useAutomationStore.getState().rules[0]);
    client.automationList.mockResolvedValueOnce({ rules: [original], history: [] });
    await click(apply);
    expect(apply.isConnected).toBe(true);
    expect(apply.disabled).toBe(true);
    expect(el.querySelector(".automation-fields pre")).toBeNull();
    await click(apply);
    const reload = buttonByText(el, t("automation.fields.reload"))!;
    expect(linkedDescriptions(reload)).toContain(t("automation.fields.awaitingApply"));
    expect(buttonByText(el, t("automation.review.reject"))!.disabled).toBe(true);
    await click(reload);
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("second");
    expect(el.querySelector(".automation-review-status")?.textContent).toBe(t("automation.review.ready"));
    expect(buttonByText(el, t("automation.fields.reload"))).toBeUndefined();
    expect(client.automationFields.mock.calls.map(([req]) => req.action)).toEqual(["preview", "preview", "apply"]);
  });

  it("되돌린 뒤 목록이 이전 ID를 반환하면 재실행과 결정을 막고 최신 검토본만 다시 읽는다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "reject");
    await click(buttonByText(el, t("automation.fields.preview")));
    await click(buttonByText(el, t("automation.fields.apply")));
    const old = structuredClone(useAutomationStore.getState().rules[0]);
    client.automationList.mockResolvedValueOnce({ rules: [old], history: [] });
    await click(buttonByText(el, t("automation.fields.undo")));
    const reload = buttonByText(el, t("automation.fields.reload"))!;
    expect(linkedDescriptions(reload)).toEqual([
      t("automation.review.refreshRequired"), t("automation.fields.awaitingUndo"),
    ]);
    for (const name of ["automation.fields.undo", "automation.review.approve", "automation.review.reject"]) {
      const disabled = buttonByText(el, t(name))!;
      expect(disabled.disabled).toBe(true);
      await click(disabled);
    }
    const read = client.automationList.getMockImplementation()!;
    const calls = client.automationList.mock.calls.length;
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    client.automationList.mockImplementationOnce(async () => {
      await gate;
      return read();
    });
    reload.focus();
    await click(reload);
    expect(reload.getAttribute("aria-busy")).toBe("true");
    await click(reload);
    expect(client.automationList).toHaveBeenCalledTimes(calls + 1);
    await act(async () => { finish(); });
    expect(document.activeElement).toBe(el.querySelector(".automation-review-text"));
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("first\nsecond");
    expect(buttonByText(el, t("automation.fields.reload"))).toBeUndefined();
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(false);
    expect(buttonByText(el, t("automation.review.reject"))!.disabled).toBe(false);
    expect(client.automationFields.mock.calls.map(([req]) => req.action)).toEqual(["preview", "preview", "apply", "undo"]);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["approve", "reject"] as const)("되돌린 뒤 재적용하면 %s는 최신 내용과 검토 ID에만 연결된다", async action => {
    const client = fieldClient();
    const el = await render(client);
    for (const version of ["prior", "latest"]) {
      await click(buttonByText(el, t("automation.fields.open")));
      const fields = el.querySelector<HTMLElement>(".automation-fields")!;
      expect(fields.querySelector("[aria-keyshortcuts*='Control+Z']")).toBeNull();
      const [first, second] = fields.querySelectorAll("select");
      decide(first, "edit");
      setValue(fields.querySelector("textarea"), version);
      decide(second, "reject");
      if (version === "prior") await click(fields.querySelector('input[type="checkbox"]'));
      await click(buttonByText(fields, t("automation.fields.preview")));
      await click(buttonByText(fields, t("automation.fields.apply")));
      if (version === "prior") {
        expect(buttonByText(el, t("automation.review.insert"))).toBeTruthy();
        await click(buttonByText(el, t("automation.fields.undo")));
      }
    }
    const approve = buttonByText(el, t("automation.review.approve"))!;
    const reject = buttonByText(el, t("automation.review.reject"))!;
    const badge = el.querySelector(".automation-review-status")!;
    expect(badge.getAttribute("aria-label")).toBeTruthy();
    for (const control of [approve, reject]) {
      expect(badge.contains(document.getElementById(control.getAttribute("aria-details")!))).toBe(true);
      expect(linkedDescriptions(control)).toEqual(expect.arrayContaining(["latest", t("automation.fields.applied")]));
      expect(linkedDescriptions(control)).not.toContain("prior");
    }
    const resolved = pendingRule();
    resolved.targets[0] = { session_id: "sess-a", phase: "watching", fires: 0,
      review_status: action === "approve" ? "approved" : "rejected" };
    client.automationUpdate.mockResolvedValueOnce(resolved);
    client.automationList.mockResolvedValueOnce({ rules: [resolved], history: [] });
    await click(action === "approve" ? approve : reject);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).toHaveBeenCalledWith({
      rule_id: "r-1", session_id: "sess-a", review_id: "proposal-4", action,
    });
    expect(el.querySelector(".automation-review-status")?.textContent)
      .toBe(t(action === "approve" ? "automation.review.approved" : "automation.review.rejected"));
    expect(el.querySelector(".automation-fields")).toBeNull();
  });

  it.each(["apply", "undo"] as const)("연결 교체 뒤 늦게 끝난 %s 요청이 이전 데몬의 목록을 복원하지 않는다", async action => {
    const previous = fieldClient();
    const current = fieldClient("new connection");
    const el = await render(previous);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelectorAll<HTMLSelectElement>(".automation-fields select")[1], "reject");
    await click(buttonByText(el, t("automation.fields.preview")));
    if (action === "undo") await click(buttonByText(el, t("automation.fields.apply")));

    const send = previous.automationFields.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    previous.automationFields.mockImplementationOnce(async request => {
      const report = await send(request);
      await gate;
      if (action === "apply") throw new Error("lost response");
      return report;
    });
    await click(buttonByText(el, t(action === "apply" ? "automation.fields.apply" : "automation.fields.undo")));
    expect(previous.automationFields.mock.calls.at(-1)?.[0].action).toBe(action);
    await act(async () => { root!.render(<AutomationPage client={current} />); });
    const review = () => el.querySelector(".automation-review-text")?.textContent;
    expect(review()).toBe("new connection");
    const reads = previous.automationList.mock.calls.length;
    await act(async () => { release(); });
    expect(previous.automationList).toHaveBeenCalledTimes(reads);
    expect(review()).toBe("new connection");
  });

  it("적용·되돌리기 중에는 결정을 잠그고 목록 복구 뒤 새 검토 ID로만 거절한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    const badge = () => el.querySelector(".automation-review-status")!.textContent;
    const approve = () => buttonByText(el, t("automation.review.approve"))!;
    const reject = () => buttonByText(el, t("automation.review.reject"))!;
    const send = client.automationFields.getMockImplementation()!;
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelectorAll<HTMLSelectElement>(".automation-fields select")[1], "reject");
    await click(buttonByText(el, t("automation.fields.preview")));
    for (const action of ["apply", "undo"] as const) {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      client.automationFields.mockImplementationOnce(async request => {
        await gate;
        return send(request);
      });
      await click(buttonByText(el, t(action === "apply" ? "automation.fields.apply" : "automation.fields.undo")));
      expect(badge()).toBe(t(action === "apply" ? "automation.review.applying" : "automation.review.undoing"));
      expect(approve().disabled).toBe(true);
      expect(reject().disabled).toBe(true);
      if (action === "undo") client.automationList.mockRejectedValueOnce(new Error("offline"));
      await act(async () => { release(); });
    }
    expect(badge()).toBe(t("automation.review.refreshRequired"));
    const undo = buttonByText(el, t("automation.fields.undo"))!;
    expect(undo.disabled).toBe(true);
    expect(approve().disabled).toBe(true);
    expect(reject().disabled).toBe(true);
    await click(undo);
    await click(reject());
    expect(client.automationFields.mock.calls.map(([request]) => request.action)).toEqual(["preview", "preview", "apply", "undo"]);
    expect(client.automationUpdate).not.toHaveBeenCalled();
    await click(el.querySelector(".automation-side > .automation-error button"));
    expect(badge()).toBe(t("automation.review.pending"));
    expect(approve().disabled).toBe(false);
    expect(reject().disabled).toBe(false);
    const rejected = pendingRule();
    rejected.targets[0] = { session_id: "sess-a", phase: "watching", fires: 0, review_status: "rejected" };
    client.automationUpdate.mockResolvedValueOnce(rejected);
    client.automationList.mockResolvedValueOnce({ rules: [rejected], history: [] });
    await click(reject());
    expect(client.automationUpdate).toHaveBeenCalledWith(expect.objectContaining({ action: "reject", review_id: "proposal-3" }));
    expect(badge()).toBe(t("automation.review.rejected"));
  });

  it.each([
    ["offline", false], ["offline", true], ["missingIssue", false], ["missingIssue", true],
  ] as const)("AI 제안 적용 실패 후 수정본을 유지하고 재검증 방법을 안내한다 (%s, 초점 이동 %s)", async (failure, moved) => {
    const client = fieldClient();
    const el = await render(client);
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    await click(buttonByText(fields, t("automation.fields.open")));
    decide(fields.querySelector("select")!, "edit");
    setValue(fields.querySelector("textarea")!, "revised");
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    let fail!: () => void;
    client.automationFields.mockImplementationOnce(request => new Promise((resolve, reject) => {
      fail = () => {
        if (failure === "offline") return reject(new Error("offline"));
        const rule = useAutomationStore.getState().rules[0];
        const { report } = mockFieldReport(rule.spec, rule.targets[0], request, []);
        Reflect.deleteProperty(report, "issue");
        resolve(report);
      };
    }));
    apply.focus();
    await click(apply);
    const other = el.querySelector<HTMLInputElement>('.automation-form input[type="search"]')!;
    if (moved) other.focus();
    await act(async () => { fail(); });
    await flush();
    expect(fields.querySelector("textarea")?.value).toBe("revised");
    expect(apply.disabled).toBe(true);
    expect(preview.disabled).toBe(false);
    expect(document.activeElement).toBe(moved ? other : preview);
    expect(fields.querySelector('[role="alert"]')?.textContent).toContain(
      t(failure === "offline" ? "automation.fields.recheck" : "automation.fields.mismatch"));
    await click(preview);
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    expect(fields.querySelector("pre")?.textContent).toBe("revised\nsecond");
    expect(apply.disabled).toBe(false);
    await click(apply);
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("revised\nsecond");
    expect(client.automationFields.mock.calls.map(([req]) => req.action))
      .toEqual(["preview", "preview", "apply", "preview", "apply"]);
  });

  it("되돌리기 실패 시 적용본을 유지하고 오류를 단추에 연결한 뒤 사용자가 다시 요청할 때만 복원한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelectorAll<HTMLSelectElement>(".automation-fields select")[1], "reject");
    await click(buttonByText(el, t("automation.fields.preview")));
    await click(buttonByText(el, t("automation.fields.apply")));
    const undo = () => buttonByText(el, t("automation.fields.undo"))!;
    client.automationFields.mockRejectedValueOnce(new Error("private transport detail"));
    await click(undo());
    const alert = el.querySelector('.automation-fields [role="alert"]')!;
    expect(alert.textContent).toBe(t("automation.fields.failure"));
    expect(undo().getAttribute("aria-describedby")!.split(" ")).toContain(alert.id);
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("first");
    expect(client.automationFields.mock.calls.map(([req]) => req.action)).toEqual(["preview", "preview", "apply", "undo"]);
    await click(undo());
    expect(el.querySelector('.automation-fields [role="alert"]')).toBeNull();
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("first\nsecond");
    expect(client.automationFields).toHaveBeenCalledTimes(5);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["text", "submit"])("같은 검토 ID의 %s 변경은 편집과 검증을 폐기하고 새 지시문으로 초점을 옮긴다", async change => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const select = el.querySelector<HTMLSelectElement>(".automation-fields select")!;
    decide(select, "reject");
    await click(buttonByText(el, t("automation.fields.preview")));
    const apply = buttonByText(el, t("automation.fields.apply"))!;
    expect(apply.disabled).toBe(false);
    apply.focus();
    const next = structuredClone(useAutomationStore.getState().rules[0]);
    if (change === "text") next.targets[0].pending_text = "new\ncontent\nonly";
    else next.spec.submit = false;
    act(() => useAutomationStore.setState({ rules: [next] }));
    expect(document.activeElement).toBe(el.querySelector(".automation-review-text"));
    expect(apply.isConnected).toBe(false);
    const replace = buttonByText(el, t("automation.fields.useProposal"))!;
    expect(replace.getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id)?.textContent))
      .toContain(t("automation.fields.replaceSelectionHint"));
    await click(replace);
    expect(el.querySelector(".automation-fields pre")?.textContent).toBe(next.targets[0].pending_text);
    expect(client.automationFields.mock.calls.every(([req]) => req.action === "preview")).toBe(true);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each(["승인", "거절", "위험 확인", "되돌리기", "Enter 설정"])("%s에 초점을 둔 채 검토가 바뀌면 지시문부터 다시 읽는다", async kind => {
    const pending = pendingRule();
    if (kind === "위험 확인") pending.targets[0].pending_text = "git push origin main";
    if (kind === "되돌리기") Object.assign(pending.targets[0], { reason_code: "left-unsent", review_status: "partial" });
    const client = fakeClient({ rules: [pending], history: [] });
    const el = await render(client);
    const control = kind === "위험 확인" ? el.querySelector<HTMLInputElement>(".automation-review-warning input")
      : buttonByText(el, t(kind === "거절" ? "automation.review.reject"
        : kind === "되돌리기" ? "automation.recovery.undo" : "automation.review.approve"));
    control!.focus();
    expect(document.activeElement).toBe(control);
    const next = structuredClone(pending);
    if (kind === "Enter 설정") next.spec.submit = false;
    else next.targets[0].review_id = "new-review";
    act(() => useAutomationStore.setState({ rules: [next] }));
    expect(document.activeElement).toBe(el.querySelector(".automation-review-text"));
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("검토가 사라질 때 그 버튼에 있던 초점만 같은 터미널의 전송 상태로 옮긴다", async () => {
    const pending = pendingRule();
    const el = await render(fakeClient({ rules: [pending], history: [] }));
    const approve = buttonByText(el, t("automation.review.approve"))!;
    const pause = buttonByText(el, t("automation.list.pause"))!;
    approve.focus();
    pause.focus();
    const changed = structuredClone(pending);
    changed.targets[0].draft_stale = true;
    act(() => useAutomationStore.setState({ rules: [changed] }));
    expect(document.activeElement).toBe(pause);
    buttonByText(el, t("automation.review.reject"))!.focus();
    const sending = pendingRule();
    sending.targets[0] = {
      session_id: "sess-a", phase: "watching", fires: 0, reason_code: "approved", in_flight: true,
      review_status: "approved",
    };
    act(() => useAutomationStore.setState({ rules: [sending] }));
    const phase = el.querySelector(".automation-phase")!;
    expect(document.activeElement).toBe(phase);
    expect(document.getElementById(phase.getAttribute("aria-describedby")!)?.textContent)
      .toBe(t("automation.review.sending"));
  });

  it.each(["revision", "field"] as const)("늦은 승인 성공은 변경된 %s 검토본에 잠시도 적용되지 않는다", async change => {
    const original = { ...pendingRule(), rule_revision: "old" };
    const list = { rules: [original], history: [] };
    const client = fakeClient(list);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => {
      await gate;
      const approved = structuredClone(original);
      approved.targets[0] = { session_id: "sess-a", phase: "watching", review_status: "approved", fires: 1 };
      return approved;
    });
    const el = await render(client);
    const approve = () => buttonByText(el, t("automation.review.approve"))!;
    await click(approve());
    expect(client.automationUpdate).toHaveBeenCalledWith(expect.objectContaining({
      action: "approve", expected_rule_revision: "old", review_id: "proposal-1",
    }));
    const latest = structuredClone(original);
    // 이름·대상 변경은 검토 ID를 유지한다. 버전만 바뀐 경우와 본문만 바뀐 경우 모두 방어한다.
    if (change === "revision") latest.rule_revision = "new";
    else latest.targets[0].pending_text = "manual edit";
    list.rules = [latest];
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    const observed: string[] = [];
    const unsubscribe = useAutomationStore.subscribe(s => observed.push(s.rules[0].targets[0].review_status!));
    try {
      await act(async () => { release(); });
    } finally {
      unsubscribe();
    }
    expect(observed).not.toContain("approved");
    expect(useAutomationStore.getState().rules[0]).toMatchObject(latest);
    expect(el.querySelector(".automation-review-text")?.textContent).toBe(latest.targets[0].pending_text);
    const warning = el.querySelector(".automation-review-warning[role=alert]")!;
    expect(warning.textContent).toBe(t("automation.review.planChanged"));
    expect(approve().getAttribute("aria-describedby")?.split(" ")).toContain(warning.id);
    expect(approve().disabled).toBe(false);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("화면 복귀 후에도 이전 승인 요청을 잠그고 결과 조회 실패 시에는 목록 복구 뒤에만 결정을 허용한다", async () => {
    const client = fakeClient({ rules: [pendingRule()], history: [] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => { await gate; throw Error("offline"); });
    const el = await render(client);
    await click(buttonByText(el, t("automation.review.approve")));
    await act(async () => { root!.render(null); });
    await act(async () => { root!.render(<AutomationPage client={client} />); });
    const approve = buttonByText(el, t("automation.review.approve"))!;
    const reject = buttonByText(el, t("automation.review.reject"))!;
    expect(approve.getAttribute("aria-busy")).toBe("true");
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
    await click(approve);
    await click(reject);
    client.automationList.mockRejectedValueOnce(Error("offline"));
    await act(async () => { release(); });
    expect(approve.getAttribute("aria-busy")).toBe("false");
    const warning = el.querySelector(".automation-review-warning[role=alert]")!;
    expect(warning.textContent).toBe(t("automation.review.unconfirmed"));
    expect(approve.getAttribute("aria-describedby")?.split(" ")).toContain(warning.id);
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
    await act(async () => { await useAutomationStore.getState().refresh(client); });
    expect(approve.disabled).toBe(false);
    expect(reject.disabled).toBe(false);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["approve", "approved"], ["reject", "rejected"],
    ["approve", "failed"], ["reject", "failed"],
  ] as const)("화면 이탈 뒤 AI 검토 응답이 새 화면 안내를 덮지 않는다 (%s, %s)", async (action, outcome) => {
    const pending = pendingRule();
    pending.targets[0].pending_submit = false;
    const list = { rules: [pending], history: [] };
    const client = fakeClient(list);
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => {
      await gate;
      if (outcome === "failed") throw new Error("offline");
      const updated = structuredClone(pending);
      Object.assign(updated.targets[0], { phase: "watching", review_status: outcome, pending_text: null });
      list.rules = [updated];
      return updated;
    });
    const el = await render(client);
    await click(buttonByText(el, t(action === "approve" ? "automation.review.insert" : "automation.review.reject")));
    expect(client.automationUpdate).toHaveBeenCalledOnce();
    leave();
    useWorkbenchStore.setState({ page: "terminal", toast: "새 화면 안내" });
    await act(async () => { finish(); await gate; });
    const state = useAutomationStore.getState();
    expect(state.rules[0].targets[0].review_status).toBe(outcome === "failed" ? "pending" : outcome);
    expect(state.reviewRequests.some(request => request.phase === "pending")).toBe(false);
    expect(useWorkbenchStore.getState().toast).toBe("새 화면 안내");
  });

  it.each(["approve", "reject"] as const)("%s 처리 중 두 결정을 잠그고 서버가 확인한 배지만 표시한다", async action => {
    const pending = pendingRule();
    pending.targets[0].pending_submit = false;
    const list = { rules: [pending], history: [] };
    const client = fakeClient(list);
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => {
      await gate;
      const updated = structuredClone(pending);
      Object.assign(updated.targets[0], {
        phase: "watching", review_status: action === "approve" ? "approved" : "rejected", pending_text: null,
      });
      list.rules = [updated];
      return updated;
    });
    const el = await render(client);
    const badge = () => el.querySelector(".automation-review-status")!;
    expect(badge().getAttribute("aria-live")).toBe("polite");
    expect(badge().textContent).toBe(t("automation.review.pending"));
    const approve = buttonByText(el, t("automation.review.insert"))!;
    const reject = buttonByText(el, t("automation.review.reject"))!;
    await click(action === "approve" ? approve : reject);
    expect(badge().textContent).toBe(t(action === "approve" ? "automation.review.approving" : "automation.review.rejecting"));
    expect(approve.getAttribute("aria-busy")).toBe(String(action === "approve"));
    expect(reject.getAttribute("aria-busy")).toBe(String(action === "reject"));
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
    await click(approve);
    await click(reject);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).toHaveBeenCalledWith({
      action, rule_id: "r-1", session_id: "sess-a", review_id: "proposal-1",
    });
    await act(async () => { finish(); });
    expect(badge().textContent).toBe(t(action === "approve" ? "automation.review.approved" : "automation.review.rejected"));
    expect(useWorkbenchStore.getState().toast).toBe(t(action === "approve" ? "automation.review.insertToast" : "automation.review.rejectedToast"));
    expect(approve.isConnected).toBe(false);
    expect(reject.isConnected).toBe(false);
  });

  it.each(["confirmed", "wrong-id", "replaced"] as const)("부분 입력 복구 뒤 조회 실패 시 검토 ID와 최신 편집을 보존한다 (%s)", async outcome => {
    const pending = pendingRule();
    pending.spec.target = { kind: "sessions", session_ids: ["sess-a", "sess-b"] };
    pending.targets.push({
      session_id: "sess-b", phase: "paused", fires: 0, reason_code: "left-unsent",
      pending_text: "selected line", review_id: "partial-1", review_status: "partial",
    });
    const client = fieldClient();
    client.automationList.mockResolvedValue({ rules: [pending], history: [] });
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "edit");
    const input = el.querySelector<HTMLTextAreaElement>(".automation-fields textarea")!;
    setValue(input, "manual changes");
    const updated = structuredClone(pending);
    Object.assign(updated.targets[1], {
      phase: "watching", reason_code: "undone", review_status: "undone",
      review_id: outcome === "wrong-id" ? "another" : "partial-1",
    });
    // 복구와 무관한 터미널의 이전 스냅샷은 현재 편집본을 교체하면 안 된다.
    updated.targets[0].review_id = "obsolete";
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => { await gate; return updated; });
    client.automationList.mockRejectedValue(new Error("offline"));
    const undo = buttonByText(el, t("automation.recovery.undo"))!;
    await click(undo);
    if (outcome === "replaced") {
      const latest = structuredClone(pending);
      Object.assign(latest.targets[1], { review_id: "partial-2", pending_text: "new input" });
      act(() => useAutomationStore.setState({ rules: [latest] }));
    }
    await act(async () => { release(); });
    expect(useAutomationStore.getState().error).toBe("offline");
    expect(el.querySelector(".automation-fields textarea")).toBe(input);
    expect(input.value).toBe("manual changes");
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    const target = useAutomationStore.getState().rules[0].targets[1];
    if (outcome === "confirmed") {
      expect(target.review_status).toBe("undone");
      expect(buttonByText(el, t("automation.recovery.undo"))).toBeUndefined();
    } else {
      expect(target.review_status).toBe("partial");
      expect(target.review_id).toBe(outcome === "replaced" ? "partial-2" : "partial-1");
      if (outcome === "wrong-id") expect(useWorkbenchStore.getState().toast).toBe(t("automation.review.unconfirmed"));
    }
  });

  it.each(["approve", "reject"] as const)("%s 확인 뒤 목록 조회가 실패해도 기존 제안의 결정 버튼이 다시 나타나지 않는다", async action => {
    const pending = pendingRule();
    const client = fakeClient({ rules: [pending], history: [] });
    const el = await render(client);
    const updated = structuredClone(pending);
    updated.targets[0] = {
      session_id: "sess-a", phase: "watching", fires: 0, in_flight: action === "approve",
      review_status: action === "approve" ? "approved" : "rejected",
    };
    client.automationUpdate.mockResolvedValueOnce(updated);
    client.automationList.mockRejectedValue(new Error("offline"));
    await click(buttonByText(el, t(action === "approve" ? "automation.review.approve" : "automation.review.reject")));
    expect(useAutomationStore.getState().error).toBeTruthy();
    expect(el.querySelector(".automation-review-status")?.textContent)
      .toBe(t(action === "approve" ? "automation.review.sending" : "automation.review.rejected"));
    expect(buttonByText(el, t("automation.review.approve"))).toBeUndefined();
    expect(buttonByText(el, t("automation.review.reject"))).toBeUndefined();
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it.each(["approve", "reject"] as const)("%s 응답의 검토 ID가 다르면 성공으로 알리지 않는다", async action => {
    const pending = pendingRule();
    const client = fakeClient({ rules: [pending], history: [] });
    const el = await render(client);
    const wrong = pendingRule();
    wrong.targets[0] = {
      session_id: "sess-a", phase: "watching", fires: 0, review_id: "unrelated",
      review_status: action === "approve" ? "approved" : "rejected",
    };
    client.automationUpdate.mockResolvedValueOnce(wrong);
    client.automationList.mockRejectedValueOnce(new Error("offline"));
    await click(buttonByText(el, t(action === "approve" ? "automation.review.approve" : "automation.review.reject")));
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.review.unconfirmed"));
    expect(el.querySelector(".automation-review-status")?.textContent).toBe(t("automation.review.pending"));
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("이전 제안의 늦은 거절 응답으로 새 제안의 배지와 본문을 덮어쓰지 않는다", async () => {
    const pending = pendingRule();
    const client = fakeClient({ rules: [pending], history: [] });
    const el = await render(client);
    let finish!: (updated: AutomationRule) => void;
    client.automationUpdate.mockImplementationOnce(() => new Promise<AutomationRule>(resolve => { finish = resolve; }));
    client.automationList.mockRejectedValue(new Error("offline"));
    await click(buttonByText(el, t("automation.review.reject")));
    const next = pendingRule();
    Object.assign(next.targets[0], { review_id: "proposal-2", pending_text: "new instruction" });
    act(() => useAutomationStore.setState({ rules: [next] }));
    const old = pendingRule();
    old.targets[0] = { session_id: "sess-a", phase: "watching", fires: 0, review_status: "rejected" };
    const previousToast = useWorkbenchStore.getState().toast;
    await act(async () => { finish(old); });
    expect(useWorkbenchStore.getState().toast).toBe(previousToast);
    expect(el.querySelector(".automation-review-status")?.textContent).toBe(t("automation.review.pending"));
    expect(el.querySelector(".automation-review-text")?.textContent).toBe("new instruction");
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("거절 요청이 실패하면 승인 대기 상태를 유지하고 명시적 재시도만 허용한다", async () => {
    const client = fakeClient({ rules: [pendingRule()], history: [] });
    client.automationUpdate.mockRejectedValueOnce(new Error("offline"));
    const el = await render(client);
    await click(buttonByText(el, t("automation.review.reject")));
    expect(el.querySelector(".automation-review-status")?.textContent).toBe(t("automation.review.pending"));
    expect(buttonByText(el, t("automation.review.reject"))!.disabled).toBe(false);
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(false);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  });

  it("승인 직후 조회에서 부분 입력이 확인되면 Enter 전송 실패를 알리고 되돌리기를 제공한다", async () => {
    const client = fakeClient({ rules: [pendingRule()], history: [] });
    const el = await render(client);
    const approved = pendingRule();
    Object.assign(approved.targets[0], {
      phase: "watching", reason_code: "approved", review_status: "approved", in_flight: true,
    });
    const partial = pendingRule();
    Object.assign(partial.targets[0], {
      reason_code: "left-unsent", review_status: "partial", review_id: "partial-2",
    });
    client.automationUpdate.mockResolvedValueOnce(approved);
    client.automationList.mockResolvedValue({ rules: [partial], history: [] });
    await click(buttonByText(el, t("automation.review.approve")));

    expect(el.querySelector("[data-partial-recovery] code")?.textContent).toBe("run the tests");
    expect(buttonByText(el, t("automation.recovery.undo"))?.disabled).toBe(false);
    expect(buttonByText(el, t("automation.review.approve"))).toBeUndefined();
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.reason.left-unsent"));
  });

  it("AI 입력을 승인하면 그 대상만 승인하고 상태와 실행 횟수를 보인다", async () => {
    const list = { rules: [pendingRule()], history: [] };
    const client = fakeClient(list);
    client.automationUpdate.mockImplementation(async (_params: AutomationUpdateParams) => {
      const updated = pendingRule();
      updated.targets[0] = {
        ...updated.targets[0],
        phase: "watching",
        reason_code: "approved",
        review_status: "approved",
        fires: 1,
      };
      list.rules = [updated];
      return updated;
    });
    const el = await render(client);
    expect(el.textContent).toContain(t("automation.review.pending"));
    expect(el.textContent).toContain("run the tests");
    expect(el.textContent).toContain(t("automation.list.fires", { n: 0 }));

    const approve = buttonByText(el, t("automation.review.approve"))!;
    expect(linkedDescriptions(approve)).toEqual(["run the tests", t("automation.review.approveHint")]);
    approve.focus();
    await click(approve);
    expect(document.activeElement).toBe(el.querySelector(".automation-phase"));
    expect(client.automationUpdate).toHaveBeenCalledWith({
      rule_id: "r-1", action: "approve", session_id: "sess-a", review_id: "proposal-1",
    });
    expect(el.textContent).toContain(t("automation.review.approved"));
    expect(el.textContent).toContain(t("automation.list.fires", { n: 1 }));
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.review.approvedToast"));
  });

  it("위험한 제안의 확인은 한 번만 유효하고 새 ID·문구·Enter 설정에 이어지지 않는다", async () => {
    const pending = pendingRule();
    pending.targets[0].pending_text = "git push origin main";
    const client = fakeClient({ rules: [pending], history: [] });
    const el = await render(client);
    const checkbox = () => el.querySelector<HTMLInputElement>(".automation-review-warning input")!;
    const approve = () => el.querySelector<HTMLButtonElement>(".automation-target button.primary")!;
    for (const change of ["id", "text", "submit"]) {
      expect(approve().disabled).toBe(true);
      expect(buttonByText(el, t("automation.review.reject"))!.disabled).toBe(false);
      await click(checkbox());
      expect(approve().disabled).toBe(false);
      const next = structuredClone(useAutomationStore.getState().rules[0]);
      if (change === "id") next.targets[0].review_id = "proposal-2";
      if (change === "text") next.targets[0].pending_text = "git push origin topic";
      if (change === "submit") next.spec.submit = false;
      act(() => useAutomationStore.setState({ rules: [next] }));
    }
    expect(approve().disabled).toBe(true);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("같은 제안도 위험 판정이 달라지면 기존 확인으로 전송하지 않고 새 판정을 확인해야 한다", async () => {
    const pending = pendingRule();
    const target = pending.targets[0];
    target.pending_text = "git push origin main";
    target.config_version = 1;
    target.safety = { risk: "high", action: "approve", reason: "high_risk", confidence: 85, min_confidence: 80, successes: 4 };
    const client = fakeClient({ rules: [pending], history: [] });
    const el = await render(client);
    const checkbox = () => el.querySelector<HTMLInputElement>(".automation-review-warning input")!;
    const approve = () => buttonByText(el, t("automation.review.approve"))!;
    const refresh = () => act(() => useAutomationStore.setState({ rules: [structuredClone(pending)] }));
    for (const change of ["required", "confidence", "threshold", "version", "duplicate"]) {
      await click(checkbox());
      const previous = approve();
      previous.focus();
      refresh();
      expect(checkbox().checked).toBe(true);
      expect(approve()).toBe(previous);
      expect(previous.disabled).toBe(false);
      if (change === "required") target.risk_confirmation_required = true;
      if (change === "confidence") target.safety.confidence = 72;
      if (change === "threshold") target.safety.min_confidence = 90;
      if (change === "version") target.config_version = 2;
      if (change === "duplicate") target.duplicate_proposal = true;
      refresh();
      expect(document.activeElement).toBe(el.querySelector(".automation-review-text"));
      expect(checkbox().checked).toBe(false);
      expect(approve().disabled).toBe(true);
      await click(approve());
      expect(client.automationUpdate).not.toHaveBeenCalled();
    }
    await click(checkbox());
    await click(approve());
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).toHaveBeenCalledWith(expect.objectContaining({
      action: "approve", review_id: "proposal-1", risk_confirmed: true,
    }));
  });

  it("같은 검토 ID에서 정책 버전이 바뀌면 기존 검증만 폐기하고 줄별 Undo와 Enter 선택을 보존한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    decide(first, "edit");
    const edit = fields.querySelector("textarea")!;
    setValue(edit, "revised");
    decide(second, "reject");
    const mode = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await click(mode);
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    await click(preview);
    apply.focus();
    const next = structuredClone(useAutomationStore.getState().rules[0]);
    act(() => useAutomationStore.setState({ rules: [structuredClone(next)] }));
    expect(apply.disabled).toBe(false);
    expect(document.activeElement).toBe(apply);
    next.targets[0].config_version = 2;
    act(() => useAutomationStore.setState({ rules: [next] }));
    expect(document.activeElement).toBe(preview);
    expect(linkedDescriptions(preview)).toContain(t("automation.fields.policyChanged"));
    expect(fields.querySelector("pre")).toBeNull();
    expect([...fields.querySelectorAll(".automation-field-diff del")].map(node => node.textContent)).toEqual(["first", "second"]);
    expect(fields.querySelector(".automation-field-diff ins")?.textContent).toBe("revised");
    expect(apply.disabled).toBe(true);
    await click(apply);
    expect(client.automationFields.mock.calls.every(([req]) => req.action === "preview")).toBe(true);
    expect(edit.value).toBe("revised");
    expect(mode.checked).toBe(false);
    await click(buttonByText(fields, t("automation.fields.undoLine", { n: 2 })));
    expect(second.value).toBe("accept");
    await click(preview);
    expect(fields.querySelector("pre")?.textContent).toBe("revised\nsecond");
    expect(apply.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("위험 확인 요건 변경 전의 늦은 검증 결과는 새 검토 결과를 덮어쓰지 않는다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    const fields = el.querySelector<HTMLElement>(".automation-fields")!;
    const [first, second] = fields.querySelectorAll("select");
    const preview = buttonByText(fields, t("automation.fields.preview"))!;
    const apply = buttonByText(fields, t("automation.fields.apply"))!;
    decide(first, "reject");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send = client.automationFields.getMockImplementation()!;
    client.automationFields.mockImplementationOnce(async request => {
      const old = await send(request);
      await gate;
      return old;
    });
    await click(preview);
    const next = structuredClone(useAutomationStore.getState().rules[0]);
    next.targets[0].risk_confirmation_required = true;
    act(() => useAutomationStore.setState({ rules: [next] }));
    expect(first.disabled).toBe(false);
    expect(apply.disabled).toBe(true);
    expect(linkedDescriptions(preview)).toContain(t("automation.fields.policyChanged"));
    decide(second, "edit");
    setValue(fields.querySelector("textarea"), "new choice");
    await click(preview);
    await act(async () => { release(); });
    expect(fields.querySelector("pre")?.textContent).toBe("new choice");
    expect(linkedDescriptions(apply)).toContain(t("automation.fields.confirm"));
    expect(apply.disabled).toBe(false);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it("위험 판정이 바뀌어도 진행 중인 줄별 수정은 유지한다", async () => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "edit");
    const edit = el.querySelector<HTMLTextAreaElement>(".automation-fields textarea")!;
    setValue(edit, "revised");
    edit.focus();
    const next = structuredClone(useAutomationStore.getState().rules[0]);
    next.targets[0].risk_confirmation_required = true;
    act(() => useAutomationStore.setState({ rules: [next] }));
    expect(document.activeElement).toBe(edit);
    expect(edit.value).toBe("revised");
    await click(buttonByText(el, t("automation.fields.close")));
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(true);
    expect(client.automationUpdate).not.toHaveBeenCalled();
  });

  it.each([true, false])("다른 창의 승인 후 부분 입력이 남으면 미적용 줄을 복구한다 (승인 중 조회 %s)", async sawApproval => {
    const client = fieldClient("original");
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "edit");
    setValue(el.querySelector(".automation-fields textarea"), "local edit");
    client.automationFields.mockClear(); // 편집기를 열 때의 자동 미리보기 이후 요청만 확인한다.
    const approved = pendingRule();
    approved.targets = [{
      session_id: "sess-a", phase: "watching", fires: 0, reason_code: "approved",
      review_status: "approved", in_flight: true,
    }];
    if (sawApproval) act(() => useAutomationStore.setState({ rules: [approved] }));
    const partial = pendingRule();
    Object.assign(partial.targets[0], {
      pending_text: "original", review_id: "partial-2", review_status: "partial", reason_code: "left-unsent",
    });
    act(() => useAutomationStore.setState({ rules: [partial] }));
    expect(el.querySelector("[data-partial-recovery] code")?.textContent).toBe("original");
    const recovered = el.querySelector<HTMLTextAreaElement>(".automation-fields textarea[readonly]");
    expect(recovered?.value).toBe("local edit");
    expect(buttonByText(el, t("automation.review.approve"))).toBeUndefined();
    expect(buttonByText(el, t("automation.fields.apply"))).toBeUndefined();
    expect(client.automationUpdate).not.toHaveBeenCalled();

    const undone = structuredClone(partial);
    Object.assign(undone.targets[0], { phase: "watching", reason_code: "undone", review_status: "undone" });
    client.automationUpdate.mockResolvedValueOnce(undone);
    client.automationList.mockResolvedValue({ rules: [undone], history: [] });
    await click(buttonByText(el, t("automation.recovery.undo")));
    expect(client.automationUpdate.mock.calls).toEqual([[
      { rule_id: "r-1", session_id: "sess-a", action: "undo", review_id: "partial-2" },
    ]]);
    expect(el.querySelector<HTMLTextAreaElement>(".automation-fields textarea[readonly]")?.value).toBe("local edit");
    expect(client.automationFields).not.toHaveBeenCalled();
    const next = pendingRule();
    next.targets[0].review_id = "proposal-3";
    act(() => useAutomationStore.setState({ rules: [next] }));
    expect(el.querySelector<HTMLTextAreaElement>(".automation-fields textarea[readonly]")?.value).toBe("local edit");
    expect(buttonByText(el, t("automation.review.approve"))!.disabled).toBe(true);
  });

  it("여러 줄 부분 입력은 Ctrl-U로 지우거나 다시 승인할 수 없다", async () => {
    const pending = pendingRule();
    Object.assign(pending.targets[0], { reason_code: "left-unsent", review_status: "partial", pending_text: "first\nsecond" });
    const el = await render(fakeClient({ rules: [pending], history: [
      { rule_id: "r-1", session_id: "sess-a", at_ms: 10, change: "failed", reason_code: "submit-timeout" },
    ] }));
    expect(el.textContent).toContain(t("automation.reason.submit-timeout"));
    expect(el.textContent).toContain(t("automation.recovery.multiline"));
    expect(buttonByText(el, t("automation.recovery.undo"))).toBeUndefined();
    expect(buttonByText(el, t("automation.review.approve"))).toBeUndefined();
  });

  it("검토 ID가 없는 구 데몬에서는 대상을 확인할 수 없는 승인·거절을 막는다", async () => {
    const pending = pendingRule();
    delete pending.targets[0].review_id;
    const el = await render(fakeClient({ rules: [pending], history: [] }));
    expect(el.textContent).toContain(t("automation.review.unavailable"));
    expect(buttonByText(el, t("automation.review.approve"))).toBeUndefined();
    expect(buttonByText(el, t("automation.review.reject"))).toBeUndefined();
  });

  it.each([true, false])("거절 사유 선택은 결정 전으로 표시하고 화면에 남은 사유만 전송한다 (표시 %s)", async visible => {
    const client = fieldClient();
    const el = await render(client);
    await click(buttonByText(el, t("automation.fields.open")));
    decide(el.querySelector<HTMLSelectElement>(".automation-fields select")!, "reject");
    await click(buttonByText(el, t("automation.fields.close")));
    const recover = () => buttonByText(el, t("automation.fields.undoCancel"))!;
    const pending = structuredClone(useAutomationStore.getState().rules[0]);
    pending.targets[0].duplicate_proposal = false;
    act(() => useAutomationStore.setState({ rules: [pending] }));
    const approve = () => buttonByText(el, t("automation.review.approve"))!;
    const reject = () => buttonByText(el, t("automation.review.reject"))!;
    const badge = () => el.querySelector(".automation-review-status")!.textContent;
    const reason = el.querySelector<HTMLSelectElement>(".automation-feedback select")!;
    act(() => {
      reason.value = "wrong_context";
      reason.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(badge()).toBe(t("automation.review.reasonSelected"));
    expect(approve().disabled).toBe(true);
    expect(recover().disabled).toBe(true);
    expect(reject().disabled).toBe(false);
    for (const control of [approve(), reject()]) {
      expect(linkedDescriptions(control).join(" ")).toContain(t("automation.feedback.wrong_context"));
    }
    expect(client.automationUpdate).not.toHaveBeenCalled();
    if (!visible) {
      const next = structuredClone(pending);
      delete next.targets[0].duplicate_proposal;
      act(() => useAutomationStore.setState({ rules: [next] }));
      expect(reason.isConnected).toBe(false);
      expect(badge()).toBe(t("automation.review.pending"));
      expect(approve().disabled).toBe(false);
      expect(recover().disabled).toBe(false);
      expect(linkedDescriptions(reject()).join(" ")).not.toContain(t("automation.feedback.wrong_context"));
      act(() => useAutomationStore.setState({ rules: [pending] }));
      expect(el.querySelector<HTMLSelectElement>(".automation-feedback select")!.value).toBe("");
    }
    const rejected = pendingRule();
    rejected.targets[0] = { session_id: "sess-a", phase: "watching", fires: 0, review_status: "rejected" };
    client.automationUpdate.mockResolvedValueOnce(rejected);
    client.automationList.mockResolvedValueOnce({ rules: [rejected], history: [] });
    await click(reject());
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(client.automationUpdate).toHaveBeenCalledWith({
      rule_id: "r-1", session_id: "sess-a", review_id: "proposal-1", action: "reject",
      ...(visible ? { feedback: "wrong_context" } : {}),
    });
    expect(badge()).toBe(t("automation.review.rejected"));
  });

  it("AI 입력을 거절하면 전송 횟수를 늘리지 않고 거절 상태를 보인다", async () => {
    const list = { rules: [pendingRule()], history: [] };
    const client = fakeClient(list);
    client.automationUpdate.mockImplementation(async (_params: AutomationUpdateParams) => {
      const updated = pendingRule();
      updated.targets[0] = {
        ...updated.targets[0],
        phase: "watching",
        reason_code: "rejected",
        review_status: "rejected",
        pending_text: null,
      };
      list.rules = [updated];
      return updated;
    });
    const el = await render(client);
    await click(buttonByText(el, t("automation.review.reject")));
    expect(client.automationUpdate).toHaveBeenCalledWith({
      rule_id: "r-1", action: "reject", session_id: "sess-a", review_id: "proposal-1",
    });
    expect(el.textContent).toContain(t("automation.review.rejected"));
    expect(el.textContent).toContain(t("automation.list.fires", { n: 0 }));
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.review.rejectedToast"));
  });

  it("비밀번호·미전송 줄은 승인 버튼 없이 보류하고, 해제를 기록에서 보인다", async () => {
    const protectedRule = rule({
      spec: { ...rule().spec, protected: true },
      targets: [
        { session_id: "sess-a", phase: "held", fires: 0, reason_code: "secret-prompt" },
        { session_id: "sess-b", phase: "held", fires: 0, reason_code: "unsent-input" },
      ],
    });
    const list = {
      rules: [protectedRule],
      history: [{
        rule_id: "r-1", change: "updated" as const, session_id: "sess-a", reason_code: "released", at_ms: 10,
      }],
    };
    const el = await render(fakeClient(list));
    expect(el.textContent).toContain(t("automation.protection.on"));
    expect(el.textContent).toContain(t("automation.reason.secret-prompt"));
    expect(el.textContent).toContain(t("automation.reason.unsent-input"));
    expect(buttonByText(el, t("automation.review.approve"))).toBeUndefined();
    await openHistory(el);
    expect(el.textContent).toContain(t("automation.reason.released"));
  });
});

describe("자동 입력 화면은 터미널을 확인하러 떠나도 이어서 일한다", () => {
  const draftRule = () => ({
    ...rule({ status: "paused", targets: [
      { session_id: "sess-a", phase: "paused", fires: 0, reason_code: "cli-draft", draft_id: "draft-1", draft_preview: "run the tests" },
    ] }),
    spec: { ...rule().spec, text: "", writer: { goal: "테스트 실행" } },
    rule_revision: "7",
  });
  const handoff = {
    registry: { get: () => ({ terminal: { buffer: { active: {
      baseY: 2, cursorY: 1, getLine: () => ({ translateToString: () => "line" }),
    } } } }) },
  } as unknown as HandoffController;
  const sideSearch = (el: HTMLElement) =>
    el.querySelector<HTMLElement>(".automation-side")!.querySelector<HTMLInputElement>('input[type="search"]')!;
  const titles = (el: HTMLElement) => Array.from(el.querySelectorAll(".automation-rule-title"), node => node.textContent);

  it("규칙 검색어는 화면을 떠나도 유지된다", async () => {
    const first = rule();
    const second = rule({ rule_id: "r-2", spec: { ...first.spec, name: "Watch", text: "build" } });
    const client = fakeClient({ rules: [first, second], history: [] });
    const el = await render(client);
    setValue(sideSearch(el), "build");
    expect(titles(el)).toEqual(["Watch"]);
    leave();
    const back = await render(client);
    expect(sideSearch(back).value).toBe("build");
    expect(titles(back)).toEqual(["Watch"]);
  });

  it("규칙 목록 검색은 대상 터미널 이름으로도 찾는다", async () => {
    const first = rule();
    const second = rule({ rule_id: "r-2", spec: { ...first.spec, name: "Watch" }, targets: [
      { session_id: "sess-b", phase: "held", fires: 0, reason_code: "approval-pending" },
    ] });
    const client = fakeClient({ rules: [first, second], history: [] });
    const el = await render(client);
    const names = Array.from(el.querySelectorAll(".automation-target-name"), node => node.textContent!.trim());
    expect(names).toEqual(["claude", "zsh-b"]);
    setValue(sideSearch(el), names[0]);
    expect(titles(el)).toEqual(["nudge"]);
    setValue(sideSearch(el), names[1]);
    expect(titles(el)).toEqual(["Watch"]);
  });

  it("초안이 준비되면 승인 대기가 없어도 초안 수를 보여 주고 누르면 그 터미널로 간다", async () => {
    const client = fakeClient({ rules: [draftRule()], history: [] });
    const el = await render(client);
    expect(buttonByText(el, t("automation.review.jump", { n: 0 }))).toBeUndefined();
    const jump = buttonByText(el, t("automation.review.draftJump", { n: 1 }));
    expect(jump, "초안 준비됨 점프 단추").toBeTruthy();
    const search = sideSearch(el);
    setValue(search, "없는 규칙");
    expect(el.querySelector("[data-draft-ready]")).toBeNull();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    await click(jump);
    act(() => frames.splice(0).forEach((callback) => callback(16)));
    expect(search.value).toBe("");
    const row = el.querySelector("[data-draft-ready]");
    expect(row, "초안이 준비된 대상 행").not.toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it("열려 있던 초안 검토는 편집 내용까지 유지한 채 돌아오면 다시 열린다", async () => {
    const client = fakeClient({ rules: [draftRule()], history: [] });
    const el = await render(client, handoff);
    await click(buttonByText(el, "초안 검토로"));
    const dialog = el.querySelector("dialog.automation-draft-review");
    expect(dialog, "초안 검토 대화상자").not.toBeNull();
    setValue(dialog!.querySelector("textarea"), "run the linter");
    leave();
    const back = await render(client, handoff);
    const reopened = back.querySelector("dialog.automation-draft-review");
    expect(reopened, "돌아오면 다시 열린 초안 검토").not.toBeNull();
    expect(reopened!.querySelector("textarea")!.value).toBe("run the linter");
  });

  it.each(["접수", "거절"])("재생성 대기 중 상태 안내로 이동한 뒤에도 마지막 범위 편집을 재진입까지 유지한다 (%s)", async outcome => {
    const first = draftRule();
    const stale = { ...first, targets: [{ ...first.targets[0], draft_stale: true }] };
    const client = fakeClient({ rules: [stale], history: [] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => {
      await gate;
      if (outcome === "거절") throw { code: "REVISION_CONFLICT" };
      return first;
    }).mockResolvedValueOnce(first);
    const el = await render(client, handoff);
    await click(buttonByText(el, "초안 검토로"));
    const dialog = el.querySelector<HTMLElement>("dialog.automation-draft-review")!;
    await click(buttonByText(dialog, "새 초안 요청"));
    const editor = dialog.querySelector("textarea")!;
    editor.focus();
    setValue(editor, "요청 후 편집");
    // 범위 편집의 select 이벤트가 오기 전에 상태 안내로 이동한다.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "마지막 편집");
    const status = dialog.querySelector<HTMLElement>('[role="status"]')!;
    act(() => status.focus());
    expect(document.activeElement).toBe(status);
    await act(async () => { release(); });
    expect(editor.value).toBe("마지막 편집");
    if (outcome === "거절") {
      expect(status.textContent).toContain("새 초안을 요청할 수 없습니다");
      await click(buttonByText(dialog, "새 초안 요청"));
    }
    expect(editor.value).toBe("마지막 편집");
    expect(dialog.textContent).toContain("새 초안을 요청했습니다");
    leave();
    const back = await render(client, handoff);
    expect(back.querySelector<HTMLTextAreaElement>("dialog.automation-draft-review textarea")?.value).toBe("마지막 편집");
    expect(client.automationUpdate.mock.calls.map(([params]) => params.action)).toEqual(
      outcome === "거절" ? ["regenerate", "regenerate"] : ["regenerate"]);
  });

  it.each(["접수", "거절"])("새 초안 요청 중 화면을 떠났다 돌아와도 중복 없이 최신 편집을 유지한다 (%s)", async outcome => {
    const first = draftRule();
    const stale = { ...first, targets: [{ ...first.targets[0], draft_stale: true }] };
    const client = fakeClient({ rules: [stale], history: [] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate.mockImplementationOnce(async () => {
      await gate;
      if (outcome === "거절") throw { code: "REVISION_CONFLICT", details: { reason_code: "other-writer" } };
      return first;
    });
    const el = await render(client, handoff);
    await click(buttonByText(el, "초안 검토로"));
    const request = buttonByText(el, "새 초안 요청")!;
    act(() => { request.click(); request.click(); });
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    setValue(el.querySelector("dialog.automation-draft-review textarea"), "요청 후 편집");
    leave();
    const back = await render(client, handoff);
    const dialog = back.querySelector<HTMLElement>("dialog.automation-draft-review")!;
    const editor = dialog.querySelector("textarea")!;
    expect(editor.value).toBe("요청 후 편집");
    act(() => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      buttonByText(dialog, "새 초안 요청")?.click();
    });
    expect(dialog.isConnected).toBe(true);
    expect(client.automationUpdate).toHaveBeenCalledTimes(1);
    expect(dialog.textContent).toContain("새 초안을 요청하는 중");
    setValue(editor, "돌아온 뒤 편집");
    await act(async () => { release(); });
    expect(editor.value).toBe("돌아온 뒤 편집");
    expect(client.automationUpdate.mock.calls.map(([params]) => params.action)).toEqual(["regenerate"]);
    if (outcome === "거절") {
      await click(buttonByText(dialog, "새 초안 요청"));
      expect(client.automationUpdate.mock.calls.map(([params]) => params.action)).toEqual(["regenerate", "regenerate"]);
    } else {
      expect(dialog.textContent).toContain("새 초안을 요청했습니다");
      expect(buttonByText(dialog, "새 초안 요청")).toBeUndefined();
    }
  });

  it.each(["성공", "실패"])("이전 연결의 새 초안 요청이 늦게 %s해도 새 연결에서 먼저 받은 초안을 유지한다", async outcome => {
    const first = draftRule();
    const stale = { ...first, targets: [{ ...first.targets[0], draft_stale: true }] };
    const previous = fakeClient({ rules: [stale], history: [] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    previous.automationUpdate.mockImplementationOnce(async () => {
      await gate;
      if (outcome === "실패") throw new Error("offline");
      return first;
    });
    const el = await render(previous, handoff);
    await click(buttonByText(el, "초안 검토로"));
    await click(buttonByText(el, "새 초안 요청"));
    expect(previous.automationUpdate).toHaveBeenCalledWith(expect.objectContaining({ action: "regenerate", draft_id: "draft-1" }));
    const reads = previous.automationList.mock.calls.length;
    leave();

    const second = { ...stale, targets: [{ ...stale.targets[0], draft_id: "draft-2", draft_preview: "새 연결 초안" }] };
    const latest = { ...first, targets: [{ ...first.targets[0], draft_id: "draft-3", draft_preview: "최신 결과" }] };
    const current = fakeClient({ rules: [second], history: [] });
    const back = await render(current, handoff);
    const dialog = () => back.querySelector<HTMLElement>("dialog.automation-draft-review")!;
    await click(buttonByText(dialog(), "닫기"));
    await click(buttonByText(back, "초안 검토로"));
    current.automationList.mockResolvedValue({ rules: [latest], history: [] });
    await click(buttonByText(dialog(), "새 초안 요청"));
    expect(current.automationUpdate).toHaveBeenCalledWith(expect.objectContaining({ action: "regenerate", draft_id: "draft-2" }));
    const target = () => useAutomationStore.getState().rules[0].targets[0];
    expect(target().draft_id).toBe("draft-3");

    await act(async () => { release(); });
    expect(target()).toMatchObject({ draft_id: "draft-3", draft_preview: "최신 결과" });
    expect(previous.automationList).toHaveBeenCalledTimes(reads);
    await click(buttonByText(dialog(), "닫기"));
    await click(buttonByText(back, "초안 검토로"));
    expect(dialog().querySelector("textarea")!.value).toBe("최신 결과");
  });

  it("다른 세션의 새 초안으로 전환하면 이전 편집 대신 새 초안을 즉시 적용한다", async () => {
    const first = draftRule();
    const second = {
      ...first,
      targets: [{ ...first.targets[0], session_id: "sess-b", draft_id: "draft-2", draft_preview: "새 제안" }],
    };
    const client = fakeClient({ rules: [first], history: [] });
    const el = await render(client, handoff);
    await click(buttonByText(el, "초안 검토로"));
    setValue(el.querySelector("dialog.automation-draft-review textarea"), "오래된 제안");
    act(() => useAutomationStore.setState({
      rules: [second],
      openDraft: {
        rule_id: second.rule_id, session_id: "sess-b", expected_rule_revision: "7",
        draft_id: "draft-2", original: "새 제안", line: "line", output: 0,
      },
    }));
    const editor = el.querySelector<HTMLTextAreaElement>("dialog.automation-draft-review textarea")!;
    expect(editor.value).toBe("새 제안");
    setValue(editor, "새 세션에서 수정");
    await click(buttonByText(el, "입력줄에 적용"));
    expect(client.automationUpdate).toHaveBeenCalledWith({
      rule_id: second.rule_id, session_id: "sess-b", expected_rule_revision: "7",
      draft_id: "draft-2", action: "apply_draft", draft_text: "새 세션에서 수정",
    });
  });

  it("전환 전 적용 요청이 늦게 끝나도 새 세션의 제안만 이어서 적용한다", async () => {
    const first = draftRule();
    const second = {
      ...first,
      rule_id: "r-2",
      targets: [{ ...first.targets[0], session_id: "sess-b", draft_id: "draft-2", draft_preview: "새 제안" }],
    };
    const client = fakeClient({ rules: [first, second], history: [] });
    const update = client.automationUpdate.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate = vi.fn(async params => {
      if (params.action === "apply_draft" && params.draft_id === "draft-1") await gate;
      return update(params);
    });
    const el = await render(client, handoff);
    await click(buttonByText(el, "초안 검토로"));
    setValue(el.querySelector("dialog.automation-draft-review textarea"), "전환 전 제안");
    await click(buttonByText(el, "입력줄에 적용"));
    act(() => useAutomationStore.setState({
      openDraft: {
        rule_id: second.rule_id, session_id: "sess-b", expected_rule_revision: "7",
        draft_id: "draft-2", original: "새 제안", line: "line", output: 0,
      },
    }));
    release();
    await flush();
    const editor = el.querySelector<HTMLTextAreaElement>("dialog.automation-draft-review textarea")!;
    expect(editor.value).toBe("새 제안");
    setValue(editor, "새 세션에서 수정");
    await click(buttonByText(el, "입력줄에 적용"));
    expect(client.automationUpdate).toHaveBeenLastCalledWith({
      rule_id: second.rule_id, session_id: "sess-b", expected_rule_revision: "7",
      draft_id: "draft-2", action: "apply_draft", draft_text: "새 세션에서 수정",
    });
  });

  it("새 규칙 폼의 터미널 검색어도 화면을 떠나도 유지된다", async () => {
    const client = fakeClient({ rules: [rule()], history: [] });
    const el = await render(client);
    const search = el.querySelector<HTMLInputElement>('.automation-form input[type="search"]')!;
    expect(search, "터미널 검색 입력").toBeTruthy();
    setValue(search, "claude");
    expect(useAutomationStore.getState().terminalQuery).toBe("claude");
    leave();
    const back = await render(client);
    expect(back.querySelector<HTMLInputElement>('.automation-form input[type="search"]')!.value).toBe("claude");
  });

  it("목록 스크롤 위치는 화면을 떠나도 유지된다", async () => {
    // happy-dom은 레이아웃을 계산하지 않아 .automation-side가 스크롤되지 않는다 — 실제 화면처럼 높이를 준다.
    const saved = [Element.prototype, HTMLElement.prototype].map(proto => ({
      proto,
      height: Object.getOwnPropertyDescriptor(proto, "scrollHeight"),
      viewport: Object.getOwnPropertyDescriptor(proto, "clientHeight"),
    }));
    for (const { proto } of saved) {
      Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => 2000 });
      Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 400 });
    }
    try {
      const client = fakeClient({ rules: [rule(), rule({ rule_id: "r-2", spec: { ...rule().spec, name: "Watch" } })], history: [] });
      const el = await render(client);
      el.querySelector<HTMLElement>(".automation-side")!.scrollTop = 320;
      leave();
      expect(useAutomationStore.getState().listScrollTop).toBe(320);
      const back = await render(client);
      expect(back.querySelector<HTMLElement>(".automation-side")!.scrollTop).toBe(320);
    } finally {
      for (const { proto, height, viewport } of saved) {
        if (height) Object.defineProperty(proto, "scrollHeight", height); else Reflect.deleteProperty(proto, "scrollHeight");
        if (viewport) Object.defineProperty(proto, "clientHeight", viewport); else Reflect.deleteProperty(proto, "clientHeight");
      }
    }
  });
});
