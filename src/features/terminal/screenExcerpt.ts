let segmenter: Intl.Segmenter | undefined;

function graphemes(text: string) {
  if (typeof Intl.Segmenter !== "function") return;
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return segmenter.segment(text);
}

/** Keep the original UTF-16 budget, backing up if it cuts through a character. */
export function screenTextBoundary(text: string, offset: number): number {
  if (offset <= 0 || offset >= text.length) return Math.min(text.length, Math.max(0, offset));
  const start = graphemes(text)?.containing(offset)?.index;
  if (start !== undefined) return start;
  // Older WebViews can still avoid splitting a surrogate pair.
  return (text.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
}

/** Count backwards through the displayed text, preserving joined emoji and combining marks. */
export function screenTextTail(text: string, count: number): string {
  if (count <= 0) return "";
  if (text.length <= count) return text;
  const parts = graphemes(text);
  if (!parts) return Array.from(text).slice(-count).join("");
  let start = text.length;
  for (let n = 0; start > 0 && n < count; n++) {
    start = parts.containing(start - 1)!.index;
  }
  return text.slice(start);
}
