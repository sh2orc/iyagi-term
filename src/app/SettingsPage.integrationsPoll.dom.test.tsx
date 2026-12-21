/**
 * 설정 화면 배선 회귀 시험 — 연동 패널은 처음 방문한 뒤 숨겨지기만 한다(패널 상태 유지).
 * 그래서 다른 그룹으로 옮기면 게이트웨이 2초 폴링이 멈춰야 하고, 돌아오면 곧바로 한 번 읽어야 한다.
 * `IntegrationPanelGateway.dom.test.tsx`는 패널이 `active`를 존중하는지만 본다 — 여기서는
 * 설정 화면이 그룹에 맞춰 `active`를 넘기는지(즉 실제 고쳐진 경로)를 고정한다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import type { SettingsGroupId } from "../features/settings/schema";
import type { GatewayStatus } from "../generated/GatewayStatus";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { SettingsPage } from "./SettingsPage";
import { ControllerContext } from "./controllerContext";
import type { SessionController } from "../features/terminal/sessionController";

const GATEWAY_POLL_MS = 2000;

// 게이트웨이 카드는 데스크톱에서만 그린다 — IPC는 시험에서 전부 실패시킨다.
vi.mock("../features/bridge/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../features/bridge/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    tauriIpcAdapter: { invoke: async () => { throw new Error("no ipc in test"); } },
  };
});

vi.mock("../features/subscriptions/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../features/subscriptions/client")>();
  return { ...actual, listZaiKeyPool: async () => [], addZaiKeyPoolKey: async () => [], removeZaiKeyPoolKey: async () => [] };
});

let container: HTMLElement;
let root: Root;
let client: MockDaemonClient;
const initialGroup = useWorkbenchStore.getState().settingsGroup;

function gatewayStatus(): GatewayStatus {
  return {
    enabled: true,
    listening: true,
    port: 41234,
    blocked: false,
    totals: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, requests: 0, failures: 0 },
    sessions: [],
    pool: [],
    pool_strategy: "round_robin",
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

async function mount(group: SettingsGroupId, controller: SessionController): Promise<void> {
  useWorkbenchStore.setState({ settingsGroup: group });
  await act(async () => root.render(
    <ControllerContext.Provider value={controller}>
      <SettingsPage client={client} platform="darwin" />
    </ControllerContext.Provider>,
  ));
  // 연동 패널은 처음 방문할 때 지연 임포트로 마운트된다.
  await act(async () => { await vi.dynamicImportSettled(); });
  await flush();
}

async function openGroup(group: SettingsGroupId): Promise<void> {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".settings-nav > button")]
    .find((item) => item.querySelector("span")?.textContent === t(`settings.${group}`));
  expect(button).toBeDefined();
  await act(async () => { button!.click(); });
  await flush();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new MockDaemonClient({ resourceIntervalMs: 0 });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.dispose();
  useWorkbenchStore.setState({ settingsGroup: initialGroup, page: "terminal", modal: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("다른 설정 그룹으로 옮기면 연동 패널의 게이트웨이 폴링이 멈추고, 돌아오면 곧바로 한 번 읽는다", async () => {
  const read = vi.fn(async () => gatewayStatus());
  const controller = { gatewayStatus: read } as unknown as SessionController;
  const started = vi.spyOn(window, "setInterval");
  const stopped = vi.spyOn(window, "clearInterval");
  const pollTimers = () => started.mock.results
    .map((result, index) => (started.mock.calls[index]?.[1] === GATEWAY_POLL_MS ? result.value : null))
    .filter((id): id is ReturnType<typeof setInterval> => id !== null);

  await mount("integrations", controller);
  expect(read).toHaveBeenCalledTimes(1); // 처음 방문한 순간 한 번
  expect(pollTimers()).toHaveLength(1);

  await openGroup("general");
  expect(stopped).toHaveBeenCalledWith(pollTimers()[0]); // 가려진 패널의 폴링은 멈춘다
  expect(read).toHaveBeenCalledTimes(1); // 옮기는 순간에는 새로 읽지 않는다

  await openGroup("integrations");
  expect(read).toHaveBeenCalledTimes(2); // 돌아오자마자 한 번
  expect(pollTimers()).toHaveLength(2); // 그리고 다시 주기대로
});
