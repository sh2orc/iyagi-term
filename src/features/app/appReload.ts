/**
 * 앱이 스스로 문서를 다시 로드하는 중인가 — 프로젝트 창의 새로 열기·복원.
 *
 * 그 화면이 떠나기 전에 직접 알리므로, 이때는 이탈 확인(beforeunload)을 다시 띄우지 않는다. 앱은 전환을 기록한 뒤
 * 다시 로드하기 때문에 거기서 취소되면 선택만 바뀐 채 화면이 남는다. 데스크톱 앱의 웹뷰(WKWebView)는 beforeunload를
 * 아예 보내지 않는다: 호스트가 이탈 확인 패널을 내놓지 않으면 WebKit이 이벤트를 건너뛰고 pagehide만 보낸다.
 */
let reloading = false;

export const appReloading = () => reloading;

/** 전환을 시작할 때 켜고, 다시 로드에 이르지 못하고 실패했을 때만 끈다. */
export function setAppReloading(value: boolean) {
  reloading = value;
}
