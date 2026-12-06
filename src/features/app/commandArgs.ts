/**
 * Command arguments as argv, never shell text: a JSON array of strings, or
 * whitespace-separated words where '…' and "…" group literal text (no escapes,
 * so Windows paths keep their backslashes). Unbalanced quotes are rejected.
 *
 * Input starting with `[` is JSON only when it parses (then it must be an array of
 * strings) or clearly tries to be a JSON array (`["…` or `[]`-like) — anything else,
 * such as `[slow] tests`, is split on whitespace like plain text.
 */
export function parseCommandArgs(text: string): string[] {
  const source = text.trim();
  if (!source) return [];
  if (source.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      // A malformed JSON array is a typo, while a tag such as [slow] is literal.
      if (/^\[\s*["\[\]]/.test(source)) throw new Error("invalid_args");
    }
    if (parsed !== undefined) {
      if (!Array.isArray(parsed) || parsed.some((arg) => typeof arg !== "string")) {
        throw new Error("invalid_args");
      }
      return parsed;
    }
  }

  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: string | null = null;
  for (const char of source) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote !== null) throw new Error("invalid_args");
  if (started) args.push(current);
  return args;
}
