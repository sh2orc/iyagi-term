import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { t, translate } from "../i18n";
import { automationCatalog } from "../i18n/automationCatalog";
import { defaultForm } from "../features/automation/automationForm";
import { useAutomationStore } from "../features/automation/automationStore";
import type { SessionController } from "../features/terminal/sessionController";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

const GOAL = "토큰 갱신 흐름을 검토하고 테스트를 고친다";
const KEYS = ["quitTitle", "quitDescription", "quitDiscard", "quitDiscardHint"].map(key => "automation.leave." + key);

async function open(controller: Partial<SessionController>) {
  useAutomationStore.setState({ draft: { ...defaultForm(null, 0), textMode: "ai", goal: GOAL, name: "배포 전 점검" } });
  useWorkbenchStore.setState({ modal: { kind: "quit", sessions: 0, draftLoss: true } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(
    <ControllerContext.Provider value={{ quitPending: false, ...controller } as SessionController}>
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>,
  ));
  const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent?.includes(label))!;
  return { host, button, close: () => { act(() => root.unmount()); host.remove(); } };
}

afterEach(() => {
  useWorkbenchStore.setState({ modal: null });
  useAutomationStore.setState({ draft: null });
});

it("종료 전 초안 손실 경고는 초안이 있다는 사실만 알리고 내용은 보이지 않는다", async () => {
  const view = await open({});
  try {
    const dialog = view.host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-labelledby")).toBe("quit-title");
    expect(dialog.getAttribute("aria-describedby")).toBe("quit-description");
    expect(dialog.querySelector("#quit-title")?.textContent).toBe(t("automation.leave.quitTitle"));
    expect(dialog.querySelector("#quit-description")?.textContent).toBe(t("automation.leave.quitDescription"));
    expect(view.button(t("automation.leave.quitDiscard")).textContent).toContain(t("automation.leave.quitDiscardHint"));
    // 기본 초점은 취소다: Enter를 한 번 더 눌러도 초안을 버리지 않는다.
    expect(document.activeElement).toBe(view.button(t("quit.cancel")));
    // 터미널을 묻는 선택지는 이 경고에 없다.
    expect(dialog.textContent).not.toContain(t("quit.keep"));
    expect(dialog.textContent).not.toContain(t("quit.remember"));
    // 번역이 빠져 키가 그대로 보이지 않고, 목표와 이름은 화면 어디에도 없다.
    expect(dialog.textContent).not.toContain("automation.leave.");
    expect(document.body.innerHTML).not.toContain(GOAL);
    expect(document.body.innerHTML).not.toContain("배포 전 점검");
  } finally {
    view.close();
  }
});

it.each(["ko", "en"] as const)("경고 문구는 자동 입력 화면을 열지 않아도 읽을 수 있다 (%s)", language => {
  for (const key of KEYS) {
    expect(automationCatalog.keys).toContain(key);
    expect(translate(language, key)).not.toBe(key);
  }
});

it("취소와 Esc는 종료를 취소하고, 진행 중에는 취소하지 않는다", async () => {
  let finish!: () => void;
  const cancelQuit = vi.fn();
  const continueQuit = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const view = await open({ cancelQuit, continueQuit });
  try {
    act(() => view.button(t("quit.cancel")).click());
    expect(cancelQuit).toHaveBeenCalledTimes(1);
    const escape = () => act(() => {
      view.button(t("quit.cancel")).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    escape();
    expect(cancelQuit).toHaveBeenCalledTimes(2);
    expect(continueQuit).not.toHaveBeenCalled();

    // 종료를 고르면 원래의 종료 결정으로 넘긴다. 끝날 때까지 두 단추를 잠그고 다시 누를 수 없다.
    act(() => view.button(t("automation.leave.quitDiscard")).click());
    expect(continueQuit).toHaveBeenCalledTimes(1);
    expect(view.button(t("automation.leave.quitDiscard")).disabled).toBe(true);
    expect(view.button(t("quit.cancel")).disabled).toBe(true);
    expect(document.activeElement).toBe(view.host.querySelector('[role="dialog"]'));
    escape();
    expect(cancelQuit).toHaveBeenCalledTimes(2);

    // 종료하지 못해 경고가 남으면 이유를 알리고 다시 고를 수 있게 초점을 취소로 돌려준다.
    await act(async () => finish());
    expect(view.host.querySelector("#quit-description")?.textContent).toBe(t("quit.exitFailed"));
    expect(view.button(t("quit.cancel")).disabled).toBe(false);
    expect(document.activeElement).toBe(view.button(t("quit.cancel")));
  } finally {
    view.close();
  }
});

it("터미널을 물어야 하면 같은 자리에서 터미널 선택 창으로 바뀐다", async () => {
  const continueQuit = vi.fn(() => {
    useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 2 });
    return null;
  });
  const view = await open({ continueQuit });
  try {
    act(() => view.button(t("automation.leave.quitDiscard")).click());
    expect(view.host.querySelector("#quit-title")?.textContent).toBe(t("quit.title"));
    expect(view.host.textContent).toContain(t("quit.running", { n: 2 }));
    expect(view.host.textContent).toContain(t("quit.keep"));
    expect(view.host.textContent).not.toContain(t("automation.leave.quitDiscard"));
  } finally {
    view.close();
  }
});
