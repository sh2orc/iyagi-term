import { useId, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import "./moreEditPaths.css";

// The first scope is already visible beside the task link. Keep long lists
// out of the DOM until requested, including in collapsed queues.
export function MoreEditPaths({ paths, task }: { paths: readonly string[]; task: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const count = paths.length - 1;
  const label = t(count === 1 ? "missions.board.morePath" : "missions.board.morePaths", { count });
  return <div className="more-edit-paths" onKeyDown={event => {
    if (!expanded || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
      button.current?.focus({ preventScroll: true });
    } else if (event.target !== button.current && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      // Scroll the path list without moving the selection in TeamList.
      event.stopPropagation();
    }
  }}>
    <button type="button" ref={button} aria-expanded={expanded} aria-controls={id}
      aria-label={label + " · " + task} onClick={() => setExpanded(value => !value)}>
      {label}<span aria-hidden="true">{expanded ? " ▴" : " ▾"}</span>
    </button>
    <ul id={id} hidden={!expanded} tabIndex={0} aria-label={label + " · " + task}>
      {expanded && paths.slice(1).map(path => <li key={path}><bdi>{path}</bdi></li>)}
    </ul>
  </div>;
}
