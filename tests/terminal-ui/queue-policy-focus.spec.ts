import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

type Gates = { releaseReply(): void; releaseEvents(): void; fromElsewhere(act: "cancel" | "require"): Promise<unknown> };

// 준비 단계가 기다리는 것은 제품 동작이 아니라 환경이 뜨는 시간이다 — 개발 서버는 모듈을 처음 요청될 때 변환하고 대기열 서랍은 따로 내려받는 조각이라,
// 시험 프로세스가 CPU를 거의 얻지 못하면 기본 5초를 넘긴다(서랍 조각을 받는 데만 20초가 걸린 적이 있다). 첫 화면을 기다리는 prepare와 같은 한도를 준다. 초점 단언은 기본 5초 그대로다.
const STARTUP = { timeout: 20_000 };

// 적용하는 동안 칸과 단추가 비활성이 되고, 브라우저는 비활성이 된 요소에서 초점을 뺀다.
// 응답이 곧바로 오면 그 틈이 없어 드러나지 않으므로, 데몬은 바로 받아들이고 응답만 시험이 풀어 줄 때 닿게 한다.
// `programs`는 대기열에 넣을 작업들(순서대로)이고, 편집기는 늘 "make" 행에서 연다.
async function openQueuedPolicy(page: Page, programs = ["make"]) {
  // 이 스펙은 대기열 서랍의 초점만 본다 — 터미널은 DOM 렌더러로 띄운다. WebGL이면 터미널이 뜨며 화면을 베낄 때(zoomPreview의 drawImage)
  // 헤드리스 Chromium의 메인 스레드가 소프트웨어 GL을 기다리며 멈춘다. CPU가 모자랄수록 길어져(추적에서 최대 7초) 5초 단언에 걸릴 수 있다.
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { gpuRenderer: false }, version: 0 }));
  });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible(STARTUP);
  await page.evaluate(async programs => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    // 실행 자리가 없어 대기열에 남는 작업.
    (client as unknown as { opts: { managedConcurrency: number } }).opts.managedConcurrency = 0;
    const policy = { reservation_bytes: String(4096 * 1024 ** 3), cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null } as const;
    let workload_id = "";
    for (const program of programs) {
      const launched = await client.workloadLaunch({
        request_id: crypto.randomUUID(), profile_id: "build", cwd: "/work", program, argv: [], env_overrides: {},
        mode: "managed", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1, policy,
      });
      if (program === "make") workload_id = launched.workload_id;
    }
    const send = client.workloadUpdatePolicy.bind(client);
    // 다른 기기가 같은 작업을 건드린다 — 화면을 거치지 않고 데몬을 직접 부른다. '필수'로 바뀐 작업은 여기서 자원을 바꿀 수 없다.
    (window as unknown as Gates).fromElsewhere = act => act === "cancel"
      ? client.workloadCancelQueued({ workload_id, request_id: crypto.randomUUID() })
      : send({ workload_id, policy: { ...policy, enforcement: "require" } });
    const reply = new Promise<void>(resolve => { (window as unknown as Gates).releaseReply = resolve; });
    client.workloadUpdatePolicy = async params => {
      const result = await send(params);
      await reply;
      return result;
    };
  }, programs);
  await page.locator(".strip-managed").click();
  const rows = page.locator(".queue-list .queue-entry");
  await expect(rows).toHaveCount(programs.length, STARTUP);
  const entry = rows.filter({ hasText: "make" });
  await entry.getByRole("button", { name: /자원 변경/ }).press("Enter");
  const memory = entry.getByLabel("메모리 (GiB)");
  await memory.fill("2048");
  // 응답을 풀고 그 응답이 화면에 반영될 두 프레임을 기다린다 — 뒤따르는 "그대로다" 단언이 응답보다 앞서지 않게.
  const reply = () => page.evaluate(() => {
    (window as unknown as Gates).releaseReply();
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  return { rows, entry, memory, reply };
}

const elsewhere = (page: Page, act: "cancel" | "require") =>
  page.evaluate(async act => { await (window as unknown as Gates).fromElsewhere(act); }, act);

/** 데몬이 대기 작업을 들여보낸다 — 작업 상태 변경과 대기열 변경이 함께 나간다. */
const admit = (page: Page) => page.evaluate(() => {
  const client = window.__mockDaemon!.client as MockDaemonClient;
  (client as unknown as { opts: { managedConcurrency: number } }).opts.managedConcurrency = 9;
  client.admitTick();
});

// 실제 데몬은 작업 상태 변경과 대기열 변경을 따로 보낸다. 모의 데몬은 둘을 한 번에 전하므로,
// 한쪽을 시험이 풀어 줄 때까지 붙잡아 화면이 두 번에 나눠 바뀌게 한다.
// 스냅샷 응답도 함께 붙잡는다 — 컨트롤러는 자원 표본의 revision이 앞서면 스냅샷 다시 받기를 몇 초 뒤로 예약해 두고,
// 느린 실행에서는 그 타이머가 붙잡은 사이에 돌아 붙잡아 둔 변경(빈 대기열)이 스냅샷으로 먼저 닿는다.
async function holdEvents(page: Page, kinds: string[]) {
  await page.evaluate(kinds => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const mock = client as unknown as { listeners: Set<(event: { kind: string }) => void> };
    let held: Array<() => void> | null = [];
    for (const listener of [...mock.listeners]) {
      mock.listeners.delete(listener);
      mock.listeners.add(event => {
        if (held && kinds.includes(event.kind)) held.push(() => listener(event));
        else listener(event);
      });
    }
    const snapshot = client.systemSnapshot.bind(client);
    const released = new Promise<void>(resolve => {
      (window as unknown as Gates).releaseEvents = () => {
        const events = held ?? [];
        held = null;
        for (const deliver of events) deliver();
        resolve();
      };
    });
    client.systemSnapshot = async () => {
      await released;
      return snapshot();
    };
  }, kinds);
  return () => page.evaluate(() => (window as unknown as Gates).releaseEvents());
}

test("대기 작업의 자원 변경을 칸에서 Enter로 적용하면 응답 뒤 초점이 그 칸으로 돌아온다", async ({ page }) => {
  const { memory, reply } = await openQueuedPolicy(page);
  await memory.press("Enter");
  await expect(memory).not.toBeFocused();
  await reply();
  await expect(memory).toBeFocused();
});

test("적용 단추로 적용하면 값이 그대로라 비활성인 단추 대신 첫 칸이 초점을 받는다", async ({ page }) => {
  const { entry, memory, reply } = await openQueuedPolicy(page);
  const apply = entry.getByRole("button", { name: "적용", exact: true });
  await apply.focus();
  await page.keyboard.press("Enter");
  await expect(apply).not.toBeFocused();
  await reply();
  await expect(apply).toBeDisabled();
  await expect(memory).toBeFocused();
});

test("거절된 적용 뒤 초점이 칸으로 돌아와도 누르고 있던 Enter의 반복은 다시 보내지 않는다", async ({ page }) => {
  const { memory } = await openQueuedPolicy(page);
  await page.evaluate(() => {
    const count = window as unknown as { policyRequests: number; refuse(): void };
    count.policyRequests = 0;
    const refused = new Promise<void>(resolve => { count.refuse = resolve; });
    (window.__mockDaemon!.client as MockDaemonClient).workloadUpdatePolicy = async () => {
      count.policyRequests++;
      await refused;
      throw new Error("refused");
    };
  });
  const requests = () => page.evaluate(() => (window as unknown as { policyRequests: number }).policyRequests);
  await memory.focus();
  await page.keyboard.down("Enter");
  await expect(memory).not.toBeFocused();
  await page.evaluate(() => (window as unknown as { refuse(): void }).refuse());
  await expect(memory).toBeFocused();
  // 키를 떼지 않은 채 이어지는 반복 입력.
  for (let i = 0; i < 5; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await requests()).toBe(1);
  // 새로 누른 Enter는 다시 시도한다.
  await page.keyboard.press("Enter");
  await expect.poll(requests).toBe(2);
});

test("응답보다 먼저 작업이 대기열에서 빠지면 초점은 대기열 목록으로 간다", async ({ page }) => {
  const { entry, memory, reply } = await openQueuedPolicy(page);
  await memory.press("Enter");
  await expect(memory).not.toBeFocused();
  await admit(page);
  await expect(entry).toHaveCount(0);
  const list = page.locator(".queue-list");
  await expect(list).toBeFocused();
  await reply();
  await expect(list).toBeFocused();
});

test("작업 상태 변경이 대기열 변경보다 먼저 따로 닿아도 적용하던 초점은 대기열 목록으로 간다", async ({ page }) => {
  const { memory, reply } = await openQueuedPolicy(page);
  const release = await holdEvents(page, ["queue.changed"]);
  await memory.press("Enter");
  await expect(memory).not.toBeFocused();
  await admit(page);
  // 상태 변경만 닿은 사이: 행은 아직 대기열에 있고 자원 변경 단추와 폼만 사라졌다.
  const rows = page.locator(".queue-list .queue-entry");
  await expect(rows.getByRole("button", { name: /자원 변경/ })).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  const list = page.locator(".queue-list");
  await expect(list).toBeFocused();
  await release();
  await expect(rows).toHaveCount(0);
  await expect(list).toBeFocused();
  await reply();
  await expect(list).toBeFocused();
});

test("다른 기기가 대기 작업을 취소해 행이 사라지면 칸에 있던 초점은 대기열 목록으로 간다", async ({ page }) => {
  const { entry, memory } = await openQueuedPolicy(page);
  await memory.focus();
  await elsewhere(page, "cancel");
  await expect(entry).toHaveCount(0);
  await expect(page.locator(".queue-list")).toBeFocused();
});

for (const from of ["칸", "자원 변경 단추", "적용 중"] as const) {
  test(`대기 작업이 여럿일 때 다른 기기가 정책을 '필수'로 바꿔 편집기만 사라지면 초점(${from})은 같은 자리의 행으로 간다`, async ({ page }) => {
    const { rows, entry, memory, reply } = await openQueuedPolicy(page, ["npm", "make", "cargo"]);
    const toggle = entry.getByRole("button", { name: /자원 변경/ });
    if (from === "적용 중") {
      await memory.press("Enter");
      await expect(memory).not.toBeFocused();
    } else await (from === "칸" ? memory : toggle).focus();
    await elsewhere(page, "require");
    await expect(toggle).toHaveCount(0);
    // 행은 셋 그대로고, 초점은 목록 머리가 아니라 편집하던 둘째 행에 있다.
    await expect(rows).toHaveCount(3);
    const row = rows.nth(1);
    await expect(row).toContainText("make");
    await expect(row).toBeFocused();
    await reply();
    await expect(row).toBeFocused();
    // 같은 자리에서 이어 간다 — Tab은 첫 행이 아니라 이 행의 취소 단추로 간다.
    await page.keyboard.press("Tab");
    await expect(entry.getByRole("button", { name: /취소/ })).toBeFocused();
  });
}

test("편집기만 사라질 때 같은 행의 취소 단추에 있던 초점은 그대로 둔다", async ({ page }) => {
  const { entry } = await openQueuedPolicy(page);
  const cancel = entry.getByRole("button", { name: /취소/ });
  await cancel.focus();
  await elsewhere(page, "require");
  await expect(entry.getByRole("button", { name: /자원 변경/ })).toHaveCount(0);
  await expect(cancel).toBeFocused();
});
