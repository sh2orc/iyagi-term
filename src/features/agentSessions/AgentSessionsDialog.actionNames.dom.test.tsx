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

it.each(["ko", "en"] as const)("같은 제목의 세션도 이동·재개·제거 버튼에서 폴더와 세션을 구별한다 (%s)", language => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousLanguage = useI18nStore.getState().language;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const records = [0, 1, 2, 3].map((index): AgentSessionRecord => ({
    id: String(index), workload_id: "work-" + index, agent: "claude", agent_session_id: "session-" + index,
    title: "Build", cwd: index === 0 ? "/frontend" : "/backend", source: "registry",
    active: index < 2, pty_session_id: index < 2 ? "pty-" + index : null,
    first_seen_at: "2026-01-01T00:00:00Z", last_seen_at: "2026-01-01T00:00:00Z",
  }));
  try {
    act(() => {
      useI18nStore.setState({ language });
      root.render(<ControllerContext.Provider value={{} as SessionController}>
        <AgentSessionsDialog client={null} records={records} />
      </ControllerContext.Provider>);
    });
    const rows = host.querySelectorAll(".agent-session-actions");
    expect(rows).toHaveLength(records.length);
    rows.forEach((row, index) => {
      const buttons = row.querySelectorAll("button");
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        const name = button.getAttribute("aria-label");
        expect(name).toContain("Build");
        expect(name).toContain(records[index].cwd);
        expect(name).toContain(records[index].agent_session_id);
      }
    });
  } finally {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language: previousLanguage });
    vi.unstubAllGlobals();
  }
});
