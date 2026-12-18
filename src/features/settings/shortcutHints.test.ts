/**
 * 안내표가 실제 동작과 어긋나지 않는지 — 표시된 조합을 그대로 mapShortcut에
 * 먹여 같은 액션이 나오는지 확인한다(문서와 구현이 갈라지는 것을 막는 유일한
 * 방법이다).
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { t } from "../../i18n";
import { ko } from "../../i18n/sections/settings";
import { mapShortcut, shortcutHint, type Platform, type ShortcutContext } from "../terminal/shortcuts";
import { shortcutHints, type ShortcutHint } from "./shortcutHints";
import { ShortcutTable } from "./ShortcutTable";

const platforms: Platform[] = ["darwin", "windows", "linux"];

const context = (platform: Platform, hasSelection: boolean): ShortcutContext => ({
  platform,
  imeComposing: false,
  modalOpen: false,
  hasSelection,
});

describe.each(platforms)("shortcut hints (%s)", (platform) => {
  const hints = shortcutHints(platform);

  it("복사 조합의 인식 방식과 관계없이 실제 복사에 필요한 선택 영역을 안내한다", () => {
    const copy = hints.find(hint => hint.action === "copy")!;
    expect(mapShortcut(copy.event, context(platform, false))).toBe(platform === "darwin" ? null : "copy");
    const html = renderToStaticMarkup(createElement(ShortcutTable, {
      platform, visible: new Set([copy.action]), showHelp: false,
    }));
    expect(html).toContain(t("settings.shortcuts.needsSelection"));
  });

  it("표시한 조합이 정말 그 동작을 부른다", () => {
    for (const hint of hints) {
      const action = mapShortcut(hint.event, context(platform, hint.requiresSelection === true));
      expect(action, `${hint.action}: ${hint.keys.join("+")}`).toBe(hint.action);
    }
  });

  it("모든 행의 문구가 사전에 있다", () => {
    for (const hint of hints) {
      expect(ko, hint.labelKey).toHaveProperty(hint.labelKey);
    }
  });

  it("동작이 중복되지 않는다", () => {
    const actions = hints.map((h) => h.action);
    expect(new Set(actions).size).toBe(actions.length);
  });

  it("수정 키 표기가 플랫폼을 따른다", () => {
    const first = hints[0].keys[0];
    expect(first).toBe(platform === "darwin" ? "⌘" : "Ctrl");
  });

  it("기본 행의 조합이 오른쪽 클릭 메뉴·툴팁과 같은 순서로 보인다", () => {
    // 예전에는 macOS 표가 ⌘ ⇧ D였다(오른쪽 클릭 메뉴·툴팁·메뉴 막대는 ⇧⌘D). 표만 쓰는 두 표기 —
    // 탭 번호 범위(1–9)와 Mac 글쇠 이름(Return) — 는 맞춰 놓고 비교한다.
    for (const hint of hints) {
      const shown = hint.keys.join(platform === "darwin" ? "" : "+").replace("1–9", "1").replace("Return", "Enter");
      expect(shown, hint.action).toBe(shortcutHint(hint.action, platform));
    }
  });
});

describe("macOS 복사", () => {
  it("선택이 없으면 발동하지 않는다(04 §3 no-op 규칙)", () => {
    const copy = shortcutHints("darwin").find((h) => h.action === "copy");
    expect(copy?.requiresSelection).toBe(true);
    expect(mapShortcut(copy!.event, context("darwin", false))).toBeNull();
  });
});

describe("새 AI 작업 단축키", () => {
  it.each(platforms)("설정 → 단축키 표에 새 AI 작업이 보인다(%s)", (platform) => {
    const hint = shortcutHints(platform).find((h) => h.action === "new-mission");
    expect(hint?.labelKey).toBe("settings.shortcut.new-mission");
    expect(hint?.keys).toEqual(platform === "darwin" ? ["⇧", "⌘", "M"] : ["Ctrl", "Shift", "M"]);
  });
});

describe("분할 창 사이 이동 단축키", () => {
  it.each(platforms)("설정 → 단축키 표에 네 방향이 보인다 — macOS는 ⌘+화살표, 그 외는 Ctrl+Shift+화살표(%s)", (platform) => {
    const keysOf = (action: ShortcutHint["action"]) => shortcutHints(platform).find((h) => h.action === action)?.keys;
    expect(keysOf("focus-pane-left")).toEqual(platform === "darwin" ? ["⌘", "←"] : ["Ctrl", "Shift", "←"]);
    expect(keysOf("focus-pane-right")).toEqual(platform === "darwin" ? ["⌘", "→"] : ["Ctrl", "Shift", "→"]);
    expect(keysOf("focus-pane-up")).toEqual(platform === "darwin" ? ["⌘", "↑"] : ["Ctrl", "Shift", "↑"]);
    expect(keysOf("focus-pane-down")).toEqual(platform === "darwin" ? ["⌘", "↓"] : ["Ctrl", "Shift", "↓"]);
  });
});
