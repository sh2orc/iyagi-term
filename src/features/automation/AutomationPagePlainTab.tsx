import { useEffect, type ComponentProps } from "react";
import { AutomationPage } from "./AutomationPage";
import { keepTabStops } from "../../app/plainTabStops";

/**
 * AutomationPage를 그대로 그리면서 이 화면의 단추가 plain Tab에 닿게 한다(src/app/plainTabStops.ts).
 * 연결 지점은 Workbench.tsx의 lazy 가져오기 한 줄이다 — AutomationPage.tsx는 고치지 않는다.
 */
export function AutomationPagePlainTab(props: ComponentProps<typeof AutomationPage>): JSX.Element {
  // 자식과 같은 커밋에 붙은 뒤 도는 효과라 화면의 <main>이 이미 있다(처음 열 때의 lazy 불러오기도 같다).
  useEffect(() => keepTabStops(document.querySelector("main.automation-page")), []);
  return <AutomationPage {...props} />;
}
