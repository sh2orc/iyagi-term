import { type ButtonHTMLAttributes, useRef } from "react";
import type { Mission } from "../../generated/Mission";

// 그룹 복구에는 현재 목록 밖의 작업도 포함되므로 요약 없이 ID만으로도 비교한다.
type Targets = readonly Mission[] | readonly string[] | ReadonlySet<string>;
const targetId = (target: Mission | string) => typeof target === "string" ? target : target.id;

function sameTargets(ids: ReadonlySet<string>, targets: Targets) {
  if (ids.size !== ("size" in targets ? targets.size : targets.length)) return false;
  for (const target of targets) if (!ids.has(targetId(target))) return false;
  return true;
}

// 일반 관제 조작은 ID 집합만 비교한다. 초안 묶음은 실행 순서와 선택 당시의 요약도 같아야 한다.
type BatchTargets =
  | { targets: Targets; orderedDrafts?: never }
  | { orderedDrafts: readonly Mission[]; targets?: ReadonlySet<string> };

export function FleetBatchButton({ targets = [], orderedDrafts, actionKey, onTargetsChanged, onClick, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & BatchTargets & {
  // Reorder history uses immutable snapshots. Equal membership alone cannot identify an order.
  actionKey?: string | ReadonlySet<string>;
  onTargetsChanged: () => void;
}) {
  const capture = () => {
    const ids = new Set<string>();
    for (const target of targets) ids.add(targetId(target));
    return { actionKey, ids, orderedDrafts };
  };
  const pointer = useRef<ReturnType<typeof capture> | null>(null);
  const space = useRef<ReturnType<typeof capture> | null>(null);
  return <button {...props} type="button"
    onPointerDown={event => { if (event.button === 0) pointer.current = capture(); }}
    onPointerCancel={() => { pointer.current = null; }}
    onKeyDown={event => {
      if (event.key === " " && !event.repeat) space.current = capture();
      if (event.key === "Enter" && event.repeat) event.preventDefault();
    }}
    onBlur={() => { space.current = null; }}
    onClick={event => {
      const press = event.detail > 0 ? pointer : space;
      const start = press.current;
      press.current = null;
      if (start && (start.actionKey !== actionKey || !sameTargets(start.ids, targets) ||
          start.orderedDrafts?.length !== orderedDrafts?.length ||
          start.orderedDrafts?.some((draft, index) => draft !== orderedDrafts?.[index]))) {
        onTargetsChanged();
        return;
      }
      onClick?.(event);
    }} />;
}
