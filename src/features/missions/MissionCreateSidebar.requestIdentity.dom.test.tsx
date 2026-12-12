import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { MissionCreateSidebar } from "./MissionCreateSidebar";

const pending = vi.hoisted(() => ({ promise: null as Promise<void> | null }));
vi.mock("./MissionCreate", () => ({
  MissionCreate: ({ onClose }: { onClose: () => void }) => <>
    <button data-testid="submit" onClick={() => { void pending.promise?.then(onClose); }}>submit</button>
    <button data-testid="close" onClick={onClose}>close</button>
  </>,
}));

it("keeps a reopened identical request open when the earlier submission completes", async () => {
  const previous = useWorkbenchStore.getState();
  let finish!: () => void;
  pending.promise = new Promise<void>((resolve) => { finish = resolve; });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const open = () => useWorkbenchStore.getState().openModal({ kind: "mission-create", repositoryPath: "/repo", goal: null });
  try {
    act(() => { open(); root.render(<MissionCreateSidebar />); });
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
    act(() => useWorkbenchStore.getState().closeMissionCreate());
    act(() => open());
    const reopened = useWorkbenchStore.getState().missionCreate;
    expect(reopened).not.toBeNull();

    await act(async () => { finish(); await pending.promise; });
    expect(useWorkbenchStore.getState().missionCreate).toBe(reopened);
    expect(container.querySelector('[data-testid="mission-create-sidebar"]')).not.toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('[data-testid="close"]')!.click());
    expect(useWorkbenchStore.getState().missionCreate).toBeNull();
  } finally {
    finish();
    act(() => root.unmount());
    useWorkbenchStore.setState({ missionCreate: previous.missionCreate, modal: previous.modal,
      page: previous.page, settingsGroup: previous.settingsGroup, renamingTabId: previous.renamingTabId });
    pending.promise = null;
    container.remove();
  }
});
