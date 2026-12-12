import { expect, it, vi } from "vitest";
import { useWorkbenchStore } from "./workbenchStore";

it("notifies subscribers only when synchronized input actually changes", () => {
  const initial = useWorkbenchStore.getState().broadcastInput;
  useWorkbenchStore.setState({ broadcastInput: false });
  const listener = vi.fn();
  const unsubscribe = useWorkbenchStore.subscribe(listener);
  try {
    useWorkbenchStore.getState().toggleBroadcastInput(true);
    expect(useWorkbenchStore.getState().broadcastInput).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    const state = useWorkbenchStore.getState();
    useWorkbenchStore.getState().toggleBroadcastInput(true);
    expect(useWorkbenchStore.getState()).toBe(state);
    expect(listener).toHaveBeenCalledTimes(1);

    useWorkbenchStore.getState().toggleBroadcastInput();
    expect(useWorkbenchStore.getState().broadcastInput).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    useWorkbenchStore.getState().toggleBroadcastInput(false);
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
    useWorkbenchStore.setState({ broadcastInput: initial });
  }
});
