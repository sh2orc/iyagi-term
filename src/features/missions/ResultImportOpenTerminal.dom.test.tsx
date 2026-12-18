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

it("복사를 기다리는 동안 결과 화면을 닫으면 응답 뒤에 터미널을 열지 않는다", async () => {
  let finish!: () => void;
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { value: { writeText: () => new Promise<void>((resolve) => { finish = resolve; }) }, configurable: true });
  const mission = fakeMission({ state: "completed" });
  const candidate = fakeCandidate(mission.id);
  const controller = { newTab: vi.fn(() => "tab-new"), createFirstPane: vi.fn(), toast: vi.fn() };
  const ui = renderUi(
    <ControllerContext.Provider value={controller as unknown as SessionController}>
      <ResultImport mission={mission} candidate={candidate} head={{ headOid: null, loading: false, error: false }} accepted />
    </ControllerContext.Provider>,
  );
  try {
    click(ui.container.querySelector<HTMLButtonElement>("[data-testid='import-open-terminal']")!);
    ui.unmount();
    finish();
    await flushAsync();
    expect(controller.newTab).not.toHaveBeenCalled();
    expect(controller.createFirstPane).not.toHaveBeenCalled();
    expect(controller.toast).not.toHaveBeenCalled();
  } finally {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("다른 결과로 바뀐 뒤 오래된 복사가 끝나도 새 요청을 풀거나 이전 터미널을 열지 않는다", async () => {
  const pending: Array<() => void> = [];
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { value: { writeText: () => new Promise<void>((resolve) => pending.push(resolve)) }, configurable: true });
  const mission = fakeMission({ state: "completed" });
  const first = fakeCandidate(mission.id);
  const second = fakeCandidate(mission.id, { commit_oid: "b".repeat(40) });
  const controller = { newTab: vi.fn(() => "tab-new"), createFirstPane: vi.fn(), toast: vi.fn() };
  const view = (candidate: typeof first) => (
    <ControllerContext.Provider value={controller as unknown as SessionController}>
      <ResultImport mission={mission} candidate={candidate} head={{ headOid: null, loading: false, error: false }} accepted />
    </ControllerContext.Provider>
  );
  const ui = renderUi(view(first));
  try {
    const open = () => ui.container.querySelector<HTMLButtonElement>("[data-testid='import-open-terminal']")!;
    click(open());
    ui.rerender(view(second));
    click(open());
    expect(pending).toHaveLength(2);
    pending[0]();
    await flushAsync();
    expect(controller.newTab).not.toHaveBeenCalled();
    click(open());
    expect(pending).toHaveLength(2);
    pending[1]();
    await flushAsync();
    expect(controller.newTab).toHaveBeenCalledTimes(1);
    expect(controller.createFirstPane).toHaveBeenCalledWith("tab-new", mission.repository_path);
  } finally {
    ui.unmount();
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("같은 결과에서는 직접 고른 명령을 유지하고 새 후보에서는 새 추천 명령을 복사한다", async () => {
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const mission = fakeMission({ state: "completed" });
  const first = fakeCandidate(mission.id);
  const second = fakeCandidate(mission.id, { commit_oid: "b".repeat(40) });
  const controller = { newTab: vi.fn(() => "tab-new"), createFirstPane: vi.fn(), toast: vi.fn() };
  const view = (candidate: typeof first, headOid: string | null) => (
    <ControllerContext.Provider value={controller as unknown as SessionController}>
      <ResultImport mission={mission} candidate={candidate} head={{ headOid, loading: false, error: false }} accepted />
    </ControllerContext.Provider>
  );
  const ui = renderUi(view(first, null));
  const choice = (kind: string) => ui.container.querySelector<HTMLInputElement>(`[data-testid="import-command-${kind}"] input`)!;
  try {
    click(choice("merge"));
    ui.rerender(view({ ...first }, first.commit_oid));
    expect(choice("merge").checked).toBe(true);
    ui.rerender(view(second, second.commit_oid));
    expect.soft(choice("diff").checked).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
    click(ui.container.querySelector('[data-testid="import-open-terminal"]')!);
    await flushAsync();
    expect(writeText.mock.calls).toEqual([[`git diff ${second.base_oid} ${second.commit_oid}`]]);
  } finally {
    ui.unmount();
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});
