import { afterEach, expect, it, vi } from "vitest";
import { mockSystemProbe } from "../bridge/systemProbe";
import { cachedBuiltinProfiles, detectPlacementShellProfiles, detectShellProfiles, resolveDefaultShell, setShellProbe } from "./shellDeps";
import type { DetectedShell } from "./shellProfiles";

afterEach(() => setShellProbe(null));

it("keeps manual fallback but rejects automatic placement after a failed probe and retries", async () => {
  const listShells = vi.fn()
    .mockRejectedValueOnce(new Error("shell discovery unavailable"))
    .mockResolvedValueOnce([{ kind: "unix", program: "/bin/bash", distro: null }]);
  setShellProbe({ ...mockSystemProbe(), listShells });

  expect((await detectShellProfiles("darwin")).some((profile) => profile.program === "/bin/zsh")).toBe(true);
  await expect(detectPlacementShellProfiles("darwin")).rejects.toThrow("Local shell discovery failed");
  expect(listShells).toHaveBeenCalledTimes(1);
  expect((await detectPlacementShellProfiles("darwin"))[0].program).toBe("/bin/bash");
  expect(listShells).toHaveBeenCalledTimes(2);
});

it("shares a failed local discovery across simultaneous automatic placements", async () => {
  let fail!: (error: Error) => void;
  const listShells = vi.fn(() => new Promise<DetectedShell[]>((_, reject) => { fail = reject; }));
  setShellProbe({ ...mockSystemProbe(), listShells });

  const placements = Array.from({ length: 3 }, () => detectPlacementShellProfiles("darwin"));
  const results = Promise.allSettled(placements);
  fail(new Error("shell discovery unavailable"));
  expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
  expect(listShells).toHaveBeenCalledTimes(1);
});

it("rejects automatic placement when no local discovery provider is available", async () => {
  setShellProbe(null);
  expect((await detectShellProfiles("darwin")).some((profile) => profile.program === "/bin/zsh")).toBe(true);
  await expect(detectPlacementShellProfiles("darwin")).rejects.toThrow("Local shell discovery failed");
});

it("does not expose a timed-out result through the shared cache, even briefly", async () => {
  let finish!: (shells: DetectedShell[]) => void;
  const pending = new Promise<DetectedShell[]>((resolve) => { finish = resolve; });
  const listShells = vi.fn().mockReturnValueOnce(pending).mockResolvedValue([
    { kind: "unix", program: "/opt/bin/fresh", distro: null },
  ]);
  setShellProbe({ ...mockSystemProbe(), listShells });
  vi.useFakeTimers();
  try {
    const manual = detectShellProfiles("darwin");
    let observed = "";
    const afterManual = manual.then(() => { observed = cachedBuiltinProfiles("darwin")[0].program; });
    const placement = detectPlacementShellProfiles("darwin");
    const rejected = expect(placement).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    finish([{ kind: "unix", program: "/opt/bin/stale", distro: null }]);
    await afterManual;
    expect(observed).not.toBe("/opt/bin/stale");
    await Promise.resolve();
    await Promise.resolve();
    expect((await detectPlacementShellProfiles("darwin"))[0].program).toBe("/opt/bin/fresh");
    expect(listShells).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("does not let a timed-out probe overwrite a replacement probe's cache", async () => {
  let finish!: (shells: DetectedShell[]) => void;
  const pending = new Promise<DetectedShell[]>((resolve) => { finish = resolve; });
  setShellProbe({ ...mockSystemProbe(), listShells: () => pending });
  vi.useFakeTimers();
  try {
    const old = detectPlacementShellProfiles("darwin");
    const rejected = expect(old).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    const listShells = vi.fn(async () => [{ kind: "unix" as const, program: "/opt/bin/fish", distro: null }]);
    setShellProbe({ ...mockSystemProbe(), listShells });
    expect((await detectPlacementShellProfiles("darwin"))[0].program).toBe("/opt/bin/fish");
    finish([{ kind: "unix", program: "/bin/old", distro: null }]);
    await Promise.resolve();
    await Promise.resolve();
    expect((await detectShellProfiles("darwin"))[0].program).toBe("/opt/bin/fish");
    expect(listShells).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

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

it("첫 실행 탐지 결과가 비어도 다음 조회에서 새로 발견된 셸을 선택할 수 있다", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    const listShells = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([
      { kind: "unix", program: "/opt/bin/fish", distro: null, isDefault: true },
    ]);
    setShellProbe({ ...mockSystemProbe(), listShells });
    const initial = await detectShellProfiles("linux");
    expect(initial.map(shell => shell.program)).toEqual(["/bin/bash"]);
    expect(await detectShellProfiles("linux")).toBe(initial);
    expect(listShells).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    const shell = await resolveDefaultShell("linux", null, []);
    expect(shell?.program).toBe("/opt/bin/fish");
    expect(cachedBuiltinProfiles("linux")[0]).toBe(shell);
    expect(listShells).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("일시적인 탐지 실패 후 다시 연 메뉴와 기본 셸 조회는 한 번만 재시도하고 복구한 목록을 공유한다", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    const listShells = vi.fn()
      .mockRejectedValueOnce(new Error("probe unavailable"))
      .mockResolvedValue([{ kind: "wsl", distro: "Debian", program: "wsl.exe" }]);
    setShellProbe({ ...mockSystemProbe(), listShells });
    const first = await detectShellProfiles("windows");
    expect(first.map(shell => shell.id)).toEqual(["powershell", "cmd"]);
    expect(await detectShellProfiles("windows")).toBe(first);
    expect(listShells).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    const [menu, preferred] = await Promise.all([
      detectShellProfiles("windows"),
      resolveDefaultShell("windows", "wsl:Debian", []),
    ]);
    expect(listShells).toHaveBeenCalledTimes(2);
    expect(preferred?.id).toBe("wsl:Debian");
    expect(menu.some(shell => shell.id === preferred?.id)).toBe(true);
    expect(cachedBuiltinProfiles("windows")).toBe(menu);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await detectShellProfiles("windows")).toBe(menu);
    expect(listShells).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
