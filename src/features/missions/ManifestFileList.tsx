import { useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { MANIFEST_VISIBLE_LIMIT, type ManifestEntry } from "./manifest";

export function ManifestFileList(props: {
  entries: readonly ManifestEntry[];
  className?: string;
  children: (entry: ManifestEntry) => ReactElement;
}): JSX.Element | null {
  const { t } = useI18n();
  const [limit, setLimit] = useState(MANIFEST_VISIBLE_LIMIT);
  if (props.entries.length === 0) return null;
  const nextCount = Math.min(MANIFEST_VISIBLE_LIMIT, props.entries.length - limit);
  return (
    <>
      <ul className={props.className ?? "mission-changes-list"}>
        {props.entries.slice(0, limit).map(props.children)}
      </ul>
      {nextCount > 0 ? (
        <button type="button" className="link" onClick={() => setLimit(current => current + MANIFEST_VISIBLE_LIMIT)}>
          {t("missions.result.changesMore", { count: nextCount })}
        </button>
      ) : null}
    </>
  );
}
