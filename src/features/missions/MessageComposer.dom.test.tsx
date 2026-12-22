import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { MissionMessageParams } from "../../generated/MissionMessageParams";
import { t, useI18nStore } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { LeadConversation } from "./LeadConversation";
import { MessageComposer } from "./MessageComposer";
import { newBinding } from "./configuration";
import { notifyBindingEdited } from "./usePendingBinding";
import { usePendingTaskControl } from "./usePendingTaskControl";
import { getMessageJournal, messageScope } from "./messageJournal";
import { readdressDraft, submitMessage } from "./messageSubmission";
import { useMissionStore } from "./store";
import { RunDetail } from "./RunDetail";
import { MISSION_TEXT_MAX_BYTES } from "./artifactUpload";
import { click, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, seedStore, setValue, uploadMockText } from "./testSupport";

beforeEach(() => { resetAllMissionState(); usePreferences.setState({ missionEnterSend: true }); });

async function setup(recipient: "lead" | "task") {
  const client = installMockClient();
  const template = fakeMission({ goal_ref: await uploadMockText(client, "로그인 기능 구현") });
  await client.missionCreate({ request_id: crypto.randomUUID(), title: template.title, repository_path: template.repository_path,
    expected_base_oid: template.base_oid, goal_ref: template.goal_ref, requirements: template.requirements,
    policy: template.policy, role_bindings: template.role_bindings });
  const mission = client.missions[0];
  const task = fakeTask(mission.id, "ready");
  client.seedMissionEntity(mission.id, { kind: "task", value: task });
  seedStore({ missions: [mission], tasks: [task] });
  const render = (m = mission, target = task) => recipient === "lead"
    ? <LeadConversation mission={m} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />
    : <RunDetail mission={m} task={target} detailTab="activity" onDetailTabChange={() => undefined} />;
  const mount = async () => {
    const ui = renderUi(render());
    if (recipient === "task") click(ui.container.querySelector('[data-testid="instruct-toggle"]')!);
    await flushAsync(3);
    return ui;
  };
  const input = (ui: ReturnType<typeof renderUi>) => ui.container.querySelector<HTMLTextAreaElement>(`[data-testid="${recipient === "lead" ? "lead-composer" : "task-composer-input"}"]`)!;
  const button = (ui: ReturnType<typeof renderUi>) => ui.container.querySelector<HTMLButtonElement>(`[data-testid="${recipient === "lead" ? "lead-send" : "task-composer-send"}"]`)!;
  const messages = async () => (await client.missionSnapshot({ mission_id: mission.id, snapshot_id: null, cursor: null })).entities.flatMap(e => e.kind === "message" ? [e.value] : []);
  return { client, mission, task, render, mount, input, button, messages };
}

it.each(["ko", "en"] as const)("%s 작업 추가 후 언어를 바꿔도 안내 문구만 보내지 않는다", async language => {
  const s = await setup("lead");
  useI18nStore.setState({ language });
  const ui = renderUi(s.render({ ...s.mission, state: "running" }));
  await flushAsync();
  click(ui.container.querySelector('[data-testid="lead-add-task"]'));
  const input = s.input(ui);
  const prefix = input.value;
  expect(prefix.trim()).not.toBe("");
  act(() => useI18nStore.setState({ language: language === "ko" ? "en" : "ko" }));
  expect(input.value).toBe(prefix);
  setValue(input, prefix + "  \n");
  const hint = document.getElementById(input.getAttribute("aria-describedby")!);
  expect(hint?.textContent).toBe(t("missions.composer.addTaskHint"));
  expect(s.button(ui).disabled).toBe(true);
  const upload = vi.spyOn(s.client, "artifactBegin");
  pressKey(input, "Enter");
  await act(async () => { await submitMessage(s.mission, null); });
  expect(upload).not.toHaveBeenCalled();
  expect(await s.messages()).toHaveLength(0);
  setValue(input, prefix + "모바일 화면도 조정");
  expect(hint!.isConnected).toBe(false);
  expect(s.button(ui).disabled).toBe(false);
  pressKey(input, "Enter");
  await flushAsync(12);
  expect(await s.messages()).toHaveLength(1);
  ui.unmount();
});

it("작업 추가는 Lead에 보낼 초안만 준비하고 내용 입력을 기다린다", async () => {
  const s = await setup("lead");
  const ui = renderUi(s.render({ ...s.mission, state: "running" }));
  await flushAsync();
  click(ui.container.querySelector('[data-testid="lead-add-task"]'));
  expect(s.input(ui).value).toContain("완료한 작업");
  expect(s.button(ui).disabled).toBe(true);
  expect(await s.messages()).toHaveLength(0);
  setValue(s.input(ui), s.input(ui).value + "모바일 화면도 조정");
  expect(s.button(ui).disabled).toBe(false);
  expect(ui.container.querySelector('[data-testid="lead-add-task"]')).toBeNull();
  ui.unmount();
});

it.each(["lead", "task"] as const)("%s 전송 버튼에서 Enter를 길게 눌러도 응답 손실 뒤 새로 눌러야 수신을 확인한다", async recipient => {
  const s = await setup(recipient);
  const send = vi.spyOn(s.client, "missionMessage").mockRejectedValueOnce(new Error("lost receipt"));
  const ui = await s.mount();
  try {
    const enter = async (repeat: boolean) => {
      const button = s.button(ui);
      const key = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
      act(() => {
        // 브라우저는 취소되지 않은 Enter마다 버튼을 클릭한다.
        if (button.dispatchEvent(key)) button.click();
      });
      await flushAsync(15);
    };
    setValue(s.input(ui), "이전 결과를 검토해 주세요.");
    s.button(ui).focus();
    await enter(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(s.button(ui).textContent).toBe(t("missions.messageRecovery.checkReceipt"));
    expect(document.activeElement).toBe(s.button(ui));
    await enter(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(s.input(ui).value).toBe("이전 결과를 검토해 주세요.");
    await enter(false);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
    expect(await s.messages()).toHaveLength(1);
    expect(s.input(ui).value).toBe("");
    expect(document.activeElement).toBe(s.input(ui));
  } finally {
    ui.unmount();
  }
});

it.each(["lead", "task"] as const)("%s 저장 응답 손실 뒤 화면을 다시 열고 종료 상태에서도 같은 요청을 확인한다", async recipient => {
  const s = await setup(recipient);
  const actual = s.client.missionMessage.bind(s.client);
  const send = vi.spyOn(s.client, "missionMessage").mockImplementationOnce(async params => {
    await actual(params); throw new Error("lost receipt");
  });
  const begin = vi.spyOn(s.client, "artifactBegin");
  let ui = await s.mount();
  setValue(s.input(ui), "이미 작성한 외부 요청을 검토해 주세요.");
  act(() => { s.button(ui).click(); s.button(ui).click(); });
  await flushAsync(15);
  expect(send).toHaveBeenCalledTimes(1);
  expect(s.input(ui).disabled).toBe(true);
  expect(s.button(ui).textContent).toBe(t("missions.messageRecovery.checkReceipt"));
  expect(s.input(ui).closest('[role="group"]')?.querySelector('[role="alert"]')?.textContent)
    .toBe(t("missions.composer.receiptError", { message: "lost receipt" }));
  expect((await s.messages()).length).toBe(1);
  ui.unmount();
  ui = await s.mount();
  expect(s.input(ui).value).toBe("이미 작성한 외부 요청을 검토해 주세요.");
  expect(s.input(ui).disabled).toBe(true);
  const completed = { ...s.client.missions[0], state: "completed" as const, revision: "20" };
  const stoppedTask = { ...s.task, state: "succeeded" as const };
  act(() => seedStore({ missions: [completed], tasks: [stoppedTask] }));
  ui.rerender(s.render(completed, stoppedTask));
  expect(s.button(ui).disabled).toBe(false);
  click(s.button(ui)); await flushAsync(15);
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  expect(begin).toHaveBeenCalledTimes(1);
  expect((await s.messages()).length).toBe(1);
  expect(ui.container.querySelector('[data-testid="message-receipt-note"]')).toBeNull();
  if (recipient === "lead") expect(ui.container.textContent).toContain(t("missions.lead.followUp"));
  else {
    // 끝난 할 일은 새 지시를 받지 않는다 — 확인이 끝나면 입력란 없이 남은 지시가 없다는 안내만 보인다.
    expect(s.input(ui)).toBeNull();
    expect(ui.container.querySelector('[data-testid="task-composer"]')?.textContent).toBe(t("missions.detail.noInstructions"));
  }
  ui.unmount();
});

it.each(["lead", "task"] as const)("%s 확인된 revision 거절 후에만 수정과 새 요청을 허용한다", async recipient => {
  const s = await setup(recipient);
  const send = vi.spyOn(s.client, "missionMessage").mockRejectedValueOnce({ code: "REVISION_CONFLICT", message: "stale" });
  const ui = await s.mount();
  setValue(s.input(ui), "처음 입력"); click(s.button(ui)); await flushAsync(12);
  expect(s.input(ui).disabled).toBe(false);
  expect(s.button(ui).textContent).toBe(t("missions.lead.send"));
  s.client.seedMissionEntities(s.mission.id, [{ kind: "mission", value: { ...s.mission } }]);
  seedStore({ missions: [s.client.missions[0]] });
  setValue(s.input(ui), "검토한 새 입력"); click(s.button(ui)); await flushAsync(12);
  const first = send.mock.calls[0][0], next = send.mock.calls[1][0];
  expect(first.request_id).not.toBe(next.request_id);
  expect(first.body_ref.id).not.toBe(next.body_ref.id);
  expect(next.expected_revision).toBe(String(BigInt(s.mission.revision) + 1n));
  expect(next.target_task_id).toBe(recipient === "lead" ? null : s.task.id);
  expect((await s.messages()).length).toBe(1);
  expect(s.input(ui).value).toBe(""); ui.unmount();
});

it("저장 여부를 모르는 오류는 자동 재시도하지 않고 원래 revision도 유지한다", async () => {
  const s = await setup("lead");
  const send = vi.spyOn(s.client, "missionMessage").mockRejectedValueOnce({ code: "STORAGE_UNAVAILABLE", message: "commit uncertain" });
  const ui = await s.mount();
  setValue(s.input(ui), "예산을 먼저 확인하세요."); click(s.button(ui)); await flushAsync(12);
  expect(send).toHaveBeenCalledTimes(1);
  const request = send.mock.calls[0][0];
  s.client.seedMissionEntities(s.mission.id, [{ kind: "mission", value: { ...s.mission } }]);
  seedStore({ missions: [s.client.missions[0]] });
  click(s.button(ui)); await flushAsync(12); // exact old request: daemon rejects its old revision
  expect(send.mock.calls[1][0]).toEqual(request);
  expect(s.input(ui).disabled).toBe(false);
  expect((await s.messages()).length).toBe(0);
  click(s.button(ui)); await flushAsync(12);
  expect(send.mock.calls[2][0].request_id).not.toBe(request.request_id);
  expect(send.mock.calls[2][0].body_ref).toEqual(request.body_ref);
  expect((await s.messages()).length).toBe(1); ui.unmount();
});

it("본문 업로드 응답 손실은 같은 업로드 ID로 복구하고 메시지는 한 번만 만든다", async () => {
  const s = await setup("lead");
  const actualCommit = s.client.artifactCommit.bind(s.client);
  vi.spyOn(s.client, "artifactCommit").mockImplementationOnce(async params => {
    await actualCommit(params); throw new Error("upload receipt lost");
  });
  const begin = vi.spyOn(s.client, "artifactBegin");
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = await s.mount();
  setValue(s.input(ui), "같은 내용"); click(s.button(ui)); await flushAsync(12);
  expect(send).not.toHaveBeenCalled();
  expect(s.input(ui).disabled).toBe(false);
  click(s.button(ui)); await flushAsync(12);
  expect(begin.mock.calls[1][0]).toEqual(begin.mock.calls[0][0]);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await s.messages()).length).toBe(1); ui.unmount();
});

it("업로드 중 수신 작업을 바꿔도 지시와 응답은 원래 작업에만 적용한다", async () => {
  const s = await setup("task");
  const second = fakeTask(s.mission.id, "ready", { title: "다른 담당" });
  s.client.seedMissionEntity(s.mission.id, { kind: "task", value: second });
  seedStore({ tasks: [second] });
  const commit = s.client.artifactCommit.bind(s.client);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(s.client, "artifactCommit").mockImplementationOnce(async params => { await wait; return commit(params); });
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = await s.mount();
  setValue(s.input(ui), "첫 담당의 입력"); click(s.button(ui)); await flushAsync(5);
  ui.rerender(s.render(s.mission, second)); await flushAsync(3);
  expect(s.input(ui).value).toBe("");
  expect(s.input(ui).disabled).toBe(false);
  setValue(s.input(ui), "둘째 담당의 초안");
  release(); await flushAsync(15);
  expect(send.mock.calls[0][0].target_task_id).toBe(s.task.id);
  expect(s.input(ui).value).toBe("둘째 담당의 초안");
  ui.rerender(s.render());
  expect(s.input(ui).value).toBe("");
  ui.rerender(s.render(s.mission, second)); await flushAsync(3);
  expect(s.input(ui).value).toBe("둘째 담당의 초안"); ui.unmount();
});

it.each(["본문 업로드", "요청 저장"] as const)("%s 중 다른 화면의 배정이 시작되면 전송을 보류한다", async stage => {
  const s = await setup("task");
  const send = vi.spyOn(s.client, "missionMessage");
  const journal = getMessageJournal();
  let control!: ReturnType<typeof usePendingTaskControl>;
  function OtherPanel() {
    control = usePendingTaskControl(s.task.id);
    return null;
  }
  const panel = renderUi(<OtherPanel />);
  const ui = await s.mount();
  if (stage === "본문 업로드") {
    const commit = s.client.artifactCommit.bind(s.client);
    vi.spyOn(s.client, "artifactCommit").mockImplementationOnce(async params => {
      const ref = await commit(params);
      control.beginControl("model");
      return ref;
    });
  } else {
    const save = journal.save.bind(journal);
    vi.spyOn(journal, "save").mockImplementationOnce(async params => {
      await save(params);
      control.beginControl("model");
    });
  }
  try {
    setValue(s.input(ui), "이 지시를 보관하세요.");
    click(s.button(ui));
    await flushAsync(15);
    expect(s.input(ui).value).toBe("이 지시를 보관하세요.");
    expect(s.button(ui).disabled).toBe(true);
    expect(ui.container.textContent).toContain(t("missions.composer.assignmentInterrupted"));
    expect(await journal.load(messageScope(s.mission.id, s.task.id))).toBeNull();
    await act(async () => { await submitMessage(s.mission, s.task); });
    expect(send).not.toHaveBeenCalled();
    act(() => control.endControl());
    expect(s.button(ui).disabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
    click(s.button(ui));
    await flushAsync(15);
    expect(send).toHaveBeenCalledOnce();
  } finally { act(() => control.endControl()); ui.unmount(); panel.unmount(); s.client.dispose(); }
});

it.each(["누락", "시도 불일치", "다른 작업", "종료 중", "상태 미확인"])(
  "실행 정보 %s 중 초안을 작성하고 동기화한 뒤 수신자를 직접 확인한다", async reason => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running", { binding_snapshot: newBinding("codex"), observed_model: "confirmed-model" });
    const stale = reason === "시도 불일치" ? { ...run, attempt: run.attempt + 1 }
      : reason === "다른 작업" ? { ...run, task_id: "other" }
      : { ...run, state: reason === "종료 중" ? "stopping" as const : "unknown" as const };
    seedStore({ missions: [mission], tasks: [task], runs: reason === "누락" ? [] : [stale] });
    const { syncMission } = useMissionStore.getState();
    const sync = vi.fn(async () => { seedStore({ runs: [run] }); });
    useMissionStore.setState({ syncMission: sync });
    const send = vi.spyOn(client, "missionMessage");
    const upload = vi.spyOn(client, "artifactBegin");
    const ui = renderUi(<MessageComposer mission={mission} task={task} recipient={task.title + " · cached-model"} placeholder="" />);
    try {
      await flushAsync();
      const field = ui.container.querySelector("textarea")!;
      const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")!;
      const status = ui.container.querySelector(".team-check-run [role=status]")!;
      expect(field.getAttribute("aria-label")).not.toContain("cached-model");
      expect(ui.container.querySelector("[data-testid=task-recipient]")?.textContent).toContain(task.title);
      expect(status.textContent).toBe(t(reason === "종료 중" ? "missions.composer.endedRun" : "missions.composer.checkRun"));
      expect(field.getAttribute("aria-describedby")).toContain(status.id);
      setValue(field, "동기화해도 남길 초안");
      expect(button.disabled).toBe(true);
      expect(readdressDraft(mission, task)).toBe(false);
      pressKey(field, "Enter");
      await act(async () => { await submitMessage(mission, task); });
      expect(upload).not.toHaveBeenCalled();
      click(ui.container.querySelector(".team-check-run button"));
      expect(sync).toHaveBeenCalledWith(mission.id);
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe("동기화해도 남길 초안");
      expect(button.disabled).toBe(true);
      expect(ui.container.querySelector(".mission-draft-recipient")?.textContent).toContain("confirmed-model");
      click(ui.container.querySelector("[data-testid=draft-recipient]"));
      expect(button.disabled).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
    } finally { ui.unmount(); useMissionStore.setState({ syncMission }); client.dispose(); }
  });

it.each(["본문 업로드", "요청 저장"])("%s 도중 같은 실행이 중단되면 새 지시와 임시 요청을 남기지 않는다", async stage => {
  const { client, mission, task: ready } = await setup("task");
  const task = { ...ready, state: "running" as const };
  const run = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const journal = getMessageJournal();
  const send = vi.spyOn(client, "missionMessage");
  const stop = () => seedStore({ runs: [{ ...run, state: "stopping" }] });
  if (stage === "본문 업로드") {
    const commit = client.artifactCommit.bind(client);
    vi.spyOn(client, "artifactCommit").mockImplementationOnce(async params => {
      const ref = await commit(params);
      stop();
      return ref;
    });
  } else {
    const save = journal.save.bind(journal);
    vi.spyOn(journal, "save").mockImplementationOnce(async params => { await save(params); stop(); });
  }
  const ui = renderUi(<MessageComposer mission={mission} task={task} recipient={task.title} placeholder="" />);
  try {
    await flushAsync();
    const field = ui.container.querySelector("textarea")!;
    setValue(field, "종료 전 초안");
    click(ui.container.querySelector("[data-testid=task-composer-send]"));
    await flushAsync(15);
    expect(send).not.toHaveBeenCalled();
    expect(await journal.load(messageScope(mission.id, task.id))).toBeNull();
    expect(ui.container.querySelector(".team-check-run")?.textContent).toContain(t("missions.composer.endedRun"));
    expect(field.value).toBe("종료 전 초안");
    expect(field.readOnly).toBe(false);
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["본문 업로드", "요청 저장"] as const)("%s 중 모델이 바뀌면 일반 지시도 전송을 멈추고 초안과 수신자 선택을 유지한다", async stage => {
  const s = await setup("task");
  const binding = { ...newBinding("codex"), model_id: "new-codex" };
  s.client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  const next = { ...s.task, binding_id: binding.id };
  const journal = getMessageJournal();
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = await s.mount();
  const change = () => seedStore({ tasks: [next] });
  if (stage === "본문 업로드") {
    const commit = s.client.artifactCommit.bind(s.client);
    vi.spyOn(s.client, "artifactCommit").mockImplementationOnce(async params => {
      const ref = await commit(params);
      change();
      return ref;
    });
  } else {
    const save = journal.save.bind(journal);
    vi.spyOn(journal, "save").mockImplementationOnce(async params => { await save(params); change(); });
  }
  try {
    setValue(s.input(ui), "먼저 문의 경로를 확인하세요.");
    click(s.button(ui));
    await flushAsync(15);
    expect(send).not.toHaveBeenCalled();
    expect(await journal.load(messageScope(s.mission.id, s.task.id))).toBeNull();
    ui.rerender(s.render(s.mission, next));
    await flushAsync();
    expect(s.button(ui).disabled).toBe(true);
    setValue(s.input(ui), "문의 경로와 메뉴를 확인하세요.");
    pressKey(s.input(ui), "Enter");
    await act(async () => { await submitMessage(s.mission, next); });
    expect(send).not.toHaveBeenCalled();
    const review = ui.container.querySelector("[data-testid=draft-recipient]")!;
    expect(review.textContent).toBe(t("missions.messageRecovery.selectNext"));
    click(review);
    expect(document.activeElement).toBe(s.input(ui));
    expect(s.input(ui).value).toBe("문의 경로와 메뉴를 확인하세요.");
    expect(s.button(ui).disabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
    click(s.button(ui));
    await flushAsync(15);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].target_task_id).toBe(next.id);
  } finally { ui.unmount(); s.client.dispose(); }
});

it.each(["program", "auth_route", "credential_ref", "endpoint_ref"] as const)(
  "다른 창에서 %s만 변경해도 추가 지시를 보류하고 다시 전송할 때 초안을 유지한다", async field => {
    const s = await setup("task");
    const binding = { ...newBinding("codex"), model_id: "initial" };
    const task = { ...s.task, binding_id: binding.id };
    seedStore({ tasks: [task] });
    const list = vi.spyOn(s.client, "bindingList").mockResolvedValue({ bindings: [binding] });
    const send = vi.spyOn(s.client, "missionMessage");
    const ui = renderUi(s.render(s.mission, task));
    try {
      click(ui.container.querySelector("[data-testid=instruct-toggle]"));
      await flushAsync(5);
      setValue(s.input(ui), "메뉴 흐름을 확인하세요.");
      const edited = { ...binding, revision: "2" };
      switch (field) {
        case "program": edited.program = "/fixture/bin/codex"; break;
        case "auth_route": edited.auth_route = "api_key"; break;
        case "credential_ref": edited.credential_ref = "keyring:" + crypto.randomUUID(); break;
        case "endpoint_ref": edited.endpoint_ref = crypto.randomUUID(); break;
      }
      list.mockResolvedValue({ bindings: [edited] });
      click(s.button(ui));
      await flushAsync(15);
      expect(send).not.toHaveBeenCalled();
      expect(await getMessageJournal().load(messageScope(s.mission.id, task.id))).toBeNull();
      expect(s.input(ui).value).toBe("메뉴 흐름을 확인하세요.");
      expect(ui.container.textContent).toContain(t("missions.composer.modelChanged"));
      expect(ui.container.innerHTML).not.toContain(edited[field]);
      expect(s.button(ui).disabled).toBe(true);
      expect(ui.container.querySelector(".mission-draft-recipient .link")?.textContent)
        .toContain(t("missions.error.action.openSettings"));
      setValue(s.input(ui), "메뉴 흐름을 다시 확인하세요.");
      pressKey(s.input(ui), "Enter");
      await flushAsync();
      expect(send).not.toHaveBeenCalled();
      click(ui.container.querySelector("[data-testid=draft-recipient]"));
      expect(document.activeElement).toBe(s.input(ui));
      expect(s.button(ui).disabled).toBe(false);
      expect(send).not.toHaveBeenCalled();
      click(s.button(ui));
      await flushAsync(15);
      expect(send).toHaveBeenCalledOnce();
    } finally { ui.unmount(); s.client.dispose(); }
  },
);

it.each(["모델", "공급자", "실제 모델"])("대기 중 작성한 초안과 실행을 시작한 담당자를 비교한다 · %s", async change => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const assigned = { ...newBinding("claude"), model_id: "queued-model", effort: "low" };
  const waiting = fakeTask(mission.id, "ready", { binding_id: assigned.id });
  const launched = change === "공급자" ? { ...assigned, provider_id: "zai-coding-plan" }
    : change === "실제 모델" ? assigned : { ...newBinding("codex"), model_id: "new-model", effort: "high" };
  const active = { ...waiting, state: "running" as const, binding_id: launched.id };
  const run = fakeRun(mission.id, active, "running", { binding_snapshot: launched,
    requested_model: launched.model_id, observed_model: change === "실제 모델" ? "observed" : launched.model_id });
  seedStore({ missions: [mission], tasks: [waiting] });
  const send = vi.spyOn(client, "missionMessage");
  const view = (task: typeof waiting) => <MessageComposer mission={mission} task={task}
    assigned={assigned} recipient={task.title} placeholder="" />;
  const ui = renderUi(view(waiting));
  try {
    await flushAsync();
    const field = ui.container.querySelector("textarea")!;
    setValue(field, "기존 요청에 이어 진행해 주세요.");
    act(() => seedStore({ tasks: [active], runs: [run] }));
    ui.rerender(view(active));
    const notice = ui.container.querySelector(".mission-draft-recipient")!;
    expect(notice.textContent).toContain("queued-model · Effort low → " + t("missions.composer.currentAgent"));
    if (change === "공급자") expect(notice.textContent).toMatch(/anthropic.*→.*zai-coding-plan/);
    else if (change === "실제 모델") expect(notice.textContent).toContain("observed · Effort low");
    else expect(notice.textContent).toMatch(/Codex.*new-model · Effort high/);
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")!;
    expect(button.disabled).toBe(true);
    click(notice.querySelector("button"));
    expect(button.disabled).toBe(false);
    expect(field.value).toBe("기존 요청에 이어 진행해 주세요.");
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["모델", "공급자", "Effort", "요청 저장 중"] as const)("연결 ID가 같아도 %s 변경 시 새 설정을 검토해야 전송한다", async change => {
  const s = await setup("task");
  const old = { ...newBinding(change === "공급자" ? "claude" : "codex"), model_id: "initial", effort: "medium" };
  const next = change === "공급자" ? { ...old, provider_id: "zai-coding-plan" }
    : change === "모델" ? { ...old, model_id: "updated" } : { ...old, effort: "high" };
  let current = old;
  s.client.bindingList = vi.fn(async () => ({ bindings: [current] }));
  const task = { ...s.task, binding_id: old.id };
  seedStore({ tasks: [task] });
  const ui = renderUi(s.render(s.mission, task));
  const send = vi.spyOn(s.client, "missionMessage");
  const journal = getMessageJournal();
  try {
    click(ui.container.querySelector("[data-testid=instruct-toggle]"));
    await flushAsync(5);
    expect(s.client.bindingList).toHaveBeenCalledTimes(1);
    setValue(s.input(ui), "메뉴 흐름을 확인하세요.");
    if (change === "요청 저장 중") {
      const save = journal.save.bind(journal);
      vi.spyOn(journal, "save").mockImplementationOnce(async params => {
        await save(params);
        current = next;
        notifyBindingEdited(s.client, old.id);
      });
    } else {
      current = next;
      // An edit made in another window is discovered only on send.
      if (change === "Effort") act(() => notifyBindingEdited(s.client, old.id));
    }
    if (change === "Effort") await flushAsync();
    else { click(s.button(ui)); await flushAsync(15); }
    expect(send).not.toHaveBeenCalled();
    expect(await journal.load(messageScope(s.mission.id, task.id))).toBeNull();
    expect(s.button(ui).disabled).toBe(true);
    expect(s.input(ui).value).toBe("메뉴 흐름을 확인하세요.");
    const notice = ui.container.querySelector(".mission-draft-recipient")!;
    expect(notice.textContent).toContain("initial · Effort medium");
    if (change === "공급자") expect(notice.textContent).toMatch(/anthropic.*→.*zai-coding-plan/);
    expect(notice.textContent).toContain(next.model_id);
    expect(notice.textContent).toContain("Effort " + next.effort);
    expect(ui.container.querySelector(".mission-composer [role=alert]")).toBeNull();
    click(notice.querySelector("button"));
    expect(s.button(ui).disabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
    current = { ...next, label: "이름만 변경" };
    click(s.button(ui));
    await flushAsync(15);
    expect(send).toHaveBeenCalledTimes(1);
    expect(s.input(ui).value).toBe("");
  } finally { ui.unmount(); s.client.dispose(); }
});

it("배정 모델이 목록에 없으면 초안만 작성하고 새로고침 후 수신자를 확인해야 업로드한다", async () => {
  const s = await setup("task");
  const binding = { ...newBinding("codex"), model_id: "restored-model" };
  const task = { ...s.task, binding_id: binding.id };
  seedStore({ tasks: [task] });
  vi.spyOn(s.client, "bindingList").mockResolvedValue({ bindings: [binding] }).mockResolvedValueOnce({ bindings: [] });
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = renderUi(s.render(s.mission, task));
  try {
    click(ui.container.querySelector("[data-testid=instruct-toggle]"));
    await flushAsync(5);
    const upload = vi.spyOn(s.client, "artifactBegin");
    const field = s.input(ui);
    setValue(field, "모델 확인 후 전송");
    expect(s.button(ui).disabled).toBe(true);
    expect(ui.container.querySelector("[data-testid=draft-recipient]")).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.composer.awaitingModel"));
    pressKey(field, "Enter");
    await flushAsync();
    expect(upload).not.toHaveBeenCalled();
    click(ui.container.querySelector(".mission-catalog-error button"));
    await flushAsync(5);
    expect(field.value).toBe("모델 확인 후 전송");
    expect(ui.container.textContent).not.toContain(t("missions.composer.awaitingModel"));
    expect(ui.container.querySelector(".mission-draft-recipient")?.textContent).toContain(binding.model_id);
    expect(s.button(ui).disabled).toBe(true);
    click(ui.container.querySelector("[data-testid=draft-recipient]"));
    expect(send).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    click(s.button(ui));
    await flushAsync(15);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); s.client.dispose(); }
});

it("꺼진 연결로 보낼 추가 지시는 입력만 허용하고 연결을 켠 뒤에도 자동 전송하지 않는다", async () => {
  const s = await setup("task");
  const binding = { ...newBinding("codex"), model_id: "next", effort: "high", enabled: false };
  const task = { ...s.task, binding_id: binding.id };
  seedStore({ tasks: [task] });
  const list = vi.spyOn(s.client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = renderUi(s.render(s.mission, task));
  try {
    click(ui.container.querySelector("[data-testid=instruct-toggle]"));
    await flushAsync(5);
    const upload = vi.spyOn(s.client, "artifactBegin");
    expect(ui.container.querySelector(".mission-composer [data-testid=disabled-connection]")?.textContent)
      .toContain("Codex · next · Effort high");
    setValue(s.input(ui), "추가 지시");
    pressKey(s.input(ui), "Enter");
    await flushAsync();
    expect(s.button(ui).disabled).toBe(true);
    expect(upload).not.toHaveBeenCalled();
    list.mockResolvedValue({ bindings: [{ ...binding, enabled: true }] });
    act(() => notifyBindingEdited(s.client, binding.id));
    await flushAsync(5);
    expect(s.input(ui).value).toBe("추가 지시");
    expect(s.button(ui).disabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
    click(s.button(ui));
    await flushAsync(15);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); s.client.dispose(); }
});

it.each([
  ["조회 실패", "missions.composer.modelCheckFailed"],
  ["연결 비활성화", "missions.composer.modelDisabled"],
  ["연결 누락", "missions.composer.modelMissing"],
] as const)("다음 모델 %s 시 전송 기록을 만들지 않고 같은 초안으로 다시 시도한다", async (reason, notice) => {
  const s = await setup("task");
  const binding = { ...newBinding("codex"), model_id: "next", effort: "high" };
  const task = { ...s.task, binding_id: binding.id };
  seedStore({ tasks: [task] });
  const read = vi.spyOn(s.client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const send = vi.spyOn(s.client, "missionMessage");
  const save = vi.spyOn(getMessageJournal(), "save");
  const ui = renderUi(s.render(s.mission, task));
  try {
    click(ui.container.querySelector("[data-testid=instruct-toggle]"));
    await flushAsync(5);
    const upload = vi.spyOn(s.client, "artifactBegin");
    setValue(s.input(ui), "내용 유지");
    if (reason === "연결 비활성화") read.mockResolvedValueOnce({ bindings: [{ ...binding, enabled: false }] });
    else if (reason === "연결 누락") read.mockResolvedValue({ bindings: [] });
    else read.mockRejectedValueOnce(new Error("offline"));
    click(s.button(ui));
    await flushAsync(15);
    expect(save).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(s.input(ui).value).toBe("내용 유지");
    expect(ui.container.querySelector(".mission-composer [role=alert]")?.textContent)
      .toContain(t(notice));
    if (reason === "연결 누락") {
      expect(s.button(ui).disabled).toBe(true);
      read.mockResolvedValue({ bindings: [binding] });
      act(() => notifyBindingEdited(s.client, binding.id));
      await flushAsync(5);
      expect(s.button(ui).disabled).toBe(false);
      expect(send).not.toHaveBeenCalled();
    }
    click(s.button(ui));
    await flushAsync(15);
    expect(send).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); s.client.dispose(); }
});

it.each(["lead", "task"] as const)("%s 업로드 중 종료되면 새 메시지를 저장하지 않는다", async recipient => {
  const s = await setup(recipient);
  const commit = s.client.artifactCommit.bind(s.client);
  vi.spyOn(s.client, "artifactCommit").mockImplementationOnce(async params => {
    const ref = await commit(params);
    seedStore({ missions: [{ ...s.mission, state: "cancelled" }], tasks: [{ ...s.task, state: "succeeded" }] });
    return ref;
  });
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = await s.mount();
  setValue(s.input(ui), "중단 후 실행하지 마세요."); click(s.button(ui)); await flushAsync(12);
  expect(send).not.toHaveBeenCalled();
  expect(s.input(ui).value).toBe("중단 후 실행하지 마세요.");
  expect(s.input(ui).closest('[role="group"]')?.querySelector('[role="alert"]')?.textContent)
    .toContain(t("missions.composer.closed"));
  ui.unmount();
});

it("서로 다른 미션과 전체/개별 수신자의 초안을 섞지 않는다", async () => {
  const s = await setup("lead");
  const ui = await s.mount();
  setValue(s.input(ui), "첫 미션 전체 지시");
  const other = fakeMission(); seedStore({ missions: [other] });
  ui.rerender(s.render(other)); await flushAsync(3);
  expect(s.input(ui).value).toBe(""); setValue(s.input(ui), "다른 미션 지시");
  ui.rerender(s.render()); expect(s.input(ui).value).toBe("첫 미션 전체 지시");
  const detail = renderUi(<RunDetail mission={s.mission} task={s.task} detailTab="activity" onDetailTabChange={() => undefined} />);
  click(detail.container.querySelector('[data-testid="instruct-toggle"]')!);
  expect(detail.container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("");
  ui.unmount(); detail.unmount();
});

it.each(["ko", "en"] as const)("%s 빈 내용·UTF-8 상한·Enter 설정을 두 입력창에 적용한다", async language => {
  const s = await setup("task"); useI18nStore.setState({ language });
  const send = vi.spyOn(s.client, "missionMessage");
  const ui = await s.mount();
  expect(s.button(ui).disabled).toBe(true);
  setValue(s.input(ui), "한".repeat(Math.floor(MISSION_TEXT_MAX_BYTES / 3) + 1));
  expect(s.button(ui).disabled).toBe(true);
  const alert = ui.container.querySelector('[role="alert"]')!;
  expect(alert.textContent).toBe(t("missions.messageRecovery.tooLarge", { excess: 2 }));
  const timing = ui.container.querySelector("[data-testid=task-delivery-hint]")!;
  expect(s.input(ui).getAttribute("aria-describedby")?.split(" ")).toEqual([timing.id, alert.id]);
  expect(s.input(ui).getAttribute("aria-invalid")).toBe("true");
  setValue(s.input(ui), "정확한 지시");
  expect(s.input(ui).getAttribute("aria-describedby")).toBe(timing.id);
  expect(s.input(ui).hasAttribute("aria-invalid")).toBe(false);
  act(() => usePreferences.setState({ missionEnterSend: false }));
  pressKey(s.input(ui), "Enter"); await flushAsync(5); expect(send).not.toHaveBeenCalled();
  pressKey(s.input(ui), "Enter", { ctrlKey: true }); await flushAsync(12);
  expect(send).toHaveBeenCalledTimes(1); ui.unmount();
});

it("동시에 열린 같은 수신자의 입력창은 하나의 전송만 시작한다", async () => {
  const s = await setup("lead");
  let resolve!: (value: Awaited<ReturnType<typeof s.client.missionMessage>>) => void;
  const send = vi.spyOn(s.client, "missionMessage").mockImplementation((_params: MissionMessageParams) => new Promise(r => { resolve = r; }));
  const first = await s.mount(), second = await s.mount();
  setValue(s.input(first), "동시에 보내지 않기");
  act(() => { s.button(first).click(); s.button(second).click(); }); await flushAsync(12);
  expect(send).toHaveBeenCalledTimes(1); expect(s.input(second).readOnly).toBe(true);
  resolve({ mission_id: s.mission.id, revision: "2", event_seq: "1", entity_ids: [] }); await flushAsync();
  expect(s.input(first).value).toBe(""); expect(s.input(second).value).toBe(""); first.unmount(); second.unmount();
});

it("작성 중 미션이 완료되면 전송 없이 초안을 선택해 후속 작업에 복사할 수 있다", async () => {
  const s = await setup("lead");
  const ui = await s.mount();
  const draft = "다음 작업에서\n로그인 오류도 확인해 주세요.";
  setValue(s.input(ui), draft);
  ui.rerender(s.render({ ...s.mission, state: "completed" }));
  const input = s.input(ui);
  expect(input.disabled).toBe(false);
  expect(input.readOnly).toBe(true);
  input.focus();
  input.select();
  expect(document.activeElement).toBe(input);
  expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe(draft);
  expect(s.button(ui).disabled).toBe(true);
  expect(ui.container.querySelector('[data-testid="composer-follow-up"]')).not.toBeNull();
  ui.unmount();
});

it("종료·보관·검증 작업과 다른 미션의 수신자는 새 전송을 막는다", async () => {
  const s = await setup("task");
  const send = vi.spyOn(s.client, "missionMessage");
  const begin = vi.spyOn(s.client, "artifactBegin");
  const ui = await s.mount();
  setValue(s.input(ui), "보관된 초안");
  for (const [mission, task] of [
    [{ ...s.mission, state: "stopping" as const }, s.task],
    [{ ...s.mission, state: "failed" as const }, s.task],
    [{ ...s.mission, archived_at: new Date().toISOString() }, s.task],
    [s.mission, { ...s.task, state: "succeeded" as const }],
    [s.mission, { ...s.task, kind: "verify" as const }],
    [s.mission, { ...s.task, mission_id: "another-mission" }],
  ] as const) {
    ui.rerender(s.render(mission, task));
    expect(s.input(ui).disabled).toBe(false);
    expect(s.input(ui).readOnly).toBe(true);
    expect(s.button(ui).disabled).toBe(true);
    expect(s.input(ui).value).toBe("보관된 초안");
  }
  expect(send).not.toHaveBeenCalled(); expect(begin).not.toHaveBeenCalled(); ui.unmount();
});

it.each([
  ["completed", "missions.composer.lockedCompleted", "composer-follow-up", "missions.lead.followUp"],
  ["failed", "missions.composer.lockedFailed", "composer-same-goal", "missions.outcome.sameGoal"],
  ["cancelled", "missions.composer.lockedCancelled", "composer-same-goal", "missions.outcome.sameGoal"],
] as const)("%s 작업의 전체 입력창은 상태별 잠김 문구와 다음 작업 버튼을 보인다", async (state, lockedKey, buttonId, labelKey) => {
  const mission = fakeMission({ state });
  seedStore({ missions: [mission] });
  const followUp = vi.fn(), sameGoal = vi.fn(), openResult = vi.fn();
  const ui = renderUi(<MessageComposer mission={mission} recipient={t("missions.lead.composerLabel")} placeholder=""
    onStartFollowUp={followUp} onStartSameGoal={sameGoal} onOpenResult={openResult} />);
  await flushAsync(3);
  expect(ui.container.querySelector('[data-testid="composer-locked"]')?.textContent).toBe(t(lockedKey));
  const button = ui.container.querySelector<HTMLButtonElement>(`[data-testid="${buttonId}"]`)!;
  expect(button.textContent).toBe(t(labelKey));
  click(button);
  expect(state === "completed" ? followUp : sameGoal).toHaveBeenCalledTimes(1);
  const note = ui.container.querySelector('[data-testid="follow-up-note"]');
  if (state === "completed") {
    // 확정되지 않은 채 끝난 작업의 후속 작업은 현재 HEAD에서 시작한다 — 결과를 먼저 가져오라는 안내.
    expect(note?.textContent).toContain(t("missions.composer.followUpBaseNote"));
    click(ui.container.querySelector('[data-testid="follow-up-open-result"]')!);
    expect(openResult).toHaveBeenCalledTimes(1);
  } else {
    expect(note).toBeNull();
  }
  expect(ui.container.querySelector('[data-testid="lead-composer"]')).toBeNull();
  ui.unmount();
});

it("확정된 작업의 후속 작업 안내는 이전 확정 결과 위에서 시작한다고 알린다(확정 전 안내와 구분)", async () => {
  const mission = fakeMission({ state: "completed", phase: "done", accepted_at: "2026-09-13T03:00:00.000Z" });
  seedStore({ missions: [mission] });
  const openResult = vi.fn();
  const ui = renderUi(<MessageComposer mission={mission} recipient={t("missions.lead.composerLabel")} placeholder=""
    onStartFollowUp={vi.fn()} onOpenResult={openResult} />);
  await flushAsync(3);
  const note = ui.container.querySelector('[data-testid="follow-up-note"]');
  expect(note?.textContent).toContain(t("missions.composer.followUpAcceptedNote"));
  expect(note?.textContent).not.toContain(t("missions.composer.followUpBaseNote"));
  click(ui.container.querySelector('[data-testid="follow-up-open-result"]')!);
  expect(openResult).toHaveBeenCalledTimes(1);
  ui.unmount();
});

it("멈추는 중·보관된 작업의 입력창은 상태별 이유를 보이고 연결 끊김이면 전송을 막는다", async () => {
  const mission = fakeMission({ state: "stopping" });
  seedStore({ missions: [mission] });
  const render = (m = mission, disconnected = false) =>
    <MessageComposer mission={m} recipient={t("missions.lead.composerLabel")} placeholder="" disconnected={disconnected} />;
  const ui = renderUi(render());
  await flushAsync(3);
  expect(ui.container.querySelector('[data-testid="composer-locked"]')?.textContent).toBe(t("missions.composer.lockedStopping"));
  ui.rerender(render({ ...mission, state: "running", archived_at: "2026-09-13T02:00:00.000Z" }));
  expect(ui.container.querySelector('[data-testid="composer-locked"]')?.textContent).toBe(t("missions.composer.lockedArchived"));
  const running = { ...mission, state: "running" as const };
  ui.rerender(render(running, true));
  setValue(ui.container.querySelector<HTMLTextAreaElement>('[data-testid="lead-composer"]')!, "끊긴 동안 쓴 요청");
  expect(ui.container.querySelector<HTMLTextAreaElement>('[data-testid="lead-composer"]')!.disabled).toBe(false);
  expect(ui.container.querySelector<HTMLButtonElement>('[data-testid="lead-send"]')!.disabled).toBe(true);
  expect(ui.container.querySelector('[data-testid="composer-offline"]')?.textContent).toBe(t("missions.composer.lockedOffline"));
  const offlineInput = ui.container.querySelector<HTMLTextAreaElement>('[data-testid="lead-composer"]')!;
  const offlineNote = ui.container.querySelector<HTMLElement>('[data-testid="composer-offline"]')!;
  expect(offlineNote.getAttribute("role")).toBe("status");
  expect(offlineInput.getAttribute("aria-describedby")).toBe(offlineNote.id);
  ui.rerender(render(running, false));
  expect(ui.container.querySelector<HTMLButtonElement>('[data-testid="lead-send"]')!.disabled).toBe(false);
  expect(offlineInput.hasAttribute("aria-describedby")).toBe(false);
  ui.unmount();
});


it("보내는 동안 입력창은 읽기 전용일 뿐 비활성이 되지 않는다 — 비활성이 되면 브라우저가 초점을 빼 Enter로 보낸 뒤 이어 쓸 수 없었다", async () => {
  const s = await setup("lead");
  let resolve!: (value: Awaited<ReturnType<typeof s.client.missionMessage>>) => void;
  vi.spyOn(s.client, "missionMessage").mockImplementation(() => new Promise(r => { resolve = r; }));
  const ui = await s.mount();
  const input = s.input(ui);
  input.focus();
  setValue(input, "이어서 쓸 메시지");
  pressKey(input, "Enter"); await flushAsync(12);
  expect(s.button(ui).disabled).toBe(true);
  expect(input.disabled).toBe(false); expect(input.readOnly).toBe(true);
  resolve({ mission_id: s.mission.id, revision: "2", event_seq: "1", entity_ids: [] }); await flushAsync();
  expect(input.value).toBe(""); expect(input.readOnly).toBe(false); expect(document.activeElement).toBe(input);
  ui.unmount();
});

it.each(["lead", "task"] as const)("%s 빠른 Enter와 클릭은 한 번만 전송하고 거절 후 키 반복으로 재전송하지 않는다", async recipient => {
  const s = await setup(recipient);
  const send = vi.spyOn(s.client, "missionMessage").mockRejectedValueOnce({ code: "REVISION_CONFLICT", message: "stale" });
  const ui = await s.mount();
  const input = s.input(ui);
  const text = "  원본 초안\n두 번째 줄  ";
  try {
    setValue(input, text);
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      s.button(ui).click();
    });
    await flushAsync(15);
    expect(send).toHaveBeenCalledTimes(1);
    expect(input.value).toBe(text);
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    act(() => { input.dispatchEvent(repeat); });
    await flushAsync(15);
    expect(repeat.defaultPrevented).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(input.value).toBe(text);
    pressKey(input, "Enter");
    await flushAsync(15);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await s.messages()).toHaveLength(1);
    expect(input.value).toBe("");
  } finally {
    ui.unmount();
  }
});
