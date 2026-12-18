/** 메모리 진단 수집·직렬화(W1-11 매트릭스 프론트 측). */
import { describe, expect, it } from "vitest";
import {
  collectMemoryDiagnostics,
  formatMemoryDiagnostics,
  type MemoryDiagnostics,
} from "./memoryDiagnostics";
import { scrollbackMemoryMB } from "../settings/scrollbackEstimate";

describe("collectMemoryDiagnostics", () => {
  it("live/replaying pane만 liveTerminals에 센다", () => {
    const d = collectMemoryDiagnostics(
      {
        panes: {
          a: { leafId: "a", viewId: "v-a", sessionId: "s1", workloadId: null, title: "t1", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false },
          b: { leafId: "b", viewId: "v-b", sessionId: "s2", workloadId: null, title: "t2", cwd: null, phase: "exited", error: null, usage: null, flowBlocked: false },
          c: { leafId: "c", viewId: "v-c", sessionId: "s3", workloadId: null, title: "t3", cwd: null, phase: "replaying", error: null, usage: null, flowBlocked: false },
        },
      },
      { scrollbackLines: 2000 },
    );
    expect(d.liveTerminals).toBe(2); // live + replaying
    expect(d.totalPanes).toBe(3);
    // 설정 화면의 "pane당 약 N MB"와 같은 어림이어야 한다 — 예전에는 줄당 120바이트로 18배 넘게 작았다.
    expect(d.scrollbackBudgetBytes / 3 / (1024 * 1024)).toBeCloseTo(scrollbackMemoryMB(2000), 1);
    // 종료된 pane의 기록도 남아 있을 수 있으므로 live pane만 기준으로 삼지 않는다.
    expect(d.scrollbackBudgetBytes).toBeGreaterThan(2 * scrollbackMemoryMB(2000) * 1024 * 1024);
  });

  it("scrollbackLines를 prefs에서 읽는다", () => {
    const d = collectMemoryDiagnostics({ panes: {} }, { scrollbackLines: 5000 });
    expect(d.scrollbackLines).toBe(5000);
    expect(d.scrollbackBudgetBytes).toBe(0); // live 없음
  });

  it("종료된 pane만 남아도 스크롤백 추정 예산을 유지한다", () => {
    const d = collectMemoryDiagnostics({ panes: {
      ended: { leafId: "ended", viewId: "v-ended", sessionId: "s", workloadId: null,
        title: "finished", cwd: null, phase: "exited", error: null, usage: null, flowBlocked: false },
    } }, { scrollbackLines: 2000 });
    expect(d.liveTerminals).toBe(0);
    expect(d.scrollbackBudgetBytes / (1024 * 1024)).toBeCloseTo(scrollbackMemoryMB(2000), 1);
  });
});

describe("formatMemoryDiagnostics", () => {
  it("제목과 ID 앞 8자가 같은 패널만 전체 ID로 구분한다", () => {
    const first = "12345678-abcd-4000-8000-000000000001";
    const second = "12345678-ef01-4000-8000-000000000002";
    const ids = [first, "87654321-abcd-4000-8000-000000000003", second];
    const report = formatMemoryDiagnostics({
      liveTerminals: 3,
      totalPanes: 3,
      scrollbackLines: 2000,
      scrollbackBudgetBytes: 0,
      panes: ids.map((leafId) => ({ leafId, sessionId: null, phase: "live", title: "zsh" })),
      jsHeap: null,
    });
    expect(report.split("\n").slice(-3)).toEqual([
      `    ${first} [live] zsh`,
      "    87654321 [live] zsh",
      `    ${second} [live] zsh`,
    ]);
  });

  it("클립보드용 텍스트에 핵심 값이 담긴다", () => {
    const d: MemoryDiagnostics = {
      liveTerminals: 3,
      totalPanes: 4,
      scrollbackLines: 2000,
      scrollbackBudgetBytes: 720000,
      panes: [{ leafId: "leaf-1", sessionId: "s", phase: "live", title: "zsh" }],
      jsHeap: null,
    };
    const text = formatMemoryDiagnostics(d);
    expect(text).toContain("live terminals: 3 / 4 panes");
    expect(text).toContain("scrollback: 2000 lines/pane");
    expect(text).toContain("scrollback budget (est, all panes):");
    expect(text).toContain("not available");
  });

  it("keeps each pane on one line even when a title contains line separators", () => {
    const d: MemoryDiagnostics = {
      liveTerminals: 2,
      totalPanes: 2,
      scrollbackLines: 2000,
      scrollbackBudgetBytes: 0,
      panes: [
        { leafId: "first", sessionId: "s1", phase: "live", title: "build\r\nserver\u2028worker\u2029ready" },
        { leafId: "second", sessionId: "s2", phase: "live", title: "shell" },
      ],
      jsHeap: null,
    };
    const rows = formatMemoryDiagnostics(d).split("\n").slice(-2);
    expect(rows).toEqual(["    first [live] build server worker ready", "    second [live] shell"]);
    expect(d.panes[0].title).toBe("build\r\nserver\u2028worker\u2029ready");
  });
});
