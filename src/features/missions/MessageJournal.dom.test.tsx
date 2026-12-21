import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { MessageComposer } from "./MessageComposer";
import { MessageRecovery } from "./MessageRecovery";
import { TeamDeliveryReview } from "./TeamDelivery";
import { PendingMessages } from "./PendingMessages";
import { getMessageJournal, messageScope, readPendingMessageBody, setMessageJournalForTests } from "./messageJournal";
import { resetMessageDraftsForTests } from "./messageSubmission";
import { startMissionSync, useMissionStore } from "./store";
import { uploadTextArtifact } from "./artifactUpload";
import { t, useI18nStore } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { click, fakeMessage, fakeMission, fakeTask, flushAsync, installMockClient, memoryMessageJournalForTests, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

async function setup(replacement = false) {
  const client = installMockClient();
  const template = fakeMission();
  await client.missionCreate({ request_id: crypto.randomUUID(), title: template.title, repository_path: template.repository_path,
    expected_base_oid: template.base_oid, goal_ref: template.goal_ref, requirements: template.requirements,
    policy: template.policy, role_bindings: template.role_bindings });
  const mission = client.missions[0];
  const source = fakeMessage(mission.id, "user", { delivery: "unknown" });
  if (replacement) client.seedMissionEntity(mission.id, { kind: "message", value: source });
  seedStore({ missions: [mission], messages: replacement ? [source] : [] });
  const scope = messageScope(mission.id, null, replacement ? source.id : null);
  const render = () => replacement ? <MessageRecovery mission={mission} message={source} text="Earlier instruction." bodyError={false} />
    : <MessageComposer mission={mission} recipient="Lead" placeholder="Instruction" />;
  const mount = async (open = true) => {
    const ui = renderUi(render()); await flushAsync(6);
    if (replacement && open) {
      const button = ui.container.querySelector('[data-testid="message-replace-open"]');
      if (button) click(button);
    }
    return ui;
  };
  const input = (ui: ReturnType<typeof renderUi>) => ui.container.querySelector<HTMLTextAreaElement>("textarea")!;
  const button = (ui: ReturnType<typeof renderUi>) => ui.container.querySelector<HTMLButtonElement>(`[data-testid="${replacement ? "message-replacement-send" : "lead-send"}"]`)!;
  const snapshot = () => client.missionSnapshot({ mission_id: mission.id, snapshot_id: null, cursor: null });
  return { client, mission, source, scope, render, mount, input, button, snapshot };
}

it.each([[false, false], [true, false], [false, true], [true, true]] as const)(
  "저장 후 기록 조회에 실패하면 지시를 다시 보내지 않고 기록만 갱신한다 (재전송 %s, 기존 조회 %s)", async (replacement, loaded) => {
  const s = await setup(replacement);
  const before = await s.snapshot();
  const read = vi.fn(s.snapshot);
  const stop = startMissionSync({
    events: { subscribe: () => ({ dispose() {} }) },
    missionList: params => s.client.missionList(params),
    missionSnapshot: read,
  });
  const send = vi.spyOn(s.client, "missionMessage");
  const upload = vi.spyOn(s.client, "artifactBegin");
  if (loaded) await useMissionStore.getState().syncMission(s.mission.id);
  const ui = await s.mount();
  try {
    read.mockRejectedValueOnce(new Error("snapshot unavailable"));
    setValue(s.input(ui), "메뉴를 확인하세요.");
    click(s.button(ui));
    await flushAsync(12);
    const notice = () => ui.container.querySelector('[data-testid="message-sync-notice"]');
    expect(notice()?.textContent).toContain(t("missions.messageRecovery.syncDelayed"));
    expect(await getMessageJournal().load(s.scope)).toBeNull();
    expect(read).toHaveBeenCalledTimes(loaded ? 2 : 1);
    const refresh = notice()!.querySelector("button")!;
    expect(refresh.textContent).toBe(t("missions.sync.retry"));
    const focusTarget = replacement ? ui.container.querySelector('[data-testid="message-replacement-saved"]') : s.input(ui);
    expect(focusTarget).not.toBeNull();
    if (!loaded) read.mockResolvedValueOnce(before);
    refresh.focus();
    click(refresh);
    expect(notice()?.textContent).toContain(t("missions.sync.loading"));
    expect(refresh.disabled).toBe(true);
    expect(document.activeElement).toBe(focusTarget);
    if (!loaded) {
      await flushAsync();
      expect(notice()?.textContent).toContain(t("missions.messageRecovery.syncDelayed"));
      expect(refresh.disabled).toBe(false);
      click(refresh);
    }
    await flushAsync(12);
    expect(notice()).toBeNull();
    expect(document.activeElement).toBe(focusTarget);
    expect(read).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
    expect(Object.values(useMissionStore.getState().messages).some(message =>
      message.body_ref.id === send.mock.calls[0][0].body_ref.id)).toBe(true);
  } finally { ui.unmount(); stop(); s.client.dispose(); }
});

it.each([false, true])("변경 알림 없이 전송해도 먼저 시작된 조회에 지시가 빠졌을 때만 다시 읽는다 (최신 응답 %s)", async current => {
  const s = await setup();
  const before = await s.snapshot();
  let finish!: (page: typeof before) => void;
  const pending = new Promise<typeof before>(resolve => { finish = resolve; });
  const read = vi.fn(s.snapshot).mockReturnValueOnce(pending);
  const stop = startMissionSync({
    events: { subscribe: () => ({ dispose() {} }) },
    missionList: params => s.client.missionList(params),
    missionSnapshot: read,
  });
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = await s.mount();
  try {
    act(() => { void useMissionStore.getState().syncMission(s.mission.id); });
    setValue(s.input(ui), "메뉴 흐름을 확인하세요.");
    click(s.button(ui));
    await flushAsync(12);
    expect(send).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    const after = await s.snapshot();
    expect(useMissionStore.getState().sync[s.mission.id]?.hintSeq).toBe(after.at_seq);
    finish(current ? after : before);
    await flushAsync(12);
    expect(read).toHaveBeenCalledTimes(current ? 1 : 2);
    const state = useMissionStore.getState();
    expect(state.sync[s.mission.id]).toMatchObject({ atSeq: after.at_seq, dirty: false, hintSeq: null });
    expect(Object.values(state.messages).filter(message => message.mission_id === s.mission.id)).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
  } finally { ui.unmount(); stop(); s.client.dispose(); }
});

it.each([false, true])("재시작 복원은 원문 대신 요청 참조를 읽고 같은 요청만 확인한다: replacement=%s", async replacement => {
  const s = await setup(replacement), journal = getMessageJournal();
  const actual = s.client.missionMessage.bind(s.client);
  const send = vi.spyOn(s.client, "missionMessage").mockImplementationOnce(async params => { await actual(params); throw new Error("lost receipt"); });
  const begin = vi.spyOn(s.client, "artifactBegin");
  let ui = await s.mount();
  const text = "재시작해도 외부 요청을 중복 생성하지 마세요. 😀";
  setValue(s.input(ui), text); click(s.button(ui)); await flushAsync(12);
  const params = send.mock.calls[0][0];
  expect(await journal.load(s.scope)).toEqual(params);
  expect(JSON.stringify(await journal.load(s.scope))).not.toContain(text);
  const before = await s.snapshot();
  ui.unmount(); resetMessageDraftsForTests();
  const read = vi.spyOn(s.client, "artifactRead");
  ui = await s.mount(false);
  expect(s.input(ui).value).toBe(text); expect(s.input(ui).disabled).toBe(true);
  expect(read).toHaveBeenCalled(); expect(send).toHaveBeenCalledTimes(1); // Restore never sends.
  click(s.button(ui)); await flushAsync(12);
  expect(send.mock.calls[1][0]).toEqual(params);
  expect(begin).toHaveBeenCalledTimes(1);
  expect(await journal.load(s.scope)).toBeNull();
  expect((await s.snapshot()).entities).toEqual(before.entities);
  ui.unmount();
});

it.each([false, true])("전송 전 복구 저장 실패는 미전송으로 안내하고 같은 요청으로 다시 보낸다: replacement=%s", async replacement => {
  const s = await setup(replacement), journal = getMessageJournal();
  const actualSave = journal.save.bind(journal);
  let reject!: (error: Error) => void;
  const held = new Promise<void>((_, r) => { reject = r; });
  vi.spyOn(journal, "save").mockImplementationOnce(() => held);
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = await s.mount();
  setValue(s.input(ui), "기록을 저장한 후 보내세요."); click(s.button(ui)); await flushAsync(8);
  expect(send).not.toHaveBeenCalled(); expect(s.button(ui).disabled).toBe(true);
  reject(new Error("quota exhausted")); await flushAsync(5);
  expect(send).not.toHaveBeenCalled(); expect(await journal.load(s.scope)).toBeNull();
  expect(s.input(ui).disabled).toBe(true);
  expect(s.input(ui).value).toBe("기록을 저장한 후 보내세요.");
  expect(ui.container.querySelector('[role="alert"]')?.textContent)
    .toBe(t("missions.composer.notSent", { message: "quota exhausted" }));
  expect(ui.container.querySelector('[data-testid="message-receipt-note"]')).toBeNull();
  expect(s.button(ui).textContent).toBe(t("missions.composer.retrySend"));
  expect(s.button(ui).disabled).toBe(false);
  const save = vi.mocked(journal.save); const original = save.mock.calls[0][0];
  save.mockImplementation(actualSave);
  click(s.button(ui)); await flushAsync(12);
  expect(send).toHaveBeenCalledTimes(1); expect(send).toHaveBeenCalledWith(original);
  expect(ui.container.querySelector('[role="alert"]')).toBeNull();
  expect(await journal.load(s.scope)).toBeNull(); ui.unmount();
});

it("미전송 요청을 다시 보낸 뒤 응답이 유실되면 결과 확인으로 전환한다", async () => {
  const s = await setup(), journal = getMessageJournal();
  vi.spyOn(journal, "save").mockRejectedValueOnce(new Error("quota exhausted"));
  const send = vi.spyOn(s.client, "missionMessage").mockRejectedValueOnce(new Error("lost receipt"));
  const ui = await s.mount();
  const pending = renderUi(<PendingMessages missionId={s.mission.id} onOpen={vi.fn()} />);
  setValue(s.input(ui), "전송 확인");
  click(s.button(ui)); await flushAsync(12);
  expect(send).not.toHaveBeenCalled();
  expect(pending.container.querySelector("summary")).toBeNull();
  click(s.button(ui)); await flushAsync(12);
  expect(send).toHaveBeenCalledTimes(1);
  expect(pending.container.querySelector("summary")?.textContent).toBe(t("missions.pending.count", { count: 1 }));
  expect(s.button(ui).textContent).toBe(t("missions.messageRecovery.checkReceipt"));
  expect(ui.container.querySelector('[data-testid="message-receipt-note"]')?.textContent)
    .toBe(t("missions.composer.receiptPending"));
  expect(s.input(ui).value).toBe("전송 확인");
  vi.mocked(journal.save).mockRejectedValueOnce(new Error("quota exhausted"));
  click(s.button(ui)); await flushAsync(12);
  expect(send).toHaveBeenCalledTimes(1);
  expect(s.button(ui).textContent).toBe(t("missions.messageRecovery.checkReceipt"));
  expect(ui.container.querySelector('[role="alert"]')?.textContent)
    .toBe(t("missions.composer.receiptError", { message: "quota exhausted" }));
  click(s.button(ui)); await flushAsync(12);
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  pending.unmount();
  ui.unmount();
});

it("성공 응답 뒤 복구 기록 정리에 실패해도 재시작 후 메시지를 다시 생성하지 않는다", async () => {
  const s = await setup(), journal = getMessageJournal();
  vi.spyOn(journal, "forget").mockRejectedValueOnce(new Error("journal cleanup failed"));
  const send = vi.spyOn(s.client, "missionMessage");
  let ui = await s.mount();
  setValue(s.input(ui), "기록 정리 장애"); click(s.button(ui)); await flushAsync(12);
  const first = send.mock.calls[0][0];
  expect(await journal.load(s.scope)).toEqual(first);
  expect(s.input(ui).disabled).toBe(true);
  ui.unmount(); resetMessageDraftsForTests(); ui = await s.mount();
  expect(s.input(ui).value).toBe("기록 정리 장애");
  click(s.button(ui)); await flushAsync(12);
  expect(send.mock.calls[1][0]).toEqual(first);
  const messages = (await s.snapshot()).entities.flatMap(e => e.kind === "message" ? [e.value] : []);
  expect(messages).toHaveLength(1); expect(await journal.load(s.scope)).toBeNull(); ui.unmount();
});

it("손상되거나 읽을 수 없는 기록은 입력을 잠그고 명시적 재조회로 복구한다", async () => {
  const s = await setup(), journal = getMessageJournal();
  vi.spyOn(journal, "load").mockRejectedValueOnce(new Error("invalid stored record"));
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = await s.mount();
  expect(s.input(ui).disabled).toBe(true); expect(s.button(ui).disabled).toBe(true);
  expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("invalid stored record");
  const retry = [...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.composer.restoreRetry"))!;
  click(retry); await flushAsync(5);
  expect(s.input(ui).disabled).toBe(false); expect(send).not.toHaveBeenCalled(); ui.unmount();
});

it("서버 거절 뒤 기록 삭제가 실패하면 원래 요청을 유지하고 정리 후에만 편집한다", async () => {
  const s = await setup(), journal = getMessageJournal();
  const actual = s.client.missionMessage.bind(s.client);
  const send = vi.spyOn(s.client, "missionMessage").mockImplementationOnce(async params => {
    s.client.seedMissionEntities(s.mission.id, [{ kind: "mission", value: { ...s.mission } }]);
    return actual(params); // The server rejects the previous revision.
  });
  vi.spyOn(journal, "forget").mockRejectedValueOnce(new Error("delete failed"));
  let ui = await s.mount();
  setValue(s.input(ui), "거절된 지시를 수정할 초안"); click(s.button(ui)); await flushAsync(12);
  const request = send.mock.calls[0][0];
  expect(s.input(ui).disabled).toBe(true); expect(await journal.load(s.scope)).toEqual(request);
  ui.unmount(); resetMessageDraftsForTests(); ui = await s.mount();
  click(s.button(ui)); await flushAsync(8);
  expect(send.mock.calls[1][0]).toEqual(request);
  expect(await journal.load(s.scope)).toBeNull(); expect(s.input(ui).disabled).toBe(false);
  expect(s.input(ui).value).toBe("거절된 지시를 수정할 초안");
  expect((await s.snapshot()).entities.flatMap(e => e.kind === "message" ? [e.value] : [])).toHaveLength(0);
  ui.unmount();
});

it.each(["이 창의 수정본", "다른 창의 수정본", "  다른 창의 수정본  "])(
  "다른 창의 재전송을 확인한 뒤 내용이 다른 초안만 복사할 수 있다 · %s", async localText => {
  const s = await setup(true);
  const ui = await s.mount();
  try {
    const ref = await uploadTextArtifact(s.client, "다른 창의 수정본", { missionId: s.mission.id });
    const other = { request_id: crypto.randomUUID(), mission_id: s.mission.id, expected_revision: s.mission.revision,
      target_task_id: null, body_ref: ref, supersedes_message_id: s.source.id };
    await getMessageJournal().save(other);
    const send = vi.spyOn(s.client, "missionMessage");
    setValue(s.input(ui), localText);
    click(s.button(ui));
    await flushAsync(12);
    expect(send).not.toHaveBeenCalled();
    expect(s.input(ui).value).toBe("다른 창의 수정본");
    click(s.button(ui));
    await flushAsync(12);
    expect(send).toHaveBeenCalledWith(other);
    expect(ui.container.querySelector('[data-testid="message-replacement-saved"]')).not.toBeNull();
    const checkDraft = () => {
      expect(s.button(ui)).toBeNull();
      expect(send).toHaveBeenCalledOnce();
      const field = ui.container.querySelector<HTMLTextAreaElement>('[data-testid="unsent-replacement-draft"]');
      if (localText.trim() === "다른 창의 수정본") {
        expect(field).toBeNull();
        expect(ui.container.textContent).not.toContain(t("missions.messageRecovery.unsentDraft"));
        return;
      }
      expect(field?.value).toBe(localText);
      expect(field?.readOnly).toBe(true);
      expect(field?.disabled).toBe(false);
      expect(field?.labels?.[0].textContent).toContain(t("missions.messageRecovery.unsentDraft"));
    };
    checkDraft();
    const replacement = fakeMessage(s.mission.id, "user", { supersedes_message_id: s.source.id, body_ref: ref });
    ui.rerender(<TeamDeliveryReview mission={s.mission} names={new Map()} issues={[]} id={s.source.id}
      replacements={new Map([[s.source.id, replacement]])} select={vi.fn()} />);
    await flushAsync();
    checkDraft();
  } finally { ui.unmount(); s.client.dispose(); }
});

it("다른 창의 미확인 요청을 덮어쓰지 않고 복원하며 이 창의 초안은 뒤에 유지한다", async () => {
  const s = await setup(), journal = getMessageJournal();
  const ui = await s.mount();
  const ref = await uploadTextArtifact(s.client, "다른 창의 지시", { missionId: s.mission.id });
  const other = { request_id: crypto.randomUUID(), mission_id: s.mission.id, expected_revision: s.mission.revision,
    target_task_id: null, body_ref: ref };
  // Another UI window reserves the same recipient after this UI hydrated empty.
  await journal.save(other);
  const send = vi.spyOn(s.client, "missionMessage");
  setValue(s.input(ui), "이 창의 새 초안"); click(s.button(ui)); await flushAsync(12);
  expect(send).not.toHaveBeenCalled(); expect(await journal.load(s.scope)).toEqual(other);
  expect(s.input(ui).value).toBe("다른 창의 지시");
  click(s.button(ui)); await flushAsync(12);
  expect(send).toHaveBeenCalledTimes(1); expect(send).toHaveBeenCalledWith(other);
  expect(s.input(ui).value).toBe("이 창의 새 초안"); expect(s.input(ui).disabled).toBe(false); ui.unmount();
});

it("다른 창의 본문을 읽지 못해도 이 창의 초안을 보이고 요청 확인 뒤 복원한다", async () => {
  const s = await setup(), journal = getMessageJournal();
  const ui = await s.mount();
  const ref = await uploadTextArtifact(s.client, "다른 창의 지시", { missionId: s.mission.id });
  const other = { request_id: crypto.randomUUID(), mission_id: s.mission.id, expected_revision: s.mission.revision,
    target_task_id: null, body_ref: ref };
  await journal.save(other);
  vi.spyOn(s.client, "artifactRead").mockRejectedValueOnce(new Error("connection lost"));
  const send = vi.spyOn(s.client, "missionMessage");
  setValue(s.input(ui), "이 창의 새 초안"); click(s.button(ui)); await flushAsync(12);
  expect(send).not.toHaveBeenCalled();
  expect(s.input(ui).value).toBe("이 창의 새 초안");
  click(s.button(ui)); await flushAsync(12);
  expect(send).toHaveBeenCalledTimes(1); expect(send).toHaveBeenCalledWith(other);
  expect(s.input(ui).value).toBe("이 창의 새 초안"); expect(s.input(ui).disabled).toBe(false);
  ui.unmount();
});

it.each([true, false])("다른 창의 요청이 거절되면 새 전송에는 이 창의 초안만 사용한다 (본문 읽기 성공 %s)", async readable => {
  const s = await setup(), journal = getMessageJournal();
  const ui = await s.mount();
  try {
    const local = "이 창에서 작성한 지시";
    setValue(s.input(ui), local);
    const other = { request_id: crypto.randomUUID(), mission_id: s.mission.id, expected_revision: s.mission.revision,
      target_task_id: null, body_ref: await uploadTextArtifact(s.client, "다른 창의 지시", { missionId: s.mission.id }) };
    await journal.save(other);
    if (!readable) vi.spyOn(s.client, "artifactRead").mockRejectedValueOnce(new Error("connection lost"));
    const send = vi.spyOn(s.client, "missionMessage");
    click(s.button(ui)); await flushAsync(12);
    expect(send).not.toHaveBeenCalled();
    if (readable) expect(s.input(ui).value).toBe("다른 창의 지시");
    else expect(ui.container.textContent).toContain(t("missions.composer.bodyUnavailable"));
    expect(s.input(ui).disabled).toBe(true);
    expect(s.button(ui).textContent).toBe(t("missions.messageRecovery.checkReceipt"));

    // 다른 창의 요청은 이전 리비전이므로 저장 확인 시 거절된다.
    s.client.seedMissionEntities(s.mission.id, [{ kind: "mission", value: { ...s.mission } }]);
    seedStore({ missions: [s.client.missions[0]] });
    click(s.button(ui)); await flushAsync(12);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(other);
    expect(await journal.load(s.scope)).toBeNull();
    expect(s.input(ui).disabled).toBe(false);
    expect(s.input(ui).value).toBe(local);
    expect(s.button(ui).textContent).toBe(t("missions.lead.send"));

    click(s.button(ui)); await flushAsync(12);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].request_id).not.toBe(other.request_id);
    const messages = (await s.snapshot()).entities.flatMap(e => e.kind === "message" ? [e.value] : []);
    expect(messages).toHaveLength(1);
    expect(await readPendingMessageBody(s.client, messages[0].body_ref)).toBe(local);
    expect(s.input(ui).value).toBe("");
  } finally { ui.unmount(); }
});

it("현재 미션의 수신자만 모으고, 다른 창의 요청 확인 뒤 이 창의 초안과 나머지 항목을 유지한다", async () => {
  const s = await setup(), journal = getMessageJournal();
  const task = fakeTask(s.mission.id, "running");
  seedStore({ missions: [s.mission], tasks: [task], messages: [s.source] });
  const onOpen = vi.fn(), list = vi.spyOn(journal, "list");
  const ui = renderUi(<><PendingMessages missionId={s.mission.id} onOpen={onOpen} />{s.render()}</>);
  try {
    await flushAsync();
    expect(ui.container.querySelector("details")).toBeNull();
    setValue(s.input(ui), "이 창의 미전송 초안");
    expect(list).toHaveBeenCalledTimes(1);
    const ref = await uploadTextArtifact(s.client, "다른 창의 요청", { missionId: s.mission.id });
    const request = { request_id: crypto.randomUUID(), mission_id: s.mission.id, expected_revision: s.mission.revision,
      target_task_id: null, body_ref: ref };
    await journal.save(request);
    await journal.save({ ...request, request_id: crypto.randomUUID(), target_task_id: task.id });
    await journal.save({ ...request, request_id: crypto.randomUUID(), supersedes_message_id: s.source.id });
    await journal.save({ ...request, request_id: crypto.randomUUID(), mission_id: s.mission.id + "-other" });
    const read = vi.spyOn(s.client, "artifactRead"), send = vi.spyOn(s.client, "missionMessage");
    act(() => { window.dispatchEvent(new Event("focus")); });
    await flushAsync();
    const summary = () => ui.container.querySelector("summary")!;
    expect(summary().textContent).toBe(t("missions.pending.count", { count: 3 }));
    click(summary());
    const rows = () => [...ui.container.querySelectorAll("li button")].map(b => b.textContent);
    expect(rows()).toContain(task.title);
    expect(read).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    click([...ui.container.querySelectorAll("li button")].find(b => b.textContent === t("missions.workspace.lead"))!);
    await flushAsync();
    expect(onOpen).toHaveBeenCalledWith({ taskId: null, sourceId: null });
    expect(s.input(ui).value).toBe("다른 창의 요청");
    expect(s.input(ui).disabled).toBe(true);
    expect(send).not.toHaveBeenCalled();
    click(s.button(ui)); await flushAsync(10);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(request);
    expect(summary().textContent).toBe(t("missions.pending.count", { count: 2 }));
    expect(rows()).not.toContain(t("missions.workspace.lead"));
    expect(rows()).toContain(task.title);
    expect(s.input(ui).value).toBe("이 창의 미전송 초안");
  } finally { ui.unmount(); }
});

it("목록을 연 뒤 다른 창에서 확인된 항목을 선택하면 초안을 유지하고 목록에서 제거한다", async () => {
  const s = await setup(), journal = getMessageJournal();
  const ui = renderUi(<><PendingMessages missionId={s.mission.id} onOpen={vi.fn()} />{s.render()}</>);
  try {
    await flushAsync();
    setValue(s.input(ui), "아직 전송하지 않은 내용");
    const request = { request_id: crypto.randomUUID(), mission_id: s.mission.id, expected_revision: s.mission.revision,
      target_task_id: null, body_ref: s.source.body_ref };
    await journal.save(request);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await flushAsync();
    click(ui.container.querySelector("summary")!);
    await journal.forget(request);
    const send = vi.spyOn(s.client, "missionMessage");
    click(ui.container.querySelector("li button")!);
    await flushAsync();
    expect(ui.container.querySelector("details")).toBeNull();
    expect(s.input(ui).value).toBe("아직 전송하지 않은 내용");
    expect(s.input(ui).disabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("복구 목록 재조회가 끝난 뒤 늦게 온 이전 결과를 무시하고, 읽기 실패는 다시 시도할 수 있다", async () => {
  const s = await setup(), journal = getMessageJournal();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(journal, "list").mockImplementationOnce(async () => {
    await gate;
    return { recipients: [{ taskId: null, sourceId: null }], invalid: 0 };
  }).mockRejectedValueOnce(new Error("storage unavailable"));
  const ui = renderUi(<PendingMessages missionId={s.mission.id} onOpen={vi.fn()} />);
  try {
    act(() => { window.dispatchEvent(new Event("focus")); });
    await flushAsync();
    expect(ui.container.querySelector("summary")?.textContent).toBe(t("missions.pending.failed"));
    await act(async () => { finish(); });
    expect(ui.container.querySelector("summary")?.textContent).toBe(t("missions.pending.failed"));
    click(ui.container.querySelector("button")!);
    await flushAsync();
    expect(ui.container.querySelector("details")).toBeNull();
  } finally { ui.unmount(); }
});

it("본문 해시가 달라지면 내용을 표시하지 않고 원래 요청 참조로 응답만 확인한다", async () => {
  const s = await setup(), journal = memoryMessageJournalForTests();
  setMessageJournalForTests(journal);
  const ref = await uploadTextArtifact(s.client, "Original text", { missionId: s.mission.id });
  const params = { request_id: crypto.randomUUID(), mission_id: s.mission.id, expected_revision: s.mission.revision,
    target_task_id: null, body_ref: ref };
  await s.client.missionMessage(params); await journal.save(params);
  vi.spyOn(s.client, "artifactRead").mockResolvedValue({ data_b64: btoa("Tampered text"), next_offset: ref.bytes, complete: true });
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = await s.mount();
  expect(s.input(ui).value).toBe(""); expect(s.input(ui).disabled).toBe(true);
  expect(ui.container.textContent).toContain(t("missions.composer.bodyUnavailable"));
  expect(ui.container.textContent).not.toContain("Tampered text");
  click(s.button(ui)); await flushAsync(8);
  expect(send).toHaveBeenCalledTimes(1); expect(send).toHaveBeenCalledWith(params); expect(await journal.load(s.scope)).toBeNull(); ui.unmount();
});

it("이미 완료된 미션이 복원 요청을 거절해도 오류와 본문을 숨기지 않는다", async () => {
  const s = await setup(), journal = getMessageJournal();
  const ref = await uploadTextArtifact(s.client, "아직 저장되지 않은 지시", { missionId: s.mission.id });
  await journal.save({ request_id: crypto.randomUUID(), mission_id: s.mission.id, expected_revision: s.mission.revision,
    target_task_id: null, body_ref: ref });
  s.client.seedMissionEntities(s.mission.id, [{ kind: "mission", value: { ...s.mission, state: "completed" } }]);
  const completed = s.client.missions[0]; seedStore({ missions: [completed] });
  const followUp = vi.fn();
  const ui = renderUi(<MessageComposer mission={completed} recipient="Lead" placeholder="Instruction" onStartFollowUp={followUp} />);
  await flushAsync(6); expect(s.input(ui).value).toBe("아직 저장되지 않은 지시");
  click(s.button(ui)); await flushAsync(8);
  expect(await journal.load(s.scope)).toBeNull();
  expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
  const input = s.input(ui);
  expect(input.value).toBe("아직 저장되지 않은 지시");
  expect(input.disabled).toBe(false); expect(input.readOnly).toBe(true);
  input.focus(); input.select();
  expect(document.activeElement).toBe(input);
  expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe("아직 저장되지 않은 지시");
  click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.lead.followUp"))!);
  expect(followUp).toHaveBeenCalledTimes(1); ui.unmount();
});

it("이전 복구 읽기가 늦게 끝나도 새 화면 상태를 덮어쓰지 않는다", async () => {
  const s = await setup(), journal = getMessageJournal();
  let release!: (value: null) => void;
  vi.spyOn(journal, "load").mockImplementationOnce(() => new Promise(r => { release = r; }));
  const first = renderUi(s.render());
  expect(s.input(first).disabled).toBe(false);
  first.unmount(); act(() => resetMessageDraftsForTests());
  const next = await s.mount(); setValue(s.input(next), "새 화면의 초안");
  release(null); await flushAsync(5);
  expect(s.input(next).value).toBe("새 화면의 초안"); next.unmount();
});

it.each([false, true])("데몬 거절·응답 없음은 원문 코드 대신 작업 화면의 사람 문장으로 보인다: replacement=%s", async replacement => {
  useI18nStore.setState({ language: "ko" });
  const s = await setup(replacement);
  vi.spyOn(s.client, "missionMessage")
    .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "expected revision 3 does not match current revision 4"))
    .mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "daemon request timed out after 5000 ms", true));
  const ui = await s.mount();
  const alertText = () => ui.container.querySelector('[role="alert"]')?.textContent;
  setValue(s.input(ui), "문서도 고쳐 주세요"); click(s.button(ui)); await flushAsync(12);
  // 거절이 확인되면 전송 실패 문장, 응답을 못 받았으면 저장 확인 필요 문장 — 어느 쪽이든 원문 코드는 없다.
  expect(alertText()).toBe(t("missions.lead.sendError", { message: t("missions.error.code.revisionConflict") }));
  click(s.button(ui)); await flushAsync(12);
  expect(alertText()).toBe(t("missions.composer.receiptError", { message: t("missions.error.code.connection") }));
  expect(alertText()).not.toMatch(/DAEMON_UNAVAILABLE|timed out/);
  ui.unmount();
});

it.each(["save", "reject", "receipt"])("전송 실패 설명을 입력창과 버튼에 연결하고 성공하면 해제한다: %s", async failure => {
  const s = await setup();
  if (failure === "save") vi.spyOn(getMessageJournal(), "save").mockRejectedValueOnce(new Error("quota"));
  else vi.spyOn(s.client, "missionMessage").mockRejectedValueOnce(failure === "reject"
    ? new RpcClientError("REVISION_CONFLICT", "stale") : new Error("lost receipt"));
  const ui = await s.mount();
  try {
    setValue(s.input(ui), "검토할 초안");
    click(s.button(ui)); await flushAsync(12);
    const alert = ui.container.querySelector('[role="alert"]')!;
    expect(alert.id).toBeTruthy();
    for (const control of [s.input(ui), s.button(ui)]) {
      expect(control.getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
    }
    click(s.button(ui)); await flushAsync(12);
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    expect(s.input(ui).hasAttribute("aria-describedby")).toBe(false);
    expect(s.button(ui).hasAttribute("aria-describedby")).toBe(false);
  } finally {
    ui.unmount();
  }
});
