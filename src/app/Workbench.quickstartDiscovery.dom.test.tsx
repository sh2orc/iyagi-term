import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { getManagedRunDeps, setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it("distinguishes a failed CLI scan from an empty result and retries it", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let rejectScan!: (error: Error) => void;
  let completeRetry!: (candidates: []) => void;
  const firstScan = new Promise<never>((_, reject) => { rejectScan = reject; });
  const retry = new Promise<[]>((resolve) => { completeRetry = resolve; });
  const listClis = vi.fn().mockReturnValueOnce(firstScan).mockReturnValueOnce(retry);
  try {
    setManagedRunDeps({ client, probe: { listClis, queryVersion: async () => null } });
    useWorkbenchStore.getState().addTab("empty-discovery", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const status = () => host.querySelector(".empty-quickstart [role='status']")?.textContent;
    expect(status()).toBe(t("app.empty.cliDetecting"));

    await act(async () => rejectScan(new Error("probe unavailable")));
    expect(status()).toBe(t("app.empty.cliDetectionFailed"));
    expect(host.textContent).not.toContain(t("app.empty.cliNone"));
    const button = [...host.querySelectorAll<HTMLButtonElement>(".empty-quickstart button")]
      .find((item) => item.textContent === t("app.empty.cliRetry"));
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(listClis).toHaveBeenCalledTimes(2);
    expect(status()).toBe(t("app.empty.cliDetecting"));

    await act(async () => completeRetry([]));
    expect(host.textContent).toContain(t("app.empty.cliNone"));
    expect(status()).toBe(t("app.empty.cliNone"));
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
  }
});
