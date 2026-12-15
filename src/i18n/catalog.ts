/** 빌드와 개발 서버가 같은 순서로 섹션을 합친다. 자동 입력 문구는 automationCatalog.ts로 분리한다. */
import type { SectionMessages } from "./core";
import { appSection } from "./sections/app";
import { settingsSection } from "./sections/settings";
import { terminalSection } from "./sections/terminal";
import { monitorSection } from "./sections/monitor";
import { workloadsSection } from "./sections/workloads";
import { profilesSection } from "./sections/profiles";
import { missionsSection } from "./sections/missions";
import { scheduleSection } from "./sections/schedule";
import { autoContinueSection } from "./sections/autoContinue";
import { mobileSection } from "./sections/mobile";
import { summarySection } from "./sections/summary";

const sections: SectionMessages[] = [
  appSection,
  settingsSection, // 설정 페이지의 문구가 app의 같은 키보다 우선한다.
  terminalSection,
  monitorSection,
  workloadsSection,
  profilesSection,
  missionsSection,
  scheduleSection,
  autoContinueSection,
  mobileSection,
  summarySection,
];

// 두 언어의 전체 사본을 만들지 않고 키별 위치에 바로 쓴다.
// 같은 키는 뒤쪽 섹션이 덮어쓰고 한쪽에만 있는 키도 폴백을 위해 남긴다.
function mergeSections() {
  const positions = new Map<string, number>();
  const ko: string[] = [];
  const en: string[] = [];
  for (const section of sections) {
    for (const lang of ["ko", "en"] as const) {
      const messages = section[lang];
      const values = lang === "ko" ? ko : en;
      for (const key of Object.keys(messages)) {
        let at = positions.get(key);
        if (at === undefined) {
          at = positions.size;
          positions.set(key, at);
        }
        values[at] = messages[key];
      }
    }
  }
  return { keys: Array.from(positions.keys()), ko, en };
}

export const catalog = mergeSections();
