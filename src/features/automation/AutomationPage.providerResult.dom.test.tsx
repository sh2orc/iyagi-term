/**
 * 설정 › AI 연결의 실패 문구 — happy-dom(*.dom.test.tsx).
 *
 * 연결 확인과 모델 목록은 데몬이 돌려주는 영어 문장을 그대로 보였다. 아는 문장은 원인을 우리말로 보이고,
 * 번역이 원인의 뜻만 말했으면(인증·주소·한도·일시 오류) 데몬 원문을 괄호에 남긴다 — 진단 화면이므로.
 * 주소·초·원인을 이미 싣은 문장과 모르는 문장은 원문 그대로다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { makeLeaf } from "../terminal/splitTree";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

let root: Root | null = null;
let container: HTMLElement | null = null;

function pane(leafId: string): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`,
    title: "zsh", terminalTitle: null, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
}

const settle = async (turns = 8): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await act(async () => { await Promise.resolve(); });
};

async function click(target: Element | null | undefined): Promise<void> {
  expect(target, "element to click").toBeTruthy();
  await act(async () => { (target as HTMLElement).click(); });
  await settle();
}
const buttonByText = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll("button")].find(button => button.textContent?.trim() === text);

/** 저장된 연결 하나가 있는 설정 화면. `testResult`·`modelsResult`는 각 단추가 받을 목 응답이다. */
async function open(client: Record<string, unknown>) {
  const pageClient = {
    automationList: async () => ({ rules: [], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({
      config: { base_url: "https://api.example.com/v1", model: "gpt-test", has_key: true }, supports_continuous: true,
    }),
    automationAiTest: vi.fn(async () => ({ ok: true, message: "OK", elapsed_ms: 5 })),
    automationAiModels: vi.fn(async () => ({ ok: true, models: ["gpt-test"] })),
    ...client,
  } as unknown as AutomationPageClient;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={pageClient} />); });
  await settle();
  return container;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  localStorage.clear();
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: { kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") },
    }],
    panes: { a: pane("a"), b: pane("b") },
    page: "automation", homeDir: null, automationLeafId: "a", modal: null, toast: null,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({ tabs: [], panes: {}, page: "terminal" });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

describe("AI 연결 확인 실패 문구", () => {
  it.each([
    ["the AI returned an empty reply", "AI가 빈 답을 보냈습니다 (the AI returned an empty reply)"],
    ["HTTP 401 Unauthorized: Incorrect API key provided", "AI 공급자 인증 정보를 확인하세요 (HTTP 401 Unauthorized: Incorrect API key provided)"],
    ["HTTP 404 Not Found", "요청한 API 주소나 모델을 찾지 못했습니다 (HTTP 404 Not Found)"],
    ["HTTP 503 Service Unavailable: try later: client -p [redacted]", "AI 공급자가 일시적으로 응답하지 않습니다 (HTTP 503 Service Unavailable: try later: client -p [redacted])"],
    ["could not connect to api.example.com: Connection refused (os error 61)", "api.example.com에 연결하지 못했습니다 (Connection refused (os error 61))"],
    ["the API did not answer within 20 s", "AI가 20초 안에 응답하지 않았습니다"],
    ["model not found", "model not found"],
  ])("'%s'는 원인을 우리말로 보인다", async (message, shown) => {
    const el = await open({ automationAiTest: vi.fn(async () => ({ ok: false, message, elapsed_ms: 5 })) });
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, t("automation.ai.test")));
    expect(el.querySelector(".automation-ai-note[role=alert]")?.textContent)
      .toBe(t("automation.ai.test.failed", { message: shown }));
  });

  it("화면 언어를 바꾸면 원인 문장도 바뀐다", async () => {
    const el = await open({ automationAiTest: vi.fn(async () => ({ ok: false, message: "HTTP 404 Not Found", elapsed_ms: 5 })) });
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    await click(buttonByText(el, t("automation.ai.test")));
    act(() => { useI18nStore.setState({ language: "en" }); });
    await settle();
    expect(el.querySelector(".automation-ai-note[role=alert]")?.textContent)
      .toBe(t("automation.ai.test.failed", { message: "The API address or model was not found (HTTP 404 Not Found)" }));
  });
});

describe("모델 목록 실패 문구", () => {
  it("원인을 우리말로 보이고 데몬 원문을 괄호에 남긴다 — 직접 입력은 그대로 가능하다", async () => {
    const el = await open({
      automationAiGet: async () => ({ config: null, supports_continuous: true }),
      automationAiModels: vi.fn(async () => ({ ok: false, models: [], message: "HTTP 429 Too Many Requests: rate limit exceeded" })),
    });
    await click(buttonByText(el, t("automation.form.aiIntro.action")));
    // 로컬 서버는 키 없이 부르므로 고르자마자 불러 본다.
    const ollama = [...el.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("Ollama"));
    await click(ollama);
    expect(el.textContent).toContain(t("automation.ai.models.failed", {
      message: "AI 공급자 호출 한도에 걸렸습니다 (HTTP 429 Too Many Requests: rate limit exceeded)" }));
    expect(el.querySelector("input#automation-ai-model")).toBeTruthy();
  });
});
