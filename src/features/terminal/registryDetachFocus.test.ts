// @vitest-environment happy-dom
/**
 * 떼어 낸 pane의 초점 — WebKit은 초점 있는 요소를 떼어도 blur를 보내지 않는다. xterm은 그 blur에서 포커스
 * 보고(ESC[O)·활성 커서·IME 확정을 처리하므로, registry가 떼기 전에 붙어 있는 채로 blur를 일으켜야 한다.
 */
import { afterEach, describe, expect, it } from "vitest";
import { TerminalRegistry, type MountPoint, type RegistryDom, type TerminalLike } from "./registry";

function setup() {
  const input = document.createElement("textarea");
  const terminal: TerminalLike = {
    open: (element) => (element as HTMLElement).appendChild(input),
    write: () => undefined,
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
  };
  const registry = new TerminalRegistry({
    createTerminal: () => terminal,
    createDom: () => document.createElement("div") as unknown as RegistryDom,
  });
  const parent = () => document.body.appendChild(document.createElement("div")) as unknown as MountPoint;
  // blur가 온 순간 입력 칸이 아직 문서에 붙어 있었는가(떼어진 뒤의 blur는 WebKit이 주지 않는다).
  const blurs: boolean[] = [];
  input.addEventListener("blur", () => blurs.push(input.isConnected));
  return { registry, entry: registry.acquire("v1"), input, parent, blurs };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("떼어 내는 pane의 초점", () => {
  it("탭을 숨기면 붙어 있는 채로 blur한 뒤 뗀다", () => {
    const { registry, entry, input, parent, blurs } = setup();
    entry.mount(parent());
    input.focus();
    expect(document.activeElement).toBe(input);

    entry.unmount();
    expect(blurs).toEqual([true]);
    expect(input.isConnected).toBe(false);
    expect(document.activeElement).not.toBe(input);
    registry.disposeAll();
  });

  it("분할처럼 다른 host로 옮겨도 먼저 blur한다", () => {
    const { registry, entry, input, parent, blurs } = setup();
    entry.mount(parent());
    input.focus();

    entry.mount(parent());
    expect(blurs).toEqual([true]);
    expect(input.isConnected).toBe(true);
    registry.disposeAll();
  });

  it("초점이 다른 곳에 있으면 건드리지 않는다", () => {
    const { registry, entry, parent, blurs } = setup();
    entry.mount(parent());
    const other = document.body.appendChild(document.createElement("input"));
    other.focus();

    entry.unmount();
    expect(blurs).toEqual([]);
    expect(document.activeElement).toBe(other);
    registry.disposeAll();
  });
});
