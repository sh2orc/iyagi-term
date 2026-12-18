import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsPage } from "../../app/SettingsPage";
import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import * as ipc from "../bridge/ipc";
import { MockDaemonClient } from "../daemon/mockClient";
import { ShellProfilesCard } from "./ShellProfilesCard";
import * as profiles from "./shellProfiles";

function preview(target: "pwsh" | "powershell"): profiles.ShellProfilesStatus {
  const folder = target === "pwsh" ? "PowerShell" : "WindowsPowerShell";
  return {
    target, availableTargets: ["pwsh", "powershell"], supported: true, reason: null,
    shell: target, rcPath: `C:/Documents/${folder}/profile.ps1`, rcExists: true,
    installed: true, upToDate: true, scriptPath: "C:/Iyagi/profile.ps1", scriptExists: true,
    daemonBinary: "C:/Iyagi/iyagi-termd.exe", proposedBlock: null, scriptPreview: "",
    conflicts: [], overriding: false, mainModel: "glm-5.3[1m]", minimaxModel: "MiniMax-M4[1m]",
  };
}

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(ipc, "isTauri").mockReturnValue(true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function button(key: string) {
  return [...host.querySelectorAll("button")].find(item => item.textContent === t(key));
}

it("설정 검색 중에는 셸 명령 충돌 줄을 다시 그리지 않고 새 조회 결과는 반영한다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState().settingsGroup;
  const status = preview("pwsh");
  let reads = 0;
  // PowerShell 프로필 검사에서 반환하는 최대 충돌 수.
  status.conflicts = Array.from({ length: 32 }, (_, index) => ({
    file: status.rcPath, line: index + 1, name: "ccd", replaceable: true,
    get text() { reads++; return "function ccd {}"; },
  }));
  const load = vi.spyOn(profiles, "getShellProfilesStatus")
    .mockResolvedValueOnce(status).mockResolvedValue(preview("pwsh"));
  try {
    useWorkbenchStore.setState({ settingsGroup: "profiles" });
    await act(async () => root.render(<SettingsPage client={client} platform="windows" />));
    expect(host.querySelectorAll(".shell-profiles-conflicts li")).toHaveLength(32);
    const input = host.querySelector<HTMLInputElement>(".settings-search")!;
    reads = 0;
    for (const query of ["c", "cc", "ccd", "cc", "c", ""]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(load).toHaveBeenCalledTimes(1);
    expect(reads).toBe(0);
    await act(async () => button("settings.shellProfiles.refresh")!.click());
    expect(load).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".shell-profiles-conflicts")).toBeNull();
  } finally {
    act(() => root.render(null));
    useWorkbenchStore.setState({ settingsGroup: previous });
    client.dispose();
  }
});

it("zsh 명령 재적용 실패 후 다시 확인하고 성공하면 공백과 작은따옴표가 있는 경로를 인용한다", async () => {
  const status: profiles.ShellProfilesStatus = {
    ...preview("pwsh"), target: "zsh", availableTargets: ["zsh"], shell: "zsh",
    rcPath: "/Users/Lee's Mac/.zshrc", scriptPath: "/opt/iyagi/iyagi.zsh",
    daemonBinary: "/opt/iyagi/iyagi-termd", upToDate: false,
  };
  vi.spyOn(profiles, "getShellProfilesStatus").mockResolvedValue(status);
  const apply = vi.spyOn(profiles, "applyShellProfiles")
    .mockRejectedValueOnce(new Error("write failed"))
    .mockResolvedValueOnce({ ...status, upToDate: true });
  await act(async () => root.render(<ShellProfilesCard />));
  await act(async () => button("settings.shellProfiles.reapply")!.click());
  expect(host.querySelector("[role=alert]")?.textContent).toContain("write failed");
  await act(async () => button("settings.shellProfiles.refresh")!.click());
  await act(async () => button("settings.shellProfiles.reapply")!.click());
  expect(apply).toHaveBeenCalledTimes(2);
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(host.textContent).toContain("source '/Users/Lee'\\''s Mac/.zshrc'");
});

it.each(["pwsh", "powershell"] as const)("%s 설치 블록 아래에 충돌이 생기면 실제 PowerShell 교체 구문을 미리 보여 준다", async target => {
  const status = preview(target);
  status.scriptPath = "C:\\Users\\Lee's PC\\Iyagi\\profile.ps1";
  status.conflicts = [{ file: status.rcPath, line: 20, name: "ccd", text: "function ccd {}", replaceable: true }];
  vi.spyOn(profiles, "getShellProfilesStatus").mockResolvedValue(status);
  await act(async () => root.render(<ShellProfilesCard />));

  const quoted = "'C:\\Users\\Lee''s PC\\Iyagi\\profile.ps1'";
  const expected = `if (Test-Path -LiteralPath ${quoted} -PathType Leaf) { . ${quoted} }`;
  expect(button("settings.shellProfiles.replace")?.disabled).toBe(false);
  expect(host.querySelector(".hooks-diff")?.textContent).toContain(`+ ${expected}`);
  expect(profiles.manualSnippet(status)).toContain(expected);
});

it("셸 파일 쓰기 실패로 재적용 단추가 사라지면 다시 확인으로 이동하고 같은 설정을 재시도한다", async () => {
  const status = { ...preview("pwsh"), upToDate: false };
  vi.spyOn(profiles, "getShellProfilesStatus").mockResolvedValue(status);
  let fail!: (error: Error) => void;
  const apply = vi.spyOn(profiles, "applyShellProfiles")
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockResolvedValueOnce({ ...status, upToDate: true });
  await act(async () => root.render(<ShellProfilesCard />));
  const reapply = button("settings.shellProfiles.reapply")!;
  reapply.focus();
  await act(async () => reapply.click());
  await act(async () => fail(new Error("Permission denied")));
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Permission denied");
  expect(reapply.isConnected).toBe(false);
  const refresh = button("settings.shellProfiles.refresh")!;
  expect(document.activeElement).toBe(refresh);
  await act(async () => refresh.click());
  expect(apply).toHaveBeenCalledOnce();
  await act(async () => button("settings.shellProfiles.reapply")!.click());
  expect(apply).toHaveBeenCalledTimes(2);
  expect(apply.mock.calls[1]).toEqual(apply.mock.calls[0]);
  expect(host.querySelector("[role=alert]")).toBeNull();
});

it("대상 조회 실패 후에는 이전 미리보기로 제거할 수 없고, 다시 조회한 대상만 제거한다", async () => {
  const first = preview("pwsh");
  const second = preview("powershell");
  const read = vi.spyOn(profiles, "getShellProfilesStatus")
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error("profile unavailable"))
    .mockResolvedValue(second);
  const remove = vi.spyOn(profiles, "removeShellProfiles").mockResolvedValue({ ...second, installed: false });
  await act(async () => root.render(<ShellProfilesCard />));
  expect(host.textContent).toContain(first.rcPath);

  const target = host.querySelector("select")!;
  await act(async () => {
    target.value = "powershell";
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector("[role=alert]")?.textContent).toContain("profile unavailable");
  await act(async () => button("settings.shellProfiles.remove")?.click());
  expect(remove).not.toHaveBeenCalled();
  expect(target.value).toBe("powershell");
  expect(host.textContent).not.toContain(first.rcPath);

  await act(async () => button("settings.shellProfiles.refresh")!.click());
  expect(read).toHaveBeenLastCalledWith(second.mainModel, second.target, second.minimaxModel);
  expect(host.textContent).toContain(second.rcPath);
  await act(async () => button("settings.shellProfiles.remove")!.click());
  expect(remove).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith(second.mainModel, second.target, second.minimaxModel);
});

it("첫 조회에 실패해도 다시 확인할 수 있고 늦게 도착한 이전 모델의 응답은 무시한다", async () => {
  const first = preview("pwsh");
  const next = { ...first, mainModel: "glm-5.4[1m]", rcPath: "C:/new/profile.ps1" };
  let finishOldRead!: (status: profiles.ShellProfilesStatus) => void;
  const oldRead = new Promise<profiles.ShellProfilesStatus>(resolve => { finishOldRead = resolve; });
  const read = vi.spyOn(profiles, "getShellProfilesStatus")
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(oldRead)
    .mockResolvedValue(next);
  const originalModel = usePreferences.getState().zaiMainModel;
  try {
    await act(async () => root.render(<ShellProfilesCard />));
    expect(host.querySelector("[role=alert]")?.textContent).toContain("offline");
    await act(async () => button("settings.shellProfiles.refresh")!.click());
    expect(read).toHaveBeenCalledTimes(2);

    await act(async () => usePreferences.getState().setZaiMainModel(next.mainModel));
    expect(read).toHaveBeenLastCalledWith(next.mainModel, undefined, next.minimaxModel);
    expect(host.textContent).toContain(next.rcPath);
    await act(async () => finishOldRead(first));
    expect(host.textContent).toContain(next.rcPath);
    expect(host.textContent).not.toContain(first.rcPath);
  } finally {
    await act(async () => usePreferences.getState().setZaiMainModel(originalModel));
  }
});

it("새로 고침하는 동안 지금 내용을 남겨 두고 단추만 잠그며, 다시 읽기에 실패하면 이전 미리보기를 지운다", async () => {
  const first = preview("pwsh");
  const fresh = { ...first, rcPath: "C:/fresh/profile.ps1" };
  let finish!: (status: profiles.ShellProfilesStatus) => void;
  vi.spyOn(profiles, "getShellProfilesStatus")
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("offline"));
  await act(async () => root.render(<ShellProfilesCard />));

  await act(async () => button("settings.shellProfiles.refresh")!.click());
  // 카드가 "확인 중" 한 줄로 접히지 않는다 — 내용은 남고 고치는 단추만 잠긴다.
  expect(host.textContent).toContain(first.rcPath);
  expect(host.textContent).toContain(t("settings.shellProfiles.busy"));
  expect(button("settings.shellProfiles.remove")!.disabled).toBe(true);

  await act(async () => finish(fresh));
  expect(host.textContent).toContain(fresh.rcPath);
  expect(button("settings.shellProfiles.remove")!.disabled).toBe(false);

  await act(async () => button("settings.shellProfiles.refresh")!.click());
  expect(host.querySelector("[role=alert]")?.textContent).toContain("offline");
  expect(host.textContent).not.toContain(fresh.rcPath);
  expect(button("settings.shellProfiles.remove")).toBeUndefined();
});

it("다시 확인·대상 선택이 끝나면 그 컨트롤로 초점을 돌려준다 — 읽는 동안 비활성이 되며 브라우저가 초점을 빼, Enter가 먹히지 않았다", async () => {
  const first = preview("pwsh");
  let finish!: (value: profiles.ShellProfilesStatus) => void;
  const read = vi.spyOn(profiles, "getShellProfilesStatus").mockResolvedValueOnce(first);
  await act(async () => root.render(<ShellProfilesCard />));
  // 브라우저는 초점이 있던 컨트롤이 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않으므로 잠깐 둔 칸으로 떨어뜨린다.
  const dropFocus = () => {
    const sink = document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
  };

  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const refresh = button("settings.shellProfiles.refresh")!;
  refresh.focus();
  await act(async () => refresh.click());
  expect(refresh.disabled).toBe(true);
  dropFocus();
  await act(async () => finish(first));
  expect(refresh.disabled).toBe(false);
  expect(document.activeElement).toBe(refresh);

  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const target = host.querySelector("select")!;
  target.focus();
  await act(async () => {
    target.value = "powershell";
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(target.disabled).toBe(true);
  dropFocus();
  await act(async () => finish(preview("powershell")));
  expect(document.activeElement).toBe(host.querySelector("select"));
});
