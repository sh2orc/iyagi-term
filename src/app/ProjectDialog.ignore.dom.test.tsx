import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ProjectDialog } from "./ProjectDialog";
import { t } from "../i18n";

async function open(failed: boolean) {
  const projects = {
    id: "default", name: "Default", failed: () => failed, subscribe: () => () => undefined,
    list: async () => [], ignoreIssue: vi.fn(),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => useWorkbenchStore.getState().openModal({ kind: "projects" }));
  await act(async () => root.render(
    <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
      <ProjectDialog />
    </ControllerContext.Provider>,
  ));
  const ignore = () => [...host.querySelectorAll("button")].find(button => button.textContent === t("project.ignore"));
  return { projects, host, ignore, close: () => { act(() => root.unmount()); host.remove(); useWorkbenchStore.getState().closeModal(); } };
}

it("저장 실패 안내 옆의 ‘무시하고 닫기’는 안내를 거둔 뒤 창을 닫는다", async () => {
  const dialog = await open(true);
  try {
    expect(dialog.host.querySelector("#project-error")?.textContent).toContain(t("project.failed"));
    const ignore = dialog.ignore()!;
    expect(ignore.getAttribute("aria-describedby")).toBe("project-error");
    // 창을 닫을 때 안내가 이미 걷혀 있어야 한다(초점이 사라질 안내 단추로 돌아가지 않게).
    dialog.projects.ignoreIssue.mockImplementation(() => expect(useWorkbenchStore.getState().modal?.kind).toBe("projects"));
    act(() => ignore.click());
    expect(dialog.projects.ignoreIssue).toHaveBeenCalledOnce();
    expect(useWorkbenchStore.getState().modal).toBeNull();
  } finally {
    dialog.close();
  }
});

it.each([
  ["배치 편집에서는 화면 제목", '<h1 id="layout-editor-title" tabindex="-1"></h1><div class="tab-bar"><div role="tab" aria-selected="true" tabindex="0"></div></div>', "#layout-editor-title"],
  ["그 밖에는 선택된 탭", '<div class="tab-bar"><div role="tab" aria-selected="false" tabindex="-1"></div><div role="tab" aria-selected="true" tabindex="0"></div></div>', '[aria-selected="true"]'],
])("‘무시하고 닫기’는 사라지는 안내 단추 대신 초점을 보낸다: %s", async (_name, markup, target) => {
  const page = document.body.appendChild(document.createElement("div"));
  page.innerHTML = markup;
  const dialog = await open(true);
  try {
    act(() => dialog.ignore()!.click());
    expect(document.activeElement).toBe(page.querySelector(target));
  } finally {
    dialog.close();
    page.remove();
  }
});

it("저장 실패가 없으면 ‘무시하고 닫기’를 두지 않는다", async () => {
  const dialog = await open(false);
  try {
    expect(dialog.host.querySelector("#project-error")).toBeNull();
    expect(dialog.ignore()).toBeUndefined();
  } finally {
    dialog.close();
  }
});
