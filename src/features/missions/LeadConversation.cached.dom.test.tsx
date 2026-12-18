import { expect, it, vi } from "vitest";
import { LeadConversation } from "./LeadConversation";
import { readArtifactText } from "./bodyCache";
import {
  fakeMessage, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState,
  seedStore, uploadMockText,
} from "./testSupport";
import * as viewUtils from "./viewUtils";

it("renders each cached message once when reopening a long mission conversation", async () => {
  resetAllMissionState();
  const client = installMockClient();
  const mission = fakeMission();
  const messages = await Promise.all(Array.from({ length: 128 }, async (_, index) => {
    const body = await uploadMockText(client, `response-${index}`);
    await readArtifactText(client, body.id, Number(body.bytes));
    return fakeMessage(mission.id, "agent", {
      body_ref: body, created_at: new Date(1700000000000 + index * 1000).toISOString(),
    });
  }));
  seedStore({ missions: [mission], messages });
  const timestamps = new Set(messages.map(message => message.created_at));
  const clock = vi.spyOn(viewUtils, "formatClock");
  const handle = renderUi(<LeadConversation mission={mission} onOpenRun={() => {}} onStartFollowUp={() => {}} />);
  try {
    const initialText = handle.container.textContent;
    await flushAsync(6);
    expect(clock.mock.calls.filter(([iso]) => timestamps.has(iso))).toHaveLength(messages.length);
    expect(initialText).toContain("response-127");
    expect(handle.container.textContent).toContain("response-0");
  } finally {
    handle.unmount();
    clock.mockRestore();
    resetAllMissionState();
  }
});
