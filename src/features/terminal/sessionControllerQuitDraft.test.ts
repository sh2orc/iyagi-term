/**
 * 종료 전 초안 손실 경고(sessionController.requestQuit ↔ QuitDraftWarning):
 * - 저장하지 않은 자동 입력 초안이 있으면 터미널이 없거나 종료 방식을 기억해 둔('묻지 않기') 경우에도 먼저 알린다.
 * - 경고에는 초안의 내용을 싣지 않는다.
 * - 취소하면 종료하지 않고 초안도 그대로다. 종료를 고르면 터미널은 경고가 없을 때와 똑같이 처리한다.
 * - 초안이 없으면 종료 흐름은 예전과 같다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../daemon/mockClient";
import { TerminalRegistry, type FitAddonLike, type RegistryDom, type TerminalLike } from "./registry";
import { SessionController } from "./sessionController";
import { useWorkbenchStore, type WorkbenchState } from "../../store/workbenchStore";
import { DEFAULT_PREFERENCES, usePreferences } from "../../store/preferences";
import type { QuitPort } from "../app/quit";
import { defaultForm } from "../automation/automationForm";
import { useAutomationStore } from "../automation/automationStore";
import { unsavedAutomationDraft } from "../automation/draftLoss";

const SECRET_LIKE = "토큰 갱신 흐름을 검토하고 테스트를 고친다";
const WARNING = { kind: "quit", sessions: 0, draftLoss: true };

function fakeTerminal(): TerminalLike {
  return {
    open: () => undefined,
    write: (_data, callback) => {
      if (callback) queueMicrotask(callback);
    },
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
  };
}

function makeStack(exit: () => Promise<void> = async () => undefined) {
  let n = 0;
  const mock = new MockDaemonClient({ schedule: (fn) => fn(), resourceIntervalMs: 0, uuid: () => `u${++n}` });
  const registry = new TerminalRegistry({
    createTerminal: fakeTerminal,
    createFitAddon: (): FitAddonLike => ({ proposeDimensions: () => ({ cols: 80, rows: 24 }) }),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom,
  });
  const calls: string[] = [];
  const port: QuitPort = {
    ack: async () => { calls.push("ack"); },
    exit: async () => { calls.push("exit"); await exit(); },
    cancel: async () => { calls.push("cancel"); },
    reveal: async () => { calls.push("reveal"); },
  };
  const controller = new SessionController({ client: mock, registry, platform: "darwin", quit: port });
  const cancel = vi.spyOn(mock, "workloadCancel");
  return { mock, controller, calls, cancel };
}

async function liveTerminal(controller: SessionController): Promise<void> {
  controller.newTerminal();
  await vi.waitFor(() => {
    const panes = Object.values(useWorkbenchStore.getState().panes);
    expect(panes.length).toBeGreaterThan(0);
    expect(panes.every((pane) => pane.phase === "live")).toBe(true);
  });
}

const aiDraft = (goal: string) => ({ ...defaultForm(null, 0), textMode: "ai" as const, goal });
const modal = () => useWorkbenchStore.getState().modal;

describe("quit draft-loss warning", () => {
  beforeEach(() => {
    useWorkbenchStore.setState({
      tabs: [], activeTabId: null, focusedLeafId: null, panes: {}, workloads: [], queue: [], host: null, revision: 0, modal: null, toast: null,
    } as Partial<WorkbenchState>);
    usePreferences.setState({ ...DEFAULT_PREFERENCES });
    useAutomationStore.setState({ draft: null });
  });
  afterEach(() => {
    usePreferences.setState({ ...DEFAULT_PREFERENCES });
    useAutomationStore.setState({ draft: null });
  });

  it("초안이 없거나 기본값만 고른 폼이면 경고 없이 예전처럼 종료한다", async () => {
    expect(unsavedAutomationDraft()).toBe(false);
    const first = makeStack();
    first.controller.start();
    first.controller.requestQuit();
    await vi.waitFor(() => expect(first.calls).toEqual(["ack", "exit"]));
    expect(modal()).toBeNull();
    first.controller.stop();

    // 대상·시각 같은 기본값만 있는 폼은 초안이 아니다(formHasDraft).
    useAutomationStore.setState({ draft: { ...defaultForm(null, 0), textMode: "ai" } });
    expect(unsavedAutomationDraft()).toBe(false);
    const second = makeStack();
    second.controller.start();
    second.controller.requestQuit();
    await vi.waitFor(() => expect(second.calls).toEqual(["ack", "exit"]));
    expect(modal()).toBeNull();
    second.controller.stop();
  });

  it("초안이 없으면 실행 중인 터미널만 묻는다", async () => {
    const { controller, calls } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    expect(modal()).toEqual({ kind: "quit", sessions: 1 });
    expect(calls).toEqual(["ack", "reveal"]);
    controller.stop();
  });

  it.each([
    ["AI 목표", aiDraft("빌드 결과를 확인한다")],
    ["비밀처럼 보이는 낱말이 든 AI 목표", aiDraft(SECRET_LIKE)],
    ["보낼 글", { ...defaultForm(null, 0), text: "echo 다음 단계" }],
    ["고치던 규칙", { ...defaultForm(null, 0), editingRuleId: "rule-1" }],
  ])("터미널이 없어도 %s 초안이 있으면 종료 전에 알리고, 경고에 내용은 싣지 않는다", async (_kind, draft) => {
    useAutomationStore.setState({ draft });
    const { controller, calls } = makeStack();
    controller.start();
    controller.requestQuit();
    expect(modal()).toEqual(WARNING);
    expect(calls).toEqual(["ack", "reveal"]);
    // 경고에 실리는 것은 '있다'는 사실뿐이다(브라우저 저장소에 쓰지 않는 것은 브라우저 스펙이 본다).
    for (const text of [draft.goal, draft.text]) if (text) expect(JSON.stringify(modal())).not.toContain(text);
    // 숨긴 창에서 다시 종료를 요청하면 같은 경고를 앞으로 가져올 뿐이다.
    const shown = modal();
    controller.requestQuit();
    expect(modal()).toBe(shown);
    expect(calls).toEqual(["ack", "reveal", "ack", "reveal"]);
    controller.stop();
  });

  it("경고를 취소하면 종료하지 않고 초안과 터미널을 그대로 둔다", async () => {
    const draft = aiDraft(SECRET_LIKE);
    useAutomationStore.setState({ draft });
    usePreferences.setState({ quitBehavior: "terminate" });
    const { controller, calls, cancel } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    expect(modal()).toEqual(WARNING);
    controller.cancelQuit();
    expect(modal()).toBeNull();
    expect(calls).toEqual(["ack", "reveal", "cancel"]);
    expect(cancel).not.toHaveBeenCalled();
    expect(useAutomationStore.getState().draft).toBe(draft);
    expect(Object.keys(useWorkbenchStore.getState().panes)).toHaveLength(1);
    // 다음 종료 요청에도 다시 알린다.
    controller.requestQuit();
    expect(modal()).toEqual(WARNING);
    controller.stop();
  });

  it("'유지'를 기억해 둔 종료도 먼저 알리고, 확인하면 터미널을 남긴 채 종료한다", async () => {
    useAutomationStore.setState({ draft: aiDraft("빌드 결과를 확인한다") });
    usePreferences.setState({ quitBehavior: "keep" });
    const { controller, calls, cancel } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    expect(modal()).toEqual(WARNING);
    expect(calls).toEqual(["ack", "reveal"]);
    await controller.continueQuit();
    expect(calls).toEqual(["ack", "reveal", "exit"]);
    expect(cancel).not.toHaveBeenCalled();
    expect(modal()).toBeNull();
    expect(useWorkbenchStore.getState().tabs).toHaveLength(1);
    expect(usePreferences.getState().quitBehavior).toBe("keep");
    controller.stop();
  });

  it("'강제 종료'를 기억해 둔 종료도 먼저 알리고, 확인하면 터미널을 모두 끝낸 뒤 종료한다", async () => {
    useAutomationStore.setState({ draft: aiDraft("빌드 결과를 확인한다") });
    usePreferences.setState({ quitBehavior: "terminate" });
    const { controller, calls, cancel } = makeStack();
    controller.start();
    await liveTerminal(controller);
    const ids = controller.activeWorkloadIds();
    controller.requestQuit();
    expect(modal()).toEqual(WARNING);
    expect(cancel).not.toHaveBeenCalled();
    await controller.continueQuit();
    expect(cancel.mock.calls.map((call) => call[0].workload_id)).toEqual(ids);
    expect(cancel.mock.calls.every(([params]) => params.force === true)).toBe(true);
    expect(calls).toEqual(["ack", "reveal", "exit"]);
    expect(useWorkbenchStore.getState().panes).toEqual({});
    expect(modal()).toBeNull();
    controller.stop();
  });

  it("물어보는 설정이면 경고를 확인한 뒤 터미널을 어떻게 할지 묻는다", async () => {
    useAutomationStore.setState({ draft: aiDraft("빌드 결과를 확인한다") });
    const { controller, calls, cancel } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    expect(modal()).toEqual(WARNING);
    expect(controller.continueQuit()).toBeNull();
    expect(modal()).toEqual({ kind: "quit", sessions: 1 });
    expect(calls).toEqual(["ack", "reveal", "reveal"]);
    // 그 창의 취소와 선택은 예전과 같다.
    await controller.confirmQuit(false);
    expect(cancel).not.toHaveBeenCalled();
    expect(calls).toEqual(["ack", "reveal", "reveal", "exit"]);
    expect(modal()).toBeNull();
    controller.stop();
  });

  it("경고에서 종료하지 못하면 경고를 남겨 다시 고를 수 있다", async () => {
    useAutomationStore.setState({ draft: aiDraft("빌드 결과를 확인한다") });
    let fail = true;
    const { controller, calls } = makeStack(async () => {
      if (fail) throw new Error("exit refused");
    });
    controller.start();
    controller.requestQuit();
    await controller.continueQuit();
    expect(calls).toEqual(["ack", "reveal", "exit"]);
    expect(modal()).toEqual(WARNING);
    fail = false;
    await controller.continueQuit();
    expect(modal()).toBeNull();
    controller.stop();
  });

  it("macOS가 앱을 끝낼 때의 저장 경로(confirmQuit)는 묻지 않고 그대로 끝낸다", async () => {
    useAutomationStore.setState({ draft: aiDraft("빌드 결과를 확인한다") });
    const { controller, calls } = makeStack();
    controller.start();
    await controller.confirmQuit(false);
    expect(calls).toEqual(["exit"]);
    expect(modal()).toBeNull();
    controller.stop();
  });
});
