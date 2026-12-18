import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";

const hidden = () => typeof document !== "undefined" && document.hidden;
let pendingPermission: Promise<boolean> | undefined;

async function ensurePermission(): Promise<boolean> {
  const granted = await isPermissionGranted();
  if (hidden()) return false;
  return granted || (await requestPermission()) === "granted";
}

export async function showMobileForegroundNotification(
  title: string, body: string, isCurrent: () => boolean = () => true,
): Promise<boolean> {
  if (hidden()) return false;
  try {
    // 동시에 도착한 알림은 권한 확인만 공유하고, 다음 알림에서는 다시 확인한다.
    pendingPermission ??= ensurePermission().finally(() => { pendingPermission = undefined; });
    const granted = await pendingPermission;
    if (!granted || hidden() || !isCurrent()) return false;
    sendNotification({ title, body, silent: true });
    return true;
  } catch {
    return false;
  }
}
