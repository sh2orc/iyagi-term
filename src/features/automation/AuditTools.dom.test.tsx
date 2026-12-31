import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AutomationHistorySlice } from "../../generated/AutomationHistorySlice";
import { t } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { AuditTools } from "./AuditTools";
import type { AutomationPageClient } from "./AutomationPage";

registerCatalog("automationPage", automationPageCatalog);

it("연결을 교체하면 이전 기록의 다운로드를 취소하고 같은 버전의 새 기록을 내보낼 수 있다", async () => {
  const page: AutomationHistorySlice = {
    history: [{ event_id: "1", at_ms: 100, change: "updated", rule_id: "rule", reason_code: "approved" }],
    total: 1, matched: 1, revision: "v1", pending_save: false, retention_days: 0,
    next_before: null, catalog: [], catalog_next: null,
  };
  let finish!: (page: AutomationHistorySlice) => void;
  const previous = { automationHistoryQuery: () => new Promise(resolve => { finish = resolve; }) } as unknown as AutomationPageClient;
  const current = { automationHistoryQuery: vi.fn().mockResolvedValue(page) } as unknown as AutomationPageClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (client: AutomationPageClient) =>
    root.render(<AuditTools client={client} filter={{}} page={page} reload={vi.fn()} />);
  vi.useFakeTimers();
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    await act(async () => render(previous));
    const json = host.querySelectorAll("button")[1];
    await act(async () => json.click());
    await act(async () => render(current));
    await act(async () => finish(page));
    expect(download).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("automation.history.exportCancelled"));
    await act(async () => json.click());
    expect(current.automationHistoryQuery).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    download.mockRestore();
  }
});

it("기록 내보내기 취소 후 다운로드가 차단되면 권한 확인을 안내하고 재시도할 수 있다", async () => {
  const page: AutomationHistorySlice = {
    history: [{ event_id: "1", at_ms: 100, change: "updated", rule_id: "rule", reason_code: "approved" }],
    total: 1, matched: 1, revision: "v1", pending_save: false, retention_days: 0,
    next_before: null, catalog: [], catalog_next: null,
  };
  let finish!: (page: AutomationHistorySlice) => void;
  const query = vi.fn().mockResolvedValue(page)
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const client = { automationHistoryQuery: query } as unknown as AutomationPageClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.useFakeTimers();
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    .mockImplementationOnce(() => { throw new DOMException("Blocked", "NotAllowedError"); });
  try {
    await act(async () => root.render(<AuditTools client={client} filter={{}} page={page} reload={vi.fn()} />));
    const group = host.querySelector('[role="group"]')!;
    const csv = group.querySelector("button")!;
    await act(async () => csv.click());
    await act(async () => group.querySelectorAll("button")[2].click());
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("automation.history.exportCancelled"));
    await act(async () => finish(page));
    expect(download).not.toHaveBeenCalled();

    await act(async () => csv.click());
    expect(download).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.history.downloadError"));
    expect(csv.disabled).toBe(false);
    await act(async () => csv.click());
    expect(download).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("automation.history.exported", { n: 1 }));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    download.mockRestore();
  }
});

// 실제 브라우저에서 Enter keydown을 막으면 단추의 클릭이 생기지 않는다(automation-history-privacy.spec.ts).
it("기록 도구의 단추는 누르고 있는 Enter의 반복을 받지 않는다: 내보내기와 확인을 여는 단추, 키 전파를 끊는 확인창 안까지", async () => {
  const page: AutomationHistorySlice = {
    history: [{ event_id: "1", at_ms: 100, change: "updated", rule_id: "rule", reason_code: "approved" }],
    total: 1, matched: 1, revision: "v1", pending_save: false, retention_days: 0,
    next_before: null, catalog: [], catalog_next: null,
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<AuditTools client={{} as AutomationPageClient} filter={{}} page={page} reload={vi.fn()} />));
    const named = (name: string) => [...host.querySelectorAll("button")].find(button => button.textContent === name)!;
    const targets = [named(t("automation.history.download", { format: "CSV" })), named(t("automation.history.clear")),
      host.querySelector("dialog button")!];
    const stopped = (repeat: boolean) => targets.map(target => {
      const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
      act(() => { target.dispatchEvent(event); });
      return event.defaultPrevented;
    });
    expect(stopped(true)).toEqual([true, true, true]);
    expect(stopped(false)).toEqual([false, false, false]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
