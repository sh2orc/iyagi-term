/**
 * 배치 편집 카드 머리의 흐린 조작부: ✎(이름 바꾸기)는 손을 올리기 전에도 3:1 대비를 지켜야 한다 —
 * 터치 화면에는 hover가 없다. 손잡이와 같은 흐림(0.7, 브라우저 측정 라이트 3.29·다크 3.54)을 쓰는지 지킨다.
 */

import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const css = readFileSync(fileURLToPath(new URL("./layoutEditor.css", import.meta.url)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function opacityOf(selector: string): number {
  const rule = new RegExp(`(?:^|\\})\\s*${selector.replace(/[.]/g, "\\.")}\\s*\\{([^}]*)\\}`).exec(css)?.[1];
  return Number(/opacity:\s*([\d.]+)/.exec(rule ?? "")?.[1]);
}

it("평소의 ✎는 손잡이만큼만 흐리다", () => {
  expect(opacityOf(".layout-group-grip")).toBe(0.7);
  expect(opacityOf(".layout-group-rename")).toBe(opacityOf(".layout-group-grip"));
});
