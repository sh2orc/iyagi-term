import { afterEach, expect, it, vi } from "vitest";
import { mockSystemProbe } from "../bridge/systemProbe";
import { cachedBuiltinProfiles, detectShellProfiles, resolveDefaultShell, setShellProbe } from "./shellDeps";
import type { DetectedShell } from "./shellProfiles";

afterEach(() => setShellProbe(null));

it("시작 시 겹친 셸 목록 요청은 한 번만 탐지하고 같은 기본 셸과 WSL 목록을 받는다", async () => {
  let finish!: (shells: DetectedShell[]) => void;
  const detection = new Promise<DetectedShell[]>(resolve => { finish = resolve; });
  const probe = { ...mockSystemProbe(), listShells: vi.fn(() => detection) };
  setShellProbe(probe);

  const startup = detectShellProfiles("windows");
  const menu = detectShellProfiles("windows");
  setShellProbe(probe);
  const preferred = resolveDefaultShell("windows", "wsl:Debian", []);
  expect(cachedBuiltinProfiles("windows").map(shell => shell.id)).toEqual(["powershell", "cmd"]);
  expect(probe.listShells).toHaveBeenCalledTimes(1);

  finish([{ kind: "wsl", distro: "Debian", program: "wsl.exe" }]);
  const profiles = await startup;
  expect(await menu).toEqual(profiles);
  expect(await preferred).toMatchObject({ id: "wsl:Debian" });
  expect(cachedBuiltinProfiles("windows")).toEqual(profiles);
  expect(await detectShellProfiles("windows")).toEqual(profiles);
  expect(probe.listShells).toHaveBeenCalledTimes(1);
});

it("교체 전 탐지가 늦게 끝나도 새 탐지 결과는 유지한다", async () => {
  let finish!: (shells: DetectedShell[]) => void;
  const previous = new Promise<DetectedShell[]>(resolve => { finish = resolve; });
  setShellProbe({ ...mockSystemProbe(), listShells: () => previous });
  const oldRequest = detectShellProfiles("darwin");

  const newShell: DetectedShell = { kind: "unix", program: "/opt/bin/fish", distro: null };
  const listShells = vi.fn(async () => [newShell]);
  setShellProbe({ ...mockSystemProbe(), listShells });
  const current = await detectShellProfiles("darwin");
  finish([{ kind: "unix", program: "/bin/bash", distro: null }]);
  expect((await oldRequest)[0].program).toBe("/bin/bash");
  expect(current[0].program).toBe("/opt/bin/fish");
  expect(cachedBuiltinProfiles("darwin")).toEqual(current);
  expect(await detectShellProfiles("darwin")).toEqual(current);
  expect(listShells).toHaveBeenCalledTimes(1);
});

it("탐지가 실패해도 대기하던 호출은 함께 플랫폼 기본 목록을 받는다", async () => {
  const listShells = vi.fn().mockRejectedValue(new Error("probe unavailable"));
  setShellProbe({ ...mockSystemProbe(), listShells });
  const [first, second] = await Promise.all([detectShellProfiles("linux"), detectShellProfiles("linux")]);
  expect(first.map(shell => shell.program)).toEqual(["/bin/bash"]);
  expect(second).toEqual(first);
  expect(await detectShellProfiles("linux")).toEqual(first);
  expect(listShells).toHaveBeenCalledTimes(1);
});
