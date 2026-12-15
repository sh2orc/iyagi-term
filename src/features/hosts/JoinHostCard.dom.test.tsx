import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { JoinHostCard } from "./JoinHostCard";

it("직접 입력에서도 이 컴퓨터로 연결하지 않고 다른 호스트로 수정하면 연결한다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const add = vi.fn();
  const localId = "ab".repeat(32);
  try {
    act(() => root.render(<JoinHostCard busy={false} add={add} localId={localId} />));
    const form = host.querySelector<HTMLElement>("details:last-child .host-manual")!;
    const fields = form.querySelectorAll("input");
    const submit = form.querySelector("button")!;
    const edit = (index: number, value: string) => act(() => {
      const input = fields[index]!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    edit(1, "100.64.4.5:47391");
    edit(2, "abcdef23");
    for (const id of [localId, ` ${localId.toUpperCase()} `]) {
      edit(0, id);
      act(() => submit.click());
      expect(add).not.toHaveBeenCalled();
      expect(submit.disabled).toBe(true);
      expect(form.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.sameHost"));
    }
    const remoteId = "cd".repeat(32);
    edit(0, remoteId);
    expect(form.querySelector('[role="alert"]')).toBeNull();
    act(() => submit.click());
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith({
      host_id: remoteId, direct_addr: "100.64.4.5:47391", pairing_code: "ABCDEF23",
    }, expect.any(Function));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
