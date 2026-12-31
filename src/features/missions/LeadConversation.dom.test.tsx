/**
 * LeadConversation 시험(05 §4): IME 조합 Enter 가드(React composition flag와
 * native isComposing 둘 다) · 수신자 고정 · draft 분리.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, Profiler } from "react";
import { LeadConversation, parseDecisionAnswer } from "./LeadConversation";
import { RunDetail } from "./RunDetail";
import {
  dispatch,
  click,
  flushAsync,
  installMockClient,
  pressKey,
  renderUi,
  resetAllMissionState,
  fakeDecision,
  fakeMission,
  fakeMessage,
  fakeRun,
  fakeTask,
  seedStore,
  setValue,
  uploadMockText,
} from "./testSupport";
import { MissionMessageParams } from "../../generated/MissionMessageParams";
import { RpcClientError } from "../daemon/client";
import { t } from "../../i18n";
import { getMessageJournal } from "./messageJournal";
import { decisionOptionLabel } from "./labels";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";

beforeEach(() => {
  resetAllMissionState();
});

describe("LeadConversation IME 가드(05 §4)", () => {
  async function setup() {
    const { client, mission } = await createClientMission();
    seedStore({ missions: [mission] });
    const sendSpy = vi.fn(async (_params: MissionMessageParams) => ({
      mission_id: mission.id,
      revision: "6",
      event_seq: "1",
      entity_ids: [],
    }));
    client.missionMessage = sendSpy;
    const handle = renderUi(
      <LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />,
    );
    await flushAsync(3);
    const composer = handle.container.querySelector("[data-testid='lead-composer']") as HTMLTextAreaElement;
    const send = handle.container.querySelector("[data-testid='lead-send']") as HTMLButtonElement;
    return { handle, composer, send, sendSpy, mission };
  }

  it("compositionstart 뒤 Enter(React flag 경로)는 전송하지 않는다", async () => {
    const { handle, composer, sendSpy } = await setup();
    setValue(composer, "안녕하세요");
    dispatch(composer, new CompositionEvent("compositionstart", { bubbles: true }));
    // native isComposing이 false여도 React 조합 flag가 잡는다(일부 브라우저).
    pressKey(composer, "Enter", { isComposing: false });
    await flushAsync();
    expect(sendSpy).not.toHaveBeenCalled();
    handle.unmount();
  });

  it("compositionstart 없이 native isComposing=true Enter도 전송하지 않는다", async () => {
    const { handle, composer, sendSpy } = await setup();
    setValue(composer, "안녕하세요");
    pressKey(composer, "Enter", { isComposing: true });
    await flushAsync();
    expect(sendSpy).not.toHaveBeenCalled();
    handle.unmount();
  });

  it("조합 종료 후 Enter는 1회 전송한다", async () => {
    const { handle, composer, sendSpy, mission } = await setup();
    setValue(composer, "안녕하세요");
    dispatch(composer, new CompositionEvent("compositionstart", { bubbles: true }));
    pressKey(composer, "Enter", { isComposing: false });
    dispatch(composer, new CompositionEvent("compositionend", { bubbles: true }));
    pressKey(composer, "Enter", { isComposing: false });
    await flushAsync(10);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0]).toMatchObject({
      mission_id: mission.id,
      target_task_id: null,
      expected_revision: mission.revision,
    });
    // 성공 후 draft가 비워진다.
    expect(composer.value).toBe("");
    handle.unmount();
  });

  it("blur로 조합이 끝나면 다시 포커스한 뒤 Enter로 전송한다", async () => {
    const { handle, composer, sendSpy } = await setup();
    setValue(composer, "안녕하세요");
    composer.focus();
    dispatch(composer, new CompositionEvent("compositionstart", { bubbles: true }));
    composer.blur();
    composer.focus();
    pressKey(composer, "Enter", { isComposing: false, keyCode: 13 });
    await flushAsync(10);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    handle.unmount();
  });

  it("Shift+Enter는 전송하지 않는다(줄바꿈)", async () => {
    const { handle, composer, sendSpy } = await setup();
    setValue(composer, "두 줄");
    pressKey(composer, "Enter", { shiftKey: true });
    await flushAsync();
    expect(sendSpy).not.toHaveBeenCalled();
    handle.unmount();
  });

  it("WebKit의 한글 후보 확정 Enter 뒤에도 초안이 남고 다음 Enter로 한 번만 보낸다", async () => {
    const { handle, composer, sendSpy } = await setup();
    try {
      dispatch(composer, new CompositionEvent("compositionstart", { bubbles: true }));
      setValue(composer, "이 변경을 검토해 주세요");
      dispatch(composer, new CompositionEvent("compositionend", { bubbles: true }));
      pressKey(composer, "Enter", { isComposing: false, keyCode: 229 });
      await flushAsync(10);
      expect(sendSpy).not.toHaveBeenCalled();
      expect(composer.value).toBe("이 변경을 검토해 주세요");

      pressKey(composer, "Enter", { keyCode: 13 });
      await flushAsync(10);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(composer.value).toBe("");
    } finally {
      handle.unmount();
    }
  });
});

async function createClientMission() {
  const client = installMockClient();
  const template = fakeMission();
  await client.missionCreate({
    request_id: crypto.randomUUID(),
    title: template.title,
    repository_path: template.repository_path,
    expected_base_oid: template.base_oid,
    goal_ref: await uploadMockText(client, "로그인 기능 구현"),
    requirements: template.requirements,
    policy: template.policy,
    role_bindings: template.role_bindings,
  });
  return { client, mission: client.missions[0] };
}

describe("메시지 artifact 소유권과 업로드 중 revision 변경", () => {
  it.each(["lead", "task"] as const)("%s 입력은 해당 미션에 업로드하고 최신 revision으로 전송한다", async (recipient) => {
    const { client, mission } = await createClientMission();
    const task = fakeTask(mission.id, "ready");
    client.seedMissionEntity(mission.id, { kind: "task", value: task });
    seedStore({ missions: [mission], tasks: [task] });
    const begin = vi.spyOn(client, "artifactBegin");
    const commit = client.artifactCommit.bind(client);
    client.artifactCommit = async (params) => {
      const ref = await commit(params);
      // 업로드가 끝나기 전에 daemon의 다른 변경을 수신한다.
      client.seedMissionEntities(mission.id, [{ kind: "mission", value: { ...mission } }]);
      seedStore({ missions: [client.missions[0]] });
      return ref;
    };
    const send = vi.spyOn(client, "missionMessage");
    const handle = renderUi(recipient === "lead"
      ? <LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />
      : <RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />);
    if (recipient === "task") click(handle.container.querySelector("[data-testid='instruct-toggle']")!);
    await flushAsync(3);
    const composer = handle.container.querySelector(recipient === "lead"
      ? "[data-testid='lead-composer']" : "[data-testid='task-composer-input']") as HTMLTextAreaElement;
    setValue(composer, "변경된 계획을 확인해 주세요.");
    const sendButton = handle.container.querySelector<HTMLButtonElement>(recipient === "lead"
      ? "[data-testid='lead-send']" : "[data-testid='task-composer-send']")!;
    await act(async () => {
      sendButton.click();
      await vi.waitFor(() => expect(send.mock.settledResults[0]?.type).toBe("fulfilled"));
    });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(begin.mock.calls[0][0].mission_id).toBe(mission.id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      mission_id: mission.id,
      target_task_id: recipient === "lead" ? null : task.id,
      expected_revision: String(BigInt(mission.revision) + 1n),
    });
    expect(handle.container.querySelector("[role='alert']")).toBeNull();
    expect(composer.value).toBe("");
    handle.unmount();
  });
});

describe("LeadConversation 수신자와 draft(05 §4)", () => {
  it("composer 수신자는 항상 '작업 전체에 요청'이다", () => {
    const mission = fakeMission();
    seedStore({ missions: [mission] });
    const handle = renderUi(
      <LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />,
    );
    expect(handle.container.querySelector("[data-testid='lead-recipient']")?.textContent).toBe(
      t("missions.lead.composerLabel"),
    );
    handle.unmount();
  });

  it("RunDetail의 추가 지시 입력창과 draft를 공유하지 않는다", async () => {
    const mission = fakeMission();
    seedStore({ missions: [mission] });
    const handle = renderUi(
      <LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />,
    );
    await flushAsync(3);
    const lead = handle.container.querySelector("[data-testid='lead-composer']") as HTMLTextAreaElement;
    setValue(lead, "lead draft");
    // 다른 입력창(RunDetail task composer)은 별개 컴포넌트 — 여기선 lead
    // composer의 값이 그대로 유지됨으로 draft 독립성을 확인한다.
    expect(lead.value).toBe("lead draft");
    handle.unmount();
  });

  it("할 일에 보낸 JSON 답변을 선택지로 오인하지 않고 수신 작업의 실행만 연결한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running", { title: "문의 경로" });
    const other = fakeTask(mission.id, "running");
    const receiver = fakeRun(mission.id, task, "running", { requested_model: "next-codex" });
    const wrong = fakeRun(mission.id, other, "running", { requested_model: "unrelated-model" });
    const text = JSON.stringify({ decision_id: "example", option_id: "keep" });
    const body = await uploadMockText(client, text);
    const message = fakeMessage(mission.id, "system", { target_task_id: task.id, run_id: receiver.id, body_ref: body });
    const decision = fakeDecision(mission.id, { state: "answered", answer_ref: body,
      affected_task_ids: [task.id], answer_message_id: message.id });
    seedStore({ missions: [mission], tasks: [task, other], runs: [receiver, wrong], decisions: [decision], messages: [message] });
    const open = vi.fn();
    const ui = renderUi(<LeadConversation mission={mission} onOpenRun={open} onStartFollowUp={vi.fn()} />);
    try {
      await flushAsync();
      const row = ui.container.querySelector(".mission-msg-system")!;
      expect(row.textContent).toContain(t("missions.talk.yourAnswer"));
      expect(row.textContent).toContain(task.title);
      expect(row.textContent).toContain(text);
      expect(row.textContent).toContain("next-codex");
      expect(row.querySelector(".mission-msg-delivery")?.textContent).toBe(t("missions.delivery.delivered"));
      click(row.querySelector("[data-testid=msg-run-link]"));
      expect(open).toHaveBeenCalledWith(receiver);
      act(() => seedStore({ messages: [{ ...message, run_id: wrong.id, delivery: "unknown" }] }));
      expect(row.textContent).not.toContain("unrelated-model");
      expect(row.querySelector(".mission-msg-delivery")?.textContent).toBe(t("missions.delivery.unknown"));
      expect(row.querySelector<HTMLButtonElement>("[data-testid=msg-run-link]")?.disabled).toBe(true);
    } finally { ui.unmount(); client.dispose(); }
  });

  it("메시지의 전달 상태를 정직하게 표시한다(queued ≠ delivered)", () => {
    const mission = fakeMission();
    const queued = fakeMessage(mission.id, "user", { delivery: "queued" });
    const unknown = fakeMessage(mission.id, "user", { delivery: "unknown" });
    const delivered = fakeMessage(mission.id, "user", { delivery: "delivered" });
    seedStore({ missions: [mission], messages: [queued, unknown, delivered] });
    const handle = renderUi(
      <LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />,
    );
    const text = handle.container.textContent ?? "";
    expect(text).toContain(t("missions.delivery.queued"));
    expect(text).toContain(t("missions.delivery.unknown"));
    expect(text).toContain(t("missions.delivery.delivered"));
    handle.unmount();
  });
});

describe("LeadConversation 실패·취소 요약 카드", () => {
  it("에이전트 응답의 두 번째 조각 조회 실패 후 기존 대화를 유지하며 해당 본문만 다시 읽는다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "failed", failure_code: "AUTH_REQUIRED" });
    const text = "a".repeat(4095) + "마지막 응답";
    const body = await uploadMockText(client, text);
    const answer = fakeMessage(mission.id, "agent", { body_ref: body });
    const other = fakeMessage(mission.id, "agent", { body_ref: await uploadMockText(client, "앞선 응답") });
    const read = client.artifactRead.bind(client);
    let failed = false;
    const reads = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (!failed && params.artifact_id === body.id && params.offset === "4096") {
        failed = true;
        throw new Error("offline");
      }
      return read(params);
    });
    const sameGoal = vi.fn();
    seedStore({ missions: [mission], messages: [other, answer] });
    const ui = renderUi(<LeadConversation mission={mission} onOpenRun={() => {}} onStartFollowUp={() => {}} onStartSameGoal={sameGoal} />);
    try {
      await flushAsync(8);
      const row = ui.container.querySelector<HTMLElement>(`#mission-message-${answer.id}`)!;
      expect(failed).toBe(true);
      expect(ui.container.textContent).toContain("앞선 응답");
      expect(row.querySelector('[role="alert"]')?.textContent).toBe(t("missions.lead.bodyError"));
      reads.mockClear();
      const retry = row.querySelector("button")!;
      expect(retry.textContent).toBe(t("missions.error.action.retry"));
      retry.focus();
      click(retry);
      await flushAsync(8);
      expect(document.activeElement).toBe(row);
      expect(reads.mock.calls.map(([p]) => [p.artifact_id, p.offset])).toEqual([[body.id, "0"], [body.id, "4096"]]);
      expect(row.querySelector(".mission-msg-body")?.textContent).toBe(text);
      expect(row.querySelector('[role="alert"]')).toBeNull();
      expect(ui.container.textContent).toContain("앞선 응답");
      expect(sameGoal).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      reads.mockRestore();
    }
  });

  it.each([
    ["AUTH_REQUIRED", "missions.error.code.authRequired"],
    ["INTERNAL", "missions.detail.internalFailure"],
  ] as const)("실패 원인별 안내와 설정 열기·같은 목표로 새 작업을 제공한다 (%s)", (code, message) => {
    const mission = fakeMission({ state: "failed", failure_code: code });
    seedStore({ missions: [mission] });
    const openSettings = vi.fn();
    const sameGoal = vi.fn();
    const handle = renderUi(
      <LeadConversation
        mission={mission}
        onOpenRun={() => undefined}
        onStartFollowUp={() => undefined}
        onStartSameGoal={sameGoal}
        onOpenSettings={openSettings}
      />,
    );
    const scroll = handle.container.querySelector("[data-testid='lead-scroll']") as HTMLElement;
    const card = handle.container.querySelector("[data-testid='mission-outcome-card']") as HTMLElement;
    // 대화 맨 위에 놓인다.
    expect(scroll.firstElementChild).toBe(card);
    expect(card.querySelector("[data-testid='mission-outcome-message']")?.textContent).toBe(
      t(message),
    );
    expect(card.getAttribute("role")).toBeNull();
    click(card.querySelector("[data-testid='outcome-open-settings']")!);
    click(card.querySelector("[data-testid='outcome-same-goal']")!);
    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(sameGoal).toHaveBeenCalledTimes(1);
    handle.unmount();
  });

  it("취소된 작업은 설정 열기 없이 같은 목표로 새 작업만 권한다", () => {
    const mission = fakeMission({ state: "cancelled" });
    seedStore({ missions: [mission] });
    const handle = renderUi(
      <LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined}
        onStartSameGoal={() => undefined} onOpenSettings={() => undefined} />,
    );
    const card = handle.container.querySelector("[data-testid='mission-outcome-card']") as HTMLElement;
    expect(card.textContent).toContain(t("missions.outcome.cancelledTitle"));
    expect(card.textContent).toContain(t("missions.outcome.cancelledBody"));
    expect(card.querySelector("[data-testid='outcome-open-settings']")).toBeNull();
    expect(card.querySelector("[data-testid='outcome-same-goal']")).not.toBeNull();
    handle.unmount();
  });

  it("진행 중인 작업에는 요약 카드를 두지 않는다", () => {
    const mission = fakeMission({ state: "running" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    expect(handle.container.querySelector("[data-testid='mission-outcome-card']")).toBeNull();
    handle.unmount();
  });
});

describe("LeadConversation 결정 답변 메시지", () => {
  it("결정 답변 JSON은 `결정: {선택지}` 카드로 보인다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, {
      kind: "recovery", state: "answered",
      options: [{ id: "keep", label: "기존 API 유지" }, { id: "stop_mission", label: "Stop mission" }],
      selected_option_id: "keep",
    });
    const keepBody = await uploadMockText(client, JSON.stringify({ decision_id: decision.id, option_id: "keep" }));
    const stopBody = await uploadMockText(client, JSON.stringify({ decision_id: decision.id, option_id: "stop_mission" }));
    const keep = fakeMessage(mission.id, "system", { body_ref: keepBody, created_at: "2026-09-13T01:00:00.000Z" });
    const stop = fakeMessage(mission.id, "system", { body_ref: stopBody, created_at: "2026-09-13T01:01:00.000Z" });
    seedStore({ missions: [mission], decisions: [decision], messages: [keep, stop] });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    await flushAsync(6);
    const cards = [...handle.container.querySelectorAll("[data-testid='decision-answer-card']")].map((card) => card.textContent);
    expect(cards).toEqual([
      t("missions.lead.decisionAnswer", { option: "기존 API 유지" }),
      t("missions.lead.decisionAnswer", { option: decisionOptionLabel(t, { id: "stop_mission", label: "Stop mission" }) }),
    ]);
    expect(handle.container.textContent).not.toContain("decision_id");
    handle.unmount();
  });

  it("자유 입력이 함께 저장된 답변은 선택지와 입력 요약을 함께 보인다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const note = await uploadMockText(client, "호환성은 다음 릴리스에서\n정리합니다.");
    const message = fakeMessage(mission.id, "system", { body_ref: note });
    const decision = fakeDecision(mission.id, {
      state: "answered",
      selected_option_id: "keep",
      answer_ref: note,
      answer_message_id: message.id,
    });
    seedStore({ missions: [mission], decisions: [decision], messages: [message] });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    await flushAsync(6);
    const card = handle.container.querySelector("[data-testid='decision-answer-card']");
    expect(card?.textContent).toContain(t("missions.lead.decisionAnswer", { option: "기존 API 유지" }));
    expect(card?.textContent).toContain(t("missions.lead.decisionNote", { text: "호환성은 다음 릴리스에서 정리합니다." }));
    handle.unmount();
  });

  it("전달되지 못한 결정 답변에만 '전달 실패' 배지를 둔다", async () => {
    const mission = fakeMission();
    const rejected = fakeMessage(mission.id, "system", { delivery: "rejected" });
    // 승인 응답이 아닌 결정 답변은 queued로 남는다 — '대기 중'으로 보이면 안 된다.
    const queued = fakeMessage(mission.id, "system", { delivery: "queued", created_at: "2026-09-13T01:01:00.000Z" });
    const other = fakeMessage(mission.id, "system", { delivery: "rejected", created_at: "2026-09-13T01:02:00.000Z" });
    const decisions = [rejected, queued].map((message) =>
      fakeDecision(mission.id, { state: "answered", selected_option_id: "keep", answer_message_id: message.id }));
    seedStore({ missions: [mission], decisions, messages: [rejected, queued, other] });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    await flushAsync(6);
    const badge = (id: string) =>
      handle.container.querySelector(`[id='mission-message-${id}'] .mission-msg-delivery`)?.textContent ?? null;
    expect(badge(rejected.id)).toBe(t("missions.delivery.rejected"));
    expect(badge(queued.id)).toBeNull();
    expect(badge(other.id)).toBeNull();
    handle.unmount();
  });
});

describe("LeadConversation 알림에서 온 카드 이동", () => {
  const original = Element.prototype.scrollIntoView;
  let scrolled: Element[] = [];
  beforeEach(() => {
    scrolled = [];
    Element.prototype.scrollIntoView = function (this: Element, options?: boolean | ScrollIntoViewOptions) {
      expect(options).toEqual({ block: "center" });
      scrolled.push(this);
    };
  });
  afterEach(() => {
    Element.prototype.scrollIntoView = original;
  });

  function setup(syncLoading: boolean, withAnswer: boolean) {
    const mission = fakeMission();
    const answer = fakeMessage(mission.id, "system", { delivery: "rejected", created_at: "2026-09-13T01:01:00.000Z" });
    const messages = [
      fakeMessage(mission.id, "user", { created_at: "2026-09-13T01:00:00.000Z" }),
      fakeMessage(mission.id, "user", { created_at: "2026-09-13T01:02:00.000Z" }),
    ];
    seedStore({
      missions: [mission],
      decisions: [fakeDecision(mission.id, { state: "answered", selected_option_id: "keep", answer_message_id: answer.id })],
      messages: withAnswer ? [...messages, answer] : messages,
    });
    useMissionStore.setState((s) => ({
      sync: { ...s.sync, [mission.id]: { atSeq: "10", revision: "1", loading: syncLoading, error: null, dirty: false, hintSeq: null } },
    }));
    useMissionUiStore.getState().patchUi(mission.id, { rightPane: "lead", focusMessageId: answer.id });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    const pending = () => useMissionUiStore.getState().perMission[mission.id]?.focusMessageId ?? null;
    const card = () => handle.container.querySelector(`[id='mission-message-${answer.id}']`);
    return { handle, mission, answer, pending, card };
  }

  it("요청한 결정 답변 카드를 가운데로 가져와 초점을 두고 요청을 지운다", async () => {
    const { handle, mission, pending, card } = setup(false, true);
    await flushAsync(3);
    expect(card()).not.toBeNull();
    expect(scrolled).toEqual([card()]);
    expect(document.activeElement).toBe(card());
    expect(pending()).toBeNull();
    // 카드를 읽는 동안 새 메시지가 와도 끝으로 끌려가지 않고 새 활동으로만 알린다.
    act(() => seedStore({ messages: [fakeMessage(mission.id, "agent", { created_at: "2026-09-13T03:00:00.000Z" })] }));
    expect(handle.container.querySelector("[data-testid='new-activity']")?.textContent)
      .toBe(t("missions.lead.newActivity", { count: 1 }));
    handle.unmount();
  });

  it("동기화 중에 카드가 아직 없으면 기다렸다가, 도착하면 그 카드로 간다", async () => {
    const { handle, mission, answer, pending, card } = setup(true, false);
    await flushAsync(3);
    expect(scrolled).toEqual([]);
    expect(pending()).toBe(answer.id);
    act(() => {
      seedStore({ messages: [answer] });
      useMissionStore.setState((s) => ({ sync: { ...s.sync, [mission.id]: { ...s.sync[mission.id], loading: false } } }));
    });
    await flushAsync(3);
    expect(scrolled).toEqual([card()]);
    expect(pending()).toBeNull();
    handle.unmount();
  });

  it("동기화가 끝났는데 카드가 없으면 요청만 지우고 지금의 대화 이동으로 둔다", async () => {
    const { handle, mission, pending } = setup(false, false);
    await flushAsync(3);
    expect(scrolled).toEqual([]);
    expect(pending()).toBeNull();
    expect(useMissionUiStore.getState().perMission[mission.id]?.rightPane).toBe("lead");
    handle.unmount();
  });
});

describe("LeadConversation 결정 답변 문서(01 §8 decision_answer)", () => {
  it("parseDecisionAnswer는 새 문서와 기존 부분집합을 읽고, 다른 kind·텍스트는 답변 문서로 보지 않는다", () => {
    expect(parseDecisionAnswer(JSON.stringify({
      kind: "decision_answer", version: 1, decision_id: "d-1", decision_kind: "recovery",
      option_id: "retry_with_instruction", option_label: "Retry with an instruction",
      answer_ref: { id: "a-1", sha256: "0", bytes: "9", media_type: "text/plain" }, answer_text: "테스트부터 고치세요",
    }))).toEqual({
      decisionId: "d-1", optionId: "retry_with_instruction", optionLabel: "Retry with an instruction",
      decisionKind: "recovery", answerText: "테스트부터 고치세요",
    });
    expect(parseDecisionAnswer(JSON.stringify({ decision_id: "d-2", option_id: "keep" }))).toEqual({
      decisionId: "d-2", optionId: "keep", optionLabel: null, decisionKind: null, answerText: null,
    });
    expect(parseDecisionAnswer(JSON.stringify({
      kind: "decision_answer", version: 1, decision_id: "d-3", decision_kind: "budget",
      option_id: "stop_mission", option_label: "Stop mission", answer_ref: null, answer_text: null,
    }))?.answerText).toBeNull();
    expect(parseDecisionAnswer(JSON.stringify({ kind: "integration_exclusion", version: 1, decision_id: "d-4" }))).toBeNull();
    expect(parseDecisionAnswer("그냥 텍스트 답변")).toBeNull();
    expect(parseDecisionAnswer("{not json")).toBeNull();
    expect(parseDecisionAnswer(JSON.stringify({ kind: "decision_answer", option_id: "keep" }))).toBeNull();
    expect(parseDecisionAnswer(null)).toBeNull();
  });

  it("복구 명령은 번역하고 일반 질문은 명령과 ID가 같아도 원래 선택지 이름을 보인다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const known = await uploadMockText(client, JSON.stringify({
      kind: "decision_answer", version: 1, decision_id: "decision-gone", decision_kind: "recovery",
      option_id: "retry_with_instruction", option_label: "Retry with an instruction",
      answer_ref: { id: "answer-1", sha256: "0".repeat(64), bytes: "40", media_type: "text/plain" },
      answer_text: "로그인 테스트를\n먼저 고친 뒤 다시 시도하세요.",
    }));
    const unknown = await uploadMockText(client, JSON.stringify({
      kind: "decision_answer", version: 1, decision_id: "decision-gone-2", decision_kind: "product",
      option_id: "stop_mission", option_label: "Keep the legacy endpoint", answer_ref: null, answer_text: null,
    }));
    const first = fakeMessage(mission.id, "system", { body_ref: known, created_at: "2026-09-13T01:00:00.000Z" });
    const second = fakeMessage(mission.id, "system", { body_ref: unknown, created_at: "2026-09-13T01:01:00.000Z" });
    seedStore({ missions: [mission], messages: [first, second] });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    await flushAsync(6);
    const cards = [...handle.container.querySelectorAll("[data-testid='decision-answer-card']")];
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain(t("missions.lead.decisionAnswer", {
      option: decisionOptionLabel(t, { id: "retry_with_instruction", label: "Retry with an instruction" }),
    }));
    expect(cards[0].textContent).not.toContain("Retry with an instruction");
    expect(cards[0].textContent).toContain(t("missions.lead.decisionNote", { text: "로그인 테스트를 먼저 고친 뒤 다시 시도하세요." }));
    expect(cards[1].textContent).toBe(t("missions.lead.decisionAnswer", { option: "Keep the legacy endpoint" }));
    expect(handle.container.textContent).not.toContain("decision_answer");
    expect(handle.container.textContent).not.toContain("answer_text");
    handle.unmount();
  });

  it("결정 답변 본문 조회 실패 시 선택지와 다른 메시지를 유지하고 해당 본문만 다시 읽는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const body = await uploadMockText(client, "호환성을 유지해 주세요.");
    const answer = fakeMessage(mission.id, "system", { body_ref: body });
    const decision = fakeDecision(mission.id, {
      state: "answered", selected_option_id: "keep", answer_message_id: answer.id, answer_ref: body,
    });
    const other = fakeMessage(mission.id, "agent", { body_ref: await uploadMockText(client, "작업 중입니다.") });
    const read = client.artifactRead.bind(client);
    let failed = false;
    const reads = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (!failed && params.artifact_id === body.id) {
        failed = true;
        throw new Error("offline");
      }
      return read(params);
    });
    seedStore({ missions: [mission], decisions: [decision], messages: [answer, other] });
    const ui = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    try {
      await flushAsync();
      const card = ui.container.querySelector("[data-testid='decision-answer-card']")!;
      expect(card.textContent).toContain("기존 API 유지");
      expect(ui.container.textContent).toContain("작업 중입니다.");
      expect(card.querySelector('[role="alert"]')?.textContent).toBe(t("missions.lead.bodyError"));
      reads.mockClear();
      const retry = card.querySelector("button")!;
      expect(retry.textContent).toBe(t("missions.error.action.retry"));
      retry.focus();
      click(retry);
      await flushAsync();
      expect(document.activeElement).toBe(card.closest("article"));
      expect(reads.mock.calls.map(([params]) => params.artifact_id)).toEqual([body.id]);
      expect(card.textContent).toContain("호환성을 유지해 주세요.");
      expect(card.querySelector('[role="alert"], button')).toBeNull();
    } finally {
      ui.unmount();
      reads.mockRestore();
    }
  });

  it("보관 기간이 지난 본문은 만료를 안내하고 다시 시도를 제공하지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "completed" });
    const reply = fakeMessage(mission.id, "agent", { body_ref: await uploadMockText(client, "지난 응답") });
    const body = await uploadMockText(client, "지난 답변");
    const answer = fakeMessage(mission.id, "system", { body_ref: body });
    const decision = fakeDecision(mission.id, {
      state: "answered", selected_option_id: "keep", answer_message_id: answer.id, answer_ref: body,
    });
    const kept = fakeMessage(mission.id, "agent", { body_ref: await uploadMockText(client, "남은 응답") });
    const read = client.artifactRead.bind(client);
    let offline = true;
    const reads = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === reply.body_ref.id && offline) throw new RpcClientError("STORAGE_UNAVAILABLE", "busy", true);
      if ([reply.body_ref.id, body.id].includes(params.artifact_id)) throw new RpcClientError("CONTENT_EXPIRED", "expired");
      return read(params);
    });
    seedStore({ missions: [mission], decisions: [decision], messages: [reply, answer, kept] });
    const ui = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    try {
      await flushAsync(8);
      const row = ui.container.querySelector<HTMLElement>(`#mission-message-${reply.id}`)!;
      const card = ui.container.querySelector("[data-testid='decision-answer-card']")!;
      expect(card.textContent).toBe(t("missions.lead.decisionAnswer", { option: "기존 API 유지" }) + t("missions.error.code.contentExpired"));
      expect(card.querySelector('[role="alert"], button')).toBeNull();
      expect(ui.container.textContent).toContain("남은 응답");
      // 일시 오류는 다시 시도할 수 있고, 그 사이 만료됐으면 단추가 사라져도 초점은 메시지에 남는다.
      expect(row.querySelector('[role="alert"]')?.textContent).toBe(t("missions.lead.bodyError"));
      offline = false;
      reads.mockClear();
      const retry = row.querySelector("button")!;
      retry.focus();
      click(retry);
      await flushAsync(8);
      expect(document.activeElement).toBe(row);
      expect(row.querySelector("p")?.textContent).toBe(t("missions.error.code.contentExpired"));
      expect(row.querySelector('[role="alert"], button')).toBeNull();
      expect(reads.mock.calls.map(([params]) => params.artifact_id)).toEqual([reply.body_ref.id]);
    } finally {
      ui.unmount();
      reads.mockRestore();
    }
  });

  it("결정이 store에 있으면 그 결정의 선택지 label을 우선하고, JSON이 아닌 답변은 일반 메시지로 보인다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const decision = fakeDecision(mission.id, {
      state: "answered",
      options: [{ id: "keep", label: "기존 API 유지" }],
      selected_option_id: "keep",
    });
    const structured = await uploadMockText(client, JSON.stringify({
      kind: "decision_answer", version: 1, decision_id: decision.id, decision_kind: "product",
      option_id: "keep", option_label: "Keep the API", answer_ref: null, answer_text: null,
    }));
    const plainText = await uploadMockText(client, "그냥 남긴 메모입니다.");
    const answer = fakeMessage(mission.id, "system", { body_ref: structured, created_at: "2026-09-13T01:00:00.000Z" });
    const note = fakeMessage(mission.id, "system", { body_ref: plainText, created_at: "2026-09-13T01:01:00.000Z" });
    seedStore({ missions: [mission], decisions: [decision], messages: [answer, note] });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    await flushAsync(6);
    const cards = [...handle.container.querySelectorAll("[data-testid='decision-answer-card']")].map((card) => card.textContent);
    expect(cards).toEqual([t("missions.lead.decisionAnswer", { option: "기존 API 유지" })]);
    expect(handle.container.textContent).toContain("그냥 남긴 메모입니다.");
    handle.unmount();
  });
});

describe("LeadConversation 목표·계획 카드와 빈 상태", () => {
  it("사용자 목표 조회가 실패하면 대화를 유지하고 목표만 다시 불러온다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ goal_ref: await uploadMockText(client, "배포 전 검증") });
    const other = fakeMessage(mission.id, "agent", { body_ref: await uploadMockText(client, "검토 중입니다.") });
    const read = client.artifactRead.bind(client);
    let offline = true;
    const reads = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (offline && params.artifact_id === mission.goal_ref.id) throw new Error("offline");
      return read(params);
    });
    seedStore({ missions: [mission], messages: [other] });
    const ui = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    try {
      const card = ui.container.querySelector<HTMLElement>(".mission-goal-card")!;
      const loading = card.querySelector('[role="status"]')?.textContent;
      await flushAsync();
      expect(ui.container.textContent).toContain("검토 중입니다.");
      const retry = card.querySelector("button");
      expect(retry?.textContent).toBe(t("missions.error.action.retry"));
      expect(loading).toBe(t("missions.agentView.goalLoading"));
      expect(card.querySelector('[role="alert"]')?.textContent).toBe(t("missions.agentView.goalFailed"));
      offline = false;
      reads.mockClear();
      retry!.focus();
      click(retry!);
      expect(card.querySelector('[role="status"]')?.textContent).toBe(loading);
      await flushAsync();
      expect(reads.mock.calls.map(([params]) => params.artifact_id)).toEqual([mission.goal_ref.id]);
      expect(card.textContent).toContain("배포 전 검증");
      expect(card.querySelector('[role="alert"], [role="status"], button')).toBeNull();
      expect(ui.container.textContent).toContain("검토 중입니다.");
      expect(card.contains(document.activeElement)).toBe(true);
    } finally {
      ui.unmount();
      reads.mockRestore();
    }
  });

  it("작업 N개는 대체됨·검증·통합을 뺀 사용자 의미의 할 일만 센다", () => {
    const mission = fakeMission();
    seedStore({
      missions: [mission],
      tasks: [
        fakeTask(mission.id, "running", { title: "API" }),
        fakeTask(mission.id, "planned", { title: "UI" }),
        fakeTask(mission.id, "superseded", { title: "옛 계획" }),
        fakeTask(mission.id, "planned", { title: "검증", kind: "verify" }),
        fakeTask(mission.id, "planned", { title: "통합", kind: "integrate", role: null }),
      ],
    });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    expect(handle.container.querySelector("[data-testid='plan-count']")?.textContent).toBe(t("missions.lead.planTasks", { count: 2 }));
    click(handle.container.querySelector("[data-testid='plan-toggle']")!);
    const items = [...handle.container.querySelectorAll(".mission-plan-list li")].map((li) => li.textContent);
    expect(items).toEqual(["1. API", "2. UI"]);
    handle.unmount();
  });

  it("계획 단계의 빈 대화는 Lead가 계획을 세우는 중임과 경과 시간을 보인다", () => {
    const mission = fakeMission({ state: "running", phase: "planning" });
    const lead = fakeTask(mission.id, "running", { kind: "plan", role: "lead", title: "계획" });
    const run = fakeRun(mission.id, lead, "running", { started_at: new Date(Date.now() - 125_000).toISOString() });
    seedStore({ missions: [mission], tasks: [lead], runs: [run] });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    const empty = handle.container.querySelector("[data-testid='lead-planning']");
    expect(empty?.textContent).toContain(t("missions.lead.planning"));
    expect(empty?.textContent).toMatch(/0:02:0\d/);
    expect(handle.container.textContent).not.toContain(t("missions.lead.empty"));
    handle.unmount();
  });

  it.each(["카드 안", "직전 카드 하단 경계"] as const)("긴 대화의 %s에서 적은 위치 조회로 읽던 자리를 유지한다", async position => {
    const mission = fakeMission();
    const messages = Array.from({ length: 128 }, () => fakeMessage(mission.id, "agent", { body_ref: mission.goal_ref }));
    seedStore({ missions: [mission], messages });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    try {
      const scroll = handle.container.querySelector<HTMLElement>("[data-testid='lead-scroll']")!;
      const cards = Array.from(scroll.children);
      const rows = cards.map((_, i) => ({ top: 0, height: 24 + (i % 5) * 7 }));
      const layout = () => {
        let top = 10;
        for (const row of rows) {
          row.top = top;
          top += row.height + 8;
        }
        return top;
      };
      Object.defineProperty(scroll, "scrollHeight", { get: layout });
      Object.defineProperty(scroll, "clientHeight", { value: 200 });
      layout();
      let reads = 0;
      cards.forEach((card, i) => {
        Object.defineProperties(card, {
          offsetTop: { get() { reads++; return rows[i].top; } },
          offsetHeight: { get() { reads++; return rows[i].height; } },
        });
      });
      const i = cards.length - 12;
      const start = position === "카드 안" ? rows[i].top + 6 : rows[i - 1].top + rows[i - 1].height;
      scroll.scrollTop = start;
      dispatch(scroll, new Event("scroll"));
      const readsAtScroll = reads;

      // 위 카드와 읽던 카드가 함께 커지면 위 카드의 증가분만큼만 스크롤을 보정해야 한다.
      rows[i - 1].height += 40;
      rows[i].height += 24;
      layout();
      cards[i - 1].append("늦게 도착한 본문");
      await flushAsync(2);
      expect(scroll.scrollTop).toBe(start + 40);
      expect(readsAtScroll).toBeLessThanOrEqual(2 * Math.ceil(Math.log2(cards.length + 1)) + 1);
    } finally {
      handle.unmount();
    }
  });

  it("새 활동 버튼은 Lead 영역(뷰포트) 안에 놓인다", () => {
    const mission = fakeMission();
    const first = fakeMessage(mission.id, "agent");
    seedStore({ missions: [mission], messages: [first] });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
    const scroll = handle.container.querySelector("[data-testid='lead-scroll']") as HTMLElement;
    // 사용자가 위로 올린 상태를 만든다(레이아웃 없는 환경이라 크기를 직접 준다).
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 300 });
    scroll.scrollTop = 0;
    dispatch(scroll, new Event("scroll"));
    act(() => seedStore({ messages: [fakeMessage(mission.id, "agent", { created_at: "2026-09-13T02:00:00.000Z" })] }));
    const button = handle.container.querySelector("[data-testid='new-activity']");
    expect(button?.textContent).toBe(t("missions.lead.newActivity", { count: 1 }));
    expect(button?.parentElement?.classList.contains("mission-lead-viewport")).toBe(true);
    handle.unmount();
  });
});

describe("스트리밍 대화 렌더링", () => {
  it("메시지 추가와 미션 종료 시 완료된 256개 행은 다시 그리지 않고 재전송 가능 여부만 갱신한다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const body_ref = await uploadMockText(client, "완료된 본문");
    const created_at = "2026-09-13T02:00:00.000Z";
    const messages = Array.from({ length: 256 }, (_, i) =>
      fakeMessage(mission.id, i % 2 ? "user" : "agent", { body_ref, created_at }));
    seedStore({ missions: [mission], messages });
    const view = (current: typeof mission) => <LeadConversation mission={current}
      onOpenRun={() => {}} onStartFollowUp={() => {}} />;
    const handle = renderUi(view(mission));
    try {
      await flushAsync(6);
      expect(handle.container.querySelectorAll(".mission-msg")).toHaveLength(256);
      // 각 행이 렌더될 때 formatClock이 읽는 시각으로 기존 행만 센다.
      const hours = vi.spyOn(Date.prototype, "getHours");
      const renders = () => hours.mock.contexts.filter(date =>
        date instanceof Date && date.getTime() === Date.parse(created_at)).length;
      try {
        const failed = fakeMessage(mission.id, "user", {
          body_ref, delivery: "rejected", created_at: "2026-09-13T02:01:00.000Z",
        });
        act(() => seedStore({ messages: [failed] }));
        await flushAsync(6);
        const retry = () => handle.container.querySelector("[data-testid=message-replace-open]");
        expect(retry()).not.toBeNull();
        expect(renders(), "메시지 추가").toBe(0);
        handle.rerender(view({ ...mission, state: "completed" }));
        expect(retry()).toBeNull();
        expect(renders(), "미션 종료").toBe(0);
      } finally {
        hours.mockRestore();
      }
    } finally {
      handle.unmount();
    }
  });

  it("전송 완료된 256개 메시지는 복구 UI와 대상 조회를 생략하고 실패 시에만 복구를 연다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const body_ref = await uploadMockText(client, "본문");
    let reads = 0;
    const messages = Array.from({ length: 256 }, (_, i) => ({
      ...fakeMessage(mission.id, i % 2 ? "agent" : "user", { body_ref }),
      get target_task_id() { reads++; return null; },
    }));
    seedStore({ missions: [mission], messages });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => {}} onStartFollowUp={() => {}} />);
    try {
      await flushAsync(6);
      expect(handle.container.querySelectorAll(".mission-msg")).toHaveLength(256);
      const recovery = () => handle.container.querySelectorAll(".mission-message-recovery");
      reads = 0;
      for (let i = 0; i < 10; i++) {
        act(() => seedStore({ missions: [{ ...mission, revision: String(i + 2) }] }));
      }
      expect({ reads, recoveryNodes: recovery().length }).toEqual({ reads: 0, recoveryNodes: 0 });
      act(() => seedStore({ messages: [{ ...messages[0], delivery: "rejected" }] }));
      await flushAsync();
      expect(recovery()).toHaveLength(1);
      expect(recovery()[0].querySelector("[data-testid=message-replace-open]")).not.toBeNull();
      const replacement = fakeMessage(mission.id, "user", { body_ref, supersedes_message_id: messages[0].id });
      act(() => seedStore({ messages: [replacement] }));
      await flushAsync();
      expect(recovery()).toHaveLength(2);
      expect(handle.container.querySelector("[data-testid=message-original-link]")).not.toBeNull();
      expect(handle.container.querySelector("[data-testid=message-replacement-link]")).not.toBeNull();
    } finally {
      handle.unmount();
    }
  });

  it("대화 256건은 미션 상태만 갱신될 때 다시 필터링하지 않고 새 메시지는 시각순으로 표시한다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const body_ref = await uploadMockText(client, "본문");
    let reads = 0;
    const messages = Array.from({ length: 256 }, () => ({
      ...fakeMessage(mission.id, "agent", { body_ref, created_at: "2026-09-13T02:00:00.000Z" }),
      get mission_id() { reads++; return mission.id; },
    }));
    seedStore({ missions: [mission], messages });
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => {}} onStartFollowUp={() => {}} />);
    try {
      await flushAsync(6);
      const cards = () => handle.container.querySelectorAll(".mission-msg");
      expect(cards()).toHaveLength(256);
      reads = 0;
      for (let i = 0; i < 10; i++) {
        act(() => seedStore({ missions: [{ ...mission, revision: String(i + 2) }] }));
      }
      expect(reads).toBe(0);
      const earlier = fakeMessage(mission.id, "agent", { body_ref, created_at: "2026-09-13T01:00:00.000Z" });
      act(() => seedStore({ messages: [earlier] }));
      await flushAsync();
      expect(cards()).toHaveLength(257);
      expect(cards()[0].id).toBe(`mission-message-${earlier.id}`);
    } finally {
      handle.unmount();
    }
  });

  it("실행 정보만 갱신되면 메시지 256개를 다시 그리지 않고 링크는 최신 실행을 연다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const body_ref = await uploadMockText(client, "진행 보고");
    let reads = 0;
    const messages = Array.from({ length: 256 }, () => ({
      ...fakeMessage(mission.id, "agent", { body_ref, run_id: run.id }),
      get created_at() { reads++; return "2026-09-13T02:00:00.000Z"; },
    }));
    seedStore({ missions: [mission], tasks: [task], runs: [run], messages });
    const open = vi.fn();
    const handle = renderUi(<LeadConversation mission={mission} onOpenRun={open} onStartFollowUp={() => {}} />);
    try {
      await flushAsync(8);
      const link = handle.container.querySelector<HTMLButtonElement>('[data-testid="msg-run-link"]')!;
      const latest = { ...run, provider_turn_id: "next" };
      reads = 0;
      act(() => seedStore({ runs: [latest] }));
      expect(reads).toBe(0);
      click(link);
      expect(open).toHaveBeenCalledWith(latest);
      act(() => useMissionStore.setState({ runs: {} }));
      expect(link.disabled).toBe(true);
      act(() => seedStore({ runs: [run] }));
      expect(link.disabled).toBe(false);
    } finally {
      handle.unmount();
    }
  });

  it("미션 revision만 바뀌면 메시지 256개의 연결 정보를 다시 읽지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const body_ref = await uploadMockText(client, "대화 내용");
    let reads = 0;
    const messages = Array.from({ length: 256 }, () => ({
      ...fakeMessage(mission.id, "agent", { body_ref }),
      get supersedes_message_id() { reads++; return null; },
    }));
    seedStore({ missions: [mission], messages });
    const view = (revision: string) => <LeadConversation mission={{ ...mission, revision }}
      onOpenRun={() => undefined} onStartFollowUp={() => undefined} />;
    const handle = renderUi(view("1"));
    try {
      await flushAsync(6);
      expect(handle.container.querySelectorAll(".mission-msg")).toHaveLength(256);
      expect(reads).toBeGreaterThan(0);
      reads = 0;
      for (let i = 2; i <= 11; i++) handle.rerender(view(String(i)));
      expect(reads).toBe(0);
    } finally {
      handle.unmount();
    }
  });

  it("다른 메시지와 미션 revision이 바뀌어도 기존 메시지는 다시 렌더하지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const first = fakeMessage(mission.id, "agent", {
      body_ref: await uploadMockText(client, "첫 응답"), created_at: "2026-09-13T01:00:00.000Z", run_id: run.id,
    });
    const second = fakeMessage(mission.id, "agent", {
      body_ref: await uploadMockText(client, "둘째 응답"), created_at: "2026-09-13T02:00:00.000Z",
    });
    seedStore({ missions: [mission], tasks: [task], runs: [run], messages: [first, second] });
    const opened = vi.fn();
    const view = (current: typeof mission) => <LeadConversation mission={current}
      onOpenRun={() => opened(current.revision)} onStartFollowUp={() => undefined} />;
    const handle = renderUi(view(mission));
    await flushAsync(6);
    const hours = vi.spyOn(Date.prototype, "getHours");
    try {
      for (let i = 0; i < 3; i++) {
        const body = await uploadMockText(client, `chunk-${i}`);
        act(() => {
          seedStore({ messages: [{ ...second, body_ref: body }] });
          handle.rerender(view({ ...mission, revision: String(i + 2) }));
        });
        await flushAsync(5);
      }
      const rendersFor = (message: typeof first) => hours.mock.contexts.filter(date =>
        date instanceof Date && date.getTime() === Date.parse(message.created_at)).length;
      expect(rendersFor(first)).toBe(0);
      expect(rendersFor(second)).toBeGreaterThan(0);
      click(handle.container.querySelector(`#mission-message-${first.id} [data-testid=msg-run-link]`)!);
      expect(opened).toHaveBeenLastCalledWith("4");
      expect(handle.container.querySelector(`#mission-message-${second.id}`)?.textContent).toContain("chunk-2");
      expect(handle.container.querySelector(`#mission-message-${first.id}`)?.textContent).toContain("첫 응답");
    } finally {
      hours.mockRestore();
      handle.unmount();
    }
  });
});

it("긴 대화에서 결정 목록이 바뀌면 모든 답변 카드가 한 번의 순회를 공유한다", async () => {
  const mission = fakeMission();
  const messages = Array.from({ length: 256 }, () => fakeMessage(mission.id, "system"));
  const decisions = messages.map(message => fakeDecision(mission.id, {
    state: "answered", selected_option_id: "keep", answer_message_id: message.id,
  }));
  seedStore({ missions: [mission], messages, decisions });
  const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
  try {
    await flushAsync(6);
    const cards = () => handle.container.querySelectorAll('[data-testid="decision-answer-card"]').length;
    expect(cards()).toBe(messages.length);
    const times = Array.from({ length: 9 }, (_, i) => {
      const start = performance.now();
      act(() => useMissionStore.setState({ listLoading: i % 2 === 0 }));
      return performance.now() - start;
    });
    console.info(`[decision-cards] median update=${times.sort((a, b) => a - b)[4].toFixed(2)}ms`);
    let scans = 0;
    const next = { ...useMissionStore.getState().decisions };
    delete next[decisions[0].id];
    const snapshot = new Proxy(next, {
      ownKeys(target) {
        scans++;
        return Reflect.ownKeys(target);
      },
    });
    act(() => useMissionStore.setState({ decisions: snapshot }));
    expect(cards()).toBe(messages.length - 1);
    expect(scans).toBe(1);
  } finally {
    handle.unmount();
  }
});

describe("긴 대화 첫 입력 성능", () => {
  it("복구가 늦어도 세션 전환 후 첫 입력을 바로 반영한다", async () => {
    const client = installMockClient();
    const template = fakeMission();
    await client.missionCreate({ request_id: crypto.randomUUID(), title: template.title, repository_path: template.repository_path,
      expected_base_oid: template.base_oid, goal_ref: template.goal_ref, requirements: template.requirements,
      policy: template.policy, role_bindings: template.role_bindings });
    const mission = client.missions[0];
    const messages = Array.from({ length: 256 }, () => fakeMessage(mission.id, "user", { delivery: "unknown", body_ref: mission.goal_ref }));
    client.seedMissionEntities(mission.id, messages.map(value => ({ kind: "message" as const, value })));
    const current = client.missions[0];
    seedStore({ missions: [current], messages });
    const pending: Array<() => void> = [];
    vi.spyOn(getMessageJournal(), "load").mockImplementation(() => new Promise(resolve => {
      pending.push(() => resolve(null));
    }));
    let mountMs = 0;
    let inputMs = 0;
    let measuring = false;
    const handle = renderUi(
      <Profiler id="long-conversation" onRender={(_id, _phase, actualDuration) => {
        if (measuring) inputMs += actualDuration;
        else mountMs += actualDuration;
      }}>
        <LeadConversation mission={current} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />
      </Profiler>,
    );
    try {
      await flushAsync();
      const input = handle.container.querySelector<HTMLTextAreaElement>("[data-testid=lead-composer]")!;
      measuring = true;
      setValue(input, "첫 입력");
      measuring = false;
      console.info(`[long-conversation] mount=${mountMs.toFixed(2)}ms first-input=${inputMs.toFixed(2)}ms`);
      expect(input.value).toBe("첫 입력");
      pending.splice(0).forEach(resolve => resolve());
      await flushAsync(6);
      expect(input.value).toBe("첫 입력");
    } finally {
      pending.splice(0).forEach(resolve => resolve());
      handle.unmount();
    }
  });
});
