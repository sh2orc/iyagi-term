import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DaemonClient, DaemonEvent } from "../daemon/client";
import { base64ToBytes } from "../daemon/base64";
import type { InputParams } from "../../generated/InputParams";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import { MobileTerminal } from "./MobileTerminal";

async function withTerminal(run: (ctx: {
  press(label: string): Promise<void>;
  inputs: string[];
  host: HTMLElement;
  emit(event: DaemonEvent): void;
  enableApplicationCursor(): void;
}) => Promise<void>) {
  let emit!: (event: DaemonEvent) => void;
  let applicationCursorKeysMode = false;
  const terminal: TerminalLike = {
    open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined,
    dispose: () => undefined, onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined, element: null,
    get modes() { return { applicationCursorKeysMode }; },
  };
  const inputs: string[] = [];
  const client = {
    events: { subscribe: (listener: typeof emit) => { emit = listener; return { dispose: () => undefined }; } },
    sessionTakeControl: async ({ view_id }: { view_id: string }) => ({ owner_view_id: view_id }),
    sessionAttach: async ({ view_id }: { view_id: string }) => ({
      epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24, owner_view_id: view_id,
    }),
    sessionInput: async (params: InputParams) => {
      const bytes = base64ToBytes(params.data_b64);
      inputs.push(new TextDecoder().decode(bytes));
      return { input_id: params.input_id, accepted_bytes: bytes.length };
    },
    sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true })),
  } as unknown as DaemonClient;
  const registry = new TerminalRegistry({ createTerminal: () => terminal, createDom: () => document.createElement("div") });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<MobileTerminal client={client} hostName="host" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />));
    const button = (label: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === label)!;
    const press = async (label: string) => {
      await act(async () => {
        button(label).click();
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });
    };
    await run({ press, inputs, host, emit, enableApplicationCursor: () => { applicationCursorKeysMode = true; } });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}

it("명령을 연속 제출해도 한 번만 보내고 빈 입력창의 Ctrl+C는 중단 문자만 한 번 보낸다", async () => {
  await withTerminal(async ({ host, inputs }) => {
    const field = host.querySelector<HTMLTextAreaElement>(".mobile-input textarea")!;
    const submit = host.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!;
    const interrupt = async (options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", {
        key: "c", code: "KeyC", ctrlKey: true, bubbles: true, cancelable: true, ...options,
      });
      await act(async () => { field.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    field.focus();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "ls");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    field.select();
    expect(await interrupt()).toBe(false);
    await act(async () => { submit.click(); submit.click(); });
    expect(inputs).toEqual(["ls\r"]);
    expect(field.value).toBe("");
    field.focus();
    expect(await interrupt({ isComposing: true })).toBe(false);
    expect(await interrupt({ shiftKey: true })).toBe(false);
    const handled = await interrupt();
    await interrupt({ repeat: true });
    expect(inputs).toEqual(["ls\r", "\x03"]);
    expect(handled).toBe(true);
  });
});

it("빈 명령 입력창의 위·아래 키는 셸 이력을 탐색하고 초안·조합·선택 중에는 편집기에 남긴다", async () => {
  await withTerminal(async ({ host, inputs, enableApplicationCursor }) => {
    const field = host.querySelector<HTMLTextAreaElement>(".mobile-input textarea")!;
    expect(field.disabled).toBe(false);
    const arrow = async (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      await act(async () => { field.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(await arrow("ArrowUp")).toBe(true);
    expect(await arrow("ArrowDown")).toBe(true);
    enableApplicationCursor();
    expect(await arrow("ArrowUp")).toBe(true);
    expect(await arrow("ArrowDown")).toBe(true);
    expect(await arrow("ArrowUp", { isComposing: true })).toBe(false);
    expect(await arrow("ArrowDown", { shiftKey: true })).toBe(false);
    const edit = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    try {
      edit("first\nsecond");
      expect(await arrow("ArrowUp")).toBe(false);
      expect(await arrow("ArrowDown")).toBe(false);
      expect(field.value).toBe("first\nsecond");
    } finally {
      edit("");
    }
    expect(inputs).toEqual(["\x1b[A", "\x1b[B", "\x1bOA", "\x1bOB"]);
  });
});

it("IME가 키 이벤트에 조합 표시를 생략해도 후보 이동은 셸로 전송하지 않는다", async () => {
  await withTerminal(async ({ host, inputs }) => {
    const field = host.querySelector<HTMLTextAreaElement>(".mobile-input textarea")!;
    const arrow = async (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { field.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    act(() => { field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    expect(await arrow("ArrowUp")).toBe(false);
    expect(await arrow("ArrowDown")).toBe(false);
    expect(inputs).toEqual([]);
    act(() => { field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    expect(await arrow("ArrowUp")).toBe(true);
    expect(inputs).toEqual(["\x1b[A"]);
  });
});

it("uses the current cursor mode when a mobile arrow is pressed", async () => {
  await withTerminal(async ({ press, inputs, enableApplicationCursor }) => {
    await press("↑");
    enableApplicationCursor();
    await press("↑");
    await press("Alt");
    await press("↑");
    expect(inputs).toEqual(["\x1b[A", "\x1bOA", "\x1b[1;3A"]);
  });
});

it("다른 기기에서 입력 권한을 되찾은 뒤 첫 방향키에 이전 Ctrl·Alt가 적용되지 않는다", async () => {
  await withTerminal(async ({ press, inputs, host, emit }) => {
    await press("Ctrl");
    await press("Alt");
    expect(host.querySelectorAll('.mobile-aux [aria-pressed="true"]')).toHaveLength(2);
    await act(async () => emit({ kind: "session.owner_changed", payload: {
      session_id: "session", epoch: "new", owner_view_id: "other", new_owner_label: "laptop",
    } }));
    const arrow = [...host.querySelectorAll<HTMLButtonElement>(".mobile-aux button")].find(item => item.textContent === "↑")!;
    expect(arrow.disabled).toBe(true);
    expect(host.querySelectorAll('.mobile-aux [aria-pressed="true"]')).toHaveLength(0);
    await act(async () => host.querySelector<HTMLButtonElement>(".mobile-owner button")!.click());
    expect(arrow.disabled).toBe(false);
    await press("↑");
    expect(inputs).toEqual(["\x1b[A"]);
  });
});

it("취소된 보조 키 클릭은 셸에 입력하거나 Ctrl·Alt 상태를 바꾸지 않는다", async () => {
  await withTerminal(async ({ press, inputs, host }) => {
    const cancelPress = async (label: string) => {
      const button = [...host.querySelectorAll(".mobile-aux button")].find(item => item.textContent === label)!;
      button.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
      await press(label);
    };
    await cancelPress("Ctrl");
    await cancelPress("Alt");
    expect.soft(host.querySelectorAll('.mobile-aux [aria-pressed="true"]')).toHaveLength(0);
    await press("Alt");
    await cancelPress("↑");
    expect.soft(inputs).toEqual([]);
    expect.soft(host.querySelector('.mobile-aux [aria-pressed="true"]')?.textContent).toBe("Alt");
    await press("↑");
    await press("↑");
    expect(inputs).toEqual(["\x1b[1;3A", "\x1b[A"]);
  });
});
