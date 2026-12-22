/**
 * TeamList 시험(05 §5): 상태 렌더링 · 카운터 · 필터 · 검색 · 더보기.
 * happy-dom( *.dom.test.tsx 환경)에서 상호작용까지 확인한다.
 */

import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamList, type TeamListProps } from "./TeamList";
import { openTeamIssue } from "./TaskDeliveryLink";
import { updateAnswer } from "./decisionAnswers";
import { useMissionUiStore } from "./uiStore";
import {
  click,
  compatibleBinding,
  fakeDecision,
  fakeMessage,
  fakeMission,
  fakeRun,
  fakeTask,
  installMockClient,
  pressKey,
  renderUi,
  resetAllMissionState,
  seedStore,
} from "./testSupport";
import { startMissionSync, useMissionStore } from "./store";
import * as labels from "./labels";
import { blockedReasonLabel, runStateLabel } from "./labels";
import { t } from "../../i18n";

const MISSION_ID = "mission-teamlist";

function seedTeam() {
  const mission = fakeMission({ id: MISSION_ID });
  const running = fakeTask(MISSION_ID, "running", { title: "API 구현" });
  const runningRun = fakeRun(MISSION_ID, running, "running", { requested_model: "GLM-5.3" });
  const starting = fakeTask(MISSION_ID, "running", { title: "UI 구현" });
  const startingRun = fakeRun(MISSION_ID, starting, "starting", { requested_model: "Claude-Sonnet-4" });
  const awaiting = fakeTask(MISSION_ID, "awaiting_input", { title: "통합 검증" });
  const planned = fakeTask(MISSION_ID, "planned", { title: "문서화", depends_on: [running.id] });
  const succeeded = fakeTask(MISSION_ID, "succeeded", { title: "조사" });
  const failed = fakeTask(MISSION_ID, "failed", { title: "배포", attempt_count: 2 });
  const decision = fakeDecision(MISSION_ID);
  seedStore({
    missions: [mission],
    tasks: [running, starting, awaiting, planned, succeeded, failed],
    runs: [runningRun, startingRun],
    decisions: [decision],
  });
  return { running, starting, awaiting, planned, succeeded, failed, decision };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});
afterEach(() => vi.unstubAllGlobals());

describe("TeamList 상태 렌더링", () => {
  it("전송 문제 선택 중 배정이나 시도가 바뀌거나 전달이 확인되면 이전 링크를 열지 않는다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "ready");
    const message = fakeMessage(mission.id, "user", { target_task_id: task.id, delivery: "unknown" });
    const open = vi.fn();
    const next = { ...task, state: "running" as const };
    const run = fakeRun(mission.id, next, "running");
    seedStore({ missions: [mission], tasks: [next], runs: [run], messages: [message] });
    openTeamIssue(open, { task, message });
    seedStore({ tasks: [{ ...task, attempt_count: task.attempt_count + 1 }] });
    openTeamIssue(open, { task, message });
    seedStore({ tasks: [task], messages: [{ ...message, delivery: "delivered" }] });
    openTeamIssue(open, { task, message });
    expect(open).not.toHaveBeenCalled();
  });

  it("검색 밖의 현재 실행과 배정 전 지시만 모아 오래된 전송 문제부터 연다", () => {
    const mission = fakeMission();
    const active = fakeTask(mission.id, "running", { ordinal: 0 });
    const waiting = fakeTask(mission.id, "ready", { ordinal: 1 });
    const run = fakeRun(mission.id, active, "running");
    const target = { target_task_id: active.id, run_id: run.id };
    const first = fakeMessage(mission.id, "user", { ...target, delivery: "unknown" });
    const pending = fakeMessage(mission.id, "user", { target_task_id: waiting.id,
      created_at: "2026-09-13T01:01:00Z", delivery: "rejected" });
    const last = fakeMessage(mission.id, "user", { ...target, delivery: "rejected", created_at: "2026-09-13T01:02:00Z" });
    const answer = fakeMessage(mission.id, "user", { target_task_id: waiting.id, delivery: "unknown" });
    const decision = fakeDecision(mission.id, { state: "answered", answer_message_id: answer.id });
    const stale = fakeMessage(mission.id, "user", { ...target, run_id: "old", delivery: "rejected" });
    const lead = fakeMessage(mission.id, "user", { delivery: "unknown" });
    seedStore({ missions: [mission], tasks: [active, waiting], runs: [run], decisions: [decision],
      messages: [answer, last, lead, stale, pending, first] });
    const open = vi.fn();
    const list = (offline = false, filtered = true) => <TeamList missionId={mission.id} selectedTaskId={null}
      filter={filtered ? "done" : "waiting"} search={filtered ? "missing" : ""}
      disconnected={offline} onOpenInstructions={open} onSelectTask={vi.fn()} onFilterChange={vi.fn()} onSearchChange={vi.fn()} />;
    const view = renderUi(list());
    const items = () => Array.from(view.container.querySelectorAll<HTMLButtonElement>("[data-team-issue]"));
    const group = () => view.container.querySelector<HTMLDetailsElement>(".team-delivery-issues");
    try {
      expect(view.container.querySelector("[data-task-id]")).toBeNull();
      expect(group()?.querySelector("summary")?.textContent).toBe(t("missions.team.deliveryIssues", { count: 3 }));
      group()!.open = true;
      expect(items().map(button => button.dataset.teamIssue)).toEqual([first.id, pending.id, last.id]);
      expect(items()[0].textContent).toContain(t("missions.delivery.unknown"));
      expect(items()[1].textContent).toContain(t("missions.delivery.rejected"));
      click(items()[1]);
      expect(open).toHaveBeenCalledWith(waiting.id, undefined, {
        runId: null, messageId: pending.id, review: true, fromIssues: true,
      });
      view.rerender(list(true));
      expect(group()).toBeNull();
      view.rerender(list(false, false));
      expect(view.container.querySelector("[data-task-delivery]")?.getAttribute("data-delivery")).toBe("rejected");
      group()!.open = true;
      items()[0].focus();
      act(() => seedStore({ runs: [{ ...run, state: "stopping" }] }));
      expect(items().map(button => button.dataset.teamIssue)).toEqual([pending.id]);
      expect(document.activeElement).toBe(group()?.querySelector("summary"));
      items()[0].focus();
      act(() => seedStore({ messages: [fakeMessage(mission.id, "user", {
        target_task_id: waiting.id, delivery: "queued", supersedes_message_id: pending.id,
      })] }));
      expect(group()).toBeNull();
      expect(document.activeElement).toBe(view.container.querySelector("[data-testid=team-search]"));
      expect(view.container.querySelector("[data-task-delivery]")?.getAttribute("data-delivery")).toBe("queued");
    } finally { view.unmount(); }
  });

  it("대체된 지시와 결정 답변을 제외하고 전송 문제, 가장 오래 기다린 지시, 최근 전달 순으로 연결한다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const target = { target_task_id: task.id, run_id: run.id };
    const queued = fakeMessage(mission.id, "user", { ...target, delivery: "queued" });
    const later = fakeMessage(mission.id, "user", { ...target, delivery: "queued", created_at: "2026-09-13T01:01:00Z" });
    const issue = fakeMessage(mission.id, "user", { ...target, delivery: "rejected", created_at: "2026-09-13T01:02:00Z" });
    const success = fakeMessage(mission.id, "user", { ...target, created_at: "2026-09-13T01:03:00Z" });
    const answer = fakeMessage(mission.id, "user", { ...target, delivery: "unknown", created_at: "2026-09-13T01:04:00Z" });
    const old = fakeMessage(mission.id, "user", { ...target, run_id: "previous", delivery: "rejected" });
    const decision = fakeDecision(mission.id, { state: "answered", answer_message_id: answer.id });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision],
      messages: [answer, old, success, later, issue, queued] });
    const open = vi.fn();
    const list = (offline = false) => <TeamList missionId={mission.id} selectedTaskId={null} filter="all" search=""
      disconnected={offline} onOpenInstructions={open} onSelectTask={vi.fn()} onFilterChange={vi.fn()} onSearchChange={vi.fn()} />;
    const view = renderUi(list());
    const link = () => view.container.querySelector("[data-task-delivery]");
    try {
      expect(link()?.textContent).toContain(t("missions.delivery.rejected"));
      click(link());
      expect(open).toHaveBeenLastCalledWith(task.id, undefined, { runId: run.id, messageId: issue.id, review: true });
      act(() => seedStore({ messages: [{ ...success, supersedes_message_id: issue.id }] }));
      expect(link()?.textContent).toContain(t("missions.talk.queuedInstructions", { count: 2 }));
      click(link());
      expect(open).toHaveBeenLastCalledWith(task.id, undefined, { runId: run.id, messageId: queued.id, review: false });
      act(() => seedStore({ messages: [{ ...queued, delivery: "delivered" }, { ...later, delivery: "delivered" }] }));
      expect(link()?.textContent).toContain(t("missions.team.instructionDelivered"));
      click(link());
      expect(open).toHaveBeenLastCalledWith(task.id, undefined, { runId: run.id, messageId: success.id, review: false });
      view.rerender(list(true));
      expect(link()).toBeNull();
      view.rerender(list());
      act(() => seedStore({ runs: [{ ...run, state: "stopping" }] }));
      expect(link()).toBeNull();
    } finally { view.unmount(); }
  });

  it("편집 담당자의 현재 질문과 승인을 우선하고 다른 시도나 종료 중인 실행으로 지시를 연결하지 않는다", () => {
    const mission = fakeMission();
    const owner = fakeTask(mission.id, "running", { ordinal: 0 });
    const waiting = fakeTask(mission.id, "ready", { ordinal: 1 });
    owner.contract.allowed_paths = ["lib/"];
    waiting.contract.allowed_paths = ["lib/api.ts"];
    const run = fakeRun(mission.id, owner, "running");
    const request = { requesting_run_id: run.id, affected_task_ids: [owner.id] };
    const question = fakeDecision(mission.id, { ...request, kind: "product", blocking: false });
    const approval = fakeDecision(mission.id, { ...request, kind: "approval", blocking: true });
    const gate = fakeDecision(mission.id, { kind: "plan", blocking: true, affected_task_ids: [owner.id] });
    const previous = fakeDecision(mission.id, { ...request, kind: "approval", requesting_run_id: "previous" });
    seedStore({ missions: [mission], tasks: [owner, waiting], runs: [run], decisions: [previous, gate] });
    const instruct = vi.fn(), decide = vi.fn();
    useMissionUiStore.setState({ showFleetOutput: false });
    const handle = renderUi(<TeamList missionId={mission.id} filter="waiting" selectedTaskId={null} search=""
      onOpenInstructions={instruct} onOpenDecision={decide} onSelectTask={vi.fn()}
      onFilterChange={vi.fn()} onSearchChange={vi.fn()} />);
    const contact = () => handle.container.querySelector("[data-contact-owner]");
    try {
      expect(contact()?.textContent).toContain(t("missions.team.instructOwner"));
      click(contact());
      expect(instruct).toHaveBeenCalledWith(owner.id, waiting.id);
      act(() => seedStore({ decisions: [question, approval] }));
      expect(contact()?.textContent).toContain(t("missions.talk.reviewApproval"));
      click(contact());
      expect(decide).toHaveBeenLastCalledWith(approval.id);
      act(() => updateAnswer(question, { text: "아직 보내지 않은 내용" }));
      const more = handle.container.querySelector<HTMLDetailsElement>(".edit-wait-owner .chat-requests")!;
      const summary = more.querySelector("summary")!;
      expect(summary.textContent).toContain(t("missions.decision.draftCount", { count: 1 }));
      expect(summary.getAttribute("aria-label")).toContain(owner.title);
      expect(more.querySelector("button")).toBeNull();
      act(() => {
        more.open = true;
        more.dispatchEvent(new Event("toggle"));
      });
      const extra = more.querySelector("button")!;
      expect(more.querySelectorAll("button")).toHaveLength(1);
      expect(extra.textContent).toContain(t("missions.decision.resumeDraft"));
      expect(more.textContent).not.toContain("아직 보내지 않은 내용");
      expect(more.querySelector(".fleet-question-preview")).toBeNull();
      summary.focus();
      pressKey(summary, "ArrowDown");
      expect(document.activeElement).toBe(extra);
      click(extra);
      expect(decide).toHaveBeenLastCalledWith(question.id);
      extra.focus();
      act(() => seedStore({ decisions: [{ ...approval, state: "answered" }] }));
      expect(handle.container.querySelector(".edit-wait-owner .chat-requests")).toBeNull();
      expect(document.activeElement).toBe(contact());
      expect(contact()?.textContent).toContain(t("missions.decision.resumeDraft"));
      click(contact());
      expect(decide).toHaveBeenLastCalledWith(question.id);
      expect(instruct).toHaveBeenCalledTimes(1);
      act(() => seedStore({ runs: [{ ...run, state: "stopping" }] }));
      expect(contact()).toBeNull();
      expect(handle.container.querySelector("[data-team-owner]")).not.toBeNull();
      act(() => seedStore({ runs: [{ ...run, attempt: run.attempt + 1 }] }));
      expect(contact()).toBeNull();
    } finally {
      handle.unmount();
      updateAnswer(question, { text: "" });
    }
  });

  it("검색으로 담당자가 가려져도 겹치는 경로와 담당자를 연결하고 연결이 끊기면 이전 점유를 숨긴다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const owner = fakeTask(MISSION_ID, "running", { ordinal: 0 });
    const waiting = fakeTask(MISSION_ID, "ready", { ordinal: 1 });
    const sibling = fakeTask(MISSION_ID, "ready", { ordinal: 2 });
    owner.contract.allowed_paths = ["src/화면/item.ts", "src/화면/form.ts"].map(path => path.normalize("NFD"));
    waiting.contract.allowed_paths = ["src/화면/".normalize("NFD")];
    sibling.contract.allowed_paths = ["src/화면-kit/"];
    const run = fakeRun(MISSION_ID, owner, "running");
    seedStore({ missions: [mission], tasks: [owner, waiting, sibling], runs: [run] });
    const select = vi.fn();
    const view = (disconnected = false, search = "src\\화면\\form.ts") => <TeamList missionId={MISSION_ID} selectedTaskId={null}
      filter="waiting" search={search} disconnected={disconnected}
      onSelectTask={select} onFilterChange={vi.fn()} onSearchChange={vi.fn()} />;
    const handle = renderUi(view());
    try {
      expect(handle.container.querySelectorAll("[data-task-id]")).toHaveLength(1);
      expect(handle.container.querySelector("[data-task-id]")?.getAttribute("data-task-id")).toBe(waiting.id);
      expect(handle.container.textContent).toContain(t("missions.team.editWait"));
      expect(handle.container.querySelector(".edit-wait-scopes bdi")?.textContent?.normalize()).toBe("src/화면/form.ts");
      handle.rerender(view(false, "form.ts #2"));
      expect(handle.container.querySelectorAll("[data-team-owner]")).toHaveLength(1);
      click(handle.container.querySelector(".more-edit-paths button"));
      expect(handle.container.querySelector(".more-edit-paths li")?.textContent?.normalize()).toBe("src/화면/item.ts");
      click(handle.container.querySelector("[data-team-owner]"));
      expect(select).toHaveBeenCalledWith(owner.id, waiting.id);
      handle.rerender(view(true, "form.ts #2"));
      expect(handle.container.querySelector("[data-task-id]")).toBeNull();
      handle.rerender(view(true));
      expect(handle.container.querySelector("[data-team-owner]")).toBeNull();
      expect(handle.container.textContent).toContain(t("missions.office.unconfirmed"));
    } finally { handle.unmount(); }
  });

  it("복구 담당과 후속 대기를 구분하고 적용 전 계획은 완료 수와 완료 목록에서 제외한다", () => {
    const mission = fakeMission();
    const source = fakeTask(mission.id, "failed", { title: "Auth UI" });
    const run = fakeRun(mission.id, source, "failed");
    source.active_run_id = null;
    const dependent = fakeTask(mission.id, "blocked", { blocked_code: "dependency_failed", depends_on: [source.id] });
    const plan = fakeTask(mission.id, "succeeded", { role: "lead", kind: "plan", repair_cycle: 1,
      failure_repair_run_ids: [run.id] });
    const review = fakeDecision(mission.id, { kind: "plan", blocking: true, affected_task_ids: [plan.id] });
    const success = fakeTask(mission.id, "succeeded");
    const unrelated = fakeTask(mission.id, "failed");
    seedStore({ missions: [mission], tasks: [source, dependent, plan, success, unrelated,
      fakeTask(mission.id, "cancelled"), fakeTask(mission.id, "superseded")], runs: [run], decisions: [review] });
    const select = vi.fn();
    const decide = vi.fn();
    const view = (filter: TeamListProps["filter"]) => <TeamList missionId={mission.id} selectedTaskId={null}
      filter={filter} search="" onSelectTask={select} onOpenDecision={decide} onFilterChange={vi.fn()} onSearchChange={vi.fn()} />;
    const ui = renderUi(view("waiting"));
    const ids = () => Array.from(ui.container.querySelectorAll<HTMLElement>("[data-task-id]"), row => row.dataset.taskId);
    try {
      expect(ids()).toEqual([source.id, dependent.id]);
      expect(ui.container.textContent).toContain(t("missions.requiredRepair.assigned"));
      expect(ui.container.textContent).toContain(t("missions.blocked.awaitingDependency"));
      click(ui.container.querySelector("[data-team-repair]"));
      expect(select).toHaveBeenCalledWith(plan.id);
      ui.rerender(view("awaiting"));
      expect(ids()).toEqual([plan.id]);
      expect(ui.container.textContent).toContain(t("missions.requiredRepair.applyPending"));
      click(ui.container.querySelector(".mission-team-request"));
      expect(decide).toHaveBeenCalledWith(review.id);
      ui.rerender(view("done"));
      expect(ids()).toEqual([success.id]);
      expect(ui.container.querySelector(".counter-done")?.textContent).toBe(t("missions.team.doneCount", { count: 1 }));
      ui.rerender(view("all"));
      expect(ids()).toContain(unrelated.id);
      const separate = fakeDecision(mission.id, { kind: "recovery", affected_task_ids: [source.id] });
      act(() => seedStore({ decisions: [separate] }));
      expect(ui.container.querySelector("[data-team-repair]")).toBeNull();
      ui.rerender(view("awaiting"));
      expect(ids()).toEqual([source.id, plan.id]);
    } finally { ui.unmount(); }
  });

  it("05 §5 표의 상태 문구를 아이콘+텍스트로 표시한다", () => {
    seedTeam();
    const handle = renderUi(
      <TeamList
        missionId={MISSION_ID}
        selectedTaskId={null}
        filter="all"
        search=""
        onSelectTask={() => undefined}
        onFilterChange={() => undefined}
        onSearchChange={() => undefined}
      />,
    );
    const text = handle.container.textContent ?? "";
    expect(text).toContain(t("missions.taskStatus.running"));
    expect(text).toContain(t("missions.taskStatus.starting"));
    expect(text).toContain(t("missions.taskStatus.awaitingInput"));
    expect(text).toContain(t("missions.taskStatus.planned"));
    expect(text).toContain(t("missions.taskStatus.succeeded"));
    expect(text).toContain(t("missions.taskStatus.failed"));
    // 색 외 수단: 상태 글리프가 상태 클래스와 함께 렌더된다.
    const glyph = handle.container.querySelector(".mission-task-status.status-running");
    expect(glyph?.textContent).toBe("▶");
    handle.unmount();
  });

  it("카운터는 실행 N(live Run) · 완료 N(succeeded Task) · 결정 N(open Decision)", () => {
    seedTeam();
    // live Run은 starting 1 + running 1 = 2.
    const handle = renderUi(
      <TeamList
        missionId={MISSION_ID}
        selectedTaskId={null}
        filter="all"
        search=""
        onSelectTask={() => undefined}
        onFilterChange={() => undefined}
        onSearchChange={() => undefined}
      />,
    );
    const counters = handle.container.querySelector("[data-testid='team-counters']");
    expect(counters?.textContent).toContain(t("missions.team.liveCount", { count: 2 }));
    expect(counters?.textContent).toContain(t("missions.team.doneCount", { count: 1 }));
    expect(counters?.textContent).toContain(t("missions.team.decisionCount", { count: 1 }));
    handle.unmount();
  });
});

describe("TeamList 필터와 검색", () => {
  it("빈 목록과 조건 불일치를 구분하고 검색과 필터를 초기화하면 전체 목록을 복구한다", () => {
    function SearchableTeam() {
      const [filter, setFilter] = useState<TeamListProps["filter"]>("running");
      const [search, setSearch] = useState("문서화");
      return <TeamList missionId={MISSION_ID} selectedTaskId={null} onSelectTask={() => undefined}
        filter={filter} search={search} onFilterChange={setFilter} onSearchChange={setSearch} />;
    }
    const { container, unmount } = renderUi(<SearchableTeam />);
    const notice = () => container.querySelector(".mission-team-empty");
    try {
      expect(notice()?.textContent).toBe(t("missions.team.empty"));
      expect(notice()?.querySelector("button")).toBeNull();
      act(() => { seedTeam(); });
      expect(notice()?.textContent).not.toContain(t("missions.team.empty"));
      expect(notice()?.textContent).toContain(t("missions.team.noMatch"));
      const input = container.querySelector<HTMLInputElement>(".mission-team-search")!;
      const status = notice()!.querySelector('[role="status"]');
      expect(status?.textContent).toBe(t("missions.team.noMatch"));
      expect(document.getElementById(input.getAttribute("aria-describedby")!)).toBe(status);
      const reset = notice()!.querySelector("button");
      expect(reset?.textContent).toBe(t("missions.team.resetFilters"));
      reset!.focus();
      const onFocus = vi.fn(() => [input.value, input.getAttribute("aria-describedby"), status?.textContent]);
      input.addEventListener("focus", onFocus);
      click(reset);
      expect(onFocus).toHaveReturnedWith(["", null, ""]);
      expect(input.hasAttribute("aria-describedby")).toBe(false);
      expect(status?.isConnected).toBe(true);
      expect(status?.textContent).toBe("");
      expect(input?.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(container.querySelector('[data-testid="filter-all"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelectorAll('[data-testid="team-row"]')).toHaveLength(6);
    } finally {
      unmount();
    }
  });

  it("검색 결과가 없을 때 Esc는 조합 중인 입력과 상태 필터를 보존하고 검색어만 지운다", () => {
    seedTeam();
    function SearchableTeam() {
      const [filter, setFilter] = useState<TeamListProps["filter"]>("running");
      const [search, setSearch] = useState("missing");
      return <TeamList missionId={MISSION_ID} selectedTaskId={null} onSelectTask={() => undefined}
        filter={filter} search={search} onFilterChange={setFilter} onSearchChange={setSearch} />;
    }
    const { container, unmount } = renderUi(<SearchableTeam />);
    try {
      const input = container.querySelector<HTMLInputElement>(".mission-team-search")!;
      const escape = (isComposing: boolean) => act(() => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing }));
      });
      input.focus();
      escape(true);
      expect(input.value).toBe("missing");
      expect(container.querySelector(".mission-team-empty")?.textContent).toContain(t("missions.team.noMatch"));
      escape(false);
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(container.querySelector('[data-testid="filter-running"]')?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelectorAll('[data-testid="team-row"]')).toHaveLength(2);
    } finally {
      unmount();
    }
  });

  it("재시도 대기 중에는 새 배정으로 검색하고 이전 모델은 시도 이력에서 확인한다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const next = { ...compatibleBinding(), model_id: "current-model", effort: "high" };
    const task = fakeTask(MISSION_ID, "ready", { binding_id: next.id, ordinal: 2 });
    const previous = fakeRun(MISSION_ID, task, "failed", {
      binding_snapshot: { ...next, model_id: "previous-model", effort: "low" }, requested_model: "previous-model",
    });
    task.active_run_id = null;
    seedStore({ missions: [mission], tasks: [task], runs: [previous] });
    const view = (search: string, effort = next.effort) => <TeamList missionId={MISSION_ID} models={new Map([[next.id, { ...next, effort }]])}
      selectedTaskId={null} filter="all" search={search} onSelectTask={vi.fn()} onFilterChange={vi.fn()} onSearchChange={vi.fn()} />;
    const ui = renderUi(view("previous-model"));
    try {
      expect(ui.container.querySelector("[data-task-id]")).toBeNull();
      ui.rerender(view("codex high #03"));
      const row = ui.container.querySelector("[data-task-id]")!;
      expect(row.textContent).toContain("current-model");
      expect(row.textContent).not.toContain("previous-model");
      click(ui.container.querySelector("[data-testid=attempt-toggle]"));
      const history = ui.container.querySelector("[data-testid=attempt-list]")!;
      expect(history.textContent).toContain("previous-model");
      expect(history.textContent).toContain("Effort low");
      ui.rerender(view("high", "xhigh"));
      expect(ui.container.querySelector("[data-task-id]")).toBeNull();
      ui.rerender(view("#30"));
      expect(ui.container.querySelector("[data-task-id]")).toBeNull();
    } finally { ui.unmount(); }
  });

  it("진행 불가를 보고한 실행은 다음 시도가 성공해도 성공 체크로 바뀌지 않는다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const task = fakeTask(MISSION_ID, "succeeded", { attempt_count: 2 });
    const blocked = fakeRun(MISSION_ID, task, "succeeded", { attempt: 1 });
    const completed = fakeRun(MISSION_ID, task, "succeeded", { attempt: 2 });
    task.active_run_id = null;
    const decision = fakeDecision(MISSION_ID, {
      kind: "recovery", state: "answered", affected_task_ids: [task.id], requesting_run_id: blocked.id,
      options: [{ id: "change_model", label: "Change" }, { id: "stop_mission", label: "Stop" }],
    });
    seedStore({ missions: [mission], tasks: [task], runs: [blocked, completed], decisions: [decision] });
    const handle = renderTeam({ search: "" });
    try {
      click(handle.container.querySelector("[data-testid=attempt-toggle]"));
      const rows = handle.container.querySelectorAll("[data-testid=attempt-list] li");
      expect(rows[0].textContent).toContain(t("missions.blocked.providerBlocked"));
      expect(rows[0].textContent).not.toContain("✓");
      expect(rows[1].textContent).toContain("✓");
      act(() => seedStore({ decisions: [{ ...decision, affected_task_ids: ["different-task"] }] }));
      expect(rows[0].textContent).not.toContain(t("missions.blocked.providerBlocked"));
    } finally { handle.unmount(); }
  });

  it("새 시도가 도착하거나 사라지면 모델 검색 결과와 시도 이력을 갱신한다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const task = fakeTask(MISSION_ID, "failed");
    const first = fakeRun(MISSION_ID, task, "failed", { requested_model: "first-model" });
    const retry = { ...first, id: "retry", attempt: 2, observed_model: "retry-model", state: "succeeded" as const };
    seedStore({ missions: [mission], tasks: [{ ...task, active_run_id: null }], runs: [first] });
    const handle = renderTeam({ search: "retry-model" });
    const row = () => handle.container.querySelector("[data-testid='team-row']");
    try {
      expect(row()).toBeNull();
      // 새 시도는 할 일의 시도 횟수와 함께 도착한다 — 어긋난 실행은 실패한 할 일의 현재 모델이 아니다.
      act(() => seedStore({ tasks: [{ ...task, active_run_id: null, attempt_count: 2 }], runs: [retry] }));
      expect(row()?.textContent).toContain("retry-model");
      click(handle.container.querySelector("[data-testid='attempt-toggle']")!);
      const history = [...handle.container.querySelectorAll("[data-testid='attempt-list'] li")];
      expect(history.map(entry => entry.className)).toEqual(["run-state-failed", "run-state-succeeded"]);
      act(() => {
        seedStore({ tasks: [{ ...task, active_run_id: null }] });
        useMissionStore.setState({ runs: { [first.id]: first } });
      });
      expect(row()).toBeNull();
    } finally {
      handle.unmount();
    }
  });

  it("실행 중 필터는 running task만 남긴다", () => {
    seedTeam();
    const handle = renderUi(
      <TeamList
        missionId={MISSION_ID}
        selectedTaskId={null}
        filter="running"
        search=""
        onSelectTask={() => undefined}
        onFilterChange={() => undefined}
        onSearchChange={() => undefined}
      />,
    );
    const rows = handle.container.querySelectorAll("[data-testid='team-row']");
    expect(rows.length).toBe(2);
    expect(handle.container.textContent).not.toContain(t("missions.taskStatus.planned"));
    handle.unmount();
  });

  it("2,000건에서 연속 검색과 필터 전환 시 전체 작업의 역할명을 다시 계산하지 않는다", () => {
    const tasks = Array.from({ length: 2000 }, (_, i) =>
      fakeTask(MISSION_ID, i % 2 ? "running" : "planned", { title: "결제 API 작업 " + i }));
    seedStore({ missions: [fakeMission({ id: MISSION_ID })], tasks });
    const view = (search: string, filter: TeamListProps["filter"]) =>
      <TeamList missionId={MISSION_ID} selectedTaskId={null} filter={filter} search={search}
        onSelectTask={() => undefined} onFilterChange={() => undefined} onSearchChange={() => undefined} />;
    const ui = renderUi(view("결제", "all"));
    const role = vi.spyOn(labels, "roleLabel");
    try {
      ui.rerender(view("결제 199", "all"));
      expect(ui.container.querySelectorAll("[data-testid=team-row]")).toHaveLength(12);
      ui.rerender(view("결제 199", "running"));
      expect(ui.container.querySelectorAll("[data-testid=team-row]")).toHaveLength(7);
      expect(role.mock.calls.length).toBeLessThanOrEqual(12 + 7);
    } finally {
      role.mockRestore();
      ui.unmount();
    }
  });

  it("할 일 검색은 제목과 모델에 걸친 단어를 같은 행에서 모두 찾는다", () => {
    const { running } = seedTeam();
    const view = (search: string) => <TeamList missionId={MISSION_ID} selectedTaskId={null} filter="all" search={search}
      onSelectTask={() => undefined} onFilterChange={() => undefined} onSearchChange={() => undefined} />;
    const ui = renderUi(view("  glm-5.3   API  "));
    const matches = () => Array.from(ui.container.querySelectorAll("[data-testid=team-row]"), row => row.getAttribute("data-task-id"));
    try {
      expect(matches()).toEqual([running.id]);
      ui.rerender(view("API Claude-Sonnet-4"));
      expect(matches()).toEqual([]);
      ui.rerender(view("구현  api".normalize("NFD")));
      expect(matches()).toEqual([running.id]);
    } finally {
      ui.unmount();
    }
  });

  it("검색은 제목·모델로 좁힌다", () => {
    seedTeam();
    const handle = renderUi(
      <TeamList
        missionId={MISSION_ID}
        selectedTaskId={null}
        filter="all"
        search="GLM-5.3"
        onSelectTask={() => undefined}
        onFilterChange={() => undefined}
        onSearchChange={() => undefined}
      />,
    );
    const rows = handle.container.querySelectorAll("[data-testid='team-row']");
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toContain("API 구현");
    handle.unmount();
  });
  it("NFD 한글 제목도 NFC 검색어로 찾는다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const task = fakeTask(MISSION_ID, "running", { title: "문서화".normalize("NFD") });
    seedStore({ missions: [mission], tasks: [task] });
    const view = (search: string) => <TeamList missionId={MISSION_ID} selectedTaskId={null} filter="all" search={search}
      onSelectTask={() => undefined} onFilterChange={() => undefined} onSearchChange={() => undefined} />;
    const handle = renderUi(view("문서화"));
    expect(handle.container.querySelectorAll("[data-testid='team-row']")).toHaveLength(1);
    handle.rerender(view(""));
    expect(handle.container.querySelectorAll("[data-testid='team-row']")).toHaveLength(1);
    handle.unmount();
  });
});

describe("TeamList 상한과 더보기(05 §5: 12+ 행)", () => {
  it("12행까지만 그리고 더보기로 노출한다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const tasks = Array.from({ length: 15 }, () => fakeTask(MISSION_ID, "planned"));
    seedStore({ missions: [mission], tasks });
    const handle = renderUi(
      <TeamList
        missionId={MISSION_ID}
        selectedTaskId={null}
        filter="all"
        search=""
        onSelectTask={() => undefined}
        onFilterChange={() => undefined}
        onSearchChange={() => undefined}
      />,
    );
    expect(handle.container.querySelectorAll("[data-testid='team-row']").length).toBe(12);
    click(handle.container.querySelector("[data-testid='team-more']") as Element);
    expect(handle.container.querySelectorAll("[data-testid='team-row']").length).toBe(15);
    handle.unmount();
  });
});

describe("TeamList 정렬 안정성(05 §5: 재정렬 금지)", () => {
  it("상태가 바뀌어도 plan ordinal 순서를 유지한다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const first = fakeTask(MISSION_ID, "planned", { ordinal: 1, title: "첫째" });
    const second = fakeTask(MISSION_ID, "planned", { ordinal: 2, title: "둘째" });
    seedStore({ missions: [mission], tasks: [first, second] });
    const handle = renderUi(
      <TeamList
        missionId={MISSION_ID}
        selectedTaskId={null}
        filter="all"
        search=""
        onSelectTask={() => undefined}
        onFilterChange={() => undefined}
        onSearchChange={() => undefined}
      />,
    );
    const titles = () =>
      [...handle.container.querySelectorAll(".mission-task-title")].map((node) => node.textContent);
    expect(titles()).toEqual(["첫째", "둘째"]);
    // 상태만 바뀌면(성공) — 순서는 그대로.
    act(() => useMissionStore.setState((state) => ({
      tasks: { ...state.tasks, [second.id]: { ...state.tasks[second.id], state: "succeeded" } },
    })));
    expect(titles()).toEqual(["첫째", "둘째"]);
    handle.unmount();
  });
});

describe("TeamList 키보드 선택", () => {
  it("마지막 표시 행에서 ArrowDown으로 다음 12행을 펼치고 첫 추가 행으로 이동한다", () => {
    const tasks = Array.from({ length: 25 }, (_, ordinal) => fakeTask(MISSION_ID, "planned", { ordinal }));
    seedStore({ missions: [fakeMission({ id: MISSION_ID })], tasks });
    const onSelectTask = vi.fn();
    const handle = renderTeam({ onSelectTask });
    try {
      const rows = () => handle.container.querySelectorAll<HTMLButtonElement>("[data-task-id]");
      const move = (index: number, key: string) => {
        act(() => { rows()[index].dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
      };
      expect(rows()).toHaveLength(12);
      rows()[11].focus();
      move(11, "ArrowDown");
      expect(onSelectTask.mock.calls).toEqual([[tasks[12].id]]);
      expect(rows()).toHaveLength(24);
      expect(document.activeElement).toBe(rows()[12]);
      move(12, "ArrowUp");
      expect(document.activeElement).toBe(rows()[11]);
      move(23, "ArrowDown");
      expect(rows()).toHaveLength(25);
      expect(document.activeElement).toBe(rows()[24]);
      expect(handle.container.querySelector("[data-testid='team-more']")).toBeNull();
    } finally { handle.unmount(); }
  });

  it.each([
    ["ArrowDown", 3],
    ["ArrowUp", 1],
  ] as const)("Tab으로 다른 행에 초점을 옮긴 뒤 %s 키를 누르면 그 행의 이웃을 선택한다", (key, next) => {
    const { running } = seedTeam();
    const onSelectTask = vi.fn();
    const handle = renderTeam({ selectedTaskId: running.id, onSelectTask });
    try {
      const rows = handle.container.querySelectorAll<HTMLButtonElement>("[data-task-id]");
      expect(rows[0].getAttribute("aria-current")).toBe("true");
      rows[2].focus();
      expect(onSelectTask).not.toHaveBeenCalled();
      rows[2].dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      expect(onSelectTask.mock.calls).toEqual([[rows[next].dataset.taskId]]);
      expect(document.activeElement).toBe(rows[next]);
    } finally { handle.unmount(); }
  });

  it("ArrowDown으로 선택이 이동한다", () => {
    const seeded = seedTeam();
    let selected: string | null = null;
    const handle = renderUi(
      <TeamList
        missionId={MISSION_ID}
        selectedTaskId={null}
        filter="all"
        search=""
        onSelectTask={(taskId) => {
          selected = taskId;
        }}
        onFilterChange={() => undefined}
        onSearchChange={() => undefined}
      />,
    );
    const list = handle.container.querySelector("[data-testid='team-list']") as HTMLElement;
    list.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
    );
    expect(selected).toBe(seeded.running.id);
    handle.unmount();
  });

  it("Home/End로 첫·마지막 행을 고르고 초점을 옮긴다 — 알림 패널·셸 선택기와 같다", () => {
    // 예전에는 화살표만 받아 Home/End가 아무 일도 하지 않았다(목록이 길면 끝까지 화살표를 눌러야 했다).
    seedTeam();
    let selected: string | null = null;
    const handle = renderTeam({ onSelectTask: (taskId) => { selected = taskId; } });
    const ids = [...handle.container.querySelectorAll<HTMLElement>("[data-task-id]")].map((node) => node.dataset.taskId);
    expect(ids.length).toBeGreaterThan(2);
    const list = handle.container.querySelector("[data-testid='team-list']") as HTMLElement;
    const press = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      list.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(press("End")).toBe(true);
    expect(selected).toBe(ids[ids.length - 1]);
    expect((document.activeElement as HTMLElement | null)?.dataset.taskId).toBe(ids[ids.length - 1]);
    expect(press("Home")).toBe(true);
    expect(selected).toBe(ids[0]);
    expect((document.activeElement as HTMLElement | null)?.dataset.taskId).toBe(ids[0]);
    handle.unmount();
  });
});

function renderTeam(overrides: Partial<TeamListProps> = {}) {
  return renderUi(
    <TeamList
      missionId={MISSION_ID}
      selectedTaskId={null}
      filter="all"
      search=""
      onSelectTask={() => undefined}
      onFilterChange={() => undefined}
      onSearchChange={() => undefined}
      {...overrides}
    />,
  );
}

function extraOf(container: HTMLElement, title: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>("[data-testid='team-row']")].find(
    (node) => node.querySelector(".mission-task-title")?.textContent === title,
  );
  return row?.parentElement?.querySelector<HTMLElement>("[data-testid='team-row-extra']") as HTMLElement;
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe("TeamList 응답 필요 필터(열린 결정 기준)", () => {
  it("실행이 승인을 기다리면 실행 중 목록에서 빼고 응답 필요에서 현재 요청을 연다", () => {
    const task = fakeTask(MISSION_ID, "running");
    const peer = fakeTask(MISSION_ID, "running");
    const run = fakeRun(MISSION_ID, task, "awaiting_input");
    const approval = fakeDecision(MISSION_ID, { kind: "approval", requesting_run_id: run.id, affected_task_ids: [task.id] });
    const stale = { ...approval, id: "earlier", requesting_run_id: "prior-run" };
    seedStore({ missions: [fakeMission({ id: MISSION_ID })], tasks: [task, peer],
      runs: [run, fakeRun(MISSION_ID, peer, "running")], decisions: [stale, approval] });
    const active = renderTeam({ filter: "running" });
    try {
      expect(active.container.querySelectorAll(".mission-task-title")).toHaveLength(1);
      expect(active.container.querySelector(".mission-task-title")?.textContent).toBe(peer.title);
    } finally { active.unmount(); }
    const onOpenDecision = vi.fn();
    const handle = renderTeam({ filter: "awaiting", onOpenDecision });
    try {
      expect(handle.container.querySelector(".mission-task-state-label")?.textContent).toBe(t("missions.taskStatus.awaitingInput"));
      const extra = extraOf(handle.container, task.title);
      expect(extra.querySelector("[data-testid=running-activity]")).toBeNull();
      click(extra.querySelector("button"));
      expect(onOpenDecision).toHaveBeenCalledWith(approval.id);
      act(() => seedStore({ decisions: [{ ...approval, state: "answered" }] }));
      expect(handle.container.querySelector(".mission-task-title")).toBeNull();
    } finally { handle.unmount(); }
  });

  it("열린 결정이 영향을 주는 할 일만 남긴다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const waitingInput = fakeTask(MISSION_ID, "awaiting_input", { title: "입력 대기" });
    const costBlocked = fakeTask(MISSION_ID, "blocked", { title: "비용 대기", blocked_code: "cost_limit" });
    const answered = fakeTask(MISSION_ID, "blocked", { title: "이미 답함" });
    seedStore({
      missions: [mission],
      tasks: [waitingInput, costBlocked, answered],
      decisions: [
        fakeDecision(MISSION_ID, { affected_task_ids: [costBlocked.id] }),
        fakeDecision(MISSION_ID, { state: "answered", affected_task_ids: [answered.id] }),
      ],
    });
    const handle = renderTeam({ filter: "awaiting" });
    const titles = [...handle.container.querySelectorAll(".mission-task-title")].map((node) => node.textContent);
    expect(titles).toEqual(["비용 대기"]);
    handle.unmount();
  });
});

describe("TeamList 보조 정보(05 §5)", () => {
  it("실패한 작업에 로컬 재시도 잔여 횟수를 표시하지 않는다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    mission.policy = { ...mission.policy, max_attempts_per_task: 5 };
    const failed = fakeTask(MISSION_ID, "failed", { title: "배포", attempt_count: 2 });
    seedStore({ missions: [mission], tasks: [failed] });
    const handle = renderTeam();
    expect(handle.container.querySelector("[data-testid='retry-left']")).toBeNull();
    handle.unmount();
  });

  it("시작되지 않은 로컬 실행에도 재시도 잔여 횟수를 표시하지 않는다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    mission.policy = { ...mission.policy, max_attempts_per_task: 3 };
    const failed = fakeTask(MISSION_ID, "failed", { title: "통합", attempt_count: 3 });
    const unstarted = fakeRun(MISSION_ID, failed, "failed", {
      binding_snapshot: null,
      retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null },
    });
    failed.active_run_id = null;
    seedStore({ missions: [mission], tasks: [failed], runs: [unstarted] });
    const handle = renderTeam();
    expect(handle.container.querySelector("[data-testid='retry-left']")).toBeNull();
    handle.unmount();
  });

  it("선행 작업 실패는 이유와 실패한 선행 할 일 링크를 보이고, 링크는 그 할 일을 선택한다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const upstream = fakeTask(MISSION_ID, "failed", { title: "스키마 변경" });
    const ok = fakeTask(MISSION_ID, "succeeded", { title: "조사" });
    const blocked = fakeTask(MISSION_ID, "blocked", {
      title: "API 연결",
      blocked_code: "dependency_failed",
      depends_on: [ok.id, upstream.id],
    });
    const unknown = fakeTask(MISSION_ID, "blocked", { title: "기타", blocked_code: "recovery_held" });
    seedStore({ missions: [mission], tasks: [upstream, ok, blocked, unknown] });
    let selected: string | null = null;
    const handle = renderTeam({ onSelectTask: (taskId) => { selected = taskId; } });
    const reason = extraOf(handle.container, "API 연결").querySelector("[data-testid='blocked-reason']");
    expect(reason?.textContent).toContain(blockedReasonLabel(t, "dependency_failed"));
    const links = reason?.querySelectorAll("[data-testid='dependency-link']") ?? [];
    expect([...links].map((link) => link.textContent)).toEqual(["스키마 변경"]);
    click(links[0]);
    expect(selected).toBe(upstream.id);
    expect(extraOf(handle.container, "기타").textContent).toContain(blockedReasonLabel(t, "recovery_held"));
    expect(extraOf(handle.container, "기타").textContent).not.toContain("recovery_held");
    handle.unmount();
  });

  it("선행 작업 제목을 갱신하면 의존 링크는 바뀌고 무관한 완료 300행은 다시 그리지 않는다", () => {
    const completed = Array.from({ length: 300 }, () => fakeTask(MISSION_ID, "succeeded"));
    const upstream = fakeTask(MISSION_ID, "failed", { title: "이전 제목" });
    const blocked = fakeTask(MISSION_ID, "blocked", { blocked_code: "dependency_failed", depends_on: [upstream.id] });
    seedStore({ missions: [fakeMission({ id: MISSION_ID })], tasks: [...completed, upstream, blocked] });
    const handle = renderTeam({ selectedTaskId: blocked.id });
    const display = vi.spyOn(labels, "taskStatusDisplay");
    try {
      expect(handle.container.querySelectorAll('[data-testid="team-row"]')).toHaveLength(302);
      const link = () => handle.container.querySelector('[data-testid="dependency-link"]')?.textContent;
      expect(link()).toBe("이전 제목");
      act(() => useMissionStore.setState(state => ({
        tasks: { ...state.tasks, [upstream.id]: { ...upstream, title: "최신 제목" } },
      })));
      expect(link()).toBe("최신 제목");
      expect(display.mock.calls.filter(([task]) => typeof task !== "string" && task.state === "succeeded")).toHaveLength(0);
    } finally {
      display.mockRestore();
      handle.unmount();
    }
  });

  it("검색 중 실행 한 건의 모델을 동기화할 때 나머지 199행의 검색 문자열과 화면을 다시 만들지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ id: MISSION_ID });
    const completed = Array.from({ length: 199 }, () => fakeTask(MISSION_ID, "succeeded"));
    const running = fakeTask(MISSION_ID, "running");
    const run = fakeRun(MISSION_ID, running, "running");
    const tasks = [...completed, running];
    seedStore({ missions: [mission], tasks, runs: [run] });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      snapshot_id: "updated", mission_id: MISSION_ID, at_seq: "10", revision: mission.revision,
      next_cursor: null, expires_at: mission.created_at,
      entities: [
        { kind: "mission", value: mission },
        ...structuredClone(tasks).map(value => ({ kind: "task" as const, value })),
        { kind: "run", value: { ...run, observed_model: "updated-model" } },
      ],
    });
    const stop = startMissionSync(client);
    const handle = renderTeam({ selectedTaskId: running.id, search: "API" });
    const display = vi.spyOn(labels, "taskStatusDisplay");
    const role = vi.spyOn(labels, "roleLabel");
    try {
      expect(handle.container.querySelectorAll('[data-testid="team-row"]')).toHaveLength(200);
      await act(async () => useMissionStore.getState().syncMission(MISSION_ID));
      expect(handle.container.querySelector('[aria-current="true"]')?.textContent).toContain("updated-model");
      expect(display.mock.calls.filter(([task]) => typeof task !== "string" && task.state === "succeeded")).toHaveLength(0);
      // 변경된 작업의 검색 문자열과 행 제목에서만 역할명이 필요하다.
      expect(role.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      role.mockRestore();
      display.mockRestore();
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it("실행 시간 갱신 때 펼쳐진 목록의 완료 행을 다시 그리지 않는다", () => {
    vi.useFakeTimers();
    const display = vi.spyOn(labels, "taskStatusDisplay");
    const completed = Array.from({ length: 300 }, () => fakeTask(MISSION_ID, "succeeded"));
    const running = fakeTask(MISSION_ID, "running");
    const run = fakeRun(MISSION_ID, running, "running", {
      started_at: minutesAgo(5),
      last_activity_at: new Date(Date.now() - 150_000).toISOString(),
    });
    seedStore({ missions: [fakeMission({ id: MISSION_ID })], tasks: [...completed, running], runs: [run] });
    const handle = renderTeam({ selectedTaskId: running.id });
    try {
      expect(handle.container.querySelectorAll('[data-testid="team-row"]')).toHaveLength(completed.length + 1);
      const activity = () => handle.container.querySelector('[data-testid="running-activity"]');
      expect(activity()?.getAttribute("data-stale")).toBe("false");
      const completedRenders = () => display.mock.calls.filter(([task]) => typeof task !== "string" && task.state === "succeeded").length;
      expect(completedRenders()).toBeGreaterThanOrEqual(completed.length);
      display.mockClear();
      act(() => { vi.advanceTimersByTime(30_000); });
      expect(activity()?.getAttribute("data-stale")).toBe("true");
      expect(completedRenders()).toBe(0);
    } finally {
      handle.unmount();
      display.mockRestore();
      vi.useRealTimers();
    }
  });

  it("활동이 3분 이상 없을 때만 상태 확인 중, 그 전에는 실행 중 경과를 보인다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const fresh = fakeTask(MISSION_ID, "running", { title: "활발" });
    const freshRun = fakeRun(MISSION_ID, fresh, "running", { started_at: minutesAgo(5), last_activity_at: minutesAgo(1) });
    const quiet = fakeTask(MISSION_ID, "running", { title: "조용" });
    const quietRun = fakeRun(MISSION_ID, quiet, "running", { started_at: minutesAgo(10), last_activity_at: minutesAgo(4) });
    seedStore({ missions: [mission], tasks: [fresh, quiet], runs: [freshRun, quietRun] });
    const handle = renderTeam();
    const freshText = extraOf(handle.container, "활발").querySelector("[data-testid='running-activity']");
    expect(freshText?.getAttribute("data-stale")).toBe("false");
    expect(freshText?.textContent).toBe(
      t("missions.team.runningFor", { elapsed: t("missions.team.elapsedMinutes", { minutes: 5 }) }),
    );
    const quietText = extraOf(handle.container, "조용").querySelector("[data-testid='running-activity']");
    expect(quietText?.getAttribute("data-stale")).toBe("true");
    expect(quietText?.textContent).toBe(t("missions.team.staleActivity", { minutes: 4 }));
    handle.unmount();
  });

  it("작업이 일시정지면 대기 이유가 계속 실행을 기다린다고 말한다", () => {
    const mission = fakeMission({ id: MISSION_ID, state: "paused" });
    const ready = fakeTask(MISSION_ID, "ready", { title: "대기 중" });
    seedStore({ missions: [mission], tasks: [ready] });
    const handle = renderTeam();
    expect(extraOf(handle.container, "대기 중").querySelector("[data-testid='ready-reason']")?.textContent).toBe(
      t("missions.team.pausedReady"),
    );
    act(() => {
      useMissionStore.setState((state) => ({
        missions: { ...state.missions, [MISSION_ID]: { ...state.missions[MISSION_ID], state: "running" } },
      }));
    });
    const reason = extraOf(handle.container, "대기 중").querySelector("[data-testid='ready-reason']")?.textContent ?? "";
    expect(reason).toBe(t("missions.team.readyReason"));
    expect(reason.toLowerCase()).not.toContain("slot");
    handle.unmount();
  });

  it("시도 이력에 표시할 기록이 없으면 안내하고 기록이 도착하면 펼친 채 갱신한다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const task = fakeTask(MISSION_ID, "failed", { attempt_count: 2, active_run_id: null });
    seedStore({ missions: [mission], tasks: [task] });
    const handle = renderTeam();
    try {
      const toggle = handle.container.querySelector<HTMLButtonElement>('[data-testid="attempt-toggle"]')!;
      toggle.focus();
      click(toggle);
      const history = () => handle.container.querySelector('[data-testid="attempt-list"]');
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(history()?.querySelector('[role="status"]')?.textContent).toBe("표시할 실행 기록이 없습니다.");
      act(() => seedStore({ runs: [fakeRun(MISSION_ID, task, "failed", { attempt: 2 })] }));
      expect(history()?.querySelector('[role="status"]')).toBeNull();
      expect(history()?.textContent).toContain(runStateLabel(t, "failed"));
      expect(document.activeElement).toBe(toggle);
    } finally { handle.unmount(); }
  });

  it("시도 이력의 실행 상태는 원문 대신 사람 문구로 보인다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const task = fakeTask(MISSION_ID, "running", { title: "재시도", attempt_count: 2 });
    const first = fakeRun(MISSION_ID, task, "interrupted", { attempt: 1 });
    const second = fakeRun(MISSION_ID, task, "running", { attempt: 2 });
    seedStore({ missions: [mission], tasks: [task], runs: [first, second] });
    const handle = renderTeam();
    click(handle.container.querySelector("[data-testid='attempt-toggle']") as Element);
    const history = handle.container.querySelector("[data-testid='attempt-list']")?.textContent ?? "";
    expect(history).toContain(runStateLabel(t, "interrupted"));
    expect(history).not.toContain("interrupted");
    handle.unmount();
  });
});

describe("TeamList 실험적 연결(계약 A)", () => {
  it("실험적 연결로 실행한 시도가 있는 행에만 작은 '실험적' 배지와 툴팁을 보인다", () => {
    const mission = fakeMission({ id: MISSION_ID });
    const experimental = compatibleBinding();
    experimental.capabilities.cancel = { supported: true, reason_code: "experimental_opt_in" };
    const flagged = fakeTask(MISSION_ID, "running", { title: "실험 연결 작업", attempt_count: 2 });
    const firstAttempt = fakeRun(MISSION_ID, flagged, "failed", { attempt: 1, binding_snapshot: experimental });
    const secondAttempt = fakeRun(MISSION_ID, flagged, "running", { attempt: 2, binding_snapshot: compatibleBinding() });
    const plain = fakeTask(MISSION_ID, "running", { title: "일반 작업" });
    const plainRun = fakeRun(MISSION_ID, plain, "running", { binding_snapshot: compatibleBinding() });
    seedStore({ missions: [mission], tasks: [flagged, plain], runs: [firstAttempt, secondAttempt, plainRun] });
    const handle = renderUi(
      <TeamList
        missionId={MISSION_ID}
        selectedTaskId={null}
        filter="all"
        search=""
        onSelectTask={() => undefined}
        onFilterChange={() => undefined}
        onSearchChange={() => undefined}
      />,
    );
    const row = (taskId: string) => handle.container.querySelector<HTMLElement>(`[data-task-id="${taskId}"]`)!;
    const badge = row(flagged.id).querySelector("[data-testid=team-row-experimental]")!;
    expect(badge.textContent).toContain(t("missions.experimental.badge"));
    expect(badge.getAttribute("title")).toBe(t("missions.experimentalRun.tooltip"));
    expect(row(plain.id).querySelector("[data-testid=team-row-experimental]")).toBeNull();
    handle.unmount();
  });
});
