/**
 * 창에 파일을 끌어다 놓는 사건(Tauri `tauri://drag-drop`).
 *
 * `dragDropEnabled`가 켜진 창(기본값)에서는 웹뷰가 HTML5 dragover/drop을
 * 받지 못하고 네이티브 쪽이 경로와 좌표를 준다. 좌표는 물리 픽셀이다
 * (terminal/dropPaste.ts `toCssPoint`).
 *
 * quit.ts와 같은 이유로 @tauri-apps/api는 동적 import한다 — node 시험이
 * 창 모듈을 싣지 않게.
 */

export type FileDropEvent =
  | { kind: "over"; position: { x: number; y: number } }
  | { kind: "drop"; position: { x: number; y: number }; paths: string[] }
  | { kind: "leave" };

export type FileDropListener = (handler: (event: FileDropEvent) => void) => Promise<() => void>;

export const listenFileDrop: FileDropListener = async (handler) => {
  const { getCurrentWebview } = await import("@tauri-apps/api/webview");
  let suppressPreview = false;
  return getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload;
    // over에는 경로가 없다. pasteDroppedPaths가 거부할 묶음은 강조만 끄고
    // 실제 drop은 그대로 전달해 거부 사유를 안내한다.
    switch (payload.type) {
      case "enter":
        suppressPreview = payload.paths.some((path) => /\p{Cc}/u.test(path));
        handler(suppressPreview ? { kind: "leave" } : { kind: "over", position: payload.position });
        break;
      case "over":
        if (!suppressPreview) handler({ kind: "over", position: payload.position });
        break;
      case "drop":
        suppressPreview = false;
        handler({ kind: "drop", position: payload.position, paths: payload.paths });
        break;
      default:
        suppressPreview = false;
        handler({ kind: "leave" });
    }
  });
};
