import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { SessionController } from "../features/terminal/sessionController";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it("한 번에 바뀐 토스트는 모두 공지하고 마지막 안내만 닫기 버튼에 표시한다", async () => {
  const previous = useWorkbenchStore.getState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const { setToast } = useWorkbenchStore.getState();
    act(() => setToast("이전 안내"));
    const status = host.querySelector('.toast[role="status"]')!;
    act(() => { setToast("첫 결과"); setToast("둘째 결과"); setToast("마지막 결과"); });
    expect(status.querySelector("button")?.textContent).toBe("마지막 결과");
    expect(status.textContent).toBe("첫 결과. 둘째 결과. 마지막 결과");
    act(() => setToast("마지막 결과"));
    expect(status.textContent).toBe("마지막 결과" + t("app.toast.repeated", { count: 2 }));
    act(() => { setToast("저장 실패"); setToast("저장 실패"); setToast("재시도 완료"); });
    expect(status.textContent).toBe(`저장 실패. ${t("app.toast.repeated", { count: 2 })} 재시도 완료`);
    act(() => setToast(null));
    expect(status.textContent).toBe("");
  } finally {
    act(() => root.unmount());
    host.remove();
    restore.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("배치 편집에서 토스트에 초점을 두고 Escape를 누르면 안내만 닫고 초점을 돌려준다", async () => {
  const previous = useWorkbenchStore.getState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const escape = () => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true,
    }));
  });
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => {
      useWorkbenchStore.getState().setPage("layout");
      await import("./LayoutEditorPage");
    });
    const origin = host.querySelector<HTMLInputElement>(".layout-roster-filter")!;
    origin.focus();
    act(() => useWorkbenchStore.getState().setToast("배치 저장 완료"));
    const dismiss = host.querySelector<HTMLButtonElement>('.toast[role="status"][aria-live="polite"] button')!;
    expect(dismiss.getAttribute("aria-label")).toBe(`배치 저장 완료 — ${t("app.toast.dismiss")}`);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    act(() => dismiss.click());
    expect(writeText).toHaveBeenCalledWith("배치 저장 완료");
    expect(useWorkbenchStore.getState().toast).toBeNull();
    Reflect.deleteProperty(navigator, "clipboard");
    act(() => useWorkbenchStore.getState().setToast("배치 저장 완료"));
    origin.focus();
    host.querySelector<HTMLButtonElement>(".toast .toast-dismiss")!.focus();
    escape();
    expect(useWorkbenchStore.getState().page).toBe("layout");
    expect(useWorkbenchStore.getState().toast).toBeNull();
    expect(document.activeElement).toBe(origin);
    escape();
    expect(useWorkbenchStore.getState().page).toBe("terminal");
  } finally {
    act(() => root.unmount());
    host.remove();
    restore.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});
