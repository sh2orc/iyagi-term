import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { JoinHostCard } from "./JoinHostCard";
import { invitationText } from "./invitation";

it.each(["isComposing", "keyCode 229", "compositionstart"])("초대 입력에서 조합 확정 Enter로 짝짓기를 시작하지 않는다 (%s)", signal => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const add = vi.fn();
  const address = "100.64.4.5:47391";
  const offer = { host_id: "cd".repeat(32), host_name: "server", listen: address,
    code: "ABCDEF23", expires_at_ms: Date.now() + 60_000 };
  try {
    act(() => root.render(<JoinHostCard busy={false} add={add} />));
    const input = host.querySelector<HTMLInputElement>(".host-invite-field input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, invitationText(offer, address));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: signal === "isComposing" });
    if (signal === "keyCode 229") Object.defineProperty(enter, "keyCode", { value: 229 });
    act(() => {
      if (signal === "compositionstart") input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.dispatchEvent(enter);
    });
    expect(enter.defaultPrevented).toBe(false);
    expect(add).not.toHaveBeenCalled();
    expect(host.querySelector(".host-preview")?.textContent).toContain(address);
    act(() => {
      if (signal === "compositionstart") input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(add).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledWith({ host_id: offer.host_id, direct_addr: address, pairing_code: offer.code }, expect.any(Function));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("초대 텍스트와 이미지가 함께 붙여넣어지면 텍스트의 대상을 미리 보고 직접 연결한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const decode = vi.fn().mockRejectedValue(new Error("not a QR"));
  vi.stubGlobal("createImageBitmap", decode);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const add = vi.fn();
  const address = "100.64.4.5:47391";
  const offer = { host_id: "cd".repeat(32), host_name: "server", listen: address,
    code: "ABCDEF23", expires_at_ms: Date.now() + 60_000 };
  const paste = async (text: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      files: [new File(["image"], "invite.png", { type: "image/png" })],
      getData: (format: string) => format === "text/plain" ? text : "",
    } });
    await act(async () => { host.querySelector(".host-invite-field input")!.dispatchEvent(event); });
  };
  try {
    act(() => root.render(<JoinHostCard busy={false} add={add} />));
    await paste(invitationText(offer, address));
    expect(decode).not.toHaveBeenCalled();
    expect(host.querySelector(".host-preview")?.textContent).toContain(address);
    // 앞선 처리기가 취소한 붙여넣기는 검토 중인 대상을 바꾸거나 QR을 읽지 않는다.
    const input = host.querySelector<HTMLInputElement>(".host-invite-field input")!;
    for (const text of [invitationText({ ...offer, host_id: "ab".repeat(32) }, "100.64.4.6:47391"), ""]) {
      input.addEventListener("paste", event => event.preventDefault(), { capture: true, once: true });
      await paste(text);
    }
    expect.soft(input.value).toBe(invitationText(offer, address));
    expect.soft(decode).not.toHaveBeenCalled();
    expect(host.querySelector(".host-preview")?.textContent).toContain(address);
    expect(add).not.toHaveBeenCalled();
    act(() => host.querySelector<HTMLButtonElement>(".host-join > button.primary")!.click());
    expect(add).toHaveBeenCalledWith({ host_id: offer.host_id, direct_addr: address, pairing_code: offer.code }, expect.any(Function));
    await paste("");
    expect(decode).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("직접 연결에서 Enter는 첫 누락 또는 오류 항목으로 이동하고 수정 후에만 연결한다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const add = vi.fn();
  const localId = "ab".repeat(32);
  try {
    act(() => root.render(<JoinHostCard busy={false} add={add} localId={localId} />));
    const details = host.querySelector<HTMLDetailsElement>("details:last-child")!;
    details.open = true;
    const [id, address, code, name] = details.querySelectorAll("input");
    const edit = (input: HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const enter = (options: KeyboardEventInit = {}) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...options }));
    });
    name.focus();
    enter({ isComposing: true });
    enter({ repeat: true });
    expect(document.activeElement).toBe(name);
    enter();
    expect(document.activeElement).toBe(id);
    edit(id, "cd".repeat(32));
    enter();
    expect(document.activeElement).toBe(address);
    edit(id, localId);
    edit(address, "invalid");
    edit(code, "bad");
    for (const [field, key, correction] of [
      [id, "hosts.sameHost", "cd".repeat(32)],
      [address, "hosts.invalidAddress", "100.64.4.5:47391"],
      [code, "hosts.invalidCode", ""],
    ] as const) {
      enter();
      expect(document.activeElement).toBe(field);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(field.getAttribute("aria-describedby")!)?.textContent).toBe(t(key));
      edit(field, correction);
      expect(field.hasAttribute("aria-invalid")).toBe(false);
      expect(field.hasAttribute("aria-describedby")).toBe(false);
    }
    expect(add).not.toHaveBeenCalled();
    enter();
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.calls[0][0].pairing_code).toBe("");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["소문자", "대문자"])("직접 입력에서도 이 컴퓨터로 연결하지 않고 다른 호스트로 수정하면 연결한다 (%s)", mode => {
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
    const remoteId = "ae58ff8833241ac82d6ff7611046ed67b5072d142c588d0063e942d9a75502b6";
    edit(0, mode === "대문자" ? ` ${remoteId.toUpperCase()} ` : remoteId);
    expect(form.querySelector('[role="alert"]')).toBeNull();
    act(() => submit.click());
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith({
      host_id: remoteId, direct_addr: "100.64.4.5:47391", pairing_code: "ABCDEF23",
    }, expect.any(Function));
    // 모바일에서 다른 컨트롤과 같은 위치를 탭하면 첫 제출도 연속 클릭으로 집계된다.
    edit(2, "CDEFG234");
    act(() => {
      submit.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
      submit.dispatchEvent(new MouseEvent("click", { detail: 3, bubbles: true }));
    });
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1][0].pairing_code).toBe("CDEFG234");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("마스킹된 초대 입력을 올바르게 수정하면 오류 대신 연결 대상 미리보기를 설명한다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const add = vi.fn();
  try {
    act(() => root.render(<JoinHostCard busy={false} add={add} />));
    const field = host.querySelector<HTMLInputElement>(".host-invite-field input")!;
    const edit = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    field.focus();
    edit("ABCDEF23");
    act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(add).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
    expect(field.type).toBe("password");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const alert = document.getElementById(field.getAttribute("aria-describedby")!);
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toBe(t("hosts.shortCode"));

    const address = "100.64.4.5:47391";
    edit(invitationText({ host_id: "cd".repeat(32), host_name: "server", listen: address,
      code: "ABCDEF23", expires_at_ms: Date.now() + 60_000 }, address));
    expect(field.type).toBe("password");
    expect(field.hasAttribute("aria-invalid")).toBe(false);
    const preview = document.getElementById(field.getAttribute("aria-describedby")!);
    expect(preview).toBe(host.querySelector(".host-preview"));
    expect(preview?.textContent).not.toContain("ABCDEF23");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(preview?.textContent).toContain(address);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
