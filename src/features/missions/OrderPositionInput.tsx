import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { FleetBatchButton } from "./FleetBatchButton";
import { relativeSelectionIndex } from "./roomSelectionHistory";
import { fleetSearchFilter, foldMissionSearch } from "./viewUtils";

type PositionMode = "number" | "before" | "after";
export type OrderReference = { id: string; side: "before" | "after" };

// Keep typing local even when the selection contains hundreds of rooms.
export function OrderPositionInput({ label, kind, index, total, itemAt, move, cancel, orderedDrafts, onTargetsChanged, initialReference }: {
  label: string;
  kind: "room" | "zone";
  index: number;
  total: number;
  itemAt: (index: number) => { id: string; name: string; detail?: string };
  move: (index: number) => void;
  cancel: () => void;
  orderedDrafts: readonly Mission[];
  onTargetsChanged: () => void;
  initialReference?: OrderReference;
}) {
  const { t } = useI18n();
  const hint = useId();
  const input = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const [mode, setMode] = useState<PositionMode>(initialReference?.side ?? "number");
  const [value, setValue] = useState("");
  const [query, setQuery] = useState("");
  const [anchorId, setAnchorId] = useState(initialReference?.id ?? "");
  const relative = mode !== "number";
  const zone = kind === "zone";
  const candidates = useMemo(() => {
    if (!relative) return [];
    const options = [];
    for (let i = 0; i < total; i++) {
      if (i === index) continue;
      const { id, name, detail } = itemAt(i);
      const display = detail ? name + " · " + detail : name;
      options.push({ id, index: i, slot: String(i + 1), name, display,
        searchText: foldMissionSearch(display + " " + id) });
    }
    return options;
  }, [relative, index, total, itemAt]);
  const needle = foldMissionSearch(query.trim());
  const matches = useMemo(() => needle ? candidates.filter(fleetSearchFilter(needle)) : candidates, [candidates, needle]);
  const anchor = matches.find(item => item.id === anchorId);
  useLayoutEffect(() => {
    // A live title or repository change can remove a candidate without changing the selection.
    if (relative && anchorId && !anchor) setAnchorId("");
  }, [relative, anchorId, anchor]);
  const text = value.trim();
  const to = mode === "number" ? (/^#?[0-9]+$/.test(text) ? Number(text.replace(/^#/, "")) - 1 : -1)
    : anchor ? relativeSelectionIndex(index, anchor.index, mode) : -1;
  const valid = to >= 0 && to < total;
  const invalid = relative ? !matches.length : !!text && !valid;
  const canMove = valid && to !== index;
  const searchLabel = t(zone ? "missions.space.positionZoneSearch" : "missions.space.positionRoomSearch");
  const optionsLabel = t(zone ? "missions.space.positionZoneOptions" : "missions.space.anchorOptions", { count: matches.length });
  const before = mode === "number" ? to < index : mode === "before";
  const message = relative && !anchor
    ? !matches.length ? t(zone ? "missions.space.positionZoneMissing" : "missions.space.anchorMissing")
      : t("missions.space.positionPickHint")
    : !valid ? t("missions.space.positionRange", { total })
    : to === index ? t("missions.space.positionUnchanged")
    : t(before ? "missions.space.positionBefore" : "missions.space.positionAfter",
      { from: index + 1, to: to + 1, name: anchor?.name ?? itemAt(to).name });
  useLayoutEffect(() => {
    if (!relative) input.current?.focus();
    input.current?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [relative]);
  return <div className="fleet-position-input" role="group" aria-label={label} onKeyDown={event => {
    // Keep Delete, navigation and undo inside the editor.
    if (event.key === "Tab") return;
    event.stopPropagation();
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
        event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key === "Escape") {
      if (event.target instanceof HTMLSelectElement && globalThis.CSS?.supports?.("selector(:open)") &&
          event.target.matches(":open")) return;
      event.preventDefault();
      if (event.repeat) return;
      if (relative && query && event.target === input.current) {
        setQuery("");
        setAnchorId("");
      } else cancel();
    } else if (relative && event.target === input.current && (event.key === "ArrowDown" || event.key === "Enter")) {
      event.preventDefault();
      if (event.repeat || !matches.length) return;
      if (event.key === "Enter" && matches.length === 1) setAnchorId(matches[0].id);
      picker.current?.focus();
    } else if (event.key === "Enter" && event.target === input.current) {
      event.preventDefault();
      if (!event.repeat && canMove) move(to);
    }
  }}>
    <select className="fleet-position-mode" aria-label={t("missions.space.positionMode")} value={mode}
      onChange={event => setMode(event.target.value as PositionMode)}>
      <option value="number">{t("missions.space.positionNumber")}</option>
      <option value="before">{t(zone ? "missions.space.beforeZone" : "missions.space.placeMode.before")}</option>
      <option value="after">{t(zone ? "missions.space.afterZone" : "missions.space.placeMode.after")}</option>
    </select>
    {relative ? <>
      <input ref={input} type="search" aria-label={searchLabel} placeholder={searchLabel} value={query}
        autoComplete="off" aria-describedby={hint} onChange={event => {
          setQuery(event.target.value);
          setAnchorId("");
        }} />
      <select ref={picker} className="fleet-position-anchor" value={anchor?.id ?? ""} disabled={!matches.length}
        aria-label={t(zone ? "missions.space.positionZone" : "missions.space.positionRoom")} aria-describedby={hint}
        onChange={event => setAnchorId(event.target.value)}>
        <option value="">{optionsLabel}</option>
        {matches.map(item => <option key={item.id} value={item.id} dir="auto">
          #{item.slot} · {item.display}
        </option>)}
      </select>
    </> : <input ref={input} type="text" inputMode="numeric" autoComplete="off" value={value}
      placeholder={"1–" + total} aria-label={label} aria-describedby={hint} aria-invalid={!!text && !valid}
      onChange={event => setValue(event.target.value)} />}
    <FleetBatchButton orderedDrafts={orderedDrafts} onTargetsChanged={onTargetsChanged}
      actionKey={JSON.stringify([index, to, mode, anchor?.id])} disabled={!canMove} onClick={() => move(to)}>
      {t("missions.space.moveToPosition")}
    </FleetBatchButton>
    <button type="button" aria-keyshortcuts="Escape" onClick={cancel}>{t("missions.common.cancel")}</button>
    <small id={hint} role="status" title={message} data-invalid={invalid || undefined}>{message}</small>
  </div>;
}
