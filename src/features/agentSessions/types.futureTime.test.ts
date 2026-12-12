import { expect, it } from "vitest";
import { t } from "../../i18n";
import { relativeTimeText } from "./types";

it("does not describe a session timestamp far ahead of the local clock as just now", () => {
  const now = Date.parse("2026-12-11T00:00:00Z");
  const future = "2026-12-11T02:00:00Z";
  expect(relativeTimeText(future, now)).toBe(future);
  expect(relativeTimeText("2026-12-11T00:00:30Z", now)).toBe(t("agentSessions.time.now"));
  expect(relativeTimeText("2026-12-10T23:58:00Z", now)).toBe(t("agentSessions.time.minutes", { n: 2 }));
});
