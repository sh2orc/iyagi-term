import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { TerminalLink } from "../../generated/TerminalLink";
import type { TerminalLinkRequest } from "../../generated/TerminalLinkRequest";
import { t } from "../../i18n";
import type { PaneMeta } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { MockTerminalLinks } from "../daemon/mockTerminalLinks";
import type { SessionController } from "../terminal/sessionController";
import { TerminalLinks } from "./TerminalLinks";
import { click, flushAsync, renderUi, setValue } from "./testSupport";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); });
afterEach(() => { vi.useRealTimers(); });

const pane = (id: string, over: Partial<PaneMeta> = {}): PaneMeta => ({
  leafId: id, viewId: id, title: id, phase: "live", sessionId: "s-" + id, workloadId: null,
  agent: { agent: "codex", pid: 1, detected_at_ms: 1 }, cwd: null, error: null, usage: null, flowBlocked: false, ...over,
});
const all = { a: pane("a"), b: pane("b"), c: pane("c", { readOnly: true }), sh: pane("sh", { agent: null }), far: pane("far", { hostId: "far" }) };

async function open(terminalLink: (request: TerminalLinkRequest) => Promise<{ links: TerminalLink[] }>) {
  const client = {
    terminalLink: vi.fn(terminalLink),
    automationAiGet: vi.fn(async () => ({
      config: { base_url: "https://two.test/v1", model: "m2", has_key: true },
      endpoints: [{ base_url: "https://one.test/v1", model: "m1", has_key: true }, { base_url: "https://two.test/v1", model: "m2", has_key: true }],
    })),
    automationAiModels: vi.fn(async () => ({ ok: true, models: ["m2", "m3"], message: null })),
  };
  const controller = { paletteClient: () => client } as unknown as SessionController;
  const view = (panes: Record<string, PaneMeta>) => <ControllerContext.Provider value={controller}>
    <TerminalLinks panes={panes} roster={Object.keys(panes).map((leafId, i) => ({ item: { leafId }, slot: `0${i + 1}`, name: "Codex", title: leafId }))} />
  </ControllerContext.Provider>;
  const ui = renderUi(view(all));
  await flushAsync(4);
  const button = (label: string) => [...ui.container.querySelectorAll("button")].find(item => item.textContent === label)!;
  const selects = () => [...ui.container.querySelectorAll("select")];
  const pick = (at: number, value: string) => act(() => {
    selects()[at].value = value;
    selects()[at].dispatchEvent(new Event("change", { bubbles: true }));
  });
  const choices = (at: number) => [...selects()[at].options].slice(1).map(option => option.text.split(" · ").pop());
  return { ...ui, client, view, button, selects, pick, choices };
}
const key = (id: string, host = "local") => JSON.stringify([host, "s-" + id]);
const submit = (container: HTMLElement) => act(() => {
  container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
});

it("고른 LLM으로 요약과 다음 지시를 넘기는 연결을 만들고 목록에서 멈춘다", async () => {
  const links = new MockTerminalLinks();
  const ui = await open(async request => links.request(request, () => "link-1"));
  click(ui.button(t("links.add")));
  expect(document.activeElement).toBe(ui.selects()[0]);
  expect(ui.choices(0)).toEqual(["a", "b", "c", "sh", "far"]);
  ui.pick(0, key("a"));
  // 받는 쪽은 같은 호스트에서 직접 입력할 수 있는 다른 AI CLI뿐이다.
  expect(ui.choices(1)).toEqual(["b"]);
  ui.pick(1, key("b"));
  click(ui.container.querySelectorAll<HTMLInputElement>("[type=radio]")[2]);
  await flushAsync(4);
  expect(ui.selects()[2].value).toBe("https://two.test/v1");
  setValue(ui.container.querySelector<HTMLInputElement>("input[list]")!, "m3");
  setValue(ui.container.querySelector("textarea")!, "모두\t통과\n");
  submit(ui.container);
  await flushAsync(4);
  expect(ui.client.terminalLink).toHaveBeenLastCalledWith({
    action: "create", send_last: true,
    spec: { source: "s-a", target: "s-b", mode: "next", note: "모두 통과", max_sends: 10, submit: true, language: expect.any(String) as unknown as "ko",
      llm: { base_url: "https://two.test/v1", model: "m3" } },
  });
  expect(ui.container.querySelector("form")).toBeNull();
  const row = ui.container.querySelector("li")!;
  expect(row.textContent).toContain("#01 · Codex · a→#02 · Codex · b");
  expect(row.textContent).toContain(t("links.count", { sent: 1, max: 10 }));
  click(ui.button(t("links.pause")));
  await flushAsync(4);
  expect(ui.container.querySelector("li")!.dataset.status).toBe("paused");
  click(ui.button(t("links.delete")));
  await flushAsync(4);
  expect(ui.container.querySelector("li")).toBeNull();
  expect(document.activeElement).toBe(ui.container.querySelector(".terminal-links"));
  ui.unmount();
});

it("고른 터미널이 닫히면 다른 터미널로 바꾸지 않고, 거절된 이유를 풀어 쓴다", async () => {
  const ui = await open(async request => {
    if (request.action === "list") return { links: [] };
    throw new RpcClientError("INVALID_STATE", "already linked", false, { reason_code: "link-exists" });
  });
  click(ui.button(t("links.add")));
  ui.pick(0, key("a"));
  ui.pick(1, key("b"));
  submit(ui.container);
  await flushAsync(4);
  expect(ui.container.querySelector("[role=alert]")?.textContent).toBe(t("links.error.link-exists"));
  expect(ui.container.querySelector("form")).not.toBeNull();
  const { a: _closed, ...rest } = all;
  act(() => ui.rerender(ui.view(rest)));
  expect(ui.selects()[0].value).toBe("");
  const calls = ui.client.terminalLink.mock.calls.length;
  submit(ui.container);
  await flushAsync(4);
  expect(ui.client.terminalLink).toHaveBeenCalledTimes(calls);
  ui.unmount();
});

it("구 데몬에서는 만들기 대신 다시 시작하라고 알린다", async () => {
  const ui = await open(async () => { throw new RpcClientError("INVALID_ARGUMENT", 'unknown method "terminal.link"'); });
  expect(ui.container.textContent).toContain(t("links.unsupported"));
  expect(ui.container.querySelector("button")).toBeNull();
  ui.unmount();
});
