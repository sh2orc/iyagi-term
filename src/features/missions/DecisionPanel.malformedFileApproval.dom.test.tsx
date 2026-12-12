import { expect, it } from "vitest";
import { t } from "../../i18n";
import { DecisionPanel } from "./DecisionPanel";
import { fileChangeRequest } from "./FileChangeApproval";
import { fakeDecision, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, uploadMockText } from "./testSupport";

it("does not offer approval for a file-change request with malformed metadata", async () => {
  resetAllMissionState();
  const client = installMockClient();
  const details = {
    type: "file_change", reason: null, grant_root: { path: "/outside" }, details_available: true,
    changes: [{ path: "file.txt", kind: { type: "add" }, diff: "content" }],
  };
  const questionRef = await uploadMockText(client, JSON.stringify({ question: JSON.stringify(details) }));
  const mission = fakeMission();
  const decision = fakeDecision(mission.id, {
    kind: "approval", question_ref: questionRef,
    options: [{ id: "accept", label: "Allow" }, { id: "decline", label: "Deny" }],
  });
  seedStore({ missions: [mission], decisions: [decision] });
  const ui = renderUi(<DecisionPanel mission={mission} decision={decision} currentDecisionId={null} onJumpToCurrent={() => {}} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector<HTMLButtonElement>('[data-option-id="accept"]')!.disabled).toBe(true);
    expect(ui.container.querySelector<HTMLButtonElement>('[data-option-id="decline"]')!.disabled).toBe(false);
    expect(ui.container.textContent).toContain(t("missions.decision.fileDetailsMissing"));
    expect(fileChangeRequest(JSON.stringify({ ...details, grant_root: null }))?.details_available).toBe(true);
    expect(fileChangeRequest("Allow this command?")).toBeNull();
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});
