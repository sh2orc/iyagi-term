import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import type { AutomationCreateParams } from "../../generated/AutomationCreateParams";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { makeLeaf } from "../terminal/splitTree";
import { useScheduleStore } from "../schedule/scheduleStore";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

// 문구 한도는 앞뒤 공백을 뺀 UTF-8 기준 200바이트다. 한글은 한 글자에 3바이트,
// 이모지는 보통 4바이트(✅처럼 3바이트인 것도, 👨‍👩‍👧처럼 여러 글자를 이은 것도 있다).
const MAX = 200;
const FAMILY = "👨‍👩‍👧"; // 이모지 3개를 ZWJ 2개로 이은 한 글자: 4+3+4+3+4 = 18바이트
const CASES: Array<[label: string, phrase: string, bytes: number]> = [
  ["한글 66자 + 영문 2자", `${"가".repeat(66)}ab`, 200],
  ["한글 67자", "가".repeat(67), 201],
  ["이모지 50개", "😀".repeat(50), 200],
  ["이모지 51개", "😀".repeat(51), 204],
  ["3바이트 이모지 66개 + 영문 2자", `${"✅".repeat(66)}ab`, 200],
  ["조합 이모지", `${FAMILY} done`, 23],
];

let root: Root | null = null;
let container: HTMLElement | null = null;

function outputRule(phrase: string): AutomationRule {
  return {
    rule_id: "r-1",
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ["sess-a"] }, agents: null,
      trigger: { kind: "output", phrase }, text: "continue", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true,
    },
    status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    targets: [{ session_id: "sess-a", phase: "watching", fires: 0 }],
  };
}

function fakeClient(rules: AutomationRule[] = []) {
  return {
    automationList: vi.fn(async () => ({ rules, history: [] })),
    scheduleList: vi.fn(async () => []),
    automationAiGet: vi.fn(async () => ({ config: null, supports_continuous: true })),
    automationCreate: vi.fn(async ({ spec }: AutomationCreateParams) => ({ ...outputRule("x"), spec, targets: [] })),
    automationUpdate: vi.fn(async ({ spec }: AutomationUpdateParams) => ({ ...outputRule("x"), spec })),
  };
}

async function render(client: ReturnType<typeof fakeClient>): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(<AutomationPage client={client as unknown as AutomationPageClient} />));
  await act(async () => { await Promise.resolve(); });
  return container;
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el, "element to click").toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
}

function setValue(el: Element | null, value: string): void {
  expect(el, "field").toBeTruthy();
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** 칸 밑의 크기 표시가 이 크기를 이 언어로 말하는지 — 한도를 넘으면 오류 문구여야 한다. */
function expectSize(el: HTMLElement, fieldId: string, bytes: number): void {
  const field = el.querySelector<HTMLInputElement>(`#${fieldId}`)!;
  const note = el.querySelector(`#${fieldId}-bytes`);
  const over = bytes > MAX;
  expect(note?.textContent).toBe(t(over ? "automation.form.phrase.tooLong" : "automation.form.phrase.bytes", { bytes, max: MAX }));
  expect(note?.textContent).toContain(String(bytes));
  expect(note?.textContent).not.toContain("{");
  expect(note?.className).toBe(over ? "automation-error" : "automation-hint");
  expect(field.getAttribute("aria-describedby")).toBe(`${fieldId}-bytes`);
  expect(field.getAttribute("aria-invalid")).toBe(over ? "true" : null);
  expect(field.hasAttribute("maxlength")).toBe(false);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(16); return 0; });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
    panes: {
      a: {
        leafId: "a", viewId: "view-a", sessionId: "sess-a", workloadId: "wl-a", title: "zsh-a", cwd: null,
        phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
      } as PaneMeta,
    },
    page: "automation", homeDir: null, automationLeafId: "a", modal: null, toast: null,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["ko", "en"] as const)("두 문구 칸은 저장될 크기를 바이트로 바로 보이고, 한도를 넘으면 오류로 바꾼다 (%s)", async (language) => {
  useI18nStore.setState({ language });
  const el = await render(fakeClient());
  await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
  for (const fieldId of ["automation-phrase", "automation-stop"]) {
    const field = el.querySelector<HTMLInputElement>(`#${fieldId}`);
    expect(el.querySelector(`#${fieldId}-bytes`)).toBeNull();
    expect(field?.hasAttribute("aria-describedby")).toBe(false);
    // 저장되는 값은 앞뒤 공백을 뺀 문구다(검사도 그 값으로 한다).
    setValue(field, "  Tests passed  ");
    expectSize(el, fieldId, 12);
    for (const [label, phrase, bytes] of CASES) {
      setValue(field, phrase);
      expect(new TextEncoder().encode(phrase).length, label).toBe(bytes);
      expectSize(el, fieldId, bytes);
    }
    expect(el.querySelector(`#${fieldId}-bytes`)?.textContent).toContain(language === "ko" ? "바이트" : "bytes");
    setValue(field, "   ");
    expect(el.querySelector(`#${fieldId}-bytes`)).toBeNull();
    expect(field?.hasAttribute("aria-describedby")).toBe(false);
    expect(field?.hasAttribute("aria-invalid")).toBe(false);
  }
});

it("두 문구 칸은 첫 입력부터 한도 초과와 수정까지 같은 알림 영역에서 크기를 안내한다", async () => {
  const el = await render(fakeClient());
  await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
  for (const id of ["automation-phrase", "automation-stop"]) {
    const field = el.querySelector<HTMLInputElement>(`#${id}`)!;
    const region = field.nextElementSibling;
    expect(region?.getAttribute("aria-live")).toBe("polite");
    expect(region?.getAttribute("aria-atomic")).toBe("true");
    expect(region?.textContent).toBe("");
    for (const count of [1, 67, 66]) {
      setValue(field, "가".repeat(count));
      expect(el.querySelector(`#${id}-bytes`)).toBe(region);
      expectSize(el, id, count * 3);
    }
    setValue(field, "");
    expect(field.nextElementSibling).toBe(region);
    expect(region?.textContent).toBe("");
    expect(field.hasAttribute("aria-describedby")).toBe(false);
  }
});

it.each(["create", "update"])("긴 영문 원문은 유지하고 두 문구 모두 공백 제외 200바이트 이내에서만 저장한다 (%s)", async mode => {
  const client = fakeClient(mode === "update" ? [outputRule("Tests passed")] : []);
  const el = await render(client);
  if (mode === "update") {
    await click([...el.querySelectorAll("button")].find(button => button.textContent?.trim() === t("automation.list.edit")));
  } else {
    await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
    setValue(el.querySelector("#automation-text"), "continue");
  }
  const submit = () => click(el.querySelector('button[type="submit"]'));
  for (const [id, letter] of [["automation-phrase", "a"], ["automation-stop", "b"]]) {
    const field = el.querySelector<HTMLInputElement>(`#${id}`)!;
    const original = `  ${letter.repeat(201)}  `;
    setValue(field, original);
    expectSize(el, id, 201);
    await submit();
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(client.automationUpdate).not.toHaveBeenCalled();
    expect(field.value).toBe(original);
    expect(document.activeElement).toBe(field);
    setValue(field, `  ${letter.repeat(200)}  `);
    expectSize(el, id, 200);
  }
  await submit();
  const save = mode === "update" ? client.automationUpdate : client.automationCreate;
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][0].spec).toMatchObject({
    trigger: { kind: "output", phrase: "a".repeat(200) }, stop_phrase: "b".repeat(200),
  });
});

it("한도를 넘은 조건 문구로는 규칙을 만들지 않고 그 칸으로 초점을 옮긴다 — 한도에 딱 맞으면 만든다", async () => {
  const client = fakeClient();
  const el = await render(client);
  await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
  setValue(el.querySelector("#automation-text"), "continue");
  const phrase = el.querySelector<HTMLInputElement>("#automation-phrase")!;
  for (const over of ["가".repeat(67), "😀".repeat(51)]) {
    setValue(phrase, over);
    await click(el.querySelector('button[type="submit"]'));
    expect(client.automationCreate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(phrase);
    expect(el.querySelector('.automation-form [role="alert"]')?.textContent).toBe(t("automation.error.phrase"));
  }
  setValue(phrase, "😀".repeat(50));
  await click(el.querySelector('button[type="submit"]'));
  expect(client.automationCreate).toHaveBeenCalledTimes(1);
  expect(client.automationCreate.mock.calls[0][0].spec.trigger).toEqual({ kind: "output", phrase: "😀".repeat(50) });
});

it("한도를 넘은 멈춤 문구도 저장을 막고 그 칸으로 초점을 옮긴다", async () => {
  const client = fakeClient();
  const el = await render(client);
  await click(el.querySelector('input[name="automation-trigger"][value="output"]'));
  setValue(el.querySelector("#automation-phrase"), "Tests passed");
  setValue(el.querySelector("#automation-text"), "continue");
  const stop = el.querySelector<HTMLInputElement>("#automation-stop")!;
  setValue(stop, `${"가".repeat(66)}abc`);
  await click(el.querySelector('button[type="submit"]'));
  expect(client.automationCreate).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(stop);
  expect(el.querySelector("#automation-stop-bytes")?.className).toBe("automation-error");
  setValue(stop, `${"가".repeat(66)}ab`);
  await click(el.querySelector('button[type="submit"]'));
  expect(client.automationCreate).toHaveBeenCalledTimes(1);
  expect(client.automationCreate.mock.calls[0][0].spec.stop_phrase).toBe(`${"가".repeat(66)}ab`);
});

it("고치는 규칙도 한도를 넘은 문구로는 저장하지 않는다", async () => {
  const client = fakeClient([outputRule("Tests passed")]);
  const el = await render(client);
  await click([...el.querySelectorAll("button")].find((button) => button.textContent?.trim() === t("automation.list.edit")));
  const phrase = el.querySelector<HTMLInputElement>("#automation-phrase")!;
  expect(phrase.value).toBe("Tests passed");
  expectSize(el, "automation-phrase", 12);
  setValue(phrase, `${FAMILY.repeat(11)}ab`); // 11 × 18 + 2 = 200바이트, 한 칸에 보이는 글자는 13개
  expectSize(el, "automation-phrase", 200);
  setValue(phrase, FAMILY.repeat(12)); // 216바이트
  await click(el.querySelector('button[type="submit"]'));
  expect(client.automationUpdate).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(phrase);
  setValue(phrase, `${FAMILY.repeat(11)}ab`);
  await click(el.querySelector('button[type="submit"]'));
  expect(client.automationUpdate).toHaveBeenCalledTimes(1);
  expect(client.automationUpdate.mock.calls[0][0]).toMatchObject({ rule_id: "r-1", spec: { trigger: { kind: "output", phrase: `${FAMILY.repeat(11)}ab` } } });
});
