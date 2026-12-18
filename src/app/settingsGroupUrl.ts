import { isTauri } from "../features/bridge/ipc";
import { SETTINGS_GROUPS } from "../features/settings/schema";
import { t } from "../i18n";
import { isWorkbenchPage, useWorkbenchStore } from "../store/workbenchStore";

const prefix = "#settings/";

function decodedGroupId() {
  try {
    return decodeURIComponent(location.hash.slice(prefix.length));
  } catch {
    return null;
  }
}

// 복원 가능한 방문 기록이 없으면 주소에서 설정 그룹을 읽는다.
function linkedGroup() {
  if (isWorkbenchPage(history.state?.iyagiWorkbench?.page) || !location.hash.startsWith(prefix)) return null;
  const id = decodedGroupId();
  const group = SETTINGS_GROUPS.find(item => item.id === id);
  return group?.id ?? "general";
}

function correctUnknownGroup(group: string) {
  if (decodedGroupId() === group) return;
  history.replaceState(history.state, "", prefix + group);
  useWorkbenchStore.getState().setToast(t("settings.unknownGroup"));
}

function onHashChange(event: HashChangeEvent) {
  const settingsGroup = linkedGroup();
  if (!settingsGroup) return;
  // 브라우저가 이미 추가한 방문이다. workbenchHistory가 위치와 탭을 기록한 뒤
  // 그 방문의 그룹만 바꿔 복원해야 뒤로 가기에 같은 주소가 두 번 남지 않는다.
  window.setTimeout(() => {
    const current = history.state;
    if (location.href !== event.newURL || !current?.iyagiWorkbench) return;
    correctUnknownGroup(settingsGroup);
    const entry = { ...current.iyagiWorkbench, page: "settings", settingsGroup, automationLeafId: null };
    const state = { ...current, iyagiWorkbench: entry };
    history.replaceState(state, "");
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  }, 0);
}

// 그룹 클릭과 검색 결과 선택으로 추가된 방문에만 주소를 붙인다.
// 미리보기와 기존 #settings-title 방문은 그대로 두고 기록을 하나 더 만들지 않는다.
export function nextWorkbenchUrl(settingsGroup: string | null) {
  const url = new URL(location.href);
  if (settingsGroup !== null) url.hash = prefix + settingsGroup;
  else if (url.hash === "#settings-title" || url.hash.startsWith(prefix)) url.hash = "";
  return url.href;
}

if (typeof window !== "undefined" && !isTauri()) {
  const group = linkedGroup();
  if (group) {
    correctUnknownGroup(group);
    useWorkbenchStore.getState().openSettings(group);
  }
  window.addEventListener("hashchange", onHashChange, true);
  if (import.meta.hot) import.meta.hot.dispose(() => {
    window.removeEventListener("hashchange", onHashChange, true);
  });
}
