/**
 * 조정기를 붙일 엔진. 위 계약은 전부 WebKit(WKWebView/Safari) 폴백 IME의
 * 이벤트 순서를 전제한다 — Chromium 계열(WebView2/Chrome/Edge)은 표준
 * compositionstart~end 순서로 xterm 네이티브 조합기가 맞게 처리하므로
 * 여기서 textarea를 소유하면 확정 키(Space·숫자·기호)가 중복·뒤섞인다.
 * 판정: vendor "Apple Computer, Inc." + UA에 Chrome/Chromium/Edg 없음 —
 * 단 Linux는 제외한다. WebKitGTK(Tauri on Linux)는 vendor·UA가 Safari와
 * 같지만 IME는 IBus/fcitx가 표준 compositionstart~end 순서로 전달하므로
 * (macOS 폴백 IME의 역순이 아니다) 이 조정기가 textarea를 소유하면
 * Chromium에서와 같은 확정 키 중복이 난다. WebKitGTK 트레이스를 확보하기
 * 전까지는 xterm 네이티브 조합기에 맡긴다.
 */
export type ImeEngine = "webkit" | "other";

export function detectImeEngine(
  nav: { vendor?: string; userAgent?: string } | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator as { vendor?: string; userAgent?: string }),
): ImeEngine {
  if (!nav) return "other";
  const vendor = nav.vendor ?? "";
  const ua = nav.userAgent ?? "";
  if (/\bLinux\b/.test(ua) && !/Android/.test(ua)) return "other";
  return vendor === "Apple Computer, Inc." && !/Chrome|Chromium|Edg\//.test(ua) ? "webkit" : "other";
}
