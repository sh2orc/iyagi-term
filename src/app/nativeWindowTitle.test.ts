import { beforeEach, expect, it, vi } from "vitest";

const env = { tauri: true };
const setTitle = vi.fn<(title: string) => Promise<void>>();
vi.mock("../features/bridge/ipc", () => ({ isTauri: () => env.tauri }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTitle }) }));

const { syncNativeWindowTitle } = await import("./nativeWindowTitle");

/** 동적 import·약속이 다 풀릴 만큼 기다린다. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** 보낸 제목을 기록하고, 손으로 끝낼 때까지 걸려 있게 한다. */
function deferredSends(): Array<() => void> {
  const finish: Array<() => void> = [];
  setTitle.mockImplementation(() => new Promise<void>((resolve) => finish.push(resolve)));
  return finish;
}

beforeEach(() => {
  env.tauri = true;
  setTitle.mockReset();
});

it("브라우저 미리보기(Tauri 아님)에서는 아무것도 보내지 않는다 — document.title이 곧 탭 제목이다", async () => {
  env.tauri = false;
  syncNativeWindowTitle("zsh — IYAGI Terminal");
  await settle();
  expect(setTitle).not.toHaveBeenCalled();
});

it("네이티브 창 제목을 바꾸고, 보내는 동안 바뀐 제목은 마지막 것만 순서대로 보낸다", async () => {
  const finish = deferredSends();
  syncNativeWindowTitle("A");
  syncNativeWindowTitle("B");
  await vi.waitFor(() => expect(setTitle).toHaveBeenCalledTimes(1));
  // 첫 요청이 걸려 있는 동안 둘이 더 왔다 — 옛 제목(C)은 건너뛰고 D만 뒤따른다.
  syncNativeWindowTitle("C");
  syncNativeWindowTitle("D");
  // 앞 요청이 끝나기 전에는 다음 것을 보내지 않는다(IPC는 도착 순서를 지키지 않을 수 있다).
  await settle();
  expect(setTitle).toHaveBeenCalledTimes(1);
  finish[0]();
  await vi.waitFor(() => expect(setTitle).toHaveBeenCalledTimes(2));
  finish[1]();
  expect(setTitle.mock.calls.map(([title]) => title)).toEqual(["B", "D"]);
});

it("한 번 거절돼도(권한·창 닫힘) 그동안 바뀐 제목은 계속 보낸다", async () => {
  let reject: (error: Error) => void = () => undefined;
  setTitle.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; })).mockResolvedValue(undefined);
  syncNativeWindowTitle("first");
  await vi.waitFor(() => expect(setTitle).toHaveBeenCalledTimes(1));
  syncNativeWindowTitle("second");
  reject(new Error("not allowed"));
  await vi.waitFor(() => expect(setTitle).toHaveBeenLastCalledWith("second"));
});

it("새 제목이 없을 때 일시적인 전송 실패를 한 번 재시도한다", async () => {
  setTitle.mockRejectedValueOnce(new Error("temporary IPC failure")).mockResolvedValue(undefined);
  syncNativeWindowTitle("active terminal");
  await vi.waitFor(() => expect(setTitle).toHaveBeenCalledTimes(2));
  expect(setTitle.mock.calls.map(([title]) => title)).toEqual(["active terminal", "active terminal"]);
});

it("재시도 중 새 제목이 오면 재시도 완료 뒤 최신 제목을 보낸다", async () => {
  let finishRetry!: () => void;
  setTitle.mockRejectedValueOnce(new Error("temporary IPC failure"))
    .mockImplementationOnce(() => new Promise<void>((resolve) => { finishRetry = resolve; }))
    .mockResolvedValue(undefined);
  syncNativeWindowTitle("old terminal");
  await vi.waitFor(() => expect(setTitle).toHaveBeenCalledTimes(2));
  syncNativeWindowTitle("new terminal");
  expect(setTitle).toHaveBeenCalledTimes(2);
  finishRetry();
  await vi.waitFor(() => expect(setTitle).toHaveBeenLastCalledWith("new terminal"));
  expect(setTitle).toHaveBeenCalledTimes(3);
});

it.each([false, true])("전송 중 원래 화면으로 돌아오면 성공한 제목을 다시 보내지 않는다 (재시도: %s)", async retry => {
  if (retry) setTitle.mockRejectedValueOnce(new Error("temporary IPC failure"));
  let finish!: () => void;
  setTitle.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }))
    .mockResolvedValue(undefined);
  const attempts = retry ? 2 : 1;
  syncNativeWindowTitle("설정");
  await vi.waitFor(() => expect(setTitle).toHaveBeenCalledTimes(attempts));
  syncNativeWindowTitle("터미널");
  syncNativeWindowTitle("설정");
  finish();
  await settle();
  expect(setTitle).toHaveBeenCalledTimes(attempts);
});

it("계속 실패해도 재시도는 한 번으로 제한한다", async () => {
  setTitle.mockRejectedValue(new Error("unavailable"));
  syncNativeWindowTitle("active terminal");
  await vi.waitFor(() => expect(setTitle).toHaveBeenCalledTimes(2));
  await settle();
  expect(setTitle).toHaveBeenCalledTimes(2);
});
