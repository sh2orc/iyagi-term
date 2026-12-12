import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";

export async function showMobileForegroundNotification(title: string, body: string): Promise<boolean> {
  const hidden = () => typeof document !== "undefined" && document.hidden;
  if (hidden()) return false;
  try {
    let granted = await isPermissionGranted();
    if (hidden()) return false;
    if (!granted) granted = (await requestPermission()) === "granted";
    if (!granted || hidden()) return false;
    sendNotification({ title, body, silent: true });
    return true;
  } catch {
    return false;
  }
}
