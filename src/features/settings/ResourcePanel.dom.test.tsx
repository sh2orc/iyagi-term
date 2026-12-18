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
  it.each(["resourceAutoSuspend", "resourceAutoResume", "resourceAutoYield"])(
    "%s 저장 실패 안내를 해당 스위치에 연결하고 재시도 성공 후 지운다", async id => {
      useWorkbenchStore.setState({ guardPolicy: DEFAULTS, schedulingYield: { support: "supported" } });
      const fake = controller();
      const save = id === "resourceAutoYield" ? fake.setReliefAutoYield : fake.setGuardPolicy;
      vi.mocked(save).mockRejectedValueOnce(new Error("offline"));
      const control = row(render(fake), id);
      const toggle = control.querySelector("input")!;
      await act(async () => toggle.click());
      const alert = control.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain("offline");
      expect(document.getElementById(toggle.getAttribute("aria-describedby") ?? "")).toBe(alert);
      await act(async () => toggle.click());
      expect(save).toHaveBeenCalledTimes(2);
      expect(control.querySelector('[role="alert"]')).toBeNull();
      expect(toggle.hasAttribute("aria-describedby")).toBe(false);
    },
  );

  it("자동 양보 재시도 중 이전 실패 안내를 지우고 저장이 끝날 때까지 같은 값을 다시 보내지 않는다", async () => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, reliefPolicy: { auto_yield: false }, schedulingYield: { support: "supported" } });
    let finish!: () => void;
    const save = vi.fn<SessionController["setReliefAutoYield"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(value => new Promise(resolve => {
        finish = () => {
          const policy = { auto_yield: value };
          useWorkbenchStore.getState().setReliefPolicy(policy);
          resolve(policy);
        };
      }));
    const el = render(controller({ setReliefAutoYield: save }));
    const control = row(el, "resourceAutoYield");
    const toggle = control.querySelector("input")!;
    const notice = el.querySelector('[role="status"]')!;
    await act(async () => toggle.click());
    expect(control.querySelector('[role="alert"]')?.textContent).toContain("offline");
    expect(toggle.checked).toBe(false);
    act(() => toggle.click());
    expect(notice.textContent).toBe(t("settings.resources.saving"));
    expect(toggle.disabled).toBe(true);
    expect(control.querySelector('[role="alert"]')).toBeNull();
    expect(toggle.hasAttribute("aria-describedby")).toBe(false);
    const reset = control.querySelector<HTMLButtonElement>(".setting-reset")!;
    expect(reset.disabled).toBe(true);
    act(() => reset.click());
    expect(save.mock.calls).toEqual([[true], [true]]);
    await act(async () => finish());
    expect(notice.textContent).toBe("");
    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(true);
    expect(control.querySelector(".setting-toggle-state")?.textContent).toBe(t("settings.on"));
  });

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

  it("CPU 한도 되돌리기 응답이 새 입력을 지우지 않고 저장 후 재진입해도 값이 유지된다", async () => {
    useWorkbenchStore.setState({ guardPolicy: { ...DEFAULTS, cpu_cores_limit: 4 }, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    let finish!: () => void;
    vi.mocked(fake.resetGuardPolicy).mockImplementationOnce(() => new Promise<GuardPolicy>(resolve => {
      finish = () => {
        useWorkbenchStore.getState().setGuardPolicy(DEFAULTS);
        resolve(DEFAULTS);
      };
    }));
    const el = render(fake);
    const field = row(el, "resourceCpuLimit");
    const cpu = field.querySelector("input")!;
    const reset = [...field.querySelectorAll("button")].find(button => button.textContent === t("settings.resetItem"))!;
    await act(async () => reset.click());
    expect(cpu.disabled).toBe(false);
    setValue(cpu, "3");
    await act(async () => finish());
    expect(cpu.value).toBe("3");
    await commit(cpu);
    expect(fake.setGuardPolicy).toHaveBeenCalledWith({ cpu_cores_limit: 3 });
    act(() => root!.render(null));
    act(() => root!.render(
      <ControllerContext.Provider value={fake as SessionController}><ResourcePanel /></ControllerContext.Provider>,
    ));
    const restored = row(el, "resourceCpuLimit").querySelector("input")!;
    expect(restored.value).toBe("3");
    setValue(restored, "");
    await commit(restored);
    expect(restored.value).toBe("3");
    expect(fake.setGuardPolicy).toHaveBeenCalledTimes(1);
    expect(row(el, "resourceCpuLimit").querySelector('[role="alert"]')).toBeNull();
  });

  it("CPU 한도 되돌리기가 늦게 실패해도 새 입력의 범위 오류를 유지하고 수정 후 저장한다", async () => {
    useWorkbenchStore.setState({ guardPolicy: { ...DEFAULTS, cpu_cores_limit: 4 }, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    let fail!: () => void;
    vi.mocked(fake.resetGuardPolicy).mockImplementationOnce(() => new Promise<GuardPolicy>((_, reject) => {
      fail = () => reject(new Error("reset failed"));
    }));
    const el = render(fake);
    const field = row(el, "resourceCpuLimit");
    const cpu = field.querySelector("input")!;
    const reset = [...field.querySelectorAll("button")].find(button => button.textContent === t("settings.resetItem"))!;
    await act(async () => reset.click());
    const status = el.querySelector('[role="status"]')!;
    expect(status.textContent).toBe(t("settings.resources.saving"));
    setValue(cpu, "0");
    await commit(cpu);
    expect(cpu.getAttribute("aria-invalid")).toBe("true");
    await act(async () => fail());
    expect(status.textContent).toBe("");
    expect(cpu.value).toBe("0");
    expect(field.querySelector('[role="alert"]')?.textContent).toBe(t("settings.resources.error.cpuCores"));
    expect(cpu.getAttribute("aria-invalid")).toBe("true");
    expect(fake.setGuardPolicy).not.toHaveBeenCalled();
    setValue(cpu, "3");
    await commit(cpu);
    expect(fake.setGuardPolicy).toHaveBeenCalledWith({ cpu_cores_limit: 3 });
    expect(cpu.value).toBe("3");
    expect(field.querySelector('[role="alert"]')).toBeNull();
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
    expect(el.querySelector('[role="status"]')?.textContent).toBe(t("settings.resources.saving"));
    await act(async () => acceptMemory({ ...policy, rss_limit_bytes: String(2 * GiB) }));
    expect(resetAll.disabled).toBe(false);
    expect(el.querySelector('[role="status"]')?.textContent).toBe("");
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

  it("CPU 한도를 입력하고 blur 없이 설정을 닫아도 다시 열면 저장한 값이 보인다", async () => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const client = controller();
    const panel = render(client);
    const cpu = () => row(panel, "resourceCpuLimit").querySelector("input")!;
    cpu().focus();
    setValue(cpu(), "4");
    expect(client.setGuardPolicy).not.toHaveBeenCalled();
    await act(async () => root!.render(null));
    act(() => root!.render(
      <ControllerContext.Provider value={client as SessionController}>
        <ResourcePanel />
      </ControllerContext.Provider>,
    ));
    expect(cpu().value).toBe("4");
    expect(client.setGuardPolicy).toHaveBeenCalledTimes(1);
    expect(client.setGuardPolicy).toHaveBeenCalledWith({ cpu_cores_limit: 4 });
  });

  it("CPU 한도 저장 실패 후 초점 이동은 재전송하지 않고 Enter로만 같은 값을 재시도한다", async () => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    let fail!: () => void;
    const save = vi.mocked(fake.setGuardPolicy).mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error("저장 실패"));
    }));
    const el = render(fake);
    const field = row(el, "resourceCpuLimit");
    const cpu = field.querySelector("input")!;
    cpu.focus();
    setValue(cpu, "4");
    await commit(cpu);
    await commit(cpu);
    expect(save).toHaveBeenCalledTimes(1);
    const status = el.querySelector('[role="status"]');
    expect(status?.textContent).toBe(t("settings.resources.saving"));
    await act(async () => fail());
    expect(status?.textContent).toBe("");
    await act(async () => cpu.blur());
    expect(save).toHaveBeenCalledTimes(1);
    expect(field.querySelector('[role="alert"]')?.textContent).toContain("저장 실패");
    expect(cpu.value).toBe("4");
    cpu.focus();
    await commit(cpu);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ cpu_cores_limit: 4 });
    expect(field.querySelector('[role="alert"]')).toBeNull();
    expect(status?.textContent).toBe("");
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])("CPU 한도 입력 중 조합 확정 Enter는 저장하지 않고 다음 Enter로 적용한다 (%j)", async options => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    const cpu = row(render(fake), "resourceCpuLimit").querySelector("input")!;
    cpu.focus();
    setValue(cpu, "4");
    await act(async () => {
      cpu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...options }));
    });
    expect(fake.setGuardPolicy).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().guardPolicy?.cpu_cores_limit).toBe(6);
    expect(cpu.value).toBe("4");
    await commit(cpu);
    expect(fake.setGuardPolicy).toHaveBeenCalledTimes(1);
    expect(fake.setGuardPolicy).toHaveBeenCalledWith({ cpu_cores_limit: 4 });
    expect(useWorkbenchStore.getState().guardPolicy?.cpu_cores_limit).toBe(4);
  });

  it("CPU 한도 저장 실패 후 Enter 자동 반복은 무시하고 수정해 저장한 값은 재진입해도 유지한다", async () => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    const save = vi.mocked(fake.setGuardPolicy).mockRejectedValueOnce(new Error("저장 거절"));
    const el = render(fake);
    const field = row(el, "resourceCpuLimit");
    const cpu = field.querySelector("input")!;
    cpu.focus();
    setValue(cpu, "4");
    await commit(cpu);
    await act(async () => {
      cpu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true }));
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(field.querySelector('[role="alert"]')?.textContent).toContain("저장 거절");
    expect(cpu.value).toBe("4");
    expect(useWorkbenchStore.getState().guardPolicy?.cpu_cores_limit).toBe(6);

    setValue(cpu, "3");
    await commit(cpu);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ cpu_cores_limit: 3 });
    expect(field.querySelector('[role="alert"]')).toBeNull();
    act(() => root!.render(null));
    act(() => root!.render(
      <ControllerContext.Provider value={fake as SessionController}>
        <ResourcePanel />
      </ControllerContext.Provider>,
    ));
    expect(row(el, "resourceCpuLimit").querySelector("input")?.value).toBe("3");
  });

  it.each(["닫기 전", "다시 연 후"])("설정을 %s CPU 한도 저장이 실패하면 입력과 사유를 복구하고 Enter로 재시도한다", async timing => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const client = controller();
    let reject!: () => void;
    const save = vi.mocked(client.setGuardPolicy).mockImplementationOnce(() => new Promise((_, fail) => {
      reject = () => fail(new Error("저장 거절"));
    }));
    const panel = render(client);
    const field = () => row(panel, "resourceCpuLimit");
    const cpu = () => field().querySelector("input")!;
    const reopen = () => act(async () => root!.render(
      <ControllerContext.Provider value={client as SessionController}><ResourcePanel /></ControllerContext.Provider>,
    ));
    setValue(cpu(), "4");
    await commit(cpu());
    if (timing === "닫기 전") await act(async () => reject());
    await act(async () => root!.render(null));
    await reopen();
    if (timing === "다시 연 후") {
      expect(cpu().value).toBe("4");
      await commit(cpu());
      expect(save).toHaveBeenCalledTimes(1);
      await act(async () => reject());
    }
    expect(cpu().value).toBe("4");
    expect(field().querySelector('[role="alert"]')?.textContent).toContain("저장 거절");
    expect(save).toHaveBeenCalledTimes(1);
    await commit(cpu());
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ cpu_cores_limit: 4 });
    await act(async () => root!.render(null));
    await reopen();
    expect(cpu().value).toBe("4");
    expect(field().querySelector('[role="alert"]')).toBeNull();
  });

  it("저장 거절 후 설정을 닫아도 사용자가 다시 편집하지 않은 값을 재전송하지 않는다", async () => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const save = vi.fn<SessionController["setGuardPolicy"]>().mockRejectedValue(new Error("거절"));
    const cpu = row(render(controller({ setGuardPolicy: save })), "resourceCpuLimit").querySelector("input")!;
    setValue(cpu, "4");
    await commit(cpu);
    await act(async () => root!.render(null));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it.each(["Enter", "blur"])("CPU 한도 저장 대기 중 원래 값으로 되돌린 입력을 유지한다 (%s)", async method => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const pending: Array<() => void> = [];
    const save = vi.fn<SessionController["setGuardPolicy"]>(patch => new Promise(resolve => {
      pending.push(() => {
        const policy = { ...DEFAULTS, ...patch };
        useWorkbenchStore.getState().setGuardPolicy(policy);
        resolve(policy);
      });
    }));
    const cpu = row(render(controller({ setGuardPolicy: save })), "resourceCpuLimit").querySelector("input")!;
    cpu.focus();
    setValue(cpu, "4");
    await commit(cpu);
    setValue(cpu, "6");
    if (method === "Enter") await commit(cpu);
    act(() => cpu.blur());

    expect(save.mock.calls.map(([patch]) => patch.cpu_cores_limit)).toEqual([4, 6]);
    await act(async () => pending[0]());
    expect(useWorkbenchStore.getState().guardPolicy?.cpu_cores_limit).toBe(4);
    expect(cpu.value).toBe("6");
    await act(async () => pending[1]());
    expect(useWorkbenchStore.getState().guardPolicy?.cpu_cores_limit).toBe(6);
    expect(cpu.value).toBe("6");
  });

  it.each(["success", "failure"])("이전 CPU 한도 저장 응답이 새 입력의 범위 오류를 덮어쓰지 않는다 (%s)", async outcome => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    let finish!: () => void;
    const save = vi.mocked(fake.setGuardPolicy).mockImplementationOnce(patch => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === "failure") return reject(new Error("save failed"));
        const applied = { ...DEFAULTS, ...patch };
        useWorkbenchStore.getState().setGuardPolicy(applied);
        resolve(applied);
      };
    }));
    const field = row(render(fake), "resourceCpuLimit");
    const cpu = field.querySelector("input")!;
    const message = () => field.querySelector('[role="alert"]')?.textContent;
    setValue(cpu, "4");
    await commit(cpu);
    setValue(cpu, "0");
    await commit(cpu);
    expect(message()).toBe(t("settings.resources.error.cpuCores"));
    await act(async () => finish());
    expect(cpu.value).toBe("0");
    expect(message()).toBe(t("settings.resources.error.cpuCores"));
    expect(cpu.getAttribute("aria-invalid")).toBe("true");
    expect(save).toHaveBeenCalledTimes(1);
    setValue(cpu, "3");
    await commit(cpu);
    expect(save).toHaveBeenLastCalledWith({ cpu_cores_limit: 3 });
    expect(message()).toBeUndefined();
    expect(cpu.hasAttribute("aria-invalid")).toBe(false);
  });

  it("범위 밖 입력을 저장 대기 중인 CPU 한도로 고치면 재전송 없이 오류를 지운다", async () => {
    useWorkbenchStore.setState({ guardPolicy: DEFAULTS, guardPolicyDefault: DEFAULTS });
    const fake = controller();
    let finish!: (policy: GuardPolicy) => void;
    const save = vi.mocked(fake.setGuardPolicy).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const cpu = row(render(fake), "resourceCpuLimit").querySelector("input")!;
    for (const value of ["4", "0", "4"]) {
      setValue(cpu, value);
      await commit(cpu);
    }
    expect(cpu.hasAttribute("aria-invalid")).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ...DEFAULTS, cpu_cores_limit: 4 }));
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
