import { describe, expect, it } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { noticeGpuFallback } from "./gpuFallbackNotice";

describe("GPU 렌더러 DOM 대체 안내", () => {
  it("끌 수 있는 설정 이름을 담아 앱 실행마다 한 번만 띄운다", () => {
    expect(t("terminal.gpuFallback")).toContain(t("settings.item.gpuRenderer.label"));

    noticeGpuFallback();
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.gpuFallback"));

    useWorkbenchStore.getState().setToast(null);
    noticeGpuFallback();
    expect(useWorkbenchStore.getState().toast).toBeNull();
  });
});
