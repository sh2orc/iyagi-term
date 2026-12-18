import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import { t } from "../../i18n";
import type { SessionController } from "../terminal/sessionController";
import { AgentSessionsDialog } from "./AgentSessionsDialog";

it("keeps a session resume pending until it finishes and allows retry after failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const record: AgentSessionRecord = {
    id: "record-1", workload_id: "work-1", agent: "claude", agent_session_id: "session-1",
    title: "Session 1", cwd: "/project", source: "registry", active: false,
    first_seen_at: "2026-01-01T00:00:00Z", last_seen_at: "2026-01-01T00:00:00Z",
  };
  let reject!: (error: Error) => void;
  let resolve!: () => void;
  const resumeAgentSession = vi.fn()
    .mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }))
    .mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
  const close = vi.fn();
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ resumeAgentSession } as unknown as SessionController}>
        <AgentSessionsDialog client={null} records={[record]} onClose={close} />
      </ControllerContext.Provider>,
    ));
    const resume = host.querySelector<HTMLButtonElement>(".agent-session-actions button.primary")!;
    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => {
      search.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Session");
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(resume);
    await act(async () => { resume.click(); resume.click(); });
    expect(resumeAgentSession).toHaveBeenCalledTimes(1);
    expect(resume.getAttribute("aria-disabled")).toBe("true");
    expect(close).not.toHaveBeenCalled();
    await act(async () => reject(new Error("offline")));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("terminal.resume.launchFailed"));
    expect(resume.hasAttribute("aria-disabled")).toBe(false);
    expect(document.activeElement).toBe(resume);
    expect(search.value).toBe("Session");
    expect(close).not.toHaveBeenCalled();
    await act(async () => resume.click());
    expect(resumeAgentSession).toHaveBeenCalledTimes(2);
    expect(resume.getAttribute("aria-busy")).toBe("true");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(search.value).toBe("Session");
    expect(close).not.toHaveBeenCalled();
    await act(async () => resolve());
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
