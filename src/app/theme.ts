/**
 * 테마 적용(04-ui.md §4 "기본 theme dark/light 두 가지").
 *
 * 설정값은 system|dark|light 세 가지이고, 실제로 칠하는 값은 dark|light
 * 둘뿐이다. 해석된 값을 <html data-theme>에 찍으면 CSS가 팔레트를 고르고
 * (workbench.css), 같은 값을 xterm 인스턴스에도 전달한다(xtermSetup).
 *
 * 순수 함수(resolveTheme)와 DOM/matchMedia 접촉을 분리해 node 시험에서
 * 규칙만 검증할 수 있게 했다.
 */

import { isTauri } from "../features/bridge/ipc";
import { usePreferences, type ThemePreference } from "../store/preferences";
// 팔레트를 고르는 테마 모듈이 OS의 "대비 증가"에 맞춘 테두리 색도 함께 싣는다.
import "./increaseContrast.css";

export type ResolvedTheme = "dark" | "light";

const LIGHT_QUERY = "(prefers-color-scheme: light)";

/** system이면 OS 취향을 따르고, 명시 선택은 그대로 쓴다. */
export function resolveTheme(preference: ThemePreference, systemPrefersLight: boolean): ResolvedTheme {
  if (preference === "dark" || preference === "light") return preference;
  return systemPrefersLight ? "light" : "dark";
}

/** matchMedia가 없는 환경(node 시험, 구형 webview)은 dark로 본다. */
export function systemPrefersLight(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(LIGHT_QUERY).matches;
  } catch {
    return false;
  }
}

export function applyThemeAttribute(theme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
}

/**
 * 네이티브 창(타이틀바와 창 버튼)에도 사용자의 테마 설정을 전달한다. CSS의
 * color-scheme은 웹 콘텐츠에만 적용되므로 이 호출이 없으면 OS가 다크
 * 모드일 때 라이트 앱 위에 어두운 창 버튼이 남는다. 브라우저 프리뷰처럼
 * Tauri 밖에서는 조용히 넘어간다(node 시험에서 모듈 로드도 피하려고
 * 동적 import를 쓴다).
 */
async function applyNativeWindowTheme(preference: ThemePreference): Promise<void> {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTheme(preference === "system" ? null : preference);
  } catch {
    // 창이 없거나(브라우저) 권한이 없으면 웹 테마만으로 진행한다.
  }
}

// 같은 창에 보낸 요청이 역순으로 적용되지 않도록 한 번에 하나만 보낸다.
// 창이 응답하는 동안 바뀐 설정은 마지막 선택만 적용한다.
let pendingTheme: ThemePreference | null = null;
let applyingTheme = false;

async function syncNativeWindowTheme(preference: ThemePreference): Promise<void> {
  pendingTheme = preference;
  if (applyingTheme) return;
  applyingTheme = true;
  try {
    while (pendingTheme !== null) {
      const next = pendingTheme;
      pendingTheme = null;
      await applyNativeWindowTheme(next);
    }
  } finally {
    applyingTheme = false;
  }
}

/**
 * 설정 변경과 OS 취향 변경 모두를 구독해 해석된 테마를 반영한다.
 * 반환값은 해제 함수다(Workbench effect cleanup).
 */
export function startThemeSync(onResolved: (theme: ResolvedTheme) => void): () => void {
  const applyResolved = (theme: ResolvedTheme): void => {
    applyThemeAttribute(theme);
    onResolved(theme);
  };
  const applyPreference = (preference: ThemePreference): void => {
    void syncNativeWindowTheme(preference);
    applyResolved(resolveTheme(preference, systemPrefersLight()));
  };
  const onSystemChange = (event: MediaQueryListEvent): void => {
    if (usePreferences.getState().theme === "system") applyResolved(resolveTheme("system", event.matches));
  };
  applyPreference(usePreferences.getState().theme);

  // 테마와 무관한 설정 변경(글꼴 입력 한 글자 등)에 네이티브 창 테마 IPC를
  // 다시 부르지 않는다.
  const unsubscribe = usePreferences.subscribe((state, prev) => {
    if (state.theme !== prev.theme) applyPreference(state.theme);
  });
  let media: MediaQueryList | null = null;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      media = window.matchMedia(LIGHT_QUERY);
      media.addEventListener("change", onSystemChange);
    } catch {
      media = null;
    }
  }
  return () => {
    unsubscribe();
    media?.removeEventListener("change", onSystemChange);
  };
}
