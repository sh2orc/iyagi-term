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
export function packCatalog(scope: "base" | "missionResult" | "startup" | "workbench" | "projectDialog" | "settingsPage" | "missionPage" | "missionSetup") {
  const positions = new Map<string, number>();
  const ko: string[] = [];
  const en: string[] = [];
  for (const section of sections) {
    for (const lang of ["ko", "en"] as const) {
      const messages = section[lang];
      const values = lang === "ko" ? ko : en;
      for (const key of Object.keys(messages)) {
        // 모바일 홈·터미널에서 쓰지 않는 데스크톱 문구만 워크벤치로 미룬다.
        if (scope === "startup" || scope === "workbench" || scope === "projectDialog") {
          const desktopOnly = /^(project|handoff|queue|managed|layoutEditor|menu|search)\./.test(key);
          // 복원 안내, 명령 팔레트, 자동 입력에서 쓰는 문구는 프로젝트 창을 열기 전에 필요하다.
          const projectOnly = key.startsWith("project.") && !/^project\.(title|create|loading|failed|chooseInsertFile)$/.test(key);
          const owner = projectOnly ? "projectDialog" : desktopOnly ? "workbench" : "startup";
          if (scope !== owner) continue;
        }
        // 결과 탭 이름과 통합 관제의 갱신 버튼은 결과 본문을 열기 전에도 필요하다. 함대 행의 제목 없는 실행 표기도 미션 목록이 쓴다.
        const resultOnly = key.startsWith("missions.result.") && key !== "missions.result.title" && key !== "missions.result.refresh"
          && key !== "missions.result.unknownTask";
        // 프로덕션에서는 RunDetail과 함께 등록되는 사전에 작업 화면 전용 문구도 넣는다.
        // 알림에서 쓰는 결정·대화 문구와 미션 목록의 제어 문구는 초기 사전에 남긴다.
        // 미션 목록의 함대·할당 보드는 작업 화면을 열지 않고 보이므로 거기서 쓰는 문구도 남긴다.
        const fleetShared = /^missions\.(outcome|quota|retry|workspace)\./.test(key)
          || /^missions\.(banner\.open|detail\.model|draft\.start|notice\.(rateLimit|retry|exitRetry)|planRepair\.short|team\.(decisionCount|doneCount|liveCount|unassigned))$/.test(key);
        const missionOnly = !fleetShared
          && (resultOnly || /^missions\.(agentView|attest|banner|composer|detail|draft|finding|flow|followUp|instructions|limits|messageRecovery|notice|outcome|page|pending|planRepair|quota|retry|team|time|workspace)\./.test(key));
        if (scope === "base" || scope === "missionResult") {
          if (resultOnly !== (scope === "missionResult")) continue;
        } else if (missionOnly !== (scope === "missionPage")) continue;
        // 생성과 설정에서 함께 읽는 빠른 설정 사전. 이탈·복원, 비용 편집, 연결 안내는 다른 화면에서도 쓴다.
        // 작업 화면·미션 목록·시작 단계가 만들기 화면 없이 쓰는 문구도 공유한다.
        if (scope === "startup" || scope === "missionSetup") {
          const setupOnly = /^missions\.(guide|quickSetup)\./.test(key)
            || (key.startsWith("missions.create.")
              && !/^missions\.create\.(leaveWarning|restoreFailed|costInvalid|costCap|costCapNone|costCapSummary|openSettings|fullAccess|fullAccessHint|inspect|parallel|repoRequired|startFailedLead|team|submitReason\.checking)$/.test(key));
          if (setupOnly !== (scope === "missionSetup")) continue;
        }
        // 프로덕션에서는 설정 전용 문구를 분리한다. 단축키 도움말과 실행 옵션은 워크벤치에서도 쓴다.
        if (scope === "startup" || scope === "settingsPage") {
          // 프로필 목록은 설정에서만 연다. 편집 폼과 삭제 단추는 관리 실행 대화상자도 쓴다. 이탈 경고와 실행·탐색 오류는 공유한다.
          const profileEditor = key !== "profile.delete"
            && /^profile\.(panel\.|edit|delete|import|export|programUnset|empty|restoreDefaults|new|switchUnsaved|compatHeading)/.test(key);
          // 미션 생성의 설정 링크와 빠른 설정·실행 상세의 설치 확인 결과는 공유한다.
          const settingsOnly = profileEditor || (/^settings\.(item|keyPool|gateway|hooks|codexHooks|customShell|shellProfiles|kimi|zai|minimax)\./.test(key)
            && !key.includes("FullAutonomy.") && !key.includes(".launch."))
            || /^missions\.(trust|provider)\./.test(key)
            || (key.startsWith("missions.settings.")
              && !/^missions\.settings\.(manage|advanced|saveTeam|savedConnections|selectModel|teamExperimentalRisk|teamName|effortDefault)$/.test(key)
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
  // Vite가 이 순서로 직렬화한다. 초기 사전은 번역 배열 뒤에 키를 둘 때 gzip 크기가 더 작다.
  return { ko, en, keys: Array.from(positions.keys()) };
}

export const catalog = packCatalog("base");
// 개발 서버와 단독 컴포넌트 테스트는 Workbench를 거치지 않고도 공용 문구를 사용한다.
export { automationCatalog as startupAutomationCatalog } from "./automationCatalog";
