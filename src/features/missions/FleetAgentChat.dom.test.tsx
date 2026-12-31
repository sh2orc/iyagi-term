import { act, createRef } from "react";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { newBinding } from "./configuration";
import { FleetNotePreview } from "./FleetAgentChat";
import { instructionRecipient, restoreMessageDraft, setMessageDraft } from "./messageSubmission";
import { InspectorExecutionCounts, type FleetInspectorPosition, type FleetInspectorReader } from "./MissionFleet";
import { startMissionSync, upsertMissionSummaries, useMissionStore } from "./store";
import { click, fakeDecision, fakeMessage, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient,
  pressKey, renderUi, resetAllMissionState, seedStore, setValue, uploadMockText } from "./testSupport";

it.each(["대화 중", "복원"] as const)("같은 제목의 병렬 작업과 구분해 같은 할 일의 새 담당자에게 연결한다 · %s", async mode => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { title: "API" });
  const first = fakeRun(mission.id, task, "running", { binding_snapshot: newBinding("claude") });
  const other = fakeTask(mission.id, "running", { title: task.title });
  const peer = fakeRun(mission.id, other, "running", { observed_model: "other-model" });
  const retry = { ...task, attempt_count: 2 };
  const next = fakeRun(mission.id, retry, "running", {
    observed_model: "current-model", binding_snapshot: { ...newBinding("codex"), effort: "high" },
  });
  const text = "작성하던 추가 지시";
  let replaced = mode === "복원";
  if (replaced) {
    await restoreMessageDraft(mission.id, task.id);
    setMessageDraft(mission.id, task.id, text, null, instructionRecipient(task, mission));
  }
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
    mission_id: mission.id, snapshot_id: "chat", at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission" as const, value: mission },
      { kind: "task" as const, value: other }, { kind: "run" as const, value: peer },
      { kind: "task" as const, value: replaced ? retry : task }, { kind: "run" as const, value: replaced ? next : first },
    ],
  }));
  const send = vi.spyOn(client, "missionMessage");
  const logs = vi.spyOn(client, "missionActivity");
  const stop = startMissionSync(client);
  const position = createRef<FleetInspectorReader>();
  const ui = renderUi(<InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same"
    showOutput={false} readPosition={position} initialPosition={{ missionId: mission.id, source: peer.id,
      chat: { taskId: task.id, runId: first.id, returnChat: { taskId: other.id, runId: peer.id } } }} />);
  const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]");
  const submit = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")!;
  try {
    await flushAsync(16);
    if (!replaced) {
      setValue(field()!, text);
      replaced = true;
      act(() => seedStore({ tasks: [retry], runs: [{ ...first, state: "failed" }, { ...next, state: "starting" }] }));
      expect(ui.container.querySelector(".fleet-chat-change button")).toBeNull();
      expect(submit().disabled).toBe(true);
      act(() => seedStore({ runs: [next] }));
    } else expect(field()).toBeNull();
    const notice = ui.container.querySelector(".fleet-chat-change")!;
    expect(notice.textContent).toContain("Codex · current-model · Effort high");
    expect(notice.textContent).not.toContain("other-model");
    expect(notice.textContent).toContain(t(mode === "복원" ? "missions.fleet.openCurrentChat" : "missions.talk.readdress"));
    click(notice.querySelector("button"));
    await flushAsync(16);
    expect(field()?.value).toBe(text);
    expect(document.activeElement).toBe(field());
    expect(ui.container.querySelector("[data-testid=task-recipient]")?.textContent).toContain("Codex · current-model · Effort high");
    expect(position.current?.()?.source).toBe(peer.id);
    expect(position.current?.()?.chat).toEqual({ taskId: task.id, runId: next.id, returnChat: { taskId: other.id, runId: peer.id } });
    if (mode === "복원") {
      expect(submit().disabled).toBe(true);
      click(ui.container.querySelector("[data-testid=draft-recipient]"));
    }
    expect(submit().disabled).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
  }
});

it.each(["교체", "목록 없음", "지난 시도"] as const)("종료된 질문의 작성자와 다음 실행 모델을 구분한다 · %s", async mode => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ open_decision_count: 1 });
  const after = { ...newBinding("codex"), model_id: "next-codex" };
  const task = fakeTask(mission.id, "awaiting_input", {
    title: "API", binding_id: after.id, attempt_count: mode === "지난 시도" ? 3 : 2,
  });
  const failed = fakeRun(mission.id, task, "failed", {
    binding_snapshot: newBinding("claude"), failure_code: "AUTH_REQUIRED", attempt: 1,
  });
  const run = fakeRun(mission.id, task, "succeeded", {
    binding_snapshot: newBinding("claude"), attempt: 2,
  });
  task.active_run_id = null;
  const question = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id,
    question_ref: await uploadMockText(client, "Claude 인증을 복원할까요?") });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, snapshot_id: "snap", at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission", value: mission }, { kind: "decision", value: question },
      { kind: "task", value: task }, { kind: "run", value: run }, { kind: "run", value: failed },
    ],
  });
  client.bindingList = vi.fn(async () => ({ bindings: mode === "목록 없음" ? [] : [after] }));
  const read = vi.spyOn(client, "artifactRead");
  const open = vi.fn();
  const ui = renderUi(<InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same"
    showOutput={false} onDecision={open} />);
  try {
    await flushAsync(12);
    if (mode === "지난 시도") {
      expect(ui.container.querySelector(".fleet-open-decision")).toBeNull();
      expect(client.bindingList).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      return;
    }
    const button = ui.container.querySelector(".fleet-open-decision")!;
    expect(button.textContent).toContain(t("missions.fleet.requestedBy", { cli: "Claude Code" }));
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    const model = mode === "목록 없음" ? t("missions.office.modelUnknown") : "Codex · next-codex";
    expect(button.textContent).toContain(t("missions.talk.afterReply", { model }));
    expect(read).not.toHaveBeenCalled();
    ui.rerender(<InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same"
      showOutput onDecision={open} />);
    await flushAsync(12);
    const history = ui.container.querySelector(".fleet-question-history");
    if (mode === "교체") expect(history?.textContent).toBe(t("missions.talk.authHistory", { runtime: "Claude Code" }));
    else expect(history).toBeNull();
    click(button);
    expect(open).toHaveBeenCalledWith(question.id);
  } finally {
    ui.unmount();
    client.dispose();
    resetAllMissionState();
  }
});

it("요청 당시의 CLI와 질문을 표시하고 숨긴 로그와 접힌 승인 요청의 본문은 읽지 않는다", async () => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ open_decision_count: 2 });
  const task = fakeTask(mission.id, "awaiting_input", { title: "API" });
  const run = fakeRun(mission.id, task, "awaiting_input", { binding_snapshot: newBinding("codex") });
  const question = fakeDecision(mission.id, {
    affected_task_ids: [task.id], requesting_run_id: run.id, blocking: true,
    question_ref: await uploadMockText(client, "Which endpoint?"),
  });
  const change = JSON.stringify({ type: "file_change", details_available: true, reason: null, grant_root: null,
    changes: [{ path: "api.ts", kind: { type: "update" }, diff: "+ hidden patch contents" }] });
  const approval = fakeDecision(mission.id, {
    affected_task_ids: [task.id], requesting_run_id: run.id, kind: "approval",
    question_ref: await uploadMockText(client, JSON.stringify({ question: change })),
  });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, snapshot_id: "snap", at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission", value: mission }, { kind: "task", value: task }, { kind: "run", value: run },
      { kind: "decision", value: approval }, { kind: "decision", value: question },
    ],
  });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  const read = vi.spyOn(client, "artifactRead");
  const open = vi.fn();
  const view = (showOutput: boolean) => <InspectorExecutionCounts mission={mission} primaryClis=""
    refreshKey="same" showOutput={showOutput} onDecision={open} />;
  const ui = renderUi(view(false));
  try {
    await flushAsync();
    expect(ui.container.textContent).toContain(t("missions.fleet.requestedBy", { cli: "Codex" }));
    expect(ui.container.querySelector(".fleet-agent-info")?.textContent).toContain(t("missions.tabBadge.decision", { count: 2 }));
    click(ui.container.querySelector("[data-fleet-request]"));
    expect(open).toHaveBeenCalledWith(question.id);
    expect(read).not.toHaveBeenCalled();
    ui.rerender(view(true));
    await flushAsync();
    expect(ui.container.querySelector(".fleet-question-preview")?.textContent).toBe("Which endpoint?");
    expect(read.mock.calls.map(([p]) => p.artifact_id)).toEqual([question.question_ref.id]);
    const more = ui.container.querySelector<HTMLDetailsElement>(".fleet-other-requests")!;
    act(() => {
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
    });
    await flushAsync();
    expect(more.textContent).toContain("api.ts");
    expect(more.textContent).not.toContain("hidden patch contents");
    click(more.querySelector(".fleet-open-decision"));
    expect(open).toHaveBeenCalledWith(approval.id);
    ui.rerender(view(false));
    expect(ui.container.querySelector(".fleet-question-preview")).toBeNull();
  } finally {
    ui.unmount();
    client.dispose();
    resetAllMissionState();
  }
});

it.each(["담당 유지", "담당 교체"])("최근 전송이 성공해도 미확인 지시를 남기고 같은 실행에만 재전송한다 · %s", async mode => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const a = fakeTask(mission.id, "running", { title: "API" });
  const b = fakeTask(mission.id, "running", { title: "UI" });
  const first = fakeRun(mission.id, a, "running");
  const second = fakeRun(mission.id, b, "running");
  const toA = { target_task_id: a.id, run_id: first.id };
  const failed = fakeMessage(mission.id, "user", {
    ...toA, delivery: "unknown", created_at: "2026-09-13T01:30:00.000Z",
    body_ref: await uploadMockText(client, "API 문서도 수정해 주세요."),
  });
  const replaced = fakeMessage(mission.id, "user", { ...toA, delivery: "rejected" });
  const followUp = fakeMessage(mission.id, "user", {
    ...toA, supersedes_message_id: replaced.id, created_at: "2026-09-13T02:00:00.000Z",
    body_ref: await uploadMockText(client, "문서 수정 지시를 보완합니다."),
  });
  const answer = fakeMessage(mission.id, "user", {
    ...toA, delivery: "rejected", created_at: "2026-09-13T03:00:00.000Z",
  });
  const closed = fakeDecision(mission.id, { state: "answered", answer_message_id: answer.id });
  const messages = [followUp, answer, failed, replaced,
    fakeMessage(mission.id, "user", { ...toA, run_id: "previous", delivery: "rejected" }),
    fakeMessage(mission.id, "user", { ...toA, run_id: "previous", delivery: "queued" }),
    fakeMessage(mission.id, "user", { target_task_id: a.id, delivery: "queued" }),
    fakeMessage(mission.id, "user", { target_task_id: b.id, delivery: "queued" }),
  ];
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, snapshot_id: "snap", at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission", value: mission },
      ...messages.map(value => ({ kind: "message" as const, value })),
      { kind: "task", value: a }, { kind: "run", value: first },
      { kind: "task", value: b }, { kind: "run", value: second },
      { kind: "decision", value: closed },
    ],
  });
  const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage").mockResolvedValue({
    mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: ["replacement"],
  });
  // 목 데몬은 이 작업을 모른다. 본문 업로드만 작업 없이 받고 전송 경로는 그대로 둔다.
  const begin = client.artifactBegin.bind(client);
  vi.spyOn(client, "artifactBegin").mockImplementation(params => begin({ ...params, mission_id: null }));
  const stop = startMissionSync(client);
  const view = (showOutput: boolean) => <InspectorExecutionCounts mission={mission} primaryClis=""
    refreshKey="same" showOutput={showOutput} />;
  const ui = renderUi(view(false));
  const row = (id: string) => ui.container.querySelector('[data-fleet-run="' + id + '"]')!;
  const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
  try {
    await flushAsync();
    expect(row(first.id).querySelector("[data-delivery=delivered]")).not.toBeNull();
    expect(row(first.id).textContent).toContain(t("missions.talk.queuedInstructions", { count: 1 }));
    expect(row(second.id).querySelector("[data-delivery=queued]")).not.toBeNull();
    expect(row(first.id).textContent).toContain(t("missions.office.reviewHidden", { count: 1 }));
    const hidden = mode === "담당 교체";
    if (!hidden) ui.rerender(view(true));
    await flushAsync();
    expect(read).not.toHaveBeenCalled();
    click(row(first.id).querySelector("button.fleet-delivery-action"));
    await flushAsync(15);
    const panel = ui.container.querySelector(".fleet-agent-chat")!;
    expect(panel.querySelector(".team-original")?.textContent).toBe("API 문서도 수정해 주세요.");
    expect(read.mock.calls.map(([p]) => p.artifact_id)).toEqual([failed.body_ref.id]);
    if (hidden) expect(activity).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    pressKey(panel, "Escape");
    await flushAsync();
    expect(panel.querySelector("[data-delivery=delivered]")?.textContent)
      .toContain(t("missions.talk.queuedInstructions", { count: 1 }));
    setValue(field(), "새 지시 초안");
    click(panel.querySelector(".receipt-toggle"));
    await flushAsync(15);
    expect(panel.querySelector(".receipt-nav")?.textContent).toContain("3/3");
    if (hidden) {
      expect(panel.querySelector(".receipt-text")).toBeNull();
      click(panel.querySelector(".receipt-nav button"));
      expect(panel.querySelector(".receipt-text")).toBeNull();
      click(panel.querySelector(".receipt-review"));
      await flushAsync();
      expect(panel.querySelector(".team-original")?.textContent).toBe("API 문서도 수정해 주세요.");
      expect(read.mock.calls.map(([p]) => p.artifact_id)).toEqual([failed.body_ref.id]);
      expect(activity).not.toHaveBeenCalled();
      pressKey(panel, "Escape");
      await flushAsync();
    } else {
      expect(panel.querySelector(".receipt-text")?.textContent).toBe("문서 수정 지시를 보완합니다.");
      pressKey(panel.querySelector(".receipt-history")!, "Escape");
    }
    expect(panel.querySelector(".receipt-history")).toBeNull();
    expect(field().value).toBe("새 지시 초안");
    click(panel.querySelector("button.fleet-delivery-action"));
    await flushAsync();
    click(panel.querySelector("[data-testid=message-replace-open]"));
    expect(panel.querySelector<HTMLTextAreaElement>("[data-testid=message-replacement-body]")?.value)
      .toBe("API 문서도 수정해 주세요.");
    const commit = client.artifactCommit.bind(client);
    vi.spyOn(client, "artifactCommit").mockImplementationOnce(async params => {
      const ref = await commit(params);
      if (mode === "담당 교체") useMissionStore.setState(s => ({
        tasks: { ...s.tasks, [a.id]: { ...a, active_run_id: "reassigned" } },
      }));
      return ref;
    });
    click(panel.querySelector("[data-testid=message-replacement-send]"));
    await flushAsync(20);
    if (mode === "담당 교체") {
      expect(send).not.toHaveBeenCalled();
      expect(panel.textContent).toContain(t("missions.fleet.recipientChanged"));
    } else {
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toMatchObject({
        mission_id: mission.id, target_task_id: a.id, supersedes_message_id: failed.id,
      });
      pressKey(panel, "Escape");
    }
    expect(field().value).toBe("새 지시 초안");
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
  }
});

it.each(["실행 합류", "출력 재개", "대화 복원", "최신 활동 복원", "대화 상대 종료", "고정 실행 종료"])(
  "병렬 실행이 보일 때 대화 상대와 명시적으로 선택한 최신 활동을 구분해 로그를 읽는다 · %s", async mode => {
    resetAllMissionState();
    const client = installMockClient({ resourceIntervalMs: 0 });
    let mission = fakeMission({ revision: "5", semantic_revision: "5" });
    const api = fakeTask(mission.id, "running", { title: "API" });
    const review = fakeTask(mission.id, "running", { title: "UI" });
    const first = fakeRun(mission.id, api, "running");
    const second = fakeRun(mission.id, review, "running", { last_activity_at: "2026-09-13T01:00:03.000Z" });
    const latest = mode === "최신 활동 복원" || mode === "고정 실행 종료";
    const ended = mode === "대화 상대 종료" || mode === "고정 실행 종료";
    let initialPosition: FleetInspectorPosition | undefined;
    if (ended) {
      initialPosition = { missionId: mission.id, source: "ended", followChat: mode === "대화 상대 종료",
        chat: { taskId: "previous-task", runId: "ended" } };
    } else if (mode === "대화 복원" || latest) {
      initialPosition = { missionId: mission.id, chat: { taskId: api.id, runId: first.id }, source: latest ? "" : undefined };
    }
    vi.spyOn(client, "missionList").mockImplementation(async () => ({ items: [mission], next_cursor: null }));
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: mission.revision, at_seq: mission.revision, revision: mission.revision,
      expires_at: mission.created_at, next_cursor: null, entities: [
        { kind: "mission" as const, value: mission },
        { kind: "task" as const, value: api }, { kind: "run" as const, value: first },
        ...(mode === "실행 합류" && mission.revision === "5" ? [] : [
          { kind: "task" as const, value: review }, { kind: "run" as const, value: second },
        ]),
      ],
    }));
    const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({
      body_ref: null, next_offset: "0", complete: false,
    });
    const requestedRuns = () => new Set(activity.mock.calls.map(([params]) => params.run_id));
    const stop = startMissionSync(client);
    const position = createRef<FleetInspectorReader>();
    const view = (showOutput: boolean) => <InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same"
      showOutput={showOutput} initialPosition={initialPosition} readPosition={position} />;
    const ui = renderUi(view(mode !== "출력 재개"));
    const picker = () => ui.container.querySelector<HTMLSelectElement>(".fleet-output-picker select");
    try {
      await flushAsync();
      if (ended) {
        expect(ui.container.textContent).toContain(t("missions.fleet.followResumed"));
        expect(ui.container.querySelector(".fleet-agent-chat")).toBeNull();
        expect(picker()?.value).toBe("");
        expect(requestedRuns()).toEqual(new Set([second.id]));
        expect(position.current?.()?.source).toBe(latest ? "" : undefined);
        activity.mockClear();
        click(ui.container.querySelector(`[data-fleet-run="${first.id}"] button`));
        await flushAsync();
      } else if (!initialPosition) {
        click(ui.container.querySelector(`[data-fleet-run="${first.id}"] button`));
        await flushAsync();
        expect(picker()).toBeNull();
        if (mode === "출력 재개") expect(activity).not.toHaveBeenCalled();
        else {
          mission = { ...mission, revision: "6", semantic_revision: "6" };
          act(() => upsertMissionSummaries([mission]));
        }
        ui.rerender(view(true));
        await flushAsync();
      }
      const expected = latest ? second.id : first.id;
      expect(picker()?.value).toBe(latest ? "" : first.id);
      expect(ui.container.querySelector(".mission-fleet-log-source")
        ?.closest<HTMLElement>("[data-fleet-run]")?.dataset.fleetRun).toBe(expected);
      if (mode === "고정 실행 종료") expect(requestedRuns().has(first.id)).toBe(false);
      else expect(requestedRuns()).toEqual(new Set([expected]));
      expect(ui.container.querySelector("[data-testid=task-composer-input]")?.getAttribute("aria-label")).toContain(api.title);
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      resetAllMissionState();
    }
  },
);

it("최신 출력이 다른 담당자를 따라갈 때만 대화 로그로 복귀하고 자동 전환 시 초안을 유지한다", async () => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  let mission = fakeMission({ revision: "5", semantic_revision: "5" });
  const api = fakeTask(mission.id, "running", { title: "API" });
  const review = fakeTask(mission.id, "running", { title: "UI" });
  const first = fakeRun(mission.id, api, "running");
  const second = fakeRun(mission.id, review, "running", { last_activity_at: "2026-09-13T01:00:01.000Z" });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
    mission_id: mission.id, snapshot_id: mission.revision, at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission" as const, value: mission },
      { kind: "task" as const, value: api }, { kind: "run" as const, value: { ...first } },
      { kind: "task" as const, value: review }, { kind: "run" as const, value: second },
    ],
  }));
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  const stop = startMissionSync(client);
  const position = createRef<FleetInspectorReader>();
  const view = () => <InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same" showOutput
    readPosition={position} />;
  const ui = renderUi(view());
  const back = () => Array.from(ui.container.querySelectorAll<HTMLButtonElement>(".fleet-agent-chat-tools button"))
    .find(button => button.textContent === t("missions.fleet.recipientLog"));
  const source = () => ui.container.querySelector(".mission-fleet-log-source")
    ?.closest<HTMLElement>("[data-fleet-run]")?.dataset.fleetRun;
  try {
    await flushAsync();
    click(ui.container.querySelector(`[data-fleet-run="${first.id}"] button`));
    await flushAsync();
    const picker = ui.container.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
    const input = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
    setValue(input, "API 초안");
    expect(source()).toBe(first.id);
    expect(back()).toBeUndefined();
    picker.focus();
    setValue(picker, "");
    expect(source()).toBe(second.id);
    expect(document.activeElement).toBe(picker);
    click(back()!);
    expect(picker.value).toBe(first.id);
    expect(source()).toBe(first.id);
    expect(back()).toBeUndefined();
    expect(document.activeElement).toBe(input);

    setValue(picker, "");
    const button = back()!;
    button.focus();
    mission = { ...mission, revision: "6" };
    act(() => upsertMissionSummaries([mission]));
    ui.rerender(view());
    await flushAsync();
    expect(source()).toBe(second.id);
    expect(document.activeElement).toBe(button);

    first.last_activity_at = "2026-09-13T01:00:02.000Z";
    mission = { ...mission, revision: "7" };
    act(() => upsertMissionSummaries([mission]));
    ui.rerender(view());
    await flushAsync();
    expect(picker.value).toBe("");
    expect(source()).toBe(first.id);
    expect(back()).toBeUndefined();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-label")).toContain(api.title);
    expect(input.value).toBe("API 초안");

    click(ui.container.querySelector(`[data-fleet-run="${second.id}"] button`));
    await flushAsync();
    const reviewField = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
    expect(reviewField.getAttribute("aria-label")).toContain(review.title);
    expect(reviewField.value).toBe("");
    expect(picker.value).toBe("");
    expect(source()).toBe(first.id);
    expect(back()).toBeDefined();
    pressKey(reviewField, "Escape");
    expect(position.current?.()).toEqual({ missionId: mission.id, source: "" });

    // 고정한 실행의 담당자와 잠시 대화해도 로그까지 대화를 따라가지는 않는다.
    setValue(picker, second.id);
    const openChat = async (id: string) => {
      click(ui.container.querySelector(`[data-fleet-run="${id}"] button`));
      await flushAsync();
    };
    await openChat(second.id);
    expect(back()).toBeUndefined();
    await openChat(first.id);
    expect(picker.value).toBe(second.id);
    expect(source()).toBe(second.id);
    expect(position.current?.()).toEqual({
      missionId: mission.id, source: second.id, chat: { taskId: api.id, runId: first.id },
    });
    expect(ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")?.value).toBe("API 초안");
    click(back()!);
    expect(source()).toBe(first.id);
    await openChat(second.id);
    expect(source()).toBe(second.id);
    expect(position.current?.()?.followChat).toBe(true);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
  }
});

it("새 메모를 담당자와 로그 순서에 관계없이 한 건씩 열고 원문을 숨긴 동안에는 건수를 유지한다", async () => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  let mission = fakeMission({ revision: "5", semantic_revision: "5" });
  const api = fakeTask(mission.id, "running", { title: "API" });
  const review = fakeTask(mission.id, "running", { title: "Review" });
  const web = fakeTask(mission.id, "running", { title: "Web" });
  const a = fakeRun(mission.id, api, "running");
  const b = fakeRun(mission.id, review, "running");
  const c = fakeRun(mission.id, web, "running");
  const incoming = async (run: typeof a, minute: number, text: string) => fakeMessage(mission.id, "agent", {
    target_task_id: run.task_id, run_id: run.id, created_at: `2026-09-13T01:0${minute}:00.000Z`,
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${api.id} ${a.id}] ${text}`),
  });
  const notes = [await incoming(b, 0, "Existing")];
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
    mission_id: mission.id, snapshot_id: mission.revision, at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission" as const, value: mission },
      ...[api, review, web].map(value => ({ kind: "task" as const, value })),
      ...[a, b, c].map(value => ({ kind: "run" as const, value })),
      ...notes.map(value => ({ kind: "message" as const, value })),
    ],
  }));
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  const stop = startMissionSync(client);
  const position = createRef<FleetInspectorReader>();
  const view = () => <aside className="fleet-inspector" tabIndex={-1}>
    <InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same" showOutput={false}
      initialPosition={{ missionId: mission.id, source: b.id }} readPosition={position} />
  </aside>;
  const ui = renderUi(view());
  const next = () => ui.container.querySelector<HTMLButtonElement>(".fleet-next-note");
  const preview = () => ui.container.querySelector<HTMLElement>(".fleet-note-preview")!;
  const text = () => preview().querySelector(".fleet-peer-note p")?.textContent;
  const reveal = () => click(preview().querySelector(".fleet-note-toggle input"));
  const count = (n: number) => t("missions.talk.otherNotes", { count: n });
  try {
    await flushAsync();
    click(ui.container.querySelector(`[data-fleet-run="${a.id}"] button`));
    await flushAsync();
    const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
    setValue(field, "API 초안");
    const original = position.current?.();
    expect(next()).toBeNull();
    const queued = { ...await incoming(b, 1, "First"), delivery: "queued" as const, run_id: null };
    notes.push(await incoming(b, 3, "Third"), await incoming(c, 2, "Second"),
      await incoming(b, 4, "Fourth"), queued);
    mission = { ...mission, revision: "6", semantic_revision: "6" };
    act(() => upsertMissionSummaries([mission]));
    ui.rerender(view());
    await flushAsync(20);
    expect(next()?.textContent).toContain(count(4));
    expect(next()?.textContent).toContain("Review");
    click(next());
    await flushAsync();
    expect(next()?.textContent).toContain(count(4));
    expect(read).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(preview().querySelector(".fleet-note-toggle input"));
    reveal();
    await flushAsync();
    expect(text()).toBe("First");
    expect(next()?.textContent).toContain(count(3));
    expect(next()?.textContent).toContain("Web");
    pressKey(preview(), "Escape");
    expect(document.activeElement).toBe(next());
    // 읽은 대기 메모가 다른 실행에 배정되어도 Review에 남은 두 건을 놓치지 않는다.
    notes[notes.indexOf(queued)] = { ...queued, run_id: "other-run", delivery: "delivered" };
    mission = { ...mission, revision: "7", semantic_revision: "7" };
    act(() => upsertMissionSummaries([mission]));
    ui.rerender(view());
    await flushAsync(20);
    expect(next()?.textContent).toContain(count(3));
    click(next());
    expect(text()).toBeUndefined();
    reveal();
    await flushAsync();
    expect(text()).toBe("Second");
    expect(next()?.textContent).toContain(count(2));
    click(next());
    expect(text()).toBeUndefined();
    reveal();
    await flushAsync();
    expect(text()).toBe("Third");
    expect(next()?.textContent).toContain(count(1));
    click(next());
    await flushAsync();
    expect(text()).toBe("Fourth");
    expect(next()).toBeNull();
    const restored = position.current?.();
    expect(restored).toEqual({ ...original, notes: expect.objectContaining({ initial: original?.notes?.initial }) });
    expect(restored?.notes?.bookmarks.get(b.id)?.cursor.id).toBe(notes[3].id);
    expect(restored?.notes?.bookmarks.get(c.id)?.cursor.id).toBe(notes[2].id);
    expect(original?.notes?.bookmarks.size).toBe(0);
    expect(field.value).toBe("API 초안");
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
  }
});

it("다른 실행의 메모만 읽어도 대화와 고정 로그를 유지하고 새 메모와 재배정을 구분한다", async () => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  let mission = fakeMission({ revision: "5", semantic_revision: "5" });
  const api = fakeTask(mission.id, "running", { title: "API" });
  const uiTask = fakeTask(mission.id, "running", { title: "UI" });
  const a = fakeRun(mission.id, api, "running");
  let b = fakeRun(mission.id, uiTask, "running");
  const makeNote = async (minute: number, text: string) => fakeMessage(mission.id, "agent", {
    target_task_id: uiTask.id, run_id: b.id, created_at: "2026-09-13T01:0" + minute + ":00.000Z",
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${api.id} ${a.id}] ${text}`),
  });
  const first = await makeNote(1, "Initial schema");
  const notes = [first];
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
    mission_id: mission.id, snapshot_id: mission.revision, at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission" as const, value: mission },
      { kind: "task" as const, value: api }, { kind: "run" as const, value: a },
      { kind: "task" as const, value: { ...uiTask } }, { kind: "run" as const, value: b },
      ...notes.map(value => ({ kind: "message" as const, value })),
    ],
  }));
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  const stop = startMissionSync(client);
  const position = createRef<FleetInspectorReader>();
  const view = (showOutput = false) => <aside className="fleet-inspector" tabIndex={-1}>
    <InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same" showOutput={showOutput}
      initialPosition={{ missionId: mission.id, source: b.id }} readPosition={position} />
  </aside>;
  const ui = renderUi(view());
  const refresh = async (revision: string, output = false) => {
    mission = { ...mission, revision, semantic_revision: revision };
    act(() => upsertMissionSummaries([mission]));
    ui.rerender(view(output));
    await flushAsync(20);
  };
  const trigger = () => ui.container.querySelector<HTMLButtonElement>(".fleet-notes-action")!;
  const panel = () => ui.container.querySelector<HTMLElement>(".fleet-note-preview")!;
  const text = () => ui.container.querySelector(".fleet-peer-note p")?.textContent;
  try {
    await flushAsync();
    expect(trigger().hasAttribute("data-fresh")).toBe(false);
    click(ui.container.querySelector(`[data-fleet-run="${a.id}"] button`));
    await flushAsync();
    const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
    setValue(field, "API 초안");
    const original = position.current?.();
    notes.push(await makeNote(2, "Second schema"));
    await refresh("6");
    expect(trigger().textContent).toContain(t("missions.talk.newPeers", { count: 1 }));
    click(trigger());
    await flushAsync();
    expect(panel().getAttribute("aria-label")).toContain("UI");
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(read).not.toHaveBeenCalled();
    expect(trigger().hasAttribute("data-fresh")).toBe(true);
    click(panel().querySelector(".fleet-note-toggle input"));
    await flushAsync();
    expect(text()).toBe("Second schema");
    expect(trigger().hasAttribute("data-fresh")).toBe(false);
    click(panel().querySelector(".fleet-peer-nav button"));
    await flushAsync();
    expect(text()).toBe("Initial schema");
    pressKey(panel(), "Escape");
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    notes.push(await makeNote(3, "Third schema"));
    await refresh("7");
    expect(trigger().textContent).toContain(t("missions.talk.newPeers", { count: 1 }));
    click(trigger());
    expect(text()).toBeUndefined();
    ui.rerender(view(true));
    await flushAsync();
    expect(text()).toBe("Initial schema");
    expect(panel().querySelector(".fleet-peer-nav .link")?.textContent).toContain(t("missions.talk.newPeers", { count: 1 }));
    expect(position.current?.()).toEqual({ ...original, notes: {
      initial: original?.notes?.initial,
      bookmarks: new Map([[b.id, { cursor: { id: first.id, latest: notes[1].id },
        lastSeen: { id: notes[1].id, created_at: notes[1].created_at } }]]),
    } });
    expect(field.value).toBe("API 초안");
    click(panel().querySelector(".fleet-peer-note button"));
    await flushAsync();
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("API 초안");
    expect(position.current?.()?.source).toBe(b.id);
    expect(position.current?.()?.chat?.returnNote?.cursor.id).toBe(first.id);
    expect(ui.container.querySelector(".fleet-chat-return")).toBeNull();
    click(trigger());
    click(panel().querySelector(".fleet-peer-nav .link"));
    await flushAsync();
    expect(text()).toBe("Third schema");
    pressKey(panel(), "Escape");
    click(ui.container.querySelector(".fleet-note-return"));
    await flushAsync();
    expect(text()).toBe("Initial schema");
    expect(ui.container.querySelector(".fleet-peer-nav .link")).toBeNull();
    click(ui.container.querySelector(`[data-fleet-run="${b.id}"] button`));
    click(trigger());
    await flushAsync();
    // 새 실행은 할 일의 시도 횟수도 함께 올린다 — 어긋나면 이 실행은 대화 대상이 아니다.
    uiTask.attempt_count = 2;
    b = fakeRun(mission.id, uiTask, "running", { attempt: 2 });
    notes.push(await makeNote(4, "New run"));
    await refresh("8", true);
    expect(panel().textContent).toContain(t("missions.fleet.previewEnded"));
    expect(text()).toBeUndefined();
    click(trigger());
    await flushAsync();
    expect(text()).toBe("New run");
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
  }
});

it.each(["바로 복귀", "받은 메모 경유", "원래 실행 교체", "답장 대상 종료"] as const)("다른 담당자의 메모에 답장한 뒤 이전 대화로 돌아간다 · %s", async mode => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const tasks = ["API", "UI", "Review"].map(title => fakeTask(mission.id, "running", { title }));
  const runs = tasks.map(task => fakeRun(mission.id, task, "running"));
  const [api, web, reviewer] = runs;
  const note = fakeMessage(mission.id, "agent", {
    target_task_id: web.task_id, run_id: web.id,
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${reviewer.task_id} ${reviewer.id}] Review ready`),
  });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, snapshot_id: "preview-reply", revision: mission.revision, at_seq: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission", value: mission }, ...tasks.map(value => ({ kind: "task" as const, value })),
      ...runs.map(value => ({ kind: "run" as const, value })), { kind: "message", value: note },
    ],
  });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  const send = vi.spyOn(client, "missionMessage");
  const stop = startMissionSync(client);
  const position = createRef<FleetInspectorReader>();
  const view = (initialPosition?: FleetInspectorPosition) => <aside className="fleet-inspector">
    <InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same" showOutput
      initialPosition={initialPosition} readPosition={position} />
  </aside>;
  const ui = renderUi(view({ missionId: mission.id, source: web.id }));
  const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
  const resume = () => ui.container.querySelector<HTMLButtonElement>(".fleet-chat-return");
  const original = { taskId: api.task_id, runId: api.id };
  try {
    await flushAsync();
    click(ui.container.querySelector(`[data-fleet-run="${api.id}"] button`));
    await flushAsync();
    setValue(field(), "API 초안");
    click(ui.container.querySelector(".fleet-notes-action"));
    await flushAsync();
    click(ui.container.querySelector(".fleet-note-preview .fleet-peer-note button"));
    await flushAsync();
    expect(field().getAttribute("aria-label")).toContain("Review");
    setValue(field(), "Review 초안");
    const answering = position.current?.();
    expect(answering?.chat?.returnChat).toEqual(original);
    expect(answering?.chat?.returnNote?.runId).toBe(web.id);
    expect(resume()?.textContent).toContain(t("missions.talk.resumeDraft"));
    expect(resume()?.textContent).toContain("API");
    expect(ui.container.querySelector(".fleet-note-return")?.textContent).toContain("UI");
    if (mode === "바로 복귀") {
      click(ui.container.querySelector(".fleet-notes-action"));
      await flushAsync();
      click(ui.container.querySelector(".fleet-note-preview .fleet-peer-note button"));
      await flushAsync();
      expect(position.current?.()?.chat?.returnChat).toEqual(original);
      expect(field().value).toBe("Review 초안");
    }
    if (mode === "원래 실행 교체") {
      const retry = { ...tasks[0], attempt_count: 2 };
      const replacement = fakeRun(mission.id, retry, "running");
      act(() => useMissionStore.setState(s => ({
        tasks: { ...s.tasks, [retry.id]: retry }, runs: { ...s.runs, [replacement.id]: replacement },
      })));
      expect(resume()).toBeNull();
      expect(ui.container.querySelector(".fleet-note-return")).not.toBeNull();
      expect(field().value).toBe("Review 초안");
    } else {
      ui.rerender(<div />);
      if (mode === "답장 대상 종료") {
        tasks[2].active_run_id = null;
        tasks[2].state = "succeeded";
        reviewer.state = "succeeded";
      }
      ui.rerender(view(answering));
      await flushAsync(20);
      if (mode === "답장 대상 종료") {
        expect(field()).toBeNull();
        expect(ui.container.textContent).toContain(t("missions.fleet.previousChatEnded"));
        expect(resume()?.textContent).toContain("API");
      }
      if (mode === "받은 메모 경유") {
        click(ui.container.querySelector(".fleet-note-return"));
        await flushAsync();
        expect(field().getAttribute("aria-label")).toContain("UI");
        expect(ui.container.querySelector(".fleet-peer-note p")?.textContent).toBe("Review ready");
      }
      click(resume());
      await flushAsync();
      expect(position.current?.()?.chat).toEqual(original);
      expect(document.activeElement).toBe(field());
      expect(field().value).toBe("API 초안");
      expect(resume()).toBeNull();
      if (mode !== "답장 대상 종료") {
        expect(ui.container.querySelector(`[data-fleet-run="${reviewer.id}"] button`)?.textContent).toContain(t("missions.talk.draft"));
      }
    }
    expect(position.current?.()?.source).toBe(web.id);
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
  }
});

it("관제에서 실행별 팀 메모를 구분하고 답장할 때 원래 대화의 초안을 보존한다", async () => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const sender = fakeTask(mission.id, "running", { title: "API" });
  const recipient = fakeTask(mission.id, "running", { title: "UI" });
  const a = fakeRun(mission.id, sender, "running");
  const b = fakeRun(mission.id, recipient, "running");
  const body = await uploadMockText(client, `[TEAM_NOTE ${sender.id} ${a.id}] Schema ready`);
  const note = fakeMessage(mission.id, "agent", { target_task_id: recipient.id, run_id: b.id, body_ref: body });
  const planner = fakeTask(mission.id, "running", { title: "Plan" });
  const plan = fakeRun(mission.id, planner, "running", { last_activity_at: "2026-09-13T01:00:03.000Z" });
  const update = fakeMessage(mission.id, "agent", {
    target_task_id: recipient.id, delivery: "queued", created_at: "2026-09-13T01:01:00.000Z",
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${planner.id} ${plan.id}] Check plan`),
  });
  const incoming = fakeMessage(mission.id, "agent", {
    target_task_id: recipient.id, run_id: b.id, created_at: "2026-09-13T01:02:00.000Z",
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${planner.id} ${plan.id}] Plan changed`),
  });
  const previous = fakeMessage(mission.id, "agent", {
    target_task_id: recipient.id, run_id: "previous", created_at: "2026-12-20T00:00:00Z",
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${sender.id} ${a.id}] Old schema`),
  });
  const pastInstruction = fakeMessage(mission.id, "user", {
    target_task_id: recipient.id, run_id: "previous", delivery: "rejected",
  });
  vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, snapshot_id: "snap", at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null, entities: [
      { kind: "mission", value: mission },
      { kind: "task", value: sender }, { kind: "run", value: a },
      { kind: "task", value: recipient }, { kind: "run", value: b },
      { kind: "task", value: planner }, { kind: "run", value: plan },
      { kind: "message", value: update },
      { kind: "message", value: note }, { kind: "message", value: previous },
      { kind: "message", value: pastInstruction },
    ],
  });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  const stop = startMissionSync(client);
  const position = createRef<FleetInspectorReader>();
  const view = (showOutput: boolean, initialPosition?: FleetInspectorPosition) => <aside className="fleet-inspector">
    <InspectorExecutionCounts mission={mission} primaryClis="" refreshKey="same" showOutput={showOutput}
      readPosition={position} initialPosition={initialPosition} />
  </aside>;
  const ui = renderUi(view(false));
  const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
  const chat = (id: string) => ui.container.querySelector(`[data-fleet-run="${id}"] button`);
  const reply = () => ui.container.querySelector(".fleet-peer-note button");
  const text = () => ui.container.querySelector(".fleet-peer-note p")?.textContent;
  const readBody = (id: string) => read.mock.calls.some(([p]) => p.artifact_id === id);
  try {
    await flushAsync();
    expect(ui.container.querySelector(`[data-fleet-run="${b.id}"]`)?.textContent).toContain(t("missions.talk.noteCount", { count: 2 }));
    click(chat(b.id));
    await flushAsync();
    expect(read).not.toHaveBeenCalled();
    expect(ui.container.querySelector(".fleet-peer-note")).toBeNull();
    expect(ui.container.querySelector(".fleet-agent-chat [data-delivery=rejected]")).toBeNull();
    setValue(field(), "UI 초안");
    click(ui.container.querySelector(".fleet-note-toggle input"));
    await flushAsync();
    expect(text()).toBe("Check plan");
    expect(ui.container.querySelector(".fleet-output-picker")).toBeNull();
    expect(reply()?.getAttribute("aria-label")).toContain("Plan");
    expect(readBody(body.id)).toBe(false);
    click(ui.container.querySelector(".fleet-peer-nav button"));
    await flushAsync();
    expect(text()).toBe("Schema ready");
    expect(reply()?.getAttribute("aria-label")).toContain("API");
    const cursor = { id: note.id, latest: update.id };
    const reading = position.current?.();
    expect(reading?.chat).toEqual({ taskId: recipient.id, runId: b.id, noteCursor: cursor });
    ui.rerender(<div />);
    ui.rerender(view(false, reading));
    await flushAsync(20);
    expect(text()).toBeUndefined();
    expect(field().value).toBe("UI 초안");
    ui.rerender(view(true));
    await flushAsync();
    expect(text()).toBe("Schema ready");
    click(reply());
    await flushAsync();
    expect(field().getAttribute("aria-label")).toContain("API");
    expect(field().value).toBe("");
    expect(chat(b.id)?.textContent).toContain(t("missions.talk.draft"));
    expect(ui.container.querySelector<HTMLSelectElement>(".fleet-output-picker select")?.value).toBe(a.id);
    const picker = () => ui.container.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
    setValue(picker(), plan.id);
    const answering = position.current?.();
    expect(answering?.source).toBe(plan.id);
    expect(answering?.chat).toEqual({
      taskId: sender.id, runId: a.id, returnNote: { taskId: recipient.id, runId: b.id, cursor },
    });
    ui.rerender(<div />);
    ui.rerender(view(true, answering));
    await flushAsync(20);
    expect(field().getAttribute("aria-label")).toContain("API");
    click(ui.container.querySelector(".fleet-note-return"));
    await flushAsync();
    expect(picker().value).toBe(plan.id);
    expect(ui.container.querySelector(".fleet-agent-chat-tools")?.textContent).toContain(t("missions.fleet.recipientLog"));
    expect(field().value).toBe("UI 초안");
    expect(text()).toBe("Schema ready");

    const logSource = () => ui.container.querySelector(".mission-fleet-log-source")
      ?.closest<HTMLElement>("[data-fleet-run]")?.dataset.fleetRun;
    // 현재 대화 상대와 같은 실행을 직접 고정한 뒤 답장해도 원래 로그를 유지한다.
    const pin = () => ui.container.querySelector<HTMLInputElement>(".fleet-log-pin input");
    expect(pin()?.checked).toBe(true);
    const sourceLabel = ui.container.querySelector<HTMLLabelElement>(".fleet-output-picker label[for]");
    expect(sourceLabel?.htmlFor).toBe(picker().id);
    expect(sourceLabel?.textContent).toBe(t("missions.fleet.outputSource"));
    click(pin());
    expect(pin()?.checked).toBe(false);
    expect(picker().value).toBe(b.id);
    click(pin());
    expect(pin()?.checked).toBe(true);
    click(reply());
    await flushAsync();
    expect(field().getAttribute("aria-label")).toContain("API");
    expect(logSource()).toBe(b.id);
    expect(pin()?.checked).toBe(true);
    click(ui.container.querySelector(".fleet-note-return"));
    await flushAsync();
    expect(picker().value).toBe(b.id);
    expect(text()).toBe("Schema ready");

    // 직접 선택한 자동 추적은 답장과 화면 복귀를 거쳐도 세 번째 실행을 계속 따라간다.
    setValue(picker(), "");
    expect(pin()).toBeNull();
    click(reply());
    await flushAsync();
    expect(field().getAttribute("aria-label")).toContain("API");
    expect(picker().value).toBe("");
    expect(logSource()).toBe(plan.id);
    const following = position.current?.();
    expect(following?.source).toBe("");
    ui.rerender(<div />);
    ui.rerender(view(true, following));
    await flushAsync(20);
    click(ui.container.querySelector(".fleet-note-return"));
    await flushAsync();
    expect(picker().value).toBe("");
    expect(logSource()).toBe(plan.id);
    expect(field().value).toBe("UI 초안");
    expect(text()).toBe("Schema ready");

    act(() => useMissionStore.setState(s => ({
      messages: { ...s.messages, [incoming.id]: incoming, [note.id]: { ...note, delivery: "rejected" } },
    })));
    await flushAsync();
    expect(text()).toBe("Schema ready");
    expect(ui.container.querySelector(".fleet-peer-note")?.getAttribute("data-delivery")).toBe("rejected");
    expect(ui.container.querySelector(".fleet-peer-nav .link")?.textContent).toContain(t("missions.talk.newPeers", { count: 1 }));
    expect(readBody(incoming.body_ref.id)).toBe(false);
    act(() => useMissionStore.setState(s => ({
      tasks: { ...s.tasks, [sender.id]: { ...sender, active_run_id: "another-run" } },
    })));
    expect(reply()).toBeNull();
    expect(text()).toBe("Schema ready");
    expect(ui.container.querySelector(".fleet-peer-note")?.textContent).toContain(t("missions.talk.senderEnded"));
    click(ui.container.querySelector(".fleet-peer-nav .link"));
    await flushAsync();
    expect(text()).toBe("Plan changed");
    expect(reply()?.getAttribute("aria-label")).toContain("Plan");
    expect(ui.container.querySelector(".fleet-peer-nav .link")).toBeNull();
    expect(readBody(previous.body_ref.id)).toBe(false);
    expect(field().value).toBe("UI 초안");
    act(() => useMissionStore.setState(s => ({
      messages: { ...s.messages, [incoming.id]: { ...incoming, run_id: "another-recipient" } },
    })));
    expect(text()).toBeUndefined();
    expect(reply()).toBeNull();
    expect(ui.container.querySelector(".fleet-peer-nav")?.textContent).toContain(t("missions.talk.missingNote"));
    click(ui.container.querySelector(".fleet-peer-nav button"));
    await flushAsync();
    expect(text()).toBe("Check plan");
    expect(field().value).toBe("UI 초안");
    ui.rerender(view(false));
    expect(ui.container.querySelector(".fleet-peer-note")).toBeNull();
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetAllMissionState();
  }
});

it("보관 기간이 지난 메모는 만료를 안내하고 확인한 메모로 넘기며 일시 오류는 다시 읽게 한다", async () => {
  resetAllMissionState();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { title: "UI" });
  const run = fakeRun(mission.id, task, "running");
  const note = fakeMessage(mission.id, "agent", { target_task_id: task.id, run_id: run.id });
  seedStore({ missions: [mission], tasks: [task], runs: [run], messages: [note] });
  act(() => useMissionStore.setState({ sync: { [mission.id]: { atSeq: "5", revision: mission.revision,
    hasSnapshot: true, loading: false, dirty: false, error: null, hintSeq: null } } }));
  const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "busy", true))
    .mockRejectedValue(new RpcClientError("CONTENT_EXPIRED", "expired"));
  const seen = vi.fn();
  const arrival = { id: note.id, latest: note.id };
  const ui = renderUi(<FleetNotePreview mission={mission} target={{ task, runId: run.id, noteCursor: arrival }} arrival={arrival}
    showOutput close={() => {}} onReply={() => {}} onCursor={seen} />);
  try {
    await flushAsync();
    const panel = ui.container.querySelector<HTMLElement>(".fleet-note-preview")!;
    const retry = panel.querySelector<HTMLButtonElement>(".fleet-note-retry")!;
    expect(retry.textContent).toContain(t("missions.lead.bodyError"));
    expect(seen).not.toHaveBeenCalled();
    retry.focus();
    click(retry);
    await flushAsync();
    expect(document.activeElement).toBe(panel);
    expect([...panel.querySelectorAll("[role=status]")].map(node => node.textContent)).toContain(t("missions.error.code.contentExpired"));
    expect(panel.querySelector(".fleet-note-retry")).toBeNull();
    expect(panel.textContent).not.toContain(t("missions.lead.bodyError"));
    expect(seen).toHaveBeenCalledWith(arrival);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    ui.unmount();
    client.dispose();
    resetAllMissionState();
  }
});
