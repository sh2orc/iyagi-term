import { PhysicalPosition } from "@tauri-apps/api/dpi";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import { expect, it, vi } from "vitest";
import { listenFileDrop } from "./fileDrop";

const onDragDropEvent = vi.fn();
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent }),
}));

it("suppresses highlighting for a rejected batch but forwards the drop and restores the next preview", async () => {
  const handler = vi.fn();
  await listenFileDrop(handler);
  const emit = (payload: DragDropEvent) => onDragDropEvent.mock.calls[0][0]({ payload });
  const position = new PhysicalPosition(12, 34);
  const paths = ["/tmp/ok", "/tmp/line\nbreak"];

  emit({ type: "enter", position, paths });
  emit({ type: "over", position });
  expect(handler).toHaveBeenCalledWith({ kind: "leave" });
  expect(handler).not.toHaveBeenCalledWith({ kind: "over", position });

  emit({ type: "drop", position, paths });
  expect(handler).toHaveBeenLastCalledWith({ kind: "drop", position, paths });
  emit({ type: "enter", position, paths: ["/tmp/작업 기록.txt"] });
  expect(handler).toHaveBeenLastCalledWith({ kind: "over", position });
});
