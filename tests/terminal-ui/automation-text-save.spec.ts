import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const editing of [false, true]) {
  test(`320px에서 고정 문구 규칙 ${editing ? "편집" : "생성"} 실패 후 같은 버튼에서 키보드로 재시도한다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const probe = await page.evaluateHandle(async editing => {
      const path = "/src/features/daemon/client.ts";
      const { RpcClientError } = await import(path);
      const client = window.__mockDaemon!.client;
      if (editing) await client.automationCreate({ spec: {
        name: "상태 확인", target: { kind: "all" }, agents: [],
        trigger: { kind: "idle", quiet_ms: 300_000 }, text: "기존 문구",
        submit: false, max_fires: 3, pause_on_user_input: true,
      } });
      const create = client.automationCreate.bind(client);
      const update = client.automationUpdate.bind(client);
      const texts: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const record = async (text: string) => {
        texts.push(text);
        if (texts.length === 1) {
          await gate;
          throw new RpcClientError("BUSY", "저장 일시 실패", true);
        }
      };
      if (editing) client.automationUpdate = async params => {
        if (params.spec) await record(params.spec.text);
        return update(params);
      };
      else client.automationCreate = async params => {
        await record(params.spec.text);
        return create(params);
      };
      return { release, texts, async saved() {
        return (await client.automationList()).rules.map(rule => rule.spec.text);
      } };
    }, editing);
    await page.locator(".automation-button").press("Enter");
    const form = page.locator(".automation-form");
    await expect(form).toBeVisible();
    await page.setViewportSize({ width: 320, height: 667 });
    const card = page.locator(".automation-rule");
    if (editing) {
      await card.locator(".automation-rule-toggle").press("Enter");
      await card.getByRole("button", { name: /^편집 ·/ }).press("Enter");
    }
    const field = form.locator("#automation-text");
    await field.press("ControlOrMeta+a");
    await page.keyboard.insertText("새 문구");
    const submit = form.locator('button[type="submit"]');
    await submit.press("Enter");
    await expect(submit).toBeDisabled();
    await expect(submit).toBeFocused();
    await expect(submit).toHaveAccessibleDescription(editing ? /저장 중/ : /규칙을 만드는 중/);
    await expect.poll(() => probe.evaluate(p => p.texts)).toEqual(["새 문구"]);
    await page.keyboard.press("Enter");
    expect(await probe.evaluate(p => p.texts)).toEqual(["새 문구"]);
    await probe.evaluate(p => p.release());
    const alert = form.getByRole("alert");
    await expect(alert).toContainText("저장 일시 실패");
    await expect(field).toHaveValue("새 문구");
    expect(await probe.evaluate(p => p.saved())).toEqual(editing ? ["기존 문구"] : []);
    await expect(submit).toBeEnabled();
    await expect(submit).toBeInViewport({ ratio: 1 });
    await expect(alert).toBeInViewport();
    await expect(submit).toBeFocused();
    await expect(submit).toHaveAccessibleDescription(/저장 일시 실패/);
    await page.keyboard.press("Enter");
    await expect(card.locator("[data-rule-status]")).toBeFocused();
    await expect(alert).toHaveCount(0);
    expect(await probe.evaluate(p => p.texts)).toEqual(["새 문구", "새 문구"]);
    expect(await probe.evaluate(p => p.saved())).toEqual(["새 문구"]);
  });
}
