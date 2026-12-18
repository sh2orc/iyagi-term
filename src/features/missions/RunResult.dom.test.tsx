import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RunResult } from "./RunResult";
import { click, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);

it.each([
  { text: "", empty: true },
  { text: " \t\n", empty: true },
  { text: "  report\n", empty: false },
])("실행 결과 조회 실패 후 재시도하면 빈 결과와 원문을 구분한다 (%j)", async ({ text, empty }) => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const task = fakeTask("mission", "succeeded");
  const artifact = await uploadMockText(client, text);
  const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("offline"));
  const ui = renderUi(<RunResult task={task} artifact={artifact} />);
  try {
    const toggle = ui.container.querySelector("button")!;
    const loading = () => ui.container.querySelector('[role="status"]')?.textContent;
    click(toggle);
    expect(loading()).toBe(t("missions.result.candidateLoading"));
    await flushAsync();
    const alert = ui.container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(t("missions.board.runResultError"));
    const retry = alert.querySelector("button")!;
    expect(retry.getAttribute("aria-label")).toBe(`${t("missions.common.retry")} · ${task.title}`);
    click(retry);
    expect(loading()).toBe(t("missions.result.candidateLoading"));
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(2);
    expect(loading()).toBeUndefined();
    expect(ui.container.querySelector('[role="region"]')?.textContent).toBe(
      empty ? t("missions.board.runResultEmpty") : text,
    );
  } finally {
    ui.unmount();
    client.dispose();
  }
});
