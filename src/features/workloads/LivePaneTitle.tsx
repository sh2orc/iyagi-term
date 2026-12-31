import type { ReactNode } from "react";
import { useWorkbenchStore } from "../../store/workbenchStore";

/**
 * 터미널 하나의 지금 제목(스피너 프레임 포함)으로 자식을 그린다. 대기열 서랍은 프레임에 깨지 않는 터미널 목록을
 * 읽으므로(createQuietPanesSelector), 제목을 스피너까지 보이는 행만 이것으로 자기 터미널의 제목을 따로 구독한다 —
 * 프레임마다 그 행만 다시 그린다. 창이 없거나 제목이 비면 undefined.
 */
export function LivePaneTitle(props: {
  leafId: string | undefined;
  children: (title: string | undefined) => ReactNode;
}): JSX.Element {
  const title = useWorkbenchStore((s) => {
    const pane = props.leafId === undefined ? undefined : s.panes[props.leafId];
    return pane?.terminalTitle || pane?.title || undefined;
  });
  return <>{props.children(title)}</>;
}
