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

// 두 언어의 선언 순서는 다를 수 있다. 같은 키 순서로 정렬한 뒤 키는 한 번만 담는다.
const merged: SectionMessages = { ko: {}, en: {} };
for (const section of sections) {
  Object.assign(merged.ko, section.ko);
  Object.assign(merged.en, section.en);
}
// 편집 도중 한 언어만 있더라도 translate의 기본 언어 폴백을 유지한다.
const keys = [...new Set([...Object.keys(merged.ko), ...Object.keys(merged.en)])];
export const catalog = {
  keys,
  ko: keys.map(key => merged.ko[key]),
  en: keys.map(key => merged.en[key]),
};
