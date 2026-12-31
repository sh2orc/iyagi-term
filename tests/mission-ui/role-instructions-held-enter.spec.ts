import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "./helpers";

type MissionState = { missions: Record<string, { role_instructions?: unknown[] } | undefined> };

test("역할 지침 단추와 닫기에서 Enter를 누르고 있어도 창이 열렸다 닫히기를 되풀이하지 않는다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  // 목 데몬의 작업에는 역할 지침이 없다. 열린 작업의 화면 상태에 한 건을 넣고, 다시 읽혀도 남게 한다.
  await page.evaluate(async id => {
    const path = "/src/features/missions/store.ts";
    const { useMissionStore } = await import(path);
    const artifact = { id: "missing", sha256: "0".repeat(64), size_bytes: 1, media_type: "text/markdown" };
    const add = () => useMissionStore.setState((s: MissionState) => ({ missions: { ...s.missions, [id]: { ...s.missions[id],
      role_instructions: [{ role: "lead", source_path: ".iyagi/roles/lead.md", blob_oid: "1".repeat(40), artifact }] } } }));
    add();
    useMissionStore.subscribe((s: MissionState) => { if (s.missions[id] && !s.missions[id].role_instructions?.length) add(); });
  }, id);
  const opener = page.getByTestId("role-instructions");
  const dialog = page.locator("dialog.mission-instructions");
  const hold = async () => {
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      await page.keyboard.down("Enter");
      await page.waitForTimeout(100);
      seen.push(await dialog.count());
    }
    await page.keyboard.up("Enter");
    return seen;
  };
  await opener.focus();
  expect(await hold()).toEqual([1, 1, 1, 1]);
  await expect(dialog.getByRole("button", { name: "닫기" })).toBeFocused();

  // 새로 누른 Enter로 닫은 뒤에는 계속 누르고 있어도 다시 열리지 않는다.
  expect(await hold()).toEqual([0, 0, 0, 0]);
  await expect(opener).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(1);
});
