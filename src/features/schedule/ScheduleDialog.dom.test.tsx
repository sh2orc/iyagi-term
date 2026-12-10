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
