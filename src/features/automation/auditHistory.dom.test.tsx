import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useAuditHistory } from "./auditHistory";

it("구버전 기록 재조회 실패 후 재시도하면 첫 항목이 같아도 만료된 기록을 제거한다", async () => {
  const head = { rule_id: "r", event_id: "new", change: "fired" as const, at_ms: 2 };
  const expired = { ...head, event_id: "old", at_ms: 1 };
  const client = { automationHistoryPage: vi.fn()
    .mockResolvedValueOnce({ history: [head, expired], pending_save: false })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ history: [head], pending_save: false }) };
  function History() {
    const { status, history, reload } = useAuditHistory(client, true, [head]);
    return <button onClick={reload}>{status} {history.map(e => e.event_id).join(",")}</button>;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<History />));
    const reload = host.querySelector("button")!;
    expect(reload.textContent).toBe("ready new,old");
    await act(async () => reload.click());
    expect(reload.textContent).toBe("failed new,old");
    await act(async () => reload.click());
    expect(reload.textContent).toBe("ready new");
  } finally {
    act(() => root.unmount());
  }
});
