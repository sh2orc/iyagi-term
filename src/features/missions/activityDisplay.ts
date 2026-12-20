import type { useI18n } from "../../i18n";

type Translate = ReturnType<typeof useI18n>["t"];
const summary = /^\[(command|read|list|search|files|tool|review(?:\.(?:patch|network|permissions|mcp|input))?):(done|ended|failed|declined|blocked|approved|incomplete|timedOut|aborted)\](?= |$)/;
const problems = new Set(["failed", "declined", "blocked", "incomplete", "timedOut", "aborted"]);
const retry = /^\[provider error(?: (\d{1,20}))?, (?:will retry|retry (\d{1,20}(?:\/\d{1,20})?))\]$/;
const oldCommand = "[commandExecution] completed";
const oldStep = "[reasoning] completed";

interface ActivityLine {
  text: string;
  label?: string;
  problem?: boolean;
  context?: boolean;
}

export const activityFilters = ["all", "problems", "reviews", "changes"] as const;
export type ActivityFilter = typeof activityFilters[number];

// Format only the visible window after assembling pages. Offsets count raw
// artifact bytes, and a page boundary can fall inside a marker.
export function activityWindow(text: string, t: Translate) {
  const rows: Record<ActivityFilter, ActivityLine[]> = { all: [], problems: [], reviews: [], changes: [] };
  if (!text.includes("[")) {
    rows.all.push({ text });
    return { rows, hasEvents: false };
  }
  let hasEvents = false;
  // Strip CR from CRLF only at display time, after joining raw pages.
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === oldCommand || line === oldStep) {
      let count = 0;
      do {
        if (lines[i] === oldCommand) count++;
        i++;
      } while (lines[i] === oldCommand || lines[i] === oldStep);
      i--;
      rows.all.push({ text: count ? t("missions.activity.legacy", { count }) : t("missions.activity.legacyStep") });
      continue;
    }
    const attempt = retry.exec(line);
    if (attempt) {
      const [, status, number] = attempt;
      const row = {
        label: `[${t("missions.activity.providerRetry")}]`,
        text: (status ? ` HTTP ${status}` : "") + (number ? ` · ${number}` : ""),
        problem: true,
      };
      rows.all.push(row);
      rows.problems.push(row);
      hasEvents = true;
      continue;
    }
    const match = summary.exec(line);
    if (!match) {
      rows.all.push({ text: line });
      continue;
    }
    hasEvents = true;
    const [prefix, kind, status] = match;
    const row = {
      label: `[${t("missions.activity." + kind)} ${t("missions.activity." + status)}]`,
      text: line.slice(prefix.length),
      problem: problems.has(status),
    };
    rows.all.push(row);
    if (row.problem) rows.problems.push(row);
    if (kind.startsWith("review") || status === "blocked") rows.reviews.push(row);
    if (kind === "files") rows.changes.push(row);
  }
  return { rows, hasEvents };
}

// Filters share row objects with the full log. Identical messages at different
// positions stay distinct, and overlapping ranges are emitted only once.
export function activityWithContext(all: ActivityLine[], matches: ActivityLine[], t: Translate) {
  const selected = new Set(matches);
  const lines: ActivityLine[] = [];
  let next = 0;
  for (let i = 0; i < all.length; i++) {
    if (!selected.has(all[i])) continue;
    const start = Math.max(0, i - 2);
    if (next && start > next) lines.push({ text: t("missions.result.logOmitted"), context: true });
    next = Math.max(next, start);
    while (next <= i + 2 && next < all.length) {
      const row = all[next++];
      lines.push(selected.has(row) ? row : { ...row, context: true });
    }
  }
  return lines;
}

// Keep the latest output and at most one earlier issue from this run. The
// caller supplies a bounded tail, including any line split across pages.
export function activityPreview(tail: string, t: Translate) {
  const lines = tail.trimEnd().split(/\r\n?|\n/).slice(-8);
  const last = lines.at(-1) ?? "";
  const clip = (text: string, structured: boolean) => {
    if (text.length <= 160) return text;
    const chars = Array.from(text);
    if (chars.length <= 160) return text;
    // Keep the event label and command as well as the filename, exit code and duration.
    return structured ? chars.slice(0, 95).join("") + "…" + chars.slice(-64).join("") : chars.slice(-160).join("");
  };
  if (!lines.some(line => line.startsWith("["))) {
    return { latest: clip(last, false), isProblem: false, earlier: "" };
  }
  const { rows } = activityWindow(lines.join("\n"), t);
  const current = rows.all.at(-1)!;
  const previous = current.problem ? undefined : rows.problems.at(-1);
  return {
    latest: clip((current.label ?? "") + current.text, !!current.label),
    isProblem: !!current.problem,
    earlier: previous ? clip((previous.label ?? "") + previous.text, true) : "",
  };
}
