import { registerCatalog } from "../../i18n/core";
import { missionResultCatalog } from "../../i18n/missionResultCatalog";

// 실행 상세와 결과 검토 중 어느 화면이 먼저 열려도 첫 렌더 전에 한 번 등록한다.
registerCatalog("missionResult", missionResultCatalog);
export { useI18n } from "../../i18n";
