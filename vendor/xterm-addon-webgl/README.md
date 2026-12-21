# vendor/xterm-addon-webgl

`@xterm/addon-webgl` 0.19.0(업스트림 커밋 `f447274f430fd22513f6adbf9862d19524471c04`, `@xterm/xterm` 6.0.0의 짝)의
소스를 그대로 가져와 아래 수정을 적용한 사본이다. 앱은 npm 패키지 대신 이 소스를 묶은
`src/vendor/xterm-addon-webgl/addon-webgl.js`를 쓴다(`src/features/terminal/xtermSetup.ts`).

## 왜

WKWebView(Tauri)에서 한글·색이 많은 TUI 출력(Claude Code 등)을 오래 보면 일부 글자만 다른 글리프의 조각·상자로
깨져 보이고, 드래그로 선택하면(그 셀을 다시 그리면) 정상으로 돌아오는 증상이 있었다. 원인은 애드온의 글리프
아틀라스: 페이지가 16장에 이르면 4장을 하나로 합치는데(merge), 그 병합이 한 프레임의 셀 갱신 도중에 일어나면
이미 써 둔 정점이 옛 페이지 번호·좌표를 가리킨 채 그려지고, 그 pane에 더 그릴 일이 없으면 그 프레임이 그대로
남는다. 업스트림은 이를 안정 릴리스에는 아직 담지 않고 `0.20.0-beta`(코어 `6.1.0-beta` 필요)에만 고쳤다.
코어 업그레이드는 IME 브리지 등 코어 내부에 기대는 부분이 많아 미루고, 애드온만 패치해 묶는다.

## 적용한 업스트림 수정(xterm.js PR)

| PR | 내용 |
| --- | --- |
| [#5883](https://github.com/xtermjs/xterm.js/pull/5883) | 갱신 도중 페이지 병합이 일어나면 모델을 다시 만들고 텍스처를 모두 다시 올린다(`MERGE_RETRY_LIMIT`). `AtlasPage.version`을 전역 단조 증가 값으로 바꿔, 병합 뒤 같은 인덱스에 다른 페이지가 오는 경우를 놓치지 않는다. `RectangleRenderer` 정점 버퍼 확장 크기(+1 뷰포트 지우기 사각형). |
| [#6042](https://github.com/xtermjs/xterm.js/pull/6042) | 병합 알림을 소비 1회 플래그(`_requestClearModel`) 대신 `pageLayoutVersion`으로 바꾸고, 렌더러마다 마지막으로 본 값을 기억한다 — 아틀라스를 공유하는 다른 터미널도 다음 프레임에 모델을 다시 만든다. |
| [#6055](https://github.com/xtermjs/xterm.js/pull/6055) | `clearTexture()`도 `pageLayoutVersion`을 올린다(한 터미널이 아틀라스를 지워도 다른 터미널이 낡은 좌표로 그리지 않게). |
| [#6043](https://github.com/xtermjs/xterm.js/pull/6043) | 같은 크기 4장이 없어 병합할 수 없거나 큰 글리프용 페이지가 상한을 넘기면, 페이지를 더 만들지 않고 전부 비운다(`_evictAllPages`) — 텍스처 유닛 수를 넘어 `undefined.version`으로 죽던 경로. 렌더러는 페이지 수를 유닛 수로 잘라 쓴다. |
| [#5987](https://github.com/xtermjs/xterm.js/pull/5987) | 아틀라스 텍스처에 밉맵을 만들지 않는다(1:1로만 샘플하므로 불필요하고, 일부 드라이버에서 `GL_INVALID_OPERATION`으로 텍스처가 불완전해졌다). `LINEAR` 필터 명시. |
| [#5929](https://github.com/xtermjs/xterm.js/pull/5929) | 아틀라스 공유 판정(`configEquals`)에 `deviceMaxTextureSize`·`deviceCellWidth`·`deviceCellHeight`를 넣는다. |
| [#5923](https://github.com/xtermjs/xterm.js/pull/5923) | `TextureAtlas.dispose()`가 `onRemoveTextureAtlasCanvas` 이미터도 해제한다. |

0.19.0에 없는 로그 서비스 대신 페이지 상한 초과 경고는 `console.warn` 한 번으로 남긴다.

## 이 저장소 고유 수정(업스트림 PR 아님)

**오래 켜 두면 글자가 사라지거나 깨지던 것 — 렌더러가 스스로 회복하지 못하던 상태들.**

아래는 모두 실제 WKWebView(macOS 26.6)에서 이 번들로 재현하고 고친 뒤 다시 확인했다.

1. **그리다 실패한 프레임.** `_updateModel()`은 셀을 "그렸음"으로 모델에 적은 *다음* 정점을 쓴다. 그 사이
   글리프 굽기(`getImageData` 등)가 한 번이라도 던지면 그 셀은 이후 같은 값으로 비교돼 다시는 쓰이지 않는다 —
   전체 refresh를 해도 글자가 빈 채이고, `clear`로 셀 값이 바뀌어야 돌아온다. `renderRows()`가 예외를 받아
   모델을 버리고 화면 전체를 다시 그린다. 이어서 실패하면 아틀라스를 다시 굽고, 4번 연속이면 기존 컨텍스트
   상실 경로로 넘긴다. 굽다 만 글리프의 `save()`/`clip()`이 임시 캔버스에 남지 않게 상태도 되돌린다.
2. **GPU 프로세스를 잃은 뒤의 공유 아틀라스.** 페이지 캔버스는 WebGL 컨텍스트와 같은 프로세스에 있어 함께
   비워지는데, 컨텍스트가 복구돼도 아틀라스는 다른 터미널이 소유해 살아남고 "구워 둔 글리프"로 남는다(모든
   터미널에서 글자가 사라지고 `clear`로도 돌아오지 않는다). 상실 시 `markContentsLost()`로 표시하고 다음
   프레임 첫머리에서 전부 다시 굽는다(`recoverLostContents()`).
3. **열×행 곱이 같은 크기 변경**(96×20 → 60×32). `RenderModel.resize()`가 곱만 보고 `lineLengths`를 그대로
   둬, 늘어난 아래 행이 그려지지 않았다. 행 수를 따로 비교한다.
4. **컨텍스트 낭비.** 폐기한 렌더러의 컨텍스트는 GC 때까지 브라우저 한도(WebKit 16개)를 차지해, 10 pane 탭을
   오가면 살아 있는 pane의 컨텍스트가 대신 상실됐다(탭 전환 40회에 상실 384건, 그중 살아 있는 것 30건 → 0건).
   `WEBGL_lose_context.loseContext()`는 한도 계산에서 빠지지 않아 효과가 없었다(측정). `ContextPool`이 다음
   렌더러에 그대로 물려준다.
5. **끝없이 크는 아틀라스.** 병합만으로는 상한이 없어 한 장이 8192²(256MB)까지 자라고 프레임이 최대 0.6초
   멈췄다. 페이지 합계를 `MAX_ATLAS_PIXELS`(128MB)로 묶고 넘으면 비운다(같은 부하에서 최대 0.18초).
   이 상한은 창 넓이의 1.5배로 더 줄인다(`_maxPixels`). 페이지는 아틀라스를 함께 쓰는 터미널마다 GPU에 한 벌씩
   더 복사되기 때문이다. 비우거나 합치거나 아틀라스를 바꾼 뒤 남는 복사본도 다음 프레임에 놓는다
   (`_clearAtlasPageTexture`).
6. **회수되지 않던 GPU 메모리.** macOS 26의 WebKit은 축소본(mipmap)을 쓰지 않는 텍스처에도 그 자리를 모두 잡고,
   다른 크기의 페이지를 올리면 작은 축소본 단계가 옛 저장 공간을 통째로 붙들어 둔다. 출력이 멈춰도 돌아오지 않는다.
   앱 화면(터미널 6개, 1500×900@2x)에 색이 다양한 출력을 보내자 웹 프로세스가 8.1GB에 머물렀다(최고 8.9GB).
   `TEXTURE_MAX_LEVEL`을 0으로 묶으면 생기지 않는다. 시험용 WebKit(Playwright 2359)과 Chrome에서는 나타나지
   않으므로, 이 값은 묶음 파일의 글자로 확인한다(`tests/vendoredWebglAddon.test.ts`).
7. **터미널 크기의 버퍼 두 벌.** 링크 밑줄용 캔버스는 밑줄이 있을 때만 보인다 — 비어 있어도 보이는 동안은 화면
   버퍼를 하나 차지한다. 풀에 넣은 컨텍스트는 1×1로 줄여도 마지막에 보인 버퍼를 쥐고 있어, 문서에 붙인 채 몇
   프레임을 더 그려 놓게 한다(`ContextPool`).

컨텍스트 상실 이벤트 없이 GPU 메모리만 회수되는 경우(잠자기 등)는 앱이 맡는다
(`src/features/terminal/rendererRecovery.ts`).

**장시간 사용 중 아틀라스 초기화와 병합 복구를 보강했다.**

아틀라스를 지울 때 첫 페이지만 확인하면 병합된 첫 페이지의 현재 행이 비어 있어도 다른
글리프가 남을 수 있다. 모든 페이지를 확인하고, 각 페이지의 글리프 목록과 사용량도 함께
초기화한다. 지워진 글리프가 이후 병합에서 오래된 페이지 번호로 사용되는 것을 막는다.
보이지 않는 글리프의 캔버스 저장 상태도 복원한다. 한 화면을 그리는 동안 페이지 구성이
반복적으로 바뀌어 재시도 한도에 이르면 오래된 좌표로 그리지 않고 기존 렌더러 복구
경로로 넘긴다.

**`BaseRenderLayer`가 쓰지도 않는 텍스처 아틀라스를 잡던 것을 걷어냈다.**

`BaseRenderLayer._refreshCharAtlas()`는 `acquireTextureAtlas(..., 2048)`로 아틀라스를 잡고 `warmUp()`까지
돌렸지만, `_charAtlas` 필드는 이 클래스에서도 유일한 구현체인 `LinkRenderLayer`에서도 **한 번도 읽히지
않는다** — 링크 밑줄은 2D 컨텍스트의 `fillStyle`로 사각형을 그릴 뿐이다. 문제는 두 가지였다.

1. 마지막 인자가 `2048` 하드코딩이라 `WebglRenderer`가 쓰는 `gl.MAX_TEXTURE_SIZE`(Apple GPU에서 16384)와
   절대 같아지지 않는다. `configEquals`가 `deviceMaxTextureSize`를 비교하므로(위 #5929) 한 터미널이
   **설정이 다른 아틀라스 두 개를 소유**하게 된다.
2. `acquireTextureAtlas`의 소유권 루프는 이 터미널이 가진 **첫 번째 엔트리만 보고 `break`** 한다. 두 엔트리
   각각의 `ownedBy`가 길이 1이므로, 한쪽 렌더러의 acquire가 **다른 쪽 렌더러가 지금 쓰고 있는 아틀라스를
   `dispose()`** 한다.

그 결과 글꼴 크기가 바뀔 때마다(`fontSize`는 아틀라스 config의 일부다) 아틀라스가 불필요하게 두 번씩
버려지고 다시 만들어지며 ASCII 93자 `warmUp()`도 두 배로 돌았다. 글리프 래스터 비용은 셀 픽셀 넓이에
비례하므로 이 낭비는 **글꼴을 키울수록 커진다** — pane 줌에서 확대만 유독 걸리던 원인이다.

`_charAtlas` 필드·`_refreshCharAtlas()`와 그 호출부 세 곳(생성자의 `onChangeColors`, `_setTransparency`,
`resize`), 그리고 쓰이지 않게 된 import를 지웠다. 링크 레이어는 글리프를 그리지 않으므로 렌더링 결과는
같다. 업스트림을 올릴 때 이 수정이 들어갔는지 따로 확인해야 한다.

**다시 붙인 pane 하나만 새로 그리는 `refreshGpuState()`를 더했다.**

`clearTextureAtlas()`는 아틀라스를 함께 쓰는 모든 터미널의 글리프를 지워, 보이는 다른 pane까지 다음 프레임에
모델을 다시 만들고 글리프를 다시 굽게 한다(#6055). 숨겼다 다시 붙인 pane(탭 복귀·분할)은 자기 모델과 아틀라스
페이지 텍스처만 새로 하면 되므로, 앱은 그때 이 메서드를 쓴다. 잠자기 복귀처럼 공유 아틀라스 자체를 다시 구워야
하는 복구는 그대로 `clearTextureAtlas()`다(`src/features/terminal/registry.ts`의 `refreshRenderer`).

**숨긴 pane의 커서 깜박임을 멈춘다.** 앱은 탭을 숨길 때 pane의 DOM만 떼고 렌더러는 남긴다. WebKit은 초점이 있던
터미널을 떼어도 blur를 보내지 않아(Chromium은 보낸다), 깜박임 타이머가 600ms마다 아무도 보지 않는 프레임을
계속 예약했다. 깜박일 때 화면 요소가 문서에 없으면 멈추고, 다음 focus가 다시 시작한다.

**렌더러를 버릴 때 커서 깜박임 타이머도 멈춘다.** 깜박임 관리자를 담는 `_cursorBlinkStateManager`만
`_register`로 등록되지 않아(업스트림 0.19.0도 같다), `dispose()`한 렌더러의 600ms 타이머와 프레임 예약이 남았다.
보이는 채 초점이 있던 pane의 렌더러를 버리면(컨텍스트 상실, WebGL 끄기) 그 타이머가 버린 렌더러와 터미널을 붙든
채 계속 돌았다. 등록해 두어 해제 때 함께 지운다(`tests/webglCursorBlink.test.ts`).

**풀에 넣지 않는 컨텍스트의 캔버스도 줄인다.** 위 4·7번의 `ContextPool`은 풀에 넣는 컨텍스트만 1×1로 줄였다.
잃은 컨텍스트, 프레임이 계속 실패해 포기한 렌더러의 컨텍스트, 풀(12개)이 찬 뒤의 컨텍스트는 터미널 크기의
그리기 버퍼를 쥔 채 GC를 기다렸다. `returnContext()`가 풀에 넣을지 정하기 전에 먼저 줄이고, 포기한 렌더러는
`reusable` 인자를 `false`로 넘긴다(`tests/webglContextRelease.test.ts`).

**만들다 실패한 렌더러가 가져간 것을 돌려준다.** 시작 도중 컨텍스트를 잃으면 `gl.createProgram()`·`createBuffer()`
등이 null을 돌려 생성자가 던진다. 애드온은 렌더러를 받지 못해 아무도 `dispose()`하지 않았고, WebGL 캔버스와 링크
레이어 캔버스가 터미널 화면 요소에 남은 채 테마·옵션·창·링크 이벤트 구독과 `ResizeObserver`가 렌더러를 붙들었다.
앱이 다시 만들 때마다(`src/features/terminal/registry.ts`, 2·8·30초 뒤) 한 벌씩 더 쌓였다. 생성자 본문을 `try`로
감싸, 던지면 등록한 것을 해제하고 해제 때와 같은 `release`로 캔버스를 뗀 뒤, 그 컨텍스트는 풀에 넣지 않고 줄여서
다시 던진다(`tests/webglContextRelease.test.ts`). `createProgram()`도 링크 성공·실패나 셰이더 컴파일 예외와
관계없이 붙인 셰이더를 떼어 지우고, 성공하지 못하면 프로그램도 지운다 — 풀에서 다시 쓰는 컨텍스트에 렌더러마다
셰이더가 쌓이지 않게(`tests/rectangleRenderer.test.ts`).

**분수 DPR(Windows 125%/150% 배율)에서 글자가 옅게 번져 보이던 두 군데.**

정수 DPR 화면(macOS 망망 2, 배율 100%)에서는 아래 두 경로가 처음부터 무해해 증상이 없었다 — Windows에서만
"텍스트가 약간 깨지듯이" 보이는 것과 정확히 대응한다. 업스트림에는 이 조합의 원인 분석이 없다(#2033이
WebGL 렌더러 추적 이슈).

1. `WebglRenderer._updateDimensions()`가 CSS 캔버스 크기를 **정수로 반올림**한다. 분수 DPR에서는
   `셀 배수 백퍼 / dpr`이 소수(예: 1188/1.25 = 950.4)인 경우가 흔한데, 반올림된 CSS 크기의 실제 디바이스
   박스는 백퍼 스토어와 어긋난다. 그러면 `DevicePixelObserver`(`devicePixelContentBoxSize`)가 관찰된 박스로
   백퍼를 다시 맞추고(`_setCanvasDevicePixelDimensions`), 글리프를 찍는 정점은 `관찰된 폭 / cols` 피치 —
   **소수 디바이스 픽셀** — 로 놓이며 LINEAR 텍스처 샘플링으로 모든 글리프가 살짝 번진다. 반올림 대신 정확한
   몫 `device / dpr`을 CSS 크기로 쓴다: 요소 박스가 백퍼와 정확히 겹치고(컴포지터 1:1 블릿),
   `devicePixelContentBoxSize`가 셀 배수를 그대로 보고해 관찰자 자체가 발화하지 않게 된다.
   `devicePixelRatio`의 부동소수점 잡음(1.100000023841858 vs 1.1)은 박스를 1e-6 css px 수준으로만 움직여
   디바이스 픽셀 격자가 흡수한다 — 업스트림 주석이 걱정하던 정밀도 문제와는 다른 자릿수다.
2. 아틀라스가 글리프를 `fontSize × dpr` px로 구운다. 분수 DPR에서는 16.25px·19.5px 같은 **분수 폰트
   크기**가 되어 정수 픽셀 힌팅이 걸리지 않고, 아틀라스 글리프 전체가 물러 구워진다(텍스처 LINEAR 샘플링이
   한 번 더 흐리게 한다). `Math.round(fontSize × dpr)`로 정수 디바이스 픽셀 크기로 구운다 — 잉크 크기 차이는
   ≤0.5 디바이스 픽셀(~3%)이고, 아틀라스 공유 판정(`configEquals`)은 `fontSize`·`devicePixelRatio`를 따로
   비교하므로 영향받지 않는다.

## 다시 묶기

```sh
node scripts/build-webgl-addon.mjs   # = npm run build:webgl-addon
```

esbuild가 `src/WebglAddon.ts`를 진입점으로 묶는다. 애드온이 코어 내부 모듈(`browser/…`, `common/…`, `vs/…`)을
가져오는 것은 업스트림 웹팩 번들과 같이 설치된 `@xterm/xterm`의 `src/`에서 해결하고, 클래스 필드는 업스트림
tsc 설정과 같이 대입 의미론(`useDefineForClassFields: false`, target es2021)으로 컴파일한다. 결과 번들은
저장소에 넣는다 — 앱 빌드(`vite build`)는 이 스크립트에 기대지 않는다. 타입은
`src/vendor/xterm-addon-webgl/addon-webgl.d.ts`(업스트림 typings와 같은 API).

## 업스트림을 올릴 때

`@xterm/addon-webgl`/`@xterm/xterm`을 안정판으로 올려 위 수정이 모두 들어가면 이 디렉터리와 번들을 지우고
`xtermSetup.ts`의 import를 패키지로 되돌린다. 그 전까지는 `node_modules/@xterm/addon-webgl/src`와 이 `src`를
diff해 패치를 유지한다.

## 검증

- **번들이 소스와 같은지**: CI(frontend 잡)가 이 스크립트로 다시 묶어 커밋된 번들과 비교한다. 소스만 고치고
  번들을 다시 묶지 않으면 실패한다. 위 "이 저장소 고유 수정"이 소스에만 들어가고 번들에서 빠진 채 배포된 적이
  있다 — 그동안 창 크기를 바꿀 때마다 아틀라스를 버리고 다시 그렸다. `tests/vendoredWebglAddon.test.ts`는 각
  수정의 흔적이 번들에 있는지 본다.
- **아틀라스 병합**: 실제 xterm+이 애드온을 헤드리스 Chrome(ANGLE Metal)과 WKWebView 시험대에서 돌려, 다른
  pane이 아틀라스 페이지를 16장 넘게 채워 병합을 여러 번 일으키는 동안 병합 직후 프레임의 정점이 아틀라스와
  어긋나지 않고(패치 전: 한 화면의 920셀 중 886셀이 낡음), 화면 픽셀이 다시 그린 것과 같음을 확인했다.

## 라이선스

MIT — Copyright (c) 2017 The xterm.js authors (LICENSE).
