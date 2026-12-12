import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { MISSION_GUIDE_TROUBLE, MissionGuide } from "./MissionGuide";

it("groups each troubleshooting explanation under a navigable localized heading", () => {
  const previousLanguage = useI18nStore.getState().language;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    useI18nStore.setState({ language: "ko" });
    act(() => root.render(<MissionGuide />));
    for (const language of ["ko", "en"] as const) {
      act(() => useI18nStore.setState({ language }));
      const sections = [...container.querySelectorAll(".mission-guide-trouble > section")];
      expect(sections).toHaveLength(MISSION_GUIDE_TROUBLE.length);
      sections.forEach((section, index) => {
        const topic = MISSION_GUIDE_TROUBLE[index];
        expect(section.querySelector("h4")?.textContent).toBe(t(`missions.guide.topic.${topic}`));
        expect(section.querySelector("p")?.textContent).toBe(t(`missions.guide.${topic}`));
      });
    }
  } finally {
    act(() => root.unmount());
    useI18nStore.setState({ language: previousLanguage });
    container.remove();
  }
});
