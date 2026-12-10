import { useEffect, useRef, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { MANIFEST_VISIBLE_LIMIT, type ManifestEntry } from "./manifest";

export function ManifestFileList(props: {
  entries: readonly ManifestEntry[];
  className?: string;
  children: (entry: ManifestEntry) => ReactElement;
}): JSX.Element | null {
  const { t } = useI18n();
  const [limit, setLimit] = useState(MANIFEST_VISIBLE_LIMIT);
  const listRef = useRef<HTMLUListElement>(null);
  const revealedFrom = useRef<number | null>(null);
  useEffect(() => {
    const index = revealedFrom.current;
    revealedFrom.current = null;
    const item = index === null ? null : listRef.current?.children.item(index);
    if (!(item instanceof HTMLElement)) return;
    // The last batch removes the button; land on the first new file instead of losing focus to the page.
    item.tabIndex = -1;
    item.focus();
  }, [limit]);
  if (props.entries.length === 0) return null;
  const nextCount = Math.min(MANIFEST_VISIBLE_LIMIT, props.entries.length - limit);
  return (
    <>
      <ul ref={listRef} className={props.className ?? "mission-changes-list"}>
        {props.entries.slice(0, limit).map(props.children)}
      </ul>
      {nextCount > 0 ? (
        <button type="button" className="link" onClick={() => {
          revealedFrom.current = limit;
          setLimit(current => current + MANIFEST_VISIBLE_LIMIT);
        }}>
          {t("missions.result.changesMore", { count: nextCount })}
        </button>
      ) : null}
    </>
  );
}
