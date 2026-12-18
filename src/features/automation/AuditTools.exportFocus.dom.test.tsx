import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AutomationHistorySlice } from "../../generated/AutomationHistorySlice";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { AuditTools } from "./AuditTools";
import type { AutomationPageClient } from "./AutomationPage";

registerCatalog("automationPage", automationPageCatalog);

it("기록 갱신 중 키보드로 내보내기를 취소하면 갱신 후 같은 형식 버튼으로 초점이 돌아간다", async () => {
  const page: AutomationHistorySlice = {
    history: [], total: 1, matched: 1, revision: "v1", pending_save: false,
    retention_days: 0, next_before: null, catalog: [], catalog_next: null,
  };
  const client = { automationHistoryQuery: () => new Promise(() => {}) } as unknown as AutomationPageClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (data?: AutomationHistorySlice) =>
    root.render(<AuditTools client={client} filter={{}} page={data} reload={vi.fn()} />);
  try {
    act(() => render(page));
    const group = host.querySelector('[role="group"]')!;
    const json = group.querySelectorAll("button")[1];
    json.focus();
    act(() => json.click());
    const cancel = group.querySelectorAll("button")[2];
    expect(document.activeElement).toBe(cancel);
    act(() => render());
    await act(async () => cancel.click());
    expect(json.disabled).toBe(true);
    act(() => render({ ...page, revision: "v2" }));
    expect(json.disabled).toBe(false);
    expect(document.activeElement).toBe(json);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
