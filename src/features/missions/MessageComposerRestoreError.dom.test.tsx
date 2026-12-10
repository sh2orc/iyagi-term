/**
 * 전송 복구 기록을 읽지 못하면 오류와 다시 읽기만 보인다 — "복원하고 있습니다"를 함께 띄우지 않는다.
 * 예전에는 실패한 뒤에도 진행 중 문구가 남아, 기다려야 하는지 다시 눌러야 하는지 알 수 없었다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageComposer } from "./MessageComposer";
import { getMessageJournal } from "./messageJournal";
import { t } from "../../i18n";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);
afterEach(() => vi.restoreAllMocks());

it("복구 기록 읽기에 실패하면 진행 중 문구 없이 오류와 다시 읽기만 보인다", async () => {
  installMockClient();
  const mission = fakeMission({ state: "running" });
  seedStore({ missions: [mission] });
  vi.spyOn(getMessageJournal(), "load").mockRejectedValueOnce(new Error("invalid stored record"));
  const ui = renderUi(<MessageComposer mission={mission} recipient="Lead" placeholder="Instruction" />);
  await flushAsync();

  expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("invalid stored record");
  expect(ui.container.textContent).not.toContain(t("missions.composer.restoring"));
  const retry = [...ui.container.querySelectorAll("button")].find((button) => button.textContent === t("missions.composer.restoreRetry"))!;
  click(retry);
  await flushAsync(5);
  expect(ui.container.querySelector('[role="alert"]')).toBeNull();
  ui.unmount();
});
