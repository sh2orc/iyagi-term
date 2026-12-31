import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ProjectDialog } from "./ProjectDialog";
import { t } from "../i18n";

const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve)); });

async function open(failed: boolean) {
  const projects = {
    id: "default", name: "Default", failed: () => failed, subscribe: () => () => undefined,
    list: async () => [], ignoreIssue: vi.fn(), overwrite: vi.fn(async (_state: unknown) => undefined),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => useWorkbenchStore.getState().openModal({ kind: "projects" }));
  await act(async () => root.render(
    <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
      <ProjectDialog />
    </ControllerContext.Provider>,
  ));
  // 처음의 목록 조회가 끝나야 단추가 풀린다.
  await flush();
  const button = (key: "project.overwrite" | "project.overwriteConfirm") =>
    [...host.querySelectorAll("button")].find(candidate => candidate.textContent === t(key));
  return { projects, host, button, close: () => { act(() => root.unmount()); host.remove(); useWorkbenchStore.getState().closeModal(); } };
}

it("‘이 창으로 덮어쓰기’는 첫 누름에 확인만 묻고, 한 번 더 눌러야 지금 배치로 덮어쓴다", async () => {
  const dialog = await open(true);
  try {
    const first = dialog.button("project.overwrite")!;
    expect(first.disabled).toBe(false);
    expect(first.getAttribute("aria-describedby")).toBe("project-error");
    act(() => first.click());
    expect(dialog.projects.overwrite).not.toHaveBeenCalled();

    act(() => dialog.button("project.overwriteConfirm")!.click());
    expect(dialog.projects.overwrite).toHaveBeenCalledOnce();
    expect(dialog.projects.overwrite).toHaveBeenCalledWith(useWorkbenchStore.getState());
    await flush();
    expect(dialog.host.querySelector("#project-save-status")?.textContent).toBe(t("project.saved"));
    // 다음에는 다시 확인부터 묻는다.
    expect(dialog.button("project.overwriteConfirm")).toBeUndefined();
  } finally {
    dialog.close();
  }
});

it("같은 누름의 연속(더블클릭·Enter 반복)과 초점이 떠난 뒤의 누름은 덮어쓰지 않는다", async () => {
  const dialog = await open(true);
  try {
    const press = (detail: number) => act(() => {
      (dialog.button("project.overwrite") ?? dialog.button("project.overwriteConfirm"))!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
    });
    press(1);
    press(2);
    expect(dialog.projects.overwrite).not.toHaveBeenCalled();
    const armed = dialog.button("project.overwriteConfirm")!;
    expect(armed.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true }))).toBe(false);

    act(() => { armed.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(dialog.button("project.overwriteConfirm")).toBeUndefined();
    press(1);
    expect(dialog.projects.overwrite).not.toHaveBeenCalled();
  } finally {
    dialog.close();
  }
});

it("덮어쓰기가 실패하면 실패 안내를 보이고 단추는 남는다", async () => {
  const dialog = await open(true);
  try {
    dialog.projects.overwrite.mockRejectedValue(new Error("revision"));
    act(() => dialog.button("project.overwrite")!.click());
    act(() => dialog.button("project.overwriteConfirm")!.click());
    await flush();
    expect(dialog.host.querySelector("#project-error")?.textContent).toContain(t("project.saveFailed"));
    expect(dialog.button("project.overwrite")!.disabled).toBe(false);
  } finally {
    dialog.close();
  }
});

it("저장 실패가 없으면 ‘이 창으로 덮어쓰기’를 두지 않는다", async () => {
  const dialog = await open(false);
  try {
    expect(dialog.button("project.overwrite")).toBeUndefined();
  } finally {
    dialog.close();
  }
});
