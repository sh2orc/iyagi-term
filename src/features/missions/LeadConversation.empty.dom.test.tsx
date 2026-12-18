import { act } from "react";
import { expect, it } from "vitest";
import { t } from "../../i18n";
import { LeadConversation } from "./LeadConversation";
import { useMissionStore } from "./store";
import { fakeMission, renderUi, resetAllMissionState, seedStore } from "./testSupport";

it("미션 동기화가 끝난 뒤에만 대화가 비어 있음을 안내한다", () => {
  resetAllMissionState();
  const mission = fakeMission();
  seedStore({ missions: [mission] });
  const pending = { atSeq: "0", revision: "0", loading: true, error: null, dirty: false, hintSeq: null };
  useMissionStore.setState({ sync: { [mission.id]: pending } });
  const ui = renderUi(<LeadConversation mission={mission} onOpenRun={() => undefined} onStartFollowUp={() => undefined} />);
  try {
    const scroll = ui.container.querySelector('[data-testid="lead-scroll"]')!;
    expect(scroll.textContent).not.toContain(t("missions.lead.empty"));
    const status = scroll.querySelector('.mission-lead-empty[role="status"]');
    expect(status?.textContent).toContain(t("missions.sync.loading"));
    const input = ui.container.querySelector<HTMLTextAreaElement>('[data-testid="lead-composer"]')!;
    expect(input.getAttribute("aria-label")).toBe(t("missions.lead.composerLabel"));
    expect(input.tabIndex).toBe(0);
    input.focus();
    expect(document.activeElement).toBe(input);
    act(() => {
      useMissionStore.setState({ sync: {
        [mission.id]: { ...pending, atSeq: "10", revision: mission.revision, loading: false },
      } });
    });
    expect(scroll.textContent).toContain(t("missions.lead.empty"));
    expect(scroll.textContent).not.toContain(t("missions.sync.loading"));
    expect(document.activeElement).toBe(input);
    expect(scroll.querySelector('.mission-lead-empty[role="status"]')).toBe(status);
    expect(status?.textContent).toBe(t("missions.lead.empty"));
  } finally {
    ui.unmount();
    resetAllMissionState();
  }
});
