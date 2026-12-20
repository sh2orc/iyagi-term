import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { foldMissionSearch } from "./viewUtils";

const previewActions = ["pause", "resume", "pin", "unpin", "none"] as const;
type PreviewAction = typeof previewActions[number];
type FindScope = "all" | PreviewAction;

// 대화상자와 카드 화면의 위치는 유지하고 미리보기 안에서만 이동한다.
function reveal(row: HTMLElement | null) {
  const list = row?.parentElement;
  if (!row || !list) return;
  const bounds = list.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  if (box.top < bounds.top || box.bottom - box.top > bounds.bottom - bounds.top) list.scrollTop += box.top - bounds.top;
  else if (box.bottom > bounds.bottom) list.scrollTop += box.bottom - bounds.bottom;
}

export const FleetTargetPreview = memo(function FleetTargetPreview({
  id, chosen, controlById, disabled, pinTargets, allPinned,
}: {
  id: string;
  chosen: readonly Mission[];
  controlById: ReadonlyMap<string, "pause" | "resume">;
  disabled: boolean;
  pinTargets: readonly Mission[];
  allPinned: boolean;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<FindScope>("all");
  const [cursor, setCursor] = useState<{ id: string; index: number }>();
  const find = useRef<HTMLInputElement>(null);
  const current = useRef<HTMLLIElement>(null);
  const fallbackTitle = t("missions.tabTitle");
  const rows = useMemo(() => chosen.map((m, position) => {
    const title = m.title || fallbackTitle;
    return { m, title, position, fields: [title, m.repository_path, m.id].map(foldMissionSearch) };
  }), [chosen, fallbackTitle]);
  // 건수와 찾기 범위는 미리보기 배지와 같은 동작을 사용한다. 한 작업이 두 동작에 포함될 수 있다.
  const { entries, counts, labels } = useMemo(() => {
    const labels = {
      pause: t("missions.control.pause"), resume: t("missions.control.resume"),
      pin: t("missions.fleet.pin"), unpin: t("missions.fleet.unpin"), none: t("missions.fleet.noBatchAction"),
    };
    const counts = { pause: 0, resume: 0, pin: 0, unpin: 0, none: 0 };
    const pinIds = new Set(pinTargets.map(m => m.id));
    const entries = rows.map(({ m, title }) => {
      const control = disabled ? undefined : controlById.get(m.id);
      const actions: PreviewAction[] = [];
      if (control) actions.push(control);
      if (pinIds.has(m.id)) actions.push(allPinned ? "unpin" : "pin");
      if (!actions.length) actions.push("none");
      for (const action of actions) counts[action]++;
      const content = <>
        <strong dir="auto">{title}</strong>
        <span>
          {actions.map(action => action === "none" ? labels.none
            : <b key={action} data-preview-action={action}>{labels[action]}</b>)}
        </span>
        <small><bdi>{m.repository_path}</bdi> · <bdi dir="ltr">{m.id}</bdi></small>
      </>;
      return { content, actions };
    });
    return { entries, counts, labels };
  }, [rows, disabled, controlById, pinTargets, allPinned, t]);
  const needle = foldMissionSearch(query.trim());
  const searching = !!needle || scope !== "all";
  const { matches, indexById } = useMemo(() => {
    const matches: typeof rows = [];
    const indexById = new Map<string, number>();
    if (searching) {
      for (const row of rows) {
        if (scope !== "all" && !entries[row.position].actions.includes(scope)) continue;
        if (needle && !row.fields.some(field => field.includes(needle))) continue;
        indexById.set(row.m.id, matches.length);
        matches.push(row);
      }
    }
    return { matches, indexById };
  }, [searching, rows, scope, entries, needle]);
  // 정렬이 바뀌면 같은 작업을 따라가고, 사라지면 결과 안의 같은 순번이나 마지막 항목에서 이어간다.
  const index = cursor && matches.length
    ? indexById.get(cursor.id) ?? Math.min(cursor.index, matches.length - 1) : 0;
  const match = matches[index];
  const activeId = match?.m.id;
  const position = match?.position;
  const canMove = matches.length > 1;

  // 실시간 갱신으로 이동 버튼이 탭 순서에서 빠지면 찾기 입력란에서 이어간다.
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (!canMove && focused instanceof HTMLButtonElement && focused.parentElement === find.current?.parentElement) {
      find.current?.focus({ preventScroll: true });
    }
  }, [canMove]);
  // 제외된 작업이 돌아와도 현재 결과를 유지한다.
  useLayoutEffect(() => {
    if (activeId === undefined) {
      if (cursor) setCursor(undefined);
    } else if (cursor?.id !== activeId || cursor.index !== index) {
      setCursor({ id: activeId, index });
    }
  }, [cursor, activeId, index]);
  useLayoutEffect(() => {
    reveal(current.current);
  }, [activeId, position, needle, scope]);

  function changeScope(value: FindScope) {
    setScope(value);
    setCursor(undefined);
  }

  function move(delta: number) {
    if (!canMove) return reveal(current.current);
    const next = (index + delta + matches.length) % matches.length;
    setCursor({ id: matches[next].m.id, index: next });
  }

  return <div className="fleet-preview" onKeyDown={event => {
    if (event.defaultPrevented || event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.target instanceof HTMLSelectElement && globalThis.CSS?.supports?.("selector(:open)") && event.target.matches(":open")) {
      event.stopPropagation();
      return;
    }
    if (scope !== "all") {
      event.preventDefault();
      if (!event.repeat) changeScope("all");
    }
  }}>
    <label className="fleet-preview-scope">
      {t("missions.fleet.findByAction")}
      <select value={scope} aria-controls={id} aria-describedby={id + "-find-hint"}
        onChange={event => changeScope(event.currentTarget.value as FindScope)}>
        <option value="all">{t("missions.list.filter.all")} · {rows.length}</option>
        {previewActions.map(action => (counts[action] > 0 || scope === action) &&
          <option key={action} value={action}>{labels[action]} · {counts[action]}</option>)}
      </select>
    </label>
    <div className="fleet-preview-find">
      <input ref={find} type="search" value={query} aria-label={t("missions.fleet.findTarget")}
        placeholder={t("missions.fleet.findTarget")} aria-controls={id} aria-describedby={id + "-find-hint"}
        onChange={event => {
          const value = event.currentTarget.value;
          if (foldMissionSearch(value.trim()) !== needle) setCursor(undefined);
          setQuery(value);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key === "Escape" && query) {
            event.preventDefault();
            if (!event.repeat) { setQuery(""); setCursor(undefined); }
          } else if (event.key === "Enter") {
            event.preventDefault();
            move(event.shiftKey ? -1 : 1);
          }
        }} />
      <span aria-live="polite" aria-atomic="true">
        {match ? <>{index + 1} / {matches.length}
          <span className="mission-sr-only"> · {match.title} · {entries[match.position].actions.map(action => labels[action]).join(" · ")} · {match.m.repository_path} · {activeId}</span>
        </> : searching ? t("missions.fleet.noTargetMatch") : null}
      </span>
      {([-1, 1] as const).map(delta => <button type="button" key={delta}
        aria-label={t(delta < 0 ? "missions.fleet.previousMatch" : "missions.fleet.nextMatch")}
        aria-controls={id} aria-disabled={!canMove} tabIndex={canMove ? 0 : -1}
        onMouseDown={event => { if (!canMove) event.preventDefault(); }}
        onClick={() => { if (canMove) move(delta); }}>{delta < 0 ? "↑" : "↓"}</button>)}
    </div>
    <small className="muted" id={id + "-find-hint"}>{t("missions.fleet.findTargetHint")}</small>
    <ul className="fleet-target-preview" role="list" id={id} tabIndex={0} aria-labelledby={id + "-toggle"}>
      {rows.map(({ m, position }) => {
        const active = activeId === m.id;
        return <li key={m.id} data-preview-id={m.id} data-preview-match={indexById.has(m.id) || undefined}
          ref={active ? current : undefined} aria-current={active || undefined}>
          {entries[position].content}
        </li>;
      })}
    </ul>
  </div>;
});
