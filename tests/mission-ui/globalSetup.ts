/**
 * test:mission-ui globalSetup — 콜드 vite 변환(대형 모듈 그래프)을 시험
 * timeout 바깥에서 한 번만 데운다. 느린 디스크/백신 환경에서 첫 탐색이
 * 분 단위로 걸리는 것을 흡수한다(이후 시험은 warm server를 본다).
 */

import { execFileSync } from "node:child_process";
import { chromium, firefox, webkit, type FullConfig, type Request } from "@playwright/test";

type Use = FullConfig["projects"][number]["use"];
/** 첫 화면, 또는 앱이 스스로 알린 시작 실패(index.html의 진입 모듈 오류, App.tsx의 오류 경계) — 이 알림은 새로 고치기 전에는 풀리지 않는다. */
const FIRST_SCREEN_OR_START_ERROR = "[data-testid='new-tab-button'], #startup-message[role='alert'], #app-render-error";
const START_ERROR = "앱이 시작 오류를 알렸다";
/** 새로 불러오는 것이 없는 채로 이만큼 지나도록 첫 화면도 알림도 없으면 멈춘 것으로 본다 — 시험이 첫 화면에 주는 준비 대기(helpers.ts의 20초)와 같다. */
const STALLED_AFTER = 20_000;
/** 예열 전체가 기다리는 한도 — 예열을 시작한 때부터, 요청이 걸려 있든 새 주소를 계속 부르든 상관없이. */
const WAIT_LIMIT = 60_000;
/** 배정을 묻는 --list 호출에만 붙는 표식. */
const LISTING = "IYAGI_WARM_UP_LISTING";

/** 명령줄의 --project로 고른 프로젝트들, 설정 순서대로(고르지 않았으면 Playwright처럼 전부). Playwright는 globalSetup에 모든 프로젝트를 넘기고, 고른 것은 명령줄(config.argv)에만 있다. */
export function selectedProjects<P extends { name: string }>(argv: string[], projects: P[]): P[] {
  // Playwright의 규칙 그대로: 이름 전체를 대소문자 구분 없이 맞추고, *만 아무 글자열(빈 것 포함)이며 나머지는 글자 그대로다.
  // `--project a b`는 바로 다음 인자부터 다음 옵션(-로 시작) 전까지가 모두 이름이고, `--project=a`는 그 하나뿐이다(뒤의 맨 인자는 시험 필터).
  const patterns = argv.flatMap((arg, i) => {
    if (arg.startsWith("--project=")) return arg.slice("--project=".length);
    if (arg !== "--project") return [];
    const end = argv.findIndex((next, at) => at > i + 1 && /^-./.test(next));
    return argv.slice(i + 1, end < 0 ? undefined : end);
  }).map(name => new RegExp("^" + name.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i"));
  const selected = projects.filter(project => patterns.some(pattern => pattern.test(project.name)));
  return selected.length ? selected : projects;
}

/**
 * 이 실행에 배정된 시험 줄들(`  [프로젝트] › 파일:줄:칸 › 제목`). 전역 준비는 시험 목록 적재보다 먼저 돌아 직접 알 수 없으니,
 * 같은 명령줄에 --list를 붙여 Playwright에게 묻는다 — 서버·브라우저·전역 준비 없이 --project·필터·샤드를 그대로 적용한 목록만 만든다.
 * 믿을 수 없으면 undefined: `playwright test` 꼴이 아닐 때, 목록 대신 창을 띄우는 --ui, 준비 전에 지워진 기록을 읽는 --last-failed,
 * 목록이 무시하는 .only(--forbid-only로 목록을 실패시킨다), 목록이 실패하거나 줄 수가 합계와 다를 때, `wait`ms 안에 답이 없거나 그 시간이 남지 않았을 때.
 */
export function listedTests(argv: string[], wait = 60_000): string[] | undefined {
  // Node에서 timeout 0은 '한도 없음'이라 남은 시간이 없으면 부르지 않는다.
  if (wait <= 0 || argv[2] !== "test" || argv.some(arg => /^--(ui|last-failed)/.test(arg))) return undefined;
  const end = argv.includes("--") ? argv.indexOf("--") : argv.length;
  try {
    const out = execFileSync(argv[0], [...argv.slice(1, end), "--list", "--reporter=list", "--forbid-only", ...argv.slice(end)],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: wait, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, [LISTING]: "1" } });
    const lines = out.split("\n").filter(line => line.startsWith("  "));
    return lines.length === Number(/^Total: (\d+) tests? in /m.exec(out)?.[1]) ? lines : undefined;
  } catch {
    return undefined;
  }
}

/** 이 엔진으로 앱을 열어 첫 화면이나 시작 오류 알림이 보일 때까지 기다린다 — 알림 없이 늦게 뜨는 중이면 예열 한도 `until`까지. 첫 화면이면 true, 알림이면 false. */
async function opensApp(use: Use, until: number): Promise<boolean> {
  const over = () => new Error(`예열 한도 ${WAIT_LIMIT / 1000}초가 지나도록 첫 화면도 시작 오류 알림도 없다`);
  if (Date.now() >= until) throw over(); // 앞선 엔진이 한도를 다 썼다 — 브라우저를 띄워 볼 것도 없다
  // Playwright에서 0은 '한도 없음'이라 1ms는 남긴다.
  const browser = await { chromium, firefox, webkit }[use.browserName ?? "chromium"].launch({ timeout: Math.max(1, until - Date.now()) });
  let quiet: ReturnType<typeof setTimeout> | undefined, limit: ReturnType<typeof setTimeout> | undefined;
  try {
    const page = await browser.newPage();
    // 늦게 뜨는 중이면 새 모듈 요청이 오간다(서버가 변환 중이면 걸려 있다). 걸린 요청도, 새로 부르는 것도 없으면 멈춘 것이니 120초를 채우지 않는다.
    // 브라우저나 페이지가 죽으면 아래 대기가 바로 실패하고, 서버가 죽으면 앱이 시작 오류를 알린다 — 따로 볼 것은 이 경우뿐이다.
    // shortcut: 걸린 요청을 서버가 끝내 안 돌려주는 경우는 느린 변환과 가릴 신호가 없고, 주소를 바꿔 가며 되풀이하는 앱도 못 가려 예열 한도를 채운다 — 그런 정지가 실제로 나오면 앱이 내는 진행 신호를 본다.
    const inFlight = new Map<Request, boolean | undefined>(), asked = new Set<string>();
    let deadline = 0;
    const stalled = new Promise<never>((_, reject) => {
      limit = setTimeout(() => reject(over()), until - Date.now());
      const watch = (request: Request, begun: boolean) => {
        // 같은 문서가 이미 부른 주소를 또 부르는 요청은 불러오는 중이 아니라 되풀이다(서버가 죽으면 Vite 클라이언트가 문서 주소를 1초마다 찌른다) — 걸려 있는 동안은 기다리되 기한은 늘리지 않는다.
        if (begun && request.isNavigationRequest()) asked.clear(); // 새로 고친 문서는 처음부터 다시 부른다
        const fresh = begun ? !asked.has(request.url()) : inFlight.get(request);
        if (begun) inFlight.set(request, fresh);
        else inFlight.delete(request);
        asked.add(request.url());
        if (fresh) deadline = Date.now() + STALLED_AFTER;
        clearTimeout(quiet);
        if (!inFlight.size) quiet = setTimeout(() => reject(new Error(`앱이 멈췄다: 새로 불러오는 것 없이 ${STALLED_AFTER / 1000}초가 지나도록 첫 화면도 시작 오류 알림도 없다(늦게 뜨는 중이면 새 모듈 요청이 이어진다)`)), Math.max(0, deadline - Date.now()));
      };
      page.on("request", request => watch(request, true));
      page.on("requestfinished", request => watch(request, false));
      page.on("requestfailed", request => watch(request, false));
    });
    const opened = async () => {
      // load 이벤트가 모든 모듈 변환을 기다린다 — 시험 timeout과 무관하게, 한도는 위의 예열 한도 하나로만 잰다.
      await page.goto(use.baseURL ?? "http://localhost:5183", { waitUntil: "load", timeout: 0 });
      return page.waitForSelector(FIRST_SCREEN_OR_START_ERROR, { timeout: 0 });
    };
    const shown = await Promise.race([opened(), stalled]);
    return (await shown.getAttribute("role")) !== "alert";
  } finally {
    clearTimeout(quiet);
    clearTimeout(limit);
    await browser.close();
  }
}

export default async function warmUp(config: FullConfig): Promise<() => Promise<void>> {
  // --list는 전역 준비를 돌리지 않는다. 표식이 있는데 여기 왔다면 그 호출이 목록 대신 실행으로 풀린 것이니(값으로 삼켜진 --list, 감시 모드 등) 바로 끊는다 — 안 끊으면 실패한 엔진을 만날 때마다 자기 자신을 다시 부른다.
  if (process.env[LISTING]) throw new Error("예열: 배정을 묻는 --list 호출이 시험 실행으로 풀렸다");
  // 고른 프로젝트를 설정 순서대로 시도해 처음 첫 화면을 띄운 엔진에서 끝낸다 — 시험이 하나도 배정되지 않은 프로젝트의 브라우저가 없거나 거기서만 앱이 안 떠도 예열이 실행을 막지 않게.
  // shortcut: 배정은 엔진이 실패했을 때만 묻는다(물으면 실행마다 1~3초) — 그래서 시험이 없는 엔진으로 데울 수도 있다. 엔진마다 데울 모듈이 달라지면 처음부터 묻는다.
  let failure: unknown, refused: Use | undefined, listed: string[] | undefined, asked = false;
  const until = Date.now() + WAIT_LIMIT; // 엔진을 바꾸거나 새로 열어 다시 봐도 한도는 하나다
  for (const { name, use } of selectedProjects(config.argv, config.projects)) {
    const engine = use.browserName ?? "chromium";
    let cause: unknown = START_ERROR;
    try {
      // 앱이 시작 오류를 알린 엔진에서는 120초를 채우지 않는다.
      if (await opensApp(use, until)) return async () => undefined;
      refused ??= use;
    } catch (error) {
      cause = error;
      failure ??= error;
    }
    console.warn(`예열: ${engine}에서는 첫 화면을 띄우지 못했다`);
    // 배정을 묻는 시간도 예열 한도에 든다 — 한도가 지난 뒤에 물으면 목록이 걸리는 만큼(전체 스위트 1초, 낮은 우선순위에서 4초, 길게는 60초) 예열이 한도를 넘긴다.
    if (!asked) [listed, asked] = [listedTests(config.argv, until - Date.now()), true];
    // shortcut: 목록 줄의 [이름]으로만 센다 — 이름 없는 프로젝트는 하나뿐이라 보고, 실행 중에 건너뛰거나 브라우저를 안 쓰는 시험도 배정으로 친다. 이름 없는 프로젝트를 섞어 쓰거나 그런 시험만 남는 실행이 생기면 고친다.
    const tests = listed?.filter(line => line.startsWith(name ? `  [${name}] › ` : "  ")).length;
    if (!tests) continue; // 이 엔진에 배정된 시험이 없거나 배정을 알 수 없다 — 다음 엔진으로 데운다
    // 배정된 시험이 있으면 다른 엔진으로 데우고 넘어가 봐야 그 시험들이 하나씩 실패할 뿐이라 여기서 멈춘다.
    // 다만 시작 오류 알림은 잠깐 뜬 것일 수 있어(다른 세션이 고치던 파일, Vite 새로 고침) 새로 열어 한 번 더 본다.
    if (cause === START_ERROR) {
      try {
        if (await opensApp(use, until)) return async () => undefined;
      } catch (error) {
        cause = error;
      }
    }
    throw new Error(`예열 실패: ${engine}에서 앱의 첫 화면을 띄우지 못했는데 이 실행에는 ${name ? `${name} 프로젝트` : "이 엔진"}의 시험 ${tests}개가 배정돼 있다 — ${cause instanceof Error ? cause.message : cause}`);
  }
  // 첫 화면을 띄운 엔진이 없다. 배정을 알고 여기까지 왔으면 실패한 엔진 어디에도 시험이 없어(빈 샤드 등) 막을 것이 없다.
  if (listed) return async () => undefined;
  // 배정을 알 수 없으면(기준 참조가 없는 --only-changed, .only, --last-failed, 한도가 지나 묻지 못했을 때 등) 첫 화면을 띄운 엔진이 없는 것만으로 멈춘다 — 앞선 프로젝트의 오류로.
  if (!refused) throw failure;
  // 시작 오류를 알린 엔진은 새로 열어 한 번 더 본다. 잠깐 뜬 알림이면 넘어가고, 또 알리면 늦게 뜨는 중(알림 없이 불러오는 중)이 아니라 못 뜨는 것이니 120초를 기다리지 않는다.
  if (await opensApp(refused, until)) return async () => undefined;
  throw new Error(`예열 실패: ${refused.browserName ?? "chromium"}에서 앱이 시작 오류를 알렸고 새로 열어도 같다 — 늦게 뜨는 중이 아니라 앱이 뜨지 못한다(이 실행에 배정된 시험은 알 수 없었다)`);
}
