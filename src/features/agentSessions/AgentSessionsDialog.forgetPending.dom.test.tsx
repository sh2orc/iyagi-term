import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import { t } from "../../i18n";
import type { SessionController } from "../terminal/sessionController";
import { AgentSessionsDialog } from "./AgentSessionsDialog";

it("prevents duplicate forget requests while allowing a retry after failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const record: AgentSessionRecord = {
    id: "record-1", workload_id: "work-1", agent: "claude", agent_session_id: "session-1",
    title: "Session 1", cwd: "/project", source: "registry", active: false,
    first_seen_at: "2026-01-01T00:00:00Z", last_seen_at: "2026-01-01T00:00:00Z",
  };
  let fail!: (error: Error) => void;
  let finish!: (result: { forgotten: boolean }) => void;
  const client = {
    agentSessionList: vi.fn(async () => []),
    agentSessionForget: vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })),
  };
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{} as SessionController}>
        <AgentSessionsDialog client={client} records={[record]} />
      </ControllerContext.Provider>,
    ));
    const forget = host.querySelector<HTMLButtonElement>(".agent-session-forget")!;
    await act(async () => { forget.click(); forget.click(); });
    expect(client.agentSessionForget).toHaveBeenCalledTimes(1);
    expect(forget.getAttribute("aria-disabled")).toBe("true");

    await act(async () => fail(new Error("offline")));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("agentSessions.forgetFailed"));
    expect(forget.hasAttribute("aria-disabled")).toBe(false);

    await act(async () => forget.click());
    expect(client.agentSessionForget).toHaveBeenCalledTimes(2);
    expect(forget.getAttribute("aria-busy")).toBe("true");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector(".agent-session-row")).not.toBeNull();
    await act(async () => finish({ forgotten: true }));
    expect(host.querySelector(".agent-session-row")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
