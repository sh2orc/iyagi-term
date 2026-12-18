import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SettingsPage } from "../../app/SettingsPage";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { HostClientManager } from "../bridge/hostClients";
import { MockDaemonClient } from "../daemon/mockClient";

it("이름 저장 실패 후 Esc로 입력칸을 나가면 초안을 유지하고 Enter로 재시도할 수 있다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const original = useWorkbenchStore.getState();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const hosts = [{ host_id: "mini", name: "Mini", direct_addr: "mini:1234", color: "blue" }];
  const rename = vi.fn().mockRejectedValueOnce(new Error("rename failed")).mockResolvedValueOnce(undefined);
  const manager = {
    hosts: () => hosts, has: () => true, subscribe: () => () => {}, refresh: async () => {}, rename,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    useWorkbenchStore.setState({ settingsGroup: "hosts", modal: null });
    await act(async () => root.render(<SettingsPage client={client} platform="darwin" hosts={manager} />));
    const field = container.querySelector<HTMLInputElement>('[data-host-id="mini"] input')!;
    const press = (key: string) => act(async () => {
      field.focus();
      field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    act(() => {
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Studio");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Enter");
    expect(container.textContent).toContain("rename failed");
    await press("Escape");
    expect(document.activeElement).toBe(container.querySelector("#settings-title"));
    expect(rename).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("rename failed");
    expect(field.value).toBe("Studio");
    await press("Enter");
    expect(rename.mock.calls).toEqual([["mini", "Studio"], ["mini", "Studio"]]);
  } finally {
    act(() => root.unmount());
    container.remove();
    client.dispose();
    useWorkbenchStore.setState(original, true);
    vi.unstubAllGlobals();
  }
});
