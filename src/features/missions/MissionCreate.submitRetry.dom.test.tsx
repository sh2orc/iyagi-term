import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { RpcClientError } from "../daemon/client";
import { MissionCreate } from "./MissionCreate";
import { missionPolicy } from "./configuration";
import { compatibleBinding, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue } from "./testSupport";
import { newRequestId } from "./viewUtils";

afterEach(() => { vi.restoreAllMocks(); });

it("클릭과 Ctrl/Cmd+Enter가 겹쳐도 한 번만 생성하고, 거절 후 입력을 유지해 재시도한다", async () => {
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
  const upload = vi.spyOn(client, "artifactBegin");
  let rejectCreate!: () => void;
  const create = vi.spyOn(client, "missionCreate").mockImplementationOnce(() => new Promise((_, reject) => {
    rejectCreate = () => reject(new RpcClientError("STORAGE_UNAVAILABLE", "storage unavailable", true));
  }));
  const onClose = vi.fn();
  const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={onClose} />);
  try {
    await flushAsync(8);
    const goal = ui.container.querySelector<HTMLTextAreaElement>("[data-testid=create-goal]")!;
    const requirement = ui.container.querySelector<HTMLInputElement>("[data-testid=create-req-0]")!;
    const submit = ui.container.querySelector<HTMLButtonElement>("[data-testid=create-submit]")!;
    setValue(goal, "문서 정리");
    setValue(requirement, "목차 추가");
    const enter = (modifiers: KeyboardEventInit) => goal.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", bubbles: true, cancelable: true, ...modifiers,
    }));
    act(() => { enter({ ctrlKey: true }); submit.click(); enter({ metaKey: true }); });
    await flushAsync(60);
    expect(submit.disabled).toBe(true);
    act(() => { submit.click(); enter({ ctrlKey: true }); });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);

    await act(async () => rejectCreate());
    await flushAsync();
    expect(onClose).not.toHaveBeenCalled();
    expect(submit.disabled).toBe(false);
    expect(goal.disabled).toBe(false);
    expect(goal.value).toBe("문서 정리");
    expect(requirement.value).toBe("목차 추가");
    expect(ui.container.querySelector("[data-testid=mission-error-message]")).not.toBeNull();

    act(() => { enter({ metaKey: true }); submit.click(); });
    await flushAsync(60);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).toMatchObject({ title: "문서 정리", requirements: [{ text: "목차 추가" }] });
    expect(client.missions).toHaveLength(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
  }
});
