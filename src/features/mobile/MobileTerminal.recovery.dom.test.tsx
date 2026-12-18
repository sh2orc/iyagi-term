import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileTerminal } from "./MobileTerminal";
import { HostClientManager } from "../bridge/hostClients";
import { TerminalRegistry, type TerminalLike } from "../terminal/registry";
import { RpcClientError, type DaemonClient, type DaemonEvent } from "../daemon/client";
import type { AttachParams } from "../../generated/AttachParams";
import type { AttachResult } from "../../generated/AttachResult";
import type { InputParams } from "../../generated/InputParams";
import { useDraftStore } from "../summary/draftStore";
import { useSummaryStore } from "../summary/summaryStore";
import { panePhaseText } from "../monitor/statusStrings";
import { t } from "../../i18n";

/** A host as the phone sees it: one connection, one input owner per terminal. */
function fakeHost({ keepsOwner = false } = {}) {
  const status = { controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false };
  const host = { status, owner: null as string | null, emit: (_event: DaemonEvent): void => undefined };
  let epoch = 0;
  const attach = vi.fn(async (params: AttachParams): Promise<AttachResult> => {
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
  useSummaryStore.getState().reset();
  vi.useRealTimers();
});

it.each(["before submit", "while awaiting acceptance"])("protects an identical AI draft staged %s from ordinary mobile input", async timing => {
  const host = fakeHost();
  const origin = { sourceSeq: "0", updatedAtMs: 3 };
  useDraftStore.getState().set("local", "session", "pwd");
  let accept!: () => void;
  host.input.mockImplementationOnce(params => new Promise(resolve => {
    accept = () => resolve({ input_id: params.input_id, accepted_bytes: 4 });
  }));
  host.client.summaryDraftSend = vi.fn();
  await open(host);
  const stage = () => expect(useDraftStore.getState().stage("local", "session", "pwd", origin)).toBe(true);
  await act(async () => {
    if (timing === "before submit") stage();
    container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!.click();
  });
  if (timing === "before submit") {
    expect(host.input).not.toHaveBeenCalled();
    expect(alertText()).toBe(t("summary.draftChanged"));
  } else {
    expect(host.input).toHaveBeenCalledTimes(1);
    await act(async () => { stage(); accept(); });
    expect(container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!.disabled).toBe(false);
  }
  expect(host.client.summaryDraftSend).not.toHaveBeenCalled();
  expect(container.querySelector("textarea")!.value).toBe("pwd");
  expect(useDraftStore.getState().origins.session).toEqual(origin);
});

it.each([
  ["a poll reports an invalid channel before a healthy reply", "summary.sendNotReady"],
  ["reconnect restores control", "summary.sendNotReady"],
  ["reconnect precedes a late summary", "summary.sendNotReady"],
  ["the session exits before a late summary", "summary.sendNotReady"],
  ["the reply arrives while the app is still in the background", "summary.sendNotReady"],
  ["reconnect precedes a late error", "summary.sendNotReady"],
  ["replay is required before the recovery status arrives", "summary.sendNotReady"],
  ["the connection generation changes before the next poll", "summary.sendNotReady"],
  ["the attached generation is missing", "summary.sendNotReady"],
  ["the attached generation is negative", "summary.sendNotReady"],
  ["the attached generation is unsafe", "summary.sendNotReady"],
  ["the data channel status is not boolean", "summary.sendNotReady"],
  ["the transport changes before a late summary", "summary.sendNotReady"],
  ["direct input opens and closes", "summary.sendNotReady"],
  ["IME composition starts before the first input event", "summary.sendNotReady"],
  ["an auxiliary key changes input without output", "summary.sendNotReady"],
  ["output catches up to the summary", "summary.stale"],
  ["the stale warning has not rendered yet", "summary.stale"],
  ["only the summary text changes", "summary.changed"],
  ["only the attention flag changes", "summary.changed"],
] as const)("keeps a reviewed draft when %s during summary refresh", async (change, message) => {
  const host = fakeHost();
  if (change === "the attached generation is missing") Reflect.deleteProperty(host.status, "generation");
  if (change === "the attached generation is negative") host.status.generation = -1;
  if (change === "the attached generation is unsafe") host.status.generation = Number.MAX_SAFE_INTEGER + 1;
  const reconnect = change.startsWith("reconnect");
  const exited = change === "the session exits before a late summary";
  const background = change === "the reply arrives while the app is still in the background";
  const auxiliaryInput = change === "an auxiliary key changes input without output";
  const invalidPoll = change === "a poll reports an invalid channel before a healthy reply";
  const seq = reconnect || invalidPoll ? "0" : "1";
  const record = {
    session_id: "session", enabled: true, status: "working" as const, summary: "review",
    needs_attention: false, source_seq: seq, updated_at_ms: 3, stale: false,
  };
  const origin = { sourceSeq: seq, updatedAtMs: 3 };
  useSummaryStore.setState({ records: { session: record } });
  useDraftStore.setState({ drafts: { session: "pwd" }, origins: { session: origin } });
  let finish!: () => void;
  host.client.summaryList = vi.fn().mockImplementation(() => new Promise((resolve, reject) => {
    finish = () => {
      if (change === "reconnect precedes a late error") return reject(new Error("old connection"));
      const changed = exited || change === "only the summary text changes" || change === "reconnect precedes a late summary" ||
        change === "the transport changes before a late summary" || change === "the attached generation is unsafe";
      resolve({ items: [changed ? { ...record, summary: "new" } :
        change === "only the attention flag changes" ? { ...record, needs_attention: true } : record] });
    };
  }));
  host.client.summaryDraftSend = vi.fn().mockRejectedValue(new Error("unexpected send"));
  await open(host);
  await act(async () => {
    if (change === "the stale warning has not rendered yet") {
      useSummaryStore.getState().upsert("local", { ...record, stale: true });
      expect(container.textContent).not.toContain(t("summary.stale"));
    }
    container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!.click();
  });
  expect(host.client.summaryList).toHaveBeenCalledTimes(1);
  let releaseStatus: (() => void) | undefined;
  if (background) {
    await show(false);
    await pass(11_000);
    expect(host.reconnect).not.toHaveBeenCalled();
  } else if (exited) {
    act(() => host.emit({ kind: "session.exited", payload: {
      session_id: "session", exit_code: 0, descendants_remaining: false, reason: "process_exit",
    } }));
  } else if (invalidPoll) {
    // The final status read succeeds. The earlier click must still be invalid.
    host.client.transportStatus = vi.fn(async () => ({ ...host.status }))
      .mockResolvedValueOnce({ ...host.status, controlAlive: "false" as unknown as boolean });
    await pass(2000);
  } else if (reconnect) {
    host.status.dataAlive = false;
    await pass(2000);
    expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "writer"]);
  } else if (change === "replay is required before the recovery status arrives") {
    host.client.transportStatus = vi.fn(async () => ({ ...host.status }))
      .mockImplementationOnce(() => new Promise<typeof host.status>(resolve => {
        releaseStatus = () => resolve({ ...host.status });
      }));
    act(() => host.emit({ kind: "session.replay_required", payload: {
      session_id: "session", view_id: host.owner!, epoch: "epoch-1", first_seq: "1",
    } }));
    expect(releaseStatus).toBeDefined();
  } else if (change === "the connection generation changes before the next poll" || change === "the transport changes before a late summary") {
    host.status.generation++;
  } else if (change === "the data channel status is not boolean") {
    host.client.transportStatus = vi.fn(async () => ({ ...host.status }))
      .mockResolvedValueOnce({ ...host.status, dataAlive: 1 as unknown as boolean });
  } else if (change === "direct input opens and closes") {
    for (const label of [t("mobile.directInput"), t("mobile.inputMode")]) {
      const toggle = Array.from(container.querySelectorAll("button")).find(button => button.textContent === label);
      await act(async () => toggle!.click());
    }
  } else if (change === "IME composition starts before the first input event") {
    act(() => {
      container.querySelector(".mobile-input textarea")!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
  } else if (auxiliaryInput) {
    const pipe = Array.from(container.querySelectorAll<HTMLButtonElement>(".mobile-aux button")).find(button => button.textContent === "|");
    await act(async () => {
      pipe!.click();
      await vi.advanceTimersByTimeAsync(0);
    });
  } else if (change === "output catches up to the summary") {
    act(() => useSummaryStore.getState().observeOutput("local", "session", seq));
  }
  await act(async () => { finish(); await vi.advanceTimersByTimeAsync(0); });
  expect(host.client.summaryDraftSend).not.toHaveBeenCalled();
  expect(host.input.mock.calls.map(([params]) => atob(params.data_b64))).toEqual(auxiliaryInput ? ["|"] : []);
  if (exited || invalidPoll || reconnect || change.startsWith("the attached generation") || change === "the transport changes before a late summary") {
    expect(useSummaryStore.getState().records.session).toEqual(record);
  }
  expect(alertText()).toBe(t(message));
  expect(canType()).toBe(true);
  expect(container.querySelector("textarea")?.value).toBe("pwd");
  expect(useDraftStore.getState().origins.session).toEqual(origin);
  if (background) {
    await show(true);
    expect(host.reconnect).toHaveBeenCalledOnce();
    expect(host.client.summaryDraftSend).not.toHaveBeenCalled();
    expect(host.input).not.toHaveBeenCalled();
    expect(container.querySelector("textarea")?.value).toBe("pwd");
    expect(useDraftStore.getState().origins.session).toEqual(origin);
  }
  if (change === "the connection generation changes before the next poll") {
    await pass(2000);
    expect(host.attach).toHaveBeenCalledTimes(3);
  }
  const composing = change === "IME composition starts before the first input event";
  if (releaseStatus) {
    await act(async () => { releaseStatus?.(); await vi.advanceTimersByTimeAsync(0); });
    expect(host.attach).toHaveBeenCalledTimes(3);
    expect(host.client.summaryDraftSend).not.toHaveBeenCalled();
  }
  const attention = change === "only the attention flag changes";
  if (attention) expect(container.querySelector(".mobile-input")?.textContent).toContain(t("summary.attentionTitle"));
  if (composing) {
    await act(async () => container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!.click());
    expect(host.client.summaryList).toHaveBeenCalledTimes(1);
    expect(host.client.summaryDraftSend).not.toHaveBeenCalled();
    expect(useDraftStore.getState().drafts.session).toBe("pwd");
    act(() => {
      container.querySelector(".mobile-input textarea")!.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
  }
  if (invalidPoll || releaseStatus || attention || composing || change === "the stale warning has not rendered yet" || change === "the connection generation changes before the next poll") {
    await act(async () => container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!.click());
    await act(async () => finish());
    expect(host.client.summaryDraftSend).toHaveBeenCalledTimes(1);
  }
});

it.each(["add", "list refresh"] as const)("invalidates a pending mobile draft send when its host re-registers with the same client via %s", async mode => {
  const host = fakeHost();
  const record = { session_id: "session", enabled: true, status: "working" as const, summary: "review",
    needs_attention: false, source_seq: "0", updated_at_ms: 3, stale: false };
  const origin = { sourceSeq: "0", updatedAtMs: 3 };
  useSummaryStore.setState({ records: { "remote:session": record } });
  useDraftStore.setState({ drafts: { "remote:session": "pwd" }, origins: { "remote:session": origin } });
  let finish!: () => void;
  host.client.summaryList = vi.fn().mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ items: [record] });
  }));
  host.client.summaryDraftSend = vi.fn().mockRejectedValue(new Error("unconfirmed"));
  const remote = { host_id: "remote", name: "server", direct_addr: "100.64.0.1:47391",
    color: "blue", control_alive: true, data_alive: true };
  let listed = true;
  const manager = new HostClientManager({} as DaemonClient, {
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "hosts_list") return (listed ? [remote] : []) as T;
      if (command === "hosts_add") return { ...remote, host_id: args?.hostId } as T;
      throw new Error(command);
    },
    channel: () => { throw new Error("unused"); },
  }, () => host.client);
  await manager.ready;
  const registry = new TerminalRegistry({ createTerminal: () => terminalLike(), createDom: () => document.createElement("div") });
  await act(async () => {
    root.render(<MobileTerminal manager={manager} client={host.client} hostId="remote" hostName="server"
      title="sh" sessionId="session" writer registry={registry} onClose={() => undefined} />);
    await vi.advanceTimersByTimeAsync(0);
  });
  const submit = async (registeredId: string) => {
    await act(async () => container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!.click());
    await act(async () => {
      if (mode === "list refresh" && registeredId === "remote") {
        listed = false;
        await manager.refresh();
        listed = true;
        await manager.refresh();
      } else {
        await manager.add({ host_id: registeredId, direct_addr: remote.direct_addr, pairing_code: "code" });
      }
      expect(manager.get("remote")).toBe(host.client);
      finish();
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  await submit("remote");
  expect(host.client.summaryDraftSend).not.toHaveBeenCalled();
  expect(alertText()).toBe(t("summary.sendNotReady"));
  expect(container.querySelector("textarea")?.value).toBe("pwd");
  expect(useDraftStore.getState().origins["remote:session"]).toEqual(origin);
  await submit("other");
  expect(host.client.summaryList).toHaveBeenCalledTimes(2);
  expect(host.client.summaryDraftSend).toHaveBeenCalledTimes(1);
  expect(host.input).not.toHaveBeenCalled();
  manager.dispose();
});

it("blocks duplicate draft sends after reopening a session while its first reply is pending", async () => {
  const host = fakeHost();
  const record = { session_id: "session", enabled: true, status: "working" as const, summary: "review",
    needs_attention: false, source_seq: "0", updated_at_ms: 3, stale: false };
  const origin = { sourceSeq: "0", updatedAtMs: 3 };
  useSummaryStore.setState({ records: { session: record } });
  useDraftStore.setState({ drafts: { session: "pwd" }, origins: { session: origin } });
  host.client.summaryList = vi.fn().mockResolvedValue({ items: [record] });
  let loseReply!: () => void;
  host.client.summaryDraftSend = vi.fn()
    .mockImplementationOnce(() => new Promise((_, reject) => {
      loseReply = () => reject(new Error("lost reply"));
    }))
    .mockRejectedValue(new Error("unconfirmed"));
  const submit = () => act(async () => container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!.click());
  await open(host);
  await submit();
  expect(host.client.summaryDraftSend).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  await open(host);
  // If a second refresh starts, its reply can outlive the first send's lock.
  let finishRefresh!: () => void;
  const delayed = new Promise<{ items: typeof record[] }>(resolve => {
    finishRefresh = () => resolve({ items: [record] });
  });
  vi.mocked(host.client.summaryList!).mockReturnValueOnce(delayed);
  await submit();
  expect(host.client.summaryDraftSend).toHaveBeenCalledTimes(1);
  await act(async () => loseReply());
  await act(async () => finishRefresh());
  expect(host.client.summaryDraftSend).toHaveBeenCalledTimes(1);
  expect(host.client.summaryList).toHaveBeenCalledTimes(1);
  expect(alertText()).toBe(t("summary.sendPending"));
  expect(container.querySelector("textarea")?.value).toBe("pwd");
  expect(useDraftStore.getState().origins.session).toEqual(origin);
  await submit();
  expect(host.client.summaryDraftSend).toHaveBeenCalledTimes(2);
  expect(host.input).not.toHaveBeenCalled();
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

it.each(["omitted", "null"])("keeps mobile input locked when the recovery writer reply has no owner (%s)", async form => {
  const { host, deliver } = await disconnectWithPendingGrant();
  host.owner = null;
  host.attach.mockResolvedValueOnce({
    epoch: "unowned", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24,
    ...(form === "null" ? { owner_view_id: null } : {}),
  });
  await deliver();
  expect(canType()).toBe(false);
  await pass(2000);
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "writer", "reader"]);
  expect(host.takeControl).toHaveBeenCalledOnce();
  expect(canType()).toBe(false);
  expect(banner()).toContain(t("hosts.noOwner"));
  await act(async () => container.querySelector<HTMLButtonElement>(".mobile-owner button")!.click());
  expect(host.takeControl).toHaveBeenCalledTimes(2);
  expect(canType()).toBe(true);
  expect(host.input).not.toHaveBeenCalled();
});

it("resumes as a reader when another device takes control before the recovery grant arrives", async () => {
  const { host, deliver } = await disconnectWithPendingGrant();
  host.owner = "laptop";
  act(() => host.emit({
    kind: "session.owner_changed",
    payload: { session_id: "session", epoch: "newer", owner_view_id: "laptop", new_owner_label: "laptop" },
  }));
  await deliver();
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader"]);
  expect(canType()).toBe(false);
  expect(banner()).toContain("laptop");
  await pass(2000);
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "reader"]);
  expect(host.takeControl).toHaveBeenCalledTimes(1);
  expect(host.owner).toBe("laptop");
  expect(host.input).not.toHaveBeenCalled();
  expect(canType()).toBe(false);
  expect(banner()).toContain("laptop");
  expect(alertText()).toBeNull();
});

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

  button().addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
  await act(async () => button().click());
  expect(host.takeControl).toHaveBeenCalledTimes(1);
  expect(host.owner).toBe("laptop");
  expect(canType()).toBe(false);
  expect(alertText()).toBe("denied");

  // A fast refusal can arrive between the two clicks of one double-click.
  await act(async () => {
    button().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
  });
  expect(host.takeControl).toHaveBeenCalledTimes(1);
  expect(host.owner).toBe("laptop");
  expect(canType()).toBe(false);
  expect(alertText()).toBe("denied");

  await act(async () => button().click());
  expect(host.takeControl).toHaveBeenCalledTimes(2);
  expect(canType()).toBe(true);
  expect(host.input).not.toHaveBeenCalled();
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

it.each([
  ["controlAlive", false], ["dataAlive", false],
  ["controlAlive", "false"], ["dataAlive", 1],
] as const)("keeps input locked when %s is %j after a foreground redial", async (channel, value) => {
  const host = fakeHost();
  useDraftStore.setState({ drafts: { session: "pwd" } });
  await open(host);
  await show(false);
  await pass(11_000);
  host.reconnect.mockImplementationOnce(async () => {
    host.status.generation++;
    host.status[channel] = value as boolean;
  });
  await show(true);
  expect(host.reconnect).toHaveBeenCalledOnce();
  expect(canType()).toBe(false);
  expect(banner()).toContain(t("hosts.errorUnreachable"));
  expect(host.attach).toHaveBeenCalledOnce();
  expect(host.takeControl).not.toHaveBeenCalled();
  expect(container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!.disabled).toBe(true);

  // The next automatic check can reconnect and reclaim the same session.
  await pass(2_000);
  expect(host.reconnect).toHaveBeenCalledTimes(2);
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "writer"]);
  expect(canType()).toBe(true);
  expect(container.querySelector("textarea")!.value).toBe("pwd");
  expect(host.input).not.toHaveBeenCalled();
});

it.each([undefined, -1, Number.MAX_SAFE_INTEGER + 1])(
  "keeps input locked after a foreground redial with invalid generation %s",
  async generation => {
    const host = fakeHost();
    useDraftStore.setState({ drafts: { session: "pwd" } });
    await open(host);
    await show(false);
    await pass(11_000);
    host.client.transportStatus = vi.fn(async () => ({ ...host.status }))
      .mockResolvedValueOnce({ ...host.status, generation: generation as number });
    await show(true);
    expect(host.reconnect).toHaveBeenCalledOnce();
    expect(canType()).toBe(false);
    expect(host.attach).toHaveBeenCalledOnce();
    expect(host.takeControl).not.toHaveBeenCalled();
    expect(banner()).toContain(t("hosts.errorUnreachable"));

    await pass(2_000);
    expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "writer"]);
    expect(canType()).toBe(true);
    expect(container.querySelector("textarea")!.value).toBe("pwd");
    expect(host.input).not.toHaveBeenCalled();
  },
);

it.each(["success", "failure"])("locks input on a long return and redials after a late pre-suspension status %s", async outcome => {
  const host = fakeHost();
  useDraftStore.setState({ drafts: { session: "pwd" } });
  const terminal = terminalLike();
  let output = "";
  terminal.write = (data, done) => {
    output += typeof data === "string" ? data : new TextDecoder().decode(data);
    done?.();
  };
  await open(host, terminal);
  let finishCheck!: () => void;
  host.client.transportStatus = vi.fn(async () => ({ ...host.status })).mockImplementationOnce(
    () => new Promise<typeof host.status>((resolve, reject) => {
      finishCheck = () => outcome === "failure" ? reject(unreachable()) : resolve({ ...host.status });
    }),
  );
  await pass(2000);
  await show(false);
  await pass(11_000);
  await show(true);
  expect(canType()).toBe(false);
  expect(banner()).toContain(t("mobile.reconnecting"));
  expect(container.querySelector<HTMLButtonElement>(".mobile-input button[type=submit]")!.disabled).toBe(true);
  await act(async () => { finishCheck(); await vi.advanceTimersByTimeAsync(0); });
  expect(host.reconnect).toHaveBeenCalledTimes(1);
  expect(host.attach.mock.calls.map(([params]) => params.access)).toEqual(["writer", "reader", "writer"]);
  expect(banner()).toBe("");
  expect(canType()).toBe(true);
  expect(container.querySelector("textarea")!.value).toBe("pwd");
  expect(host.input).not.toHaveBeenCalled();
  const old = await host.attach.mock.results[0].value;
  const current = await host.attach.mock.results[2].value;
  const emit = (epoch: string, seq: string, text: string) => host.emit({ kind: "session.output", payload: {
    session_id: "session", epoch, seq, kind: "output", data_b64: btoa(text), raw_len: text.length,
  } });
  emit(current.epoch, "1", "new");
  emit(old.epoch, "2", "old");
  emit(current.epoch, "2", " output");
  await pass(20);
  expect(output).toBe("new output");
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

it.each(["poll", "redial", "recheck", "failed poll"])("stops foreground recovery if the terminal exits during %s", async stage => {
  const host = fakeHost();
  await open(host);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  if (stage === "redial") host.reconnect.mockImplementationOnce(() => pending);
  else {
    host.client.transportStatus = vi.fn(async () => ({ ...host.status })).mockImplementationOnce(async () => {
      await pending;
      if (stage === "failed poll") throw unreachable();
      return { ...host.status };
    });
    if (stage !== "recheck") await pass(2000);
  }
  await show(false);
  await pass(11_000);
  await show(true);
  expect(canType()).toBe(false);
  const dials = stage === "redial" || stage === "recheck" ? 1 : 0;
  expect(host.reconnect).toHaveBeenCalledTimes(dials);
  act(() => host.emit({ kind: "session.exited", payload: {
    session_id: "session", exit_code: 0, descendants_remaining: false, reason: "process_exit",
  } }));
  release();
  await pass(10_000);
  expect(host.reconnect).toHaveBeenCalledTimes(dials);
  expect(host.attach).toHaveBeenCalledOnce();
  expect(host.takeControl).not.toHaveBeenCalled();
  expect(banner()).toBe("");
  expect(container.querySelector(".mobile-terminal-header")?.textContent).toContain(panePhaseText("exited"));
  expect(canType()).toBe(false);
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
