import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { setMissionClient } from "./clientAccess";
import { applyConnection, useMissionConnectionStore } from "./missionConnection";
import { RunResult } from "./RunResult";
import { click, dispatch, fakeTask, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);

it.each(["연결 전", "연결 끊김", "조회 실패 후"] as const)("%s 원문은 연결 복구 후 활성 탭에서만 다시 읽는다", async mode => {
  const previous = useMissionConnectionStore.getState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const task = fakeTask("mission", "failed");
  const artifact = await uploadMockText(client, "diagnostic");
  const read = vi.spyOn(client, "artifactRead");
  if (mode === "연결 전") setMissionClient(null);
  if (mode === "연결 끊김") applyConnection("disconnected", 1);
  if (mode === "조회 실패 후") read.mockRejectedValueOnce(new Error("offline"));
  const result = (active: boolean) => <RunResult task={task} artifact={artifact} active={active} />;
  const ui = renderUi(result(true));
  try {
    click(ui.container.querySelector("button"));
    await flushAsync();
    if (mode === "조회 실패 후") {
      expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
      act(() => applyConnection("disconnected", 1));
    }
    const initialReads = mode === "조회 실패 후" ? 1 : 0;
    expect(read).toHaveBeenCalledTimes(initialReads);
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.board.runResultOffline"));
    const hidden = mode === "연결 끊김";
    if (hidden) ui.rerender(result(false));
    act(() => {
      setMissionClient(client);
      applyConnection("connected", 2);
    });
    await flushAsync();
    if (hidden) {
      expect(read).toHaveBeenCalledTimes(initialReads);
      ui.rerender(result(true));
      await flushAsync();
    }
    expect(read).toHaveBeenCalledTimes(initialReads + 1);
    expect(ui.container.querySelector('[role="region"]')?.textContent).toBe("diagnostic");
    act(() => applyConnection("disconnected", 2));
    expect(ui.container.querySelector('[role="region"]')?.textContent).toBe("diagnostic");
    expect(ui.container.querySelector('[role="status"]')).toBeNull();
  } finally {
    ui.unmount();
    useMissionConnectionStore.setState(previous);
    client.dispose();
  }
});

it.each(["늦은 원문", "첫 페이지", "조회 오류"] as const)("재연결된 원문 조회는 이전 연결의 %s를 기다리거나 재사용하지 않는다", async late => {
  const previous = useMissionConnectionStore.getState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const task = fakeTask("mission", "failed");
  const artifact = await uploadMockText(client, "new");
  applyConnection("connected", 1);
  let finish!: () => void;
  const read = vi.spyOn(client, "artifactRead").mockImplementationOnce(() =>
    new Promise((resolve, reject) => {
      finish = () => {
        if (late === "조회 오류") reject(new Error("offline"));
        else if (late === "첫 페이지") resolve({ data_b64: btoa("o"), next_offset: "1", complete: false });
        else resolve({ data_b64: btoa("old"), next_offset: "3", complete: true });
      };
    }));
  const ui = renderUi(<RunResult task={task} artifact={artifact} />);
  try {
    const toggle = ui.container.querySelector("button")!;
    const body = () => ui.container.querySelector('[role="region"]')?.textContent;
    click(toggle);
    expect(read).toHaveBeenCalledTimes(1);
    if (late !== "첫 페이지") act(() => applyConnection("disconnected", 1));
    act(() => applyConnection("connected", 2));
    await flushAsync();
    expect(body()).toBe("new");
    await act(async () => finish());
    expect(body()).toBe("new");
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    click(toggle);
    click(toggle);
    await flushAsync();
    expect(body()).toBe("new");
    expect(read.mock.calls.map(([params]) => params.offset)).toEqual(["0", "0"]);
  } finally {
    ui.unmount();
    useMissionConnectionStore.setState(previous);
    client.dispose();
  }
});

it.each(["원문", "조회 실패", "펼침 버튼"])("Escape로 %s에서 결과만 접고 다음 Escape는 상세 화면에 전달한다", async target => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const task = fakeTask("mission", "failed");
  const artifact = await uploadMockText(client, "diagnostic");
  const read = vi.spyOn(client, "artifactRead");
  if (target === "조회 실패") read.mockRejectedValueOnce(new Error("offline"));
  const closeDetail = vi.fn();
  const ui = renderUi(<main onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) closeDetail();
  }}><RunResult task={task} artifact={artifact} /></main>);
  try {
    const toggle = ui.container.querySelector("button")!;
    click(toggle);
    await flushAsync();
    const focused = target === "펼침 버튼" ? toggle :
      ui.container.querySelector<HTMLElement>(target === "원문" ? '[role="region"]' : '[role="alert"] button')!;
    focused.focus();
    pressKey(focused, "Escape", { isComposing: true });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    pressKey(focused, "Escape");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(ui.container.querySelector('[role="region"], [role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(toggle);
    dispatch(toggle, new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true, cancelable: true }));
    expect(closeDetail).not.toHaveBeenCalled();
    pressKey(toggle, "Escape");
    expect(closeDetail).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it.each(["전", "후"])("탭을 떠나기 %s에 발생한 조회 오류를 유지하고 직접 재시도할 때만 원문을 다시 읽는다", async timing => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const task = fakeTask("mission", "failed");
  const artifact = await uploadMockText(client, "diagnostic");
  let fail!: () => void;
  const read = vi.spyOn(client, "artifactRead").mockImplementationOnce(() =>
    new Promise((_, reject) => { fail = () => reject(new Error("offline")); }));
  const result = (active: boolean) => <RunResult task={task} artifact={artifact} active={active} />;
  const ui = renderUi(result(true));
  try {
    click(ui.container.querySelector("button"));
    const alert = () => ui.container.querySelector('[role="alert"]');
    expect(read).toHaveBeenCalledTimes(1);
    if (timing === "전") {
      await act(async () => fail());
      expect(alert()?.textContent).toContain(t("missions.board.runResultError"));
    }
    ui.rerender(result(false));
    if (timing === "후") await act(async () => fail());
    expect(alert()).toBeNull();
    ui.rerender(result(true));
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(1);
    expect(alert()?.textContent).toContain(t("missions.board.runResultError"));
    click(alert()!.querySelector("button"));
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(2);
    expect(alert()).toBeNull();
    expect(ui.container.querySelector('[role="region"]')?.textContent).toBe("diagnostic");
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it("숨겨진 탭에서 원문이 바뀌면 이전 조회 실패를 무시하고 복귀한 뒤 새 원문만 읽는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const task = fakeTask("mission", "failed");
  const first = await uploadMockText(client, "previous");
  const next = await uploadMockText(client, "replacement");
  let fail!: () => void;
  const read = vi.spyOn(client, "artifactRead").mockImplementationOnce(() =>
    new Promise((_, reject) => { fail = () => reject(new Error("offline")); }));
  const ui = renderUi(<RunResult task={task} artifact={first} />);
  try {
    click(ui.container.querySelector("button"));
    ui.rerender(<RunResult task={task} artifact={next} active={false} />);
    await act(async () => fail());
    expect(read).toHaveBeenCalledTimes(1);
    ui.rerender(<RunResult task={task} artifact={next} />);
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ artifact_id: next.id }));
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    expect(ui.container.querySelector('[role="region"]')?.textContent).toBe("replacement");
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it.each([
  { text: "", empty: true },
  { text: " \t\n", empty: true },
  { text: "  report\n", empty: false },
])("실행 결과 조회 실패 후 재시도하면 빈 결과와 원문을 구분한다 (%j)", async ({ text, empty }) => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const task = fakeTask("mission", "succeeded");
  const artifact = await uploadMockText(client, text);
  const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("offline"));
  const ui = renderUi(<RunResult task={task} artifact={artifact} />);
  try {
    const toggle = ui.container.querySelector("button")!;
    const loading = () => ui.container.querySelector('[role="status"]')?.textContent;
    click(toggle);
    expect(loading()).toBe(t("missions.result.candidateLoading"));
    await flushAsync();
    const alert = ui.container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(t("missions.board.runResultError"));
    const retry = alert.querySelector("button")!;
    expect(retry.getAttribute("aria-label")).toBe(`${t("missions.common.retry")} · ${task.title}`);
    click(retry);
    expect(loading()).toBe(t("missions.result.candidateLoading"));
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(2);
    expect(loading()).toBeUndefined();
    expect(ui.container.querySelector('[role="region"]')?.textContent).toBe(
      empty ? t("missions.board.runResultEmpty") : text,
    );
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it("보관 기간이 지난 실행 결과는 연결이 끊겨도 만료만 안내하고 일시 오류만 다시 읽는다", async () => {
  const previous = useMissionConnectionStore.getState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const task = fakeTask("mission", "succeeded");
  const artifact = await uploadMockText(client, "report");
  const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "busy", true))
    .mockRejectedValue(new RpcClientError("CONTENT_EXPIRED", "expired"));
  const ui = renderUi(<RunResult task={task} artifact={artifact} />);
  try {
    const toggle = ui.container.querySelector("button")!;
    click(toggle);
    await flushAsync();
    click(ui.container.querySelector('[role="alert"] button'));
    await flushAsync();
    const expired = () => {
      expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.error.code.contentExpired"));
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect([...ui.container.querySelectorAll("button")]).toEqual([toggle]);
    };
    expired();
    expect(document.activeElement).toBe(toggle);
    act(() => applyConnection("disconnected", 1));
    expired();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    ui.unmount();
    useMissionConnectionStore.setState(previous);
    client.dispose();
  }
});
