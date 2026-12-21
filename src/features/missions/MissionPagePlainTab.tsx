import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { MissionPage } from "./MissionPage";
import { keepTabStops } from "../../app/plainTabStops";

/**
 * MissionPage의 단추가 plain Tab에 닿게 한다(src/app/plainTabStops.ts).
 * 화면의 루트 요소는 로딩·없음·본문에서 바뀌므로, 배치에 끼어들지 않는 바깥 상자를 지켜본다.
 */
export function MissionPagePlainTab(props: ComponentProps<typeof MissionPage>): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => keepTabStops(root.current), []);
  return <div ref={root} style={{ display: "contents" }}><MissionPage {...props} /></div>;
}
