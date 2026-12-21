import type { RendererFactory } from "./registry";
// 패치된 WebGL 애드온(vendor/xterm-addon-webgl — 아틀라스 병합·공유 시 글리프 깨짐 수정). 업스트림 0.19.0은
// 페이지 병합이 그리기 도중 일어나면 그 프레임을 낡은 좌표로 그려 일부 글자가 다른 글리프 조각으로 보인다.
import { WebglAddon } from "../../vendor/xterm-addon-webgl/addon-webgl";
import { noticeGpuFallback } from "./gpuFallbackNotice";

/**
 * WebGL 렌더러(xterm 6.0.0의 짝 애드온 0.19.0을 vendor/xterm-addon-webgl에서 패치해
 * 묶은 것 — 그 README 참조). DOM 렌더러는 모든 글자를
 * 글꼴로 그려 `lineHeight`의 행 틈에서 박스·블록 글자(TUI 테두리의
 * `┃`·`▀` 등)가 행마다 끊겨 보이지만, WebGL 렌더러는 `customGlyphs`로 그
 * 글자들을 셀 전체에 직접 그린다.
 *
 * WebGL2가 없으면 null(DOM 렌더러 유지). 컨텍스트를 잃으면(WebKit의 활성
 * 컨텍스트 상한·GPU 리셋) 애드온을 버려 그 pane만 DOM 렌더러로 돌아간다
 * — 이때 `hooks.onDead`로 레지스트리에 알려 잠시 뒤(또는 다음 mount에)
 * WebGL을 다시 만들게 한다(래퍼가 살아 있는 채로 남으면 영영 DOM 렌더러에
 * 갇힌다). 레지스트리가 숨은 pane의 렌더러는 최근 것만 남기므로 동시
 * 컨텍스트는 RENDERER_CONTEXT_CAP(12)으로 유계다. 호스트 메모리 압력이 WARNING
 * 이상이거나(registry.setMemoryPressure) 5분 넘게 숨은(RENDERER_HIDDEN_TTL_MS)
 * pane의 렌더러는 상한 전에 먼저 놓는다 — 다시 보이면 새로 만든다.
 */
export const createWebglRenderer: RendererFactory = (terminal, hooks) => {
  // Keep the last painted frame available for resize snapshots. Redrawing
  // the mutable buffer to recover a discarded canvas would expose unfinished
  // synchronized CLI output and produce an extra visual step during zoom.
  let addon: WebglAddon | null = new WebglAddon(true);
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    const current = addon;
    addon = null;
    try {
      current?.dispose();
    } catch {
      // 이미 잃은 컨텍스트의 정리 실패는 무시한다.
    }
    // 죽음은 정확히 한 번만 알린다(disposed 게이트가 멱등을 보장). registry가
    // 시작한 해제(dropRenderer)면 이미 자기 필드를 비웠으므로 다시 비우기만
    // 하는 무해한 호출이고, 컨텍스트 상실이면 래퍼를 비워 재생성을 연다.
    hooks.onDead?.();
  };
  addon.onContextLoss(() => dispose());
  try {
    terminal.loadAddon(addon);
    // 로드 중 이미 잃은 컨텍스트는 애드온의 3초 복구 대기 동안 빈 화면을 남긴다.
    if (disposed || addon.isContextLost) {
      dispose();
      return null;
    }
  } catch {
    // "WebGL2 not supported" 등 — DOM 렌더러 그대로.
    dispose();
    return null;
  }
  return {
    dispose,
    // Rebuild glyph coordinates and atlas pixels together; refreshing rows alone
    // reuses cached GPU cells. The addon also requests a full viewport redraw.
    refresh: () => addon?.clearTextureAtlas(),
    // A reattached pane only needs its own model and textures: clearing the atlas
    // it shares would make every other visible pane rebuild too.
    reattach: () => addon?.refreshGpuState(),
    isLost: () => addon?.isContextLost ?? false,
  };
};
createWebglRenderer.onFallback = noticeGpuFallback;
