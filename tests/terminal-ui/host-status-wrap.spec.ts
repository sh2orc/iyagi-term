import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ viewport: { width: 620, height: 720 } });

test("remote host statuses remain visible in a narrow window with long names", async ({ page }) => {
  await prepare(page);
  const names = ["Alpha development host", "Beta build host", "verylonghostname".repeat(8)];
  await page.evaluate((hostNames) => {
    hostNames.forEach((name, index) => window.__mockHosts!.add(String(index + 1).repeat(64), name));
  }, names);

  const bar = page.locator(".hosts-status");
  await expect(bar.locator("span")).toHaveCount(4, { timeout: 10_000 }); // local plus three remote hosts
  for (const name of names) await expect(bar.getByText(name, { exact: false })).toBeVisible();

  const layout = await bar.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
      items: [...element.querySelectorAll("span")].map((item) => {
        const rect = item.getBoundingClientRect();
        return { left: rect.left - box.left, right: rect.right - box.right, width: item.clientWidth, scrollWidth: item.scrollWidth };
      }),
    };
  });
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width + 1);
  for (const item of layout.items) {
    expect(item.left).toBeGreaterThanOrEqual(-1);
    expect(item.right).toBeLessThanOrEqual(1);
    expect(item.scrollWidth).toBeLessThanOrEqual(item.width + 1);
  }
});

test.describe("모바일 호스트 연결 진단", () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, locale: "ko-KR" });

  test("호스트 연결의 펼치기와 입력란은 44px 터치 영역의 아래쪽에서도 동작한다", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "호스트 관리", exact: true }).tap();
    const join = page.locator(".mobile-home .host-join");
    const manual = join.locator("details:last-child");
    await manual.locator("summary").tap();
    const targets = join.locator("summary:visible, input:visible, button:visible");
    const small = await targets.evaluateAll(elements => elements.map(el => {
      const { width, height } = el.getBoundingClientRect();
      return { tag: el.tagName, width, height };
    }).filter(box => Math.min(box.width, box.height) < 44));
    expect(small).toEqual([]);
    const address = manual.locator("input").nth(1);
    await address.tap({ position: { x: 20, y: 40 } });
    await expect(address).toBeFocused();
    await manual.locator("summary").tap({ position: { x: 20, y: 40 } });
    await expect(address).toBeHidden();
  });

  test("수동 연결 실패 안내와 재시도 버튼이 한 화면에 보인다", async ({ page }) => {
    await page.goto("/");
    const home = page.locator(".mobile-home");
    await expect(home).toBeVisible();
    await page.evaluate(async () => {
      const { HostClientManager } = await import("/src/features/bridge/hostClients.ts");
      HostClientManager.prototype.add = async ({ pairing_code }) => {
        if (pairing_code !== "CDEFG234") throw new Error("pairing failed");
      };
    });
    await home.getByRole("button", { name: "호스트 관리", exact: true }).tap();
    const manual = home.locator(".host-join details:last-child");
    await manual.locator("summary").tap();
    const inputs = manual.locator("input");
    await inputs.nth(0).fill("ab".repeat(32));
    await inputs.nth(1).fill("100.64.0.1:47391");
    await inputs.nth(2).fill("ABCDE234");
    const submit = manual.getByRole("button", { name: "연결하고 추가" });
    await submit.tap();
    const message = home.locator(".hosts-panel").getByRole("alert");
    await expect(message).toContainText("새 초대 코드");
    await expect(message).toBeInViewport({ ratio: 1, timeout: 1500 });
    await expect(submit).toBeInViewport({ ratio: 1 });
    await expect(inputs.nth(1)).toHaveValue("100.64.0.1:47391");
    await inputs.nth(2).fill("CDEFG234");
    await submit.tap();
    await expect(message).toHaveCount(0);
    await expect(inputs.nth(1)).toHaveValue("");
  });

  test("390×844 홈에서 끝자리만 다른 호스트 이름을 관리 목록에서 구별하고 진단을 연다", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const home = page.locator(".mobile-home");
    await expect(home).toBeVisible();
    const names = ["production-seoul-build-runner-01", "production-seoul-build-runner-02"];
    await page.evaluate(names => names.forEach((name, i) => window.__mockHosts!.add("build-" + i, name)), names);
    const manage = home.getByRole("button", { name: "호스트 관리", exact: true });
    await manage.tap();
    for (const [i, name] of names.entries()) {
      const row = home.locator(`.host-row[data-host-id="build-${i}"]`);
      const field = row.locator(".host-row-main input");
      await expect(field).toHaveValue(name);
      await field.scrollIntoViewIfNeeded();
      await expect(field).toBeInViewport({ ratio: 1 });
      expect(await field.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    const second = home.locator('.host-row[data-host-id="build-1"]');
    await second.getByRole("button", { name: /연결 진단/ }).tap();
    await expect(second.locator(".host-probe")).toBeVisible();
    expect(await home.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  });

  test("등록된 호스트의 긴 IPv6 주소와 포트가 말줄임 없이 보인다", async ({ page }) => {
    await page.goto("/");
    const home = page.locator(".mobile-home");
    await expect(home).toBeVisible();
    const address = "[fd7a:115c:a1e0:abcd:1234:5678:90ab:cdef]:47391";
    await page.evaluate(addr => window.__mockHosts!.add("ab".repeat(32), "Build", addr), address);
    await home.getByRole("button", { name: "호스트 관리", exact: true }).tap();
    const detail = home.locator(".host-row-main small", { hasText: address });
    await expect(detail).toHaveText(address);
    for (const width of [320, 360, 390]) {
      await page.setViewportSize({ width, height: 640 });
      await detail.scrollIntoViewIfNeeded();
      expect(await detail.evaluate(el => el.scrollWidth - el.clientWidth), `${width}px 주소 잘림`).toBeLessThanOrEqual(1);
      expect(await home.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await expect(detail).toBeInViewport({ ratio: 1 });
    }
  });

  test("호스트 조회 오류에 긴 식별자가 있어도 가로 스크롤 없이 재시도할 수 있다", async ({ page }) => {
    await page.goto("/");
    const home = page.locator(".mobile-home");
    const card = home.locator(".mobile-host-card").first();
    await expect(card).toBeVisible();
    const message = "Host unavailable: " + "ab".repeat(32);
    await page.evaluate(error => {
      const client = window.__mockDaemon!.client;
      const snapshot = client.systemSnapshot.bind(client);
      client.systemSnapshot = async () => {
        client.systemSnapshot = snapshot;
        throw new Error(error);
      };
      document.dispatchEvent(new Event("visibilitychange"));
    }, message);
    const alert = card.getByRole("alert");
    await expect(alert).toHaveText(message);
    const retry = card.getByRole("button", { name: "재시도", exact: true });
    for (const width of [320, 360, 375]) {
      await page.setViewportSize({ width, height: 568 });
      expect(await home.evaluate(el => el.scrollWidth - el.clientWidth), `${width}px 홈 가로 넘침`).toBeLessThanOrEqual(1);
      await expect(alert).toBeInViewport({ ratio: 1 });
      await expect(retry).toBeInViewport({ ratio: 1 });
    }
    await retry.tap();
    await expect(alert).toHaveCount(0);
  });

  test("공백 없는 긴 호스트명이 있어도 진단 결과와 다시 연결 버튼이 화면 안에 남는다", async ({ page }) => {
    await page.goto("/");
    const home = page.locator(".mobile-home");
    await expect(home).toBeVisible();
    const id = "cd".repeat(32);
    const name = "productionBuildRunnerSouthKoreaEnterpriseIntegration";
    await page.evaluate(({ id, name }) => {
      window.__mockHosts!.add(id, name);
      window.__mockHosts!.setConnected(id, false);
    }, { id, name });
    const header = home.locator(".mobile-host-card header", { hasText: name });
    await expect(header.getByRole("heading")).toHaveText(name);
    // 호스트 관리 패널의 스타일이 아직 로드되지 않은 첫 화면도 확인한다.
    expect(await home.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(home.locator(".mobile-host-card button.primary").first()).toBeInViewport({ ratio: 1 });
    await home.getByRole("button", { name: "호스트 관리", exact: true }).tap();
    const row = home.locator(`.host-row[data-host-id="${id}"]`);
    await row.getByRole("button", { name: /연결 진단/ }).tap();
    const report = row.locator(".host-probe");
    const retry = report.getByRole("button", { name: "다시 연결" });
    await expect(report).toContainText("터미널 연결이 일부 끊어졌습니다");

    for (const [width, height] of [[320, 568], [360, 640], [375, 667]]) {
      await page.setViewportSize({ width, height });
      const overflow = await home.evaluate(el => el.scrollWidth - el.clientWidth);
      expect(overflow, `${width}px 호스트 상세 가로 넘침`).toBeLessThanOrEqual(1);
      await report.scrollIntoViewIfNeeded();
      await expect(report).toBeInViewport({ ratio: 0.99 });
      await expect(retry).toBeInViewport({ ratio: 1 });
    }

    await page.evaluate(id => window.__mockHosts!.setConnected(id, true), id);
    await retry.tap();
    await expect(report).toContainText("데몬이 응답했습니다.");
    await expect(retry).toHaveCount(0);
    await report.getByRole("button", { name: "진단 닫기" }).tap();
    await expect(report).toHaveCount(0);
  });
});

test("320×667에서 호스트 이름 저장 실패 후 입력란에서 Enter로 다시 저장한다", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
  });
  await page.goto("/");
  const manage = page.getByRole("button", { name: "호스트 관리", exact: true });
  await expect(manage).toBeVisible();
  const calls = await page.evaluateHandle(async () => {
    window.__mockHosts!.add("host-a", "Build");
    const path = "/src/features/bridge/ipc.ts";
    const { tauriIpcAdapter } = await import(path);
    const requests: unknown[] = [];
    tauriIpcAdapter.invoke = async (cmd: string, params: { hostId: string; name: string }) => {
      if (cmd !== "hosts_rename") throw new Error(cmd);
      requests.push(params);
      if (requests.length === 1) {
        await new Promise<void>(resolve => window.addEventListener("reject-rename", () => resolve(), { once: true }));
        throw new Error("rename failed");
      }
      return { host_id: params.hostId, name: params.name, direct_addr: "127.0.0.1:47391",
        color: "#5b8def", control_alive: true, data_alive: true };
    };
    return requests;
  });
  await manage.press("Enter");
  const field = page.locator('[data-host-id="host-a"] input');
  await expect(field).toHaveValue("Build");
  await field.press("ControlOrMeta+a");
  await page.keyboard.insertText("빌드 서버");
  await page.keyboard.down("Enter");
  await expect(field).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("reject-rename")));
  const error = page.getByRole("alert").filter({ hasText: "rename failed" });
  await expect(error).toBeInViewport();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("빌드 서버");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await calls.jsonValue()).toHaveLength(1);
  await page.keyboard.press("Enter");
  await expect(field).toHaveAccessibleName("빌드 서버의 표시 이름");
  await expect(error).toHaveCount(0);
  const request = { hostId: "host-a", name: "빌드 서버" };
  expect(await calls.jsonValue()).toEqual([request, request]);
});

test("320×667에서 호스트 제거 실패 후 같은 행에서 재시도하고 목록으로 돌아간다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
  });
  await page.goto("/");
  const manage = page.getByRole("button", { name: "호스트 관리", exact: true });
  await expect(manage).toBeVisible();
  const calls = await page.evaluateHandle(async () => {
    window.__mockHosts!.add("host-a", "Build");
    window.__mockHosts!.add("host-b", "Test");
    const path = "/src/features/bridge/ipc.ts";
    const { tauriIpcAdapter } = await import(path);
    const ids: string[] = [];
    tauriIpcAdapter.invoke = async (command: string, params: { hostId: string }) => {
      if (command !== "hosts_remove") throw new Error(command);
      ids.push(params.hostId);
      if (ids.length === 1) {
        await new Promise<void>(resolve => window.addEventListener("reject-remove", () => resolve(), { once: true }));
        throw new Error("remove failed");
      }
      return true;
    };
    return ids;
  });
  await manage.press("Enter");
  const draft = page.locator('.host-invite-field input[type="password"]');
  await draft.fill("draft");
  const row = page.locator('.host-row[data-host-id="host-b"]');
  const remove = row.getByRole("button", { name: /^제거: Test/ });
  const confirm = row.getByRole("button", { name: /^호스트 제거 확인: Test/ });
  await remove.press("Enter");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(remove).toBeFocused();
  expect(await calls.jsonValue()).toEqual([]);

  await page.keyboard.press("Enter");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await page.keyboard.press("Enter");
  await expect(confirm).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("reject-remove")));
  await expect(row.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(confirm).toBeFocused();
  await expect(draft).toHaveValue("draft");
  await page.keyboard.press("Enter");
  await expect(row).toHaveCount(0);
  await expect(page.locator(".host-local button")).toBeFocused();
  await expect(page.locator('.host-row[data-host-id="host-a"]')).toBeVisible();
  await expect(draft).toHaveValue("draft");
  expect(await calls.jsonValue()).toEqual(["host-b", "host-b"]);
});
