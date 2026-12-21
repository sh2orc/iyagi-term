/**
 * 디스패치가 `capability_resource_policy`로 막은 할 일: 실행 상세 알림과 팀 목록의 짧은 이유가
 * 기능 미검증("설치를 확인하거나 호환되는 모델로")으로 넘어가지 않고 연결을 다시 저장하라고 안내한다.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore, t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RESOURCE_POLICY_BLOCKED } from "./bindingSupport";
import { RunDetail } from "./RunDetail";
import { TeamList } from "./TeamList";
import { click, compatibleBinding, fakeMission, fakeTask, installMockClient, renderUi, resetAllMissionState, seedStore } from "./testSupport";

const MISSION_ID = "mission-resource-policy";
/** 기능 미검증 안내에만 있는 흔적. */
const INSTALLATION_ADVICE = { ko: "설치를 확인", en: "Check installation" } as const;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});
afterEach(() => vi.unstubAllGlobals());

it.each(["ko", "en"] as const)("%s 실행 상세: 정책 차단은 연결 다시 저장 안내와 설정·모델 변경 버튼을 보인다", (language) => {
  useI18nStore.setState({ language });
  const client = installMockClient();
  const mission = fakeMission({ id: MISSION_ID });
  const binding = compatibleBinding();
  mission.policy.allowed_binding_ids = [binding.id];
  const task = fakeTask(MISSION_ID, "blocked", {
    blocked_code: RESOURCE_POLICY_BLOCKED,
    binding_id: binding.id,
    attempt_count: 0,
    active_run_id: null,
  });
  seedStore({ missions: [mission], tasks: [task] });
  client.bindingList = vi.fn(async () => ({ bindings: [binding] }));
  const previous = useWorkbenchStore.getState();
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="exec" onDetailTabChange={() => {}} />);
  try {
    expect(ui.container.querySelector("[data-testid=activity-empty]")?.textContent).toBe(t("missions.detail.activityNoRun"));
    const notice = ui.container.querySelector("[data-testid=capability-notice]");
    expect(notice, "the waiting notice is shown").not.toBeNull();
    expect(notice!.textContent).toContain(t("missions.notice.resourcePolicyWaiting"));
    expect(notice!.textContent).toContain(t("missions.compatibility.resourcePolicyWaiting"));
    expect(notice!.textContent).not.toContain(t("missions.compatibility.waiting"));
    expect(notice!.textContent).not.toContain(INSTALLATION_ADVICE[language]);
    const actions = notice!.querySelector('[role="group"]');
    expect(actions?.getAttribute("aria-labelledby")).toBe(notice!.querySelector("[data-testid=capability-notice-line]")!.id);
    expect(actions!.querySelector("[data-testid=capability-change-model]")).not.toBeNull();
    click(actions!.querySelector("[data-testid=capability-open-settings]"));
    expect(useWorkbenchStore.getState()).toMatchObject({
      page: "settings", settingsGroup: "missions", settingsBindingId: binding.id,
      settingsBindingOrigin: { missionId: mission.id, taskId: task.id },
    });
  } finally {
    ui.unmount();
    useWorkbenchStore.setState(previous);
  }
});

it.each(["ko", "en"] as const)("%s 팀 목록: 짧은 이유가 '호환성 확인 필요'로 넘어가지 않는다", (language) => {
  useI18nStore.setState({ language });
  seedStore({
    missions: [fakeMission({ id: MISSION_ID })],
    tasks: [fakeTask(MISSION_ID, "blocked", { title: "API 구현", blocked_code: RESOURCE_POLICY_BLOCKED, active_run_id: null })],
  });
  const ui = renderUi(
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
  try {
    expect(ui.container.textContent).toContain(t("missions.blocked.resourcePolicy"));
    expect(ui.container.textContent).not.toContain(t("missions.compatibility.short"));
    expect(ui.container.textContent).not.toContain(t("missions.blocked.capability"));
  } finally {
    ui.unmount();
  }
});
