import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";

export async function showMobileForegroundNotification(title: string, body: string): Promise<boolean> {
  if (typeof document !== "undefined" && document.hidden) return false;
  try {
    let granted = await isPermissionGranted();
    if (!granted) granted = (await requestPermission()) === "granted";
    if (!granted) return false;
    sendNotification({ title, body, silent: true });
    return true;
  } catch {
    return false;
  }
}
