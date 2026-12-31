import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test("처음 쓰는 사람이 CLI에 로그인하고 키보드로 작업을 시작해 통합 관제에서 상태를 확인한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  // 첫 터미널이 폴더를 알려 주기 전에 작성 화면을 연다. 이때 쓴 초안도 로그인 뒤 이어져야 한다.
  const firstFolder = (cwd: string | null) => page.evaluate(async ([path, cwd]) => {
    const store = (await import(/* @vite-ignore */ path!)).useWorkbenchStore, { panes, focusedLeafId } = store.getState();
    store.setState({ panes: { ...panes, [focusedLeafId]: { ...panes[focusedLeafId], cwd, project: null } } });
  }, ["/src/store/workbenchStore.ts", cwd] as const);
  await firstFolder(null);
  await page.evaluate(() => {
    localStorage.removeItem("iyagi.missionCrew.v1");
    // 설치된 CLI는 아직 로그인하지 않은 Codex 하나뿐이다.
    const { client } = window.__mockDaemon!;
    const detect = client.runtimeDetect.bind(client);
    client.runtimeDetect = async () => ({ runtimes: (await detect()).runtimes.map(cli => cli.runtime === "codex"
      ? { ...cli, login: Reflect.has(window, "signedIn") ? "found" : "not_found" }
      : { ...cli, program: "", version: null, installation: "not_found", grade: "not_installed", alt_models: [] }) });
    // 기본 모의 데몬에는 진행 요약이 없다. 실제 데몬처럼 지금의 할 일 기록에서 센다.
    client.missionProgress = async ({ mission_ids }) => ({ items: await Promise.all(mission_ids.map(async mission_id => {
      const { entities } = await client.missionSnapshot({ mission_id, snapshot_id: null, cursor: null });
      const tasks = entities.flatMap(e => e.kind === "task" ? [e.value] : []);
      const running = tasks.filter(task => task.state === "running");
      return {
        mission_id, revision: window.__mockDaemon!.missions().find(m => m.id === mission_id)!.revision,
        total: tasks.length, done: 0, running: running.length, automatic_wait: 0,
        awaiting_input: tasks.filter(task => task.state === "awaiting_input").length,
        current_task: running[0]?.title ?? null, running_binding_ids: running.map(task => task.binding_id!),
      };
    })) });
  });
  const goal = page.getByTestId("create-goal");
  const submit = page.getByTestId("create-submit");
  await page.getByTestId("new-mission-button").press("Enter");
  await goal.fill("빌드 확인");
  const location = page.getByTestId("create-location");
  if (!await location.evaluate((el: HTMLDetailsElement) => el.open)) await location.locator("summary").press("Enter");
  await page.getByTestId("create-repo").fill("/repo");
  await page.getByRole("button", { name: "Codex 로그인" }).press("Enter");
  await expect(page.getByTestId("mission-create")).toHaveCount(0);
  const signIn = page.locator(".terminal-pane").filter({ hasText: "Codex" });
  await expect(signIn.locator(".pane-body[data-phase=live]")).toBeVisible();

  // CLI가 로그인을 마치고 끝난다.
  await page.evaluate(async path => {
    Reflect.set(window, "signedIn", true);
    const { panes, focusedLeafId } = (await import(/* @vite-ignore */ path)).useWorkbenchStore.getState();
    (window.__mockDaemon!.client as unknown as { killSession(id: string): void }).killSession(panes[focusedLeafId].sessionId);
  }, "/src/store/workbenchStore.ts");
  await expect(signIn).toHaveCount(0);
  await firstFolder("/home");
  await page.getByTestId("new-mission-button").press("Enter");
  await expect(goal).toHaveValue("빌드 확인");
  await expect(page.getByTestId("create-repo")).toHaveValue("/repo");
  await expect(page.getByTestId("swarm-codex")).toBeChecked();
  await expect(submit).toBeEnabled();
  await submit.press("Enter");

  // 시작 버튼이 사라져도 새 작업의 탭에서 키보드 탐색을 이어간다.
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await expect(page.getByRole("tab", { name: "빌드 확인" })).toBeFocused();
  const fleet = page.getByTestId("mission-fleet-button");
  for (let i = 0; i < 16 && !await fleet.evaluate(el => el === document.activeElement); i++) await page.keyboard.press("Tab");
  await expect(fleet).toBeFocused();
  await page.keyboard.press("Enter");
  const room = page.locator("[data-space-id]");
  await expect(room).toHaveCount(1);
  await expect(room).toContainText("빌드 확인");
  await expect(room.locator(".fleet-room-status b")).toHaveText("계획 중");
  const zone = page.locator(".fleet-zone-sign");
  await expect(zone).toContainText("실행 중 1 · 확인 필요 0");
  const now = room.locator(".fleet-now");
  await expect(now).toHaveCount(0);

  // 관제를 열어 둔 채 Codex가 일을 시작하고, 이어서 허락을 구한다. 화면은 데몬의 변경 알림만으로 바뀐다.
  const report = (state: "running" | "awaiting_input") => page.evaluate(async state => {
    const { client, missions, addAgents, openDecision } = window.__mockDaemon!;
    const [{ id, role_bindings }] = missions();
    await (state === "running" ? addAgents(id, 1) : openDecision(id, { question: "빌드 명령을 실행할까요?" }));
    const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    // 실제 데몬은 할 일·실행·결정 수를 한 번에 바꾼다.
    (client as unknown as { seedMissionEntities(id: string, entities: unknown[]): void }).seedMissionEntities(id, entities.flatMap<unknown>(e =>
      e.kind === "task" ? [{ ...e, value: { ...e.value, state, title: "빌드 계획", binding_id: role_bindings[0].primary_binding_id } }]
      : e.kind === "run" ? [{ ...e, value: { ...e.value, state } }]
      : e.kind === "mission" ? [{ ...e, value: { ...e.value, open_decision_count: state === "running" ? 0 : 1 } }] : []));
  }, state);
  await report("running");
  await expect(now).toHaveText("빌드 계획");
  await expect(room).toContainText("실행 CLI · Codex");
  await expect(zone).toContainText("실행 중 1 · 확인 필요 0");
  await report("awaiting_input");
  await expect(now).toHaveText("응답 대기 1건");
  await expect(room.locator(".fleet-room-status b")).toHaveText("결정 1");
  await expect(zone).toContainText("실행 중 0 · 확인 필요 1");
});
