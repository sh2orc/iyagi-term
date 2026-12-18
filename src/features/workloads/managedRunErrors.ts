import { resolveLanguage, t, useI18nStore } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { claudeProviderErrorMessage } from "./claudeProvider";

// usable_cwd가 보내는 원인에 따라 실행 대상 호스트에서 확인할 내용을 안내한다.
function workingDirectoryHint(reason?: string): string {
  const language = resolveLanguage(useI18nStore.getState().language);
  switch (reason) {
    case "cwd_missing":
      return {
        ko: "실행할 호스트에 작업 폴더가 없습니다. 해당 호스트에 있는 폴더의 절대 경로를 입력하세요.",
        en: "The working directory was not found on the target host. Enter the absolute path of an existing directory on that host.",
      }[language];
    case "cwd_not_directory":
      return {
        ko: "작업 경로가 폴더를 가리키지 않습니다. 파일 이름을 빼고 상위 폴더 경로를 입력하세요.",
        en: "The working path is not a directory. Remove the file name and enter the parent directory path.",
      }[language];
    case "cwd_permission_denied":
      return {
        ko: "작업 폴더에 접근할 권한이 없습니다. 실행할 호스트에서 폴더 권한을 확인하거나 접근 가능한 다른 폴더를 선택하세요.",
        en: "Access to the working directory was denied. Check folder permissions on the target host or choose another accessible directory.",
      }[language];
    default:
      return {
        ko: "작업 폴더를 열 수 없습니다. 실행할 호스트에서 경로와 드라이브 연결 상태를 확인하세요.",
        en: "Cannot open the working directory. Check the path and drive connection on the target host.",
      }[language];
  }
}

/** Kept outside the React component module so Vite Fast Refresh stays valid. */
export function formatLaunchError(error: unknown): string {
  // 제공자 라우팅 거절(zai_key_missing 등)은 reason_code만으로 문구를 만든다 —
  // 데몬 message에 키·경로가 섞일 여지를 두지 않는다.
  const routed = claudeProviderErrorMessage(error);
  if (routed) return routed;
  if (error instanceof RpcClientError) {
    if (error.details?.reason_code === "handoff_subscription_required") return t("handoff.subscriptionRequired");
    if (error.code === "CWD_UNAVAILABLE") {
      return t("managed.errorLaunchFailed", { code: error.code, message: workingDirectoryHint(error.details?.reason_code) });
    }
    if (error.code === "CAPABILITY_UNAVAILABLE") {
      return t("managed.errorCapabilityUnavailable", { message: error.message });
    }
    return t("managed.errorLaunchFailed", { code: error.code, message: error.message });
  }
  return error instanceof Error && error.message ? error.message : t("managed.errorGeneric");
}
