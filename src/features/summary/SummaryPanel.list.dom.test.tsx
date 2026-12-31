import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { SummaryListResult } from "../../generated/SummaryListResult";
import { t } from "../../i18n";
import type { HostClientManager } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { SummaryPanel } from "./SummaryPanel";
import { useDraftStore } from "./draftStore";
import { useSummaryStore } from "./summaryStore";

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useSummaryStore.getState().reset();
  useSummaryStore.getState().open("local");
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useSummaryStore.getState().reset();
  vi.unstubAllGlobals();
});

async function render(sessions: string[], summaryList: () => Promise<SummaryListResult>) {
  return renderWorkloads(sessions.map(id => ({ session_id: id, title: id })), summaryList);
}

async function renderWorkloads(workloads: { session_id: string; title: string }[], summaryList: () => Promise<SummaryListResult>) {
  const client = {
    systemSnapshot: vi.fn(async () => ({ workloads })),
    summaryConfigGet: vi.fn(async () => ({ enabled: true, interval_min: 5, max_calls_per_hour: 10 })),
    summaryList,
  };
  const hosts: never[] = [];
  const manager = { get: () => client, hosts: () => hosts, has: () => true, subscribe: () => () => undefined } as unknown as HostClientManager;
  await act(async () => root.render(
    <ControllerContext.Provider value={{} as SessionController}><SummaryPanel manager={manager} /></ControllerContext.Provider>,
  ));
  return client;
}

it.each([
  { repeat: true }, { shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }, { handled: true },
])("요약 사이드바에서 %j Esc는 초점을 유지하고 일반 Esc로 닫는다", async options => {
  await render([], async () => ({ items: [] }));
  const close = container.querySelector<HTMLButtonElement>(".summary-panel header button")!;
  close.focus();
  const escape = (init: KeyboardEventInit = {}) =>
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
  const handled = "handled" in options;
  if (handled) close.addEventListener("keydown", event => event.preventDefault(), { once: true });
  const event = escape(handled ? {} : options);
  act(() => { close.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(handled);
  expect(useSummaryStore.getState().openHostId).toBe("local");
  expect(document.activeElement).toBe(close);
  act(() => { close.dispatchEvent(escape()); });
  expect(container.querySelector(".summary-panel")).toBeNull();
});

it("세션 1,000개의 임시 행을 그리기 전에 요약 조회를 시작한다", async () => {
  const sessions = Array.from({ length: 1000 }, (_, i) => `session-${i}`);
  let rowsAtRequest = -1;
  const client = await render(sessions, async () => {
    rowsAtRequest = container.querySelectorAll(".summary-item").length;
    return { items: sessions.map(session_id => ({
      session_id, enabled: true, status: "working" as const, summary: session_id,
      needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false,
    })) };
  });
  expect(rowsAtRequest).toBe(0);
  expect(client.systemSnapshot).toHaveBeenCalledOnce();
  expect(container.querySelectorAll(".summary-item")).toHaveLength(1000);
  expect(container.querySelector(".summary-item:last-child .summary-text")?.textContent).toBe("session-999");
});

it("자동 요약 설정만 바꾸면 1,000개 세션 목록을 다시 순회하지 않는다", async () => {
  let reads = 0;
  const workloads = Array.from({ length: 1000 }, (_, index) => ({
    title: `shell-${index}`,
    get session_id() {
      reads += 1;
      return this.title;
    },
  }));
  await renderWorkloads(workloads, async () => ({ items: [] }));
  expect(container.querySelectorAll(".summary-item")).toHaveLength(1000);
  const toggle = container.querySelector<HTMLInputElement>('.summary-config input[type="checkbox"]')!;
  expect(toggle.checked).toBe(true);
  reads = 0;
  await act(async () => toggle.click());
  expect(toggle.checked).toBe(false);
  expect(reads).toBe(0);
});

it("스크린 리더에서 터미널별 요약 체크박스를 제목으로 구분할 수 있다", async () => {
  await render(["frontend", "backend"], async () => ({ items: [] }));
  for (const title of ["frontend", "backend"]) {
    const checkbox = container.querySelector<HTMLInputElement>(`[data-session-id="${title}"] input[type="checkbox"]`)!;
    const name = checkbox.getAttribute("aria-label") ?? checkbox.closest("label")?.textContent;
    expect(name).toContain(t("summary.enableTerminal"));
    expect(name).toContain(title);
  }
});

it("닫은 패널의 초기 요약 응답이 같은 호스트로 다시 연 패널의 제안을 덮지 않는다", async () => {
  const record = {
    session_id: "shell", enabled: true, status: "working" as const, summary: "current",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false, suggested_input: "echo current",
  };
  let finish!: (result: SummaryListResult) => void;
  const pending = new Promise<SummaryListResult>(resolve => { finish = resolve; });
  const summaryList = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ items: [record] });
  const store = useSummaryStore.getState();
  store.open("remote");
  await render(["shell"], summaryList);
  expect(summaryList).toHaveBeenCalledOnce();
  await act(async () => store.close());
  await act(async () => store.open("remote"));
  expect(summaryList).toHaveBeenCalledTimes(2);
  const suggestion = () => container.querySelector(".summary-item pre")?.textContent;
  expect(suggestion()).toBe("echo current");
  await act(async () => finish({ items: [{ ...record, source_seq: "9", suggested_input: "echo old" }] }));
  expect(suggestion()).toBe("echo current");
  expect(useSummaryStore.getState().records["remote:shell"]).toEqual(record);
});

it.each([
  ["summaryRunNow", { summary: { text: "unexpected" } }],
  ["summaryRunNow", { error: { message: "unexpected" } }],
  ["summarySet", { error: false }],
  ["summarySet", { enabled: "false" }],
  ["summaryRunNow", { enabled: undefined }],
  ["summaryRunNow", { stale: undefined }], ["summaryRunNow", { stale: "false" }],
  ["summarySet", { stale: undefined }], ["summarySet", { stale: "false" }],
  ["summarySet", { source_seq: "9223372036854775808" }],
  ["summarySet", { source_seq: 2 }],
  ["summarySet", { updated_at_ms: Number.MAX_SAFE_INTEGER }],
] as const)("출처가 잘못된 직접 응답은 검토 중인 경고와 제안을 유지한다 (%s, %o)", async (method, invalid) => {
  const current = {
    session_id: "shell", enabled: true, status: "working" as const, summary: "progress",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: true, suggested_input: "echo current",
  };
  const client = await render(["shell"], async () => ({ items: [current] }));
  const next = { ...current, enabled: method !== "summarySet", updated_at_ms: 2, stale: false, suggested_input: "echo new" };
  const request = vi.fn().mockResolvedValueOnce({ ...next, ...invalid }).mockResolvedValueOnce(next);
  Object.assign(client, { [method]: request });
  const control = method === "summarySet"
    ? container.querySelector<HTMLInputElement>(".summary-item input[type=checkbox]")!
    : [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.runNow"))!;
  await act(async () => control.click());
  expect(request).toHaveBeenCalledOnce();
  expect.soft(useSummaryStore.getState().records.shell).toEqual(current);
  expect.soft(container.querySelector(".summary-item pre")?.textContent).toBe(current.suggested_input);
  expect.soft(container.querySelector(".summary-item")?.textContent).toContain(t("summary.stale"));
  expect(container.querySelector("[role=alert]")?.textContent).toBe(t("summary.changed"));
  await act(async () => control.click());
  expect(request).toHaveBeenCalledTimes(2);
  // 재시도 응답은 새 제안을 담지만 이미 낡은 출력 순번은 그대로다.
  expect(useSummaryStore.getState().records.shell).toEqual({ ...next, stale: true });
  expect(container.querySelector(".summary-item")?.textContent).toContain(t("summary.stale"));
  expect(container.querySelector("[role=alert]")).toBeNull();
});

it("요약 설정 응답이 다른 세션이면 두 터미널의 설정과 제안을 보존하고 재시도를 허용한다", async () => {
  const first = {
    session_id: "frontend", enabled: true, status: "working" as const, summary: "progress",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false, suggested_input: "echo front",
  };
  const second = { ...first, session_id: "backend", suggested_input: "echo back" };
  const client = await render(["frontend", "backend"], async () => ({ items: [first, second] }));
  const summarySet = vi.fn()
    .mockResolvedValueOnce({ ...second, enabled: false, updated_at_ms: 2, suggested_input: "echo wrong" })
    .mockResolvedValueOnce({ ...first, enabled: false, updated_at_ms: 3 });
  Object.assign(client, { summarySet });
  const checkbox = (id: string) => container.querySelector<HTMLInputElement>(`[data-session-id="${id}"] input[type=checkbox]`)!;
  await act(async () => checkbox("frontend").click());
  expect(summarySet).toHaveBeenCalledWith("frontend", false);
  expect.soft(checkbox("frontend").checked).toBe(true);
  expect.soft(checkbox("backend").checked).toBe(true);
  expect.soft(useSummaryStore.getState().records).toMatchObject({ frontend: first, backend: second });
  expect(container.querySelector("[role=alert]")?.textContent).toBe(t("summary.changed"));
  await act(async () => checkbox("frontend").click());
  expect(summarySet).toHaveBeenCalledTimes(2);
  expect(checkbox("frontend").checked).toBe(false);
  expect(checkbox("backend").checked).toBe(true);
  expect(container.querySelector("[role=alert]")).toBeNull();
});

it("다시 연 요약 패널에서 이전 설정 응답이 현재 체크 상태와 제안을 덮지 않는다", async () => {
  const record = {
    session_id: "shell", enabled: true, status: "working" as const, summary: "progress",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false, suggested_input: "echo current",
  };
  const store = useSummaryStore.getState();
  store.open("remote");
  const client = await render(["shell"], async () => ({ items: [record] }));
  let finish!: () => void;
  const summarySet = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ...record, enabled: false, updated_at_ms: 2, suggested_input: "echo old" });
  })).mockResolvedValue({ ...record, enabled: false, updated_at_ms: 3 });
  Object.assign(client, { summarySet });
  const checkbox = () => container.querySelector<HTMLInputElement>(".summary-item input[type=checkbox]")!;
  await act(async () => checkbox().click());
  expect(summarySet).toHaveBeenCalledWith("shell", false);
  await act(async () => store.close());
  await act(async () => store.open("remote"));
  await act(async () => finish());
  expect.soft(checkbox().checked).toBe(true);
  expect.soft(container.querySelector(".summary-item pre")?.textContent).toBe("echo current");
  expect(useSummaryStore.getState().records["remote:shell"]).toEqual(record);
  await act(async () => checkbox().click());
  expect(summarySet).toHaveBeenCalledTimes(2);
  expect(checkbox().checked).toBe(false);
});

it.each(["클라이언트 교체", "같은 클라이언트 재등록"])("패널을 다시 열어 같은 호스트에 재연결하면 이전 연결의 생성 응답이 새 제안을 덮지 않는다 (%s)", async mode => {
  const record = {
    session_id: "shell", enabled: true, status: "working" as const, summary: "progress",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false, suggested_input: "echo current",
  };
  let finish!: (value: typeof record) => void;
  const pending = new Promise<typeof record>(resolve => { finish = resolve; });
  let registration = Symbol();
  let listed = record;
  const client = {
    systemSnapshot: async () => ({ workloads: [{ session_id: "shell", title: "shell" }] }),
    summaryList: async () => ({ items: [listed] }),
    summaryRunNow: vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ ...record, updated_at_ms: 3, suggested_input: "echo fresh" }),
  };
  let current = client;
  const hosts: never[] = [];
  const manager = { get: () => current, hosts: () => hosts, has: () => true, registrationToken: () => registration,
    subscribe: () => () => undefined } as unknown as HostClientManager;
  const store = useSummaryStore.getState();
  store.open("remote");
  await act(async () => root.render(
    <ControllerContext.Provider value={{} as SessionController}><SummaryPanel manager={manager} /></ControllerContext.Provider>,
  ));
  const run = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.runNow"))!;
  await act(async () => run.click());
  expect(client.summaryRunNow).toHaveBeenCalledTimes(1);
  await act(async () => store.close());
  listed = { ...record, updated_at_ms: 2, suggested_input: "echo new" };
  if (mode === "클라이언트 교체") current = { ...client };
  else registration = Symbol();
  await act(async () => store.open("remote"));
  const suggestion = () => container.querySelector(".summary-item pre")?.textContent;
  expect(suggestion()).toBe("echo new");
  const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.runNow"))!;
  await act(async () => retry.click());
  expect.soft(client.summaryRunNow).toHaveBeenCalledTimes(2);
  expect.soft(suggestion()).toBe("echo fresh");
  await act(async () => finish({ ...record, updated_at_ms: 4, suggested_input: "echo old" }));
  expect(suggestion()).toBe("echo fresh");
});

it.each(["suggested_input is invalid", "summary response is not valid JSON", "summary text is empty"])(
  "AI 응답 검증 실패 시 재시도를 안내하고 다시 요약해도 수정한 초안을 보존한다 (%s)", async error => {
    const record = {
      session_id: "shell", enabled: true, status: "working" as const, summary: "progress",
      needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false, suggested_input: "echo old",
    };
    useDraftStore.getState().set("local", "shell", "echo mine");
    onTestFinished(() => useDraftStore.getState().set("local", "shell", ""));
    const client = await render(["shell"], async () => ({ items: [record] }));
    const summaryRunNow = vi.fn()
      .mockResolvedValueOnce({ ...record, status: "error", error })
      .mockResolvedValueOnce({ ...record, updated_at_ms: 2, suggested_input: "echo new" });
    Object.assign(client, { summaryRunNow });
    const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent === label)!;
    await act(async () => button(t("summary.editDraft")).click());
    const run = button(t("summary.runNow"));
    await act(async () => run.click());
    expect(container.querySelector(".summary-item .summary-error")?.textContent).toContain(t("summary.runNow"));
    const editor = container.querySelector("textarea")!;
    expect(editor.value).toBe("echo mine");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "echo edited");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => run.click());
    expect(container.querySelector(".summary-item .summary-error")).toBeNull();
    expect(container.querySelector(".summary-item pre")?.textContent).toBe("echo new");
    expect(container.querySelector("textarea")?.value).toBe("echo edited");
  },
);

it("수동 요약을 요청한 터미널에만 빈 상태 대신 대기 안내를 표시하고 응답 후 제안을 보여 준다", async () => {
  const record = {
    session_id: "shell", enabled: true, status: "idle" as const, summary: "",
    needs_attention: false, source_seq: "0", updated_at_ms: 0, stale: false,
  };
  const client = await render(["shell", "other"], async () => ({ items: [record, { ...record, session_id: "other" }] }));
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const summaryRunNow = vi.fn(async () => {
    await pending;
    return { ...record, summary: "ready", updated_at_ms: 2, suggested_input: "echo ready" };
  });
  Object.assign(client, { summaryRunNow });
  const item = container.querySelector('[data-session-id="shell"]')!;
  const other = container.querySelector('[data-session-id="other"]')!;
  const run = item.querySelector("button")!;
  expect(item.textContent).toContain(t("summary.empty"));
  await act(async () => run.click());
  expect(run.getAttribute("aria-busy")).toBe("true");
  expect(run.disabled).toBe(true);
  expect(item.querySelector('[role="status"]')?.textContent).toBe(t("summary.generating", { target: "shell" }));
  expect(item.textContent).not.toContain(t("summary.empty"));
  expect(other.textContent).toContain(t("summary.empty"));
  expect(other.querySelector('[aria-busy="true"], [role="status"]')).toBeNull();
  await act(async () => finish());
  expect(item.querySelector('[role="status"]')).toBeNull();
  expect(run.getAttribute("aria-busy")).toBe("false");
  expect(run.disabled).toBe(false);
  expect(item.querySelector("pre")?.textContent).toBe("echo ready");
  expect(summaryRunNow).toHaveBeenCalledOnce();
});

it.each(["닫기", "호스트 전환", "언마운트"])("패널 이탈 시 수동 요약 요청을 AbortSignal로 중단한다 (%s)", async mode => {
  const client = await render(["shell"], async () => ({ items: [{
    session_id: "shell", enabled: true, status: "idle", summary: "",
    needs_attention: false, source_seq: "0", updated_at_ms: 0, stale: false,
  }] }));
  const stopped = vi.fn();
  const summaryRunNow = vi.fn((_id: string, signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal?.addEventListener("abort", () => {
        stopped();
        reject(signal.reason);
      }, { once: true });
    }));
  Object.assign(client, { summaryRunNow });
  const run = () => container.querySelector<HTMLButtonElement>(".summary-item button[aria-busy]")!;
  await act(async () => run().click());
  const signal = summaryRunNow.mock.calls[0][1];
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(signal?.aborted).toBe(false);
  await act(async () => {
    if (mode === "닫기") useSummaryStore.getState().close();
    else if (mode === "호스트 전환") useSummaryStore.getState().open("remote");
    else root.render(null);
  });
  expect(signal?.aborted).toBe(true);
  expect(stopped).toHaveBeenCalledOnce();
  if (mode === "닫기") {
    await act(async () => useSummaryStore.getState().open("local"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => run().click());
    expect(summaryRunNow.mock.calls[1][1]?.aborted).toBe(false);
  }
});

it.each(["호스트 재등록", "패널 닫기"] as const)("%s 후 이전 요약의 늦은 실패와 현재 요청의 시간 초과에서 복구한다", async mode => {
  const record = {
    session_id: "shell", enabled: true, status: "working" as const, summary: "progress",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false,
  };
  const failures: Array<(error: Error) => void> = [];
  const summaryRunNow = vi.fn(() => new Promise<typeof record>((_, reject) => failures.push(reject)));
  const client = {
    summaryConfigGet: async () => ({ enabled: true, interval_min: 5, max_calls_per_hour: 10 }),
    systemSnapshot: async () => ({ workloads: [{ session_id: "shell", title: "shell" }] }),
    summaryList: async () => ({ items: [record] }),
    summaryRunNow,
  };
  const hosts: never[] = [];
  const listeners = new Set<(id?: string) => void>();
  let registration = Symbol();
  const manager = {
    get: () => client, hosts: () => hosts, has: () => true, registrationToken: () => registration,
    subscribe(listener: (id?: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostClientManager;
  const store = useSummaryStore.getState();
  store.open("remote");
  await act(async () => root.render(
    <ControllerContext.Provider value={{} as SessionController}><SummaryPanel manager={manager} /></ControllerContext.Provider>,
  ));
  const run = () => container.querySelector<HTMLButtonElement>(".summary-item button[aria-busy]")!;
  await act(async () => run().click());
  expect(run().getAttribute("aria-busy")).toBe("true");
  if (mode === "패널 닫기") {
    await act(async () => store.close());
    await act(async () => failures[0](new Error("cancelled")));
    await act(async () => store.open("remote"));
  } else {
    registration = Symbol();
    await act(async () => { for (const listener of listeners) listener("remote"); });
  }
  expect(run().disabled).toBe(false);
  expect(run().getAttribute("aria-busy")).toBe("false");
  await act(async () => run().click());
  expect(summaryRunNow).toHaveBeenCalledTimes(2);
  if (mode === "호스트 재등록") await act(async () => failures[0](new Error("old timeout")));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(run().getAttribute("aria-busy")).toBe("true");
  await act(async () => failures[1](new Error("request timed out")));
  expect(run().disabled).toBe(false);
  expect(run().getAttribute("aria-busy")).toBe("false");
  expect(container.textContent).not.toContain(t("summary.generating", { target: "shell" }));
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
});

it("생성 결과 저장 실패 시 디스크 공간 확인을 안내하고 재시도 성공 후 오류를 지운다", async () => {
  const record = {
    session_id: "shell", enabled: true, status: "working" as const, summary: "progress",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false,
  };
  const client = await render(["shell"], async () => ({ items: [record] }));
  const summaryRunNow = vi.fn()
    .mockRejectedValueOnce(new Error("summary storage failed: No space left on device (os error 28)"))
    .mockResolvedValueOnce({ ...record, updated_at_ms: 2, suggested_input: "echo ready" });
  Object.assign(client, { summaryRunNow });
  const run = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.runNow"))!;
  await act(async () => run.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/디스크 공간|disk space/i);
  expect(run.disabled).toBe(false);
  expect(container.querySelector('.summary-item [aria-busy="true"]')).toBeNull();
  expect(container.textContent).not.toContain(t("summary.generating", { target: "shell" }));
  await act(async () => run.click());
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector(".summary-item pre")?.textContent).toBe("echo ready");
  expect(summaryRunNow).toHaveBeenCalledTimes(2);
});

it("각 재시도 버튼에 해당 조회 오류를 연결하고 재시도 중 초점을 패널 안에 유지한다", async () => {
  const client = {
    systemSnapshot: vi.fn().mockRejectedValueOnce(new Error("sessions offline"))
      .mockResolvedValue({ workloads: [{ session_id: "shell", title: "shell" }] }),
    summaryConfigGet: vi.fn().mockRejectedValueOnce(new Error("settings offline"))
      .mockResolvedValue({ enabled: true, interval_min: 5, max_calls_per_hour: 10 }),
    summaryList: vi.fn().mockRejectedValueOnce(new Error("summaries offline")).mockResolvedValue({ items: [] }),
  };
  const hosts: never[] = [];
  const manager = { get: () => client, hosts: () => hosts, has: () => true, subscribe: () => () => undefined } as unknown as HostClientManager;
  await act(async () => root.render(
    <ControllerContext.Provider value={{} as SessionController}><SummaryPanel manager={manager} /></ControllerContext.Provider>,
  ));
  for (const [label, reason] of [
    [t("terminal.overlay.retry"), "sessions offline"],
    [t("summary.retryConfig"), "settings offline"],
    [t("summary.retrySummaries"), "summaries offline"],
  ]) {
    const button = [...container.querySelectorAll("button")].find(el => el.textContent === label)!;
    const description = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    expect.soft(description?.getAttribute("role")).toBe("alert");
    expect.soft(description?.textContent ?? "").toContain(reason);
    button.focus();
    expect(document.activeElement).toBe(button);
    await act(async () => button.click());
    expect.soft(container.querySelector(".summary-panel")?.contains(document.activeElement)).toBe(true);
    expect(container.textContent).not.toContain(reason);
  }
  expect(client.summaryList).toHaveBeenCalledTimes(2);
  await act(async () => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(useSummaryStore.getState().openHostId).toBeNull();
});

it("세션이 없으면 빈 목록만 표시하고 요약을 요청하지 않는다", async () => {
  const list = vi.fn().mockRejectedValue(new Error("offline"));
  await render([], list);
  expect(container.querySelector(".summary-list")?.textContent).toBe(t("summary.noSessions"));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

it.each(["METHOD_NOT_FOUND", "INVALID_ARGUMENT"])("구 데몬이 요약 조회를 지원하지 않으면 재시도 대신 업데이트를 안내한다 (%s)", async code => {
  const error = Object.assign(new Error('unknown method "summary.list"'), { code });
  await render(["shell"], vi.fn().mockRejectedValue(error));
  const list = container.querySelector(".summary-list")!;
  expect(list.querySelector('[role="alert"]')?.textContent).toBe(t("summary.unsupported"));
  expect(list.textContent).not.toContain(t("summary.retrySummaries"));
  expect(list.textContent).not.toContain(t("summary.empty"));
  expect(list.textContent).not.toContain(t("summary.loadingSummaries"));
  expect(list.querySelector('[data-session-id="shell"]')).not.toBeNull();
});

it("일부 세션이 응답에서 빠지면 정상 요약을 유지하고 재시도 후에만 빈 요약을 표시한다", async () => {
  const saved = {
    session_id: "saved", enabled: true, status: "done" as const, summary: "Saved progress",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false,
  };
  const list = vi.fn<() => Promise<SummaryListResult>>()
    .mockResolvedValueOnce({ items: [saved] })
    .mockResolvedValueOnce({ items: [saved, { ...saved, session_id: "missing", summary: "" }] });
  const client = await render(["saved", "missing"], list);
  const items = container.querySelector(".summary-list")!;
  expect(items.textContent).toContain(saved.summary);
  expect(items.textContent).not.toContain(t("summary.empty"));
  expect(items.querySelector('[role="alert"]')).not.toBeNull();
  const retry = [...items.querySelectorAll("button")].find(button => button.textContent === t("summary.retrySummaries"))!;
  await act(async () => retry.click());
  expect(list).toHaveBeenCalledTimes(2);
  expect(client.systemSnapshot).toHaveBeenCalledOnce();
  expect(items.querySelector('[role="alert"]')).toBeNull();
  expect(items.querySelector('[data-session-id="missing"]')?.textContent).toContain(t("summary.empty"));
});

it("요약을 불러오는 동안과 실패했을 때 빈 요약으로 단정하지 않고 기존 목록에서 요약만 다시 읽는다", async () => {
  const cached = {
    session_id: "cached", enabled: true, status: "done" as const, summary: "Saved progress",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false,
  };
  useSummaryStore.getState().upsert("local", cached);
  let reject!: (cause: Error) => void;
  let finish!: (result: SummaryListResult) => void;
  const list = vi.fn()
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const client = await render(["cached", "new", "empty"], list);
  const items = container.querySelector(".summary-list")!;
  const saved = items.querySelector('[data-session-id="cached"]')!;
  const incoming = items.querySelector('[data-session-id="new"]')!;
  const toggle = incoming.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(toggle.indeterminate).toBe(true);
  expect(incoming.textContent).not.toContain(t("summary.status.idle"));
  expect(saved.querySelector<HTMLInputElement>('input[type="checkbox"]')!.indeterminate).toBe(false);
  expect(saved.textContent).toContain(cached.summary);
  expect(items.querySelector('[role="status"]')?.textContent).toBe(t("summary.loadingSummaries"));
  expect(items.textContent).not.toContain(t("summary.empty"));

  await act(async () => reject(new Error("offline")));
  expect(toggle.indeterminate).toBe(true);
  expect(incoming.textContent).not.toContain(t("summary.status.idle"));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");
  expect(items.textContent).not.toContain(t("summary.empty"));
  const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.retrySummaries"))!;
  await act(async () => retry.click());
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(items.querySelector('[role="status"]')?.textContent).toBe(t("summary.loadingSummaries"));
  expect(items.querySelector('[data-session-id="cached"]')).toBe(saved);
  expect(list).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenLastCalledWith({ session_ids: ["cached", "new", "empty"] });
  expect(client.systemSnapshot).toHaveBeenCalledTimes(1);
  expect(client.summaryConfigGet).toHaveBeenCalledTimes(1);

  await act(async () => finish({ items: [cached, { ...cached, session_id: "new", summary: "Recovered progress" },
    { ...cached, session_id: "empty", summary: "" }] }));
  expect(items.querySelector('[role="status"]')).toBeNull();
  expect(toggle.indeterminate).toBe(false);
  expect(toggle.checked).toBe(true);
  expect(incoming.textContent).toContain(t("summary.status.done"));
  expect(container.textContent).not.toContain(t("summary.retrySummaries"));
  expect(items.querySelector('[data-session-id="new"]')?.textContent).toContain("Recovered progress");
  expect(items.querySelector('[data-session-id="empty"]')?.textContent).toContain(t("summary.empty"));
});

it.each(["성공", "실패"])("열린 패널에서 호스트 재등록 후 이전 세션 조회의 늦은 %s 응답을 무시한다", async outcome => {
  useSummaryStore.getState().open("remote");
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const client = {
    systemSnapshot: vi.fn().mockImplementationOnce(async () => {
      await pending;
      if (outcome === "실패") throw new Error("old connection");
      return { workloads: [{ session_id: "old", title: "Old terminal" }] };
    }).mockResolvedValue({ workloads: [] }),
    summaryConfigGet: async () => ({ enabled: true, interval_min: 5, max_calls_per_hour: 10 }),
    summaryList: vi.fn(async () => ({ items: [] })),
  };
  const hosts: never[] = [];
  const listeners = new Set<(id?: string) => void>();
  const manager = {
    get: () => client, hosts: () => hosts, has: () => true,
    subscribe(listener: (id?: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostClientManager;
  await act(async () => root.render(
    <ControllerContext.Provider value={{} as SessionController}><SummaryPanel manager={manager} /></ControllerContext.Provider>,
  ));
  expect(container.textContent).toContain(t("summary.loadingSessions"));
  await act(async () => { for (const listener of listeners) listener("remote"); });
  await act(async () => finish());
  expect(container.textContent).not.toContain("Old terminal");
  expect(container.textContent).not.toContain("old connection");
  expect(container.textContent).toContain(t("summary.noSessions"));
  expect(client.systemSnapshot).toHaveBeenCalledTimes(2);
  expect(client.summaryList).not.toHaveBeenCalled();
});
