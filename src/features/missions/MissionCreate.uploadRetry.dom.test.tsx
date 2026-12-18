import { afterEach, expect, it, vi } from "vitest";
import { MissionCreate } from "./MissionCreate";
import { missionPolicy } from "./configuration";
import {
  compatibleBinding, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue,
} from "./testSupport";
import { newRequestId } from "./viewUtils";

afterEach(() => { vi.restoreAllMocks(); });

it("목표 업로드 ID가 비면 입력을 보존하고 Ctrl+Enter 재시도에서 새 참조로 생성한다", async () => {
  resetAllMissionState();
  const client = installMockClient();
  const binding = { ...compatibleBinding(), label: "Test model", program: "/fixture", model_id: "fixture" };
  await client.bindingSave({ request_id: newRequestId(), expected_revision: "0", binding });
  await client.templateSave({ request_id: newRequestId(), expected_revision: "0", template: {
    id: newRequestId(), revision: "0", label: "Test team", repository_id: null,
    role_bindings: (["lead", "builder", "reviewer", "integrator"] as const).map(role =>
      ({ role, primary_binding_id: binding.id, fallback_binding_ids: [] })),
    policy: missionPolicy([binding.id]),
  } });
  const commit = client.artifactCommit.bind(client);
  const uploads = vi.spyOn(client, "artifactCommit").mockImplementationOnce(async params =>
    ({ ...await commit(params), id: "" }));
  const create = vi.spyOn(client, "missionCreate");
  const onClose = vi.fn();
  const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={onClose} />);
  try {
    await flushAsync(8);
    const goal = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=create-goal]")!;
    goal.focus();
    setValue(goal, "문서 정리");
    pressKey(goal, "Enter", { ctrlKey: true });
    await flushAsync(60);
    expect(uploads).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(ui.container.querySelector("[data-testid=create-error]")?.textContent).toBeTruthy();
    expect(goal.value).toBe("문서 정리");
    expect(goal.disabled).toBe(false);

    pressKey(goal, "Enter", { ctrlKey: true });
    await flushAsync(60);
    expect(uploads).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0].goal_ref).toEqual(await uploads.mock.results[1].value);
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    ui.unmount();
  }
});
