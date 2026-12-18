import { beforeEach, expect, it, vi } from "vitest";
import { MessageComposer } from "./MessageComposer";
import { setMessageDraft } from "./messageSubmission";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

const storage = vi.hoisted(() => ({
  loadOne: vi.fn(), reserveRevision: vi.fn(async () => 1), save: vi.fn(),
}));
vi.mock("../summary/draftPersistence", async importOriginal => ({
  ...await importOriginal<typeof import("../summary/draftPersistence")>(),
  encryptedDraftPersistence: () => storage,
}));

beforeEach(resetAllMissionState);

it("두 대화의 저장이 모두 끝날 때까지 새로고침 확인을 요청한다", async () => {
  const warn = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  let finish!: () => void;
  storage.save.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  setMessageDraft("a", null, "첫 초안");
  setMessageDraft("b", null, "둘째 초안");
  try {
    expect(warn()).toBe(true);
    await flushAsync();
    expect(warn()).toBe(true);
  } finally {
    finish();
    await flushAsync();
  }
  expect(warn()).toBe(false);
});

it("새로고침 후 초안 읽기가 일시적으로 실패하면 덮어쓰기를 막고 다시 읽는다", async () => {
  installMockClient();
  const mission = fakeMission({ state: "running" });
  seedStore({ missions: [mission] });
  storage.loadOne.mockRejectedValueOnce(new DOMException("busy", "UnknownError"))
    .mockResolvedValueOnce({ text: "  미전송\n초안  ", revision: 1 });
  const ui = renderUi(<MessageComposer mission={mission} recipient="Lead" placeholder="" />);
  try {
    await flushAsync(5);
    const input = ui.container.querySelector("textarea")!;
    expect(input.disabled).toBe(true);
    expect(ui.container.querySelector('[role="alert"]')).toBeTruthy();
    click(ui.container.querySelector(".mission-composer > button"));
    await flushAsync(5);
    expect(input.disabled).toBe(false);
    expect(input.value).toBe("  미전송\n초안  ");
  } finally {
    ui.unmount();
  }
});
