import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FullConfig } from "@playwright/test";

// 브라우저는 띄우지 않는다 — 어느 엔진을 어떤 순서로 여는지만 본다. 배정을 묻는 --list 호출도 가짜다.
const launch = vi.hoisted(() => ({ chromium: vi.fn(), firefox: vi.fn(), webkit: vi.fn() }));
const list = vi.hoisted(() => vi.fn());
vi.mock("@playwright/test", () => ({ chromium: { launch: launch.chromium }, firefox: { launch: launch.firefox }, webkit: { launch: launch.webkit } }));
vi.mock("node:child_process", () => ({ execFileSync: list }));

import warmUp, { listedTests, selectedProjects } from "./mission-ui/globalSetup";

const projects = [{ name: "chromium" }, { name: "webkit" }];
const names = (...args: string[]) => selectedProjects(["node", "playwright", "test", ...args], projects).map(project => project.name);
const pick = (...args: string[]) => names(...args)[0];

describe("예열에 쓸 프로젝트", () => {
  it("--project로 고른 프로젝트를 쓴다", () => {
    expect(pick("--project=webkit", "--shard=1/2")).toBe("webkit");
    expect(pick("queue-policy-focus", "--project", "webkit")).toBe("webkit");
    expect(pick("--project=WebKit")).toBe("webkit"); // Playwright도 이름의 대소문자를 가리지 않는다
    expect(pick("--project=webkit", "--project=chromium")).toBe("chromium"); // 둘 다 고르면 설정에서 앞선 쪽
  });

  it("와일드카드 *는 Playwright처럼 이름 전체에 맞춘다", () => {
    expect(pick("--project=web*")).toBe("webkit");
    expect(pick("queue-policy-focus", "--project", "*KIT")).toBe("webkit");
    expect(pick("--project=w*k*t")).toBe("webkit");
    expect(pick("--project=webkit*")).toBe("webkit"); // *는 빈 글자열에도 맞는다
    expect(pick("--project=*")).toBe("chromium"); // 여럿이 맞으면 설정에서 앞선 쪽
    expect(pick("--project=x*", "--project=*kit")).toBe("webkit");
  });

  it("여러 이름을 한 번에 주거나 --project를 반복해도 모두 읽는다", () => {
    expect(pick("--project", "webkit", "chromium")).toBe("chromium"); // 고른 것 중 설정에서 앞선 쪽
    expect(pick("queue-policy-focus", "--project", "x*", "webkit", "--shard=1/2")).toBe("webkit");
    expect(pick("--project", "webkit", "--project", "chromium")).toBe("chromium");
    expect(pick("--project=webkit", "--project", "x*", "chromium")).toBe("chromium");
    expect(pick("--project", "webkit", "--workers=1", "chromium")).toBe("webkit"); // 다른 옵션 뒤의 맨 인자는 시험 필터다
    expect(pick("--project=webkit", "chromium")).toBe("webkit"); // = 형태는 이름 하나만 받는다
  });

  it("고른 프로젝트 전부를 설정 순서대로 돌려준다", () => {
    expect(names("--project", "webkit", "chromium")).toEqual(["chromium", "webkit"]);
    expect(names("--project=web*", "--shard=2/2")).toEqual(["webkit"]); // 고르지 않은 프로젝트는 후보가 아니다
    expect(names("--shard=2/2")).toEqual(["chromium", "webkit"]); // 고르지 않으면 Playwright도 전부 돌린다
  });

  it("맞는 프로젝트가 없으면 첫 프로젝트를 쓴다", () => {
    expect(pick()).toBe("chromium");
    expect(pick("queue-policy-focus", "--project")).toBe("chromium");
    expect(pick("--project=web")).toBe("chromium"); // 이름의 일부만 맞는 것은 선택이 아니다
    expect(pick("--project=ebkit*")).toBe("chromium");
    expect(pick("--project=w.b*")).toBe("chromium"); // * 말고는 글자 그대로다
  });
});

// Playwright의 --list 출력 그대로: 시험마다 두 칸 들여 쓴 한 줄, 끝에 합계.
const listing = (...tests: string[]) =>
  `Listing tests:\n${tests.map(test => `  ${test}\n`).join("")}Total: ${tests.length} ${tests.length === 1 ? "test" : "tests"} in 1 file\n`;

describe("배정된 시험 목록", () => {
  beforeEach(() => vi.resetAllMocks());

  it("같은 명령줄에 --list를 붙여 Playwright에게 묻고 시험 줄만 돌려준다", () => {
    list.mockReturnValue(listing("[chromium] › a.spec.ts:3:1 › 하나", "[webkit] › a.spec.ts:3:1 › 하나"));
    expect(listedTests(["node", "cli.js", "test", "--project", "chromium", "webkit"])).toEqual(["  [chromium] › a.spec.ts:3:1 › 하나", "  [webkit] › a.spec.ts:3:1 › 하나"]);
    // 붙인 옵션이 앞의 여러 이름(--project a b)을 끊는다. 표식은 그 호출이 예열을 다시 부르지 못하게 한다.
    expect(list).toHaveBeenCalledWith("node", ["cli.js", "test", "--project", "chromium", "webkit", "--list", "--reporter=list", "--forbid-only"],
      expect.objectContaining({ env: expect.objectContaining({ IYAGI_WARM_UP_LISTING: "1" }) }));
    // Playwright는 -- 뒤를 옵션으로도 필터로도 읽지 않는다 — 옵션은 그 앞에 넣는다.
    list.mockReturnValue(listing("[webkit] › a.spec.ts:3:1 › 하나"));
    expect(listedTests(["node", "cli.js", "test", "-g", "하나", "--", "a.spec"])).toHaveLength(1);
    expect(list.mock.lastCall?.[1]).toEqual(["cli.js", "test", "-g", "하나", "--list", "--reporter=list", "--forbid-only", "--", "a.spec"]);
  });

  it("목록을 믿을 수 없으면 답하지 않는다", () => {
    list.mockReturnValue(listing("[webkit] › a.spec.ts:3:1 › 하나"));
    // 목록 대신 창을 띄우는 --ui, 준비 전에 지워진 기록을 읽는 --last-failed, test가 아닌 명령은 묻지도 않는다.
    for (const args of [["test", "--ui"], ["test", "--ui-port=0"], ["test", "--last-failed"], ["test-server"], ["show-report"]])
      expect(listedTests(["node", "cli.js", ...args])).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
    // 줄 수가 합계와 다르거나(다른 출력이 섞였다) 목록이 실패하면(.only와 --forbid-only, 맞는 시험 없음, 시간 초과) 버린다.
    list.mockReturnValue("Listing tests:\n  [webkit] › a.spec.ts:3:1 › 하나\nTotal: 2 tests in 1 file\n");
    expect(listedTests(["node", "cli.js", "test"])).toBeUndefined();
    list.mockImplementation(() => { throw new Error("Command failed"); });
    expect(listedTests(["node", "cli.js", "test"])).toBeUndefined();
    // 빈 샤드처럼 시험이 0개인 목록은 답이다.
    list.mockReset().mockReturnValue(listing());
    expect(listedTests(["node", "cli.js", "test", "--shard=50/50"])).toEqual([]);
  });

  it("준 시간만 기다리고, 시간이 남지 않았으면 묻지 않는다", () => {
    list.mockReturnValue(listing("[webkit] › a.spec.ts:3:1 › 하나"));
    expect(listedTests(["node", "cli.js", "test"], 1_500)).toHaveLength(1);
    expect(list.mock.lastCall?.[2]).toMatchObject({ timeout: 1_500 });
    list.mockClear();
    for (const wait of [0, -1]) expect(listedTests(["node", "cli.js", "test"], wait)).toBeUndefined(); // Node에서 timeout 0은 '한도 없음'이다
    expect(list).not.toHaveBeenCalled();
  });
});

describe("예열 브라우저", () => {
  const engines = ["chromium", "webkit"] as const;
  const pages = { chromium: { goto: vi.fn(), waitForSelector: vi.fn(), on: vi.fn() }, webkit: { goto: vi.fn(), waitForSelector: vi.fn(), on: vi.fn() } };
  /** 열린 페이지에 요청 이벤트를 흘려보낸다 — 예열이 건 감시에. */
  const emit = (event: string, request: object) => pages.chromium.on.mock.calls.forEach(([name, handler]) => name === event && handler(request));
  /** 한 주소를 부르는 요청. */
  const ask = (url: string, navigation = false) => ({ url: () => url, isNavigationRequest: () => navigation });
  /** 요청 하나가 바로 끝난다. */
  const load = (request: object) => (emit("request", request), emit("requestfinished", request));
  const closed = { chromium: vi.fn(), webkit: vi.fn() };
  const firstScreen = { getAttribute: async () => null };
  const startError = { getAttribute: async () => "alert" };
  const waitsForStartError = (selector: string) => selector.includes("alert");
  const missing = (engine: string) => new Error(`${engine}: Executable doesn't exist`);
  const run = (...args: string[]) => warmUp({
    argv: ["node", "playwright", "test", ...args],
    projects: engines.map(name => ({ name, use: { browserName: name, baseURL: `http://${name}.test` } })),
  } as unknown as FullConfig);

  // 기본은 두 엔진 모두 브라우저가 뜨고 첫 화면도 뜬다. 배정은 알 수 없다(목록 실패) — 그때는 아는 것 없이 다음 엔진으로 넘어가던 동작 그대로다.
  beforeEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    list.mockImplementation(() => { throw new Error("목록 없음"); });
    for (const name of engines) {
      pages[name].waitForSelector.mockResolvedValue(firstScreen);
      launch[name].mockResolvedValue({ newPage: async () => pages[name], close: closed[name] });
    }
  });

  it("앞선 프로젝트의 브라우저가 없으면 고른 다음 프로젝트의 브라우저로 연다", async () => {
    launch.chromium.mockRejectedValue(missing("chromium"));
    await run("--project", "chromium", "webkit", "--shard=2/2");
    expect(pages.webkit.goto).toHaveBeenLastCalledWith("http://webkit.test", expect.anything());
    await run("--shard=2/2"); // 고르지 않아 전부 도는 실행도 같다
    expect(pages.webkit.goto).toHaveBeenCalledTimes(2);
  });

  it("앞선 프로젝트의 브라우저가 첫 화면을 띄우면 그것만 열고 닫는다", async () => {
    await run("--project", "webkit", "chromium");
    expect(pages.chromium.goto).toHaveBeenCalledWith("http://chromium.test", expect.anything());
    expect(closed.chromium).toHaveBeenCalledTimes(1);
    expect(launch.webkit).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled(); // 정상 실행은 배정을 묻지 않는다
  });

  it("고른 프로젝트의 브라우저가 하나도 안 뜨면 앞선 것의 오류로 멈추고, 고르지 않은 엔진으로는 열지 않는다", async () => {
    launch.chromium.mockRejectedValue(missing("chromium"));
    launch.webkit.mockRejectedValue(missing("webkit"));
    await expect(run()).rejects.toThrow("chromium: Executable");
    launch.webkit.mockResolvedValue({ newPage: async () => pages.webkit, close: closed.webkit });
    await expect(run("--project=chromium", "--shard=2/2")).rejects.toThrow("chromium: Executable");
    expect(pages.webkit.goto).not.toHaveBeenCalled();
  });

  it("앱이 시작 오류를 알린 엔진에서는 더 기다리지 않고 고른 다음 엔진으로 예열한다", async () => {
    pages.chromium.waitForSelector.mockResolvedValue(startError);
    await run("--project", "chromium", "webkit", "--shard=2/2");
    expect(pages.chromium.waitForSelector).toHaveBeenCalledTimes(1); // 끝까지 기다리는 재시도는 없다
    expect(waitsForStartError(pages.chromium.waitForSelector.mock.calls[0][0])).toBe(true);
    expect(closed.chromium).toHaveBeenCalledTimes(1);
    expect(pages.webkit.goto).toHaveBeenCalledWith("http://webkit.test", expect.anything());
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("chromium")); // 건너뛴 엔진은 한 줄로 알린다
  });

  it("끝까지 기다려도 첫 화면이 안 뜬 엔진 뒤에도 고른 다음 엔진으로 예열한다", async () => {
    pages.chromium.waitForSelector.mockRejectedValue(new Error("Timeout 120000ms exceeded"));
    await run();
    expect(closed.chromium).toHaveBeenCalledTimes(1);
    expect(pages.webkit.goto).toHaveBeenCalledTimes(1);
  });

  it("배정을 알 수 없고 어느 엔진도 첫 화면을 못 띄우면 시작 오류를 알린 첫 엔진을 새로 열어 한 번 더 보고, 또 알리면 기다리지 않고 멈춘다", async () => {
    pages.chromium.waitForSelector.mockResolvedValue(startError);
    pages.webkit.waitForSelector.mockResolvedValue(startError);
    await expect(run()).rejects.toThrow(/chromium에서 앱이 시작 오류를 알렸고 새로 열어도 같다.*배정된 시험은 알 수 없었다/s);
    expect(launch.chromium).toHaveBeenCalledTimes(2);
    expect(launch.webkit).toHaveBeenCalledTimes(1);
    // 두 번 다 알림을 함께 기다렸다 — 알림과 상관없이 120초를 채우던 재시도가 아니다.
    expect(pages.chromium.waitForSelector.mock.calls.map(([selector]) => waitsForStartError(selector))).toEqual([true, true]);
    // 잠깐 뜬 알림이었다면 새로 연 화면에서 첫 화면이 떠 예열이 끝난다 — 엔진을 하나만 골라도 같다.
    pages.chromium.waitForSelector.mockReset().mockResolvedValueOnce(startError).mockResolvedValue(firstScreen);
    await run("--project=chromium");
    expect(closed.chromium).toHaveBeenCalledTimes(4);
    // 알림 없이 늦게 뜨는 중이면 끝까지 기다리고, 그래도 안 뜨면 그 오류 그대로 멈춘다.
    pages.chromium.waitForSelector.mockReset().mockResolvedValueOnce(startError).mockRejectedValue(new Error("Timeout 120000ms exceeded"));
    await expect(run("--project=chromium")).rejects.toThrow("Timeout 120000ms");
    // 앞선 엔진은 브라우저가 없고 다음 엔진의 알림이 잠깐 뜬 것이었다면, 앞선 오류로 멈추지 않고 그 엔진으로 예열이 끝난다.
    launch.chromium.mockRejectedValue(missing("chromium"));
    pages.webkit.waitForSelector.mockReset().mockResolvedValueOnce(startError).mockResolvedValue(firstScreen);
    await run();
  });

  it("실패한 엔진에 시험이 배정돼 있으면 다음 엔진으로 넘어가지 않고 준비 단계에서 바로 멈춘다", async () => {
    launch.chromium.mockRejectedValue(missing("chromium"));
    list.mockReturnValue(listing("[chromium] › a.spec.ts:3:1 › 하나", "[chromium] › a.spec.ts:4:1 › 둘", "[webkit] › a.spec.ts:3:1 › 하나"));
    // 어느 엔진의 시험이 몇 개 걸려 있는지와 못 띄운 까닭을 함께 알린다.
    await expect(run("--project", "chromium", "webkit")).rejects.toThrow(/chromium 프로젝트의 시험 2개.*chromium: Executable doesn't exist/s);
    expect(launch.chromium).toHaveBeenCalledTimes(1);
    expect(launch.webkit).not.toHaveBeenCalled();
    // 120초를 다 기다리고도 안 뜬 엔진도 다시 기다리지 않는다.
    launch.chromium.mockResolvedValue({ newPage: async () => pages.chromium, close: closed.chromium });
    pages.chromium.waitForSelector.mockRejectedValue(new Error("Timeout 120000ms exceeded"));
    await expect(run()).rejects.toThrow(/chromium 프로젝트의 시험 2개.*Timeout 120000ms/s);
    expect(pages.chromium.waitForSelector).toHaveBeenCalledTimes(1);
  });

  it("실패한 엔진에 배정된 시험이 없으면 다음 엔진으로 예열하고, 그 엔진도 실패하면 거기서 멈춘다", async () => {
    launch.chromium.mockRejectedValue(missing("chromium"));
    list.mockReturnValue(listing("[webkit] › a.spec.ts:3:1 › 하나"));
    await run("--project", "chromium", "webkit", "--shard=2/2");
    expect(pages.webkit.goto).toHaveBeenCalledTimes(1);
    launch.webkit.mockRejectedValue(missing("webkit"));
    await expect(run("--shard=2/2")).rejects.toThrow(/webkit 프로젝트의 시험 1개.*webkit: Executable/s);
  });

  it("실패한 엔진 어디에도 배정된 시험이 없으면 모두 실패해도 멈추지 않고, 배정은 한 번만 묻는다", async () => {
    launch.chromium.mockRejectedValue(missing("chromium"));
    launch.webkit.mockRejectedValue(missing("webkit"));
    list.mockReturnValue(listing()); // 빈 샤드
    await run("--shard=50/50");
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("시작 오류를 알린 엔진에 시험이 배정돼 있으면 새로 열어 한 번 더 보고, 또 알리면 멈춘다", async () => {
    pages.chromium.waitForSelector.mockResolvedValue(startError);
    list.mockReturnValue(listing("[chromium] › a.spec.ts:3:1 › 하나", "[webkit] › a.spec.ts:3:1 › 하나"));
    await expect(run()).rejects.toThrow(/chromium 프로젝트의 시험 1개.*앱이 시작 오류를 알렸다/s);
    expect(closed.chromium).toHaveBeenCalledTimes(2);
    expect(launch.webkit).not.toHaveBeenCalled();
    // 두 번 다 알림을 함께 기다렸다 — 120초를 채우는 재시도가 아니다.
    expect(pages.chromium.waitForSelector.mock.calls.map(([selector]) => waitsForStartError(selector))).toEqual([true, true]);
    // 잠깐 뜬 알림이었으면 두 번째에 첫 화면이 떠 예열이 끝난다.
    pages.chromium.waitForSelector.mockReset().mockResolvedValueOnce(startError).mockResolvedValue(firstScreen);
    await run();
    expect(launch.webkit).not.toHaveBeenCalled();
    // 두 번째에 끝까지 안 뜨면 그 까닭으로 멈춘다.
    pages.chromium.waitForSelector.mockReset().mockResolvedValueOnce(startError).mockRejectedValue(new Error("Timeout 120000ms exceeded"));
    await expect(run()).rejects.toThrow(/chromium 프로젝트의 시험 1개.*Timeout 120000ms/s);
  });

  it("이름 없는 프로젝트(미션 설정)는 목록의 모든 줄을 그 엔진의 시험으로 센다", async () => {
    launch.chromium.mockRejectedValue(missing("chromium"));
    list.mockReturnValue(listing("a.spec.ts:3:1 › 하나", "a.spec.ts:4:1 › 둘"));
    await expect(warmUp({ argv: ["node", "playwright", "test"], projects: [{ name: "", use: {} }] } as unknown as FullConfig)).rejects.toThrow("이 엔진의 시험 2개");
  });

  it("오가는 요청 없이 20초가 지나도록 첫 화면도 알림도 없으면 120초를 채우지 않고 멈춘 것으로 본다", async () => {
    vi.useFakeTimers();
    pages.chromium.waitForSelector.mockReturnValue(new Promise(() => undefined)); // 첫 화면도 알림도 끝내 안 뜬다
    let outcome: string | undefined;
    void run("--project=chromium").then(() => (outcome = "예열 끝"), error => (outcome = String(error.message)));
    await vi.advanceTimersByTimeAsync(0);
    const module = ask("/src/main.tsx");
    load(ask("/", true));
    await vi.advanceTimersByTimeAsync(8_000);
    emit("request", module); // 서버에서 오래 걸리는 모듈 — 걸린 요청이 있는 동안은 늦게 뜨는 중이다
    await vi.advanceTimersByTimeAsync(30_000);
    expect(outcome).toBeUndefined();
    emit("requestfailed", module);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toMatch(/앱이 멈췄다: 새로 불러오는 것 없이 20초/);
    expect(closed.chromium).toHaveBeenCalledTimes(1);
  });

  it("30초 걸린 요청 뒤에, 요청이 끊기고 8초 뒤에 첫 화면이 뜨는 늦은 시작은 그대로 통과하고, 끝난 뒤에는 시계를 남기지 않는다", async () => {
    vi.useFakeTimers();
    let show = (_: typeof firstScreen) => undefined as void;
    pages.chromium.waitForSelector.mockReturnValue(new Promise(resolve => (show = resolve)));
    const done = run("--project=chromium");
    await vi.advanceTimersByTimeAsync(0);
    load(ask("/", true));
    const slow = ask("/src/slow.ts");
    emit("request", slow);
    await vi.advanceTimersByTimeAsync(30_000);
    emit("requestfinished", slow);
    await vi.advanceTimersByTimeAsync(8_000);
    show(firstScreen);
    await done;
    expect(vi.getTimerCount()).toBe(0);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("이미 부른 주소만 되풀이해 부르면 기한을 늘리지 않고, 되풀이 요청이라도 걸려 있는 동안은 기다린다", async () => {
    vi.useFakeTimers();
    pages.chromium.waitForSelector.mockReturnValue(new Promise(() => undefined));
    let outcome: string | undefined;
    void run("--project=chromium").then(() => (outcome = "예열 끝"), error => (outcome = String(error.message)));
    await vi.advanceTimersByTimeAsync(0);
    load(ask("/", true));
    load(ask("/src/main.tsx"));
    // 서버가 죽어 Vite 클라이언트가 문서 주소를 1초마다 찌른다 — 요청은 오가지만 새로 불러오는 것이 없다.
    for (let second = 1; second <= 19; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      const ping = ask("/");
      emit("request", ping);
      emit("requestfailed", ping);
    }
    const held = ask("/");
    emit("request", held); // 되풀이라도 걸려 있으면 진행 중일 수 있다 — 예열 한도 안에서는 그대로 기다린다
    await vi.advanceTimersByTimeAsync(30_000);
    expect(outcome).toBeUndefined();
    emit("requestfailed", held);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toMatch(/앱이 멈췄다/);
  });

  it("새로 고친 문서가 같은 주소를 다시 부르는 것은 되풀이가 아니라 새 시작이다", async () => {
    vi.useFakeTimers();
    pages.chromium.waitForSelector.mockReturnValue(new Promise(() => undefined));
    let outcome: string | undefined;
    void run("--project=chromium").then(() => (outcome = "예열 끝"), error => (outcome = String(error.message)));
    await vi.advanceTimersByTimeAsync(0);
    for (const reloadedAfter of [0, 12_000]) { // 12초 뒤 Vite가 페이지를 새로 고친다(다른 세션의 파일 수정, 의존성 재최적화)
      await vi.advanceTimersByTimeAsync(reloadedAfter);
      load(ask("/", true));
      load(ask("/src/main.tsx"));
    }
    await vi.advanceTimersByTimeAsync(19_999); // 첫 문서의 기한(20초)은 지났지만 새로 고친 문서의 기한 안이다
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toMatch(/앱이 멈췄다/);
  });

  it("예열을 시작한 지 60초가 지나면 요청이 걸려 있든 새 주소를 계속 부르든 멈추고, 한도는 엔진을 바꿔도 하나다", async () => {
    vi.useFakeTimers();
    for (const name of engines) pages[name].waitForSelector.mockReturnValue(new Promise(() => undefined));
    let outcome: string | undefined;
    void run().then(() => (outcome = "예열 끝"), error => (outcome = String(error.message)));
    await vi.advanceTimersByTimeAsync(0);
    expect(launch.chromium).toHaveBeenCalledWith({ timeout: 60_000 });
    load(ask("/", true));
    emit("request", ask("/src/never.ts")); // 서버가 끝내 돌려주지 않는 요청
    for (let second = 1; second <= 59; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      load(ask(`/poll?${second}`)); // 주소를 바꿔 가며 되풀이한다 — 매번 새 주소라 멈춤 감시는 못 가린다
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(outcome).toBeUndefined();
    expect(launch.webkit).not.toHaveBeenCalled();
    // 60초: chromium을 접는다. 한도가 지났으니 배정도 묻지 않고(물으면 목록이 걸리는 만큼 더 기다린다), webkit은 브라우저도 띄우지 않고 끝난다 — 엔진마다 60초씩이 아니다.
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toMatch(/예열 한도 60초가 지나도록/);
    expect(list).not.toHaveBeenCalled();
    expect(launch.webkit).not.toHaveBeenCalled();
    expect(closed.chromium).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("배정은 예열 한도에서 남은 시간 안에서만 묻는다", async () => {
    vi.useFakeTimers();
    pages.chromium.waitForSelector.mockReturnValue(new Promise(resolve => setTimeout(() => resolve(startError), 12_000)));
    const done = run("--project", "chromium", "webkit", "--shard=2/2");
    await vi.advanceTimersByTimeAsync(12_000);
    await done;
    expect(list.mock.lastCall?.[2]).toMatchObject({ timeout: 48_000 });
  });

  it("배정을 묻는 호출 안에서 예열이 돌면 아무것도 띄우지 않고 끊는다", async () => {
    vi.stubEnv("IYAGI_WARM_UP_LISTING", "1");
    await expect(run()).rejects.toThrow("--list");
    expect(launch.chromium).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });
});
