import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileTerminal } from "./MobileTerminal";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import { RpcClientError, type DaemonClient, type DaemonEvent } from "../daemon/client";
import type { AttachParams } from "../../generated/AttachParams";
import type { InputParams } from "../../generated/InputParams";
import { useDraftStore } from "../summary/draftStore";
import { panePhaseText } from "../monitor/statusStrings";
import { t } from "../../i18n";

/** A host as the phone sees it: one connection, one input owner per terminal. */
function fakeHost({ keepsOwner = false } = {}) {
  const status = { controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false };
  const host = { status, owner: null as string | null, emit: (_event: DaemonEvent): void => undefined };
  let epoch = 0;
  const attach = vi.fn(async (params: AttachParams) => {
    if (params.access === "writer") {
      if (params.require_current_owner && host.owner !== params.view_id) throw new RpcClientError("INVALID_STATE", "view no longer owns the session");
      host.owner = params.view_id;
    } else if (host.owner === params.view_id && !keepsOwner) host.owner = null;
    return { epoch: `epoch-${++epoch}`, replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24, owner_view_id: host.owner, owner_label: host.owner === "laptop" ? "laptop" : null };
  });
  const takeControl = vi.fn(async (params: { view_id: string; expected_owner: string | null }) => {
    if (params.expected_owner !== host.owner) throw new RpcClientError("INVALID_STATE", "expected_owner does not match the current owner");
    host.owner = params.view_id;
    return { epoch: `epoch-${++epoch}`, owner_view_id: params.view_id };
  });
  const reconnect = vi.fn(async () => {
    status.controlAlive = status.dataAlive = true;
    status.generation += 1;
  });
  const input = vi.fn(async (params: InputParams) => ({ input_id: params.input_id, accepted_bytes: 1 }));
  const client = {
    events: { subscribe: (listener: (event: DaemonEvent) => void) => { host.emit = listener; return { dispose: () => undefined }; } },
    sessionAttach: attach, sessionTakeControl: takeControl, sessionInput: input,
    transportStatus: async () => ({ ...status }), reconnectTransport: reconnect,
    sessionAck: vi.fn(), sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true as const })),
  } as unknown as DaemonClient;
  return Object.assign(host, { client, attach, takeControl, reconnect, input });
}

const terminalLike = (): TerminalLike => ({
  open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined,
  reset: () => undefined, dispose: () => undefined, onData: () => ({ dispose: () => undefined }),
  hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler: () => undefined,
  loadAddon: () => undefined, element: null,
});

let container: HTMLElement;
let root: Root;
let hidden = false;
const unreachable = () => new RpcClientError("DAEMON_UNAVAILABLE", "iroh connect failed: timeout", true);
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = (visible: boolean) => act(async () => {
  hidden = !visible;
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
});
const canType = () => !container.querySelector("textarea")!.disabled;
const alertText = () => container.querySelector('[role="alert"]')?.textContent ?? null;
const banner = () => container.querySelector(".mobile-owner")?.textContent ?? "";

async function open(host: ReturnType<typeof fakeHost>, terminal = terminalLike()) {
  const registry = new TerminalRegistry({ createTerminal: () => terminal, createDom: () => document.createElement("div") });
  await act(async () => {
    root.render(<MobileTerminal client={host.client} hostName="server" title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(canType()).toBe(true);
}

beforeEach(() => {
  // vitest 2 leaves performance real by default; the retry pause is measured with it.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  useDraftStore.setState({ drafts: {}, origins: {}, storage: "ready" });
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(document, "hidden");
  useDraftStore.setState({ drafts: {}, origins: {} });
  vi.useRealTimers();
});

it("rejoins by itself when the connection drops, and takes back the input nobody took", async () => {
  const host = fakeHost();
  await open(host);
  let connected!: () => void;
  host.reconnect.mockImplementationOnce(() => new Promise<void>((resolve) => {
    connected = () => { host.status.controlAlive = host.status.dataAlive = true; host.status.generation += 1; resolve(); };
  }));
  host.status.dataAlive = false;
  await pass(2000);
  expect(banner()).toContain(t("mobile.reconnecting"));
  expect(canType()).toBe(false);
  await act(async () => { connected(); await vi.advanceTimersByTimeAsync(0); });
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "writer"]);
  expect(host.takeControl).toHaveBeenCalledTimes(1);
  expect(banner()).toBe("");
  expect(canType()).toBe(true);
  await pass(30_000);
  expect(host.reconnect).toHaveBeenCalledTimes(1);
  expect(host.attach).toHaveBeenCalledTimes(3);
});

it("blocks input after a failed connection check until retry restores the writer", async () => {
  const host = fakeHost();
  const terminal = terminalLike();
  let emitData!: (text: string) => void;
  terminal.onData = (listener) => {
    emitData = listener;
    return { dispose: () => undefined };
  };
  useDraftStore.setState({ drafts: { session: "pwd" } });
  await open(host, terminal);
  const send = container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!;
  const esc = [...container.querySelectorAll<HTMLButtonElement>(".mobile-aux button")]
    .find((button) => button.textContent === "Esc")!;
  host.client.transportStatus = vi.fn(async () => ({ ...host.status })).mockRejectedValueOnce(unreachable());
  await pass(2000);
  expect(banner()).toContain(t("mobile.reconnecting"));
  expect(banner()).toContain(t("hosts.errorUnreachable"));
  expect(container.querySelector(".mobile-terminal-header")?.textContent).toContain(panePhaseText("detached"));
  await act(async () => {
    esc.click();
    send.click();
    emitData("x");
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(host.input).not.toHaveBeenCalled();
  expect(canType()).toBe(false);
  expect(send.disabled).toBe(true);
  expect(esc.disabled).toBe(true);

  await pass(2000);
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "writer"]);
  expect(banner()).toBe("");
  expect(container.querySelector(".mobile-terminal-header")?.textContent).toContain(panePhaseText("live"));
  expect(canType()).toBe(true);
  expect(container.querySelector("textarea")?.value).toBe("pwd");
  expect(send.disabled).toBe(false);
  expect(esc.disabled).toBe(false);
  expect(host.input).not.toHaveBeenCalled();
  await act(async () => { send.click(); await vi.advanceTimersByTimeAsync(0); });
  expect(host.input).toHaveBeenCalledTimes(1);
  expect(atob(host.input.mock.calls[0][0].data_b64)).toBe("pwd\r");
});

async function disconnectWithPendingGrant() {
  const host = fakeHost();
  await open(host);
  // The host granted control, but the reply is still in transit.
  const grant = host.takeControl.getMockImplementation()!;
  let deliver!: () => void;
  host.takeControl.mockImplementationOnce(async (params) => {
    const reply = await grant(params);
    await new Promise<void>((resolve) => { deliver = resolve; });
    return reply;
  });
  host.status.dataAlive = false;
  await pass(2000);
  expect(banner()).toContain(t("hosts.takingControl"));
  expect(canType()).toBe(false);
  return { host, deliver: () => act(async () => { deliver(); await vi.advanceTimersByTimeAsync(0); }) };
}

it("ignores a late control grant after a second disconnect and restores input only on the next retry", async () => {
  const { host, deliver } = await disconnectWithPendingGrant();
  host.client.transportStatus = vi.fn(async () => ({ ...host.status })).mockRejectedValueOnce(unreachable());
  await pass(2000);
  expect(banner()).toContain(t("mobile.reconnecting"));
  await deliver();
  expect(banner()).toContain(t("hosts.errorUnreachable"));
  expect(canType()).toBe(false);
  const send = container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!;
  expect(send.disabled).toBe(true);
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader"]);

  await pass(2000);
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "reader", "writer"]);
  expect(banner()).toBe("");
  expect(canType()).toBe(true);
  expect(send.disabled).toBe(false);
});

it("ignores a late control grant after a second disconnect when the newer grant arrives first", async () => {
  const { host, deliver } = await disconnectWithPendingGrant();
  host.status.controlAlive = false;
  await pass(2000);
  expect(host.reconnect).toHaveBeenCalledTimes(2);
  expect(host.takeControl).toHaveBeenCalledTimes(2);
  expect(canType()).toBe(true);

  await deliver();
  await pass(2000);
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "reader", "writer"]);
  expect(banner()).toBe("");
  expect(alertText()).toBeNull();
  expect(canType()).toBe(true);
});

it("takes the input back from a host whose older daemon still names this view as its owner", async () => {
  const host = fakeHost({ keepsOwner: true });
  await open(host);
  host.status.dataAlive = false;
  await pass(2000);
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "writer"]);
  expect(canType()).toBe(true);
});

it("leaves the input with a view that took it while the phone was away", async () => {
  const host = fakeHost();
  await open(host);
  host.status.controlAlive = false;
  host.owner = "laptop";
  await pass(2000);
  expect(host.attach).toHaveBeenCalledTimes(2);
  expect(host.takeControl).not.toHaveBeenCalled();
  expect(canType()).toBe(false);
  expect(banner()).toContain("laptop");
});

it("shows progress while taking input back and restores the action after failure", async () => {
  const host = fakeHost();
  await open(host);
  host.owner = "laptop";
  await act(async () => {
    host.emit({ kind: "session.owner_changed", payload: { session_id: "session", epoch: "new", owner_view_id: "laptop", new_owner_label: "laptop" } });
  });
  let fail!: (error: Error) => void;
  host.takeControl.mockImplementationOnce(() => new Promise<never>((_, reject) => { fail = reject; }));
  const button = () => container.querySelector<HTMLButtonElement>(".mobile-owner button")!;
  act(() => button().click());
  expect(button().textContent).toBe(t("hosts.takingControl"));
  expect(button().getAttribute("aria-busy")).toBe("true");
  expect(button().getAttribute("aria-disabled")).toBe("true");
  await act(async () => button().click());
  expect(host.takeControl).toHaveBeenCalledTimes(1);

  await act(async () => fail(new Error("denied")));
  expect(alertText()).toBe("denied");
  expect(button().textContent).toBe(t("hosts.takeControl"));
  expect(button().getAttribute("aria-busy")).toBe("false");
  expect(button().getAttribute("aria-disabled")).toBe("false");
});

it("keeps the connection and the input over a short switch to another app", async () => {
  const host = fakeHost();
  await open(host);
  await show(false);
  await pass(5000);
  await show(true);
  await pass(4000);
  expect(host.reconnect).not.toHaveBeenCalled();
  expect(host.attach).toHaveBeenCalledTimes(1);
  expect(canType()).toBe(true);
  // After a long one the status can still say "alive" for a connection the host dropped.
  await show(false);
  await pass(11_000);
  await show(true);
  expect(host.reconnect).toHaveBeenCalledTimes(1);
  expect(canType()).toBe(true);
});

it("says why it cannot connect, slows down, and tries at once when the app is opened again", async () => {
  const host = fakeHost();
  await open(host);
  host.status.controlAlive = host.status.dataAlive = false;
  host.reconnect.mockRejectedValue(unreachable());
  await pass(2000);
  expect(host.reconnect).toHaveBeenCalledTimes(1);
  expect(banner()).toContain(t("hosts.errorUnreachable"));
  await pass(58_000);
  const tries = host.reconnect.mock.calls.length;
  expect(tries).toBeGreaterThanOrEqual(5);
  expect(tries).toBeLessThanOrEqual(8);
  await show(false);
  host.reconnect.mockImplementation(async () => { host.status.controlAlive = host.status.dataAlive = true; host.status.generation += 1; });
  await show(true);
  expect(host.reconnect).toHaveBeenCalledTimes(tries + 1);
  expect(banner()).toBe("");
  expect(alertText()).toBeNull();
  expect(canType()).toBe(true);
});

it("retries immediately during backoff without changing sessions or sending the draft", async () => {
  const host = fakeHost();
  useDraftStore.setState({ drafts: { session: "pwd" } });
  await open(host);
  const original = host.attach.mock.calls[0][0];
  host.status.dataAlive = false;
  host.reconnect.mockRejectedValue(unreachable());
  await pass(30_000);
  const attempts = host.reconnect.mock.calls.length;
  expect(attempts).toBeGreaterThanOrEqual(5);
  expect(canType()).toBe(false);
  expect(banner()).toContain(t("hosts.errorUnreachable"));
  const retry = container.querySelector<HTMLButtonElement>(".mobile-owner button");
  expect(retry?.textContent).toBe(t("terminal.overlay.retry"));

  let finish!: () => void;
  host.reconnect.mockImplementationOnce(() => new Promise<void>(resolve => {
    finish = () => { host.status.dataAlive = true; host.status.generation++; resolve(); };
  }));
  await act(async () => { retry!.click(); retry!.click(); });
  expect(host.reconnect).toHaveBeenCalledTimes(attempts + 1);
  expect(container.querySelector(".mobile-owner button")).toBeNull();
  expect(banner()).toContain(t("mobile.reconnecting"));
  expect(canType()).toBe(false);
  await act(async () => { finish(); await vi.advanceTimersByTimeAsync(0); });
  expect(banner()).toBe("");
  expect(canType()).toBe(true);
  expect(container.querySelector("textarea")?.value).toBe("pwd");
  expect(host.input).not.toHaveBeenCalled();
  expect(host.attach.mock.calls.at(-1)?.[0]).toMatchObject({
    session_id: original.session_id, view_id: original.view_id, access: "writer",
  });
});

it("attaches again when another call replaced the connection or the host dropped the view", async () => {
  const host = fakeHost();
  await open(host);
  host.status.generation += 1;
  await pass(2000);
  expect(host.reconnect).not.toHaveBeenCalled();
  expect(host.attach).toHaveBeenCalledTimes(3);
  expect(canType()).toBe(true);

  const view = host.owner!;
  const epoch = `epoch-${host.attach.mock.calls.length + host.takeControl.mock.calls.length}`;
  host.owner = null;
  await act(async () => {
    host.emit({ kind: "session.replay_required", payload: { session_id: "session", view_id: view, epoch, first_seq: "1" } });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(host.attach).toHaveBeenCalledTimes(5);
  expect(canType()).toBe(true);
});

it("tells the person about lost input until input arrives again", async () => {
  const host = fakeHost();
  await open(host);
  host.input.mockRejectedValueOnce(new RpcClientError("STALE_EPOCH", "epoch does not match any attached view"));
  const escape = () => act(async () => {
    [...container.querySelectorAll("button")].find((button) => button.textContent === "Esc")!.click();
    await vi.advanceTimersByTimeAsync(0);
  });
  await escape();
  await pass(2000);
  expect(alertText()).toBe(t("terminal.input.discardedOnReconnect"));
  expect(canType()).toBe(true);
  await escape();
  expect(alertText()).toBeNull();
});

it("stops asking when the host answers that the terminal is gone", async () => {
  const host = fakeHost();
  await open(host);
  host.status.controlAlive = false;
  host.attach.mockRejectedValue(new RpcClientError("INVALID_ARGUMENT", "session not found"));
  await pass(2000);
  expect(alertText()).toBe(t("hosts.errorSessionGone"));
  expect(banner()).toBe("");
  expect(container.querySelector(".mobile-terminal-header")?.textContent).toContain(panePhaseText("exited"));
  expect(canType()).toBe(false);
  expect(container.querySelector(".mobile-terminal-header button")?.getAttribute("aria-label")).toBe(t("mobile.back"));
  const attempts = host.attach.mock.calls.length;
  host.status.generation += 1;
  await pass(30_000);
  expect(host.attach).toHaveBeenCalledTimes(attempts);
});
