import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ScheduledCommand } from "../../generated/ScheduledCommand";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { ScheduleDialog, type ScheduleDialogClient } from "./ScheduleDialog";
import { useScheduleStore } from "./scheduleStore";

const pending: ScheduledCommand = {
  schedule_id: "sch-1", session_id: "sess-1", command: "deploy",
  fire_at_ms: 1_900_000_000_000, status: "pending", attempts: 0,
  created_at_ms: 1_800_000_000_000, fired_at_ms: null, reason_code: null,
};

const initialLanguage = useI18nStore.getState().language;
let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  useScheduleStore.setState({ items: [pending], loaded: true, loadError: false, paginationSupported: false, pageCursor: "", nextCursor: null, previousCursors: [], pageLoading: false });
  useWorkbenchStore.setState({ panes: {}, focusedLeafId: null });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  useScheduleStore.setState({ items: [], loaded: false, loadError: false, paginationSupported: false, pageCursor: "", nextCursor: null, previousCursors: [], pageLoading: false });
  vi.restoreAllMocks();
  vi.useRealTimers();
  useI18nStore.setState({ language: initialLanguage });
});

async function render(client: ScheduleDialogClient): Promise<HTMLElement> {
  const element = document.createElement("div");
  container = element;
  document.body.appendChild(element);
  root = createRoot(element);
  await act(async () => { root!.render(<ScheduleDialog client={client} />); });
  return element;
}

describe("예약 카운트다운", () => {
  const now = pending.fire_at_ms - 3_000;
  const sentAt = now - 60_000;
  const fired: ScheduledCommand = {
    ...pending, schedule_id: "sent", status: "fired", attempts: 1, fire_at_ms: sentAt, fired_at_ms: sentAt,
  };

  beforeEach(() => {
    vi.useFakeTimers({ now, toFake: ["Date", "setInterval", "clearInterval"] });
  });

  it("예약 100건 중 하나가 실행돼도 각 행에서 창 25개를 다시 순회하지 않는다", async () => {
    let reads = 0;
    const panes = Array.from({ length: 25 }, (_, i) => ({
      leafId: String(i), viewId: String(i), title: `shell-${i}`, workloadId: null,
      cwd: null, phase: "live" as const, error: null, usage: null, flowBlocked: false,
      get sessionId() { reads++; return `sess-${i}`; },
    }));
    useWorkbenchStore.setState({ panes: Object.fromEntries(panes.map(p => [p.leafId, p])) });
    const items = Array.from({ length: 100 }, (_, i) => ({
      ...pending, schedule_id: String(i), session_id: `sess-${i % panes.length}`,
    }));
    const client = { scheduleCreate: vi.fn(), scheduleCancel: vi.fn(),
      scheduleList: vi.fn().mockResolvedValueOnce(items).mockResolvedValueOnce([
        ...items.slice(0, -1), { ...items[99], status: "fired", fired_at_ms: now },
      ]) };
    const ui = await render(client);
    expect(ui.querySelectorAll(".schedule-pending")).toHaveLength(100);
    reads = 0;
    await act(async () => useScheduleStore.getState().refresh(client));
    expect(ui.querySelectorAll(".schedule-pending")).toHaveLength(99);
    expect(ui.querySelector(".schedule-fired .schedule-target")?.textContent).toBe("shell-24");
    // 조회 시작·완료 때 대상 선택지의 key와 value를 읽는 비용만 허용한다.
    expect(reads).toBeLessThanOrEqual(panes.length * 4);
  });

  it.each([fired, pending])("명령 입력 중 $status 예약 100건의 대상을 다시 조회하지 않고 창 이름 변경은 반영한다", async (item) => {
    let reads = 0;
    const items = Array.from({ length: 100 }, (_, i) => ({
      ...item, schedule_id: String(i),
      get session_id() { reads++; return "sess-1"; },
    }));
    useWorkbenchStore.setState({ panes: {
      a: { leafId: "a", viewId: "view", sessionId: "sess-1", workloadId: null, title: "shell",
        cwd: null, phase: "live", error: null, usage: null, flowBlocked: false },
    } });
    const ui = await render({ scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn().mockResolvedValue(items) });
    expect(ui.querySelectorAll(`.schedule-${item.status}`)).toHaveLength(100);
    const input = ui.querySelector<HTMLInputElement>("input.palette-input")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    reads = 0;
    for (const char of "make build") {
      act(() => {
        setValue.call(input, input.value + char);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(input.value).toBe("make build");
    expect(reads).toBe(0);
    act(() => useWorkbenchStore.getState().paneTitle("a", "logs", null));
    expect(ui.querySelector(`.schedule-${item.status} .schedule-target`)?.textContent).toBe("logs");
  });

  it("카운트다운과 명령 입력은 완료 기록의 시각을 다시 계산하지 않고 언어 변경은 반영한다", async () => {
    useI18nStore.setState({ language: "ko" });
    const client: ScheduleDialogClient = {
      scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn().mockResolvedValue([pending, fired]),
    };
    const ui = await render(client);
    const sentTime = () => ui.querySelector(".schedule-fired .schedule-when")?.textContent;
    const date = new Date(sentAt);
    expect(sentTime()).toBe(`${date.toLocaleDateString("ko")} ${date.toLocaleTimeString("ko")}`);
    const format = vi.spyOn(Date.prototype, "toLocaleTimeString");
    const formatDate = vi.spyOn(Date.prototype, "toLocaleDateString");
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(ui.querySelector(".schedule-pending .schedule-when")?.textContent)
      .toBe(t("schedule.countdown", { time: t("schedule.duration.s", { n: 2 }) }));
    const input = ui.querySelector<HTMLInputElement>("input.palette-input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "build");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input.value).toBe("build");
    expect(format).not.toHaveBeenCalled();
    expect(formatDate).not.toHaveBeenCalled();
    expect(client.scheduleList).toHaveBeenCalledTimes(1);

    act(() => useI18nStore.setState({ language: "en" }));
    expect(sentTime()).toBe(`${date.toLocaleDateString("en")} ${date.toLocaleTimeString("en")}`);
  });

  it("대기·실행 중인 예약은 타이머 하나를 공유하고 기록만 남으면 멈춘다", async () => {
    const firing: ScheduledCommand = { ...pending, schedule_id: "sending", status: "firing" };
    const ui = await render({
      scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn().mockResolvedValue([pending, firing, fired]),
    });
    expect(vi.getTimerCount()).toBe(1);
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(ui.querySelector(".schedule-pending .schedule-when")?.textContent).toBe(t("schedule.countdown.now"));
    expect(ui.querySelector(".schedule-firing .schedule-when")?.textContent).toBe(t("schedule.countdown.now"));

    act(() => useScheduleStore.setState({ items: [fired] }));
    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(10_000); });
    act(() => useScheduleStore.setState({ items: [{ ...pending, fire_at_ms: Date.now() + 1_000 }] }));
    expect(vi.getTimerCount()).toBe(1);
    expect(ui.querySelector(".schedule-pending .schedule-when")?.textContent)
      .toBe(t("schedule.countdown", { time: t("schedule.duration.s", { n: 1 }) }));
    act(() => root!.unmount());
    root = null;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("예약 취소", () => {
  it("중복 요청을 막고 이미 실행되어 취소하지 못한 결과를 알린다", async () => {
    let finish!: (result: { cancelled: boolean }) => void;
    const cancel = vi.fn((_params: Parameters<ScheduleDialogClient["scheduleCancel"]>[0]) =>
      new Promise<{ cancelled: boolean }>(resolve => { finish = resolve; }));
    const client: ScheduleDialogClient = {
      scheduleCreate: vi.fn(), scheduleList: vi.fn().mockResolvedValue([pending]), scheduleCancel: cancel,
    };
    const ui = await render(client);
    const button = ui.querySelector<HTMLButtonElement>(".schedule-cancel")!;
    act(() => { button.click(); button.click(); });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({ schedule_id: pending.schedule_id });
    expect(button.disabled).toBe(true);

    await act(async () => { finish({ cancelled: false }); });
    expect(ui.textContent).toContain(t("schedule.error.cancelTooLate"));
    expect(client.scheduleList).toHaveBeenCalledTimes(2);
  });

  it("응답이 끊기면 취소 여부가 불명임을 알리고 목록을 다시 읽는다", async () => {
    const client: ScheduleDialogClient = {
      scheduleCreate: vi.fn(), scheduleList: vi.fn().mockResolvedValue([pending]),
      scheduleCancel: vi.fn().mockRejectedValue(new Error("disconnected")),
    };
    const ui = await render(client);
    await act(async () => { ui.querySelector<HTMLButtonElement>(".schedule-cancel")!.click(); });
    expect(ui.textContent).toContain(t("schedule.error.cancel", { message: "disconnected" }));
    expect(client.scheduleCancel).toHaveBeenCalledTimes(1);
    expect(client.scheduleList).toHaveBeenCalledTimes(2);
  });
});

it.each([
  { label: "조합 중", init: { isComposing: true } },
  { label: "WebKit 조합 확정", init: { keyCode: 229 } },
] as const)("예약 명령의 $label Enter는 제출하지 않고 다음 일반 Enter만 제출한다", async ({ init }) => {
  useWorkbenchStore.setState({ panes: {
    leaf: { leafId: "leaf", viewId: "view", sessionId: "sess-1", workloadId: null, title: "shell",
      cwd: null, phase: "live", error: null, usage: null, flowBlocked: false },
  }, focusedLeafId: "leaf" });
  const create = vi.fn().mockResolvedValue({ schedule_id: "new" });
  const ui = await render({ scheduleCreate: create, scheduleList: vi.fn().mockResolvedValue([]), scheduleCancel: vi.fn() });
  const input = ui.querySelector<HTMLInputElement>("input.palette-input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "echo 한글");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init }));
  });
  expect(create).not.toHaveBeenCalled();
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ session_id: "sess-1", command: "echo 한글" }));
});

it("다음 페이지 조회 실패 후 다시 불러오면 실패한 페이지를 열고 이전 페이지로 돌아갈 수 있다", async () => {
  const second = { ...pending, schedule_id: "sch-2", command: "second command" };
  const firstPage = { items: [pending], nextCursor: "next", paginationSupported: true };
  const list = vi.fn().mockResolvedValueOnce(firstPage).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ items: [second], nextCursor: null, paginationSupported: true })
    .mockResolvedValueOnce(firstPage);
  const ui = await render({
    scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn(), scheduleListPage: list,
  });
  const click = async (key: string) => act(async () => {
    [...ui.querySelectorAll("button")].find(el => el.textContent === t(key))!.click();
  });
  await click("schedule.list.next");
  expect(ui.textContent).toContain(t("schedule.error.list"));
  expect(ui.textContent).toContain(pending.command);
  await click("schedule.list.retry");
  expect(list).toHaveBeenLastCalledWith({ cursor: "next" });
  expect(ui.textContent).toContain(second.command);
  expect(ui.textContent).not.toContain(t("schedule.error.list"));
  await click("schedule.list.previous");
  expect(list).toHaveBeenLastCalledWith({ cursor: "" });
  expect(ui.textContent).toContain(pending.command);
});

it("예약 대상은 세션마다 한 번만 표시하고 동명 세션은 예약 목록과 같은 번호로 구별한다", async () => {
  const pane = { leafId: "a", viewId: "view-a", sessionId: "sess-1", workloadId: null, title: "shell",
    cwd: "/repo", phase: "live" as const, error: null, usage: null, flowBlocked: false };
  useWorkbenchStore.setState({ focusedLeafId: "b", panes: {
    a: pane,
    mirror: { ...pane, leafId: "mirror", viewId: "view-mirror", title: "mirror" },
    b: { ...pane, leafId: "b", viewId: "view-b", sessionId: "sess-2" },
  } });
  const ui = await render({ scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: async () => [pending] });
  const target = ui.querySelector("select")!;
  expect([...target.options].map(option => [option.value, option.textContent])).toEqual([
    ["sess-1", "shell #1"], ["sess-2", "shell #2"],
  ]);
  expect(target.value).toBe("sess-2");
  expect(ui.querySelector(".schedule-target")?.textContent).toBe("shell #1");
});

it("예약 목록이 비면 명령 입력란에서 필요한 다음 행동을 알리고 터미널이 열리면 갱신한다", async () => {
  const ui = await render({ scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: async () => [] });
  const command = ui.querySelector<HTMLInputElement>("input.palette-input")!;
  const submit = [...ui.querySelectorAll("button")].find(button => button.textContent === t("schedule.submit"))!;
  expect(submit.disabled).toBe(true);
  expect(ui.textContent).not.toContain(t("schedule.list.empty"));
  expect(document.activeElement === command).toBe(true);
  const status = ui.querySelector('[role="status"]')!;
  expect(status.textContent).toContain(t("schedule.target.none"));
  expect(status.id).toBeTruthy();
  expect(command.getAttribute("aria-describedby")).toBe(status.id);

  act(() => useWorkbenchStore.setState({ panes: {
    leaf: { leafId: "leaf", viewId: "view", sessionId: "sess-1", workloadId: "workload-1", title: "shell",
      cwd: "/repo", phase: "live", error: null, usage: null, flowBlocked: false },
  } }));
  expect(submit.disabled).toBe(false);
  expect(status.textContent).toBe(t("schedule.list.empty"));
  expect(command.hasAttribute("aria-describedby")).toBe(false);
  expect(document.activeElement === command).toBe(true);
});

it.each([false, true])("선택한 세션이 사라져도 다른 터미널에 명령을 자동으로 예약하지 않는다 (빈 상태 경유 %s)", async throughEmpty => {
  const original = { leafId: "leaf", viewId: "view", sessionId: "sess-1", workloadId: null, title: "shell",
    cwd: "/repo", phase: "live" as const, error: null, usage: null, flowBlocked: false };
  const replacement = { ...original, sessionId: "sess-2" };
  useWorkbenchStore.setState({ panes: { leaf: original }, focusedLeafId: "leaf" });
  const create = vi.fn().mockResolvedValue({ schedule_id: "sch-2" });
  const ui = await render({ scheduleCreate: create, scheduleCancel: vi.fn(), scheduleList: async () => [] });
  const command = ui.querySelector<HTMLInputElement>("input.palette-input")!;
  const target = ui.querySelector("select")!;
  const time = ui.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  const initialTime = time.value;
  const submit = [...ui.querySelectorAll("button")].find(button => button.textContent === t("schedule.submit"))!;
  expect(target.value).toBe("sess-1");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(command, "deploy");
    command.dispatchEvent(new Event("input", { bubbles: true }));
  });
  if (throughEmpty) act(() => useWorkbenchStore.setState({ panes: {} }));
  act(() => useWorkbenchStore.setState({ panes: { leaf: replacement } }));
  await act(async () => { command.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(create).not.toHaveBeenCalled();
  expect(target.value).toBe("");
  expect(target.selectedOptions[0].textContent).toBe(t("schedule.target.reselect"));
  expect(document.activeElement).toBe(target);
  expect(submit.disabled).toBe(true);
  expect(command.value).toBe("deploy");
  expect(time.value).toBe(initialTime);
  act(() => {
    target.value = "sess-2";
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => submit.click());
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ session_id: "sess-2", command: "deploy" }));
});

it("빈 목록을 다시 열어 첫 페이지를 갱신하는 동안 이전 빈 상태를 확정하지 않는다", async () => {
  useScheduleStore.setState({ items: [], loaded: true, paginationSupported: true });
  let finish!: (items: ScheduledCommand[]) => void;
  const ui = await render({
    scheduleCreate: vi.fn(), scheduleCancel: vi.fn(),
    scheduleList: () => new Promise(resolve => { finish = resolve; }),
  });
  expect(ui.textContent).not.toContain(t("schedule.list.empty"));
  expect(ui.querySelector('[role="status"]')?.textContent).toBe(t("agentSessions.loading"));
  await act(async () => { finish([pending]); });
  expect(ui.textContent).toContain(pending.command);
  expect(ui.textContent).not.toContain(t("agentSessions.loading"));
});

it("다음 페이지의 예약을 표시하고 이전 페이지로 돌아간다", async () => {
  const second = { ...pending, schedule_id: "sch-2", command: "second command" };
  let finish!: () => void;
  const nextPage = new Promise<void>(resolve => { finish = resolve; });
  const client: ScheduleDialogClient = {
    scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn(),
    scheduleListPage: async params => {
      if (params?.cursor !== "next") return { items: [pending], nextCursor: "next", paginationSupported: true };
      await nextPage;
      return { items: [second], nextCursor: null, paginationSupported: true };
    },
  };
  const ui = await render(client);
  const button = (label: string) => [...ui.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent === label)!;
  expect(ui.textContent).toContain("deploy");
  await act(async () => { button(t("schedule.list.next")).click(); });
  expect(ui.textContent).toContain("deploy");
  expect(ui.querySelector('[role="status"]')?.textContent).toBe(t("agentSessions.loading"));
  expect(ui.querySelector(".schedule-pagination span")?.textContent).toBe(t("schedule.list.page", { n: 1 }));
  await act(async () => { finish(); });
  expect(ui.querySelector(".schedule-pagination span")?.textContent).toBe(t("schedule.list.page", { n: 2 }));
  expect(ui.textContent).toContain("second command");
  expect(ui.textContent).not.toContain("deploy");
  await act(async () => { button(t("schedule.list.previous")).click(); });
  expect(ui.textContent).toContain("deploy");
  expect(ui.textContent).not.toContain("second command");
});

it("빈 명령을 제출하면 입력에 초점과 오류를 연결하고 유효하게 고친 뒤 Enter로 예약한다", async () => {
  useWorkbenchStore.setState({ panes: {
    leaf: { leafId: "leaf", viewId: "view", sessionId: "sess-1", workloadId: "workload-1", title: "shell", cwd: "/repo", phase: "live", error: null, usage: null, flowBlocked: false },
  }, focusedLeafId: "leaf" });
  const create = vi.fn().mockResolvedValue({ schedule_id: "sch-1" });
  const ui = await render({ scheduleCreate: create, scheduleList: vi.fn().mockResolvedValue([]), scheduleCancel: vi.fn() });
  const command = ui.querySelector<HTMLInputElement>("input.palette-input")!;
  const time = ui.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  const initialTime = time.value;
  const submit = [...ui.querySelectorAll("button")].find(button => button.textContent === t("schedule.submit"))!;
  act(() => { submit.focus(); submit.click(); });
  const alert = ui.querySelector('[role="alert"]')!;
  expect(alert.textContent).toBe(t("schedule.error.command"));
  expect(document.activeElement === command).toBe(true);
  expect(command.getAttribute("aria-invalid")).toBe("true");
  expect(alert.id).toBeTruthy();
  expect(command.getAttribute("aria-describedby")).toBe(alert.id);
  expect(time.hasAttribute("aria-invalid")).toBe(false);
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(command, value);
    command.dispatchEvent(new Event("input", { bubbles: true }));
  });
  edit("한".repeat(1334));
  expect(command.getAttribute("aria-invalid")).toBe("true");
  expect(create).not.toHaveBeenCalled();
  edit("deploy");
  expect(ui.querySelector('[role="alert"]')).toBeNull();
  expect(command.hasAttribute("aria-invalid")).toBe(false);
  expect(command.hasAttribute("aria-describedby")).toBe(false);
  expect(time.value).toBe(initialTime);
  await act(async () => { command.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ command: "deploy", session_id: "sess-1" }));
});

it("실행 때 데몬이 거절할 터미널 제어 문자가 든 명령은 예약하지 않고 고칠 칸을 알려 준다", async () => {
  useWorkbenchStore.setState({ panes: {
    leaf: { leafId: "leaf", viewId: "view", sessionId: "sess-1", workloadId: "workload-1", title: "shell", cwd: "/repo", phase: "live", error: null, usage: null, flowBlocked: false },
  }, focusedLeafId: "leaf" });
  const create = vi.fn().mockResolvedValue({ schedule_id: "sch-1" });
  const ui = await render({ scheduleCreate: create, scheduleList: vi.fn().mockResolvedValue([]), scheduleCancel: vi.fn() });
  const command = ui.querySelector<HTMLInputElement>("input.palette-input")!;
  const submit = [...ui.querySelectorAll("button")].find(button => button.textContent === t("schedule.submit"))!;
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(command, value);
    command.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // 예약 실행의 PTY 쓰기는 CR/LF를 제외한 ASCII 제어 문자를 한 바이트도 쓰기 전에 거절한다
  // (inject.rs checked_text_bytes) — 예약은 만들어 두고 실행 시각에 건너뛰는 대신 여기서 막는다.
  for (const control of ["\t", "\u0003", "\u001b", "\u007f"]) {
    const text = `echo a${control}b`;
    edit(text);
    expect(command.value).toBe(text);
    act(() => { submit.click(); });
    expect(create).not.toHaveBeenCalled();
    expect(ui.querySelector('[role="alert"]')?.textContent).toBe(t("schedule.error.control"));
    expect(document.activeElement === command).toBe(true);
    expect(command.getAttribute("aria-invalid")).toBe("true");
  }
  edit("echo ab");
  expect(ui.querySelector('[role="alert"]')).toBeNull();
  expect(command.hasAttribute("aria-invalid")).toBe(false);
  await act(async () => { command.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ command: "echo ab", session_id: "sess-1" }));
});

it("과거 시각으로 예약하면 시각 입력에 오류와 초점을 연결하고 명령을 유지한 채 수정할 수 있다", async () => {
  useWorkbenchStore.setState({ panes: {
    leaf: { leafId: "leaf", viewId: "view", sessionId: "sess-1", workloadId: "workload-1", title: "shell", cwd: "/repo", phase: "live", error: null, usage: null, flowBlocked: false },
  }, focusedLeafId: "leaf" });
  const create = vi.fn().mockResolvedValue({ schedule_id: "sch-1" });
  const ui = await render({ scheduleCreate: create, scheduleList: vi.fn().mockResolvedValue([]), scheduleCancel: vi.fn() });
  const command = ui.querySelector<HTMLInputElement>("input.palette-input")!;
  const time = ui.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(command, "deploy");
    command.dispatchEvent(new Event("input", { bubbles: true }));
    setValue.call(time, "2000-01-01T12:00");
    time.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = [...ui.querySelectorAll("button")].find(button => button.textContent === t("schedule.submit"))!;
  act(() => { submit.focus(); submit.click(); });
  expect(create).not.toHaveBeenCalled();
  const alert = ui.querySelector('[role="alert"]')!;
  expect(alert.textContent).toBe(t("schedule.error.past"));
  expect(document.activeElement === time).toBe(true);
  expect(time.getAttribute("aria-invalid")).toBe("true");
  expect(time.getAttribute("aria-describedby")).toBe(alert.id);
  // 다른 잘못된 값으로 바꿔도 오류 연결을 유지하고 새 사유를 알린다.
  for (const [value, reason] of [["", "invalidTime"], ["2100-01-01T12:00", "tooFar"]]) {
    act(() => {
      setValue.call(time, value);
      time.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(ui.querySelector('[role="alert"]')?.textContent).toBe(t("schedule.error." + reason));
    expect(time.getAttribute("aria-invalid")).toBe("true");
    expect(time.getAttribute("aria-describedby")).toBe(alert.id);
    expect(command.value).toBe("deploy");
    expect(create).not.toHaveBeenCalled();
  }
  const quick = [...ui.querySelectorAll("button")].find(button => button.textContent === t("schedule.quick.1m"))!;
  act(() => { quick.click(); });
  expect(ui.querySelector('[role="alert"]')).toBeNull();
  expect(time.hasAttribute("aria-invalid")).toBe(false);
  expect(time.hasAttribute("aria-describedby")).toBe(false);
  expect(command.value).toBe("deploy");
  await act(async () => { submit.click(); });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ command: "deploy", session_id: "sess-1" }));
});

it("연속 제출에도 같은 예약을 한 번만 만든다", async () => {
  const now = new Date(2026, 9, 20, 14, 5, 59, 980).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  useWorkbenchStore.setState({ panes: {
    leaf: { leafId: "leaf", viewId: "view", sessionId: "sess-1", workloadId: "workload-1", title: "shell", cwd: "/repo", phase: "live", error: null, usage: null, flowBlocked: false },
  }, focusedLeafId: "leaf" });
  let finish!: (result: { schedule_id: string }) => void;
  const create = vi.fn((_params: Parameters<ScheduleDialogClient["scheduleCreate"]>[0]) =>
    new Promise<{ schedule_id: string }>(resolve => { finish = resolve; }));
  const client: ScheduleDialogClient = {
    scheduleCreate: create, scheduleList: vi.fn().mockResolvedValue([]), scheduleCancel: vi.fn(),
  };
  const ui = await render(client);
  const quick = [...ui.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === t("schedule.quick.1m"))!;
  act(() => { quick.click(); });
  const input = ui.querySelector<HTMLInputElement>('input[aria-label="' + t("schedule.command") + '"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input, "deploy");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = [...ui.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === t("schedule.submit"))!;
  act(() => { submit.click(); submit.click(); });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith({ session_id: "sess-1", command: "deploy", fire_at_ms: now + 60_020 });
  await act(async () => { finish({ schedule_id: "sch-1" }); });
});

it.each([
  ["ko", /오후\s3:45:46/],
  ["en", /3:45:46\sPM/],
] as const)("같은 시각에 보낸 두 날의 기록을 앱 언어의 날짜와 시각으로 구분한다 (%s)", async (language, time) => {
  // 한국어 화면에 "3:45:46 PM"이 섞여 나왔다.
  useI18nStore.setState({ language });
  const at = new Date(2026, 11, 8, 15, 45, 46).getTime();
  const nextDay = new Date(2026, 11, 9, 15, 45, 46).getTime();
  const fired: ScheduledCommand = { ...pending, status: "fired", attempts: 1, fire_at_ms: at, fired_at_ms: at };
  const client: ScheduleDialogClient = {
    scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn().mockResolvedValue([
      fired, { ...fired, schedule_id: "sch-2", fire_at_ms: nextDay, fired_at_ms: nextDay },
    ]),
  };
  const ui = await render(client);
  const labels = [...ui.querySelectorAll(".schedule-fired .schedule-when")].map(node => node.textContent);
  expect(new Set(labels).size).toBe(2);
  for (const date of [new Date(at), new Date(nextDay)]) {
    expect(labels).toContain(`${date.toLocaleDateString(language)} ${date.toLocaleTimeString(language)}`);
  }
  for (const label of labels) expect(label).toMatch(time);
});
