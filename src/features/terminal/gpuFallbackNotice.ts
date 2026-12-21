import { t } from "../../i18n";
import { flashToast } from "../../store/workbenchStore";

let shown = false;

/**
 * GPU 렌더러를 쓰지 못해 보이는 pane이 DOM 렌더러에 머물 때 그 사실과 설정 대안을 알린다.
 * 여러 pane이 함께 잃어도 앱 실행마다 한 번만 띄운다.
 */
export function noticeGpuFallback(): void {
  if (shown) return;
  shown = true;
  flashToast(t("terminal.gpuFallback"));
}
