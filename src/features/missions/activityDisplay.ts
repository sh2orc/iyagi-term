import type { ProviderResult } from "../../generated/ProviderResult";
import type { useI18n } from "../../i18n";

type Translate = ReturnType<typeof useI18n>["t"];
const summary = /^\[(command|read|list|search|files|tool|review(?:\.(?:patch|network|permissions|mcp|input))?):(done|ended|failed|declined|blocked|approved|incomplete|timedOut|aborted)\](?= |$)/;
const problems = new Set(["failed", "declined", "blocked", "incomplete", "timedOut", "aborted"]);
// Codex classifies a command by its first action. Approval reviews are separate events.
const commandKinds = new Set(["command", "read", "list", "search"]);
const retry = /^\[provider error(?: (\d{1,20}))?, (?:will retry|retry (\d{1,20}(?:\/\d{1,20})?))\]$/;
const oldCommand = "[commandExecution] completed";
const oldStep = "[reasoning] completed";
// Match the canonical UUID v4 task ID checked by the daemon's team_note.
const teamNotePrefix = /^TEAM_NOTE [\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[\da-f]{4}-[\da-f]{12} /;

interface ActivityLine {
  text: string;
  label?: string;
  eventKind?: string;
  problem?: boolean;
  /** End of a problem marker in the original window, before translating or grouping lines. */
  markerEnd?: number;
  context?: boolean;
  omitted?: boolean;
}

function omission(t: Translate): ActivityLine {
  return { text: t("missions.result.logOmitted"), context: true, omitted: true };
}

export const activityFilters = ["all", "problems", "commands", "reviews", "changes"] as const;
export type ActivityFilter = typeof activityFilters[number];

// Format only the visible window after assembling pages. Offsets count raw
// artifact bytes, and a page boundary can fall inside a marker.
export function activityWindow(text: string, t: Translate, { splitPlain = false, partialFirstLine = false, gapStarts }: {
  splitPlain?: boolean;
  partialFirstLine?: boolean;
  /** UTF-16 positions immediately after missing bytes in the displayed window. */
  gapStarts?: ReadonlySet<number>;
} = {}) {
  const rows: Record<ActivityFilter, ActivityLine[]> = { all: [], problems: [], commands: [], reviews: [], changes: [] };
  if (!splitPlain && !gapStarts?.size && !text.includes("[")) {
    rows.all.push({ text });
    return { rows, hasEvents: false };
  }
  let hasEvents = false;
  // Strip CR from CRLF only at display time, after joining raw pages.
  const lines = text.split(/\r?\n/);
  // Walk the original newlines so CRLF and collapsed legacy rows keep their real positions.
  let cursor = 0;
  let lineNumber = 0;
  const lineStart = (index: number) => {
    while (lineNumber < index) {
      cursor = text.indexOf("\n", cursor) + 1;
      lineNumber++;
    }
    return cursor;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Only the blank line reserved immediately before a gap is a UI notice.
    if (line === "" && gapStarts?.size && gapStarts.has(lineStart(i) + 1)) {
      rows.all.push(omission(t));
      continue;
    }
    // The daemon trims at a character boundary, which can be inside a quoted example.
    if ((i === 0 && partialFirstLine) || (gapStarts?.size && line.startsWith("[") && gapStarts.has(lineStart(i)))) {
      rows.all.push({ text: line });
      continue;
    }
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
        markerEnd: lineStart(i) + line.length,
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
    const problem = problems.has(status);
    const row = {
      label: `[${t("missions.activity." + kind)} ${t("missions.activity." + status)}]`,
      eventKind: kind,
      text: line.slice(prefix.length),
      problem,
      markerEnd: problem ? lineStart(i) + prefix.length : undefined,
    };
    rows.all.push(row);
    if (row.problem) rows.problems.push(row);
    if (commandKinds.has(kind)) rows.commands.push(row);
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
    // A hidden range can touch a gap in the source log. Show one notice for both.
    if (next && start > next && !lines.at(-1)?.omitted) lines.push(omission(t));
    next = Math.max(next, start);
    while (next <= i + 2 && next < all.length) {
      const row = all[next++];
      if (row.omitted && lines.at(-1)?.omitted) continue;
      lines.push(selected.has(row) ? row : { ...row, context: true });
    }
  }
  return lines;
}

const speechFields = {
  plan: "rationale_text",
  question: "question_text",
  report: "report_text",
  patch: "report_text",
  review: "report_text",
  blocked: "report_text",
} as const satisfies { [K in ProviderResult["kind"]]: keyof Extract<ProviderResult, { kind: K }> };
const speechKeys = [...new Set(Object.values(speechFields))];

// The daemon accepts both a bare ProviderResult and a result envelope.
// This only selects display text. Result validation stays with the daemon.
function resultSpeech(value: Record<string, unknown>): unknown {
  const wrapped = Object.hasOwn(value, "result");
  if (value.format != null && (!wrapped || value.format !== "iyagi-result-v2")) return;
  if (wrapped && Object.keys(value).some(key => key !== "format" && key !== "result")) return;
  const result = wrapped ? value.result : value;
  if (!result || typeof result !== "object" || Array.isArray(result)) return;
  const fields = result as Record<string, unknown>;
  // Flat v2 results carry nulls for inactive fields. Older wrapped logs
  // can omit the kind, but still need one unambiguous text field.
  const active = speechKeys.filter(key => fields[key] != null);
  if (active.length !== 1) return;
  if (wrapped && value.format == null && fields.kind === undefined) return fields[active[0]];
  const kind = fields.kind;
  if (typeof kind !== "string" || !Object.hasOwn(speechFields, kind)) return;
  const key = speechFields[kind as ProviderResult["kind"]];
  if (key === active[0]) return fields[key];
}

// Keep the underlying activity log intact. Only the team's speech bubble
// substitutes readable text for complete, recognized results.
export function teamLogText(tail: string): string {
  const lines = tail.trimEnd().split(/\r?\n/);
  const last = lines.at(-1)?.trim() ?? "";
  if (!last) return tail;
  let text: unknown;
  const note = teamNotePrefix.exec(last);
  if (note) {
    text = last.slice(note[0].length);
  } else if (last.startsWith("{") && last.endsWith("}")) {
    try {
      text = resultSpeech(JSON.parse(last));
    } catch { return tail; }
  }
  if (typeof text !== "string" || !text.trim()) return tail;
  lines[lines.length - 1] = text.replace(/\s+/g, " ").trim();
  return lines.join("\n");
}

// A UTF-16 window can start on the second half of a character. Skip that
// code unit so the retained text stays within the limit and remains valid.
export function activityTailStart(text: string, limit: number) {
  const start = text.length - limit;
  if (start <= 0) return 0;
  const unit = text.charCodeAt(start);
  return unit >= 0xdc00 && unit <= 0xdfff ? start + 1 : start;
}

const previewLines = 8;
const legacyCommandLimit = 10;
const previewChars = 160;
const previewHead = 95;
const previewEnd = previewChars - previewHead - 1;
const latestLineLimit = 2048;
// Keep a possible single-line result intact across pages until we can read its
// speech. The same tail also supplies the raw preview when chat is closed.
const resultLineLimit = 16 * 1024;
// Allow two UTF-16 units per displayed character plus the raw event or team prefix.
const earlierLineLimit = previewChars * 2 + 48;

// A cut can expose a quoted event or a team message, even when the rest of
// its prefix arrives on a later page. Only the preview gets an ellipsis.
function guardPreviewStart(text: string) {
  const start = text.replace(/^[^\S\r\n]+/, "");
  const quoted = text.startsWith("[") || start.startsWith("{") || start.startsWith("TEAM_NOTE ") ||
    (start.length > 0 && "TEAM_NOTE ".startsWith(start));
  return quoted ? "…" + text : text;
}

function boundPreviewLine(line: string, latest: boolean) {
  const limit = latest ? latestLineLimit : earlierLineLimit;
  if (line.length <= limit) return line;
  if (latest && line.length <= resultLineLimit && line.trimStart().startsWith("{")) return line;
  // Keep a separator if the next page continues a padded line.
  const text = line.trimEnd();
  const space = text.length < line.length ? " " : "";
  const available = limit - space.length;
  if (text.length <= available) return text + space;
  const prefix = summary.exec(text)?.[0] ?? teamNotePrefix.exec(text)?.[0];
  if (prefix) {
    // The prefix will be translated or removed before the final display cut.
    const beginning = text.slice(prefix.length, prefix.length + previewHead * 2);
    const head = prefix + Array.from(beginning).slice(0, previewHead).join("");
    return head + "…" + text.slice(activityTailStart(text, available - head.length - 1)) + space;
  }
  const suffix = text.slice(activityTailStart(text, available));
  return guardPreviewStart(suffix) + space;
}

export function appendPreviewTail(tail: string, body: string, gap = false) {
  const text = gap ? guardPreviewStart(body) : tail + body;
  if (text.length <= latestLineLimit) return text;
  // Walk backwards without allocating an array for every line of a 64 KiB page.
  // Only the latest line needs room for a team message or a partial event.
  const lines: string[] = [];
  let details = 0;
  let commands = 0;
  let keptStep = false;
  let ending = "";
  let end = text.length;
  for (let i = end - 1; i >= -1; i--) {
    const code = text.charCodeAt(i);
    if (i >= 0 && code !== 10 && code !== 13) continue;
    const line = i + 1 === end ? "" : text.slice(i + 1, end);
    if (line && /\S/.test(line)) {
      // Keep enough raw markers to summarize later, without evicting actual output.
      if (line === oldCommand) {
        if (++commands <= legacyCommandLimit) lines.push(line);
      } else if (line === oldStep) {
        if (!keptStep) lines.push(line);
        keptStep = true;
      } else if (end === text.length && (oldCommand.startsWith(line) || oldStep.startsWith(line))) {
        // A page can end inside a marker. Keep the previous result intact until we know.
        lines.push(line);
      } else {
        lines.push(boundPreviewLine(line, details === 0));
        if (++details === previewLines) break;
      }
    } else if (end === text.length) {
      // Preserve the line boundary and indentation for the next page.
      ending = (i >= 0 ? "\n" : "") + line.slice(-previewChars);
    }
    end = i;
  }
  return lines.reverse().join("\n") + ending;
}

function legacyPreview(t: Translate, commands: number, standalone: boolean) {
  if (commands >= legacyCommandLimit) {
    return t(standalone ? "missions.activity.legacyMany" : "missions.activity.laterCommandsMany", { count: legacyCommandLimit });
  }
  if (commands) return t(standalone ? "missions.activity.legacy" : "missions.activity.laterCommands", { count: commands });
  return t(standalone ? "missions.activity.legacyStep" : "missions.activity.laterStep");
}

// Keep the latest output and at most one earlier issue from this run. The
// caller supplies a bounded tail, including any line split across pages.
export function activityPreview(tail: string, t: Translate, speech = false) {
  // Only the trailing legacy group needs a notice. Match raw lines before extracting speech.
  const details: string[] = [];
  let steps = false;
  let commands = 0;
  for (const line of tail.split(/\r\n?|\n/)) {
    if (!/\S/.test(line)) continue;
    if (line === oldCommand) commands++;
    else if (line === oldStep) steps = true;
    else {
      details.push(line);
      steps = false;
      commands = 0;
    }
  }
  const lines = details.slice(-previewLines);
  const hasLegacy = commands > 0 || steps;
  const clip = (text: string, keepStart: boolean) => {
    if (text.length <= previewChars) return text;
    // Two UTF-16 units per code point suffice for either edge of a long result.
    const chars = text.length <= previewChars * 2 ? Array.from(text) : null;
    if (chars && chars.length <= previewChars) return text;
    const end = keepStart ? previewEnd : previewChars;
    const suffix = (chars ?? Array.from(text.slice(-end * 2))).slice(-end).join("");
    if (!keepStart) return suffix;
    // Keep the event label and command as well as the filename, exit code and duration.
    const prefix = (chars ?? Array.from(text.slice(0, previewHead * 2))).slice(0, previewHead).join("");
    return prefix + "…" + suffix;
  };
  // Extract speech only after classifying the raw log. A quoted marker is just message text.
  const plainText = (line: string) => {
    const text = speech ? teamLogText(line) : line;
    return clip(text, text !== line);
  };
  const rows = lines.some(line => line.startsWith("[")) ? activityWindow(lines.join("\n"), t).rows : undefined;
  const current = rows?.all.at(-1);
  const last = (current?.text ?? lines.at(-1) ?? "").trimEnd();
  const isProblem = !!current?.problem && !hasLegacy;
  const previous = isProblem ? undefined : rows?.problems.at(-1);
  // A failure followed by more activity belongs in the recent issue row.
  const showLegacy = hasLegacy && (!lines.length || !!current?.problem);
  return {
    latest: showLegacy ? legacyPreview(t, commands, true) : current?.label ? clip(current.label + last, true) : plainText(last),
    isProblem,
    ...(hasLegacy && !showLegacy && { legacyNotice: legacyPreview(t, commands, false) }),
    problemCount: rows?.problems.length ?? 0,
    // 이전 문제의 줄 끝 공백이 종료 코드와 소요 시간을 미리보기 밖으로 밀어내지 않게 한다.
    earlier: previous ? clip((previous.label ?? "") + previous.text.trimEnd(), true) : "",
  };
}
