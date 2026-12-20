import { automationCatalog } from "../i18n/automationCatalog";
import { workbenchCatalog } from "../i18n/workbenchCatalog";
import { registerCatalog } from "../i18n/core";

// 모바일 홈의 최소 사전을 첫 데스크톱 렌더 전에 공용 사전으로 교체한다.
registerCatalog("automation", automationCatalog);
registerCatalog("workbench", workbenchCatalog);

// 데스크톱 화면과 이 화면에서만 쓰는 공유 클라이언트 설정을 한 번에 불러온다.
export { Workbench } from "./Workbench";
export { retryPauseForReviewOnce } from "../features/automation/pauseForReview";
