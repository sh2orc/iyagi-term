# IYAGI Terminal

**Your Interface to AGI** — Talk to AI. Build with AGI.

한국어 | **[English](README.md)** · [다운로드](#다운로드) · [릴리스 노트](RELEASE.md) ·
[AI 작업 사용법](docs/orchestration/USER_GUIDE_KR.md)

<img src="iyagi.png" alt="IYAGI" width="400">

IYAGI Terminal은 이미 쓰고 있는 AI 코딩 CLI — **Claude Code, Codex, OpenCode** — 를 그대로
실행하면서, 그 CLI들이 쓰는 머신 자원을 관리하는 데스크톱 터미널입니다.

모델 선택·LLM 호출·대화는 각 CLI가 계속 맡습니다. IYAGI는 그 아래 전부 — PTY, 프로세스 그룹,
admission 제어, CPU·메모리 압력, 세션 자체 — 를 창보다 오래 사는 사용자 권한 Rust 데몬
(`iyagi-termd`)으로 소유합니다. Tauri 2 + React + xterm.js로 만들었습니다.

<p align="center">
  <a href="docs/media/iyagi-term-intro.mp4">
    <img src="docs/media/iyagi-term-intro.webp" alt="30초로 보는 IYAGI Term: 기존 AI 코딩 CLI 실행, admission 제어, 자원 가드, 창을 닫아도 유지되는 세션" width="800">
  </a>
  <br>
  <sub>30초 소개 영상(영어) · <a href="docs/media/iyagi-term-intro.mp4">MP4, 1080p</a></sub>
</p>

## 다운로드

설치 파일은 **[GitHub Releases](https://github.com/sh2orc/iyagi-term/releases)**로 배포합니다.

**최신: [0.1.27](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.27)** (2026-12-07) —
연결이 잠깐 흔들려도 터미널이 빨간 "세션에 연결하지 못했습니다" 화면으로 굳지 않고 스스로 다시
붙으며, 재생 중 붙여넣기가 버려지지 않습니다. macOS 전용이며 Windows는
[0.1.25](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.25)에 머뭅니다.
[새로운 점](#0127의-새로운-점)을 참고하세요.

<p align="center">
  <a href="https://github.com/sh2orc/iyagi-term/releases/latest">
    <img src="https://img.shields.io/badge/Download-macOS%20%C2%B7%20Apple%20Silicon-000000?style=for-the-badge&logo=apple&logoColor=white" alt="IYAGI Terminal macOS(Apple Silicon) 다운로드">
  </a>
  <a href="https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.25">
    <img src="https://img.shields.io/badge/Download-Windows%20%C2%B7%20x64-0078D4?style=for-the-badge" alt="IYAGI Terminal Windows(x64) 다운로드">
  </a>
</p>

| 플랫폼 | 파일 | 크기 | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.27_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.27/IYAGI.Term_0.1.27_aarch64.dmg) | 18 MB | `45d3b74a2d1be197393a9b9a2955b1cf49a3c67f75366529107f6c5a017886d7` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.25_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.25/IYAGI.Term_0.1.25_x64-setup.exe) | 12 MB | `acf2d6fd373a00407933ee726ec347a4c199f068bf19e82cee98fa2c0f22ae6a` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.25_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.25/IYAGI.Term_0.1.25_x64_en-US.msi) | 17 MB | `0b860db9e6f33962b0c8d467a02e624f87148a1bca1175147e9ea6e80b009be5` |

0.1.27의 Windows 설치 파일은 아직 빌드하지 않아 위 Windows 버튼과 행은 0.1.25를 가리킵니다.

열기 전에 받은 파일을 확인하세요.

```sh
# macOS
shasum -a 256 ~/Downloads/IYAGI.Term_0.1.27_aarch64.dmg
```

```powershell
# Windows
Get-FileHash "$HOME\Downloads\IYAGI.Term_0.1.25_x64-setup.exe" -Algorithm SHA256
```

결과가 위 해시, [RELEASE.md](RELEASE.md)의 해시, 릴리스 페이지에서 GitHub가 첨부 파일 옆에 보여
주는 digest와 모두 같아야 합니다.

<details>
<summary>Windows: 서명 없는 설치 파일과 요구 사항</summary>

Windows 설치 파일과 그 안의 실행 파일은 **코드 서명이 없습니다**. SmartScreen이 "Windows의 PC
보호" 창을 띄울 수 있으며, 해시를 확인한 뒤 **추가 정보 › 실행**을 선택하세요. 두 설치 파일 중
하나만 사용하세요. 데몬에는 Microsoft Visual C++ 2015–2022 재배포 패키지(x64)가 필요하고, 앱은
WebView2 런타임을 사용합니다.

수정하지 않은 `v0.1.25` 태그로 Windows PC에서 빌드했습니다. 메모리 자원 가드는 Windows에서 아직
동작하지 않습니다(프로세스 일시 정지와 커널 메모리 압력 신호 없음). 설치 파일과 앱 화면은
테스트하지 않았습니다.
</details>

<details>
<summary>macOS 서명과 신뢰</summary>

앱과 DMG는 Developer ID로 서명하고 hardened runtime으로 빌드해 공증했으며, 티켓을 DMG에
스테이플했습니다. 그래서 Gatekeeper 경고 없이 열립니다 — `spctl`은 `source=Notarized Developer ID`로
판정합니다.

macOS 설치 파일은 아직 CI가 아니라 릴리스용 Mac에서 빌드·공증합니다. 릴리스를 만드는 절차와 릴리스
무결성 로드맵은 [releases/README.md](releases/README.md)를 참고하세요.
</details>

<details>
<summary>다른 플랫폼과 소스 빌드</summary>

macOS(Apple Silicon)와 Windows(x64) 설치 파일을 배포합니다. CI([.github/workflows/ci.yml](.github/workflows/ci.yml))는
Linux `.deb`와 Windows/macOS 릴리스 바이너리(설치 파일 없음)를 만듭니다.

소스에서 직접 빌드: `npm ci && npm run tauri build` ([개발](#개발) 참고).
</details>

<details>
<summary>이전 버전</summary>

모든 버전의 설치 파일과 노트는 [릴리스 페이지](https://github.com/sh2orc/iyagi-term/releases)에
있습니다. 0.1.2까지는 DMG를 저장소의 `releases/`에 커밋했지만, 이제는 릴리스 첨부 파일로만
배포합니다.
</details>

## 0.1.27의 새로운 점

- **터미널이 스스로 다시 붙습니다.** 세션 연결이 시간 초과하거나 재접속 뒤 복구가 중간에 멈추면 모든
  pane이 빨간 "세션에 연결하지 못했습니다" 화면으로 남아 재시도를 눌러야 했습니다. 이제 pane은 "기록
  재생 중…"으로 남아 스스로 다시 시도하고, 빨간 화면은 세션이 없어졌거나 실패가 1분쯤 이어질 때만
  나옵니다.
- **바쁜 요청 하나가 데몬 연결을 닫지 않습니다.** 요청 하나를 처리하는 동안 쌓인 이벤트가 연결의 큐를
  채우면 데몬이 연결을 닫았습니다. 이제 요청을 처리하는 동안에도 큐를 비웁니다.
- **재생 중 붙여넣기를 버리지 않고**, 자동 입력 단추는 요청이 진행 중임을 보이며 실패한 요청을 남겨
  둡니다.
- **업그레이드.** 설정 › 일반에서 데몬을 다시 시작하세요. 전체 내용: [RELEASE.md](RELEASE.md).

## 0.1.26의 새로운 점

- **자동 입력 화면을 열어도 연결이 끊기지 않습니다.** 규칙 목록에 실리는 최근 변경 기록이 메시지 상한
  64 KiB를 넘으면 데몬이 연결 전체를 닫아, AI 연결 상자에 "rpc timed out"이 뜨고 같은 연결의 세션
  연결과 입력도 함께 실패했습니다. 이제 목록은 들어가는 만큼 최신 기록만 보내고, 너무 큰 응답은 그
  호출만 실패시킵니다.
- **터미널이 화면을 따라잡는 동안 친 키를 버리지 않습니다.** 세션 연결·재생 중 입력을 모아 두었다가
  live가 되면 친 순서대로 보냅니다.
- **업그레이드.** 설정 › 일반에서 데몬을 다시 시작하세요. 전체 내용: [RELEASE.md](RELEASE.md).

## 0.1.25의 새로운 점

- **입력이 다시 터미널로.** 분할, 탭 전환, pane·대화상자 닫기, 벨·상태 표시줄·셸 선택·탭 메뉴를 쓴
  뒤에 보고 있는 pane이 다시 입력을 받습니다. 상단 바 단추는 클릭해도 초점을 가져가지 않고, 대화상자는
  열리면 초점을 받아 Esc로 닫히며, Tab으로 pane에 들어가면 그 pane이 선택됩니다.
- **느린 호출로 인한 "rpc timed out" 해결.** AI 작성기 연결 호출, 세션 검색, 프로세스 목록을 연결의
  요청 루프 밖에서 처리해, 응답 없는 AI 주소가 세션 연결과 입력을 막지 않습니다.
- **로그인 항목.** 앱 두 개가 동시에 등록해도 안전하고, macOS의 백그라운드 실행 허용이 필요하면
  알려 줍니다.
- **자동 입력·설정.** 쓰다 만 규칙이 화면을 떠나도 남고, "기본값으로 되돌리기"는 연동·단축키·트랙패드
  설정을 그대로 두며, 지정 글꼴을 지우면 바로 적용됩니다.
- **업그레이드.** 설정 › 일반에서 데몬을 재시작하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.24의 새로운 점

- **터미널 작업 넘기기.** 세션을 Claude, Codex, OpenCode, Kimi 중 하나에 저널 발췌와 함께 넘길 수 있고,
  사용량 한도에 닿으면 자동으로 이어 갈 수 있습니다.
- **헤더에 git 브랜치.** 터미널 헤더에 현재 브랜치가 표시됩니다.
- **팔레트·검색·레이아웃.** 명령 팔레트와 검색 대화상자, 탭을 다른 레이아웃으로 옮기는 대화상자가
  추가되었습니다.
- **미션·모니터·설정.** 미션 화면, 리소스 모니터, 설정(단축키·터미널 패널)을 다듬었고, 데몬이 뜨는 동안
  시작 로딩 상태를 보여 줍니다.

## 0.1.23의 새로운 점

- **자동 입력: hook 없이 Codex 차례 인식.** "응답이 끝나면"이 Codex가 남기는 세션 기록으로 차례 끝을
  알아서, Codex hook을 등록하고 신뢰하지 않아도 동작합니다.
- **자동 입력: Codex에 보낸 글이 제출됨.** Codex가 바쁠 때 보낸 글이 빈 줄과 함께 입력 칸에 남고
  제출되지 않던 문제를 고쳤습니다.
- **자동 입력: 사람을 기다리며 멈추지 않음.** 입력 줄에 치다 만 글이 있으면 지우고 보내고, AI 작성기는
  멈추는(HOLD) 대신 사람이 끼어들 자리를 스스로 정해 이어 가게 합니다. 목표를 이루면 그 터미널을
  끝내는 것은 같습니다.
- **AI 작성기·화면.** 실패를 원인별로 처리하고, 출력 속 비밀 값은 가려서 보내며, 자동 입력 화면에서
  만들기 버튼이 스크롤 없이 보입니다.
- **업그레이드.** 설정 › 일반에서 데몬을 재시작하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.22의 새로운 점

- **자동 입력: 백그라운드 셸에 멈추지 않음.** Claude가 백그라운드 셸(개발 서버·감시 등)을 띄워 둔 채
  응답을 끝내도 "응답이 끝나면" 규칙이 그 셸이 끝나기를 기다리지 않고 보냅니다.
- **자동 입력: 기다리는 까닭 표시.** 에이전트가 아직 작업 중이라고 알리는 동안(중간 보고 뒤
  백그라운드 에이전트가 도는 경우 등) 규칙 목록에 "AI CLI가 작업 중입니다"가 보입니다.
- **자동 입력 수정.** 저절로 재개한 뒤 직접 입력하면 다시 멈추고, 입력한 API 키는 그 서버에만
  보내며, 화면 배치 몇 가지를 고쳤습니다.
- **업그레이드.** 설정 › 일반에서 데몬을 재시작하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.21의 새로운 점

- **자동 입력: 모델을 목록에서 고르기.** API 주소와 키를 넣으면 AI 연결이 그 주소가 제공하는
  모델을 불러와 드롭다운으로 보여 줍니다. 모델 id를 직접 입력할 수도 있습니다.
- **자동 입력: 멈춘 터미널이 다시 시작.** 직접 입력해서 멈춘 터미널은 한동안 입력이 없으면 다시
  돕니다(기본 2분, 규칙마다 바꾸거나 끌 수 있음). AI가 사람을 불러 멈춘 경우는 지금처럼 재개를
  눌러야 합니다.
- **업그레이드.** 설정 › 일반에서 데몬을 재시작하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.20의 새로운 점

- **sleep 후 터미널 화면.** Mac이 잠들었거나 창이 가려져 있던 동안 GPU가 회수한 글자를 다시
  올려, 글자가 비거나 깨지지 않습니다. 닫힌 렌더러를 재사용해서 탭을 오가도 살아 있는 창의 WebGL
  컨텍스트를 유지합니다.
- **예약 명령 페이지 목록.** 예약 목록은 한 번에 50개씩 불러오고, 예약·자동 계속 입력은 승인 메뉴,
  비밀번호 입력 칸, 사용자가 치는 중에는 기다립니다.
- **자동 입력 기록을 데이터베이스에.** 최근 1,000개 이벤트가 데몬을 재시작해도 남고, 규칙 입력 폼은
  단계별 안내로 나뉘며, CLI가 없는 경우와 실행 실패를 구분해서 알려 줍니다.
- **Windows.** `ccd`와 `ccg`를 PowerShell 7과 Windows PowerShell 프로필에 설치할 수 있습니다.
- **업그레이드.** 설정 › 일반에서 데몬을 재시작하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.19의 새로운 점

- **자동 입력: 'AI가 작성'.** 규칙에 목표를 적고 OpenAI 호환 API(주소·모델·키 — OpenAI, OpenRouter,
  Ollama, LM Studio 등)를 연결하면, 조건이 찰 때마다 AI가 그 터미널의 최근 출력을 보고 다음 지시를
  씁니다. 목표를 이루면 그 터미널을 끝내고, 사람이 봐야 하면 멈추고 이유를 알립니다. 키는 OS
  키체인에 두며, 터미널 출력이 그 API로 나간다는 점에 유의하세요.
- **업그레이드.** 설정 › 일반에서 데몬을 재시작하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.18의 새로운 점

- **"응답이 끝나면"이 새 Claude Code 세션에서도 동작합니다.** 아직 대화가 저장되지 않은 세션(막
  띄웠거나 `/clear` 직후)에서 첫 응답의 끝을 놓쳐 아무것도 입력하지 않던 문제를 고쳤습니다.
  이제 처음부터 알아채며, 막 띄운 세션에는 바로 입력하지 않고 첫 응답이 끝나기를 기다립니다.
- **업그레이드.** 설정 › 일반에서 데몬을 재시작하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.17의 새로운 점

- **예약 명령이 AI CLI에서 제출됩니다.** Claude Code·Codex에 예약한 명령이 입력만 되고 제출되지
  않은 채, 다음 자동 입력이 그 아래에 또 입력되던 문제를 고쳤습니다. 이제 자동으로 보내는 입력은
  글자를 먼저 치고 터미널에 그 글자가 보인 뒤 Enter를 따로 누르며, 제출되지 않은 글자 아래에는 더
  치지 않고 기다립니다.
- **업그레이드.** 설정 › 일반에서 데몬을 재시작하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.16의 새로운 점

- **자동 입력.** 새 화면(상단 바 버튼, 메뉴 막대, pane 우클릭 메뉴, 커맨드 팔레트)에서 규칙을
  만들면 AI CLI가 응답을 마칠 때, N분마다, 출력이 멈출 때, 어떤 문구가 나올 때 고른 터미널에
  텍스트를 입력하고 Enter를 누릅니다. 여러 단계를 차례대로 보내거나, 멈춤 문구·최대 횟수·변경 없는
  차례·끝낼 시각에서 멈추게 할 수 있고, **지금 보내기**로 한 번 바로 보냅니다. 승인 메뉴, 비밀번호
  입력 칸, 치다 만 입력이 보이거나 AI CLI가 답을 기다리면 보내지 않고 이유를 알려 줍니다.
- **정한 시각에 한 번 보내기**도 같은 화면으로 옮겼고 같은 안전장치를 따릅니다.
- **업그레이드.** 설정 › 일반에서 데몬을 재시작하세요. Codex는 설정 › 연동에서 hook을 다시
  적용해 `Stop`을 더해야 합니다. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.15의 새로운 점

Windows 설치 파일만 갱신했고 macOS는 아직 0.1.14입니다. 기능 변경은 없습니다. 소스는 0.1.14에
Windows 빌드 수정, lint 정리, CI의 GitHub 호스티드 러너 이전을 더한 것입니다.

## 0.1.14의 새로운 점

- **GLM-5.4 프리셋.** 설정 › 연동 › Z.ai Coding Plan › 주 모델에 `glm-5.4[1m]`이 추가됐습니다.
  기본값은 그대로 `glm-5.3[1m]`입니다.
- **모델 id 직접 입력.** **직접 입력…**을 고르고 Z.ai 모델 id(소문자, `glm`으로 시작 —
  예: `glm-5.4[1m]`)를 넣습니다. pane·`ccg`·생성되는 실행 프로필 스크립트가 모두 받고, 1M 압축
  창은 `[1m]`으로 끝나는 id에만 넣습니다. `ccg`를 새 모델로 바꾸려면 실행 프로필 › ccd / ccg를
  다시 적용하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.13의 새로운 점

- **탭당 최대 10개 pane.** 분할, 다른 탭으로 pane 옮기기, 탭 위에 pane 놓기, 탭 합치기가 8개가
  아니라 10개에서 멈춥니다. 상한 안내 문구도 새 개수를 보여 줍니다.
- **위아래 5개씩 두 줄.** 프로젝트별로 다시 묶기는 한 줄에 최대 5개씩 두 줄로 배치합니다 —
  9개는 위 5·아래 4, 10개는 위 5·아래 5이고, 10개를 넘는 그룹은 10개씩 여러 탭으로 나눕니다.
  직접 분할하면 지금처럼 포커스한 pane을 나눕니다. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.12의 새로운 점

- **`kimi-code` 감지.** Kimi Code CLI를 `kimi-code` 바이너리(예: `~/.kimi-code/bin/kimi-code`)로
  실행한 pane은 감지되지 않았습니다 — `kimi`만 알아봤습니다. 이제 provider·모델·effort가 붙은
  에이전트 배지와 작업 중/응답 대기 표시가 나오고, 상태바 에이전트 집계에도 OpenCode 다음 순서로
  들어갑니다. 적용하려면 설정 › 일반에서 데몬을 재시작하세요.
- **창 제목에 에이전트 이름.** 지금까지는 포커스한 pane 에이전트의 모델·effort만 붙였는데, 이제
  에이전트 이름부터 보여 줍니다 — `Kimi Code · K3.1 Pro · high`, `Codex · gpt-5.6-sol · high`,
  GLM으로 도는 Claude Code는 `Z.ai · glm-5.3`. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.11의 새로운 점

- **사내 TLS 검사 환경 지원.** 앱과 데몬이 내장 Mozilla 루트와 함께 macOS 키체인의 인증서를
  신뢰합니다. Mac에 설치된 회사 CA(ePrism 등)를 받아들이므로, 이런 프록시 뒤에서도 사용량
  게이지·Kimi 로그인 갱신·게이트웨이·auto-continue의 네트워크 확인이 TLS에서 실패하지 않습니다.
  터미널 안에서 도는 CLI는 각자의 신뢰 설정을 씁니다(예: `NODE_EXTRA_CA_CERTS`). 데몬 쪽에도
  적용하려면 설정 › 일반에서 데몬을 재시작하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.10의 새로운 점

- **계속 쓸 수 있는 Kimi CLI 로그인.** `kimi` CLI의 액세스 토큰이 만료됐거나 거부되면 앱이 CLI의
  OAuth 엔드포인트로 토큰을 갱신합니다. 이때 CLI의 `oauth/<slot>.lock`을 잡아 둘이 동시에 refresh
  토큰을 회전하지 않게 하고, 새 토큰을 CLI 자격 증명 파일(`0600`)에 다시 기록합니다. 0.1.9는 토큰이
  유효한 동안에만 썼습니다. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.9의 새로운 점

- **제대로 읽히는 Kimi 사용량, 멤버십 전용.** 게이지는 `kimi` CLI 로그인 토큰이 유효한 동안 그
  로그인으로(읽기 전용, 갱신하지 않음), 아니면 멤버십 키로 읽고, 키를 받아들이는 리전(kimi.ai 또는
  kimi.com)을 따릅니다. 0.1.8은 kimi.com에만 묻고 키를 `Bearer` 없이 보냈습니다. 종량제 Open
  Platform과 `cck`를 없애고, 대신 Kimi CLI를 기본 실행 프로필로 넣었습니다. 0.1.8에서 셸 명령을
  설치했다면 한 번 다시 적용하세요. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.8의 새로운 점

- **Kimi 연동.** 설정 › 연동 › Kimi에서 Kimi Code 멤버십 키와 Open Platform 키를 서로 다른 암호화
  슬롯에 저장합니다. 새 `cck` 셸 명령은 고른 플랫폼·모델(K3 또는 K3.1 Pro, 1M·256K 컨텍스트)로
  Claude Code를 시작하고, 사용량 팝오버는 멤버십 할당량과 Open Platform 잔액을 보여 주며, pane의
  `kimi` CLI를 모델·provider와 함께 감지합니다. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.7의 새로운 점

- **오래 써도 깨끗한 WebGL 글리프 아틀라스.** 아틀라스를 비울 때 첫 페이지만이 아니라 모든
  페이지를 확인하고 초기화하므로, 병합된 페이지에 남은 글리프가 다른 글자의 조각으로 다시
  나타나지 않습니다. 한 프레임 안에서 아틀라스 구성이 계속 바뀌면 낡은 좌표로 그리지 않고 그
  pane을 DOM 렌더러로 넘깁니다(WebGL은 잠시 뒤 다시 만들어집니다). 전체 노트:
  [RELEASE.md](RELEASE.md).

## 0.1.6의 새로운 점

- **스와이프로 이동한 그룹을 탭 막대가 보여 줍니다.** 두 손가락 스와이프로 탭 막대의 보이는
  창 밖에 있는 그룹으로 넘어가면 막대가 최소한으로 말려 그 그룹을 화면 안에 들이고, 이미
  보이는 중이면 위치를 건드리지 않습니다. 전체 노트: [RELEASE.md](RELEASE.md).

## 0.1.5의 새로운 점

- **리소스 거버넌스.** 메모리 압력에 따라 작업을 단계적으로 멈추고(보고 있는 pane이 가장
  마지막) 여유가 돌아오면 자동으로 되살립니다. CPU를 독점하는 작업은 양보시키고, 승인 한도는
  호스트 크기에 맞추며, 프로세스 계량을 네이티브로 옮겨 데몬 자체 부담도 줄였습니다. 에이전트
  시작은 한꺼번에 몰리지 않고 줄을 섭니다.
- **분수 DPI에서 선명한 글자.** Windows 125%/150% 배율에서 글자가 번지지 않습니다. 글리프
  아틀라스를 정수 디바이스 픽셀로 굽고 캔버스 크기를 정확한 몫으로 씁니다. 전체 노트:
  [RELEASE.md](RELEASE.md).

## 0.1.4의 새로운 점

- **macOS에서 길게 누른 키 반복.** 문자 키를 누르고 있으면(vim의 `h`/`j`/`k`/`l` 등) 한 번만
  움직이고 멈추던 문제를 고쳤습니다. 이제 방향키처럼 계속 반복됩니다. 전체 노트:
  [RELEASE.md](RELEASE.md).

## 0.1.3의 새로운 점

- **토큰 사용량 관측**(설정 › 연동). Z.ai로 라우팅된 Claude Code 터미널의 모델 요청이 데몬의
  루프백 게이트웨이를 한 번 거쳐 가게 할 수 있습니다. 세션별 토큰 장부를 남기고, 라우팅된 요청을
  한 번에 모두 거절하는 **킬 스위치**를 제공합니다. 본문은 저장하지 않고 실제 API 키는 터미널에
  실리지 않습니다. 기본은 꺼짐입니다.
- **API 키 풀.** Z.ai 키를 여러 개 등록하면 게이트웨이가 세션 단위로 돌려 씁니다(라운드 로빈 또는
  채워 쓰기). 한도에 걸린 키는 잠시 쉬고 같은 요청은 다음 키로 이어지며, 인증에 실패한 키는 다시
  등록할 때까지 뺍니다.
- **모든 CJK 입력 소스에서 `Shift+Space`.** 한국어뿐 아니라 중국어·일본어 입력 소스와도 영문을
  오가며 전환합니다.
- **다시 묶은 탭에 프로젝트 이름.** 탭 이름이 프로젝트 폴더 이름이 되고, 이름이 겹치면 `-2`,
  `-3`…을 붙입니다.
- **WebGL 렌더러.** 배포 번들에서 빠져 있던 수정을 다시 넣어, 창 크기를 바꿀 때마다 글리프
  아틀라스를 버리고 다시 그리지 않습니다. 컨텍스트를 계속 잃는 GPU에서 pane이 렌더러 사이를
  오가며 깜빡이지 않습니다.

업그레이드한 뒤 **설정 › 일반**에서 더 새 버전이 설치되어 있다고 나오면 데몬을 재시작하세요 —
게이트웨이는 0.1.3 데몬이 필요합니다. 전체 노트: [RELEASE.md](RELEASE.md).

## 빠른 시작

1. macOS는 DMG를 열고 **IYAGI Term**을 응용 프로그램(Applications) 폴더로 끌어 놓고, Windows는
   설치 파일을 실행합니다. 아래 단축키는 macOS 기준이며 Windows는 [기능](#기능)을 참고하세요.
2. 어느 pane에서든 평소처럼 `claude`·`codex`·`opencode`를 실행합니다. IYAGI가 프로세스로 감지해
   pane 헤더에 에이전트·모델·작업 중/응답 대기 상태를 보여 줍니다.
3. `Cmd+D` / `Cmd+Shift+D`로 분할합니다. `Cmd+Shift+P`로 커맨드 팔레트, `Cmd+,`로 설정,
   `Cmd+B`로 관리 실행 대기열을 엽니다.
4. 창을 닫아도 터미널은 데몬에서 계속 실행됩니다. 앱을 다시 열면 기록과 함께 다시 붙습니다.

> [!IMPORTANT]
> IYAGI가 대신 Claude Code나 Codex를 실행할 때 — 빈 탭의 원클릭 **빠른 시작 카드**, 관리 실행,
> 세션 재개 — **완전 자율 권한이 기본으로 켜져 있습니다**. `--dangerously-skip-permissions`
> (Claude Code)나 `--dangerously-bypass-approvals-and-sandbox`(Codex)를 붙이므로 에이전트가
> 승인을 묻지 않고 작업합니다. 승인 확인을 원하면 빠른 시작 카드 옆 토글이나 **설정 › 연동**에서
> 끄세요. pane에 직접 입력한 CLI는 입력한 그대로 실행됩니다.

## 왜 IYAGI인가

개발 PC 하나에 AI 코딩 에이전트 여러 개를 돌리면 CPU와 메모리가 금방 포화됩니다. IYAGI는 또
하나의 채팅 UI를 씌우는 대신, 대화 아래 — 실제 작업이 도는 OS 수준 — 에서 문제를 다룹니다.

- **Admission 제어.** 관리 작업을 시작하기 전에 텔레메트리 신선도·호스트 압력·동시 실행 수·CPU
  슬롯·메모리 여유를 확인하고, 필요하면 대기열에 넣습니다. 기다리는 작업은 시간이 지날수록
  우선순위가 오릅니다.
- **프로세스 트리 전체.** 관리 작업을 **자손까지** 묶어 한 번에 멈출 수 있습니다 — Windows Job
  Object, 위임된 서브트리가 있을 때의 Linux cgroup v2, macOS는 독립 guardian 프로세스와 프로세스
  트리 관측. CPU·메모리·프로세스 수 상한은 OS가 지원하는 곳에서만 강제합니다.
- **압력 완화는 CPU를 얼리지 않고 나눠 씁니다.** CPU 압력이 높을 때의 백그라운드 에이전트와 CPU
  한도를 계속 넘는 터미널은 낮은 스케줄링 등급으로 내려갈 뿐 멈추지 않고, 압력이 끝나면 돌아옵니다.
- **메모리는 자원 가드가 다룹니다.** 호스트 메모리에 압력이 있을 때 프로세스 트리의 메모리가
  한도를 계속 넘는 터미널을 일시 정지합니다. 치명적 압력(가용 1 GiB 미만, 또는 커널이 위기를
  알릴 때)에서는 포커스 없는 최대 소비자부터 정지하고, 메모리가 회복되면 하나씩 스스로
  재개합니다. 보고 있는 세션과 사용자가 보호한 터미널은 자동으로 정지하지 않습니다. **Windows에서는
  아직 동작하지 않습니다.** 프로세스 일시 정지와 커널 메모리 압력 신호가 연결되지 않았기 때문입니다.
- **세션이 앱보다 오래 삽니다.** PTY는 데몬이 소유합니다. 창을 닫거나 앱을 종료해도 터미널은
  계속 돌고, 다시 열면 전체를 다시 그리는 대신 화면 스냅숏과 저널 꼬리로 다시 붙습니다.
- **정직한 숫자.** 사용량은 프로세스 트리 단위로 집계하고, 측정할 수 없는 값은 사유와 함께
  '측정 불가'로 표시합니다. `0`으로 꾸미지 않습니다.

## 기능

**터미널 워크벤치**

- 탭과 중첩 분할, 탭당 최대 10개 pane(macOS `Cmd+D` / `Cmd+Shift+D`, Windows/Linux `Ctrl+Shift+D` /
  `Ctrl+Shift+E`). 분할선은 끌거나 방향키로 옮기고, 더블클릭하면 균등 분할합니다
- 감지된 셸과 기본 셸을 고르는 셸 선택기
- pane별 확대/축소(`Cmd/Ctrl` `=` `-` `0`), 탭의 모든 pane 동시 입력(`Cmd+Shift+B` /
  `Ctrl+Shift+B`), scrollback 또는 세션 저널 전체 검색(`Cmd+F` / `Ctrl+Shift+F`)
- **다른 AI로 이어서**를 터미널 메뉴나 구독 한도 배지에서 선택하면, 같은 작업 폴더에 Codex, Claude Code(Z.ai 포함), OpenCode 또는 Kimi Code를 열고 최근 터미널 기록을 전달합니다. 새 AI는 필요한 이전 기록도 조회할 수 있습니다. 설정 → 연동에서 플랫폼별 모델과 추론 강도(effort)를 지정하거나 전환할 때 바꿀 수 있습니다. 한 번 자동 전환을 예약하고 앱 종료 시 **터미널 유지하고 종료**를 선택하면, 데몬이 원래 대화와 대기 상태, 하위 프로세스, 대상 구독 잔여량을 확인해 실행합니다. 앱을 다시 열면 전환 결과를 확인할 수 있습니다. OpenCode는 Codex와 같은 ChatGPT 계정으로 로그인하고 `openai/…` 모델을 지정한 경우, Kimi Code는 CLI가 로그인한 관리형 모델인 경우 잔여량을 확인합니다. 잔여량을 모르는 경로는 수동으로 선택할 수 있습니다.
- macOS에서는 **설정 → 일반 → macOS 로그인 시 데몬 시작**을 켜면 다음 로그인부터 앱 창을 열기 전에 예약 전환을 복구합니다. 현재 사용자에게만 적용되며, 설정을 꺼도 실행 중인 터미널은 계속 작동합니다. macOS가 백그라운드 실행을 차단하면 시스템 설정 → 일반 → 로그인 항목에서 허용하세요.
- 데몬과 원본 CLI가 종료되거나 재부팅되어도 다음 데몬 시작 때 예약을 복구합니다. 한도 도달이 기록되었다면 마지막으로 확인한 원본 로그에서 대상 AI를 시작합니다. 한도 확인 전 종료에도 자동으로 이어가려면 예약 시 해당 옵션을 켜세요. 기본값에서는 대기열에서 기록으로 전환하거나 예약을 취소할 수 있습니다. 전달 범위는 원본 대화로 확인한 마지막 기록까지입니다. 대상 CLI가 이미 시작됐을 수 있으면 대기열에서 대상 터미널을 확인할 수 있습니다.
- Kimi는 `--prompt`로 전달받은 요청을 한 번 실행합니다. 전환 대화상자에서 `config.toml`에 추가할 한도 감지 훅을 확인할 수 있습니다. 대화 ID가 기록되면 세션 목록에서 `kimi --session <id>`로 다시 엽니다.
- 커맨드 팔레트(`Cmd/Ctrl+Shift+P`), 다시 지정할 수 있는 단축키, 모든 기능을 체크 표시와 사용자
  단축키까지 반영해 보여 주는 macOS 메뉴 막대
- 우클릭 메뉴: 링크, 클립보드, 찾기, 글꼴 크기, 분할, 동시 입력, pane 이동, 경로·에이전트 재개
  명령 복사, 다시 시작, 닫기. 마우스를 잡는 TUI 위에서도 열리고, `Shift`+우클릭은 클릭을 앱으로
  보냅니다
- **다시 묶기.** pane 헤더를 다른 pane(옆에 놓기·자리 바꾸기), 탭 위, 탭 사이로 끌어 옮기고, 탭을
  끌어 순서를 바꾸거나 탭 위에 머물러 합칩니다. 배치 편집 화면(`Cmd+Shift+G`)은 그룹마다 미니맵
  카드를 보여 주고, 미리보기 후 Git 저장소별로 한 번에 다시 묶습니다 — 탭 이름은 프로젝트 이름이며
  겹치면 `-2`, `-3`…을 붙입니다
- **자동 입력.** AI CLI가 응답을 마치면, 정한 간격마다, 출력이 일정 시간 멈추면, 또는 어떤
  문구가 출력되면 고른 터미널(또는 모든 터미널)에 텍스트를 입력하고 Enter를 누릅니다 — 루프가
  없는 AI CLI에 `continue`를 보내거나 같은 명령을 되풀이할 때 씁니다. ‘응답이 끝나면’은 Claude
  Code의 세션 상태, Codex의 세션 기록(데몬 0.1.23부터), OpenCode 플러그인의 신호를 사용합니다.
  AI CLI가 확인을 기다리거나 권한 요청(hooks)이 걸려 있거나 승인·선택 메뉴,
  비밀번호 입력 칸이 보이면 보내지 않고 알려 주고, 입력 줄에 치다 만 글이 남아 있으면 지우고 보내며,
  직접 입력하는 동안이나 Claude Code가 아직 작업 중일 때는 기다립니다. 보낸 뒤 응답이 곧바로 끝나면(사용량 한도·오류·할 일 없음)
  30초부터 점점 길게 쉬고, Claude Code가 사용량 한도를 다 썼다고 알리면 한도가 풀린 뒤에 보냅니다.
  같은 텍스트를 되풀이하는 대신 ‘차례대로 보내기’로 여러 단계(계획 → 구현 → 테스트 …)를 한
  차례에 하나씩 보낼 수 있고, 쓰지 못한 단계는 건너뛰지 않고 잠시 뒤 다시 보냅니다.
  ‘AI가 작성’을 고르면 보낼 글을 AI가 그때그때 씁니다: 목표를 적고 OpenAI 호환 API(주소·모델·키 —
  OpenAI, OpenRouter, Ollama, LM Studio 등)를 연결해 두면, 보낼 때마다 목표와 그 터미널의 최근
  출력(약 12,000자까지)을 그 API에 보내 받은 다음 지시를 입력합니다. 그 출력에서 키·토큰·비밀번호처럼
  보이는 값은 가려서 보냅니다. 기본 설정에서는 AI가 목표를 이뤘다고 답하면 해당 규칙이 끝납니다.
  **횟수 제한 없이 계속**을 선택하면 AI가 완료를 알려도 다음 지시를 보냅니다. 직접 멈추거나
  설정한 중단 조건에 도달할 때까지 이어집니다. 사람을 기다리며
  멈추지는 않습니다: 에이전트가 묻거나 키가 없거나 위험한 단계 앞에 서면 AI가 대신 정해(목표로 가는
  가장 안전한 길) 이어 가게 합니다. API의 잠깐의 실패(끊긴 연결·5xx·요청 한도)는
  API가 알려 준 만큼 기다려 다시 하고, API가 키나 요청(모델·주소·크레딧)을 받지 않으면 그 이유와 함께
  터미널을 멈췄다가 연결을 고쳐 저장하면 저절로 다시 돕니다. 키는 OS 키체인에 두고 화면에 다시 보이지
  않으며, 터미널 출력이 그 API로 나간다는 점에 유의하세요.
  ‘변경 없는 차례 한도’를 두면 AI CLI가 도는 Git 저장소에서 커밋도 바뀐 파일도 없는 차례가 그만큼
  이어질 때 더 보내지 않고 알려 줍니다(파일 이름·크기·수정 시각만 보고 내용은 읽지 않습니다).
  ‘끝낼 시각’(예: 아침 7시)을 두면 밤새 돌린 규칙이 그 시각에 끝나고, 컴퓨터가 잠든 사이 지났으면
  깨어나자마자 끝납니다. 실행 중인 규칙의 ‘지금 보내기’는 조건을 기다리지 않고 한 번 보내며, 같은
  안전장치를 지키고 막히면 그 이유를 보여 줍니다.
  멈춤 문구·최대 횟수·AI CLI 필터를 둘 수 있고, 정한 시각에 한 번 보내는 예약도 같은
  화면(상단 바 버튼, pane 우클릭 메뉴, 커맨드 팔레트)에서 합니다. 규칙은 데몬이 돌리므로 창을
  닫아도 계속됩니다
- 트랙패드 두 손가락 스와이프로 탭 전환(설정 가능)
- **안전한 클립보드·링크.** 1 MiB 넘는 붙여넣기는 거절하고 제어 시퀀스를 걸러 내며, 괄호
  붙여넣기는 프로그램이 켰을 때만 쓰고, 프로그램의 클립보드 쓰기(OSC 52)는 기본으로 막고,
  링크는 http(s)만 OS 기본 앱으로 엽니다
- **이미지·파일은 경로로.** 스크린샷을 붙여넣거나 파일을 pane에 떨어뜨리면 그 경로가 터미널에
  입력되어 AI CLI가 바로 읽습니다. 클립보드 그림은 임시 파일로 저장하고 하루 뒤 치웁니다
- pane 헤더가 프로그램이 정한 제목·작업 디렉터리(OSC 0/2/7)를 따르고 Git 브랜치·CPU/RAM·재생/흐름
  제어 상태를 보여 줍니다
- 패치한 번들 애드온의 WebGL 렌더링(동시 컨텍스트 12개, 컨텍스트 손실 시 재시도)과 DOM 폴백,
  한글 자모·이모지 폭의 Unicode 11 적용
- **작업 공간 복원.** 다시 실행하면 탭·분할·살아 있는 세션이 돌아옵니다. pane을 닫거나 앱을 종료할
  때 터미널을 계속 실행할지 묻고, 트레이 아이콘으로 백그라운드에서 유지합니다

**AI 에이전트 인식**

- 어느 pane에서든 Claude Code·Codex·OpenCode·Kimi CLI(`kimi` 또는 `kimi-code`)를 출력이 아니라
  프로세스 관측으로 감지합니다. pane 헤더에 에이전트·세션·provider·모델·effort를 보여 주고,
  pane·탭·창 제목에 작업 중/응답 대기 표시를 붙입니다
- 끝난 세션은 그 자리에서 **이어서 열기**를 제공하고, 최근 에이전트 세션 대화상자에서 이동·재개·
  기록 삭제를 합니다. 다시 실행하면 복원된 pane이 대화를 이어서 엽니다 — 동시에 최대 3개씩,
  호스트 메모리가 치명적일 때는 기다립니다
- 권한 요청·질문·응답 완료·관리 실행 종료를 모으는 알림 센터, 창이 숨어 있으면 데스크톱 알림.
  Claude/Codex hooks와 주입형 OpenCode 플러그인으로 동작하며 CLI 전역 설정은 건드리지 않습니다
- 상태 표시줄의 Codex·Claude·Z.ai·Kimi Code 구독 사용량 게이지. 팝오버는 창별 사용량과 초기화 시각을
  보여주되 분 단위로 올립니다 — 공급자의 창은 16:59:59처럼 초 단위 경계에서 돌아가고,
  claude.ai 등 자체 대시보드도 17:00으로 올려 표기합니다

**Z.ai 라우팅, 토큰 관측, 키 풀**

- **설정 › 연동 › Z.ai Coding Plan**의 스위치 하나로 Claude Code 터미널(빠른 시작, Claude 프로필,
  `ccd`/`ccg` 셸 함수, 재개, 일회성 `claude-exec`)을 Z.ai(GLM)로 라우팅합니다. 키는 로컬 암호화
  저장소(`term-secrets`, AES-256-GCM)에 있고 실행 요청에는 들어가지 않습니다
  ([안내](docs/orchestration/USER_GUIDE_KR.md#claude-code-터미널--zaiglm))
- **토큰 사용량 관측**(기본 꺼짐): 라우팅된 터미널이 데몬의 루프백 게이트웨이를 거쳐 가며, 세션별
  토큰을 계량하고 킬 스위치를 제공합니다. 요청·응답 본문은 저장하지 않습니다
  ([설계](docs/implementation/08-local-gateway.md))
- **API 키 풀**: 여러 키를 세션 단위로 돌려 씁니다(라운드 로빈 또는 채워 쓰기). 한도에 걸리면
  쿨다운, 인증 오류면 격리하고, 응답 스트림이 시작되기 전에 한 번 다음 키로 넘깁니다. 대화
  중간에는 키가 바뀌지 않습니다 ([설계](docs/implementation/09-key-pool-rotation.md))

**Kimi 연동**

- Kimi Code 멤버십 할당량(5시간·주간·월간)을 사용량 게이지에 보여 줍니다. `kimi` CLI 로그인을 사용하고
  만료된 OAuth 토큰은 CLI와 같은 잠금으로 갱신하며, **설정 › 연동 › Kimi**에 저장한 멤버십 API 키도
  사용할 수 있습니다. 계정이 속한 리전(kimi.ai 또는 kimi.com)을 따릅니다
- Kimi CLI를 기본 실행 프로필로 제공하고, `kimi` CLI가 쓰는 provider·모델을 pane에 표시합니다.
  종량제 Open Platform 키는 지원하지 않습니다

**한글·CJK 입력**

- macOS WKWebView × xterm 6 환경에서 한글(두벌식) 입력이 친 그대로 PTY에 도달하도록 하는 전용 IME
  브리지. 시작 직후와 한/영 전환 직후에도 정확합니다
  ([계약](docs/implementation/07-korean-ime.md))
- macOS에서 `Shift+Space`로 켜 둔 CJK 입력 소스(한국어·중국어·일본어) ↔ 영문 전환(자동·항상·끄기),
  CapsLock 한/영 전환 시 풍선 표시
- 한글 코딩 폰트 번들(나눔고딕코딩, D2Coding이 설치돼 있으면 우선)과 PTY UTF-8 로케일 기본값

**관리 실행**

- 실행 프로필(자동 발견, 호환 매트릭스, JSON 가져오기/내보내기)이 등록한 실행 파일과 인수를
  그대로 실행합니다
- 관리 실행 컴포저(설정 › 관리 실행): 우선순위, 메모리 예약, [빠른 시작](#빠른-시작)에서 설명한
  자율 권한 토글
- 대기열 drawer(`Cmd+B` / `Ctrl+B`): 대기 사유, 취소, 터미널 연결, 종료
- 멱등 시작 — 같은 요청을 다시 보내도 CLI를 두 번 실행하지 않습니다
- 사용자·데이터 디렉터리당 데몬 하나와 앱 인스턴스 하나. 터미널은 창·앱을 닫아도 살지만 데몬
  재시작은 넘기지 못합니다. **설정 › 일반**에서 실행 중인 데몬이 설치된 버전보다 오래됐는지
  보여 주고 확인을 거쳐 재시작합니다

**자원 거버넌스·모니터링**

- 정해진 순서의 admission 검사 — 텔레메트리 신선도, 호스트 압력, 관리 작업 동시 2개, CPU 슬롯,
  예약 예산, 메모리 여유 — 와 우선순위가 나이 드는 64개 대기열
- 메모리 압력은 커널 자체 판정(macOS memory-status 수준, Linux PSI)과 가용 1 GiB 하한으로, CPU
  압력은 사용률 85% / 95%로 판정합니다. 임계값은 데몬에 내장됩니다
  ([defaults.json](docs/implementation/defaults.json))
- CPU, RAM·압력, 디스크, 네트워크, 터미널의 AI 에이전트, 관리 대기열을 보여 주는 자원 스트립과
  지표별 출처·품질 라벨이 붙은 5분 그래프
- 흐름 제어가 있는 출력(느린 뷰는 자기만 막힘)과 순환하는 세션 저널(세션당 128 MiB, 전체 2 GiB,
  7일 보존)

**AI 작업(미리보기, 개발 빌드 전용)**

- 목표를 AI 팀에 맡깁니다: Lead 대화, 할 일 목록, 실행 상세, 하나로 모인 결정 패널, 결과 확정.
  그 아래에는 계획 검증, DAG 스케줄링, 격리된 Git worktree, 예산 게이트와 복구를 갖춘 데몬 엔진과
  Codex·Claude Code·OpenCode 어댑터가 있습니다
- 빠른 설정이 설치된 런타임과 모델을 감지해 한 번에 4역할 팀을 만듭니다
- 릴리스 빌드에서는 꺼져 있습니다. macOS Codex 구독으로 실제 모델 전체 흐름이 종단 검증되었습니다
  ([증거](docs/orchestration/CODEX_MACOS_MISSION_01540.md), [사용법](docs/orchestration/USER_GUIDE_KR.md))

**설정·화면**

- 검색되는 설정: 일반, 터미널, 연동, 관리 실행, 실행 프로필, 단축키, 호환성
- OS 설정을 바로 따르는 시스템·어둡게·밝게 테마, 한국어/영어 UI

## 아키텍처

```mermaid
flowchart LR
  X[React / xterm.js] --> T[Tauri Rust bridge]
  T <-->|control + data IPC| D[iyagi-termd]
  D --> A[Admission controller]
  D --> J[SQLite + bounded journal]
  D --> P[PTY session actors]
  D --> W[Loopback model gateway]
  P --> G[Launch helper + OS group]
  G --> C[Existing CLI and children]
  D --> M[OS telemetry adapters]
```

```text
src/                  React 앱 (탭·분할 터미널·AI 작업·모니터·대기열·설정·프로필)
src-tauri/            Tauri 셸 (창·트레이, 데몬 분리 spawn, IPC 브리지)
crates/
  term-contracts/     계층 간 타입·검증·TS 생성 (의존 방향의 한가운데)
  term-core/          상태 머신·admission·대기열·멱등·AI 작업 계획 (순수 로직)
  term-platform/      OS 자원 그룹(Linux cgroup/Windows Job/macOS guardian)·텔레메트리
  term-pty/           PTY 세션 액터·MTJ1 저널·출력 흐름 제어·실행 게이트
  term-storage/       SQLite 메타데이터·마이그레이션·지문·크래시 복구
  term-secrets/       앱 로컬 암호화 비밀 저장소와 키 풀 (AES-256-GCM, 소유자 전용 파일)
  iyagi-termd/        실행 관리자 데몬·launch helper·에이전트 감시·게이트웨이·AI 작업 서비스
  term-fixture/       검증용 결정적 부하·프로토콜 fixture (제품 번들 제외)
  iyagi-bench/        실제 데몬 대상 벤치마크 하니스 (latency, idle, flood, queue, replay)
```

의존 방향은 `UI → bridge → contracts → core`입니다. `term-core`는 trait로 platform·pty·storage를
쓰며 Tauri나 React를 참조하지 않습니다. 자원 판정의 정답은 데몬 한 곳에만 있습니다.

**기술 스택:** React 18 · TypeScript 5.9 · xterm.js 6 · Zustand 4 · Vite 5 · Vitest 2 ·
Playwright · Tauri 2.11 · Rust 2021 (tokio, portable-pty, rusqlite, sysinfo, ts-rs).

## 개발

요구 사항: Rust 1.89 이상(MSRV), Node 22 LTS, Python 3. 대상: macOS arm64/x86_64, Windows x86_64,
Linux x86_64. lockfile을 커밋하며 CI는 `npm ci`와 `cargo --locked`를 씁니다.

```sh
npm ci
npm run tauri dev                            # 디버그 데몬 스테이징 후 Vite와 앱 실행

npm run typecheck && npm run test:unit       # TS + vitest 단위 시험
npm run test:mission-ui                      # Playwright AI 작업 UI 시험 (mock 데몬)
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
python3 scripts/smoke_e2e.py                 # 실제 데몬 바이너리 E2E 스모크
python3 docs/orchestration/verify_spec.py    # AI 작업 명세 자산·링크 검사
npm run tauri build                          # 번들
```

<details>
<summary>로컬 macOS 빌드의 고정 코드 서명</summary>

키체인에 `iyagi-dev`라는 인증서가 있으면 `npm run tauri dev|build`가 로컬 빌드를 그 인증서로
서명합니다(`scripts/tauri.mjs`; 다른 인증서는 `IYAGI_SIGNING_IDENTITY`로 지정하고 `-`면 ad-hoc 유지).
ad-hoc 서명은 빌드마다 바뀌어 "다른 앱의 데이터에 접근" 같은 macOS 개인정보 보호 허용을 다시 빌드할
때마다 또 묻지만, 고정 인증서면 허용이 유지됩니다. 인증서는 키체인 접근 → 인증서 지원 → 인증서
생성…에서 만듭니다(신원 유형: 자체 서명 루트, 인증서 유형: 코드 서명). CI처럼 인증서가 없는
환경은 번들 전체를 ad-hoc으로 서명합니다.
</details>

<details>
<summary>MSVC가 불완전한 Windows 호스트</summary>

Git Bash에서 cargo 실행 전에 `source scripts/dev-env.sh`를 실행합니다(GNU 툴체인 + w64devkit).
</details>

<details>
<summary>Linux 검증 이미지</summary>

Linux 동작에 의존하는 시험 — PTY 액터, cgroup 경로, 프로세스 그룹, 게이트 헬퍼 — 은 실제
Linux에서 돌려야 합니다. macOS 호스트에서는 교차 컴파일 대신 Docker 이미지를 씁니다.

```sh
docker build --platform linux/arm64 -t iyagi-ubuntu:24.04 scripts/docker/ubuntu-24.04
docker run --rm --platform linux/arm64 \
  -v "$PWD":/work -v iyagi-termd-target:/work/target -v iyagi-termd-cargo:/cache/cargo-home \
  -e CARGO_TARGET_DIR=/work/target \
  iyagi-ubuntu:24.04 bash -lc 'cd /work && cargo test --workspace --locked'
```

네임드 볼륨이 빌드·cargo 캐시를 실행 사이에 유지합니다. `--platform linux/arm64`는 Apple
Silicon용이며 x86_64 호스트에서는 생략합니다. 이미지는 워크스페이스 MSRV인 Rust 1.89를 고정합니다.
</details>

### 릴리스

릴리스는 `v<버전>` 태그를 달고, 서명·공증한 DMG를 첨부한 GitHub Release로 배포합니다. 설치 파일은
더 이상 저장소에 커밋하지 않습니다. 버전 올리기, 빌드, 공증, `gh release create`까지의 전체
절차는 [releases/README.md](releases/README.md)에 있습니다.

## 문서

| 문서 | 내용 |
|---|---|
| [docs/orchestration/USER_GUIDE_KR.md](docs/orchestration/USER_GUIDE_KR.md) (+ EN, 상세) | AI 작업 사용법 — 설정, 결정, 복구 |
| [ORCHESTRATION_SPEC.md](ORCHESTRATION_SPEC.md) + [docs/orchestration/](docs/orchestration/) | AI 작업 엔진 명세·티켓과 [구현 상태](docs/orchestration/IMPLEMENTATION_STATUS.md) |
| [docs/implementation/07-korean-ime.md](docs/implementation/07-korean-ime.md) | 한글·CJK IME 브리지 계약 (macOS WKWebView × xterm) |
| [docs/implementation/08-local-gateway.md](docs/implementation/08-local-gateway.md) | 루프백 관측 게이트웨이와 킬 스위치 |
| [docs/implementation/09-key-pool-rotation.md](docs/implementation/09-key-pool-rotation.md) | API 키 풀과 회전 엔진 |
| [docs/implementation/resource-governance-plan.md](docs/implementation/resource-governance-plan.md) | 자원 가드·압력 완화 설계와 임계값 |
| [docs/security/](docs/security/) | 보안 감사 기록 |
| [RELEASE.md](RELEASE.md) | 버전별 릴리스 노트 (영어) |
| [releases/README.md](releases/README.md) | 릴리스 빌드·서명·공증·배포 절차 (영어) |

## 상태 및 로드맵

현재 릴리스는 **0.1.27**입니다. **R1 — 로컬 터미널 + 관리 실행**은 0.1.0에서 출시했고, 이후
릴리스마다 자원 거버넌스·에이전트 인식·입력을 다듬어 왔습니다. 이력은 [RELEASE.md](RELEASE.md)를
참고하세요.

- **O1 — AI 작업: 개발 빌드 전용 게이트 뒤에 구현 완료.** 데몬 엔진, 저장소, RPC, 어댑터와 AI 작업
  UI 전부가 자리 잡았고, 실제 모델 전체 미션(계획 → Builder 두 개 → 통합 → 샌드박스 검증 → 독립
  리뷰 → 인수)이 macOS에서 통과했습니다. 남은 일: 릴리스 빌드에서 켜기, 다른 CLI/OS/인증 조합의
  호환성 증거, Windows 네이티브 복구, 그 외
  [구현 상태](docs/orchestration/IMPLEMENTATION_STATUS.md)가 추적하는 항목들
- **게이트웨이 Phase 2–3** — Codex 트래픽 관측, 그다음 명시적 opt-in 뒤의 쿼터 인식 계정 풀
  ([로드맵](docs/implementation/09-key-pool-rotation.md))
- **R2** — SSH 원격 실행, 터미널 상태 체크포인트, CLI별 심화 연동
- **R3** — 명시적 완료 조건을 가진 작업 DAG, 검증된 공용 도구 서비스

## 이름의 의미

IYAGI는 한국어 **이야기**로 읽히고, 그 안에 **AGI**가 숨어 있습니다.

```text
IY AGI
   ───
```

사람은 AI에게 명령만 내리지 않고 AI와 이야기하며, AI는 답만 하는 게 아니라 함께 생각하고
실행합니다. 누구도 맨손으로 AGI를 다루지 않습니다 — 인터페이스를 통해 함께 일합니다. IYAGI
Terminal은 그 제품군의 첫 제품입니다.

```text
IYAGI Terminal     → AI 코딩 / 에이전트 엔지니어링   (이 저장소)
IYAGI Workspace    → 지식 / 실무 작업
IYAGI Agent        → 자율 작업
IYAGI Studio       → 에이전트 구축·오케스트레이션
```

## 라이선스

Apache-2.0. 전문은 [LICENSE.md](LICENSE.md)를 참고하세요.
