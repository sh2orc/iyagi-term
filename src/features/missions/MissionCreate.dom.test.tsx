import { compatibleBinding } from "./testSupport";
/**
 * MissionCreate 시험(05 §3): 제출 흐름(goal artifact upload → mission.create
 * → mission.control(start))과 start 실패 재시도(중복 생성 방지·base_changed 재생성),
 * 그리고 단순화한 입력(연 자리의 저장소 자동 확인과 Git 안내, 첫 팀 자동 선택, 빠른 설정,
 * 리뷰 포함/생략, 선택 사항인 완료 조건과 검증 미지원 OS, 분 단위 시간 제한, 후속 작업 base).
 * fake(Mock)DaemonClient 사용.
 */

import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Binding } from "../../generated/Binding";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import type { MutationResult } from "../../generated/MutationResult";
import type { Role } from "../../generated/Role";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import { MISSION_TEXT_MAX_BYTES } from "./artifactUpload";
import { missionPolicy, newBinding } from "./configuration";
import { newRequestId } from "./viewUtils";
import { MissionCreate } from "./MissionCreate";
import { keepsTemplateModels } from "./MissionFallbacks";
import { hasUnsavedMissionInput } from "./createDraft";
import { setMissionClient } from "./clientAccess";
import { applyConnection, resetMissionConnectionForTests } from "./missionConnection";
import { notifyBindingEdited } from "./usePendingBinding";
import { MissionCreateSidebar } from "./MissionCreateSidebar";
import { openMissionCreate } from "./entry";
import { openMissionFleet } from "./entryPoints";
import { MissionList } from "./MissionList";
import { openNewMissionFrom } from "./followUp";
import { OutlineEditor } from "./OutlineEditor";
import * as reviewModule from "./OutlineReview";
import type { MissionOutline, OutlineRequest } from "./outline";
import { MissionPage } from "./MissionPage";
import { useMissionUiStore } from "./uiStore";
import { startMissionSync, useMissionStore } from "./store";
import {
  click,
  dispatch,
  fakeCandidate,
  fakeMission,
  flushAsync,
  installMockClient,
  pressKey,
  renderUi,
  resetAllMissionState,
  seedStore,
  setValue,
  uploadMockText,
} from "./testSupport";
import { RpcClientError } from "../daemon/client";
import { routeFolderDrop } from "../app/fileDrop";
import { RealDaemonClient } from "../bridge/realClient";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { loadedProjectId } from "../../store/workspaceStorage";
import { t, useI18nStore } from "../../i18n";

/** 빠른 설정(QuickSetup)은 자체 시험이 있다 — 여기서는 자리와 콜백만 본다. */
const quickSetupStub = vi.hoisted(() => ({
  compact: [] as Array<boolean | undefined>,
  template: null as TeamTemplate | null,
  draft: null as { roleEfforts?: Record<string, string> } | null,
}));

vi.mock("./QuickSetup", async () => {
  const { createElement } = await import("react");
  return {
    QuickSetup: (props: { compact?: boolean; onTeamCreated?: (template: TeamTemplate) => void;
      missionTeam?: { draft?: typeof quickSetupStub.draft } }) => {
      quickSetupStub.compact.push(props.compact);
      quickSetupStub.draft = props.missionTeam?.draft ?? null;
      return createElement("button", {
        type: "button",
        "data-testid": "quick-setup-stub",
        onClick: () => {
          if (quickSetupStub.template) props.onTeamCreated?.(quickSetupStub.template);
        },
      });
    },
  };
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
  useWorkbenchStore.setState({ tabs: [], activeTabId: null, toast: null, modal: null, page: "terminal" });
  quickSetupStub.compact.length = 0;
  quickSetupStub.template = null;
  quickSetupStub.draft = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function blur(element: Element): void {
  dispatch(element, new FocusEvent("focusout", { bubbles: true }));
}

function query<T extends Element>(handle: ReturnType<typeof renderUi>, testId: string): T {
  return handle.container.querySelector(`[data-testid='${testId}']`) as T;
}

async function saveTeam(client: ReturnType<typeof installMockClient>, label = "Test team") {
  const binding={...compatibleBinding(),label:"Test model",program:"/fixture",model_id:"fixture"};
  await client.bindingSave({request_id:newRequestId(),expected_revision:"0",binding});
  const saved = await client.templateSave({request_id:newRequestId(),expected_revision:"0",template:{id:newRequestId(),revision:"0",label,repository_id:null,
    role_bindings:(["lead","builder","reviewer","integrator"] as const).map(role=>({role,primary_binding_id:binding.id,fallback_binding_ids:[]})),policy:missionPolicy([binding.id])}});
  return saved.template;
}
/** 역할마다 다른 연결을 묶은 팀 — 정책은 템플릿 그대로(리뷰 생략 팀이면 호출부가 바꾼다). */
async function saveMixedTeam(
  client: ReturnType<typeof installMockClient>,
  byRole: Partial<Record<Role, Binding>>,
  patchPolicy: (policy: TeamTemplate["policy"]) => TeamTemplate["policy"] = (policy) => policy,
) {
  const unique = [...new Map(Object.values(byRole).map((binding) => [binding.id, binding])).values()];
  for (const binding of unique) await client.bindingSave({ request_id: newRequestId(), expected_revision: "0", binding });
  const roles = Object.keys(byRole) as Role[];
  const policy = patchPolicy({ ...missionPolicy(unique.map((binding) => binding.id)), allowed_roles: roles });
  const saved = await client.templateSave({ request_id: newRequestId(), expected_revision: "0", template: { id: newRequestId(), revision: "0", label: "Mixed team", repository_id: null,
    role_bindings: roles.map((role) => ({ role, primary_binding_id: byRole[role]!.id, fallback_binding_ids: [] })), policy } });
  return saved.template;
}
async function configuredClient() {
  const client=installMockClient();
  await saveTeam(client);
  return client;
}
async function fillRequired(handle:ReturnType<typeof renderUi>) {
  await flushAsync(6);
  setValue(handle.container.querySelector("[data-testid='create-repo']") as HTMLInputElement,"/fixture");
  setValue(handle.container.querySelector("[data-testid='create-req-0']") as HTMLInputElement,"Required outcome");
  const select=handle.container.querySelector("[data-testid='create-team']") as HTMLSelectElement;
  setValue(select,select.options[1].value);
  await flushAsync(6);
}

async function fillAndSubmit(handle: ReturnType<typeof renderUi>, goal: string) {
  // templateList/bindingList effect가 마친 뒤 노드를 다시 잡는다 — 로딩
  // 문구가 교체되는 사이에 붙잡은 참조가 떨어져 나가지 않게.
  await fillRequired(handle);
  const goalInput = handle.container.querySelector("[data-testid='create-goal']") as HTMLTextAreaElement;
  setValue(goalInput, goal);
  const submit = handle.container.querySelector("[data-testid='create-submit']") as HTMLButtonElement;
  click(submit);
  await flushAsync(60);
}

it("연결 시간 초과는 모델 옆에서 다시 확인하고 작업 시작과 입력 안내를 유지한다", async () => {
  const client = await configuredClient();
  const probe = vi.spyOn(client, "bindingProbe").mockRejectedValueOnce(
    new RpcClientError("MODEL_UNAVAILABLE", "timeout", true, { reason_code: "codex_timeout" }));
  const upload = vi.spyOn(client, "artifactBegin");
  const create = vi.spyOn(client, "missionCreate");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await fillRequired(ui);
    const check = () => query<HTMLButtonElement>(ui, "check-team-session");
    const submitLabel = query(ui, "create-submit").textContent;
    click(check());
    await flushAsync();
    const notice = query(ui, "create-error");
    expect(notice.parentElement).toBe(check().parentElement);
    expect(notice.textContent).toContain(t("missions.codexSession.timeout"));
    const jump = ui.container.querySelector<HTMLButtonElement>("[data-jump=team]")!;
    expect(jump.hasAttribute("data-ready")).toBe(false);
    expect(jump.textContent).toBe(t("missions.codexSession.reviewIssue"));
    click(jump);
    expect(document.activeElement).toBe(notice);
    click(query(ui, "switch-session-model"));
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-saved-model-field select"));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(check().textContent).toBe(t("missions.codexSession.retryCheck"));
    expect(query(ui, "create-submit").textContent).toBe(submitLabel);
    click(check());
    await flushAsync();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(query(ui, "create-error")).toBeNull();
    expect(jump.hasAttribute("data-ready")).toBe(true);
    expect(jump.hasAttribute("data-problem")).toBe(false);
    expect(ui.container.textContent).toContain(t("missions.codexSession.teamReady", { count: 1 }));
    expect(create).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("다른 창에서 연결을 바꾸면 목록만 새로 읽고 명시적으로 재확인할 때 새 버전을 사용한다", async () => {
  const client = await configuredClient();
  const probe = vi.spyOn(client, "bindingProbe");
  const create = vi.spyOn(client, "missionCreate");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await fillRequired(ui);
    const check = () => query<HTMLButtonElement>(ui, "check-team-session");
    const [before] = (await client.bindingList()).bindings;
    const { binding } = await client.bindingSave({
      request_id: newRequestId(), expected_revision: before.revision, binding: { ...before, model_id: "replacement" },
    });
    const save = vi.spyOn(client, "bindingSave");
    click(check());
    await flushAsync();
    expect(check().textContent).toBe(t("missions.codexSession.reload"));
    expect(query(ui, "create-error").textContent).toContain(t("missions.codexSession.changed"));
    const jump = ui.container.querySelector<HTMLButtonElement>("[data-jump=team]")!;
    expect(jump.textContent).toBe(t("missions.codexSession.needsRefresh"));
    expect(query(ui, "switch-session-model")).toBeNull();
    click(jump);
    expect(document.activeElement).toBe(check());
    expect(probe).toHaveBeenCalledTimes(1);
    click(check());
    await flushAsync();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(query(ui, "create-error")).toBeNull();
    expect(check().textContent).toBe(t("missions.codexSession.checkTeam"));
    expect(jump.hasAttribute("data-problem")).toBe(false);
    click(check());
    await flushAsync();
    expect(probe.mock.calls[1][0].session_check?.expected_revision).toBe(binding.revision);
    expect(save).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("목표와 폴더 없이 저장된 팀의 Codex 연결만 한 번씩 확인하고 권한 변경 시 결과를 지운다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const primary = { ...compatibleBinding(), model_id: "alpha", effort: "high" };
  const second = { ...compatibleBinding(), model_id: "beta", effort: "low" };
  const team = await saveMixedTeam(client, { lead: primary, builder: second, reviewer: primary, integrator: second });
  const probe = vi.spyOn(client, "bindingProbe");
  const save = vi.spyOn(client, "bindingSave");
  const saveTeam = vi.spyOn(client, "templateSave");
  const upload = vi.spyOn(client, "artifactBegin");
  const create = vi.spyOn(client, "missionCreate");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await flushAsync();
    setValue(query<HTMLSelectElement>(ui, "create-team"), team.id);
    await flushAsync();
    const check = () => query<HTMLButtonElement>(ui, "check-team-session");
    expect(check().textContent).toBe(t("missions.codexSession.checkTeam"));
    click(query(ui, "create-plan-full"));
    click(check());
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
    await flushAsync(15);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(probe.mock.calls.map(([params]) => params.binding_id)).toEqual([primary.id, second.id]);
    expect(probe.mock.calls[0][0].session_check).toMatchObject({ full_access: true, read_only: true, writable: false });
    expect(probe.mock.calls[1][0].session_check).toMatchObject({ full_access: true, writable: true });
    expect(ui.container.textContent).toContain(t("missions.codexSession.teamReady", { count: 2 }));
    click(query(ui, "create-plan-auto"));
    expect(ui.container.textContent).not.toContain(t("missions.codexSession.teamReady", { count: 2 }));
    probe.mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "rejected", false, { reason_code: "codex_effort" }));
    click(check());
    await flushAsync();
    expect(query(ui, "create-error").textContent).toContain("alpha · Effort high");
    expect(query(ui, "reset-rejected-effort")).not.toBeNull();
    act(() => notifyBindingEdited(client, second.id));
    expect(query(ui, "reset-rejected-effort")).not.toBeNull();
    act(() => notifyBindingEdited(client, primary.id));
    expect(query(ui, "reset-rejected-effort")).toBeNull();
    expect(check().textContent).toBe(t("missions.codexSession.reload"));
    expect(save).not.toHaveBeenCalled();
    expect(saveTeam).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["resume", "restart", "edit", "external", "access", "inFlight", "auth"] as const)(
  "두 번째 Codex 연결에서 중단된 팀을 확인한다 (%s)", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = { ...compatibleBinding(), model_id: "alpha", effort: "low" };
    const second = { ...compatibleBinding(), model_id: "alpha", effort: "high" };
    const last = { ...compatibleBinding(), model_id: "beta" };
    await saveMixedTeam(client, { lead: first, builder: second, reviewer: last, integrator: second });
    const original = client.bindingProbe.bind(client);
    const probe = vi.spyOn(client, "bindingProbe").mockImplementationOnce(original)
      .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "unavailable", mode !== "auth", {
        reason_code: mode === "auth" ? "codex_auth" : "codex_timeout",
      }));
    const upload = vi.spyOn(client, "artifactBegin");
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    const check = () => query<HTMLButtonElement>(ui, "check-team-session");
    const resume = () => query<HTMLButtonElement>(ui, "resume-team-session");
    const ids = () => probe.mock.calls.map(([params]) => params.binding_id);
    try {
      await fillRequired(ui);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "진행 중인 목표");
      click(check());
      await flushAsync(15);
      expect(ids()).toEqual([first.id, second.id]);
      const notice = query(ui, "create-error").textContent;
      expect(notice).toContain(t("missions.codexSession.stopped", { index: 2, total: 3 }));
      expect(notice).toContain(t("missions.codexSession.passed", { roles: t("missions.role.lead") }));
      expect(notice).toContain(t("missions.codexSession.pending", { roles: t("missions.role.reviewer") }));
      expect(notice).toContain(t("missions.role.builder"));
      expect(notice).toContain(t("missions.role.integrator"));
      expect(notice).toContain("alpha · Effort high");
      if (mode === "auth") {
        expect(resume()).toBeNull();
        expect(check().textContent).toBe(t("missions.codexSession.retryCheck"));
        expect(notice).toContain(t("missions.codexSession.auth"));
        return;
      }
      expect(resume().textContent).toBe(t("missions.codexSession.resumeCheck"));
      expect(check().textContent).toBe(t("missions.codexSession.restartCheck"));
      if (mode === "edit") {
        act(() => notifyBindingEdited(client, first.id));
      } else if (mode === "external") {
        const before = (await client.bindingList()).bindings.find(item => item.id === first.id)!;
        await client.bindingSave({ request_id: newRequestId(), expected_revision: before.revision,
          binding: { ...before, model_id: "changed" } });
        click(resume());
      } else if (mode === "access") {
        click(query(ui, "create-plan-auto"));
      } else if (mode === "inFlight") {
        probe.mockImplementationOnce(async () => {
          notifyBindingEdited(client, last.id);
          throw new RpcClientError("MODEL_UNAVAILABLE", "late", true, { reason_code: "codex_timeout" });
        });
        click(resume());
      } else {
        click(mode === "resume" ? resume() : check());
      }
      await flushAsync(20);
      expect(resume()).toBeNull();
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("진행 중인 목표");
      expect(create).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
      if (mode !== "resume" && mode !== "restart") {
        expect(probe).toHaveBeenCalledTimes(mode === "inFlight" ? 3 : 2);
        expect(check().textContent).toBe(t(mode === "access" ? "missions.codexSession.checkTeam" : "missions.codexSession.reload"));
        expect(query(ui, "switch-session-model")).toBeNull();
        return;
      }
      expect(ids()).toEqual([first.id, second.id, ...(mode === "resume" ? [] : [first.id]), second.id, last.id]);
      expect(ui.container.textContent).toContain(t("missions.codexSession.teamReady", { count: 3 }));
      probe.mockClear();
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(ids()).toEqual([first.id, second.id, last.id]);
      expect(create).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  },
);

it.each(["resume", "changed", "access", "reconnect"] as const)(
  "시작 직전 중단된 연결만 확인하고 명시적으로 시작할 때 모든 역할을 다시 검사한다 (%s)", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const lead = { ...compatibleBinding(), model_id: "alpha", effort: "low" };
    const builder = { ...compatibleBinding(), model_id: "alpha", effort: "high" };
    const reviewer = { ...compatibleBinding(), model_id: "beta" };
    await saveMixedTeam(client, { lead, builder, reviewer, integrator: builder });
    const original = client.bindingProbe.bind(client);
    const probe = vi.spyOn(client, "bindingProbe").mockImplementationOnce(original)
      .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "timeout", true, { reason_code: "codex_timeout" }));
    const upload = vi.spyOn(client, "artifactBegin");
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    const ids = () => probe.mock.calls.map(([params]) => params.binding_id);
    try {
      await fillAndSubmit(ui, "지금은 연결만 확인");
      const notice = query(ui, "create-error");
      expect(ids()).toEqual([lead.id, builder.id]);
      expect(notice.textContent).toContain(t("missions.codexSession.stopped", { index: 2, total: 3 }));
      expect(notice.textContent).toContain(t("missions.codexSession.pending", { roles: t("missions.role.reviewer") }));
      const retry = query<HTMLButtonElement>(ui, "check-launch-session");
      expect(notice.contains(retry)).toBe(true);
      expect(retry.textContent).toBe(t("missions.codexSession.resumeOnly"));
      if (mode === "changed") {
        const before = (await client.bindingList()).bindings.find(item => item.id === lead.id)!;
        await client.bindingSave({ request_id: newRequestId(), expected_revision: before.revision,
          binding: { ...before, model_id: "replacement" } });
      }
      const save = vi.spyOn(client, "bindingSave");
      if (mode === "reconnect") {
        act(() => {
          applyConnection("connected", 1);
          applyConnection("connected", 2);
        });
      } else click(mode === "access" ? query(ui, "create-plan-auto") : retry);
      await flushAsync(25);
      expect(query(ui, "check-launch-session")).toBeNull();
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("지금은 연결만 확인");
      expect(save).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      if (mode !== "resume") {
        expect(ids()).toEqual([lead.id, builder.id]);
        if (mode === "changed") expect(query(ui, "check-team-session").textContent).toBe(t("missions.codexSession.reload"));
        return;
      }
      expect(ids()).toEqual([lead.id, builder.id, builder.id, reviewer.id]);
      expect(query(ui, "create-error")).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.codexSession.teamReady", { count: 3 }));
      probe.mockClear();
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(ids()).toEqual([lead.id, builder.id, reviewer.id]);
      expect(create).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); resetMissionConnectionForTests(); }
  },
);

it("여러 역할의 Codex 거절 원인에 맞춰 공통 모델과 강도를 고치며 작업을 자동 제출하지 않는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const binding = { ...compatibleBinding(), program: "/tools/codex", model_id: "gpt-6.3-astra", effort: "xhigh" };
  await saveMixedTeam(client, { lead: binding, builder: binding, reviewer: binding, integrator: binding });
  const probe = vi.spyOn(client, "bindingProbe")
    .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "rejected", false, { reason_code: "codex_model" }))
    .mockRejectedValueOnce(new RpcClientError("MODEL_UNAVAILABLE", "rejected", false, { reason_code: "codex_effort" }));
  const upload = vi.spyOn(client, "artifactBegin");
  const create = vi.spyOn(client, "missionCreate");
  const save = vi.spyOn(client, "bindingSave");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await fillAndSubmit(ui, "공통 모델로 검색 개선");
    expect(query(ui, "check-launch-session")).toBeNull();
    const action = () => click(query(ui, "create-error").querySelector("[data-testid=mission-error-action]"));
    expect(query(ui, "switch-session-model")).toBeNull();
    expect(query(ui, "reset-rejected-effort")).toBeNull();
    action();
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-saved-model-field select"));
    click(query(ui, "create-submit"));
    await flushAsync(30);
    action();
    expect(document.activeElement).toBe(ui.container.querySelector("[data-saved-effort]"));
    expect(query(ui, "switch-session-model")).toBeNull();
    click(query(ui, "reset-rejected-effort"));
    await flushAsync(20);
    expect(query(ui, "create-error")).toBeNull();
    // 빠른 설정은 스텁이다 — 거절된 역할의 강도를 기본값으로 되돌린 초안이 넘어갔는지 본다.
    expect(query(ui, "quick-setup-stub")).not.toBeNull();
    expect(quickSetupStub.draft?.roleEfforts).toEqual({ lead: "", builder: "", reviewer: "", integrator: "" });
    expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("공통 모델로 검색 개선");
    expect(probe).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["ko", "en"] as const)("%s 시작 전 연결 실패에서 모델 선택으로 이동해도 목표를 전송하거나 재시도하지 않는다", async language => {
  const previous = useI18nStore.getState().language;
  useI18nStore.setState({ language });
  const client = await configuredClient();
  const probe = vi.spyOn(client, "bindingProbe").mockRejectedValueOnce(
    new RpcClientError("MODEL_UNAVAILABLE", "offline", true, { reason_code: "codex_connection" }));
  const upload = vi.spyOn(client, "artifactBegin");
  const create = vi.spyOn(client, "missionCreate");
  const save = vi.spyOn(client, "bindingSave");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await fillAndSubmit(ui, "입력한 목표 유지");
    const notice = query(ui, "create-error");
    const jump = ui.container.querySelector<HTMLButtonElement>("[data-jump=team]")!;
    expect(jump.textContent).toBe(t("missions.codexSession.reviewIssue"));
    click(jump);
    expect(document.activeElement).toBe(notice);
    expect(notice.querySelector("[data-action=open_settings]")).not.toBeNull();
    expect(query(ui, "check-launch-session").textContent).toBe(t("missions.codexSession.recheckOnly"));
    const alternative = query(ui, "switch-session-model");
    expect(alternative.textContent).toBe(t("missions.codexSession.switchModel"));
    click(alternative);
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-saved-model-field select"));
    expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("입력한 목표 유지");
    expect(probe).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); useI18nStore.setState({ language: previous }); }
});

it("세션 권한이 거절되면 목표를 전송하지 않고 사용자가 직접 권한을 바꾸도록 안내한다", async () => {
  const client = await configuredClient();
  const probe = vi.spyOn(client, "bindingProbe").mockRejectedValueOnce(
    new RpcClientError("POLICY_DENIED", "Codex thread/start rejected [permissions]", false, { reason_code: "codex_permissions" }));
  const upload = vi.spyOn(client, "artifactBegin");
  const create = vi.spyOn(client, "missionCreate");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await fillRequired(ui);
    click(query(ui, "create-plan-full"));
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "유지할 작업 목표");
    click(query(ui, "create-submit"));
    await flushAsync(30);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0][0].session_check).toMatchObject({ full_access: true, read_only: true, writable: true });
    expect(upload).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    const notice = query(ui, "create-error");
    expect(notice.textContent).toContain(t("missions.codexSession.permissions"));
    click(notice.querySelector("[data-testid=mission-error-action]"));
    expect(document.activeElement).toBe(query(ui, "create-plan-full"));
    expect(query<HTMLInputElement>(ui, "create-plan-full").checked).toBe(true);
    click(query(ui, "create-plan-auto"));
    expect(query(ui, "create-error")).toBeNull();
    expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("유지할 작업 목표");
    expect(create).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["미저장", "미검증", "설치 확인 실패"])("CLI 연결이 %s 상태면 제출을 차단하고 첫 역할의 설정 안내로 이동한다", async state => {
  const client = await configuredClient();
  const { bindings } = await client.bindingList();
  vi.spyOn(client, "bindingList").mockResolvedValue({
    bindings: state === "미저장" ? [] : bindings.map(binding => state === "설치 확인 실패"
      ? { ...binding, runtime_version: null }
      : { ...binding, runtime_version: null, checked_at: null, capabilities: newBinding().capabilities }),
  });
  const upload = vi.spyOn(client, "artifactBegin");
  const create = vi.spyOn(client, "missionCreate");
  const control = vi.spyOn(client, "missionControl");
  const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
  try {
    await fillRequired(ui);
    const goal = query<HTMLTextAreaElement>(ui, "create-goal");
    setValue(goal, "로그인 안내 수정");
    const submit = query<HTMLButtonElement>(ui, "create-submit");
    expect(submit.disabled).toBe(true);
    goal.focus();
    pressKey(goal, "Enter", { ctrlKey: true });
    await flushAsync();
    expect(upload).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    const settings = ui.container.querySelector<HTMLButtonElement>(".mission-binding-missing button")!;
    expect(document.activeElement === settings).toBe(true);
    const reason = settings.getAttribute("aria-describedby")!;
    const message = document.getElementById(reason)?.textContent;
    expect(submit.getAttribute("aria-describedby")?.split(" ")).toContain(reason);
    if (state === "설치 확인 실패") {
      expect(message).toContain(bindings[0].label);
      expect(message).toContain(t("missions.settings.probeNow"));
      vi.spyOn(window, "confirm").mockReturnValue(true);
      const previous = useWorkbenchStore.getState();
      try {
        click(settings);
        expect(useWorkbenchStore.getState()).toMatchObject({ settingsGroup: "missions", settingsBindingId: bindings[0].id });
      } finally {
        act(() => useWorkbenchStore.setState(previous));
      }
    } else {
      expect(message).toContain(t("missions.role.lead"));
    }
  } finally { ui.unmount(); }
});

it("읽기 지원만 있는 팀은 쓰기 역할을 안내하고 작업을 생성하지 않는다", async () => {
  const client = await configuredClient();
  const binding = (await client.bindingList()).bindings[0];
  binding.capabilities.scoped_write.supported = false;
  await client.bindingSave({request_id:newRequestId(), expected_revision:binding.revision, binding});
  const create = vi.spyOn(client, "missionCreate");
  const upload = vi.spyOn(client, "artifactBegin");
  const ui = renderUi(<MissionCreate onClose={()=>{}}/>);
  await fillRequired(ui);
  setValue(ui.container.querySelector("[data-testid=create-goal]")!, "Implement the requested change");
  // integrator는 선택 역할이지만 팀에 있으면 기능은 검사한다. 역할은 slug 원문이 아니라 사람 이름으로 보인다.
  expect(ui.container.querySelectorAll(".mission-binding-missing")).toHaveLength(1);
  const missingText = [...ui.container.querySelectorAll(".mission-binding-missing")].map((node) => node.textContent).join(" ");
  expect(missingText).toContain(t("missions.role.builder"));
  expect(missingText).toContain(t("missions.role.integrator"));
  expect(missingText).not.toContain("builder 역할");
  const settings = [...ui.container.querySelectorAll(".mission-binding-missing button")];
  expect(settings).toHaveLength(1);
  const warning = document.getElementById(settings[0].getAttribute("aria-describedby")!);
  const role = [t("missions.role.builder"), t("missions.role.integrator")].join(", ");
  expect(warning?.textContent).toBe(t("missions.create.bindingMissing", { role }));
  // 역할 연결이 모자라면 안내 아래에 빠른 설정을 붙인다(대화상자용 compact).
  expect(ui.container.querySelector("[data-testid=create-quick-setup] [data-testid=quick-setup-stub]")).not.toBeNull();
  expect(quickSetupStub.compact[quickSetupStub.compact.length - 1]).toBe(true);
  // 고정 줄에 요약을 표시하고, 버튼에서 역할별 안내도 읽을 수 있다.
  const reason = query<HTMLElement>(ui, "create-submit-reason");
  expect(reason.textContent).toBe(t("missions.create.teamRequired"));
  const descriptions = query<HTMLButtonElement>(ui, "create-submit").getAttribute("aria-describedby")?.split(" ");
  expect(descriptions).toContain(reason.id);
  for (const button of settings) expect(descriptions).toContain(button.getAttribute("aria-describedby"));
  click(ui.container.querySelector("[data-testid=create-submit]")!); await flushAsync();
  expect(create).not.toHaveBeenCalled(); expect(upload).not.toHaveBeenCalled();
  ui.unmount();
});

describe("MissionCreate 제출 흐름", () => {
  it("선택한 그룹에 생성된 작업만 추가하고 실행 요청에 그룹 정보를 싣지 않는다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const key = "iyagi.missionGroups.v1." + loadedProjectId();
    const previous = localStorage.getItem(key);
    const group = { id: "checkout", name: "결제", members: ["existing"] };
    localStorage.setItem(key, JSON.stringify([group]));
    const ui = renderUi(<MissionCreate initialGroupId={group.id} onClose={vi.fn()} />);
    try {
      expect(query<HTMLSelectElement>(ui, "create-group").value).toBe(group.id);
      await fillAndSubmit(ui, "결제 확인 화면");
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).not.toHaveProperty("groupId");
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
        { ...group, members: ["existing", client.missions[0].id] },
      ]);
    } finally {
      ui.unmount();
      client.dispose();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it.each(["열린 창", "닫힌 창"])("%s에서 팀 추천은 초안을 유지하고 직접 고른 팀은 목표와 폴더를 보존해 적용한다", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await saveTeam(client, "기존 팀");
    const create = vi.spyOn(client, "missionCreate");
    openMissionCreate("/fixture");
    const ui = renderUi(<MissionCreateSidebar />);
    const team = () => query<HTMLSelectElement>(ui, "create-team");
    try {
      await flushAsync();
      setValue(query(ui, "create-goal"), "결제 안내 수정");
      setValue(query(ui, "create-repo"), "/edited");
      expect(team().value).toBe(first.id);
      const second = await saveTeam(client, "직접 고른 팀");
      act(() => openMissionCreate("/fixture", { templateId: second.id }));
      await flushAsync();
      expect(team().value).toBe(first.id);
      if (mode === "닫힌 창") act(() => useWorkbenchStore.getState().closeMissionCreate());
      const list = vi.spyOn(client, "templateList");
      act(() => openMissionCreate("/fixture", { templateId: second.id, selectTemplate: true }));
      await flushAsync();
      expect(list).toHaveBeenCalledTimes(1);
      expect(team().value).toBe(second.id);
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("결제 안내 수정");
      expect(query<HTMLInputElement>(ui, "create-repo").value).toBe("/edited");
      setValue(team(), first.id);
      await flushAsync();
      expect(team().value).toBe(first.id);
      expect(create).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      useWorkbenchStore.getState().closeMissionCreate();
      client.dispose();
    }
  });

  it.each([
    ["같은 그룹", "checkout", "checkout"],
    ["저장소별 자동 분류", "", ""],
    ["그룹 미지정", undefined, "other"],
  ] as const)("관제에서 같은 초안으로 돌아오면 입력을 유지하고 이번 그룹 요청을 적용한다 · %s", async (_, requested, expected) => {
    const client = await configuredClient();
    const key = "iyagi.missionGroups.v1." + loadedProjectId();
    const previous = localStorage.getItem(key);
    const groups = [
      { id: "checkout", name: "결제", members: ["existing"] },
      { id: "other", name: "기타", members: [] },
    ];
    localStorage.setItem(key, JSON.stringify(groups));
    const open = () => openMissionCreate("/fixture", { groupId: requested });
    open();
    const ui = renderUi(<MissionCreateSidebar />);
    try {
      await fillRequired(ui);
      setValue(query(ui, "create-goal"), "결제 확인 화면");
      setValue(query(ui, "create-group"), "other");
      act(() => openMissionFleet());
      expect(query(ui, "create-goal")).toBeNull();
      act(open);
      await flushAsync();
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("결제 확인 화면");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("Required outcome");
      expect(query<HTMLSelectElement>(ui, "create-group").value).toBe(expected);
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(client.missions).toHaveLength(1);
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(groups.map(group => group.id === expected
        ? { ...group, members: [...group.members, client.missions[0].id] } : group));
    } finally {
      ui.unmount();
      useWorkbenchStore.getState().closeMissionCreate();
      useWorkbenchStore.getState().closeModal();
      client.dispose();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it.each(["그대로 시작", "자동 분류 선택", "새 그룹 만들기"])("작성 중 선택한 그룹이 사라지면 분류 방식을 알리고 목표를 유지한다 · %s", async action => {
    const client = await configuredClient();
    const key = "iyagi.missionGroups.v1." + loadedProjectId();
    const previous = localStorage.getItem(key);
    const group = { id: "checkout", name: "결제", members: ["existing"] };
    localStorage.setItem(key, JSON.stringify([group]));
    const ui = renderUi(<MissionCreate initialGroupId={group.id} onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const select = query<HTMLSelectElement>(ui, "create-group");
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      setValue(goal, "결제 확인 화면");
      act(() => goal.focus());
      localStorage.setItem(key, "[]");
      act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      const warning = document.getElementById(select.getAttribute("aria-describedby")!)!;
      expect(warning.textContent).toBe(t("missions.groups.fallback"));
      expect(submit.getAttribute("aria-describedby")?.split(" ")).toContain(warning.id);
      expect(select.selectedOptions[0].disabled).toBe(true);
      expect(document.activeElement).toBe(goal);
      if (action === "자동 분류 선택") {
        setValue(select, "");
        localStorage.setItem(key, JSON.stringify([group]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect(select.value).toBe("");
      } else if (action === "새 그룹 만들기") {
        click(ui.container.querySelector(".mission-group-picker > button:last-of-type"));
        const name = ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
        setValue(name, "Release");
        const atFocus = vi.fn();
        select.addEventListener("focus", () => atFocus(select.selectedOptions[0]?.textContent, warning.isConnected), { once: true });
        pressKey(name, "Enter");
        expect(document.activeElement).toBe(select);
        expect(atFocus).toHaveBeenCalledWith("Release", false);
      }
      if (action !== "그대로 시작") {
        expect(warning.isConnected).toBe(false);
        expect(select.hasAttribute("aria-describedby")).toBe(false);
        expect(submit.getAttribute("aria-describedby")?.split(" ") ?? []).not.toContain(warning.id);
      }
      expect(goal.value).toBe("결제 확인 화면");
      expect(submit.disabled).toBe(false);
      click(submit);
      await flushAsync(60);
      expect(client.missions).toHaveLength(1);
      expect(useMissionUiStore.getState().getUi(client.missions[0].id).startRequested).toBe(true);
      const saved = JSON.parse(localStorage.getItem(key)!);
      if (action === "새 그룹 만들기") {
        expect(saved).toEqual([{ id: expect.any(String), name: "Release", members: [client.missions[0].id] }]);
      } else expect(saved).toEqual(action === "자동 분류 선택" ? [group] : []);
    } finally {
      ui.unmount();
      client.dispose();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it("그룹 목록을 읽을 수 없을 때 작성 화면을 닫아도 복구된 그룹을 초안에서 다시 선택한다", async () => {
    const client = await configuredClient();
    const key = "iyagi.missionGroups.v1." + loadedProjectId();
    const previous = localStorage.getItem(key);
    const group = { id: "checkout", name: "결제", members: [] };
    localStorage.setItem(key, JSON.stringify([group]));
    let ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(query<HTMLSelectElement>(ui, "create-group"), group.id);
      localStorage.setItem(key, "invalid");
      act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      expect(query(ui, "create-group").hasAttribute("aria-describedby")).toBe(true);
      ui.unmount();
      localStorage.setItem(key, JSON.stringify([group]));
      ui = renderUi(<MissionCreate onClose={vi.fn()} />);
      await flushAsync();
      const restored = query<HTMLSelectElement>(ui, "create-group");
      expect(restored.value).toBe(group.id);
      expect(restored.hasAttribute("aria-describedby")).toBe(false);
    } finally {
      ui.unmount();
      client.dispose();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it.each(["network", "unknownCost"])("새로고침에서 제외되는 %s 설정을 바꾸면 설정 화면 이동을 취소할 수 있다", async field => {
    const client = await configuredClient();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const settings = query<HTMLDetailsElement>(ui, "create-run-settings");
      settings.open = true;
      const network = settings.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      const cost = settings.querySelector("select")!;
      const nextCost = cost.value === "block" ? "allow_with_notice" : "block";
      if (field === "network") click(network);
      else setValue(cost, nextCost);
      const help = ui.container.querySelector<HTMLDetailsElement>(".mission-create-team-help")!;
      help.open = true;
      click(help.querySelector("button")!);
      expect(confirm).toHaveBeenCalledWith(t("missions.create.leaveWarning"));
      expect(useWorkbenchStore.getState().page).toBe("terminal");
      if (field === "network") expect(network.checked).toBe(true);
      else expect(cost.value).toBe(nextCost);
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("제출 버튼이 비활성화되기 전에 연속으로 눌러도 목표 업로드와 작업 생성은 한 번만 요청한다", async () => {
    const client = await configuredClient();
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "검색 결과에 문서 제목 표시");
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      const inspect = client.repositoryInspect.bind(client);
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const inspection = vi.spyOn(client, "repositoryInspect").mockImplementation(async params => {
        await pending;
        return inspect(params);
      });
      const upload = vi.spyOn(client, "artifactBegin");
      const create = vi.spyOn(client, "missionCreate");

      act(() => { submit.click(); submit.click(); submit.click(); });
      expect(submit.disabled).toBe(true);
      expect(submit.textContent).toBe(t("missions.create.creating"));
      expect(goal.disabled).toBe(true);
      expect(create).not.toHaveBeenCalled();

      await act(async () => release());
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(client.missions).toHaveLength(1);
      expect(inspection).toHaveBeenCalledTimes(1);
      expect(upload).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
    }
  });

  it("Ctrl+Enter와 클릭으로 연속 제출해도 생성 응답 전후에 작업을 한 번만 요청한다", async () => {
    const client = await configuredClient();
    const create = client.missionCreate.bind(client);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const request = vi.spyOn(client, "missionCreate").mockImplementation(async params => {
      await pending;
      return create(params);
    });
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      setValue(goal, "검색 결과 정렬 개선");
      const submitAgain = () => act(() => {
        pressKey(goal, "Enter", { ctrlKey: true });
        submit.click();
        pressKey(goal, "Enter", { ctrlKey: true });
      });
      submitAgain();
      await flushAsync(60);
      expect(request).toHaveBeenCalledTimes(1);
      expect(submit.disabled).toBe(true);
      submitAgain();
      await flushAsync(60);
      expect(request).toHaveBeenCalledTimes(1);
      expect(client.missions).toHaveLength(0);
      expect(onClose).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().toast).toBeNull();

      await act(async () => release());
      await flushAsync(60);
      expect(request).toHaveBeenCalledTimes(1);
      expect(client.missions).toHaveLength(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      const { tabs, activeTabId, toast } = useWorkbenchStore.getState();
      expect(tabs.find(tab => tab.id === activeTabId)).toMatchObject({
        kind: "mission", missionId: client.missions[0].id, title: "검색 결과 정렬 개선",
      });
      expect(toast).toBe(`${t("missions.create.created")} · 검색 결과 정렬 개선`);
    } finally {
      ui.unmount();
    }
  });

  it.each([
    ["NOT_FOUND", "missions.create.goalExpired"],
    ["CONTENT_EXPIRED", "missions.create.goalExpired"],
    ["INTEGRITY_FAILED", "missions.create.goalIntegrityFailed"],
  ] as const)("생성 요청의 %s 거절은 재업로드를 안내하고 직접 재제출할 때만 목표 참조를 교체한다", async (code, key) => {
    const client = await configuredClient();
    const upload = vi.spyOn(client, "artifactBegin");
    const create = vi.spyOn(client, "missionCreate").mockRejectedValueOnce(new RpcClientError(code, "goal rejected"));
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillAndSubmit(ui, "검색 개선");
      expect(query(ui, "mission-error-message").textContent).toBe(t(key));
      expect(query(ui, "create-error").querySelector("details")?.textContent).toContain(code);
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("검색 개선");
      expect(upload).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(upload).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenCalledTimes(2);
      const [first, retry] = create.mock.calls.map(([params]) => params);
      expect(retry.request_id).not.toBe(first.request_id);
      expect(retry.goal_ref.id).not.toBe(first.goal_ref.id);
      expect(retry.goal_ref.sha256).toBe(first.goal_ref.sha256);
      expect(client.missions).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it("REQUEST_CONFLICT 직후 더블클릭은 무시하고 직접 재제출할 때만 요청 ID를 교체한다", async () => {
    const client = await configuredClient();
    const upload = vi.spyOn(client, "artifactBegin");
    const create = vi.spyOn(client, "missionCreate").mockRejectedValueOnce(
      new RpcClientError("REQUEST_CONFLICT", "request id already recorded with a different payload"),
    );
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "검색 개선");
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      const activate = (detail: number) =>
        dispatch(submit, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      activate(1);
      await flushAsync(60);
      expect(submit.disabled).toBe(false);
      activate(2);
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(query(ui, "mission-error-message").textContent).toBe(t("missions.create.requestConflict"));
      expect(query(ui, "create-error").querySelector("details")?.textContent).toContain("REQUEST_CONFLICT");
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("검색 개선");
      expect(client.missions).toHaveLength(0);
      const first = create.mock.calls[0][0];
      const originalId = first.request_id;
      activate(1);
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(2);
      const retry = create.mock.calls[1][0];
      expect(retry.request_id).toMatch(UUID);
      expect(retry.request_id).not.toBe(originalId);
      expect(retry).toEqual({ ...first, request_id: retry.request_id });
      expect(upload).toHaveBeenCalledTimes(1);
      expect(client.missions).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it.each([
    { scenario: "바로 재시도" },
    { scenario: "다시 열기", reopen: true },
    { scenario: "기본 완료 조건으로 언어 전환", changeLanguage: true, defaultCondition: true },
    { scenario: "세부 작업 작성 후 언어 전환", changeLanguage: true, withStep: true },
  ])("생성 응답만 유실되면 재업로드 없이 같은 요청을 재전송해 중복 생성을 막는다 ($scenario)", async scenario => {
    const language = useI18nStore.getState().language;
    const client = await configuredClient();
    const upload = vi.spyOn(client, "artifactBegin");
    const send = client.missionCreate.bind(client);
    const create = vi.spyOn(client, "missionCreate").mockImplementationOnce(async params => {
      await send(params);
      throw new RpcClientError("DAEMON_UNAVAILABLE", "response lost", true);
    });
    const onClose = vi.fn();
    let ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillRequired(ui);
      setValue(query(ui, "create-goal"), "검색 개선");
      if (scenario.defaultCondition) setValue(query(ui, "create-req-0"), "");
      if (scenario.withStep) {
        click(query(ui, "outline-open"));
        const editor = query(ui, "mission-outline");
        click(Array.from(editor.querySelectorAll("button")).find(button => button.textContent === "작업 추가")!);
        setValue(query(ui, "outline-step-0"), "검색 정렬 개선");
      }
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(client.missions).toHaveLength(1);
      expect(onClose).not.toHaveBeenCalled();
      if (scenario.changeLanguage) act(() => useI18nStore.setState({ language: language === "ko" ? "en" : "ko" }));
      if (scenario.reopen) {
        ui.unmount();
        ui = renderUi(<MissionCreate onClose={onClose} />);
        await flushAsync(8);
        expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("검색 개선");
      }
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(client.missions).toHaveLength(1);
      expect(upload).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language });
    }
  });

  it.each(["다른 그룹", "같은 그룹", "미배정"])("생성 응답 유실 후 재시도하면 최신 작업 소속과 순서를 보존한다 · %s", async owner => {
    const client = await configuredClient();
    const key = "iyagi.missionGroups.v1." + loadedProjectId();
    const previous = localStorage.getItem(key);
    const group = { id: "release", name: "Release", members: ["first", "last"] };
    const other = { id: "other", name: "Other", members: ["existing"] };
    localStorage.setItem(key, JSON.stringify([group, other]));
    const send = client.missionCreate.bind(client);
    const create = vi.spyOn(client, "missionCreate").mockImplementationOnce(async params => {
      await send(params);
      throw new RpcClientError("DAEMON_UNAVAILABLE", "response lost", true);
    });
    const ui = renderUi(<MissionCreate initialGroupId={group.id} onClose={vi.fn()} />);
    try {
      await fillAndSubmit(ui, "배포 확인");
      expect(client.missions).toHaveLength(1);
      const id = client.missions[0].id;
      // 다른 창의 storage 알림이 도착하기 전에 같은 생성 요청을 다시 보낸다.
      if (owner === "같은 그룹") group.members.splice(1, 0, id);
      if (owner === "다른 그룹") other.members.unshift(id);
      other.members.push("later");
      localStorage.setItem(key, JSON.stringify([group, other]));
      const write = vi.spyOn(localStorage, "setItem");
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
      expect(client.missions).toHaveLength(1);
      expect(useMissionUiStore.getState().getUi(id).startRequested).toBe(true);
      expect(write.mock.calls.filter(([storageKey]) => storageKey === key)).toHaveLength(owner === "미배정" ? 1 : 0);
      const expected = owner === "미배정" ? { ...group, members: [...group.members, id] } : group;
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([expected, other]);
      const toast = useWorkbenchStore.getState().toast;
      expect(toast).not.toContain(t("missions.groups.attachFailed"));
      expect(toast?.includes(t("missions.groups.keptAssignment"))).toBe(owner === "다른 그룹");
    } finally {
      ui.unmount();
      client.dispose();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it("생성 실패 후 Escape로 닫고 다시 열어 재시도하면 최초 요청 ID와 본문을 재사용한다", async () => {
    const client = await configuredClient();
    const upload = vi.spyOn(client, "artifactBegin");
    const create = vi.spyOn(client, "missionCreate").mockRejectedValueOnce(
      new RpcClientError("DAEMON_UNAVAILABLE", "offline", true),
    );
    const onClose = vi.fn();
    let ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillAndSubmit(ui, "검색 개선");
      expect(create).toHaveBeenCalledTimes(1);
      expect(hasUnsavedMissionInput("")).toBe(true);
      const { request_id, ...body } = structuredClone(create.mock.calls[0][0]);
      expect(request_id).toMatch(UUID);
      pressKey(query(ui, "create-error"), "Escape");
      expect(onClose).toHaveBeenCalledTimes(1);
      ui.unmount();
      ui = renderUi(<MissionCreate onClose={onClose} />);
      await flushAsync(8);
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("검색 개선");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("Required outcome");
      expect(create).toHaveBeenCalledTimes(1);
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(2);
      const { request_id: retryId, ...retryBody } = create.mock.calls[1][0];
      expect(retryId).toBe(request_id);
      expect(retryBody).toStrictEqual(body);
      expect(upload).toHaveBeenCalledTimes(1);
      expect(client.missions).toHaveLength(1);
      expect(hasUnsavedMissionInput("")).toBe(false);
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); }
  });

  it("목표 저장에 실패하면 저장소 오류를 알리고 입력한 목표 그대로 다시 제출할 수 있다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "artifactBegin").mockRejectedValueOnce(
      new RpcClientError("STORAGE_UNAVAILABLE", "upload directory unavailable", true),
    );
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    const goal = "검색 결과에 문서 제목을 표시해 주세요.";
    await fillAndSubmit(ui, goal);
    expect(query(ui, "mission-error-message").textContent).toBe(t("missions.error.code.storageUnavailable"));
    expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe(goal);
    expect(create).not.toHaveBeenCalled();

    click(query(ui, "create-submit"));
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(1);
    expect(client.missions).toHaveLength(1);
    ui.unmount();
  });

  it("32개 작업 중 첫 작업을 편집해도 다른 행의 선행 요약을 다시 만들지 않는다", () => {
    const initial = Array.from({ length: 32 }, (_, i) => ({ text: "작업 " + i, after: i ? [i] : [] }));
    const joins = initial.slice(1).map(step => vi.spyOn(step.after, "join"));
    function Editor() {
      const [steps, setSteps] = useState(initial);
      return <OutlineEditor current={{ goal: "목표", steps, requirements: [] }} path="/fixture"
        instruction="" setInstruction={vi.fn()} proposal={null} setProposal={vi.fn()} busy={false}
        setBusy={vi.fn()} disabled={false} requirements={[]} apply={vi.fn()} setSteps={setSteps} setup={vi.fn()} />;
    }
    const ui = renderUi(<Editor />);
    try {
      click(ui.container.querySelector(".outline-compact-step"));
      const field = (i: number) => query<HTMLInputElement>(ui, "outline-step-" + i);
      expect(document.activeElement).toBe(field(0));
      expect(joins.every(join => join.mock.calls.length > 0)).toBe(true);
      joins.forEach(join => join.mockClear());
      for (const text of ["검", "검토", "검토 완료"]) setValue(field(0), text);
      expect(joins.reduce((sum, join) => sum + join.mock.calls.length, 0)).toBe(0);
      setValue(field(31), "마지막 작업");
      expect(field(0).value).toBe("검토 완료");
      expect(field(31).value).toBe("마지막 작업");
      const details = field(1).closest("fieldset")!.querySelector("details")!;
      act(() => {
        details.open = true;
        details.dispatchEvent(new Event("toggle"));
      });
      setValue(field(0), "검토 보완");
      expect(details.querySelector("label")?.textContent).toContain("검토 보완");
      click(details.querySelector("input"));
      expect(field(0).closest("fieldset")!.querySelectorAll("button")[1].disabled).toBe(false);
    } finally {
      ui.unmount();
      joins.forEach(join => join.mockRestore());
    }
  });

  it("추가 요청을 입력할 때 미션 변경안을 다시 그리지 않고 작업 선택은 반영한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const proposal = {
      goal: "추천 목표",
      steps: Array.from({ length: 12 }, (_, i) => ({ text: "작업 " + i, after: i ? [i] : [] })),
      requirements: Array.from({ length: 6 }, (_, i) => "조건 " + i),
    };
    const stringify = vi.spyOn(JSON, "stringify");
    Object.assign(client, { missionOutline: vi.fn(async () => {
      // 요청 크기 검사를 제외하고 응답 이후 원본 비교 비용만 센다.
      stringify.mockClear();
      return proposal;
    }) });
    const review = vi.spyOn(reviewModule, "OutlineReview");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "내 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(review).toHaveBeenCalled();
      const originalEncodes = () => stringify.mock.calls.filter(([value]) =>
        value?.goal === "내 목표" && Array.isArray(value.steps));
      expect(originalEncodes()).toHaveLength(0);
      review.mockClear();
      const input = query<HTMLTextAreaElement>(ui, "outline-instruction");
      for (const value of ["검", "검토", "검토 ", "검토 추", "검토 추가"]) setValue(input, value);
      expect(input.value).toBe("검토 추가");
      expect(review.mock.calls).toHaveLength(0);
      expect(originalEncodes()).toHaveLength(0);
      click(query(ui, "outline-select-step-0"));
      expect(query<HTMLInputElement>(ui, "outline-select-step-11").checked).toBe(false);
      expect(input.value).toBe("검토 추가");
    } finally {
      ui.unmount();
      stringify.mockRestore();
      review.mockRestore();
    }
  });

  it("AI 제안 목표를 적용 전에 수정하고 원본 유지와 전환해도 사용자 입력과 수정안을 구분한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    Object.assign(client, { missionOutline: vi.fn(async () => ({
      goal: "추천 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    })) });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "내 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(query(ui, "outline-generate"));
      await flushAsync();
      const preview = query(ui, "outline-preview");
      const edit = () => preview.querySelector<HTMLTextAreaElement>("textarea")!;
      goal.focus();
      click(query(ui, "create-fix-blocker"));
      expect(document.activeElement).toBe(preview);
      expect(edit()).not.toBeNull();
      expect(edit().value).toBe("추천 목표");
      expect(preview.textContent).toContain("AI 제안 목표");
      const apply = query<HTMLButtonElement>(ui, "outline-apply");
      const revise = query<HTMLButtonElement>(ui, "outline-generate");
      for (const invalid of ["  ", " \u200b\u2060 ", "검색\u0007 개선", "검색\u0085개선"]) {
        setValue(edit(), invalid);
        expect(apply.disabled).toBe(true);
        expect(revise.disabled).toBe(true);
        expect(goal.value).toBe("내 목표");
        expect(preview.querySelector('[role="alert"]')).not.toBeNull();
      }
      click(preview.querySelector(".outline-review button.link"));
      expect(edit().value).toBe("추천 목표");
      expect(apply.disabled).toBe(false);
      expect(revise.disabled).toBe(false);
      expect(preview.querySelector('[role="alert"]')).toBeNull();
      setValue(edit(), "수정한 목표\n두 번째 줄");
      expect(preview.textContent).toContain("직접 수정한 목표");
      const keep = preview.querySelector('[aria-label="목표 · 원본 유지"]')!;
      click(keep);
      expect(preview.querySelector(".outline-review p")?.textContent).toBe("내 목표");
      click(keep);
      expect(edit().value).toBe("수정한 목표\n두 번째 줄");
      const condition = query<HTMLInputElement>(ui, "outline-select-condition-0");
      click(condition);
      expect(condition.checked).toBe(false);
      const selectAll = () => Array.from(preview.querySelectorAll("button")).find(b => b.textContent === "제안 전체 선택");
      click(selectAll()!);
      expect(condition.checked).toBe(true);
      expect(edit().value).toBe("수정한 목표\n두 번째 줄");
      expect(selectAll()).toBeUndefined();
      expect(goal.value).toBe("내 목표");
      click(apply);
      expect(goal.value).toBe("수정한 목표\n두 번째 줄");
    } finally { ui.unmount(); }
  });

  it("AI 변경안 적용 직전 입력 이벤트 없이 일부 수정한 제안 목표도 다시 검토한 뒤 적용한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    Object.assign(client, { missionOutline: async () => ({
      goal: "배포 준비", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    }) });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "내 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(query(ui, "outline-generate"));
      await flushAsync();
      const apply = query<HTMLButtonElement>(ui, "outline-apply");
      setValue(goal, "내 목표 추가");
      expect(apply.disabled).toBe(true);
      setValue(goal, "내 목표");
      const edit = query(ui, "outline-preview").querySelector("textarea")!;
      edit.setRangeText("테스트 ", 3, 3);
      click(apply);
      expect(goal.value).toBe("내 목표");
      expect(document.activeElement).toBe(edit);
      expect(edit.value).toBe("배포 테스트 준비");
      click(apply);
      expect(goal.value).toBe("배포 테스트 준비");
    } finally { ui.unmount(); }
  });

  it("AI 재작성 후 목표만 적용하면 원본 유지를 선택한 수동 작업과 완료 조건을 보존한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    Object.assign(client, { missionOutline: async ({ instruction }: OutlineRequest) => ({
      goal: instruction ? "수정 제안" : "첫 제안",
      steps: [{ text: "AI 작업", after: [] }], requirements: ["AI 조건"],
    }) });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "내 목표");
      setValue(query(ui, "create-req-0"), "  직접 쓴 조건  ");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(Array.from(query(ui, "mission-outline").querySelectorAll("button")).find(b => b.textContent === "작업 추가")!);
      setValue(query(ui, "outline-step-0"), "직접 쓴 작업");
      query<HTMLButtonElement>(ui, "outline-generate").focus();
      click(query(ui, "outline-generate"));
      await flushAsync();
      const preview = query(ui, "outline-preview");
      expect(document.activeElement).toBe(preview);
      const guidance = () => document.getElementById(preview.getAttribute("aria-describedby") ?? "")?.textContent;
      expect(guidance()).toBe("적용 전에 변경 항목을 검토하세요. 목표 · 세부 작업 · 완료 조건");
      expect(goal.value).toBe("내 목표");
      const warning = () => preview.querySelector(".mission-create-warning");
      expect(warning()).toBeNull();
      click(query(ui, "outline-select-step-0"));
      expect(warning()?.textContent).toContain("기존 세부 작업이 모두 삭제됩니다.");
      click(query(ui, "outline-select-condition-0"));
      expect(warning()?.textContent).toContain("기존 완료 조건이 모두 삭제됩니다.");
      expect(warning()?.textContent).toContain("원본 유지");
      expect(query(ui, "outline-apply").getAttribute("aria-describedby")?.split(" ")).toContain(warning()?.id);
      expect(goal.value).toBe("내 목표");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("  직접 쓴 조건  ");
      for (const section of ["세부 작업", "완료 조건"]) {
        click(query(ui, "outline-preview").querySelector(`[aria-label="${section} · 원본 유지"]`));
      }
      expect(warning()).toBeNull();
      expect(guidance()).toBe("적용 전에 변경 항목을 검토하세요. 목표");
      const keepGoal = preview.querySelector('[aria-label="목표 · 원본 유지"]')!;
      click(keepGoal);
      expect(guidance()).toBe("선택한 내용이 원본과 같습니다.");
      click(keepGoal);
      setValue(query(ui, "outline-instruction"), "목표만 보강");
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(guidance()).toBe("적용 전에 변경 항목을 검토하세요. 목표");
      click(query(ui, "outline-apply"));
      expect(goal.value).toBe("수정 제안");
      expect(query(ui, "mission-outline").querySelector('[role="status"]')?.textContent)
        .toBe("변경안을 적용했습니다. 목표");
      expect([
        query<HTMLInputElement>(ui, "outline-step-0").value,
        query<HTMLInputElement>(ui, "create-req-0").value,
      ]).toEqual(["직접 쓴 작업", "  직접 쓴 조건  "]);
    } finally { ui.unmount(); }
  });

  it("재작성 목표가 원본과 같아져도 원본 유지를 해제할 때 초점을 잃지 않고 목표를 편집할 수 있다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    Object.assign(client, { missionOutline: async ({ instruction }: OutlineRequest) => ({
      goal: instruction ? "내 목표" : "추천 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    }) });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "내 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const generate = query<HTMLButtonElement>(ui, "outline-generate");
      generate.focus();
      click(generate);
      await flushAsync();
      const preview = query(ui, "outline-preview");
      const keep = () => preview.querySelector<HTMLInputElement>('[aria-label="목표 · 원본 유지"]')!;
      click(keep());
      setValue(query(ui, "outline-instruction"), "목표는 그대로 유지");
      generate.focus();
      click(generate);
      await flushAsync();
      expect(document.activeElement).toBe(preview);
      const toggle = keep();
      expect(toggle?.checked).toBe(true);
      toggle.focus();
      click(toggle);
      expect(document.activeElement === toggle).toBe(true);
      const edit = preview.querySelector("textarea")!;
      edit.focus();
      setValue(edit, "수정한 목표");
      const apply = query<HTMLButtonElement>(ui, "outline-apply");
      apply.focus();
      click(apply);
      expect(goal.value).toBe("수정한 목표");
      expect(document.activeElement).toBe(goal);
    } finally { ui.unmount(); }
  });

  it.each([false, true])("AI 재작성 후 직접 수정한 목표와 원본 유지 선택을 보존한다 (원본 유지 %s)", async keep => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const generate = vi.fn(async ({ instruction }: OutlineRequest) => ({
      goal: instruction ? "두 번째 제안" : "첫 제안",
      steps: [{ text: instruction ? "새 작업" : "분석", after: [] }], requirements: ["확인"],
    }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "내 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(query(ui, "outline-generate"));
      await flushAsync();
      const edit = () => ui.container.querySelector<HTMLTextAreaElement>(".outline-review textarea")!;
      const original = () => ui.container.querySelector<HTMLInputElement>('[aria-label="목표 · 원본 유지"]')!;
      setValue(edit(), "직접 수정한 목표");
      if (keep) click(original());
      setValue(query(ui, "outline-instruction"), "세부 작업만 보강");
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate.mock.calls[1][0].current.goal).toBe(keep ? "내 목표" : "직접 수정한 목표");
      expect(goal.value).toBe("내 목표");
      expect(original().checked).toBe(keep);
      if (keep) click(original());
      expect(edit().value).toBe("직접 수정한 목표");
      if (keep) {
        click(ui.container.querySelector(".outline-review button.link"));
        expect(edit().value).toBe("두 번째 제안");
      }
      click(query(ui, "outline-apply"));
      expect(goal.value).toBe(keep ? "두 번째 제안" : "직접 수정한 목표");
      expect(query<HTMLInputElement>(ui, "outline-step-0").value).toBe("새 작업");
    } finally { ui.unmount(); }
  });

  it.each(["ko", "en"] as const)("AI 초안의 저장소 이름 조회 실패 후 포함을 해제하면 안내가 사라지고 같은 입력으로 재시도한다 (%s)", async language => {
    const originalLanguage = useI18nStore.getState().language;
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const generate = vi.fn(async (_request: OutlineRequest) => ({
      goal: "새 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    })).mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "outline_repository"));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "검색 개선");
      setValue(query<HTMLInputElement>(ui, "create-req-0"), "정렬 유지");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      const include = editor.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      const button = query<HTMLButtonElement>(ui, "outline-generate");
      setValue(query<HTMLTextAreaElement>(ui, "outline-instruction"), "검증 추가");
      click(include);
      click(button);
      await flushAsync();
      expect(generate.mock.calls[0][0].repository).not.toBeNull();
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("최상위 이름 포함을 해제");
      act(() => useI18nStore.setState({ language }));
      if (language === "en") {
        expect(editor.querySelector('[role="alert"]')?.textContent).toContain("exclude the top-level names");
      }
      click(include);
      expect(include.checked).toBe(false);
      expect(editor.querySelector('[role="alert"]')).toBeNull();
      expect(button.disabled).toBe(false);
      click(button);
      await flushAsync();
      expect(generate.mock.calls[1][0]).toMatchObject({
        repository: null, instruction: "검증 추가", current: { goal: "검색 개선", requirements: ["정렬 유지"] },
      });
      expect(query(ui, "outline-preview").textContent).toContain("새 목표");
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: originalLanguage });
    }
  });

  it("연결 조회 중 AI 제안 편집기를 다시 펼쳐도 진행 중인 조회만 공유한다", async () => {
    const client = await configuredClient();
    const config = { model: "fixture", base_url: "http://localhost/v1", has_key: false };
    let finish!: () => void;
    const reads = vi.spyOn(client, "automationAiGet")
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ config }); }))
      .mockResolvedValue({ config: null });
    const generate = vi.fn(async (_request: OutlineRequest) => ({
      goal: "정렬 개선", steps: [{ text: "분석", after: [] }], requirements: ["순서 유지"],
    }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(query(ui, "create-goal"), "검색 개선");
      const toggle = () => click(query(ui, "outline-open"));
      toggle();
      expect(reads).toHaveBeenCalledTimes(1);
      toggle();
      toggle();
      expect(reads).toHaveBeenCalledTimes(1);
      await act(async () => finish());
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate).toHaveBeenCalledTimes(1);
      expect(generate.mock.calls[0][0].model).toBe(config.model);
      click(query(ui, "outline-apply"));
      toggle();
      toggle();
      await flushAsync();
      expect(reads).toHaveBeenCalledTimes(2);
      expect(query<HTMLButtonElement>(ui, "outline-generate").disabled).toBe(true);
    } finally { ui.unmount(); }
  });

  it("모델 연결 재시도 중 연속 클릭이 성공 응답을 무효화하지 않고 최신 수동 입력을 유지한다", async () => {
    const client = await configuredClient();
    const config = { model: "fixture", base_url: "http://localhost/v1", has_key: false };
    let finish!: () => void;
    const reads = vi.spyOn(client, "automationAiGet")
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ config }); }))
      .mockRejectedValue(new Error("duplicate"));
    const generate = vi.fn(async (_params: OutlineRequest) => ({
      goal: "새 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      const retry = Array.from(editor.querySelectorAll("button")).find(b => b.textContent === "연결 다시 읽기")!;
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("모델 연결 정보를 불러오지 못했습니다");
      const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(instruction, "원래 요청");
      retry.focus();
      click(retry);
      expect(editor.textContent).toContain("모델 확인 중");
      expect(retry.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(retry);
      click(retry);
      setValue(instruction, "수동으로 수정한 요청");
      await act(async () => finish());
      expect.soft(reads).toHaveBeenCalledTimes(2);
      expect(editor.querySelector('[role="alert"]')).toBeNull();
      expect(retry.getAttribute("aria-disabled")).toBeNull();
      expect(goal.value).toBe("원래 목표");
      expect(instruction.value).toBe("수동으로 수정한 요청");
      const write = query<HTMLButtonElement>(ui, "outline-generate");
      expect(write.disabled).toBe(false);
      click(write);
      await flushAsync();
      expect(generate.mock.calls[0][0]).toMatchObject({ current: { goal: goal.value }, instruction: "수동으로 수정한 요청" });
      expect(query(ui, "outline-preview").textContent).toContain("새 제안");
    } finally { ui.unmount(); }
  });

  it("AI 초안 실패 후 연결을 다시 읽어 모델이 없으면 이유를 알리고 복구 후 같은 입력으로 재시도한다", async () => {
    const client = await configuredClient();
    const config = { model: "fixture", base_url: "http://localhost/v1", has_key: false };
    vi.spyOn(client, "automationAiGet")
      .mockResolvedValueOnce({ config })
      .mockResolvedValueOnce({ config: null })
      .mockResolvedValue({ config });
    const generate = vi.fn(async (_request: OutlineRequest) => ({
      goal: "새 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    })).mockRejectedValueOnce(new RpcClientError("CAPABILITY_UNAVAILABLE", "outline_connection"));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "검색 개선");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      const refresh = Array.from(editor.querySelectorAll("button")).find(b => b.textContent === "연결 다시 읽기")!;
      const write = query<HTMLButtonElement>(ui, "outline-generate");
      setValue(query<HTMLTextAreaElement>(ui, "outline-instruction"), "정렬 유지");
      click(write);
      await flushAsync();
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("모델 연결이 바뀌었거나");
      click(refresh);
      await flushAsync();
      expect(write.disabled).toBe(true);
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("자동입력에 모델을 연결해 주세요");
      click(refresh);
      await flushAsync();
      expect(editor.querySelector('[role="alert"]')).toBeNull();
      expect(write.disabled).toBe(false);
      click(write);
      await flushAsync();
      expect(generate.mock.calls[1][0]).toMatchObject({ current: { goal: "검색 개선" }, instruction: "정렬 유지" });
      expect(query(ui, "outline-preview").textContent).toContain("새 제안");
    } finally { ui.unmount(); }
  });

  it("AI 초안 전체 용량 초과를 안내하고 목표만 줄여 기존 작업과 추가 요청으로 재시도한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const generate = vi.fn(async ({ current }: OutlineRequest) => {
      if (new TextEncoder().encode(JSON.stringify(current)).length > 49152) {
        throw new RpcClientError("INVALID_ARGUMENT", "outline_input");
      }
      return { goal: "새 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
    });
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "가".repeat(5400));
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      const add = Array.from(editor.querySelectorAll("button")).find(b => b.textContent === "작업 추가")!;
      const text = "나".repeat(682);
      for (let i = 0; i < 16; i++) {
        click(add);
        setValue(query(ui, `outline-step-${i}`), text);
      }
      setValue(query(ui, "outline-instruction"), "정렬 유지");
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(editor.querySelector('[role="alert"]')?.textContent).toMatch(/초안 전체.*49,152바이트/);
      expect(generate).not.toHaveBeenCalled();
      expect(goal.value).toBe("가".repeat(5400));
      setValue(goal, "검색 개선");
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate).toHaveBeenCalledTimes(1);
      expect(generate.mock.calls[0][0]).toMatchObject({
        current: { goal: "검색 개선", steps: Array(16).fill({ text, after: [] }) }, instruction: "정렬 유지",
      });
      expect(editor.querySelector('[role="alert"]')).toBeNull();
      expect(query(ui, "outline-preview").textContent).toContain("새 제안");
    } finally { ui.unmount(); }
  });

  it("AI 초안 생성 시 긴 세부 작업의 바이트 한도를 알리고 해당 작업만 고쳐 재시도한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const generate = vi.fn(async (_request: OutlineRequest) => ({
      goal: "새 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-goal"), "검색 개선");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      click(Array.from(editor.querySelectorAll("button")).find(b => b.textContent === "작업 추가")!);
      const step = query<HTMLInputElement>(ui, "outline-step-0");
      setValue(step, "가".repeat(683));
      setValue(query(ui, "outline-instruction"), "정렬 유지");
      const write = query<HTMLButtonElement>(ui, "outline-generate");
      click(write);
      await flushAsync();
      expect(generate).not.toHaveBeenCalled();
      expect(step.value).toBe("가".repeat(683));
      expect(editor.querySelector('[role="alert"]')?.textContent).toMatch(/세부 작업.*2,048바이트/);
      const corrected = "가".repeat(682) + "ab";
      setValue(step, corrected);
      expect(write.disabled).toBe(false);
      click(write);
      await flushAsync();
      expect(generate.mock.calls[0][0]).toMatchObject({
        current: { goal: "검색 개선", steps: [{ text: corrected, after: [] }] }, instruction: "정렬 유지",
      });
      expect(editor.querySelector('[role="alert"]')).toBeNull();
      expect(query(ui, "outline-preview").textContent).toContain("새 제안");
    } finally { ui.unmount(); }
  });

  it.each([
    new RpcClientError("CAPABILITY_UNAVAILABLE", "outline_timeout"),
    new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" }),
  ])("AI 초안 시간 초과 후 진행 안내를 해제하고 원래 입력으로 재시도한다 ($message)", async error => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let expire!: () => void;
    const generate = vi.fn(async (_request: OutlineRequest) => ({
      goal: "새 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    })).mockImplementationOnce(() => new Promise<never>((_, reject) => { expire = () => reject(error); }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-goal"), "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(instruction, "검증 추가");
      click(query(ui, "outline-generate"));
      const status = query(ui, "outline-cancel").parentElement!.querySelector('[role="status"]')!;
      expect(status.textContent).toContain("정리하고 있습니다");
      await act(async () => expire());
      expect(status.textContent).toBe("");
      expect(query(ui, "outline-cancel")).toBeNull();
      const editor = query(ui, "mission-outline");
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("시간을 초과");
      expect(instruction.value).toBe("검증 추가");
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate.mock.calls[1][0]).toMatchObject({ current: { goal: "원래 목표" }, instruction: "검증 추가" });
      expect(editor.querySelector('[role="alert"]')).toBeNull();
      expect(query(ui, "outline-preview").textContent).toContain("새 목표");
    } finally { ui.unmount(); }
  });

  it("AI 초안 HTTP 오류와 통신 오류별로 복구 방법을 안내하고 입력을 유지해 재시도한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const generate = vi.fn(async () => ({
      goal: "새 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const button = query<HTMLButtonElement>(ui, "outline-generate");
      for (const [error, message] of [
        [new RpcClientError("CAPABILITY_UNAVAILABLE", "outline_provider_limit"), "AI 서비스의 요청 또는 사용 한도"],
        [new RpcClientError("CAPABILITY_UNAVAILABLE", "outline_server"), "AI 서비스에 오류가 발생했습니다"],
        [new RpcClientError("CAPABILITY_UNAVAILABLE", "outline_auth"), "인증 정보와 접근 권한"],
        [new RpcClientError("CAPABILITY_UNAVAILABLE", "outline_rejected"), "모델과 API 주소"],
        [new RpcClientError("CAPABILITY_UNAVAILABLE", "outline_connection"), "모델 연결이 바뀌었거나"],
        [new RpcClientError("DAEMON_UNAVAILABLE", 'unknown method "automation.ai.outline"'), "연결 상태를 확인"],
        [new RpcClientError("INVALID_ARGUMENT", "unknown method automation.ai.outline_cancel"), "연결 상태를 확인"],
        [new Error("unknown method"), "연결 상태를 확인"],
      ] as const) {
        generate.mockRejectedValueOnce(error);
        click(button);
        await flushAsync();
        expect(query(ui, "mission-outline").querySelector('[role="alert"]')?.textContent).toContain(message);
        expect(goal.value).toBe("원래 목표");
        expect(button.disabled).toBe(false);
      }
      click(button);
      await flushAsync();
      expect(query(ui, "outline-preview").textContent).toContain("새 목표");
    } finally { ui.unmount(); }
  });

  it.each([
    ["create-goal", "검색 개선", "정렬 기준 분석", "동점 순서 유지"],
    ["outline-step-0", "장바구니 복원", "만료 시점 확인", "만료된 상품 제외"],
    ["create-req-0", "알림 중복 방지", "전송 기록 비교", "같은 알림은 한 번만 표시"],
  ] as const)("AI 초안 요청에서 보이지 않는 %s 입력을 막고 수정한 미션의 맥락을 보낸다", async (field, goal, task, condition) => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const generate = vi.fn(async ({ current, instruction }: OutlineRequest) => ({
      ...current, steps: [...current.steps, { text: instruction, after: [1] }],
    }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      click(Array.from(editor.querySelectorAll("button")).find(button => button.textContent === "작업 추가")!);
      const instruction = condition + " 검증";
      setValue(query(ui, "outline-instruction"), instruction);
      const inputs = { "create-goal": goal, "outline-step-0": task, "create-req-0": condition };
      for (const [id, text] of Object.entries(inputs)) setValue(query(ui, id), id === field ? " \u200b\u2060 " : text);
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate).not.toHaveBeenCalled();
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("보이는 문자");
      setValue(query(ui, field), inputs[field]);
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate.mock.calls[0][0]).toMatchObject({
        current: { goal, steps: [{ text: task, after: [] }], requirements: [condition] }, instruction,
      });
      click(query(ui, "outline-apply"));
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe(goal);
      expect(query<HTMLInputElement>(ui, "outline-step-0").value).toBe(task);
      expect(query<HTMLInputElement>(ui, "outline-step-1").value).toBe(instruction);
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe(condition);
    } finally { ui.unmount(); }
  });

  it("AI 초안 실패 후 수동 세부 작업과 추가 요청을 유지해 재전송하고 성공 제안을 적용한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const proposal = { goal: "검색 정렬 개선", steps: [{ text: "동점 정렬 검증", after: [] }], requirements: ["순서 유지"] };
    const generate = vi.fn(async (_request: OutlineRequest) => proposal).mockRejectedValueOnce(new Error("offline"));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "검색 개선");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      click(Array.from(editor.querySelectorAll("button")).find(button => button.textContent === "작업 추가")!);
      const step = () => query<HTMLInputElement>(ui, "outline-step-0");
      const instruction = () => query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(step(), "정렬 기준 분석");
      setValue(instruction(), "동점 처리 검증 추가");
      const request = {
        current: { goal: "검색 개선", steps: [{ text: "정렬 기준 분석", after: [] }] },
        instruction: "동점 처리 검증 추가",
      };
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate.mock.calls[0][0]).toMatchObject(request);
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("초안을 받지 못했습니다");
      expect(query(ui, "outline-preview")).toBeNull();
      expect(step().value).toBe("정렬 기준 분석");
      expect(instruction().value).toBe(request.instruction);

      const retry = query<HTMLButtonElement>(ui, "outline-generate");
      expect(retry.disabled).toBe(false);
      click(retry);
      await flushAsync();
      expect(generate).toHaveBeenCalledTimes(2);
      expect(generate.mock.calls[1][0]).toMatchObject(request);
      expect(editor.querySelector('[role="alert"]')).toBeNull();
      expect(query(ui, "outline-preview").textContent).toContain(proposal.steps[0].text);
      expect(goal.value).toBe("검색 개선");
      click(query(ui, "outline-apply"));
      expect(query(ui, "outline-preview")).toBeNull();
      expect(goal.value).toBe(proposal.goal);
      expect(step().value).toBe(proposal.steps[0].text);
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe(proposal.requirements[0]);
    } finally { ui.unmount(); }
  });

  it("AI 작업에 제어 문자가 있거나 응답 본문이 누락돼도 원본과 요청을 보존하고 정상 제안만 적용한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const proposal = { goal: "새 목표", steps: [{ text: "검증", after: [] }], requirements: ["새 조건"] };
    const generate = vi.fn(async (_request: OutlineRequest) => proposal)
      .mockResolvedValueOnce({ ...proposal, steps: [{ text: "분석\u0085검증", after: [] }] })
      .mockRejectedValueOnce(new RpcClientError("CAPABILITY_UNAVAILABLE", "outline_format"))
      .mockRejectedValueOnce(new Error("offline"));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      setValue(query<HTMLInputElement>(ui, "create-req-0"), "기존 조건");
      click(query(ui, "outline-open"));
      await flushAsync();
      const input = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(input, "검증 추가");
      const button = query<HTMLButtonElement>(ui, "outline-generate");
      for (const message of ["초안 형식이 올바르지 않습니다", "초안 형식이 올바르지 않습니다", "초안을 받지 못했습니다"]) {
        click(button);
        await flushAsync();
        expect(input.value).toBe("검증 추가");
        expect(goal.value).toBe("원래 목표");
        expect(query(ui, "outline-preview")).toBeNull();
        expect(query(ui, "mission-outline").querySelector('[role="alert"]')?.textContent).toContain(message);
        expect(button.disabled).toBe(false);
      }
      click(button);
      await flushAsync();
      expect(generate.mock.calls[3][0]).toMatchObject({
        instruction: "검증 추가", current: { goal: "원래 목표", requirements: ["기존 조건"] },
      });
      expect(goal.value).toBe("원래 목표");
      click(query(ui, "outline-preview").querySelector('[aria-label="목표 · 원본 유지"]'));
      click(query(ui, "outline-apply"));
      expect(goal.value).toBe("원래 목표");
      expect(query<HTMLInputElement>(ui, "outline-step-0").value).toBe("검증");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("새 조건");
      click(query(ui, "outline-undo"));
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("기존 조건");
    } finally { ui.unmount(); }
  });

  it.each([
    ["NUL 목표", { goal: "\0" }],
    ["제어 문자뿐인 목표", { goal: "\u0007" }],
    ["본문에 제어 문자가 섞인 목표", { goal: "검색\u0007 개선" }],
    ["C1 제어 문자가 섞인 목표", { goal: "검색\u0085개선" }],
    ["16,384바이트 초과 목표", { goal: "가".repeat(5462) }],
    ["2,048바이트 초과 작업", { steps: [{ text: "가".repeat(683), after: [] }] }],
    ["줄 구분자가 섞인 작업", { steps: [{ text: "분석\u2028구현", after: [] }] }],
    ["문단 구분자가 섞인 완료 조건", { requirements: ["빌드\u2029테스트"] }],
    ["CR이 섞인 실행 설정 제안", { advice: "기본 설정\r추가 제안" }],
    ["LF가 섞인 실행 설정 제안", { advice: "기본 설정\n추가 제안" }],
    ["CRLF가 섞인 실행 설정 제안", { advice: "기본 설정\r\n추가 제안" }],
    ["줄 구분자가 섞인 실행 설정 제안", { advice: "기본 설정\u2028추가 제안" }],
    ["문단 구분자가 섞인 실행 설정 제안", { advice: "기본 설정\u2029추가 제안" }],
    ["32개 초과 완료 조건", { requirements: Array(33).fill("확인") }],
    ["허용되지 않은 설정 필드", { permissions: "write" }],
    ["작업에 포함된 미지원 필드", { steps: [{ text: "분석", after: [], command: "unexpected" }] }],
    ["선행 작업 목록 누락", { steps: [{ text: "분석" }] }],
    ["완료 조건 타입", { requirements: [false] }],
    ["목표 누락", "goal"],
    ["세부 작업 누락", "steps"],
    ["완료 조건 누락", "requirements"],
    ["빈 세부 작업 배열", { steps: [] }],
    ["빈 완료 조건 배열", { requirements: [] }],
    ["빈 목표 문자열", { goal: "" }],
    ["빈 목표", { goal: " \u200b " }],
    ["빈 작업", { steps: [{ text: "\u200d", after: [] }] }],
    ["빈 완료 조건", { requirements: ["확인", "\u2060\ufe0f"] }],
  ] satisfies [string, Record<string, unknown> | keyof MissionOutline][])("AI 응답의 %s 오류는 원문과 추가 요청을 유지하고 정상 응답만 적용한다", async (_, invalid) => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const proposal = { goal: "정렬 수정\n동점 순서 유지", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
    const response: Partial<MissionOutline> = { ...proposal };
    if (typeof invalid === "string") delete response[invalid];
    else Object.assign(response, invalid);
    const generate = vi.fn(async (_request: OutlineRequest): Promise<Partial<MissionOutline>> => ({
      ...proposal, advice: "기존 실행 설정 유지",
    }))
      .mockResolvedValueOnce(response);
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      setValue(query(ui, "create-req-0"), "기존 완료 조건");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      click(Array.from(editor.querySelectorAll("button")).find(button => button.textContent === "작업 추가")!);
      setValue(query(ui, "outline-step-0"), "직접 쓴 작업");
      const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(instruction, "동점 순서 유지");
      click(query(ui, "outline-generate"));
      await flushAsync();
      const apply = query<HTMLButtonElement>(ui, "outline-apply");
      if (apply) click(apply);
      expect(goal.value).toBe("원래 목표");
      expect(apply).toBeNull();
      expect(query<HTMLInputElement>(ui, "outline-step-0").value).toBe("직접 쓴 작업");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("기존 완료 조건");
      expect(instruction.value).toBe("동점 순서 유지");
      expect(query(ui, "outline-preview")).toBeNull();
      const alerts = () => editor.querySelectorAll('[role="alert"]');
      expect(alerts()).toHaveLength(1);
      const retry = query<HTMLButtonElement>(ui, "outline-generate");
      expect(retry.disabled).toBe(false);
      if (typeof invalid === "object" && "advice" in invalid) {
        expect(alerts()[0].textContent).toContain("실행 설정 제안");
        expect(alerts()[0].textContent).toContain(retry.textContent);
        expect(editor.textContent).not.toContain("추가 제안");
      } else expect(alerts()[0].textContent).toContain("초안 형식이 올바르지 않습니다");
      click(retry);
      expect(alerts()).toHaveLength(0);
      expect(query(ui, "outline-cancel")).not.toBeNull();
      await flushAsync();
      expect(alerts()).toHaveLength(0);
      expect(query(ui, "outline-preview").textContent).toContain("기존 실행 설정 유지");
      expect(generate).toHaveBeenCalledTimes(2);
      expect(generate.mock.calls[1][0]).toMatchObject({
        instruction: "동점 순서 유지",
        current: { goal: "원래 목표", steps: [{ text: "직접 쓴 작업", after: [] }], requirements: ["기존 완료 조건"] },
      });
      expect(goal.value).toBe("원래 목표");
      click(query(ui, "outline-apply"));
      expect(goal.value).toBe(proposal.goal);
    } finally {
      ui.unmount();
    }
  });

  it.each([
    ["목표", ""],
    ["목표", "새 요청"],
    ["완료 조건", ""],
  ])("작성 중 %s 변경 후 변경안을 버리면 추가 요청을 복구하고 새 입력을 우선한다 (%s)", async (field, replacement) => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const proposal = { goal: "이전 목표의 변경안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
    let finish!: () => void;
    const generate = vi.fn(async (_params: OutlineRequest) => proposal)
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(proposal); }))
      .mockRejectedValueOnce(new Error("offline"));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      query<HTMLDetailsElement>(ui, "create-requirements").open = true;
      const requirement = query<HTMLInputElement>(ui, "create-req-0");
      setValue(requirement, "원래 조건");
      click(query(ui, "outline-open"));
      await flushAsync();
      const input = query<HTMLTextAreaElement>(ui, "outline-instruction");
      const instruction = "기존 설정 유지\n테스트 포함";
      setValue(input, instruction);
      const generateButton = query<HTMLButtonElement>(ui, "outline-generate");
      generateButton.focus();
      click(generateButton);
      const edited = field === "목표" ? goal : requirement;
      edited.focus();
      setValue(edited, "수정한 " + field);
      await act(async () => finish());
      expect(document.activeElement === edited).toBe(true);
      expect(edited.value).toBe("수정한 " + field);
      expect(query<HTMLButtonElement>(ui, "outline-apply").disabled).toBe(true);
      if (replacement) setValue(input, replacement);
      click(query(ui, "outline-preview").querySelector('[data-testid="outline-apply"] + button'));
      expect(goal.value).toBe(field === "목표" ? "수정한 목표" : "원래 목표");
      expect(requirement.value).toBe(field === "목표" ? "원래 조건" : "수정한 완료 조건");
      expect(input.value).toBe(replacement || instruction);
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate.mock.calls[1][0]).toMatchObject({
        current: { goal: goal.value, requirements: [requirement.value] }, instruction: replacement || instruction,
      });
      expect(input.value).toBe(replacement || instruction);
      expect(query<HTMLButtonElement>(ui, "outline-generate").disabled).toBe(false);
    } finally {
      ui.unmount();
    }
  });

  it("첫 AI 초안 생성을 취소하면 수정한 입력을 보존하고 목표로 초점을 돌린다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let finish!: () => void;
    Object.assign(client, {
      missionOutline: () => new Promise(resolve => {
        finish = () => resolve({ goal: "늦은 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] });
      }),
    });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(instruction, "테스트 포함");
      click(query(ui, "outline-generate"));
      setValue(goal, "수정한 목표");
      query<HTMLDetailsElement>(ui, "create-requirements").open = true;
      const requirement = query<HTMLInputElement>(ui, "create-req-0");
      setValue(requirement, "  수정한 조건  ");
      const cancel = query<HTMLButtonElement>(ui, "outline-cancel");
      cancel.focus();
      click(cancel);
      expect(document.activeElement === goal).toBe(true);
      await act(async () => finish());
      expect(document.activeElement === goal).toBe(true);
      expect(goal.value).toBe("수정한 목표");
      expect(requirement.value).toBe("  수정한 조건  ");
      expect(instruction.value).toBe("테스트 포함");
      expect(query(ui, "outline-preview")).toBeNull();
    } finally { ui.unmount(); }
  });

  it("중복 제안에서 하나씩만 선택하면 원본에서 빠지는 개수와 적용 결과가 일치하고 취소로 원문을 복구한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    Object.assign(client, { missionOutline: async () => ({
      goal: "새 목표", steps: [{ text: "분석", after: [] }, { text: "분석", after: [] }],
      requirements: ["검증", "검증"],
    }) });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-goal"), "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const add = [...query(ui, "mission-outline").querySelectorAll("button")].find(b => b.textContent === "작업 추가")!;
      for (const i of [0, 1]) {
        click(add);
        setValue(query(ui, "outline-step-" + i), "분석");
        setValue(query(ui, "create-req-" + i), i ? "검증" : "  검증  ");
        click(query(ui, "create-add-req"));
      }
      click(query(ui, "outline-generate"));
      await flushAsync();
      const review = query(ui, "outline-preview");
      const removed = () => [...review.querySelectorAll("del")].map(el => el.textContent);
      expect(removed()).toEqual([]);
      click(query(ui, "outline-select-step-0"));
      click(query(ui, "outline-select-condition-1"));
      expect(removed()).toEqual(["제외 · 분석", "제외 · 검증"]);
      click(query(ui, "outline-apply"));
      expect(query<HTMLInputElement>(ui, "outline-step-0").value).toBe("분석");
      expect(query(ui, "outline-step-1")).toBeNull();
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("  검증  ");
      expect(query(ui, "create-req-1")).toBeNull();
      click(query(ui, "outline-undo"));
      click(query(ui, "outline-preview").querySelector('[data-testid="outline-apply"] + button'));
      expect(query<HTMLInputElement>(ui, "outline-step-1").value).toBe("분석");
      expect(query<HTMLInputElement>(ui, "create-req-1").value).toBe("검증");
      expect(query<HTMLInputElement>(ui, "create-req-2").value).toBe("");
    } finally { ui.unmount(); }
  });

  it("AI 제안의 같은 문구인 완료 조건을 접근 가능한 이름으로 구분하고 선택 후 초점을 유지한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    Object.assign(client, { missionOutline: async () => ({
      goal: "새 목표", steps: [{ text: "분석", after: [] }], requirements: ["검증 통과", "검증 통과"],
    }) });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-goal"), "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const generate = query<HTMLButtonElement>(ui, "outline-generate");
      generate.focus();
      click(generate);
      await flushAsync();
      const preview = query(ui, "outline-preview");
      expect(document.activeElement).toBe(preview);
      const first = query<HTMLInputElement>(ui, "outline-select-condition-0");
      const second = query<HTMLInputElement>(ui, "outline-select-condition-1");
      const name = (box: HTMLInputElement) => box.getAttribute("aria-label") ?? box.closest("label")?.textContent;
      expect([name(first), name(second)]).toEqual(["완료 조건 1 · 검증 통과", "완료 조건 2 · 검증 통과"]);
      second.focus();
      click(second);
      expect(document.activeElement).toBe(second);
      expect(first.checked).toBe(true);
      expect(second.checked).toBe(false);
      expect(preview.querySelector('[role="status"]')?.textContent).toBe("세부 작업 1 · 완료 조건 1");
    } finally { ui.unmount(); }
  });

  it.each(["검토 영역", "현재 내용 보기", "적용 결과 미리보기"])("재작성 중 %s에 둔 초점을 유지하고 같은 상태 영역에서 새 제안 완료를 알린다", async target => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const first = { goal: "첫 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
    let finish!: () => void;
    const generate = vi.fn().mockResolvedValueOnce(first).mockImplementationOnce(() =>
      new Promise(resolve => { finish = () => resolve({ ...first, goal: "두 번째 제안" }); }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-goal"), "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const button = query<HTMLButtonElement>(ui, "outline-generate");
      const status = button.parentElement!.querySelector('[role="status"]')!;
      button.focus();
      click(button);
      await flushAsync();
      const preview = query<HTMLElement>(ui, "outline-preview");
      expect(document.activeElement).toBe(preview);
      expect(status.textContent).toBe("");
      button.focus();
      click(button);
      expect(status.textContent).toContain("정리하고 있습니다");
      const reading = target === "검토 영역" ? preview
        : [...preview.querySelectorAll("summary")].find(summary => summary.textContent === target)!;
      reading.focus();
      await act(async () => finish());
      expect(document.activeElement === reading).toBe(true);
      expect(preview.textContent).toContain("두 번째 제안");
      expect(status.isConnected).toBe(true);
      expect(status.textContent).toBe("AI 변경안이 준비되었습니다. 검토 후 적용하세요.");

      const edit = preview.querySelector<HTMLTextAreaElement>(".outline-review textarea")!;
      edit.focus();
      setValue(edit, "   ");
      expect(query<HTMLButtonElement>(ui, "outline-apply").disabled).toBe(true);
      expect(preview.querySelector('[role="alert"]')?.textContent).toContain("목표를");
      expect(status.textContent).toBe("");
      setValue(edit, "직접 고친 목표");
      expect(query<HTMLButtonElement>(ui, "outline-apply").disabled).toBe(false);
      expect(preview.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement).toBe(edit);
      expect(status.isConnected).toBe(true);
      expect(status.textContent).toBe("");
      expect(generate).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); }
  });

  it("AI 초안 실패와 재시도 상태를 구분하고 목표를 되돌려도 완료를 다시 공지하지 않는다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const proposal = { goal: "새 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
    let fail!: () => void;
    let finish!: () => void;
    const generate = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("offline")); }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(proposal); }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      // 검토 영역의 선택 건수는 요청 상태와 별도로 안내한다.
      const messages = () => Array.from(editor.querySelectorAll(':scope > .outline-actions [role="status"], [role="alert"]'))
        .map(el => el.textContent).filter(Boolean);
      click(query(ui, "outline-generate"));
      expect(messages()).toEqual(["AI가 작업을 정리하고 있습니다…"]);
      await act(async () => fail());
      expect(messages()).toEqual([expect.stringContaining("초안을 받지 못했습니다")]);
      click(query(ui, "outline-generate"));
      expect(messages()).toEqual(["AI가 작업을 정리하고 있습니다…"]);
      goal.focus();
      await act(async () => finish());
      expect(messages()).toEqual(["AI 변경안이 준비되었습니다. 검토 후 적용하세요."]);
      setValue(goal, "수정한 목표");
      expect(messages()).toEqual([expect.stringContaining("작성 중 내용")]);
      setValue(goal, "원래 목표");
      expect(messages()).toEqual([]);
      expect(query<HTMLButtonElement>(ui, "outline-apply").disabled).toBe(false);
      expect(generate).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); }
  });

  it("초안 작성 중 목표로 돌아가면 초점을 유지하고 같은 상태 영역에서 완료를 알린다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let finish!: () => void;
    Object.assign(client, {
      missionOutline: () => new Promise(resolve => {
        finish = () => resolve({ goal: "새 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"] });
      }),
    });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const status = query(ui, "mission-outline").querySelector('[role="status"]')!;
      const generate = query<HTMLButtonElement>(ui, "outline-generate");
      generate.focus();
      click(generate);
      expect(status.textContent).toContain("정리하고 있습니다");
      expect(document.activeElement).toBe(query(ui, "outline-cancel"));
      goal.focus();
      await act(async () => finish());
      expect(document.activeElement).toBe(goal);
      expect(status.isConnected).toBe(true);
      expect(status.textContent).toBe("AI 변경안이 준비되었습니다. 검토 후 적용하세요.");
      expect(goal.value).toBe("원래 목표");
      click(query(ui, "outline-preview").querySelector('[aria-label="목표 · 원본 유지"]'));
      query<HTMLButtonElement>(ui, "outline-apply").focus();
      click(query(ui, "outline-apply"));
      expect(document.activeElement).toBe(goal);
      expect(goal.value).toBe("원래 목표");
      expect(status.textContent).toBe("변경안을 적용했습니다. 세부 작업 · 완료 조건");
    } finally { ui.unmount(); }
  });

  it.each([
    ["키보드", 0], ["마우스", 1],
  ] as const)("변경안을 %s로 버리면 추가 요청을 유지하고 입력칸에 초점을 돌린다", async (_, detail) => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    Object.assign(client, {
      missionOutline: async () => ({ goal: "새 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"] }),
    });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    try {
      await flushAsync(8);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      query<HTMLButtonElement>(ui, "outline-generate").focus();
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(document.activeElement === query(ui, "outline-preview")).toBe(true);
      const input = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(input, "분석 범위 유지");
      const discard = query(ui, "outline-preview").querySelector<HTMLButtonElement>('[data-testid="outline-apply"] + button')!;
      discard.focus();
      expect(document.activeElement).toBe(discard);
      dispatch(discard, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      expect(query(ui, "outline-preview")).toBeNull();
      expect(input.value).toBe("분석 범위 유지");
      expect(document.activeElement === input).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it.each(["성공", "실패"])("같은 연결에서 새 AI 제안이 먼저 도착하면 취소한 요청의 늦은 %s 응답을 무시한다", async outcome => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const requests: Array<{ signal: AbortSignal; finish: (goal: string) => void; fail: () => void }> = [];
    Object.assign(client, {
      // 전송 계층이 취소 신호를 무시해 두 요청이 모두 응답을 기다리는 상황.
      missionOutline: (_params: OutlineRequest, signal: AbortSignal) => new Promise<MissionOutline>((resolve, reject) => {
        requests.push({
          signal,
          finish: goal => resolve({ goal, steps: [{ text: "분석", after: [] }], requirements: ["확인"] }),
          fail: () => reject(new Error("offline")),
        });
      }),
    });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-goal"), "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(instruction, "첫 요청");
      const write = query<HTMLButtonElement>(ui, "outline-generate");
      act(() => { write.click(); write.click(); });
      expect(requests).toHaveLength(1);
      expect(requests[0].signal.aborted).toBe(false);
      const cancel = query<HTMLButtonElement>(ui, "outline-cancel");
      for (const detail of [1, 2]) {
        cancel.focus();
        dispatch(cancel, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      }
      expect(requests).toHaveLength(1);
      expect(requests[0].signal.aborted).toBe(true);
      expect(instruction.value).toBe("첫 요청");
      setValue(instruction, "새 요청");
      click(query(ui, "outline-generate"));
      expect(requests).toHaveLength(2);
      expect(requests[0].signal.aborted).toBe(true);
      expect(requests[1].signal.aborted).toBe(false);

      await act(async () => requests[1].finish("최신 제안"));
      expect(query(ui, "outline-preview").textContent).toContain("최신 제안");
      setValue(instruction, "다음 요청");
      await act(async () => outcome === "성공" ? requests[0].finish("이전 제안") : requests[0].fail());
      const preview = query(ui, "outline-preview").textContent;
      expect(preview).toContain("최신 제안");
      expect(preview).not.toContain("이전 제안");
      expect(query(ui, "mission-outline").querySelector('[role="alert"]')).toBeNull();
      expect(query<HTMLTextAreaElement>(ui, "outline-instruction").value).toBe("다음 요청");
      expect(query<HTMLButtonElement>(ui, "outline-generate").disabled).toBe(false);
    } finally {
      ui.unmount();
    }
  });

  it.each([
    { code: "INVALID_ARGUMENT", message: 'unknown method "automation.ai.outline"' },
    { code: "METHOD_NOT_FOUND", message: "automation.ai.outline" },
  ])("AI 초안 미지원 안내와 입력을 유지하고 데몬 교체 후 작성을 허용한다 ($code)", async error => {
    const client = await configuredClient();
    const config = { model: "fixture", base_url: "http://localhost/v1", has_key: false };
    vi.spyOn(client, "automationAiGet").mockResolvedValue({ config });
    let daemon = "old";
    const requests: unknown[] = [];
    const bridge = new RealDaemonClient({
      channel: () => ({}),
      async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        if (command === "bridge_connect") return { daemon_id: daemon } as T;
        if (command !== "bridge_rpc") return undefined as T;
        requests.push(args?.params);
        if (daemon === "old") throw { ...error, retryable: false };
        return { goal: "새 제안", steps: [{ text: "분석", after: [] }], requirements: ["검증"] } as T;
      },
    });
    Object.assign(client, { missionOutline: bridge.missionOutline.bind(bridge) });
    Object.defineProperty(client, "outlineUnsupported", { get: () => bridge.outlineUnsupported });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "검색 개선");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      const reload = Array.from(editor.querySelectorAll("button")).find(b => b.textContent === "연결 다시 읽기")!;
      const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(instruction, "정렬 유지");
      const write = query<HTMLButtonElement>(ui, "outline-generate");
      write.focus();
      click(write);
      const status = write.parentElement!.querySelector('[role="status"]')!;
      expect(status.textContent).toContain("정리하고 있습니다");
      await flushAsync();
      expect(write.disabled).toBe(true);
      expect(status.textContent).toBe("");
      expect(document.activeElement === reload).toBe(true);
      expect(document.getElementById(reload.getAttribute("aria-describedby")!)).toBe(editor.querySelector('[role="alert"]'));
      expect(editor.querySelector('[role="alert"]')?.textContent).toMatch(/데몬.*지원하지.*업데이트/);
      expect(editor.textContent).not.toContain("automation.ai.outline");
      click(reload);
      await flushAsync();
      expect(write.disabled).toBe(true);
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("지원하지");
      expect(goal.value).toBe("검색 개선");
      expect(instruction.value).toBe("정렬 유지");
      expect(instruction.disabled).toBe(false);
      expect(requests).toHaveLength(1);
      daemon = "new";
      await bridge.reconnectTransport();
      click(reload);
      await flushAsync();
      expect(editor.querySelector('[role="alert"]')).toBeNull();
      expect(reload.hasAttribute("aria-describedby")).toBe(false);
      expect(write.disabled).toBe(false);
      write.focus();
      click(write);
      await flushAsync();
      expect(requests[1]).toMatchObject({ current: { goal: "검색 개선" }, instruction: "정렬 유지" });
      expect(document.activeElement).toBe(query(ui, "outline-preview"));
      expect(query(ui, "outline-preview").textContent).toContain("새 제안");
    } finally { ui.unmount(); bridge.dispose(); }
  });

  it("AI 초안 작성 중 연결 교체 시 원문을 유지하고 이전 응답을 기다리지 않고 다시 작성한다", async () => {
    const client = await configuredClient();
    const config = { model: "fixture", base_url: "http://localhost/v1", has_key: false };
    vi.spyOn(client, "automationAiGet").mockResolvedValue({ config });
    const outline = { goal: "새 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
    let signal!: AbortSignal;
    let finish!: () => void;
    Object.assign(client, {
      missionOutline: (_params: OutlineRequest, requestSignal: AbortSignal) => new Promise(resolve => {
        signal = requestSignal;
        finish = () => resolve({ ...outline, goal: "무효 제안" });
      }),
    });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(instruction, "검증 단계 추가");
      click(query(ui, "outline-generate"));
      expect(signal.aborted).toBe(false);
      act(() => {
        const next = installMockClient();
        vi.spyOn(next, "automationAiGet").mockResolvedValue({ config });
        Object.assign(next, { missionOutline: async () => outline });
      });
      await flushAsync();
      expect(signal.aborted).toBe(true);
      expect(goal.value).toBe("원래 목표");
      expect(instruction.value).toBe("검증 단계 추가");
      expect(instruction.disabled).toBe(false);
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(query(ui, "outline-preview").textContent).toContain("새 제안");
      await act(async () => finish());
      expect(query(ui, "outline-preview").textContent).toContain("새 제안");
      expect(query(ui, "outline-preview").textContent).not.toContain("무효 제안");
    } finally {
      ui.unmount();
    }
  });

  it("AI 초안 생성 중 대상 저장소를 바꾸면 늦은 응답이 작성 지시를 지우거나 이전 제안을 표시하지 않는다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let signal!: AbortSignal;
    let finish!: () => void;
    Object.assign(client, {
      missionOutline: (_params: OutlineRequest, requestSignal: AbortSignal) => new Promise(resolve => {
        signal = requestSignal;
        finish = () => resolve({ goal: "이전 저장소 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] });
      }),
    });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    await flushAsync(8);
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "원래 목표");
    click(query(ui, "outline-open"));
    await flushAsync();
    const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
    setValue(instruction, "검증 단계 추가");
    click(query(ui, "outline-generate"));
    expect(query(ui, "outline-cancel")).not.toBeNull();
    const repo = query<HTMLInputElement>(ui, "create-repo");
    expect(repo.disabled).toBe(false);
    setValue(repo, "/other");
    expect(signal.aborted).toBe(true);
    expect(instruction.value).toBe("검증 단계 추가");
    expect(instruction.disabled).toBe(false);
    setValue(instruction, "새 저장소 검토");
    await act(async () => finish());
    expect(repo.value).toBe("/other");
    expect(instruction.value).toBe("새 저장소 검토");
    expect(query(ui, "outline-preview")).toBeNull();
    expect(query<HTMLButtonElement>(ui, "outline-generate").disabled).toBe(false);
    ui.unmount();
  });

  it("개요 템플릿 생성 중 목록 읽기가 실패하면 기존 데이터와 이름을 보존하고 한 번만 저장한다", () => {
    const key = "iyagi.mission.outlines.v1";
    const previous = localStorage.getItem(key);
    const outline = { goal: "배포 확인", steps: [], requirements: [] };
    const original = [{ name: "기존", outline }];
    localStorage.setItem(key, JSON.stringify(original));
    const ui = renderUi(<OutlineEditor
      current={outline} path="/fixture" instruction="검증" setInstruction={vi.fn()}
      proposal={null} setProposal={vi.fn()} busy={false} setBusy={vi.fn()}
      disabled={false} requirements={[]} apply={vi.fn()} setSteps={vi.fn()} setup={vi.fn()}
    />);
    const read = vi.spyOn(localStorage, "getItem");
    const write = vi.spyOn(localStorage, "setItem");
    try {
      const name = ui.container.querySelector<HTMLInputElement>('input[aria-label="템플릿 이름"]')!;
      const templates = name.closest("details")!;
      click(templates.querySelector("summary"));
      const save = [...templates.querySelectorAll("button")].find(b => b.textContent === "저장")!;
      setValue(name, "   ");
      expect(save.disabled).toBe(true);
      setValue(name, " 기존 ");
      click(save);
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original);
      setValue(name, "새 개요");
      read.mockImplementationOnce(() => { throw new Error("read failed"); });
      click(save);
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original);
      expect(name.value).toBe("새 개요");
      expect(ui.container.querySelector('[role="alert"]')?.textContent)
        .toBe("템플릿 목록을 읽지 못했습니다. 저장소를 확인하고 다시 시도하세요.");
      expect(write).not.toHaveBeenCalled();
      write.mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
      click(save);
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original);
      expect(name.value).toBe("새 개요");
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("저장 공간");
      click(save);
      expect(save.disabled).toBe(true);
      expect(name.value).toBe("");
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([...original, { name: "새 개요", outline }]);
    } finally {
      read.mockRestore();
      write.mockRestore();
      ui.unmount();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it("개요 템플릿 삭제는 취소할 수 있고 저장 실패 후 다시 확인하면 선택한 항목만 지운다", () => {
    const key = "iyagi.mission.outlines.v1";
    const previous = localStorage.getItem(key);
    const outline = { goal: "배포 확인", steps: [], requirements: [] };
    const items = [{ name: "개발", outline }, { name: "배포", outline }];
    const original = JSON.stringify(items);
    localStorage.setItem(key, original);
    const ui = renderUi(<OutlineEditor
      current={outline} path="/fixture" instruction="검증" setInstruction={vi.fn()}
      proposal={null} setProposal={vi.fn()} busy={false} setBusy={vi.fn()}
      disabled={false} requirements={[]} apply={vi.fn()} setSteps={vi.fn()} setup={vi.fn()}
    />);
    const write = vi.spyOn(localStorage, "setItem");
    try {
      const templates = ui.container.querySelector('input[aria-label="템플릿 이름"]')!.closest("details")!;
      click(templates.querySelector("summary"));
      const button = (label: string) => [...templates.querySelectorAll("button")].find(b => b.textContent === label);
      click(button("삭제")!);
      expect(write).not.toHaveBeenCalled();
      expect(button("취소")).toBeDefined();
      expect(document.getElementById(button("삭제 확인")!.getAttribute("aria-describedby")!)?.textContent).toContain("영구 삭제");
      click(button("취소")!);
      expect(button("삭제 확인")).toBeUndefined();
      expect(localStorage.getItem(key)).toBe(original);
      expect(write).not.toHaveBeenCalled();

      click(button("삭제")!);
      write.mockImplementationOnce(() => { throw new DOMException("blocked", "SecurityError"); });
      click(button("삭제 확인")!);
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("삭제하지 못했습니다");
      expect(localStorage.getItem(key)).toBe(original);
      expect(button("개발")).toBeDefined();
      click(button("삭제 확인")!);
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(button("개발")).toBeUndefined();
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([items[1]]);

      // 다른 창에서 같은 이름으로 다시 저장한 템플릿에는 이전 삭제 확인을 적용하지 않는다.
      click(button("삭제")!);
      const replacement = JSON.stringify([{ name: "배포", outline: { ...outline, goal: "새 배포 계획" } }]);
      localStorage.setItem(key, replacement);
      write.mockClear();
      click(button("삭제 확인")!);
      expect(write).not.toHaveBeenCalled();
      expect(localStorage.getItem(key)).toBe(replacement);
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("템플릿이 변경");
      expect(button("삭제 확인")).toBeUndefined();
      click(button("삭제")!);
      click(button("삭제 확인")!);
      expect(localStorage.getItem(key)).toBe("[]");
    } finally {
      write.mockRestore();
      ui.unmount();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it("삭제 실행 취소는 잠금 안에서 최신 목록을 읽고 동명 충돌·저장 실패 후에도 다시 시도할 수 있다", async () => {
    const key = "iyagi.mission.outlines.v1";
    const previous = localStorage.getItem(key);
    const outline = { goal: "원본", steps: [{ text: "검증", after: [] }], requirements: ["통과"] };
    const original = { name: "배포", outline };
    const other = { name: "개발", outline };
    const changed = { name: "개발", outline: { ...outline, goal: "다른 창의 변경" } };
    const conflict = { name: "배포", outline: { ...outline, goal: "새 배포" } };
    const added = { name: "추가", outline };
    localStorage.setItem(key, JSON.stringify([original, other]));
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "locks");
    let available = true;
    const request = vi.fn(async (_key: string, _options: unknown, run: (lock: object | null) => void) => {
      await Promise.resolve();
      run(available ? {} : null);
    });
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request } });
    const ui = renderUi(<OutlineEditor
      current={outline} path="/fixture" instruction="검증" setInstruction={vi.fn()}
      proposal={null} setProposal={vi.fn()} busy={false} setBusy={vi.fn()}
      disabled={false} requirements={[]} apply={vi.fn()} setSteps={vi.fn()} setup={vi.fn()}
    />);
    const write = vi.spyOn(localStorage, "setItem");
    try {
      const name = ui.container.querySelector<HTMLInputElement>('input[aria-label="템플릿 이름"]')!;
      const templates = name.closest("details")!;
      click(templates.querySelector("summary"));
      const button = (label: string) => [...templates.querySelectorAll("button")].find(b => b.textContent === label);
      const undo = () => button("삭제 실행 취소");
      setValue(name, "작성 중");
      click(button("삭제")!);
      expect(templates.textContent).toContain("마지막 삭제");
      expect(undo()).toBeUndefined();
      await act(async () => button("삭제 확인")!.click());
      expect(request).toHaveBeenCalledWith(key, { ifAvailable: true }, expect.any(Function));
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([other]);
      expect(templates.querySelector('[role="status"]')?.textContent).toContain("배포");

      available = false;
      write.mockClear();
      await act(async () => undo()!.click());
      expect(write).not.toHaveBeenCalled();
      available = true;
      await act(async () => {
        undo()!.click();
        // 잠금을 얻기 전에 다른 창이 같은 이름을 사용한다.
        localStorage.setItem(key, JSON.stringify([changed, conflict]));
        write.mockClear();
      });
      expect(write).not.toHaveBeenCalled();
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("같은 이름");
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([changed, conflict]);

      localStorage.setItem(key, JSON.stringify([changed, { name: "손상" }]));
      write.mockClear();
      await act(async () => undo()!.click());
      expect(write).not.toHaveBeenCalled();
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("읽지 못했습니다");

      localStorage.setItem(key, JSON.stringify([changed, added]));
      write.mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
      await act(async () => undo()!.click());
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("복원하지 못했습니다");
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([changed, added]);
      await act(async () => undo()!.click());
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([original, changed, added]);
      expect(undo()).toBeUndefined();
      expect(templates.querySelector('[role="status"]')?.textContent).toContain("복원했습니다");
      expect(name.value).toBe("작성 중");
    } finally {
      write.mockRestore();
      ui.unmount();
      if (descriptor) Object.defineProperty(navigator, "locks", descriptor);
      else Reflect.deleteProperty(navigator, "locks");
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it("기존 개요 템플릿을 삭제해도 작성 중인 새 이름은 저장할 때까지 유지한다", () => {
    const key = "iyagi.mission.outlines.v1";
    const previous = localStorage.getItem(key);
    const outline = { goal: "배포 확인", steps: [], requirements: [] };
    localStorage.setItem(key, JSON.stringify([{ name: "이전 개요", outline }]));
    const ui = renderUi(<OutlineEditor
      current={outline} path="/fixture" instruction="검증" setInstruction={vi.fn()}
      proposal={null} setProposal={vi.fn()} busy={false} setBusy={vi.fn()}
      disabled={false} requirements={[]} apply={vi.fn()} setSteps={vi.fn()} setup={vi.fn()}
    />);
    try {
      const name = ui.container.querySelector<HTMLInputElement>('input[aria-label="템플릿 이름"]')!;
      const templates = name.closest("details")!;
      click(templates.querySelector("summary"));
      const button = (label: string) => [...templates.querySelectorAll("button")].find(b => b.textContent === label)!;
      setValue(name, "새 개요");
      click(button("삭제"));
      click(button("삭제 확인"));
      expect(localStorage.getItem(key)).toBe("[]");
      expect(name.value).toBe("새 개요");
      click(button("저장"));
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ name: "새 개요", outline }]);
      expect(name.value).toBe("");
    } finally {
      ui.unmount();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it.each([
    ["숨김 중", "성공"], ["숨김 중", "실패"],
    ["복귀 후 재요청 중", "성공"], ["복귀 후 재요청 중", "실패"],
  ])("설정으로 작성 패널을 숨기면 %s 이전 AI 요청의 늦은 %s 응답이 폼·오류·로딩을 바꾸지 않는다", async (when, result) => {
    vi.stubGlobal("confirm", () => true);
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const requests: Array<{ signal: AbortSignal; finish: (goal: string) => void; fail: () => void }> = [];
    Object.assign(client, {
      missionOutline: (_params: OutlineRequest, signal: AbortSignal) => new Promise<MissionOutline>((resolve, reject) => {
        requests.push({
          signal,
          finish: goal => resolve({ goal, steps: [{ text: "분석", after: [] }], requirements: ["확인"] }),
          fail: () => reject(new Error("offline")),
        });
      }),
    });
    // Workbench처럼 설정 화면에서도 작성 폼은 마운트한 채 숨긴다.
    function Panel() {
      const page = useWorkbenchStore(state => state.page);
      return <div style={{ display: page === "terminal" ? undefined : "none" }}>
        <MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />
      </div>;
    }
    const ui = renderUi(<Panel />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "원래 목표");
      setValue(query(ui, "create-req-0"), "기존 조건");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(instruction, "검증 추가");
      click(query(ui, "outline-generate"));
      expect(requests[0].signal.aborted).toBe(false);
      const manage = [...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.settings.manage"))!;
      const section = manage.closest("details");
      if (section) section.open = true;
      click(manage);
      expect(ui.container.firstElementChild).toHaveProperty("style.display", "none");
      expect(requests[0].signal.aborted).toBe(true);
      expect(query(ui, "outline-cancel")).toBeNull();

      const resume = async () => {
        act(() => useWorkbenchStore.getState().setPage("terminal"));
        await flushAsync(8);
        expect(query(ui, "mission-outline")).toBe(editor);
        expect(query<HTMLButtonElement>(ui, "outline-generate").disabled).toBe(false);
        setValue(goal, "최신 목표");
        click(query(ui, "outline-generate"));
        expect(requests).toHaveLength(2);
      };
      const retrying = when === "복귀 후 재요청 중";
      if (retrying) await resume();
      const status = editor.querySelector('[role="status"]')!;
      const expectedStatus = retrying ? "AI가 작업을 정리하고 있습니다…" : "";
      expect(status.textContent).toBe(expectedStatus);
      await act(async () => result === "성공" ? requests[0].finish("이전 제안") : requests[0].fail());
      expect(goal.value).toBe(retrying ? "최신 목표" : "원래 목표");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("기존 조건");
      expect(instruction.value).toBe("검증 추가");
      expect(query(ui, "outline-preview")).toBeNull();
      expect(editor.querySelector('[role="alert"]')).toBeNull();
      expect(editor.querySelector('[role="status"]')?.textContent).toBe(expectedStatus);
      if (!retrying) await resume();
      expect(query(ui, "outline-cancel")).not.toBeNull();
      expect(requests[1].signal.aborted).toBe(false);
      await act(async () => requests[1].finish("최신 제안"));
      expect(query(ui, "outline-preview").textContent).toContain("최신 제안");
      expect(query(ui, "outline-cancel")).toBeNull();
    } finally {
      ui.unmount();
      useWorkbenchStore.getState().setPage("terminal");
    }
  });

  it("첫 초안 대기 중 OutlineEditor 언마운트는 요청을 중단하고 늦은 응답으로 부모 상태를 갱신하지 않는다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let signal!: AbortSignal;
    let finish!: () => void;
    Object.assign(client, {
      missionOutline: (_params: OutlineRequest, requestSignal: AbortSignal) => new Promise(resolve => {
        signal = requestSignal;
        finish = () => resolve({ goal: "늦은 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] });
      }),
    });
    const setBusy = vi.fn();
    const setInstruction = vi.fn();
    const setProposal = vi.fn();
    const ui = renderUi(<OutlineEditor
      current={{ goal: "원래 목표", steps: [], requirements: [] }}
      path="/fixture" instruction="검증 단계 추가" setInstruction={setInstruction}
      proposal={null} setProposal={setProposal} busy={false} setBusy={setBusy}
      disabled={false} requirements={[]} apply={vi.fn()} setSteps={vi.fn()} setup={vi.fn()}
    />);
    try {
      await flushAsync();
      click(query(ui, "outline-generate"));
      expect(signal.aborted).toBe(false);
      expect(setBusy).toHaveBeenCalledWith(true);
    } finally {
      ui.unmount();
    }
    expect(signal.aborted).toBe(true);
    await act(async () => finish());
    expect(setProposal).not.toHaveBeenCalled();
    expect(setInstruction).not.toHaveBeenCalled();
    expect(setBusy).toHaveBeenCalledTimes(1);
  });

  it("AI 재작성이 즉시 성공해 검토 영역으로 초점이 이동해도 더블클릭은 한 번만 요청한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const generate = vi.fn(async () => ({
      goal: "추천 목표", steps: [{ text: "분석", after: [] }], requirements: ["확인"],
    }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "내 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(query(ui, "outline-generate"));
      await flushAsync();
      generate.mockClear();
      const button = query<HTMLButtonElement>(ui, "outline-generate");
      const activate = (detail: number) => {
        button.focus();
        dispatch(button, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      };
      activate(1);
      await flushAsync();
      expect(document.activeElement).toBe(query(ui, "outline-preview"));
      activate(2);
      await flushAsync();
      expect(generate).toHaveBeenCalledTimes(1);
      activate(1);
      await flushAsync();
      expect(generate).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); }
  });

  it.each([false, true])("초안 생성 중 편집한 추가 요청과 세부 작업을 응답 후에도 보존한다 (작업 수정 %s)", async editStep => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    let finish!: () => void;
    Object.assign(client, {
      missionOutline: () => new Promise(resolve => {
        finish = () => resolve({ goal: "AI 목표", steps: [{ text: "AI 작업", after: [] }], requirements: ["확인"] });
      }),
    });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-goal"), "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(Array.from(query(ui, "mission-outline").querySelectorAll("button")).find(b => b.textContent === "작업 추가")!);
      const step = query<HTMLInputElement>(ui, "outline-step-0");
      const instruction = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(step, "원래 작업");
      setValue(instruction, "원래 요청");
      click(query(ui, "outline-generate"));
      const status = query(ui, "outline-cancel").parentElement!.querySelector('[role="status"]')!;
      expect(status.textContent).toContain("정리하고 있습니다");
      expect(instruction.disabled).toBe(false);
      instruction.focus();
      setValue(instruction, "추가 검증 포함");
      if (editStep) {
        expect(step.closest("fieldset")?.disabled).toBe(false);
        step.focus();
        setValue(step, "수정한 작업");
        expect(status.textContent).toBe("AI 초안 작성 요청을 취소했습니다.");
      }
      await act(async () => finish());
      expect(status.isConnected).toBe(true);
      expect(status.textContent).toBe(editStep
        ? "AI 초안 작성 요청을 취소했습니다."
        : "AI 변경안이 준비되었습니다. 검토 후 적용하세요.");
      expect(query<HTMLTextAreaElement>(ui, "outline-instruction").value).toBe("추가 검증 포함");
      if (editStep) {
        expect(query<HTMLInputElement>(ui, "outline-step-0").value).toBe("수정한 작업");
        expect(query(ui, "outline-preview")).toBeNull();
      } else {
        expect(query(ui, "outline-preview")).not.toBeNull();
        expect(document.activeElement).toBe(instruction);
      }
    } finally { ui.unmount(); }
  });

  it("재작성 중 완료 조건을 수정하면 늦은 응답이 기존 제안과 추가 요청을 바꾸지 않는다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const first = { goal: "기존 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
    let finish!: () => void;
    const generate = vi.fn(async (_params: OutlineRequest) => first)
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ ...first, goal: "늦은 응답" });
      }));
    Object.assign(client, { missionOutline: generate });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "원래 목표");
      query<HTMLDetailsElement>(ui, "create-requirements").open = true;
      const field = query<HTMLInputElement>(ui, "create-req-0");
      setValue(field, "원래 조건");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(query(ui, "outline-generate"));
      await flushAsync();
      const input = query<HTMLTextAreaElement>(ui, "outline-instruction");
      setValue(input, "검증 단계 추가");
      click(query(ui, "outline-generate"));
      expect(query(ui, "outline-cancel")).not.toBeNull();
      field.focus();
      setValue(field, "  수정한 조건  ");
      await act(async () => finish());
      expect(field.value).toBe("  수정한 조건  ");
      expect(query(ui, "outline-preview").textContent).toContain("기존 제안");
      expect(query(ui, "outline-preview").textContent).not.toContain("늦은 응답");
      expect(input.value).toBe("검증 단계 추가");
      expect(query<HTMLButtonElement>(ui, "outline-apply").disabled).toBe(true);
      expect(query(ui, "outline-cancel")).toBeNull();
      setValue(field, "원래 조건");
      expect(query<HTMLButtonElement>(ui, "outline-apply").disabled).toBe(false);
    } finally { ui.unmount(); }
  });

  it("재작성 취소와 패널 닫기는 요청을 중단하고 늦은 응답에서 편집 원문과 기존 제안을 보호한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const first = { goal: "기존 제안", steps: [{ text: "분석", after: [] }], requirements: ["확인"] };
    const requests: Array<{ signal: AbortSignal; finish: () => void }> = [];
    Object.assign(client, {
      missionOutline: (params: OutlineRequest, signal: AbortSignal) => !params.instruction
        ? Promise.resolve(first)
        : new Promise<typeof first>(resolve => requests.push({
            signal, finish: () => resolve({ ...first, goal: "늦은 응답" }),
          })),
    });
    const render = () => renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    let ui = render();
    await flushAsync(8);
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "원래 목표");
    setValue(query<HTMLInputElement>(ui, "create-req-0"), "  기존 조건  ");
    click(query(ui, "outline-open"));
    await flushAsync();
    click(query(ui, "outline-generate"));
    await flushAsync();
    const instruction = "  수정 요청  ";
    setValue(query<HTMLTextAreaElement>(ui, "outline-instruction"), instruction);
    const generate = query<HTMLButtonElement>(ui, "outline-generate");
    generate.focus();
    // 첫 클릭으로 같은 단추가 취소로 바뀌어도 더블클릭의 두 번째 클릭은 취소 의사가 아니다.
    for (const detail of [1, 2]) {
      dispatch(generate, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
    }
    expect(requests).toHaveLength(1);
    expect(requests[0].signal.aborted).toBe(false);
    expect(generate.textContent).toBe("요청 취소");
    const status = generate.parentElement!.querySelector('[role="status"]')!;
    expect(status.textContent).toBe("AI가 작업을 정리하고 있습니다…");
    expect(document.activeElement === query(ui, "outline-cancel")).toBe(true);
    click(query(ui, "outline-cancel"));
    expect(document.activeElement === query(ui, "outline-generate")).toBe(true);
    expect(requests[0].signal.aborted).toBe(true);
    expect(status.isConnected).toBe(true);
    expect(status.textContent).toBe("AI 초안 작성 요청을 취소했습니다.");
    expect(query<HTMLTextAreaElement>(ui, "outline-instruction").value).toBe(instruction);
    click(query(ui, "outline-generate"));
    requests[0].finish();
    await flushAsync();
    expect(requests[1].signal.aborted).toBe(false);
    expect(query(ui, "outline-cancel")).not.toBeNull();
    expect(status.textContent).toBe("AI가 작업을 정리하고 있습니다…");
    expect(query(ui, "outline-preview").textContent).not.toContain("늦은 응답");
    ui.unmount();
    expect(requests[1].signal.aborted).toBe(true);
    ui = render();
    requests[1].finish();
    await flushAsync(8);
    expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("원래 목표");
    expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("  기존 조건  ");
    expect(query<HTMLTextAreaElement>(ui, "outline-instruction").value).toBe(instruction);
    expect(query(ui, "outline-preview").textContent).toContain("기존 제안");
    expect(query<HTMLButtonElement>(ui, "outline-generate").disabled).toBe(false);
    ui.unmount();
  });

  it("AI 초안 작성과 재작성은 선택한 개요와 허용한 저장소 정보만 bridge_rpc에 전달한다", async () => {
    const client = await configuredClient();
    const base_url = "http://localhost/v1";
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url, has_key: true, label: "로컬 연결 이름" },
    });
    const requests: unknown[] = [];
    const proposal = {
      goal: "새 목표", steps: [{ text: "분석", after: [] }, { text: "제외할 작업", after: [1] }],
      requirements: ["검증", "제외할 조건"], advice: "화면 전용 조언",
    };
    // 개요 RPC만 실제 브리지를 거쳐 전송 직전의 인자를 기록한다. Tauri와 네트워크는 사용하지 않는다.
    const bridge = new RealDaemonClient({
      channel: () => ({}),
      async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        if (command !== "bridge_rpc") return undefined as T;
        requests.push(structuredClone(args));
        return proposal as T;
      },
    });
    Object.assign(client, { missionOutline: bridge.missionOutline.bind(bridge) });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(query(ui, "create-goal"), "원래 목표");
      setValue(query(ui, "create-req-0"), "원래 조건");
      click(query(ui, "outline-open"));
      await flushAsync();
      const editor = query(ui, "mission-outline");
      setValue(editor.querySelector<HTMLInputElement>('details input[type="text"]')!, "로컬 템플릿 이름");
      const include = editor.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(include.checked).toBe(false);
      setValue(query(ui, "outline-instruction"), "첫 요청");
      click(query(ui, "outline-generate"));
      await flushAsync();
      const rpc = { id: expect.any(String), method: "automation.ai.outline" };
      const connection = { language: "ko", model: "fixture", base_url };
      expect(requests).toStrictEqual([{ ...rpc, params: {
        ...connection, instruction: "첫 요청", repository: null,
        current: { goal: "원래 목표", steps: [], requirements: ["원래 조건"] },
      } }]);

      click(query(ui, "outline-select-step-1"));
      click(query(ui, "outline-select-condition-1"));
      click(include);
      setValue(query(ui, "outline-instruction"), "새 요청");
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(requests).toHaveLength(2);
      expect(requests[1]).toStrictEqual({ ...rpc, params: {
        ...connection, instruction: "새 요청", repository: { path: "/fixture", oid: "b".repeat(40) },
        current: { goal: "새 목표", steps: [{ text: "분석", after: [] }], requirements: ["검증"] },
      } });
    } finally {
      ui.unmount();
      bridge.dispose();
    }
  });

  it("AI 제안 32개 작업의 선행 요약은 추가 요청 입력 중 재사용하고 선택 변경 시 갱신한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const steps = Array.from({ length: 32 }, (_, i) => ({ text: "단계 " + i, after: i ? [i] : [] }));
    const joins = steps.slice(1).map(step => vi.spyOn(step.after, "join"));
    Object.assign(client, { missionOutline: async () => ({
      goal: "새 목표", steps, requirements: Array.from({ length: 32 }, (_, i) => "검증 " + i),
    }) });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-goal"), "원래 목표");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(query(ui, "outline-generate"));
      await flushAsync();
      const preview = query(ui, "outline-preview").querySelectorAll("details ol")[1];
      expect(preview.children).toHaveLength(32);
      expect(joins.every(join => join.mock.calls.length > 0)).toBe(true);
      joins.forEach(join => join.mockClear());
      for (const text of ["검", "검토", "검토 추가"]) setValue(query(ui, "outline-instruction"), text);
      expect(joins.reduce((sum, join) => sum + join.mock.calls.length, 0)).toBe(0);
      click(query(ui, "outline-select-step-31"));
      expect(preview.children).toHaveLength(31);
      click(query(ui, "outline-apply"));
      expect(ui.container.querySelectorAll(".outline-compact-step")).toHaveLength(31);
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("새 목표");
      expect(query<HTMLTextAreaElement>(ui, "outline-instruction").value).toBe("검토 추가");
    } finally {
      ui.unmount();
      joins.forEach(join => join.mockRestore());
    }
  });

  it("AI 초안은 적용 전까지 입력과 실행을 분리하고 추가 요청에 직전 제안을 사용한다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const first = { goal: "검색 정렬 수정", steps: [{ text: "정렬 분석", after: [] }], requirements: ["순서 유지"] };
    const generate = vi.fn(async (params: OutlineRequest) => params.instruction
      ? { ...first, steps: [...first.steps, { text: "동점 처리", after: [1] }], advice: " \u200b\u2060 " }
      : { ...first, advice: "fixture-local-advice" });
    Object.assign(client, { missionOutline: generate });
    const create = vi.spyOn(client, "missionCreate");
    const upload = vi.spyOn(client, "artifactWrite");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    await flushAsync(8);
    const goal = query<HTMLTextAreaElement>(ui, "create-goal");
    setValue(goal, "검색 수정");
    click(query(ui, "outline-open"));
    await flushAsync();
    click(query(ui, "outline-generate"));
    await flushAsync();
    expect(query(ui, "outline-preview").textContent).toContain("fixture-local-advice");
    expect(generate.mock.calls[0][0].repository).toBeNull();
    expect(goal.value).toBe("검색 수정");
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
    pressKey(goal, "Enter", { ctrlKey: true });
    expect(create).not.toHaveBeenCalled();
    setValue(query<HTMLTextAreaElement>(ui, "outline-instruction"), "동점도 처리해 줘");
    click(query(ui, "outline-generate"));
    await flushAsync();
    expect(generate.mock.calls[1][0].current).toEqual(first);
    expect(query(ui, "outline-preview").textContent).toContain("동점 처리");
    expect(query(ui, "outline-preview").textContent).not.toContain("실행 설정 제안");
    expect(goal.value).toBe("검색 수정");
    click(query(ui, "outline-previous"));
    expect(query(ui, "outline-preview").textContent).not.toContain("동점 처리");
    setValue(query<HTMLTextAreaElement>(ui, "outline-instruction"), "동점도 처리해 줘");
    click(query(ui, "outline-generate"));
    await flushAsync();
    setValue(goal, "직접 수정");
    expect(query<HTMLButtonElement>(ui, "outline-apply").disabled).toBe(true);
    setValue(goal, "검색 수정");
    query<HTMLButtonElement>(ui, "outline-apply").focus();
    click(query(ui, "outline-apply"));
    expect(document.activeElement === goal).toBe(true);
    expect(goal.value).toBe(first.goal);
    expect(query<HTMLInputElement>(ui, "outline-step-1").value).toBe("동점 처리");
    expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("순서 유지");
    click(query(ui, "create-submit"));
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].policy.allow_network).toBe(false);
    expect(create.mock.calls[0][0].requirements[0].human_check).toBe(true);
    const text = new TextDecoder().decode(Uint8Array.from(atob(upload.mock.calls[0][0].data_b64), char => char.charCodeAt(0)));
    expect(text).toContain("2. 동점 처리 (선행 1)");
    ui.unmount();
  });

  it("재작성과 작업 생성은 유지한 검증 조건의 공백을 제거하고 취소는 원문을 복원한다", async () => {
    const client = await configuredClient();
    const { repository_id } = await client.repositoryInspect({ path: "/fixture" });
    const { command } = await client.verificationSave({
      request_id: newRequestId(), expected_revision: "0",
      command: {
        id: newRequestId(), revision: "0", repository_id, title: "Check", program: "fixture", argv: [],
        cwd_relative: "", timeout_ms: 300000, env_profile_ref: null, allowed_network: false,
      },
    });
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const generate = vi.fn(async (_params: OutlineRequest) => ({
      goal: "검색 수정", steps: [{ text: "정렬 수정", after: [] }], requirements: [" 새 조건 ", "제외할 조건"],
    }));
    Object.assign(client, { missionOutline: generate });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    try {
      await flushAsync(8);
      const limit = "a".repeat(2048);
      const original = " " + limit + " ";
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "검색 개선");
      setValue(query<HTMLInputElement>(ui, "create-req-0"), original);
      setValue(query<HTMLSelectElement>(ui, "create-req-verification-0"), command.id);
      click(query(ui, "outline-open"));
      await flushAsync();
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate.mock.calls[0][0].current.requirements).toEqual([limit]);
      click(query(ui, "outline-select-condition-1"));
      click(query(ui, "outline-select-condition-0"));
      // 제안 조건을 모두 해제해도 검증 명령에 연결된 기존 조건은 남는다.
      expect(query(ui, "outline-preview").querySelector(".mission-create-warning")).toBeNull();
      click(query(ui, "outline-select-condition-0"));
      click(query(ui, "outline-generate"));
      await flushAsync();
      expect(generate.mock.calls[1][0].current.requirements).toEqual(["새 조건", limit]);
      click(query(ui, "outline-previous"));
      click(query(ui, "outline-apply"));
      click(query(ui, "outline-undo"));
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe(original);
      expect(query<HTMLSelectElement>(ui, "create-req-verification-0").value).toBe(command.id);
      click(query(ui, "outline-apply"));
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create.mock.calls[0][0].requirements).toMatchObject([
        { text: "새 조건", verification_ids: [] },
        { text: limit, verification_ids: [command.id] },
      ]);
    } finally {
      ui.unmount();
    }
  });

  it.each(["세부 작업", "목표", "완료 조건"])("부분 적용과 취소는 선택과 원래 조건을 보존하고 %s 직접 편집은 취소를 해제한다", async field => {
    const client = await configuredClient();
    if (field === "완료 조건") {
      vi.spyOn(client, "repositoryInspect").mockResolvedValue({
        repository_id: "repo-no-verification", canonical_path: "/fixture", head_oid: "b".repeat(40),
        clean: true, dirty_paths: [], verification_supported: false,
      });
    }
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const generate = vi.fn(async () => ({
      goal: "새 목표",
      steps: [{ text: "설계", after: [] }, { text: "구현", after: [1] }, { text: "문서", after: [] }],
      requirements: ["새 조건", "추가 조건"],
    }));
    Object.assign(client, { missionOutline: generate });
    const render = () => renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    let ui = render();
    await flushAsync(8);
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "원래 목표");
    setValue(query<HTMLInputElement>(ui, "create-req-0"), "기존 조건");
    click(query(ui, "outline-open"));
    await flushAsync();
    click(query(ui, "outline-generate"));
    await flushAsync();
    click(query(ui, "outline-select-step-0"));
    expect(query<HTMLInputElement>(ui, "outline-select-step-1").checked).toBe(false);
    click(query(ui, "outline-select-condition-1"));
    ui.unmount();
    ui = render();
    await flushAsync(8);
    expect(query<HTMLInputElement>(ui, "outline-select-condition-1").checked).toBe(false);
    click(query(ui, "outline-apply"));
    expect(query<HTMLInputElement>(ui, "outline-step-0").value).toBe("문서");
    expect(query(ui, "outline-step-1")).toBeNull();
    expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("새 조건");
    expect(query(ui, "create-req-1")).toBeNull();
    ui.unmount();
    ui = render();
    await flushAsync(8);
    expect(query(ui, "outline-undo")).not.toBeNull();
    click(query(ui, "outline-undo"));
    expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("원래 목표");
    expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("기존 조건");
    click(query(ui, "outline-select-step-1"));
    expect(query<HTMLInputElement>(ui, "outline-select-step-0").checked).toBe(true);
    click(query(ui, "outline-apply"));
    const id = field === "목표" ? "create-goal" : field === "완료 조건" ? "create-req-0" : "outline-step-0";
    const input = query<HTMLInputElement | HTMLTextAreaElement>(ui, id);
    const applied = input.value;
    expect(query(ui, "outline-undo")).not.toBeNull();
    setValue(input, "직접 수정");
    expect(query(ui, "outline-undo")).toBeNull();
    setValue(input, applied);
    expect(query(ui, "outline-undo")).toBeNull();
    expect(generate).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it("목표에서 Ctrl+Enter를 누르면 접힌 추가 요청으로 이동하고 제출 차단 사유를 연결한다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      click(query(ui, "outline-open"));
      setValue(query(ui, "outline-instruction"), "정렬 유지");
      click(query(ui, "outline-open"));
      expect(query(ui, "outline-instruction")).toBeNull();
      const reason = query(ui, "create-submit-reason");
      expect(reason.textContent).toBe(t("missions.create.pendingInstruction"));
      goal.focus();
      pressKey(goal, "Enter", { ctrlKey: true });
      expect(document.activeElement === goal).toBe(true);
      expect(goal.getAttribute("aria-invalid")).toBe("true");
      const error = document.getElementById(goal.getAttribute("aria-describedby")!);
      expect(error?.querySelector('[role="alert"]')?.textContent).toContain(t("missions.create.goalEmpty"));
      expect(query(ui, "outline-instruction")).toBeNull();
      setValue(goal, "검색 개선");
      expect(goal.hasAttribute("aria-invalid")).toBe(false);
      expect(goal.hasAttribute("aria-describedby")).toBe(false);
      pressKey(goal, "Enter", { ctrlKey: true });
      const prompt = query<HTMLTextAreaElement>(ui, "outline-instruction");
      expect(prompt).not.toBeNull();
      expect(document.activeElement === prompt).toBe(true);
      expect(prompt.value).toBe("정렬 유지");
      expect(prompt.getAttribute("aria-describedby")).toBe(reason.id);
      setValue(prompt, "");
      expect(prompt.hasAttribute("aria-describedby")).toBe(false);
      expect(query(ui, "create-submit-reason")).toBeNull();
      expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
      expect(goal.value).toBe("검색 개선");
      expect(create).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("세부 작업 삭제 더블클릭은 다음 행을 보존하고 실행 취소는 순서와 선행 조건을 복구한다", async () => {
    await configuredClient();
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      click(query(ui, "parallel-plan-2"));
      const step = (i: number) => query<HTMLInputElement>(ui, `outline-step-${i}`);
      setValue(step(0), "서버");
      setValue(step(1), "화면");
      const remove = () => Array.from(step(0).closest("fieldset")!.querySelectorAll("button"))
        .find(button => button.textContent === "삭제")!;
      const dependencies = () => step(2).closest("fieldset")!.querySelector("summary")!.textContent;
      const before = dependencies();
      for (const detail of [1, 2]) {
        dispatch(remove(), new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      }
      expect(step(0).value).toBe("화면");
      click(query(ui, "outline-undo-delete"));
      expect(step(0).value).toBe("서버");
      expect(step(1).value).toBe("화면");
      expect(dependencies()).toBe(before);
      expect(document.activeElement).toBe(step(0));
      click(remove());
      setValue(step(0), "화면 수정");
      expect(query(ui, "outline-undo-delete")).toBeNull();
    } finally { ui.unmount(); }
  });

  it("보이지 않는 문자뿐인 필수 세부 작업은 제출을 막고 수정 후 한 번만 생성한다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const upload = vi.spyOn(client, "artifactWrite");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "검색 개선");
      click(query(ui, "outline-open"));
      await flushAsync();
      click([...query(ui, "mission-outline").querySelectorAll("button")].find(b => b.textContent === "작업 추가")!);
      setValue(query(ui, "outline-step-0"), " \u200b\u2060 ");
      click(query(ui, "outline-open"));
      goal.focus();
      pressKey(goal, "Enter", { ctrlKey: true });
      await flushAsync(60);
      expect(create).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
      const step = query<HTMLInputElement>(ui, "outline-step-0");
      expect(document.activeElement).toBe(step);
      expect(step.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(step.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.create.emptyStep"));
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      expect(submit.disabled).toBe(true);
      setValue(step, "정렬 확인");
      expect(step.hasAttribute("aria-invalid")).toBe(false);
      expect(step.hasAttribute("aria-describedby")).toBe(false);
      expect(goal.value).toBe("검색 개선");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("Required outcome");
      expect(submit.disabled).toBe(false);
      click(submit);
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("목표에서 Ctrl+Enter를 누르면 접힌 세부 작업을 열고 오류 설명이 연결된 첫 빈 칸으로 이동한다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      click(query(ui, "parallel-plan-2"));
      click(query(ui, "outline-open"));
      goal.focus();
      pressKey(goal, "Enter", { ctrlKey: true });
      expect(document.activeElement === goal).toBe(true);
      expect(goal.getAttribute("aria-invalid")).toBe("true");
      const error = document.getElementById(goal.getAttribute("aria-describedby")!);
      expect(error?.querySelector('[role="alert"]')?.textContent).toContain(t("missions.create.goalEmpty"));
      setValue(goal, "검색 개선");
      expect(goal.hasAttribute("aria-invalid")).toBe(false);
      pressKey(goal, "Enter", { ctrlKey: true });
      const first = query<HTMLInputElement>(ui, "outline-step-0");
      expect(first).not.toBeNull();
      expect(document.activeElement === first).toBe(true);
      expect(first.getAttribute("aria-label")).toBe("세부 작업 1");
      expect(first.required).toBe(true);
      expect(first.getAttribute("aria-invalid")).toBe("true");
      const reason = query(ui, "create-submit-reason");
      expect(reason.textContent).toBe(t("missions.create.emptyStep"));
      expect(first.getAttribute("aria-describedby")).toBe(reason.id);
      goal.focus();
      click(query(ui, "create-fix-blocker"));
      expect(document.activeElement).toBe(first);
      setValue(first, "서버 개선");
      expect(first.hasAttribute("aria-invalid")).toBe(false);
      expect(first.hasAttribute("aria-describedby")).toBe(false);
      goal.focus();
      pressKey(goal, "Enter", { ctrlKey: true });
      const second = query<HTMLInputElement>(ui, "outline-step-1");
      expect(document.activeElement === second).toBe(true);
      expect(second.getAttribute("aria-label")).toBe("세부 작업 2");
      expect(second.required).toBe(true);
      expect(second.getAttribute("aria-describedby")).toBe(reason.id);
      setValue(second, "화면 개선");
      expect(query(ui, "create-submit-reason")).toBeNull();
      expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
      expect(first.value).toBe("서버 개선");
      expect(create).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("병렬 구성은 독립 작업과 종합 단계의 선행 관계를 전달하고 승인 전 실행을 제한한다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const upload = vi.spyOn(client, "artifactWrite");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    try {
      await flushAsync(8);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "검색 성능 개선");
      click(query(ui, "parallel-plan-2"));
      expect(query<HTMLInputElement>(ui, "create-parallel").value).toBe("2");
      expect(query<HTMLInputElement>(ui, "create-plan-confirm").checked).toBe(true);
      expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
      setValue(query<HTMLInputElement>(ui, "outline-step-0"), "서버 인덱스 개선");
      setValue(query<HTMLInputElement>(ui, "outline-step-1"), "검색 화면 개선");
      expect(create).not.toHaveBeenCalled();
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0][0].policy).toMatchObject({ max_parallel_runs: 2, allow_automatic_plan_apply: false });
      const goal = new TextDecoder().decode(Uint8Array.from(atob(upload.mock.calls[0][0].data_b64), ch => ch.charCodeAt(0)));
      expect(goal).toContain("1. 서버 인덱스 개선\n2. 검색 화면 개선\n3. ");
      expect(goal).toContain("(선행 1, 2)");
    } finally {
      ui.unmount();
    }
  });

  it("계획 먼저 확인은 조합 중 제출을 막고 목표에서 Ctrl+Enter로 승인 대기 정책을 보낸다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    await flushAsync(8);
    const goal = query<HTMLTextAreaElement>(ui, "create-goal");
    setValue(goal, "검색을 개선해 주세요");
    expect(query<HTMLInputElement>(ui, "create-plan-full").checked).toBe(true);
    click(query(ui, "create-plan-confirm"));
    expect(query(ui, "create-submit").textContent).toBe(t("missions.create.requestPlan"));
    pressKey(goal, "Enter");
    pressKey(goal, "Enter", { ctrlKey: true, isComposing: true });
    pressKey(goal, "Enter", { ctrlKey: true, keyCode: 229 });
    await flushAsync(60);
    expect(create).not.toHaveBeenCalled();
    pressKey(goal, "Enter", { ctrlKey: true });
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].policy).toMatchObject({ full_access: false, allow_automatic_plan_apply: false });
    ui.unmount();
  });

  it.each([
    { different: false, existingTab: false },
    { different: true, existingTab: false },
    { different: true, existingTab: true },
  ])("생성 대기 중 작성 패널에 재진입하면 성공한 초안만 닫는다 (다른 초안 $different, 기존 탭 $existingTab)", async ({ different, existingTab }) => {
    const client = await configuredClient();
    const send = client.missionCreate.bind(client);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const create = vi.spyOn(client, "missionCreate").mockImplementationOnce(async params => {
      // 기존 탭 시나리오에서는 목록에서 먼저 열 수 있도록 생성 응답만 지연한다.
      const created = existingTab ? await send(params) : null;
      await pending;
      return created ?? send(params);
    });
    const open = (goal?: string) => useWorkbenchStore.getState().openModal({ kind: "mission-create", repositoryPath: "/fixture", goal });
    open();
    const ui = renderUi(<MissionCreateSidebar />);
    try {
      await fillAndSubmit(ui, "문서 정리");
      expect(create).toHaveBeenCalledTimes(1);
      if (existingTab) {
        const mission = client.missions[0];
        act(() => { useWorkbenchStore.getState().openMissionTab(mission.id, mission.title); });
        expect(query(ui, "mission-create")).toBeNull();
      }
      act(() => open(different ? "새 초안" : undefined));
      await flushAsync(8);
      if (!different) expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
      await act(async () => release());
      await flushAsync(20);
      const submit = ui.container.querySelector<HTMLButtonElement>("[data-testid=create-submit]");
      if (!different && submit) {
        click(submit);
        await flushAsync(60);
      }
      expect(create).toHaveBeenCalledTimes(1);
      expect(client.missions).toHaveLength(1);
      expect(useWorkbenchStore.getState().tabs).toMatchObject([{ kind: "mission", missionId: client.missions[0].id }]);
      if (different) expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("새 초안");
      else expect(submit).toBeNull();
      if (existingTab) {
        const mission = client.missions[0];
        act(() => { useWorkbenchStore.getState().openMissionTab(mission.id, mission.title); });
        expect(query(ui, "mission-create")).toBeNull();
      }
    } finally {
      ui.unmount();
      useWorkbenchStore.getState().closeMissionCreate();
    }
  });

  it("FULL ACCESS 대신 자율 진행을 선택하면 계획만 자동 적용한다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    try {
      expect(query<HTMLInputElement>(ui, "create-plan-full").checked).toBe(true);
      click(query(ui, "create-plan-auto"));
      await fillAndSubmit(ui, "목록을 개선해 주세요.");
      expect(create.mock.calls[0][0].policy).toMatchObject({
        full_access: false, allow_automatic_plan_apply: true,
      });
    } finally {
      ui.unmount();
    }
  });

  it.each(["저장소", "검증 목록", "생성 응답"])("%s 대기 중 같은 데몬 클라이언트가 재연결되면 직접 재시도할 때만 진행한다", async stage => {
    const client = await configuredClient();
    applyConnection("connected", 1);
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillRequired(ui);
      setValue(query(ui, "create-goal"), "배포 점검");
      const inspect = client.repositoryInspect.bind(client);
      const list = client.verificationList.bind(client);
      const send = client.missionCreate.bind(client);
      const checks = vi.spyOn(client, "verificationList");
      const create = vi.spyOn(client, "missionCreate");
      const upload = vi.spyOn(client, "artifactBegin");
      if (stage === "저장소") {
        vi.spyOn(client, "repositoryInspect").mockImplementationOnce(async params => {
          const result = await inspect(params);
          applyConnection("connected", 2);
          return result;
        });
      } else if (stage === "검증 목록") {
        checks.mockImplementationOnce(async params => {
          const result = await list(params);
          applyConnection("connected", 2);
          return result;
        });
      } else {
        create.mockImplementationOnce(async params => {
          const result = await send(params);
          applyConnection("connected", 2);
          return result;
        });
      }
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(onClose).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("배포 점검");
      if (stage === "생성 응답") {
        expect(query(ui, "create-error").textContent).toContain(t("missions.create.connectionChangedAfterSend"));
        expect(client.missions[0].state).toBe("draft");
      } else {
        if (stage === "저장소") expect(checks).not.toHaveBeenCalled();
        expect(query(ui, "create-repo-status")).toBeNull();
        expect(upload).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      }
      click(query(ui, "create-submit"));
      await flushAsync(60);
      if (stage === "생성 응답") expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
      expect(upload).toHaveBeenCalledOnce();
      expect(client.missions).toHaveLength(1);
      expect(onClose).toHaveBeenCalledOnce();
    } finally { ui.unmount(); client.dispose(); resetMissionConnectionForTests(); }
  });

  it("목표를 올리고 mission을 만들어 시작한다(중복 생성 없음)", async () => {
    const client = await configuredClient();
    const createSpy = vi.fn(client.missionCreate.bind(client));
    const beginSpy = vi.spyOn(client, "artifactBegin");
    const startSpy = vi.fn(client.missionControl.bind(client));
    client.missionCreate = createSpy;
    client.missionControl = startSpy;
    const onClose = vi.fn();

    const handle = renderUi(<MissionCreate onClose={onClose} />);
    await fillAndSubmit(handle, "로그인 기능을 구현해 주세요.");
    await flushAsync();

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(beginSpy.mock.calls[0][0].mission_id).toBeNull();
    expect(createSpy.mock.calls[0][0].expected_base_oid).toBe("b".repeat(40));
    expect(createSpy.mock.calls[0][0].requirements[0].id).toMatch(UUID);
    expect(createSpy.mock.calls[0][0].policy).toMatchObject({
      full_access: true, allow_automatic_plan_apply: true, allow_network: false,
    });
    expect(createSpy.mock.calls[0][0].policy.max_automatic_starts).toBe(64);
    // Creation opens the tab before startup; the mounted page owns the request.
    expect(startSpy).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useMissionUiStore.getState().getUi(client.missions[0].id).startRequested).toBe(true);
    handle.unmount();
    // MissionPage 마운트 sync는 스토어의 syncClient(store.ts)를 본다 —
    // installMockClient(별도 레지스트리)만으로는 mission이 UI 스토어에 못
    // 들어와 not-found가 렌더링되고 startRequested 이펙트가 돌지 않는다.
    const stopSync = startMissionSync(client);
    const page = renderUi(<MissionPage missionId={client.missions[0].id} />);
    await flushAsync(30);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy.mock.calls[0][0].action).toBe("start");
    expect(client.missions.length).toBe(1);
    expect(client.missions[0].state).toBe("running");
    expect(onClose).toHaveBeenCalled();
    // mission 탭이 열렸는지.
    expect(useWorkbenchStore.getState().tabs.some((tab) => tab.kind === "mission")).toBe(true);
    page.unmount();
    stopSync();
  });

  it.each([
    ["   ", "missions.create.repoRequired"],
    ["/not-a-repo", "missions.error.reason.notRepository"],
  ] as const)("접힌 저장소의 경로 오류를 입력란에 연결하고 경로만 고쳐 다시 제출한다 (%s)", async (value, message) => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} initialRepositoryPath="/fixture" />);
    try {
      await fillRequired(ui);
      const location = query<HTMLDetailsElement>(ui, "create-location");
      const path = query<HTMLInputElement>(ui, "create-repo");
      expect(path.required).toBe(true);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      setValue(goal, "로그인 개선");
      act(() => { location.open = true; });
      setValue(path, value);
      if (value.trim()) vi.spyOn(client, "repositoryInspect").mockRejectedValueOnce(
        new RpcClientError("INVALID_ARGUMENT", "not a repository", false, { reason_code: "not_a_repository" }),
      );
      act(() => { location.open = false; });
      submit.focus();
      // 빈 경로는 시작 버튼이 채울 칸으로 안내하고, 오류 표시는 잘못된 경로에만 붙는다.
      if (!value.trim()) expect(submit.textContent).toBe(t("missions.create.chooseFolder"));
      click(submit);
      await flushAsync(6);
      expect(location.open).toBe(true);
      expect(document.activeElement).toBe(path);
      expect(create).not.toHaveBeenCalled();
      if (value.trim()) {
        const error = query<HTMLElement>(ui, "create-error");
        expect(error.textContent).toContain(t(message));
        expect(path.getAttribute("aria-invalid")).toBe("true");
        expect(document.getElementById(path.getAttribute("aria-describedby")!)).toBe(error);
        setValue(path, " ");
        expect(path.getAttribute("aria-invalid")).toBe("true");
        const required = document.getElementById(path.getAttribute("aria-describedby")!);
        expect(required?.textContent).toContain(t("missions.create.repoRequired"));
        expect(required?.textContent).not.toContain(t("missions.error.reason.notRepository"));
      } else {
        expect(query(ui, "create-error")).toBeNull();
      }
      setValue(path, "/other");
      expect(path.hasAttribute("aria-invalid")).toBe(false);
      expect(path.hasAttribute("aria-describedby")).toBe(false);
      expect(query(ui, "create-error")).toBeNull();
      expect(goal.value).toBe("로그인 개선");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("Required outcome");
      click(submit);
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).toMatchObject({
        repository_path: "/other", title: "로그인 개선", requirements: [{ text: "Required outcome" }],
      });
    } finally { ui.unmount(); }
  });

  it("제출 시 거부된 경로를 그대로 재확인해 성공하면 입력을 유지하고 경로 오류를 지운다", async () => {
    const client = await configuredClient();
    const ui = renderUi(<MissionCreate onClose={vi.fn()} initialRepositoryPath="/fixture" />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const path = query<HTMLInputElement>(ui, "create-repo");
      setValue(goal, "로그인 개선");
      setValue(path, "/new-repo");
      vi.spyOn(client, "repositoryInspect").mockRejectedValueOnce(
        new RpcClientError("INVALID_ARGUMENT", "not a repository", false, { reason_code: "not_a_repository" }),
      );
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      submit.focus();
      click(submit);
      await flushAsync(6);
      expect(document.activeElement).toBe(path);
      expect(path.getAttribute("aria-invalid")).toBe("true");
      expect(query(ui, "create-error").textContent).toContain(t("missions.error.reason.notRepository"));
      vi.mocked(client.repositoryInspect).mockRejectedValueOnce(
        new RpcClientError("INVALID_ARGUMENT", "not a repository", false, { reason_code: "not_a_repository" }),
      );
      pressKey(path, "Enter");
      await flushAsync(6);
      const errors = [...ui.container.querySelectorAll('[role="alert"]')]
        .filter(node => node.textContent?.includes(t("missions.error.reason.notRepository")));
      expect(errors).toHaveLength(1);
      expect(document.getElementById(path.getAttribute("aria-describedby")!)?.contains(errors[0])).toBe(true);
      expect(path.getAttribute("aria-invalid")).toBe("true");
      expect(document.activeElement).toBe(path);
      click(query(ui, "create-location").querySelector("button")!);
      await flushAsync(6);
      expect(query(ui, "create-repo-status").textContent).toContain("/new-repo");
      expect(path.hasAttribute("aria-invalid")).toBe(false);
      expect(path.hasAttribute("aria-describedby")).toBe(false);
      expect(query(ui, "create-error")).toBeNull();
      expect(path.value).toBe("/new-repo");
      expect(goal.value).toBe("로그인 개선");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("Required outcome");
    } finally { ui.unmount(); }
  });

  it("팀도 비어 있을 때 Ctrl+Enter는 목표와 저장소 오류부터 안내하고 완료 조건을 보존한다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const path = query<HTMLInputElement>(ui, "create-repo");
      const team = query<HTMLSelectElement>(ui, "create-team");
      const teamId = team.value;
      setValue(team, "");
      setValue(path, " ");
      setValue(goal, " ");
      act(() => { query<HTMLDetailsElement>(ui, "create-location").open = false; });
      for (const [field, correction] of [[goal, "검색 개선"], [path, "/fixture"], [team, teamId]] as const) {
        await act(async () => { goal.focus(); });
        pressKey(goal, "Enter", { ctrlKey: true });
        expect(document.activeElement?.getAttribute("data-testid")).toBe(field.dataset.testid);
        expect(field.getAttribute("aria-invalid")).toBe("true");
        const error = document.getElementById(field.getAttribute("aria-describedby")!);
        expect(error?.matches('[role="alert"]') || !!error?.querySelector('[role="alert"]')).toBe(true);
        expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("Required outcome");
        expect(create).not.toHaveBeenCalled();
        setValue(field, correction);
        expect(field.hasAttribute("aria-invalid")).toBe(false);
      }
      expect(goal.value).toBe("검색 개선");
      expect(path.value).toBe("/fixture");
    } finally { ui.unmount(); }
  });

  it("팀 선택을 비우고 Ctrl+Enter를 누르면 필수 선택 안내로 이동하고 팀을 고른 뒤 제출할 수 있다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const team = query<HTMLSelectElement>(ui, "create-team");
      const teamId = team.value;
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      team.focus();
      setValue(team, "");
      expect(document.activeElement).toBe(team);
      const reason = query<HTMLElement>(ui, "create-submit-reason");
      expect(reason.getAttribute("role")).toBe("alert");
      expect(team.getAttribute("aria-describedby")).toBe(reason.id);
      setValue(goal, "로그인 안내 수정");
      goal.focus();
      pressKey(goal, "Enter", { ctrlKey: true });
      expect(create).not.toHaveBeenCalled();
      expect(document.activeElement === team).toBe(true);
      expect(team.required).toBe(true);
      expect(team.getAttribute("aria-invalid")).toBe("true");
      expect(team.getAttribute("aria-describedby")).toBe(reason.id);
      expect(reason.textContent).toBe(t("missions.create.submitReason.team"));
      setValue(team, teamId);
      await flushAsync(6);
      expect(team.hasAttribute("aria-invalid")).toBe(false);
      expect(team.hasAttribute("aria-describedby")).toBe(false);
      expect(query(ui, "create-submit-reason")).toBeNull();
      expect(goal.value).toBe("로그인 안내 수정");
      goal.focus();
      pressKey(goal, "Enter", { ctrlKey: true });
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("목표·저장소·완료 조건이 모두 잘못되면 화면 순서대로 첫 오류를 안내하고 초점을 옮긴다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const path = query<HTMLInputElement>(ui, "create-repo");
      const condition = query<HTMLInputElement>(ui, "create-req-0");
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      setValue(goal, " ");
      setValue(path, " ");
      setValue(condition, "가".repeat(683));
      act(() => {
        query<HTMLDetailsElement>(ui, "create-location").open = false;
        query<HTMLDetailsElement>(ui, "create-requirements").open = false;
      });
      // 빈 목표·폴더는 시작 버튼이 채울 칸으로 안내한다. 오류 표시는 잘못 채운 값에만 붙는다.
      for (const [field, correction, guide] of [
        [goal, "검색 개선", "missions.create.enterGoal"], [path, "/fixture", "missions.create.chooseFolder"],
        [condition, "검색 결과 확인", null],
      ] as const) {
        await act(async () => { submit.focus(); });
        if (guide) expect(submit.textContent).toBe(t(guide));
        click(submit);
        expect(document.activeElement?.getAttribute("data-testid")).toBe(field.dataset.testid);
        if (!guide) {
          expect(field.getAttribute("aria-invalid")).toBe("true");
          const error = document.getElementById(field.getAttribute("aria-describedby")!);
          expect(error?.matches('[role="alert"]') || !!error?.querySelector('[role="alert"]')).toBe(true);
        }
        expect(create).not.toHaveBeenCalled();
        setValue(field, correction);
        expect(field.hasAttribute("aria-invalid")).toBe(false);
      }
      click(submit);
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("빈 목표에서는 시작 버튼이 목표 입력란으로 안내하고 작업을 만들지 않는다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const onClose = vi.fn();
    const handle = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillAndSubmit(handle, "   ");
      expect(query<HTMLButtonElement>(handle, "create-submit").textContent).toBe(t("missions.create.enterGoal"));
      expect(document.activeElement).toBe(query(handle, "create-goal"));
      expect(create).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    } finally { handle.unmount(); }
  });

  it.each([
    ["공백", "   ", "missions.create.goalEmpty"],
    ["보이지 않는 문자", " \u200b\u2060 ", "missions.create.goalEmpty"],
    ["용량 초과", "가".repeat(Math.floor(MISSION_TEXT_MAX_BYTES / 3) + 1), "missions.create.goalTooBig"],
  ] as const)("목표 제출 오류(%s)는 입력란으로 초점을 돌리고 수정 후 다시 제출할 수 있다", async (_, value, message) => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      expect(goal.required).toBe(true);
      setValue(goal, value);
      goal.focus();
      pressKey(goal, "Enter", { ctrlKey: true });
      expect(document.activeElement).toBe(goal);
      expect(document.getElementById(goal.getAttribute("aria-describedby")!)?.querySelector('[role="alert"]')?.textContent)
        .toContain(t(message));
      for (let attempt = 0; attempt < 2; attempt++) {
        submit.focus();
        expect(document.activeElement).toBe(submit);
        click(submit);
        const error = query<HTMLElement>(ui, "create-error");
        expect(error.querySelector('[role="alert"]')?.textContent).toContain(t(message));
        expect(document.activeElement).toBe(goal);
        expect(goal.getAttribute("aria-invalid")).toBe("true");
        expect(document.getElementById(goal.getAttribute("aria-describedby")!)).toBe(error);
        expect(goal.value).toBe(value);
        expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("Required outcome");
        expect(create).not.toHaveBeenCalled();
      }
      setValue(goal, value + " ");
      expect(goal.getAttribute("aria-invalid")).toBe("true");
      expect(query(ui, "create-error").textContent).toContain(t(message));
      setValue(goal, "로그인 화면의 안내 문구 수정");
      expect(goal.hasAttribute("aria-invalid")).toBe(false);
      expect(goal.hasAttribute("aria-describedby")).toBe(false);
      expect(query(ui, "create-error")).toBeNull();
      submit.focus();
      click(submit);
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
    }
  });
});

describe("MissionCreate 탭 상한에서 start 실패 → 재시도", () => {
  beforeEach(() => {
    vi.spyOn(useWorkbenchStore.getState(), "openMissionTab").mockReturnValueOnce(null);
  });
  it.each(["첫 시작 응답 유실", "재시도 중 재연결"])("%s 후 다시 열면 같은 시작 요청으로 결과를 확인한다", async stage => {
    const client = await configuredClient();
    applyConnection("connected", 1);
    const create = vi.spyOn(client, "missionCreate");
    const send = client.missionControl.bind(client);
    const control = vi.spyOn(client, "missionControl");
    const retry = stage === "재시도 중 재연결";
    if (retry) control.mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "start failed"));
    control.mockImplementationOnce(async params => {
      const result = await send(params);
      if (!retry) throw new RpcClientError("DAEMON_UNAVAILABLE", "response lost", true);
      applyConnection("connected", 2);
      return result;
    });
    const onClose = vi.fn();
    let ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillAndSubmit(ui, "시작 결과 확인");
      if (retry) {
        click(query<HTMLButtonElement>(ui, "create-retry-start"));
        await flushAsync(20);
        expect(control.mock.calls[1][0].request_id).not.toBe(control.mock.calls[0][0].request_id);
      }
      const attempts = retry ? 2 : 1;
      const request = control.mock.calls[attempts - 1][0];
      expect(client.missions[0].state).toBe("running");
      expect(onClose).not.toHaveBeenCalled();
      expect(query(ui, "start-error").textContent).toContain(t("missions.create.startUnconfirmed"));
      ui.unmount();
      ui = renderUi(<MissionCreate onClose={onClose} />);
      await flushAsync();
      expect(query(ui, "start-error").textContent).toContain(t("missions.create.startUnconfirmed"));
      expect(control).toHaveBeenCalledTimes(attempts);
      click(query<HTMLButtonElement>(ui, "create-retry-start"));
      await flushAsync(30);
      expect(control).toHaveBeenCalledTimes(attempts + 1);
      expect(control.mock.calls[attempts][0]).toEqual(request);
      expect(create).toHaveBeenCalledTimes(1);
      expect(client.missions).toHaveLength(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      client.dispose();
      resetMissionConnectionForTests();
    }
  });

  it.each(["첫 시작", "재시도"])("탭을 열 수 없어도 %s 성공 후 변경 이벤트 없이 목록에 실행 상태를 반영한다", async attempt => {
    const client = await configuredClient();
    vi.mocked(useWorkbenchStore.getState().openMissionTab).mockReturnValue(null);
    vi.spyOn(client.events, "subscribe").mockReturnValue({ dispose: () => {} });
    const control = vi.spyOn(client, "missionControl");
    if (attempt === "재시도") control.mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "start failed"));
    const stopSync = startMissionSync(client);
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillAndSubmit(ui, "탭 없이 시작");
      if (attempt === "재시도") {
        await useMissionStore.getState().refreshSummaries();
        expect(useMissionStore.getState().missions[client.missions[0].id].state).toBe("draft");
        click(query<HTMLButtonElement>(ui, "create-retry-start"));
        await flushAsync();
      }
      expect(client.missions).toHaveLength(1);
      const [mission] = client.missions;
      expect(mission.state).toBe("running");
      expect(useMissionStore.getState().missions[mission.id]).toMatchObject({
        state: "running", revision: mission.revision,
      });
    } finally {
      ui.unmount();
      stopSync();
    }
  });

  it.each(["base_changed", "repository_changed"])("%s 후 Escape로 닫고 다시 열어도 다시 만들기 안내를 유지한다", async reason => {
    const client = await configuredClient();
    const control = vi.spyOn(client, "missionControl").mockRejectedValueOnce(
      new RpcClientError("INVALID_STATE", "repository changed", false, { reason_code: reason }),
    );
    const onClose = vi.fn();
    let ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillAndSubmit(ui, "저장소 변경 확인");
      const action = t(reason === "base_changed" ? "missions.create.recreateHead" : "missions.create.recreateRepository");
      expect(query(ui, "create-recreate-head").textContent).toBe(action);
      pressKey(query(ui, "start-error"), "Escape");
      expect(onClose).toHaveBeenCalledTimes(1);
      ui.unmount();
      ui = renderUi(<MissionCreate onClose={onClose} />);
      await flushAsync();
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("저장소 변경 확인");
      expect(query<HTMLButtonElement>(ui, "create-retry-start").disabled).toBe(true);
      expect(query(ui, "create-recreate-head").textContent).toBe(action);
      expect(control).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
    }
  });

  it.each([
    ["create-goal", "   "],
    ["create-repo", ""],
    ["create-team", ""],
    ["create-req-0", "x".repeat(2049)],
    ["create-cost-cap", "abc"],
  ] as const)("다시 만들기에서 %s 오류를 고치기 전에는 기존 초안을 취소하지 않는다", async (field, invalid) => {
    const client = await configuredClient();
    vi.mocked(useWorkbenchStore.getState().openMissionTab).mockReturnValue(null);
    const control = vi.spyOn(client, "missionControl").mockRejectedValueOnce(
      new RpcClientError("INVALID_STATE", "HEAD changed", false, { reason_code: "base_changed" }),
    );
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillAndSubmit(ui, "배포 확인");
      const original = client.missions[0].id;
      const input = query<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(ui, field);
      const valid = input.value;
      const recreate = query<HTMLButtonElement>(ui, "create-recreate-head");
      setValue(input, invalid);
      act(() => recreate.focus());
      click(recreate);
      await flushAsync();
      expect(control.mock.calls.map(([p]) => p.action)).toEqual(["start"]);
      expect(create).toHaveBeenCalledTimes(1);
      expect(client.missions[0]).toMatchObject({ id: original, state: "draft" });
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(query<HTMLButtonElement>(ui, "create-retry-start").disabled).toBe(true);
      expect(recreate.isConnected).toBe(true);
      expect(recreate.disabled).toBe(false);
      setValue(input, valid);
      await flushAsync(6);
      click(recreate);
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(2);
      const replacement = client.missions.find(m => m.id !== original)!;
      expect(replacement.state).toBe("running");
      expect(control.mock.calls.map(([p]) => [p.action, p.mission_id])).toEqual([
        ["start", original], ["cancel", original], ["start", replacement.id],
      ]);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["입력 수정", "생성 응답 유실"])("다시 만들기 중 %s 후 설정을 다녀와도 입력과 생성 요청을 유지한다", async stage => {
    const client = await configuredClient();
    const openTab = vi.mocked(useWorkbenchStore.getState().openMissionTab).mockReturnValue(null);
    const control = vi.spyOn(client, "missionControl").mockRejectedValueOnce(
      new RpcClientError("INVALID_STATE", "repository changed", false, { reason_code: "repository_changed" }),
    );
    const send = client.missionCreate.bind(client);
    const create = vi.spyOn(client, "missionCreate");
    openMissionCreate("/fixture");
    const ui = renderUi(<MissionCreateSidebar />);
    try {
      await fillAndSubmit(ui, "이전 목표");
      const original = client.missions[0].id;
      setValue(query(ui, "create-goal"), "새 목표");
      setValue(query(ui, "create-req-0"), "변경한 완료 조건");
      if (stage === "생성 응답 유실") {
        create.mockImplementationOnce(async params => {
          await send(params);
          throw new RpcClientError("DAEMON_UNAVAILABLE", "response lost", true);
        });
        click(query(ui, "create-recreate-head"));
        await flushAsync(60);
        expect(client.missions).toHaveLength(2);
      }
      const help = ui.container.querySelector<HTMLDetailsElement>(".mission-create-team-help")!;
      help.open = true;
      click(help.querySelector("button")!);
      expect(useWorkbenchStore.getState().page).toBe("settings");
      expect(useWorkbenchStore.getState().missionCreate).not.toBeNull();
      expect(hasUnsavedMissionInput("/fixture")).toBe(true);
      expect(openTab).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledTimes(1);
      // 설정 화면의 복귀 버튼이 사라져 초점이 비는 상황을 재현한다.
      act(() => (document.activeElement as HTMLElement)?.blur());
      act(() => useWorkbenchStore.getState().setPage("terminal"));
      await flushAsync(10);
      expect(document.activeElement).toBe(query(ui, stage === "생성 응답 유실" ? "create-error" : "start-error"));
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("새 목표");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("변경한 완료 조건");
      expect(query<HTMLButtonElement>(ui, "create-retry-start").disabled).toBe(true);
      click(query(ui, "create-recreate-head"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(stage === "생성 응답 유실" ? 3 : 2);
      if (stage === "생성 응답 유실") expect(create.mock.calls[2][0]).toEqual(create.mock.calls[1][0]);
      expect(client.missions).toHaveLength(2);
      expect(client.missions.find(m => m.id === original)?.state).toBe("cancelled");
      expect(client.missions.find(m => m.id !== original)?.state).toBe("running");
      expect(useWorkbenchStore.getState().missionCreate).toBeNull();
      expect(hasUnsavedMissionInput("/fixture")).toBe(false);
    } finally {
      ui.unmount();
      useWorkbenchStore.getState().closeMissionCreate();
      client.dispose();
    }
  });

  it.each(["목표 만료", "응답 유실 후 다시 열기", "응답 전 재연결"] as const)(
    "다시 만들기 중 %s 시 원본을 보존하고 새 초안이 확인된 뒤에만 취소한다", async scenario => {
      const client = await configuredClient();
      vi.mocked(useWorkbenchStore.getState().openMissionTab).mockReturnValue(null);
      const control = vi.spyOn(client, "missionControl").mockRejectedValueOnce(
        new RpcClientError("INVALID_STATE", "HEAD changed", false, { reason_code: "base_changed" }),
      );
      const upload = vi.spyOn(client, "artifactBegin");
      const send = client.missionCreate.bind(client);
      const create = vi.spyOn(client, "missionCreate");
      const onClose = vi.fn();
      let ui = renderUi(<MissionCreate onClose={onClose} />);
      try {
        await fillAndSubmit(ui, "배포 확인");
        const original = client.missions[0].id;
        create.mockImplementationOnce(async params => {
          if (scenario === "목표 만료") throw new RpcClientError("CONTENT_EXPIRED", "expired goal");
          const result = await send(params);
          if (scenario === "응답 유실 후 다시 열기") throw new RpcClientError("DAEMON_UNAVAILABLE", "response lost", true);
          setMissionClient(null);
          setMissionClient(client);
          return result;
        });
        const recreate = query<HTMLButtonElement>(ui, "create-recreate-head");
        dispatch(recreate, new MouseEvent("click", { bubbles: true, detail: 1 }));
        await flushAsync(60);
        // 오류가 곧바로 돌아와도 같은 더블클릭으로 원본 취소까지 진행하지 않는다.
        expect(recreate.disabled).toBe(false);
        dispatch(recreate, new MouseEvent("click", { bubbles: true, detail: 2 }));
        await flushAsync(60);
        expect(create).toHaveBeenCalledTimes(2);
        expect(control.mock.calls.map(([p]) => p.action)).toEqual(["start"]);
        expect(client.missions.find(m => m.id === original)?.state).toBe("draft");
        expect(onClose).not.toHaveBeenCalled();
        if (scenario === "응답 유실 후 다시 열기") {
          ui.unmount();
          ui = renderUi(<MissionCreate onClose={onClose} />);
          await flushAsync(8);
        }
        expect(query<HTMLButtonElement>(ui, "create-retry-start").disabled).toBe(true);
        click(query(ui, "create-recreate-head"));
        await flushAsync(60);
        expect(create).toHaveBeenCalledTimes(3);
        expect(upload).toHaveBeenCalledTimes(scenario === "목표 만료" ? 3 : 2);
        if (scenario === "목표 만료") {
          expect(create.mock.calls[2][0].request_id).not.toBe(create.mock.calls[1][0].request_id);
        } else {
          expect(create.mock.calls[2][0]).toEqual(create.mock.calls[1][0]);
        }
        expect(client.missions).toHaveLength(2);
        const replacement = client.missions.find(m => m.id !== original)!;
        expect(control.mock.calls.map(([p]) => [p.action, p.mission_id])).toEqual([
          ["start", original], ["cancel", original], ["start", replacement.id],
        ]);
        expect(replacement.state).toBe("running");
        expect(onClose).toHaveBeenCalledTimes(1);
      } finally { ui.unmount(); client.dispose(); }
    },
  );

  it("원본 취소 중 재연결되면 새 초안을 다시 만들지 않고 해당 초안의 시작만 재시도한다", async () => {
    const client = await configuredClient();
    vi.mocked(useWorkbenchStore.getState().openMissionTab).mockReturnValue(null);
    const create = vi.spyOn(client, "missionCreate");
    const control = vi.spyOn(client, "missionControl")
      .mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "HEAD changed", false, { reason_code: "base_changed" }))
      .mockImplementationOnce(async () => {
        setMissionClient(null);
        setMissionClient(client);
        throw new RpcClientError("DAEMON_UNAVAILABLE", "cancel failed", true);
      });
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillAndSubmit(ui, "배포 확인");
      const original = client.missions[0].id;
      click(query(ui, "create-recreate-head"));
      await flushAsync(60);
      expect(client.missions.filter(m => m.state === "draft")).toHaveLength(2);
      const replacement = client.missions.find(m => m.id !== original)!;
      expect(control).toHaveBeenCalledTimes(2);
      expect(onClose).not.toHaveBeenCalled();
      click(query(ui, "create-retry-start"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(2);
      expect(control.mock.calls.map(([p]) => [p.action, p.mission_id])).toEqual([
        ["start", original], ["cancel", original], ["start", replacement.id],
      ]);
      expect(client.missions.find(m => m.id === replacement.id)?.state).toBe("running");
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["저장소 확인", "검증 목록 조회", "목표 업로드", "업로드 중 재연결"] as const)(
    "다시 만들기 준비 중 %s 실패 시 기존 초안과 그룹을 유지하고 재시도할 때만 취소한다", async stage => {
      const client = await configuredClient();
      vi.mocked(useWorkbenchStore.getState().openMissionTab).mockReturnValue(null);
      const control = vi.spyOn(client, "missionControl").mockRejectedValueOnce(
        new RpcClientError("INVALID_STATE", "HEAD changed", false, { reason_code: "base_changed" }),
      );
      const create = vi.spyOn(client, "missionCreate");
      const key = "iyagi.missionGroups.v1." + loadedProjectId();
      const previous = localStorage.getItem(key);
      localStorage.setItem(key, JSON.stringify([{ id: "release", name: "Release", members: [] }]));
      const ui = renderUi(<MissionCreate initialGroupId="release" onClose={vi.fn()} />);
      try {
        await fillAndSubmit(ui, "배포 확인");
        const original = client.missions[0].id;
        const grouped = localStorage.getItem(key)!;
        expect(JSON.parse(grouped)[0].members).toEqual([original]);
        if (stage === "저장소 확인") {
          vi.spyOn(client, "repositoryInspect").mockRejectedValueOnce(
            new RpcClientError("INVALID_ARGUMENT", "not a repository", false, { reason_code: "not_a_repository" }),
          );
        } else if (stage === "검증 목록 조회") {
          vi.spyOn(client, "verificationList").mockRejectedValueOnce(new RpcClientError("INTERNAL", "list failed"));
        } else if (stage === "목표 업로드") {
          vi.spyOn(client, "artifactCommit").mockRejectedValueOnce(new RpcClientError("INTERNAL", "upload failed"));
        } else {
          const commit = client.artifactCommit.bind(client);
          vi.spyOn(client, "artifactCommit").mockImplementationOnce(async params => {
            const result = await commit(params);
            setMissionClient(null);
            setMissionClient(client);
            return result;
          });
        }
        const recreate = query<HTMLButtonElement>(ui, "create-recreate-head");
        act(() => recreate.focus());
        click(recreate);
        await flushAsync(60);
        expect(control.mock.calls.map(([p]) => p.action)).toEqual(["start"]);
        expect(create).toHaveBeenCalledTimes(1);
        expect(client.missions[0]).toMatchObject({ id: original, state: "draft" });
        expect(localStorage.getItem(key)).toBe(grouped);
        expect(query(ui, "create-recreate-head")).toBe(recreate);
        expect(recreate.disabled).toBe(false);
        expect(query<HTMLButtonElement>(ui, "create-retry-start").disabled).toBe(true);
        expect(document.activeElement).toBe(query(ui, stage === "저장소 확인" ? "create-repo" : "create-error"));
        click(recreate);
        await flushAsync(60);
        expect(create).toHaveBeenCalledTimes(2);
        const replacement = client.missions.find(m => m.id !== original)!;
        expect(control.mock.calls.map(([p]) => [p.action, p.mission_id])).toEqual([
          ["start", original], ["cancel", original], ["start", replacement.id],
        ]);
        expect(replacement.state).toBe("running");
        expect(JSON.parse(localStorage.getItem(key)!)[0].members).toContain(replacement.id);
      } finally {
        ui.unmount();
        client.dispose();
        if (previous === null) localStorage.removeItem(key);
        else localStorage.setItem(key, previous);
      }
    },
  );

  it.each([false, true])("repository_changed 후 저장소를 바꾸면 기존 초안을 취소하고 새 경로에서만 다시 시작한다 (연결 중단: %s)", async disconnect => {
    const client = await configuredClient();
    vi.mocked(useWorkbenchStore.getState().openMissionTab).mockReturnValue(null);
    const control = vi.spyOn(client, "missionControl").mockRejectedValueOnce(
      new RpcClientError("INVALID_STATE", "repository changed", false, { reason_code: "repository_changed" }),
    );
    const inspect = vi.spyOn(client, "repositoryInspect");
    const create = vi.spyOn(client, "missionCreate");
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillAndSubmit(ui, "저장소 변경 후 시작");
      const original = client.missions[0];
      expect(original.state).toBe("draft");
      expect(query<HTMLButtonElement>(ui, "create-retry-start").disabled).toBe(true);
      expect(query<HTMLInputElement>(ui, "create-repo").disabled).toBe(false);
      setValue(query<HTMLInputElement>(ui, "create-repo"), "/work/replacement");
      if (disconnect) {
        act(() => setMissionClient(null));
        click(query(ui, "create-recreate-head"));
        await flushAsync();
        expect(query(ui, "start-error").textContent).toContain(t("missions.sync.noClient"));
        expect(query<HTMLButtonElement>(ui, "create-retry-start").disabled).toBe(true);
        expect(query<HTMLInputElement>(ui, "create-repo").value).toBe("/work/replacement");
        expect(create).toHaveBeenCalledTimes(1);
        expect(control).toHaveBeenCalledTimes(1);
        act(() => setMissionClient(client));
        // 팀 목록은 연결마다 다시 읽는다 — 읽기를 마친 뒤에야 다시 만들 수 있다.
        await flushAsync();
      }
      click(query(ui, "create-recreate-head"));
      await flushAsync(60);

      expect(inspect).toHaveBeenLastCalledWith({ path: "/work/replacement" });
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1][0].repository_path).toBe("/work/replacement");
      const replacement = client.missions.find(m => m.id !== original.id)!;
      expect(replacement).toMatchObject({ repository_path: "/work/replacement", state: "running" });
      expect(client.missions.find(m => m.id === original.id)?.state).toBe("cancelled");
      expect(control.mock.calls.map(([p]) => [p.action, p.mission_id])).toEqual([
        ["start", original.id], ["cancel", original.id], ["start", replacement.id],
      ]);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
    }
  });

  it.each(["재시도", "다시 열고 재시도", "설정 이동"])("생성 중 그룹이 삭제되면 시작 실패 뒤 %s 후에도 그룹 추가 실패를 알린다", async action => {
    const client = await configuredClient();
    const key = "iyagi.missionGroups.v1." + loadedProjectId();
    const previous = localStorage.getItem(key);
    const group = { id: "checkout", name: "결제", members: ["existing"] };
    localStorage.setItem(key, JSON.stringify([group]));
    const realCreate = client.missionCreate.bind(client);
    const create = vi.spyOn(client, "missionCreate").mockImplementationOnce(async params => {
      const result = await realCreate(params);
      localStorage.setItem(key, "[]");
      window.dispatchEvent(new Event("storage"));
      return result;
    });
    const control = vi.spyOn(client, "missionControl").mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "start failed"));
    const onClose = vi.fn();
    let ui = renderUi(<MissionCreate initialGroupId={group.id} onClose={onClose} />);
    try {
      await fillAndSubmit(ui, "결제 확인 화면");
      const id = client.missions[0].id;
      expect(client.missions[0].state).toBe("draft");
      if (action === "다시 열고 재시도") {
        expect(query(ui, "create-group-warning").textContent).toBe(t("missions.groups.attachFailed"));
        ui.unmount();
        vi.mocked(useWorkbenchStore.getState().openMissionTab).mockReturnValue(null);
        ui = renderUi(<MissionCreate onClose={onClose} />);
        await flushAsync();
      }
      const warning = query(ui, "create-group-warning");
      const retry = query<HTMLButtonElement>(ui, "create-retry-start");
      expect(warning.textContent).toBe(t("missions.groups.attachFailed"));
      expect(warning.id).not.toBe("");
      expect(retry.getAttribute("aria-describedby")?.split(" ")).toContain(warning.id);
      // 다른 창에서 그룹을 복구하고 작업을 다른 그룹에 배정해도 시작 재시도는 배정을 바꾸지 않는다.
      const updated = JSON.stringify([group, { id: "other", name: "기타", members: [id] }]);
      localStorage.setItem(key, updated);
      if (action === "설정 이동") {
        click([...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.settings.manage"))!);
        await flushAsync(2);
        expect(useWorkbenchStore.getState().page).toBe("settings");
        expect(useWorkbenchStore.getState().toast).toContain(t("missions.create.draftKeptTab"));
        expect(control).toHaveBeenCalledTimes(1);
      } else {
        click(retry);
        await flushAsync(20);
        expect(client.missions[0].state).toBe("running");
        expect(control.mock.calls.map(([p]) => [p.action, p.mission_id])).toEqual([["start", id], ["start", id]]);
      }
      expect(useWorkbenchStore.getState().toast).toContain(t("missions.groups.attachFailed"));
      expect(localStorage.getItem(key)).toBe(updated);
      expect(create).toHaveBeenCalledTimes(1);
      expect(client.missions).toHaveLength(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      client.dispose();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it("create 성공/start 실패는 오류+재시도를 표시하고 재시도는 같은 mission을 시작한다", async () => {
    const client = await configuredClient();
    // 다음 start 1회만 실패한다(harness의 failNextStart와 같은 주입).
    const originalControl = client.missionControl.bind(client);
    let failedOnce = false;
    client.missionControl = async (params) => {
      if (params.action === "start" && !failedOnce) {
        failedOnce = true;
        throw new RpcClientError("INVALID_STATE", "주입된 시작 실패");
      }
      return originalControl(params);
    };
    const onClose = vi.fn();
    let handle = renderUi(<MissionCreate onClose={onClose} />);

    await fillAndSubmit(handle, "결제 리팩터링");
    await flushAsync();

    // create는 성공(1개), start는 실패 → 대화상자 유지 + 오류 + 재시도 버튼.
    expect(client.missions.length).toBe(1);
    expect(client.missions[0].state).toBe("draft");
    expect(onClose).not.toHaveBeenCalled();
    const startError = handle.container.querySelector("[data-testid='start-error']");
    const alert = startError?.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(t("missions.create.startFailedLead"));
    // 오류 원문은 문장 대신 자세히에만 둔다.
    expect(alert?.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.code.invalidState"));
    // 주 버튼이 `다시 시작`으로 바뀌어 같은 대화상자에서 새 작업이 또 생기지 않는다.
    expect(handle.container.querySelector("[data-testid='create-submit']")).toBeNull();
    const retry = handle.container.querySelector("[data-testid='create-retry-start']") as HTMLButtonElement;
    expect(retry.textContent).toBe(t("missions.create.retryStart"));

    // 사이드바를 닫았다가 다시 열어도 새 작업을 만드는 대신 같은 시작 재시도를 이어간다.
    handle.unmount();
    handle = renderUi(<MissionCreate onClose={onClose} />);
    await flushAsync();
    const restoredRetry = handle.container.querySelector("[data-testid='create-retry-start']") as HTMLButtonElement;
    expect(restoredRetry.textContent).toBe(t("missions.create.retryStart"));
    expect(document.activeElement).toBe(restoredRetry);

    client.missionControl = originalControl;
    click(restoredRetry);
    await flushAsync();

    // 재시도는 새 mission을 만들지 않는다 — 중복 없이 그대로 시작.
    expect(client.missions.length).toBe(1);
    expect(client.missions[0].state).toBe("running");
    expect(onClose).toHaveBeenCalled();
    handle.unmount();
  });

  it.each(["다시 시작", "다시 만들기"])("%s 중 설정 이동과 닫기를 막고 실패 후에는 최신 초안을 설정으로 넘긴다", async action => {
    const client = await configuredClient();
    const recreate = action === "다시 만들기";
    if (recreate) vi.mocked(useWorkbenchStore.getState().openMissionTab).mockReturnValueOnce(null);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const control = client.missionControl.bind(client);
    vi.spyOn(client, "missionControl")
      .mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "start failed", false,
        recreate ? { reason_code: "base_changed" } : undefined))
      .mockImplementation(async params => {
        await gate;
        if (params.action === "cancel") return control(params);
        throw new RpcClientError("INVALID_STATE", "start failed");
      });
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillAndSubmit(ui, "설정 이동 전 시작 결과 확인");
      const original = client.missions[0].id;
      const retry = query<HTMLButtonElement>(ui, recreate ? "create-recreate-head" : "create-retry-start");
      const help = ui.container.querySelector<HTMLDetailsElement>(".mission-create-team-help")!;
      help.open = true;
      const settings = help.querySelector("button")!;
      const close = ui.container.querySelector<HTMLButtonElement>(".mission-create-heading button")!;
      act(() => {
        retry.click();
        settings.click();
        close.click();
      });
      expect(settings.disabled).toBe(true);
      pressKey(query(ui, "mission-create"), "Escape");
      expect(onClose).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().page).toBe("terminal");
      expect(useWorkbenchStore.getState().tabs).toHaveLength(0);

      await act(async () => release());
      await flushAsync(60);
      expect(query(ui, "start-error")).not.toBeNull();
      expect(settings.disabled).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
      const drafts = client.missions.filter(mission => mission.state === "draft");
      expect(drafts).toHaveLength(1);
      expect(drafts[0].id === original).toBe(!recreate);
      click(settings);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().page).toBe("settings");
      expect(useWorkbenchStore.getState().tabs).toMatchObject([{ kind: "mission", missionId: drafts[0].id }]);
    } finally {
      release();
      ui.unmount();
      client.dispose();
    }
  });

  it("다시 시작 버튼이 비활성화되기 전에 연속으로 눌러도 시작은 한 번만 요청한다", async () => {
    const client = await configuredClient();
    const originalControl = client.missionControl.bind(client);
    let failedOnce = false;
    client.missionControl = async (params) => {
      if (params.action === "start" && !failedOnce) {
        failedOnce = true;
        throw new RpcClientError("INVALID_STATE", "주입된 시작 실패");
      }
      return originalControl(params);
    };
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    try {
      await fillAndSubmit(ui, "느린 시작 재시도");
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const control = vi.fn(async (params: MissionControlParams) => {
        if (params.action === "start") await pending;
        return originalControl(params);
      });
      client.missionControl = control;
      const retry = query<HTMLButtonElement>(ui, "create-retry-start");

      act(() => { retry.click(); retry.click(); retry.click(); });
      expect(retry.disabled).toBe(true);
      expect(control).toHaveBeenCalledTimes(1);

      await act(async () => release());
      await flushAsync(20);
      expect(client.missions).toHaveLength(1);
      expect(client.missions[0].state).toBe("running");
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
    }
  });

  it("제출 중에는 버튼이 비활성된다", async () => {
    const client = await configuredClient();
    let releaseSubmit: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    const originalControl = client.missionControl.bind(client);
    client.missionControl = async (params) => {
      if (params.action === "start") await gate;
      return originalControl(params);
    };
    const handle = renderUi(<MissionCreate onClose={() => undefined} />);
    await fillRequired(handle);
    const goalInput = handle.container.querySelector("[data-testid='create-goal']") as HTMLTextAreaElement;
    setValue(goalInput, "느린 시작");
    const submit = handle.container.querySelector("[data-testid='create-submit']") as HTMLButtonElement;
    click(submit);
    await flushAsync();
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toContain("만드는 중");
    void releaseSubmit?.();
    await flushAsync();
    expect(submit.disabled).toBe(false);
    handle.unmount();
  });
});

describe("MissionCreate 작성 초안 복원", () => {
  it.each(["팀 관제", "통합 관제"])("%s에서 실패 미션의 목표·팀·정책·완료 조건을 유지하고 중복 제출해도 새 미션만 한 번 시작한다", async source => {
    const client = await configuredClient();
    const team = await saveTeam(client, "이전 팀");
    const { repository_id } = await client.repositoryInspect({ path: "/fixture" });
    const checks = [newRequestId(), newRequestId()];
    const allowed = [...checks, newRequestId()];
    for (const id of allowed) {
      await client.verificationSave({
        request_id: newRequestId(), expected_revision: "0",
        command: { id, revision: "0", repository_id, title: id, program: "fixture", argv: [],
          cwd_relative: "", timeout_ms: 300000, env_profile_ref: null, allowed_network: false },
      });
    }
    const goal = "배포 절차 검토";
    const failed = fakeMission({
      state: "failed", failure_code: "MODEL_UNAVAILABLE", repository_path: "/fixture", repository_id, goal_ref: await uploadMockText(client, goal),
      role_bindings: team.role_bindings,
      policy: { ...team.policy, allowed_verification_ids: allowed, max_parallel_runs: 1, max_attempts_per_task: 3,
        max_cost_usd_micros: "1000001", run_time_limit_ms: "930000", allow_automatic_plan_apply: false, allow_network: true },
      requirements: [{ id: newRequestId(), text: "검증 통과", verification_ids: checks, human_check: true }],
    });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [failed], next_cursor: null });
    const snapshot = client.missionSnapshot.bind(client);
    vi.spyOn(client, "missionSnapshot").mockImplementation(params => params.mission_id === failed.id
      ? Promise.resolve({
          mission_id: failed.id, revision: failed.revision, at_seq: failed.revision, snapshot_id: "failed",
          expires_at: failed.created_at, next_cursor: null, entities: [{ kind: "mission" as const, value: failed }],
        })
      : snapshot(params));
    const create = vi.spyOn(client, "missionCreate");
    const control = vi.spyOn(client, "missionControl");
    const stop = startMissionSync(client);
    const protocol = useWorkbenchStore.getState().missionProtocol;
    useWorkbenchStore.setState({ missionProtocol: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    try {
      await flushAsync(6);
      if (source === "통합 관제") {
        click(ui.container.querySelector(`[data-space-id="${failed.id}"]`));
        await flushAsync();
        click(query(ui, "fleet-continue-mission"));
        await flushAsync(8);
        expect(useWorkbenchStore.getState().tabs.some(tab => tab.kind === "mission")).toBe(false);
        ui.rerender(<MissionCreateSidebar />);
      } else {
        click(ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${failed.id}"]`)!);
        const store = useWorkbenchStore.getState();
        const tab = store.tabs.find(item => item.id === store.activeTabId);
        if (tab?.kind !== "mission") throw new Error("mission tab missing");
        expect(tab.missionId).toBe(failed.id);
        ui.rerender(<><MissionPage missionId={tab.missionId} /><MissionCreateSidebar /></>);
        await flushAsync(6);
        click([...ui.container.querySelectorAll(".orchestration-summary button")].find(
          button => button.textContent === t("missions.outcome.sameGoal"),
        )!);
      }
      await flushAsync(6);
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe(goal);
      expect(query<HTMLSelectElement>(ui, "create-team").selectedOptions[0].textContent).toContain(t("missions.create.retryTeam"));
      expect(query(ui, "create-team-preview").closest("details:not([open]), [hidden]")).toBeNull();
      expect(query(ui, "toggle-team-picker").textContent).toBe(t("missions.create.replaceFailedModel"));
      const minutes = query<HTMLInputElement>(ui, "create-time-limit");
      blur(minutes);
      expect(minutes.value).toBe("15.5");
      expect(create).not.toHaveBeenCalled();
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      act(() => { submit.click(); submit.click(); });
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      const params = create.mock.calls[0][0];
      expect(params.role_bindings).toEqual(failed.role_bindings);
      // 원본 정책에 full_access가 없으면 재시도가 위임을 승격하지 않고 false를 명시한다.
      expect(params.policy).toEqual({ ...failed.policy, full_access: false });
      expect(params.requirements).toEqual([{ ...failed.requirements[0], id: expect.any(String) }]);
      expect(params.requirements[0].id).not.toBe(failed.requirements[0].id);
      const id = client.missions[0].id;
      expect(id).not.toBe(failed.id);
      ui.rerender(<MissionPage missionId={id} />);
      await flushAsync(10);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: id, action: "start" }));
    } finally {
      stop();
      ui.unmount();
      useWorkbenchStore.setState({ missionProtocol: protocol });
      useWorkbenchStore.getState().closeMissionCreate();
      client.dispose();
    }
  });

  it.each([1, 2])("재시도에서 일부 검증 명령이 사라지면 남은 %i개만 원래 순서대로 선택해 제출한다", async count => {
    const client = await configuredClient();
    const team = (await client.templateList({ repository_id: null })).templates[0];
    const { repository_id } = await client.repositoryInspect({ path: "/fixture" });
    const retained = [newRequestId(), newRequestId()].slice(0, count);
    const original = [retained[0], newRequestId(), ...retained.slice(1)];
    const titles = ["Lint", "Test"].slice(0, count);
    const commands = retained.map((id, index) => ({
      id, revision: "1", repository_id, title: titles[index], program: "fixture", argv: [],
      cwd_relative: "", timeout_ms: 300000, env_profile_ref: null, allowed_network: false,
    }));
    vi.spyOn(client, "verificationList").mockResolvedValue({ commands: commands.reverse() });
    const failed = fakeMission({
      state: "failed", repository_path: "/fixture", repository_id, role_bindings: team.role_bindings,
      policy: { ...team.policy, allowed_verification_ids: original },
      requirements: [{ id: newRequestId(), text: "검증 통과", verification_ids: original, human_check: false }],
    });
    seedStore({ missions: [failed] });
    const upload = vi.spyOn(client, "artifactBegin");
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" initialGoal="문서 검토"
      sameGoalOf={failed.id} onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const submit = query(ui, "create-submit");
      click(submit);
      await flushAsync(30);
      expect(upload).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      const select = query<HTMLSelectElement>(ui, "create-req-verification-0");
      expect(select.value).toBe(original.join(","));
      expect(select.getAttribute("aria-invalid")).toBe("true");
      const options = [...select.options].filter(option => option.value === retained.join(","));
      expect(options).toHaveLength(1);
      expect(options[0].textContent).toBe(t("missions.create.keepAvailableChecks", { titles: titles.join(" · ") }));
      setValue(select, options[0].value);
      expect(select.hasAttribute("aria-invalid")).toBe(false);
      expect(create).not.toHaveBeenCalled();
      click(submit);
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      const params = create.mock.calls[0][0];
      expect(params.requirements[0]).toMatchObject({ verification_ids: retained, human_check: false });
      expect(params.policy.allowed_verification_ids).toEqual(retained);
      expect(failed.requirements[0].verification_ids).toEqual(original);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each([false, true])("실패 미션 재시도 시 검증 미지원이면 명령을 직접 해제할 때까지 제출을 막는다 (최초 지원 %s)", async initiallySupported => {
    const client = await configuredClient();
    const team = (await client.templateList({ repository_id: null })).templates[0];
    const repo = await client.repositoryInspect({ path: "/fixture" });
    const id = newRequestId();
    await client.verificationSave({
      request_id: newRequestId(), expected_revision: "0",
      command: { id, revision: "0", repository_id: repo.repository_id, title: "검사", program: "fixture",
        argv: [], cwd_relative: "", timeout_ms: 300000, env_profile_ref: null, allowed_network: false },
    });
    const failed = fakeMission({
      state: "failed", repository_path: "/fixture", repository_id: repo.repository_id,
      role_bindings: team.role_bindings, policy: { ...team.policy, allowed_verification_ids: [id] },
      requirements: [{ id: newRequestId(), text: "검증 통과", verification_ids: [id], human_check: false }],
    });
    seedStore({ missions: [failed] });
    const inspect = vi.spyOn(client, "repositoryInspect").mockResolvedValue({ ...repo, verification_supported: initiallySupported });
    const create = vi.spyOn(client, "missionCreate");
    const upload = vi.spyOn(client, "artifactBegin");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" initialGoal="문서 검토"
      sameGoalOf={failed.id} onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      inspect.mockResolvedValue({ ...repo, verification_supported: false });
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      click(submit);
      await flushAsync(30);
      expect(upload).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(query<HTMLDetailsElement>(ui, "create-requirements").open).toBe(true);
      const command = query<HTMLSelectElement>(ui, "create-req-verification-0");
      const human = query<HTMLInputElement>(ui, "create-req-human-0");
      expect(command.value).toBe(id);
      expect(command.getAttribute("aria-invalid")).toBe("true");
      expect(command.disabled).toBe(false);
      expect(query(ui, "create-exclude-unavailable-checks")).toBeNull();
      expect(human.checked).toBe(false);
      const text = query<HTMLInputElement>(ui, "create-req-0");
      setValue(text, "   ");
      click(submit);
      await flushAsync(30);
      expect(upload).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(command.value).toBe(id);
      setValue(text, "검증 통과");
      setValue(command, "");
      expect(human.checked).toBe(true);
      act(() => { submit.click(); submit.click(); });
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].policy).toEqual({
        ...failed.policy, allowed_verification_ids: [], full_access: false,
      });
      expect(create.mock.calls[0][0].requirements).toEqual([
        expect.objectContaining({ text: "검증 통과", verification_ids: [], human_check: true }),
      ]);
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it.each(["제출", "저장소 재확인"])("재시도 정책에서 제외한 검증 명령의 변경과 복구를 반영한다 (%s)", async mode => {
    const client = await configuredClient();
    const team = (await client.templateList({ repository_id: null })).templates[0];
    const { repository_id } = await client.repositoryInspect({ path: "/fixture" });
    const first = newRequestId();
    const second = newRequestId();
    const command = { id: first, revision: "1", repository_id, title: "검사", program: "fixture", argv: [],
      cwd_relative: "", timeout_ms: 300000, env_profile_ref: null, allowed_network: false };
    const list = vi.spyOn(client, "verificationList").mockResolvedValue({ commands: [command] });
    const failed = fakeMission({
      state: "failed", repository_path: "/fixture", repository_id, role_bindings: team.role_bindings,
      policy: { ...team.policy, allowed_verification_ids: [first, second] },
      requirements: [{ id: newRequestId(), text: "문서 확인", verification_ids: [], human_check: true }],
    });
    seedStore({ missions: [failed] });
    const upload = vi.spyOn(client, "artifactBegin");
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" initialGoal="문서 검토"
      sameGoalOf={failed.id} onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      click(query(ui, "create-submit"));
      await flushAsync(30);
      expect(query(ui, "mission-error-message").textContent).toBe(t("missions.create.policyChecksUnavailable"));
      expect(upload).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      const exclude = () => query<HTMLInputElement>(ui, "create-exclude-unavailable-checks");
      expect(exclude().checked).toBe(false);
      click(exclude());
      expect(create).not.toHaveBeenCalled();
      const inspect = query(ui, "create-location").querySelector("button")!;
      if (mode === "저장소 재확인") {
        click(inspect);
        await flushAsync();
        expect(exclude().checked).toBe(true);
      }
      list.mockResolvedValue({ commands: [{ ...command, id: second }] });
      if (mode === "저장소 재확인") {
        click(inspect);
        await flushAsync();
        expect(exclude().checked).toBe(false);
      }
      click(query(ui, "create-submit"));
      await flushAsync(30);
      expect(exclude().checked).toBe(false);
      expect(upload).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      if (mode === "저장소 재확인") {
        expect(query(ui, "mission-error-message").textContent).toBe(t("missions.create.policyChecksUnavailable"));
        list.mockResolvedValue({ commands: [command, { ...command, id: second }] });
        click(inspect);
        await flushAsync();
        expect(exclude()).toBeNull();
        expect(query(ui, "mission-error-message")).toBeNull();
        expect(create).not.toHaveBeenCalled();
      } else {
        click(exclude());
      }
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0][0].policy.allowed_verification_ids).toEqual(mode === "저장소 재확인" ? [first, second] : [second]);
      expect(failed.policy.allowed_verification_ids).toEqual([first, second]);
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it.each([false, true])("재시도에서 복원한 실행 위임과 네트워크 권한은 원래 경로에서만 유지한다 (경로 편집 %s)", async edit => {
    const client = await configuredClient();
    const team = (await client.templateList({ repository_id: null })).templates[0];
    const { repository_id } = await client.repositoryInspect({ path: "/fixture" });
    const failed = fakeMission({
      state: "failed", repository_path: "/fixture", repository_id, role_bindings: team.role_bindings,
      policy: { ...team.policy, full_access: true, allow_automatic_plan_apply: true, allow_network: true },
      requirements: [{ id: newRequestId(), text: "문서 확인", verification_ids: [], human_check: true }],
    });
    seedStore({ missions: [failed] });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" initialGoal="문서 검토"
      sameGoalOf={failed.id} onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      expect(query<HTMLInputElement>(ui, "create-plan-full").checked).toBe(true);
      if (edit) setValue(query(ui, "create-repo"), "/replacement");
      expect(query<HTMLInputElement>(ui, "create-plan-confirm").checked).toBe(edit);
      expect(ui.container.textContent?.includes(t("missions.create.repoAccessReset"))).toBe(edit);
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0][0]).toMatchObject({
        repository_path: edit ? "/replacement" : "/fixture",
        policy: { full_access: !edit, allow_automatic_plan_apply: !edit, allow_network: !edit },
      });
    } finally { ui.unmount(); client.dispose(); }
  });

  it("하위 폴더로 열면 접힌 요약에는 실제 작업 저장소를 보이고 입력 경로를 보존한다", async () => {
    const client = await configuredClient();
    const root = await client.repositoryInspect({ path: "/fixture" });
    vi.spyOn(client, "repositoryInspect").mockResolvedValue(root);
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture/src" onClose={vi.fn()} />);
    try {
      await flushAsync();
      const section = query<HTMLDetailsElement>(ui, "create-location");
      expect(section.open).toBe(false);
      expect(section.querySelector("summary")?.textContent).toContain(t("missions.create.gitRoot"));
      expect(section.querySelector("summary bdi")?.textContent).toBe("/fixture");
      expect(query<HTMLInputElement>(ui, "create-repo").value).toBe("/fixture/src");
    } finally { ui.unmount(); client.dispose(); }
  });

  it("접힌 저장소에 폴더를 놓고 되돌리면 늦은 확인 결과와 이전 실행 권한은 복원하지 않는다", async () => {
    const client = await configuredClient();
    const read = client.repositoryInspect.bind(client);
    const inspect = vi.spyOn(client, "repositoryInspect");
    const create = vi.spyOn(client, "missionCreate");
    const host = window as unknown as Record<string, unknown>;
    host.__TAURI_INTERNALS__ = {};
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" sameGoalOf="previous"
      initialGoal="결제 내역 확인" onClose={vi.fn()} />);
    try {
      await flushAsync(10);
      const section = query<HTMLDetailsElement>(ui, "create-location");
      const summary = section.querySelector("summary")!;
      const path = query<HTMLInputElement>(ui, "create-repo");
      expect(section.open).toBe(false);
      click(query(ui, "create-plan-full"));
      inspect.mockClear();
      expect(routeFolderDrop(summary)).toBe(true);
      expect(section.hasAttribute("data-drag-over")).toBe(true);
      expect(routeFolderDrop(query(ui, "create-goal"))).toBe(false);
      expect(section.hasAttribute("data-drag-over")).toBe(false);
      let release!: () => void;
      inspect.mockImplementationOnce(async params => {
        await new Promise<void>(resolve => { release = resolve; });
        return read(params);
      });
      const folder = "/work/사용자 앱";
      act(() => { routeFolderDrop(summary, [folder]); });
      expect(section.open).toBe(true);
      expect(document.activeElement).toBe(path);
      expect(path.value).toBe(folder);
      expect(query<HTMLInputElement>(ui, "create-plan-confirm").checked).toBe(true);
      click(query(ui, "create-restore-folder"));
      await flushAsync(8);
      await act(async () => release());
      await flushAsync(8);
      expect(path.value).toBe("/fixture");
      expect(inspect.mock.calls.map(([params]) => params.path)).toEqual([folder, "/fixture"]);
      expect(query(ui, "create-repo-status").textContent).toContain("/fixture");
      expect(query(ui, "create-repo-error")).toBeNull();
      expect(query<HTMLInputElement>(ui, "create-plan-confirm").checked).toBe(true);
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("결제 내역 확인");
      expect(create).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      delete host.__TAURI_INTERNALS__;
      client.dispose();
    }
  });

  it("여러 경로나 제어 문자가 있는 드롭은 무시하고 저장소 안내에서 입력란으로 이동한다", async () => {
    const client = await configuredClient();
    const inspect = vi.spyOn(client, "repositoryInspect");
    const host = window as unknown as Record<string, unknown>;
    host.__TAURI_INTERNALS__ = {};
    const ui = renderUi(<MissionCreate initialGoal="결제 점검" onClose={vi.fn()} />);
    try {
      await flushAsync(10);
      const section = query<HTMLDetailsElement>(ui, "create-location");
      const path = query<HTMLInputElement>(ui, "create-repo");
      act(() => { section.open = false; });
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      expect(submit.textContent).toBe(t("missions.create.chooseFolder"));
      click(submit);
      expect(section.open).toBe(true);
      expect(document.activeElement).toBe(path);
      for (const paths of [["/one", "/two"], ["/work/tab\tname"]]) {
        act(() => { routeFolderDrop(path, paths); });
        expect(section.textContent).toContain(t("missions.create.dropOneFolder"));
        expect(path.value).toBe("");
      }
      expect(inspect).not.toHaveBeenCalled();
      inspect.mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "not a repository", false, { reason_code: "not_a_repository" }));
      act(() => { routeFolderDrop(path, ["/not-a-repo"]); });
      await flushAsync(8);
      expect(section.textContent).not.toContain(t("missions.create.dropOneFolder"));
      expect(query(ui, "create-fix-blocker").textContent).toBe(t("missions.create.fixFolder"));
      act(() => { routeFolderDrop(path, ["/fixture"]); });
      await flushAsync(8);
      expect(query(ui, "create-fix-blocker")).toBeNull();
      expect(query(ui, "create-repo-error")).toBeNull();
      expect(path.value).toBe("/fixture");
    } finally {
      ui.unmount();
      delete host.__TAURI_INTERNALS__;
      client.dispose();
    }
  });

  it("최근 폴더는 중복과 보관 작업을 빼고 선택 즉시 새 경로만 확인하며 재시도 권한을 초기화한다", async () => {
    const client = await configuredClient();
    const inspect = vi.spyOn(client, "repositoryInspect");
    const create = vi.spyOn(client, "missionCreate");
    const items = [
      fakeMission({ repository_path: "/api", updated_at: "2026-10-01T10:00:00Z" }),
      fakeMission({ repository_path: "/web", updated_at: "2026-10-02T10:00:00Z" }),
      fakeMission({ repository_path: "/api", updated_at: "2026-10-03T10:00:00Z" }),
      fakeMission({ repository_path: "/archive", archived_at: "2026-10-04T10:00:00Z" }),
    ];
    useMissionStore.setState({ missions: Object.fromEntries(items.map(item => [item.id, item])) });
    const ui = renderUi(<MissionCreate sameGoalOf="previous" initialGoal="문서 검토" onClose={vi.fn()} />);
    try {
      await flushAsync();
      const path = query<HTMLInputElement>(ui, "create-repo");
      setValue(path, "/first");
      click(query(ui, "create-plan-full"));
      const folders = query<HTMLSelectElement>(ui, "create-recent-folder");
      expect([...folders.options].map(option => option.value)).toEqual(["", "/api", "/web"]);
      setValue(folders, "/api");
      expect(path.value).toBe("/api");
      expect(document.activeElement).toBe(path);
      expect(query<HTMLInputElement>(ui, "create-plan-confirm").checked).toBe(true);
      blur(path);
      await flushAsync();
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(inspect).toHaveBeenCalledWith({ path: "/api" });
      click(query(ui, "create-restore-folder"));
      await flushAsync();
      expect(path.value).toBe("/first");
      expect(inspect).toHaveBeenLastCalledWith({ path: "/first" });
      expect(query(ui, "create-restore-folder")).toBeNull();
      expect(create).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  });

  it("복구 중 다시 경로를 바꾸면 새로 허용한 권한과 변경 파일 포함을 다시 확인한다", async () => {
    const client = await configuredClient();
    const inspect = client.repositoryInspect.bind(client);
    vi.spyOn(client, "repositoryInspect").mockImplementation(async params => ({
      ...await inspect(params), clean: false, dirty_paths: ["notes.txt"],
    }));
    const create = vi.spyOn(client, "missionCreate");
    const upload = vi.spyOn(client, "artifactBegin");
    const ui = renderUi(<MissionCreate sameGoalOf="previous" initialGoal="문서 검토" onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const path = query<HTMLInputElement>(ui, "create-repo");
      blur(path);
      await flushAsync();
      const include = () => query<HTMLInputElement>(ui, "create-include-uncommitted");
      expect(include().checked).toBe(false);
      click(include());
      click(query(ui, "create-plan-full"));
      const network = [...ui.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
        .find(input => input.closest("label")?.textContent?.includes(t("missions.create.network")))!;
      click(network);
      expect(network.checked).toBe(true);
      setValue(path, "/replacement");
      expect(network.checked).toBe(false);
      expect(query<HTMLInputElement>(ui, "create-plan-confirm").checked).toBe(true);
      click(query(ui, "create-submit"));
      await flushAsync(20);
      expect(include().checked).toBe(false);
      expect(upload).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(query(ui, "create-error").textContent).toContain(t("missions.create.repoDirty"));
      click(include());
      expect(query(ui, "create-error")).toBeNull();
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0][0]).toMatchObject({
        repository_path: "/replacement", include_uncommitted: true,
        policy: { full_access: false, allow_automatic_plan_apply: false, allow_network: false },
      });
    } finally { ui.unmount(); client.dispose(); }
  });

  it("저장소를 다시 선택하는 복구는 목표를 유지하고 계획 승인과 명령 검토를 자동 위임하지 않는다", async () => {
    const client = await configuredClient();
    const goal = "배포 절차 검토";
    const mission = fakeMission({
      state: "failed", repository_path: "/missing", goal_ref: await uploadMockText(client, goal),
    });
    seedStore({ missions: [mission] });
    const create = vi.spyOn(client, "missionCreate");
    await openNewMissionFrom(mission, "choose-repository");
    const ui = renderUi(<MissionCreateSidebar />);
    try {
      await flushAsync(6);
      expect(query<HTMLInputElement>(ui, "create-repo").value).toBe("");
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe(goal);
      expect(query<HTMLInputElement>(ui, "create-plan-confirm").checked).toBe(true);
      await fillRequired(ui);
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0][0].policy).toMatchObject({
        full_access: false, allow_automatic_plan_apply: false, allow_network: false,
      });
    } finally {
      ui.unmount();
      useWorkbenchStore.getState().closeMissionCreate();
      client.dispose();
    }
  });

  it.each(["복원", "직접 입력", "입력 후 삭제"])("저장소 재선택 중 목표만 다시 읽고 늦은 응답으로 편집을 덮어쓰지 않는다 · %s", async mode => {
    const client = await configuredClient();
    const goal = "배포 절차 검토";
    const mission = fakeMission({ state: "failed", goal_ref: await uploadMockText(client, goal) });
    seedStore({ missions: [mission] });
    const originalRead = client.artifactRead.bind(client);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const read = vi.spyOn(client, "artifactRead")
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockImplementationOnce(async params => { await pending; return originalRead(params); });
    const create = vi.spyOn(client, "missionCreate");
    await openNewMissionFrom(mission, "choose-repository");
    const ui = renderUi(<MissionCreateSidebar />);
    try {
      await flushAsync(6);
      const field = query<HTMLTextAreaElement>(ui, "create-goal");
      const repo = query<HTMLInputElement>(ui, "create-repo");
      setValue(repo, "/fixture");
      const reload = query<HTMLButtonElement>(ui, "create-reload-goal");
      reload.focus();
      click(reload);
      expect(reload.getAttribute("aria-disabled")).toBe("true");
      click(reload);
      if (mode !== "복원") setValue(field, "직접 작성한 목표");
      if (mode === "입력 후 삭제") setValue(field, "");
      await act(async () => finish());
      await flushAsync(8);
      expect(read).toHaveBeenCalledTimes(2);
      expect(field.value).toBe(mode === "복원" ? goal : mode === "직접 입력" ? "직접 작성한 목표" : "");
      expect(repo.value).toBe("/fixture");
      if (mode === "복원") {
        expect(document.activeElement).toBe(field);
        setValue(field, "");
      }
      expect(ui.container.textContent).not.toContain(t("missions.create.sameGoalUnavailable"));
      expect(ui.container.textContent).not.toContain(t("missions.agentView.goalLoading"));
      expect(field.hasAttribute("aria-describedby")).toBe(false);
      expect(create).not.toHaveBeenCalled();
    } finally {
      finish();
      ui.unmount();
      useWorkbenchStore.getState().closeMissionCreate();
      client.dispose();
    }
  });

  it("빈 목표 제출 후 재조회가 실패해도 입력 오류와 조회 상태를 구분하고 복원하면 둘 다 지운다", async () => {
    const client = await configuredClient();
    const goal = "릴리스 문서 검토";
    const mission = fakeMission({ goal_ref: await uploadMockText(client, goal) });
    seedStore({ missions: [mission] });
    const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("unavailable"));
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate sameGoalOf={mission.id} initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    try {
      await flushAsync(6);
      const field = query<HTMLTextAreaElement>(ui, "create-goal");
      const reload = query<HTMLButtonElement>(ui, "create-reload-goal");
      const descriptions = () => field.getAttribute("aria-describedby")?.split(" ")
        .map(id => document.getElementById(id)?.textContent);
      pressKey(field, "Enter", { ctrlKey: true });
      click(reload);
      expect(descriptions()).toEqual([
        expect.stringContaining(t("missions.create.goalEmpty")), t("missions.agentView.goalLoading"),
      ]);
      await flushAsync(6);
      const failure = t("missions.create.sameGoalUnavailable");
      expect(descriptions()).toEqual([expect.stringContaining(t("missions.create.goalEmpty")), failure]);
      expect(document.getElementById(reload.getAttribute("aria-describedby")!)?.textContent).toBe(failure);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      click(reload);
      await flushAsync(8);
      expect(read).toHaveBeenCalledTimes(2);
      expect(field.value).toBe(goal);
      expect(field.hasAttribute("aria-invalid")).toBe(false);
      expect(field.hasAttribute("aria-describedby")).toBe(false);
      expect(ui.container.textContent).not.toContain(failure);
      expect(create).not.toHaveBeenCalled();
    } finally { ui.unmount(); client.dispose(); }
  });

  it("실패 미션의 원래 목표 조회가 실패하면 저장소를 유지하고 직접 입력할 때까지 안내한다", async () => {
    const client = await configuredClient();
    const mission = fakeMission({ state: "failed", repository_path: "/fixture" });
    const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("unavailable"));
    await openNewMissionFrom(mission, "same-goal");
    const ui = renderUi(<MissionCreateSidebar />);
    try {
      await flushAsync(6);
      expect(read).toHaveBeenCalledOnce();
      expect(query<HTMLInputElement>(ui, "create-repo").value).toBe(mission.repository_path);
      expect(query<HTMLInputElement>(ui, "create-plan-confirm").checked).toBe(true);
      const field = query<HTMLTextAreaElement>(ui, "create-goal");
      expect(field.value).toBe("");
      const hint = t("missions.create.sameGoalUnavailable");
      expect(document.getElementById(field.getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      setValue(field, "배포 검사 다시 진행");
      expect(ui.container.textContent).not.toContain(hint);
      expect(field.hasAttribute("aria-describedby")).toBe(false);
    } finally {
      ui.unmount();
      useWorkbenchStore.getState().closeMissionCreate();
    }
  });

  it.each(["미입력", "직접 입력", "입력 후 삭제", "복원 후 수정"])(
    "목표 조회 실패 후 저장소 재선택을 다시 열면 같은 초안을 이어 쓴다 · %s", async mode => {
      const client = await configuredClient();
      const goal = "원본 목표";
      const mission = fakeMission({ state: "failed", goal_ref: await uploadMockText(client, goal) });
      seedStore({ missions: [mission] });
      const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("unavailable"));
      await openNewMissionFrom(mission, "choose-repository");
      const ui = renderUi(<MissionCreateSidebar />);
      const field = () => query<HTMLTextAreaElement>(ui, "create-goal");
      try {
        await flushAsync(6);
        expect(field().value).toBe("");
        setValue(query(ui, "create-repo"), "/fixture");
        if (mode === "복원 후 수정") {
          click(query(ui, "create-reload-goal"));
          await flushAsync(8);
          expect(field().value).toBe(goal);
        }
        if (mode !== "미입력") setValue(field(), "수정한 목표");
        if (mode === "입력 후 삭제") setValue(field(), "");
        act(() => useWorkbenchStore.getState().closeMissionCreate());
        await act(async () => { await openNewMissionFrom(mission, "choose-repository"); });
        await flushAsync(6);
        expect(useWorkbenchStore.getState().missionCreate?.goal).toBe(goal);
        expect(query<HTMLInputElement>(ui, "create-repo").value).toBe("/fixture");
        expect(field().value).toBe(mode === "미입력" ? goal : mode === "입력 후 삭제" ? "" : "수정한 목표");
        if (mode === "입력 후 삭제") {
          const reads = read.mock.calls.length;
          expect(ui.container.textContent).not.toContain(t("missions.create.sameGoalUnavailable"));
          click(query(ui, "create-reload-goal"));
          expect(field().value).toBe(goal);
          expect(document.activeElement).toBe(field());
          expect(read).toHaveBeenCalledTimes(reads);
          expect(query<HTMLInputElement>(ui, "create-repo").value).toBe("/fixture");
        }
      } finally {
        ui.unmount();
        useWorkbenchStore.getState().closeMissionCreate();
        client.dispose();
      }
    },
  );

  it("긴 원본 목표를 편집할 때 초안 키를 다시 직렬화하지 않고 수정본을 복원한다", async () => {
    await configuredClient();
    const original = "check\n".repeat(Math.floor((MISSION_TEXT_MAX_BYTES - 32) / 6));
    const open = () => renderUi(<MissionCreate onClose={() => undefined} initialGoal={original} sameGoalOf="previous" />);
    const ui = open();
    await flushAsync(6);
    const field = query<HTMLTextAreaElement>(ui, "create-goal");
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      setValue(field, original + "수");
      setValue(field, original + "수정");
      expect(stringify.mock.calls.some(([value]) => Array.isArray(value) && value.includes(original))).toBe(false);
    } finally {
      stringify.mockRestore();
      ui.unmount();
    }
    const reopened = open();
    try {
      expect(query<HTMLTextAreaElement>(reopened, "create-goal").value).toBe(original + "수정");
    } finally { reopened.unmount(); }
  });

  it("패널을 닫았다가 다시 열어도 목표·완료 조건·실행 설정을 유지한다", async () => {
    await configuredClient();
    let ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await fillRequired(ui);
    setValue(query(ui, "create-goal"), "검색 정렬을 개선해 주세요");
    click(query(ui, "create-plan-confirm"));
    click(query(ui, "create-run-settings").querySelector("summary")!);
    setValue(query(ui, "create-parallel"), "2");
    setValue(query(ui, "create-cost-cap"), "3.25");
    ui.unmount();

    ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync();
    expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("검색 정렬을 개선해 주세요");
    expect(query<HTMLInputElement>(ui, "create-plan-confirm").checked).toBe(true);
    expect(query(ui, "create-requirements").querySelector("summary")?.textContent).toContain("1개");
    expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("Required outcome");
    expect(query<HTMLInputElement>(ui, "create-parallel").value).toBe("2");
    expect(query<HTMLInputElement>(ui, "create-cost-cap").value).toBe("3.25");
    ui.unmount();
  });

  it("생성을 마치고 작업 탭으로 넘긴 초안은 다시 열 때 복원하지 않는다", async () => {
    const client = await configuredClient();
    let ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await fillAndSubmit(ui, "완료한 생성의 초안");
    expect(client.missions).toHaveLength(1);
    ui.unmount();

    ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync();
    expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("");
    expect(ui.container.querySelector("[data-testid=create-retry-start]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=create-submit]")).not.toBeNull();
    ui.unmount();
  });
});

describe("MissionCreate 저장소 확인", () => {
  it.each([
    ["재확인", "not_a_repository", "INVALID_ARGUMENT"],
    ["제출", "not_a_repository", "INVALID_ARGUMENT"],
    ["재확인", "repository_changed", "INVALID_STATE"],
    ["제출", "repository_changed", "INVALID_STATE"],
  ] as const)("%s 시 %s이면 이전 저장소 표시를 지우고 다시 확인할 수 있다", async (action, reason, code) => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const path = query<HTMLInputElement>(ui, "create-repo");
      setValue(query(ui, "create-goal"), "저장소 확인");
      pressKey(path, "Enter");
      await flushAsync(6);
      expect(query(ui, "create-repo-status").textContent).toContain("/fixture");
      vi.spyOn(client, "repositoryInspect").mockRejectedValueOnce(
        new RpcClientError(code, reason, false, { reason_code: reason }),
      );
      if (action === "제출") click(query(ui, "create-submit"));
      else pressKey(path, "Enter");
      await flushAsync(6);
      expect(path.getAttribute("aria-invalid")).toBe("true");
      expect(create).not.toHaveBeenCalled();
      const notice = document.getElementById(path.getAttribute("aria-describedby")!);
      expect(notice?.textContent).toContain(t(reason === "repository_changed"
        ? "missions.error.reason.repositoryChanged" : "missions.error.reason.notRepository"));
      expect(query(ui, "create-repo-status")).toBeNull();
      expect(path.value).toBe("/fixture");
      pressKey(path, "Enter");
      await flushAsync(6);
      expect(path.hasAttribute("aria-invalid")).toBe(false);
      expect(notice?.isConnected).toBe(false);
      expect(query(ui, "create-repo-status").textContent).toContain("/fixture");
    } finally { ui.unmount(); }
  });

  it("자동 확인과 직접 입력에서 폴더 이름 끝의 공백을 보존한다", async () => {
    const client = await configuredClient();
    const inspect = vi.spyOn(client, "repositoryInspect");
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath={"/work/selected\n"} />);
    await flushAsync(6);
    expect(inspect).toHaveBeenLastCalledWith({ path: "/work/selected\n" });

    const input = query<HTMLInputElement>(ui, "create-repo");
    setValue(input, "/work/another ");
    blur(input);
    await flushAsync(6);
    expect(inspect).toHaveBeenLastCalledWith({ path: "/work/another " });
    ui.unmount();
  });

  it("연 자리의 저장소 경로를 채우고 곧바로 확인한다", async () => {
    const client = await configuredClient();
    const inspect = vi.spyOn(client, "repositoryInspect");
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/app" />);
    await flushAsync(6);
    expect(query<HTMLInputElement>(ui, "create-repo").value).toBe("/work/app");
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledWith({ path: "/work/app" });
    expect(query<HTMLElement>(ui, "create-repo-status").textContent).toContain("/work/app");
    expect(query<HTMLElement>(ui, "create-repo-dirty")).toBeNull();
    ui.unmount();
  });

  it("저장소 경로에서 Enter로 한 번만 확인하고 미션을 제출하지 않는다", async () => {
    const client = await configuredClient();
    const inspect = vi.spyOn(client, "repositoryInspect");
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    try {
      await flushAsync(6);
      const repo = query<HTMLInputElement>(ui, "create-repo");
      setValue(repo, "  ");
      pressKey(repo, "Enter");
      setValue(repo, "/work/앱");
      pressKey(repo, "Enter", { isComposing: true });
      pressKey(repo, "Enter", { keyCode: 229 });
      expect(inspect).not.toHaveBeenCalled();
      pressKey(repo, "Enter");
      expect(inspect).toHaveBeenCalledWith({ path: "/work/앱" });
      pressKey(repo, "Enter");
      await flushAsync(6);
      expect(query<HTMLElement>(ui, "create-repo-status").textContent).toContain("/work/앱");
      blur(repo);
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("경로가 없으면 직접 입력을 안내하고, 고친 경로는 입력을 벗어날 때 한 번 확인한다", async () => {
    const client = await configuredClient();
    const inspect = vi.spyOn(client, "repositoryInspect");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(6);
    const repo = query<HTMLInputElement>(ui, "create-repo");
    expect(repo.value).toBe("");
    const location = query<HTMLDetailsElement>(ui, "create-location");
    const summary = location.querySelector("summary")!;
    expect(location.open).toBe(true);
    expect(summary.textContent).toContain(t("missions.create.chooseFolder"));
    blur(repo);
    expect(inspect).not.toHaveBeenCalled();
    setValue(repo, "   ");
    expect(summary.textContent).toContain(t("missions.create.chooseFolder"));
    blur(repo);
    await flushAsync(4);
    expect(inspect).not.toHaveBeenCalled();

    setValue(repo, "/work/next");
    expect(summary.textContent).toContain("/work/next");
    expect(summary.textContent).not.toContain(t("missions.create.chooseFolder"));
    blur(repo);
    await flushAsync(6);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledWith({ path: "/work/next" });
    expect(query<HTMLElement>(ui, "create-repo-status").textContent).toContain("/work/next");

    // 고치지 않고 다시 벗어나면 확인을 되풀이하지 않는다.
    blur(repo);
    await flushAsync(4);
    expect(inspect).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it("커밋하지 않은 변경은 입력 아래에 경로(최대 20개)와 함께 계속 경고하고, 포함 확인란은 기본으로 켜져 있다", async () => {
    const client = await configuredClient();
    const dirtyPaths = Array.from({ length: 25 }, (_, index) => `src/file-${index}.ts`);
    vi.spyOn(client, "repositoryInspect").mockResolvedValue({
      repository_id: "repo-dirty",
      canonical_path: "/work/dirty",
      head_oid: "c".repeat(40),
      clean: false,
      dirty_paths: dirtyPaths,
      verification_supported: true,
    });
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/dirty" />);
    await flushAsync(6);
    // 포함이 기본이라 경고 문장은 포함을 끌 때만 보인다.
    expect(query<HTMLElement>(ui, "create-repo-dirty").textContent).not.toContain(t("missions.create.repoDirtyWarning"));
    const listed = [...query<HTMLElement>(ui, "create-repo-dirty-paths").querySelectorAll("li")].map((item) => item.textContent);
    expect(listed).toEqual(dirtyPaths.slice(0, 20));
    expect(query<HTMLElement>(ui, "create-repo-dirty-more").textContent).toBe(t("missions.create.repoDirtyMore", { count: 5 }));
    expect(query<HTMLElement>(ui, "create-repo-dirty").textContent).toContain(t("missions.create.repoDirtyUntracked"));
    expect(query<HTMLInputElement>(ui, "create-include-uncommitted").checked).toBe(true);
    click(query(ui, "create-include-uncommitted"));
    expect(query<HTMLElement>(ui, "create-repo-dirty").textContent).toContain(t("missions.create.repoDirtyWarning"));
    ui.unmount();
  });

  it("생성 중 base_changed는 저장소 재확인으로 안내하고 입력을 유지해 새 HEAD로 제출한다", async () => {
    const client = await configuredClient();
    const repo = {
      repository_id: "repo-dirty", canonical_path: "/fixture", head_oid: "a".repeat(40),
      clean: false, dirty_paths: ["src/app.ts"], verification_supported: true,
    };
    const inspect = vi.spyOn(client, "repositoryInspect").mockResolvedValue(repo);
    const create = vi.spyOn(client, "missionCreate").mockRejectedValueOnce(
      new RpcClientError("INVALID_STATE", "HEAD changed during creation", false, { reason_code: "base_changed" }),
    );
    const ui = renderUi(<MissionCreate onClose={vi.fn()} initialRepositoryPath="/fixture" />);
    try {
      await fillAndSubmit(ui, "로그인 개선");
      expect(create).toHaveBeenCalledTimes(1);
      expect(client.missions).toHaveLength(0);
      expect(query(ui, "mission-error-message").textContent).toBe(t("missions.create.baseChanged", {
        action: t("missions.create.inspect"),
      }));
      expect(query<HTMLDetailsElement>(ui, "create-location").open).toBe(true);
      expect(query(ui, "create-repo-status")).toBeNull();
      const check = query<HTMLDetailsElement>(ui, "create-location").querySelector("button")!;
      expect(document.activeElement).toBe(check);
      expect(document.getElementById(check.getAttribute("aria-describedby")!)).toBe(query(ui, "create-repo-error"));
      inspect.mockResolvedValue({ ...repo, head_oid: "b".repeat(40) });
      click(check);
      await flushAsync(6);
      expect(query(ui, "create-repo-error")).toBeNull();
      expect(query(ui, "create-repo-status").textContent).toContain("b".repeat(12));
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("로그인 개선");
      expect(create).toHaveBeenCalledTimes(1);
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1][0]).toMatchObject({
        expected_base_oid: "b".repeat(40), include_uncommitted: true, requirements: [{ text: "Required outcome" }],
      });
      expect(client.missions).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it("커밋하지 않은 변경은 기본값(포함 켜짐)으로는 제출을 막지 않고 include_uncommitted와 현재 HEAD를 보낸다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "repositoryInspect").mockResolvedValue({
      repository_id: "repo-dirty",
      canonical_path: "/work/dirty",
      head_oid: "c".repeat(40),
      clean: false,
      dirty_paths: ["src/app.ts"],
      verification_supported: true,
    });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/dirty" />);
    await flushAsync(6);
    expect(query<HTMLInputElement>(ui, "create-include-uncommitted").checked).toBe(true);
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "변경을 포함해서 시작해 주세요.");
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(20);
    expect(query<HTMLElement>(ui, "create-error")).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ expected_base_oid: "c".repeat(40), include_uncommitted: true });
    ui.unmount();
  });

  it.each(["ko", "en"] as const)("snapshot_too_large는 확인란 해제 대신 파일 정리를 안내하고 다시 제출한다 (%s)", async language => {
    const client = await configuredClient();
    const repo = {
      repository_id: "repo-dirty", canonical_path: "/fixture", head_oid: "c".repeat(40),
      clean: false, dirty_paths: ["build/output.bin"], verification_supported: true,
    };
    const inspect = vi.spyOn(client, "repositoryInspect").mockResolvedValue(repo);
    const create = vi.spyOn(client, "missionCreate").mockRejectedValueOnce(
      new RpcClientError("INVALID_ARGUMENT", "build/output.bin exceeds the 16 MiB per-file bound", false,
        { reason_code: "snapshot_too_large" }),
    );
    const previous = useI18nStore.getState().language;
    useI18nStore.setState({ language });
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillAndSubmit(ui, "빌드 확인");
      expect(create.mock.calls[0][0].include_uncommitted).toBe(true);
      const message = query(ui, "mission-error-message").textContent;
      expect(message).toContain(language === "ko" ? "파일 크기" : "file size");
      expect(message).toContain(".gitignore");
      expect(message).not.toMatch(/확인란을 끄|turn off the checkbox/i);
      expect(query(ui, "create-error").querySelector("details")?.textContent).toContain("build/output.bin");
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("빌드 확인");
      inspect.mockResolvedValue({ ...repo, clean: true, dirty_paths: [] });
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1][0].include_uncommitted).toBeUndefined();
      expect(query(ui, "create-error")).toBeNull();
      expect(client.missions).toHaveLength(1);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: previous });
    }
  });

  it("포함 확인란을 끄면 예전처럼 제출을 막고 mission.create를 부르지 않는다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "repositoryInspect").mockResolvedValue({
      repository_id: "repo-dirty",
      canonical_path: "/work/dirty",
      head_oid: "c".repeat(40),
      clean: false,
      dirty_paths: ["src/app.ts"],
      verification_supported: true,
    });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/dirty" />);
    await flushAsync(6);
    click(query<HTMLInputElement>(ui, "create-include-uncommitted"));
    expect(query<HTMLInputElement>(ui, "create-include-uncommitted").checked).toBe(false);
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "변경을 정리해 주세요.");
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(20);
    expect(query<HTMLElement>(ui, "create-error").textContent).toContain("Git 변경이 남아 있습니다");
    expect(query<HTMLElement>(ui, "create-repo-dirty")).not.toBeNull();
    expect(create).not.toHaveBeenCalled();
    ui.unmount();
  });
});

describe("MissionCreate 팀", () => {
  it("관제에서 팀 이름과 모델을 함께 검색하고 선택해도 입력 중인 목표와 폴더를 유지한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const first = await saveTeam(client, "검색 팀");
    const target = await saveTeam(client, "결제 담당");
    await saveTeam(client, "분석 팀");
    await saveTeam(client, "화면 팀");
    const create = vi.spyOn(client, "missionCreate");
    const back = vi.fn();
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" initialTemplateId={first.id}
      onBackToFleet={back} onClose={vi.fn()} />);
    try {
      await flushAsync();
      const catalog = vi.spyOn(client, "bindingList");
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const selected = query<HTMLSelectElement>(ui, "create-team");
      setValue(goal, "영수증에 승인 번호 표시");
      const browse = query<HTMLButtonElement>(ui, "browse-saved-teams");
      click(browse);
      expect(ui.container.querySelector('.saved-team-card[aria-pressed="true"]')?.textContent).toContain(first.label);
      const search = () => ui.container.querySelector<HTMLInputElement>(".saved-team-panel input")!;
      setValue(search(), "찾을 수 없는 이름");
      expect(ui.container.textContent).toContain(t("missions.savedTeams.noMatch"));
      pressKey(search(), "Escape");
      expect(document.activeElement).toBe(browse);
      expect(back).not.toHaveBeenCalled();
      click(browse);
      expect(search().value).toBe("");
      setValue(search(), "결제 FIXTURE");
      expect(ui.container.querySelectorAll(".saved-team-card")).toHaveLength(1);
      const match = ui.container.querySelector<HTMLButtonElement>(".saved-team-card")!;
      pressKey(search(), "ArrowDown");
      expect(document.activeElement).toBe(match);
      pressKey(match, "ArrowUp");
      expect(document.activeElement).toBe(search());
      pressKey(search(), "Enter", { isComposing: true });
      expect(selected.value).toBe(first.id);
      expect(catalog).not.toHaveBeenCalled();
      pressKey(search(), "Enter");
      await flushAsync();
      expect(browse.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(selected);
      expect(selected.value).toBe(target.id);
      expect(goal.value).toBe("영수증에 승인 번호 표시");
      expect(query<HTMLInputElement>(ui, "create-repo").value).toBe("/fixture");
      expect(create).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it.each([true, false])("팀 조회 실패 후 입력을 유지하며 복구하고 사라진 팀을 대신 선택하지 않는다 (기존 팀 유지 %s)", async (teamStillExists) => {
    const client = installMockClient();
    const first = await saveTeam(client, "First team");
    const chosen = await saveTeam(client, "Chosen team");
    const list = vi.spyOn(client, "templateList");
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    try {
      await flushAsync();
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "로그인 오류 고치기");
      setValue(query<HTMLInputElement>(ui, "create-req-0"), "재로그인 성공");
      setValue(query<HTMLSelectElement>(ui, "create-team"), chosen.id);

      act(() => useWorkbenchStore.getState().openSettings("general"));
      list.mockRejectedValueOnce(new Error("connection lost"));
      act(() => useWorkbenchStore.getState().setPage("terminal"));
      await flushAsync();
      expect(query<HTMLElement>(ui, "create-team-error").textContent).toContain(t("missions.create.teamLoadError"));
      expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
      click(query(ui, "create-fix-blocker"));
      expect(document.activeElement).toBe(query(ui, "create-team-retry"));

      let finish!: (result: { templates: TeamTemplate[] }) => void;
      list.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      click(query<HTMLButtonElement>(ui, "create-team-retry"));
      expect(ui.container.textContent).toContain(t("missions.create.teamLoading"));
      expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
      await act(async () => finish({ templates: teamStillExists ? [first, chosen] : [first] }));
      const select = query<HTMLSelectElement>(ui, "create-team");
      expect(select.value).toBe(teamStillExists ? chosen.id : "");
      if (!teamStillExists) {
        expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
        setValue(select, first.id);
        await flushAsync();
      }
      expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
      expect(list).toHaveBeenCalledTimes(3);
      expect(create).not.toHaveBeenCalled();
      click(query<HTMLButtonElement>(ui, "create-submit"));
      await flushAsync(20);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).toMatchObject({
        title: "로그인 오류 고치기", requirements: [{ text: "재로그인 성공" }],
        role_bindings: (teamStillExists ? chosen : first).role_bindings,
      });
    } finally {
      ui.unmount();
    }
  });

  it("저장된 팀과 같은 선택만 대체 모델을 유지하고 숨긴 리뷰 역할은 비교하지 않는다", () => {
    const binding = { ...compatibleBinding(), effort: "medium" };
    const roles = [{ role: "builder" as const, primary_binding_id: binding.id, fallback_binding_ids: ["other"] }];
    const draft = { picks: { builder: binding.id, reviewer: "hidden" }, efforts: { [binding.id]: "medium" },
      compact: true, teamName: "" };
    expect(keepsTemplateModels(roles, draft, [binding], false)).toBe(true);
    expect(keepsTemplateModels(roles, { ...draft, roleEfforts: { reviewer: "high" } }, [binding], false)).toBe(true);
    expect(keepsTemplateModels(roles, { ...draft, roleEfforts: { builder: "" } }, [binding], false)).toBe(false);
    expect(keepsTemplateModels(roles, { ...draft, roleEfforts: { builder: "high" } }, [binding], false)).toBe(false);
    expect(keepsTemplateModels(roles, { ...draft, efforts: { [binding.id]: "high" } }, [binding], false)).toBe(false);
    expect(keepsTemplateModels(roles, { ...draft, picks: { builder: "another" } }, [binding], false)).toBe(false);
  });

  it.each([true, false])("한도 도달 시 역할별 대체 순서를 보여 주고 변경은 새 작업에만 적용한다 (사용 %s)", async enabled => {
    const client = installMockClient();
    const base = await saveTeam(client);
    const backups = [
      { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic", label: "Second", model_id: "sonnet", effort: "medium" },
      { ...compatibleBinding(), label: "Third", model_id: "codex-small", effort: "low" },
    ];
    for (const binding of backups) await client.bindingSave({ request_id: newRequestId(), expected_revision: "0", binding });
    const ids = backups.map(binding => binding.id);
    const { template } = await client.templateSave({ request_id: newRequestId(), expected_revision: base.revision,
      template: { ...base, policy: { ...base.policy, allowed_binding_ids: [...base.policy.allowed_binding_ids, ...ids] },
        role_bindings: base.role_bindings.map(entry => ({
          ...entry, fallback_binding_ids: entry.role === "builder" ? ids : entry.role === "reviewer" ? [ids[1]] : [],
        })) } });
    const create = vi.spyOn(client, "missionCreate");
    let ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const routes = query(ui, "create-fallbacks");
      expect(routes.textContent).toContain("Claude Code · Second · sonnet · Effort medium → Codex · Third · codex-small · Effort low");
      expect(routes.textContent).toContain(t("missions.role.reviewer"));
      click(query(ui, "create-review-skip"));
      expect(routes.textContent).not.toContain(t("missions.role.reviewer"));
      expect(routes.textContent).toContain(t("missions.role.builder"));
      const toggle = routes.querySelector("input")!;
      expect(toggle.checked).toBe(true);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "메뉴 개선");
      if (!enabled) {
        const current = (await client.bindingList()).bindings.find(binding => binding.id === ids[0])!;
        await client.bindingSave({ request_id: newRequestId(), expected_revision: current.revision,
          binding: { ...current, effort: "high" } });
        click(query(ui, "create-submit"));
        await flushAsync(60);
        expect(create).not.toHaveBeenCalled();
        expect(query(ui, "create-team-changed").textContent).toBe(t("missions.create.fallbackChanged",
          { roles: t("missions.role.builder") }));
        expect(routes.textContent).toContain("Effort high");
        click(toggle);
        expect(query(ui, "create-team-changed")).toBeNull();
        expect(routes.textContent).toContain(t("missions.create.waitForReset"));
        ui.unmount();
        ui = renderUi(<MissionCreate onClose={vi.fn()} />);
        await flushAsync(10);
        expect(query(ui, "create-fallbacks").querySelector("input")?.checked).toBe(false);
        expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("메뉴 개선");
      }
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].role_bindings).toEqual(template.role_bindings
        .filter(row => row.role !== "reviewer")
        .map(row => enabled ? row : { ...row, fallback_binding_ids: [] }));
      expect((await client.templateList({ repository_id: null })).templates[0]).toEqual(template);
    } finally { ui.unmount(); client.dispose(); }
  });

  it("저장된 팀의 모델 설정이 바뀌면 목표를 보존하고 최신 Effort를 보여 준 뒤 다시 시작할 수 있다", async () => {
    const client = installMockClient();
    const model = { ...compatibleBinding(), program: "/tools/codex", model_id: "codex", effort: "low" };
    const team = await saveMixedTeam(client, { lead: model, builder: model, reviewer: model, integrator: model });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "로그인 오류 수정");
      expect(query(ui, "create-team-preview").textContent).toContain("Effort low");
      const current = (await client.bindingList()).bindings.find(binding => binding.id === model.id)!;
      const commit = client.artifactCommit.bind(client);
      vi.spyOn(client, "artifactCommit").mockImplementationOnce(async params => {
        const result = await commit(params);
        await client.bindingSave({ request_id: newRequestId(), expected_revision: current.revision,
          binding: { ...current, effort: "high" } });
        return result;
      });
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).not.toHaveBeenCalled();
      expect(goal.value).toBe("로그인 오류 수정");
      expect(query(ui, "create-team-changed").textContent).toContain(t("missions.role.builder"));
      const jump = ui.container.querySelector<HTMLButtonElement>("[data-jump=team]")!;
      expect(jump.textContent).toBe(t("missions.teamPicker.reviewSetup"));
      click(jump);
      expect(document.activeElement).toBe(query(ui, "create-team-changed"));
      expect(query(ui, "create-team-preview").textContent).toContain("Effort high");
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].role_bindings).toEqual(team.role_bindings);
    } finally { ui.unmount(); }
  });

  it("연결 이름이 같아도 역할별 CLI를 구별하고 표시한 연결로 작업을 만든다", async () => {
    const client = installMockClient();
    const lead = { ...compatibleBinding(), label: "Main", program: "/tools/codex", model_id: "codex", effort: "high" };
    const builder = { ...compatibleBinding(), label: "Main", program: "/tools/claude", model_id: "sonnet",
      runtime: "claude" as const, provider_id: "anthropic" };
    const team = await saveMixedTeam(client, { lead, builder, reviewer: lead, integrator: builder });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      click(ui.container.querySelector(".mission-create-team-help summary"));
      const preview = query(ui, "create-team-preview");
      expect(query(ui, "create-fallbacks")).toBeNull();
      const role = (name: string) => [...preview.querySelectorAll("dt")]
        .find(term => term.textContent?.includes(name))?.nextElementSibling?.textContent;
      expect(preview.querySelectorAll("dt")).toHaveLength(2);
      // 강도 목록을 모르는 Codex 모델은 지원 강도를 확인하는 길을 함께 보인다.
      expect(role(t("missions.role.lead"))).toBe(`Codex · Main · codex · Effort high${t("missions.teamPicker.discoverEffort")} →`);
      expect(role(t("missions.role.builder"))).toBe("Claude Code · Main · sonnet · Effort " + t("missions.settings.effortDefault"));
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "로그인 오류 수정");
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].role_bindings).toEqual(team.role_bindings);
    } finally { ui.unmount(); }
  });

  it("같은 이름의 팀을 기본 CLI로 구별하고 리뷰 생략 시 리뷰 전용 CLI를 제외한다", async () => {
    const client = installMockClient();
    const first = await saveTeam(client, "Mixed team");
    const builder = { ...compatibleBinding(), runtime: "claude" as const, provider_id: "anthropic",
      label: "Builder", program: "/tools/claude", model_id: "sonnet" };
    const reviewer = { ...compatibleBinding(), runtime: "gemini" as const, provider_id: "google",
      label: "Reviewer", program: "/tools/gemini", model_id: "gemini" };
    const second = await saveMixedTeam(client, { lead: builder, builder, reviewer, integrator: builder });
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    try {
      await flushAsync(8);
      const select = query<HTMLSelectElement>(ui, "create-team");
      const label = (id: string) => [...select.options].find(option => option.value === id)?.textContent;
      expect(label(first.id)).toBe("Mixed team · Codex");
      expect(label(second.id)).toBe("Mixed team · Claude Code, Gemini CLI");
      setValue(select, second.id);
      await flushAsync(6);
      const jump = () => ui.container.querySelector<HTMLButtonElement>("[data-jump=team]")!;
      expect(jump().title).toContain("Gemini CLI");
      expect(jump().title).toContain("sonnet");
      click(query<HTMLInputElement>(ui, "create-review-skip"));
      expect(select.value).toBe(second.id);
      expect(label(second.id)).toBe("Mixed team · Claude Code");
      expect(jump().title).not.toContain("Gemini CLI");
      expect(jump().title).not.toContain("gemini");
      expect(jump().title).toContain("sonnet");
      expect(label(first.id)).toBe("Mixed team · Codex");
    } finally { ui.unmount(); }
  });

  it.each(["disabled", "invalid_limits"])("첫 팀의 연결을 쓸 수 없으면 선택을 유지하고 준비된 다른 팀을 표시한다 (%s)", async mode => {
    const client = installMockClient();
    const model = { ...compatibleBinding(), label: "Model", program: "/fixture", model_id: "fixture" };
    const reviewer = { ...compatibleBinding(), label: "Reviewer", program: "/fixture", model_id: "off", enabled: mode !== "disabled" };
    if (mode === "invalid_limits") reviewer.resource_policy = { ...reviewer.resource_policy, cpu_slots: 0 };
    const first = await saveMixedTeam(client, { lead: model, builder: model, reviewer, integrator: model });
    const ready = await saveTeam(client, "Second team");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    try {
      await flushAsync(8);
      const select = query<HTMLSelectElement>(ui, "create-team");
      const label = (id: string) => [...select.options].find(option => option.value === id)?.textContent;
      expect(select.value).toBe(first.id);
      expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
      expect(label(first.id)).not.toContain(t("missions.create.teamConnected"));
      expect(label(ready.id)).toContain(t("missions.create.teamConnected"));
      const shortcut = query<HTMLButtonElement>(ui, "use-connected-team");
      expect(shortcut.textContent).toBe(t("missions.create.useConnectedTeam", { team: ready.label }));
      const jump = query<HTMLButtonElement>(ui, "create-fix-blocker");
      expect(jump.textContent).toContain(ready.label);
      click(jump);
      expect(document.activeElement).toBe(shortcut);
      expect(select.value).toBe(first.id);
      const warning = ui.container.querySelector(".mission-binding-missing span");
      if (mode === "invalid_limits") expect(warning?.textContent).toContain(reviewer.label);
      expect(warning?.id).toBeTruthy();
      expect(select.getAttribute("aria-describedby")).toBe(warning?.id);
      expect(select.getAttribute("aria-invalid")).toBe("true");
      click(shortcut);
      await flushAsync(8);
      expect(shortcut.isConnected).toBe(false);
      expect(document.activeElement).toBe(select);
      expect(select.value).toBe(ready.id);
      expect(select.hasAttribute("aria-invalid")).toBe(false);
      expect(select.hasAttribute("aria-describedby")).toBe(false);
      expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
      expect(ui.container.querySelector(".mission-binding-missing")).toBeNull();
    } finally { ui.unmount(); }
  });

  it("저장된 첫 팀을 골라 두어 바로 제출할 수 있다", async () => {
    const client = installMockClient();
    const first = await saveTeam(client, "First team");
    const second = await saveTeam(client, "Second team");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(8);
    const select = query<HTMLSelectElement>(ui, "create-team");
    expect(select.value).toBe(first.id);
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
    expect(query<HTMLElement>(ui, "create-quick-setup")).toBeNull();
    const status = () => ui.container.querySelector(".mission-create-team [role=status]")?.textContent;
    expect(status()).toBe(t("missions.start.team", { team: first.label }));
    setValue(select, second.id);
    // 팀을 바꾸면 선택한 팀을 알리고 이전 팀으로 되돌릴 수 있다.
    expect(status()).toBe(t("missions.teamPicker.applied", { team: second.label }));
    await flushAsync(6);
    expect(status()).toBe(t("missions.teamPicker.applied", { team: second.label }));
    expect(query(ui, "restore-previous-team").textContent).toBe(t("missions.teamPicker.restorePrevious", { team: first.label }));
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
    setValue(select, "");
    expect(status()).toBeUndefined();
    ui.unmount();
  });

  it("저장된 팀이 없어도 Ctrl+Enter로 목표와 저장소부터 고친 뒤 빠른 설정을 마치고 제출한다", async () => {
    const client = installMockClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await flushAsync(6);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const repo = query<HTMLInputElement>(ui, "create-repo");
      const submit = async () => {
        await act(async () => { goal.focus(); });
        pressKey(goal, "Enter", { ctrlKey: true });
      };
      for (const [field, message, correction] of [
        [goal, "missions.create.goalEmpty", "로그인 안내 수정"],
        [repo, "missions.create.repoRequired", "/fixture"],
      ] as const) {
        await submit();
        expect(document.activeElement === field).toBe(true);
        expect(field.getAttribute("aria-invalid")).toBe("true");
        const error = document.getElementById(field.getAttribute("aria-describedby")!);
        expect(error?.querySelector('[role="alert"]')?.textContent).toContain(t(message));
        setValue(field, correction);
        expect(field.hasAttribute("aria-invalid")).toBe(false);
        expect(error?.isConnected).toBe(false);
      }
      await submit();
      expect(document.activeElement === query(ui, "create-quick-setup")).toBe(true);
      expect(create).not.toHaveBeenCalled();
      quickSetupStub.template = await saveTeam(client, "Quick team");
      click(query(ui, "quick-setup-stub"));
      await flushAsync(8);
      await submit();
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("팀이 없으면 빠른 설정을 보이고, 만든 팀을 목록에 넣어 고른다", async () => {
    const client = installMockClient();
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(6);
    expect(query<HTMLElement>(ui, "create-team")).toBeNull();
    const stub = ui.container.querySelector("[data-testid=create-quick-setup] [data-testid=quick-setup-stub]");
    expect(stub).not.toBeNull();
    expect(quickSetupStub.compact[quickSetupStub.compact.length - 1]).toBe(true);
    // 팀이 없어 막힌 제출은 버튼 옆에 이유를 짧게 보인다.
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
    const reason = query<HTMLElement>(ui, "create-submit-reason");
    expect(reason.textContent).toBe(t("missions.create.submitReason.noTeam"));
    expect(reason.getAttribute("role")).not.toBe("alert");
    expect(query<HTMLButtonElement>(ui, "create-submit").getAttribute("aria-describedby")).toBe(reason.id);
    // 이유는 단추와 같은 (하단 고정) 줄 안에 있다 — 예전에는 양식 맨 아래 스크롤 너머에 있었다.
    expect(reason.parentElement).toBe(query<HTMLButtonElement>(ui, "create-submit").parentElement);

    const goal = query<HTMLTextAreaElement>(ui, "create-goal");
    const repo = query<HTMLInputElement>(ui, "create-repo");
    setValue(repo, "/fixture");
    setValue(goal, "로그인 안내 수정");
    goal.focus();
    pressKey(goal, "Enter", { ctrlKey: true });
    const setup = query<HTMLElement>(ui, "create-quick-setup");
    expect(document.activeElement === setup).toBe(true);
    expect(setup.textContent).toContain(t("missions.start.setup"));
    expect(ui.container.textContent).not.toContain(t("missions.create.teamEmpty"));

    // 빠른 설정이 모델 연결과 네 역할 팀을 저장한 뒤 알린 것처럼.
    const created = await saveTeam(client, "Quick team");
    quickSetupStub.template = created;
    click(stub!);
    await flushAsync(8);
    const select = query<HTMLSelectElement>(ui, "create-team");
    expect(select).not.toBeNull();
    expect(select.value).toBe(created.id);
    expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("로그인 안내 수정");
    expect(query<HTMLInputElement>(ui, "create-repo").value).toBe("/fixture");
    expect([...select.options].filter((option) => option.value === created.id)).toHaveLength(1);
    expect(query<HTMLElement>(ui, "create-quick-setup")).toBeNull();
    const done = t("missions.quickSetup.done", { label: created.label });
    expect(ui.container.querySelector(".mission-create-team [role=status]")?.textContent).toBe(done);
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
    expect(query<HTMLElement>(ui, "create-submit-reason")).toBeNull();
    expect(query<HTMLButtonElement>(ui, "create-submit").hasAttribute("aria-describedby")).toBe(false);
    setValue(select, "");
    expect(ui.container.textContent).not.toContain(done);
    ui.unmount();
  });

  it("역할 점검 중에는 사유를 보이고, 모델 연결 목록 조회 실패는 영역 안 오류와 다시 시도로 복구한다", async () => {
    const client = await configuredClient();
    let rejectList: ((cause: Error) => void) | undefined;
    const list = vi.spyOn(client, "bindingList").mockImplementationOnce(
      () =>
        new Promise<never>((_, reject) => {
          rejectList = reject;
        }),
    );
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(6);
    expect(list).toHaveBeenCalledTimes(1);
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
    expect(query<HTMLElement>(ui, "create-submit-reason").textContent).toBe(t("missions.create.submitReason.checking"));
    expect(query(ui, "create-fix-blocker")).toBeNull();
    const ready = t("missions.start.team", { team: "Test team" });
    expect(ui.container.textContent).not.toContain(ready);
    expect(query<HTMLElement>(ui, "create-binding-error")).toBeNull();

    void rejectList?.(new Error("daemon unavailable"));
    await flushAsync(4);
    const error = query<HTMLElement>(ui, "create-binding-error");
    expect(error).not.toBeNull();
    expect(ui.container.textContent).not.toContain(ready);
    // 원인은 사람 문장으로, 원문은 자세히에만 둔다.
    expect(error.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(
      t("missions.create.bindingLoadError", { error: t("missions.error.generic") }),
    );
    expect(error.querySelector("pre")?.textContent).toContain("daemon unavailable");
    // 스크롤 위치에 관계없이 제출 버튼 옆에서도 연결 실패를 확인할 수 있다.
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
    expect(query<HTMLElement>(ui, "create-submit-reason").textContent).toBe(
      t("missions.create.bindingLoadError", { error: t("missions.error.generic") }),
    );
    expect(ui.container.querySelectorAll(".mission-binding-missing")).toHaveLength(0);

    const team = query<HTMLSelectElement>(ui, "create-team");
    const retry = query<HTMLButtonElement>(ui, "create-binding-retry");
    click(query(ui, "create-fix-blocker"));
    expect(document.activeElement).toBe(retry);
    const goal = query<HTMLTextAreaElement>(ui, "create-goal");
    setValue(query(ui, "create-repo"), "/fixture");
    setValue(goal, "로그인 안내 수정");
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      goal.focus();
      dispatch(goal, new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...modifier }));
      expect(document.activeElement === retry).toBe(true);
    }
    expect(retry.getAttribute("aria-description")).toBe(error.querySelector("[data-testid=mission-error-message]")?.textContent);
    expect(list).toHaveBeenCalledTimes(1);
    click(retry);
    expect(document.activeElement === team).toBe(true);
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);
    await flushAsync(6);
    expect(document.activeElement === team).toBe(true);
    expect(list).toHaveBeenCalledTimes(2);
    expect(query<HTMLElement>(ui, "create-binding-error")).toBeNull();
    expect(goal.value).toBe("로그인 안내 수정");
    expect(ui.container.querySelector(".mission-create-team [role=status]")?.textContent).toBe(ready);
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
    expect(query<HTMLElement>(ui, "create-submit-reason")).toBeNull();
    ui.unmount();
  });
});

describe("MissionCreate 완료 조건·실행 설정", () => {
  it("여러 필드를 입력해도 사용법은 다시 그리지 않고 언어 변경은 반영한다", async () => {
    await configuredClient();
    const i18n = await import("../../i18n");
    const useI18n = i18n.useI18n;
    // 사용법이 렌더링될 때 한 번 읽는 제목을 센다. 실제 언어 구독은 유지한다.
    let guideRenders = 0;
    vi.spyOn(i18n, "useI18n").mockImplementation(() => {
      const { language, t } = useI18n();
      return {
        language,
        t(key, params) {
          if (key === "missions.guide.title") guideRenders++;
          return t(key, params);
        },
      };
    });
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={() => undefined} />);
    try {
      await flushAsync(6);
      query<HTMLDetailsElement>(ui, "create-requirements").open = true;
      query<HTMLDetailsElement>(ui, "create-run-settings").open = true;
      const guide = query<HTMLDetailsElement>(ui, "mission-guide");
      expect(guide.querySelector("summary")?.textContent).toBe(t("missions.guide.title"));
      expect(guideRenders).toBeGreaterThan(0);
      guideRenders = 0;
      const fields = [
        [query<HTMLTextAreaElement>(ui, "create-goal"), "설정 저장 오류를 수정하고 재현 절차를 문서화해 주세요."],
        [query<HTMLInputElement>(ui, "create-req-0"), "다시 열어도 저장한 내용이 유지된다"],
        [query<HTMLInputElement>(ui, "create-time-limit"), "45"],
        [query<HTMLInputElement>(ui, "create-cost-cap"), "3.25"],
      ] as const;
      for (const [field, text] of fields) {
        for (let end = 1; end <= text.length; end++) setValue(field, text.slice(0, end));
      }
      expect(guideRenders).toBe(0);
      for (const [field, text] of fields) expect(field.value).toBe(text);
      const summary = query<HTMLElement>(ui, "create-run-settings-summary").textContent;
      expect(summary).toContain("45분");
      expect(summary).toContain(t("missions.create.costCapSummary", { cap: "3.25" }));
      expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);

      act(() => i18n.useI18nStore.setState({ language: "en" }));
      expect(guide.querySelector("summary")?.textContent).toBe(t("missions.guide.title"));
    } finally {
      ui.unmount();
      i18n.useI18nStore.setState({ language: "ko" });
    }
  });

  it("완료 조건과 실행 설정은 접혀 있고, 실행 설정 요약에 현재 값을 보인다", async () => {
    await configuredClient();
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(6);
    const requirements = query<HTMLDetailsElement>(ui, "create-requirements");
    const runSettings = query<HTMLDetailsElement>(ui, "create-run-settings");
    expect(requirements.hasAttribute("open")).toBe(false);
    expect(runSettings.hasAttribute("open")).toBe(false);
    expect(requirements.querySelector("summary")?.textContent).toBe("완료 조건 (선택)");
    expect(query<HTMLElement>(ui, "create-goal-hint").textContent).toBe(
      "완료 조건을 비우면 확정할 때 목표 달성 여부를 직접 확인합니다.",
    );
    expect(runSettings.querySelector("summary")?.textContent).toBe("실행 설정 · 리뷰 포함 · 동시 실행 최대 4개(연결당 2개) · 로컬 명령 60분 · 비용 상한 없음");
    ui.unmount();
  });

  it("실행 설정을 접어도 이번 작업의 리뷰 생략, 네트워크 허용과 동시 실행 수가 보인다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await flushAsync(6);
      const settings = query<HTMLDetailsElement>(ui, "create-run-settings");
      const summary = settings.querySelector("summary")!;
      expect(summary.textContent).not.toContain(t("missions.create.networkOn"));
      click(summary);
      click(query(ui, "create-review-skip"));
      click(settings.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
      // 한 연결이 동시에 돌릴 수 있는 수를 넘게 고른 동안에만 그 한도를 알린다.
      const note = () => settings.querySelector("[data-testid=create-parallel-note]")?.textContent;
      expect(note()).toBe("모델 연결 하나는 동시에 2개까지 실행합니다. 더 많이 동시에 실행하려면 할 일에 서로 다른 모델을 배정하세요.");
      setValue(query(ui, "create-parallel"), "2");
      expect(note()).toBeUndefined();
      click(summary);
      expect(settings.open).toBe(false);
      expect(summary.textContent).toContain("리뷰 생략 · 네트워크 허용 중 · 동시 실행 최대 2개");
      expect(summary.textContent).not.toContain(t("missions.create.reviewOn"));
      expect(create).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("검증 명령을 선택하고 완료 조건 문구만 지우면 제출을 막고 수정한 조건에 명령을 유지한다", async () => {
    const client = await configuredClient();
    const { repository_id } = await client.repositoryInspect({ path: "/fixture" });
    const { command } = await client.verificationSave({
      request_id: newRequestId(), expected_revision: "0",
      command: {
        id: newRequestId(), revision: "0", repository_id, title: "Unit tests", program: "npm", argv: ["test"],
        cwd_relative: "", timeout_ms: 300000, env_profile_ref: null, allowed_network: false,
      },
    });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      setValue(query(ui, "create-goal"), "Fix login");
      blur(query<HTMLInputElement>(ui, "create-repo"));
      await flushAsync();
      const section = query<HTMLDetailsElement>(ui, "create-requirements");
      section.open = true;
      const text = query<HTMLInputElement>(ui, "create-req-0");
      const verification = query<HTMLSelectElement>(ui, "create-req-verification-0");
      setValue(verification, command.id);
      setValue(text, "   ");
      section.open = false;
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).not.toHaveBeenCalled();
      expect(section.open).toBe(true);
      expect(document.activeElement).toBe(text);
      expect(document.getElementById(text.getAttribute("aria-describedby")!)?.textContent)
        .toBe(t("missions.create.requirementForVerification", { index: 1 }));
      expect(verification.value).toBe(command.id);
      setValue(text, "Login tests pass");
      expect(text.hasAttribute("aria-invalid")).toBe(false);
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0][0].requirements).toMatchObject([
        { text: "Login tests pass", verification_ids: [command.id] },
      ]);
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("검증 명령이 없는 저장소로 바꾼 뒤 이전 명령을 명시적으로 해제하고 작업을 생성할 수 있다", async () => {
    const client = await configuredClient();
    const { repository_id } = await client.repositoryInspect({ path: "/fixture" });
    const { command } = await client.verificationSave({
      request_id: newRequestId(), expected_revision: "0",
      command: {
        id: newRequestId(), revision: "0", repository_id, title: "Unit tests", program: "npm", argv: ["test"],
        cwd_relative: "", timeout_ms: 300000, env_profile_ref: null, allowed_network: false,
      },
    });
    const upload = vi.spyOn(client, "artifactBegin");
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    try {
      await fillRequired(ui);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "Fix login");
      const repo = query<HTMLInputElement>(ui, "create-repo");
      blur(repo);
      await flushAsync();
      const section = query<HTMLDetailsElement>(ui, "create-requirements");
      section.open = true;
      const verification = query<HTMLSelectElement>(ui, "create-req-verification-0");
      setValue(verification, command.id);
      expect(verification.value).toBe(command.id);
      section.open = false;

      setValue(repo, "/other");
      blur(repo);
      await flushAsync();
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      // 첫 행의 검증 명령과 다음 행의 길이가 모두 잘못되면 화면 순서대로 안내한다.
      section.open = true;
      click(query(ui, "create-add-req"));
      const second = query<HTMLInputElement>(ui, "create-req-1");
      setValue(second, "가".repeat(683));
      expect(second.getAttribute("aria-invalid")).toBe("true");
      section.open = false;
      submit.focus();
      click(submit);
      expect(section.open).toBe(true);
      expect(document.activeElement === verification).toBe(true);
      expect(verification.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(verification.getAttribute("aria-describedby")!)?.textContent)
        .toContain(t("missions.create.verificationInvalid"));
      setValue(second, "");
      section.open = false;
      submit.focus();
      click(submit);
      await flushAsync(30);
      expect(create).not.toHaveBeenCalled();
      expect(verification.disabled).toBe(false);
      expect(document.activeElement).toBe(verification);
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("Fix login");
      expect(query<HTMLInputElement>(ui, "create-req-0").value).toBe("Required outcome");
      expect(verification.value).toBe(command.id);
      expect(verification.selectedOptions[0]?.textContent).toBe(t("missions.create.verificationUnavailable"));
      expect([...verification.options].find(option => option.value === "")).toMatchObject({
        disabled: false, textContent: t("missions.create.clearVerification"),
      });
      expect(verification.getAttribute("aria-invalid")).toBe("true");
      expect(section.open).toBe(true);
      const warning = document.getElementById(verification.getAttribute("aria-describedby")!);
      expect(warning?.textContent).toContain(t("missions.create.verificationInvalid"));
      expect(upload).not.toHaveBeenCalled();

      submit.focus();
      click(submit);
      const summary = section.querySelector("summary")!;
      summary.focus();
      await flushAsync(30);
      expect(document.activeElement).toBe(summary);

      setValue(verification, "");
      expect(verification.hasAttribute("aria-invalid")).toBe(false);
      expect(verification.hasAttribute("aria-describedby")).toBe(false);
      expect(warning?.isConnected).toBe(false);
      click(query<HTMLButtonElement>(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).toMatchObject({
        repository_path: "/other",
        requirements: [{ text: "Required outcome", verification_ids: [] }],
        policy: { allowed_verification_ids: [] },
      });
    } finally { ui.unmount(); }
  });

  it.each(["\r", "\u2028", "\u2029"])("AI 목표의 줄 구분자 %j 뒤 내용은 보존하되 제출 제목에서는 제외한다", async separator => {
    const client = await configuredClient();
    vi.spyOn(client, "automationAiGet").mockResolvedValue({
      config: { model: "fixture", base_url: "http://localhost/v1", has_key: false },
    });
    const goal = "정렬 수정" + separator + "동점 순서 유지";
    Object.assign(client, { missionOutline: vi.fn(async () => ({
      goal, steps: [{ text: "분석", after: [] }], requirements: ["순서 확인"],
    })) });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "정렬 개선");
      click(query(ui, "outline-open"));
      await flushAsync();
      click(query(ui, "outline-generate"));
      await flushAsync();
      click(query(ui, "outline-apply"));
      expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toContain("동점 순서 유지");
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].title).toBe("정렬 수정");
    } finally { ui.unmount(); }
  });

  it("목표 첫 줄의 48번째 글자가 이모지여도 제출 제목을 온전한 48자로 보낸다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      const title = "가".repeat(47) + "🚀";
      await fillAndSubmit(ui, `${title} 실행\n두 번째 줄`);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].title).toBe(title);
      expect(query(ui, "create-error")).toBeNull();
    } finally { ui.unmount(); }
  });

  it("완료 조건을 비우면 목표 첫 줄(200자)로 사용자 확인 조건 하나를 보낸다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(6);
    setValue(query<HTMLInputElement>(ui, "create-repo"), "/fixture");
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), `  ${"가".repeat(300)}\n둘째 줄은 싣지 않는다`);
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(60);
    expect(query<HTMLElement>(ui, "create-error")).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    const requirements = create.mock.calls[0][0].requirements;
    expect(requirements).toHaveLength(1);
    expect(requirements[0]).toMatchObject({
      text: `목표 달성 확인: ${"가".repeat(200)}`,
      verification_ids: [],
      human_check: true,
    });
    expect(requirements[0].id).toMatch(UUID);
    expect(client.missions[0].state).toBe("draft");
    expect(useMissionUiStore.getState().getUi(client.missions[0].id).startRequested).toBe(true);
    ui.unmount();
  });

  it("완료 조건 추가·삭제 버튼의 이름과 입력란 수, 한도 도달과 해제를 전달한다", async () => {
    await configuredClient();
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      const section = query<HTMLDetailsElement>(ui, "create-requirements");
      section.open = true;
      const add = query<HTMLButtonElement>(ui, "create-add-req");
      const deletes = () => section.querySelectorAll<HTMLButtonElement>(".mission-requirement-row > button");
      expect(add.textContent).toBe("조건 추가");
      expect(deletes()).toHaveLength(0);
      for (let i = 1; i < 32; i++) click(add);
      expect(add.disabled).toBe(true);
      expect(deletes()[0].getAttribute("aria-label")).toBe("완료 조건 1 삭제");
      expect(deletes()[31].getAttribute("aria-label")).toBe("완료 조건 32 삭제");
      const status = document.getElementById(add.getAttribute("aria-describedby")!);
      expect(status?.getAttribute("role")).toBe("status");
      expect(status?.textContent).toBe("완료 조건 입력란 32개, 최대 32개");
      const next = deletes()[1];
      click(deletes()[0]);
      expect(next.getAttribute("aria-label")).toBe("완료 조건 1 삭제");
      expect(add.disabled).toBe(false);
      expect(status?.textContent).toBe("완료 조건 입력란 31개, 최대 32개");
      click(add);
      expect(status?.textContent).toBe("완료 조건 입력란 32개, 최대 32개");
    } finally { ui.unmount(); }
  });

  it("여러 완료 조건이 한도를 넘으면 각 입력란에 오류를 연결하고 Ctrl+Enter로 남은 오류를 찾는다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      setValue(goal, "검색 개선");
      const section = query<HTMLDetailsElement>(ui, "create-requirements");
      section.open = true;
      click(query(ui, "create-add-req"));
      const fields = [0, 1].map(i => query<HTMLInputElement>(ui, "create-req-" + i));
      for (const field of fields) setValue(field, "가".repeat(683));
      for (const [index, field] of fields.entries()) {
        expect(field.getAttribute("aria-invalid")).toBe("true");
        const error = document.getElementById(field.getAttribute("aria-describedby")!);
        expect(error?.getAttribute("role")).toBe("alert");
        expect(error?.textContent).toContain(`완료 조건 ${index + 1}번`);
      }
      for (const [index, field] of fields.entries()) {
        section.open = false;
        goal.focus();
        pressKey(goal, "Enter", { ctrlKey: true });
        expect(section.open).toBe(true);
        expect(document.activeElement).toBe(field);
        setValue(field, "수정한 조건 " + index);
        expect(field.hasAttribute("aria-invalid")).toBe(false);
        expect(field.hasAttribute("aria-describedby")).toBe(false);
      }
      expect(section.querySelector('[role="alert"]')).toBeNull();
      expect(create).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("완료 조건이 2048바이트를 넘으면 해당 행으로 돌아가고 공백을 뺀 한도까지 제출한다", async () => {
    const client = await configuredClient();
    const upload = vi.spyOn(client, "artifactBegin");
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await fillRequired(ui);
      setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "검색 개선");
      const section = query<HTMLDetailsElement>(ui, "create-requirements");
      section.open = true;
      click(query(ui, "create-add-req"));
      const field = query<HTMLInputElement>(ui, "create-req-1");
      const limit = "가".repeat(682) + "ab";
      setValue(field, limit + "c");
      section.open = false;
      query<HTMLButtonElement>(ui, "create-submit").focus();
      click(query(ui, "create-submit"));
      await flushAsync();
      expect(upload).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(section.open).toBe(true);
      expect(document.activeElement).toBe(field);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(field.getAttribute("aria-describedby")!)?.textContent).toContain("2,048");
      setValue(field, " " + limit + " ");
      expect(field.hasAttribute("aria-invalid")).toBe(false);
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].requirements[1].text).toBe(limit);
    } finally { ui.unmount(); }
  });

  it("적은 완료 조건이 있으면 기본 조건을 만들지 않는다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await fillAndSubmit(ui, "로그인 기능을 구현해 주세요.");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].requirements).toEqual([
      expect.objectContaining({ text: "Required outcome", verification_ids: [], human_check: false }),
    ]);
    ui.unmount();
  });

  it("시도 횟수를 실행 한도로 표시하지 않는다", async () => {
    await configuredClient();
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    try {
      await fillRequired(ui);
      expect(ui.container.textContent).not.toContain("할 일당 최대 시도");
      expect(query(ui, "create-run-settings-summary").textContent).not.toContain("시도");
    } finally {
      ui.unmount();
    }
  });

  it("시간 제한은 분으로 받아 ms로 보낸다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await fillRequired(ui);
    expect(ui.container.textContent).toContain("로컬 검증·통합 명령당 제한(분)");
    const minutes = query<HTMLInputElement>(ui, "create-time-limit");
    expect(minutes.value).toBe("60");
    setValue(minutes, "30");
    expect(query<HTMLElement>(ui, "create-run-settings-summary").textContent).toContain("30분");
    // 1분 미만·빈 값은 받지 않고, 벗어나면 마지막 값으로 되돌린다.
    setValue(minutes, "0");
    blur(minutes);
    expect(minutes.value).toBe("30");
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "느린 테스트 줄이기");
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].policy.run_time_limit_ms).toBe("1800000");
    ui.unmount();
  });

  it("시간 제한은 데몬 상한(120분)으로 자르고 지수 표기를 받지 않는다", async () => {
    const client = await configuredClient();
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await fillRequired(ui);
    const minutes = query<HTMLInputElement>(ui, "create-time-limit");
    expect(minutes.getAttribute("min")).toBe("1");
    expect(minutes.getAttribute("max")).toBe("120");
    const summary = () => query<HTMLElement>(ui, "create-run-settings-summary").textContent;
    // 상한을 넘는 거대한 값은 입력 중에 곧바로 상한으로 보인다.
    setValue(minutes, "99999999999999999999");
    expect(minutes.value).toBe("120");
    expect(summary()).toContain("120분");
    // 지수 표기는 값으로 받지 않고, 벗어나면 마지막으로 받은 값으로 되돌린다.
    setValue(minutes, "45");
    setValue(minutes, "1e3");
    expect(summary()).toContain("45분");
    blur(minutes);
    expect(minutes.value).toBe("45");
    // 상한 바로 위 값도 상한으로 맞추고, 벗어나도 그대로 상한이다.
    setValue(minutes, "121");
    blur(minutes);
    expect(minutes.value).toBe("120");
    expect(summary()).toContain("120분");
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "긴 작업");
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].policy.run_time_limit_ms).toBe("7200000");
    ui.unmount();
  });

  it("비용 상한은 소수 입력 모드를 요청하고 달러 기호가 있는 금액도 유지한다", async () => {
    await configuredClient();
    const ui = renderUi(<MissionCreate onClose={vi.fn()} />);
    try {
      await flushAsync(6);
      query<HTMLDetailsElement>(ui, "create-run-settings").open = true;
      const cost = query<HTMLInputElement>(ui, "create-cost-cap");
      expect(cost.getAttribute("inputmode")).toBe("decimal");
      for (const value of ["3.25", "$3.25"]) {
        setValue(cost, value);
        expect(cost.value).toBe(value);
        expect(query(ui, "create-run-settings-summary").textContent)
          .toContain(t("missions.create.costCapSummary", { cap: "3.25" }));
      }
    } finally { ui.unmount(); }
  });

  it("비용 상한 형식이 틀리면 실행 설정 요약에 금액 대신 오류를 보인다", async () => {
    await configuredClient();
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(6);
    const cost = query<HTMLInputElement>(ui, "create-cost-cap");
    const summary = () => query<HTMLElement>(ui, "create-run-settings-summary").textContent;
    setValue(cost, "abc");
    expect(summary()).toContain(t("missions.create.costCapInvalidSummary"));
    expect(summary()).not.toContain("$abc");
    setValue(cost, "5.00");
    expect(summary()).toContain(t("missions.create.costCapSummary", { cap: "5.00" }));
    // 달러 기호를 붙여 써도 요약은 $를 한 번만 쓴다.
    setValue(cost, "$5");
    expect(summary()).toContain(t("missions.create.costCapSummary", { cap: "5" }));
    expect(summary()).not.toContain("$$");
    setValue(cost, "");
    expect(summary()).toContain(t("missions.create.costCapNone"));
    ui.unmount();
  });
});

describe("MissionCreate 안내 문구", () => {
  it("관제 목표 예시는 바꿀 부분만 선택하고 직접 입력한 뒤에는 덮어쓰지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    await saveTeam(client);
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onBackToFleet={vi.fn()} onClose={vi.fn()} />);
    try {
      await flushAsync();
      const goal = query<HTMLTextAreaElement>(ui, "create-goal");
      const jump = (to: string) => ui.container.querySelector<HTMLButtonElement>(`[data-jump="${to}"]`)!;
      const example = (kind: string) => ui.container.querySelector<HTMLButtonElement>(`[data-example="${kind}"]`)!;
      const submit = query<HTMLButtonElement>(ui, "create-submit");
      expect(jump("team").textContent).toContain("Test team");
      expect(submit.textContent).toBe(t("missions.create.enterGoal"));
      click(submit);
      expect(document.activeElement).toBe(goal);
      expect(jump("mission").hasAttribute("data-ready")).toBe(false);
      click(example("bug"));
      expect(document.activeElement).toBe(goal);
      expect(goal.value.slice(goal.selectionStart, goal.selectionEnd)).toBe(t("missions.example.bug.subject"));
      expect(jump("mission").hasAttribute("data-ready")).toBe(true);
      click(ui.container.querySelector(".mission-goal-examples .link"));
      expect(goal.value).toBe("");
      click(example("add"));
      setValue(goal, "결제 내역 필터를 추가해 줘.");
      expect(example("review")).toBeNull();
      expect(jump("mission").textContent).toContain(t("missions.create.goalEntered"));
      expect(submit.textContent).toBe(t("missions.create.startTask"));
      click(jump("folder"));
      expect(query<HTMLDetailsElement>(ui, "create-location").open).toBe(true);
      expect(document.activeElement).toBe(query(ui, "create-repo"));
      setValue(query(ui, "create-repo"), "");
      expect(submit.textContent).toBe(t("missions.create.chooseFolder"));
      click(submit);
      expect(document.activeElement).toBe(query(ui, "create-repo"));
      setValue(query(ui, "create-repo"), "/work/payments");
      expect(jump("folder").textContent).toContain("payments");
      expect(jump("folder").title).toBe("/work/payments");
      expect(jump("folder").hasAttribute("data-ready")).toBe(false);
      click(jump("team"));
      expect(document.activeElement).toBe(query(ui, "create-team"));
      click(jump("access"));
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-plan-choice input:checked"));
      click(jump("mission"));
      expect(document.activeElement).toBe(goal);
      expect(goal.value).toBe("결제 내역 필터를 추가해 줘.");
      expect(create).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("어디서 열든 단계 칩이 있는 화면 하나이고, 목표 바이트 수는 한도의 90%부터만 보인다", async () => {
    await configuredClient();
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(6);
    expect(query<HTMLElement>(ui, "create-subtitle")).toBeNull();
    expect(query<HTMLElement>(ui, "mission-create").classList.contains("mission-create-fleet")).toBe(true);
    expect([...ui.container.querySelectorAll(".mission-jump [data-jump]")].map(node => node.getAttribute("data-jump")))
      .toEqual(["mission", "folder", "team", "access"]);
    const goal = query<HTMLTextAreaElement>(ui, "create-goal");
    setValue(goal, "짧은 목표");
    expect(query<HTMLElement>(ui, "create-goal-bytes")).toBeNull();
    setValue(goal, "a".repeat(Math.floor(MISSION_TEXT_MAX_BYTES * 0.9) - 1));
    expect(query<HTMLElement>(ui, "create-goal-bytes")).toBeNull();
    setValue(goal, "a".repeat(Math.ceil(MISSION_TEXT_MAX_BYTES * 0.9)));
    const counter = query<HTMLElement>(ui, "create-goal-bytes");
    expect(counter.textContent).toContain(MISSION_TEXT_MAX_BYTES.toLocaleString());
    const prompt = () => document.getElementById(goal.getAttribute("aria-labelledby") ?? "")?.textContent;
    expect(prompt()).toBe(t("missions.create.taskPrompt"));
    expect(document.getElementById(goal.getAttribute("aria-describedby") ?? "")).toBe(counter);
    setValue(goal, "짧게 수정한 목표");
    expect(prompt()).toBe(t("missions.create.taskPrompt"));
    expect(goal.hasAttribute("aria-describedby")).toBe(false);
    ui.unmount();
  });

  it.each([
    ["git_unavailable", "INVALID_STATE", "missions.error.reason.gitUnavailable", "retry"],
    ["no_commits", "INVALID_ARGUMENT", "missions.error.reason.noCommits", "retry"],
    ["not_a_repository", "INVALID_ARGUMENT", "missions.error.reason.notRepository", null],
  ] as const)("저장소 확인 오류 %s는 사람 문장으로 보이고 가능한 행동만 붙인다", async (reason, code, key, action) => {
    const client = await configuredClient();
    const inspect = vi.spyOn(client, "repositoryInspect")
      .mockRejectedValueOnce(new RpcClientError(code, `git said ${reason}`, false, { reason_code: reason }));
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/app" />);
    await flushAsync(6);
    const error = query<HTMLElement>(ui, "create-repo-error");
    if (reason === "not_a_repository") {
      const path = query<HTMLInputElement>(ui, "create-repo");
      expect(path.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(path.getAttribute("aria-describedby")!)).toBe(error);
    }
    expect(error.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t(key));
    const button = error.querySelector<HTMLButtonElement>("[data-testid=mission-error-action]");
    if (action === null) {
      expect(button).toBeNull();
    } else {
      expect(button?.getAttribute("data-action")).toBe(action);
      click(button!);
      await flushAsync(6);
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(query<HTMLElement>(ui, "create-repo-error")).toBeNull();
      expect(query<HTMLElement>(ui, "create-repo-status").textContent).toContain("/work/app");
    }
    ui.unmount();
  });
});

describe("MissionCreate 시작 실패 뒤 중복 생성 방지", () => {
  it("탭을 못 열면 다시 시작은 같은 작업만 시작하고 설정 이동 시 다시 탭을 연다", async () => {
    vi.spyOn(useWorkbenchStore.getState(), "openMissionTab").mockReturnValueOnce(null);
    const client = await configuredClient();
    const originalControl = client.missionControl.bind(client);
    client.missionControl = async (params: MissionControlParams) => {
      if (params.action === "start") throw new RpcClientError("INVALID_STATE", "still failing");
      return originalControl(params);
    };
    const create = vi.spyOn(client, "missionCreate");
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    await fillAndSubmit(ui, "중복 없이 시작");
    expect(create).toHaveBeenCalledTimes(1);
    expect(query<HTMLElement>(ui, "create-submit")).toBeNull();
    expect(query<HTMLElement>(ui, "create-submit-reason").textContent).toBe(t("missions.create.submitReason.created"));
    for (const id of ["create-goal", "create-repo", "create-team", "create-req-0", "create-review-skip", "create-parallel"]) {
      expect(query<HTMLInputElement>(ui, id).disabled).toBe(true);
    }

    const submittedTeam = query<HTMLSelectElement>(ui, "create-team").value;
    const other = await saveTeam(client, "나중에 저장한 팀");
    ui.rerender(<MissionCreate onClose={onClose} initialTemplateId={other.id} selectTemplate openRequest={{}} />);
    await flushAsync();
    expect(query<HTMLSelectElement>(ui, "create-team").value).toBe(submittedTeam);
    expect(useWorkbenchStore.getState().toast).toBe(t("missions.teamPicker.keepPending"));

    click(query<HTMLButtonElement>(ui, "create-retry-start"));
    await flushAsync(20);
    click(query<HTMLButtonElement>(ui, "create-retry-start"));
    await flushAsync(20);
    expect(create).toHaveBeenCalledTimes(1);
    expect(client.missions).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();

    const settings = [...ui.container.querySelectorAll("button")].find((button) => button.textContent === t("missions.settings.manage"))!;
    click(settings);
    await flushAsync(2);
    expect(onClose).toHaveBeenCalledTimes(1);
    const state = useWorkbenchStore.getState();
    expect(state.tabs.some((tab) => tab.kind === "mission" && tab.missionId === client.missions[0].id)).toBe(true);
    expect(state.page).toBe("settings");
    expect(state.toast).toBe(t("missions.create.draftKeptTab"));
    ui.unmount();
  });

  it("만든 작업이 없으면 설정 열기는 탭을 열지 않는다", async () => {
    await configuredClient();
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    await flushAsync(6);
    click([...ui.container.querySelectorAll("button")].find((button) => button.textContent === t("missions.settings.manage"))!);
    expect(onClose).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().page).toBe("settings");
    expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
    expect(useWorkbenchStore.getState().toast).toBeNull();
    ui.unmount();
  });

  it.each([1, 3])("탭 상한에서 base_changed 후 다시 만들기를 %i회 눌러도 기존 draft 취소와 재생성은 한 번씩만 한다", async clicks => {
    vi.spyOn(useWorkbenchStore.getState(), "openMissionTab").mockReturnValueOnce(null).mockReturnValueOnce(null);
    const client = await configuredClient();
    const originalControl = client.missionControl.bind(client);
    let failed = false;
    const control = vi.fn(async (params: MissionControlParams) => {
      if (params.action === "start" && !failed) {
        failed = true;
        throw new RpcClientError("INVALID_STATE", "repository HEAD changed", false, { reason_code: "base_changed" });
      }
      return originalControl(params);
    });
    client.missionControl = control;
    const inspect = vi.spyOn(client, "repositoryInspect");
    const create = vi.spyOn(client, "missionCreate");
    const onClose = vi.fn();
    const ui = renderUi(<MissionCreate onClose={onClose} />);
    await fillRequired(ui);
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "결제 리팩터링");
    const submit = query<HTMLButtonElement>(ui, "create-submit");
    submit.focus();
    click(submit);
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(1);
    const startError = query<HTMLElement>(ui, "start-error");
    expect(document.activeElement === startError).toBe(true);
    expect(startError.querySelector('[role="alert"]')?.textContent).toContain(t("missions.create.startFailedLead"));
    expect(startError.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.reason.baseChanged"));
    // 같은 작업을 다시 시작해도 같은 이유로 거절된다 — 주 버튼은 잠그고 다시 만들기를 권한다.
    expect(query<HTMLButtonElement>(ui, "create-retry-start").disabled).toBe(true);
    const recreate = query<HTMLButtonElement>(ui, "create-recreate-head");
    expect(recreate.textContent).toBe(t("missions.create.recreateHead"));
    const firstId = ((await create.mock.results[0].value) as MutationResult).mission_id;
    const inspectsBefore = inspect.mock.calls.length;

    act(() => {
      for (let i = 0; i < clicks; i++) recreate.click();
    });
    expect(recreate.disabled).toBe(true);
    await flushAsync(60);
    expect(control.mock.calls.filter(([params]) => params.action === "cancel")).toHaveLength(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "cancel", mission_id: firstId }));
    expect(inspect.mock.calls.length).toBeGreaterThan(inspectsBefore);
    expect(create).toHaveBeenCalledTimes(2);
    const [first, second] = create.mock.calls.map(([params]) => params);
    expect(second.title).toBe(first.title);
    expect(second.requirements.map((requirement) => requirement.text)).toEqual(["Required outcome"]);
    expect(second.role_bindings).toEqual(first.role_bindings);
    expect(second.policy).toEqual(first.policy);
    expect(second.request_id).not.toBe(first.request_id);
    expect(client.missions.find((mission) => mission.id === firstId)?.state).toBe("cancelled");
    expect(client.missions.filter((mission) => mission.state === "running")).toHaveLength(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    ui.unmount();
  });
});

describe("MissionCreate 검증 미지원 OS", () => {
  it.each([false, true])("초안을 다시 열면 같은 저장소에서만 사용자 확인 해제를 유지한다 (저장소 교체 %s)", async replaced => {
    const client = await configuredClient();
    const repo = { ...await client.repositoryInspect({ path: "/fixture" }), verification_supported: false };
    const inspect = vi.spyOn(client, "repositoryInspect").mockResolvedValue(repo);
    const create = vi.spyOn(client, "missionCreate");
    const open = () => renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
    let ui = open();
    try {
      await flushAsync(8);
      setValue(query(ui, "create-goal"), "문서 검토");
      setValue(query(ui, "create-req-0"), "내용 확인");
      const human = query<HTMLInputElement>(ui, "create-req-human-0");
      expect(human.checked).toBe(true);
      click(human);
      expect(human.checked).toBe(false);
      ui.unmount();
      if (replaced) inspect.mockResolvedValue({ ...repo, repository_id: newRequestId() });
      ui = open();
      await flushAsync(8);
      expect(query<HTMLInputElement>(ui, "create-req-human-0").checked).toBe(replaced);
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0][0].requirements).toMatchObject([
        { text: "내용 확인", verification_ids: [], human_check: replaced },
      ]);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each([false, true])("제출 시 처음 확인한 검증 미지원 기본값과 사용자가 직접 해제한 값을 구분한다 (직접 해제 %s)", async unchecked => {
    const client = await configuredClient();
    const repo = await client.repositoryInspect({ path: "/fixture" });
    const inspect = vi.spyOn(client, "repositoryInspect").mockResolvedValue({ ...repo, verification_supported: !unchecked });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" initialGoal="문서 검토" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-req-0"), "내용 확인");
      const human = query<HTMLInputElement>(ui, "create-req-human-0");
      expect(human.checked).toBe(unchecked);
      if (unchecked) click(human);
      expect(human.checked).toBe(false);
      inspect.mockResolvedValue({ ...repo, verification_supported: false });
      click(query(ui, "create-submit"));
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      expect(human.checked).toBe(!unchecked);
      expect(create.mock.calls[0][0].requirements).toMatchObject([
        { text: "내용 확인", verification_ids: [], human_check: !unchecked },
      ]);
    } finally { ui.unmount(); client.dispose(); }
  });

  it("일반 미션 제출 중 검증 지원이 사라져도 선택한 명령을 직접 해제하기 전에는 재제출을 막는다", async () => {
    const client = await configuredClient();
    const repo = await client.repositoryInspect({ path: "/fixture" });
    const { command } = await client.verificationSave({
      request_id: newRequestId(), expected_revision: "0",
      command: { id: newRequestId(), revision: "0", repository_id: repo.repository_id, title: "검사", program: "fixture",
        argv: [], cwd_relative: "", timeout_ms: 300000, env_profile_ref: null, allowed_network: false },
    });
    const inspect = vi.spyOn(client, "repositoryInspect").mockResolvedValue(repo);
    const create = vi.spyOn(client, "missionCreate");
    const upload = vi.spyOn(client, "artifactBegin");
    const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" initialGoal="문서 검토" onClose={vi.fn()} />);
    try {
      await flushAsync(8);
      setValue(query(ui, "create-req-0"), "검증 통과");
      const select = query<HTMLSelectElement>(ui, "create-req-verification-0");
      setValue(select, command.id);
      click(query(ui, "create-add-req"));
      setValue(query(ui, "create-req-1"), "내용 확인");
      inspect.mockResolvedValue({ ...repo, verification_supported: false });
      const submit = query(ui, "create-submit");
      const human = query<HTMLInputElement>(ui, "create-req-human-0");
      for (let attempt = 0; attempt < 2; attempt++) {
        click(submit);
        await flushAsync(20);
        expect(select.value).toBe(command.id);
        expect(select.getAttribute("aria-invalid")).toBe("true");
        expect(select.disabled).toBe(false);
        expect(human.checked).toBe(false);
        expect(query<HTMLInputElement>(ui, "create-req-human-1").checked).toBe(true);
        expect(upload).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      }
      setValue(select, "");
      expect(human.checked).toBe(true);
      expect(select.hasAttribute("aria-invalid")).toBe(false);
      click(submit);
      await flushAsync(60);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0][0].requirements).toMatchObject([
        { text: "검증 통과", verification_ids: [], human_check: true },
        { text: "내용 확인", verification_ids: [], human_check: true },
      ]);
    } finally { ui.unmount(); client.dispose(); }
  });

  it("검증 명령 선택을 막고 안내하며, 조건은 사용자 확인을 기본으로 둔다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "repositoryInspect").mockResolvedValue({
      repository_id: "repo-win",
      canonical_path: "/work/win",
      head_oid: "b".repeat(40),
      clean: true,
      dirty_paths: [],
      verification_supported: false,
    });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/win" />);
    await flushAsync(8);
    expect(query<HTMLElement>(ui, "create-verification-unsupported").textContent).toBe(t("missions.create.verificationUnsupportedOs"));
    expect(query<HTMLSelectElement>(ui, "create-req-verification-0").disabled).toBe(true);
    expect(query<HTMLInputElement>(ui, "create-req-human-0").checked).toBe(true);
    click(query<HTMLButtonElement>(ui, "create-add-req"));
    expect(query<HTMLInputElement>(ui, "create-req-human-1").checked).toBe(true);
    setValue(query<HTMLInputElement>(ui, "create-req-0"), "로그인이 된다");
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "로그인 수정");
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].requirements).toEqual([
      expect.objectContaining({ text: "로그인이 된다", verification_ids: [], human_check: true }),
    ]);
    ui.unmount();
  });

  it("검증을 지원하는 저장소에서는 선택을 막지 않고 사용자 확인을 강제로 켜지 않는다", async () => {
    const client = await configuredClient();
    vi.spyOn(client, "repositoryInspect").mockResolvedValue({
      repository_id: "repo-mac", canonical_path: "/work/mac", head_oid: "b".repeat(40), clean: true, dirty_paths: [], verification_supported: true,
    });
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/mac" />);
    await flushAsync(8);
    expect(query<HTMLElement>(ui, "create-verification-unsupported")).toBeNull();
    expect(query<HTMLSelectElement>(ui, "create-req-verification-0").disabled).toBe(false);
    expect(query<HTMLInputElement>(ui, "create-req-human-0").checked).toBe(false);
    ui.unmount();
  });
});

describe("MissionCreate 리뷰 포함/생략(빠른 모드)", () => {
  it("기본은 리뷰 포함 — 생략하면 reviewer 없이 시작할 수 있고 정책·역할 연결에서 reviewer를 뺀다", async () => {
    const client = installMockClient();
    const model = { ...compatibleBinding(), label: "Model", program: "/fixture", model_id: "fixture" };
    const disabled = { ...compatibleBinding(), label: "Disabled reviewer", program: "/fixture", model_id: "off", enabled: false };
    await saveMixedTeam(client, { lead: model, builder: model, reviewer: disabled, integrator: model });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(8);
    const review = query<HTMLElement>(ui, "create-review-mode");
    // 리뷰 방식은 실행 설정 안에서 필요할 때 바꾼다.
    expect(review.closest("details")?.dataset.testid).toBe("create-run-settings");
    expect(query<HTMLInputElement>(ui, "create-review-include").checked).toBe(true);
    expect(ui.container.querySelectorAll(".mission-binding-missing")).toHaveLength(1);
    expect(ui.container.querySelector(".mission-binding-missing")?.textContent).toContain(t("missions.role.reviewer"));
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(true);

    expect(query(ui, "create-team-preview").textContent).toContain("Disabled reviewer");
    click(query<HTMLInputElement>(ui, "create-review-skip"));
    expect(query(ui, "create-team-preview").textContent).not.toContain("Disabled reviewer");
    await flushAsync(2);
    expect(query<HTMLInputElement>(ui, "create-review-skip").checked).toBe(true);
    expect(ui.container.querySelectorAll(".mission-binding-missing")).toHaveLength(0);
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);

    setValue(query<HTMLInputElement>(ui, "create-repo"), "/fixture");
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "빠르게 고치기");
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(1);
    const params = create.mock.calls[0][0];
    expect(params.policy.require_independent_review).toBe(false);
    expect(params.policy.allowed_roles).toEqual(["lead", "builder", "integrator"]);
    expect(params.role_bindings.map((entry) => entry.role)).toEqual(["lead", "builder", "integrator"]);
    ui.unmount();
  });

  it("리뷰 생략 팀은 생략을 기본으로 고르고 lead·builder만 검사한다(Integrator 없음은 정보 한 줄)", async () => {
    const client = installMockClient();
    const model = { ...compatibleBinding(), label: "Model", program: "/fixture", model_id: "fixture" };
    await saveMixedTeam(client, { lead: model, builder: model }, (policy) => ({ ...policy, require_independent_review: false }));
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(8);
    expect(query<HTMLInputElement>(ui, "create-review-skip").checked).toBe(true);
    expect(ui.container.querySelectorAll(".mission-binding-missing")).toHaveLength(0);
    // Integrator가 없는 팀 — 막지 않고 충돌 때 쓸 수 있는 방법만 알린다.
    expect(query<HTMLElement>(ui, "create-no-integrator").textContent).toBe(t("missions.create.noIntegrator"));
    // 리뷰 포함으로 바꾸면 reviewer만 모자라다 — integrator는 데몬과 같이 선택 역할이다.
    click(query<HTMLInputElement>(ui, "create-review-include"));
    await flushAsync(2);
    expect([...ui.container.querySelectorAll(".mission-binding-missing")].map((node) => node.textContent).join(" ")).toContain(t("missions.role.reviewer"));
    expect(ui.container.querySelectorAll(".mission-binding-missing")).toHaveLength(1);
    click(query<HTMLInputElement>(ui, "create-review-skip"));
    await flushAsync(2);
    setValue(query<HTMLInputElement>(ui, "create-repo"), "/fixture");
    setValue(query<HTMLTextAreaElement>(ui, "create-goal"), "리뷰 없이");
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(60);
    expect(create.mock.calls[0][0].role_bindings.map((entry) => entry.role)).toEqual(["lead", "builder"]);
    expect(create.mock.calls[0][0].policy).toMatchObject({ require_independent_review: false, allowed_roles: ["lead", "builder"] });
    ui.unmount();
  });

  it("실험적 연결이 팀에 있으면 역할 점검 아래에 한 줄로 알린다", async () => {
    const client = installMockClient();
    const experimental = compatibleBinding();
    for (const key of Object.keys(experimental.capabilities) as Array<keyof Binding["capabilities"]>) {
      experimental.capabilities[key] = { supported: true, reason_code: "experimental_opt_in" };
    }
    const model = { ...experimental, label: "Experimental", program: "/fixture", model_id: "fixture", experimental_version: "2.1.300" };
    await saveMixedTeam(client, { lead: model, builder: model, reviewer: model, integrator: model });
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(8);
    expect(query<HTMLElement>(ui, "create-experimental").textContent).toBe(t("missions.create.experimentalIncluded"));
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
    ui.unmount();
  });

  it("선택 기능만 동의로 열린 연결은 실험적 연결로 세지 않는다", async () => {
    // 11 §8: 역할이 맡는 할 일에 필요한 기능(structured_result·events·cancel·읽기/쓰기)만 본다.
    const client = installMockClient();
    const optional = compatibleBinding();
    optional.capabilities.steer = { supported: true, reason_code: "experimental_opt_in" };
    optional.capabilities.resume = { supported: true, reason_code: "experimental_opt_in" };
    const model = { ...optional, label: "Optional", program: "/fixture", model_id: "fixture" };
    await saveMixedTeam(client, { lead: model, builder: model, reviewer: model, integrator: model });
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(8);
    expect(query<HTMLElement>(ui, "create-experimental")).toBeNull();
    expect(query<HTMLButtonElement>(ui, "create-submit").disabled).toBe(false);
    ui.unmount();
  });

  it("검증된 연결만 있으면 실험적 연결 안내가 없다", async () => {
    await configuredClient();
    const ui = renderUi(<MissionCreate onClose={() => undefined} />);
    await flushAsync(8);
    expect(query<HTMLElement>(ui, "create-experimental")).toBeNull();
    // 네 역할 팀은 Integrator가 있으므로 충돌 해결 안내가 없다.
    expect(query<HTMLElement>(ui, "create-no-integrator")).toBeNull();
    ui.unmount();
  });
});

describe("MissionCreate 후속 작업(계약 E)", () => {
  it.each([
    ["follow_up_not_accepted", "the previous mission does not exist", "같은 저장소", "same repository"],
    ["follow_up_base_mismatch", "the accepted result commit is no longer reachable in this repository", "찾을 수 없", "unavailable"],
  ] as const)("%s 거절 후 확정 결과에서 시작한다고 표시하지 않고 복구 방법을 안내한다", async (reason, detail, ko, en) => {
    const client = await configuredClient();
    const previous = fakeMission({ state: "completed", accepted_at: "2026-09-16T00:00:00.000Z", repository_path: "/fixture" });
    const candidate = fakeCandidate(previous.id);
    previous.candidate_id = candidate.id;
    seedStore({ missions: [previous], candidates: [candidate] });
    const create = vi.spyOn(client, "missionCreate").mockRejectedValue(
      new RpcClientError("INVALID_ARGUMENT", detail, false, { reason_code: reason }),
    );
    const original = useI18nStore.getState().language;
    try {
      for (const language of ["ko", "en"] as const) {
        useI18nStore.setState({ language });
        const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" initialGoal="이어서 작업"
          followUpOf={previous.id} onClose={vi.fn()} />);
        try {
          await flushAsync(8);
          expect(query(ui, "create-follow-up-base")).not.toBeNull();
          click(query(ui, "create-submit"));
          await flushAsync(60);
          expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ follow_up_of: previous.id }));
          const error = query(ui, "create-error");
          expect(error.querySelector('[role="alert"] p')?.textContent).toContain(language === "ko" ? ko : en);
          expect(error.querySelector("details")?.textContent).toContain(detail);
          expect(query(ui, "create-follow-up-base")).toBeNull();
          expect(query(ui, "create-follow-up-fallback")).toBeNull();
          expect(query<HTMLTextAreaElement>(ui, "create-goal").value).toBe("이어서 작업");
        } finally { ui.unmount(); }
      }
      expect(create).toHaveBeenCalledTimes(2);
    } finally { useI18nStore.setState({ language: original }); }
  });

  it("확정된 이전 작업의 결과 commit을 base로 보이고 follow_up_of와 함께 보낸다 — HEAD·변경 경고는 없다", async () => {
    const client = await configuredClient();
    const previous = fakeMission({ state: "completed", accepted_at: "2026-09-16T00:00:00.000Z", repository_id: "repo-follow", repository_path: "/work/app" });
    const candidate = fakeCandidate(previous.id, { commit_oid: `abc1234${"0".repeat(33)}` });
    previous.candidate_id = candidate.id;
    seedStore({ missions: [previous], candidates: [candidate] });
    vi.spyOn(client, "repositoryInspect").mockResolvedValue({
      repository_id: "repo-follow", canonical_path: "/work/app", head_oid: "c".repeat(40), clean: false, dirty_paths: ["notes.txt"], verification_supported: true,
    });
    // 이 테스트의 대상은 폼이 무엇을 보내는가다. mock의 follow-up 검증은
    // seedStore로는 만족시킬 수 없어(mock 자체 missionStates만 안다 — 계약 자체는
    // mockClient.test.ts가 다룬다) 성공 응답만 대신 주고 보낸 파라미터를 본다.
    const create = vi.spyOn(client, "missionCreate").mockResolvedValue({
      mission_id: "m-follow-up", revision: "1", event_seq: "1", entity_ids: [],
    });
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/app" initialGoal="이어서 작업" followUpOf={previous.id} />);
    await flushAsync(8);
    expect(query<HTMLElement>(ui, "create-follow-up-base").textContent).toBe(t("missions.create.followUpBase", { commit: "abc1234" }));
    expect(query<HTMLElement>(ui, "create-repo-dirty")).toBeNull();
    expect(query<HTMLElement>(ui, "create-repo-status").textContent).not.toContain("c".repeat(12));
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(60);
    expect(query<HTMLElement>(ui, "create-error")).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ expected_base_oid: candidate.commit_oid, follow_up_of: previous.id, repository_path: "/work/app" });
    // 저장소가 더러워도 후속 작업은 include_uncommitted를 보내지 않는다(데몬이 follow_up_snapshot으로 거절).
    expect(Object.prototype.hasOwnProperty.call(create.mock.calls[0][0], "include_uncommitted")).toBe(false);
    ui.unmount();
  });

  it("store에 없는 이전 작업은 동기화 기록 없이 한 번만 읽어 base를 정한다(전체 동기화 대상으로 만들지 않는다)", async () => {
    const client = await configuredClient();
    const previous = fakeMission({ state: "completed", accepted_at: "2026-09-16T00:00:00.000Z", repository_id: "repo-follow", repository_path: "/work/app" });
    const candidate = fakeCandidate(previous.id, { commit_oid: `def5678${"0".repeat(33)}` });
    previous.candidate_id = candidate.id;
    vi.spyOn(client, "repositoryInspect").mockResolvedValue({
      repository_id: "repo-follow", canonical_path: "/work/app", head_oid: "c".repeat(40), clean: true, dirty_paths: [], verification_supported: true,
    });
    const original = useMissionStore.getState();
    const peek = vi.fn(async () => {
      seedStore({ missions: [previous], candidates: [candidate] });
      return true;
    });
    const sync = vi.fn(async () => undefined);
    useMissionStore.setState({ peekMission: peek, syncMission: sync });
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/app" initialGoal="이어서" followUpOf={previous.id} />);
    try {
      await flushAsync(8);
      expect(peek).toHaveBeenCalledWith(previous.id);
      expect(sync).not.toHaveBeenCalledWith(previous.id);
      expect(query<HTMLElement>(ui, "create-follow-up-base").textContent).toBe(t("missions.create.followUpBase", { commit: "def5678" }));
      expect(useMissionStore.getState().sync[previous.id]).toBeUndefined();
    } finally {
      ui.unmount();
      useMissionStore.setState({ peekMission: original.peekMission, syncMission: original.syncMission });
    }
  });

  it("이전 작업이 확정되지 않았으면 현재 HEAD에서 시작한다고 알리고 follow_up_of 키 없이 보낸다", async () => {
    const client = await configuredClient();
    const previous = fakeMission({ state: "failed", repository_path: "/fixture" });
    seedStore({ missions: [previous] });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/fixture" initialGoal="다시" followUpOf={previous.id} />);
    await flushAsync(8);
    expect(query<HTMLElement>(ui, "create-follow-up-fallback").textContent).toBe(t("missions.create.followUpNotAccepted"));
    expect(query<HTMLElement>(ui, "create-follow-up-base")).toBeNull();
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(60);
    expect(create.mock.calls[0][0]).toMatchObject({ expected_base_oid: "b".repeat(40) });
    // 구 데몬(deny_unknown_fields) 호환 — 후속 작업이 아니면 키 자체를 보내지 않는다.
    expect(Object.prototype.hasOwnProperty.call(create.mock.calls[0][0], "follow_up_of")).toBe(false);
    ui.unmount();
  });

  it("다른 저장소를 확인하면 이전 결과를 쓰지 않는다", async () => {
    const client = await configuredClient();
    const previous = fakeMission({ state: "completed", accepted_at: "2026-09-16T00:00:00.000Z", repository_id: "repo-follow", repository_path: "/work/app" });
    const candidate = fakeCandidate(previous.id);
    previous.candidate_id = candidate.id;
    seedStore({ missions: [previous], candidates: [candidate] });
    const create = vi.spyOn(client, "missionCreate");
    const ui = renderUi(<MissionCreate onClose={() => undefined} initialRepositoryPath="/work/other" initialGoal="다른 곳" followUpOf={previous.id} />);
    await flushAsync(8);
    expect(query<HTMLElement>(ui, "create-follow-up-other-repo").textContent).toBe(t("missions.create.followUpOtherRepository"));
    click(query<HTMLButtonElement>(ui, "create-submit"));
    await flushAsync(60);
    expect(create.mock.calls[0][0]).toMatchObject({ expected_base_oid: "b".repeat(40) });
    // 구 데몬(deny_unknown_fields) 호환 — 후속 작업이 아니면 키 자체를 보내지 않는다.
    expect(Object.prototype.hasOwnProperty.call(create.mock.calls[0][0], "follow_up_of")).toBe(false);
    ui.unmount();
  });
});
