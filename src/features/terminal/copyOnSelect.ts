/**
 * 선택하면 바로 복사(설정 › 터미널, 기본 끔): 터미널에서 마우스로 고른 글(끌기·두 번·세 번 누르기)을 버튼을
 * 떼는 순간 클립보드에 넣는다 — iTerm2와 같다. 누른 곳이 터미널이면 창 밖에서 떼도 된다.
 *
 * xterm의 onSelectionChange는 쓰지 않는다: 찾기 강조(SearchAddon의 select)·전체 선택처럼 프로그램이 바꾼
 * 선택도 알려, 찾을 때마다 클립보드가 바뀐다. 오른쪽 버튼(단어를 고른 뒤 메뉴)도 복사하지 않는다.
 *
 * 웹뷰는 클립보드 쓰기를 사용자 동작 뒤 5초 안에만 허락하고 mouseup은 그 시계를 다시 감지 않는다 — 누른 채
 * 5초가 넘은 끌기는 거절된다(WebKit·Chromium 모두, tauri.localhost 출처 포함 측정; execCommand도 같다).
 * 그때는 조용히 지나가지 않고 `onFailed`로 알린다: 선택은 남아 있어 복사 단축키(새 동작)로는 복사된다.
 */

import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { currentPlatform, shortcutHint } from "./shortcuts";

interface Selectable {
  hasSelection(): boolean;
  getSelection(): string;
}

/** 터미널 위에서 버튼을 누를 때 부른다 — 켜져 있으면 그 누름이 끝날 때 선택을 복사한다. */
export function copySelectionOnRelease(
  event: { button: number },
  terminal: Selectable | null | undefined,
  onFailed?: () => void,
): (() => void) | undefined {
  if (event.button !== 0 || !terminal || !usePreferences.getState().copyOnSelect) return undefined;
  const cleanup = () => {
    window.removeEventListener("mousedown", onNextPress, true);
    window.removeEventListener("mouseup", onMouseUp);
    window.removeEventListener("blur", cleanup);
  };
  // 창이 blur되지 않고 mouseup만 누락돼도 다음 왼쪽 누름은 별개의 선택이다.
  const onNextPress = (press: MouseEvent) => {
    if (press.button === 0) cleanup();
  };
  const onMouseUp = async (release: MouseEvent) => {
    if (release.button !== 0) return;
    cleanup();
    if (!usePreferences.getState().copyOnSelect || !terminal.hasSelection()) return;
    try {
      const text = terminal.getSelection();
      if (!text) return;
      await navigator.clipboard.writeText(text);
    } catch {
      onFailed?.();
    }
  };
  // xterm은 끌기를 끝내는 mouseup을 document에서 받는다 — window(bubble)는 그 뒤라 선택이 정해져 있다.
  // 사용자 동작 안에서 바로 쓴다(웹뷰는 동작 밖의 클립보드 쓰기를 거절한다).
  window.addEventListener("mousedown", onNextPress, true);
  window.addEventListener("mouseup", onMouseUp);
  // 창 밖에서 버튼을 놓쳐도 다음 터미널의 mouseup에 예전 선택을 복사하지 않는다.
  window.addEventListener("blur", cleanup);
  return cleanup;
}

/** 복사하지 못했을 때의 안내 — 지금 복사 단축키를 알려 준다(재정의해 껐으면 오른쪽 클릭 메뉴). */
export function copyOnSelectFailedMessage(): string {
  const key = shortcutHint("copy", currentPlatform(), usePreferences.getState().shortcutOverrides);
  return key ? t("terminal.copyOnSelect.failed", { key }) : t("terminal.copyOnSelect.failedNoKey");
}
