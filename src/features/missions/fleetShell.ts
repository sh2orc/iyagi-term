import type { CSSProperties } from "react";
import type { Mission } from "../../generated/Mission";

const palette = ["#7dd3fc", "#a7f3d0", "#c4b5fd", "#ffc590", "#ffa5ca"];

export function fleetCrew(bindings: Mission["role_bindings"]) {
  return [...bindings].sort((a, b) => Number(b.role === "lead") - Number(a.role === "lead")).slice(0, 4);
}

export function fleetShell(identity: string): CSSProperties {
  let hash = 0;
  for (const char of identity) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return { "--shell": palette[hash % palette.length] } as CSSProperties;
}
