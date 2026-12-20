/**
 * 연동 패널 — 관측 게이트웨이·키 풀 카드(happy-dom, *.dom.test.tsx).
 *
 * 두 카드는 부모의 공유 `gateway.status` 폴 하나를 읽는다. "지원 안 함"은
 * 모르는 메서드 거절(METHOD_NOT_FOUND, 데몬의 `unknown method`)일 때만이고,
 * 다른 실패는 마지막 상태를 유지한 채 오류만 보인다. 정책을 바꾸면 데몬이 받아들인 뒤에만 선호에 저장한다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import { DEFAULT_PREFERENCES, usePreferences } from "../../store/preferences";
import { RpcClientError } from "../daemon/client";
import type { GatewayStatus } from "../../generated/GatewayStatus";
import type { GatewayPolicyParams } from "../../generated/GatewayPolicyParams";
import type { SessionController } from "../terminal/sessionController";
import * as autonomy from "../workloads/AutonomyToggle";
import { IntegrationPanel } from "./IntegrationPanel";

const pool = vi.hoisted(() => ({ list: vi.fn(), add: vi.fn(), remove: vi.fn() }));

vi.mock("../bridge/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bridge/ipc")>();
  // 다른 카드의 IPC는 조용히 실패시킨다 — 이 테스트는 게이트웨이·키 풀만 본다.
  return {
    ...actual,
    isTauri: () => true,
    tauriIpcAdapter: { invoke: async () => { throw new Error("no ipc in test"); } },
  };
});

vi.mock("../subscriptions/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../subscriptions/client")>();
  return { ...actual, listZaiKeyPool: pool.list, addZaiKeyPoolKey: pool.add, removeZaiKeyPoolKey: pool.remove };
});

let root: Root | null = null;
let container: HTMLElement | null = null;

function gatewayStatus(overrides: Partial<GatewayStatus> = {}): GatewayStatus {
  return {
    enabled: true,
    listening: true,
    port: 41234,
    blocked: false,
    totals: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, requests: 0, failures: 0 },
    sessions: [],
    pool: [],
    pool_strategy: "round_robin",
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

async function render(controller: Partial<SessionController>, props: { active?: boolean } = {}): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <ControllerContext.Provider value={controller as SessionController}>
        <IntegrationPanel {...props} />
      </ControllerContext.Provider>,
    );
  });
  await flush();
  return container as HTMLElement;
}

const card = (el: HTMLElement, id: string): HTMLElement =>
  el.querySelector<HTMLElement>(`[data-setting-id='${id}']`) as HTMLElement;

const buttonByText = (scope: HTMLElement, text: string): HTMLButtonElement | undefined =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === text);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  pool.list.mockResolvedValue([]);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  pool.list.mockReset();
  pool.add.mockReset();
  pool.remove.mockReset();
  usePreferences.setState({ ...DEFAULT_PREFERENCES });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("게이트웨이 카드", () => {
  it("관측 스위치의 설명은 적용 범위와 현재 표시되는 라우팅 안내·불일치 경고를 읽는다", async () => {
    usePreferences.setState({ gatewayObservability: true, claudeProvider: "anthropic" });
    const el = await render({ gatewayStatus: async () => gatewayStatus({ enabled: false, listening: false }) });
    const toggle = card(el, "gatewayObservability").querySelector<HTMLInputElement>('[role="switch"]')!;
    const descriptions = () => toggle.getAttribute("aria-describedby")?.split(" ")
      .map(id => document.getElementById(id)?.textContent);
    const description = t("settings.gateway.toggle.description");
    const warning = t("settings.gateway.policyMismatch");
    toggle.focus();
    expect(descriptions()).toEqual([description, t("settings.gateway.needsRouting"), warning]);
    act(() => usePreferences.setState({ claudeProvider: "zai-coding-plan" }));
    expect(descriptions()).toEqual([description, warning]);
    act(() => usePreferences.setState({ gatewayObservability: false }));
    expect(descriptions()).toEqual([description]);
    expect(document.activeElement).toBe(toggle);
  });

  it("세션 한 개의 요청 수만 갱신하면 다른 세션의 토큰 수는 다시 포맷하지 않는다", async () => {
    const { totals } = gatewayStatus();
    const sessions = Array.from({ length: 40 }, (_, i) => ({
      workload_id: `w-${i}`, session_id: `s-${i}`, model: null,
      started_epoch_ms: 0, last_seen_epoch_ms: 0,
      usage: { ...totals, input_tokens: 10000 + i },
    }));
    const gateway = card(await render({
      gatewayStatus: async () => gatewayStatus({ sessions: structuredClone(sessions) }),
    }), "gatewayObservability");
    const row = gateway.querySelector(".gateway-sessions li")!;
    const before = row.textContent;
    sessions[0].usage.requests = 7;
    const format = vi.spyOn(Number.prototype, "toLocaleString");
    await act(async () => { buttonByText(gateway, t("settings.gateway.refresh"))!.click(); });
    expect(row.textContent).not.toBe(before);
    expect(row.textContent).toContain("7");
    expect(format.mock.contexts.filter(value => Number(value) >= 10000).map(Number)).toEqual([10000]);
  });

  it("조회 오류만 바뀌면 기존 40행을 다시 계산하지 않고 복구 시 새 사용량을 표시한다", async () => {
    vi.useFakeTimers();
    try {
      const { totals } = gatewayStatus();
      let reads = 0;
      const sessions = Array.from({ length: 40 }, (_, i) => ({
        workload_id: `w-${i}`, session_id: `s-${i}`, model: null,
        started_epoch_ms: 0, last_seen_epoch_ms: 0,
        usage: { ...totals, get input_tokens() { reads++; return i; } },
      }));
      const read = vi.fn<SessionController["gatewayStatus"]>()
        .mockResolvedValueOnce(gatewayStatus({ sessions }))
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(gatewayStatus({ sessions: [
          { ...sessions[0], usage: { ...totals, input_tokens: 987 } },
        ] }));
      const gateway = card(await render({ gatewayStatus: read }), "gatewayObservability");
      const rows = () => gateway.querySelectorAll(".gateway-sessions li");
      expect(rows()).toHaveLength(40);
      expect(reads).toBe(40);
      reads = 0;
      const refresh = buttonByText(gateway, t("settings.gateway.refresh"))!;
      await act(async () => { refresh.click(); });
      expect(gateway.querySelector('[role="alert"]')?.textContent).toContain("offline");
      expect(rows()).toHaveLength(40);
      expect(reads).toBe(0);
      await act(async () => { refresh.click(); });
      expect(rows()).toHaveLength(1);
      expect(rows()[0].textContent).toContain("987");
    } finally {
      vi.useRealTimers();
    }
  });

  it("METHOD_NOT_FOUND는 '지원 안 함'으로 접는다", async () => {
    const el = await render({
      gatewayStatus: vi.fn(async () => {
        throw new RpcClientError("METHOD_NOT_FOUND" as never, "gateway.status");
      }),
    });
    expect(card(el, "gatewayObservability").textContent).toContain(t("settings.gateway.daemonUnsupported"));
    // 구 데몬이면 키 풀도 쓸 수 없다 — 안내 + 전략 잠금.
    expect(card(el, "apiKeyPool").textContent).toContain(t("settings.keyPool.gatewayOff"));
    expect(card(el, "apiKeyPool").querySelector("select")?.disabled).toBe(true);
  });

  it("데몬 디스패처의 'unknown method' 거절도 '지원 안 함'으로 접는다", async () => {
    const el = await render({
      gatewayStatus: vi.fn(async () => {
        throw new RpcClientError("INVALID_ARGUMENT", 'unknown method "gateway.status"');
      }),
    });
    expect(card(el, "gatewayObservability").textContent).toContain(t("settings.gateway.daemonUnsupported"));
  });

  it("일시적 실패는 지원 안 함이 아니라 '확인하는 중' + 오류 문구로 보인다", async () => {
    const el = await render({
      gatewayStatus: vi.fn(async () => {
        throw new RpcClientError("DAEMON_UNAVAILABLE", "timed out");
      }),
    });
    const gateway = card(el, "gatewayObservability");
    expect(gateway.textContent).not.toContain(t("settings.gateway.daemonUnsupported"));
    expect(gateway.textContent).toContain(t("settings.gateway.checking"));
    expect(gateway.textContent).not.toContain(t("settings.usage.desktopOnly"));
    expect(gateway.textContent).toContain("timed out");
    // 첫 키 목록 조회가 끝나면 "확인하는 중"에 머물지 않는다.
    expect(card(el, "apiKeyPool").textContent).toContain(t("settings.keyPool.empty"));
  });

  it("첫 연결 실패 직후 주기 조회를 기다리지 않고 게이트웨이 상태를 다시 읽는다", async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn<SessionController["gatewayStatus"]>()
        .mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "offline"))
        .mockResolvedValueOnce(gatewayStatus({ port: 43210 }));
      const gateway = card(await render({ gatewayStatus: read }), "gatewayObservability");
      expect(gateway.querySelector('[role="alert"]')?.textContent).toContain("offline");
      const retry = buttonByText(gateway, t("settings.gateway.refresh"));
      expect(retry).toBeDefined();
      expect(buttonByText(gateway, t("settings.gateway.block"))).toBeUndefined();
      retry!.focus();
      await act(async () => { retry!.click(); });
      expect(read).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(buttonByText(gateway, t("settings.gateway.refresh")));
      expect(gateway.querySelector('[role="alert"]')).toBeNull();
      expect(gateway.textContent).toContain(t("settings.gateway.status.listening", { port: 43210 }));
      expect(gateway.textContent).not.toContain(t("settings.gateway.checking"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("토큰·요청 수는 시스템이 아닌 앱 언어로 쓴다 — 독일어 시스템의 영어 화면에 1.234.567이 나왔다", async () => {
    useI18nStore.setState({ language: "en" });
    usePreferences.setState({ gatewayObservability: true });
    // 로캘을 주지 않은 호출은 시스템 기본(여기서는 독일어)을 따른다.
    const real = Number.prototype.toLocaleString;
    vi.spyOn(Number.prototype, "toLocaleString").mockImplementation(function (this: number, locales?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) {
      return real.call(this, locales ?? "de-DE", options);
    });
    const totals = { input_tokens: 1234567, output_tokens: 2048, cache_read_tokens: 0, cache_write_tokens: 0, requests: 1500, failures: 0 };
    const sessions = [{ workload_id: "w-1", model: "glm-4.6", usage: { ...totals } }] as unknown as GatewayStatus["sessions"];
    const el = await render({ gatewayStatus: vi.fn(async () => gatewayStatus({ totals, sessions })) });
    const text = card(el, "gatewayObservability").textContent ?? "";
    expect(text).toContain("1,234,567");
    expect(text).toContain("2,048");
    expect(text).not.toContain("1.234.567");
  });

  it("라우팅이 꺼져 있으면 차단 버튼을 잠그고 안내와 불일치 경고를 보인다", async () => {
    usePreferences.setState({ gatewayObservability: true });
    const el = await render({ gatewayStatus: vi.fn(async () => gatewayStatus({ enabled: false, listening: false })) });
    const gateway = card(el, "gatewayObservability");
    expect(buttonByText(gateway, t("settings.gateway.block"))?.disabled).toBe(true);
    expect(gateway.textContent).toContain(t("settings.gateway.blockNeedsGateway"));
    expect(gateway.textContent).toContain(t("settings.gateway.policyMismatch"));
    const strategy = card(el, "apiKeyPool").querySelector("select");
    expect(strategy?.disabled).toBe(true);
    expect(card(el, "apiKeyPool").textContent).toContain(t("settings.keyPool.gatewayOff"));
  });

  it("스위치는 데몬이 받아들인 뒤에만 선호를 바꾸고, 실패하면 그대로 둔다", async () => {
    let current = gatewayStatus({ enabled: false, listening: false });
    const gatewaySetPolicy = vi.fn(async (params: GatewayPolicyParams) => {
      if (params.enabled === true && gatewaySetPolicy.mock.calls.length === 1) throw new Error("boom");
      current = { ...current, enabled: params.enabled ?? current.enabled, listening: params.enabled ?? current.listening };
      return { enabled: current.enabled, blocked: current.blocked, pool_strategy: current.pool_strategy };
    });
    const el = await render({ gatewayStatus: vi.fn(async () => current), gatewaySetPolicy });
    const toggle = card(el, "gatewayObservability").querySelector<HTMLInputElement>("input[role='switch']")!;

    await act(async () => { toggle.click(); });
    await flush();
    expect(usePreferences.getState().gatewayObservability).toBe(false);
    expect(card(el, "gatewayObservability").textContent).toContain("boom");

    await act(async () => { toggle.click(); });
    await flush();
    expect(usePreferences.getState().gatewayObservability).toBe(true);
    expect(card(el, "gatewayObservability").textContent).not.toContain(t("settings.gateway.policyMismatch"));
    expect(card(el, "apiKeyPool").querySelector("select")?.disabled).toBe(false);
  });

  it("저장한 게이트웨이 사용 여부와 키 풀 전략을 재마운트 후 다시 불러온다", async () => {
    let status = gatewayStatus({ enabled: false, listening: false });
    const gatewaySetPolicy = vi.fn(async (params: GatewayPolicyParams) => {
      const enabled = params.enabled ?? status.enabled;
      status = { ...status, enabled, listening: enabled, pool_strategy: params.pool_strategy ?? status.pool_strategy };
      return { enabled, blocked: status.blocked, pool_strategy: status.pool_strategy };
    });
    const controller = { gatewayStatus: async () => status, gatewaySetPolicy };
    const toggle = (el: HTMLElement) => card(el, "gatewayObservability").querySelector<HTMLInputElement>('[role="switch"]')!;
    const strategy = (el: HTMLElement) => card(el, "apiKeyPool").querySelector("select")!;
    const el = await render(controller);
    await act(async () => toggle(el).click());
    await act(async () => {
      const select = strategy(el);
      select.value = "fill_first";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(gatewaySetPolicy).toHaveBeenCalledTimes(2);
    act(() => root?.unmount());
    root = null;
    el.remove();

    // 메모리에 남은 설정이나 데몬 상태만으로 복원 시험이 통과하지 않게 한다.
    const key = usePreferences.persist.getOptions().name!;
    const saved = localStorage.getItem(key)!;
    usePreferences.setState({ ...DEFAULT_PREFERENCES });
    localStorage.setItem(key, saved);
    await usePreferences.persist.rehydrate();
    expect(usePreferences.getState()).toMatchObject({ gatewayObservability: true, gatewayPoolStrategy: "fill_first" });

    const reopened = await render(controller);
    expect(toggle(reopened).checked).toBe(true);
    expect(strategy(reopened).value).toBe("fill_first");
    expect(strategy(reopened).disabled).toBe(false);
    expect(gatewaySetPolicy).toHaveBeenCalledTimes(2);
  });

  it("키 풀 전략 저장 실패 시 선택과 적용값을 구분하고 같은 전략을 다시 저장한다", async () => {
    usePreferences.setState({ gatewayObservability: true, gatewayPoolStrategy: "round_robin" });
    const gatewaySetPolicy = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ enabled: true, blocked: false, pool_strategy: "fill_first" });
    const el = await render({ gatewayStatus: async () => gatewayStatus(), gatewaySetPolicy });
    const panel = card(el, "apiKeyPool");
    const select = panel.querySelector("select")!;
    await act(async () => {
      select.value = "fill_first";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect.soft(select.value).toBe("fill_first");
    expect(usePreferences.getState().gatewayPoolStrategy).toBe("round_robin");
    const error = panel.querySelector('[role="alert"]')!;
    expect(error.textContent).toContain("offline");
    expect(error.textContent).toContain(t("settings.keyPool.strategy.roundRobin"));
    expect(select.getAttribute("aria-describedby")).toBe(error.id);
    expect(gatewaySetPolicy).toHaveBeenCalledOnce();
    await act(async () => buttonByText(panel, t("settings.keyPool.strategy.retry"))!.click());
    expect(gatewaySetPolicy).toHaveBeenCalledTimes(2);
    expect(gatewaySetPolicy.mock.calls[1]).toEqual([{ enabled: null, blocked: null, pool_strategy: "fill_first" }]);
    expect(usePreferences.getState().gatewayPoolStrategy).toBe("fill_first");
    expect(select.value).toBe("fill_first");
    expect(panel.querySelector('[role="alert"]')).toBeNull();
    expect(select.hasAttribute("aria-describedby")).toBe(false);
  });

  it("정책 변경 전에 나간 늦은 폴 응답은 새 상태를 덮어쓰지 않는다", async () => {
    usePreferences.setState({ gatewayObservability: true });
    let release: ((status: GatewayStatus) => void) | null = null;
    let calls = 0;
    const gatewayStatusFn = vi.fn(() => {
      calls += 1;
      // 두 번째 조회(전략 변경 전 폴 흉내)는 붙잡아 두었다가 옛 상태로 늦게 돌려준다.
      if (calls === 2) return new Promise<GatewayStatus>((resolve) => { release = resolve; });
      return Promise.resolve(gatewayStatus({ pool_strategy: calls >= 3 ? "fill_first" : "round_robin" }));
    });
    const gatewaySetPolicy = vi.fn(async (params: GatewayPolicyParams) => ({
      enabled: true,
      blocked: false,
      pool_strategy: params.pool_strategy ?? "round_robin",
    }));
    const el = await render({ gatewayStatus: gatewayStatusFn, gatewaySetPolicy });
    // 수동 새로고침으로 두 번째(붙잡힌) 조회를 띄운다.
    await act(async () => { buttonByText(card(el, "gatewayObservability"), t("settings.gateway.refresh"))?.click(); });
    const select = card(el, "apiKeyPool").querySelector("select")!;
    await act(async () => {
      select.value = "fill_first";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(usePreferences.getState().gatewayPoolStrategy).toBe("fill_first");
    // 옛 응답이 이제야 도착한다 — 차단 상태로 바꿔 덮어쓰기 여부를 드러낸다.
    await act(async () => { release?.(gatewayStatus({ blocked: true })); });
    await flush();
    expect(card(el, "gatewayObservability").textContent).not.toContain(t("settings.gateway.blocked"));
  });
});

describe("게이트웨이 상태 폴 — 숨은 창", () => {
  let hidden = false;

  beforeEach(() => {
    hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  });

  afterEach(() => {
    // 문서 원래의 hidden(프로토타입 getter)으로 되돌린다.
    delete (document as unknown as { hidden?: boolean }).hidden;
    vi.useRealTimers();
  });

  const setHidden = async (next: boolean): Promise<void> => {
    hidden = next;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
  };

  it("게이트웨이 상태를 2초마다 갱신해도 관련 없는 자동 승인 설정은 다시 렌더링하지 않는다", async () => {
    vi.useFakeTimers();
    const toggles = vi.spyOn(autonomy, "AutonomyToggle");
    let port = 41234;
    const read = vi.fn(async () => gatewayStatus({ port }));
    const el = await render({ gatewayStatus: read });
    expect(toggles).toHaveBeenCalled();
    toggles.mockClear();

    for (let tick = 0; tick < 3; tick++) {
      port++;
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(card(el, "gatewayObservability").textContent).toContain(
        t("settings.gateway.status.listening", { port }));
    }
    expect(read).toHaveBeenCalledTimes(4);
    expect(toggles).not.toHaveBeenCalled();
  });

  it("창이 숨은 동안은 2초 폴을 건너뛰고, 다시 보이는 순간 곧바로 한 번 읽는다", async () => {
    vi.useFakeTimers();
    const gatewayStatusFn = vi.fn(async () => gatewayStatus());
    await render({ gatewayStatus: gatewayStatusFn });
    expect(gatewayStatusFn).toHaveBeenCalledTimes(1); // 마운트 직후 한 번

    await act(async () => { vi.advanceTimersByTime(2000); });
    await flush();
    expect(gatewayStatusFn).toHaveBeenCalledTimes(2); // 보이는 동안은 2초마다

    await setHidden(true);
    await act(async () => { vi.advanceTimersByTime(20_000); });
    await flush();
    expect(gatewayStatusFn).toHaveBeenCalledTimes(2); // 숨은 동안은 데몬을 깨우지 않는다

    await setHidden(false);
    expect(gatewayStatusFn).toHaveBeenCalledTimes(3); // 돌아오자마자 한 번
    await act(async () => { vi.advanceTimersByTime(2000); });
    await flush();
    expect(gatewayStatusFn).toHaveBeenCalledTimes(4); // 그리고 다시 주기대로
  });

  it("숨은 채로 열리면 첫 조회도 미루고, 보일 때 읽는다", async () => {
    vi.useFakeTimers();
    hidden = true;
    const gatewayStatusFn = vi.fn(async () => gatewayStatus());
    await render({ gatewayStatus: gatewayStatusFn });
    await act(async () => { vi.advanceTimersByTime(6000); });
    await flush();
    expect(gatewayStatusFn).not.toHaveBeenCalled();

    await setHidden(false);
    expect(gatewayStatusFn).toHaveBeenCalledTimes(1);
  });
});

describe("게이트웨이 상태 폴 — 가려진 패널", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("패널이 가려져 있으면 2초 폴을 건너뛰고, 다시 보이면 곧바로 한 번 읽는다", async () => {
    const controller = { gatewayStatus: vi.fn(async () => gatewayStatus()) };
    await render(controller, { active: false });
    await act(async () => { vi.advanceTimersByTime(20_000); });
    await flush();
    expect(controller.gatewayStatus).not.toHaveBeenCalled();

    await act(async () => {
      root?.render(
        <ControllerContext.Provider value={controller as unknown as SessionController}>
          <IntegrationPanel active />
        </ControllerContext.Provider>,
      );
    });
    await flush();
    expect(controller.gatewayStatus).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(2000); });
    await flush();
    expect(controller.gatewayStatus).toHaveBeenCalledTimes(2);
  });
});

describe("키 풀 카드", () => {
  it("삭제 취소 시 키를 유지하고 저장 실패 후 재확인한 키만 삭제한다", async () => {
    const first = { id: "id-1", label: "개발용", created_epoch_ms: 1 };
    const second = { id: "id-2", label: "테스트용", created_epoch_ms: 2 };
    pool.list.mockResolvedValue([first, second]);
    pool.remove.mockRejectedValueOnce(new Error("credential_store_error")).mockResolvedValueOnce([first]);
    const panel = card(await render({ gatewayStatus: vi.fn(async () => gatewayStatus()) }), "apiKeyPool");
    const labels = () => Array.from(panel.querySelectorAll(".key-pool-list code"), el => el.textContent);
    const remove = () => panel.querySelectorAll<HTMLButtonElement>(".key-pool-remove")[1].click();
    const confirm = () => buttonByText(panel, t("settings.keyPool.confirmRemove"));
    await act(async () => remove());
    expect(pool.remove).not.toHaveBeenCalled();
    expect(panel.querySelector('[role="status"]')?.textContent).toContain(second.label);
    await act(async () => buttonByText(panel, t("settings.cancel"))!.click());
    expect(confirm()).toBeUndefined();
    expect(pool.remove).not.toHaveBeenCalled();
    expect(labels()).toEqual([first.label, second.label]);

    await act(async () => remove());
    await act(async () => confirm()!.click());
    expect(pool.remove.mock.calls).toEqual([[second.id]]);
    expect(labels()).toEqual([first.label, second.label]);
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain(t("settings.keyPool.error.store"));
    await act(async () => remove());
    await act(async () => confirm()!.click());
    expect(pool.remove.mock.calls).toEqual([[second.id], [second.id]]);
    expect(labels()).toEqual([first.label]);
    expect(panel.querySelector('[role="alert"]')).toBeNull();
  });

  it("키 32개의 상태를 별명 입력마다 다시 읽지 않고 새로고침 때 ID별로 갱신한다", async () => {
    const keys = Array.from({ length: 32 }, (_, i) => ({ id: `key-${i}`, label: `team-${i}`, created_epoch_ms: i }));
    pool.list.mockResolvedValue(keys);
    const usage = { state: "active" as const, failures: 0, cooldown_remaining_ms: null, last_used_epoch_ms: null };
    let reads = 0;
    const states = keys.map(({ id, label }, i) => ({
      get id() { reads++; return id; },
      ...usage, label, requests: i,
    })).reverse();
    const read = vi.fn<SessionController["gatewayStatus"]>()
      .mockResolvedValueOnce(gatewayStatus({ pool: states }))
      .mockResolvedValueOnce(gatewayStatus({ pool: [{ ...usage, id: keys[0].id, label: keys[0].label, requests: 987 }] }));
    const el = await render({ gatewayStatus: read });
    const panel = card(el, "apiKeyPool");
    const rows = () => panel.querySelectorAll(".key-pool-list li");
    expect(rows()).toHaveLength(32);
    expect(rows()[0].textContent).toContain(t("settings.keyPool.stateActive", { requests: 0 }));
    expect(reads).toBe(keys.length);
    const initialReads = reads;
    const label = panel.querySelector<HTMLInputElement>(".key-pool-label")!;
    for (const char of "production") {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(label, label.value + char);
        label.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(label.value).toBe("production");
    expect(reads - initialReads).toBe(0);
    await act(async () => buttonByText(card(el, "gatewayObservability"), t("settings.gateway.refresh"))!.click());
    expect(rows()[0].textContent).toContain(t("settings.keyPool.stateActive", { requests: 987 }));
    expect(rows()[1].textContent).toContain(t("settings.keyPool.stateUnknown"));
  });

  it("저장 후 재조회 실패를 빈 목록으로 표시하지 않고 키 원문 없이 별명을 다시 불러온다", async () => {
    const saved = [{ id: "id-1", label: "개발용", created_epoch_ms: 1 }];
    const secret = "fake-pool-key-1234";
    pool.add.mockResolvedValueOnce(saved);
    const controller = { gatewayStatus: vi.fn(async () => gatewayStatus()) };
    const panel = card(await render(controller), "apiKeyPool");
    const input = panel.querySelector<HTMLInputElement>("input[type=password]")!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      for (const [field, value] of [[panel.querySelector("input.key-pool-label")!, saved[0].label], [input, secret]] as const) {
        setter.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => buttonByText(panel, t("settings.keyPool.add"))!.click());
    expect(pool.add).toHaveBeenCalledWith(saved[0].label, secret);
    expect(input.value).toBe("");
    expect(panel.outerHTML).not.toContain(secret);

    act(() => root!.unmount());
    container!.remove();
    pool.list.mockRejectedValueOnce({ message: "credential_store_error" }).mockResolvedValueOnce(saved);
    const reopened = card(await render(controller), "apiKeyPool");
    expect(reopened.querySelector('[role="alert"]')?.textContent).toContain(t("settings.keyPool.error.store"));
    expect(reopened.textContent).not.toContain(t("settings.keyPool.empty"));
    await act(async () => buttonByText(reopened, t("settings.apiKey.retry"))!.click());
    expect(reopened.querySelector('[role="alert"]')).toBeNull();
    expect(reopened.querySelector(".key-pool-list")?.textContent).toContain(saved[0].label);
    expect(reopened.querySelector<HTMLInputElement>("input[type=password]")?.value).toBe("");
    expect(reopened.outerHTML).not.toContain(secret);
    expect(pool.add).toHaveBeenCalledTimes(1);
  });

  it("키 추가 실패 후 입력을 유지하고 Enter 반복 입력 없이 수정한 값으로 재시도한다", async () => {
    pool.add.mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "timed out"))
      .mockResolvedValueOnce([{ id: "id-1", label: "수정", created_epoch_ms: 1 }]);
    const el = await render({ gatewayStatus: vi.fn(async () => gatewayStatus()) });
    const panel = card(el, "apiKeyPool");
    const label = panel.querySelector<HTMLInputElement>("input.key-pool-label")!;
    const key = panel.querySelector<HTMLInputElement>("input[type=password]")!;
    const edit = (field: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const enter = (repeat: boolean) => act(async () => {
      key.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true }));
    });

    act(() => {
      edit(label, "처음");
      edit(key, "first-test-key");
    });
    key.focus();
    await enter(false);
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain("timed out");
    expect(label.value).toBe("처음");
    expect(key.value).toBe("first-test-key");
    expect(buttonByText(panel, t("settings.keyPool.add"))?.disabled).toBe(false);
    await enter(true);
    expect(pool.add).toHaveBeenCalledTimes(1);

    act(() => {
      edit(label, "수정");
      edit(key, "second-test-key");
    });
    await enter(false);
    expect(pool.add.mock.calls).toEqual([["처음", "first-test-key"], ["수정", "second-test-key"]]);
    expect(panel.querySelector('[role="alert"]')).toBeNull();
    expect(panel.querySelector(".key-pool-list")?.textContent).toContain("수정");
    expect(label.value).toBe("");
    expect(key.value).toBe("");
  });

  it("목록 응답과 별명 입력으로 다시 그려져도 키 목록을 한 번만 조회한다", async () => {
    const key = { id: "id-1", label: "개발용", created_epoch_ms: 1 };
    // 실제 IPC처럼 응답마다 새 배열을 반환하되, 결함이 있어도 테스트는 끝나게 한다.
    pool.list.mockResolvedValueOnce([key]).mockResolvedValueOnce([key]).mockResolvedValue([key]);
    const el = await render({ gatewayStatus: vi.fn(async () => gatewayStatus()) });
    const keyPool = card(el, "apiKeyPool");
    expect(keyPool.querySelector(".key-pool-list")?.textContent).toContain(key.label);
    const input = keyPool.querySelector<HTMLInputElement>("input.key-pool-label")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "새 별명");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(pool.list).toHaveBeenCalledTimes(1);

    await act(async () => { useI18nStore.getState().setLanguage("en"); });
    expect(keyPool.querySelector("h2")?.textContent).toBe(t("settings.item.apiKeyPool.label"));
    expect(keyPool.querySelector(".key-pool-list")?.textContent).toContain(key.label);
  });

  it("브리지 오류 코드는 안내 문구로, 그 밖의 문구는 원문으로 보인다", async () => {
    pool.add.mockRejectedValueOnce({ code: "INVALID_ARGUMENT", message: "key_pool_full" });
    const el = await render({ gatewayStatus: vi.fn(async () => gatewayStatus()) });
    const keyPool = card(el, "apiKeyPool");
    const keyField = keyPool.querySelector<HTMLInputElement>("input[type='password']")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(keyField, "abcdefgh-1234");
      keyField.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { buttonByText(keyPool, t("settings.keyPool.add"))?.click(); });
    await flush();
    expect(keyPool.textContent).toContain(t("settings.keyPool.error.full"));
    expect(keyPool.textContent).not.toContain("key_pool_full");
  });

  it.each([
    ["영문", "a".repeat(65), "a".repeat(64)],
    ["한글", "가".repeat(22), "가".repeat(21)],
  ])("%s 별명이 64바이트를 넘으면 자르지 않고 수정을 안내한다", async (_, long, valid) => {
    const el = await render({ gatewayStatus: vi.fn(async () => gatewayStatus()) });
    const keyPool = card(el, "apiKeyPool");
    const labelField = keyPool.querySelector<HTMLInputElement>("input.key-pool-label")!;
    const keyField = keyPool.querySelector<HTMLInputElement>("input[type='password']")!;
    expect(labelField.hasAttribute("maxlength")).toBe(false);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(keyField, "abcdefgh-1234");
      keyField.dispatchEvent(new Event("input", { bubbles: true }));
      setter.call(labelField, long);
      labelField.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(buttonByText(keyPool, t("settings.keyPool.add"))?.disabled).toBe(true);
    expect(labelField.value).toBe(long);
    act(() => { keyField.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(pool.add).not.toHaveBeenCalled();
    expect(labelField.getAttribute("aria-invalid")).toBe("true");
    const errorId = labelField.getAttribute("aria-describedby");
    expect(errorId).toBeTruthy();
    const error = document.getElementById(errorId!);
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toBe(t("settings.keyPool.labelTooLong", { max: 64 }));
    labelField.focus();
    await act(async () => {
      setter.call(labelField, valid);
      labelField.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.activeElement).toBe(labelField);
    expect(labelField.getAttribute("aria-invalid")).toBe("false");
    expect(labelField.hasAttribute("aria-describedby")).toBe(false);
    expect(error?.isConnected).toBe(false);
    expect(buttonByText(keyPool, t("settings.keyPool.add"))?.disabled).toBe(false);
    pool.add.mockResolvedValueOnce([]);
    await act(async () => buttonByText(keyPool, t("settings.keyPool.add"))!.click());
    expect(pool.add).toHaveBeenCalledWith(valid, "abcdefgh-1234");
  });
});
