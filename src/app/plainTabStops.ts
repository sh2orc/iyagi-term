/**
 * macOS WebKit의 기본 설정("텍스트 상자와 목록만")에서 Tab은 성격으로 초점을 받는 단추·체크 상자·라디오·
 * 링크를 건너뛰고 입력 칸·목록·`tabindex`가 적힌 요소에만 멈춘다(단추까지 가려면 Option+Tab). `tabindex="0"`을
 * 적어 두면 같은 설정에서도 멈춘다. 이동은 브라우저 계산을 그대로 쓰므로 순서·라디오 묶음(선택된 것 하나)·
 * Shift+Tab·끝에서 페이지 밖으로 나가는 것은 달라지지 않는다. 단추가 원래 닿는 엔진(Chromium)에서는 같은 값일 뿐이다.
 */
const SKIPPED_WITHOUT_TABINDEX = "button, input:is([type=checkbox], [type=radio], [type=submit], [type=button], [type=reset]), a[href]";

/**
 * `root` 안의 단추·체크 상자·라디오·링크에 `tabindex="0"`을 적는다 — 이미 적힌 값(-1 등)은 건드리지 않는다.
 * 새로 그려진 단추와 React가 속성에서 뺀 단추(`tabIndex={-1}` → 없음)도 같게 맞춘다. 돌려주는 함수는 그만둔다.
 */
export function keepTabStops(root: ParentNode | null): () => void {
  if (!root) return () => undefined;
  const automatic = new WeakSet<Element>();
  const markControl = (control: Element) => {
    const index = control.getAttribute("tabindex");
    if (index !== "0") automatic.delete(control);
    if (!control.matches(SKIPPED_WITHOUT_TABINDEX)) {
      // href가 사라진 링크 등에 직접 부여한 탭 순서만 거둔다.
      if (automatic.delete(control)) control.removeAttribute("tabindex");
    } else if (index === null) {
      automatic.add(control);
      control.setAttribute("tabindex", "0");
    }
  };
  const markDescendants = (scope: ParentNode) => {
    for (const control of scope.querySelectorAll(SKIPPED_WITHOUT_TABINDEX)) markControl(control);
  };
  markDescendants(root);
  // 초기 조회로 일부만 바뀌거나 직접 쓴 tabindex가 다시 관찰돼도 화면 전체를 훑지 않는다.
  const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(records => {
    for (const { type, target, addedNodes } of records) {
      if (type === "attributes") {
        if (target !== root && target instanceof Element && root.contains(target)) markControl(target);
        continue;
      }
      for (const node of addedNodes) {
        if (!(node instanceof Element) || !root.contains(node)) continue;
        markControl(node);
        if (node.childElementCount) markDescendants(node);
      }
    }
  });
  observer?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["tabindex", "type", "href"] });
  return () => observer?.disconnect();
}
