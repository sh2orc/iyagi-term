import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AutomationDiagnostics } from "../../generated/AutomationDiagnostics";
import { t } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { DiagnosticsPanel } from "./DiagnosticsPanel";

registerCatalog("automationPage", automationPageCatalog);

const emptyReport: AutomationDiagnostics = {
  health: { live: true, ready: true, condition: "ready", last_tick_age_ms: 1, history_pending: false },
  metrics: {
    attempts: 0, sent: 0, rejected: 0, failed: 0, held: 0, in_flight: 0, job_p95_ms: null,
    rpc_calls: 1, rpc_rejected: 0, rpc_failed: 0, rpc_p95_ms: null,
  },
  recent: [], uptime_ms: 1000,
};

it("진단 보고서가 같으면 상위 입력 변경 때 장애 20건을 다시 그리지 않고 최신 추적 동작을 쓴다", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const readTime = vi.fn(() => 1700000000000);
  const recent = Array.from({ length: 20 }, (_, i) => ({
    get at_ms() { return readTime(); },
    correlation_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    elapsed_ms: i, operation: "writer", fault: "timeout" as const,
  }));
  const client = { automationDiagnostics: vi.fn().mockResolvedValue({ ...emptyReport, recent }) };
  const trace = vi.fn();
  try {
    await act(async () => root.render(<DiagnosticsPanel client={client} trace={vi.fn()} />));
    await act(async () => host.querySelector("summary")!.click());
    expect(host.querySelectorAll("li")).toHaveLength(20);
    expect(readTime).toHaveBeenCalledTimes(20);
    readTime.mockClear();
    await act(async () => root.render(<DiagnosticsPanel client={client} trace={trace} />));
    expect(readTime).not.toHaveBeenCalled();
    act(() => host.querySelector<HTMLButtonElement>("li button")!.click());
    expect(trace).toHaveBeenCalledWith(recent[0].correlation_id);
    await act(async () => root.render(<DiagnosticsPanel client={client} />));
    expect(host.querySelector("li button")).toBeNull();
    expect(client.automationDiagnostics).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
  }
});

it.each(["manual", "poll"])("%s 새로고침에 성공하면 새 장애를 표시하고 최신 추적 함수에 새 ID를 전달한다", async mode => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  const incident = {
    at_ms: 1700000000000, elapsed_ms: 10, operation: "writer", fault: "timeout" as const,
    correlation_id: "00000000-0000-4000-8000-000000000001",
  };
  const nextId = "00000000-0000-4000-8000-000000000002";
  const automationDiagnostics = vi.fn<() => Promise<AutomationDiagnostics>>()
    .mockResolvedValueOnce({ ...emptyReport, recent: [incident] })
    .mockResolvedValueOnce({ ...emptyReport, recent: [{ ...incident, correlation_id: nextId }] });
  const client = { automationDiagnostics };
  const previous = vi.fn();
  const current = vi.fn();
  try {
    await act(async () => root.render(<DiagnosticsPanel client={client} trace={previous} />));
    await act(async () => host.querySelector("summary")!.click());
    expect(host.querySelector("li code")?.textContent).toBe(incident.correlation_id);
    await act(async () => root.render(<DiagnosticsPanel client={client} trace={current} />));
    await act(async () => {
      if (mode === "manual") host.querySelector<HTMLButtonElement>("details > button")!.click();
      else vi.advanceTimersByTime(10000);
    });
    expect(automationDiagnostics).toHaveBeenCalledTimes(2);
    expect(host.querySelector("li code")?.textContent).toBe(nextId);
    expect(host.textContent).not.toContain(incident.correlation_id);
    act(() => host.querySelector<HTMLButtonElement>("li button")!.click());
    expect(current).toHaveBeenCalledTimes(1);
    expect(current).toHaveBeenCalledWith(nextId);
    expect(previous).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});

it.each(["manual", "poll"])("shows the %s refresh error and recovers on the next refresh", async mode => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  let fail!: () => void;
  const automationDiagnostics = vi.fn<() => Promise<AutomationDiagnostics>>()
    .mockResolvedValueOnce(emptyReport)
    .mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error("private details"));
    }))
    .mockResolvedValueOnce({ ...emptyReport, metrics: { ...emptyReport.metrics, attempts: 42 } });
  const refresh = () => act(async () => {
    if (mode === "manual") host.querySelector("button")!.click();
    else vi.advanceTimersByTime(10000);
  });
  try {
    await act(async () => root.render(<DiagnosticsPanel client={{ automationDiagnostics }} />));
    await act(async () => host.querySelector("summary")!.click());
    expect(host.textContent).toContain(t("automation.ops.empty"));
    await refresh();
    expect(automationDiagnostics).toHaveBeenCalledTimes(2);
    if (mode === "manual") {
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("automation.ops.loading"));
      expect(host.textContent).not.toContain(t("automation.ops.empty"));
    } else {
      expect(host.textContent).toContain(t("automation.ops.empty"));
      expect(host.textContent).not.toContain(t("automation.ops.loading"));
    }
    await act(async () => fail());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.ops.error"));
    expect(host.textContent).not.toContain("private details");
    expect(host.textContent).not.toContain(t("automation.ops.loading"));
    expect(host.querySelector("button")?.getAttribute("aria-disabled")).toBe("false");
    await refresh();
    expect(automationDiagnostics).toHaveBeenCalledTimes(3);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain(t("automation.ops.loading"));
    expect(Array.from(host.querySelectorAll("dd"), cell => cell.textContent)).toContain("42");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});

it("조회가 계속 실패하는 동안 10초 주기 재조회는 오류 안내를 조회 중 문구로 바꾸지 않고, 데몬이 돌아오면 스스로 회복한다", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  let fail!: () => void;
  const automationDiagnostics = vi.fn<() => Promise<AutomationDiagnostics>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error("offline"));
    }))
    .mockResolvedValueOnce(emptyReport);
  const poll = () => act(async () => { vi.advanceTimersByTime(10000); });
  try {
    await act(async () => root.render(<DiagnosticsPanel client={{ automationDiagnostics }} />));
    await act(async () => host.querySelector("summary")!.click());
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(t("automation.ops.error"));
    // 다음 주기의 조회가 아직 답을 받지 못했다. 같은 안내가 그대로 있어야 다시 낭독되지 않는다.
    await poll();
    expect(automationDiagnostics).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBe(alert);
    expect(host.textContent).not.toContain(t("automation.ops.loading"));
    await act(async () => fail());
    expect(host.querySelector('[role="alert"]')).toBe(alert);
    await poll();
    expect(automationDiagnostics).toHaveBeenCalledTimes(3);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain(t("automation.ops.empty"));
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
