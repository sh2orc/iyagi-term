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
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useMissionStore } from "./store";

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
    const decision = fakeDecision(created.mission_id, { question_ref: questionRef });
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
    client.bindingList = vi.fn(async () => ({ bindings: [next] }));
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

  it.each(["지시 포함", "지시 없이", "결정 종료", "배정 교체", "업로드 중 교체", "재동기화 중 교체", "이전 연결만 허용"])(
    "진행 불가를 보고한 연결을 제외하고 선택한 모델로만 재시도한다 · %s", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const previous = { ...compatibleBinding(), runtime: "claude" as const, model_id: "opus" };
    const binding = { ...compatibleBinding(), label: "Other", model_id: "other-model" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = mode === "이전 연결만 허용" ? [previous.id] : [previous.id, binding.id];
    const task = fakeTask(mission.id, "blocked", { binding_id: previous.id, blocked_code: "provider_blocked:unsupported_tool" });
    const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: previous, observed_model: "opus-observed" });
    task.active_run_id = null;
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
      options: [{ id: "change_model", label: "Change" }, { id: "retry_with_instruction", label: "Retry" }, { id: "stop_mission", label: "Stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    client.bindingList = vi.fn(async () => ({ bindings: [previous, binding] }));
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
      if (mode === "이전 연결만 허용") {
        expect(picker.textContent).toContain(t("missions.decision.blocked.noAlternative"));
        click(picker.querySelector("button"));
        expect(field.readOnly).toBe(false);
        expect(control).not.toHaveBeenCalled();
        return;
      }
      const pick = [...handle.container.querySelectorAll<HTMLButtonElement>("[data-testid=reassign-picker] button")].find((b) => b.textContent?.includes("Other"))!;
      expect(pick.title).toBe(t("missions.decision.blocked.pickModel"));
      if (mode === "결정 종료") act(() => seedStore({ decisions: [{ ...decision, state: "obsolete" }] }));
      click(pick);
      await flushAsync();
      if (mode !== "지시 포함" && mode !== "지시 없이") {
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
  it.each([false, true])("실패 결정은 실행 결과의 첫 줄과 인증 안내·설정 열기를 보여 준다 (API 키 %s)", async apiKey => {
    const client = installMockClient();
    const result = await uploadMockText(client, "\n401 Unauthorized: session expired\n    at provider.call\n");
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed", { title: "배포 준비" });
    const run = fakeRun(mission.id, task, "failed", {
      failure_code: "AUTH_REQUIRED", result_ref: result,
      binding_snapshot: apiKey ? { ...compatibleBinding(), auth_route: "api_key" } : null,
    });
    const decision = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [task.id], requesting_run_id: run.id,
      options: [{ id: "retry_failed_task", label: "Host retry" }, { id: "stop_failed_mission", label: "Host stop" }] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
    const handle = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => undefined} />);
    try {
      await flushAsync();
      expect(handle.container.querySelector("[data-testid=decision-failure-message]")?.textContent)
        .toBe(t("missions.decision.failure.message", { line: "401 Unauthorized: session expired" }));
      expect(handle.container.textContent).not.toContain("provider.call");
      expect(handle.container.querySelector("[data-testid=decision-change-model]")).toBeNull();
      expect(handle.container.querySelector("[data-testid=decision-login-text]")).toBeNull();
      click(handle.container.querySelector("[data-testid=decision-login-help]")!);
      const hint = handle.container.querySelector("[data-testid=decision-login-text]")?.textContent;
      expect(hint).toContain(apiKey ? "API 키" : "인증 방식");
      expect(hint).not.toMatch(/codex login|\/login/);
      click(handle.container.querySelector("[data-testid=decision-open-settings]")!);
      expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "missions" });
    } finally {
      handle.unmount();
      useWorkbenchStore.setState({ page: "terminal", settingsGroup: null });
    }
  });

  it.each(["재시도", "결정 종료", "실행 교체"] as const)("Claude 인증 실패에서 Codex로 재시도할 때 원래 실패를 확인한다 · %s", async mode => {
    const client = installMockClient();
    const claude = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic", model_id: "opus" };
    const codex = { ...compatibleBinding(), model_id: "next-codex" };
    const mission = fakeMission();
    mission.policy.allowed_binding_ids = [claude.id, codex.id];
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
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue(mutationResult(mission));
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={vi.fn()} />);
    try {
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=decision-failed-model]")?.textContent).toMatch(/Claude.*opus-observed/);
      click(ui.container.querySelector("[data-testid=decision-login-help]"));
      expect(ui.container.querySelector("[data-testid=decision-login-text]")?.textContent).toContain("/login");
      click(ui.container.querySelector("[data-testid=decision-change-model]"));
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=decision-login-text]")).toBeNull();
      expect(ui.container.querySelector<HTMLButtonElement>("[data-option-id=retry_failed_task]")?.disabled).toBe(true);
      const picker = ui.container.querySelector("[data-testid=reassign-picker]")!;
      expect(picker.textContent).not.toContain("opus");
      const pick = [...picker.querySelectorAll("button")].find(b => b.textContent?.includes("next-codex"))!;
      expect(pick.textContent).toContain("Codex");
      if (mode === "결정 종료") act(() => seedStore({ decisions: [{ ...decision, state: "obsolete" }] }));
      if (mode === "실행 교체") {
        const retry = { ...task, state: "running" as const, attempt_count: task.attempt_count + 1 };
        const replacement = fakeRun(mission.id, retry, "running", { binding_snapshot: codex });
        act(() => seedStore({ tasks: [retry], runs: [replacement] }));
      }
      if (mode === "재시도") {
        click(pick);
        await flushAsync();
        expect(control).toHaveBeenCalledTimes(1);
        expect(control.mock.calls[0][0]).toMatchObject({ task_id: task.id, binding_id: codex.id, action: "retry" });
      } else {
        expect(pick.isConnected).toBe(false);
        expect(control).not.toHaveBeenCalled();
      }
      expect(answer).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["MODEL_UNAVAILABLE", "CAPABILITY_UNSUPPORTED", "PROVIDER_RATE_LIMITED"] as const)("%s 실패 결정 안에서 모델을 바꿔 바로 다시 시도한다", async (code) => {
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
      click(pick);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0]).toMatchObject({ task_id: task.id, action: "retry", binding_id: binding.id, expected_revision: mission.revision });
      expect(handle.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
    } finally {
      handle.unmount();
    }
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
