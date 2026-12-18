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
export function packCatalog(scope: "base" | "missionResult" | "startup" | "settingsPage" | "missionPage" | "missionSetup") {
  const positions = new Map<string, number>();
  const ko: string[] = [];
  const en: string[] = [];
  for (const section of sections) {
    for (const lang of ["ko", "en"] as const) {
      const messages = section[lang];
      const values = lang === "ko" ? ko : en;
      for (const key of Object.keys(messages)) {
        // 결과 탭 이름과 통합 관제의 갱신 버튼은 결과 본문을 열기 전에도 필요하다.
        const resultOnly = key.startsWith("missions.result.") && key !== "missions.result.title" && key !== "missions.result.refresh";
        // 프로덕션에서는 RunDetail과 함께 등록되는 사전에 작업 화면 전용 문구도 넣는다.
        // 알림에서 쓰는 결정·대화 문구와 미션 목록의 제어 문구는 초기 사전에 남긴다.
        const missionOnly = resultOnly || /^missions\.(agentView|attest|banner|composer|detail|draft|finding|followUp|instructions|limits|messageRecovery|notice|outcome|page|pending|planRepair|quota|retry|team|time|workspace)\./.test(key);
        if (scope === "base" || scope === "missionResult") {
          if (resultOnly !== (scope === "missionResult")) continue;
        } else if (missionOnly !== (scope === "missionPage")) continue;
        // 생성과 설정에서 함께 읽는 빠른 설정 사전. 이탈·복원, 비용 편집, 연결 안내는 다른 화면에서도 쓴다.
        if (scope === "startup" || scope === "missionSetup") {
          const setupOnly = /^missions\.(guide|quickSetup)\./.test(key)
            || (key.startsWith("missions.create.")
              && !/^missions\.create\.(leaveWarning|restoreFailed|costInvalid|costCap|costCapNone|costCapSummary|openSettings)$/.test(key));
          if (setupOnly !== (scope === "missionSetup")) continue;
        }
        // 프로덕션에서는 설정 전용 문구를 분리한다. 단축키 도움말과 실행 옵션은 워크벤치에서도 쓴다.
        if (scope === "startup" || scope === "settingsPage") {
          // 프로필 목록과 편집 폼은 설정에서만 연다. 이탈 경고와 실행·탐색 오류는 공유한다.
          const profileEditor = (key.startsWith("profile.form.") && key !== "profile.form.noProbe")
            || /^profile\.(panel\.|edit|delete|import|export|programUnset|empty|restoreDefaults|new|switchUnsaved|compatHeading)/.test(key);
          // 미션 생성의 설정 링크와 빠른 설정·실행 상세의 설치 확인 결과는 공유한다.
          const settingsOnly = profileEditor || (/^settings\.(item|keyPool|gateway|hooks|codexHooks|customShell|shellProfiles|kimi|zai|minimax)\./.test(key)
            && !key.includes("FullAutonomy.") && !key.includes(".launch."))
            || /^missions\.(trust|provider)\./.test(key)
            || (key.startsWith("missions.settings.") && key !== "missions.settings.manage"
              && !key.startsWith("missions.settings.probeStatus."));
          if (settingsOnly !== (scope === "settingsPage")) continue;
        }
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

export const catalog = packCatalog("base");
// 개발 서버와 단독 컴포넌트 테스트는 Workbench를 거치지 않고도 공용 문구를 사용한다.
export { automationCatalog as startupAutomationCatalog } from "./automationCatalog";
