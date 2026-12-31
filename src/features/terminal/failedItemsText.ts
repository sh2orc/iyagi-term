export interface FailedItem {
  title: string;
  /** 왜 실패했는지 — 모르면 비운다. */
  reason?: string | null;
}

/**
 * 일괄 동작의 요약 안내에 적는 실패 항목. 이름은 둘까지 적고 나머지는 `more`("외 n개")로 줄인다.
 * 사유는 모두 같으면 끝에 한 번만, 다르면 적은 이름마다 붙인다 — 줄인 항목의 사유는 그 줄에서 다시 시도하면 나온다.
 */
export function failedItemsText(items: readonly FailedItem[], more: (count: number) => string): string {
  const shown = items.slice(0, 2);
  const rest = items.length > shown.length ? more(items.length - shown.length) : "";
  const reasons = new Set(items.map(item => item.reason || null));
  if (reasons.size === 1) {
    const [reason] = reasons;
    return `${shown.map(item => item.title).join(", ")}${rest}${reason ? ` — ${reason}` : ""}`;
  }
  return `${shown.map(item => item.reason ? `${item.title} — ${item.reason}` : item.title).join("; ")}${rest}`;
}
