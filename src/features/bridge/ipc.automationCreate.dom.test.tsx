import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { AutomationCreateParams } from "../../generated/AutomationCreateParams";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { AutomationPage } from "../automation/AutomationPage";
import { useAutomationStore } from "../automation/automationStore";
import { makeLeaf } from "../terminal/splitTree";
import { RealDaemonClient } from "./realClient";

vi.mock("@tauri-apps/api/core", async importOriginal => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn(), Channel: class {},
}));

const target = { session_id: "sess-a", phase: "watching", fires: 0 };

it.each([
  { invalid: "missing", targets: undefined },
  { invalid: "wrongType", targets: {} },
  { invalid: "null element", targets: [target, null] },
  { invalid: "missing fields", targets: [{}] },
  { invalid: "blank session", targets: [{ ...target, session_id: " " }] },
  { invalid: "unknown phase", targets: [{ ...target, phase: "unknown" }] },
  { invalid: "negative fires", targets: [{ ...target, fires: -1 }] },
  { invalid: "fractional fires", targets: [{ ...target, fires: 1.5 }] },
  { invalid: "overflow fires", targets: [{ ...target, fires: 2 ** 32 }] },
])("AI 규칙 생성 응답의 targets 오류 후 초안을 유지하고 재시도한다 ($invalid)", async ({ targets }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useWorkbenchStore.getState();
  const automation = useAutomationStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new RealDaemonClient(undefined, () => "rpc-id");
  const create = vi.fn(({ spec }: AutomationCreateParams) => ({
    rule: { rule_id: "r", spec, status: "active", created_at_ms: 1, updated_at_ms: 1, targets: [target] },
  }));
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "bridge_connection_status") return { control_alive: true, data_alive: true };
    if (command !== "bridge_rpc") return;
    const { method, params } = args as { method: string; params: AutomationCreateParams };
    if (method === "automation.create" || method === "automation.create_protected") {
      const result = create(params);
      if (create.mock.calls.length === 1) {
        if (targets === undefined) Reflect.deleteProperty(result.rule, "targets");
        else Reflect.set(result.rule, "targets", targets);
      } else if (targets === undefined) {
        // 대상이 아직 없는 정상 응답도 허용한다.
        result.rule.targets = [];
      }
      return result;
    }
    throw new Error(String(method));
  });
  try {
    useWorkbenchStore.setState({
      page: "automation", automationLeafId: "a",
      tabs: [{ kind: "terminal", id: "tab", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: { leafId: "a", viewId: "view-a", sessionId: "sess-a", workloadId: null,
        title: "zsh", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false } },
    });
    vi.spyOn(client, "automationList").mockResolvedValue({ rules: [], history: [] });
    vi.spyOn(client, "scheduleList").mockResolvedValue([]);
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { base_url: "http://localhost/v1", model: "local", has_key: false }, supports_continuous: true,
    });
    await act(async () => root.render(<AutomationPage client={client} />));
    const click = async (button: HTMLButtonElement) => act(async () => { button.click(); });
    await click([...host.querySelectorAll("button")].find(b => b.textContent?.trim() === t("automation.form.aiIntro.action"))!);
    const goal = host.querySelector<HTMLTextAreaElement>("#automation-goal")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(goal, "배포 전 검토");
      goal.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(host.querySelector<HTMLButtonElement>('.automation-form button[type="submit"]')!);
    expect(create).toHaveBeenCalledTimes(1);
    expect(useAutomationStore.getState().draft).toMatchObject({ goal: "배포 전 검토", sessionIds: ["sess-a"] });
    expect(host.querySelector<HTMLTextAreaElement>("#automation-goal")?.value).toBe("배포 전 검토");
    expect(host.querySelector(".automation-creation-failure")?.textContent).toContain(t("automation.provider.invalid_response"));
    await click([...host.querySelectorAll<HTMLButtonElement>(".automation-creation-failure button")]
      .find(b => b.textContent?.trim() === t("automation.form.retryCreate"))!);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(useWorkbenchStore.getState().toast).toBe(t("automation.form.created"));
  } finally {
    act(() => root.unmount());
    client.dispose();
    host.remove();
    useWorkbenchStore.setState(previous, true);
    useAutomationStore.setState(automation, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
