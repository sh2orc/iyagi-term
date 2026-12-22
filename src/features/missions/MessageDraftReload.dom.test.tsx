import { beforeEach, expect, it, vi } from "vitest";
import { MessageComposer } from "./MessageComposer";
import { MessageRecovery } from "./MessageRecovery";
import { TeamDeliveryReview } from "./TeamDelivery";
import { sha256Hex } from "../daemon/sha256";
import { instructionRecipient, resetMessageDraftsForTests, setMessageDraft } from "./messageSubmission";
import { click, compatibleBinding, fakeMessage, fakeMission, fakeRef, fakeRun, fakeTask, flushAsync, installMockClient, renderUi,
  resetAllMissionState, seedStore, setValue } from "./testSupport";

const storage = vi.hoisted(() => ({
  loadOne: vi.fn(), reserveRevision: vi.fn(async () => 1), save: vi.fn(),
}));
vi.mock("../summary/draftPersistence", async importOriginal => ({
  ...await importOriginal<typeof import("../summary/draftPersistence")>(),
  encryptedDraftPersistence: () => storage,
}));

beforeEach(resetAllMissionState);

it.each(["별도 초안", "원문", "후속 메시지", "팀 검토"])("재시작 후 이미 처리된 지시와 다른 초안만 복사할 수 있다 · %s", async mode => {
  const client = installMockClient();
  const mission = fakeMission();
  const ref = (text: string) => ({ ...fakeRef(), sha256: sha256Hex(new TextEncoder().encode(text)) });
  const source = fakeMessage(mission.id, "user", { delivery: "unknown", body_ref: ref("원문") });
  const next = fakeMessage(mission.id, "user", { supersedes_message_id: source.id, body_ref: ref("후속 메시지") });
  seedStore({ missions: [mission], messages: [source, next] });
  const distinct = mode === "별도 초안" || mode === "팀 검토";
  const text = distinct ? "  이 창에서 수정한 지시  " : "  " + mode + "  ";
  storage.loadOne.mockResolvedValueOnce({ text, revision: 1 });
  const send = vi.spyOn(client, "missionMessage");
  const ui = renderUi(mode === "팀 검토"
    ? <TeamDeliveryReview mission={mission} names={new Map()} issues={[]} id={source.id}
        replacements={new Map([[source.id, next]])} select={vi.fn()} />
    : <MessageRecovery mission={mission} message={source} replacement={next} text={null} bodyError={false} />);
  try {
    await flushAsync();
    const field = ui.container.querySelector<HTMLTextAreaElement>('[data-testid="unsent-replacement-draft"]');
    if (distinct) {
      expect(field?.value).toBe(text);
      expect(field?.readOnly).toBe(true);
      expect(field?.disabled).toBe(false);
    } else expect(field).toBeNull();
    expect(ui.container.querySelector('[data-testid="message-replacement-send"]')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["같은 실행", "새 실행", "시도 불일치", "수신자 정보 없음"] as const)("초안 복원 시 수신자를 확인한다 (%s)", async scenario => {
  const client = installMockClient();
  const mission = fakeMission({ state: "running" });
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running", {
    observed_model: "codex-current", binding_snapshot: { ...compatibleBinding(), effort: "high" },
  });
  const view = (target: typeof task) =>
    <MessageComposer mission={mission} task={target} recipient={target.title} placeholder="" />;
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  storage.save.mockClear();
  storage.loadOne.mockResolvedValueOnce(null);
  const first = renderUi(view(task));
  const text = "  모바일 메뉴도 확인해 주세요.  ";
  try {
    await flushAsync(5);
    setValue(first.container.querySelector("textarea")!, text);
    await flushAsync();
  } finally { first.unmount(); }
  const saved = storage.save.mock.calls.at(-1)?.[1];
  expect(saved).toMatchObject({ text, recipient: expect.any(String) });
  resetMessageDraftsForTests();
  const recipient = scenario === "시도 불일치" ? JSON.stringify([task.id, run.id, run.attempt + 1, null]) : saved.recipient;
  storage.loadOne.mockResolvedValueOnce(scenario === "수신자 정보 없음" ? { text, revision: 1 } : { text, recipient, revision: 1 });
  const target = { ...task };
  const changed = scenario === "새 실행" || scenario === "시도 불일치";
  if (changed) {
    target.attempt_count++;
    const next = fakeRun(mission.id, target, "running", {
      observed_model: "codex-next", binding_snapshot: { ...compatibleBinding(), effort: "medium" },
    });
    seedStore({ tasks: [target], runs: [next] });
  }
  const send = vi.spyOn(client, "missionMessage");
  const ui = renderUi(view(target));
  try {
    await flushAsync(5);
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")!;
    const select = ui.container.querySelector("[data-testid=draft-recipient]");
    if (scenario === "같은 실행") {
      expect(select).toBeNull();
    } else {
      expect(button.disabled).toBe(true);
      const notice = ui.container.querySelector(".mission-draft-recipient")!;
      expect(notice.textContent).toContain(changed ? "codex-next · Effort medium" : "codex-current · Effort high");
      if (scenario === "새 실행") expect(notice.textContent).toMatch(/codex-current · Effort high.*→.*codex-next/);
      if (scenario === "시도 불일치") expect(notice.textContent).not.toContain("codex-current");
      click(select);
      await flushAsync();
      expect(storage.save.mock.calls.at(-1)?.[1]).toEqual({ text, recipient: instructionRecipient(target, mission) });
    }
    expect(button.disabled).toBe(false);
    expect(ui.container.querySelector("textarea")!.value).toBe(text);
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["같은 연결", "다른 계정", "이전 버전"] as const)(
  "대기 지시를 복원할 때 연결 정보 원문을 저장하지 않고 담당자를 다시 확인한다 · %s", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const old = { ...compatibleBinding(), model_id: "alpha", program: "/local/test/bin/agent",
      credential_ref: "keyring:" + crypto.randomUUID(), endpoint_ref: crypto.randomUUID() };
    const task = fakeTask(mission.id, "ready", { binding_id: old.id });
    seedStore({ missions: [mission], tasks: [task] });
    const text = "기존 화면을 검토해 주세요.";
    const recipient = instructionRecipient(task, mission, old)!;
    expect(recipient).not.toContain(old.program);
    expect(recipient).not.toContain(old.credential_ref);
    expect(recipient).not.toContain(old.endpoint_ref);
    const legacy = JSON.stringify([task.id, null, task.attempt_count, old.id, {
      runtime: old.runtime, model: old.model_id, effort: old.effort, provider: old.provider_id,
    }]);
    storage.loadOne.mockResolvedValueOnce({ text, recipient: mode === "이전 버전" ? legacy : recipient, revision: 1 });
    storage.save.mockClear();
    const current = { ...old, label: "Renamed", revision: "8",
      credential_ref: mode === "다른 계정" ? "keyring:" + crypto.randomUUID() : old.credential_ref };
    const send = vi.spyOn(client, "missionMessage");
    const ui = renderUi(<MessageComposer mission={mission} task={task} assigned={current} recipient={task.title} placeholder="" />);
    try {
      await flushAsync();
      const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")!;
      const review = ui.container.querySelector("[data-testid=draft-recipient]");
      expect(button.disabled).toBe(mode !== "같은 연결");
      expect(ui.container.innerHTML).not.toContain(current.credential_ref);
      expect(!!ui.container.querySelector(".mission-draft-recipient .link")).toBe(mode === "다른 계정");
      if (mode === "같은 연결") expect(review).toBeNull();
      else {
        click(review);
        await flushAsync();
        expect(storage.save.mock.calls.at(-1)?.[1]).toEqual({ text, recipient: instructionRecipient(task, mission, current) });
        expect(button.disabled).toBe(false);
      }
      expect(ui.container.querySelector("textarea")?.value).toBe(text);
      expect(send).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  },
);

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
