import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { setManagedRunDeps } from "../workloads/managedRunDeps";
import { HandoffModelFields, HandoffModelSettings, routeNames } from "./HandoffModelFields";
import { sanitizePreferences, usePreferences, validHandoffModel } from "../../store/preferences";
import { handoffModelArgv } from "./handoff";

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setManagedRunDeps(null);
  vi.unstubAllGlobals();
});

it("MiniMax 인계 모델을 직접 입력하면 프리셋 밖의 유효한 ID도 저장하고 다시 불러온다", async () => {
  const { handoffModels } = usePreferences.getState();
  try {
    act(() => root.render(<HandoffModelSettings />));
    const details = host.querySelector("details")!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    const fields = [...host.querySelectorAll("fieldset")].find(field => field.querySelector("legend")?.textContent === routeNames.minimax)!;
    const select = fields.querySelector("select")!;
    act(() => {
      select.value = "<typed>";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const input = fields.querySelector("input")!;
    const edit = (model: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, model);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    edit("MiniMax-M4");
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    const saved = sanitizePreferences(usePreferences.getState()).handoffModels.minimax;
    expect(saved).toEqual({ model: "MiniMax-M4", effort: "" });
    expect(handoffModelArgv("minimax", saved!)).toEqual(["--model", "sonnet"]);
    edit("MiniMax M4");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(usePreferences.getState().handoffModels.minimax).toEqual(saved);
  } finally {
    act(() => usePreferences.setState({ handoffModels }));
  }
});

it("MiniMax 인계 모델의 길이와 허용 문자를 데몬과 동일하게 검증한다", () => {
  const valid = (model: string) => validHandoffModel("minimax", { model, effort: "" });
  expect(valid("MiniMax" + "A".repeat(57))).toBe(true);
  for (const model of ["MiniMax" + "A".repeat(58), "minimax-m4", "MiniMax-M4;x", "MiniMax/M4", "glm-5.4"]) {
    expect(valid(model)).toBe(false);
  }
});

it("제공자마다 모델·추론 강도 라벨을 구분하고 잘못된 직접 입력 칸에만 오류를 연결한다", () => {
  const render = (model: string, effort: string) => act(() => root.render(<>
    <HandoffModelFields provider="codex" value={{ model, effort }} onChange={vi.fn()} />
    <HandoffModelFields provider="claude" value={{ model: "another", effort: "custom" }} onChange={vi.fn()} />
  </>));
  render("bad model", "custom");
  const controls = [...host.querySelectorAll("select, input")];
  expect(new Set(controls.map(control => control.id)).size).toBe(8);
  for (const control of controls) {
    expect(control.closest("label")?.htmlFor).toBe(control.id);
    if (control instanceof HTMLSelectElement) {
      const input = document.getElementById(control.getAttribute("aria-controls")!)!;
      expect(input.closest("fieldset")).toBe(control.closest("fieldset"));
    }
  }
  const [model, effort, other] = host.querySelectorAll("input");
  const error = host.querySelector('[role="alert"]')!;
  expect(error.textContent).toBe(t("handoff.invalidModel"));
  expect(model.getAttribute("aria-invalid")).toBe("true");
  expect(model.getAttribute("aria-errormessage")).toBe(error.id);
  expect(model.getAttribute("aria-describedby")).toBe(error.id);
  expect(effort.hasAttribute("aria-invalid")).toBe(false);
  expect(other.hasAttribute("aria-errormessage")).toBe(false);
  render("custom-model", "bad effort");
  expect(model.hasAttribute("aria-errormessage")).toBe(false);
  expect(effort.getAttribute("aria-errormessage")).toBe(error.id);
  render("custom-model", "custom");
  expect(effort.hasAttribute("aria-describedby")).toBe(false);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it.each(["constructor", "hasOwnProperty"])("Codex 모델 ID %s를 복원할 때 기본 추론 강도 목록을 표시한다", model => {
  const selection = sanitizePreferences({ handoffModels: { codex: { model, effort: "high" } } }).handoffModels.codex!;
  expect(selection).toEqual({ model, effort: "high" });
  act(() => root.render(<HandoffModelFields provider="codex" value={selection} onChange={vi.fn()} />));
  expect(host.querySelector("input")?.value).toBe(model);
  const effort = host.querySelector<HTMLSelectElement>('select[id$="-effort"]')!;
  expect(effort.value).toBe("high");
  expect([...effort.options].map(option => option.value)).toEqual(["", "low", "medium", "high", "xhigh", "<typed>"]);
  expect(handoffModelArgv("codex", selection)).toEqual(["--model", model, "-c", 'model_reasoning_effort="high"']);
});

it.each(["model", "effort"] as const)("저장한 직접 입력 %s 값을 지우고 다시 써도 초점과 입력란을 유지한다", async field => {
  const { handoffModels } = usePreferences.getState();
  const initial = { model: "custom-model", effort: "custom" };
  usePreferences.setState({ handoffModels: { codex: initial } });
  try {
    act(() => root.render(<HandoffModelSettings />));
    const details = host.querySelector("details")!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    const fields = [...host.querySelectorAll("fieldset")].find(el => el.querySelector("legend")?.textContent === routeNames.codex)!;
    const input = fields.querySelector<HTMLInputElement>(`input[id$="-${field}-text"]`)!;
    const edit = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => input.focus());
    edit("");
    expect(document.activeElement === input).toBe(true);
    edit(field === "model" ? "custom-next" : "high");
    expect(document.activeElement === input).toBe(true);
    const saved = usePreferences.getState().handoffModels.codex!;
    expect(handoffModelArgv("codex", saved)).toEqual(field === "model"
      ? ["--model", "custom-next"]
      : ["--model", initial.model, "-c", 'model_reasoning_effort="high"']);
  } finally {
    act(() => usePreferences.setState({ handoffModels }));
  }
});

it("Kimi 모델 목록이 늦게 도착해도 편집 중인 직접 입력란을 유지한다", async () => {
  let finish!: () => void;
  const handoffRoutes = () => new Promise(resolve => { finish = () => resolve({ kimi_catalog: ["kimi-k3"] }); });
  setManagedRunDeps({ client: { handoffRoutes } as unknown as DaemonClient, probe: null });
  await act(async () => root.render(<HandoffModelFields provider="kimi" value={{ model: "kimi-k3", effort: "" }} onChange={vi.fn()} />));
  const input = host.querySelector("input")!;
  act(() => input.focus());
  await act(async () => finish());
  expect(document.activeElement === input).toBe(true);
  const select = host.querySelector("select")!;
  act(() => {
    select.value = "kimi-k3";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector("input")).toBeNull();
});

it("목록 다시 불러오기를 누르면 끝난 뒤 초점을 돌려준다 — 조회 동안 단추가 사라져 초점이 문서 맨 앞으로 빠졌다", async () => {
  const answers: Array<(catalog: string[]) => void> = [];
  const handoffRoutes = vi.fn(() => new Promise((resolve) => {
    answers.push((catalog) => resolve({ opencode_openai: false, kimi_models: [], kimi_catalog: catalog }));
  }));
  setManagedRunDeps({ client: { handoffRoutes } as unknown as DaemonClient, probe: null });
  await act(async () => {
    root.render(<HandoffModelFields provider="kimi" value={{ model: "", effort: "" }} onChange={() => {}} />);
  });
  // 조회는 효과 뒤 마이크로태스크에서 시작한다 — 한 번 흘려보낸 뒤 답한다.
  const answer = async (catalog: string[]) => {
    await act(async () => {});
    await act(async () => answers.shift()!(catalog));
  };
  await answer([]);
  const retry = () => [...host.querySelectorAll("button")].find((b) => b.textContent === t("handoff.catalog"));

  // 다시 실패하면 다시 불러오기 단추로.
  retry()!.focus();
  act(() => retry()!.click());
  expect(retry()).toBeUndefined();
  await answer([]);
  expect(document.activeElement).toBe(retry());

  // 성공하면 채워진 모델 칸으로.
  act(() => retry()!.click());
  await answer(["kimi-k3"]);
  expect(retry()).toBeUndefined();
  expect(document.activeElement).toBe(host.querySelector("select"));
});
