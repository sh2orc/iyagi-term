import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import type { AutomationVersions } from "../../generated/AutomationVersions";
import type { AutomationPageClient } from "./AutomationPage";
import { VersionPanel } from "./VersionPanel";

registerCatalog("automationPage", automationPageCatalog);

const spec: AutomationSpec = {
  name: "draft", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
  text: "", writer: { goal: "goal", policy: { base_url: "http://localhost:1234/v1", model: "model", threshold: "risky" } },
  submit: false, protected: true, max_fires: 1, pause_on_user_input: true,
};

it.each(["다시 조회", "패널 재열기"])("규칙 가져오기 실패 후 %s 시 작성한 이름과 목표를 복구한다", async action => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const client = {
    automationVersions: vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ current: null, draft: null, history: [], metrics: [] }),
    automationAiGet: async () => ({ config: null, endpoints: [] }),
  } as unknown as AutomationPageClient;
  const incoming = { id: null, spec, onSaved: vi.fn() };
  await act(async () => root.render(<VersionPanel client={client} rules={[]} incoming={incoming} labelFor={id => id} />));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.ver.loadError"));
  if (action === "다시 조회") {
    const retry = Array.from(host.querySelectorAll("button")).find(b => b.textContent === t("automation.ver.reload"))!;
    await act(async () => retry.click());
  } else {
    const summary = host.querySelector("summary")!;
    act(() => summary.click());
    await act(async () => summary.click());
  }
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector<HTMLInputElement>("fieldset input")?.value).toBe(spec.name);
  expect(host.querySelector("textarea")?.value).toBe(spec.writer!.goal);
  expect(host.querySelector('[role="status"]')?.textContent).toContain(t("automation.ver.imported"));
  expect(incoming.onSaved).not.toHaveBeenCalled();
});

it("규칙이 없을 때와 기존 규칙이 모두 AI 작성 대상에서 제외될 때를 구분한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const client = {
    automationVersions: async () => ({ current: null, draft: null, history: [], metrics: [] }),
    automationAiGet: async () => ({ config: null, endpoints: [] }),
  } as unknown as AutomationPageClient;
  const rule = { rule_id: "rule", spec, status: "active" as const, created_at_ms: 1, updated_at_ms: 2, targets: [] };
  const manual = { ...rule, spec: { ...spec, writer: null, text: "test" } };
  act(() => root.render(<VersionPanel client={client} rules={[]} labelFor={id => id} />));
  await act(async () => { host.querySelector("summary")!.click(); });
  const select = host.querySelector("select")!;
  expect(select.options).toHaveLength(1);
  expect(select.options[0].textContent).toBe(t("automation.ver.new"));
  expect(select.hasAttribute("aria-describedby")).toBe(false);

  act(() => root.render(<VersionPanel client={client} rules={[manual]} labelFor={id => id} />));
  expect(select.options).toHaveLength(1);
  const hint = document.getElementById(select.getAttribute("aria-describedby")!);
  expect(hint?.textContent).toBe(t("automation.ver.noWriterRules"));
  expect(select.disabled).toBe(false);

  act(() => root.render(<VersionPanel client={client} rules={[rule]} labelFor={id => id} />));
  expect(select.options).toHaveLength(2);
  expect(select.hasAttribute("aria-describedby")).toBe(false);
  expect(hint?.isConnected).toBe(false);
});

it("초안 삭제 확인 버튼에 삭제 범위 안내를 연결한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const book: AutomationVersions = {
    rule_id: null, revision: "1", current: null, draft: spec, stage: "draft", rollback_from: null,
    stale: false, history: [], active_version: null, rollout: null, candidate_policy: null, metrics: [],
  };
  const client = {
    automationVersions: vi.fn(async () => book),
    automationAiGet: vi.fn(async () => ({ config: null, endpoints: [] })),
  } as unknown as AutomationPageClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language });
    vi.unstubAllGlobals();
  });
  await act(async () => { root.render(<VersionPanel client={client} rules={[]} labelFor={id => id} />); });
  await act(async () => {
    host.querySelector<HTMLElement>("summary")!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  const discard = [...host.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent === t("automation.ver.discard"))!;
  act(() => discard.click());
  const group = host.querySelector<HTMLElement>('[role="group"][aria-label="' + t("automation.ver.discard") + '"]')!;
  const warning = [...group.querySelectorAll("p")].find(item => item.textContent === t("automation.ver.discardHint"))!;
  const confirm = [...group.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent === t("automation.ver.remove"))!;

  expect(warning.id).toBeTruthy();
  expect(group.getAttribute("aria-describedby")?.split(" ")).toContain(warning.id);
  expect(confirm.getAttribute("aria-describedby")?.split(" ")).toContain(warning.id);
});

it("버전 이름을 편집할 때 기존 게시·승인 시각을 다시 계산하지 않고 되돌리기는 잠근다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  onTestFinished(() => {
    format.mockRestore();
    act(() => root.unmount());
    useI18nStore.setState({ language });
    host.remove();
    vi.unstubAllGlobals();
  });
  const history = Array.from({ length: 20 }, (_, i) => ({
    version: 20 - i, published_at_ms: 1700000000000 - i * 60000,
    approved_at_ms: 1699999990000 - i * 60000, rollback_from: null,
  }));
  const book: AutomationVersions = {
    rule_id: "rule", revision: "1", current: spec, draft: null, stage: null, rollback_from: null,
    stale: false, history, active_version: 20, rollout: null, candidate_policy: null, metrics: [],
  };
  const client = {
    automationVersions: async ({ rule_id }: { rule_id: string | null }) => rule_id ? book : { ...book, rule_id: null, current: null, history: [], active_version: null },
    automationAiGet: async () => ({ config: null, endpoints: [] }),
  } as unknown as AutomationPageClient;
  const rule = { rule_id: "rule", spec, status: "active" as const, created_at_ms: 1, updated_at_ms: 2, targets: [] };
  act(() => root.render(<VersionPanel client={client} rules={[rule]} labelFor={id => id} />));
  await act(async () => { host.querySelector("summary")!.click(); });
  await act(async () => {
    const select = host.querySelector("select")!;
    select.value = rule.rule_id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const list = host.querySelector("ol")!;
  expect(list.children).toHaveLength(20);
  const rollback = list.querySelector("button")!;
  expect(rollback.disabled).toBe(false);
  const name = host.querySelector<HTMLInputElement>("fieldset input")!;
  format.mockClear();
  for (const value of ["a", "ab", "abc"]) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  expect(name.value).toBe("abc");
  expect(rollback.disabled).toBe(true);
  expect(format.mock.calls.length).toBe(0);
  const korean = list.textContent;
  act(() => useI18nStore.setState({ language: "en" }));
  expect(list.textContent).not.toBe(korean);
  expect(format).toHaveBeenCalledWith("en");
});

it.each([["null", null], ["undefined", undefined], ["{}", {}]])("초안 저장에 빈 응답(%s)이 오면 저장으로 보지 않아 작성 폼과 편집 중인 초안을 지우지 않고, 다시 저장할 수 있다", async (_name, reply) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const book: AutomationVersions = {
    rule_id: null, revision: "1", current: null, draft: null, stage: null, rollback_from: null,
    stale: false, history: [], active_version: null, rollout: null, candidate_policy: null, metrics: [],
  };
  const replies = [reply, { ...book, revision: "2", draft: spec, stage: "draft" }];
  const automationVersions = vi.fn(async ({ action }: { action: string }) => action === "save" ? replies.shift() : book);
  const client = { automationVersions, automationAiGet: async () => ({ config: null, endpoints: [] }) } as unknown as AutomationPageClient;
  const incoming = { id: null, spec, onSaved: vi.fn() };
  await act(async () => root.render(<VersionPanel client={client} rules={[]} incoming={incoming} labelFor={id => id} />));
  const save = () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === t("automation.ver.save"))!;
  await act(async () => save().click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.ver.requestError"));
  // 작성 폼을 비우는 onSaved는 저장이 확인된 뒤에만 부른다.
  expect(incoming.onSaved).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLInputElement>("fieldset input")?.value).toBe(spec.name);
  expect(host.querySelector("textarea")?.value).toBe(spec.writer!.goal);
  expect(save().disabled).toBe(false);
  await act(async () => save().click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(incoming.onSaved).toHaveBeenCalledTimes(1);
  expect(automationVersions.mock.calls.filter(([request]) => request.action === "save")).toHaveLength(2);
});

it("버전 조회에 기록 없는 빈 응답이 와도 화면을 무너뜨리지 않고, 다시 조회하면 가져온 초안을 복구한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const client = {
    automationVersions: vi.fn().mockResolvedValueOnce({})
      .mockResolvedValueOnce({ current: null, draft: null, history: [], metrics: [] }),
    automationAiGet: async () => ({ config: null, endpoints: [] }),
  } as unknown as AutomationPageClient;
  const incoming = { id: null, spec, onSaved: vi.fn() };
  await act(async () => root.render(<VersionPanel client={client} rules={[]} incoming={incoming} labelFor={id => id} />));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.ver.loadError"));
  const retry = Array.from(host.querySelectorAll("button")).find(b => b.textContent === t("automation.ver.reload"))!;
  await act(async () => retry.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector("textarea")?.value).toBe(spec.writer!.goal);
  expect(incoming.onSaved).not.toHaveBeenCalled();
});
