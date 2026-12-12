import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import { useI18nStore } from "../../i18n";
import type { SessionController } from "../terminal/sessionController";
import { AgentSessionsDialog } from "./AgentSessionsDialog";

it("names each session navigation and resume button in both languages", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousLanguage = useI18nStore.getState().language;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const base: AgentSessionRecord = {
    id: "one", workload_id: "work", agent: "claude", agent_session_id: "session-12345678",
    title: "Build", cwd: "/project", source: "registry", active: true, pty_session_id: "pty",
    first_seen_at: "2026-01-01T00:00:00Z", last_seen_at: "2026-01-01T00:00:00Z",
  };
  const records = [base, { ...base, id: "two", title: "Review", active: false, pty_session_id: null }];
  try {
    act(() => {
      useI18nStore.setState({ language: "en" });
      root.render(<ControllerContext.Provider value={{} as SessionController}>
        <AgentSessionsDialog client={null} records={records} />
      </ControllerContext.Provider>);
    });
    const actionNames = () => [...host.querySelectorAll(".agent-session-actions")]
      .map(row => row.querySelector("button")?.getAttribute("aria-label"));
    expect(actionNames()).toEqual(["Go to terminal for Build", "Resume Review"]);
    act(() => useI18nStore.setState({ language: "ko" }));
    expect(actionNames()).toEqual(["Build 터미널로 이동", "Review 이어서 열기"]);
  } finally {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language: previousLanguage });
    vi.unstubAllGlobals();
  }
});
