import { chromium, webkit, expect, test, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Mission } from "../../src/generated/Mission";
import type { Entity } from "../../src/generated/Entity";
import type { ArtifactRef } from "../../src/generated/ArtifactRef";
import type { MissionMessageParams } from "../../src/generated/MissionMessageParams";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { harnessAddMessage, prepare, seedAndOpen } from "./helpers";

// The browser process is restarted while the fixture daemon's immutable data
// remains in the test driver. Product recovery metadata is real IndexedDB data.
type FixtureStore = {
  missionStates: Map<string, { mission: Mission; entities: Map<string, Entity>; events: unknown[] }>;
  artifacts: Map<string, { ref: ArtifactRef; bytes: Uint8Array }>;
  requests: Map<string, unknown>;
};
type ProbeWindow = Window & { __requestProbe?: () => { calls: MissionMessageParams[]; uploads: number } };

async function captureFixture(page: Page) {
  return page.evaluate(() => {
    const store = window.__mockDaemon!.client as unknown as FixtureStore;
    return {
      missions: [...store.missionStates].map(([id, value]) => [id, { ...value, entities: [...value.entities] }] as const),
      artifacts: [...store.artifacts].map(([id, value]) => [id, { ...value, bytes: [...value.bytes] }] as const),
      requests: [...store.requests],
    };
  });
}

async function restoreFixture(page: Page, fixture: Awaited<ReturnType<typeof captureFixture>>) {
  await page.evaluate(data => {
    const store = window.__mockDaemon!.client as unknown as FixtureStore;
    store.missionStates.clear(); store.artifacts.clear(); store.requests.clear();
    for (const [id, value] of data.missions) store.missionStates.set(id, { ...value, entities: new Map(value.entities) });
    for (const [id, value] of data.artifacts) store.artifacts.set(id, { ...value, bytes: new Uint8Array(value.bytes) });
    for (const [id, value] of data.requests) store.requests.set(id, value);
  }, fixture);
}

async function instrument(page: Page, loseReceipt: boolean) {
  await page.evaluate(lose => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const actual = client.missionMessage.bind(client), begin = client.artifactBegin.bind(client);
    const calls: MissionMessageParams[] = []; let uploads = 0;
    client.missionMessage = async params => {
      calls.push(structuredClone(params));
      const result = await actual(params);
      if (lose) throw new Error("저장 응답 연결이 끊어졌습니다.");
      return result;
    };
    client.artifactBegin = params => { uploads += 1; return begin(params); };
    (window as ProbeWindow).__requestProbe = () => ({ calls, uploads });
  }, loseReceipt);
}

async function storedDrafts(page: Page) {
  return page.evaluate(async () => {
    const path = "/src/features/summary/draftPersistence.ts";
    const { encryptedDraftPersistence } = await import(/* @vite-ignore */ path);
    return Object.values((await encryptedDraftPersistence("iyagi.mission-drafts.v1").load()).drafts).sort();
  });
}

async function storedRequest(page: Page, params: MissionMessageParams) {
  return page.evaluate(async p => {
    const path = "/src/features/missions/messageJournal.ts";
    const journal = await import(/* @vite-ignore */ path) as typeof import("../../src/features/missions/messageJournal");
    return journal.getMessageJournal().load(journal.messageScope(p.mission_id, p.target_task_id, p.supersedes_message_id ?? null));
  }, params);
}

for (const browserName of ["chromium", "webkit"] as const) {
test.describe(browserName, () => {
  const browser = browserName === "webkit" ? webkit : chromium;
test("재시작 후 대화별 미전송 초안을 분리해 복원한다", async ({ baseURL }) => {
  const profile = await mkdtemp(join(tmpdir(), "iyagi-unsent-"));
  const options = { headless: true, baseURL, viewport: { width: 1440, height: 900 } };
  let context = await browser.launchPersistentContext(profile, options);
  try {
    let page = await context.newPage();
    await prepare(page);
    const a = await seedAndOpen(page, { title: "대화 A", agents: 2 });
    const lead = async () => {
      const input = page.getByTestId("lead-composer");
      if (!await input.isVisible()) await page.getByTestId("toggle-lead").click();
      return input;
    };
    const first = "  첫 초안 😀\n둘째 줄  ", second = "다른 대화", task = "담당자에게만";
    await (await lead()).fill(first);
    await page.getByTestId("team-row").first().click();
    await page.getByTestId("instruct-toggle").click();
    await page.getByTestId("task-composer-input").fill(task);
    const b = await page.evaluate(async () => {
      const id = await window.__mockDaemon!.seedMission({ title: "대화 B", agents: 2 });
      window.__mockDaemon!.openMissionTab(id);
      return id;
    });
    await expect(page.getByRole("tab", { name: "대화 B" })).toHaveAttribute("aria-selected", "true");
    await (await lead()).fill(second);
    const fixture = await captureFixture(page);
    await expect.poll(() => storedDrafts(page)).toEqual([first, second, task].sort());
    await context.close();
    context = await browser.launchPersistentContext(profile, options);
    page = await context.newPage();
    await prepare(page);
    await restoreFixture(page, fixture);
    await instrument(page, false);
    for (const [id, title, text] of [[b, "대화 B", second], [a, "대화 A", first]]) {
      await page.evaluate(id => window.__mockDaemon!.openMissionTab(id), id);
      await expect(page.getByRole("tab", { name: title })).toHaveAttribute("aria-selected", "true");
      await expect(await lead()).toHaveValue(text);
    }
    await page.getByTestId("team-row").first().click();
    await page.getByTestId("instruct-toggle").click();
    await expect(page.getByTestId("task-composer-input")).toHaveValue(task);
    expect(await page.evaluate(() => (window as ProbeWindow).__requestProbe!())).toEqual({ calls: [], uploads: 0 });
    await page.getByTestId("task-composer-input").fill("");
    await expect.poll(() => storedDrafts(page)).toEqual([first, second].sort());
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

for (const layout of ["700", "zoom200"] as const) {
  for (const recipient of ["lead", "task", "replacement"] as const) {
    test(`브라우저 종료·재시작 뒤 ${recipient} 요청을 복원한다: ${layout}`, async ({ baseURL }, testInfo) => {
      const profile = await mkdtemp(join(tmpdir(), "iyagi-message-restart-"));
      const options = { headless: true, baseURL, viewport: { width: layout === "700" ? 700 : 1440, height: 900 } };
      let context = await browser.launchPersistentContext(profile, options);
      try {
        let page = await context.newPage(); await prepare(page);
        const missionId = await seedAndOpen(page, { agents: 2 });
        const sourceId = recipient === "replacement" ? await harnessAddMessage(page, missionId, { role: "user", delivery: "unknown", text: "元の指示: 외부 요청 기록 확인" }) : null;
        const selectComposer = async (fresh: boolean) => {
          if (layout === "zoom200") await page.evaluate(() => { document.body.style.zoom = "2"; });
          if (!fresh) {
            const pending = page.getByTestId("pending-messages");
            const summary = pending.locator("summary");
            await expect(summary).toHaveText("저장 확인 필요 1건");
            await summary.press("Enter");
            const row = pending.getByRole("button");
            await expect(row).toBeVisible();
            if (recipient === "replacement") await expect(row).toContainText("대체 메시지");
            await row.press("Escape");
            await expect(summary).toBeFocused();
            await summary.press("Enter");
            await row.press("Enter");
            await expect(row).toBeHidden();
            await expect(recipient === "replacement" ? page.locator(`[id="mission-message-${sourceId}"]`)
              : page.locator(".mission-workspace-content .mission-composer")).toBeFocused();
          } else if (recipient === "task") {
            await page.getByTestId("toggle-detail").click();
            await page.getByTestId("team-row").first().click();
            await page.getByTestId("instruct-toggle").click();
          } else await page.getByTestId("toggle-lead").click();
          if (recipient === "replacement") {
            const source = page.locator(`[id="mission-message-${sourceId}"]`);
            if (fresh) await source.getByTestId("message-replace-open").click();
            return { input: source.getByTestId("message-replacement-body"), send: source.getByTestId("message-replacement-send") };
          }
          return { input: page.getByTestId(recipient === "lead" ? "lead-composer" : "task-composer-input"),
            send: page.getByTestId(recipient === "lead" ? "lead-send" : "task-composer-send") };
        };
        await instrument(page, true);
        let composer = await selectComposer(true);
        const text = "再開 · 재시작 뒤에도 동일한 외부 요청을 반복하지 마세요. 😀";
        await composer.input.fill(text); await composer.send.click();
        await expect(composer.send).toHaveText("전송 결과 다시 확인");
        await expect(composer.send).toBeEnabled();
        await expect(page.getByTestId("pending-messages").locator("summary")).toHaveText("저장 확인 필요 1건");
        const first = await page.evaluate(() => (window as ProbeWindow).__requestProbe!());
        expect(first.calls).toHaveLength(1);
        const request = first.calls[0];
        expect(await storedRequest(page, request)).toEqual(request);
        expect(JSON.stringify(await storedRequest(page, request))).not.toContain(text);
        const fixture = await captureFixture(page);
        // Close the browser process and reopen the same persistent profile.
        await context.close();
        context = await browser.launchPersistentContext(profile, options);
        page = await context.newPage(); await prepare(page);
        await restoreFixture(page, fixture);
        await instrument(page, false);
        await page.evaluate(id => window.__mockDaemon!.openMissionTab(id), missionId);
        await expect(page.getByTestId("mission-page")).toBeVisible();
        composer = await selectComposer(false);
        await expect(composer.input).toHaveValue(text);
        await expect(composer.input).toBeDisabled();
        await expect(composer.send).toBeEnabled();
        expect((await page.evaluate(() => (window as ProbeWindow).__requestProbe!())).calls).toHaveLength(0);
        await composer.send.scrollIntoViewIfNeeded();
        await expect(composer.send).toBeInViewport({ ratio: 0.99 });
        if (recipient !== "replacement") {
          const note = page.getByTestId("message-receipt-note");
          await note.scrollIntoViewIfNeeded();
          await expect(note).toBeInViewport({ ratio: 0.99 });
          await expect(composer.send).toBeInViewport({ ratio: 0.99 });
        }
        const width = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
        expect(width.scroll).toBeLessThanOrEqual(width.viewport + 1);
        await page.screenshot({ path: testInfo.outputPath(`restored-${recipient}-${layout}.png`) });
        await composer.send.click();
        await expect.poll(async () => storedRequest(page, request)).toBeNull();
        await expect(page.getByTestId("pending-messages")).toHaveCount(0);
        if (recipient !== "replacement") await expect(composer.input).toHaveValue("");
        expect(await storedDrafts(page)).toEqual([]);
        const probe = await page.evaluate(() => (window as ProbeWindow).__requestProbe!());
        expect(probe.calls).toEqual([request]); expect(probe.uploads).toBe(0);
        const after = await captureFixture(page);
        expect(after.missions).toEqual(fixture.missions);
        expect(after.requests).toEqual(fixture.requests);
        expect(after.artifacts).toEqual(fixture.artifacts);
      } finally {
        await context.close();
        await rm(profile, { recursive: true, force: true });
      }
    });
  }
}

test("손상된 IndexedDB 기록은 그대로 두고 현재 미션의 정상 수신자만 표시한다", async ({ baseURL }) => {
  const process = await browser.launch({ headless: true });
  try {
    const page = await process.newPage({ baseURL });
    await prepare(page);
    const missionId = await seedAndOpen(page, { agents: 2 });
    await instrument(page, false);
    const params: MissionMessageParams = { request_id: crypto.randomUUID(), mission_id: missionId, expected_revision: "3",
      target_task_id: null, body_ref: { id: crypto.randomUUID(), sha256: "0".repeat(64), bytes: "10", media_type: "text/plain" } };
    const bad = { ...params, target_task_id: "broken" };
    await page.evaluate(async ({ params, bad }) => {
      const path = "/src/features/missions/messageJournal.ts";
      const api = await import(/* @vite-ignore */ path) as typeof import("../../src/features/missions/messageJournal");
      const journal = api.getMessageJournal();
      await journal.save(params);
      await journal.save({ ...params, mission_id: params.mission_id + "-other" });
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(api.MESSAGE_JOURNAL_DB);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("pending", "readwrite");
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onabort = () => { db.close(); reject(tx.error); };
          tx.objectStore("pending").put({ version: -1, params: bad }, api.messageScope(bad.mission_id, bad.target_task_id));
        };
      });
      window.dispatchEvent(new Event("focus"));
    }, { params, bad });
    const list = page.getByTestId("pending-messages");
    await expect(list.locator("summary")).toHaveText("저장 확인 필요 1건");
    await list.locator("summary").click();
    await expect(list.getByRole("alert")).toContainText("복구 기록 1건");
    await expect(list.getByRole("listitem")).toHaveText(["Lead 대화"]);
    await expect(storedRequest(page, bad)).rejects.toThrow(/Invalid message recovery record/);
    expect(await storedRequest(page, params)).toEqual(params);
    expect(await page.evaluate(() => (window as ProbeWindow).__requestProbe!())).toEqual({ calls: [], uploads: 0 });
  } finally { await process.close(); }
});

test("서로 다른 창의 IndexedDB transaction은 같은 수신자의 요청 하나만 저장한다", async ({ baseURL }) => {
  const browserProcess = await browser.launch({ headless: true });
  const context = await browserProcess.newContext({ baseURL });
  try {
  const page = await context.newPage();
  await prepare(page);
  const other = await context.newPage(); await prepare(other);
  const id = crypto.randomUUID();
  const params: MissionMessageParams = { request_id: crypto.randomUUID(), mission_id: id, expected_revision: "3", target_task_id: null,
    body_ref: { id: crypto.randomUUID(), sha256: "0".repeat(64), bytes: "10", media_type: "text/plain" } };
  const second = { ...params, request_id: crypto.randomUUID() };
  const save = (window: Page, p: MissionMessageParams) => window.evaluate(async request => {
    const path = "/src/features/missions/messageJournal.ts";
    const api = await import(/* @vite-ignore */ path) as typeof import("../../src/features/missions/messageJournal");
    try { await api.createMessageJournal().save(request); return "saved"; }
    catch (error) { if (error instanceof api.PendingMessageConflict) return "conflict"; throw error; }
  }, p);
  const results = await Promise.all([save(page, params), save(other, second)]);
  expect(results.sort()).toEqual(["conflict", "saved"]);
  const stored = await storedRequest(page, params);
  expect([params.request_id, second.request_id]).toContain(stored!.request_id);
  const loser = stored!.request_id === params.request_id ? second : params;
  const clearResult = await other.evaluate(async request => {
    const path = "/src/features/missions/messageJournal.ts";
    const api = await import(/* @vite-ignore */ path) as typeof import("../../src/features/missions/messageJournal");
    try { await api.createMessageJournal().forget(request); return "cleared"; }
    catch (error) { if (error instanceof api.PendingMessageConflict) return "conflict"; throw error; }
  }, loser);
  expect(clearResult).toBe("conflict");
  expect(await storedRequest(other, params)).toEqual(stored);
  await other.close();
  } finally { await browserProcess.close(); }
});

});
}
