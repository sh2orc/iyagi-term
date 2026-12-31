/**
 * ResultReview 시험(05 §9): 확정 체크리스트·직접 확인·확정 요청·결과 가져오기·버리기.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { ResultReview, type ResultReviewProps } from "./ResultReview";
import { RpcClientError } from "../daemon/client";
import { getMissionClient } from "./clientAccess";
import * as manifestUtils from "./manifest";
import {
  click,
  compatibleBinding,
  fakeCandidate,
  fakeDecision,
  fakeMission,
  fakeRef,
  fakeRun,
  fakeTask,
  fakeVerification,
  flushAsync,
  installMockClient,
  pressKey,
  renderUi,
  resetAllMissionState,
  seedStore,
  uploadMockText,
} from "./testSupport";
import type { InputIntegrity } from "../../generated/InputIntegrity";
import type { Mission } from "../../generated/Mission";
import type { MissionAcceptParams } from "../../generated/MissionAcceptParams";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import { startMissionSync, useMissionStore } from "./store";
import { useI18nStore, t } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import type { WorkspaceCleanupParams } from "../../generated/WorkspaceCleanupParams";
import type { WorkspaceCleanupResult } from "../../generated/WorkspaceCleanupResult";
import type { WorkspaceUsageParams } from "../../generated/WorkspaceUsageParams";
import type { WorkspaceUsageResult } from "../../generated/WorkspaceUsageResult";

const MUTATION = { mission_id: "", revision: "6", event_seq: "6", entity_ids: [] };

beforeEach(() => {
  resetAllMissionState();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function q<T extends HTMLElement = HTMLElement>(root: ParentNode, testId: string): T | null {
  return root.querySelector<T>(`[data-testid="${testId}"]`);
}

/** 확정 대기 + 검증(기본 observed) 통과 + 리뷰 완료 + human check 1건. */
async function stage(options: { integrity?: InputIntegrity; mission?: Partial<Mission> } = {}) {
  const mission = fakeMission({ phase: "awaiting_acceptance", state: "running", ...options.mission });
  const candidate = fakeCandidate(mission.id, { created_at: "2026-09-13T02:00:00.000Z" });
  mission.candidate_id = candidate.id;
  const verifyTask = fakeTask(mission.id, "succeeded", { kind: "verify", role: null, title: "verify: 단위 시험" });
  verifyTask.contract.verification_ids = ["vcmd-1"];
  const verifyRun = fakeRun(mission.id, verifyTask, "succeeded");
  verifyTask.active_run_id = null;
  const verification = fakeVerification(mission.id, candidate.id, {
    task_id: verifyTask.id,
    run_id: verifyRun.id,
    input_integrity: options.integrity ?? "observed",
  });
  const reviewTask = fakeTask(mission.id, "succeeded", { kind: "review", role: "reviewer", title: "독립 리뷰" });
  const client = getMissionClient();
  const reviewRun = fakeRun(mission.id, reviewTask, "succeeded", {
    started_at: "2026-09-13T02:05:00.000Z",
    result_ref: client ? await uploadMockText(client, JSON.stringify({
      kind: "review", candidate_id: candidate.id, findings: [], report_ref: fakeRef("0"),
    })) : fakeRef(),
  });
  reviewTask.active_run_id = null;
  seedStore({
    missions: [mission],
    candidates: [candidate],
    tasks: [verifyTask, reviewTask],
    runs: [verifyRun, reviewRun],
    verifications: [verification],
  });
  return { mission, candidate, verifyTask, verification, reviewTask, reviewRun };
}

function render(mission: Mission, extra: Partial<ResultReviewProps> = {}) {
  const props: ResultReviewProps = { mission, onRefresh: () => undefined, ...extra };
  return renderUi(<ResultReview {...props} />);
}

it.each(["verification", "findings"] as const)("팀 관제에서 연 %s 섹션에 처음 한 번만 초점을 둔다", async initialSection => {
  const { mission } = await stage();
  const ui = render(mission, { initialSection });
  try {
    const heading = ui.container.querySelector(`[data-anchor="${initialSection}"] > h4`);
    expect(document.activeElement).toBe(heading);
    const summary = ui.container.querySelector<HTMLElement>(".mission-result-header h3")!;
    act(() => summary.focus());
    ui.rerender(<ResultReview mission={{ ...mission, revision: "6" }} onRefresh={vi.fn()} initialSection={initialSection} />);
    expect(document.activeElement).toBe(summary);
  } finally { ui.unmount(); }
});

it.each([true, false])("팀 관제에서 연 지적의 후보 일치 여부(%s)에 따라 지적 또는 섹션에 초점을 둔다", async sameCandidate => {
  const { mission, candidate, reviewRun } = await stage();
  const finding = {
    id: "finding-2", mission_id: mission.id, candidate_id: candidate.id, reviewer_run_id: reviewRun.id,
    severity: "major", path: "src/login.ts", line: 14, evidence_ref: fakeRef(), requirement_id: null,
    resolution: "open", resolution_ref: null,
  } as const;
  useMissionStore.setState({ findings: {
    "finding-1": { ...finding, id: "finding-1" }, [finding.id]: finding,
  } });
  const ui = render(mission, { initialSection: {
    section: "findings", candidateId: sameCandidate ? candidate.id : "previous", anchor: "finding:" + finding.id,
  } });
  try {
    const selector = sameCandidate ? 'li[data-anchor="finding:finding-2"]' : '[data-anchor="findings"] > h4';
    expect(document.activeElement).toBe(ui.container.querySelector(selector));
  } finally { ui.unmount(); }
});

/** 활성화된 직접 확인 체크박스를 모두 체크한다. */
function checkAllConfirmations(root: HTMLElement): void {
  for (const input of root.querySelectorAll<HTMLInputElement>('[data-testid="human-confirmations"] input[type="checkbox"]')) {
    if (!input.disabled && !input.checked) click(input);
  }
}

describe("확정 체크리스트와 직접 확인", () => {
  it("늦게 도착한 이전 실행 결과가 교체된 리뷰의 보고서와 완료 판정을 덮어쓰지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const { mission, reviewRun } = await stage({ integrity: "enforced" });
    const replacement = await uploadMockText(client, JSON.stringify({
      kind: "review", candidate_id: "another-candidate", findings: [], report_ref: fakeRef("0"),
    }));
    const read = client.artifactRead.bind(client);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === reviewRun.result_ref!.id) await wait;
      return read(params);
    });
    const ui = render(mission);
    try {
      const row = q(ui.container, "checklist-review")!;
      expect(row.textContent).toContain(t("missions.flow.reviewEvidence.loading"));
      act(() => seedStore({ runs: [{ ...reviewRun, result_ref: replacement }] }));
      await flushAsync();
      expect(row.textContent).toContain(t("missions.flow.reviewEvidence.other"));
      release();
      await flushAsync();
      expect(row.dataset.ok).toBe("false");
      expect(row.textContent).toContain(t("missions.flow.reviewEvidence.other"));
      expect(ui.container.querySelector(".mission-review-report")).toBeNull();
    } finally { release(); ui.unmount(); client.dispose(); }
  });

  it("리뷰 기록을 읽지 못하면 재시도할 수 있고 현재 결과가 확인되기 전에는 확정할 수 없다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const { mission, reviewRun } = await stage({ integrity: "enforced" });
    const read = client.artifactRead.bind(client);
    let fail = true;
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (fail && params.artifact_id === reviewRun.result_ref!.id) throw new Error("unavailable");
      return read(params);
    });
    const ui = render(mission);
    try {
      await flushAsync();
      checkAllConfirmations(ui.container);
      const row = q(ui.container, "checklist-review")!;
      const accept = q<HTMLButtonElement>(ui.container, "accept-button")!;
      expect(row.textContent).toContain(t("missions.flow.reviewEvidence.failed"));
      expect(accept.disabled).toBe(true);
      fail = false;
      click(q(row, "checklist-link"));
      await flushAsync();
      expect(row.dataset.ok).toBe("true");
      expect(accept.disabled).toBe(false);
      act(() => seedStore({ runs: [{ ...reviewRun, result_ref: fakeRef("12") }] }));
      expect(accept.disabled).toBe(true);
      await flushAsync();
      expect(row.dataset.ok).toBe("false");
    } finally { ui.unmount(); client.dispose(); }
  });

  it("여섯 번째부터도 미충족 사유와 직접 확인 링크를 펼칠 수 있다", async () => {
    const requirements = Array.from({ length: 7 }, (_, index) => ({
      id: "req-" + index, text: "화면 확인 " + index, human_check: true, verification_ids: [],
    }));
    const { mission } = await stage({ mission: { requirements } });
    const ui = render(mission);
    try {
      const row = q(ui.container, "checklist-confirmations")!;
      const links = () => row.querySelectorAll('[data-testid="checklist-link"]');
      const toggle = row.querySelector("button[aria-expanded]")!;
      expect(links()).toHaveLength(5);
      expect(toggle.textContent).toBe(t("missions.result.issuesMore", { count: 2 }));
      click(toggle);
      expect(links()).toHaveLength(7);
      click(links()[6]);
      expect(document.activeElement).toBe(ui.container.querySelectorAll('[data-testid="human-check"]')[6]);
      click(toggle);
      expect(links()).toHaveLength(5);
    } finally { ui.unmount(); }
  });

  it("확정 응답과 변경 알림이 유실되면 완료 상태를 다시 읽고 재확정을 제안하지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const { mission, candidate } = await stage({ integrity: "enforced", mission: { revision: "5" } });
    const accept = vi.spyOn(client, "missionAccept").mockImplementationOnce(async () => {
      const completed: Mission = { ...mission, revision: "6", state: "completed", phase: "done",
        accepted_at: "2026-09-13T03:00:00.000Z" };
      vi.spyOn(client, "missionSnapshot").mockResolvedValue({
        mission_id: mission.id, snapshot_id: "6", at_seq: "6", revision: "6",
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "mission", value: completed }, { kind: "candidate", value: candidate }],
      });
      throw new Error("response lost");
    });
    function Review() {
      const current = useMissionStore(s => s.missions[mission.id]);
      return <ResultReview mission={current} onRefresh={() => void useMissionStore.getState().syncMission(mission.id)} />;
    }
    const stop = startMissionSync(client);
    const ui = renderUi(<Review />);
    try {
      await flushAsync();
      checkAllConfirmations(ui.container);
      click(q(ui.container, "accept-button")!);
      click(q(ui.container, "accept-confirm-ok")!);
      await flushAsync(5);
      expect(accept).toHaveBeenCalledTimes(1);
      expect(q(ui.container, "result-status")?.textContent).toBe(t("missions.result.statusAccepted"));
      expect(q(ui.container, "accept-confirm")).toBeNull();
      expect(q(ui.container, "mission-error-action")).toBeNull();
    } finally {
      ui.unmount();
      stop();
      client.dispose();
    }
  });

  it("human check와 관찰 검증을 모두 체크해야 확정 버튼이 열리고, 비활성 사유는 첫 미충족 항목이다", async () => {
    installMockClient();
    const { mission } = await stage();
    const ui = render(mission);
    await flushAsync();
    const accept = q<HTMLButtonElement>(ui.container, "accept-button")!;
    expect(accept.disabled).toBe(true);
    // 데몬 순서: 관찰 검증 확인(step 4)이 human check(step 6)보다 먼저다.
    expect(q(ui.container, "accept-blocked-reason")?.textContent).toBe(
      t("missions.result.issue.observedUnacknowledged", { command: "단위 시험" }),
    );
    expect(q(ui.container, "checklist-confirmations")?.dataset.ok).toBe("false");

    const confirmations = q(ui.container, "human-confirmations")!;
    expect(confirmations.textContent).toContain("로그인 폼이 동작한다");
    // human check는 "남은 한계"에 섞이지 않는다.
    expect(q(ui.container, "result-limitations")).toBeNull();

    click(q(confirmations, "human-check")!);
    await flushAsync();
    expect(accept.disabled).toBe(true);
    click(q(confirmations, "observed-check")!);
    await flushAsync();
    expect(accept.disabled).toBe(false);
    expect(q(ui.container, "accept-blocked-reason")).toBeNull();
    expect(q(ui.container, "checklist-confirmations")?.dataset.ok).toBe("true");
    expect(q(ui.container, "result-status")?.textContent).toBe(t("missions.result.statusReady"));
    ui.unmount();
  });

  it.each(["Escape", "취소 버튼"])("결과 확정 확인창을 닫으면 확정 요청 없이 호출 버튼으로 돌아간다 (%s)", async method => {
    const client = installMockClient();
    const { mission } = await stage();
    const accept = vi.fn();
    client.missionAccept = accept;
    const ui = render(mission);
    try {
      await flushAsync();
      checkAllConfirmations(ui.container);
      await flushAsync();
      const trigger = q<HTMLButtonElement>(ui.container, "accept-button")!;
      trigger.focus();
      click(trigger);
      const cancel = q<HTMLButtonElement>(ui.container, "accept-confirm-cancel")!;
      expect(document.activeElement).toBe(cancel);
      const dialog = cancel.closest('[role="alertdialog"]')!;
      const title = document.getElementById(dialog.getAttribute("aria-labelledby") ?? "");
      expect(title?.textContent).toBe(t("missions.result.acceptConfirmTitle"));
      if (method === "Escape") {
        const ok = q<HTMLButtonElement>(ui.container, "accept-confirm-ok")!;
        pressKey(cancel, "Tab");
        expect(document.activeElement).toBe(ok);
        pressKey(ok, "Tab", { shiftKey: true });
        expect(document.activeElement).toBe(cancel);
        pressKey(cancel, "Tab");
        pressKey(ok, "Escape", { isComposing: true });
        pressKey(ok, "Escape", { keyCode: 229 });
        act(() => {
          ok.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true, cancelable: true }));
        });
        expect(document.activeElement).toBe(ok);
        pressKey(ok, "Escape");
      } else {
        click(cancel);
      }
      expect(q(ui.container, "accept-confirm")).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(accept).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
    }
  });

  it("확정 요청은 체크한 확인만 싣고 확인창은 결과 요약 안에 그려진다", async () => {
    const client = installMockClient();
    const { mission, candidate, verification } = await stage();
    const acceptSpy = vi.fn(async (_params: MissionAcceptParams) => ({ ...MUTATION, mission_id: mission.id }));
    client.missionAccept = acceptSpy;
    const refresh = vi.fn();
    const ui = render(mission, { onRefresh: refresh });
    await flushAsync();
    checkAllConfirmations(ui.container);
    await flushAsync();
    click(q(ui.container, "accept-button")!);
    const confirm = q(ui.container, "accept-confirm")!;
    expect(q(ui.container, "result-summary")?.contains(confirm)).toBe(true);
    expect(confirm.textContent).toContain(
      "검증 1건과 직접 확인 1건을 기록하고 이 결과를 최종으로 확정합니다. 원래 브랜치에는 자동으로 반영되지 않습니다.",
    );
    click(q(confirm, "accept-confirm-ok")!);
    await flushAsync();
    expect(acceptSpy).toHaveBeenCalledTimes(1);
    expect(acceptSpy.mock.calls[0][0]).toMatchObject({
      mission_id: mission.id,
      expected_revision: mission.revision,
      candidate_id: candidate.id,
      acknowledged_verification_ids: [verification.id],
      human_requirement_ids: ["req-1"],
    });
    expect(acceptSpy.mock.calls[0][0].acknowledged_reconciled_run_ids).toBeUndefined();
    expect(refresh).toHaveBeenCalled();
    ui.unmount();
  });

  it("전송 직전 최신 snapshot의 후보가 다르면 보내지 않고 갱신 안내를 보인다", async () => {
    const client = installMockClient();
    const { mission } = await stage({ integrity: "enforced" });
    const acceptSpy = vi.spyOn(client, "missionAccept");
    const ui = render(mission);
    await flushAsync();
    checkAllConfirmations(ui.container);
    await flushAsync();
    click(q(ui.container, "accept-button")!);
    // 화면은 아직 옛 prop을 들고 있지만 store는 새 후보로 바뀌었다.
    const next = fakeCandidate(mission.id);
    useMissionStore.setState((state) => ({
      missions: { ...state.missions, [mission.id]: { ...mission, candidate_id: next.id } },
    }));
    click(q(ui.container, "accept-confirm-ok")!);
    await flushAsync();
    expect(acceptSpy).not.toHaveBeenCalled();
    expect(q(ui.container, "mission-error-message")?.textContent).toBe(t("missions.error.stale"));
    ui.unmount();
  });

  it("확정 대기가 아니면 상태에 '확정 대기'를 쓰지 않고 버튼 옆에 단계 사유를 보인다", async () => {
    installMockClient();
    const { mission } = await stage({ integrity: "enforced", mission: { phase: "reviewing" } });
    const ui = render(mission);
    await flushAsync();
    checkAllConfirmations(ui.container);
    await flushAsync();
    const status = q(ui.container, "result-status")!.textContent ?? "";
    expect(status).toBe(t("missions.result.statusPhase", { phase: t("missions.phase.reviewing") }));
    expect(status).not.toContain("확정 대기");
    expect(q<HTMLButtonElement>(ui.container, "accept-button")!.disabled).toBe(true);
    expect(q(ui.container, "accept-blocked-reason")?.textContent).toBe(
      t("missions.result.issue.notAwaitingAcceptance", { phase: t("missions.phase.reviewing") }),
    );
    const text = ui.container.textContent ?? "";
    expect(text).not.toContain("배포 완료");
    expect(text).not.toContain("main 반영 완료");
    ui.unmount();
  });

  it("미충족 항목의 링크는 할 일·결정 열기로 올린다", async () => {
    installMockClient();
    const { mission } = await stage({ integrity: "enforced" });
    const failed = fakeTask(mission.id, "failed", { title: "API 구현" });
    const decision = fakeDecision(mission.id, { blocking: true });
    seedStore({ tasks: [failed], decisions: [decision] });
    const onOpenTask = vi.fn();
    const onOpenDecision = vi.fn();
    const ui = render(mission, { onOpenTask, onOpenDecision });
    await flushAsync();
    expect(q(ui.container, "accept-blocked-reason")?.textContent).toBe(
      t("missions.result.issue.requiredTask", { task: "API 구현", state: t("missions.taskStatus.failed") }),
    );
    const taskIssue = q(ui.container, "checklist-tasks")!;
    click(q(taskIssue, "checklist-link")!);
    expect(onOpenTask).toHaveBeenCalledWith(failed.id);
    click(q(q(ui.container, "checklist-decisions")!, "checklist-link")!);
    expect(onOpenDecision).toHaveBeenCalledWith(decision.id);
    ui.unmount();
  });

  it("요구사항 ✓는 명령별로 현재 후보에서 통과 1건 이상일 때만", async () => {
    installMockClient();
    const { mission, candidate, verification } = await stage({ integrity: "enforced" });
    const status = (ui: ReturnType<typeof render>) => q(ui.container, "req-row")?.dataset.status;

    const failedFirst = { ...verification, id: "verification-failed", status: "failed" as const, started_at: "2026-09-13T00:59:00.000Z" };
    seedStore({ verifications: [failedFirst] });
    let ui = render(mission);
    await flushAsync();
    expect(status(ui)).toBe("passed");
    expect(q(ui.container, "req-status")?.textContent).toBe("✓");
    ui.unmount();

    useMissionStore.setState({ verifications: { [failedFirst.id]: failedFirst } });
    ui = render(mission);
    await flushAsync();
    expect(status(ui)).toBe("failed");
    expect(q(ui.container, "req-status")?.textContent).toBe("✗");
    ui.unmount();

    const old = { ...verification, candidate_id: "candidate-old" };
    useMissionStore.setState({ verifications: { [old.id]: old } });
    ui = render(mission);
    await flushAsync();
    expect(status(ui)).toBe("missing");
    expect(candidate.id).not.toBe(old.candidate_id);
    ui.unmount();
  });
});

describe("불확실 실행 확인", () => {
  it.each(["ko", "en"] as const)("%s UUID 대신 할 일 제목·시도·상태로 묻고 확인 없이는 확정하지 않는다", async (language) => {
    useI18nStore.setState({ language });
    const client = installMockClient();
    const { mission } = await stage({ integrity: "enforced" });
    const task = fakeTask(mission.id, "succeeded", { title: "로그인 폼 구현", attempt_count: 2 });
    const run = fakeRun(mission.id, task, "unknown", { attempt: 1, reconciliation_ref: fakeRef("30") });
    task.active_run_id = null;
    seedStore({ tasks: [task], runs: [run] });
    const accept = vi.spyOn(client, "missionAccept").mockResolvedValue({ ...MUTATION, mission_id: mission.id });
    const onOpenTask = vi.fn();
    const ui = render(mission, { onOpenTask });
    await flushAsync();
    const review = q(ui.container, "reconciled-accept-review")!;
    expect(review.textContent).toContain(t("missions.result.uncertainReview"));
    const label = review.querySelector("label")!.textContent ?? "";
    expect(label).toContain("로그인 폼 구현");
    expect(label).toContain(t("missions.runState.unknown"));
    expect(label).not.toContain(run.id);
    click(q(review, "reconciled-open-task")!);
    expect(onOpenTask).toHaveBeenCalledWith(task.id);

    click(q(ui.container, "human-check")!);
    await flushAsync();
    const button = q<HTMLButtonElement>(ui.container, "accept-button")!;
    expect(button.disabled).toBe(true);
    click(q(review, "reconciled-check")!);
    await flushAsync();
    expect(button.disabled).toBe(false);
    click(button);
    click(q(ui.container, "accept-confirm-ok")!);
    await flushAsync();
    expect(accept.mock.calls[0][0]).toMatchObject({ acknowledged_reconciled_run_ids: [run.id], candidate_id: mission.candidate_id });
    expect(useMissionStore.getState().runs[run.id]).toEqual(run);
    ui.unmount();
  });

  it("종료 증거가 없으면 선택할 수 없고 이유를 보이며, 증거·후보가 바뀌면 체크가 풀린다", async () => {
    const client = installMockClient();
    const { mission } = await stage({ integrity: "enforced" });
    const task = fakeTask(mission.id, "succeeded");
    const run = fakeRun(mission.id, task, "interrupted", { reconciliation_ref: null });
    seedStore({ tasks: [task], runs: [run] });
    const accept = vi.spyOn(client, "missionAccept");
    const ui = render(mission);
    await flushAsync();
    click(q(ui.container, "human-check")!);
    const input = () => q<HTMLInputElement>(ui.container, "reconciled-check")!;
    const button = () => q<HTMLButtonElement>(ui.container, "accept-button")!;
    expect(input().disabled).toBe(true);
    expect(q(ui.container, "reconciled-unended")?.textContent).toBe(
      t("missions.result.confirmRunUnended", { task: task.title, attempt: run.attempt, state: t("missions.runState.interrupted") }),
    );
    expect(button().disabled).toBe(true);

    act(() => seedStore({ runs: [{ ...run, reconciliation_ref: run.context_ref }] }));
    await flushAsync();
    expect(q(ui.container, "reconciled-unended")).toBeNull();
    click(input());
    await flushAsync();
    expect(input().checked).toBe(true);
    expect(button().disabled).toBe(false);

    const changedEvidence = { ...run.context_ref, sha256: "b".repeat(64) };
    act(() => seedStore({ runs: [{ ...run, reconciliation_ref: changedEvidence }] }));
    await flushAsync();
    expect(input().checked).toBe(false);
    expect(button().disabled).toBe(true);

    click(input());
    await flushAsync();
    const next = fakeCandidate(mission.id);
    act(() => seedStore({ candidates: [next] }));
    ui.rerender(<ResultReview mission={{ ...mission, candidate_id: next.id }} onRefresh={() => undefined} />);
    await flushAsync();
    expect(input().checked).toBe(false);
    expect(button().disabled).toBe(true);
    click(button());
    await flushAsync();
    expect(accept).not.toHaveBeenCalled();
    ui.unmount();
  });
});

describe("accept binding(05 §9)", () => {
  it("후보가 바뀌면 disable + 갱신 요구, 갱신 후 새 후보 기준으로 다시 확인한다", async () => {
    const client = installMockClient();
    const { mission, verifyTask, verification, reviewRun } = await stage({ integrity: "enforced" });
    const refresh = vi.fn();
    const ui = render(mission, { onRefresh: refresh });
    await flushAsync();
    checkAllConfirmations(ui.container);
    await flushAsync();
    const accept = () => q<HTMLButtonElement>(ui.container, "accept-button")!;
    expect(accept().disabled).toBe(false);

    const candidateB = fakeCandidate(mission.id, { created_at: "2026-09-13T02:01:00.000Z", commit_oid: "c".repeat(40) });
    const verificationB = { ...verification, id: "verification-b", candidate_id: candidateB.id, task_id: verifyTask.id };
    const missionB = { ...mission, candidate_id: candidateB.id };
    seedStore({ missions: [missionB], candidates: [candidateB], verifications: [verificationB] });
    ui.rerender(<ResultReview mission={missionB} onRefresh={refresh} />);
    await flushAsync();
    expect(accept().disabled).toBe(true);
    expect(q(ui.container, "candidate-changed")?.textContent).toContain("결과가 바뀌었습니다");

    click(q(ui.container, "candidate-changed")!.querySelector("button")!);
    await flushAsync();
    expect(refresh).toHaveBeenCalled();
    expect(q(ui.container, "candidate-changed")).toBeNull();
    // 이전 리뷰가 더 늦게 실행됐더라도 새 후보를 확인한 것으로 보지 않는다.
    expect(accept().disabled).toBe(true);
    checkAllConfirmations(ui.container);
    expect(accept().disabled).toBe(true);
    expect(q(ui.container, "checklist-review")?.textContent).toContain(t("missions.flow.reviewEvidence.other"));
    const result = await uploadMockText(client, JSON.stringify({
      kind: "review", candidate_id: candidateB.id, findings: [], report_ref: fakeRef("0"),
    }));
    act(() => seedStore({ runs: [{ ...reviewRun, id: "review-b", result_ref: result }] }));
    await flushAsync();
    expect(accept().disabled).toBe(false);
    ui.unmount();
  });

  it("확정된 결과는 '확정됨'과 가져오기를 강조하고 확정·버리기 버튼을 숨긴다", async () => {
    installMockClient();
    const { mission } = await stage({ integrity: "enforced" });
    const accepted = { ...mission, state: "completed" as const, phase: "done" as const, accepted_at: "2026-09-13T03:00:00.000Z" };
    seedStore({ missions: [accepted] });
    const ui = render(accepted);
    await flushAsync();
    expect(q(ui.container, "result-status")?.textContent).toBe(t("missions.result.statusAccepted"));
    expect(q(ui.container, "accept-button")).toBeNull();
    expect(q(ui.container, "discard-button")).toBeNull();
    expect(q(ui.container, "accepted-notice")).not.toBeNull();
    expect(q(ui.container, "import-summary")?.className).toContain("emphasized");
    const details = q(ui.container, "result-details")!;
    expect(details.firstElementChild?.getAttribute("data-anchor")).toBe("import");
    ui.unmount();
  });
});

describe("결과 가져오기", () => {
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(() => vi.unstubAllGlobals());

  function clipboardStub() {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    return writeText;
  }

  it("OID·참조·명령을 보여 주고 복사한다", async () => {
    installMockClient();
    const writeText = clipboardStub();
    const { mission, candidate } = await stage({ integrity: "enforced", mission: { title: "Add login form" } });
    const ui = render(mission);
    await flushAsync();
    expect(q(ui.container, "import-commit")?.textContent).toBe(candidate.commit_oid);
    expect(q(ui.container, "import-base")?.textContent).toBe(candidate.base_oid);
    expect(q(ui.container, "import-ref")?.textContent).toBe(`refs/iyagi/missions/${mission.id}/candidates/${candidate.id}`);
    expect(q(ui.container, "import-command-merge")?.textContent).toContain(`git merge --ff-only ${candidate.commit_oid}`);
    expect(q(ui.container, "import-command-branch")?.textContent).toContain(`git switch -c ai/add-login-form-${candidate.commit_oid.slice(0, 7)} ${candidate.commit_oid}`);
    expect(q(ui.container, "import-command-diff")?.textContent).toContain(`git diff ${candidate.base_oid} ${candidate.commit_oid}`);

    click(q(ui.container, "copy-branch")!);
    await flushAsync();
    expect(writeText).toHaveBeenCalledWith(`git switch -c ai/add-login-form-${candidate.commit_oid.slice(0, 7)} ${candidate.commit_oid}`);
    expect(q(ui.container, "import-command-branch")?.textContent).toContain(t("missions.result.copied"));
    ui.unmount();
  });

  it("후보가 바뀌면 이전 명령의 복사 안내를 숨기고 늦은 응답도 새 안내를 덮지 않는다", async () => {
    installMockClient();
    const writeText = clipboardStub();
    const { mission, candidate } = await stage({ integrity: "enforced" });
    const ui = render(mission);
    const branch = () => q(ui.container, "import-command-branch")!;
    const copy = () => click(q(ui.container, "copy-branch")!);
    try {
      await flushAsync();
      copy();
      await flushAsync();
      expect(branch().textContent).toContain(t("missions.result.copied"));
      let finish!: () => void;
      writeText.mockImplementationOnce(() => new Promise<undefined>(resolve => { finish = () => resolve(undefined); }));
      copy();
      expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining(candidate.commit_oid));
      const next = fakeCandidate(mission.id, { commit_oid: "c".repeat(40) });
      seedStore({ candidates: [next] });
      ui.rerender(<ResultReview mission={{ ...mission, candidate_id: next.id }} onRefresh={() => undefined} />);
      expect(branch().textContent).toContain(next.commit_oid);
      expect(branch().textContent).not.toContain(t("missions.result.copied"));

      writeText.mockRejectedValueOnce(new Error("denied"));
      copy();
      await flushAsync();
      expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining(next.commit_oid));
      expect(branch().textContent).toContain(t("missions.result.copyFailed"));
      await act(async () => finish());
      await flushAsync();
      expect(branch().textContent).toContain(t("missions.result.copyFailed"));
    } finally {
      ui.unmount();
    }
  });

  it("현재 HEAD가 base와 다르면 경고하고 새 브랜치를 추천한다", async () => {
    const client = installMockClient();
    clipboardStub();
    const { mission, candidate } = await stage({ integrity: "enforced", mission: { title: "Add login form" } });
    const inspect = vi.spyOn(client, "repositoryInspect").mockResolvedValue({
      repository_id: "repo", canonical_path: "/repo", head_oid: "d".repeat(40), clean: true, dirty_paths: [], verification_supported: true,
    });
    let ui = render(mission);
    await flushAsync();
    expect(inspect).toHaveBeenCalledWith({ path: mission.repository_path });
    expect(q(ui.container, "import-summary")?.textContent).toContain(
      "현재 브랜치가 AI 작업 시작 시점과 다릅니다 — ff-only 병합은 실패할 수 있으니 새 브랜치로 가져오세요",
    );
    expect(q(ui.container, "import-summary-command")?.textContent).toBe(`git switch -c ai/add-login-form-${candidate.commit_oid.slice(0, 7)} ${candidate.commit_oid}`);
    ui.unmount();

    inspect.mockResolvedValue({ repository_id: "repo", canonical_path: "/repo", head_oid: candidate.base_oid, clean: true, dirty_paths: [], verification_supported: true });
    ui = render(mission);
    await flushAsync();
    expect(q(ui.container, "import-head-mismatch")).toBeNull();
    expect(q(ui.container, "import-summary-command")?.textContent).toBe(`git merge --ff-only ${candidate.commit_oid}`);
    ui.unmount();
  });

  it("이미 반영된 결과는 변경 보기를 추천하고 사용자가 원하면 새 브랜치를 선택할 수 있다", async () => {
    const client = installMockClient();
    const writeText = clipboardStub();
    const { mission, candidate } = await stage({ integrity: "enforced" });
    vi.spyOn(client, "repositoryInspect").mockResolvedValue({
      repository_id: mission.repository_id, canonical_path: mission.repository_path, head_oid: candidate.commit_oid,
      clean: true, dirty_paths: [], verification_supported: true,
    });
    const ui = render(mission);
    try {
      await flushAsync();
      const diff = `git diff ${candidate.base_oid} ${candidate.commit_oid}`;
      expect(q(ui.container, "import-head-at-commit")?.textContent).toBe(t("missions.result.importHeadAtCommit"));
      expect(q(ui.container, "import-summary-command")?.textContent).toBe(diff);
      const diffRow = q(ui.container, "import-command-diff")!;
      expect(diffRow.querySelector("input")?.checked).toBe(true);
      expect(diffRow.textContent).toContain(t("missions.result.importRecommended"));
      click(q(ui.container, "copy-summary-diff")!);
      await flushAsync();
      expect(writeText).toHaveBeenCalledWith(diff);
      const branch = q(ui.container, "import-command-branch")!.querySelector("input")!;
      click(branch);
      expect(branch.checked).toBe(true);
      expect(diffRow.querySelector("input")?.checked).toBe(false);
    } finally {
      ui.unmount();
    }
  });

  it("터미널에서 열기: 저장소 경로로 새 터미널 탭을 열고 명령을 복사한다(자동 실행 없음)", async () => {
    installMockClient();
    const writeText = clipboardStub();
    const { mission, candidate } = await stage({ integrity: "enforced", mission: { title: "Add login form" } });
    const controller = {
      newTab: vi.fn(() => "tab-new"),
      createFirstPane: vi.fn(() => true),
      toast: vi.fn(),
    };
    const ui = renderUi(
      <ControllerContext.Provider value={controller as unknown as SessionController}>
        <ResultReview mission={mission} onRefresh={() => undefined} />
      </ControllerContext.Provider>,
    );
    await flushAsync();
    click(q(ui.container, "import-command-diff")!.querySelector("input")!);
    click(q(ui.container, "import-open-terminal")!);
    await flushAsync();
    expect(writeText).toHaveBeenCalledWith(`git diff ${candidate.base_oid} ${candidate.commit_oid}`);
    expect(controller.newTab).toHaveBeenCalledTimes(1);
    expect(controller.createFirstPane).toHaveBeenCalledWith("tab-new", mission.repository_path);
    expect(controller.toast).toHaveBeenCalledWith("명령을 복사했습니다. 터미널에 붙여 넣으세요");
    ui.unmount();
  });
});

describe("받아들이지 않을 때", () => {
  it("수정 요청은 Lead 대화로 올린다", async () => {
    installMockClient();
    const { mission } = await stage();
    const onRequestChanges = vi.fn();
    const ui = render(mission, { onRequestChanges });
    await flushAsync();
    click(q(ui.container, "request-changes")!);
    expect(onRequestChanges).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it.each([false, true])("버리기 확인 중 다른 창에서 확정한 결과는 보관하지 않는다 (화면 갱신 지연 %s)", async delayed => {
    const client = installMockClient();
    const { mission } = await stage();
    const control = vi.spyOn(client, "missionControl").mockResolvedValue({ ...MUTATION, mission_id: mission.id });
    const onArchived = vi.fn();
    const ui = render(mission, { onArchived });
    try {
      await flushAsync();
      click(q(ui.container, "discard-button")!);
      const confirm = q(ui.container, "discard-confirm-ok")!;
      expect(confirm).not.toBeNull();
      const accepted = { ...mission, revision: "7", state: "completed" as const, phase: "done" as const,
        accepted_at: "2026-09-13T03:00:00.000Z" };
      seedStore({ missions: [accepted] });
      if (delayed) click(confirm);
      ui.rerender(<ResultReview mission={accepted} onRefresh={() => undefined} onArchived={onArchived} />);
      await flushAsync();
      expect(control).not.toHaveBeenCalled();
      expect(onArchived).not.toHaveBeenCalled();
      expect(q(ui.container, "discard-confirm")).toBeNull();
      expect(q(ui.container, "discard-status")).toBeNull();
      expect(q(ui.container, "accepted-notice")).not.toBeNull();
    } finally {
      ui.unmount();
    }
  });

  it.each([false, true])("버리기 확인 중 다른 창에서 보관하면 확인을 닫고 현재 탭을 유지한다 (화면 갱신 지연 %s)", async delayed => {
    const client = installMockClient();
    const { mission } = await stage();
    const control = vi.spyOn(client, "missionControl");
    const onArchived = vi.fn();
    const ui = render(mission, { onArchived });
    try {
      await flushAsync();
      click(q(ui.container, "discard-button")!);
      const confirm = q(ui.container, "discard-confirm-ok")!;
      expect(confirm).not.toBeNull();
      const archived = { ...mission, revision: "7", state: "cancelled" as const, phase: "done" as const,
        archived_at: "2026-09-13T03:00:00.000Z" };
      seedStore({ missions: [archived] });
      if (delayed) click(confirm);
      ui.rerender(<ResultReview mission={archived} onRefresh={() => undefined} onArchived={onArchived} />);
      await flushAsync();
      expect(control).not.toHaveBeenCalled();
      expect(onArchived).not.toHaveBeenCalled();
      expect(q(ui.container, "discard-button")).toBeNull();
      expect(q(ui.container, "discard-confirm")).toBeNull();
      expect(q(ui.container, "discard-status")).toBeNull();
    } finally {
      ui.unmount();
    }
  });

  it.each(["Escape", "취소 버튼"])("결과 버리기를 취소하면 중단 요청 없이 버리기 버튼으로 돌아간다 (%s)", async method => {
    const client = installMockClient();
    const { mission } = await stage();
    const control = vi.spyOn(client, "missionControl").mockResolvedValue({ ...MUTATION, mission_id: mission.id });
    const ui = render(mission);
    try {
      await flushAsync();
      const trigger = q<HTMLButtonElement>(ui.container, "discard-button")!;
      trigger.focus();
      click(trigger);
      const cancel = q<HTMLButtonElement>(ui.container, "discard-confirm-cancel")!;
      expect(document.activeElement).toBe(cancel);
      const dialog = cancel.closest('[role="alertdialog"]')!;
      const title = document.getElementById(dialog.getAttribute("aria-labelledby") ?? "");
      const description = document.getElementById(dialog.getAttribute("aria-describedby") ?? "");
      expect(title?.textContent).toBe(t("missions.result.discardTitle"));
      expect(description?.textContent).toBe(t("missions.result.discardBody"));
      if (method === "Escape") {
        const ok = q<HTMLButtonElement>(ui.container, "discard-confirm-ok")!;
        pressKey(cancel, "Tab");
        expect(document.activeElement).toBe(ok);
        pressKey(ok, "Tab", { shiftKey: true });
        expect(document.activeElement).toBe(cancel);
        pressKey(cancel, "Tab");
        pressKey(ok, "Escape", { isComposing: true });
        expect(ok.isConnected).toBe(true);
        pressKey(ok, "Escape");
      } else {
        cancel.focus();
        click(cancel);
      }
      expect(q(ui.container, "discard-confirm")).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(control).not.toHaveBeenCalled();

      click(trigger);
      click(q(ui.container, "discard-confirm-ok")!);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0].action).toBe("cancel");
    } finally {
      ui.unmount();
    }
  });

  it("버리기: 확인창 → 중단 → 종료 확인 후 보관", async () => {
    const client = installMockClient();
    const { mission } = await stage();
    const control = vi.spyOn(client, "missionControl").mockImplementation(async (params: MissionControlParams) => ({
      ...MUTATION,
      mission_id: params.mission_id,
    }));
    const onArchived = vi.fn();
    const ui = render(mission, { onArchived });
    await flushAsync();
    click(q(ui.container, "discard-button")!);
    const confirm = q(ui.container, "discard-confirm")!;
    expect(q(ui.container, "result-summary")?.contains(confirm)).toBe(true);
    expect(confirm.textContent).toContain("AI 작업을 중단하고 보관합니다. 파일과 작업 공간은 삭제하지 않습니다.");
    expect(control).not.toHaveBeenCalled();

    click(q(confirm, "discard-confirm-ok")!);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control.mock.calls[0][0]).toMatchObject({ mission_id: mission.id, action: "cancel", expected_revision: mission.revision });
    expect(q(ui.container, "discard-status")?.textContent).toBe(t("missions.result.discardStopping"));

    // 데몬이 종료를 확인했다(snapshot 갱신).
    const cancelled = { ...mission, state: "cancelled" as const, revision: "7" };
    seedStore({ missions: [cancelled] });
    ui.rerender(<ResultReview mission={cancelled} onRefresh={() => undefined} onArchived={onArchived} />);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(2);
    expect(control.mock.calls[1][0]).toMatchObject({ action: "archive", expected_revision: "7" });
    expect(onArchived).toHaveBeenCalledTimes(1);
    expect(q(ui.container, "discard-status")?.textContent).toBe(t("missions.result.discardDone"));
    ui.unmount();
  });
});

describe("변경·검증 내용", () => {
  it("완료된 미션의 결과 정보가 늦게 도착해도 변경 없음으로 표시하지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "completed", phase: "done", accepted_at: "2026-09-13T03:00:00.000Z" });
    const manifest = await uploadMockText(client, JSON.stringify({ entries: [{ path: "README.md", change: "modified" }] }));
    const candidate = fakeCandidate(mission.id, { manifest_ref: manifest });
    mission.candidate_id = candidate.id;
    seedStore({ missions: [mission] });
    const ui = render(mission);
    try {
      const details = q(ui.container, "result-details")!;
      expect(details.textContent).not.toContain(t("missions.detail.noChanges"));
      expect(q(details, "result-diff-summary")?.textContent).toBe(t("missions.result.candidateLoading"));
      act(() => seedStore({ candidates: [candidate] }));
      await flushAsync();
      expect(q(details, "result-diff-summary")?.textContent).toBe(t("missions.result.changesSummary", {
        count: 1, commit: candidate.commit_oid.slice(0, 10),
      }));
      expect(q(details, "result-file")?.textContent).toContain("README.md");
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("펼치지 않은 파일까지 선택한 유형의 경로만 복사하고 거절되면 직접 선택할 수 있다", async () => {
    const client = installMockClient();
    const { mission, candidate } = await stage();
    const files = Array.from({ length: 22 }, (_, i) => ({ path: `src/작업 폴더/${i}.ts`, change: "modified" }));
    const entries = [...files, { path: "old.ts", change: "deleted" }];
    const manifest = await uploadMockText(client, JSON.stringify({ entries }));
    seedStore({ candidates: [{ ...candidate, manifest_ref: manifest }] });
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const ui = render(mission);
    try {
      await flushAsync();
      const copy = () => q(ui.container, "copy-result-paths")!;
      expect(copy()?.textContent).toContain("(23)");
      click(copy());
      await flushAsync();
      expect(writeText).toHaveBeenCalledWith(entries.map(file => file.path).join("\n"));
      const filter = ui.container.querySelector(".result-review-change-filter")!;
      click([...filter.querySelectorAll("button")].find(button => button.textContent?.includes("(22)"))!);
      expect(copy().textContent).toContain("(22)");
      writeText.mockRejectedValueOnce(new Error("denied"));
      click(copy());
      await flushAsync();
      const paths = files.map(file => file.path).join("\n");
      expect(writeText).toHaveBeenLastCalledWith(paths);
      expect(ui.container.querySelector<HTMLTextAreaElement>("textarea[readonly]")?.value).toBe(paths);
      expect(ui.container.querySelectorAll(".result-review-path")).toHaveLength(20);
    } finally {
      ui.unmount();
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("긴 변경 파일 목록을 더 펼칠 때 새로 보이는 파일의 크기만 계산한다", async () => {
    const client = installMockClient();
    const { mission, candidate } = await stage();
    const entries = Array.from({ length: 500 }, (_, index) => ({
      path: `src/feature/file-${index}.ts`, change: "modified", bytes: 1024 + index,
    }));
    const manifestRef = await uploadMockText(client, JSON.stringify({ entries }));
    seedStore({ candidates: [{ ...candidate, manifest_ref: manifestRef }] });
    const ui = render(mission);
    try {
      await flushAsync();
      const list = ui.container.querySelector(".result-review-files")!;
      const batch = manifestUtils.MANIFEST_VISIBLE_LIMIT;
      expect(list.children).toHaveLength(batch);
      const format = vi.spyOn(manifestUtils, "formatManifestBytes");
      for (let start = batch; start < entries.length; start += batch) {
        click(list.nextElementSibling);
        expect(document.activeElement).toBe(list.children[start]);
      }
      expect(format).toHaveBeenCalledTimes(entries.length - batch);
      const paths = [...list.querySelectorAll(".result-review-path")].map(node => node.textContent);
      expect(paths).toEqual(entries.map(entry => entry.path));
      expect(list.nextElementSibling).toBeNull();

      // 확인란은 펼친 파일과 무관하다. 같은 포맷 함수를 쓰는 검증 로그는 제외한다.
      format.mockClear();
      const check = q<HTMLInputElement>(ui.container, "human-check")!;
      click(check);
      expect(check.checked).toBe(true);
      const fileSizes = new Set(entries.map(entry => entry.bytes));
      expect(format.mock.calls.filter(([bytes]) => fileSizes.has(bytes))).toHaveLength(0);

      // 후보 정보만 갱신되고 변경 파일은 그대로면 펼친 500건을 다시 계산하지 않는다.
      format.mockClear();
      act(() => useMissionStore.setState(state => ({
        candidates: { ...state.candidates, [candidate.id]: {
          ...state.candidates[candidate.id], revision: candidate.revision + 1,
        } },
      })));
      expect(list.children).toHaveLength(entries.length);
      expect(format.mock.calls.filter(([bytes]) => fileSizes.has(bytes)).length).toBe(0);

      // 이미 펼친 묶음도 표시 언어가 바뀌면 갱신한다.
      act(() => useI18nStore.setState({ language: "en" }));
      expect(list.querySelector(".result-review-change")?.textContent).toBe(t("missions.result.changeModified"));
    } finally { ui.unmount(); }
  });

  it.each([[1, "offline"], [0, "offline"], [1, "invalid JSON"]] as const)("결과 화면에서 변경 목록 조회 실패 후 재시도하면 확인을 유지하고 파일 %i개를 표시한다 (%s)", async (count, failure) => {
    const client = installMockClient();
    const { mission, candidate } = await stage();
    const entries = count ? [{ path: "src/login.ts", change: "modified" }] : [];
    const manifest = await uploadMockText(client, JSON.stringify({ entries }));
    seedStore({ candidates: [{ ...candidate, manifest_ref: manifest }] });
    const read = client.artifactRead.bind(client);
    let attempts = 0;
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === manifest.id && ++attempts === 1) {
        if (failure === "offline") throw new Error("offline");
        return { ...await read(params), data_b64: btoa("?".repeat(Number(manifest.bytes))) };
      }
      return read(params);
    });
    const ui = render(mission);
    const commit = candidate.commit_oid.slice(0, 10);
    const summary = () => q(ui.container, "result-diff-summary")!;
    const section = summary().closest("section")!;
    const retry = () => [...section.querySelectorAll("button")].find(button => button.textContent === t("missions.common.retry"));
    try {
      expect(summary().textContent).toBe(t("missions.result.changesLoading", { commit }));
      await flushAsync();
      expect(summary().textContent).toBe(t("missions.result.changesUnreadable", { commit }));
      expect(retry()).toBeDefined();
      expect(summary().getAttribute("role")).toBe("alert");
      click(q(ui.container, "human-check")!);
      expect(attempts).toBe(1);

      retry()!.focus();
      click(retry()!);
      expect(document.activeElement).toBe(section.querySelector("h4"));
      expect(summary().textContent).toBe(t("missions.result.changesLoading", { commit }));
      expect(retry()).toBeUndefined();
      await flushAsync();
      expect(attempts).toBe(2);
      expect(section.querySelector("[role=alert]")).toBeNull();
      expect(summary().textContent).toBe(t("missions.result.changesSummary", { count, commit }));
      expect([...section.querySelectorAll(".result-review-path")].map(el => el.textContent)).toEqual(entries.map(entry => entry.path));
      expect(q<HTMLInputElement>(ui.container, "human-check")?.checked).toBe(true);
    } finally { ui.unmount(); }
  });

  it.each(["ko", "en"] as const)("%s 전체 변경 파일에서 유형을 고르고 그 유형 안에서 더 펼칠 수 있다", async language => {
    useI18nStore.setState({ language });
    const client = installMockClient();
    const { mission, candidate } = await stage();
    const modified = Array.from({ length: 23 }, (_, n) => ({ path: `src/file-${n}.ts`, change: "modified" }));
    const deleted = Array.from({ length: 21 }, (_, n) => ({ path: `old/file-${n}.ts`, change: "deleted" }));
    const entries = [...modified, ...deleted, { path: "docs/new-name.md", change: "renamed" }];
    const manifestRef = await uploadMockText(client, JSON.stringify({ entries }));
    seedStore({ candidates: [{ ...candidate, manifest_ref: manifestRef }] });
    const ui = render(mission);
    try {
      await flushAsync();
      const section = q(ui.container, "result-diff-summary")!.closest("section")!;
      const filter = section.querySelector(`[role="group"][aria-label="${t("missions.result.changeType")}"]`)!;
      const option = (text: string) => [...filter.querySelectorAll("button")].find(button => button.textContent === text)!;
      const paths = () => [...section.querySelectorAll(".result-review-path")].map(el => el.textContent);
      const more = () => section.querySelector<HTMLButtonElement>(".result-review-files + button");
      expect(paths()).toEqual(modified.slice(0, 20).map(file => file.path));
      const deletedOption = option(`${t("missions.result.changeDeleted")} (21)`);
      const summary = q(section, "result-diff-summary")!;
      const allChanges = summary.textContent!;
      click(deletedOption);
      expect(deletedOption.getAttribute("aria-pressed")).toBe("true");
      expect(summary.getAttribute("role")).toBe("status");
      expect(summary.textContent).toContain(deletedOption.textContent);
      expect(paths()).toEqual(deleted.slice(0, 20).map(file => file.path));
      expect(more()?.textContent).toBe(t("missions.result.changesMore", { count: 1 }));
      click(more()!);
      expect(paths()).toEqual(deleted.map(file => file.path));
      expect(more()).toBeNull();
      click(option("renamed (1)"));
      expect(summary.textContent).toContain("renamed (1)");
      expect(summary.textContent).not.toContain(deletedOption.textContent);
      expect(paths()).toEqual(["docs/new-name.md"]);
      click(option(`${t("missions.result.allChanges")} (45)`));
      expect(summary.textContent).toBe(allChanges);
      expect(paths()).toEqual(modified.slice(0, 20).map(file => file.path));
      expect(deletedOption.getAttribute("aria-pressed")).toBe("false");
    } finally {
      ui.unmount();
    }
  });

  it("변경 유형을 오가도 필터별로 더 펼친 파일을 유지하고 새 변경 목록에서는 처음부터 보여 준다", async () => {
    const client = installMockClient();
    const { mission, candidate } = await stage();
    const entries = Array.from({ length: 43 }, (_, index) => ({
      path: `src/file-${index}.ts`, change: index % 2 ? "deleted" : "modified",
    }));
    const manifest = await uploadMockText(client, JSON.stringify({ entries }));
    seedStore({ candidates: [{ ...candidate, manifest_ref: manifest }] });
    const ui = render(mission);
    const files = () => [...ui.container.querySelectorAll(".result-review-path")].map(el => el.textContent);
    const more = () => ui.container.querySelector<HTMLButtonElement>(".result-review-files + button");
    const filter = (label: string) => [...ui.container.querySelectorAll(".result-review-change-filter button")]
      .find(button => button.textContent?.startsWith(label))!;
    try {
      await flushAsync();
      click(more());
      expect(files()).toHaveLength(40);
      click(filter(t("missions.result.changeDeleted")));
      expect(files()).toHaveLength(20);
      click(more());
      expect(more()).toBeNull();

      click(filter(t("missions.result.allChanges")));
      expect(files()).toEqual(entries.slice(0, 40).map(entry => entry.path));
      expect(more()?.textContent).toBe(t("missions.result.changesMore", { count: 3 }));
      click(more());
      expect(document.activeElement).toBe(ui.container.querySelectorAll("[data-testid=result-file]")[40]);
      click(filter(t("missions.result.changeDeleted")));
      expect(files()).toEqual(entries.filter(entry => entry.change === "deleted").map(entry => entry.path));
      expect(more()).toBeNull();

      const next = await uploadMockText(client, JSON.stringify({ entries: entries.slice(1) }));
      act(() => seedStore({ candidates: [{ ...candidate, manifest_ref: next }] }));
      await flushAsync();
      expect(files()).toEqual(entries.slice(1, 21).map(entry => entry.path));
      expect(filter(t("missions.result.allChanges")).getAttribute("aria-pressed")).toBe("true");
    } finally { ui.unmount(); }
  });

  it("변경 파일을 20개씩 더 펼쳐 마지막 파일까지 이름, 변경 유형과 크기를 확인한다", async ({ onTestFinished }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const client = installMockClient();
    const { mission, candidate } = await stage({ integrity: "enforced" });
    const entries = [
      { path: "src/login.ts", change: "added", bytes: 1834, sha256: "f".repeat(64) },
      { path: "src/legacy.ts", change: "deleted", bytes: 0, sha256: "" },
      ...Array.from({ length: 41 }, (_, index) => ({ path: `src/file-${index}.ts`, change: "modified", bytes: 10, sha256: "e".repeat(64) })),
    ];
    const manifestRef = await uploadMockText(client, JSON.stringify({ base_oid: candidate.base_oid, entries }));
    seedStore({ candidates: [{ ...candidate, manifest_ref: manifestRef }] });
    const ui = render(mission);
    await flushAsync();
    expect(q(ui.container, "result-diff-summary")?.textContent).toBe(
      t("missions.result.changesSummary", { count: 43, commit: candidate.commit_oid.slice(0, 10) }),
    );
    const files = ui.container.querySelectorAll('[data-testid="result-file"]');
    expect(files).toHaveLength(20);
    expect(files[0].textContent).toBe("추가 src/login.ts · 1.8 KiB");
    expect(files[1].textContent).toBe("삭제 src/legacy.ts");
    expect(files[2].textContent).toBe("수정 src/file-0.ts · 10 B");
    const more = () => ui.container.querySelector<HTMLButtonElement>(".result-review-files + button");
    expect(more()?.textContent).toBe(t("missions.result.changesMore", { count: 20 }));
    click(more()!);
    expect(ui.container.querySelectorAll('[data-testid="result-file"]')).toHaveLength(40);
    expect(more()?.textContent).toBe(t("missions.result.changesMore", { count: 3 }));
    click(more()!);
    const paths = [...ui.container.querySelectorAll(".result-review-path")].map(node => node.textContent);
    expect(paths).toEqual(entries.map(entry => entry.path));
    expect(more()).toBeNull();
    ui.unmount();
  });

  it.each(["offline", "invalid JSON"])("작업 정보가 없을 때 검증 이름 조회 실패를 이름 없음과 구분하고 해당 이름만 다시 읽는다 (%s)", async failure => {
    const client = installMockClient();
    const { mission, verification } = await stage();
    const snapshot = await uploadMockText(client, JSON.stringify({ title: "통합 시험" }));
    seedStore({ verifications: [{ ...verification, task_id: "missing-task", command_snapshot_ref: snapshot }] });
    const read = client.artifactRead.bind(client);
    let reads = 0;
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === snapshot.id && ++reads === 1) {
        if (failure === "offline") throw new Error("offline");
        const page = await read(params);
        return { ...page, data_b64: btoa(atob(page.data_b64).replace("{", "!")) };
      }
      return read(params);
    });
    const ui = render(mission);
    try {
      const row = q(ui.container, "result-verification")!;
      expect(row.textContent).not.toContain(t("missions.result.verificationUnnamed"));
      expect(row.querySelector("[role=status]")?.textContent).toBe(t("missions.result.verificationNameLoading"));
      await flushAsync();
      expect(row.querySelector("[role=alert]")?.textContent).toBe(t("missions.result.verificationNameError"));
      expect(row.textContent).toContain(t("missions.verification.passed"));
      const retry = row.querySelector("button");
      expect(retry?.textContent).toBe(t("missions.common.retry"));
      click(retry);
      expect(row.querySelector("[role=alert]")).toBeNull();
      expect(row.querySelector("[role=status]")?.textContent).toBe(t("missions.result.verificationNameLoading"));
      await flushAsync();
      expect(reads).toBe(2);
      expect(row.querySelector(".result-review-command")?.textContent).toBe("통합 시험");
      expect(row.querySelector("button, [role=status], [role=alert]")).toBeNull();
    } finally { ui.unmount(); }
  });

  it.each([0, 4096])("검증 결과 목록에서 로그 조회가 %i 바이트에서 실패해도 펼친 채로 재시도한다", async failAt => {
    const client = installMockClient();
    const { mission, verification } = await stage();
    const text = "x".repeat(4095) + "검증 완료\n";
    const log = await uploadMockText(client, text);
    seedStore({ verifications: [{ ...verification, log_ref: log }] });
    const read = client.artifactRead.bind(client);
    const offsets: number[] = [];
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === log.id) {
        const offset = Number(params.offset);
        const fail = offset === failAt && !offsets.includes(offset);
        offsets.push(offset);
        if (fail) throw new Error("offline");
      }
      return read(params);
    });
    const onRefresh = vi.fn();
    const ui = render(mission, { onRefresh });
    try {
      await flushAsync();
      const details = q<HTMLDetailsElement>(ui.container, "verification-log")!;
      const summary = details.querySelector("summary")!;
      expect(offsets).toEqual([]);
      click(summary);
      expect(details.textContent).toContain(t("missions.result.logLoading"));
      await flushAsync();
      expect(details.textContent).toContain(t("missions.result.logError"));
      expect(q(details, "verification-log-body")).toBeNull();
      click(q(ui.container, "human-check"));
      const failedReads = failAt === 0 ? [0] : [0, 4096];
      expect(offsets).toEqual(failedReads);
      const retry = details.querySelector("button");
      expect(retry?.textContent).toBe(t("missions.common.retry"));
      retry!.focus();
      click(retry);
      expect(document.activeElement).toBe(summary);
      expect(details.querySelector("button")).toBeNull();
      expect(details.querySelector("[role=status]")?.textContent).toBe(t("missions.result.logLoading"));
      await flushAsync();
      expect(offsets).toEqual([...failedReads, 0, 4096]);
      expect(details.open).toBe(true);
      expect(details.textContent).not.toContain(t("missions.result.logError"));
      expect(q(details, "verification-log-body")?.textContent).toBe(text);
      expect(q<HTMLInputElement>(ui.container, "human-check")?.checked).toBe(true);
      expect(onRefresh).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it.each(["result", "report"] as const)("보관 기간이 지난 본문은 안내만 보이고 재시도를 권하지 않는다 (리뷰 %s)", async part => {
    const client = installMockClient();
    const { mission, candidate, verification, reviewRun } = await stage();
    const text = (value: unknown) => uploadMockText(client, JSON.stringify(value));
    const [manifest, snapshot, log, report] = await Promise.all(["manifest", "snapshot", "log", "report"].map(text));
    const result = await text({ kind: "review", candidate_id: candidate.id, findings: [], report_ref: report });
    seedStore({
      candidates: [{ ...candidate, manifest_ref: manifest }],
      runs: [{ ...reviewRun, result_ref: result }],
      verifications: [{ ...verification, task_id: "missing-task", command_snapshot_ref: snapshot, log_ref: log }],
    });
    const read = client.artifactRead.bind(client);
    const expired = new Set([manifest.id, snapshot.id, log.id, part === "result" ? result.id : report.id]);
    const reads: string[] = [];
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (!expired.has(params.artifact_id)) return read(params);
      reads.push(params.artifact_id);
      throw new RpcClientError("CONTENT_EXPIRED", "expired");
    });
    const ui = render(mission, { onOpenTask: vi.fn() });
    const notice = t("missions.error.code.contentExpired");
    try {
      await flushAsync();
      click(ui.container.querySelector('[data-testid="verification-log"] summary')!);
      if (part === "report") click(ui.container.querySelector(".mission-review-report button")!);
      await flushAsync();
      expect(q(ui.container, "result-diff-summary")?.textContent).toBe(notice);
      expect(ui.container.querySelector(".result-review-command")?.textContent).toBe(notice);
      expect(q(ui.container, "verification-log")?.textContent).toContain(notice);
      if (part === "result") {
        const row = q(ui.container, "checklist-review")!;
        expect(row.textContent).toContain(notice);
        // 다시 읽을 수 없으니 리뷰 할 일을 연다.
        expect(q(row, "checklist-link")?.textContent).toBe(t("missions.result.openTask"));
        expect(ui.container.querySelector(".mission-review-notice")?.textContent?.trim()).toBe(notice);
      } else {
        expect(ui.container.querySelector(".mission-review-report")?.textContent).toContain(notice);
      }
      expect([...ui.container.querySelectorAll("button")].map(button => button.textContent))
        .not.toContain(t("missions.common.retry"));
      expect(ui.container.querySelector("[role=alert]")).toBeNull();
      expect(new Set(reads)).toEqual(expired);
      expect(reads).toHaveLength(expired.size);
    } finally { ui.unmount(); }
  });

  it("만료된 리뷰 기록이 있어도 다른 기록이 일시 오류로 실패했으면 재시도를 남긴다", async () => {
    const client = installMockClient();
    const { mission, reviewTask, reviewRun } = await stage();
    const older = await uploadMockText(client, "older");
    seedStore({ runs: [fakeRun(mission.id, reviewTask, "succeeded", {
      started_at: "2026-09-13T01:00:00.000Z", result_ref: older,
    }), reviewRun] });
    const read = client.artifactRead.bind(client);
    vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      if (params.artifact_id === older.id) throw new RpcClientError("CONTENT_EXPIRED", "expired");
      if (params.artifact_id === reviewRun.result_ref!.id) throw new RpcClientError("STORAGE_UNAVAILABLE", "busy", true);
      return read(params);
    });
    const ui = render(mission);
    try {
      await flushAsync();
      const row = q(ui.container, "checklist-review")!;
      expect(row.textContent).toContain(t("missions.flow.reviewEvidence.failed"));
      expect(q(row, "checklist-link")?.textContent).toBe(t("missions.common.retry"));
    } finally { ui.unmount(); }
  });

  it("검증은 명령 이름·결과·무결성 노트를, 남은 한계는 심각도 라벨을 보인다", async () => {
    installMockClient();
    const { mission, candidate, reviewRun } = await stage();
    useMissionStore.setState({
      findings: {
        "finding-1": {
          id: "finding-1", mission_id: mission.id, candidate_id: candidate.id, reviewer_run_id: reviewRun.id, severity: "minor",
          path: "api.txt", line: 1, evidence_ref: fakeRef(), requirement_id: null, resolution: "open", resolution_ref: null,
        },
      },
    });
    const ui = render(mission);
    await flushAsync();
    const verification = q(ui.container, "result-verification")!;
    expect(verification.textContent).toContain("단위 시험");
    expect(verification.textContent).toContain(t("missions.verification.passed"));
    expect(verification.textContent).toContain(t("missions.integrity.note.observed"));
    expect(q(verification, "verification-log")).not.toBeNull();
    expect(q(ui.container, "result-limitations")?.textContent).toBe("보통 · api.txt");
    expect(q(ui.container, "finding-severity")?.textContent).toBe("보통");
    ui.unmount();
  });
});

/** 사용자가 이 CLI 버전의 실험적 자동 실행에 동의해 열린 연결(계약 A). */
function experimentalBinding() {
  const binding = compatibleBinding();
  binding.capabilities.structured_result = { supported: true, reason_code: "experimental_opt_in" };
  return binding;
}

describe("데몬 새 기능 연결(계약 A·C·D)", () => {
  it("실험적 연결로 실행한 할 일이 있으면 요약 경고와 확정을 막지 않는 정보 행을 보인다", async () => {
    installMockClient();
    const { mission, reviewRun } = await stage({ integrity: "enforced" });
    seedStore({ runs: [{ ...reviewRun, binding_snapshot: experimentalBinding() }] });
    const ui = render(mission);
    await flushAsync();
    expect(q(ui.container, "result-experimental-warning")?.textContent).toContain(t("missions.experimentalRun.resultWarning"));
    const info = q(ui.container, "checklist-experimental")!;
    expect(info.textContent).toContain(t("missions.experimentalRun.checklistInfo", { count: 1 }));
    expect(q(q(ui.container, "acceptance-checklist")!, "checklist-experimental")).toBe(info);
    checkAllConfirmations(ui.container);
    await flushAsync();
    expect(q<HTMLButtonElement>(ui.container, "accept-button")?.disabled).toBe(false);
    expect(q(ui.container, "accept-blocked-reason")).toBeNull();
    ui.unmount();
  });

  it("실험적 연결이 없으면 경고와 정보 행을 그리지 않는다", async () => {
    installMockClient();
    const { mission } = await stage({ integrity: "enforced" });
    const ui = render(mission);
    await flushAsync();
    expect(q(ui.container, "result-experimental-warning")).toBeNull();
    expect(q(ui.container, "checklist-experimental")).toBeNull();
    ui.unmount();
  });

  it("확정 뒤에만 작업 공간 정리를 제안하고, 확인창을 거쳐 정리 결과를 보인다", async () => {
    const client = installMockClient();
    const { mission } = await stage({ integrity: "enforced" });
    const usage = vi.fn(async (params: WorkspaceUsageParams): Promise<WorkspaceUsageResult> => ({
      missions: [{ mission_id: params.mission_id ?? "", workspaces: 3, bytes: String(10 * 1024 * 1024), cleanable: true, blocked_reason: null }],
      total_bytes: String(10 * 1024 * 1024),
    }));
    const cleanup = vi.fn(async (_params: WorkspaceCleanupParams): Promise<WorkspaceCleanupResult> => ({
      removed: 3, freed_bytes: String(10 * 1024 * 1024), kept: [],
    }));
    Object.assign(client, { workspaceUsage: usage, workspaceCleanup: cleanup });

    let ui = render(mission);
    await flushAsync();
    expect(usage).not.toHaveBeenCalled();
    expect(q(ui.container, "workspace-cleanup-button")).toBeNull();
    ui.unmount();

    const accepted = { ...mission, state: "completed" as const, phase: "done" as const, accepted_at: "2026-09-13T03:00:00.000Z" };
    seedStore({ missions: [accepted] });
    ui = render(accepted);
    await flushAsync();
    expect(usage.mock.calls[0][0]).toEqual({ mission_id: mission.id });
    const button = q(q(ui.container, "result-summary")!, "workspace-cleanup-button")!;
    expect(button.textContent).toBe(t("missions.workspaceCleanup.suggest", { size: "10 MB" }));
    click(button);
    expect(q(ui.container, "workspace-cleanup-confirm")?.textContent).toContain(t("missions.workspaceCleanup.confirmBody"));
    expect(cleanup).not.toHaveBeenCalled();
    click(q(ui.container, "workspace-cleanup-ok")!);
    await flushAsync();
    expect(cleanup.mock.calls[0][0]).toEqual({ request_id: expect.any(String), mission_id: mission.id });
    expect(q(ui.container, "workspace-cleanup-result")?.textContent).toContain(
      t("missions.workspaceCleanup.done", { removed: 3, size: "10 MB" }),
    );
    // 완료 문구는 status로 알린다(예전에는 평범한 문단이라 화면 낭독기에 알려지지 않았다).
    expect(q(ui.container, "workspace-cleanup-result")?.querySelector("[role='status']")?.textContent).toBe(
      t("missions.workspaceCleanup.done", { removed: 3, size: "10 MB" }),
    );
    expect(q(ui.container, "workspace-cleanup-kept")).toBeNull();
    ui.unmount();
  });

  it("확정 뒤 사용량 조회가 실패하면 제안을 조용히 숨긴다", async () => {
    const client = installMockClient();
    const { mission, candidate } = await stage({ integrity: "enforced" });
    const manifest = await uploadMockText(client, JSON.stringify({ entries: [] }));
    seedStore({ candidates: [{ ...candidate, manifest_ref: manifest }] });
    Object.assign(client, { workspaceUsage: vi.fn(async () => { throw new Error("unknown method"); }) });
    const accepted = { ...mission, state: "completed" as const, phase: "done" as const, accepted_at: "2026-09-13T03:00:00.000Z" };
    seedStore({ missions: [accepted] });
    const ui = render(accepted);
    await flushAsync();
    expect(q(ui.container, "workspace-cleanup")).toBeNull();
    expect(q(ui.container, "workspace-cleanup-button")).toBeNull();
    expect(ui.container.querySelectorAll("[role=alert]")).toHaveLength(0);
    ui.unmount();
  });

  it("사용자 확인으로 정리된 불확실 실행에는 '직접 확인으로 정리됨 · 외부 영향 미확인' 라벨을 붙인다", async () => {
    installMockClient();
    const { mission } = await stage({ integrity: "enforced" });
    const attestedTask = fakeTask(mission.id, "succeeded", { title: "직접 확인한 작업" });
    const observedTask = fakeTask(mission.id, "succeeded", { title: "관측 종료 작업" });
    const attested = fakeRun(mission.id, attestedTask, "interrupted", { reconciliation_ref: fakeRef("300"), reconciliation_kind: "user_attested" });
    const observed = fakeRun(mission.id, observedTask, "unknown", { reconciliation_ref: fakeRef("300"), reconciliation_kind: "exec_exited" });
    attestedTask.active_run_id = null;
    observedTask.active_run_id = null;
    seedStore({ tasks: [attestedTask, observedTask], runs: [attested, observed] });
    const ui = render(mission);
    await flushAsync();
    const rows = [...ui.container.querySelectorAll<HTMLElement>('[data-testid="reconciled-run"]')];
    const rowFor = (title: string) => rows.find((row) => row.textContent?.includes(title))!;
    expect(q(rowFor("직접 확인한 작업"), "run-attested-label")?.textContent).toBe(t("missions.attest.label"));
    expect(q(rowFor("관측 종료 작업"), "run-attested-label")).toBeNull();
    // 사용자 확인으로 정리됐어도 확정 전 검토 체크 대상이다(외부 영향 미확인).
    expect(q<HTMLInputElement>(rowFor("직접 확인한 작업"), "reconciled-check")?.disabled).toBe(false);
    ui.unmount();
  });
});
