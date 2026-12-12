import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { ScheduleDialog, type ScheduleDialogClient } from "./ScheduleDialog";
import { useScheduleStore } from "./scheduleStore";

it("keeps new command drafts typed while an earlier reservation is being created", async () => {
  const previousWorkbench = useWorkbenchStore.getState();
  const previousSchedule = useScheduleStore.getState();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkbenchStore.setState({ panes: {
    leaf: { leafId: "leaf", viewId: "view", sessionId: "session", workloadId: null,
      title: "shell", cwd: "/repo", phase: "live", error: null, usage: null, flowBlocked: false },
  }, focusedLeafId: "leaf" });
  let finish!: (result: { schedule_id: string }) => void;
  const create = vi.fn((_params: Parameters<ScheduleDialogClient["scheduleCreate"]>[0]) =>
    new Promise<{ schedule_id: string }>((resolve) => { finish = resolve; }));
  const client: ScheduleDialogClient = {
    scheduleCreate: create, scheduleList: vi.fn().mockResolvedValue([]), scheduleCancel: vi.fn(),
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<ScheduleDialog client={client} />); });
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${t("schedule.command")}"]`)!;
    const submit = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === t("schedule.submit"))!;
    const edit = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const complete = async () => act(async () => { finish({ schedule_id: "reservation" }); });

    edit("first command");
    act(() => submit.click());
    expect(create.mock.calls[0][0]).toMatchObject({ session_id: "session", command: "first command" });
    edit("next command");
    await complete();
    expect(input.value).toBe("next command");

    act(() => submit.click());
    edit("temporary text");
    edit("next command");
    await complete();
    expect(input.value).toBe("next command");

    act(() => submit.click());
    await complete();
    expect(input.value).toBe("");
    expect(create).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    useWorkbenchStore.setState(previousWorkbench);
    useScheduleStore.setState(previousSchedule);
    vi.unstubAllGlobals();
  }
});
