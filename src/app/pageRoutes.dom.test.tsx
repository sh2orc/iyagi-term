import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { LayoutEditorPage } from "./pageRoutes";

vi.mock("./LayoutEditorPage", () => { throw new Error("offline"); });

it("화면 로딩 실패 시 초점이 이동한 복귀 버튼에 오류 설명을 연결하고 터미널로 돌아간다", async () => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    previous.setPage("layout");
    await act(async () => {
      root.render(<Suspense fallback={null}><LayoutEditorPage platform="darwin" /></Suspense>);
    });
    await act(async () => { await vi.dynamicImportSettled(); });
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(t("app.pageLoadFailed"));
    const back = host.querySelector("button")!;
    expect(document.activeElement).toBe(back);
    expect(back.textContent).toBe(t("settings.return"));
    expect(document.getElementById(back.getAttribute("aria-describedby") ?? "")).toBe(alert);
    act(() => back.click());
    expect(useWorkbenchStore.getState().page).toBe("terminal");
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState(previous, true);
  }
});
