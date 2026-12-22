import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import type { DaemonClient, RemoteDevice } from "../daemon/client";
import { InputHistory, inputSize } from "./InputHistory";

let root: Root;
let host: HTMLElement;
const language = useI18nStore.getState().language;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  useI18nStore.setState({ language });
});

const minute = 1_700_000_640_000;
const result = {
  sources: [
    { origin: "local" as const, inputs: 12, bytes: 1536, first_minute_ms: minute, last_minute_ms: minute + 60_000 },
    { origin: "remote" as const, device_id: "phone-key-abcdef", inputs: 3, bytes: 900, first_minute_ms: minute, last_minute_ms: minute },
    // A device that was revoked since: its id is no longer in the paired list.
    { origin: "remote" as const, device_id: "gone-key-abcdefgh", inputs: 1, bytes: 5, first_minute_ms: minute, last_minute_ms: minute },
  ],
};
const devices: RemoteDevice[] = [
  { device_id: "phone-key-abcdef", name: "내 폰", paired_at_ms: 0, last_seen_ms: 0 },
];

it("출처별 입력량을 보여 주고, 짝지은 기기는 이름으로, 없는 기기는 표시 이름으로 적는다", async () => {
  const client = { remoteInputSources: vi.fn(async () => result) } as unknown as DaemonClient;
  await act(async () => { root.render(<InputHistory client={client} devices={devices} />); });

  const rows = [...host.querySelectorAll("li")];
  expect(rows).toHaveLength(3);
  expect(rows[0].textContent).toContain(t("hosts.inputHistoryLocal"));
  expect(rows[0].textContent).toContain(t("hosts.inputHistoryAmount", { inputs: "12", bytes: "1.5 KiB" }));
  expect(rows[1].textContent).toContain("내 폰");
  expect(rows[1].textContent).toContain("phone-k");
  expect(rows[2].textContent).toContain(t("hosts.inputHistoryDevice"));
  // The whole device id is a tooltip, not text: the row stays short.
  expect(host.textContent).not.toContain("gone-key-abcdefgh");
  expect(rows[2].getAttribute("title")).toBe("gone-key-abcdefgh");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain(t("hosts.inputHistoryEmpty"));
});

it("기록이 없으면 그렇게 말하고, 읽지 못하면 알리고, 이 기록이 없는 오래된 데몬에서는 아무것도 그리지 않는다", async () => {
  const empty = { remoteInputSources: async () => ({ sources: [] }) } as unknown as DaemonClient;
  await act(async () => { root.render(<InputHistory client={empty} devices={undefined} />); });
  expect(host.textContent).toContain(t("hosts.inputHistoryEmpty"));
  expect(host.querySelectorAll("li")).toHaveLength(0);

  const failing = {
    remoteInputSources: async () => { throw new Error("offline"); },
  } as unknown as DaemonClient;
  await act(async () => { root.render(<InputHistory client={failing} devices={undefined} />); });
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.inputHistoryFailed"));
  expect(host.textContent).not.toContain(t("hosts.inputHistoryEmpty"));

  await act(async () => { root.render(<InputHistory client={{} as DaemonClient} devices={undefined} />); });
  expect(host.textContent).toBe("");
});

it("응답이 오기 전에는 읽는 중이라고 말한다", () => {
  const pending = { remoteInputSources: () => new Promise(() => {}) } as unknown as DaemonClient;
  act(() => { root.render(<InputHistory client={pending} devices={undefined} />); });
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("hosts.loading"));
});

it("기기 목록이 다시 읽히면(새로고침) 기록도 다시 읽는다", async () => {
  const remoteInputSources = vi.fn(async () => result);
  const client = { remoteInputSources } as unknown as DaemonClient;
  await act(async () => { root.render(<InputHistory client={client} devices={devices} />); });
  expect(remoteInputSources).toHaveBeenCalledTimes(1);
  await act(async () => { root.render(<InputHistory client={client} devices={[...devices]} />); });
  expect(remoteInputSources).toHaveBeenCalledTimes(2);
});

it("바이트는 단위를 골라 소수점 한 자리까지", () => {
  expect(inputSize(36)).toBe("36 B");
  expect(inputSize(1536)).toBe("1.5 KiB");
  expect(inputSize(5 * 1024 * 1024)).toBe("5.0 MiB");
});
