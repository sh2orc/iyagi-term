import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
import { appReloading, setAppReloading } from "../features/app/appReload";
import { defaultForm } from "../features/automation/automationForm";
import { useAutomationStore } from "../features/automation/automationStore";
import type { SessionController } from "../features/terminal/sessionController";
import { ControllerContext } from "./controllerContext";
import { ProjectDialog } from "./ProjectDialog";

const ai = (goal: string) => ({ ...defaultForm(null, 0), textMode: "ai" as const, goal });
const row = { id: "default", name: "Default", revision: "1", tabs: 1, bytes: 1024, updated_ms: 0 };
const other = { ...row, id: "0b4c5543-6f93-449d-837c-2d7f50ba8861", name: "Beta" };

// 데스크톱 앱의 웹뷰는 beforeunload를 보내지 않아 브라우저의 이탈 확인이 없다. 새로 열기·복원은 문서를 다시 로드하므로
// 저장하지 않는 AI 자동 입력 초안(비밀처럼 보이는 낱말)은 이 창이 떠나기 전에 알린다.
it("저장하지 않는 AI 초안은 새로 열기와 복원 앞에서만 알리고, 저장되는 초안에는 알리지 않는다", async () => {
  const projects = {
    id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
    list: vi.fn().mockResolvedValue([row, other]),
    // 처음에는 전환에 실패하고, 다음에는 성공한다(실제로는 여기서 문서를 다시 로드한다).
    open: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const notice = t("automation.leave.notStored");
  const rename = (value: string) => act(() => {
    const input = host.querySelector<HTMLInputElement>("#project-name")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const create = () => [...host.querySelectorAll<HTMLButtonElement>(".project-actions button")].find(button => button.textContent === t("project.create"))!;
  try {
    useAutomationStore.setState({ draft: ai("토큰 갱신 흐름을 검토하고 테스트를 고친다") });
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    expect(notice).not.toBe("automation.leave.notStored");
    // 이름이 그대로면 새 프로젝트를 열 수 없으므로 알릴 것도 없다.
    expect(host.textContent).not.toContain(notice);

    rename("다른 프로젝트");
    expect(host.querySelector('#project-create-draft[role="status"]')?.textContent).toBe(notice);
    expect(create().getAttribute("aria-describedby")).toContain("project-create-draft");

    // 복원 확인에서는 확인 문단 안에서 알린다(확인 단추가 그 문단을 설명으로 읽는다).
    act(() => host.querySelector<HTMLButtonElement>("li button")!.click());
    expect(host.querySelector("#project-create-draft")).toBeNull();
    expect(host.querySelector("#project-confirm")?.textContent).toContain(notice);
    act(() => host.querySelector<HTMLButtonElement>('[role="group"] button')!.click());

    // 삭제는 문서를 떠나지 않는다.
    act(() => host.querySelectorAll<HTMLButtonElement>("li")[1].querySelectorAll("button")[1].click());
    expect(host.querySelector("#project-confirm")).not.toBeNull();
    expect(host.textContent).not.toContain(notice);
    act(() => host.querySelector<HTMLButtonElement>('[role="group"] button')!.click());

    // 낱말을 고쳐 저장되는 초안이 되면 경고를 거둔다.
    expect(host.querySelector("#project-create-draft")).not.toBeNull();
    act(() => useAutomationStore.setState({ draft: ai("기본 테스트를 돌리고 실패를 고친다") }));
    expect(host.textContent).not.toContain(notice);
    expect(create().getAttribute("aria-describedby") ?? "").not.toContain("project-create-draft");
    act(() => useAutomationStore.setState({ draft: ai("Run the basic tests and fix what fails") }));
    expect(host.querySelector("#project-create-draft")).not.toBeNull();

    // 전환에 실패하면 문서를 떠나지 않으므로, 그 뒤의 새로고침은 브라우저가 다시 묻는다.
    expect(appReloading()).toBe(false);
    await act(async () => create().click());
    expect(projects.open).toHaveBeenCalledTimes(1);
    expect(appReloading()).toBe(false);
    // 전환에 성공하면 앱이 스스로 다시 로드하는 중이다: 이 창이 이미 알렸으므로 이탈 확인을 겹쳐 띄우지 않는다.
    await act(async () => create().click());
    expect(projects.open).toHaveBeenCalledTimes(2);
    expect(appReloading()).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    useAutomationStore.setState({ draft: null });
    setAppReloading(false);
  }
});
