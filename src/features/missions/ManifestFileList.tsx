import { memo, useEffect, useRef, useState, type ReactElement } from "react";
import { useI18n } from "./resultI18n";
import { MANIFEST_VISIBLE_LIMIT, type ManifestEntry } from "./manifest";

interface FileRowsProps {
  entries: readonly ManifestEntry[];
  children: (entry: ManifestEntry) => ReactElement;
}

// 더 보기로 표시 범위만 늘어날 때 이전 묶음은 그대로 둔다. 필터나 행 렌더러가 바뀌면 다시 그린다.
const FileBatch = memo(function FileBatch({ entries, start, children }: FileRowsProps & { start: number }) {
  return <>{entries.slice(start, start + MANIFEST_VISIBLE_LIMIT).map(children)}</>;
});

export function ManifestFileList(props: FileRowsProps & {
  filterKey?: string;
  className?: string;
}): JSX.Element | null {
  const { t } = useI18n();
  const filterKey = props.filterKey ?? "";
  const [limits, setLimits] = useState(() => new Map<string, number>());
  const limit = limits.get(filterKey) ?? MANIFEST_VISIBLE_LIMIT;
  const listRef = useRef<HTMLUListElement>(null);
  const revealedFrom = useRef<{ filterKey: string; index: number } | null>(null);
  useEffect(() => {
    const reveal = revealedFrom.current;
    revealedFrom.current = null;
    if (reveal?.filterKey !== filterKey) return;
    const item = listRef.current?.children.item(reveal.index);
    if (!(item instanceof HTMLElement)) return;
    // The last batch removes the button; land on the first new file instead of losing focus to the page.
    item.tabIndex = -1;
    item.focus();
  }, [filterKey, limit]);
  if (props.entries.length === 0) return null;
  const nextCount = Math.min(MANIFEST_VISIBLE_LIMIT, props.entries.length - limit);
  const batches = [];
  for (let start = 0; start < Math.min(limit, props.entries.length); start += MANIFEST_VISIBLE_LIMIT) {
    batches.push(<FileBatch key={start} start={start} entries={props.entries}>{props.children}</FileBatch>);
  }
  return (
    <>
      <ul ref={listRef} className={props.className ?? "mission-changes-list"}>
        {batches}
      </ul>
      {nextCount > 0 ? (
        <button type="button" className="link" onClick={() => {
          revealedFrom.current = { filterKey, index: limit };
          setLimits(current => new Map(current).set(filterKey, limit + MANIFEST_VISIBLE_LIMIT));
        }}>
          {t("missions.result.changesMore", { count: nextCount })}
        </button>
      ) : null}
    </>
  );
}
