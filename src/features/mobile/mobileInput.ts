import type { Platform } from "../terminal/shortcuts";
import { preparePaste } from "../security/paste";
// 좁은 창에서도 첫 레이아웃을 고르기 전에 설정 링크를 복원한다.
import "../../app/settingsGroupUrl";

export type MobileAuxKey = "esc" | "tab" | "up" | "down" | "left" | "right" | "pipe" | "tilde" | "slash";

export function isMobileLayout(width: number, platform: Platform): boolean {
  return platform === "android" || width <= 600;
}

export function mobileSubmission(text: string, bracketed = false): string {
  // 본문의 줄바꿈과 탭은 붙여넣기로 전달하고, 제출용 Enter만 경계 밖에 둔다.
  const body = bracketed && /[\r\n\t]/.test(text) ? preparePaste(text, true) : text;
  return `${body}\r`;
}

export function auxiliaryInput(key: MobileAuxKey, ctrl: boolean, alt: boolean, applicationCursor = false): string {
  const plain: Record<MobileAuxKey, string> = {
    esc: "\x1b",
    tab: "\t",
    up: "\x1b[A",
    down: "\x1b[B",
    right: "\x1b[C",
    left: "\x1b[D",
    pipe: "|",
    tilde: "~",
    slash: "/",
  };
  let input = plain[key];
  if (key === "up" || key === "down" || key === "left" || key === "right") {
    if (ctrl || alt) {
      // xterm modifier parameter: 1 + Shift(1) + Alt(2) + Ctrl(4).
      const modifier = 1 + (alt ? 2 : 0) + (ctrl ? 4 : 0);
      return `\x1b[1;${modifier}${input.slice(-1)}`;
    }
    if (applicationCursor) return `\x1bO${input.slice(-1)}`;
  }
  if (ctrl) {
    if (key === "pipe") input = "\x1c";
    else if (key === "slash") input = "\x1f";
    else if (key === "tilde") input = "\x1e";
    else if (input.length === 1) {
      input = String.fromCharCode(input.toUpperCase().charCodeAt(0) & 0x1f);
    }
  }
  return alt ? `\x1b${input}` : input;
}

/** A phone notices a lost host within 12 s of silence (`DEVICE_IDLE_TIMEOUT`,
 * term-client/src/transport.rs), so after a shorter absence the connection
 * status can be trusted. */
export const BRIEF_ABSENCE_MS = 10_000;

/** Calls `returned` each time the app comes back to the front, with how long it was away. */
export function onForeground(returned: (awayMs: number) => void): () => void {
  let leftAt: number | null = null;
  const listener = () => {
    if (document.hidden) {
      leftAt = Date.now();
      return;
    }
    returned(leftAt === null ? Infinity : Date.now() - leftAt);
    leftAt = null;
  };
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

/**
 * Keeps the app inside the part of the page that can be seen. Android's WebView
 * shrinks and moves only the visual viewport for its keyboard, so 100dvh reaches behind it.
 */
export function followVisibleArea(app: HTMLElement): (() => void) | undefined {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const apply = () => {
    if (viewport.scale !== 1) return; // a pinch zoom, not the keyboard
    app.style.setProperty("--visible-height", `${viewport.height}px`);
    app.style.setProperty("--visible-top", `${viewport.offsetTop}px`);
    app.style.marginTop = `${viewport.offsetTop}px`;
  };
  apply();
  viewport.addEventListener("resize", apply);
  viewport.addEventListener("scroll", apply);
  return () => {
    viewport.removeEventListener("resize", apply);
    viewport.removeEventListener("scroll", apply);
  };
}
