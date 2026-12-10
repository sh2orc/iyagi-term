import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import { ResultImport } from "./ResultImport";
import { click, fakeCandidate, fakeMission, flushAsync, renderUi, resetAllMissionState } from "./testSupport";

beforeEach(() => {
  resetAllMissionState();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("터미널에서 열기를 연달아 눌러도 클립보드 복사를 기다리는 동안에는 탭을 하나만 연다", async () => {
  const pending: Array<() => void> = [];
  const writeText = vi.fn(() => new Promise<void>((resolve) => { pending.push(resolve); }));
  const finishCopy = () => pending.splice(0).forEach((resolve) => resolve());
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const mission = fakeMission({ state: "completed" });
  const candidate = fakeCandidate(mission.id);
  const controller = { newTab: vi.fn(() => "tab-new"), createFirstPane: vi.fn(() => true), toast: vi.fn() };
  const ui = renderUi(
    <ControllerContext.Provider value={controller as unknown as SessionController}>
      <ResultImport mission={mission} candidate={candidate} head={{ headOid: null, loading: false, error: false }} accepted />
    </ControllerContext.Provider>,
  );
  try {
    const open = ui.container.querySelector<HTMLButtonElement>("[data-testid='import-open-terminal']")!;
    click(open);
    click(open);
    finishCopy();
    await flushAsync();
    expect(controller.newTab).toHaveBeenCalledTimes(1);
    expect(controller.createFirstPane).toHaveBeenCalledWith("tab-new", mission.repository_path);

    // 끝난 뒤에 다시 누르면 새 탭을 또 연다.
    click(open);
    finishCopy();
    await flushAsync();
    expect(controller.newTab).toHaveBeenCalledTimes(2);
  } finally {
    ui.unmount();
  }
});
