/**
 * 설정 → 자원 관리(happy-dom): 데몬이 지금 쓰는 값을 화면 단위(GiB·초·코어)로 보이고,
 * 범위 밖 입력은 보내지 않고 그 자리에 사유를 보인다. 받아들일 값은 컨트롤러로
 * 보내고(저장 형식으로 바꿔), 기본값과 다른 항목만 "기본값으로"를 낸다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import type { GuardPolicy } from "../../generated/GuardPolicy";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { ResourcePanel } from "./ResourcePanel";

const GiB = 1024 ** 3;
const DEFAULTS: GuardPolicy = {
  auto_suspend: true,
  cpu_cores_limit: 6,
  rss_limit_bytes: String(8 * GiB),
  sustain_ms: "20000",
  rss_sustain_ms: "5000",
  auto_resume: false,
};

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({
    guardPolicy: null,
    guardPolicyDefault: null,
    reliefPolicy: { auto_yield: true },
    schedulingYield: null,
  });
  vi.unstubAllGlobals();
});

function render(controller: Partial<SessionController> | null): HTMLElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <ControllerContext.Provider value={controller as SessionController | null}>
        <ResourcePanel />
      </ControllerContext.Provider>,
    );
  });
  return container;
}

const row = (el: HTMLElement, id: string): HTMLElement => el.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;

function setValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function commit(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

function controller(overrides: Partial<SessionController> = {}) {
  return {
    setGuardPolicy: vi.fn(async (patch: Partial<GuardPolicy>) => {
      const next = { ...useWorkbenchStore.getState().guardPolicy!, ...patch };
      useWorkbenchStore.getState().setGuardPolicy(next);
      return next;
    }),
    resetGuardPolicy: vi.fn(async () => DEFAULTS),
    setReliefAutoYield: vi.fn(async (value: boolean) => ({ auto_yield: value })),
    ...overrides,
  };
}

describe("ResourcePanel", () => {
  it("정책이 도착하면 자동 일시정지·재개를 활성화하고 미지원 자동 양보는 비활성화한다", async () => {
    useWorkbenchStore.setState({
      guardPolicy: null,
      schedulingYield: { support: "unsupported", reason: "Unavailable on this host" },
    });
    const fake = controller();
    const el = render(fake);
    const suspend = row(el, "resourceAutoSuspend").querySelector("input")!;
    const resume = row(el, "resourceAutoResume").querySelector("input")!;
    const autoYield = row(el, "resourceAutoYield").querySelector("input")!;
    expect(suspend.disabled).toBe(true);
    expect(resume.disabled).toBe(true);
    expect(autoYield.disabled).toBe(true);
    const policyNote = el.querySelector("[data-testid='resource-policy-unavailable']")!;
    expect(resume.getAttribute("aria-describedby")).toBe(policyNote.id);
    expect(document.getElementById(autoYield.getAttribute("aria-describedby")!)?.textContent).toBe("Unavailable on this host");

    act(() => useWorkbenchStore.setState({ guardPolicy: DEFAULTS }));
    expect(suspend.disabled).toBe(false);
    expect(resume.disabled).toBe(false);
    expect(resume.hasAttribute("aria-describedby")).toBe(false);
    expect(autoYield.disabled).toBe(true);
    await act(async () => autoYield.click());
    expect(fake.setReliefAutoYield).not.toHaveBeenCalled();
  });

  it("저장 응답을 기다리는 동안 스위치를 잠그고 응답 후 다시 조작할 수 있다", async () => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, schedulingYield: { support: "supported" } });
    let finish!: (policy: GuardPolicy) => void;
    const save = vi.fn<SessionController["setGuardPolicy"]>(() => new Promise(resolve => { finish = resolve; }));
    const fake = controller({ setGuardPolicy: save });
    const el = render(fake);
    const resume = row(el, "resourceAutoResume").querySelector("input")!;
    const autoYield = row(el, "resourceAutoYield").querySelector("input")!;
    act(() => resume.click());
    expect(save).toHaveBeenCalledTimes(1);
    expect(resume.disabled).toBe(true);
    expect(autoYield.disabled).toBe(true);
    await act(async () => finish({ ...DEFAULTS, auto_resume: true }));
    expect(resume.disabled).toBe(false);
    expect(autoYield.disabled).toBe(false);
    await act(async () => autoYield.click());
    expect(fake.setReliefAutoYield).toHaveBeenCalledWith(false);
  });

  it("데몬 값을 화면 단위로 보이고, 기본값과 다른 항목만 되돌리기를 낸다", async () => {
    useWorkbenchStore.setState({
      guardPolicy: { ...DEFAULTS, cpu_cores_limit: 4, rss_limit_bytes: String(3 * GiB) },
      guardPolicyDefault: DEFAULTS,
    });
    const fake = controller();
    const el = render(fake);
    expect((row(el, "resourceRssLimit").querySelector("input") as HTMLInputElement).value).toBe("3");
    expect((row(el, "resourceRssSustain").querySelector("input") as HTMLInputElement).value).toBe("5");
    expect((row(el, "resourceCpuLimit").querySelector("input") as HTMLInputElement).value).toBe("4");
    expect((row(el, "resourceCpuSustain").querySelector("input") as HTMLInputElement).value).toBe("20");
    expect(row(el, "resourceCpuLimit").textContent).toContain(t("settings.resetItem"));
    expect(row(el, "resourceCpuSustain").textContent).not.toContain(t("settings.resetItem"));

    const reset = [...row(el, "resourceCpuLimit").querySelectorAll("button")].find(
      (button) => button.textContent === t("settings.resetItem"),
    )!;
    await act(async () => reset.click());
    expect(fake.resetGuardPolicy).toHaveBeenCalledWith(["cpu_cores_limit"]);
  });

  it("전체 되돌리기 실패는 자동 일시정지 대신 전체 버튼 옆에 표시하고 재시도 성공 시 지운다", async () => {
    useWorkbenchStore.setState({ guardPolicy: { ...DEFAULTS, cpu_cores_limit: 4 }, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    vi.mocked(fake.resetGuardPolicy).mockRejectedValueOnce(new Error("reset failed"));
    const el = render(fake);
    const actions = el.querySelector<HTMLElement>(".setting-resource-actions")!;
    const resetAll = actions.querySelector("button")!;
    await act(async () => resetAll.click());
    expect(actions.querySelector('[role="alert"]')?.textContent).toBe(
      t("settings.resources.error.failed", { message: "reset failed" }),
    );
    expect(row(el, "resourceAutoSuspend").querySelector('[role="alert"]')).toBeNull();
    expect(row(el, "resourceCpuLimit").querySelector("input")?.value).toBe("4");
    await act(async () => resetAll.click());
    expect(fake.resetGuardPolicy).toHaveBeenCalledTimes(2);
    expect(actions.querySelector('[role="alert"]')).toBeNull();
  });

  it("개별 되돌리기 실패는 해당 항목에만 표시한다", async () => {
    useWorkbenchStore.setState({ guardPolicy: { ...DEFAULTS, cpu_cores_limit: 4 }, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    vi.mocked(fake.resetGuardPolicy).mockRejectedValueOnce(new Error("cpu rejected"));
    const el = render(fake);
    const cpu = row(el, "resourceCpuLimit");
    const reset = [...cpu.querySelectorAll("button")].find(button => button.textContent === t("settings.resetItem"))!;
    await act(async () => reset.click());
    expect(cpu.querySelector('[role="alert"]')?.textContent).toContain("cpu rejected");
    expect(el.querySelector('.setting-resource-actions [role="alert"]')).toBeNull();
  });

  it("연속 저장 중 첫 요청이 실패해도 마지막 응답까지 전체 되돌리기를 잠근다", async () => {
    const policy = { ...DEFAULTS, cpu_cores_limit: 4 };
    useWorkbenchStore.setState({ guardPolicy: policy, guardPolicyDefault: DEFAULTS });
    let rejectCpu!: (error: Error) => void;
    let acceptMemory!: (value: GuardPolicy) => void;
    const save = vi.fn<SessionController["setGuardPolicy"]>()
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectCpu = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { acceptMemory = resolve; }));
    const el = render(controller({ setGuardPolicy: save }));
    const resetAll = el.querySelector<HTMLButtonElement>(".setting-resource-actions button")!;
    const cpu = row(el, "resourceCpuLimit").querySelector("input")!;
    const memory = row(el, "resourceRssLimit").querySelector("input")!;
    expect(resetAll.disabled).toBe(false);
    setValue(cpu, "3");
    await commit(cpu);
    setValue(memory, "2");
    await commit(memory);
    expect(save).toHaveBeenCalledTimes(2);
    await act(async () => rejectCpu(new Error("rejected")));
    expect(row(el, "resourceCpuLimit").querySelector('[role="alert"]')?.textContent).toContain("rejected");
    expect(resetAll.disabled).toBe(true);
    await act(async () => acceptMemory({ ...policy, rss_limit_bytes: String(2 * GiB) }));
    expect(resetAll.disabled).toBe(false);
  });

  it("범위 밖 값은 보내지 않고 그 자리에 사유를 보인다", async () => {
    useWorkbenchStore.setState({ guardPolicy: { ...DEFAULTS }, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    const el = render(fake);
    const cpu = row(el, "resourceCpuLimit").querySelector("input") as HTMLInputElement;
    setValue(cpu, "0");
    await commit(cpu);
    expect(fake.setGuardPolicy).not.toHaveBeenCalled();
    expect(row(el, "resourceCpuLimit").querySelector("[role='alert']")?.textContent).toBe(t("settings.resources.error.cpuCores"));

    const memory = row(el, "resourceRssLimit").querySelector("input") as HTMLInputElement;
    setValue(memory, "0.1");
    await commit(memory);
    expect(row(el, "resourceRssLimit").querySelector("[role='alert']")?.textContent).toBe(t("settings.resources.error.rssLimit"));

    const sustain = row(el, "resourceRssSustain").querySelector("input") as HTMLInputElement;
    setValue(sustain, "601");
    await commit(sustain);
    expect(row(el, "resourceRssSustain").querySelector("[role='alert']")?.textContent).toBe(t("settings.resources.error.sustain"));
    expect(fake.setGuardPolicy).not.toHaveBeenCalled();

    // 고친 값은 저장 형식으로 바꿔 보내고 사유를 지운다.
    setValue(cpu, "3");
    await commit(cpu);
    expect(fake.setGuardPolicy).toHaveBeenCalledWith({ cpu_cores_limit: 3 });
    expect(row(el, "resourceCpuLimit").querySelector("[role='alert']")).toBeNull();
    setValue(memory, "2.5");
    await commit(memory);
    expect(fake.setGuardPolicy).toHaveBeenLastCalledWith({ rss_limit_bytes: String(2.5 * GiB) });
    setValue(sustain, "12");
    await commit(sustain);
    expect(fake.setGuardPolicy).toHaveBeenLastCalledWith({ rss_sustain_ms: "12000" });
  });

  it("범위 밖 값을 지금 값으로 되돌리거나 비우면 보내지 않고 사유를 지운 뒤 지금 값을 보인다", async () => {
    // 예전에는 지금 값(8)으로 고쳐도, 칸을 비워도 지난 사유가 남았고 빈 칸은 그대로 비어 있었다.
    useWorkbenchStore.setState({ guardPolicy: { ...DEFAULTS }, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    const el = render(fake);
    const memory = row(el, "resourceRssLimit").querySelector("input") as HTMLInputElement;
    const alert = () => row(el, "resourceRssLimit").querySelector("[role='alert']");
    setValue(memory, "0");
    await commit(memory);
    expect(alert()?.textContent).toBe(t("settings.resources.error.rssLimit"));
    setValue(memory, "8");
    await commit(memory);
    expect(alert()).toBeNull();
    setValue(memory, "0");
    await commit(memory);
    setValue(memory, "");
    await commit(memory);
    expect(alert()).toBeNull();
    expect(memory.value).toBe("8");
    expect(fake.setGuardPolicy).not.toHaveBeenCalled();
  });

  it("CPU 한도를 연속 저장하면 앞선 성공 뒤 거절된 최신 값을 유지하고 Enter로 재시도한다", async () => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    let acceptFirst!: () => void;
    let rejectSecond!: (error: Error) => void;
    const save = vi.mocked(fake.setGuardPolicy)
      .mockImplementationOnce(patch => new Promise(resolve => {
        acceptFirst = () => {
          const applied = { ...DEFAULTS, ...patch };
          useWorkbenchStore.getState().setGuardPolicy(applied);
          resolve(applied);
        };
      }))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectSecond = reject; }));
    const field = row(render(fake), "resourceCpuLimit");
    const cpu = field.querySelector("input")!;
    setValue(cpu, "4");
    await commit(cpu);
    setValue(cpu, "3");
    await commit(cpu);
    await act(async () => acceptFirst());
    await act(async () => rejectSecond(new Error("save failed")));
    expect(field.querySelector('[role="alert"]')?.textContent).toContain("save failed");
    expect(useWorkbenchStore.getState().guardPolicy?.cpu_cores_limit).toBe(4);
    expect(cpu.value).toBe("3");
    await commit(cpu);
    expect(save).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenLastCalledWith({ cpu_cores_limit: 3 });
    expect(useWorkbenchStore.getState().guardPolicy?.cpu_cores_limit).toBe(3);
    expect(field.querySelector('[role="alert"]')).toBeNull();
  });

  it("데몬이 거절하면 그 사유를 항목 아래에 보인다", async () => {
    useWorkbenchStore.setState({ guardPolicy: { ...DEFAULTS }, guardPolicyDefault: DEFAULTS });
    const fake = controller({
      setGuardPolicy: vi.fn(async () => {
        throw new RpcClientError("INVALID_ARGUMENT", "cpu_cores_limit out of range");
      }),
    });
    const el = render(fake);
    const cpu = row(el, "resourceCpuLimit").querySelector("input") as HTMLInputElement;
    setValue(cpu, "8");
    await commit(cpu);
    expect(row(el, "resourceCpuLimit").querySelector("[role='alert']")?.textContent).toBe(
      t("settings.resources.error.failed", { message: "cpu_cores_limit out of range" }),
    );
  });

  it("토글은 곧바로 보내고, 정책을 모르면(연결 전·구 데몬) 안내하며 입력을 막는다", async () => {
    useWorkbenchStore.setState({ guardPolicy: { ...DEFAULTS }, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    const el = render(fake);
    const autoResume = row(el, "resourceAutoResume").querySelector("input") as HTMLInputElement;
    await act(async () => autoResume.click());
    expect(fake.setGuardPolicy).toHaveBeenCalledWith({ auto_resume: true });
    const autoYield = row(el, "resourceAutoYield").querySelector("input") as HTMLInputElement;
    await act(async () => autoYield.click());
    expect(fake.setReliefAutoYield).toHaveBeenCalledWith(false);

    act(() => root?.unmount());
    container?.remove();
    useWorkbenchStore.setState({ guardPolicy: null });
    const offline = render(controller());
    expect(offline.querySelector("[data-testid='resource-policy-unavailable']")?.textContent).toBe(
      t("settings.resources.unavailable"),
    );
    expect((row(offline, "resourceCpuLimit").querySelector("input") as HTMLInputElement).disabled).toBe(true);
  });

  it("스위치를 바꾸면 저장이 끝난 뒤 그 스위치로 초점을 돌려준다 — 잠긴 동안 브라우저가 초점을 빼 Space가 먹히지 않았다", async () => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, schedulingYield: { support: "supported" } });
    let finish!: (policy: GuardPolicy) => void;
    const save = vi.fn<SessionController["setGuardPolicy"]>(() => new Promise(resolve => { finish = resolve; }));
    const el = render(controller({ setGuardPolicy: save }));
    const suspend = row(el, "resourceAutoSuspend").querySelector("input")!;
    suspend.focus();
    act(() => suspend.click());
    expect(suspend.disabled).toBe(true);
    // 브라우저는 초점이 있던 컨트롤이 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않으므로 잠깐 둔 칸으로 초점을 떨어뜨린다.
    const sink = document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
    expect(document.activeElement).toBe(document.body);
    await act(async () => finish({ ...DEFAULTS, auto_suspend: false }));
    expect(suspend.disabled).toBe(false);
    expect(document.activeElement).toBe(suspend);
  });
});
