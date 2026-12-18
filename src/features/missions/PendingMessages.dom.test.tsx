import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { PendingMessages } from "./PendingMessages";
import { getMessageJournal } from "./messageJournal";
import { click, fakeMessage, fakeMission, flushAsync, pressKey, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

it("상위 화면만 갱신되면 대기 목록의 날짜를 다시 계산하지 않고 최신 선택 동작을 사용한다", async () => {
  const mission = fakeMission();
  const messages = Array.from({ length: 200 }, () => fakeMessage(mission.id, "user", { delivery: "unknown" }));
  seedStore({ missions: [mission], messages });
  const recipients = messages.map(message => ({ taskId: null, sourceId: message.id }));
  const list = vi.spyOn(getMessageJournal(), "list").mockResolvedValue({ recipients, invalid: 0 });
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  const first = vi.fn(), latest = vi.fn();
  const ui = renderUi(<PendingMessages missionId={mission.id} onOpen={first} />);
  try {
    await flushAsync();
    click(ui.container.querySelector("summary")!);
    expect(format).toHaveBeenCalledTimes(messages.length);
    format.mockClear();
    ui.rerender(<PendingMessages missionId={mission.id} onOpen={latest} />);
    expect(format).toHaveBeenCalledTimes(0);

    act(() => seedStore({ messages: [{ ...messages[0], delivery: "delivered" }] }));
    expect(ui.container.querySelectorAll("li button")).toHaveLength(messages.length - 1);
    click(ui.container.querySelector("li button")!);
    expect(latest).toHaveBeenCalledWith(recipients[1]);
    expect(first).not.toHaveBeenCalled();
    await flushAsync();
  } finally {
    ui.unmount();
    format.mockRestore();
    list.mockRestore();
  }
});

it.each(["수신자 있음", "빈 목록", "다른 버튼으로 이동"])("키보드 재조회 후 초점을 유지한다 (%s)", async scenario => {
  const hasRecipient = scenario !== "빈 목록";
  const mission = fakeMission();
  const recipients = hasRecipient ? [{ taskId: null, sourceId: null }] : [];
  const list = vi.spyOn(getMessageJournal(), "list")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ recipients, invalid: 0 });
  const ui = renderUi(<nav>
    <button type="button">결과</button>
    <PendingMessages missionId={mission.id} onOpen={vi.fn()} />
  </nav>);
  try {
    await flushAsync();
    const details = ui.container.querySelector("details")!;
    details.open = true;
    const retry = details.querySelector("button")!;
    retry.focus();
    expect(document.activeElement).toBe(retry);
    click(retry);
    const moved = scenario === "다른 버튼으로 이동";
    if (moved) ui.container.querySelector<HTMLButtonElement>("nav > button")!.focus();
    await flushAsync();
    expect(retry.isConnected).toBe(false);
    const target = ui.container.querySelector(hasRecipient && !moved ? "li button" : "nav > button")!;
    expect(document.activeElement).toBe(target);
    if (hasRecipient && !moved) {
      pressKey(target, "Escape");
      expect(details.open).toBe(false);
      expect(document.activeElement).toBe(details.querySelector("summary"));
    }
  } finally {
    ui.unmount();
    list.mockRestore();
  }
});
