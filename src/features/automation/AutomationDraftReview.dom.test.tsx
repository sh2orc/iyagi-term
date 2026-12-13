import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { TerminalRegistry } from "../terminal/registry";
import { AutomationDraftReview, captureDraft } from "./AutomationDraftReview";
import type { AutomationPageClient } from "./AutomationPage";
import { useAutomationStore } from "./automationStore";

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const { panes } = useWorkbenchStore.getState();
  const pane = {
    phase: "live", sessionId: "s", viewId: "local", leafId: "local", workloadId: "w",
    title: "zsh", cwd: null, error: null, usage: null, flowBlocked: false,
  } as const;
  useWorkbenchStore.setState({ panes: {
    remote: { ...pane, leafId: "remote", viewId: "remote", hostId: "remote" }, local: pane,
  } });
  const get = vi.fn(() => ({ terminal: { buffer: { active: {
    baseY: 7, cursorY: 3, getLine: (n: number) => ({ translateToString: () => "terminal " + n }),
  } } } }));
  const update = vi.fn().mockResolvedValue({});
  const client = { automationUpdate: update } as unknown as AutomationPageClient;
  vi.spyOn(useAutomationStore.getState(), "refresh").mockResolvedValue();
  const proto = Object.getPrototypeOf(document.createElement("dialog"));
  const show = proto.showModal;
  const close = proto.close;
  proto.showModal = vi.fn();
  proto.close = vi.fn();
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    proto.showModal = show;
    proto.close = close;
    useWorkbenchStore.setState({ panes });
    useI18nStore.setState({ language });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const target = { session_id: "s", phase: "paused", reason_code: "cli-draft", fires: 0,
    draft_id: "one", draft_preview: "original" } as const;
  const rule = { rule_id: "r", rule_revision: "v", status: "paused", targets: [target] } as AutomationRuleSnapshot;
  const draft = captureDraft(rule, "s", { get } as unknown as TerminalRegistry)!;
  const render = (current = rule) => act(() => root.render(
    <AutomationDraftReview draft={draft} rules={[current]} client={client} label="zsh" onClose={vi.fn()} />,
  ));
  render();
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label)!;
  return { host, button, get, update, render, rule, target };
}

it("검토는 같은 호스트의 커서 줄과 원본을 표시하고 새 초안으로 교체되면 이전 동작을 막는다", () => {
  const { host, button, get, update, render, rule, target } = setup();
  expect(get).toHaveBeenCalledWith("local");
  expect(Array.from(host.querySelectorAll("pre"), el => el.textContent)).toEqual(["terminal 10", "original"]);
  expect(button("입력줄에 적용").disabled).toBe(false);
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(button("초안 버리기").disabled).toBe(false);
  render({ ...rule, targets: [{ ...target, draft_id: "two", draft_preview: "new" }] });
  expect(host.querySelector("textarea")?.value).toBe("original");
  expect(button("초안 버리기").disabled).toBe(true);
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(update).not.toHaveBeenCalled();
});

it("버리기는 선택한 초안 ID만 한 번 보내고 본문을 전달하지 않는다", async () => {
  const { host, button, update } = setup();
  const discard = button("초안 버리기");
  await act(async () => { discard.click(); discard.click(); });
  expect(update.mock.calls).toEqual([[{
    rule_id: "r", session_id: "s", draft_id: "one", expected_rule_revision: "v", action: "discard_draft",
  }]]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("입력하지 않았습니다");
});

it("적용 응답 유실 시 재전송 없이 편집 내용을 남기고 터미널 확인을 안내한다", async () => {
  const { host, button, update } = setup();
  update.mockRejectedValueOnce(new Error("transport disconnected"));
  await act(async () => { button("입력줄에 적용").click(); });
  expect(update).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("처리 결과를 확인하지 못했습니다");
  expect(host.querySelector("textarea")?.value).toBe("original");
  expect(button("입력줄에 적용")).toBeUndefined();
});
