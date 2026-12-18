/**
 * 설정 → 일반의 데몬 재시작 행 — happy-dom(*.dom.test.tsx).
 *
 * 상태 줄은 transportStatus().daemonOutdated를 보여 주고, "재시작"은 확인을
 * 거친 뒤에만 restartDaemon({ force: true })를 부른다. 재시작 seam이 없는
 * (브라우저 mock) 클라이언트에서는 행을 아예 그리지 않는다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { Platform } from "../terminal/shortcuts";
import type { DaemonClient, LoginAgentStatus } from "../daemon/client";
import { GeneralPanel } from "./GeneralPanel";

let root: Root | null = null;
let container: HTMLElement | null = null;

/** 행이 쓰는 seam만 갖춘 최소 DaemonClient. */
function fakeClient(
  overrides: Partial<{
    loginAgent: DaemonClient["loginAgent"];
    transportStatus: DaemonClient["transportStatus"];
    restartDaemon: DaemonClient["restartDaemon"];
  }> = {},
): DaemonClient {
  return { ...overrides } as unknown as DaemonClient;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function render(client: DaemonClient, platform?: Platform): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<GeneralPanel client={client} platform={platform} />);
  });
  await flush();
  return container as HTMLElement;
}

async function click(el: Element | null): Promise<void> {
  expect(el).not.toBeNull();
  await act(async () => {
    (el as HTMLButtonElement).click();
  });
  await flush();
}

const status = (el: HTMLElement) => el.querySelector("[data-testid='daemon-restart-status']")?.textContent;

beforeEach(() => {
  useI18nStore.setState({ language: "ko" });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
});

describe("DaemonRestartRow", () => {
  it.each(["성공", "실패"])("재시작 중 이동한 설정에 초점을 유지한다 (%s)", async outcome => {
    let finish!: () => void;
    const restartDaemon = () => new Promise<void>((resolve, reject) => {
      finish = () => outcome === "성공" ? resolve() : reject(new Error("timeout"));
    });
    const el = await render(fakeClient({ restartDaemon }));
    await click(el.querySelector("[data-testid='daemon-restart']"));
    await click(el.querySelector("[data-testid='daemon-restart-confirm']"));
    const restart = el.querySelector<HTMLButtonElement>("[data-testid='daemon-restart']")!;
    expect(restart.disabled).toBe(true);
    const language = el.querySelector<HTMLSelectElement>("[data-setting-id='language'] select")!;
    language.focus();
    expect(document.activeElement).toBe(language);
    await act(async () => finish());
    expect(restart.disabled).toBe(false);
    expect(document.activeElement).toBe(language);
  });

  it("재시작 확인 중 현재 창에 연결된 로컬 세션만 중복 없이 세고 연결 변화를 반영한다", async () => {
    const previous = useWorkbenchStore.getState().panes;
    const pane = (id: string, sessionId: string | null, phase: PaneMeta["phase"], hostId?: string): PaneMeta => ({
      leafId: id, viewId: id, hostId, sessionId, phase, workloadId: null, title: id,
      cwd: null, error: null, usage: null, flowBlocked: false,
    });
    const restartDaemon = vi.fn(async () => {});
    const connected = (count: number) => t("settings.item.daemonRestart.connected", { count });
    try {
      useWorkbenchStore.setState({ panes: {
        a: pane("a", "s1", "live"),
        b: pane("b", "s1", "live", "local"),
        c: pane("c", "s2", "replaying"),
        d: pane("d", "s3", "live", "remote"),
        e: pane("e", "s4", "exited"),
        f: pane("f", "s5", "detached"),
        g: pane("g", null, "starting"),
      } });
      const el = await render(fakeClient({ restartDaemon }));
      expect(el.textContent).not.toContain(connected(2));
      await click(el.querySelector("[data-testid='daemon-restart']"));
      expect(el.textContent).toContain(connected(2));
      act(() => useWorkbenchStore.setState({ panes: {} }));
      expect(el.textContent).toContain(connected(0));
      expect(el.textContent).toContain(t("settings.item.daemonRestart.confirm"));
      await click([...el.querySelectorAll("button")].find(b => b.textContent === t("settings.cancel")) ?? null);
      expect(el.textContent).not.toContain(connected(0));
      expect(restartDaemon).not.toHaveBeenCalled();
    } finally {
      act(() => useWorkbenchStore.setState({ panes: previous }));
    }
  });

  it("오래된 데몬을 알리고, 확인을 거쳐 강제 재시작한다", async () => {
    let outdated = true;
    const transportStatus = vi.fn(async () => ({
      controlAlive: true,
      dataAlive: true,
      generation: 0,
      daemonOutdated: outdated,
    }));
    const restartDaemon = vi.fn(async () => {
      outdated = false;
    });
    const el = await render(fakeClient({ transportStatus, restartDaemon }));
    expect(el.querySelector("[data-setting-id='daemonRestart']")).not.toBeNull();
    expect(status(el)).toBe(t("settings.item.daemonRestart.outdated"));

    // 첫 클릭은 확인만 띄운다 — 취소하면 아무것도 하지 않는다.
    await click(el.querySelector("[data-testid='daemon-restart']"));
    expect(el.textContent).toContain(t("settings.item.daemonRestart.confirm"));
    const cancel = [...el.querySelectorAll("button")].find((b) => b.textContent === t("settings.cancel"));
    await click(cancel ?? null);
    expect(restartDaemon).not.toHaveBeenCalled();
    expect(el.textContent).not.toContain(t("settings.item.daemonRestart.confirm"));

    await click(el.querySelector("[data-testid='daemon-restart']"));
    await click(el.querySelector("[data-testid='daemon-restart-confirm']"));
    expect(restartDaemon).toHaveBeenCalledWith({ force: true });
    expect(status(el)).toBe(t("settings.item.daemonRestart.done"));
    // 재시작 뒤 상태를 다시 읽는다.
    expect(transportStatus).toHaveBeenCalledTimes(2);
  });

  it("재시작 실패로 제어 연결이 끊기면 설치된 버전으로 실행 중이라고 표시하지 않는다", async () => {
    let connected = true;
    const el = await render(fakeClient({
      transportStatus: async () => ({
        controlAlive: connected, dataAlive: false, generation: 0, daemonOutdated: false,
      }),
      restartDaemon: async () => {
        connected = false;
        throw new Error("reconnect timed out");
      },
    }));
    expect(status(el)).toBe(t("settings.item.daemonRestart.current"));
    await click(el.querySelector("[data-testid='daemon-restart']"));
    await click(el.querySelector("[data-testid='daemon-restart-confirm']"));
    expect(el.querySelector("[role='alert']")?.textContent).toBe(t("settings.item.daemonRestart.failed"));
    expect(status(el)).toBeUndefined();
  });

  it("재시작 전의 늦은 조회가 연결이 끊긴 뒤 버전 표시를 되살리지 않는다", async () => {
    let release!: () => void;
    const initial = new Promise<void>(resolve => { release = resolve; });
    let connected = true;
    const el = await render(fakeClient({
      transportStatus: async () => {
        const controlAlive = connected;
        if (controlAlive) await initial;
        return { controlAlive, dataAlive: false, generation: 0, daemonOutdated: false };
      },
      restartDaemon: async () => {
        connected = false;
        throw new Error("reconnect timed out");
      },
    }));
    await click(el.querySelector("[data-testid='daemon-restart']"));
    await click(el.querySelector("[data-testid='daemon-restart-confirm']"));
    expect(status(el)).toBeUndefined();
    await act(async () => release());
    expect(status(el)).toBeUndefined();
    expect(el.querySelector("[role='alert']")?.textContent).toBe(t("settings.item.daemonRestart.failed"));
  });

  it("최신 데몬도 재시작할 수 있고, 실패하면 오류를 보인다", async () => {
    const transportStatus = vi.fn(async () => ({
      controlAlive: true,
      dataAlive: true,
      generation: 0,
      daemonOutdated: false,
    }));
    const restartDaemon = vi.fn(async () => {
      throw { code: "DAEMON_UNAVAILABLE", message: "timed out" };
    });
    const el = await render(fakeClient({ transportStatus, restartDaemon }));
    expect(status(el)).toBe(t("settings.item.daemonRestart.current"));

    await click(el.querySelector("[data-testid='daemon-restart']"));
    await click(el.querySelector("[data-testid='daemon-restart-confirm']"));
    expect(restartDaemon).toHaveBeenCalledWith({ force: true });
    // 실패는 alert로 알린다(예전에는 글자만 보이고 화면 낭독기에는 알려지지 않았다).
    expect(el.querySelector("[role='alert']")?.textContent).toBe(t("settings.item.daemonRestart.failed"));
    const button = el.querySelector<HTMLButtonElement>("[data-testid='daemon-restart']");
    expect(button?.disabled).toBe(false);
  });

  it("키보드 초점이 확인 단계와 그 뒤에도 행 안에 남는다 — 누른 단추가 사라져 초점이 문서 맨 앞으로 빠졌다", async () => {
    const transportStatus = vi.fn(async () => ({ controlAlive: true, dataAlive: true, generation: 0, daemonOutdated: false }));
    const restartDaemon = vi.fn(async () => {});
    const el = await render(fakeClient({ transportStatus, restartDaemon }));
    const restartButton = () => el.querySelector<HTMLButtonElement>("[data-testid='daemon-restart']");
    const cancel = () => [...el.querySelectorAll("button")].find((b) => b.textContent === t("settings.cancel")) ?? null;

    restartButton()!.focus();
    await click(restartButton());
    // 모든 터미널이 끝나는 동작이라 안전한 쪽(취소)에 초점을 둔다.
    expect(document.activeElement).toBe(cancel());

    await click(cancel());
    expect(document.activeElement).toBe(restartButton());

    await click(restartButton());
    await click(el.querySelector("[data-testid='daemon-restart-confirm']"));
    expect(restartDaemon).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(restartButton());
  });

  it("재시작 seam이 없는 클라이언트에서는 행을 그리지 않는다", async () => {
    const el = await render(fakeClient());
    expect(el.querySelector("[data-setting-id='daemonRestart']")).toBeNull();
    expect(el.querySelector("[data-setting-id='theme']")).not.toBeNull();
  });
});

describe("macOS login startup settings", () => {
  const row = "[data-setting-id='loginAgent']";
  it("reads the native registration, repairs it, then removes it", async () => {
    const loginAgent = vi.fn(async (enabled?: boolean): Promise<LoginAgentStatus> =>
      enabled === undefined ? "needs_repair" : enabled ? "registered" : "disabled");
    const el = await render(fakeClient({ loginAgent }), "darwin");
    const controls = el.querySelector(row)!;
    expect(controls.textContent).toContain(t("settings.item.loginAgent.needsRepair"));
    await click(controls.querySelector("button"));
    expect(loginAgent).toHaveBeenLastCalledWith(true);
    expect(controls.textContent).toContain(t("settings.item.loginAgent.registered"));
    await click(controls.querySelector("button"));
    expect(loginAgent).toHaveBeenLastCalledWith(false);
    expect(controls.textContent).toContain(t("settings.item.loginAgent.disabled"));
  });

  it("recovers after an OS error and shows pending background approval", async () => {
    const loginAgent = vi.fn<NonNullable<DaemonClient["loginAgent"]>>()
      .mockResolvedValueOnce("disabled").mockRejectedValueOnce("Permission denied")
      .mockResolvedValueOnce("needs_approval").mockResolvedValueOnce("registered");
    const el = await render(fakeClient({ loginAgent }), "darwin");
    const controls = el.querySelector(row)!;
    await click(controls.querySelector("button"));
    expect(controls.querySelector("[role=alert]")?.textContent).toContain("Permission denied");
    await click(controls.querySelector("button"));
    expect(controls.textContent).toContain(t("settings.item.loginAgent.needsApproval"));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(controls.textContent).toContain(t("settings.item.loginAgent.registered"));
  });

  it("does not query the OS on other platforms", async () => {
    const loginAgent = vi.fn();
    const el = await render(fakeClient({ loginAgent }), "linux");
    expect(el.querySelector(row)).toBeNull();
    expect(loginAgent).not.toHaveBeenCalled();
  });
});
