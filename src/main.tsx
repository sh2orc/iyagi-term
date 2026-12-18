import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./app/App";
import { applyThemeAttribute, resolveTheme, systemPrefersLight } from "./app/theme";
import { usePreferences, usePreferenceSaveFailed } from "./store/preferences";
// shortcut: QuitDialog가 있는 Modals.tsx 대신 여기서 불러온다 — Modals.tsx를 다음에 고칠 때 그 옆으로 옮긴다.
import "./app/quitDialog.css";
import "./app/memoryDiagnostics.css";

// 다음 변경 때 설정 전체가 저장되므로 다른 탭의 변경도 반영한다.
// 이 탭에서 저장에 실패한 값은 사용자가 다시 저장할 수 있게 남긴다.
window.addEventListener("storage", (event) => {
  if (event.key !== usePreferences.persist.getOptions().name || event.storageArea !== localStorage) return;
  if (!usePreferenceSaveFailed.getState()) void usePreferences.persist.rehydrate();
});

// 내장 한글 코딩 폰트(Nanum Gothic Coding, OFL)를 xterm이 셀 메트릭을
// 재기 전에 준비시킨다 — 이 폰트의 "한글 = 라틴×2" 계약이 커서 정렬의
// 기반이므로, 늦게 로드되면 첫 터미널의 격자가 폴백 메트릭으로 굳는다.
let fontsReady: Promise<unknown> | undefined;
const loadFonts = () => fontsReady ??= Promise.allSettled([
  document.fonts?.load('13px "Nanum Gothic Coding"'),
  document.fonts?.load('bold 13px "Nanum Gothic Coding"'),
]);
// 화면별 테마 구독이 시작되기 전 로딩 화면에도 저장된 선택을 적용한다.
applyThemeAttribute(resolveTheme(usePreferences.getState().theme, systemPrefersLight()));
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App loadFonts={loadFonts} />
  </React.StrictMode>,
);
