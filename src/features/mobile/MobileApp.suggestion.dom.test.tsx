import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { useDraftStore } from "../summary/draftStore";
import { useSummaryStore } from "../summary/summaryStore";
import { MobileApp } from "./MobileApp";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: () => "android",
}));
vi.mock("./MobileTerminal", () => ({
  MobileTerminal: ({ sessionId }: { sessionId: string }) => <section data-terminal={sessionId} />,
}));
vi.mock("../summary/draftPersistence", () => ({
  encryptedDraftPersistence: () => ({
    load: async () => ({ drafts: {}, origins: {}, lost: false, latestAt: 0 }),
    save: async () => undefined,
  }),
}));

const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useSummaryStore.getState().reset();
  useDraftStore.setState({ drafts: {}, origins: {} });
});

async function renderSuggestions(transportStatus?: () => Promise<{ controlAlive: boolean; dataAlive: boolean; generation: number }>) {
  const items: SummaryRecord[] = ["a", "b"].map(session_id => ({
    session_id, enabled: true, status: "waiting_input", summary: session_id, needs_attention: false,
    suggested_input: `suggestion ${session_id}`, source_seq: "4", updated_at_ms: 10, stale: false,
  }));
  const summaryList = vi.fn(async ({ session_ids }: { session_ids: string[] }) => ({
    items: items.filter(item => session_ids.includes(item.session_id)),
  }));
  const remote = {
    transportStatus,
    systemSnapshot: async () => ({ workloads: items.map(({ session_id }) => ({
      session_id, workload_id: session_id, title: session_id, state: "RUNNING", agent: null,
    })) }),
    summaryList,
  };
  const hosts: HostDescriptor[] = [{ host_id: "remote", name: "Remote", direct_addr: "host:1234",
    color: "#123456", control_alive: true, data_alive: true }];
  let client = remote;
  const listeners = new Set<(registeredId?: string) => void>();
  const register = (id: string, replace: boolean) => {
    if (replace) client = { ...remote };
    for (const listener of [...listeners]) listener(replace ? undefined : id);
  };
  const manager = {
    ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["remote"], get: () => client,
    subscribe: (listener: (registeredId?: string) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<MobileApp manager={manager} />));
  const insert = (index: number) => act(async () => {
    container.querySelectorAll<HTMLButtonElement>(".mobile-summary button")[index].click();
  });
  return { insert, summaryList, items, register };
}

function editPreview(text: string, index = 0) {
  const field = container.querySelectorAll<HTMLTextAreaElement>(".mobile-summary textarea")[index];
  act(() => {
    field.value = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

it("제안과 적용 버튼에 대상을 표시하고 안내는 각 편집기의 설명으로 연결한다", async () => {
  await renderSuggestions();
  const fields = container.querySelectorAll<HTMLTextAreaElement>(".mobile-summary textarea");
  const buttons = container.querySelectorAll<HTMLButtonElement>(".mobile-summary button");
  expect(fields).toHaveLength(2);
  for (const [index, title] of ["a", "b"].entries()) {
    expect(fields[index].getAttribute("aria-label")).toBe(`${t("summary.suggestion")} — Remote / ${title}`);
    expect(buttons[index].getAttribute("aria-label")).toBe(`${t("summary.insertDraft")} — Remote / ${title}`);
    const hint = document.getElementById(fields[index].getAttribute("aria-describedby")!);
    expect(hint?.textContent).toBe(t("summary.previewHint"));
    expect(hint?.closest(".mobile-summary")).toBe(fields[index].closest(".mobile-summary"));
  }
  for (const options of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
    buttons[0].dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
});

it("제안 편집과 Enter만으로는 삽입하지 않고 적용한 내용만 출처와 함께 초안에 넣는다", async () => {
  const { insert, summaryList } = await renderSuggestions();
  const calls = summaryList.mock.calls.length;
  expect(container.querySelector<HTMLTextAreaElement>(".mobile-summary textarea")?.value).toBe("suggestion a");
  editPreview("  ");
  await insert(0);
  const text = "  echo edited\necho next  ";
  const field = editPreview(text);
  act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(summaryList).toHaveBeenCalledTimes(calls);
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(container.querySelector("[data-terminal]")).toBeNull();
  await insert(0);
  expect(useDraftStore.getState().drafts).toEqual({ "remote:a": text });
  expect(useDraftStore.getState().origins["remote:a"]).toEqual({ sourceSeq: "4", updatedAtMs: 10 });
});

it("적용 확인 중 편집하면 원래 값으로 돌아와도 새 적용이 필요하다", async () => {
  const { finish, insert } = await startFirstInsert();
  editPreview("changed");
  editPreview("suggestion a");
  await act(async () => finish());
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(container.querySelector("[data-terminal]")).toBeNull();
  editPreview("reviewed");
  await insert(0);
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("reviewed");
});

it("다른 세션의 제안을 편집하면 앞선 적용을 취소하고 선택한 세션에만 넣는다", async () => {
  const { finish, insert } = await startFirstInsert();
  editPreview("reviewed b", 1);
  await act(async () => finish());
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(container.querySelector("[data-terminal]")).toBeNull();
  await insert(1);
  expect(useDraftStore.getState().drafts).toEqual({ "remote:b": "reviewed b" });
});

it("같은 제안을 갱신할 때만 미리보기 편집을 유지한다", async () => {
  const { items } = await renderSuggestions();
  const field = editPreview("my edit");
  field.focus();
  act(() => useSummaryStore.getState().upsert("remote", { ...items[0] }));
  expect(container.querySelector(".mobile-summary textarea")).toBe(field);
  expect(field.value).toBe("my edit");
  act(() => useSummaryStore.getState().upsert("remote", { ...items[0], suggested_input: "replacement", updated_at_ms: 11 }));
  const replacement = container.querySelector<HTMLTextAreaElement>(".mobile-summary textarea");
  expect(replacement?.value).toBe("replacement");
  expect(document.activeElement).toBe(replacement);
  expect(useDraftStore.getState().drafts).toEqual({});
});

async function startFirstInsert(transportStatus?: Parameters<typeof renderSuggestions>[0]) {
  const { insert, summaryList, items, register } = await renderSuggestions(transportStatus);
  let finish!: (error?: Error) => void;
  summaryList.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = error => error ? reject(error) : resolve({ items: [items[0]] });
  }));
  await insert(0);
  expect(summaryList).toHaveBeenLastCalledWith({ session_ids: ["a"] });
  return { finish, insert, summaryList, items, register };
}

it.each(["재접속", "늦은 요약", "잘못된 제어 상태", "데이터 단절", "상태 조회 실패"])("제안 조회 중 연결이 바뀌면 이전 응답을 버리고 재시도만 허용한다 (%s)", async change => {
  const status = { controlAlive: true, dataAlive: true, generation: 1 };
  const transportStatus = vi.fn(async () => ({ ...status }));
  const { finish, insert, items } = await startFirstInsert(transportStatus);
  const original = items[0];
  if (change === "상태 조회 실패") transportStatus.mockRejectedValueOnce(new Error("offline"));
  else if (change === "잘못된 제어 상태") transportStatus.mockResolvedValueOnce({ ...status, controlAlive: "false" as unknown as boolean });
  else if (change === "데이터 단절") status.dataAlive = false;
  else status.generation++;
  if (change === "늦은 요약" || change === "잘못된 제어 상태") items[0] = { ...original, summary: "old connection" };
  await act(async () => finish());
  expect(useSummaryStore.getState().records["remote:a"]).toEqual(original);
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useDraftStore.getState().origins).toEqual({});
  expect(container.querySelector("[data-terminal]")).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("summary.sendNotReady"));
  status.dataAlive = true;
  items[0] = original;
  await insert(0);
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("suggestion a");
  expect(useDraftStore.getState().origins["remote:a"]).toEqual({ sourceSeq: "4", updatedAtMs: 10 });
  expect(container.querySelector("[data-terminal]")?.getAttribute("data-terminal")).toBe("a");
});

it.each(["전송 완료", "재편집"])("제안 조회 중 초안이 바뀌면 이전 요청으로 다시 넣지 않는다 (%s)", async change => {
  const store = useDraftStore.getState();
  const origin = { sourceSeq: "3", updatedAtMs: 9 };
  expect(store.stage("remote", "a", "suggestion a", origin)).toBe(true);
  const { finish } = await startFirstInsert();
  if (change === "전송 완료") {
    store.clearIfUnchanged("remote", "a", "suggestion a");
  } else {
    store.set("remote", "a", "edited");
    store.set("remote", "a", "suggestion a");
  }
  await act(async () => finish());
  expect(container.querySelector("[data-terminal]")).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("summary.insertDraftChanged"));
  expect(useDraftStore.getState().drafts["remote:a"]).toBe(change === "전송 완료" ? undefined : "suggestion a");
  expect(useDraftStore.getState().origins["remote:a"]).toBe(change === "전송 완료" ? undefined : origin);
});

it("빈 초안에 입력했다가 모두 지우면 이전 제안은 다시 누르기 전까지 넣지 않는다", async () => {
  const { finish, insert } = await startFirstInsert();
  const store = useDraftStore.getState();
  act(() => {
    store.set("remote", "a", "edit");
    store.set("remote", "a", "");
  });
  await act(async () => finish());
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useDraftStore.getState().origins).toEqual({});
  expect(container.querySelector("[data-terminal]")).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("summary.insertDraftChanged"));
  await insert(0);
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("suggestion a");
  expect(useDraftStore.getState().origins["remote:a"]).toEqual({ sourceSeq: "4", updatedAtMs: 10 });
});

it("조회 중 화면이 바뀌면 낡음 경고를 알리고 기존 편집을 보존한다", async () => {
  useDraftStore.getState().set("remote", "a", "my edit");
  const { finish, items } = await startFirstInsert();
  items[0] = { ...items[0], stale: true };
  await act(async () => finish());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("summary.stale"));
  expect(container.querySelector("[data-terminal]")).toBeNull();
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("my edit");
});

it("조회 중 출력이 요약 순번에 도달하면 새로 누른 삽입만 허용한다", async () => {
  const { finish, insert, items } = await startFirstInsert();
  act(() => useSummaryStore.getState().observeOutput("remote", "a", items[0].source_seq));
  await act(async () => finish());
  expect(useSummaryStore.getState().records["remote:a"].stale).toBe(false);
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useDraftStore.getState().origins).toEqual({});
  expect(container.querySelector("[data-terminal]")).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("summary.stale"));
  await insert(0);
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("suggestion a");
  expect(useDraftStore.getState().origins["remote:a"]).toEqual({ sourceSeq: "4", updatedAtMs: 10 });
});

it.each(["요약 본문", "확인 필요 표시"])("조회 중 %s만 바뀌면 다시 확인한 뒤에만 제안을 삽입한다", async change => {
  const { finish, insert, items } = await startFirstInsert();
  items[0] = change === "요약 본문" ? { ...items[0], summary: "new context" } : { ...items[0], needs_attention: true };
  await act(async () => finish());
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useDraftStore.getState().origins).toEqual({});
  expect(container.querySelector("[data-terminal]")).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("summary.changed"));
  expect(container.querySelector(".mobile-summary p")?.textContent).toBe(items[0].summary);
  if (items[0].needs_attention) expect(container.querySelector(".mobile-summary")?.textContent).toContain(t("summary.attentionTitle"));
  await insert(0);
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("suggestion a");
  expect(useDraftStore.getState().origins["remote:a"]).toEqual({ sourceSeq: "4", updatedAtMs: 10 });
});

it.each([10, 11])("조회 중 제안이 바뀌면 다시 확인하도록 알리고 다음 선택만 삽입한다 (시각 %i)", async updatedAt => {
  const { finish, insert, items, summaryList } = await startFirstInsert();
  items[0] = { ...items[0], suggested_input: "new suggestion", updated_at_ms: updatedAt };
  await act(async () => finish());
  expect(container.querySelector("[data-terminal]")).toBeNull();
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useDraftStore.getState().origins).toEqual({});
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("summary.changed"));
  const calls = summaryList.mock.calls.length;
  await act(async () => {
    const retry = container.querySelector<HTMLButtonElement>(".mobile-summary button")!;
    retry.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    retry.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
    retry.click();
  });
  expect(container.querySelector("[data-terminal]")).toBeNull();
  expect(summaryList).toHaveBeenCalledTimes(calls);
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useDraftStore.getState().origins).toEqual({});
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("summary.changed"));
  await insert(0);
  expect(summaryList).toHaveBeenCalledTimes(calls + 1);
  expect(container.querySelector("[data-terminal]")?.getAttribute("data-terminal")).toBe("a");
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("new suggestion");
  expect(useDraftStore.getState().origins["remote:a"]).toEqual({ sourceSeq: "4", updatedAtMs: updatedAt });
});

it("공백과 줄바꿈만 남은 초안에 제안을 넣고 해당 세션을 연다", async () => {
  useDraftStore.getState().set("remote", "a", " \n\t");
  const { finish } = await startFirstInsert();
  await act(async () => finish());
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("suggestion a");
  expect(useDraftStore.getState().origins["remote:a"]).toEqual({ sourceSeq: "4", updatedAtMs: 10 });
  expect(container.querySelector("[data-terminal]")?.getAttribute("data-terminal")).toBe("a");
});

it("제안 확인 중 다른 세션을 열면 뒤늦은 응답이 초안을 넣거나 화면을 되돌리지 않는다", async () => {
  const { finish } = await startFirstInsert();
  act(() => container.querySelector<HTMLButtonElement>('[data-session-key="remote:b"]')!.click());
  expect(container.querySelector("[data-terminal]")?.getAttribute("data-terminal")).toBe("b");
  await act(async () => finish());
  expect(container.querySelector("[data-terminal]")?.getAttribute("data-terminal")).toBe("b");
  expect(useDraftStore.getState().drafts).toEqual({});
});

it.each(["성공", "실패"])("이전 제안의 늦은 %s 응답이 새 제안의 오류와 재시도를 방해하지 않는다", async (result) => {
  const { finish, insert, summaryList } = await startFirstInsert();
  summaryList.mockRejectedValueOnce(new Error("summary unavailable"));
  await insert(1);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("summary unavailable");
  await act(async () => finish(result === "실패" ? new Error("old error") : undefined));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("summary unavailable");
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(container.querySelector("[data-terminal]")).toBeNull();
  await insert(1);
  expect(container.querySelector("[data-terminal]")?.getAttribute("data-terminal")).toBe("b");
  expect(useDraftStore.getState().drafts).toEqual({ "remote:b": "suggestion b" });
  expect(useDraftStore.getState().origins).toEqual({ "remote:b": { sourceSeq: "4", updatedAtMs: 10 } });
});

it.each(["동일 응답", "다른 요약", "오류", "클라이언트 교체"])("호스트 재등록 전 제안 조회를 무효화한다 (%s)", async change => {
  const { finish, items, register, insert } = await startFirstInsert();
  const original = items[0];
  act(() => register("remote", change === "클라이언트 교체"));
  if (change === "다른 요약") items[0] = { ...original, summary: "old connection" };
  await act(async () => finish(change === "오류" ? new Error("old error") : undefined));
  expect(useSummaryStore.getState().records["remote:a"].summary).toBe(original.summary);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector("[data-terminal]")).toBeNull();
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useDraftStore.getState().origins).toEqual({});
  items[0] = original;
  await insert(0);
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("suggestion a");
});

it("다른 호스트의 등록은 진행 중인 제안 삽입을 취소하지 않는다", async () => {
  const { finish, register } = await startFirstInsert();
  act(() => register("other", false));
  await act(async () => finish());
  expect(useDraftStore.getState().drafts["remote:a"]).toBe("suggestion a");
});
