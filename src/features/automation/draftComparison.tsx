const segmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

function characters(text: string): string[] {
  return segmenter ? Array.from(segmenter.segment(text), part => part.segment) : Array.from(text);
}

function highlight(chars: string[], changed: Uint8Array) {
  const parts: (string | JSX.Element)[] = [];
  for (let start = 0; start < chars.length;) {
    let end = start + 1;
    while (end < chars.length && changed[end] === changed[start]) end++;
    const text = chars.slice(start, end).join("");
    parts.push(changed[start] ? <mark key={start}>{text}</mark> : text);
    start = end;
  }
  return parts;
}

export function draftComparison(original: string, edited: string) {
  const a = characters(original);
  const b = characters(edited);
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const removed = new Uint8Array(a.length).fill(1, start, endA);
  const added = new Uint8Array(b.length).fill(1, start, endB);

  // 공통 앞뒤를 제외한 구간에서 최장 공통 부분 수열을 찾아 여러 수정 사이의 원문을 보존한다.
  // 입력마다 비교하므로 표는 128 KiB로 제한하고, 넘으면 바뀐 구간 전체를 한 번에 강조한다.
  const rows = endA - start + 1;
  const cols = endB - start + 1;
  if (rows > 1 && cols > 1 && rows * cols <= 65_536) {
    const lengths = new Uint16Array(rows * cols);
    for (let i = 1; i < rows; i++) {
      for (let j = 1; j < cols; j++) {
        const k = i * cols + j;
        lengths[k] = a[start + i - 1] === b[start + j - 1]
          ? lengths[k - cols - 1] + 1
          : Math.max(lengths[k - 1], lengths[k - cols]);
      }
    }
    let i = rows - 1, j = cols - 1;
    while (i && j) {
      const k = i * cols + j;
      if (a[start + i - 1] === b[start + j - 1]) {
        removed[start + i - 1] = added[start + j - 1] = 0;
        i--;
        j--;
      } else if (lengths[k - cols] >= lengths[k - 1]) i--;
      else j--;
    }
  }
  return { before: highlight(a, removed), after: highlight(b, added) };
}
