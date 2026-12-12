import { beforeEach, expect, it, vi } from "vitest";
import { MessageComposer } from "./MessageComposer";
import { getMessageJournal, messageScope } from "./messageJournal";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

it("preserves an unsent draft if its mission closes while the recovery record is saved", async () => {
  const client = installMockClient();
  const template = fakeMission();
  await client.missionCreate({ request_id: crypto.randomUUID(), title: template.title, repository_path: template.repository_path,
    expected_base_oid: template.base_oid, goal_ref: template.goal_ref, requirements: template.requirements,
    policy: template.policy, role_bindings: template.role_bindings });
  const mission = client.missions[0];
  seedStore({ missions: [mission] });
  const journal = getMessageJournal();
  const save = journal.save.bind(journal);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const saving = vi.spyOn(journal, "save").mockImplementationOnce(async params => { await pending; await save(params); });
  const send = vi.spyOn(client, "missionMessage");
  const ui = renderUi(<MessageComposer mission={mission} recipient="Lead" placeholder="Instruction" />);
  try {
    await flushAsync(6);
    const input = ui.container.querySelector<HTMLTextAreaElement>("textarea")!;
    setValue(input, "Keep this unsent instruction");
    click(ui.container.querySelector('[data-testid="lead-send"]')!);
    await flushAsync(12);
    expect(saving).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    seedStore({ missions: [{ ...mission, state: "completed" }] });
    release();
    await flushAsync(8);
    expect(send).not.toHaveBeenCalled();
    expect(await journal.load(messageScope(mission.id, null))).toBeNull();
    expect(input.value).toBe("Keep this unsent instruction");
    expect(input.disabled).toBe(false);
    expect(ui.container.querySelector('[data-testid="message-receipt-note"]')).toBeNull();
  } finally {
    release();
    ui.unmount();
  }
});
