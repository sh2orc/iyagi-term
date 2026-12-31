/**
 * DecisionPanel 시험(05 §8): 답변 흐름(fake client) · obsolete 비활성.
 */

import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DECISION_ANSWER_MAX_BYTES, DecisionPanel } from "./DecisionPanel";
import {
  click,
  compatibleBinding,
  dispatch,
  fakeDecision,
  fakeMission,
  fakeRun,
  fakeTask,
  flushAsync,
  installMockClient,
  pressKey,
  renderUi,
  resetAllMissionState,
  seedStore,
  setValue,
  uploadMockText,
} from "./testSupport";
import { MissionDecisionAnswerParams } from "../../generated/MissionDecisionAnswerParams";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Mission } from "../../generated/Mission";
import type { MockDaemonClient } from "../daemon/mockClient";
import { RpcClientError } from "../daemon/client";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useMissionStore } from "./store";
import { applyConnection, useMissionConnectionStore } from "./missionConnection";
import { notifyBindingAvailability, notifyBindingEdited } from "./usePendingBinding";

beforeEach(() => {
  resetAllMissionState();
});

it.each([true, false])("파일 변경 내역의 확인 여부(%s)에 따라 승인하고 범위·diff를 텍스트로 표시한다", async available => {
  const client = installMockClient();
  const details = { type: "file_change", reason: "Requested update", grant_root: "/outside", details_available: available,
    changes: available ? [{ path: "old.txt", kind: { type: "update", move_path: "new.txt" }, diff: "+<script>untrusted()</script>" }] : null };
  const ref = await uploadMockText(client, JSON.stringify({ provider_request_id: "private-provider-id", question: JSON.stringify(details) }));
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, { kind: "approval", question_ref: ref, options: [{id:"accept",label:"Allow"},{id:"decline",label:"Deny"}] });
  seedStore({ missions: [mission], decisions: [decision] });
  const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={()=>{}} />);
  try {
    const buttons = handle.container.querySelectorAll<HTMLButtonElement>("[data-testid=decision-option]");
    expect(buttons[0].disabled).toBe(true);
    expect(buttons[1].disabled).toBe(false);
    expect(handle.container.textContent).toContain(t("missions.decision.approvalLoading"));
    await flushAsync();
    expect(handle.container.textContent).toContain("/outside");
    expect(handle.container.textContent).not.toContain("private-provider-id");
    expect(buttons[0].disabled).toBe(!available);
    expect(buttons[1].disabled).toBe(false);
    if (available) {
      expect(handle.container.textContent).toContain("old.txt");
      expect(handle.container.textContent).toContain("new.txt");
      expect(handle.container.querySelector("pre")?.textContent).toContain("<script>untrusted()</script>");
      expect(handle.container.querySelector("script")).toBeNull();
    } else expect(handle.container.textContent).toContain("전체 변경 내역을 확인할 수 없어");
  } finally { handle.unmount(); }
});

it.each([
  { path: "", kind: { type: "add" } },
  { path: "old.txt", kind: { type: "update", move_path: "   " } },
])("파일 경로나 이동 대상이 비어 있으면 승인하지 않고 거절만 전송한다 ($path)", async change => {
  const client = installMockClient();
  const mission = fakeMission();
  const details = {
    type: "file_change", reason: null, grant_root: null, details_available: true,
    changes: [{ ...change, diff: "+content" }],
  };
  const decision = fakeDecision(mission.id, {
    kind: "approval", question_ref: await uploadMockText(client, JSON.stringify({ question: JSON.stringify(details) })),
    options: [{ id: "accept", label: "Allow" }, { id: "decline", label: "Deny" }],
  });
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
  seedStore({ missions: [mission], decisions: [decision] });
  const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => {}} />);
  try {
    await flushAsync();
    const accept = handle.container.querySelector<HTMLButtonElement>("[data-option-id=accept]")!;
    const decline = handle.container.querySelector<HTMLButtonElement>("[data-option-id=decline]")!;
    expect(accept.disabled).toBe(true);
    expect(handle.container.textContent).toContain(t("missions.decision.fileDetailsMissing"));
    expect(decline.disabled).toBe(false);
    click(accept);
    click(decline);
    await flushAsync();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "decline" });
  } finally { handle.unmount(); }
});

it.each([
  ["조회 실패", null],
  ["빈 요청", JSON.stringify({ provider_request_id: "req-1", question: "  " })],
])("승인 내용을 확인할 수 없는 경우(%s)에는 거절만 전송할 수 있다", async (_reason, body) => {
  const client = installMockClient();
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, {
    kind: "approval", options: [{ id: "accept", label: "Allow" }, { id: "decline", label: "Deny" }],
    ...(body === null ? {} : { question_ref: await uploadMockText(client, body) }),
  });
  if (body === null) vi.spyOn(client, "artifactRead").mockRejectedValue(new Error("disconnected"));
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
  seedStore({ missions: [mission], decisions: [decision] });
  const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => {}} />);
  try {
    await flushAsync();
    const accept = handle.container.querySelector<HTMLButtonElement>("[data-option-id=accept]")!;
    const decline = handle.container.querySelector<HTMLButtonElement>("[data-option-id=decline]")!;
    expect(accept.disabled).toBe(true);
    expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(
      t(body === null ? "missions.decision.questionError" : "missions.decision.approvalEmpty"),
    );
    click(accept);
    click(decline);
    await flushAsync();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "decline" });
  } finally { handle.unmount(); }
});

it.each(["ko", "en"] as const)("%s 승인 요청을 다시 읽어도 사용자가 승인하기 전에는 답을 보내지 않는다", async language => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission();
  const question = "Allow git status?";
  const decision = fakeDecision(mission.id, {
    kind: "approval", question_ref: await uploadMockText(client, JSON.stringify({ question })),
    options: [{ id: "accept", label: "Allow" }, { id: "decline", label: "Deny" }],
  });
  seedStore({ missions: [mission], decisions: [decision] });
  const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("timeout"));
  const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
  const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
  try {
    await flushAsync();
    const accept = ui.container.querySelector<HTMLButtonElement>("[data-option-id=accept]")!;
    const decline = ui.container.querySelector<HTMLButtonElement>("[data-option-id=decline]")!;
    const reload = ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-question-retry]")!;
    const prompt = ui.container.querySelector("[data-testid=decision-question]")!;
    expect(reload.textContent).toBe(t("missions.decision.reloadApproval"));
    expect(reload.getAttribute("aria-describedby")).toBe(prompt.id);
    expect(accept.disabled).toBe(true);
    expect(decline.disabled).toBe(false);
    reload.focus();
    click(reload);
    expect(document.activeElement).toBe(prompt);
    expect(prompt.textContent).toBe(t("missions.decision.approvalLoading"));
    expect(accept.disabled).toBe(true);
    expect(decline.disabled).toBe(false);
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ artifact_id: decision.question_ref.id }));
    expect(prompt.textContent).toBe(question);
    expect(accept.disabled).toBe(false);
    expect(answer).not.toHaveBeenCalled();
    click(accept);
    await flushAsync();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "accept" });
  } finally {
    ui.unmount();
    client.dispose();
    useI18nStore.setState({ language: "ko" });
  }
});

it("일반 텍스트로 저장된 이전 승인 요청도 내용을 읽은 뒤 승인할 수 있다", async () => {
  const client = installMockClient();
  const mission = fakeMission();
  const body = "Allow running git status in /repo?";
  const decision = fakeDecision(mission.id, {
    kind: "approval", question_ref: await uploadMockText(client, body), options: [{ id: "accept", label: "Allow" }],
  });
  seedStore({ missions: [mission], decisions: [decision] });
  const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => {}} />);
  try {
    const accept = handle.container.querySelector<HTMLButtonElement>("[data-option-id=accept]")!;
    expect(accept.disabled).toBe(true);
    await flushAsync();
    expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(body);
    expect(accept.disabled).toBe(false);
  } finally { handle.unmount(); }
});

describe("DecisionPanel 답변 흐름", () => {
  it("질문 본문을 다시 읽을 때까지 선택지를 잠그고, 복구 후 직접 고른 답만 보낸다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const question = "기존 버전과의 호환성을 유지할까요?";
    const decision = fakeDecision(mission.id, { question_ref: await uploadMockText(client, question) });
    seedStore({ missions: [mission], decisions: [decision] });
    const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("timeout"));
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      const option = handle.container.querySelector<HTMLButtonElement>("[data-option-id=keep]")!;
      const retry = () => handle.container.querySelector("[data-testid=decision-question-retry]");
      await flushAsync();
      expect(handle.container.textContent).toContain(t("missions.decision.questionError"));
      expect(option.disabled).toBe(true);
      click(option);
      expect(answer).not.toHaveBeenCalled();

      click(retry());
      expect(retry()).toBeNull();
      expect(option.disabled).toBe(true);
      await flushAsync();
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls[1][0].artifact_id).toBe(decision.question_ref.id);
      expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(question);
      expect(option.disabled).toBe(false);
      expect(answer).not.toHaveBeenCalled();
      click(option);
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "keep" });
    } finally { handle.unmount(); }
  });

  it.each(["조회 중", "조회 실패 후"])("%s 재연결하면 질문만 다시 읽고 작성 중인 답을 유지한다", async timing => {
    const previous = useMissionConnectionStore.getState();
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const question = "어느 환경에서 검증할까요?";
    const decision = fakeDecision(mission.id, { options: [], question_ref: await uploadMockText(client, question) });
    seedStore({ missions: [mission], decisions: [decision] });
    applyConnection("connected", 1);
    let fail!: () => void;
    const read = vi.spyOn(client, "artifactRead").mockImplementationOnce(() =>
      new Promise((_, reject) => { fail = () => reject(new Error("offline")); }));
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      const input = handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const send = handle.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      setValue(input, "staging");
      if (timing === "조회 실패 후") await act(async () => fail());
      act(() => applyConnection("disconnected", 1));
      expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(t("missions.decision.questionOffline"));
      expect(handle.container.querySelector("[data-testid=decision-question-retry]")).toBeNull();
      expect(send.disabled).toBe(true);
      expect(read).toHaveBeenCalledTimes(1);
      act(() => applyConnection("connected", 2));
      await flushAsync();
      expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(question);
      if (timing === "조회 중") await act(async () => fail());
      expect(read).toHaveBeenCalledTimes(2);
      expect(input.value).toBe("staging");
      expect(send.disabled).toBe(false);
      act(() => applyConnection("connected", 3));
      await flushAsync();
      expect(read).toHaveBeenCalledTimes(2);
      expect(handle.container.querySelector("[data-testid=decision-question-retry]")).toBeNull();
      expect(answer).not.toHaveBeenCalled();
    } finally {
      handle.unmount();
      useMissionConnectionStore.setState(previous);
      client.dispose();
    }
  });

  it("질문 조회가 다시 실패해도 작성 중인 답을 유지하고 본문 복구 전에는 단축키로도 보내지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { options: [], question_ref: await uploadMockText(client, "어느 환경에서 검증할까요?") });
    seedStore({ missions: [mission], decisions: [decision] });
    vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("timeout")).mockRejectedValueOnce(new Error("timeout"));
    const { begin } = stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      const input = handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const send = handle.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      const retry = () => handle.container.querySelector("[data-testid=decision-question-retry]");
      await flushAsync();
      setValue(input, "staging");
      click(retry());
      await flushAsync();
      expect(input.value).toBe("staging");
      expect(send.disabled).toBe(true);
      pressKey(input, "Enter", { ctrlKey: true });
      expect(begin).not.toHaveBeenCalled();
      expect(answer).not.toHaveBeenCalled();

      click(retry());
      await flushAsync();
      expect(retry()).toBeNull();
      expect(input.value).toBe("staging");
      expect(send.disabled).toBe(false);
      expect(answer).not.toHaveBeenCalled();
      pressKey(input, "Enter", { ctrlKey: true });
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("");
    } finally { handle.unmount(); }
  });

  it("선택지 클릭 → mission.decision.answer(option_id) 호출", async () => {
    const client = installMockClient();
    const questionRef = await uploadMockText(client, "기존 API 호환 범위를 선택해 주세요.");
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { question_ref: questionRef });
    seedStore({ missions: [mission], decisions: [decision] });

    const answerSpy = vi.fn(async (_params: MissionDecisionAnswerParams) => {
      throw new Error("not hitting the mock store — spy only");
    });
    client.missionDecisionAnswer = answerSpy;

    const handle = renderUi(
      <DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />,
    );
    await flushAsync();
    expect(handle.container.querySelector("[data-testid='decision-question']")?.textContent).toContain(
      "기존 API 호환 범위",
    );
    const options = handle.container.querySelectorAll("[data-testid='decision-option']");
    expect(options.length).toBe(2);
    click(options[0]);
    await flushAsync();
    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy.mock.calls[0][0]).toMatchObject({
      mission_id: mission.id,
      decision_id: decision.id,
      option_id: "keep",
      expected_revision: mission.revision,
    });
    handle.unmount();
  });

  it("실제 mock store를 통과하면 답변 후 버튼이 비활성된다", async () => {
    const client = installMockClient();
    const questionRef = await uploadMockText(client, "질문");
    // mock에 mission을 만들고 decision을 심는다(UI store도 같은 값으로).
    const created = await client.missionCreate({
      request_id: "req-dp-1",
      title: "로그인 기능",
      repository_path: "/repo",
      expected_base_oid: "",
      goal_ref: questionRef,
      requirements: [],
      policy: {
        max_parallel_runs: 1,
        max_attempts_per_task: 1,
        max_repair_cycles: 1,
        max_automatic_starts: 1,
        active_time_limit_ms: "86400000",
        run_time_limit_ms: "3600000",
        max_cost_usd_micros: null,
        unknown_cost: "block",
        allow_network: false,
        allow_automatic_plan_apply: false,
        allow_recovery_of_unsent: false,
        allowed_binding_ids: [],
        allowed_roles: [],
        allowed_verification_ids: [],
        require_independent_review: false,
        require_enforced_verification: false,
      },
      role_bindings: [],
    });
    // 답변은 현재 계획 개정의 질문에만 허용된다 — 새로 만든 mock 미션은 개정 0이다.
    const decision = fakeDecision(created.mission_id, { question_ref: questionRef, plan_revision: client.missions[0].plan_revision });
    client.seedMissionEntities(created.mission_id, [{ kind: "decision", value: decision }]);
    const mission = client.missions[0];
    seedStore({ missions: [mission], decisions: [decision] });

    const handle = renderUi(
      <DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />,
    );
    await flushAsync();
    click(handle.container.querySelectorAll("[data-testid='decision-option']")[1]);
    await flushAsync();
    const snapshot = await client.missionSnapshot({ mission_id: created.mission_id, snapshot_id: null, cursor: null });
    const answered = snapshot.entities.find((entity) => entity.kind === "decision");
    expect(answered && answered.kind === "decision" ? answered.value.state : null).toBe("answered");
    expect(
      answered && answered.kind === "decision" ? answered.value.selected_option_id : null,
    ).toBe("breaking");
    handle.unmount();
  });
});

describe("DecisionPanel obsolete", () => {
  it("obsolete 질문은 버튼이 비활성되고 현재 질문 링크가 있다", () => {
    const mission = fakeMission();
    const obsolete = fakeDecision(mission.id, { state: "obsolete" });
    seedStore({ missions: [mission], decisions: [obsolete] });
    const handle = renderUi(
      <DecisionPanel
        mission={mission}
        decision={obsolete}
        currentDecisionId="current-1"
        onJumpToCurrent={() => undefined}
      />,
    );
    const option = handle.container.querySelector("[data-testid='decision-option']") as HTMLButtonElement;
    expect(option.disabled).toBe(true);
    expect(handle.container.textContent).toContain("이 질문은 이미 처리되었습니다.");
    expect(handle.container.textContent).toContain("현재 질문 열기");
    handle.unmount();
  });
});

// ---------------------------------------------------------------- 새 형식 · 입력 · 행동

const mutationResult = (mission: Mission) => ({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });

/** artifact 업로드 3단계를 대역으로 바꾸고 commit이 돌려줄 ref를 준다. */
function stubUpload(client: MockDaemonClient): { ref: ArtifactRef; begin: ReturnType<typeof vi.fn> } {
  const ref: ArtifactRef = { id: "artifact-answer", sha256: "0".repeat(64), bytes: "12", media_type: "text/plain; charset=utf-8" };
  const begin = vi.fn(async () => ({ upload_id: "upload-1", chunk_bytes: 4096 }));
  client.artifactBegin = begin;
  client.artifactWrite = vi.fn(async () => ({ next_offset: "12" }));
  client.artifactCommit = vi.fn(async () => ref);
  return { ref, begin };
}

/** syncMission 대역(revision 갱신) — 반환 함수로 원래 구현을 되돌린다. */
function stubSync(mission: Mission, nextRevision: string): { sync: ReturnType<typeof vi.fn>; restore: () => void } {
  const original = useMissionStore.getState().syncMission;
  const sync = vi.fn(async () => {
    useMissionStore.setState((s) => ({ missions: { ...s.missions, [mission.id]: { ...mission, revision: nextRevision } } }));
  });
  useMissionStore.setState({ syncMission: sync });
  return { sync, restore: () => useMissionStore.setState({ syncMission: original }) };
}

describe("DecisionPanel 형식", () => {
  it("상황 1문장 → 선택지(누르면 생기는 일 1줄) → 자세히 순서이고 낭독 영역을 만들지 않는다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended", active_run_id: null });
    const run = fakeRun(mission.id, task, "unknown");
    run.reconciliation_ref = run.context_ref;
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "retry_reconciled_task", label: "Host retry" }, { id: "stop_reconciled_mission", label: "Host stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      const panel = handle.container.querySelector("[data-testid=decision-panel]")!;
      expect(panel.querySelector("[aria-live]")).toBeNull();
      expect(panel.querySelector("[role=status]")).toBeNull();
      const question = panel.querySelector("[data-testid=decision-question]")!;
      const footer = panel.querySelector("[data-testid=decision-footer]")!;
      const details = panel.querySelector("[data-testid=decision-details]")!;
      expect(question.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(footer.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(details.tagName).toBe("DETAILS");
      expect(details.hasAttribute("open")).toBe(false);
      const params = { task: task.title, attempt: task.attempt_count, limit: mission.policy.max_attempts_per_task };
      expect(question.textContent).toBe(t("missions.decision.situation.reconciled", params));
      expect(details.textContent).toContain(t("missions.recovery.question", params));
      const options = [...panel.querySelectorAll<HTMLButtonElement>("[data-testid=decision-option]")];
      expect(options.map((option) => option.textContent)).toEqual([t("missions.recovery.retry"), t("missions.recovery.stop")]);
      for (const option of options) {
        expect(footer.contains(option)).toBe(true);
        const effect = document.getElementById(option.getAttribute("aria-describedby")!);
        expect(effect?.textContent).toBe(t(`missions.decision.effect.${option.dataset.optionId}`));
      }
    } finally {
      handle.unmount();
    }
  });

  it("계획 목록에서 기존 작업 100개의 제목을 참조할 때 ID를 반복 탐색하지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    let reads = 0;
    const tasks = Array.from({ length: 100 }, (_, i) => ({
      ...fakeTask(mission.id, "planned", { title: "기존 작업 " + i }),
      get id() { reads++; return "old-" + i; },
    }));
    const question = await uploadMockText(client, JSON.stringify({
      tasks: [{ id: "new", title: "통합", depends_on: tasks.slice(0, 50).map(task => task.id) }],
      retire_task_ids: tasks.slice(50).reverse().map(task => task.id),
    }));
    const decision = fakeDecision(mission.id, { kind: "plan", question_ref: question });
    seedStore({ missions: [mission], tasks, decisions: [decision] });
    reads = 0;
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => {}} />);
    try {
      await flushAsync();
      const plan = () => ui.container.querySelector('[data-testid="decision-plan"]')?.textContent;
      expect(plan()).toContain(tasks.slice(0, 50).map(task => task.title).join(", "));
      expect(plan()).toContain(tasks.slice(50).reverse().map(task => task.title).join(", "));
      expect(reads).toBe(tasks.length);
      act(() => seedStore({ tasks: [{ ...tasks[0], title: "변경된 작업" }] }));
      expect(plan()).toContain("변경된 작업");
    } finally {
      ui.unmount();
    }
  });

  it("복구 계획에 연결 변경이 있는 항목만 기존 배정과 제안을 비교한다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const codex = { ...compatibleBinding(), model_id: "current-codex", credential_ref: "private-ref" };
    const claude = { ...compatibleBinding(), runtime: "claude" as const, model_id: "opus" };
    const tasks = ["API", "UI", "Docs"].map(title => fakeTask(mission.id, "failed", { title, binding_id: codex.id }));
    const question_ref = await uploadMockText(client, JSON.stringify({
      retire_task_ids: tasks.map(task => task.id),
      tasks: tasks.map((task, i) => ({
        id: "replace-" + i, title: task.title, role: task.role, replacement_of: task.id,
        binding_id: i === 2 ? codex.id : claude.id,
      })),
    }));
    const decision = fakeDecision(mission.id, { kind: "plan", question_ref,
      options: [{ id: "apply", label: "Apply" }, { id: "revise", label: "Revise" }] });
    seedStore({ missions: [mission], tasks, decisions: [decision] });
    client.bindingList = vi.fn(async () => ({ bindings: [codex, claude] }));
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync(20);
      const changes = ui.container.querySelectorAll(".mission-plan-model-change");
      expect(changes).toHaveLength(2);
      for (const change of changes) expect(change.textContent).toMatch(/Codex.*current-codex.*→.*Claude.*opus/);
      expect(ui.container.textContent).not.toContain("private-ref");
      expect(client.bindingList).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each([false, true])("계획 재조회 중 적용을 막고 내용이 있을 때만 직접 적용한다 (빈 본문 %s)", async empty => {
    const client = installMockClient();
    const mission = fakeMission();
    const body = empty ? "  \n" : JSON.stringify({ tasks: [{ id: "api", title: "API 구현", role: "builder" }] });
    const decision = fakeDecision(mission.id, {
      kind: "plan", question_ref: await uploadMockText(client, body),
      options: [{ id: "apply", label: "Apply" }, { id: "revise", label: "Revise" }],
    });
    seedStore({ missions: [mission], decisions: [decision] });
    const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("timeout"));
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      const apply = ui.container.querySelector<HTMLButtonElement>("[data-option-id=apply]")!;
      const revise = ui.container.querySelector<HTMLButtonElement>("[data-option-id=revise]")!;
      const prompt = ui.container.querySelector("[data-testid=decision-question]")!;
      expect(apply.disabled).toBe(true);
      expect(prompt.textContent).toBe(t("missions.decision.planLoading"));
      await flushAsync();
      expect(prompt.textContent).toBe(t("missions.decision.planReadError"));
      expect(apply.disabled).toBe(true);
      expect(revise.disabled).toBe(false);
      const input = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      setValue(input, "검증 작업 추가");
      const reload = ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-question-retry]")!;
      expect(reload.textContent).toBe(t("missions.decision.reloadPlan"));
      click(reload);
      expect(document.activeElement).toBe(prompt);
      expect(apply.disabled).toBe(true);
      expect(prompt.textContent).toBe(t("missions.decision.planLoading"));
      await flushAsync();
      expect(read).toHaveBeenCalledTimes(2);
      expect(answer).not.toHaveBeenCalled();
      expect(input.value).toBe("검증 작업 추가");
      expect(apply.disabled).toBe(true);
      expect(document.getElementById(apply.getAttribute("aria-describedby")!)?.textContent)
        .toBe(t("missions.decision.planDraftHint", { action: t("missions.decision.option.revise") }));
      setValue(input, "  ");
      expect(apply.disabled).toBe(empty);
      expect(revise.disabled).toBe(false);
      if (empty) {
        expect(prompt.textContent).toBe(t("missions.decision.planEmpty"));
        expect(ui.container.querySelector("[data-testid=decision-original]")).toBeNull();
      } else {
        expect(ui.container.querySelector("[data-testid=decision-plan-task]")?.textContent).toContain("API 구현");
        click(apply);
        await flushAsync();
        expect(answer).toHaveBeenCalledTimes(1);
        expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "apply", answer_ref: null });
      }
    } finally { ui.unmount(); client.dispose(); }
  });

  it("계획 결정은 제안 JSON을 할 일 목록(제목·역할·선행 작업)으로 보여 준다", async () => {
    const client = installMockClient();
    const rationale = await uploadMockText(client, "API보다 스키마를 먼저 정합니다.");
    const proposal = {
      id: "proposal-1", mission_id: "mission", based_on_plan_revision: 1, retire_task_ids: [], rationale_ref: rationale,
      tasks: [
        { id: "p-schema", title: "스키마 설계", kind: "design", role: "architect", required: true, parent_task_id: null, depends_on: [], binding_id: null, replacement_of: null },
        { id: "p-api", title: "API 구현", kind: "implement", role: "builder", required: false, parent_task_id: null, depends_on: ["p-schema"], binding_id: null, replacement_of: null },
      ],
    };
    const ref = await uploadMockText(client, JSON.stringify(proposal));
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { kind: "plan", question_ref: ref,
      options: [{ id: "apply", label: "Apply plan" }, { id: "revise", label: "Revise plan" }] });
    seedStore({ missions: [mission], decisions: [decision] });
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(t("missions.decision.situation.plan", { count: 2 }));
      const items = [...handle.container.querySelectorAll("[data-testid=decision-plan-task]")].map((item) => item.textContent ?? "");
      expect(items).toHaveLength(2);
      expect(items[0]).toContain("스키마 설계");
      expect(items[0]).toContain(t("missions.role.architect"));
      expect(items[1]).toContain("API 구현");
      expect(items[1]).toContain(t("missions.decision.plan.dependsOn", { titles: "스키마 설계" }));
      expect(items[1]).toContain(t("missions.decision.plan.optional"));
      expect(handle.container.textContent).not.toContain("p-schema");
      expect(handle.container.querySelector("[data-testid=decision-details]")?.textContent).toContain("API보다 스키마를 먼저 정합니다.");
      expect([...handle.container.querySelectorAll("[data-testid=decision-option]")].map((b) => b.textContent))
        .toEqual([t("missions.decision.option.apply"), t("missions.decision.option.revise")]);
    } finally {
      handle.unmount();
    }
  });

  it("계획 본문을 해석하지 못하면 짧은 상황 문장과 원문(자세히)을 보여 준다", async () => {
    const client = installMockClient();
    const ref = await uploadMockText(client, "1. schema\n2. api");
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { kind: "plan", question_ref: ref,
      options: [{ id: "apply", label: "Apply plan" }, { id: "revise", label: "Revise plan" }] });
    seedStore({ missions: [mission], decisions: [decision] });
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(t("missions.decision.situation.planUnparsed"));
      expect(handle.container.querySelector("[data-testid=decision-plan]")).toBeNull();
      expect(handle.container.querySelector("[data-testid=decision-original]")?.textContent).toContain("1. schema");
    } finally {
      handle.unmount();
    }
  });

  it("영향 작업은 제목 목록이고 누르면 해당 할 일을 연다", () => {
    const mission = fakeMission();
    const first = fakeTask(mission.id, "blocked", { title: "스키마 설계" });
    const second = fakeTask(mission.id, "ready", { title: "API 구현" });
    const decision = fakeDecision(mission.id, { affected_task_ids: [first.id, second.id] });
    seedStore({ missions: [mission], tasks: [first, second], decisions: [decision] });
    const onOpenTask = vi.fn();
    let handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} onOpenTask={onOpenTask} />);
    const wrap = handle.container.querySelector("[data-testid=decision-affected]")!;
    expect(wrap.textContent).toContain(t("missions.decision.affected", { count: 2 }));
    const links = [...wrap.querySelectorAll("[data-testid=decision-affected-task]")];
    expect(links.map((link) => link.textContent)).toEqual(["스키마 설계", "API 구현"]);
    expect(links.every((link) => link.tagName === "BUTTON")).toBe(true);
    click(links[1]);
    expect(onOpenTask).toHaveBeenCalledWith(second.id);
    expect(wrap.textContent).not.toContain(first.id);
    handle.unmount();
    handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    expect([...handle.container.querySelectorAll("[data-testid=decision-affected-task]")].every((link) => link.tagName === "SPAN")).toBe(true);
    handle.unmount();
  });
});

describe("DecisionPanel 자유 입력", () => {
  it.each(["change_model", "adjust_limits", "stop_mission", "accept", "replan", "constructor"])(
    "일반 질문의 %s 선택지는 에이전트의 답변으로만 보낸다", async id => {
      const client = installMockClient();
      const mission = fakeMission();
      const task = fakeTask(mission.id, "awaiting_input");
      const decision = fakeDecision(mission.id, {
        question_ref: await uploadMockText(client, "어느 범위까지 반영할까요?"),
        affected_task_ids: [task.id], options: [{ id, label: "첫 화면만 수정" }],
      });
      seedStore({ missions: [mission], tasks: [task], decisions: [decision] });
      const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
      const control = vi.spyOn(client, "missionTaskControl");
      const policy = vi.spyOn(client, "missionPolicyUpdate");
      const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
      try {
        await flushAsync();
        const choice = ui.container.querySelector("[data-testid=decision-option]");
        expect(choice?.textContent).toBe("첫 화면만 수정");
        expect(ui.container.querySelector(".mission-decision-effect")?.textContent).toBe(t("missions.decision.effect.default"));
        click(choice);
        await flushAsync();
        expect(answer).toHaveBeenCalledTimes(1);
        expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: id, answer_ref: null });
        expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
        expect(control).not.toHaveBeenCalled();
        expect(policy).not.toHaveBeenCalled();
      } finally { ui.unmount(); }
    },
  );

  it("배정 안내 초안을 만든 뒤 재배정하면 새 모델에 맞게 다시 작성하고 전송은 기다린다", async () => {
    const client = installMockClient();
    const before = { ...compatibleBinding(), runtime: "claude" as const, model_id: "opus" };
    const next = { ...compatibleBinding(), model_id: "next-codex" };
    const mission = fakeMission({ role_bindings: [
      { role: "builder", primary_binding_id: next.id, fallback_binding_ids: [] },
    ] });
    const task = fakeTask(mission.id, "awaiting_input", { binding_id: before.id });
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: before });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id,
      question_ref: await uploadMockText(client, "이전 연결을 복원할까요?") });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    client.bindingList = vi.fn(async () => ({ bindings: [before, next] }));
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const draft = () => ui.container.querySelector("[data-testid=decision-assignment-draft]");
      const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const send = ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      click(draft());
      expect(field.value).toContain("Claude Code");
      act(() => seedStore({ tasks: [{ ...task, binding_id: next.id }] }));
      await flushAsync();
      expect(send.disabled).toBe(true);
      expect(ui.container.querySelector("[data-testid=decision-keep-draft]")).toBeNull();
      expect(draft()?.textContent).toBe(t("missions.decision.refreshAssignment"));
      pressKey(field, "Enter", { ctrlKey: true });
      click(draft());
      expect(field.value).toContain("Codex");
      expect(field.value).not.toContain("Claude Code");
      expect(send.disabled).toBe(false);
      expect(document.activeElement).toBe(field);
      expect(answer).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("같은 ID의 질문이 교체되면 새 본문을 읽고 초안을 확인한 뒤에만 보낼 수 있다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { options: [], question_ref: await uploadMockText(client, "검증 환경은?") });
    const next = { ...decision, question_ref: await uploadMockText(client, "배포 환경은?") };
    seedStore({ missions: [mission], decisions: [decision] });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    stubUpload(client);
    const panel = (item: typeof decision) =>
      <DecisionPanel mission={mission} decision={item} currentDecisionId={null} onJumpToCurrent={vi.fn()} />;
    const ui = renderUi(panel(decision));
    try {
      await flushAsync();
      const input = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const send = ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      setValue(input, "staging");
      vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("timeout"));
      act(() => seedStore({ decisions: [next] }));
      ui.rerender(panel(next));
      await flushAsync();
      const keep = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-keep-draft]")!;
      expect(keep().disabled).toBe(true);
      setValue(input, "staging-2");
      click(ui.container.querySelector("[data-testid=decision-question-retry]"));
      await flushAsync();
      expect(keep().disabled).toBe(false);
      expect(send.disabled).toBe(true);
      click(keep());
      expect(input.value).toBe("staging-2");
      expect(send.disabled).toBe(false);
      expect(answer).not.toHaveBeenCalled();
      click(send);
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["선택지", "실행", "무관한 변경"] as const)(
    "선택지 전송 실패 후 같은 모델에서도 검토한 답변만 다시 시도할 수 있다 · %s", async mode => {
      const client = installMockClient();
      const mission = fakeMission();
      const task = fakeTask(mission.id, "awaiting_input", { binding_id: "same", active_run_id: "run-1" });
      const decision = fakeDecision(mission.id, {
        question_ref: await uploadMockText(client, "어떤 API를 유지할까요?"),
        affected_task_ids: [task.id], requesting_run_id: task.active_run_id,
      });
      seedStore({ missions: [mission], tasks: [task], decisions: [decision] });
      const answer = vi.spyOn(client, "missionDecisionAnswer")
        .mockRejectedValueOnce(new RpcClientError("INTERNAL", "socket closed"))
        .mockResolvedValueOnce(mutationResult(mission));
      const panel = (item: typeof decision) =>
        <DecisionPanel mission={mission} decision={item} currentDecisionId={null} onJumpToCurrent={vi.fn()} />;
      const ui = renderUi(panel(decision));
      try {
        await flushAsync();
        const retry = () => ui.container.querySelector("[data-testid=mission-error] [data-action=retry]");
        click(ui.container.querySelector("[data-option-id=keep]"));
        await flushAsync();
        expect(retry()).not.toBeNull();
        const next = { ...decision, options: decision.options.map(option =>
          option.id === (mode === "선택지" ? "keep" : "breaking") ? { ...option, label: "새 API만 유지" } : option) };
        act(() => seedStore({
          decisions: [next],
          tasks: [{ ...task, attempt_count: mode === "실행" ? task.attempt_count + 1 : task.attempt_count }],
        }));
        ui.rerender(panel(next));
        await flushAsync();
        if (mode === "무관한 변경") {
          expect(retry()).not.toBeNull();
          click(retry());
        } else {
          expect(retry()).toBeNull();
          expect(ui.container.textContent).toContain(t("missions.decision.chooseAgain"));
          expect(answer).toHaveBeenCalledTimes(1);
          click(ui.container.querySelector("[data-option-id=keep]"));
        }
        await flushAsync();
        expect(answer).toHaveBeenCalledTimes(2);
      } finally { ui.unmount(); client.dispose(); }
    },
  );

  it("선택지 전송이 실패한 뒤 담당자가 바뀌면 이전 배정의 재시도 대신 새 답변을 받는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const before = { ...compatibleBinding(), runtime: "claude" as const };
    const next = compatibleBinding();
    const task = fakeTask(mission.id, "awaiting_input", { binding_id: before.id });
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: before });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id,
      question_ref: await uploadMockText(client, "Which API?") });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    client.bindingList = vi.fn(async () => ({ bindings: [before, next] }));
    const answer = vi.spyOn(client, "missionDecisionAnswer")
      .mockRejectedValueOnce(new RpcClientError("INTERNAL", "socket closed"))
      .mockResolvedValueOnce(mutationResult(mission));
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const retry = () => ui.container.querySelector("[data-testid=mission-error] [data-action=retry]");
      click(ui.container.querySelector("[data-option-id=keep]"));
      await flushAsync();
      expect(retry()).not.toBeNull();
      act(() => seedStore({ tasks: [{ ...task, binding_id: next.id }] }));
      await flushAsync();
      expect(retry()).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.decision.chooseAgain"));
      expect(answer).toHaveBeenCalledTimes(1);
      click(ui.container.querySelector("[data-option-id=breaking]"));
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(2);
      expect(answer.mock.calls[1][0].option_id).toBe("breaking");
    } finally { ui.unmount(); }
  });

  it.each(["허용 후 배정", "질문 종료", "계획 변경", "검토 대상 변경", "다른 창에서 배정", "Effort 변경"])("단일 모델로 시작한 작업도 답변 전에 모델을 추가할 수 있다 · %s", async mode => {
    const client = installMockClient();
    const before = { ...compatibleBinding(), runtime: "claude" as const, model_id: "opus", effort: "medium" };
    const next = { ...compatibleBinding(), model_id: "next-codex", effort: "high", revision: "7" };
    const mission = fakeMission({ candidate_id: mode === "검토 대상 변경" ? "original" : null,
      role_bindings: (["lead", "builder", "reviewer"] as const).map(role =>
      ({ role, primary_binding_id: before.id, fallback_binding_ids: [] })) });
    mission.policy.allowed_binding_ids = [before.id];
    const task = fakeTask(mission.id, "awaiting_input", { binding_id: before.id });
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: before, observed_model: "opus-observed" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id, candidate_id: mission.candidate_id,
      question_ref: await uploadMockText(client, "어떤 모델로 계속할까요?") });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const catalog = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [before, next] });
    const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(mutationResult(mission));
    const control = vi.spyOn(client, "missionTaskControl").mockImplementation(async () => {
      seedStore({ tasks: [{ ...task, binding_id: next.id }] });
      return { ...mutationResult(mission), revision: "7", event_seq: "7" };
    });
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const panel = (current: Mission) => <DecisionPanel mission={current} decision={decision}
      currentDecisionId={null} onJumpToCurrent={vi.fn()} />;
    const ui = renderUi(panel(mission));
    try {
      await flushAsync();
      const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      setValue(field, "첫 화면만 수정해 주세요.");
      click(ui.container.querySelector("[data-testid=decision-next-model]"));
      await flushAsync();
      const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
      expect(picker.textContent).toContain(t("missions.decision.allowForReply"));
      expect(picker.textContent).not.toContain(t("missions.detail.reassignEmpty"));
      const option = () => [...picker.querySelectorAll("button")].find(button => button.textContent?.includes("next-codex"))!;
      expect(option().textContent).toContain(t("missions.detail.allowBinding"));
      expect(option().textContent).toContain("Effort high");
      if (mode === "다른 창에서 배정") {
        act(() => seedStore({ tasks: [{ ...task, binding_id: next.id }] }));
        await flushAsync();
        expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
        expect(ui.container.querySelector("[data-testid=decision-keep-draft]")).not.toBeNull();
        expect(field.value).toBe("첫 화면만 수정해 주세요.");
        expect(update).not.toHaveBeenCalled();
        expect(control).not.toHaveBeenCalled();
        expect(answer).not.toHaveBeenCalled();
        return;
      }
      if (mode === "계획 변경") act(() => seedStore({ missions: [{ ...mission, plan_revision: mission.plan_revision + 1 }] }));
      if (mode === "검토 대상 변경") act(() => seedStore({ missions: [{ ...mission, candidate_id: "new" }] }));
      if (mode === "질문 종료") act(() => seedStore({ decisions: [{ ...decision, state: "answered" }] }));
      if (mode === "Effort 변경") catalog.mockResolvedValue({ bindings: [before, { ...next, effort: "low", revision: "8" }] });
      click(option());
      await flushAsync();
      expect(answer).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
      expect(field.value).toBe("첫 화면만 수정해 주세요.");
      if (mode !== "허용 후 배정") {
        expect(update).not.toHaveBeenCalled();
        if (mode === "Effort 변경") expect(option().textContent).toContain("Effort low");
        return;
      }
      const policy = { ...mission.policy, allowed_binding_ids: [before.id, next.id] };
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ policy, role_bindings: mission.role_bindings }));
      const refreshed = { ...mission, revision: "6", policy };
      act(() => seedStore({ missions: [refreshed] }));
      ui.rerender(panel(refreshed));
      expect(option().textContent).not.toContain(t("missions.detail.allowBinding"));
      click(option());
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({
        task_id: task.id, action: "reassign", binding_id: next.id, expected_binding_revision: "7", expected_revision: "6",
      }));
      expect(ui.container.querySelector("[data-testid=decision-question-model]")?.textContent).toContain("opus-observed · Effort medium");
      expect(ui.container.querySelector(".mission-decision-assignment")?.textContent).toContain("Codex · next-codex · Effort high");
      expect(field.value).toBe("첫 화면만 수정해 주세요.");
      expect(ui.container.querySelector("[data-testid=decision-keep-draft]")).not.toBeNull();
      expect(answer).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it.each(["설정 편집", "다른 창에서 편집", "답변 저장 직전"])("같은 연결에서 Effort가 바뀌면 답변을 보존하고 다시 확인한다 · %s", async mode => {
    const client = installMockClient();
    const mission = fakeMission();
    const before = { ...compatibleBinding(), model_id: "builder-model", effort: "medium" };
    const after = { ...before, revision: "2", effort: "high" };
    const task = fakeTask(mission.id, "awaiting_input", { binding_id: before.id });
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: before, observed_model: "observed-alias" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id,
      question_ref: await uploadMockText(client, "작업을 계속할까요?") });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const catalog = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [before] });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    stubUpload(client);
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const submit = ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      const author = () => ui.container.querySelector("[data-testid=decision-question-model]");
      expect(author()).toBeNull();
      setValue(field, "Continue now");
      catalog.mockResolvedValue({ bindings: [after] });
      if (mode === "답변 저장 직전") {
        catalog.mockResolvedValueOnce({ bindings: [before] });
        answer.mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "changed", false, {
          reason_code: "binding_revision_changed",
        }));
      }
      if (mode === "설정 편집") act(() => notifyBindingEdited(client, before.id));
      else click(submit);
      await flushAsync(8);
      const rejected = mode === "답변 저장 직전" ? 1 : 0;
      expect(answer).toHaveBeenCalledTimes(rejected);
      if (rejected) expect(answer.mock.calls[0][0].expected_binding_revision).toBe(before.revision);
      expect(field.value).toBe("Continue now");
      expect(author()?.textContent).toContain("observed-alias · Effort medium");
      if (mode !== "설정 편집") expect(ui.container.textContent).toContain(t("missions.composer.modelChanged"));
      expect(ui.container.querySelector(".mission-decision-assignment")?.textContent).toContain("builder-model · Effort high");
      expect(submit.disabled).toBe(true);
      click(ui.container.querySelector("[data-testid=decision-keep-draft]"));
      expect(submit.disabled).toBe(false);
      expect(answer).toHaveBeenCalledTimes(rejected);
      click(submit);
      await flushAsync(8);
      expect(answer).toHaveBeenCalledTimes(rejected + 1);
      expect(answer.mock.calls[rejected][0].expected_binding_revision).toBe(after.revision);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["처음부터 꺼짐", "전송 직전 꺼짐"])("질문 답변에서 꺼진 모델로 제출하지 않고 초안을 보존한다 · %s", async mode => {
    const client = installMockClient();
    const mission = fakeMission();
    const binding = { ...compatibleBinding(), model_id: "receiver", effort: "high", revision: "8" };
    const disabled = { ...binding, enabled: false };
    const task = fakeTask(mission.id, "awaiting_input", { binding_id: binding.id });
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: binding });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id,
      question_ref: await uploadMockText(client, "계속할까요?"), options: [{ id: "yes", label: "Yes" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const catalog = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [disabled] });
    if (mode === "전송 직전 꺼짐") catalog.mockResolvedValueOnce({ bindings: [binding] });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const { begin } = stubUpload(client);
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const option = ui.container.querySelector<HTMLButtonElement>("[data-option-id=yes]")!;
      if (mode === "전송 직전 꺼짐") {
        expect(option.disabled).toBe(false);
        click(option);
        await flushAsync(8);
        expect(ui.container.textContent).toContain(t("missions.detail.connectionTurnedOff"));
      }
      expect(option.disabled).toBe(true);
      expect(ui.container.querySelector("[data-testid=disabled-connection]")?.textContent).toContain("receiver · Effort high");
      expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-next-model]")?.disabled).toBe(false);
      const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const send = ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      setValue(field, "계속 진행해 주세요");
      pressKey(field, "Enter", { ctrlKey: true });
      await flushAsync();
      expect(send.disabled).toBe(true);
      expect(begin).not.toHaveBeenCalled();
      expect(answer).not.toHaveBeenCalled();
      catalog.mockResolvedValue({ bindings: [binding] });
      act(() => notifyBindingEdited(client, binding.id));
      await flushAsync();
      expect(field.value).toBe("계속 진행해 주세요");
      expect(send.disabled).toBe(false);
      expect(answer).not.toHaveBeenCalled();
      click(send);
      await flushAsync(8);
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer.mock.calls[0][0].expected_binding_revision).toBe("8");
    } finally { ui.unmount(); client.dispose(); }
  });

  it("답변할 연결이 사라지면 선택지와 단축키를 막고 새로고침 후 초안을 유지한다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const binding = { ...compatibleBinding(), revision: "8" };
    const task = fakeTask(mission.id, "awaiting_input", { binding_id: binding.id });
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: binding });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id,
      question_ref: await uploadMockText(client, "계속할까요?"), options: [{ id: "yes", label: "Yes" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const catalog = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [] });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const { begin } = stubUpload(client);
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.decision.replyModelMissing"));
      expect(ui.container.querySelector<HTMLButtonElement>("[data-option-id=yes]")?.disabled).toBe(true);
      const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      setValue(field, "Continue now");
      pressKey(field, "Enter", { ctrlKey: true });
      await flushAsync();
      expect(begin).not.toHaveBeenCalled();
      catalog.mockResolvedValue({ bindings: [binding] });
      click(ui.container.querySelector(".mission-decision-assignment button"));
      await flushAsync();
      expect(field.value).toBe("Continue now");
      expect(answer).not.toHaveBeenCalled();
      click(ui.container.querySelector("[data-testid=decision-keep-draft]"));
      click(ui.container.querySelector("[data-testid=decision-text-send]"));
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer.mock.calls[0][0].expected_binding_revision).toBe("8");
    } finally { ui.unmount(); client.dispose(); }
  });

  it("질문 후 다음 모델만 변경하고 기존 답변은 다시 확인할 때까지 보내지 않는다", async () => {
    const client = installMockClient();
    const before = { ...compatibleBinding(), runtime: "claude" as const, model_id: "opus" };
    const next = { ...compatibleBinding(), label: "New Codex", model_id: "next-codex" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [before.id, next.id];
    const task = fakeTask(mission.id, "awaiting_input", { binding_id: before.id });
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: before, observed_model: "opus-observed" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id,
      question_ref: await uploadMockText(client, "어떤 연결로 계속할까요?") });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    client.bindingList = vi.fn(async () => ({ bindings: [before, next] }));
    const control = vi.spyOn(client, "missionTaskControl").mockImplementation(async () => {
      seedStore({ tasks: [{ ...task, binding_id: next.id }] });
      return mutationResult(mission);
    });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const { begin } = stubUpload(client);
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const send = ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      setValue(field, "Continue now");
      click(ui.container.querySelector("[data-testid=decision-next-model]"));
      await flushAsync();
      expect(send.disabled).toBe(true);
      const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
      expect(picker.textContent).not.toContain("opus");
      click([...picker.querySelectorAll("button")].find(button => button.textContent?.includes("next-codex"))!);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0]).toMatchObject({ action: "reassign", task_id: task.id, binding_id: next.id });
      expect(ui.container.querySelector("[data-testid=decision-question-model]")?.textContent).toMatch(/Claude.*opus-observed/);
      expect(ui.container.querySelector(".mission-decision-assignment")?.textContent).toContain("next-codex");
      expect(field.value).toBe("Continue now");
      expect(send.disabled).toBe(true);
      pressKey(field, "Enter", { ctrlKey: true });
      expect(begin).not.toHaveBeenCalled();
      click(ui.container.querySelector("[data-testid=decision-keep-draft]"));
      expect(answer).not.toHaveBeenCalled();
      expect(send.disabled).toBe(false);
      click(send);
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: null });
    } finally { ui.unmount(); }
  });

  it.each(["팀 기본값과 다름", "이전 시도", "대체된 작업", "두 차례 대체"])("Builder가 Lead와 같은 Codex 연결로 바뀌면 Claude 복원 대신 직접 답변할 수 있다 · %s", async mode => {
    const client = installMockClient();
    const binding = compatibleBinding();
    const previous = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic", model_id: "opus" };
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding, previous] });
    const mission = fakeMission({ role_bindings: [
      { role: "lead", primary_binding_id: binding.id, fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: mode === "팀 기본값과 다름" ? previous.id : binding.id, fallback_binding_ids: [] },
    ] });
    const old = fakeTask(mission.id, "superseded", { binding_id: previous.id });
    const middle = fakeTask(mission.id, "superseded", { binding_id: binding.id, replacement_of: old.id });
    const task = fakeTask(mission.id, "awaiting_input", {
      binding_id: binding.id, attempt_count: 3,
      replacement_of: mode === "두 차례 대체" ? middle.id : mode === "대체된 작업" ? old.id : null,
    });
    const failed = fakeRun(mission.id, mode === "이전 시도" ? task : old, "failed", {
      attempt: 1, failure_code: "AUTH_REQUIRED", binding_snapshot: previous,
    });
    old.active_run_id = null;
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: binding });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, {
      question_ref: await uploadMockText(client, mode === "두 차례 대체" ? "계속할까요?" : "이전 Claude 연결을 복원할까요?"),
      affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "restore_builder", label: "Claude 인증 복원" }],
    });
    seedStore({ missions: [mission], tasks: [old, middle, task], runs: [failed, run], decisions: [decision] });
    const { ref } = stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      const field = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const assignment = ui.container.querySelector(".mission-decision-assignment")?.textContent;
      expect(assignment).toContain("Codex");
      if (mode === "팀 기본값과 다름") expect(assignment).not.toContain("Claude");
      else expect(assignment).toContain(t("missions.decision.previousAuth", { runtime: "Claude Code" }));
      expect(ui.container.querySelector("[data-testid=decision-login-help]")).toBeNull();
      click(ui.container.querySelector(".mission-decision-assignment button"));
      expect(field.value).toContain("Codex");
      expect(field.value).toContain("Builder");
      expect(document.activeElement).toBe(field);
      expect(answer).not.toHaveBeenCalled();
      expect(ui.container.querySelector<HTMLButtonElement>("[data-option-id=restore_builder]")?.disabled).toBe(true);
      setValue(field, "Codex 배정을 유지하세요.");
      click(ui.container.querySelector("[data-testid=decision-text-send]"));
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: null, answer_ref: ref });
    } finally { ui.unmount(); }
  });

  it("계획 적용 실패 후 작성한 의견은 적용 재시도로 건너뛰지 않고 수정 요청으로만 보낸다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, {
      kind: "plan", question_ref: await uploadMockText(client, "plain plan"),
      options: [{ id: "apply", label: "Apply" }, { id: "revise", label: "Revise" }],
    });
    seedStore({ missions: [mission], decisions: [decision] });
    const { ref, begin } = stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer")
      .mockRejectedValueOnce(new RpcClientError("INTERNAL", "timeout"))
      .mockResolvedValue(mutationResult(mission));
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const apply = ui.container.querySelector<HTMLButtonElement>("[data-option-id=apply]")!;
      const revise = ui.container.querySelector<HTMLButtonElement>("[data-option-id=revise]")!;
      const input = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const retry = () => ui.container.querySelector("[data-testid=mission-error] [data-action=retry]");
      click(apply);
      await flushAsync();
      expect(retry()).not.toBeNull();
      setValue(input, "테스트를 먼저 추가해 주세요");
      expect(apply.disabled).toBe(true);
      expect(retry()).toBeNull();
      expect(revise.disabled).toBe(false);
      expect(answer).toHaveBeenCalledTimes(1);
      expect(begin).not.toHaveBeenCalled();
      click(revise);
      await flushAsync();
      expect(begin).toHaveBeenCalledTimes(1);
      expect(answer).toHaveBeenCalledTimes(2);
      expect(answer.mock.calls[1][0]).toMatchObject({ decision_id: decision.id, option_id: "revise", answer_ref: ref });
      expect(input.value).toBe("");
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["업로드", "충돌 동기화"])("계획 수정 의견 %s 중 재연결되면 자동 제출을 멈추고 초안을 보존한다", async stage => {
    const previous = useMissionConnectionStore.getState();
    const originalSync = useMissionStore.getState().syncMission;
    const client = installMockClient();
    const mission = fakeMission({ revision: "5" });
    const decision = fakeDecision(mission.id, {
      kind: "plan", question_ref: await uploadMockText(client, "original plan"),
      options: [{ id: "apply", label: "Apply" }, { id: "revise", label: "Revise" }],
    });
    seedStore({ missions: [mission], decisions: [decision] });
    applyConnection("connected", 1);
    const { ref, begin } = stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const updatedRef = { ...ref, id: "updated-answer" };
    vi.mocked(client.artifactCommit).mockImplementationOnce(async () => {
      if (stage === "업로드") applyConnection("connected", 2);
      return ref;
    }).mockResolvedValueOnce(updatedRef);
    if (stage === "충돌 동기화") {
      answer.mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved", false, { current_revision: "8" }));
      useMissionStore.setState({ syncMission: async () => {
        seedStore({ missions: [{ ...mission, revision: "8" }] });
        applyConnection("connected", 2);
      } });
    }
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const input = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const revise = ui.container.querySelector<HTMLButtonElement>("[data-option-id=revise]")!;
      setValue(input, "검증 단계 추가");
      click(revise);
      await flushAsync();
      const sent = stage === "업로드" ? 0 : 1;
      expect(answer).toHaveBeenCalledTimes(sent);
      expect(begin).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("검증 단계 추가");
      expect(ui.container.querySelector("[data-testid=mission-error]")?.textContent).toContain(t("missions.error.stale"));
      expect(ui.container.querySelector("[data-action=retry]")).toBeNull();
      setValue(input, "검증 단계를 먼저 실행");
      click(revise);
      await flushAsync();
      expect(begin).toHaveBeenCalledTimes(2);
      expect(answer).toHaveBeenCalledTimes(sent + 1);
      expect(answer).toHaveBeenLastCalledWith(expect.objectContaining({
        decision_id: decision.id, option_id: "revise", answer_ref: updatedRef,
        expected_revision: stage === "업로드" ? "5" : "8",
      }));
      expect(input.value).toBe("");
    } finally {
      ui.unmount();
      useMissionStore.setState({ syncMission: originalSync });
      useMissionConnectionStore.setState(previous);
      client.dispose();
    }
  });

  it("계획 수정 요청은 입력한 의견을 artifact로 올려 answer_ref로 보낸다(적용은 본문 없이)", async () => {
    const client = installMockClient();
    const question = await uploadMockText(client, "plain plan");
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { kind: "plan", question_ref: question,
      options: [{ id: "apply", label: "Apply plan" }, { id: "revise", label: "Revise plan" }] });
    seedStore({ missions: [mission], decisions: [decision] });
    const { ref, begin } = stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      const option = (id: string) => handle.container.querySelector<HTMLButtonElement>(`[data-option-id=${id}]`)!;
      click(option("apply"));
      await flushAsync();
      expect(begin).not.toHaveBeenCalled();
      expect(answer.mock.calls[0][0]).toMatchObject({ option_id: "apply", answer_ref: null });
      const textarea = handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      setValue(textarea, "  테스트 작업을 먼저 넣어 주세요  ");
      click(option("revise"));
      await flushAsync();
      expect(begin.mock.calls[0][0]).toMatchObject({ mission_id: mission.id, bytes: String(new TextEncoder().encode("테스트 작업을 먼저 넣어 주세요").byteLength) });
      expect(answer.mock.calls[1][0]).toMatchObject({ decision_id: decision.id, option_id: "revise", answer_ref: ref });
      expect(textarea.value).toBe("");
    } finally {
      handle.unmount();
    }
  });

  it.each(["INTERNAL", "AUTH_REQUIRED"] as const)("%s 실패 후 자유 답변 재시도도 수정한 본문의 필수 입력과 바이트 제한을 지킨다", async code => {
    const client = installMockClient();
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { options: [], question_ref: await uploadMockText(client, "배포 대상은?") });
    seedStore({ missions: [mission], decisions: [decision] });
    const { begin } = stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer")
      .mockRejectedValueOnce(new RpcClientError(code, code === "AUTH_REQUIRED" ? "session expired" : "socket closed"))
      .mockResolvedValueOnce(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      const field = handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const send = handle.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      const retry = () => handle.container.querySelector<HTMLButtonElement>("[data-testid=mission-error] [data-action=retry]");
      setValue(field, "staging");
      click(send);
      await flushAsync();
      if (code === "AUTH_REQUIRED") {
        click(handle.container.querySelector("[data-action=login]")!);
        expect(handle.container.querySelector("[data-testid=mission-error-login]")?.textContent).toBe(t("missions.error.loginHelp"));
        expect(field.value).toBe("staging");
        expect(answer).toHaveBeenCalledTimes(1);
      }
      expect(retry()).not.toBeNull();
      for (const invalid of ["   ", "가".repeat(Math.ceil(DECISION_ANSWER_MAX_BYTES / 3))]) {
        setValue(field, invalid);
        expect(send.disabled).toBe(true);
        if (retry()) click(retry()!);
        await flushAsync();
        expect(answer).toHaveBeenCalledTimes(1);
        expect(begin).toHaveBeenCalledTimes(1);
        expect(retry()).toBeNull();
      }
      setValue(field, "production");
      click(retry()!);
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(2);
      expect(field.value).toBe("");
      expect(handle.container.querySelector("[data-testid=mission-error]")).toBeNull();
    } finally {
      handle.unmount();
    }
  });

  it("대체 계획 요청 실패 후 지시가 바이트 제한을 넘으면 수정할 때까지 재시도를 막는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { kind: "recovery", options: [{ id: "replan", label: "Replan" }] });
    seedStore({ missions: [mission], decisions: [decision] });
    const { begin } = stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer")
      .mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "timeout"))
      .mockResolvedValueOnce(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      const field = handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      const retry = () => handle.container.querySelector<HTMLButtonElement>("[data-action=retry]");
      setValue(field, "배포 제외");
      click(handle.container.querySelector("[data-option-id=replan]")!);
      await flushAsync();
      expect(field.value).toBe("배포 제외");
      expect(retry()).not.toBeNull();
      setValue(field, "가".repeat(Math.ceil(DECISION_ANSWER_MAX_BYTES / 3)));
      expect(retry()).toBeNull();
      expect(begin).toHaveBeenCalledTimes(1);
      setValue(field, "검증만 실행");
      click(retry()!);
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(2);
      expect(answer.mock.calls[1][0].option_id).toBe("replan");
      expect(field.value).toBe("");
    } finally {
      handle.unmount();
    }
  });

  it("선택지 없는 질문은 답변 입력이 필수이고 IME 조합 중 Enter로는 보내지 않는다", async () => {
    const client = installMockClient();
    const question = await uploadMockText(client, "배포 대상 환경 이름을 알려 주세요.");
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { kind: "product", question_ref: question, options: [] });
    seedStore({ missions: [mission], decisions: [decision] });
    const { ref } = stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      expect(handle.container.querySelector("[data-testid=decision-option]")).toBeNull();
      const send = handle.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      const textarea = handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      expect(send.disabled).toBe(true);
      pressKey(textarea, "Enter", { ctrlKey: true });
      await flushAsync();
      expect(answer).not.toHaveBeenCalled();
      setValue(textarea, "staging");
      expect(send.disabled).toBe(false);
      pressKey(textarea, "Enter", { ctrlKey: true, isComposing: true });
      dispatch(textarea, new CompositionEvent("compositionstart", { bubbles: true }));
      pressKey(textarea, "Enter", { ctrlKey: true });
      pressKey(textarea, "Enter");
      await flushAsync();
      expect(answer).not.toHaveBeenCalled();
      dispatch(textarea, new CompositionEvent("compositionend", { bubbles: true }));
      pressKey(textarea, "Enter", { ctrlKey: true, isComposing: false, keyCode: 229 });
      await flushAsync();
      expect(answer).not.toHaveBeenCalled();
      expect(textarea.value).toBe("staging");
      pressKey(textarea, "Enter", { ctrlKey: true });
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: null, answer_ref: ref });
    } finally {
      handle.unmount();
    }
  });

  it("IME 조합이 blur로 끝나도 다시 포커스한 뒤 Ctrl+Enter로 답변을 보낸다", async () => {
    const client = installMockClient();
    const question = await uploadMockText(client, "배포 대상 환경 이름을 알려 주세요.");
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { kind: "product", question_ref: question, options: [] });
    seedStore({ missions: [mission], decisions: [decision] });
    stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      const textarea = handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      setValue(textarea, "staging");
      textarea.focus();
      dispatch(textarea, new CompositionEvent("compositionstart", { bubbles: true }));
      textarea.blur();
      textarea.focus();
      pressKey(textarea, "Enter", { ctrlKey: true, isComposing: false, keyCode: 13 });
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
    } finally {
      handle.unmount();
    }
  });

  it("에이전트 막힘 결정은 보고 본문을 보여 주고 지시를 붙여 다시 시도한다(원문 JSON 노출 없음)", async () => {
    const client = installMockClient();
    const report = await uploadMockText(client, "배포 키가 없어 진행할 수 없습니다.\n설정에서 키를 등록해 주세요.");
    const mission = fakeMission();
    const task = fakeTask(mission.id, "blocked", { title: "배포 준비", blocked_code: "provider_blocked:needs_credentials", attempt_count: 1 });
    const run = fakeRun(mission.id, task, "succeeded");
    task.active_run_id = null;
    const question = await uploadMockText(client, JSON.stringify({ kind: "provider_blocked", version: 1, task_id: task.id, task_title: task.title,
      run_id: run.id, code: "needs_credentials", report_ref: report, attempt_count: 1, max_attempts_per_task: 3, message: "Agent blocked: needs_credentials" }));
    const decision = fakeDecision(mission.id, { kind: "recovery", question_ref: question, requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "retry_with_instruction", label: "Retry" }, { id: "change_model", label: "Change" }, { id: "replan", label: "Replan" }, { id: "stop_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const { ref } = stubUpload(client);
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent)
        .toBe(t("missions.decision.situation.providerBlocked", { task: "배포 준비", attempt: 1, limit: 3 }));
      expect(handle.container.querySelector("[data-testid=decision-blocked-report]")?.textContent).toContain("배포 키가 없어 진행할 수 없습니다.");
      expect(handle.container.textContent).not.toContain("\"kind\"");
      expect(handle.container.querySelector("[data-testid=decision-details]")?.textContent).toContain(t("missions.decision.blocked.code", { code: "needs_credentials" }));
      expect([...handle.container.querySelectorAll("[data-testid=decision-option]")].map((b) => b.textContent)).toEqual([
        t("missions.decision.option.retryWithInstruction"), t("missions.decision.option.changeModel"),
        t("missions.decision.option.replan"), t("missions.decision.option.stopMission"),
      ]);
      const retry = handle.container.querySelector<HTMLButtonElement>("[data-option-id=retry_with_instruction]")!;
      expect(retry.disabled).toBe(false);
      setValue(handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!, "키는 staging 것을 쓰세요");
      click(retry);
      await flushAsync();
      expect(answer.mock.calls[0][0]).toMatchObject({ decision_id: decision.id, option_id: "retry_with_instruction", answer_ref: ref });
    } finally {
      handle.unmount();
    }
  });

  it.each(["지시 포함", "지시 없이", "결정 종료", "배정 교체", "업로드 중 교체", "재동기화 중 교체", "배정 후 설정 변경", "대안 없음", "추가 허용", "허용 전 종료"])(
    "진행 불가를 보고한 연결을 제외하고 선택한 모델로만 재시도한다 · %s", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const previous = { ...compatibleBinding(), runtime: "claude" as const, model_id: "opus" };
    const binding = { ...compatibleBinding(), label: "Other", model_id: "other-model", effort: "high" };
    const mission = fakeMission();
    const allowFirst = mode === "추가 허용" || mode === "허용 전 종료";
    mission.policy.allowed_binding_ids = allowFirst || mode === "대안 없음" ? [previous.id] : [previous.id, binding.id];
    const task = fakeTask(mission.id, "blocked", { binding_id: previous.id, blocked_code: "provider_blocked:unsupported_tool" });
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: previous, observed_model: "opus-observed" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "change_model", label: "Change" }, { id: "retry_with_instruction", label: "Retry" }, { id: "stop_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    client.bindingList = vi.fn(async () => ({ bindings: mode === "대안 없음" ? [previous] : [previous, binding] }));
    const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(mutationResult(mission));
    const { begin, ref } = stubUpload(client);
    if (mode === "업로드 중 교체") client.artifactCommit = vi.fn(async () => {
      seedStore({ tasks: [task] });
      return ref;
    });
    const order: string[] = [];
    const control = vi.spyOn(client, "missionTaskControl").mockImplementation(async () => {
      order.push("reassign");
      if (mode !== "배정 교체") seedStore({ tasks: [{ ...task, binding_id: binding.id }] });
      return mutationResult(mission);
    });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockImplementation(async () => { order.push("answer"); return mutationResult(mission); });
    if (mode === "배정 후 설정 변경") {
      answer.mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "changed", false, {
        reason_code: "reassigned_binding_changed",
      }));
    }
    const originalSync = useMissionStore.getState().syncMission;
    if (mode === "재동기화 중 교체") {
      answer.mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved", false, { current_revision: "8" }));
      useMissionStore.setState({ syncMission: async () => {
        seedStore({ missions: [{ ...mission, revision: "8" }], tasks: [task] });
      } });
    }
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      expect(handle.container.querySelector("[data-testid=decision-blocked-model]")?.textContent).toMatch(/Claude.*opus-observed/);
      const field = handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      if (mode !== "지시 없이") setValue(field, "Use new tool");
      click(handle.container.querySelector("[data-option-id=change_model]")!);
      await flushAsync();
      expect(field.readOnly).toBe(true);
      expect(handle.container.querySelector<HTMLButtonElement>("[data-option-id=retry_with_instruction]")?.disabled).toBe(true);
      pressKey(field, "Enter", { ctrlKey: true });
      expect(answer).not.toHaveBeenCalled();
      const picker = handle.container.querySelector("[data-testid=reassign-picker]")!;
      expect(picker.textContent).not.toContain("opus");
      if (mode === "대안 없음") {
        expect(picker.textContent).toContain(t("missions.decision.blocked.noAlternative"));
        expect(picker.textContent).toContain(t("missions.detail.manageBindings"));
        click([...picker.querySelectorAll("button")].find(b => b.textContent === t("missions.common.cancel"))!);
        expect(field.readOnly).toBe(false);
        expect(control).not.toHaveBeenCalled();
        return;
      }
      if (allowFirst) {
        expect(picker.textContent).toContain(t("missions.decision.blocked.allowFirst"));
        expect(picker.textContent).not.toContain(t("missions.decision.blocked.noAlternative"));
        const allow = [...picker.querySelectorAll("button")].find(b => b.textContent?.includes("Other"))!;
        expect(allow.textContent).toContain(t("missions.detail.allowBinding"));
        expect(allow.textContent).toContain("Effort high");
        if (mode === "허용 전 종료") act(() => seedStore({ decisions: [{ ...decision, state: "obsolete" }] }));
        click(allow);
        await flushAsync();
        expect(control).not.toHaveBeenCalled();
        expect(answer).not.toHaveBeenCalled();
        expect(begin).not.toHaveBeenCalled();
        expect(field.value).toBe("Use new tool");
        if (mode === "허용 전 종료") {
          expect(update).not.toHaveBeenCalled();
          return;
        }
        const policy = { ...mission.policy, allowed_binding_ids: [previous.id, binding.id] };
        expect(update).toHaveBeenCalledWith(expect.objectContaining({ policy, role_bindings: mission.role_bindings }));
        const refreshed = { ...mission, revision: "6", policy };
        act(() => seedStore({ missions: [refreshed] }));
        handle.rerender(<DecisionPanel mission={refreshed} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
        expect(picker.textContent).toContain(t("missions.detail.newlyAllowed"));
        expect(control).not.toHaveBeenCalled();
        expect(answer).not.toHaveBeenCalled();
      }
      const pick = [...handle.container.querySelectorAll<HTMLButtonElement>("[data-testid=reassign-picker] button")].find((b) => b.textContent?.includes("Other"))!;
      expect(pick.title).toBe(t("missions.decision.blocked.pickModel"));
      if (mode === "결정 종료") act(() => seedStore({ decisions: [{ ...decision, state: "obsolete" }] }));
      click(pick);
      await flushAsync();
      if (mode === "배정 후 설정 변경") {
        expect(handle.container.textContent).toContain(t("missions.error.reason.reassignedBindingChanged"));
        expect(field.value).toBe("Use new tool");
        click(handle.container.querySelector('[data-action="change_model"]'));
        await flushAsync();
        expect(handle.container.querySelector("[data-testid=reassign-picker]")).not.toBeNull();
        expect(control).toHaveBeenCalledOnce();
        expect(answer).toHaveBeenCalledOnce();
        return;
      }
      if (mode !== "지시 포함" && mode !== "지시 없이" && mode !== "추가 허용") {
        expect(control).toHaveBeenCalledTimes(mode === "결정 종료" ? 0 : 1);
        expect(begin).toHaveBeenCalledTimes(mode === "업로드 중 교체" || mode === "재동기화 중 교체" ? 1 : 0);
        expect(answer).toHaveBeenCalledTimes(mode === "재동기화 중 교체" ? 1 : 0);
        expect(field.value).toBe("Use new tool");
        return;
      }
      expect(order).toEqual(["reassign", "answer"]);
      expect(control.mock.calls[0][0]).toMatchObject({ task_id: task.id, action: "reassign", binding_id: binding.id });
      expect(begin).toHaveBeenCalledTimes(mode === "지시 없이" ? 0 : 1);
      expect(answer.mock.calls[0][0]).toMatchObject({
        decision_id: decision.id, option_id: "change_model", answer_ref: mode === "지시 없이" ? null : ref,
      });
      expect(handle.container.querySelector("[data-testid=decision-blocked-model]")?.textContent).toMatch(/Claude.*Codex.*other-model/);
    } finally {
      handle.unmount();
      useMissionStore.setState({ syncMission: originalSync });
      client.dispose();
    }
  });
});

describe("DecisionPanel 실패·한도 결정", () => {
  it("내부 오류가 연속으로 확인되면 현재와 직전 시도의 기록을 각각 연다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed", { attempt_count: 8 });
    const previous = fakeRun(mission.id, task, "failed", { attempt: 7, failure_code: "INTERNAL" });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "INTERNAL", dispatch_state: "acknowledged" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, {
      kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }],
    });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const openAttempt = vi.fn();
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null}
      onJumpToCurrent={vi.fn()} onOpenAttempt={openAttempt} />);
    const history = () => ui.container.querySelector("[data-testid=decision-open-attempt]");
    const previousHistory = () => ui.container.querySelector("[data-testid=decision-open-previous-attempt]");
    const hint = t("missions.detail.repeatedInternal");
    const single = t("missions.detail.internalFailure");
    try {
      await flushAsync();
      expect(ui.container.textContent).not.toContain(hint);
      expect(ui.container.textContent).toContain(single);
      expect(previousHistory()).toBeNull();
      click(history());
      expect(openAttempt).toHaveBeenCalledWith(run);
      act(() => seedStore({ runs: [previous] }));
      expect(ui.container.textContent).toContain(hint);
      expect(ui.container.textContent).not.toContain(single);
      expect(history()?.textContent).toContain(t("missions.team.attempt", { n: 8 }));
      expect(previousHistory()?.textContent).toContain(t("missions.team.attempt", { n: 7 }));
      click(history());
      expect(openAttempt).toHaveBeenNthCalledWith(2, run);
      click(previousHistory());
      expect(openAttempt).toHaveBeenNthCalledWith(3, previous);
      act(() => seedStore({ tasks: [{ ...task, attempt_count: 9 }] }));
      expect(ui.container.textContent).not.toContain(hint);
      expect(ui.container.textContent).not.toContain(single);
      expect(history()).toBeNull();
      expect(previousHistory()).toBeNull();
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each([
    ["implement", "unsent", "INTERNAL", "workspace_directory_collision", "missions.detail.workspaceDirectoryCollision"],
    ["implement", "unsent", "INTERNAL", "git_worktree_creation_failed", "missions.detail.worktreeCreationFailed"],
    ["plan", "unsent", "INTERNAL", "git_worktree_creation_failed", "missions.detail.worktreeCreationFailed"],
    ["plan", "acknowledged", "INTERNAL", "git_worktree_creation_failed", null],
    ["plan", "unsent", "INTERNAL", "git_worktrees_directory_collision", "missions.error.reason.gitWorktreesCollision"],
    ["implement", "unsent", "INTERNAL", "git_worktrees_directory_collision", "missions.error.reason.gitWorktreesCollision"],
    ["plan", "acknowledged", "INTERNAL", "git_worktrees_directory_collision", null],
    ["implement", "unsent", "INTERNAL", null, null],
    ["implement", "unsent", "WORKSPACE_BUSY", "WorkspaceBusy", "missions.detail.workspaceSetupFailed"],
    ["plan", "unsent", "WORKSPACE_BUSY", "WorkspaceBusy", "missions.detail.workspaceSetupFailed"],
    ["plan", "acknowledged", "WORKSPACE_BUSY", "WorkspaceBusy", null],
    ["plan", "unsent", "INTERNAL", null, "missions.detail.planSetupFailed"],
    ["plan", "unsent", "INTERNAL", "workspace_directory_collision", "missions.detail.workspaceDirectoryCollision"],
    ["plan", "acknowledged", "INTERNAL", "workspace_directory_collision", null],
    ["plan", "acknowledged", "INTERNAL", null, null],
    ["plan", "unsent", "INVALID_STATE", "planning_base_unavailable", "missions.detail.planBaseUnavailable"],
    ["plan", "acknowledged", "INVALID_STATE", "planning_base_unavailable", null],
  ] as const)("실행 전 확인된 원인에 맞게 복구 방법을 안내한다 (%s, %s, %s, %s)", async (kind, dispatchState, code, blockedCode, expected) => {
    installMockClient();
    const mission = fakeMission({ phase: kind === "plan" ? "planning" : "implementing", repository_path: "/project/original" });
    const task = fakeTask(mission.id, "failed", {
      kind, role: kind === "plan" ? "lead" : "builder", blocked_code: blockedCode,
    });
    const run = fakeRun(mission.id, task, "failed", {
      failure_code: code, dispatch_state: dispatchState, workspace_id: code === "INVALID_STATE" ? null : "workspace",
    });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, {
      kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }],
    });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const openTask = vi.fn();
    const openAttempt = vi.fn();
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null}
      onJumpToCurrent={vi.fn()} onOpenTask={openTask} onOpenAttempt={openAttempt} />);
    try {
      await flushAsync();
      for (const key of ["missions.detail.planSetupFailed", "missions.detail.planBaseUnavailable",
        "missions.detail.worktreeCreationFailed", "missions.error.reason.gitWorktreesCollision",
        "missions.detail.workspaceDirectoryCollision", "missions.detail.workspaceSetupFailed"] as const) {
        const hint = t(key, { missionId: mission.id, path: mission.repository_path, commit: mission.base_oid.slice(0, 12) });
        expect(ui.container.textContent?.includes(hint)).toBe(expected === key);
      }
      expect(!!ui.container.querySelector("[data-testid=decision-choose-repository]"))
        .toBe(expected === "missions.detail.planSetupFailed" || expected === "missions.detail.planBaseUnavailable"
          || (kind === "plan" && (expected === "missions.detail.worktreeCreationFailed"
            || expected === "missions.error.reason.gitWorktreesCollision")));
      const history = ui.container.querySelector("[data-testid=decision-open-attempt]");
      expect(ui.container.textContent?.includes(t("missions.detail.internalFailure")))
        .toBe(expected === null && code === "INTERNAL");
      expect(!!history).toBe(expected !== null || code === "INTERNAL");
      if (history) {
        click(history);
        expect(openAttempt).toHaveBeenCalledWith(run);
      }
      const retry = ui.container.querySelector("[data-option-id=retry_failed_task]");
      expect(retry).not.toBeNull();
      expect(retry?.textContent === t("missions.detail.actionRetryAfterMove"))
        .toBe(expected === "missions.detail.workspaceDirectoryCollision" || expected === "missions.error.reason.gitWorktreesCollision");
      click(ui.container.querySelector("[data-testid=decision-affected-task]")!);
      expect(openTask).toHaveBeenCalledWith(task.id);
    } finally {
      ui.unmount();
    }
  });

  it.each([
    ["retry", false], ["model", false], ["model", true],
  ] as const)("복구 결정에서 새로 확인한 폴더 충돌은 모델 선택기를 닫아도 유지한다 (%s, Git %s)", async (mode, git) => {
    const client = installMockClient();
    const mission = fakeMission();
    const binding = { ...compatibleBinding(), model_id: "alternate" };
    mission.policy.allowed_binding_ids = [binding.id];
    // 내부 오류는 기존 연결이 목록에서 사라진 경우에만 대체 모델을 선택할 수 있다.
    const missing = git ? compatibleBinding() : null;
    const task = fakeTask(mission.id, "failed", {
      binding_id: missing?.id ?? null, blocked_code: git ? "git_worktree_creation_failed" : null,
    });
    const run = fakeRun(mission.id, task, "failed", git
      ? { failure_code: "INTERNAL", dispatch_state: "unsent", workspace_id: "workspace", binding_snapshot: missing }
      : { failure_code: "MODEL_UNAVAILABLE" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const failure = new RpcClientError("INVALID_STATE", "blocked", false, {
      reason_code: git ? "git_worktrees_directory_collision" : "workspace_directory_collision",
    });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockRejectedValue(failure);
    const control = vi.spyOn(client, "missionTaskControl").mockRejectedValue(failure);
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const picker = () => ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]");
      const change = ui.container.querySelector("[data-testid=decision-change-model]")!;
      const retry = ui.container.querySelector("[data-option-id=retry_failed_task]")!;
      if (mode === "model") {
        click(change);
        await flushAsync();
        click(picker()!.querySelector("[data-model-option]"));
        click(picker()!.querySelector("[data-testid=confirm-model-retry]"));
      } else {
        click(retry);
      }
      await flushAsync();
      if (mode === "retry") {
        click(change);
        await flushAsync();
      }
      const message = git ? t("missions.error.reason.gitWorktreesCollision")
        : t("missions.detail.workspaceDirectoryCollision", { missionId: mission.id });
      expect(picker()!.textContent?.includes(t("missions.detail.retryOnPickAfterMove"))).toBe(!git);
      expect(picker()!.textContent?.includes(t("missions.detail.retryGitConflict"))).toBe(git);
      expect(picker()!.textContent).toContain(message);
      expect(ui.container.textContent?.split(message)).toHaveLength(2);
      pressKey(picker()!, "Escape");
      expect(picker()).toBeNull();
      expect(ui.container.textContent).toContain(message);
      expect(retry.textContent).toBe(t("missions.detail.actionRetryAfterMove"));
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=decision-change-model]")?.textContent)
        .toBe(t("missions.detail.actionReassignAfterMove"));
      expect(answer).toHaveBeenCalledTimes(mode === "retry" ? 1 : 0);
      expect(control).toHaveBeenCalledTimes(mode === "model" ? 1 : 0);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["retry", "model", "model-away", "obsolete", "reconciled", "evidence-changed"])("계획 재시도에서 기준 커밋을 읽지 못하면 열린 결정에서만 저장소를 다시 선택한다 (%s)", async mode => {
    const client = installMockClient();
    const goal = "사용법 문서 갱신";
    const mission = fakeMission({ phase: "planning", goal_ref: await uploadMockText(client, goal) });
    const binding = { ...compatibleBinding(), model_id: "alternate" };
    mission.policy.allowed_binding_ids = [binding.id];
    const recovered = mode === "reconciled" || mode === "evidence-changed";
    const retryId = recovered ? "retry_reconciled_task" : "retry_failed_task";
    const task = fakeTask(mission.id, recovered ? "blocked" : "failed", {
      kind: "plan", role: "lead", blocked_code: recovered ? "outcome_unknown_ended" : null,
    });
    const run = fakeRun(mission.id, task, recovered ? "unknown" : "failed", {
      failure_code: recovered ? "OUTCOME_UNKNOWN" : "MODEL_UNAVAILABLE",
    });
    if (recovered) run.reconciliation_ref = run.context_ref;
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: retryId, label: "Retry" }, { id: recovered ? "stop_reconciled_mission" : "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const failure = new RpcClientError("INVALID_STATE", "unavailable", false, { reason_code: "planning_base_unavailable" });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockRejectedValue(failure);
    const control = vi.spyOn(client, "missionTaskControl").mockRejectedValue(failure);
    const outside = document.body.appendChild(document.createElement("input"));
    const modelRetry = mode === "model" || mode === "model-away";
    const { missionCreate, modal, page, settingsGroup, renamingTabId } = useWorkbenchStore.getState();
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const choose = () => ui.container.querySelector("[data-testid=decision-choose-repository]");
      expect(choose()).toBeNull();
      if (modelRetry) {
        click(ui.container.querySelector("[data-testid=decision-change-model]"));
        await flushAsync();
        click(ui.container.querySelector("[data-testid=reassign-picker] button"));
        click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
        if (mode === "model-away") outside.focus();
      } else {
        click(ui.container.querySelector(`[data-option-id=${retryId}]`));
      }
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.error.reason.planningBaseUnavailable"));
      if (modelRetry) {
        expect(document.activeElement).toBe(mode === "model-away" ? outside : ui.container.querySelector("[data-testid=decision-question]"));
      }
      click(choose());
      if (mode === "obsolete") act(() => seedStore({ decisions: [{ ...decision, state: "obsolete" }] }));
      if (mode === "evidence-changed") act(() => seedStore({
        runs: [{ ...run, reconciliation_ref: { ...run.context_ref, id: "replacement-evidence" } }],
      }));
      await flushAsync();
      if (mode === "obsolete" || mode === "evidence-changed") expect(useWorkbenchStore.getState().missionCreate).toBe(missionCreate);
      else expect(useWorkbenchStore.getState().missionCreate).toEqual({
        kind: "mission-create", repositoryPath: null, goal, sameGoalOf: mission.id,
      });
      expect(answer).toHaveBeenCalledTimes(modelRetry ? 0 : 1);
      expect(control).toHaveBeenCalledTimes(modelRetry ? 1 : 0);
    } finally {
      outside.remove();
      ui.unmount();
      useWorkbenchStore.setState({ missionCreate, modal, page, settingsGroup, renamingTabId });
      client.dispose();
    }
  });

  it.each(["진단 내용", "  \n"])("실패 메시지 조회만 다시 시도하고 실행이나 결정을 제출하지 않는다 (%j)", async body => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed");
    const result = await uploadMockText(client, body);
    const run = fakeRun(mission.id, task, "failed", { failure_code: "INTERNAL", result_ref: result });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, {
      kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      question_ref: await uploadMockText(client, "Retry?"),
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }],
    });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const original = client.artifactRead.bind(client);
    let fail = true;
    const read = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === result.id && fail) {
        fail = false;
        throw new Error("timeout");
      }
      return original(params);
    });
    const control = vi.spyOn(client, "missionTaskControl");
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const reload = ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-failure-reload]")!;
      expect(reload.closest('[role="alert"]')?.textContent).toContain(t("missions.board.runResultError"));
      expect(reload.textContent).toBe(t("missions.decision.failure.reload"));
      read.mockClear();
      click(reload);
      expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=decision-question]"));
      expect(ui.container.textContent).toContain(t("missions.result.candidateLoading"));
      await flushAsync();
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ artifact_id: result.id }));
      expect(ui.container.querySelector("[data-testid=decision-failure-message]")?.textContent)
        .toBe(body.trim() ? t("missions.decision.failure.message", { line: body }) : t("missions.board.runResultEmpty"));
      expect(control).not.toHaveBeenCalled();
      expect(answer).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each([[false, false], [true, false], [false, true], [true, true]] as const)(
    "실패 결정은 실행 결과의 첫 줄과 인증 안내·설정 열기를 보여 준다 (API 키 %s, 실행 종료 반영 %s)", async (apiKey, settled) => {
    const previous = useWorkbenchStore.getState();
    const client = installMockClient();
    const result = await uploadMockText(client, "\n401 Unauthorized: session expired\n    at provider.call\n");
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed", { title: "배포 준비" });
    const run = fakeRun(mission.id, task, "failed", {
      failure_code: "AUTH_REQUIRED", result_ref: result,
      binding_snapshot: apiKey ? { ...compatibleBinding(), auth_route: "api_key" } : null,
    });
    if (settled) task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Host retry" }, { id: "stop_failed_mission", label: "Host stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      expect(handle.container.querySelector("[data-testid=decision-failure-message]")?.textContent)
        .toBe(t("missions.decision.failure.message", { line: "401 Unauthorized: session expired" }));
      expect(handle.container.textContent).not.toContain("provider.call");
      expect(!!handle.container.querySelector("[data-testid=decision-change-model]")).toBe(settled);
      expect(handle.container.querySelector("[data-testid=decision-login-text]")).toBeNull();
      click(handle.container.querySelector("[data-testid=decision-login-help]")!);
      const hint = handle.container.querySelector("[data-testid=decision-login-text]")?.textContent;
      expect(hint).toContain(apiKey ? "API 키" : "인증 방식");
      expect(hint).not.toMatch(/codex login|\/login/);
      click(handle.container.querySelector("[data-testid=decision-open-settings]")!);
      expect(useWorkbenchStore.getState()).toMatchObject({
        page: "settings", settingsGroup: "missions", settingsBindingId: settled ? run.binding_snapshot?.id ?? null : null,
        settingsBindingOrigin: settled ? { missionId: mission.id, taskId: task.id,
          retryGuard: { failedRunId: run.id, failureDecisionId: decision.id } } : null,
      });
    } finally {
      handle.unmount();
      useWorkbenchStore.setState(previous);
      client.dispose();
    }
  });

  it.each(["저장된 실패", "재시도 전 확인", "기본 강도 실패", "기본 강도 확인"] as const)("복구 결정에서 거절된 Effort만 바꿔 비교하고 확인한 연결로 한 번 재시도한다 · %s", async source => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const defaultRejected = source === "기본 강도 실패" || source === "기본 강도 확인";
    const original = { ...compatibleBinding(), model_id: "chosen", revision: "7", effort: defaultRejected ? null : "xhigh" };
    const alternative = { ...original, id: crypto.randomUUID(), revision: "8", effort: defaultRejected ? "medium" : null };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [original.id, alternative.id];
    const task = fakeTask(mission.id, "failed", { binding_id: original.id });
    const preflight = source === "재시도 전 확인" || source === "기본 강도 확인";
    const run = fakeRun(mission.id, task, "failed", { binding_snapshot: original, failure_code: "PROVIDER_UNAVAILABLE",
      result_ref: await uploadMockText(client, preflight ? "thread/start was rejected" : "Codex thread/start rejected [effort]") });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [original, alternative] });
    const probe = vi.spyOn(client, "bindingProbe");
    if (preflight) probe.mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "rejected", false,
      { reason_code: "codex_effort" }));
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const update = vi.spyOn(client, "missionPolicyUpdate");
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(mutationResult(mission));
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      if (preflight) {
        click(ui.container.querySelector("[data-option-id=retry_failed_task]"));
        await flushAsync();
      } else {
        const title = ui.container.querySelector("[data-testid=decision-question]")!;
        expect(title.textContent).toContain(t("missions.detail.effortRejected"));
        expect(title.textContent).not.toContain(t("missions.blocked.providerUnavailable"));
      }
      const compare = [...ui.container.querySelectorAll("button")].filter(b =>
        b.textContent === t("missions.decision.failure.compareEffort"));
      expect(compare).toHaveLength(1);
      click(compare[0]);
      await flushAsync();
      const issue = ui.container.querySelector("[data-testid=retry-session-issue]");
      expect(issue?.textContent).toContain(defaultRejected ? t("missions.codexSession.defaultEffortRejected") : "xhigh");
      expect(ui.container.querySelector(`[data-model-option="${original.id}"]`)).toBeNull();
      if (defaultRejected) expect(ui.container.querySelector("[data-testid=compare-default-effort]")).toBeNull();
      click(ui.container.querySelector(defaultRejected ? "[data-testid=compare-saved-effort]" : "[data-testid=compare-default-effort]"));
      expect(ui.container.querySelector(`[data-model-option="${alternative.id}"]`)?.getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelector("[data-testid=retry-session-issue]")).toBeNull();
      expect(probe).toHaveBeenCalledTimes(preflight ? 1 : 0);
      expect(control).not.toHaveBeenCalled();
      click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
      await flushAsync();
      expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ binding_id: alternative.id }));
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0]).toMatchObject({ action: "retry", task_id: task.id, binding_id: alternative.id });
      expect(answer).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["설정", "기본값 직접 변경", "계정 변경", "CLI 변경", "모델 거절", "확인 직전 변경"] as const)("실패 결정의 강도 설정은 확인한 연결에만 제공한다 · %s", async mode => {
    const previous = useWorkbenchStore.getState();
    const client = installMockClient({ resourceIntervalMs: 0 });
    const binding = { ...compatibleBinding(), model_id: "chosen", revision: "7", effort: mode === "기본값 직접 변경" ? null : "xhigh" };
    const other = { ...binding, id: crypto.randomUUID(), credential_ref: "different-account", effort: null };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id, other.id];
    const task = fakeTask(mission.id, "failed", { binding_id: binding.id });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "PROVIDER_UNAVAILABLE", binding_snapshot: binding });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding, other] });
    const probe = vi.spyOn(client, "bindingProbe").mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "rejected", false,
      { reason_code: mode === "모델 거절" ? "codex_model" : "codex_effort" }));
    const control = vi.spyOn(client, "missionTaskControl");
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      if (mode === "확인 직전 변경") list.mockResolvedValue({ bindings: [{ ...binding, runtime_version: "v2" }, other] });
      click(ui.container.querySelector("[data-option-id=retry_failed_task]"));
      await flushAsync();
      expect(answer).not.toHaveBeenCalled();
      if (mode === "확인 직전 변경") {
        expect(probe).not.toHaveBeenCalled();
        expect(ui.container.textContent).toContain(t("missions.decision.failure.cliChanged"));
        return;
      }
      const changed = mode === "계정 변경" || mode === "CLI 변경";
      if (changed) {
        const next = mode === "계정 변경" ? { ...binding, credential_ref: "replacement" } : { ...binding, runtime_version: "v2" };
        list.mockResolvedValue({ bindings: [next, other] });
        act(() => notifyBindingEdited(client, binding.id));
        await flushAsync();
        expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
      }
      const direct = mode === "기본값 직접 변경";
      const settings = ui.container.querySelector("[data-testid=retry-model-settings]");
      if (direct) expect(settings?.textContent).toContain(t("missions.detail.editRetryEffort"));
      if (changed || mode === "모델 거절") expect(settings?.textContent ?? "").not.toContain(t("missions.detail.editRetryEffort"));
      if (!direct) {
        click(ui.container.querySelector(changed ? "[data-testid=decision-change-model]" : "[data-action=change_model]"));
        await flushAsync();
      }
      expect(ui.container.querySelector("[data-testid=compare-default-effort]")).toBeNull();
      const edit = direct ? settings : ui.container.querySelector("[data-testid=edit-retry-effort]");
      if (direct || mode === "설정") {
        click(edit);
        expect(useWorkbenchStore.getState()).toMatchObject({
          settingsBindingId: binding.id,
          settingsBindingOrigin: { taskId: task.id, focusEffort: true, retryAttempt: task.attempt_count,
            retryGuard: { failedRunId: run.id, failureDecisionId: decision.id, requireFailureAlternative: true } },
        });
      } else {
        expect(edit).toBeNull();
        if (changed) expect(ui.container.querySelector("[data-testid=retry-session-issue]")).toBeNull();
      }
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("복구 결정에서 현재 Codex 세션을 열 수 없으면 결정을 제출하지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const binding = { ...compatibleBinding(), revision: "7", model_id: "chosen" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    const task = fakeTask(mission.id, "failed", { binding_id: binding.id, kind: "implement", role: "builder" });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "PROVIDER_UNAVAILABLE", binding_snapshot: binding,
      result_ref: await uploadMockText(client, "thread/start was rejected") });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
    const probe = vi.spyOn(client, "bindingProbe").mockRejectedValue(
      new RpcClientError("AUTH_REQUIRED", "failed", false, { reason_code: "codex_auth" }));
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.codexSession.legacy"));
      click(ui.container.querySelector("[data-option-id=retry_failed_task]"));
      await flushAsync();
      expect(probe).toHaveBeenCalledWith({ binding_id: binding.id,
        session_check: expect.objectContaining({ expected_revision: "7", writable: true, read_only: false }) });
      expect(answer).not.toHaveBeenCalled();
      expect(ui.container.textContent).toContain(t("missions.codexSession.auth"));
    } finally { ui.unmount(); client.dispose(); }
  });

  it("Effort가 다른 새 연결이 같은 인증 설정을 쓰면 현재 연결의 설정을 연다", async () => {
    const previous = useWorkbenchStore.getState();
    const client = installMockClient();
    const before = { ...compatibleBinding(), model_id: "codex-test", effort: "low" };
    const next = { ...before, id: crypto.randomUUID(), effort: "high" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [before.id, next.id];
    const task = fakeTask(mission.id, "failed", { binding_id: next.id });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: before });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [next] });
    const control = vi.spyOn(client, "missionTaskControl");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.error.sharedAuthSettings", { runtime: "Codex" }));
      click(ui.container.querySelector("[data-testid=decision-login-help]"));
      expect(ui.container.textContent).toContain("codex login");
      click(ui.container.querySelector("[data-testid=decision-open-settings]"));
      expect(useWorkbenchStore.getState()).toMatchObject({
        settingsBindingId: next.id, settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
      });
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); useWorkbenchStore.setState(previous); client.dispose(); }
  });

  it.each(["다른 연결", "같은 연결의 인증 변경"])("재시도 대상이 바뀌면 이전 로그인 안내를 거두고 실패 기록만 남긴다 · %s", async mode => {
    const client = installMockClient();
    const before = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic", model_id: "opus" };
    const next = mode === "다른 연결" ? { ...compatibleBinding(), model_id: "next-codex" }
      : { ...before, credential_ref: "hidden-ref", revision: "2" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [...new Set([before.id, next.id])];
    const task = fakeTask(mission.id, "failed", { binding_id: before.id });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: before });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const catalog = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [before] });
    const control = vi.spyOn(client, "missionTaskControl");
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=decision-login-help]"));
      expect(ui.container.textContent).toContain("/login");
      catalog.mockResolvedValue({ bindings: [next] });
      act(() => {
        if (mode === "다른 연결") seedStore({ tasks: [{ ...task, binding_id: next.id }] });
        else notifyBindingEdited(client, next.id);
      });
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=decision-failed-model]")?.textContent).toContain("Claude Code");
      expect(ui.container.querySelector("[data-testid=retry-model-settings]")?.textContent).toContain(next.model_id);
      expect(ui.container.textContent).toContain(t("missions.error.previousConnection", { runtime: "Claude Code" }));
      expect(ui.container.querySelector("[data-testid=decision-login-help], [data-testid=decision-open-settings]")).toBeNull();
      expect(ui.container.innerHTML).not.toMatch(/hidden-ref|codex login|\/login/i);
      expect(answer).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["재시도", "추가 허용", "결정 종료", "실행 교체", "연결 추가"] as const)("Claude 인증 실패에서 Codex로 재시도할 때 원래 실패를 확인한다 · %s", async mode => {
    const client = installMockClient();
    const claude = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic", model_id: "opus" };
    const codex = { ...compatibleBinding(), model_id: "next-codex" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = mode === "추가 허용" ? [claude.id] : [claude.id, codex.id];
    const task = fakeTask(mission.id, "failed", { binding_id: claude.id });
    const run = fakeRun(mission.id, task, "failed", {
      failure_code: "AUTH_REQUIRED", binding_snapshot: claude, observed_model: "opus-observed", ended_at: mission.updated_at,
    });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, {
      kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }],
    });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    client.bindingList = vi.fn(async () => ({ bindings: [claude, codex] }));
    const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(mutationResult(mission));
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(mutationResult(mission));
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const panel = (current: Mission) => <DecisionPanel mission={current} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />;
    const ui = renderUi(panel(mission));
    try {
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=decision-failed-model]")?.textContent).toMatch(/Claude.*opus-observed/);
      click(ui.container.querySelector("[data-testid=decision-login-help]"));
      expect(ui.container.querySelector("[data-testid=decision-login-text]")?.textContent).toContain("/login");
      click(ui.container.querySelector("[data-testid=decision-change-model]"));
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=decision-login-text]")).toBeNull();
      expect(ui.container.querySelector<HTMLButtonElement>("[data-option-id=retry_failed_task]")?.disabled).toBe(true);
      expect(ui.container.querySelector("[data-testid=retry-model-settings]")).toBeNull();
      const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
      expect(picker.textContent).not.toContain("opus");
      if (mode === "연결 추가") {
        const previous = useWorkbenchStore.getState();
        try {
          click([...picker.querySelectorAll("button")].find(b => b.textContent === t("missions.detail.manageBindings"))!);
          expect(useWorkbenchStore.getState().settingsBindingOrigin).toMatchObject({
            missionId: mission.id, taskId: task.id, retryGuard: {
              failedRunId: run.id, failureDecisionId: decision.id, requireFailureAlternative: true,
            },
          });
          expect(control).not.toHaveBeenCalled();
          expect(answer).not.toHaveBeenCalled();
          expect(update).not.toHaveBeenCalled();
        } finally { useWorkbenchStore.setState(previous); }
        return;
      }
      if (mode === "추가 허용") {
        expect(picker.textContent).toContain(t("missions.detail.manageBindings"));
        expect(picker.textContent).toContain(t("missions.decision.failure.allowFirst"));
        expect(picker.textContent).not.toContain(t("missions.decision.failure.retryHint"));
        expect(picker.textContent).toContain(t("missions.detail.hideBindings", { count: 1 }));
        expect(picker.textContent).not.toContain(t("missions.decision.blocked.noAlternative"));
        expect(picker.textContent).toContain("next-codex");
        click(picker.querySelector("button[aria-expanded=true]"));
        expect(picker.textContent).not.toContain("next-codex");
        click(picker.querySelector("button[aria-expanded=false]"));
        expect(picker.textContent).toContain(t("missions.detail.allowBindingHint"));
        expect(update).not.toHaveBeenCalled();
        expect(control).not.toHaveBeenCalled();
        click([...picker.querySelectorAll("button")].find(b => b.textContent?.includes("next-codex"))!);
        await flushAsync();
        expect(update).toHaveBeenCalledTimes(1);
        const policy = { ...mission.policy, allowed_binding_ids: [claude.id, codex.id] };
        expect(update.mock.calls[0][0]).toMatchObject({
          mission_id: mission.id, expected_revision: mission.revision, role_bindings: mission.role_bindings, policy,
        });
        const refreshed = { ...mission, revision: "6", policy };
        act(() => seedStore({ missions: [refreshed] }));
        ui.rerender(panel(refreshed));
        expect(control).not.toHaveBeenCalled();
        expect(answer).not.toHaveBeenCalled();
      }
      expect(picker.textContent).not.toContain(t("missions.decision.failure.allowFirst"));
      expect(picker.textContent).toContain(t("missions.decision.failure.retryHint"));
      const pick = [...picker.querySelectorAll("button")].find(b => b.textContent?.includes("next-codex"))!;
      expect(pick.textContent).toContain("Codex");
      if (mode === "결정 종료") act(() => seedStore({ decisions: [{ ...decision, state: "obsolete" }] }));
      if (mode === "실행 교체") {
        const retry = { ...task, state: "running" as const, attempt_count: task.attempt_count + 1 };
        const replacement = fakeRun(mission.id, retry, "running", { binding_snapshot: codex });
        act(() => seedStore({ tasks: [retry], runs: [replacement] }));
      }
      if (mode === "재시도" || mode === "추가 허용") {
        click(pick);
        const comparison = picker.querySelector("[data-testid=retry-comparison]")!;
        expect(comparison.firstElementChild?.textContent).toContain("opus-observed");
        expect(comparison.lastElementChild?.textContent).toContain("next-codex");
        expect(control).not.toHaveBeenCalled();
        expect(answer).not.toHaveBeenCalled();
        click(picker.querySelector("[data-testid=confirm-model-retry]"));
        await flushAsync();
        expect(control).toHaveBeenCalledTimes(1);
        expect(control.mock.calls[0][0]).toMatchObject({
          task_id: task.id, binding_id: codex.id, action: "retry", expected_revision: mode === "추가 허용" ? "6" : mission.revision,
        });
      } else {
        expect(pick.isConnected).toBe(false);
        expect(control).not.toHaveBeenCalled();
      }
      expect(answer).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["조회 성공", "조회 실패", "연결 삭제", "연결 꺼짐", "자원 오류", "설치 실패", "쓰기 미지원", "읽기 전용 계획"] as const)("일반 재시도 안내에서 실패 당시 모델과 현재 저장된 모델을 구별한다 (%s)", async mode => {
    const previous = useWorkbenchStore.getState();
    const client = installMockClient();
    const original = { ...compatibleBinding(), model_id: "old-model" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [original.id];
    const task = fakeTask(mission.id, "failed", {
      binding_id: original.id, ...(mode === "읽기 전용 계획" && { kind: "plan" as const, role: "lead" as const }),
    });
    const run = fakeRun(mission.id, task, "failed", {
      failure_code: "MODEL_UNAVAILABLE", binding_snapshot: original, observed_model: "previous-run-model",
    });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const list = vi.spyOn(client, "bindingList");
    if (mode === "쓰기 미지원" || mode === "읽기 전용 계획") list.mockResolvedValue({ bindings: [{ ...original, model_id: "check-model",
      capabilities: { ...original.capabilities, scoped_write: { supported: false, reason_code: "not_checked" } } }] });
    else if (mode === "설치 실패") list.mockResolvedValue({ bindings: [{ ...original, model_id: "check-model", runtime_version: null }] });
    else if (mode === "자원 오류") list.mockResolvedValue({ bindings: [{ ...original, model_id: "repair-model",
      resource_policy: { ...original.resource_policy, reservation_bytes: "0" } }] });
    else if (mode === "조회 성공") list.mockResolvedValue({ bindings: [{ ...original, model_id: "saved-model" }] });
    else if (mode === "연결 꺼짐") list.mockResolvedValue({ bindings: [{ ...original, model_id: "off-model", enabled: false }] });
    else if (mode === "연결 삭제") list.mockResolvedValue({ bindings: [] });
    else list.mockRejectedValue(new Error("offline"));
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const control = vi.spyOn(client, "missionTaskControl");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const retry = ui.container.querySelector("[data-option-id=retry_failed_task]")!;
      const effect = document.getElementById(retry.getAttribute("aria-describedby")!)!;
      expect(effect.textContent).toContain(t("missions.decision.effect.retry_failed_task"));
      expect(effect.textContent?.includes("saved-model")).toBe(mode === "조회 성공");
      expect(effect.textContent).not.toContain("previous-run-model");
      expect(effect.textContent).not.toContain("old-model");
      expect(ui.container.querySelector("[data-testid=decision-failed-model]")?.textContent).toContain("previous-run-model");
      if (mode === "조회 실패") {
        expect(retry.hasAttribute("disabled")).toBe(true);
        list.mockResolvedValue({ bindings: [{ ...original, model_id: "saved-model" }] });
        click(effect.querySelector("button"));
        await flushAsync();
      }
      expect(retry.hasAttribute("disabled")).toBe(["연결 삭제", "연결 꺼짐", "자원 오류", "설치 실패", "쓰기 미지원"].includes(mode));
      if (mode === "읽기 전용 계획") expect(effect.textContent).not.toContain(t("missions.compatibility.unsupported"));
      if (mode === "설치 실패" || mode === "쓰기 미지원") {
        const reason = t(mode === "설치 실패" ? "missions.settings.probeFailed" : "missions.compatibility.unsupported");
        expect(effect.textContent).toContain(reason);
        expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-change-model]")?.disabled).toBe(false);
        list.mockResolvedValue({ bindings: [{ ...original, model_id: "check-model" }] });
        act(() => notifyBindingAvailability(client, original.id));
        await flushAsync();
        expect(effect.textContent).not.toContain(reason);
        expect(retry.hasAttribute("disabled")).toBe(false);
      }
      if (mode === "자원 오류") {
        expect(effect.textContent).toContain(t("missions.blocked.resourcePolicy"));
        expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-change-model]")?.disabled).toBe(false);
      }
      if (mode === "연결 꺼짐") {
        expect(effect.querySelector("[data-testid=disabled-connection]")).not.toBeNull();
        expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-change-model]")?.disabled).toBe(false);
      }
      expect(effect.textContent).toContain(mode === "연결 삭제" ? t("missions.detail.retryMissingBinding")
        : "Effort " + t("missions.settings.effortDefault"));
      click(effect.querySelector("[data-testid=retry-model-settings]"));
      expect(useWorkbenchStore.getState()).toMatchObject({
        page: "settings", settingsGroup: "missions", settingsBindingId: original.id,
        settingsBindingOrigin: { missionId: mission.id, taskId: task.id, retryAttempt: task.attempt_count },
      });
      expect(answer).not.toHaveBeenCalled();
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each(["Effort", "credential_ref", "endpoint_ref", "estimate", "memory_max_bytes"] as const)("실패 결정에서 재시도 직전 설정이 바뀌면 새 선택을 기다린다 · %s", async field => {
    const client = installMockClient();
    const mission = fakeMission();
    const binding = { ...compatibleBinding(), model_id: "builder-model", effort: "medium" };
    mission.policy.allowed_binding_ids = [binding.id];
    const task = fakeTask(mission.id, "failed", { binding_id: binding.id });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "MODEL_UNAVAILABLE", binding_snapshot: binding });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const retry = ui.container.querySelector<HTMLButtonElement>("[data-option-id=retry_failed_task]")!;
      const description = document.getElementById(retry.getAttribute("aria-describedby")!)!;
      expect(description.textContent).toContain("Effort medium");
      const ref = crypto.randomUUID();
      const edit = field === "Effort" ? { effort: null }
        : field === "estimate" ? { estimated_run_cost_usd_micros: "2000000" }
        : field === "memory_max_bytes" ? { resource_policy: { ...binding.resource_policy, memory_max_bytes: "4294967296" } }
        : field === "credential_ref" ? { credential_ref: "keyring:" + ref } : { endpoint_ref: ref };
      list.mockResolvedValue({ bindings: [{ ...binding, ...edit, revision: "3" }] });
      click(retry);
      await flushAsync();
      expect(answer).not.toHaveBeenCalled();
      expect(ui.container.textContent).toContain(t("missions.detail.retryModelChanged"));
      expect(ui.container.innerHTML).not.toContain(ref);
      expect(description.textContent).toContain("Effort " + (field === "Effort" ? t("missions.settings.effortDefault") : "medium"));
      if (field === "estimate") {
        expect(description.textContent).toContain(t("missions.detail.retryEstimate", { amount: "2.000000" }));
        expect(description.textContent).not.toContain(t("missions.detail.retryMissingEstimate"));
      }
      if (field === "credential_ref") expect(description.textContent).toContain(t("missions.detail.credentialChanged"));
      if (field === "endpoint_ref") expect(description.textContent).toContain(t("missions.detail.endpointChanged"));
      if (field === "memory_max_bytes") {
        expect(description.textContent).toContain(t("caps.limit.memory_max_bytes") + " " + t("policy.unsetPlaceholder") + " → 4 GiB");
      }
      expect(ui.container.querySelector("[data-testid=decision-failed-model]")?.textContent).toContain("Effort medium");
      click(retry);
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer.mock.calls[0][0]).toMatchObject({ option_id: "retry_failed_task", expected_binding_revision: "3" });
    } finally { ui.unmount(); client.dispose(); }
  });

  // CLI가 스스로 업데이트되면 데몬은 설치를 다시 확인할 때까지 실행을 거절한다. 확인 없는 재시도는 시도 횟수만 쓴다.
  it.each([
    ["verified", "claude"], ["verified", "codex"], ["timed_out", "claude"], ["다른 실패", "claude"],
  ] as const)("실행 전 호환성 확인에서 막힌 실패는 설치를 확인한 뒤에만 재시도한다 · %s · %s", async (outcome, runtime) => {
    const client = installMockClient();
    const mission = fakeMission();
    const old = { ...compatibleBinding(), revision: "2", runtime_version: "1.0.0", ...(runtime === "claude"
      ? { runtime, provider_id: "anthropic", model_id: "opus" }
      : { runtime, provider_id: "openai", model_id: "builder", auth_route: "subscription" as const }) };
    const updated = { ...old, revision: "3", runtime_version: "1.0.1" };
    mission.policy.allowed_binding_ids = [old.id];
    const task = fakeTask(mission.id, "failed", { binding_id: old.id, active_run_id: null });
    const run = fakeRun(mission.id, task, "failed", {
      failure_code: outcome === "다른 실패" ? "PROVIDER_UNAVAILABLE" : "CAPABILITY_UNSUPPORTED", binding_snapshot: old,
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    let stored = old;
    vi.spyOn(client, "bindingList").mockImplementation(async () => ({ bindings: [stored] }));
    const probe = vi.spyOn(client, "bindingProbe").mockImplementation(async () => {
      if (outcome === "timed_out") return { binding: old, models: [], installation: outcome };
      stored = updated;
      return { binding: updated, models: [], installation: "verified" };
    });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const retry = ui.container.querySelector<HTMLButtonElement>("[data-option-id=retry_failed_task]")!;
      expect(retry.textContent).toBe(t(outcome === "다른 실패" ? "missions.decision.retryFailedTask" : "missions.compatibility.recheckRetry"));
      click(retry);
      await flushAsync(8);
      if (outcome === "다른 실패") expect(probe).not.toHaveBeenCalled();
      else expect(probe.mock.calls[0]).toEqual([{ binding_id: old.id }]);
      if (outcome === "timed_out") {
        expect(answer).not.toHaveBeenCalled();
        expect(ui.container.textContent).toContain(t("missions.settings.probeStatus.timed_out"));
        expect(retry.disabled).toBe(false);
      } else {
        expect(answer).toHaveBeenCalledTimes(1);
        expect(answer.mock.calls[0][0]).toMatchObject({ option_id: "retry_failed_task", expected_binding_revision: stored.revision });
      }
    } finally { ui.unmount(); client.dispose(); }
  });

  it("저장된 설치 확인이 실패로 남아 있어도 막힌 실패는 다시 확인하고 재시도할 수 있다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const binding = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic", model_id: "opus" };
    mission.policy.allowed_binding_ids = [binding.id];
    const task = fakeTask(mission.id, "failed", { binding_id: binding.id, active_run_id: null });
    const run = fakeRun(mission.id, task, "failed", { failure_code: "CAPABILITY_UNSUPPORTED", binding_snapshot: binding,
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null } });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    let installed = false;
    vi.spyOn(client, "bindingList").mockImplementation(async () => ({
      bindings: [installed ? binding : { ...binding, runtime_version: null }] }));
    vi.spyOn(client, "bindingProbe").mockImplementation(async () => {
      installed = true;
      return { binding, models: [], installation: "verified" };
    });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-option-id=retry_failed_task]"));
      await flushAsync(8);
      expect(answer).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["모델 변경", "Effort 변경", "Effort 기본값", "인증 변경", "이름만 변경", "선택 직전 재편집"] as const)(
    "실패한 연결을 편집하면 실행 설정이 바뀐 버전만 재시도한다 · %s", async mode => {
      const client = installMockClient();
      const original = { ...compatibleBinding(), model_id: "failed-model", revision: "1", effort: "medium" };
      const edited = { ...original, label: "Edited", revision: "2",
        effort: mode === "Effort 변경" ? "high" : mode === "Effort 기본값" ? null : original.effort,
        model_id: mode === "모델 변경" || mode === "선택 직전 재편집" ? "replacement-model" : original.model_id };
      if (mode === "인증 변경") {
        edited.auth_route = "api_key";
        edited.credential_ref = "keyring:" + crypto.randomUUID();
        edited.endpoint_ref = crypto.randomUUID();
      }
      const mission = fakeMission();
      mission.policy.allowed_binding_ids = [original.id];
      const task = fakeTask(mission.id, "failed", { binding_id: original.id });
      const run = fakeRun(mission.id, task, "failed", {
        failure_code: mode === "인증 변경" ? "AUTH_REQUIRED" : "MODEL_UNAVAILABLE", binding_snapshot: original,
      });
      task.active_run_id = null;
      const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
        options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
      seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
      const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [edited] });
      const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(mutationResult(mission));
      const update = vi.spyOn(client, "missionPolicyUpdate");
      const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector("[data-testid=decision-change-model]"));
        await flushAsync();
        const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
        const choice = [...picker.querySelectorAll("button")].find(b => b.textContent?.includes(edited.model_id));
        if (mode === "이름만 변경") {
          expect(choice).toBeUndefined();
        } else {
          if (mode.startsWith("Effort")) {
            expect(choice?.textContent).toContain("Effort " + (edited.effort ?? t("missions.settings.effortDefault")));
          }
          if (mode === "선택 직전 재편집") list.mockResolvedValueOnce({ bindings: [{ ...original, revision: "3" }] });
          click(choice!);
          if (mode === "인증 변경") {
            const comparison = picker.querySelector("[data-testid=retry-comparison]")!;
            expect(comparison.textContent).toContain(t("missions.settings.auth.subscription"));
            expect(comparison.textContent).toContain(t("missions.settings.auth.api_key"));
            expect(comparison.textContent).toContain(t("missions.detail.credentialChanged"));
            expect(comparison.textContent).toContain(t("missions.detail.endpointChanged"));
            expect(picker.innerHTML).not.toContain(edited.credential_ref);
            expect(picker.innerHTML).not.toContain(edited.endpoint_ref);
            expect(control).not.toHaveBeenCalled();
          }
          click(picker.querySelector("[data-testid=confirm-model-retry]"));
          await flushAsync();
          if (mode === "선택 직전 재편집") {
            expect(picker.textContent).toContain(t("missions.detail.bindingChanged"));
          } else {
            expect(control).toHaveBeenCalledWith(expect.objectContaining({
              action: "retry", task_id: task.id, binding_id: original.id, expected_binding_revision: "2",
            }));
          }
        }
        expect(control).toHaveBeenCalledTimes(mode === "이름만 변경" || mode === "선택 직전 재편집" ? 0 : 1);
        expect(update).not.toHaveBeenCalled();
      } finally { ui.unmount(); client.dispose(); }
    },
  );

  it.each(["MODEL_UNAVAILABLE", "CAPABILITY_UNSUPPORTED", "PROVIDER_RATE_LIMITED"] as const)("%s 실패 결정에서 모델을 바꾼 뒤 확인한 경우에만 다시 시도한다", async (code) => {
    const client = installMockClient();
    const binding = { ...compatibleBinding(), label: "Fallback", model_id: "fallback-model" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    const task = fakeTask(mission.id, "failed");
    const reset = Date.UTC(2026, 8, 17, 9, 0);
    const run = fakeRun(mission.id, task, "failed", { failure_code: code,
      rate_limit: code === "PROVIDER_RATE_LIMITED" ? { observed_at_unix_ms: "1", resets_at_unix_ms: String(reset) } : null });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Host retry" }, { id: "stop_failed_mission", label: "Host stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      const resetLine = handle.container.querySelector("[data-testid=decision-rate-limit-reset]");
      if (code === "PROVIDER_RATE_LIMITED") expect(resetLine?.textContent).toContain(new Date(reset).toLocaleString("ko"));
      else expect(resetLine).toBeNull();
      click(handle.container.querySelector("[data-testid=decision-change-model]")!);
      await flushAsync();
      const pick = [...handle.container.querySelectorAll<HTMLButtonElement>("[data-testid=reassign-picker] button")].find((b) => b.textContent?.includes("Fallback"))!;
      expect(pick.title).toBe(t("missions.detail.reassignRetryTitle", { model: binding.model_id }));
      pick.focus();
      click(pick);
      click(handle.container.querySelector("[data-testid=confirm-model-retry]"));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0]).toMatchObject({ task_id: task.id, action: "retry", binding_id: binding.id, expected_revision: mission.revision });
      expect(handle.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
      expect(document.activeElement).toBe(handle.container.querySelector("[data-testid=decision-question]"));
    } finally {
      handle.unmount();
    }
  });

  it("모델 재시도 응답 전에 실패 결정을 다시 열어도 일반·모델 재시도를 중복 전송하지 않는다", async () => {
    const client = installMockClient();
    const binding = compatibleBinding();
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "failed", { failure_code: "MODEL_UNAVAILABLE" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
    let finish!: () => void;
    const control = vi.spyOn(client, "missionTaskControl").mockImplementationOnce(() =>
      new Promise(resolve => { finish = () => resolve(mutationResult(mission)); }));
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const panel = <DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />;
    const ui = renderUi(panel);
    const change = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-change-model]")!;
    const retry = () => ui.container.querySelector<HTMLButtonElement>("[data-option-id=retry_failed_task]")!;
    try {
      await flushAsync();
      click(change());
      await flushAsync();
      click(ui.container.querySelector("[data-testid=reassign-picker] button"));
      click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      ui.rerender(<div />);
      ui.rerender(panel);
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.detail.retryPending"));
      expect(change().disabled).toBe(true);
      expect(retry().disabled).toBe(true);
      click(change());
      click(retry());
      expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
      expect(answer).not.toHaveBeenCalled();
      expect(control).toHaveBeenCalledTimes(1);
      await act(async () => finish());
      await flushAsync();
      expect(ui.container.textContent).not.toContain(t("missions.detail.retryPending"));
      expect(change().disabled).toBe(false);
      expect(retry().disabled).toBe(false);
    } finally { ui.unmount(); client.dispose(); }
  });

  it("실패 결정 동기화가 모델 재시도 응답보다 먼저 선택기를 닫아도 복귀 초점을 한 번 전달한다", async () => {
    const client = installMockClient();
    const binding = compatibleBinding();
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "failed", { failure_code: "MODEL_UNAVAILABLE" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Retry" }, { id: "stop_failed_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
    let finish!: () => void;
    const control = vi.spyOn(client, "missionTaskControl").mockImplementationOnce(() =>
      new Promise(resolve => { finish = () => resolve(mutationResult(mission)); }));
    const onAnsweredFocus = vi.fn();
    const panel = (item: typeof decision) => <DecisionPanel mission={mission} decision={item}
      currentDecisionId={null} onJumpToCurrent={vi.fn()} onAnsweredFocus={onAnsweredFocus} />;
    const ui = renderUi(panel(decision));
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=decision-change-model]"));
      await flushAsync();
      click(ui.container.querySelector("[data-testid=reassign-picker] button"));
      click(ui.container.querySelector("[data-testid=confirm-model-retry]"));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      const obsolete = { ...decision, state: "obsolete" as const };
      act(() => seedStore({ decisions: [obsolete] }));
      ui.rerender(panel(obsolete));
      expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
      expect(onAnsweredFocus).toHaveBeenCalledTimes(1);
      await act(async () => finish());
      await flushAsync();
      expect(onAnsweredFocus).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  });

  it("모델 선택기를 취소하면 연 단추로 초점을 돌려준다 — 선택기가 사라지며 초점이 문서 맨 앞으로 빠졌다", async () => {
    const client = installMockClient();
    const binding = { ...compatibleBinding(), label: "Fallback", model_id: "fallback-model" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [binding.id];
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "failed", { failure_code: "MODEL_UNAVAILABLE" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Host retry" }, { id: "stop_failed_mission", label: "Host stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
    const control = vi.spyOn(client, "missionTaskControl");
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      const opener = handle.container.querySelector<HTMLButtonElement>("[data-testid=decision-change-model]")!;
      opener.focus();
      click(opener);
      await flushAsync();
      const picker = handle.container.querySelector("[data-testid=reassign-picker]")!;
      const cancel = [...picker.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === t("missions.common.cancel"))!;
      cancel.focus();
      click(cancel);
      expect(handle.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
      expect(document.activeElement).toBe(opener);
      expect(control).not.toHaveBeenCalled();
    } finally {
      handle.unmount();
    }
  });

  it("이전 활성 시간 한도 결정에 무관한 정책 변경을 제안하지 않는다", async () => {
    const client = installMockClient();
    const question = await uploadMockText(client, "The mission execution budget (active_time_limit) is exhausted.");
    const mission = fakeMission({ active_time_ms: "3600000" });
    mission.policy.active_time_limit_ms = "3600000";
    const task = fakeTask(mission.id, "blocked", { blocked_code: "active_time_limit" });
    const decision = fakeDecision(mission.id, { kind: "budget", blocking: true, question_ref: question, affected_task_ids: [task.id],
      options: [{ id: "stop_mission", label: "Stop mission" }] });
    seedStore({ missions: [mission], tasks: [task], decisions: [decision] });
    const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(mutationResult(mission));
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      expect(handle.container.querySelector("[data-testid=decision-question]")?.textContent).toBe(t("missions.decision.situation.activeTimeLimit"));
      expect(handle.container.querySelector("[data-testid=decision-original]")?.textContent).toContain("(active_time_limit)");
      expect(handle.container.querySelector("[data-testid=policy-limits-editor]")).toBeNull();
      expect(handle.container.querySelector("[data-testid=decision-adjust-limits]")).toBeNull();
      expect(update).not.toHaveBeenCalled();
      expect(answer).not.toHaveBeenCalled();
    } finally {
      handle.unmount();
    }
  });

  it("이전 자동 시작 제한은 한도 변경 없이 복구하며 중단 선택지는 유지한다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "blocked", { blocked_code: "automatic_start_limit" });
    const decision = fakeDecision(mission.id, { kind: "budget", affected_task_ids: [task.id],
      options: [{ id: "adjust_limits", label: "Adjust" }, { id: "stop_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], decisions: [decision] });
    const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue(mutationResult(mission));
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockResolvedValue(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      expect(handle.container.querySelector("[data-testid=decision-adjust-limits]")).toBeNull();
      expect(handle.container.querySelector("[data-option-id=adjust_limits]")).toBeNull();
      expect(handle.container.querySelector("[data-option-id=stop_mission]")).not.toBeNull();
      expect(update).not.toHaveBeenCalled();
      expect(answer).not.toHaveBeenCalled();
    } finally {
      handle.unmount();
    }
  });
});

describe("DecisionPanel 전송 오류", () => {
  it.each(["계획 변경", "검토 대상 변경", "승인 실행 교체", "본문 교체", "선택지 삭제", "미션 종료", "다른 변경"] as const)(
    "충돌 복구 후 검토한 요청이 그대로일 때만 재전송한다 · %s", async mode => {
      const client = installMockClient();
      const mission = fakeMission({ candidate_id: "original" });
      const task = fakeTask(mission.id, "awaiting_input", { active_run_id: "run-1" });
      const approval = mode === "승인 실행 교체";
      const option = approval ? "accept" : "apply";
      const decision = fakeDecision(mission.id, {
        kind: approval ? "approval" : "plan", candidate_id: mission.candidate_id,
        affected_task_ids: [task.id], requesting_run_id: task.active_run_id,
        question_ref: await uploadMockText(client, "Review this request"),
        options: [{ id: option, label: option }],
      });
      seedStore({ missions: [mission], tasks: [task], decisions: [decision] });
      const originalSync = useMissionStore.getState().syncMission;
      useMissionStore.setState({ syncMission: async () => {
        seedStore({
          missions: [{ ...mission, revision: "8", state: mode === "미션 종료" ? "cancelled" : mission.state,
            plan_revision: mode === "계획 변경" ? mission.plan_revision + 1 : mission.plan_revision,
            candidate_id: mode === "검토 대상 변경" ? "replacement" : mission.candidate_id }],
          tasks: mode === "승인 실행 교체" ? [{ ...task, active_run_id: "run-2" }] : [task],
          decisions: [{ ...decision,
            options: mode === "선택지 삭제" ? [] : decision.options,
            question_ref: mode === "본문 교체" ? { ...decision.question_ref, id: "replacement" } : decision.question_ref }],
        });
      } });
      const answer = vi.spyOn(client, "missionDecisionAnswer")
        .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved", false, { current_revision: "8" }))
        .mockResolvedValue(mutationResult(mission));
      const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector("[data-testid=decision-option]"));
        await flushAsync();
        expect(answer.mock.calls.map(([params]) => params.expected_revision))
          .toEqual(mode === "다른 변경" ? ["5", "8"] : ["5"]);
        if (mode !== "다른 변경") {
          expect(ui.container.querySelector("[data-testid=mission-error]")?.textContent).toContain(t("missions.error.stale"));
        }
      } finally {
        ui.unmount();
        useMissionStore.setState({ syncMission: originalSync });
        client.dispose();
      }
    },
  );

  it("자유 답변 업로드 중 같은 연결에서 실행이 교체되면 제출하지 않고 초안을 유지한다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "awaiting_input", { binding_id: "same", active_run_id: "run-1" });
    const decision = fakeDecision(mission.id, {
      question_ref: await uploadMockText(client, "대상 환경은?"), options: [],
      affected_task_ids: [task.id], requesting_run_id: task.active_run_id,
    });
    seedStore({ missions: [mission], tasks: [task], decisions: [decision] });
    const { ref, begin } = stubUpload(client);
    vi.mocked(client.artifactCommit).mockImplementationOnce(async () => {
      seedStore({ tasks: [{ ...task, active_run_id: "run-2" }] });
      return ref;
    });
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      const input = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
      setValue(input, "staging");
      click(ui.container.querySelector("[data-testid=decision-text-send]"));
      await flushAsync();
      expect(begin).toHaveBeenCalledTimes(1);
      expect(answer).not.toHaveBeenCalled();
      expect(ui.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")?.value).toBe("staging");
      expect(ui.container.querySelector("[data-testid=mission-error]")?.textContent).toContain(t("missions.error.stale"));
      const send = ui.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
      expect(send.disabled).toBe(true);
      expect(ui.container.textContent).toContain(t("missions.decision.checkDraft"));
      pressKey(input, "Enter", { ctrlKey: true });
      await flushAsync();
      expect(begin).toHaveBeenCalledTimes(1);
      expect(answer).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it.each(["질문", "선택지", "대상 작업", "실행", "실행 종료", "시도", "무관한 변경"] as const)(
    "일반 질문 답변 충돌 후 같은 연결이어도 검토한 내용과 실행을 다시 확인한다 · %s", async mode => {
      const client = installMockClient();
      const mission = fakeMission({ revision: "5" });
      const task = fakeTask(mission.id, "awaiting_input", { binding_id: "same", active_run_id: "run-1" });
      const run = fakeRun(mission.id, task, "awaiting_input");
      const decision = fakeDecision(mission.id, {
        question_ref: await uploadMockText(client, "어떤 API를 유지할까요?"),
        affected_task_ids: [task.id], requesting_run_id: task.active_run_id,
      });
      seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
      const originalSync = useMissionStore.getState().syncMission;
      useMissionStore.setState({ syncMission: async () => {
        seedStore({
          missions: [{ ...mission, revision: "8" }],
          runs: [mode === "실행 종료" ? { ...run, state: "failed" } : run],
          tasks: [{ ...task, active_run_id: mode === "실행" ? "replacement" : task.active_run_id,
            attempt_count: mode === "시도" ? task.attempt_count + 1 : task.attempt_count }],
          decisions: [{ ...decision,
            question_ref: mode === "질문" ? { ...decision.question_ref, id: "new" } : decision.question_ref,
            options: mode === "선택지" ? [{ id: "keep", label: "새 API만 유지" }] : decision.options,
            affected_task_ids: mode === "대상 작업" ? ["other"] : decision.affected_task_ids }],
        });
      } });
      const answer = vi.spyOn(client, "missionDecisionAnswer")
        .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved", false, { current_revision: "8" }))
        .mockResolvedValue(mutationResult(mission));
      const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector("[data-option-id=keep]"));
        await flushAsync();
        expect(answer.mock.calls.map(([params]) => params.expected_revision))
          .toEqual(mode === "무관한 변경" ? ["5", "8"] : ["5"]);
        if (mode !== "무관한 변경") {
          expect(ui.container.querySelector("[data-testid=mission-error]")?.textContent).toContain(t("missions.error.stale"));
        }
      } finally {
        ui.unmount();
        useMissionStore.setState({ syncMission: originalSync });
        client.dispose();
      }
    },
  );

  it("종료 확인 후 Git 경로 충돌이 발생하면 해결 후 재시도를 안내하고 중단은 허용한다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended" });
    const run = fakeRun(mission.id, task, "unknown");
    task.active_run_id = null;
    run.reconciliation_ref = run.context_ref;
    const decision = fakeDecision(mission.id, {
      kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "retry_reconciled_task", label: "Retry" }, { id: "stop_reconciled_mission", label: "Stop" }],
    });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const answer = vi.spyOn(client, "missionDecisionAnswer").mockRejectedValue(
      new RpcClientError("INVALID_STATE", "blocked", false, { reason_code: "git_worktrees_directory_collision" }),
    );
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      const retry = () => ui.container.querySelector<HTMLButtonElement>("[data-option-id=retry_reconciled_task]")!;
      expect(retry().textContent).toBe(t("missions.recovery.retry"));
      click(retry());
      await flushAsync();
      expect(answer).toHaveBeenCalledTimes(1);
      expect(ui.container.textContent).toContain(t("missions.error.reason.gitWorktreesCollision"));
      expect(retry().textContent).toBe(t("missions.detail.actionRetryAfterMove"));
      expect(retry().disabled).toBe(false);
      expect(ui.container.querySelector<HTMLButtonElement>("[data-option-id=stop_reconciled_mission]")?.disabled).toBe(false);
    } finally { ui.unmount(); client.dispose(); }
  });

  it("복구 재시도 연결이 꺼져 있으면 중단은 허용하고 해당 연결 설정으로 안내한다", async () => {
    const previous = useWorkbenchStore.getState();
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const binding = { ...compatibleBinding(), enabled: false };
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended", binding_id: binding.id });
    const run = fakeRun(mission.id, task, "unknown");
    task.active_run_id = null;
    run.reconciliation_ref = run.context_ref;
    const decision = fakeDecision(mission.id, {
      kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "retry_reconciled_task", label: "Retry" }, { id: "stop_reconciled_mission", label: "Stop" }],
    });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      expect(ui.container.querySelector<HTMLButtonElement>("[data-option-id=retry_reconciled_task]")?.disabled).toBe(true);
      expect(ui.container.querySelector<HTMLButtonElement>("[data-option-id=stop_reconciled_mission]")?.disabled).toBe(false);
      click(ui.container.querySelector("[data-testid=disabled-connection] button"));
      expect(useWorkbenchStore.getState().settingsBindingId).toBe(binding.id);
      expect(useWorkbenchStore.getState().settingsBindingOrigin).toEqual({ missionId: mission.id, taskId: task.id });
      expect(answer).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each(["배정 변경", "모델 변경", "종료 증거 변경", "새 실행 시작", "결정 교체", "다른 변경"])(
    "복구 재시도 충돌 후 검토한 실행과 배정이 유지된 경우에만 다시 전송한다 · %s", async mode => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const mission = fakeMission({ revision: "5" });
      const binding = { ...compatibleBinding(), revision: "3", model_id: "reviewed-model" };
      mission.policy.allowed_binding_ids = [binding.id];
      const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
      const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended", binding_id: binding.id });
      const run = fakeRun(mission.id, task, "unknown");
      task.active_run_id = null;
      run.reconciliation_ref = run.context_ref;
      const decision = fakeDecision(mission.id, {
        kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
        options: [{ id: "retry_reconciled_task", label: "Retry" }, { id: "stop_reconciled_mission", label: "Stop" }],
      });
      seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
      const { syncMission } = useMissionStore.getState();
      useMissionStore.setState({ syncMission: async () => {
        if (mode === "모델 변경") {
          list.mockResolvedValue({ bindings: [{ ...binding, revision: "4", model_id: "replacement-model" }] });
        }
        seedStore({
          missions: [{ ...mission, revision: "8" }],
          tasks: [{ ...task, binding_id: mode === "배정 변경" ? "replacement" : task.binding_id,
            active_run_id: mode === "새 실행 시작" ? "new-run" : null }],
          runs: [{ ...run, reconciliation_ref: mode === "종료 증거 변경" ? { ...run.context_ref, id: "new-proof" } : run.context_ref }],
          decisions: [{ ...decision, requesting_run_id: mode === "결정 교체" ? "other-run" : run.id }],
        });
      } });
      const answer = vi.spyOn(client, "missionDecisionAnswer")
        .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved", false, { current_revision: "8" }))
        .mockResolvedValue(mutationResult(mission));
      const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
      try {
        await flushAsync();
        expect(ui.container.querySelector("[data-testid=retry-model-settings]")?.textContent).toContain(binding.model_id);
        click(ui.container.querySelector("[data-option-id=retry_reconciled_task]"));
        await flushAsync();
        expect(answer.mock.calls[0][0].expected_binding_revision).toBe("3");
        expect(answer.mock.calls.map(([params]) => params.expected_revision))
          .toEqual(mode === "다른 변경" ? ["5", "8"] : ["5"]);
        if (mode === "모델 변경") {
          expect(ui.container.textContent).toContain(t("missions.detail.retryModelChanged"));
          expect(ui.container.querySelector("[data-testid=retry-model-settings]")?.textContent).toContain("replacement-model");
          click(ui.container.querySelector("[data-option-id=retry_reconciled_task]"));
          await flushAsync();
          expect(answer.mock.calls[1][0]).toMatchObject({ expected_revision: "8", expected_binding_revision: "4" });
        } else if (mode !== "다른 변경") {
          expect(ui.container.querySelector("[data-testid=mission-error]")?.textContent).toContain(t("missions.error.stale"));
        }
      } finally {
        ui.unmount();
        useMissionStore.setState({ syncMission });
        client.dispose();
      }
    },
  );

  it("REVISION_CONFLICT면 재동기화 후 최신 revision과 새 request_id로 한 번 더 답한다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ revision: "5" });
    const decision = fakeDecision(mission.id, { question_ref: await uploadMockText(client, "기존 API를 유지할까요?") });
    seedStore({ missions: [mission], decisions: [decision] });
    const { sync, restore } = stubSync(mission, "8");
    const answer = vi.spyOn(client, "missionDecisionAnswer")
      .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved", false, { current_revision: "8" }))
      .mockResolvedValueOnce(mutationResult(mission));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      click(handle.container.querySelector("[data-testid=decision-option]")!);
      await flushAsync();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(answer.mock.calls.map((call) => call[0].expected_revision)).toEqual(["5", "8"]);
      expect(answer.mock.calls[0][0].request_id).not.toBe(answer.mock.calls[1][0].request_id);
      expect(handle.container.querySelector("[role=alert]")).toBeNull();
    } finally {
      handle.unmount();
      restore();
    }
  });

  it("선택지 전송 실패 후 질문이 교체되면 이전 오류와 재시도 대신 현재 질문 링크를 보여 준다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { question_ref: await uploadMockText(client, "기존 API를 유지할까요?") });
    seedStore({ missions: [mission], decisions: [decision] });
    vi.spyOn(client, "missionDecisionAnswer").mockRejectedValue(new RpcClientError("INTERNAL", "socket closed"));
    const jump = vi.fn();
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={jump} />);
    try {
      await flushAsync();
      click(handle.container.querySelector("[data-option-id=keep]")!);
      await flushAsync();
      const retry = () => handle.container.querySelector("[data-action=retry]");
      expect(retry()).not.toBeNull();
      handle.rerender(<DecisionPanel mission={mission} decision={{ ...decision, state: "obsolete" }} currentDecisionId="current-1" onJumpToCurrent={jump} />);
      expect(retry()).toBeNull();
      expect(handle.container.querySelector("[role=alert]")).toBeNull();
      click(handle.container.querySelector(".mission-decision-obsolete button")!);
      expect(jump).toHaveBeenCalledOnce();
    } finally {
      handle.unmount();
    }
  });

  it("답변 오류는 원인 문장·행동 버튼·자세히(원문)를 한 번만 알린다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, { question_ref: await uploadMockText(client, "기존 API를 유지할까요?") });
    seedStore({ missions: [mission], decisions: [decision] });
    const { sync, restore } = stubSync(mission, "6");
    vi.spyOn(client, "missionDecisionAnswer").mockRejectedValue(new RpcClientError("STALE_DECISION", "decision moved on"));
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      click(handle.container.querySelector("[data-testid=decision-option]")!);
      await flushAsync();
      const alerts = handle.container.querySelectorAll("[role=alert]");
      expect(alerts).toHaveLength(1);
      const message = alerts[0].querySelector("[data-testid=mission-error-message]")!.textContent;
      expect(message).toBe(t("missions.error.code.staleDecision"));
      expect(message).not.toContain("STALE_DECISION");
      expect(alerts[0].querySelector("details")?.textContent).toContain("STALE_DECISION: decision moved on");
      const action = alerts[0].querySelector("[data-testid=mission-error-action]")!;
      expect(action.textContent).toBe(t("missions.error.action.resync"));
      click(action);
      expect(sync).toHaveBeenCalledWith(mission.id);
    } finally {
      handle.unmount();
      restore();
    }
  });
});
