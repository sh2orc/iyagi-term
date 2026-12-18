import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { MissionTeamEditor } from "./MissionTeamEditor";
import {
  click, compatibleBinding, fakeMission, flushAsync, installMockClient, renderUi,
  resetAllMissionState, seedStore, setValue,
} from "./testSupport";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});
afterEach(() => vi.unstubAllGlobals());

it("팀 편집을 처음 열 때 활성 연결이 없으면 빈 선택지 대신 설정 안내에 초점을 둔다", async () => {
  const client = installMockClient();
  client.bindingList = vi.fn(async () => ({ bindings: [] }));
  const mission = fakeMission({ state: "paused" });
  seedStore({ missions: [mission] });
  (document.activeElement as HTMLElement | null)?.blur();
  const ui = renderUi(<MissionTeamEditor mission={mission} onClose={() => undefined} />);
  try {
    await flushAsync();
    const notice = ui.container.querySelector('[data-testid="team-no-bindings"]')!;
    expect(notice.textContent).toBe(t("missions.error.reason.bindingsMissing"));
    expect(notice.getAttribute("role")).toBe("status");
    expect(document.activeElement === notice).toBe(true);
    expect(ui.container.querySelector<HTMLButtonElement>('[data-testid="team-save"]')!.disabled).toBe(true);
  } finally {
    ui.unmount();
  }
});

it("retries a failed model list without presenting it as an empty list", async () => {
  const client = installMockClient();
  const model = compatibleBinding();
  const mission = fakeMission();
  mission.role_bindings = [
    { role: "lead", primary_binding_id: model.id, fallback_binding_ids: [] },
    { role: "builder", primary_binding_id: model.id, fallback_binding_ids: [] },
  ];
  seedStore({ missions: [mission] });
  let finish!: (result: { bindings: typeof model[] }) => void;
  client.bindingList = vi.fn()
    .mockRejectedValueOnce(new Error("network unavailable"))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    // 저장 안내용 빈 라이브 영역은 조회가 끝난 뒤에도 유지된다.
    const statusMessages = () => Array.from(ui.container.querySelectorAll('[role="status"]'),
      node => node.textContent).filter(Boolean);
    expect(statusMessages()).toEqual([t("missions.detail.reassignLoading")]);
    await flushAsync();
    expect(statusMessages()).toEqual([]);
    expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
    expect(ui.container.querySelector('[data-testid="team-no-bindings"]')).toBeNull();
    expect(ui.container.querySelector('[data-testid="team-pick-lead"]')).toBeNull();
    expect(ui.container.querySelector<HTMLButtonElement>('[data-testid="team-save"]')!.disabled).toBe(true);
    click(ui.container.querySelector('[data-action="retry"]')!);
    expect(client.bindingList).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    await flushAsync();
    expect(statusMessages()).toEqual([t("missions.detail.reassignLoading")]);
    finish({ bindings: [model] });
    await flushAsync();
    expect(statusMessages()).toEqual([]);
    expect(ui.container.querySelector<HTMLSelectElement>('[data-testid="team-pick-lead"]')?.value).toBe(model.id);
    expect(ui.container.querySelector('[data-testid="team-no-bindings"]')).toBeNull();
  } finally {
    ui.unmount();
  }
});

it("팀 조회 중 연결이 바뀌면 새 연결에서 재시도하고 이전 응답은 무시한다", async () => {
  const previous = installMockClient();
  const old = compatibleBinding();
  const current = compatibleBinding();
  const replacement = compatibleBinding();
  const mission = fakeMission({ state: "paused" });
  mission.role_bindings = [{ role: "lead", primary_binding_id: current.id, fallback_binding_ids: [] }];
  seedStore({ missions: [mission] });
  let finish!: () => void;
  previous.bindingList = vi.fn(() => new Promise<{ bindings: typeof old[] }>(resolve => {
    finish = () => resolve({ bindings: [old] });
  }));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    expect(ui.container.textContent).toContain(t("missions.detail.reassignLoading"));
    const read = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ bindings: [current, replacement] });
    act(() => { installMockClient().bindingList = read; });
    await flushAsync();
    expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
    expect(ui.container.querySelector('[data-testid="team-no-bindings"]')).toBeNull();
    click(ui.container.querySelector('[data-action="retry"]')!);
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(2);
    const lead = () => ui.container.querySelector<HTMLSelectElement>('[data-testid="team-pick-lead"]')!;
    expect(lead().value).toBe(current.id);
    expect(lead().selectedOptions[0].disabled).toBe(false);
    lead().focus();
    setValue(lead(), replacement.id);
    finish();
    await flushAsync();
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    expect(lead().value).toBe(replacement.id);
    expect(ui.container.textContent).toContain(t("missions.team.unsaved"));
    expect([...lead().options].map(option => option.value)).not.toContain(old.id);
    expect(document.activeElement).toBe(lead());
  } finally {
    ui.unmount();
  }
});

it("can load the team after the daemon client becomes available", async () => {
  const mission = fakeMission();
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
    expect(ui.container.querySelector('[data-testid="team-no-bindings"]')).toBeNull();
    const client = installMockClient();
    client.bindingList = vi.fn(async () => ({ bindings: [] }));
    click(ui.container.querySelector('[data-action="retry"]')!);
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    expect(ui.container.querySelector('[data-testid="team-no-bindings"]')).not.toBeNull();
  } finally {
    ui.unmount();
  }
});
