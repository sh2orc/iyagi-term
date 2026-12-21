/**
 * 대기 중 작업의 자원 변경(QueuedPolicyEditor) — happy-dom(*.dom.test.tsx).
 * 단추 → SessionController → `workload.update_policy`까지 진짜 경로로 돌린다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HostSample } from "../../generated/HostSample";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import type { HostClientManager } from "../bridge/hostClients";
import { RpcClientError, type DaemonClient, type UpdatePolicyParams } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { queueWaitContext } from "../monitor/queueContext";
import { queueWaitText } from "../monitor/statusStrings";
import { SessionController } from "../terminal/sessionController";
import { TerminalRegistry } from "../terminal/registry";
import { MIN_RESERVATION_BYTES } from "../profiles/types";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { QueueDrawer } from "./QueueDrawer";

const GiB = 1024 ** 3;

function queued(overrides: Partial<WorkloadSummary> = {}): WorkloadSummary {
  return {
    workload_id: "build", session_id: null, title: "build", cwd: "/work", program: "make",
    mode: "managed", state: "QUEUED", priority: 1, cpu_slots: 4, reservation_bytes: String(8 * GiB),
    enforcement: "observe", root_exited: false, cancel_requested: false,
    connection: "detached", relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
    ...overrides,
  };
}

const hostSample = {
  physical_total_bytes: { value: String(16 * GiB), quality: "measured", source: "test", reason: null },
  physical_available_bytes: { value: String(6 * GiB), quality: "measured", source: "test", reason: null },
} as unknown as HostSample;

/** 데몬이 응답과 함께 workload.changed로 올리는 일 — 행은 응답의 정책으로 다시 그려진다. */
function appliedLikeDaemon(workload: WorkloadSummary, policy: UpdatePolicyParams["policy"]): UpdatePolicyParams["policy"] {
  useWorkbenchStore.getState().upsertWorkload({ ...workload, reservation_bytes: policy.reservation_bytes, cpu_slots: policy.cpu_slots });
  return policy;
}

function controllerFor(client: DaemonClient, hosts?: HostClientManager): SessionController {
  return new SessionController({ client, hosts, platform: "darwin", registry: new TerminalRegistry({ createTerminal: vi.fn() }) });
}

let root: Root | null = null;
let container: HTMLElement | null = null;
let previous: ReturnType<typeof useWorkbenchStore.getState> | null = null;
let previousLanguage: ReturnType<typeof useI18nStore.getState>["language"] = null;

function seed(...workloads: WorkloadSummary[]): void {
  useWorkbenchStore.setState({
    queueDrawerOpen: true, workloads, panes: {}, workloadMemory: {}, host: hostSample, remoteHostSamples: {},
    queue: workloads.map(({ workload_id }) => ({
      workload_id, request_id: "req-" + workload_id, priority: 1 as const, effective_priority: 1 as const, queued_at_ms: 0,
      wait_reason: "WAIT_MEMORY_HEADROOM" as const,
    })),
  });
}

function render(controller: SessionController): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<ControllerContext.Provider value={controller}><QueueDrawer /></ControllerContext.Provider>);
  });
}

function changeButton(): HTMLButtonElement | null {
  return [...container!.querySelectorAll<HTMLButtonElement>(".queue-list .queue-entry-actions > button")]
    .find((button) => button.textContent === t("app.resources.change")) ?? null;
}

function editor() {
  const form = container!.querySelector<HTMLFormElement>("form.queue-policy");
  if (!form) throw new Error("자원 변경 폼이 열려 있지 않습니다");
  return {
    form,
    inputs: Array.from(form.querySelectorAll("input"), (input: HTMLInputElement) => input.value),
    apply: form.querySelector<HTMLButtonElement>('button[type="submit"]')!,
    problem: form.querySelector('[role="alert"]')?.textContent ?? null,
  };
}

async function open(): Promise<void> {
  const button = changeButton();
  if (!button) throw new Error("자원 변경 단추가 없습니다");
  await act(async () => button.click());
}

function type(index: number, value: string): void {
  const input = editor().form.querySelectorAll<HTMLInputElement>("input")[index];
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(): Promise<void> {
  await act(async () => { editor().form.requestSubmit(); });
}

beforeEach(() => {
  previous = useWorkbenchStore.getState();
  previousLanguage = useI18nStore.getState().language;
  useI18nStore.setState({ language: "ko" });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  useWorkbenchStore.setState(previous!, true);
  useI18nStore.setState({ language: previousLanguage });
});

it.each([
  ["관측만·대기 중", {}, true],
  ["가능하면 적용", { enforcement: "prefer" }, false],
  ["필수", { enforcement: "require" }, false],
  ["취소 요청됨", { cancel_requested: true }, false],
] satisfies [string, Partial<WorkloadSummary>, boolean][])("%s 작업의 자원 변경 단추: %s", (_name, overrides, shown) => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  try {
    seed(queued(overrides));
    render(controllerFor(client));
    expect(changeButton() !== null).toBe(shown);
    // 취소 단추가 행의 첫 단추인 규칙은 그대로다.
    expect(container!.querySelector(".queue-entry-actions > button")?.textContent).toBe(t("queue.cancel"));
  } finally {
    client.dispose();
  }
});

it("대기 작업의 예약을 줄이면 workload.update_policy로 보내고 행은 적용된 값을 보인다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const workload = queued();
  const update = vi.spyOn(client, "workloadUpdatePolicy")
    .mockImplementation(async ({ workload_id, policy }) => ({ workload_id, policy: appliedLikeDaemon(workload, policy) }));
  const controller = controllerFor(client);
  try {
    seed(workload);
    render(controller);
    const wait = () => container!.querySelector(".queue-wait")!.textContent;
    expect(container!.querySelector("form.queue-policy")).toBeNull();
    expect(wait()).toBe(queueWaitText("WAIT_MEMORY_HEADROOM", queueWaitContext(
      useWorkbenchStore.getState().queue[0], [workload], hostSample)));

    await open();
    // 현재 예약·CPU 슬롯으로 채우고, 바꾼 것이 없으면 보내지 않는다.
    expect(editor().inputs).toEqual(["8", "4"]);
    expect(editor().apply.disabled).toBe(true);
    await submit();
    expect(update).not.toHaveBeenCalled();

    type(0, "4");
    expect(editor().apply.disabled).toBe(false);
    await submit();
    expect(update).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledWith({
      workload_id: "build",
      policy: { reservation_bytes: String(4 * GiB), cpu_slots: 4, enforcement: "observe",
        memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
    });
    expect(wait()).toBe(queueWaitText("WAIT_MEMORY_HEADROOM", queueWaitContext(
      useWorkbenchStore.getState().queue[0], [queued({ reservation_bytes: String(4 * GiB) })], hostSample)));
    expect(editor().inputs).toEqual(["4", "4"]);
    expect(editor().apply.disabled).toBe(true);
    expect(changeButton()?.getAttribute("aria-label"))
      .toBe(t("queue.workloadAction", { title: "build", id: "build", action: t("app.resources.change") }));
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("범위를 벗어난 값은 보내지 않고 그 자리에서 이유를 보인다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const update = vi.spyOn(client, "workloadUpdatePolicy");
  const controller = controllerFor(client);
  try {
    seed(queued());
    render(controller);
    await open();
    type(0, "0.1");
    await submit();
    expect(editor().problem).toBe(t("launch.reservationMin", { minBytes: MIN_RESERVATION_BYTES }));
    type(0, "4");
    type(1, "2000");
    await submit();
    expect(editor().problem).toBe(t("app.resources.cpuSlotsRange"));
    type(1, "x");
    await submit();
    expect(editor().problem).toBe(t("app.resources.cpuSlotsRange"));
    expect(update).not.toHaveBeenCalled();
    // 바로잡으면 이유가 사라진다.
    type(1, "2");
    expect(editor().problem).toBeNull();
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("데몬이 거절하면 알리고 입력값을 둔 채 다시 시도할 수 있다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const workload = queued();
  const update = vi.spyOn(client, "workloadUpdatePolicy")
    .mockRejectedValue(new RpcClientError("INVALID_STATE", "policy changes are QUEUED-only"));
  const controller = controllerFor(client);
  const toast = vi.spyOn(controller, "toast").mockImplementation(() => undefined);
  try {
    seed(workload);
    render(controller);
    await open();
    type(0, "4");
    await submit();
    expect(toast).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(`${t("app.resources.changeFailed")} (INVALID_STATE): policy changes are QUEUED-only`);
    expect(editor().inputs).toEqual(["4", "4"]);
    expect(editor().apply.disabled).toBe(false);
    update.mockImplementationOnce(async ({ workload_id, policy }) => ({ workload_id, policy: appliedLikeDaemon(workload, policy) }));
    await submit();
    expect(update).toHaveBeenCalledTimes(2);
    expect(editor().apply.disabled).toBe(true);
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("데몬이 호스트에 맞춰 줄인 값은 칸에도 보인다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const workload = queued();
  const update = vi.spyOn(client, "workloadUpdatePolicy").mockImplementation(async ({ workload_id, policy }) => {
    const applied = appliedLikeDaemon(workload, { ...policy, reservation_bytes: String(2 * GiB) });
    return { workload_id, policy: applied };
  });
  const controller = controllerFor(client);
  try {
    seed(workload);
    render(controller);
    await open();
    type(0, "40");
    await submit();
    expect(update).toHaveBeenCalledOnce();
    expect(editor().inputs).toEqual(["2", "4"]);
    expect(editor().apply.disabled).toBe(true);
  } finally {
    controller.dispose();
    client.dispose();
  }
});

it("다른 호스트의 대기 작업은 그 호스트에 보낸다", async () => {
  const local = { workloadUpdatePolicy: vi.fn() } as unknown as DaemonClient;
  const remoteUpdate = vi.fn(async ({ workload_id, policy }: UpdatePolicyParams) => ({ workload_id, policy }));
  const remote = { workloadUpdatePolicy: remoteUpdate } as unknown as DaemonClient;
  // getSnapshot은 매번 같은 값을 돌려주어야 한다(useSyncExternalStore).
  const hosts: unknown[] = [];
  const controller = controllerFor(local, { get: () => remote, hosts: () => hosts, subscribe: () => () => undefined } as unknown as HostClientManager);
  try {
    seed(queued({ hostId: "remote" } as Partial<WorkloadSummary>));
    render(controller);
    await open();
    type(1, "2");
    await submit();
    expect(remoteUpdate).toHaveBeenCalledOnce();
    expect(local.workloadUpdatePolicy).not.toHaveBeenCalled();
  } finally {
    controller.dispose();
  }
});

it("폼에 둔 초점은 작업이 대기열에서 빠져도 사라지지 않는다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const controller = controllerFor(client);
  try {
    seed(queued());
    render(controller);
    await open();
    const list = container!.querySelector<HTMLElement>(".queue-list")!;
    const input = editor().form.querySelector("input")!;
    expect(list.contains(input)).toBe(true);
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
    act(() => useWorkbenchStore.setState({ queue: [], workloads: [] }));
    expect(container!.querySelector("form.queue-policy")).toBeNull();
    expect(document.activeElement).toBe(list);
  } finally {
    controller.dispose();
    client.dispose();
  }
});
