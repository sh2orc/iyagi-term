import { afterEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  tauri: false,
  invoke: vi.fn<(command: string) => Promise<unknown>>(),
}));

vi.mock("../bridge/ipc", () => ({
  isTauri: () => bridge.tauri,
  tauriIpcAdapter: { invoke: (command: string) => bridge.invoke(command), channel: () => ({}) },
}));

import { translate, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import {
  createOutdatedDaemonNotice,
  noticeOutdatedDaemon,
  outdatedDaemonNoticeText,
  resetOutdatedDaemonNoticeForTests,
} from "./outdatedDaemonNotice";
import { publishTransportStatus, resetTransportFeedForTests } from "./transportFeed";

type Status = { controlAlive: boolean; daemonOutdated: boolean };

const connected = (daemonOutdated: boolean): Status => ({ controlAlive: true, daemonOutdated });
const NOT_RUNNING: Status = { controlAlive: false, daemonOutdated: true };

/** 상태 읽기 → 판정 → 안내가 마이크로태스크로 이어지므로 그 사슬이 끝날 때까지 기다린다. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

afterEach(() => {
  // 토스트의 타이머는 다른 안내로 교체될 때 폐기된다.
  useWorkbenchStore.setState({ toast: null });
  useI18nStore.getState().setLanguage(null);
  resetOutdatedDaemonNoticeForTests();
  resetTransportFeedForTests();
  bridge.invoke.mockReset();
  bridge.tauri = false;
});

describe("createOutdatedDaemonNotice", () => {
  it("앱보다 오래된 데몬이라는 답을 처음 얻었을 때 한 번만 알린다", async () => {
    const deps = { read: vi.fn(async (): Promise<Status | null> => connected(true)), notify: vi.fn() };
    const notice = createOutdatedDaemonNotice(deps);
    await notice.check();
    await notice.check();
    await notice.check();
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(deps.notify).toHaveBeenCalledTimes(1);
    expect(notice.isSettled()).toBe(true);
  });

  it("최신 데몬이면 알리지 않고 끝난다", async () => {
    const deps = { read: vi.fn(async (): Promise<Status | null> => connected(false)), notify: vi.fn() };
    const notice = createOutdatedDaemonNotice(deps);
    await notice.check();
    await notice.check();
    expect(deps.notify).not.toHaveBeenCalled();
    expect(deps.read).toHaveBeenCalledTimes(1);
  });

  it("아직 연결이 아니면 판정을 미루고 다음 관찰에서 다시 읽는다", async () => {
    const deps = {
      read: vi.fn<() => Promise<Status | null>>()
        .mockResolvedValueOnce(NOT_RUNNING)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(connected(true)),
      notify: vi.fn(),
    };
    const notice = createOutdatedDaemonNotice(deps);
    await notice.check();
    expect(notice.isSettled()).toBe(false);
    await notice.check();
    expect(deps.notify).not.toHaveBeenCalled();
    await notice.check();
    expect(deps.read).toHaveBeenCalledTimes(3);
    expect(deps.notify).toHaveBeenCalledTimes(1);
  });

  it("읽기가 실패하면 아직 모르는 것으로 두고 다시 읽는다", async () => {
    const deps = {
      read: vi.fn<() => Promise<Status | null>>()
        .mockRejectedValueOnce(new Error("ipc unavailable"))
        .mockResolvedValueOnce(connected(true)),
      notify: vi.fn(),
    };
    const notice = createOutdatedDaemonNotice(deps);
    await notice.check();
    expect(notice.isSettled()).toBe(false);
    expect(deps.notify).not.toHaveBeenCalled();
    await notice.check();
    expect(deps.notify).toHaveBeenCalledTimes(1);
  });

  it("읽기가 진행 중일 때 겹쳐 불려도 한 번만 읽고 모든 호출이 같이 끝난다", async () => {
    let finish!: (status: Status | null) => void;
    const deps = {
      read: vi.fn(() => new Promise<Status | null>((resolve) => { finish = resolve; })),
      notify: vi.fn(),
    };
    const notice = createOutdatedDaemonNotice(deps);
    const first = notice.check();
    const second = notice.check();
    expect(deps.read).toHaveBeenCalledTimes(1);
    finish(connected(true));
    await Promise.all([first, second]);
    expect(deps.notify).toHaveBeenCalledTimes(1);
    await notice.check();
    expect(deps.read).toHaveBeenCalledTimes(1);
  });
});

describe("연결 관찰 → 옛 데몬 안내", () => {
  it("연결됐다고 관찰되면 안내를 띄우고, 뒤의 관찰에서는 다시 읽지 않는다", async () => {
    bridge.tauri = true;
    bridge.invoke.mockResolvedValue({ control_alive: true, daemon_outdated: true });
    publishTransportStatus({ connected: true, generation: 1 });
    await settle();
    expect(bridge.invoke).toHaveBeenCalledOnce();
    expect(bridge.invoke).toHaveBeenCalledWith("bridge_connection_status");
    expect(useWorkbenchStore.getState().toast).toBe(outdatedDaemonNoticeText());
    publishTransportStatus({ connected: true, generation: 1 });
    await settle();
    expect(bridge.invoke).toHaveBeenCalledOnce();
  });

  it("연결되지 않은 관찰에서는 읽지 않는다", () => {
    bridge.tauri = true;
    publishTransportStatus({ connected: false, generation: null });
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it("연결이 아닌 답 뒤에 이어진 관찰에서 다시 읽어 안내한다", async () => {
    bridge.tauri = true;
    bridge.invoke
      .mockResolvedValueOnce({ control_alive: false, daemon_outdated: false })
      .mockResolvedValueOnce({ control_alive: true, daemon_outdated: true });
    publishTransportStatus({ connected: true, generation: 1 });
    await settle();
    expect(useWorkbenchStore.getState().toast).toBeNull();
    publishTransportStatus({ connected: true, generation: 2 });
    await settle();
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    expect(useWorkbenchStore.getState().toast).toBe(outdatedDaemonNoticeText());
  });

  it("최신 데몬이면 아무것도 띄우지 않는다", async () => {
    bridge.tauri = true;
    bridge.invoke.mockResolvedValue({ control_alive: true, daemon_outdated: false });
    publishTransportStatus({ connected: true, generation: 1 });
    await settle();
    expect(bridge.invoke).toHaveBeenCalledOnce();
    expect(useWorkbenchStore.getState().toast).toBeNull();
  });

  it("Tauri 밖(브라우저 미리 보기·node 시험)에서는 읽지도 않는다", async () => {
    bridge.tauri = false;
    bridge.invoke.mockResolvedValue({ control_alive: true, daemon_outdated: true });
    publishTransportStatus({ connected: true, generation: 1 });
    noticeOutdatedDaemon();
    await settle();
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().toast).toBeNull();
  });
});

describe("옛 데몬 안내문", () => {
  it.each(["ko", "en"] as const)("%s: 자동 입력 화면의 안내에 재시작 위치를 더하고, 빠진 키는 글자로 새지 않는다", (lang) => {
    useI18nStore.getState().setLanguage(lang);
    const text = outdatedDaemonNoticeText();
    expect(text).toBe(`${translate(lang, "automation.daemonOutdated")} (${translate(lang, "automation.openDaemonSettings")})`);
    // 사전에 없는 키는 그 이름 그대로 돌아온다 — 시작 사전에 든 문구만 쓴다.
    expect(text).not.toMatch(/automation\.[A-Za-z]+\.[A-Za-z]+/);
    expect(text).toContain(lang === "ko" ? "설정 › 일반" : "Settings › General");
    expect(text).toContain(lang === "ko" ? "종료" : "ends open terminals");
  });
});
