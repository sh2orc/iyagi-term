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

**최신: [0.1.33](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.33)** (2026-12-14) —
자동 입력을 승인한 뒤 보내게 할 수 있고, 명령 팔레트(이제 `Cmd+K`)에 자주 쓰는 명령을 저장하며, 화면 배치를
프로젝트로 저장하고, 초대 코드나 QR로 다른 컴퓨터를 연결합니다. 화면 지우기는 `Cmd+Shift+K`로 옮겼습니다. macOS 전용이며 Windows는 [v0.1.29](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.29)에 머뭅니다.
버전별 변경 내용: [RELEASE_KR.md](RELEASE_KR.md) (영문 전체 노트: [RELEASE.md](RELEASE.md)).

<p align="center">
  <a href="https://github.com/sh2orc/iyagi-term/releases/latest">
    <img src="https://img.shields.io/badge/Download-macOS%20%C2%B7%20Apple%20Silicon-000000?style=for-the-badge&logo=apple&logoColor=white" alt="IYAGI Terminal macOS(Apple Silicon) 다운로드">
  </a>
  <a href="https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.29">
    <img src="https://img.shields.io/badge/Download-Windows%20%C2%B7%20x64-0078D4?style=for-the-badge" alt="IYAGI Terminal Windows(x64) 다운로드">
  </a>
</p>

| 플랫폼 | 파일 | 크기 | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.33_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.33/IYAGI.Term_0.1.33_aarch64.dmg) | 30 MB | `a1edfd15ce0fdb11dd699db76b392c9c4fafbc0bf46c2ecdb76100e494894915` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.29_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.29/IYAGI.Term_0.1.29_x64-setup.exe) | 12 MB | `fafc8e0c2c2fc396d9a79dc3c11f0c5bd4b7b5a6b55ad5abe260fb6c0c12b692` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.29_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.29/IYAGI.Term_0.1.29_x64_en-US.msi) | 17 MB | `a7d0d72614ac8dff1f1b494ca6defd9d0c8a0c47ea8b22ee4eec21ce9541a52a` |

Windows 설치 파일은 아직 0.1.29이며 0.1.28까지의 변경을 담고 있습니다. 0.1.29부터 0.1.33까지의 앱 변경은 Windows가 따라잡을 때까지 macOS 전용입니다.

열기 전에 받은 파일을 확인하세요.

```sh
# macOS
shasum -a 256 ~/Downloads/IYAGI.Term_0.1.33_aarch64.dmg
```

```powershell
# Windows
Get-FileHash "$HOME\Downloads\IYAGI.Term_0.1.29_x64-setup.exe" -Algorithm SHA256
```

결과가 위 해시, [RELEASE.md](RELEASE.md)의 해시, 릴리스 페이지에서 GitHub가 첨부 파일 옆에 보여
주는 digest와 모두 같아야 합니다.

<details>
<summary>Windows: 서명 없는 설치 파일과 요구 사항</summary>

Windows 설치 파일과 그 안의 실행 파일은 **코드 서명이 없습니다**. SmartScreen이 "Windows의 PC
보호" 창을 띄울 수 있으며, 해시를 확인한 뒤 **추가 정보 › 실행**을 선택하세요. 두 설치 파일 중
하나만 사용하세요. 데몬에는 Microsoft Visual C++ 2015–2022 재배포 패키지(x64)가 필요하고, 앱은
WebView2 런타임을 사용합니다.

수정하지 않은 `v0.1.29` 태그로 Windows PC에서 빌드했습니다. 메모리 자원 가드는 Windows에서 아직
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

## 빠른 시작

1. macOS는 DMG를 열고 **IYAGI Term**을 응용 프로그램(Applications) 폴더로 끌어 놓고, Windows는
   설치 파일을 실행합니다. 아래 단축키는 macOS 기준이며 Windows는 [기능](#기능)을 참고하세요.
2. 어느 pane에서든 평소처럼 `claude`·`codex`·`opencode`를 실행합니다. IYAGI가 프로세스로 감지해
   pane 헤더에 에이전트·모델·작업 중/응답 대기 상태를 보여 줍니다.
3. `Cmd+D` / `Cmd+Shift+D`로 분할합니다. `Cmd+방향키`로 분할 창 사이를 이동합니다. `Cmd+K`로
   커맨드 팔레트, `Cmd+,`로 설정, `Cmd+B`로 관리 실행 대기열을 엽니다.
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
- **분할 창 사이를 키보드로 이동** — macOS `Cmd+←` `→` `↑` `↓`, Windows/Linux
  `Ctrl+Shift+←` `→` `↑` `↓`. 초점이 그 방향의 이웃 창으로 가고, 가장자리에서는 그대로입니다.
  iTerm2·VS Code의 `Cmd+Option+방향키`는 쓰지 않습니다 — `Option`은 터미널의 Meta로 남겨 두기
  때문입니다. 조합은 설정 › 단축키에서 바꿀 수 있습니다
- 창 최대화(`Cmd+Shift+Enter` / `Ctrl+Shift+Enter`), 새 탭(`Cmd+T` / `Ctrl+Shift+T`), 번호로 탭 이동(macOS
  `Cmd+1`–`9`), 화면 지우기(`Cmd+Shift+K` / `Ctrl+Shift+K`)
- **다른 컴퓨터의 터미널.** **설정 › 호스트**에서 다른 컴퓨터의 데몬과 짝지으면 그 컴퓨터의 터미널을 이
  앱의 탭과 분할 창에서 함께 열고 보고 입력합니다. 새 터미널은 고른 호스트나 CPU·메모리·GPU·저널
  디스크에 여유가 있는 호스트에서 엽니다. 원격 접속은 기본으로 꺼져 있고, 데몬은 Tailscale이나 자기
  컴퓨터 주소에서 짝지은 기기만 받습니다. 호스트에서 **이 컴퓨터로 초대 → 원격 접속 켜기 → 초대 코드 발급**을
  누르세요. 다른 기기에서 5분 안에 QR 이미지를 열거나 초대 코드를 붙여넣고 주소와 호스트 ID를
  확인한 뒤 연결하세요. 안드로이드에서는 QR을 직접 촬영할 수도 있습니다. 화면이 없는 호스트에서는
  `iyagi-termd remote pair --qr` 또는 `iyagi-termd remote pair --invite`로 발급하세요.
  **등록된 호스트 → 연결 진단**에서 데몬 응답 시간과 제어·데이터 연결 상태를 보고 다시 연결할 수 있습니다.
  실제 컴퓨터 사이에서는 아직 시험하지 않았습니다
  ([설계](docs/implementation/10-remote-multi-host.md))
- 감지된 셸과 기본 셸을 고르는 셸 선택기
- pane별 확대/축소(`Cmd/Ctrl` `=` `-` `0`), 탭의 모든 pane 동시 입력(`Cmd+Shift+B` /
  `Ctrl+Shift+B`), scrollback 또는 세션 저널 전체 검색(`Cmd+F` / `Ctrl+Shift+F`)
- **다른 AI로 이어서**를 터미널 메뉴나 구독 한도 배지에서 선택하면, 같은 작업 폴더에 Codex, Claude Code(Z.ai 포함), OpenCode 또는 Kimi Code를 열고 최근 터미널 기록을 전달합니다. 새 AI는 필요한 이전 기록도 조회할 수 있습니다. 설정 → 연동에서 플랫폼별 모델과 추론 강도(effort)를 지정하거나 전환할 때 바꿀 수 있습니다. 한 번 자동 전환을 예약하고 앱 종료 시 **터미널 유지하고 종료**를 선택하면, 데몬이 원래 대화와 대기 상태, 하위 프로세스, 대상 구독 잔여량을 확인해 실행합니다. 앱을 다시 열면 전환 결과를 확인할 수 있습니다. OpenCode는 Codex와 같은 ChatGPT 계정으로 로그인하고 `openai/…` 모델을 지정한 경우, Kimi Code는 CLI가 로그인한 관리형 모델인 경우 잔여량을 확인합니다. 잔여량을 모르는 경로는 수동으로 선택할 수 있습니다.
- macOS에서는 **설정 → 일반 → macOS 로그인 시 데몬 시작**을 켜면 다음 로그인부터 앱 창을 열기 전에 예약 전환을 복구합니다. 현재 사용자에게만 적용되며, 설정을 꺼도 실행 중인 터미널은 계속 작동합니다. macOS가 백그라운드 실행을 차단하면 시스템 설정 → 일반 → 로그인 항목에서 허용하세요.
- 데몬과 원본 CLI가 종료되거나 재부팅되어도 다음 데몬 시작 때 예약을 복구합니다. 한도 도달이 기록되었다면 마지막으로 확인한 원본 로그에서 대상 AI를 시작합니다. 한도 확인 전 종료에도 자동으로 이어가려면 예약 시 해당 옵션을 켜세요. 기본값에서는 대기열에서 기록으로 전환하거나 예약을 취소할 수 있습니다. 전달 범위는 원본 대화로 확인한 마지막 기록까지입니다. 대상 CLI가 이미 시작됐을 수 있으면 대기열에서 대상 터미널을 확인할 수 있습니다.
- Kimi는 `--prompt`로 전달받은 요청을 한 번 실행합니다. 전환 대화상자에서 `config.toml`에 추가할 한도 감지 훅을 확인할 수 있습니다. 대화 ID가 기록되면 세션 목록에서 `kimi --session <id>`로 다시 엽니다.
- **명령 팔레트**를 `Cmd+K`(macOS) 또는 `Ctrl+K`(Windows·Linux)로 엽니다. 기존
  `Cmd/Ctrl+Shift+P`도 동작합니다. 셸의 Ctrl+K 줄 편집을 쓰려면 설정에서 팔레트 단축키를
  바꾸거나 터미널로 통과시키세요. macOS 메뉴 막대에도 사용자 단축키가 반영됩니다.
- 앱 명령, 열린 터미널 탭, 템플릿과 최근 실행을 함께 검색합니다. **새 명령**에서
  `cd {{folder}} && git status`처럼 셸에서 지원하는 한 줄 흐름을 저장하고 고정하세요.
  변수는 최대 12개이며 값에 공백이나 셸 연산자를 사용할 수 없습니다. **미리보기**에서
  치환 결과와 대상을 확인하고 승인하면 셸이 입력 대기 중일 때만 Enter와 함께 전송합니다.
  고위험 명령은 추가 확인이 필요합니다. 전송 상태는 명령의 종료 결과와 다릅니다.
- 호스트별 `data/palette.db`에 템플릿 500개와 팔레트 실행 기록 최근 10,000건까지 보관합니다.
  변수값은 저장하지 않으며 감지된 비밀값은 차단합니다. 셸 이력이나 터미널 출력에 남을 수
  있으므로 비밀번호나 키는 입력하지 마세요. 결과가 불확실하면 재실행 전에 터미널을 확인하세요.
  `terminal.palette` RPC의 `preview`는 세션에 묶인 90초짜리 일회용 승인을 준비합니다.
  `execute`는 그 ID만 사용하며 데몬 재시작 시 사용 전 승인은 만료됩니다.
- AI 터미널을 우클릭하고 **다른 AI로 이어서**를 선택하면 전송할 최근 기록을 미리 보고 다음 서비스를 고를 수 있습니다.
  구독 한도가 감지되면 이 항목이 메뉴 위쪽에 나타납니다.
- **자동 입력**에 AI 연결을 저장했다면 전환 시 해당 모델이 최근 터미널 기록을 읽고 **완료한 작업**과 **다음 할 일**을 정리합니다.
  수동 전환은 미리 본 기록을, 새로 예약한 전환은 실행 시점의 기록을 사용합니다. 자동 입력 규칙에 연결된 예약은 규칙 목표도 함께 보냅니다.
  요약은 정기 요약과 시간당 호출 한도를 공유합니다. 한도가 찼거나 요약에 실패하면 기존 기록으로 이어갑니다.
- 우클릭 메뉴: 링크, 클립보드, 찾기, 글꼴 크기, 분할, 동시 입력, pane 이동, 경로·에이전트 재개
  명령 복사, 다시 시작, 닫기. 마우스를 잡는 TUI 위에서도 열리고, `Shift`+우클릭은 클릭을 앱으로
  보냅니다
- **다시 묶기.** pane 헤더를 다른 pane(옆에 놓기·자리 바꾸기), 탭 위, 탭 사이로 끌어 옮기고, 탭을
  끌어 순서를 바꾸거나 탭 위에 머물러 합칩니다. 배치 편집 화면(`Cmd+Shift+G`)은 그룹마다 미니맵
  카드를 보여 주고, 미리보기 후 Git 저장소별로 한 번에 다시 묶습니다 — 탭 이름은 프로젝트 이름이며
  겹치면 `-2`, `-3`…을 붙입니다
- **자동 입력.** AI CLI가 응답을 마치면, 정한 간격마다, 출력이 일정 시간 멈추면, 또는 어떤
  문구가 출력되면 고른 터미널(또는 모든 터미널)에 텍스트를 직접 입력하고 `submit`이 켜져 있으면
  Enter까지 전송합니다. 규칙 편집에서 사용자가 **보호 모드**를 직접 켤 수 있습니다. 비밀번호 입력 칸이나
  입력 중인 줄이 있으면 보류하고, AI가 작성한 지시는 기본적으로 승인을 기다립니다. 보호 설정이 없는 기존 위임 규칙은 고위험·민감 입력을 제외하고 직접 전송합니다. 보호 모드를 끈 **수동 실행**은 충돌이 나면 최신 활성 규칙과 대상을 확인해 한 번 재시도하고, 다른 규칙이 쓰는 중이면 터미널이 비는 동안 예약을 유지합니다. ‘응답이 끝나면’은 Claude Code의
  세션 상태, Codex의 세션 기록, OpenCode 플러그인의 신호를 사용합니다. ‘AI CLI가 돌 때만’을 선택하면
  해당 CLI가 입력을 받는지 확인하고, 종료 중·정지·백그라운드 CLI에는 전송하지 않습니다.
  한 번 예약한 셸 명령은 셸만 입력을 받을 때 전송하고 다른 프로그램이 앞에 있으면 건드리지 않습니다.
  같은 텍스트를 되풀이하는 대신 여러 단계(계획 → 구현 → 테스트 …)를 차례대로 전송할 수 있고,
  전송하지 못한 단계는 건너뛰지 않고 다시 시도합니다. ‘지금 보내기’는 조건을 기다리지 않고 한 번 바로 전송합니다.
  **전송 전 검토**를 실행 조건으로 선택하면 매번 직접 승인할 때만 AI를 호출합니다.
  저장한 규칙의 **컨텍스트 선택 및 미리보기**에서 대상 세션 하나를 고릅니다. 기본은 목표만
  포함하며 최근 출력(최대 3,000자), 프로젝트 문서, 추가 파일을 개별 선택하고 제외할 수 있습니다.
  경로는 데몬에 기록된 세션 시작 폴더 기준입니다. 상위 경로, 링크, 숨김 파일과 비밀 설정은
  허용하지 않습니다. 루트와 그 아래 `src`, `docs`, `tests`, `lib`의 허용된 UTF-8 파일만
  읽으며 문서 포함 4개, 파일당 8 KiB, 출력 포함 자료 합계 16 KiB로 제한합니다.
  토큰은 직렬화한 요청 크기를 기준으로 추정합니다. 비용은 조정 가능한 예시 단가와 출력
  512토큰을 가정한 값입니다. 키·인증 정보 패턴을 가리지만 민감한 내용은 직접 확인하세요.
  **승인하고 AI에 한 번 전송**은 표시한 제공자와 모델로만 보냅니다. 자료가 바뀌면 다시
  미리보세요. 자동 재시도와 폴백은 꺼집니다. 취소하면 늦은 응답을 폐기하며 이미 전송된
  데이터와 발생한 비용은 회수할 수 없습니다. 터미널 입력은 제안 검토 후 별도로 승인합니다.
  제어 RPC `automation.context`의 `preview`가 반환한 2분 유효 일회용 ID를 `approve`,
  `status`, `cancel`에 씁니다. 응답 유실 시 먼저 상태를 조회하세요. 데몬 재시작 시 ID는
  만료됩니다. 파일 선택과 프롬프트 본문은 저장하지 않습니다.

  다른 실행 조건에서 ‘AI가 작성’을 선택하면 OpenAI 호환 API로 목표와 최근 출력(약 12,000자 이내),
  해당 규칙과 대상의 최근 지시 최대 24개(본문 발췌 합계 약 3,000자), 작업 요약과 결과를 보냅니다.
  직전 지시 이후의 출력과 이전 기록을 구분하고, 같은 실패가 세 차례 이어지면 다른 접근을 요청합니다.
  작성 도중 새 작업 결과가 도착하면 이전 화면을 보고 만든 지시는 보내지 않습니다.

  **AI 작업 진행 상황**을 펼치면 목표, 완료한 일, 남은 작업과 완료 조건, 막힌 원인, 선택 근거와
  최근 지시 5개를 볼 수 있습니다. Enter까지 보낸 지시만 다음 작성 시 출력에서 결과를 추정합니다.
  입력만 한 글은 이후에 사람이 수정하거나 지울 수 있어 실행 결과를 연결하지 않습니다. 구조화된 답을
  지원하지 않는 모델은 일부 항목이 비어 있을 수 있습니다. 작업 요약과 중복 비교용 기억은 데몬
  메모리에만 두며, 최근 기록을 모두 지우거나 데몬을 재시작하면 사라집니다.

  표현만 바꾼 반복 지시나 ‘계속 진행해’처럼 막연한 답은 한 번 다시 작성합니다. 그래도 새 지시가
  없거나 계속 실행 중 두 번 연속 완료로 답하면 전송 횟수를 쓰지 않고 기다립니다. 직전 지시가
  화면에 다시 찍히거나 진행 표시만 바뀌면 추가 호출을 건너뜁니다. 대기 전에 검토한 로그는 배경으로
  남기고, 대기 이후 새로 나온 출력에서 결과를 찾습니다. 새 출력이 생기고 실행 조건이
  맞으면 다시 작성하며, **지금 작성**으로 직접 요청할 수도 있습니다.

  보호 모드의 **지금 작성**은 기본적으로 검토를 요청합니다. 상단의 **승인 대기**를
  누르면 검토할 지시로 이동합니다. 작성 후 터미널이나 AI 연결이 바뀌면 최신 내용으로 다시 작성하거나
  거절할 수 있습니다. 재작성과 거절은 전송 횟수에 포함되지 않습니다.
  **줄별 검토 및 수정**에서 원문 각 줄을 승인·수정·거부하고 Enter 전송을 해제할 수 있습니다.
  32줄을 넘는 지시는 한 묶음으로 검토합니다. 수정값은 한 줄, 전체 결과는 UTF-8 4,000바이트
  이내여야 합니다. **선택 검증**으로 예상 입력과 오류를 확인하고 **선택 적용**을 누르세요.
  검토본만 바뀝니다. 최종 전송 승인 전에는 **선택 적용 되돌리기**로 원문과 Enter 설정을 복원합니다.
  이미 전송한 명령의 효과는 취소할 수 없습니다. 데몬이 재시작하면 선택 이력은 남고 대기 중인 입력은 사라집니다.
  원안 신뢰도는 같은 규칙·버전·터미널·Enter 설정에서 위치와 내용이 같은 줄의 최종 승인 결과를 사용합니다.
  승인과 수정·거부에 각각 1건을 더한 뒤 승인 비율을 표시합니다. 자동 전송 권한에는 영향을 주지 않습니다.
  제어 RPC `automation.fields`에는 `rule_id`, `session_id`, 최신 `review_id`, `submit`, `action`과
  줄 순서대로 `choices`를 보냅니다. `preview`와 `apply`는 각 줄에 `{"kind":"accept"}`,
  `{"kind":"edit","text":"수정 내용"}`, `{"kind":"reject"}` 중 하나를 받습니다. `issue`가 있으면
  적용되지 않습니다. `undo`는 `choices: []`, `submit: false`로 요청합니다. 적용·복원 후 또는 응답이
  불분명할 때는 `automation.list`로 새 검토 ID와 현재 내용을 확인하세요.
  보호 모드에서 삭제·덮어쓰기·배포 등 일부 명령을 감지하면 한 번 더 확인을 요청합니다.
  경고가 없어도 지시 전체와 대상 터미널을 확인하세요. 승인은 한 번만 유효하며 실제 전송 결과는
  **최근 기록**에서 확인할 수 있습니다. 이 컴퓨터에 최근 1,000건까지 보관합니다. 입력·규칙·사유·ID를
  검색하면 전체 기록에서 일치하는 항목을 한 번에 최대 50건씩 표시합니다. 시간순을 바꾸거나
  규칙·상태·대상 터미널로 거른 뒤 **입력 및 상세 근거**를 펼치면 같은 제안의
  승인 요청, 결정, 전송 결과를 확인할 수 있습니다. 이전 버전의 기록은 제안별로 연결되지 않습니다.
  **AI 설정 버전 관리**에서 새 규칙 또는 기존 AI 규칙을 선택하세요. 대상과 고급 조건은 규칙
  작성 폼에서 가져올 수 있습니다. 초안을 저장하고 검증한 뒤 현재 설정과 비교하고 승인·게시합니다.
  검증은 규칙, 대상, 주소와 모델 형식을 확인합니다. 외부 AI에 시험 요청을 보내지 않습니다.
  새 규칙은 게시 후 멈춤 상태입니다. 기존 규칙을 게시하면 실행 상태는 유지하고 대상별 진행은
  초기화합니다. 실행 중이거나 검토·부분 입력이 남아 있으면 먼저 처리하세요.
  게시한 규칙은 보호 모드로 동작합니다. 위험 명령, Enter 전송·여러 줄 포함, 모든 지시 중
  추가 확인 범위를 선택합니다. 제공자 주소와 모델은 규칙에 고정됩니다. 저장된 AI 연결은 필요하며
  주소가 일치할 때만 해당 키를 사용합니다. 다른 주소에는 키 없이 목표와 최근 터미널 출력을 보냅니다.
  감지된 비밀값은 초안 저장 전에 거부합니다. 프롬프트에 민감한 내용을 입력하지 마세요.
  이 기기에 새 규칙용 초안 1개와 규칙별 초안 1개, 최근 게시 버전 20개를 저장합니다.
  기존 보호 규칙의 첫 게시에서는 원래 설정을 v0으로 보관합니다. **롤백 초안 만들기**로 이전
  버전을 불러오고 동일한 검증과 승인 절차를 거치면 새 버전으로 게시됩니다. 규칙을 삭제하면
  해당 버전과 초안도 삭제됩니다. 게시 응답이 불분명하면 다시 조회해 버전을 확인하세요.
  제어 RPC `automation.versions`에서 `action: "read"`로 조회하고 변경 요청마다 직전 응답의
  `revision`을 보냅니다. 기존 규칙에는 `rule_id`를 지정합니다. `save`에는 `spec`을, `rollback`에는
  `version`을 보낸 뒤 `validate`, `compare`, `approve`, `publish` 순서로 진행합니다. `discard`는
  초안만 지웁니다. 승인은 이 기기의 사용자 확인이며 별도 승인자 인증은 없습니다.

  **AI 입력 실행 정책**은 버전 초안의 `spec.writer.policy.safety`에 저장됩니다. 생략하면 기존 보호 규칙처럼
  승인 후 전송합니다. `low`, `medium`, `high`에는 사용자 승인(`approve`), 미리보기 전용(`preview`),
  차단(`block`)을 지정할 수 있습니다. `low`만 자동 실행(`auto`)을 허용합니다. 입력 전체가 `pwd`, `git status`,
  `git status --short`, `git diff --stat`, `git diff --name-only` 중 하나와 정확히 일치해야 낮은 위험입니다.
  삭제·배포·여러 줄 등은 높은 위험, 일반 지시는 보통 위험입니다. 위험 판정은 문자열 기반입니다.
  같은 명령이라도 현재 프로그램과 터미널 설정에 따라 다르게 동작할 수 있으므로 대상을 확인하세요.

  `min_confidence`는 70~95 사이의 정수입니다(화면 기본 80). 보관 이력에서 같은 규칙·버전·터미널·본문·Enter 설정의
  직접 승인 후 전송 성공 건수를 S, 거절 또는 실패 건수를 F로 세어 `100 × (S + 1) / (S + F + 2)`의 소수점을 버립니다.
  제안 ID마다 한 번씩 집계하며 자동 실행 성공은 신뢰도를 올리지 않습니다. 직접 승인 성공 2건 미만이거나 기준 미달,
  고위험, 중복, 추가 확인 조건에 해당하면 전송 전에 명시적 확인을 받습니다. 이력을 삭제하거나 새 버전을 게시하면
  해당 표본을 다시 모아야 합니다. 자동 실행 기준을 충족하면 **지금 작성 및 정책 적용**도 바로 입력할 수 있습니다.

  미리보기는 거절로 닫으며 API로도 전송할 수 없습니다. 민감값 감지 시 정책에 관계없이 본문과 승인 ID 없이
  차단합니다. 원인을 해결하고 규칙을 멈췄다가 재개하세요. 실행 정책·점수·근거는 `targets[].safety`와
  이력의 `audit.safety`에서 확인합니다. 전송 전 이력을 저장할 수 없으면 입력하지 않으며, 실제 입력 여부가
  불확실할 때는 터미널을 확인한 뒤 다시 승인하세요. 재시작 시 미결 승인을 재생하지 않습니다.

  **단계적 배포**는 기존 게시 버전의 프롬프트·제공자·모델·위험 임계값을 바꿀 때 사용합니다.
  실행 조건이나 대상 범위가 바뀌면 전체 게시 절차를 이용하세요. 설정을 승인한 뒤 **소량 대상부터 배포**를
  선택해 터미널 1~3개를 지정합니다. 기존 버전을 쓸 터미널이 최소 1개 필요합니다. 각 터미널의
  전송 횟수와 규칙의 실행 상태는 유지됩니다. 멈춘 규칙은 목록에서 재개해야 합니다.
  최소 관찰 시간은 1~86,400초입니다. 새 버전으로 입력을 한 번 이상 전달하고 관찰 시간이 지나면
  기본 수동 모드에서 **전체 대상에 적용**할 수 있습니다. 오류 또는 거절 누계가 각 기준
  (1~20회)에 도달하거나 데몬이 재시작되면 소량 배포를 중지합니다. 중지하면 해당 대상의 대기 중인
  승인이 만료됩니다. 즉시 롤백은 기존 승인 버전을 복원합니다. 이미 전달한 입력은 되돌리지 않습니다.
  전체 확대 이후 실행 중인 전송이나 부분 입력은 먼저 처리하세요.
  버전별 비교표는 보관된 이력의 전송 성공·작성 및 전송 오류·승인률(승인 수 / 승인과 거절의 합)을
  보여줍니다. 이력을 지워도 진행 중인 배포의 중지 기준 누계는 유지됩니다.
  같은 RPC의 `canary` 요청은 `plan`에 `sessions`, `observe_seconds`, `max_errors`, `max_rejections`를
  받습니다. `stop`, `promote`, `revert`는 각각 중지·전체 확대·즉시 롤백입니다. 동일한 직전 요청은
  다시 실행하지 않습니다. 응답이 불분명하면 `read`로 현재 버전과 배포 상태를 먼저 확인하세요.

  **자동 판정**을 선택하면 데몬이 화면을 닫아도 판정합니다. `automation.versions`의 `canary` 요청에
  `plan.auto`를 추가합니다. 아래 값은 화면 기본값이며 비율과 허용 폭은 0~100 사이의 정수입니다.
  - `min_samples`는 배포 시작 이후 후보와 비교군 각각의 최소 승인·거절 합계입니다(기본 10건, 1~1,000건).
  - 후보의 승인률 하한 `min_approval_pct`는 90%, 오류율 상한 `max_error_pct`는 5%, 거절률 상한
    `max_rejection_pct`는 10%입니다. 승인률과 거절률은 검토 결정 수, 오류율은 성공과 오류의 합을 기준으로 합니다.
  - 비교군 대비 승인률 하락 `max_approval_drop_pp`, 오류율 상승 `max_error_increase_pp`,
    거절률 상승 `max_rejection_increase_pp`의 허용 폭은 각각 5, 3, 5%p입니다.

  관찰 시간과 양쪽 표본이 충분하고 처리 중인 입력이 없을 때 반올림 전 수치를 비교합니다.
  기준을 벗어나면 후보를 중지하고 기존 버전으로 롤백합니다. 오류·거절 누계 한도는 관찰 중에도 즉시 적용합니다.
  전체 승격에는 양쪽의 결과와 후보의 전송 성공이 필요합니다. 표본이 부족하면 보류하며 수동 승격은 차단됩니다.
  개별 입력에는 각 버전의 실행 정책을 적용합니다. 후보의 `history[].decision`에는 판정 사유, 시각, 기준과 양쪽 집계만
  남습니다. 이 집계는 활동 이력을 삭제해도 해당 버전이 보관되는 동안 유지됩니다.

  **전체 자동 실행 일시정지**는 규칙별 실행 상태와 승인 대기를 보존합니다. 이미 전송한 입력은
  취소되지 않습니다. 재개하면 기존 활성 규칙만 조건을 다시 확인합니다. 제어 RPC `automation.providers`에
  `{"action":"read"}`를 보내고, 변경 시에는 `pause` 또는 `resume`과 조회한 `revision`을 보냅니다.
  응답을 받지 못했다면 먼저 다시 조회하세요. 상태는 데몬 재시작 후에도 유지됩니다.

  **AI 설정 버전 관리**에서 요청별 제한 시간(1~120초, 기본 120초)과 대체 제공자를 검토·승인·게시합니다.
  대체 제공자를 허용하면 마스킹한 목표와 터미널 문맥도 전달됩니다. 기존 API 키는 기본 주소와
  대체 주소가 완전히 일치할 때만 함께 사용합니다. 다른 주소에는 별도 키 없이 연결합니다.
  일시 장애는 2초, 4초 간격으로 다시 시도합니다. 서버가 20초 넘는 대기를 요청하거나 연속 3회 실패하면
  최소 60초 동안 요청을 차단하고 다음 한 건으로 복구를 확인합니다. 시간 초과는 즉시 대체 경로를 확인합니다.
  인증 실패와 응답 거절은 전환 대상에서 제외하며 단말 전송과 승인을 자동 재시도하지 않습니다.

  **제공자 상태와 요청 기록**에는 최근 64개 주소·모델 조합의 누적 통계와 최근 100개 요청·상태 변경이 남습니다.
  지연은 완료된 HTTP 시도별 평균입니다. 토큰과 비용은 응답의 `usage`에 보고된 값만 합산합니다.
  `cost_usd` 또는 USD 기준 `cost`를 사용하며 청구서와 다를 수 있습니다. 각 시도의 `X-Request-ID`와
  같은 작성 작업의 공통 `X-Correlation-ID`로 실행 이력을 찾을 수 있습니다. 연결 테스트와 AI 요약은 제외됩니다.

  **자동 입력 진단**에서 데몬 가동 이후의 작업·전송·거절·실패와 최근 오류별 조치를 확인합니다.
  **관련 기록 찾기**는 추적 ID로 보관된 제안이나 실행을 찾습니다. 전송 확인 시간이 지나면
  다시 승인하기 전에 터미널에 남은 입력과 실행 결과를 확인하세요.
  제어 RPC `automation.health`는 첫 점검이 끝난 뒤 최근 5초 이내에 점검이 완료되고 이력 저장이
  밀리지 않았을 때 준비 상태를 반환합니다. 저장소 복원 실패와 종료 중에도 준비 상태는 꺼집니다.
  `automation.diagnostics`는 같은 상태와 함께 작성·전송 작업 및 API의 최근 128건별 p95 지연을 제공합니다.
  진단용 오류 목록은 메모리에 최근 20건까지 최대 24시간 유지합니다. 데몬 파일 로그는 일별 14개로
  제한하며 자동 입력 진단에는 입력 원문, 키, 검토 권한 ID를 기록하지 않습니다.
  거절할 때 사유를 선택하면 오탐으로 기록합니다. **AI 제안 품질**은 보관 중인 제안별 마지막 결정,
  결과가 확인된 전송 시도, 오탐과 중복을 반영해 규칙별 신뢰도 순위를 표시합니다. 순위와 관계없이
  승인이 필요합니다. 사유는 이 기기에만 저장되며 기록을 삭제하면 집계에서도 빠집니다.
  규칙·터미널·Enter 설정이 같으면 거절한 지시의 자동 재제안을 10분, 맥락 오류는 1시간, 나머지 오탐은
  24시간 동안 보류합니다. 일부 지시문은 ‘수정해 줘’와 ‘고쳐주세요’처럼 표현을 바꿔도 반복으로 봅니다.
  가리거나 잘린 입력은 비교하지 않습니다. 반복을 감지하면 새 출력이 생기거나 보류 기간이 끝날 때까지
  같은 화면에 대한 자동 작성을 쉽니다. 새 출력이 있어도 거절한 지시 자체는 보류 기간 동안 차단합니다. **지금 작성**으로
  다시 검토할 수 있고 같은 지시를 승인하면 보류가 해제됩니다.
  **CSV 내보내기**와 **JSON 내보내기**는 선택한 순서대로 검색 결과 전체를 저장합니다.
  비밀번호·토큰 등으로 감지한 값은 기록과 파일에서 가립니다. 공유 전에 명령과 식별자를 확인하세요.
  보관 기간은 기본적으로 제한이 없으며 1·7·30·90·365일로 변경할 수 있습니다. 변경을 확인하면
  만료된 기록을 즉시 삭제합니다. **전체 기록 삭제**는 필터 밖의 기록까지 삭제합니다. 규칙, 터미널
  출력, 이미 내보낸 파일은 유지됩니다. 승인 기록을 저장할 수 없으면 전송을
  차단합니다. ‘보냄’은 터미널로 입력을 보냈다는 뜻입니다. 명령의 성공 여부나 전송 결과가 불분명하면
  다시 보내기 전에 터미널을 확인하세요.
  터미널이 여러 줄 붙여넣기를 지원하지 않으면 여러 줄 지시를
  차단합니다. 글자를 입력한 뒤 2초 안에 화면 반응이 안정되지 않으면 Enter를 보내지 않습니다.
  이때는 터미널에 남은 글을 먼저 확인하세요. 여러 줄은 직접 지우거나 제출해야 합니다.
  키·토큰·비밀번호처럼 보이는 값은 가려서 전송하며 키는 OS
  키체인에 둡니다. API 연결 실패는 원인별로 재시도하거나 알립니다. AI가 목표를 이뤘다고 답하면 규칙을
  끝내고, **횟수 제한 없이 계속**을 선택하면 완료 판단 뒤에도 계속합니다.
  **한도에 도달하면**에서 사용 가능한 다른 AI나 특정 CLI를 선택하면 현재 CLI의 사용 한도 또는 작성 API의
  할당량이 소진됐을 때 목표와 작업 기록을 같은 폴더에서 이어받게 할 수 있습니다. 전송 횟수와 중단 조건은
  유지됩니다. 멈춤 문구·최대 횟수·변경 없는 차례 한도·끝낼 시각·AI CLI 필터를 설정할 수 있고,
  규칙은 데몬이 돌리므로 창을 닫아도 계속됩니다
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

**프로젝트별 작업 공간**

- Ctrl/Cmd+K에서 **프로젝트 워크스페이스**를 검색하세요. 이름을 입력해 현재 프로젝트를
  저장하거나 비어 있는 새 프로젝트로 전환할 수 있습니다. 전환하면 창을 다시 불러옵니다.
- 탭 순서, 분할 비율, 선택한 창, 호스트, 세션, 마지막 작업 경로와 아래에서부터의 스크롤
  거리를 저장합니다. 연결할 창이 32개를 넘으면 탭을 열 때 해당 터미널을 불러옵니다.
- 실행 중인 PTY는 다시 연결합니다. 데몬이 종료되면 일반 셸은 보존된 출력만 복원합니다.
  새 셸을 선택하면 이전 명령을 보내지 않고 새 PTY를 엽니다. 에이전트는 기존 대화 재개 설정을 따릅니다.
- 환경은 터미널 종류, 색상 및 로캘 재설정 값만 허용합니다. 선택한 창의 다음 셸에 적용할
  `LANG`을 지정할 수 있습니다. 셸 내부에서 변경한 임의 변수는 수집하지 않습니다.
  기존 PTY 출력 저널은 별도 보존 정책을 따르므로 비밀을 화면에 출력하지 마세요.
- 로컬 데몬은 최대 16개, 각 512,000바이트의 배치를 보관합니다. 한도를 넘거나 저장이
  중단되면 직전 저장본을 유지합니다. 다른 창의 변경과 충돌하면 새 이름으로 복구 사본을
  저장하거나 저장본을 확인하고 복원하세요. 현재 프로젝트와 기본 프로젝트는 삭제할 수
  없습니다. 다른 배치를 삭제해도 PTY와 출력 저널은 유지됩니다.

**AI 에이전트 인식**

- 어느 pane에서든 프로세스를 관찰해 Claude Code·Codex·OpenCode·Kimi CLI(`kimi` 또는 `kimi-code`)·
  MiniMax Code(`mcode`)를 감지합니다. pane 헤더에 에이전트·세션·provider·모델·effort를 보여 주고,
  pane·탭·창 제목에 작업 중/응답 대기 표시를 붙입니다
- 끝난 세션은 그 자리에서 **이어서 열기**를 제공하고, 최근 에이전트 세션 대화상자에서 이동·재개·
  기록 삭제를 합니다. 다시 실행하면 복원된 pane이 대화를 이어서 엽니다 — 동시에 최대 3개씩,
  호스트 메모리가 치명적일 때는 기다립니다
- Kimi Code와 MiniMax Code는 실행 중 확인한 대화 ID로 원래 작업 폴더에서 `--session <ID>`를 사용합니다.
  Kimi Code는 세션 잠금 파일을, MiniMax Code는 macOS·Linux에서 프로세스가 열어 둔 로그 경로를 확인합니다.
  ID를 기록하지 못한 경우에는 해당 폴더에서 `kimi --session` 또는 `mcode --session`으로 대화를 직접 고를 수 있습니다.
- 권한 요청·질문·응답 완료·관리 실행 종료를 모으는 알림 센터, 창이 숨어 있으면 데스크톱 알림.
  Claude의 질문·권한 요청과 Claude·Codex의 응답 완료는 등록하지 않아도 모이고, 나머지는 Claude/Codex
  hooks와 주입형 OpenCode 플러그인으로 동작합니다. CLI 전역 설정은 건드리지 않습니다
- **AI 요약**(터미널 메뉴, 기본 꺼짐): 켠 터미널마다 상태와 세 줄 이내의 요약을 보여 줍니다. 자동 입력에
  저장한 AI 연결을 쓰며, 제안한 답은 사람이 검토하고 보내는 초안입니다
- 상태 표시줄이 실행 중인 빌드와 시험(cargo, rustc, xcodebuild, Vitest, Jest, tsc)을 보여 주고, 앱이 시작할
  때 다시 여는 AI는 그것이 끝나기를 최대 2분 기다립니다
- 상태 표시줄의 Codex·Claude·Z.ai·MiniMax·Kimi Code 구독 사용량 게이지. 팝오버는 창별 사용량과 초기화 시각을
  보여주되 분 단위로 올립니다 — 공급자의 창은 16:59:59처럼 초 단위 경계에서 돌아가고,
  claude.ai 등 자체 대시보드도 17:00으로 올려 표기합니다

**Z.ai·MiniMax 라우팅, 토큰 관측, 키 풀**

- **설정 › 연동 › Z.ai Coding Plan**의 스위치 하나로 Claude Code 터미널(빠른 시작, Claude 프로필,
  `ccd`/`ccg` 셸 함수, 일회성 `claude-exec`)을 Z.ai(GLM)로 라우팅합니다. 이어서 여는 대화는 쓰던
  제공자를 유지합니다. 키는 로컬 암호화
  저장소(`term-secrets`, AES-256-GCM)에 있고 실행 요청에는 들어가지 않습니다
  ([안내](docs/orchestration/USER_GUIDE_KR.md#claude-code-터미널--zaiglm))
- **MiniMax M Plan**: **설정 › 연동 › MiniMax**에 넣은 구독 키도 같은 저장소에 보관합니다. 5시간·주간
  사용량을 보여 주고, 셸 함수 `ccm`으로 Claude Code를 MiniMax에서 실행하며, Claude Code 터미널을
  MiniMax로 라우팅할 수 있습니다. Z.ai 라우팅과는 동시에 켜지지 않습니다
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

- 검색되는 설정: 일반, 터미널, 연동, 호스트, 관리 실행, 실행 프로필, 단축키, 호환성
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

요구 사항: Rust 1.91 이상(MSRV), Node 22 LTS, Python 3. 대상: macOS arm64/x86_64, Windows x86_64,
Linux x86_64. lockfile을 커밋하며 CI는 `npm ci`와 `cargo --locked`를 씁니다.

```sh
npm ci
npm run tauri dev                            # 디버그 데몬 스테이징 후 Vite와 앱 실행

npx playwright install chromium webkit       # 머신당 한 번: 브라우저 UI 시험용 설치
npm run typecheck && npm run test:unit       # TS + vitest 단위 시험
npm run test:mission-ui                      # Playwright AI 작업 UI 시험 (mock 데몬)
npm run test:terminal-ui                     # Chromium·WebKit 터미널 UI 시험 (mock 데몬)
IYAGI_TEST_DAEMON=1 IYAGI_FIXTURE="$PWD/target/debug/term-fixture" \
  npm run test:terminal-ui                 # 선택: 실제 데몬과 PTY fixture 시험
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build -p iyagi-termd -p term-fixture --locked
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
Silicon용이며 x86_64 호스트에서는 생략합니다. 이미지는 워크스페이스 MSRV인 Rust 1.91을 고정합니다.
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
| [docs/implementation/10-remote-multi-host.md](docs/implementation/10-remote-multi-host.md) | 다른 컴퓨터의 터미널: 짝짓기, Linux 설치, 보안, 한계 |
| [docs/implementation/resource-governance-plan.md](docs/implementation/resource-governance-plan.md) | 자원 가드·압력 완화 설계와 임계값 |
| [docs/security/](docs/security/) | 보안 감사 기록 |
| [RELEASE.md](RELEASE.md) | 버전별 릴리스 노트 (영어) |
| [releases/README.md](releases/README.md) | 릴리스 빌드·서명·공증·배포 절차 (영어) |

## 상태 및 로드맵

현재 릴리스는 **0.1.33**입니다. **R1 — 로컬 터미널 + 관리 실행**은 0.1.0에서 출시했고, 이후
릴리스마다 자원 거버넌스·에이전트 인식·입력을 다듬어 왔습니다. 이력은 [RELEASE.md](RELEASE.md)를
참고하세요.

- **O1 — AI 작업: 개발 빌드 전용 게이트 뒤에 구현 완료.** 데몬 엔진, 저장소, RPC, 어댑터와 AI 작업
  UI 전부가 자리 잡았고, 실제 모델 전체 미션(계획 → Builder 두 개 → 통합 → 샌드박스 검증 → 독립
  리뷰 → 인수)이 macOS에서 통과했습니다. 남은 일: 릴리스 빌드에서 켜기, 다른 CLI/OS/인증 조합의
  호환성 증거, Windows 네이티브 복구, 그 외
  [구현 상태](docs/orchestration/IMPLEMENTATION_STATUS.md)가 추적하는 항목들
- **원격 호스트: 0.1.30에 포함, 실제 컴퓨터 사이에서는 아직 시험하지 않음.** 짝짓기, 여러 호스트의 터미널,
  배치, AI 요약이 들어 있습니다. 두 번째 Mac·Linux 서버·휴대폰 확인이 남아 있고, 안드로이드 앱은
  배포하지 않았습니다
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
