import { useEffect, type ComponentProps } from "react";
import { AutomationPage } from "./AutomationPage";
import { keepTabStops } from "../../app/plainTabStops";

/**
 * AutomationPage를 그대로 그리면서 이 화면의 단추가 plain Tab에 닿게 한다(src/app/plainTabStops.ts).
 * 연결 지점은 Workbench.tsx의 lazy 가져오기 한 줄이다 — AutomationPage.tsx는 고치지 않는다.
 */
export function AutomationPagePlainTab(props: ComponentProps<typeof AutomationPage>): JSX.Element {
  // 자식과 같은 커밋에 붙은 뒤 도는 효과라 화면의 <main>이 이미 있다(처음 열 때의 lazy 불러오기도 같다).
  useEffect(() => {
    const page = document.querySelector<HTMLElement>("main.automation-page");
    if (!page) return;
    const stop = keepTabStops(page);
    // React가 확인 단추를 제거하기 전에 초점을 원래 설정으로 돌려준다.
    const restoreFocus = (event: MouseEvent) => {
      const button = event.target instanceof Element ? event.target.closest(".automation-full[data-confirm] button") : null;
      if (button && document.activeElement === button && !event.defaultPrevented) {
        page.querySelector<HTMLInputElement>("#automation-full-access")?.focus();
      }
    };
    page.addEventListener("click", restoreFocus);
    return () => {
      page.removeEventListener("click", restoreFocus);
      stop();
    };
  }, []);
  return <AutomationPage {...props} />;
}
