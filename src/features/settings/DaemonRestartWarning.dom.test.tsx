import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { GeneralPanel } from "./GeneralPanel";

it("warns about pending AI drafts before restarting and lets the user cancel to copy edits", async () => {
  const previous = useI18nStore.getState().language;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const restartDaemon = vi.fn();
  const client = { restartDaemon } as unknown as DaemonClient;
  try {
    useI18nStore.setState({ language: "ko" });
    await act(async () => root.render(<GeneralPanel client={client} />));
    const row = host.querySelector(".daemon-restart")!;
    expect(row.textContent).not.toContain("보류 중인 AI 초안");
    await act(async () => row.querySelector<HTMLButtonElement>('[data-testid="daemon-restart"]')!.click());
    expect(row.textContent).toContain("터미널이 모두 종료됩니다");
    expect(row.textContent).toContain("보류 중인 AI 초안");
    expect(row.textContent).toContain("다시 검토할 수 없습니다");
    expect(row.textContent).toContain("미리 복사하세요");

    act(() => useI18nStore.setState({ language: "en" }));
    expect(row.textContent).toContain("All terminals running on this daemon will end");
    expect(row.textContent).toContain("Pending AI drafts will no longer be available for review");
    expect(row.textContent).toContain("Copy any edits");
    const cancel = Array.from(row.querySelectorAll("button")).find(b => b.textContent === t("settings.cancel"));
    await act(async () => cancel!.click());
    expect(row.textContent).not.toContain("Pending AI drafts");
    expect(restartDaemon).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language: previous });
  }
});
