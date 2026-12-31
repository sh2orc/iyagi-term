import { registerCatalog } from "../../i18n/core";
import { cliUseCatalog } from "../../i18n/cliUseCatalog";

// 통합 관제와 실행 상세 중 어느 화면이 먼저 열려도 첫 렌더 전에 한 번 등록한다.
registerCatalog("cliUse", cliUseCatalog);
