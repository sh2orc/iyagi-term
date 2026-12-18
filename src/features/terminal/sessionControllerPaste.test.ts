/**
 * 붙여넣기 입구 두 개 — 네이티브 paste 이벤트(pasteText)와 클립보드 읽기
 * (pasteFromClipboard) — 가 같은 규칙(1 MiB 한도·개행 정규화·pane별 bracketed
 * paste)으로 가리킨 pane에 보내는지.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient, DaemonEvent, DaemonEventListener, PipelineClient } from "../daemon/client";
import { base64ToBytes } from "../daemon/base64";
import { MockDaemonClient } from "../daemon/mockClient";
import type { SessionOutput } from "../../generated/SessionOutput";
import { SessionController } from "./sessionController";
import { inputIssueOf, setInputIssue } from "./inputHealth";
import { SessionPipeline } from "./pipeline";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { PASTE_MAX_BYTES } from "../security/paste";
import { t } from "../../i18n";

function fakeTerminal(bracketedPasteMode: boolean): TerminalLike {
  return {
    open: () => undefined,
    write: () => undefined,
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
    modes: { bracketedPasteMode },
  };
}

function pane(leafId: string, viewId: string): PaneMeta {
  return {
    leafId,
    viewId,
    sessionId: null,
    workloadId: null,
    title: "zsh",
    cwd: null,
    phase: "live",
    error: null,
    usage: null,
    flowBlocked: false,
  };
}

/** leaf-1(view-1, 괄호 모드 꺼짐, 초점)·leaf-2(view-2, 괄호 모드 켜짐)와 pane별 전송 기록. */
function setup(savePasteImage?: { save: () => Promise<string> }) {
  const terminals = [fakeTerminal(false), fakeTerminal(true)];
  const registry = new TerminalRegistry({
    createTerminal: () => terminals.shift() ?? fakeTerminal(false),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
  });
  registry.acquire("view-1");
  registry.acquire("view-2");
  useWorkbenchStore.setState({
    panes: { "leaf-1": pane("leaf-1", "view-1"), "leaf-2": pane("leaf-2", "view-2") },
    focusedLeafId: "leaf-1",
    modal: null,
    broadcastInput: false,
  });
  const controller = new SessionController({ client: {} as unknown as DaemonClient, registry, platform: "darwin", savePasteImage });
  const sent: Record<string, string[]> = { "view-1": [], "view-2": [] };
  const pipelines = (controller as unknown as { pipelines: Map<string, unknown> }).pipelines;
  for (const viewId of Object.keys(sent)) {
    pipelines.set(viewId, {
      canAcceptLargeInput: () => true,
      // 진짜 pipeline과 같은 계약: 괄호 여부는 보내는 순간에 묻는다.
      sendLargeInput: async (data: string, options?: { bracketed?: () => boolean }) => {
        sent[viewId].push(options?.bracketed?.() ? `\x1b[200~${data}\x1b[201~` : data);
        return true;
      },
    });
  }
  return { controller, sent, pipelines, registry };
}

/**
 * 아직 "기록 재생 중…"인 진짜 pipeline — 저널 기록 하나를 받아야 live가 된다.
 * 보낸 입력은 `sent[viewId]`에 쌓인다.
 */
/** 마이크로태스크 몇 차례 — 약속 뒤처리(.then 등)까지 돌게 한다. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function replayingPipeline(
  viewId: string,
  bracketed: boolean,
  sent: Record<string, string[]>,
  ended = false,
): SessionPipeline {
  const sessionId = `session-${viewId}`;
  const client: PipelineClient = {
    // ended: 끝난 세션 — 재생은 계속되지만 보낼 PTY가 없다.
    sessionAttach: async () => ({ epoch: "e1", replay_from_seq: "1", last_seq: "1", cols: 80, rows: 24, ...(ended ? { exited: true } : {}) }),
    sessionInput: async (params) => {
      sent[viewId].push(new TextDecoder().decode(base64ToBytes(params.data_b64)));
      return { input_id: params.input_id, accepted_bytes: 0 };
    },
    sessionResize: async () => ({ resize_id: "r", applied_seq: "0" }),
    sessionAck: () => undefined,
  };
  return new SessionPipeline({
    client,
    sessionId,
    viewId,
    terminal: { ...fakeTerminal(bracketed), write: (_data, callback) => callback?.() },
    uuid: () => "u",
  });
}

/** 그 pipeline의 마지막 재생 기록 — 적용되면 live가 된다. */
function replayRecord(viewId: string): SessionOutput {
  return { session_id: `session-${viewId}`, epoch: "e1", seq: "1", kind: "output", data_b64: "YQ==", raw_len: 1 };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useWorkbenchStore.setState({ panes: {}, tabs: [], focusedLeafId: null, modal: null, toast: null, broadcastInput: false });
});

describe("SessionController paste", () => {
  it("부분 전달 가능성을 한 번만 알리고 교체된 화면의 늦은 오류는 무시한다", () => {
    const { controller, pipelines } = setup();
    const internal = controller as unknown as {
      sessionIndex: Map<string, { viewId: string; leafId: string }>;
      recoverFromInputFailure(view: string, session: string, error: Error): void;
    };
    const session = "session-1";
    const target = { ...pane("leaf-1", "view-1"), sessionId: session };
    useWorkbenchStore.setState({ panes: { "leaf-1": target } });
    internal.sessionIndex.set(session, target);
    const toast = vi.spyOn(controller, "toast");
    const fail = (view: string) => internal.recoverFromInputFailure(view, session,
      Object.assign(new Error("write error"), { code: "INPUT_OUTCOME_UNKNOWN" }));
    try {
      fail("old-view");
      expect(toast).not.toHaveBeenCalled();
      fail("view-1");
      fail("view-1");
      expect(inputIssueOf(session)).toBe("unknown");
      expect(toast).toHaveBeenCalledTimes(1);
      expect(toast).toHaveBeenCalledWith(t("terminal.input.unknown", { title: target.title }));
    } finally {
      setInputIssue(session, null);
      pipelines.clear();
      controller.dispose();
    }
  });

  it("pasteText sends to the pane that received the paste, in that pane's paste mode", () => {
    const { controller, sent } = setup();
    controller.pasteText("echo hi\nls", "leaf-2");
    expect(sent["view-2"]).toEqual(["\x1b[200~echo hi\rls\x1b[201~"]);
    expect(sent["view-1"]).toEqual([]);
  });

  it("pasteText without a leafId uses the focused pane", () => {
    const { controller, sent } = setup();
    controller.pasteText("a\r\nb\x1b[31m");
    expect(sent["view-1"]).toEqual(["a\rb[31m"]);
  });

  it("rejects more than 1 MiB with the notice and sends nothing", () => {
    const { controller, sent } = setup();
    controller.pasteText("x".repeat(PASTE_MAX_BYTES + 1), "leaf-1");
    expect(useWorkbenchStore.getState().modal).toMatchObject({ kind: "notice" });
    expect(sent["view-1"]).toEqual([]);
  });

  it("ignores empty text and pastes while a modal is open", () => {
    const { controller, sent } = setup();
    controller.pasteText("", "leaf-1");
    useWorkbenchStore.setState({ modal: { kind: "palette" } });
    controller.pasteText("ls", "leaf-1");
    expect(sent["view-1"]).toEqual([]);
  });

  it("pasteFromClipboard reads the clipboard into the same path", async () => {
    const { controller, sent } = setup();
    vi.stubGlobal("navigator", { clipboard: { readText: vi.fn(async () => "pwd") } });
    await controller.pasteFromClipboard();
    expect(sent["view-1"]).toEqual(["pwd"]);
  });

  it.each([0, 1])("여러 줄 클립보드의 UTF-8 한도를 넘으면 본문을 읽기 전에 거절한다 (1 MiB + %i)", async extra => {
    const save = vi.fn(async () => "/tmp/image.png");
    const { controller, sent } = setup({ save });
    const text = "한\n".repeat(PASTE_MAX_BYTES / 4) + "x".repeat(extra);
    const blob = new Blob([text], { type: "text/plain" });
    const decode = vi.spyOn(blob, "text");
    const item = { types: ["text/plain", "image/png"], getType: async () => blob };
    const readText = vi.fn(async () => "replacement");
    vi.stubGlobal("navigator", { clipboard: { read: async () => [item], readText } });

    await controller.pasteFromClipboard();

    expect(readText).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    if (extra) {
      expect(decode).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().modal).toMatchObject({ kind: "notice", message: expect.stringContaining("1 MiB") });
      expect(sent["view-1"]).toEqual([]);
    } else {
      expect(sent["view-1"]).toEqual([text.replaceAll("\n", "\r")]);
    }
  });

  it("pastes the original multiline clipboard item even if the clipboard changes before a second read", async () => {
    const { controller, sent } = setup({ save: async () => "/tmp/image.png" });
    const readText = vi.fn(async () => "echo replacement\n");
    const item = {
      types: ["image/png", "text/plain"],
      getType: async (type: string) => new Blob(["first\r\nsecond"], { type }),
    };
    vi.stubGlobal("navigator", { clipboard: { read: async () => [item], readText } });

    await controller.pasteFromClipboard();

    expect(sent["view-1"]).toEqual(["first\rsecond"]);
    expect(readText).not.toHaveBeenCalled();
  });

  it("문자셋이 붙은 일반 텍스트도 원래 형식 이름으로 읽어 이미지보다 우선한다", async () => {
    const save = vi.fn(async () => "/tmp/image.png");
    const { controller, sent } = setup({ save });
    const plain = "text/plain;charset=utf-8";
    const getType = vi.fn(async (type: string) =>
      new Blob([type === plain ? "작업 메모" : Uint8Array.of(1)], { type }));
    const readText = vi.fn(async () => "replacement");
    vi.stubGlobal("navigator", { clipboard: {
      read: async () => [{ types: ["image/png", plain], getType }], readText,
    } });

    await controller.pasteFromClipboard();

    expect(sent["view-1"]).toEqual(["작업 메모"]);
    expect(getType.mock.calls).toEqual([[plain]]);
    expect(save).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
  });

  it("첫 항목의 글이 비어도 같은 클립보드의 다음 글을 그림보다 먼저 붙여넣는다", async () => {
    const save = vi.fn(async () => "/tmp/image.png");
    const { controller, sent } = setup({ save });
    const read = vi.fn(async () => [
      { types: ["text/plain", "image/png"], getType: async (type: string) =>
        new Blob([type === "text/plain" ? "" : Uint8Array.of(1)], { type }) },
      { types: ["text/plain"], getType: async () => new Blob(["first\r\nsecond"]) },
    ]);
    const readText = vi.fn(async () => "replacement");
    vi.stubGlobal("navigator", { clipboard: { read, readText } });

    await controller.pasteFromClipboard();

    expect(sent["view-1"]).toEqual(["first\rsecond"]);
    expect(save).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
    expect(readText).not.toHaveBeenCalled();
  });

  it("빈 text/plain 항목이 있어도 같은 클립보드의 이미지를 붙여 넣는다", async () => {
    const { controller, sent } = setup({ save: async () => "/tmp/empty-text-image.png" });
    const readText = vi.fn(async () => "");
    const item = {
      types: ["text/plain", "image/png"],
      getType: async (type: string) => new Blob([type === "text/plain" ? "" : Uint8Array.of(1)], { type }),
    };
    vi.stubGlobal("navigator", { clipboard: { read: async () => [item], readText } });

    await controller.pasteFromClipboard();

    expect(sent["view-1"]).toEqual(["/tmp/empty-text-image.png"]);
    expect(readText).not.toHaveBeenCalled();
  });

  it("빈 원본 텍스트를 나중에 다시 읽은 새 명령으로 바꾸지 않는다", async () => {
    const { controller, sent } = setup({ save: async () => "/tmp/image.png" });
    const readText = vi.fn(async () => "echo replacement\n");
    const item = { types: ["text/plain"], getType: async () => new Blob([""], { type: "text/plain" }) };
    vi.stubGlobal("navigator", { clipboard: { read: async () => [item], readText } });

    await controller.pasteFromClipboard();

    expect(sent["view-1"]).toEqual([]);
    expect(readText).not.toHaveBeenCalled();
  });

  it("does not substitute newer clipboard text if the original item becomes unreadable", async () => {
    vi.useFakeTimers();
    const { controller, sent } = setup({ save: async () => "/tmp/image.png" });
    const item = { types: ["text/plain"], getType: async () => { throw new Error("clipboard changed"); } };
    vi.stubGlobal("navigator", { clipboard: { read: async () => [item], readText: async () => "new command\n" } });

    await controller.pasteFromClipboard();

    expect(sent["view-1"]).toEqual([]);
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.clipboard.readFailed"));
  });

  it.each(["getType", "arrayBuffer", "empty"])("이미지 읽기 실패(%s) 후 새로 복사한 명령을 보내지 않는다", async failure => {
    vi.useFakeTimers();
    const save = vi.fn(async () => "/tmp/image.png");
    const { controller, sent } = setup({ save });
    const readText = vi.fn(async () => "echo replacement\n");
    const item = {
      types: ["image/png"],
      getType: async () => {
        if (failure === "getType") throw new Error("clipboard changed");
        return {
          type: "image/png",
          arrayBuffer: async () => {
            if (failure === "arrayBuffer") throw new Error("unreadable");
            return new ArrayBuffer(0);
          },
        };
      },
    };
    vi.stubGlobal("navigator", { clipboard: { read: async () => [item], readText } });

    await controller.pasteFromClipboard();

    expect(sent["view-1"]).toEqual([]);
    expect(readText).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.clipboard.readFailed"));
  });

  it("처음 읽은 클립보드가 비어 있어도 새로 복사한 명령으로 대체하지 않는다", async () => {
    const { controller, sent } = setup({ save: async () => "/tmp/image.png" });
    const readText = vi.fn(async () => "echo replacement\n");
    vi.stubGlobal("navigator", { clipboard: { read: async () => [], readText } });
    await controller.pasteFromClipboard();
    expect(sent["view-1"]).toEqual([]);
    expect(readText).not.toHaveBeenCalled();
  });

  it("클립보드 접근 자체가 차단되면 알리고 다음 붙여넣기에서만 새 내용을 보낸다", async () => {
    vi.useFakeTimers();
    const { controller, sent } = setup({ save: async () => "/tmp/image.png" });
    const readText = vi.fn(async () => "다시 복사한 내용");
    const getClipboard = vi.fn(() => ({ readText })).mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.stubGlobal("navigator", { get clipboard() { return getClipboard(); } });

    await controller.pasteFromClipboard();
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.clipboard.readFailed"));
    expect(readText).not.toHaveBeenCalled();
    expect(sent["view-1"]).toEqual([]);

    await controller.pasteFromClipboard();
    expect(sent["view-1"]).toEqual(["다시 복사한 내용"]);
    expect(sent["view-2"]).toEqual([]);
  });

  it("항목 조회 자체가 거부되면 기존 텍스트 읽기로 붙여넣는다", async () => {
    const { controller, sent } = setup({ save: async () => "/tmp/image.png" });
    const read = async () => { throw new Error("denied"); };
    vi.stubGlobal("navigator", { clipboard: { read, readText: async () => "pwd" } });
    await controller.pasteFromClipboard();
    expect(sent["view-1"]).toEqual(["pwd"]);
  });

  it("권한 거부 전에 대상이 바뀌면 다시 읽지 않고 새 붙여넣기 요청만 처리한다", async () => {
    const { controller, sent } = setup({ save: async () => "/tmp/image.png" });
    const read = vi.fn(async () => {
      throw new DOMException("denied", "NotAllowedError");
    });
    const readText = vi.fn(async () => "pwd");
    vi.stubGlobal("navigator", { clipboard: { read, readText } });

    const pending = controller.pasteFromClipboard();
    useWorkbenchStore.setState({ focusedLeafId: "leaf-2" });
    await pending;
    expect(readText).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.clipboard.targetChanged"));
    expect(sent).toEqual({ "view-1": [], "view-2": [] });

    await controller.pasteFromClipboard();
    expect(readText).toHaveBeenCalledTimes(1);
    expect(sent).toEqual({ "view-1": [], "view-2": ["\x1b[200~pwd\x1b[201~"] });
  });

  it("does not send a pending clipboard read to newly enabled broadcast recipients", async () => {
    const { controller, sent } = setup();
    vi.stubGlobal("navigator", { clipboard: { readText: async () => {
      useWorkbenchStore.setState({ broadcastInput: true });
      return "pwd";
    } } });
    await controller.pasteFromClipboard();
    expect(sent).toEqual({ "view-1": [], "view-2": [] });
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.clipboard.targetChanged"));
  });

  it("explains why a read-only pane cannot paste before reading the clipboard", async () => {
    const { controller, sent } = setup();
    const readText = vi.fn(async () => "pwd");
    vi.stubGlobal("navigator", { clipboard: { readText } });
    useWorkbenchStore.setState({ panes: { "leaf-1": { ...pane("leaf-1", "view-1"), readOnly: true } } });
    await controller.pasteFromClipboard();
    expect(readText).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.paste.readOnly"));
    controller.pasteText("pwd", "leaf-1");
    expect(sent["view-1"]).toEqual([]);
  });

  it.each(["view-1", "view-2"])("클립보드를 읽는 동안 %s에 입력하면 대기 중인 붙여넣기 전체를 취소한다", async viewId => {
    const { controller, pipelines, sent } = setup();
    if (viewId === "view-2") enableBroadcast();
    const pipeline = replayingPipeline(viewId, false, sent);
    pipelines.set(viewId, pipeline);
    const paste = vi.spyOn(controller, "pasteText");
    try {
      await pipeline.attach();
      vi.stubGlobal("navigator", { clipboard: { readText: async () => {
        await pipeline.sendLargeInput("new input");
        return "old command\n";
      } } });
      await controller.pasteFromClipboard();
      expect(paste).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().toast).toBe(t("terminal.clipboard.inputChanged"));
      pipeline.handleOutput(replayRecord(viewId));
      await vi.waitFor(() => expect(sent[viewId]).toEqual(["new input"]));
    } finally {
      pipeline.dispose();
    }
  });

  it("cancels a pending clipboard read when the user selects another pane", async () => {
    const { controller, sent } = setup();
    let finish!: (text: string) => void;
    const readText = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { readText } });
    const paste = controller.pasteFromClipboard();
    await Promise.resolve();
    expect(readText).toHaveBeenCalledOnce();
    useWorkbenchStore.setState({ focusedLeafId: "leaf-2" });
    finish("pwd");
    await paste;
    expect(sent["view-1"]).toEqual([]);
    expect(sent["view-2"]).toEqual([]);
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.clipboard.targetChanged"));
  });

  it("cancels a pending clipboard read if its pane is replaced", async () => {
    const { controller, sent } = setup();
    let finish!: (text: string) => void;
    vi.stubGlobal("navigator", { clipboard: { readText: () => new Promise<string>((resolve) => { finish = resolve; }) } });
    const paste = controller.pasteFromClipboard();
    await Promise.resolve();
    useWorkbenchStore.setState((state) => ({
      panes: { ...state.panes, "leaf-1": pane("leaf-1", "view-2") },
    }));
    finish("pwd");
    await paste;
    expect(sent["view-1"]).toEqual([]);
    expect(sent["view-2"]).toEqual([]);
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.clipboard.targetChanged"));
  });

  it("does not report a cancelled paste when the clipboard is empty", async () => {
    const { controller, sent } = setup();
    let finish!: (text: string) => void;
    vi.stubGlobal("navigator", { clipboard: { readText: () => new Promise<string>((resolve) => { finish = resolve; }) } });
    const paste = controller.pasteFromClipboard();
    await Promise.resolve();
    useWorkbenchStore.setState({ focusedLeafId: "leaf-2" });
    finish("");
    await paste;
    expect(sent["view-1"]).toEqual([]);
    expect(sent["view-2"]).toEqual([]);
    expect(useWorkbenchStore.getState().toast).toBeNull();
  });

  it("pasteFromClipboard reports a failed read through the toast", async () => {
    vi.useFakeTimers();
    const { controller, sent } = setup();
    const readText = vi.fn(async (): Promise<string> => {
      throw new Error("denied");
    });
    vi.stubGlobal("navigator", { clipboard: { readText } });
    await controller.pasteFromClipboard();
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.clipboard.readFailed"));
    expect(sent["view-1"]).toEqual([]);
  });

  it.each(["pwd", "pwd\nls", "pwd\r\n"])("재생 뒤 실제 입력 큐에 들어간 줄바꿈만 알린다 (%j)", async text => {
    const { controller, pipelines, sent } = setup();
    const pipeline = replayingPipeline("view-1", false, sent);
    pipelines.set("view-1", pipeline);
    await pipeline.attach();
    const toast = vi.spyOn(controller, "toast").mockImplementation(() => {});
    controller.pasteText(text, "leaf-1");
    expect(sent["view-1"]).toEqual([]);
    expect(toast).not.toHaveBeenCalled();
    pipeline.handleOutput(replayRecord("view-1"));
    await vi.waitFor(() => expect(sent["view-1"]).toEqual([text.replace(/\r?\n/g, "\r")]));
    pipeline.dispose();
    expect(toast).toHaveBeenCalledTimes(text === "pwd" ? 0 : 1);
  });

  it("다른 탭으로 전환한 뒤에는 숨은 탭의 다른 pane으로 동기 입력을 본내지 않는다", () => {
    const { controller, sent } = setup();
    useWorkbenchStore.setState({
      broadcastInput: true,
      activeTabId: "tab-2",
      tabs: [
        {
          kind: "terminal",
          id: "tab-1",
          title: "origin",
          root: {
            kind: "split", id: "sp-1", axis: "row", ratio: 0.5,
            first: { kind: "leaf", id: "leaf-1", session_id: null, view_id: "view-1" },
            second: { kind: "leaf", id: "leaf-2", session_id: null, view_id: "view-2" },
          },
        },
        { kind: "terminal", id: "tab-2", title: "visible", root: { kind: "leaf", id: "leaf-3", session_id: null, view_id: "view-3" } },
      ],
    });
    controller.pasteText("pwd", "leaf-1");
    expect(sent["view-1"]).toEqual(["pwd"]);
    expect(sent["view-2"]).toEqual([]);
  });

  it.each(["read-only", "ended", "replay-full"] as const)(
    "원본이 붙여넣기를 받을 수 없으면 형제 pane에도 보내지 않는다: %s",
    async (reason) => {
      const { controller, pipelines, sent } = setup();
      useWorkbenchStore.setState({
        broadcastInput: true,
        activeTabId: "tab-1",
        tabs: [{
          kind: "terminal", id: "tab-1", title: "t",
          root: {
            kind: "split", id: "sp", axis: "row", ratio: 0.5,
            first: { kind: "leaf", id: "leaf-1", session_id: null, view_id: "view-1" },
            second: { kind: "leaf", id: "leaf-2", session_id: null, view_id: "view-2" },
          },
        }],
      });
      const origin = replayingPipeline("view-1", false, sent, reason === "ended");
      pipelines.set("view-1", origin);
      if (reason === "read-only") origin.setReadOnly(true);
      await origin.attach();

      controller.pasteText(reason === "replay-full" ? "x".repeat(65537) : "pwd", "leaf-1");
      await flushMicrotasks();
      expect(sent).toEqual({ "view-1": [], "view-2": [] });
      origin.dispose();
    },
  );

  function enableBroadcast() {
    useWorkbenchStore.setState({
      broadcastInput: true,
      activeTabId: "tab-1",
      tabs: [{
        kind: "terminal",
        id: "tab-1",
        title: "t",
        root: {
          kind: "split", id: "sp", axis: "row", ratio: 0.5,
          first: { kind: "leaf", id: "leaf-1", session_id: null, view_id: "view-1" },
          second: { kind: "leaf", id: "leaf-2", session_id: null, view_id: "view-2" },
        },
      }],
    });
  }

  it.each(["drop", "image"])("limits %s paths to the source host while still broadcasting text", async kind => {
    const { controller, sent } = setup({ save: async () => "/tmp/private.png" });
    enableBroadcast();
    useWorkbenchStore.setState(({ panes }) => ({
      panes: { ...panes, "leaf-2": { ...panes["leaf-2"], hostId: "remote" } },
    }));
    if (kind === "drop") controller.pasteDroppedPaths(["/tmp/private.png"], "leaf-1");
    else await controller.pasteImage({ type: "image/png", arrayBuffer: async () => Uint8Array.of(1).buffer });
    expect(sent["view-1"]).toEqual([kind === "drop" ? "/tmp/private.png " : "/tmp/private.png"]);
    expect(sent["view-2"]).toEqual([]);
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.input.broadcastPathSkipped"));
    controller.pasteText("pwd");
    expect(sent["view-2"]).toEqual(["\x1b[200~pwd\x1b[201~"]);
  });

  it("읽기 전용 창에 파일을 놓으면 기존 초점을 유지하고 경로를 어느 창에도 보내지 않는다", () => {
    const { controller, sent } = setup();
    enableBroadcast();
    useWorkbenchStore.setState(({ panes }) => ({
      panes: { ...panes, "leaf-2": { ...panes["leaf-2"], readOnly: true } },
    }));
    controller.pasteDroppedPaths(["/tmp/report.txt"], "leaf-2");
    expect(sent).toEqual({ "view-1": [], "view-2": [] });
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.paste.readOnly"));
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-1");
  });

  it("broadcasts dropped paths to panes on the same host", () => {
    const { controller, sent } = setup();
    enableBroadcast();
    controller.pasteDroppedPaths(["/tmp/shared.png"], "leaf-1");
    expect(sent["view-2"]).toEqual(["\x1b[200~/tmp/shared.png \x1b[201~"]);
  });

  it("with broadcast input on, a sibling that is also replaying gets the paste once, not twice", async () => {
    const { controller, pipelines, sent } = setup();
    enableBroadcast();
    const origin = replayingPipeline("view-1", false, sent);
    const sibling = replayingPipeline("view-2", true, sent);
    pipelines.set("view-1", origin);
    pipelines.set("view-2", sibling);
    await Promise.all([origin.attach(), sibling.attach()]);
    controller.pasteText("pwd", "leaf-1");
    expect(sent).toEqual({ "view-1": [], "view-2": [] });
    origin.handleOutput(replayRecord("view-1"));
    sibling.handleOutput(replayRecord("view-2"));
    await vi.waitFor(() => expect(sent).toEqual({ "view-1": ["pwd"], "view-2": ["\x1b[200~pwd\x1b[201~"] }));
    origin.dispose();
    sibling.dispose();
  });

  it("재생 중 붙여넣기의 괄호 여부는 보내는 순간의 셸 모드로 정한다 — 재생 중의 모드는 아직 못 미친 기록 앞에 멈춰 있다", async () => {
    const { controller, sent, pipelines, registry } = setup();
    const origin = replayingPipeline("view-1", false, sent);
    const sibling = replayingPipeline("view-2", true, sent);
    pipelines.set("view-1", origin);
    pipelines.set("view-2", sibling);
    await Promise.all([origin.attach(), sibling.attach()]);
    useWorkbenchStore.setState({
      broadcastInput: true,
      activeTabId: "tab-1",
      tabs: [{
        kind: "terminal",
        id: "tab-1",
        title: "t",
        root: {
          kind: "split", id: "sp", axis: "row", ratio: 0.5,
          first: { kind: "leaf", id: "leaf-1", session_id: null, view_id: "view-1" },
          second: { kind: "leaf", id: "leaf-2", session_id: null, view_id: "view-2" },
        },
      }],
    });
    // 붙여넣는 순간: 원본 셸은 괄호 모드가 꺼져 있다고 보이지만, 아직 재생되지 않은 기록에서
    // 프롬프트가 돌아오며 켠다. 형제는 반대로 켜져 있다가 끈다.
    expect(registry.get("view-1")?.terminal.modes?.bracketedPasteMode).toBe(false);
    controller.pasteText("dir\r\ncd ..", "leaf-1");
    expect(sent).toEqual({ "view-1": [], "view-2": [] });
    registry.get("view-1")!.terminal.modes!.bracketedPasteMode = true;
    registry.get("view-2")!.terminal.modes!.bracketedPasteMode = false;

    origin.handleOutput(replayRecord("view-1"));
    sibling.handleOutput(replayRecord("view-2"));
    // 감싸지 않고 보내면 셸이 여러 줄을 바로 실행한다 — live가 된 뒤의 모드로 감싼다.
    await vi.waitFor(() =>
      expect(sent).toEqual({ "view-1": ["\x1b[200~dir\rcd ..\x1b[201~"], "view-2": ["dir\rcd .."] }),
    );
    origin.dispose();
    sibling.dispose();
  });

  it("끝난 세션의 재생 중에 붙여넣으면 보내지 않고 그렇다고 안내한다 — 메뉴는 눌리므로 조용히 사라지지 않게", async () => {
    const { controller, sent, pipelines } = setup();
    const pipeline = replayingPipeline("view-1", false, sent, true);
    pipelines.set("view-1", pipeline);
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("replay");
    controller.pasteText("pwd", "leaf-1");
    await flushMicrotasks();
    expect(sent["view-1"]).toEqual([]);
    expect(useWorkbenchStore.getState().toast).toBe("끝난 터미널이라 붙여넣은 내용을 보내지 못했습니다");
    pipeline.dispose();
  });

  it("a paste too big to hold during replay is reported through a toast instead of vanishing", async () => {
    vi.useFakeTimers();
    const baseSnapshot = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
    const listeners = new Set<DaemonEventListener>();
    const inputs: string[] = [];
    const client = {
      events: {
        subscribe(listener: DaemonEventListener) {
          listeners.add(listener);
          return { dispose: () => listeners.delete(listener) };
        },
      },
      systemSnapshot: async () => ({
        ...baseSnapshot,
        revision: 0,
        workloads: [{ workload_id: "workload-1", session_id: "session-1", state: "RUNNING", last_error_code: null, title: "shell", cwd: "/tmp" }],
      }),
      interventionList: async () => [],
      agentSessionList: async () => [],
      // 저널은 기록 2개인데 1번만 도착한다 — 창은 "기록 재생 중…"에 머문다.
      sessionAttach: async () => {
        queueMicrotask(() => {
          const event = {
            kind: "session.output",
            payload: { session_id: "session-1", epoch: "epoch-1", seq: "1", kind: "output", data_b64: "", raw_len: 0 },
          };
          for (const listener of listeners) listener(event as DaemonEvent);
        });
        return { epoch: "epoch-1", replay_from_seq: "1", last_seq: "2", cols: 80, rows: 24 };
      },
      sessionInput: async (params: { data_b64: string }) => {
        inputs.push(params.data_b64);
        return { input_id: "i", accepted_bytes: 0 };
      },
      sessionResize: async () => ({ resize_id: "r", applied_seq: "0" }),
      sessionFocus: async () => ({ focused_session_ids: [] }),
      sessionAck: () => undefined,
      transportStatus: async () => ({ controlAlive: true, dataAlive: true, generation: 1 }),
      reconnectTransport: async () => undefined,
    } as unknown as DaemonClient;
    // controller가 pipeline을 직접 만들게 한다 — 알림 연결(onInputDropped → toast)을 끝까지 검증한다.
    const registry = new TerminalRegistry({
      createTerminal: () => ({ ...fakeTerminal(false), write: (_data, callback) => callback?.() }),
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
    });
    useWorkbenchStore.setState({
      tabs: [{
        kind: "terminal",
        id: "tab-1",
        title: "tab",
        root: { kind: "leaf", id: "leaf-1", session_id: "session-1", view_id: "view-1" },
      }],
      activeTabId: "tab-1",
      focusedLeafId: "leaf-1",
      panes: { ...useWorkbenchStore.getState().panes, "leaf-1": { ...pane("leaf-1", "view-1"), sessionId: "session-1", workloadId: "workload-1", phase: "replaying" } },
      revision: 0,
    });
    const controller = new SessionController({ client, registry, platform: "darwin" });
    controller.start();
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
    expect(useWorkbenchStore.getState().panes["leaf-1"]?.phase).toBe("replaying");

    // 모아 둘 상한(64K 글자)보다 큰 붙여넣기 — 보내지도, 모이지도 않는다.
    controller.pasteText("x".repeat(65537), "leaf-1");
    expect(inputs).toEqual([]);
    expect(useWorkbenchStore.getState().toast).toBe(
      "아직 이전 기록을 재생 중인 터미널이라 입력을 보관할 수 없어 보내지 못했습니다. 재생이 끝난 뒤 다시 입력해 주세요",
    );
    // 버린 입력은 모인 것이 아니니 배지에 "입력 보관 중"을 보이지 않는다.
    expect(useWorkbenchStore.getState().panes["leaf-1"]?.heldInput).toBe(false);

    // 들어가는 크기는 조용히 모아 두고, 대신 재생 배지가 "입력 보관 중"을 보인다.
    useWorkbenchStore.setState({ toast: null });
    controller.pasteText("ls", "leaf-1");
    expect(useWorkbenchStore.getState().toast).toBeNull();
    expect(inputs).toEqual([]);
    expect(useWorkbenchStore.getState().panes["leaf-1"]?.heldInput).toBe(true);

    // 재생이 끝나면 모아 둔 입력을 보내고 표시를 걷는다.
    for (const listener of listeners) {
      listener({
        kind: "session.output",
        payload: { session_id: "session-1", epoch: "epoch-1", seq: "2", kind: "output", data_b64: "", raw_len: 0 },
      } as DaemonEvent);
    }
    expect(useWorkbenchStore.getState().panes["leaf-1"]?.phase).toBe("live");
    expect(useWorkbenchStore.getState().panes["leaf-1"]?.heldInput).toBe(false);
    await vi.waitFor(() => expect(inputs.map((data) => new TextDecoder().decode(base64ToBytes(data)))).toEqual(["ls"]));
    controller.dispose();
  });
});
