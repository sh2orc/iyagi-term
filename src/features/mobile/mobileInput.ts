import type { Platform } from "../terminal/shortcuts";

export type MobileAuxKey = "esc" | "tab" | "up" | "down" | "left" | "right" | "pipe" | "tilde" | "slash";

export function isMobileLayout(width: number, platform: Platform): boolean {
  return platform === "android" || width <= 600;
}

export function mobileSubmission(text: string): string {
  return `${text}\r`;
}

export function auxiliaryInput(key: MobileAuxKey, ctrl: boolean, alt: boolean): string {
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
  if (ctrl) {
    if (key === "pipe") input = "\x1c";
    else if (key === "slash") input = "\x1f";
    else if (key === "tilde") input = "\x1e";
    else if (key.startsWith("up") || key.startsWith("down") || key.startsWith("left") || key.startsWith("right")) {
      input = `${input.slice(0, -1)}1;5${input.slice(-1)}`;
    } else if (input.length === 1) {
      input = String.fromCharCode(input.toUpperCase().charCodeAt(0) & 0x1f);
    }
  }
  return alt ? `\x1b${input}` : input;
}

export function shouldReconnectAfterVisibility(hidden: boolean): boolean {
  return !hidden;
}
