import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CommandEditor } from "./CommandLibrary";

it("저장된 명령의 변수만 입력해도 목록 이동과 새로고침을 경고하고 취소하면 값을 유지한다", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const navigate = vi.fn();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const entry = { id: "one", name: "Review", pattern: "echo {{folder}}", pinned: false, outcome: null, at_ms: 1 };
  const blocked = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  try {
    act(() => root.render(<CommandEditor client={undefined} target="test"
      view={{ scope: "templates", edit: entry }} navigate={navigate} />));
    const field = host.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!;
    const back = host.querySelector<HTMLButtonElement>(".library-nav button")!;
    const edit = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(blocked()).toBe(false);
    edit("staging");
    expect(blocked()).toBe(true);
    expect(host.querySelector("[data-unsaved-command]")).not.toBeNull();
    act(() => back.click());
    expect(confirm).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
    expect(field.value).toBe("staging");
    edit("");
    expect(blocked()).toBe(false);
    expect(host.querySelector("[data-unsaved-command]")).toBeNull();
    act(() => back.click());
    expect(confirm).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledOnce();
  } finally {
    confirm.mockRestore();
    act(() => root.unmount());
    host.remove();
  }
});
