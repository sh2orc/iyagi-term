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

  it("명령 입력 중 완료 기록 100건의 대상을 다시 조회하지 않고 창 이름 변경은 반영한다", async () => {
    let reads = 0;
    const items = Array.from({ length: 100 }, (_, i) => ({
      ...fired, schedule_id: String(i),
      get session_id() { reads++; return "sess-1"; },
    }));
    useWorkbenchStore.setState({ panes: {
      a: { leafId: "a", viewId: "view", sessionId: "sess-1", workloadId: null, title: "shell",
        cwd: null, phase: "live", error: null, usage: null, flowBlocked: false },
    } });
    const ui = await render({ scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn().mockResolvedValue(items) });
    expect(ui.querySelectorAll(".schedule-fired")).toHaveLength(100);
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
    expect(ui.querySelector(".schedule-fired .schedule-target")?.textContent).toBe("logs");
  });

  it("카운트다운과 명령 입력은 완료 기록의 시각을 다시 계산하지 않고 언어 변경은 반영한다", async () => {
    useI18nStore.setState({ language: "ko" });
    const client: ScheduleDialogClient = {
      scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn().mockResolvedValue([pending, fired]),
    };
    const ui = await render(client);
    const sentTime = () => ui.querySelector(".schedule-fired .schedule-when")?.textContent;
    expect(sentTime()).toBe(new Date(sentAt).toLocaleTimeString("ko"));
    const format = vi.spyOn(Date.prototype, "toLocaleTimeString");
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
    expect(client.scheduleList).toHaveBeenCalledTimes(1);

    act(() => useI18nStore.setState({ language: "en" }));
    expect(sentTime()).toBe(new Date(sentAt).toLocaleTimeString("en"));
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

it("다음 페이지의 예약을 표시하고 이전 페이지로 돌아간다", async () => {
  const second = { ...pending, schedule_id: "sch-2", command: "second command" };
  const client: ScheduleDialogClient = {
    scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn(),
    scheduleListPage: vi.fn(async params => params?.cursor === "next"
      ? { items: [second], nextCursor: null, paginationSupported: true }
      : { items: [pending], nextCursor: "next", paginationSupported: true }),
  };
  const ui = await render(client);
  const button = (label: string) => [...ui.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent === label)!;
  expect(ui.textContent).toContain("deploy");
  await act(async () => { button(t("schedule.list.next")).click(); });
  expect(ui.textContent).toContain("second command");
  expect(ui.textContent).not.toContain("deploy");
  await act(async () => { button(t("schedule.list.previous")).click(); });
  expect(ui.textContent).toContain("deploy");
  expect(ui.textContent).not.toContain("second command");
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
] as const)("보낸 시각은 시스템이 아닌 앱 언어로 쓴다 (%s)", async (language, time) => {
  // 한국어 화면에 "3:45:46 PM"이 섞여 나왔다.
  useI18nStore.setState({ language });
  const at = new Date(2026, 11, 8, 15, 45, 46).getTime();
  const fired: ScheduledCommand = { ...pending, status: "fired", attempts: 1, fire_at_ms: at, fired_at_ms: at };
  const client: ScheduleDialogClient = {
    scheduleCreate: vi.fn(), scheduleCancel: vi.fn(), scheduleList: vi.fn().mockResolvedValue([fired]),
  };
  const ui = await render(client);
  const when = ui.querySelector(".schedule-fired .schedule-when")?.textContent;
  expect(when).toBe(new Date(at).toLocaleTimeString(language));
  expect(when).toMatch(time);
});
