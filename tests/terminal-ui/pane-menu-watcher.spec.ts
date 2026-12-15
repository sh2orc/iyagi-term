import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 창 ⋯ 메뉴의 닫기 감시자(TerminalPane.tsx closeMenu): 닫을 때 돌려준 초점이 같은 누름 안에서 다시 비워지면 그
 * 순간 복구하고, 그 누름의 작업이 끝나면(0ms 타이머) 물러난다. 초점이 다른 컨트롤에 살아 있는 동안은 손대지
 * 않는다 — 닫은 직후 다른 컨트롤이 초점을 받으면(확인 대화상자, 다른 입력 칸, 누름의 click 처리기, 같은 키
 * 처리 안의 처리기) 그 초점은 작업이 끝난 뒤에도 그대로다.
 */

type RecordWindow = Window & {
  __typed: Array<[string, string]>;
  __watchers?: { count: number; added: number; removed: number; lifetimeMs: number[] };
};

/** 세션별로 받은 입력을 기록한다. */
async function record(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    (window as unknown as RecordWindow).__typed = [];
    const input = client.sessionInput.bind(client);
    client.sessionInput = async (params) => {
      const bytes = Uint8Array.from(atob(params.data_b64), (char) => char.charCodeAt(0));
      (window as unknown as RecordWindow).__typed.push([params.session_id, new TextDecoder().decode(bytes)]);
      return input(params);
    };
  });
}

/** 터미널들이 지금까지 받은 글. */
const typedAll = (page: Page): Promise<Array<[string, string]>> => page.evaluate(
  () => (window as unknown as RecordWindow).__typed ?? [],
);

/** 키보드 초점이 어디 있는가 — 몸통, 시험용 입력 칸, 대화상자 안, 어느 창의 터미널. */
const activeIn = (page: Page): Promise<string> => page.evaluate(() => {
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body) return "body";
  if (active.id === "focus-probe") return "probe";
  if (active.closest('[role="dialog"]')) return "dialog";
  if (active.classList.contains("xterm-helper-textarea")) return `terminal:${active.closest("[data-leaf-id]")?.getAttribute("data-leaf-id")}`;
  return `${active.tagName.toLowerCase()}.${String(active.className).split(" ")[0]}`;
});

const focusedLeaf = (page: Page): Promise<string | null> => page.evaluate(() =>
  document.activeElement?.classList.contains("xterm-helper-textarea")
    ? document.activeElement.closest("[data-leaf-id]")?.getAttribute("data-leaf-id") ?? null
    : null);

function pane(page: Page, leafId: string): Locator {
  return page.locator(`.terminal-pane[data-leaf-id="${leafId}"]`);
}

function sessionOf(page: Page, leafId: string): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().panes[${JSON.stringify(leafId)}]?.sessionId ?? null)`);
}

interface Scene { left: string; right: string; leftSession: string; rightSession: string }

/** 창 둘(가로 분할) — 왼쪽 A에 이어 오른쪽 B가 새로 열리고 B의 터미널에 초점이 있다. */
async function scene(page: Page): Promise<Scene> {
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const live = page.locator('.terminal-pane:has(.pane-body[data-phase="live"])');
  await expect(live).toHaveCount(1);
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(live).toHaveCount(2);
  const left = (await page.locator(".terminal-pane").nth(0).getAttribute("data-leaf-id"))!;
  const right = (await page.locator(".terminal-pane").nth(1).getAttribute("data-leaf-id"))!;
  await expect.poll(() => sessionOf(page, left)).not.toBeNull();
  await expect.poll(() => sessionOf(page, right)).not.toBeNull();
  await expect.poll(() => focusedLeaf(page)).toBe(right);
  await record(page);
  return { left, right, leftSession: (await sessionOf(page, left))!, rightSession: (await sessionOf(page, right))! };
}

/** `origin`대로 왼쪽 창의 ⋯ 메뉴를 연다 — 마우스: 치다가 단추를 누른다(초점은 터미널에 남는다), 키보드: 단추에 초점을 둔 채 Enter. */
async function openMenu(page: Page, current: Scene, origin: "keyboard" | "mouse"): Promise<void> {
  if (origin === "mouse") {
    await pane(page, current.left).locator(".terminal-view").click();
    await expect.poll(() => focusedLeaf(page)).toBe(current.left);
    await pane(page, current.left).locator(".pane-menu").click();
  } else {
    await pane(page, current.left).locator(".pane-menu").focus();
    await page.keyboard.press("Enter");
  }
  await expect(page.getByRole("menu")).toBeVisible();
}

/** 그 작업이 끝난 뒤 — 프레임 두 장과 0ms 타이머까지 지나간다. */
const afterTask = (page: Page): Promise<void> => page.evaluate(() => new Promise<void>((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => { setTimeout(resolve, 0); }));
}));

/** 어느 화면 요소든 될 수 있는 입력 칸 하나 — "다른 컨트롤". */
async function addProbe(page: Page): Promise<Locator> {
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.id = "focus-probe";
    input.setAttribute("aria-label", "focus probe");
    input.style.cssText = "position:fixed;top:2px;right:160px;z-index:2147483647;width:120px;height:22px;background:#fff;color:#000;border:2px solid #c00;";
    document.body.appendChild(input);
  });
  return page.locator("#focus-probe");
}

/** 문서에 붙는 capture focusout 감시자(닫기 감시자)를 센다 — 붙고 떨어진 횟수와 산 시간. */
async function countWatchers(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as RecordWindow;
    w.__watchers = { count: 0, added: 0, removed: 0, lifetimeMs: [] };
    const state = w.__watchers;
    const addedAt: number[] = [];
    const add = document.addEventListener.bind(document);
    const remove = document.removeEventListener.bind(document);
    const isWatcher = (type: string, options: unknown): boolean =>
      type === "focusout" && (options === true || (typeof options === "object" && options !== null && (options as AddEventListenerOptions).capture === true));
    document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) => {
      if (isWatcher(type, options)) { state.count += 1; state.added += 1; addedAt.push(performance.now()); }
      add(type, listener, options as boolean);
    }) as Document["addEventListener"];
    document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions | boolean) => {
      if (isWatcher(type, options)) { state.count -= 1; state.removed += 1; state.lifetimeMs.push(Math.round((performance.now() - (addedAt.shift() ?? performance.now())) * 10) / 10); }
      remove(type, listener, options as boolean);
    }) as Document["removeEventListener"];
  });
}

const watchers = (page: Page): Promise<{ count: number; added: number; removed: number; lifetimeMs: number[] }> => page.evaluate(
  () => (window as unknown as RecordWindow).__watchers!,
);

for (const origin of ["mouse", "keyboard"] as const) {
  test(`${origin}(으)로 연 메뉴에서 닫기 — 확인 대화상자가 초점을 갖고 작업이 끝난 뒤에도 그대로다`, async ({ page }) => {
    const current = await scene(page);
    await openMenu(page, current, origin);
    const close = page.getByRole("menuitem", { name: "터미널 창 닫기" });
    if (origin === "keyboard") {
      await close.focus();
      await page.keyboard.press("Enter");
    } else {
      await close.click();
    }
    const dialog = page.locator('[role="dialog"][data-kind="close-panes"]');
    await expect(dialog).toBeVisible();
    await afterTask(page);
    expect(await activeIn(page)).toBe("dialog");
    // 친 글은 어느 터미널에도 가지 않고 초점은 대화상자에 머문다.
    await page.keyboard.type("x");
    await afterTask(page);
    expect(await activeIn(page)).toBe("dialog");
    expect(await typedAll(page)).toEqual([]);
    // 대화상자를 닫는 것은 이제 메뉴의 일이 아니다 — 초점은 대화상자가 열릴 때 있던 자리로 돌아간다(기존 규칙):
    // 마우스로 연 사람은 보던 터미널, 키보드로 연 사람은 연 단추.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    if (origin === "mouse") await expect.poll(() => focusedLeaf(page)).toBe(current.left);
    else await expect(pane(page, current.left).locator(".pane-menu")).toBeFocused();
  });

  test(`${origin}(으)로 연 메뉴 — 머리글을 눌러 닫은 직후(그 누름의 click에서) 다른 컨트롤이 초점을 받으면 유지된다`, async ({ page }) => {
    const current = await scene(page);
    const probe = await addProbe(page);
    await page.evaluate((leafId) => {
      document.querySelector(`.terminal-pane[data-leaf-id="${leafId}"] .pane-title`)!.addEventListener("click", () => {
        (document.getElementById("focus-probe") as HTMLInputElement).focus();
      }, { once: true });
    }, current.right);
    await openMenu(page, current, origin);
    await pane(page, current.right).locator(".pane-title").click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await afterTask(page);
    expect(await activeIn(page)).toBe("probe");
    await page.keyboard.type("x");
    await expect(probe).toHaveValue("x");
    expect(await typedAll(page)).toEqual([]);
  });

  test(`${origin}(으)로 연 메뉴 — Esc로 닫을 때 같은 키 처리에서 다른 컨트롤이 초점을 받으면 유지된다`, async ({ page }) => {
    const current = await scene(page);
    const probe = await addProbe(page);
    await openMenu(page, current, origin);
    // 메뉴의 키 처리기가 전파를 막으니 capture 단계에서 받는다. 초점은 마이크로태스크에서 옮긴다 — 엔진마다
    // 메뉴의 처리기보다 앞서 옮겨 가거나(Chromium) 그 뒤에 옮겨 간다(WebKit), 어느 쪽이든 그대로 남아야 한다.
    await page.evaluate(() => {
      const handOff = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        document.removeEventListener("keydown", handOff, true);
        queueMicrotask(() => { (document.getElementById("focus-probe") as HTMLInputElement).focus(); });
      };
      document.addEventListener("keydown", handOff, true);
    });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await afterTask(page);
    expect(await activeIn(page)).toBe("probe");
    await page.keyboard.type("x");
    await expect(probe).toHaveValue("x");
    expect(await typedAll(page)).toEqual([]);
  });
}

test("메뉴를 열어 둔 채 다른 입력 칸을 누르면 메뉴가 닫히고 그 칸의 초점이 유지된다 — 작업이 끝난 뒤 그 칸이 초점을 잃어도 메뉴는 나서지 않는다", async ({ page }) => {
  const current = await scene(page);
  const probe = await addProbe(page);
  await openMenu(page, current, "mouse");
  await probe.click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await afterTask(page);
  expect(await activeIn(page)).toBe("probe");
  await page.keyboard.type("x");
  await expect(probe).toHaveValue("x");
  expect(await typedAll(page)).toEqual([]);
  await page.evaluate(() => { if (document.activeElement !== document.body) (document.activeElement as HTMLElement).blur(); });
  await afterTask(page);
  expect(await activeIn(page)).toBe("body");
  expect(await typedAll(page)).toEqual([]);
});

/** 0ms 타이머(감시자를 걷는 작업의 끝)을 `delay`만큼 미룬다 — 주 스레드가 바빠 작업 끝이 밀린 상태. 돌려주는 함수로 원복한다. */
async function delayEndOfTask(page: Page, delay: number): Promise<() => Promise<void>> {
  await page.evaluate((ms) => {
    const w = window as unknown as { __realSetTimeout?: typeof setTimeout };
    w.__realSetTimeout = window.setTimeout;
    window.setTimeout = ((handler: TimerHandler, time?: number, ...rest: unknown[]) =>
      w.__realSetTimeout!(handler, time === 0 ? ms : time, ...rest)) as typeof setTimeout;
  }, delay);
  return () => page.evaluate(() => {
    const w = window as unknown as { __realSetTimeout?: typeof setTimeout };
    if (w.__realSetTimeout) window.setTimeout = w.__realSetTimeout;
    delete w.__realSetTimeout;
  });
}

test("감시자가 살아 있는 동안(작업 끝이 밀린 동안) 다른 입력 칸을 누르면 그 칸이 초점을 가진다 — 브라우저가 옮기는 초점을 가로채지 않는다", async ({ page }) => {
  const current = await scene(page);
  const probe = await addProbe(page);
  const restore = await delayEndOfTask(page, 4_000);
  try {
    await openMenu(page, current, "mouse");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect.poll(() => activeIn(page)).toBe(`terminal:${current.left}`);
    // 닫은 누름의 감시자는 아직 문서에 붙어 있다(Chromium은 0ms 타이머를 다음 입력 뒤에야 돌린다 — 16ms까지 봤다).
    await probe.click();
    await page.keyboard.type("x");
    await expect(probe).toHaveValue("x");
    expect(await typedAll(page)).toEqual([]);
    expect(await activeIn(page)).toBe("probe");
    // 다른 요소로 옮겨간 뒤에는 그 입력 칸이 초점을 잃어도 메뉴는 나서지 않는다.
    await page.evaluate(() => { if (document.activeElement !== document.body) (document.activeElement as HTMLElement).blur(); });
    await afterTask(page);
    expect(await activeIn(page)).toBe("body");
  } finally {
    await restore();
  }
});

test("감시자의 수명 — 닫을 때 문서에 하나 붙고 그 누름의 작업이 끝나면 떨어진다", async ({ page }) => {
  const current = await scene(page);
  await countWatchers(page);
  const before = await watchers(page);
  await openMenu(page, current, "mouse");
  await pane(page, current.right).locator(".pane-title").click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await afterTask(page);
  const after = await watchers(page);
  expect(after.added - before.added).toBe(1);
  expect(after.removed - before.removed).toBe(1);
  expect(after.count).toBe(before.count);
  console.log("WATCHER lifetimeMs", JSON.stringify(after.lifetimeMs));
});
