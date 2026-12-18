import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";

it("인코딩된 설정 링크를 열고 잘못된 주소에서도 입력과 방문 기록을 보존해 복귀한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const original = useWorkbenchStore.getState();
  const url = location.href;
  const state = history.state;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    history.replaceState(null, "", "/index.html?preview=1#settings/unknown-group");
    // 앱 모듈이 처음 로드될 때 주소를 읽는다.
    const { App } = await import("./App");
    await act(async () => root.render(<App />));
    await act(async () => vi.dynamicImportSettled());
    expect(container.querySelector('.settings-nav [aria-current="page"] span')?.textContent).toBe(t("settings.general"));
    expect(container.querySelector('.toast[role="status"]')?.textContent).toBe(t("settings.unknownGroup"));
    expect(location.hash).toBe("#settings/general");
    expect(location.search).toBe("?preview=1");
    const navigate = async (hash: string) => {
      await act(async () => {
        history.pushState(null, "", hash);
        window.dispatchEvent(new HashChangeEvent("hashchange", { newURL: location.href }));
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    };
    act(() => useWorkbenchStore.getState().setToast(null));
    await navigate("#settings/%73hortcuts");
    expect(container.querySelector('.settings-nav [aria-current="page"] span')?.textContent).toBe(t("settings.shortcuts"));
    expect(useWorkbenchStore.getState().toast).toBeNull();
    const input = container.querySelector<HTMLInputElement>(".shortcut-filter input[type=search]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Ctrl+PageDown");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await navigate("#settings/%E0%A4");
    expect(location.hash).toBe("#settings/general");
    expect(location.search).toBe("?preview=1");
    expect(container.querySelector('.toast[role="status"]')?.textContent).toBe(t("settings.unknownGroup"));

    await act(async () => history.back());
    expect(useWorkbenchStore.getState().settingsGroup).toBe("shortcuts");
    expect(container.querySelector<HTMLInputElement>(".shortcut-filter input[type=search]")?.value).toBe("Ctrl+PageDown");
    await act(async () => history.forward());
    expect(useWorkbenchStore.getState().settingsGroup).toBe("general");
    await act(async () => container.querySelector<HTMLButtonElement>(".settings-return")!.click());
    expect(container.querySelector(".settings-page")).toBeNull();
    expect(useWorkbenchStore.getState().page).toBe("terminal");
    expect(container.querySelector(".tab-bar")).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    history.replaceState(state, "", url);
    useWorkbenchStore.setState(original, true);
    vi.unstubAllGlobals();
  }
});
