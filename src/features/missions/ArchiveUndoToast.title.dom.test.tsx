import { act } from "react";
import { expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { dismissArchiveUndoToast, showArchiveUndoToast } from "./ArchiveUndoToast";

it("identifies the archived mission in the toast and its status name", () => {
  const previousLanguage = useI18nStore.getState().language;
  vi.useFakeTimers();
  useI18nStore.setState({ language: "ko" });
  try {
    act(() => showArchiveUndoToast({ missionId: "first", title: "인증 개선" }));
    let toast = document.querySelector<HTMLElement>('[data-testid="archive-undo-toast"]')!;
    expect(toast.querySelector(".mission-undo-toast-title")?.textContent).toBe("인증 개선");
    expect(toast.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("‘인증 개선’ 보관했습니다");

    act(() => { showArchiveUndoToast({ missionId: "second", title: "배포" }); vi.advanceTimersByTime(0); });
    toast = document.querySelector<HTMLElement>('[data-testid="archive-undo-toast"]')!;
    expect(toast.querySelector(".mission-undo-toast-title")?.textContent).toBe("배포");
    expect(toast.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("‘배포’ 보관했습니다");
    act(() => useI18nStore.setState({ language: "en" }));
    expect(toast.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("Archived ‘배포’");
  } finally {
    act(() => { dismissArchiveUndoToast(); vi.advanceTimersByTime(0); });
    useI18nStore.setState({ language: previousLanguage });
    vi.useRealTimers();
  }
});
