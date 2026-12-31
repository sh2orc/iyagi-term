/**
 * 모바일 터미널 목록과 확인 전 터미널(happy-dom). 목록은 호스트를 읽을 때의 스냅샷 한 장이다(작업 통지를 받지
 * 않는다) — 길어야 몇 초인 "확인 중"을 적어 두면 확인이 끝난 뒤에도 그대로 남는다. 그래서 여기에는 표시를 두지
 * 않고, 확정된 AI 터미널(`agent`)만 그 CLI로 적는다: 실행 명령만 보고 한 임시 식별(`launch_stamp`)은 셸이다.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import { MobileApp } from "./MobileApp";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: () => "android",
}));

it("확인 전의 터미널을 AI CLI로 적지 않고, 확정된 터미널만 그 CLI로 적는다", async () => {
  const stamp = { agent: "codex", pid: 4242, detected_at_ms: 1, session_id: "conversation-1", session_source: "launch" };
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const remote = { systemSnapshot: async () => ({ workloads: [
    { workload_id: "work-a", session_id: "session-a", title: "unconfirmed", state: "RUNNING", launch_stamp: stamp },
    { workload_id: "work-b", session_id: "session-b", title: "confirmed", state: "RUNNING", agent: { ...stamp, pid: 4250 } },
  ] }) };
  const hosts: HostDescriptor[] = [{
    host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1234",
    color: "#123456", control_alive: true, data_alive: true,
  }];
  const manager = {
    local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
    get: (id: string) => id === "remote" ? remote : local,
    subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<MobileApp manager={manager} />));
    const rows = [...host.querySelectorAll(".mobile-session-open small")];
    expect(rows.map((row) => row.textContent)).toEqual([
      `shell · ${t("monitor.state.running")}`,
      `codex · ${t("monitor.state.running")}`,
    ]);
    expect(host.textContent).not.toContain(t("terminal.agent.checking", { name: "Codex" }));
  } finally {
    await act(async () => root.unmount());
    local.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});
