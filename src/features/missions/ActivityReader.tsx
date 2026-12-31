import { Fragment, type ReactNode } from "react";
import type { activityWindow } from "./activityDisplay";

type Line = ReturnType<typeof activityWindow>["rows"]["all"][number];

// Render a small subset of assistant prose as React text. Never interpret HTML,
// links, command arguments or fenced snippets as markup.
function prose(text: string, budget: { left: number }): ReactNode {
  if (text.length > 8192 || !budget.left) return text;
  const parts: ReactNode[] = [];
  let offset = 0;
  // Some CLIs concatenate Korean progress messages without a space between sentences.
  for (const match of text.matchAll(/`[^`\n]{1,512}`|\*\*[^*\n]{1,512}\*\*|(?:니다|어요|해요|죠)\.(?=[가-힣])/g)) {
    const token = match[0];
    const start = match.index!;
    if (start > offset) parts.push(text.slice(offset, start));
    if (token.startsWith("`")) parts.push(<code key={start}>{token.slice(1, -1)}</code>);
    else if (token.startsWith("**")) parts.push(<b key={start}>{token.slice(2, -2)}</b>);
    else parts.push(token, <br key={start} />);
    offset = start + token.length;
    if (--budget.left === 0) break;
  }
  if (!offset) return text;
  parts.push(text.slice(offset));
  return parts;
}

export function ActivityReader({ lines, current, narrowed, formatProse, partial }: {
  lines: readonly Line[];
  current?: Line;
  narrowed: boolean;
  formatProse: boolean;
  partial: boolean;
}) {
  // A pasted file can contain many thousands of short tokens in a single activity window.
  const budget = { left: 800 };
  let fence: string | undefined;
  return <span className="activity-reader">
    {lines.map((line, index) => {
      const { text, label, context, problem } = line;
      const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(text)?.[1];
      const literal = !!fence || !!delimiter || /^(?: {4}|\t|\s*(?:\{|\[))/.test(text);
      if (line.omitted) fence = undefined;
      else if (delimiter && !fence) fence = delimiter;
      else if (fence && delimiter?.startsWith(fence) && text.trim() === delimiter) fence = undefined;

      let kind = "prose";
      let content: ReactNode = text;
      if (label) kind = problem ? "problem" : "event";
      else if (line.omitted) kind = "omitted";
      else if (literal || (index === 0 && partial)) kind = "literal";
      else if (!text.trim()) kind = "space";
      else if (formatProse) {
        const heading = /^#{1,6}\s+(.+)/.exec(text);
        const bullet = /^( {0,3}(?:[-+*]|\d{1,6}[.)]))\s+(.+)/.exec(text);
        if (heading) {
          kind = "heading";
          content = prose(heading[1], budget);
        } else if (bullet) {
          kind = "bullet";
          content = <><span className="activity-bullet">{bullet[1]}</span>{" "}{prose(bullet[2], budget)}</>;
        } else content = prose(text, budget);
      }
      return <Fragment key={index}>{index > 0 && "\n"}
        <span data-reading-row={kind} data-event-kind={line.eventKind} className={context ? "mission-activity-context" : undefined}
          data-current-issue={line === current || undefined} data-activity-match={(narrowed && !context) || undefined}>
          {label && <strong className={problem ? "is-problem" : undefined}>{label}</strong>}{content}
        </span>
      </Fragment>;
    })}
  </span>;
}
