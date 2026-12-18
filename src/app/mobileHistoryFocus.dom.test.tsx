import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SessionController } from "../features/terminal/sessionController";
import { useWorkbenchStore } from "../store/workbenchStore";
import { App } from "./App";

it("좁은 창에서 설정 링크를 뒤로·앞으로 이동하면 표시된 화면의 제목에 초점을 둔다", async () => {
  const previous = useWorkbenchStore.getState();
  const width = window.innerWidth, state = history.state, url = location.href, title = document.title;
  const restore = vi.spyOn(SessionController.prototype, "restoreWorkspace").mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const settle = () => act(async () => { await vi.dynamicImportSettled(); });
  try {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    useWorkbenchStore.getState().addTab("home", "Home");
    history.replaceState(null, "", "/");
    await act(async () => root.render(<App />));
    await settle();
    expect(host.querySelector(".mobile-home-header h1")).not.toBeNull();
    expect(document.activeElement === document.body).toBe(true);
    await act(async () => {
      history.pushState(null, "", "#settings-title");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await settle();
    await settle(); // Workbench 다음에 설정 화면을 불러온다.
    expect(document.activeElement?.id).toBe("settings-title");
    await act(async () => history.back());
    await settle();
    expect(location.hash).toBe("");
    expect(document.activeElement?.matches(".mobile-home-header h1")).toBe(true);
    await act(async () => history.forward());
    await settle();
    expect(location.hash).toBe("#settings-title");
    await settle(); // Workbench 다음에 설정 화면을 불러온다.
    expect(document.activeElement?.id).toBe("settings-title");
  } finally {
    act(() => root.unmount());
    host.remove();
    restore.mockRestore();
    useWorkbenchStore.setState(previous, true);
    history.replaceState(state, "", url);
    document.title = title;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  }
});
