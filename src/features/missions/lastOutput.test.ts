/** 마지막 출력 문구 — 대기열 서랍은 작업 화면 사전을 읽지 않으므로 프로덕션 시작 사전만으로 확인한다. */

import { expect, it } from "vitest";
import { packCatalog } from "../../i18n/catalog";
import { registerCatalog, translate } from "../../i18n/core";
import { lastOutputText } from "./lastOutput";

it("초·분·출력 없음을 시작 사전만으로 두 언어 모두 번역한다", () => {
  registerCatalog("base", packCatalog("startup"));
  // 분할이 실제로 적용됐는지: 작업 화면 전용 문구는 이 사전에 없다.
  expect(translate("ko", "missions.detail.resultStuck")).toBe("missions.detail.resultStuck");
  const now = Date.parse("2026-12-21T14:40:00.000Z");
  for (const [lang, minutes, seconds, none] of [
    ["ko", "마지막 출력 8분 전", "마지막 출력 12초 전", "아직 출력 없음"],
    ["en", "last output 8 min ago", "last output 12s ago", "no output yet"],
  ] as const) {
    const t = (key: string, params?: Record<string, string | number>) => translate(lang, key, params);
    expect(lastOutputText(t, { last_activity_at: "2026-12-21T14:31:23.840Z" }, now)).toBe(minutes);
    expect(lastOutputText(t, { last_activity_at: "2026-12-21T14:39:48.000Z" }, now)).toBe(seconds);
    expect(lastOutputText(t, { last_activity_at: null }, now)).toBe(none);
    // 기록이 비어 있는 화면: 시작 시각을 출력으로 말하지 않는다. 시계가 어긋나도 음수는 없다.
    expect(lastOutputText(t, { last_activity_at: "2026-12-21T14:39:48.000Z" }, now, true)).toBe(none);
    expect(lastOutputText(t, { last_activity_at: "2026-12-21T14:40:05.000Z" }, now)).toBe(seconds.replace("12", "0"));
  }
});

it("한 시간이 넘으면 시간과 분으로 말한다", () => {
  registerCatalog("base", packCatalog("startup"));
  const now = Date.parse("2026-12-21T14:40:00.000Z");
  const quiet = { last_activity_at: "2026-12-21T12:24:30.000Z" };
  expect(lastOutputText((key, params) => translate("ko", key, params), quiet, now)).toBe("마지막 출력 2시간 15분 전");
  expect(lastOutputText((key, params) => translate("en", key, params), quiet, now)).toBe("last output 2 h 15 min ago");
  // 59분 59초까지는 분으로 말한다.
  expect(lastOutputText((key, params) => translate("ko", key, params), { last_activity_at: "2026-12-21T13:40:01.000Z" }, now))
    .toBe("마지막 출력 59분 전");
});
