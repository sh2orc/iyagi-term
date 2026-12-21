import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen, tabTo } from "./helpers";

async function openTeam(page: Page, missingBuilder = false) {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  await page.setViewportSize({ width: 320, height: 667 });
  const fixture = await page.evaluateHandle(async ({ id, missingBuilder }) => {
    const path = "/src/features/missions/configuration.ts";
    const { newBinding }: typeof import("../../src/features/missions/configuration") = await import(path);
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const bindings = ["First", "Second"].map(label => {
      const binding = newBinding();
      binding.label = label;
      binding.runtime_version = "ui-fixture-v1";
      binding.checked_at = "2026-09-16T00:00:00Z";
      for (const capability of Object.values(binding.capabilities)) capability.supported = true;
      return binding;
    });
    client.bindingList = async () => ({ bindings });
    const mission = client.missions.find(m => m.id === id)!;
    const roles = ["lead", "builder", "reviewer"] as const;
    client.seedMissionEntities(id, [{ kind: "mission", value: {
      ...mission,
      policy: { ...mission.policy, allowed_roles: [...roles], allowed_binding_ids: [bindings[0].id] },
      role_bindings: roles.filter(role => !missingBuilder || role !== "builder")
        .map(role => ({ role, primary_binding_id: bindings[0].id, fallback_binding_ids: [] })),
    } }]);
    const update = client.missionPolicyUpdate.bind(client);
    const attempts: string[] = [];
    client.missionPolicyUpdate = async params => {
      attempts.push(params.role_bindings.find(b => b.role === "lead")!.primary_binding_id);
      await new Promise(resolve => setTimeout(resolve, 120));
      if (!missingBuilder && attempts.length === 1) throw new Error("gateway");
      return update(params);
    };
    return { first: bindings[0].id, second: bindings[1].id, attempts };
  }, { id, missingBuilder });
  const { first, second } = await fixture.jsonValue();
  const current = () => page.evaluate(async id => {
    const snapshot = await window.__mockDaemon!.client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    return snapshot.entities.find(e => e.kind === "mission")?.value.role_bindings.find(b => b.role === "lead")?.primary_binding_id;
  }, id);
  const control = page.getByTestId("mission-control");
  const key = (name: string) => page.keyboard.press(name);
  await control.press("ArrowUp");
  await expect(page.getByTestId("mission-team")).toBeFocused();
  await key("Enter");
  return { control, first, second, current, fixture, key };
}

for (const kind of ["team", "limits"] as const) {
  test(`${kind} 저장 대기와 실패를 알리고 같은 입력으로 재시도한다`, async ({ page }) => {
    if (kind === "team") {
      await openTeam(page, true);
      await page.getByTestId("team-pick-builder").pressSequentially("cc");
    } else {
      await prepare(page);
      await seedAndOpen(page, { agents: 1 });
      await page.getByTestId("mission-control").press("Enter");
      await page.getByTestId("mission-limits").press("Enter");
      await page.getByTestId("limits-cost").fill("3.25");
    }
    const editor = page.getByTestId(kind === "team" ? "mission-team-editor" : "policy-limits-editor");
    const field = editor.getByTestId(kind === "team" ? "team-pick-builder" : "limits-cost");
    const value = await field.inputValue();
    const save = editor.getByTestId(kind + "-save");
    const pending = editor.getByRole("status").filter({ hasText: "저장하는 중" });
    const requests = await page.evaluateHandle(() => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const update = client.missionPolicyUpdate.bind(client);
      const replies: (() => void)[] = [];
      client.missionPolicyUpdate = async params => {
        await new Promise<void>(resolve => replies.push(resolve));
        if (replies.length === 1) throw new Error("gateway");
        return update(params);
      };
      return replies;
    });
    for (const attempt of [0, 1]) {
      await save.press("Enter");
      await expect.poll(() => requests.evaluate(r => r.length)).toBe(attempt + 1);
      await expect(save).toBeDisabled();
      await expect(field).toHaveValue(value);
      await expect(pending).toBeInViewport({ timeout: 1500 });
      await expect(editor.getByRole("alert")).toHaveCount(0);
      await requests.evaluate((r, i) => r[i](), attempt);
      await expect(pending).toHaveCount(0);
      if (!attempt) {
        await expect(editor.getByRole("alert")).toBeVisible();
        await expect(field).toHaveValue(value);
        await expect(save).toBeEnabled();
        await expect(save).toBeFocused();
      }
    }
    await expect(editor.getByTestId(kind + "-saved")).toBeVisible();
    await expect(field).toHaveValue(value);
  });
}

test("필수 배정이 빠진 첫 역할에 초점과 오류 안내를 제공하고 수정 후 저장한다", async ({ page }) => {
  const { key, second } = await openTeam(page, true);
  const builder = page.getByTestId("team-pick-builder");
  const save = page.getByTestId("team-save");
  await expect(save).toBeDisabled();
  await expect(builder).toHaveAttribute("aria-invalid", "true");
  await expect(builder).toHaveAccessibleDescription(/역할에는 모델 연결이 있어야 합니다/);
  await expect(builder).toBeFocused({ timeout: 1500 });
  await key("c");
  await key("c");
  await expect(builder).toHaveValue(second);
  await expect(builder).not.toHaveAttribute("aria-invalid", "true");
  await expect(builder).toHaveAccessibleDescription("");
  await save.press("Enter");
  await expect(page.getByTestId("team-saved")).toBeVisible();
});

async function editTeam(page: Page) {
  const { control, first, second, current, fixture, key } = await openTeam(page);
  await expect(page.getByTestId("team-common")).toBeFocused();
  await tabTo(page, page.getByRole("button", { name: /역할별 모델과 대체 모델/ }));
  await key("Enter");
  const lead = page.getByTestId("team-pick-lead");
  await tabTo(page, lead);
  await expect(lead).toHaveValue(first);
  await key("c"); // 두 항목 모두 Codex로 시작하므로 다음 항목을 선택한다.
  await expect(lead).toHaveValue(second);
  return { control, lead, first, second, current, fixture, key };
}

test("저장 전 팀 배정은 새로고침과 다른 문서 이동을 취소하면 유지된다", async ({ page }) => {
  const { lead, first, second } = await editTeam(page);
  const start = page.url();
  for (const reload of [true, false]) {
    const warning = page.waitForEvent("dialog", { timeout: 3000 });
    const navigation = page.evaluate(reload => {
      if (reload) location.reload();
      else location.assign("/index.html?preview=2#settings/terminal");
    }, reload);
    const dialog = await warning;
    await dialog.dismiss();
    await navigation;
    expect(dialog.type()).toBe("beforeunload");
    await expect(page).toHaveURL(start);
    await expect(lead).toHaveValue(second);
  }
  await lead.selectOption(first);
  await page.goto("/index.html?preview=2#settings/terminal");
  await expect(page.locator(".settings-panel:visible")).toHaveAccessibleName("터미널");
});

test("320px에서 팀 변경 실패 후 키보드로 선택을 유지해 재시도하고 닫는다", async ({ page }) => {
  const { control, lead, first, second, current, fixture, key } = await editTeam(page);
  const save = page.getByTestId("team-save");
  await tabTo(page, save);
  await key("Enter");
  const alert = page.getByTestId("mission-team-editor").getByRole("alert");
  await expect(alert).toBeInViewport();
  await expect(lead).toHaveValue(second);
  await expect(save).toBeFocused();
  expect(await current()).toBe(first);
  await key("Enter");
  await expect(page.getByTestId("team-saved")).toBeInViewport();
  await expect(alert).toHaveCount(0);
  expect(await current()).toBe(second);
  expect(await fixture.evaluate(f => f.attempts)).toEqual([second, second]);
  await expect(page.getByTestId("team-close")).toBeFocused();
  await key("Escape");
  await expect(page.getByTestId("mission-team-popover")).toBeHidden();
  await expect(control).toBeFocused();
});
